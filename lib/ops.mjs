// 显式操作：记一条 / 翻条目 / 忘掉 / 合并 / 清理冷记忆。
import { collapse, sha256, brief } from './text.mjs';
import { redact } from './redact.mjs';
import { embedRows } from './capture.mjs';

/** 用户点名「记一下」 */
export async function remember({
  store, index, embedder, cfg, logger, text, title = '', pinned = false,
}) {
  const body = collapse(text ?? '');
  if (!body) return { ok: false, error: 'text 不能为空' };

  const safe = redact(title ? `${collapse(title)}\n${body}` : body);
  const content = safe.text;
  const { id, inserted } = store.insertMemory({
    kind: 'note',
    userText: content,
    assistantText: null,
    content,
    scopeId: cfg.scope_id,
    source: 'manual',
    importance: 1.5,
    // 置顶只由用户明确要求：记下来 ≠ 置顶。旧版默认 pinned:true，
    // 结果一堆没被要求置顶的条目越攒越多、还跳过冷热机制。
    pinned: pinned === true,
    memoryCfg: cfg.memory ?? {},
    embeddingStatus: 'pending',
  });

  if (!inserted) return { ok: true, id, deduped: true, vector: false, summary: brief(content, 40) };

  const out = await embedRows({ store, index, embedder, cfg, logger, rows: [store.getMemory(id)] });
  return { ok: true, id, deduped: false, vector: out.ok > 0, summary: brief(content, 40) };
}

/**
 * 翻条目。整理记忆库时用它替代「把全库塞进上下文」——窗口化、可筛。
 */
export function listEntries({
  store, since = '', until = '', tier = '', keyword = '', sessionId = '', pinned = null,
  limit = 50, offset = 0, order = 'asc', full = false,
} = {}) {
  const cap = Math.min(Math.max(1, Number(limit) || 50), 200);
  const { rows, total } = store.listRows({
    since, until, tier, keyword, sessionId, pinned, limit: cap, offset, order,
  });
  return {
    ok: true,
    total,
    count: rows.length,
    offset: Math.max(0, Number(offset) || 0),
    hasMore: Math.max(0, Number(offset) || 0) + rows.length < total,
    items: rows.map((r) => ({
      id: r.id,
      date: r.local_date,
      kind: r.kind,
      source: r.source,
      tier: r.tier,
      pinned: Number(r.pinned) === 1,
      memoryClass: r.memory_class ?? 'rule',
      anchor: r.anchor ?? null,
      stale: Boolean(r.stale_since),
      updatedAt: r.updated_at ?? null,
      chars: (r.content ?? '').length,
      session: r.session_id ?? null,
      // 默认摘要便于一屏看很多条；要看原文就传 full（召回出问题时靠它兜底）
      content: full ? String(r.content ?? '') : brief(r.content, 120),
    })),
  };
}

/** 按 id 或关键词删，正文和向量一起清 */
export function forget({ store, index, cfg, id = '', query = '', ids = [], confirm = false }) {
  // 批量 id 优先：整理场景下这是唯一精确的删法
  if (Array.isArray(ids) && ids.length) {
    const out = forgetMany({ store, index, ids });
    return { ...out, events: out.events };
  }
  const targets = [];
  if (id) {
    if (store.getMemory(id)) targets.push(id);
  } else if (query) {
    const needle = collapse(query);
    if (needle.length < 2) return { ok: false, error: '关键词至少两个字' };
    for (const row of store.findBySubstring(needle, 50)) {
      if (row.content.includes(needle)) targets.push(row.id);
    }
    // 关键词是模糊匹配，命中即删太危险（整理时最容易带走该留的那条）。
    // 没带 confirm 就先只报清单，让人/模型看清再动手。
    if (!confirm) {
      return {
        ok: true,
        removed: 0,
        pendingConfirm: true,
        events: targets.map((t) => {
          const row = store.getMemory(t);
          return { id: t, content: row ? brief(row.content, 80) : '' };
        }),
        error: targets.length
          ? `关键词命中 ${targets.length} 条，未删除。确认要删请带 confirm`
          : undefined,
      };
    }
  }
  if (!targets.length) return { ok: true, removed: 0, events: [] };

  const out = forgetMany({ store, index, ids: targets });
  void cfg;
  return out;
}

