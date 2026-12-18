// dsh-alice-memory-llm — DSH 长期记忆插件（LLM 提炼支线，零依赖 Node 实现）
//
// 与主线 dsh-alice-memory（v3.x，逐条规则捕获）的关系：
//  - 同源分支，数据格式与库文件布局兼容，共用 $DSH_HOME/alice-memory
//  - 区别只在「记什么」：这里交给空闲后的 LLM 批量提炼，主线靠规则闸门
//  - 代价是每次提炼一次主模型调用，主线是 0 次
//
// 设计要点：
//  - 零依赖：引擎与插件同进程，用 node:sqlite，不 spawn 外部解释器
//  - 分层热度：hot/warm 常驻内存，cold 留磁盘按需补扫
//  - 检索走 FTS5 + 向量 RRF 融合，冷层由 worker 线程兜底
//  - 空闲批量提炼：粗筛入池 → 独立 LLM 请求 → 单事务写条目 + 推进游标
//  - 只存提炼条目不存原文；仅保留 sha256 完全一致去重；异步补向量、失败自动 backfill
//  - 显式工具：记 / 原地改 / 回忆 / 忘 / 清冷记忆 / 整理（stats/scan/classify/auto）
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig } from './lib/config.mjs';
import { createLogger } from './lib/logger.mjs';
import { Store } from './lib/store.mjs';
import { VectorIndex } from './lib/vector-index.mjs';
import { HttpEmbedder } from './lib/embedding.mjs';
import { loadIndex, runBackfill } from './lib/capture.mjs';
import { recallForPrompt } from './lib/recall.mjs';
import { remember, forget, prunePreview, pruneApply, listEntries, forgetMany, mergeMemories, setPinnedMany, updateMemory } from './lib/ops.mjs';
import { tidyScan, writeAnchor } from './lib/tidy.mjs';
import { runAdjudication, summarizeOps, classifyAll } from './lib/adjudicate.mjs';
import { createCapturePool } from './lib/pool.mjs';
import { statOf, STAT_KEYS } from './lib/extraction-store.mjs';

export const name = 'alice-memory-llm';
export const inject = ['tools'];

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = Object.freeze({ kind: 'plugin:alice-memory-llm', form: 'recall' });
const REVOKE_PATTERN = /^[/／](记忆撤销|记忆撤回|memory-revoke)\s*$/i;

function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

/** 热索引成员集合是否与期望一致：逐条查 id，最多 capacity 次 Map 命中 */
export function sameMembers(index, ids) {
  if (typeof index?.size !== 'number') return false;
  if (index.size !== ids.length) return false;
  for (const id of ids) if (!index.get(id)) return false;
  return true;
}

// 首轮注入名额很宝贵：一句「好的」「继续」不该把它烧掉。
// 判定按「去标点后的实字」算：≤4 字默认直接拦，只放行极简检索白名单
// （回忆 / 想想 / 记得 / 上次 / 之前）——那些短句恰恰是在点名要记忆。
// 不再维护水词黑名单：长度已经兜住长尾，两份平行正则只会各自漂移。
const RECALL_MIN_CHARS = 5;
const RECALL_SHORT_WHITELIST = /(?:回忆|想想|想一下|记得|上次|之前)/;

export function isSubstantivePrompt(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return false;
  const core = t.replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, '');
  if (core.length < RECALL_MIN_CHARS) return RECALL_SHORT_WHITELIST.test(core);
  return true;
}

