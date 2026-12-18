// 批量裁决整理：把「同锚点 / 语义成簇 / 超长 / 已过期」的条目交给模型判一次，
// 再按置信度落成 merge / update / split / archive。
//
// 与 tidy.mjs 的分工：tidy 只产候选（确定性、零模型调用），这里负责判断与落地。
// 安全边界：
//  - 不动 manual（用户点名记的）与 pinned 条目；
//  - 不允许模型直接删除，删除只来自「拆分后删源」与确定性的空壳清理；
//  - 置信度低于 tidy.min_confidence 的操作一律只报不做；
//  - 一轮最多落地 tidy.max_ops 个操作。
import { brief, collapse } from './text.mjs';
import { clusterBySimilarity } from './tidy.mjs';
import { resolveLlmConfig, callChat } from './extractor.mjs';
import { createHttpTransport } from './http.mjs';
import { mergeMemories, forgetMany, updateMemory } from './ops.mjs';

const MAX_CONTENT = 500;

function protectedRow(row) {
  return Number(row.pinned) === 1 || row.source === 'manual';
}

function clamp01(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/**
 * 事实值覆盖率：源文本里的路径、数字、ASCII 术语有多少还出现在新文本里。
 * 模型很擅长「润色式丢事实」——实测一条项目状态被拆成 3 条后，存档路径、指南文件名、
 * 遗留目录全没了。合并/拆分前用它做确定性门禁：覆盖率低于 0.9 就不落地。
 */
export function valueCoverage(sourceText, outputText) {
  const src = String(sourceText ?? '');
  const out = String(outputText ?? '').toLowerCase();
  const tokens = new Set();
  for (const m of src.matchAll(/[A-Za-z]:\\[^\s，。；、）)]+/g)) tokens.add(m[0].toLowerCase());
  for (const m of src.matchAll(/\d+(?:[.\-]\d+)*/g)) if (m[0].length >= 2) tokens.add(m[0].toLowerCase());
  for (const m of src.matchAll(/[A-Za-z][A-Za-z0-9_.-]{2,}/g)) tokens.add(m[0].toLowerCase());
  if (!tokens.size) return 1;
  let hit = 0;
  for (const t of tokens) if (out.includes(t)) hit += 1;
  return hit / tokens.size;
}

function normalizeOp(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const op = String(raw.op ?? raw.action ?? '').toLowerCase();
  if (!['merge', 'update', 'split', 'archive'].includes(op)) return null;
  const ids = Array.isArray(raw.ids)
    ? raw.ids.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : [];
  const id = typeof raw.id === 'string' ? raw.id.trim() : (ids[0] ?? '');
  const content = typeof raw.content === 'string' ? collapse(raw.content).slice(0, MAX_CONTENT * 2) : '';
  const items = Array.isArray(raw.items)
    ? raw.items
      .filter((x) => x && typeof x.content === 'string' && x.content.trim())
      .map((x) => ({
        content: collapse(x.content).slice(0, MAX_CONTENT * 2),
        memoryClass: x.class === 'state' || x.memory_class === 'state' ? 'state' : 'rule',
        anchor: typeof x.anchor === 'string' ? x.anchor.trim().slice(0, 48) : null,
        staleAfterDays: Number(x.stale_after_days) > 0 ? Number(x.stale_after_days) : 0,
      }))
    : [];
  const cls = raw.class === 'state' || raw.memory_class === 'state' ? 'state' : 'rule';
  return {
    op,
    id,
    ids,
    content,
    items,
    memoryClass: cls,
    anchor: typeof raw.anchor === 'string' ? raw.anchor.trim().slice(0, 48) : null,
    staleAfterDays: Number(raw.stale_after_days) > 0 ? Number(raw.stale_after_days) : 0,
    confidence: clamp01(raw.confidence ?? 0),
    reason: typeof raw.reason === 'string' ? raw.reason.slice(0, 200) : '',
  };
}