/**
 * 按 id 批量删。一条事务，正文 + 向量 + 墓碑一起走。
 * 与逐条 forget 的差别：中途炸了不留半截状态。
 */
/**
 * 批量改置顶。置顶的语义只是「不衰减、不参与容量竞争」，所以解除置顶不伤内容：
 * 条目照旧在库里，只是重新交给冷热机制裁决。
 */
export function setPinnedMany({ store, ids = [], pinned = false, limit = 500 }) {
  const uniq = [...new Set((ids ?? []).filter((x) => typeof x === 'string' && x))].slice(0, limit);
  if (!uniq.length) return { ok: true, changed: [], skipped: [] };
  const changed = [];
  const skipped = [];
  for (const id of uniq) {
    if (store.setPinned(id, pinned ? 1 : 0)) changed.push(id);
    else skipped.push(id);
  }
  return { ok: true, changed, skipped };
}

export function forgetMany({ store, index, ids = [], limit = 500, ownTransaction = true }) {
  const uniq = [...new Set((ids ?? []).filter((x) => typeof x === 'string' && x))].slice(0, limit);
  if (!uniq.length) return { ok: true, removed: 0, events: [] };

  const events = [];
  for (const target of uniq) {
    const row = store.getMemory(target);
    if (!row) continue;
    // deleteMemory 自带事务边界外的单条语义，这里靠外层 BEGIN 包成一批
    events.push({ id: target, content: brief(row.content, 80), date: row.local_date });
  }
  if (!events.length) return { ok: true, removed: 0, events: [] };

  let removed = 0;
  if (ownTransaction) store.mem.exec('BEGIN');
  try {
    for (const e of events) {
      if (store.deleteMemory(e.id)) {
        index.delete(e.id);
        removed += 1;
      }
    }
    if (ownTransaction) store.mem.exec('COMMIT');
  } catch (err) {
    if (ownTransaction) {
      try { store.mem.exec('ROLLBACK'); } catch {}
    }
    throw err;
  }
  return { ok: true, removed, events };
}

/**
 * 原地改一条记忆。版本推进、路径变更、状态更新都走这里，而不是追加一条新的。
 * 正文变了才重算向量；只改 class/anchor/过期天数则不碰向量。
 */
export async function updateMemory({
  store, index, embedder, cfg, logger, id, content, memoryClass, anchor, staleAfterDays, memoryType,
}) {
  const row = store.getMemory(id);
  if (!row) return { ok: false, error: `条目不存在：${id}` };
  if (content !== undefined && typeof content !== 'string') return { ok: false, error: 'content 必须是字符串' };
  const hasContent = typeof content === 'string' && collapse(content) !== row.content;
  const patch = { memoryClass, anchor, staleAfterDays, memoryCfg: cfg.memory ?? {} };
  let out;
  if (hasContent) {
    const safe = redact(collapse(content));
    out = store.updateMemoryContent(id, {
      ...patch, content: safe.text, source: row.source === 'merge' ? null : row.source,
    });
  } else {
    out = store.updateMemoryFields(id, patch);
  }
  if (!out.ok) return out;
  if (memoryType && ['preference', 'fact', 'decision', 'correction'].includes(memoryType)) {
    store.db.prepare('UPDATE memories SET memory_type = ? WHERE id = ?').run(memoryType, id);
  }
  let vector = row.embedding_status === 'ok';
  if (hasContent) {
    const fresh = store.getMemory(id);
    const emb = await embedRows({ store, index, embedder, cfg, logger, rows: [fresh] });
    vector = emb.ok > 0;
  }
  return { ok: true, id, contentChanged: Boolean(hasContent), vector, ...out };
}

/**
 * 合并：把代表条目就地改成总结，删掉其余源条目。
 * 不再另写一条新的置顶条目——那会把置顶比例越整理越高，而且历史 id 断链。
 * 源条目进墓碑，不会被重新捕捉复活。
 */