export function apply(ctx, config) {
  const logger = createLogger(config?.log_level ?? process.env.ALICE_MEMORY_LOG ?? 'warn');
  const cfg = loadConfig(config ?? {}, { env: process.env });
  const store = new Store({
    dataDir: cfg.dataDir,
    dimensions: cfg.embedding.dimensions,
    model: cfg.embedding.model,
    scopeId: cfg.scope_id,
    logger,
  });
  const index = new VectorIndex(cfg.embedding.dimensions);
  const embedder = new HttpEmbedder(cfg.embedding, { logger });
  const pool = createCapturePool({
    store, index, embedder, cfg, logger, ctx,
    onInserted: () => { void backfillNow(); },
  });

  const injected = new Map();   // sessionId -> Set(ids) 本轮已注入
  const injectedOnce = new Set(); // recall.enabled === 'first' 时，已注入过的会话

  /**
   * 钉住的条目前 N 条，只在「一次注入」那一轮随行。
   * 做成每轮都塞会打断主对话自己的 KV 前缀缓存 —— 慢机器上是纯亏。
   */
  const pinnedContext = (exclude = new Set()) => {
    try {
      const out = listEntries({ store, pinned: true, limit: 8, full: true });
      const rows = (out.items ?? []).filter((i) => !exclude.has(i.id));
      if (!rows.length) return null;
      return [rows.length, ['【钉住的规矩】', ...rows.map((i) => `- ${i.content}`)].join('\n')];
    } catch (err) {
      logger.warn(`pinned context failed: ${err?.message ?? err}`);
      return null;
    }
  };

  // 钉住注入开关：meta 里的运行时覆盖（tidy pin-inject 写入，改完下一轮就生效）优先，
  // 没设过才回落到 config 的 recall.pinned_inject。关掉后钉住条目仍可被 recall 工具检索到。
  const PINNED_INJECT_KEY = 'recall_pinned_inject';
  const pinnedInjectEnabled = () => {
    try {
      const m = store.meta(PINNED_INJECT_KEY);
      if (m === '0' || m === '1') return m === '1';
    } catch {}
    const d = cfg.recall?.pinned_inject;
    return d === undefined ? true : d === true || d === 'true' || d === 1;
  };

  let disposed = false;
  let sweeping = false;

  const sweepNow = () => {
    if (disposed || sweeping) return;
    sweeping = true;
    try {
      const out = store.sweep({ memoryCfg: cfg.memory });
      // 自愈：迁移中断/半截写入会留下孤儿向量，条数对不上才去扫，平时零成本
      if (store.countVectors() !== store.countAll()) {
        const orphans = store.pruneOrphanVectors();
        if (orphans) logger.warn(`removed ${orphans} orphan vectors`);
      }
      if (out.changed) {
        // 热索引装的是「按热度取前 N 条」，与 tier 是两件事：库总量还没超过
        // index_capacity 时，tier 怎么变成员都不会变，这里就不该重建。
        // 只有成员集合真的变了（有条目挤进/挤出 top-N）才整体重灌。
        const capacity = Number(
          cfg.memory?.index_capacity
            ?? (Number(cfg.memory?.hot_max ?? 3000) + Number(cfg.memory?.warm_max ?? 12000)),
        );
        const expected = store.heatTopRows(capacity).map((r) => r.id);
        if (!sameMembers(index, expected)) {
          index.clear();
          loadIndex({ store, index, cfg, logger });
        }
      }
      if (out.changed) logger.info(`sweep: ${out.changed}/${out.scanned} rows moved tier`);
      if (out.staleNow) logger.info(`sweep: ${out.staleNow} state entries marked stale`);
      // 墓碑只用于「删掉的东西别再被重新捕捉」这一层记忆，留 30 天足够；
      // 不回收就是只涨不降（实测 53 条活条目配了 598 个墓碑）
      const keepDays = Number(cfg.memory?.tombstone_keep_days ?? 30);
      if (keepDays > 0) {
        const pruned = store.pruneTombstones(keepDays);
        if (pruned) logger.info(`tombstones: pruned ${pruned} older than ${keepDays}d`);
      }
    } catch (err) {
      logger.warn(`sweep failed: ${err?.message ?? err}`);
    } finally {
      sweeping = false;
    }
  };

  const backfillNow = async () => {
    if (disposed) return;
    try {
      const out = await runBackfill({ store, index, embedder, cfg, logger });
      if (out.ok) logger.info(`backfill: +${out.ok} vectors (${out.failed} failed)`);
    } catch (err) {
      logger.warn(`backfill failed: ${err?.message ?? err}`);
    }
  };

  // 启动：先挂库，再灌热区，最后开定时器
  try {
    logger.info(`activated: ${store.countAll()} memories, data ${cfg.dataDir}`);
  } catch (err) {
    logger.error(`store init failed: ${err?.message ?? err}`);
  }

  const loadTimer = setTimeout(() => {
    try {
      loadIndex({ store, index, cfg, logger });
    } catch (err) {
      logger.warn(`hot index load failed: ${err?.message ?? err}`);
    }
    sweepNow();
  }, 0);
  loadTimer.unref?.();

  const sweepTimer = setInterval(sweepNow, Math.max(1, cfg.memory.sweep_hours ?? 6) * 3600_000);
  sweepTimer.unref?.();
  const backfillTimer = setInterval(backfillNow, Math.max(1, cfg.capture.embed_retry_minutes) * 60_000);
  backfillTimer.unref?.();

  // 定期批量裁决整理：候选成形才调模型，库很干净时不烧额度。
  let tidying = false;
  const tidyNow = async () => {
    if (disposed || tidying) return;
    tidying = true;
    try {
      const hours = Number(cfg.tidy?.auto_hours ?? 12);
      if (!(hours > 0)) return;
      const out = await runAdjudication({
        store, index, embedder, cfg, logger,
        dryRun: cfg.tidy?.auto_apply !== true,
        selection: null,
        env: process.env,
      });
      if (!out.ok) {
        logger.warn(`auto-tidy failed: ${out.error}`);
        return;
      }
      store.setMeta('tidy_last_at', new Date().toISOString());
      store.setMeta('tidy_last_ops', String(out.ops?.length ?? 0));
      store.setMeta('tidy_last_applied', String(out.applied ?? 0));
      if (out.applied) {
        logger.info(`auto-tidy: ${out.applied} ops applied`);
        sweepNow();
      } else if (out.ops?.length) {
        logger.info(`auto-tidy: ${out.ops.length} proposals (not applied)`);
      }
    } catch (err) {
      logger.warn(`auto-tidy crashed: ${err?.message ?? err}`);
    } finally {
      tidying = false;
    }
  };
  const tidyTimer = cfg.tidy?.auto_hours > 0
    ? setInterval(() => { void tidyNow(); }, Number(cfg.tidy.auto_hours) * 3600_000)
    : null;
  tidyTimer?.unref?.();

  if (typeof ctx.on === 'function') {
    ctx.on('dispose', async () => {
      disposed = true;
      clearTimeout(loadTimer);
      clearInterval(sweepTimer);
      clearInterval(backfillTimer);
      if (tidyTimer) clearInterval(tidyTimer);
      try { pool.dispose(); } catch {}
      try { store.close(); } catch {}
      try { await index.close(); } catch {}
    });
  }

  // ---------- 1. 每轮召回 ----------
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (disposed) return decision;
      if (decision?.kind !== 'enter' || payload?.signal?.aborted) return decision;
      pool.setSelection(payload?.modelSelection);
      const session = payload.agent?.session;
      const sessionId = session?.header?.id ?? session?.id;
      if (!sessionId) return decision;

      const userMessage = decision.messages?.find(
        (m) => m?.source?.kind === 'user' || m?.role === 'user',
      );
      const prompt = extractText(userMessage?.content).trim();
      if (!prompt || REVOKE_PATTERN.test(prompt)) return decision;
      // 形式噪声直接跳过：既不进 seen，也不写 injectedOnce —— 名额留到第一句实质输入
      if (!isSubstantivePrompt(prompt)) return decision;

      // 注入三态：true = 每轮注入；'first' = 每个会话只注入一次；false/其它 = 关闭。
      // 关闭时全靠我主动调 alice_memory_recall —— 安静，不每轮烧 token。
      const mode = cfg.recall?.enabled;
      if (mode !== true && mode !== 'first') return decision;
      if (mode === 'first' && injectedOnce.has(sessionId)) return decision;

      const seen = injected.get(sessionId) ?? new Set();
      injected.set(sessionId, seen);
      if (injected.size > 64) injected.delete(injected.keys().next().value);

      const res = await recallForPrompt({
        store, index, embedder, cfg, logger,
        query: prompt,
        excludeIds: seen,
        // 每轮都「被看到」不等于被使用：注入路径不加温，否则热度会被自己刷到 cap
        reinforceGain: Number(cfg.recall?.inject_reinforce_gain ?? 0),
      });
      const pinnedLines = mode === 'first' && pinnedInjectEnabled()
        ? pinnedContext(new Set(res.items.map((i) => i.id)))
        : null;
      if (!res.count && !pinnedLines) return decision;
      if (mode === 'first') {
        if (injectedOnce.size > 64) injectedOnce.delete(injectedOnce.values().next().value);
        injectedOnce.add(sessionId);
      }
      for (const item of res.items) seen.add(item.id);

      logger.info(
        `recall: ${res.count} items in ${res.timings?.total ?? 0}ms (${res.items.map((i) => i.via).join(',')})`
        + `${pinnedLines?.[0] ? ` + ${pinnedLines[0]} pinned` : ''}`,
      );

      // 钉住的规矩只在「一次注入」那一轮随行：每轮都塞会打断主对话自己的 KV 前缀缓存
      const context = [pinnedLines?.[1], res.context].filter(Boolean).join('\n\n');

      const block = {
        id: randomUUID(),
        role: 'user',
        content: [{
          type: 'text',
          text: `[alice-memory-llm: recall]\n${context}\n(reference only — fold in naturally if relevant)\n`
            + '(维护：记忆只是线索。若你顺着其中某条去核对事实，发现它与刚查到的不符：调用 alice_memory_save，带上那条的 id 和更正后的完整正文，原地更新它，不要另记一条；没核实或只是猜测就不要改。)',
        }],
        source: SOURCE,
      };
      return { ...decision, messages: [...decision.messages, block] };
    } catch (err) {
      logger.warn(`recall error: ${err?.stack ?? err}`);
      return decision;
    }
  }, { prepend: true });

  // ---------- 2. 粗筛入池 + 空闲提炼 ----------
  ctx.on('session/event', (_session, event) => {
    if (disposed || !event) return;
    try {
      if (event.type === 'user/message') {
        if (event.data?.source?.kind !== 'user') return;
        const text = extractText(event.data?.content).trim();
        if (REVOKE_PATTERN.test(text)) return; // 撤销命令整轮不进池
        pool.beginTurn();
        pool.onMessage('user', text);
        return;
      }
      if (event.type === 'assistant/message') {
        const text = extractText(event.data?.message?.content).trim();
        if (text) pool.onMessage('assistant', text);
        return;
      }
      if (event.type === 'turn/end') pool.completeTurn();
    } catch (err) {
      logger.warn(`event error: ${err?.message ?? err}`);
    }
  });

  // ---------- 3. 显式工具 ----------
  const textBlock = (text) => [{ type: 'text', text }];

  // 召回诊断：降级（超时/嵌入失败）过去只写日志，人看不见，于是「召回不准」
  // 永远只能靠猜。这里把关键计数和降级原因一起吐给调用方。
  const int = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
  const buildDiag = (res) => {
    const t = res?.timings ?? {};
    const c = res?.counts ?? {};
    const notes = Array.isArray(res?.notes)
      ? res.notes.filter((n) => typeof n === 'string').slice(0, 4)
      : [];
    return {
      embed_ms: int(t.embed),
      total_ms: int(t.total),
      vector_hits: int(c.vector),
      lexical_hits: int(c.lexical),
      cold_hits: int(c.cold),
      degraded: Boolean(res?.timedOut) || notes.length > 0,
      notes,
    };
  };

  // 写入口只有一个：不带 id = 新增；带 id = 原地更正同一条线索（不新建版本）。
  ctx.tools.register({
    name: 'alice_memory_save',
    description:
      '写长期记忆。不带 id 是新增：用户说「记一下」「记住」「存进记忆」时调用，普通对话不要自作主张新增。' +
      '带 id 是原地更正已有那条（保留同一个 id，不产生新版本）。' +
      '【被动维护授权】当你沿着 recall 给出的某条记忆线索去核对事实，发现它与刚查到的实际情况不符，可直接调用本工具带 id 把正文改成当前正确的事实，无需另问，也不要另记一条。' +
      '只在你本来就在做的事里自然发现不符时顺手改，不要专门去巡检；没有查到可核实的新事实、只是猜测时不要改；拿不准就保持原样。' +
      '新增默认不置顶；只有用户明确说「置顶」「钉住」才传 pinned=true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '可选。要原地更正的记忆 id（recall 结果自带）。带上它表示更新这条，不新建。' },
        text: { type: 'string', description: '要写的完整正文；新增和更新都必填。更新时写「现在正确的完整内容」，不是只写差异，也不要写历史版本。' },
        title: { type: 'string', description: '可选短标题（仅新增时生效）。' },
        pinned: { type: 'boolean', description: '仅当用户明确要求置顶/钉住时才传 true，默认 false（仅新增时生效）。' },
        memory_class: { type: 'string', enum: ['rule', 'state'], description: '可选，仅更新时传：rule=长期不变的规矩；state=会过期的当前状态。' },
        anchor: { type: 'string', description: '可选，仅更新时传：项目名/主题短标签。' },
        stale_after_days: { type: 'integer', description: '可选，仅更新时传：state 多少天后重新提醒复核。' },
        memory_type: { type: 'string', enum: ['preference', 'fact', 'decision', 'correction'], description: '可选，记忆类型。' },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          id: { type: 'string' },
          updated: { type: 'boolean' },
          deduped: { type: 'boolean' },
          vector: { type: 'boolean' },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render(_args, v) {
        if (!v.ok) return textBlock(`写入失败：${v.error ?? '未知错误'}`);
        if (v.updated) return textBlock(`已原地更新 ${v.id}：${v.summary ?? ''}（同一个 id，没有新建版本）`);
        if (v.deduped) return textBlock(`这条已经在库里了：${v.id ?? ''}`);
        return textBlock(`已记下：${v.summary ?? ''}（${v.id ?? ''}${v.vector ? '，含向量' : '，暂无向量'}）`);
      },
    },
    async execute(args) {
      const text = typeof args?.text === 'string' ? args.text.trim() : '';
      if (!text) throw new Error('text 不能为空');
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (id) {
        const out = await updateMemory({
          store, index, embedder, cfg, logger, id,
          content: text,
          memoryClass: args?.memory_class,
          anchor: args?.anchor,
          staleAfterDays: Number.isFinite(args?.stale_after_days) ? Number(args.stale_after_days) : undefined,
          memoryType: args?.memory_type,
        });
        if (!out.ok) return { ok: false, error: out.error ?? '更新失败' };
        const row = store.getMemory(id);
        return {
          ok: true,
          id,
          updated: true,
          vector: out.vector === true,
          summary: row ? String(row.content).slice(0, 60) : '',
        };
      }
      return remember({ store, index, embedder, cfg, logger, text, title: args?.title, pinned: args?.pinned === true });
    },
  });

  ctx.tools.register({
    name: 'alice_memory_recall',
    description:
      '主动检索长期记忆。默认不走每轮自动注入（recall.enabled=false 时），记忆全靠这个工具按需取。' +
      '当对话涉及用户的个人偏好、过往约定、历史项目背景、人名/专有名词，或用户提到「之前」「上次」「还记得吗」「回忆一下」「翻一下记忆」时，先调用本工具再作答；纯闲聊或当前上下文已自足时无需调用。' +
      '每条结果都带 id；记忆只是线索：如果你顺着这条线索去查文件/版本/实际情况，发现它与事实不符，直接用 alice_memory_save 带上这个 id 原地更正为最新事实，不要另记一条。没有核实就不要改。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: '检索用的问题或关键词，写具体一点。' },
        limit: { type: 'integer', description: '最多返回几条，默认 5。' },
        include_cold: { type: 'boolean', description: '是否强制补扫冷层（默认只在热区命中不足时扫）。' },
        include_stale: { type: 'boolean', description: '是否连已过期的旧状态一起返回（默认不返回）。' },
        with_ids: {
          type: 'boolean',
          description: '附带每条命中的 id、分层、热度与得分，便于随后原地更正或 forget。默认 true（传 false 才精简）。',
        },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          count: { type: 'integer' },
          context: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string' },
                tier: { type: 'string' },
                memory_class: { type: 'string' },
                anchor: { type: 'string' },
                stale: { type: 'boolean' },
                heat: { type: 'number' },
                score: { type: 'number' },
                via: { type: 'string' },
                content: { type: 'string' },
              },
              required: ['id'],
            },
          },
          error: { type: 'string' },
          diag: {
            type: 'object',
            additionalProperties: false,
            properties: {
              embed_ms: { type: 'integer' },
              total_ms: { type: 'integer' },
              vector_hits: { type: 'integer' },
              lexical_hits: { type: 'integer' },
              cold_hits: { type: 'integer' },
              degraded: { type: 'boolean' },
              notes: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        required: ['ok'],
      },
      render(_args, v) {
        if (!v.ok) return textBlock(`检索失败：${v.error ?? '未知错误'}`);
        if (!v.count) return textBlock('没有命中的记忆。');
        let body = v.context ?? '';
        if (Array.isArray(v.items) && v.items.length) {
          const lines = v.items.map((i) => {
            const bits = [i.id];
            if (i.tier) bits.push(i.tier);
            if (typeof i.heat === 'number') bits.push(`heat=${i.heat}`);
            if (typeof i.score === 'number') bits.push(`score=${i.score}`);
            if (i.via) bits.push(`via=${i.via}`);
            return `· ${bits.join('  ')}`;
          });
          body += `\n\n【命中明细，可直接用于原地更正 / forget】\n${lines.join('\n')}`;
        }
        body += '\n\n【维护提示】记忆只是线索。若你顺着某条去核对事实（读文件、查版本、问用户）发现与当前不符，调用 alice_memory_save 带上该条 id 和更正后的完整正文，原地更新这一条；不要另记一条，没核实就不要改。';
        const d = v.diag;
        if (d) {
          const bits = [`embed ${d.embed_ms ?? '?'}ms`, `总 ${d.total_ms ?? '?'}ms`];
          bits.push(`向量 ${d.vector_hits ?? 0}`);
          bits.push(`词法 ${d.lexical_hits ?? 0}`);
          if (d.cold_hits) bits.push(`冷层 ${d.cold_hits}`);
          if (d.degraded) bits.push('⚠ 已降级');
          let diag = `\n\n【诊断】${bits.join(' · ')}`;
          if (Array.isArray(d.notes) && d.notes.length) diag += `\n降级原因：${d.notes.join('；')}`;
          body += diag;
        }
        return textBlock(body);
      },
    },
    async execute(args) {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('query 不能为空');
      const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 20) : 5;
      const res = await recallForPrompt({
        store, index, embedder, cfg, logger,
        query, limit,
        forceCold: args?.include_cold === true,
        includeStale: args?.include_stale === true,
      });
      const withIds = args?.with_ids !== false;
      // 注意：工具返回值必须能无损序列化。undefined 属性和 NaN/Infinity 都会被宿主的
      // 序列化校验拒绝（报 "value is not lossless JSON"），所以字段要逐个断言后再放进去。
      const out = {
        ok: true,
        count: Number.isFinite(Number(res.count)) ? Number(res.count) : 0,
        context: typeof res.context === 'string' ? res.context : '',
        diag: buildDiag(res),
      };
      if (withIds) {
        out.items = (res.items ?? []).map((i) => {
          const row = { id: String(i.id) };
          if (i.tier != null) row.tier = String(i.tier);
          if (i.memoryClass != null) row.memory_class = String(i.memoryClass);
          if (i.anchor != null) row.anchor = String(i.anchor);
          row.stale = i.stale === true;
          if (Number.isFinite(Number(i.heat))) row.heat = Number(i.heat);
          if (Number.isFinite(Number(i.score))) row.score = Number(i.score);
          if (i.via != null) row.via = String(i.via);
          if (i.content != null) row.content = String(i.content);
          return row;
        });
      }
      return out;
    },
  });

  ctx.tools.register({
    name: 'alice_memory_forget',
    description:
      '删除记忆条目及其向量。用户说「删掉关于 X 的记忆」「忘掉这条」时调用。给 id 精确删；给 query 按关键词删（默认只列命中，需 confirm 才真删）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: '记忆 id。' },
        query: { type: 'string', description: '关键词，至少两个字。默认只列命中不删，需再带 confirm。' },
        confirm: { type: 'boolean', description: '配合 query 使用；确认命中项全部要删时才置 true。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          removed: { type: 'integer' },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render(_args, v) {
        if (!v.ok) return textBlock(`删除失败：${v.error ?? '未知错误'}`);
        return textBlock(v.summary ?? `已删除 ${v.removed ?? 0} 条`);
      },
    },
    execute(args) {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (!id && !query) throw new Error('id 和 query 至少给一个');
      const res = forget({ store, index, cfg, id, query, confirm: args?.confirm === true });
      if (!res.ok) return res;
      if (res.pendingConfirm) {
        const detail = res.events.map((e) => `· ${e.content}`).join('\n');
        return {
          ok: false,
          removed: 0,
          summary: `关键词命中 ${res.events.length} 条，还没删。看清楚再决定：\n${detail}\n\n确认要全删就带 confirm=true 再调一次；只想删其中几条，改用 alice_memory_tidy 的 delete。`,
        };
      }
      const detail = res.events.map((e) => `· ${e.content}`).join('\n');
      return {
        ok: true,
        removed: res.removed,
        summary: res.events.length
          ? `删了 ${res.events.length} 条，正文和向量一起清：\n${detail}`
          : '没有匹配到可删的条目。',
      };
    },
  });

  ctx.tools.register({
    name: 'alice_memory_prune',
    description:
      '清理长期没被用到的冷记忆。用户说「清理记忆」「整理记忆」「清一清冷记忆」时，把这个当选项提出来给他选。默认只预览不动手，返回候选数量、占用空间和 confirm_token；用户点头后再带 token 调用才真删。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        older_than_days: { type: 'integer', description: '多久没用算冷，默认 90 天。' },
        confirm_token: { type: 'string', description: '预览时拿到的 token，带上它才会真删。' },
        force: { type: 'boolean', description: '跳过 token 校验直接删，用户明确说「不用看直接删」才用。' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          preview: { type: 'boolean' },
          total: { type: 'integer' },
          removed: { type: 'integer' },
          bytes: { type: 'integer' },
          token: { type: 'string' },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render(_args, v) {
        if (!v.ok) return textBlock(`清理失败：${v.error ?? '未知错误'}`);
        return textBlock(v.summary ?? '');
      },
    },
    execute(args) {
      const days = Number.isInteger(args?.older_than_days) ? Math.max(1, args.older_than_days) : 90;
      if (args?.confirm_token || args?.force === true) {
        const out = pruneApply({
          store, index, cfg,
          olderThanDays: days,
          token: typeof args?.confirm_token === 'string' ? args.confirm_token : '',
          force: args?.force === true,
        });
        if (!out.ok) return { ok: false, error: out.error, preview: false };
        return {
          ok: true,
          preview: false,
          removed: out.removed,
          bytes: out.bytesFreed ?? 0,
          summary: out.removed
            ? `清掉了 ${out.removed} 条冷记忆，释放约 ${(out.bytesFreed / 1024).toFixed(1)} KB。`
            : '没有符合条件的冷记忆，一条没删。',
        };
      }
      const out = prunePreview({ store, cfg, olderThanDays: days });
      const sample = out.samples.slice(0, 5).map((s) => `· [${s.date}] ${s.content}`).join('\n');
      return {
        ok: true,
        preview: true,
        total: out.total,
        bytes: out.bytes,
        token: out.token,
        summary: out.total
          ? `有 ${out.total} 条冷记忆超过 ${days} 天没被用过，合计 ${(out.bytes / 1024).toFixed(1)} KB：\n${sample}\n\n要顺手带走吗？点头我就删（token ${out.token}）。`
          : `没有超过 ${days} 天没被用过的冷记忆，库很干净。`,
      };
    },
  });

  // 整理记忆库：一个入口三个动作。默认全部只出 diff，apply 才落地。
  ctx.tools.register({
    name: 'alice_memory_tidy',
    description:
      '整理长期记忆库。用户说「整理记忆」「清理记忆库」「合并重复的记忆」时用。' +
      'action=stats 出库体检（分层分布、置顶比例、热度分位、向量状态）；' +
      'action=scan 出候选（重复簇 / 空壳 / 久未用），action=auto 让模型对成组/超长/过期条目批量裁决（合并/就地更新/拆分/归档，默认只出提案），' +
      'action=delete 按 id 批删，action=merge 把多条并成一条总结，' +
      'action=pin 批量置顶/解除置顶（配 pinned:false 解除）；' +
      'action=pin-inject 查/切钉住记忆的自动注入开关（带 on=true/false 立即生效，不用重启，钉住条目本身不受影响）；' +
      'action=extract-preview 只拼出下一次提炼的完整 prompt、不调模型（改提示词前后核对用，不烧额度）。' +
      '默认只出 diff 不动手，确认后带 apply=true。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['stats', 'scan', 'list', 'classify', 'auto', 'delete', 'merge', 'pin', 'pin-inject', 'extract-preview'], description: '要做的事。' },
        on: { type: 'boolean', description: 'pin-inject 专用：true 开启 / false 关闭钉住记忆自动注入；不传则只查当前状态。' },
        apply: { type: 'boolean', description: '真正落地；不传则只预览。' },
        ids: { type: 'array', items: { type: 'string' }, description: 'delete / merge 的目标 id。' },
        content: { type: 'string', description: 'merge 时新写的总结正文。' },
        since: { type: 'string', description: 'scan 的增量起点（ISO 时间）；缺省读上次整理的锚点。' },
        keyword: { type: 'string', description: 'list 时按关键词过滤。' },
        tier: { type: 'string', enum: ['hot', 'warm', 'cold', 'archive'], description: 'list 时按分层过滤。' },
        pinned: { type: 'boolean', description: 'list 时只看置顶（true）或只看非置顶（false）；置顶占比过高时用它捞清单。' },
        limit: { type: 'integer', description: 'list 每页条数，默认 50。' },
        offset: { type: 'integer', description: 'list 翻页偏移。' },
        full: { type: 'boolean', description: 'list 时输出完整正文而不是 120 字摘要（召回不可用时靠它取原文）。' },
        threshold: { type: 'number', description: 'scan 的自动合并阈值，默认 0.92。' },
        lower: { type: 'number', description: 'scan 的候选阈值，默认 0.78。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          applied: { type: 'boolean' },
          summary: { type: 'string' },
          error: { type: 'string' },
        },
        required: ['ok'],
      },
      render(_args, v) {
        if (!v.ok) return textBlock(`整理失败：${v.error ?? '未知错误'}`);
        return textBlock(v.summary ?? '');
      },
    },
    async execute(args) {
      const action = typeof args?.action === 'string' ? args.action : 'scan';
      const apply = args?.apply === true;

      if (action === 'stats') {
        const total = store.countAll();
        const tiers = store.tierCounts();
        const vecs = store.countVectors();
        const pending = store.pending(1000).length;
        const tombs = store.countTombstones();
        const span = store.db.prepare('SELECT min(local_date) a, max(local_date) b FROM memories').get() ?? {};
        const pinned = Number(store.db.prepare('SELECT count(*) n FROM memories WHERE pinned = 1').get()?.n ?? 0);
        // 热度用「当前有效热度」，不是入库值；heatTopRows 已按热度降序
        const rows = store.heatTopRows(1e9);
        const heats = rows.map((r) => r.heat).filter((h) => Number.isFinite(h));
        const q = (p) => (heats.length
          ? heats[Math.min(heats.length - 1, Math.floor(p * (heats.length - 1)))].toFixed(2)
          : '-');
        const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
        const lines = [];
        lines.push(`总量 ${total} 条 · 向量 ${vecs}（pending ${pending}）· 墓碑 ${tombs}`);
        lines.push(
          `分层 hot ${tiers.hot ?? 0} / warm ${tiers.warm ?? 0} / cold ${tiers.cold ?? 0} / archive ${tiers.archive ?? 0}`,
        );
        lines.push(
          `目标比例 hot ${Math.round(Number(cfg.memory?.hot_ratio ?? 0.2) * 100)}%`
          + ` / warm ${Math.round(Number(cfg.memory?.warm_ratio ?? 0.3) * 100)}%`
          + `（按热度名次切，随库规模自适应）`,
        );
        const classRows = store.db.prepare(
          "SELECT coalesce(memory_class,'rule') AS c, count(*) AS n FROM memories GROUP BY c",
        ).all();
        const classes = { rule: 0, state: 0 };
        for (const r of classRows) classes[r.c] = Number(r.n);
        const staleCount = Number(
          store.db.prepare('SELECT count(*) n FROM memories WHERE stale_since IS NOT NULL').get()?.n ?? 0,
        );
        const anchorCount = Number(
          store.db.prepare('SELECT count(DISTINCT anchor) n FROM memories WHERE anchor IS NOT NULL').get()?.n ?? 0,
        );
        lines.push(`类型 rule ${classes.rule} / state ${classes.state} · 已过期 ${staleCount} · 锚点 ${anchorCount} 组`);
        lines.push(`置顶 ${pinned} 条（${pct(pinned)}%）`);
        lines.push(`钉住注入 ${pinnedInjectEnabled() ? '开' : '关'}（tidy pin-inject 可切）`);
        if (total >= 20 && pct(pinned) > 20) lines.push('⚠ 置顶占比偏高，置顶不参与分层竞争，建议精简。');
        lines.push(`热度 p50 ${q(0.5)} · p90 ${q(0.1)} · 最低 ${q(1)}`);
        lines.push(`索引容量 ${cfg.memory?.index_capacity ?? '-'} · 时间跨度 ${span.a ?? '-'} → ${span.b ?? '-'}`);
        // 提炼管线：过去只能看日志，出问题只会在库里静默变少
        const lastAt = String(store.meta(STAT_KEYS.lastAt) ?? '').replace('T', ' ').slice(0, 19);
        lines.push(
          `提炼 最近 ${statOf(store, STAT_KEYS.lastMs)}ms / ${statOf(store, STAT_KEYS.lastItems)} 条`
          + `${lastAt ? ` @ ${lastAt}` : ''} · 失败 ${statOf(store, STAT_KEYS.totalFailed)}`,
        );
        lines.push(
          `判重 累计丢 ${statOf(store, STAT_KEYS.totalDropped)} · 软覆盖 ${statOf(store, STAT_KEYS.totalSuperseded)}`
          + ` · 积压丢弃 ${statOf(store, STAT_KEYS.backlogDropped)}`,
        );
        const tidyAt = String(store.meta('tidy_last_at') ?? '').replace('T', ' ').slice(0, 19);
        lines.push(
          `整理 最近 ${tidyAt || '未跑过'} · 提案 ${statOf(store, 'tidy_last_ops')}`
          + ` · 落地 ${statOf(store, 'tidy_last_applied')}（每 ${cfg.tidy?.auto_hours ?? 0}h 自动）`,
        );
        const supersededRows = Number(
          store.db.prepare('SELECT count(*) n FROM memories WHERE superseded_by IS NOT NULL').get()?.n ?? 0,
        );
        if (supersededRows) lines.push(`被覆盖（不再召回）${supersededRows} 条，正文保留可回滚`);
        return { ok: true, action, applied: false, summary: lines.join('\n') };
      }

      if (action === 'extract-preview') {
        const pv = pool.previewPrompt();
        const head = pv.turns
          ? `待提炼 ${pv.turns} 轮 · 池内 ${pv.pending} 条消息 · system ${pv.systemChars} 字 + user ${pv.userChars} 字 ≈ ${pv.estTokens} token`
          : `池内 ${pv.pending} 条消息，暂无已完成轮次`;
        return { ok: true, action, applied: false, summary: `${head}\n\n${pv.text}` };
      }

      if (action === 'classify') {
        const out = classifyAll({ store, cfg, logger, apply });
        const body = out.updates
          .slice(0, 30)
          .map((u) => `· ${u.id} → ${u.memoryClass}${u.anchor ? ` #${u.anchor}` : ''}${u.staleAfterDays ? ` / ${u.staleAfterDays}天` : ''}`)
          .join('\n');
        return {
          ok: true,
          action,
          applied: apply,
          summary: `扫描 ${out.scanned} 条：rule ${out.counts.rule} / state ${out.counts.state}`
            + `${apply ? `，已写入 ${out.applied} 条` : '（预览，带 apply=true 落库）'}`
            + `${body ? `\n${body}` : ''}`,
        };
      }

      if (action === 'auto') {
        const out = await runAdjudication({
          store, index, embedder, cfg, logger,
          dryRun: !apply,
          selection: null,
          env: process.env,
        });
        if (!out.ok) return { ok: false, error: out.error };
        if (out.empty) {
          return { ok: true, action, applied: false, summary: '没有成组/超长/过期的候选，库很干净。' };
        }
        const head = apply
          ? `已落地 ${out.applied} 个操作（共提案 ${out.ops.length} 个）`
          : `提案 ${out.ops.length} 个（还没动，确认后带 apply=true）`;
        const body = summarizeOps(out.ops);
        const results = out.results?.length
          ? `\n落地明细：\n${out.results.map((r) => `· ${r.op} ${r.id ?? r.ids?.join('+') ?? ''} ${r.ok ? 'ok' : (r.skipped ?? r.error ?? 'failed')}`).join('\n')}`
          : '';
        return { ok: true, action, applied: apply, summary: `${head}\n${body}${results}` };
      }

      if (action === 'list') {
        const out = listEntries({
          store,
          keyword: typeof args?.keyword === 'string' ? args.keyword : '',
          tier: typeof args?.tier === 'string' ? args.tier : '',
          pinned: typeof args?.pinned === 'boolean' ? args.pinned : null,
          limit: Number.isInteger(args?.limit) ? args.limit : 50,
          offset: Number.isInteger(args?.offset) ? args.offset : 0,
          full: args?.full === true,
        });
        const body = out.items
          .map((i) => {
            const tags = [
              i.pinned ? '📌' : '',
              i.memoryClass === 'state' ? '状态' : '',
              i.anchor ? `#${i.anchor}` : '',
              i.stale ? '已过期' : '',
            ].filter(Boolean).join(' ');
            return `· ${i.id} [${i.date}]${tags ? ` ${tags}` : ''} ${i.content}`;
          })
          .join('\n');
        return {
          ok: true,
          action,
          applied: false,
          summary: out.total
            ? `共 ${out.total} 条，这页 ${out.count} 条${out.hasMore ? '（还有下一页）' : ''}：\n${body}`
            : '没有符合条件的条目。',
        };
      }

      if (action === 'scan') {
        const out = tidyScan({
          store,
          since: typeof args?.since === 'string' ? args.since : '',
          threshold: Number.isFinite(args?.threshold) ? Number(args.threshold) : 0.92,
          lower: Number.isFinite(args?.lower) ? Number(args.lower) : 0.78,
        });
        const lines = [];
        const w = out.window;
        lines.push(`窗口 ${w.since ? `自 ${w.since}` : '全库'}，扫 ${w.count}/${w.total} 条`);
        lines.push(
          `空壳 ${out.summary.shells} · 重复候选 ${out.summary.clusters} 组（其中自动档 ${out.summary.autoClusters} 组）· 久未用 ${out.summary.stale}`,
        );
        if (out.shells.length) {
          lines.push('\n【空壳，可直接删】');
          for (const s of out.shells) lines.push(`· ${s.id} [${s.date}] ${s.content}`);
        }
        if (out.clusters.length) {
          lines.push('\n【重复候选，需你判断能否合并】');
          for (const g of out.clusters) {
            lines.push(`${g.auto ? '★自动档' : '候选'} 相似度 ${g.minScore}，${g.size} 条：`);
            for (const m of g.members) lines.push(`   · ${m.id} [${m.date}]${m.pinned ? ' 📌' : ''} ${m.content}`);
          }
        }
        if (out.stale.length) {
          lines.push('\n【久未用】');
          for (const s of out.stale.slice(0, 10)) lines.push(`· ${s.id} ${s.days ?? '?'}天 ${s.content}`);
        }
        return { ok: true, action, applied: false, summary: lines.join('\n') };
      }

      if (action === 'delete') {
        const ids = Array.isArray(args?.ids) ? args.ids.filter((x) => typeof x === 'string') : [];
        if (!ids.length) return { ok: false, error: 'delete 需要 ids' };
        if (!apply) {
          const found = ids.map((id) => store.getMemory(id)).filter(Boolean);
          const body = found.map((r) => `· ${r.id} [${r.local_date}] ${String(r.content).slice(0, 80)}`).join('\n');
          return {
            ok: true,
            action,
            applied: false,
            summary: found.length
              ? `将删除 ${found.length} 条（还没动）：\n${body}\n\n确认后带 apply=true。`
              : '这些 id 在库里都不存在。',
          };
        }
        const out = forgetMany({ store, index, ids });
        writeAnchor({ store });
        return {
          ok: true,
          action,
          applied: true,
          summary: `已删除 ${out.removed} 条，正文和向量一起清。`,
        };
      }

      if (action === 'merge') {
        const ids = Array.isArray(args?.ids) ? args.ids.filter((x) => typeof x === 'string') : [];
        const content = typeof args?.content === 'string' ? args.content : '';
        if (ids.length < 2) return { ok: false, error: 'merge 至少需要两个 ids' };
        const out = await mergeMemories({
          store, index, embedder, cfg, logger,
          ids, content, dryRun: !apply || !content,
        });
        if (!out.ok) return { ok: false, error: out.error };
        if (out.dryRun) {
          const body = out.sources.map((s) => `· ${s.id} [${s.date}] ${s.content}`).join('\n');
          return {
            ok: true,
            action,
            applied: false,
            summary: content
              ? `将合并这 ${out.sources.length} 条并删掉源条目（还没动）：\n${body}\n\n确认后带 apply=true。`
              : `将合并这 ${out.sources.length} 条，但还缺合并后的正文 content：\n${body}`,
          };
        }
        writeAnchor({ store });
        return {
          ok: true,
          action,
          applied: true,
          summary: `合并完成：新条目 ${out.id}，删掉 ${out.removed} 条源条目${out.vector ? '，向量已生成' : '，向量待补'}。`,
        };
      }

      if (action === 'pin') {
        const ids = Array.isArray(args?.ids) ? args.ids.filter((x) => typeof x === 'string') : [];
        if (!ids.length) return { ok: false, error: 'pin 需要 ids' };
        const target = args?.pinned !== false; // 默认置顶，显式 pinned:false 才是解除
        if (!apply) {
          const found = ids.map((id) => store.getMemory(id)).filter(Boolean);
          const body = found
            .map((r) => `· ${r.id} [${r.local_date}] ${target ? '将置顶' : '将解除置顶'} ${String(r.content).slice(0, 60)}`)
            .join('\n');
          return {
            ok: true,
            action,
            applied: false,
            summary: found.length
              ? `将${target ? '置顶' : '解除置顶'} ${found.length} 条（还没动）：\n${body}\n\n确认后带 apply=true。`
              : '这些 id 在库里都不存在。',
          };
        }
        const out = setPinnedMany({ store, ids, pinned: target });
        return {
          ok: true,
          action,
          applied: true,
          summary: `已${target ? '置顶' : '解除置顶'} ${out.changed.length} 条`
            + `${out.skipped.length ? `，${out.skipped.length} 条 id 不存在` : ''}。`,
        };
      }

      if (action === 'pin-inject') {
        if (typeof args?.on === 'boolean') {
          const before = pinnedInjectEnabled();
          store.setMeta(PINNED_INJECT_KEY, args.on ? '1' : '0');
          return {
            ok: true,
            action,
            applied: true,
            summary: `钉住记忆自动注入已${args.on ? '开启' : '关闭'}${args.on === before ? '（原本就是这状态）' : ''}，下一轮对话生效。钉住条目本身还在库里，随时可再切回。`,
          };
        }
        const metaVal = String(store.meta(PINNED_INJECT_KEY) ?? '');
        const overridden = metaVal === '0' || metaVal === '1';
        return {
          ok: true,
          action,
          applied: false,
          summary: `钉住记忆自动注入当前：${pinnedInjectEnabled() ? '开' : '关'}`
            + `（来源：${overridden ? '运行时开关' : 'config 默认'}）。带 on=true/on=false 切换，立即生效不用重启。`,
        };
      }

      return { ok: false, error: `未知 action: ${action}` };
    },
  });
}