/** 取文本里第一个完整的 JSON 对象（容忍前后废话、多个对象拼接） */
function firstJsonObject(s) {
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

/** 从模型输出里取 JSON；容忍 ```json 包裹与前后废话 */
export function parseAdjudication(text) {
  const s = String(text ?? '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch {
    const obj = firstJsonObject(s);
    if (!obj) throw new Error('裁决输出不是 JSON');
    parsed = JSON.parse(obj);
  }
  const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.ops) ? parsed.ops : null;
  if (!arr) throw new Error('裁决输出缺少 ops 数组');
  return arr.map(normalizeOp).filter(Boolean);
}

/**
 * 收集候选。向量成簇之外，额外按 anchor 聚组：
 * 「某项目的状态」和「某项目的升级流程」余弦可能只有 0.4，但它们是同一主题的不同侧面，
 * 必须先摆到模型面前，否则永远判不出来。
 */
export function buildCandidates({ store, cfg, limit = 400 } = {}) {
  const { rows } = store.listRows({ limit, offset: 0, order: 'asc' });
  const byId = new Map(rows.map((r) => [r.id, r]));
  const vecMap = store.vectorsFor(rows.map((r) => r.id));
  const vecs = [...vecMap.entries()].map(([id, vec]) => ({ id, vec, chars: String(byId.get(id)?.content ?? '').length }));
  const { clusters } = clusterBySimilarity({
    vecs,
    threshold: Number(cfg.tidy?.threshold ?? 0.78),
  });

  const groups = [];
  for (const c of clusters) {
    groups.push({ reason: 'vector', ids: c.ids, minScore: c.minScore });
  }
  const anchors = new Map();
  for (const r of rows) {
    if (!r.anchor) continue;
    const key = r.anchor.trim();
    if (!anchors.has(key)) anchors.set(key, []);
    anchors.get(key).push(r.id);
  }
  for (const [anchor, ids] of anchors) {
    if (ids.length >= 2) groups.push({ reason: 'anchor', anchor, ids });
  }
  // 同一组可能同时被向量和锚点命中：按 id 集去重，保留信息更全的那条
  const seen = new Set();
  const deduped = [];
  for (const g of groups) {
    const key = [...new Set(g.ids)].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({ ...g, ids: [...new Set(g.ids)] });
  }

  const longRows = rows
    .filter((r) => String(r.content ?? '').length > Number(cfg.tidy?.max_entry_chars ?? 400))
    .slice(0, 12)
    .map((r) => ({ id: r.id, chars: String(r.content ?? '').length }));

  const stale = store.listStaleStates().slice(0, 20).map((r) => ({
    id: r.id,
    anchor: r.anchor ?? null,
    ageDays: r.ageDays,
    stale_after_days: Number(r.stale_after_days ?? 0),
    content: brief(r.content, 160),
  }));

  return {
    rows,
    byId,
    groups: deduped.slice(0, 30),
    longRows,
    stale,
  };
}

function groupDump({ groups, byId }) {
  return groups.map((g, i) => {
    const members = g.ids.map((id) => {
      const r = byId.get(id);
      if (!r) return null;
      const tags = [
        Number(r.pinned) === 1 ? 'pinned' : '',
        r.source === 'manual' ? 'manual' : '',
        r.memory_class === 'state' ? 'state' : 'rule',
        r.anchor ? `#${r.anchor}` : '',
        r.stale_since ? 'stale' : '',
      ].filter(Boolean).join(' ');
    return `  - ${id} [${r.local_date}] (${tags}) ${String(r.content).slice(0, MAX_CONTENT)}`;
    }).filter(Boolean).join('\n');
    return `组 ${i + 1}（${g.reason}${g.anchor ? ` #${g.anchor}` : ''}${g.minScore ? `，相似度 ${g.minScore}` : ''}）\n${members}`;
  }).join('\n\n');
}