export async function mergeMemories({
  store, index, embedder, cfg, logger, ids = [], content = '', title = '', dryRun = false,
  memoryClass, anchor, staleAfterDays,
}) {
  const uniq = [...new Set((ids ?? []).filter((x) => typeof x === 'string' && x))];
  if (uniq.length < 2) return { ok: false, error: '合并至少需要两条来源' };

  const body = collapse(content ?? '');
  if (!body && !dryRun) return { ok: false, error: 'content 不能为空' };

  const rows = uniq.map((id) => store.getMemory(id)).filter(Boolean);
  if (rows.length < 2) return { ok: false, error: `只有 ${rows.length} 条真实存在，不足以合并` };

  const sources = rows.map((r) => ({
    id: r.id,
    date: r.local_date,
    content: brief(r.content, 100),
    chars: (r.content ?? '').length,
  }));

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sources,
      removed: 0,
      summary: brief(body, 60),
      preview: `将合并 ${rows.length} 条 → 新写 1 条，删掉全部源条目`,
    };
  }

  const safe = redact(title ? `${collapse(title)}\n${body}` : body);
  const text = safe.text;

  // 代表 = 正文最长的那条：信息量最大，改成总结最不容易断链。
  // 置顶状态原样保留，不因为「合并」就把它钉住。
  const rep = rows.slice().sort((a, b) => String(b.content ?? '').length - String(a.content ?? '').length)[0];
  const dropIds = uniq.filter((id) => id !== rep.id);

  let removed = 0;
  let vector = false;
  const events = [];
  store.mem.exec('BEGIN');
  try {
    const upd = store.updateMemoryContent(rep.id, {
      content: text,
      memoryClass: memoryClass ?? rep.memory_class,
      anchor: anchor === undefined ? rep.anchor : anchor,
      staleAfterDays,
      source: 'merge',
      memoryCfg: cfg.memory ?? {},
    });
    if (!upd.ok) throw new Error(upd.error);
    const out = forgetMany({ store, index, ids: dropIds, ownTransaction: false });
    removed = out.removed;
    events.push(...out.events);
    store.mem.exec('COMMIT');
  } catch (err) {
    try { store.mem.exec('ROLLBACK'); } catch {}
    return { ok: false, error: `合并失败：${err?.message ?? err}`, sources };
  }
  if (text !== collapse(rep.content ?? '')) {
    const emb = await embedRows({ store, index, embedder, cfg, logger, rows: [store.getMemory(rep.id)] });
    vector = emb.ok > 0;
  } else {
    vector = rep.embedding_status === 'ok';
  }
  return {
    ok: true,
    dryRun: false,
    id: rep.id,
    deduped: false,
    merged: removed,
    removed,
    vector,
    sources,
    events,
    summary: brief(text, 60),
  };
}

function pruneToken(cutoff, total, bytes, scopeId) {
  return sha256(`${cutoff}|${total}|${bytes}|${scopeId}`).slice(0, 10);
}

/** 预览：默认动作，只列候选不动手 */
export function prunePreview({ store, cfg, olderThanDays = 90, limit = 20 }) {
  const cand = store.pruneCandidates({ olderThanDays, limit, preview: true });
  return {
    ok: true,
    total: cand.total,
    bytes: cand.bytes,
    olderThanDays,
    cutoff: cand.cutoff,
    token: pruneToken(cand.cutoff, cand.total, cand.bytes, cfg.scope_id),
    samples: cand.rows.map((row) => ({
      id: row.id,
      date: row.local_date,
      content: brief(row.content, 80),
      lastAccessAt: row.last_access_at ?? null,
    })),
  };
}

/** 真删：token 对得上才动手，force 才跳过 */
export function pruneApply({ store, index, cfg, olderThanDays = 90, token = '', force = false, limit = 2000 }) {
  const cand = store.pruneCandidates({ olderThanDays, limit: 20, preview: false });
  const expected = pruneToken(cand.cutoff, cand.total, cand.bytes, cfg.scope_id);
  if (!force && token !== expected) {
    return {
      ok: false,
      error: 'token mismatch — 先预览再删，或显式 force',
      expected,
      total: cand.total,
    };
  }
  if (!cand.total) return { ok: true, removed: 0, bytes: 0 };

  const { removed, ids } = store.pruneApply({ olderThanDays, limit });
  for (const id of ids) index.delete(id);
  return { ok: true, removed, bytesFreed: cand.bytes };
}