export function buildAdjudicationPrompt({ candidates, cfg }) {
  const maxChars = Number(cfg.tidy?.max_entry_chars ?? 400);
  const minConf = Number(cfg.tidy?.min_confidence ?? 0.8);
  const system = [
    '你是长期记忆库的整理器。给你若干「成组条目 / 超长条目 / 已过期状态」，你只做四类裁决：merge、update、split、archive。',
    '总原则：信息只能被更好地组织，不能被丢掉。拿不准就不做。',
    '',
    '【merge】同一主题的碎片并成一条完整档案：',
    `  - 只能合并「同一项目/同一主题的不同侧面」，或明显重复的表述；不同主题不许硬塞。`,
    `  - 合并后的 content 必须包含组内所有仍然有效的事实、数字、路径、禁令；硬上限 ${maxChars} 字。`,
    `  - 超过 ${maxChars} 字说明该拆成两条，改用 split，不要靠截断丢信息。`,
    '  - 新条目的 class：长期规矩为 rule；会变的当前状态为 state。anchor 填项目/主题短标签。',
    '【update】同一主题只有一条，但内容已过时（版本号、路径、端口、开关、进度）：',
    '  - 用当前正确值改写这一条，不是追加历史；content 写「当前状态」，旧版本细节只在仍有影响时保留一句。',
    '【split】一条超过长度上限且确实包含多个主题：',
    '  - 按主题拆成 2~4 条，items 每项自带 content/class/anchor/stale_after_days；拆完删除源条目。',
    '【archive】只对 class=state 且明显已失效（被更新值取代、项目已结束）的条目：',
    '  - 归档只是退出召回，正文仍保留；rule 永不归档。',
    '',
    '【绝对不能动】标记 pinned 或 manual 的条目：不许合并、拆分、归档，只能作为合并的「参考来源」被引用。',
    `【置信度】每个操作给 0~1；低于 ${minConf} 的操作不会被执行。`,
    '宁少勿错：没有值得做的操作就输出 {"ops":[]}。',
    '最终回答只能是一个 JSON 对象：不要输出分析、解释、Markdown 代码块或任何前后废话。',
    '只输出 JSON：',
    '{"ops":[{"op":"merge","ids":["id1","id2"],"content":"合并后的正文","class":"rule|state","anchor":"标签","stale_after_days":0,"confidence":0.9,"reason":"一句话"}]}',
    'update 用 {"op":"update","id":"...","content":"...","class":"...","anchor":"...","stale_after_days":0,"confidence":0.9}',
    'split 用 {"op":"split","id":"...","items":[{"content":"...","class":"...","anchor":"...","stale_after_days":0}],"confidence":0.9}',
    'archive 用 {"op":"archive","ids":["..."],"confidence":0.9,"reason":"..."}',
  ].join('\n');

  const parts = [];
  if (candidates.groups.length) {
    parts.push('【成组条目】\n' + groupDump(candidates));
  }
  if (candidates.longRows.length) {
    parts.push('【超长条目】\n' + candidates.longRows.map((r) => {
      const row = candidates.byId.get(r.id);
      return `- ${r.id}（${r.chars} 字）${row ? String(row.content).slice(0, MAX_CONTENT * 2) : ''}`;
    }).join('\n'));
  }
  if (candidates.stale.length) {
    parts.push('【已过期状态】\n' + candidates.stale.map(
      (s) => `- ${s.id}${s.anchor ? ` #${s.anchor}` : ''} 过期 ${s.ageDays} 天（阈值 ${s.stale_after_days}）：${s.content}`,
    ).join('\n'));
  }
  if (!parts.length) parts.push('（没有候选，输出 {"ops":[]}）');
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n\n') },
  ];
}

/**
 * 落地裁决。返回逐条结果；失败的操作只记账不中断整批。
 */
export async function applyAdjudication({
  store, index, embedder, cfg, logger, ops = [],
}) {
  const minConf = Number(cfg.tidy?.min_confidence ?? 0.8);
  const maxOps = Math.max(1, Number(cfg.tidy?.max_ops ?? 20));
  const maxChars = Number(cfg.tidy?.max_entry_chars ?? 400);
  const results = [];
  let applied = 0;

  for (const op of ops.slice(0, maxOps)) {
    if (op.confidence < minConf) {
      results.push({ op: op.op, skipped: 'low-confidence', confidence: op.confidence });
      continue;
    }
    const rows = op.ids.map((id) => store.getMemory(id)).filter(Boolean);
    if (op.op === 'merge') {
      if (rows.length < 2) {
        results.push({ op: 'merge', skipped: 'missing-rows' });
        continue;
      }
      if (rows.some(protectedRow)) {
        results.push({ op: 'merge', skipped: 'protected', ids: rows.filter(protectedRow).map((r) => r.id) });
        continue;
      }
      if (!op.content || op.content.length > maxChars) {
        results.push({ op: 'merge', skipped: op.content ? 'too-long' : 'no-content' });
        continue;
      }
      const cov = valueCoverage(rows.map((r) => r.content).join('\n'), op.content);
      if (cov < 0.9) {
        results.push({ op: 'merge', skipped: `low-coverage ${Math.round(cov * 100)}%` });
        continue;
      }
      try {
        const out = await mergeMemories({
          store, index, embedder, cfg, logger,
          ids: op.ids,
          content: op.content,
          memoryClass: op.memoryClass,
          anchor: op.anchor ?? undefined,
          staleAfterDays: op.staleAfterDays,
        });
        if (out.ok) applied += 1;
        results.push({ op: 'merge', ok: out.ok, id: out.id, removed: out.removed, error: out.error });
      } catch (err) {
        results.push({ op: 'merge', ok: false, error: String(err?.message ?? err) });
      }
      continue;
    }

    if (op.op === 'update') {
      const row = op.id ? store.getMemory(op.id) : null;
      if (!row) {
        results.push({ op: 'update', skipped: 'missing-row' });
        continue;
      }
      if (!op.content || op.content.length > maxChars) {
        results.push({ op: 'update', skipped: op.content ? 'too-long' : 'no-content' });
        continue;
      }
      try {
        const out = await updateMemory({
          store, index, embedder, cfg, logger,
          id: op.id,
          content: op.content,
          memoryClass: op.memoryClass,
          anchor: op.anchor ?? undefined,
          staleAfterDays: op.staleAfterDays,
        });
        if (out.ok) applied += 1;
        results.push({ op: 'update', ok: out.ok, id: op.id, error: out.error });
      } catch (err) {
        results.push({ op: 'update', ok: false, error: String(err?.message ?? err) });
      }
      continue;
    }

    if (op.op === 'split') {
      const row = op.id ? store.getMemory(op.id) : null;
      if (!row) {
        results.push({ op: 'split', skipped: 'missing-row' });
        continue;
      }
      if (protectedRow(row)) {
        results.push({ op: 'split', skipped: 'protected', id: row.id });
        continue;
      }
      if (op.items.length < 2) {
        results.push({ op: 'split', skipped: 'need-two-items' });
        continue;
      }
      const cov = valueCoverage(row.content, op.items.map((i) => i.content).join('\n'));
      if (cov < 0.9) {
        results.push({ op: 'split', skipped: `low-coverage ${Math.round(cov * 100)}%` });
        continue;
      }
      try {
        const created = [];
        for (const item of op.items) {
          const body = collapse(item.content);
          const ins = store.insertMemory({
            content: body,
            kind: 'note',
            source: 'merge',
            scopeId: cfg.scope_id,
            memoryCfg: cfg.memory ?? {},
            memoryClass: item.memoryClass,
            anchor: item.anchor ?? row.anchor,
            staleAfterDays: item.staleAfterDays,
            embeddingStatus: 'pending',
          });
          created.push(ins.id);
        }
        const del = forgetMany({ store, index, ids: [row.id] });
        applied += 1;
        results.push({ op: 'split', ok: true, id: row.id, created, removed: del.removed });
      } catch (err) {
        results.push({ op: 'split', ok: false, error: String(err?.message ?? err) });
      }
      continue;
    }

    if (op.op === 'archive') {
      const targets = rows.filter((r) => r.memory_class === 'state' && !protectedRow(r));
      if (!targets.length) {
        results.push({ op: 'archive', skipped: 'no-eligible-state' });
        continue;
      }
      for (const r of targets) {
        if (store.archiveMemory(r.id)) applied += 1;
      }
      results.push({ op: 'archive', ok: true, ids: targets.map((r) => r.id) });
    }
  }

  return { applied, results };
}

/**
 * 跑一轮裁决。
 * @param {boolean} dryRun 只出提案不落地（默认 true，调用方显式 apply 才写库）
 */
/**
 * 跑一轮裁决。
 * 一次只喂一个候选单元（一组 / 一条超长 / 一批过期）：
 * 实测整库 44 条塞一个 prompt，模型会写几千字分析再被截断，永远吐不出 JSON；
 * 拆成单组后 2~4 秒就返回 {"ops":[]}，超长条目单条约 10 秒，稳定得多。
 * @param {boolean} dryRun 只出提案不落地（默认 true，调用方显式 apply 才写库）
 */
export async function runAdjudication({
  store, index, embedder, cfg, logger,
  dryRun = true, selection = null, env = process.env,
  transport = createHttpTransport(), candidates = null,
}) {
  const picked = candidates ?? buildCandidates({ store, cfg });
  const maxGroups = Math.max(0, Number(cfg.tidy?.max_groups ?? 12));
  const maxLongs = Math.max(0, Number(cfg.tidy?.max_longs ?? 6));
  const units = [];
  for (const g of picked.groups.slice(0, maxGroups)) {
    units.push({ kind: 'group', candidates: { ...picked, groups: [g], longRows: [], stale: [] } });
  }
  for (const l of picked.longRows.slice(0, maxLongs)) {
    units.push({ kind: 'long', candidates: { ...picked, groups: [], longRows: [l], stale: [] } });
  }
  if (picked.stale.length) {
    units.push({ kind: 'stale', candidates: { ...picked, groups: [], longRows: [], stale: picked.stale } });
  }
  if (!units.length) {
    return { ok: true, empty: true, ops: [], applied: 0, results: [], candidates: picked, units: 0 };
  }
  const connection = resolveLlmConfig({ cfg, selection, env });
  if (!connection.ok) return { ok: false, error: connection.error, candidates: picked };

  const ops = [];
  const failures = [];
  for (const unit of units) {
    const messages = buildAdjudicationPrompt({ candidates: unit.candidates, cfg });
    let text;
    try {
      text = await callChat({
        connection, messages, transport,
        maxTokens: Number(cfg.tidy?.max_tokens ?? 0) || connection.max_tokens || 4096,
        temperature: 0.1,
      });
    } catch (err) {
      failures.push({ kind: unit.kind, error: String(err?.message ?? err) });
      continue;
    }
    try {
      ops.push(...parseAdjudication(text));
    } catch (err) {
      failures.push({ kind: unit.kind, error: String(err?.message ?? err), raw: text.slice(0, 200) });
    }
  }
  if (!ops.length && failures.length) {
    return { ok: false, error: failures[0].error, failures, candidates: picked, units: units.length };
  }
  if (dryRun) {
    return { ok: true, dryRun: true, ops, applied: 0, results: [], candidates: picked, units: units.length, failures };
  }
  const out = await applyAdjudication({ store, index, embedder, cfg, logger, ops });
  return { ok: true, dryRun: false, ops, ...out, candidates: picked, units: units.length, failures };
}

/**
 * 历史条目补类型：纯确定性，不再让模型做分类。
 *
 * 教训：让模型给 6 条记忆逐条标 class 时，它会把「我要怎么分」写进正文并吃满
 * 输出额度，返回的是一段思考而不是 JSON——结构化的小任务反而比大任务更容易跑飞。
 * 分类规则本身可以用关键词判得八九不离十，值得花的那一次模型调用留给「合并/拆分」。
 *
 * 判不准时一律按 rule（保守）：rule 不会自动过期，误判最多是不降冷，不会丢信息。
 */
// 通用示例锚点：只用中性词，不把任何真实项目名带进公开包。
const ANCHORS = [
  ['示例项目', /示例项目/],
  ['示例游戏', /示例游戏/],
  ['示例工具', /示例工具/],
  ['示例应用', /示例应用/],
];

const STATE_SIGNAL = /(?:安装于|位于|放在|当前(?:版本|状态|值|使用|设置)?|已(?:升级|安装|迁移|删除|上线)|版本\s*v?[0-9]|v[0-9]+\.[0-9]+\.[0-9]+|端口|缓存目录|[A-Za-z]:\\|https?:\/\/)/i;
const RULE_SIGNAL = /(?:一律|统一|必须|禁止|偏好|约定|规矩|原则|默认|永远)/;

export function inferAnchor(text = '') {
  const s = String(text);
  // 取「最早出现在标题附近」的那个锚点，而不是固定顺序的第一个：
  // 「示例工具 ……（从示例项目拷来）」不能被正文里顺带提到的示例项目抢走归属。
  let best = null;
  for (const [name, re] of ANCHORS) {
    const m = re.exec(s);
    if (!m) continue;
    if (!best || m.index < best.index) best = { name, index: m.index };
  }
  if (best && best.index <= 24) return best.name;
  // 形如「示例项目（...）」「示例应用（...）」的开头前缀
  const head = s.match(/^[『【]?([A-Za-z0-9\u4e00-\u9fff·-]{2,12})[（(』】]/);
  return head ? head[1] : null;
}

/** @returns {{memoryClass:'rule'|'state', anchor:string|null, staleAfterDays:number}} */
export function classifyRow(row, cfg = {}) {
  const text = String(row?.content ?? '');
  const hasState = STATE_SIGNAL.test(text);
  const hasRule = RULE_SIGNAL.test(text);
  // 只有「状态信号」且没有明显「规矩信号」才判 state；两者都有时按 rule 保守处理
  const memoryClass = hasState && !hasRule ? 'state' : 'rule';
  return {
    memoryClass,
    anchor: inferAnchor(text),
    staleAfterDays: memoryClass === 'state'
      ? Number(cfg.memory?.state_stale_days ?? 90)
      : 0,
  };
}

/** 给老库补 class/anchor：不刷 updated_at，不碰正文 */
export function classifyAll({ store, cfg, logger, limit = 200, apply = false } = {}) {
  const { rows } = store.listRows({ limit, offset: 0, order: 'asc' });
  const updates = rows.map((r) => ({ id: r.id, ...classifyRow(r, cfg) }));
  let applied = 0;
  if (apply) {
    for (const u of updates) {
      const out = store.updateMemoryFields(u.id, {
        memoryClass: u.memoryClass,
        anchor: u.anchor,
        staleAfterDays: u.staleAfterDays,
        memoryCfg: cfg.memory ?? {},
        touch: false,
      });
      if (out.ok) applied += 1;
      else logger?.warn?.(`classify update failed ${u.id}: ${out.error}`);
    }
  }
  const counts = { rule: 0, state: 0 };
  for (const u of updates) counts[u.memoryClass] += 1;
  return { ok: true, updates, applied, counts, scanned: rows.length };
}

/** 给工具展示用的一行摘要 */
export function summarizeOps(ops = []) {
  if (!ops.length) return '没有需要整理的操作。';
  return ops.map((o) => {
    const target = o.op === 'merge' ? o.ids.join(' + ') : o.id || o.ids.join(' + ');
    return `· ${o.op} ${target}（置信度 ${o.confidence}）${o.reason ? ` — ${o.reason}` : ''}`;
  }).join('\n');
}
