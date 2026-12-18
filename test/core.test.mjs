import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { Store } from '../lib/store.mjs';
import { VectorIndex } from '../lib/vector-index.mjs';
import { FakeEmbedder, hashVector } from '../lib/embedding.mjs';
import { hybridSearch } from '../lib/search.mjs';
import { isWorthKeeping, loadIndex } from '../lib/capture.mjs';
import { recallForPrompt } from '../lib/recall.mjs';
import { queryTerms } from '../lib/text.mjs';
import { assignTiers } from '../lib/heat.mjs';
import { remember, forget, prunePreview, pruneApply, listEntries, forgetMany, mergeMemories, updateMemory } from '../lib/ops.mjs';
import { tidyScan, cosine, isShell, clusterBySimilarity, readAnchor, writeAnchor } from '../lib/tidy.mjs';
import { buildCandidates, parseAdjudication, valueCoverage, classifyRow } from '../lib/adjudicate.mjs';
import { localDate } from '../lib/text.mjs';
import { importFromPath, purgeStoreDir } from '../lib/migrate.mjs';

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'alice-mem-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeCfg(dir, dims = 8) {
  return {
    data_dir: dir,
    scope_id: 'default',
    log_level: 'error',
    embedding: {
      url: 'http://127.0.0.1:9/never',
      model: 'fake',
      dimensions: dims,
      batch: 16,
      timeout_ms: 200,
      max_input_chars: 4000,
      docPrefix: '',
      queryPrefix: '',
      apiKey: '',
    },
    search: {
      min_score: 0.5,
      vector_weight: 1,
      lexical_weight: 0.35,
      rrf_k: 60,
      candidate_multiplier: 4,
      cold_scan_budget_ms: 200,
      cold_scan_cap: 10000,
    },
    memory: {
      hot_in: 0.6, hot_out: 0.4, warm_in: 0.3, warm_out: 0.15,
      hot_max: 3000, warm_max: 12000,
      reinforce_gain: 0.35, heat_cap: 3, sweep_interval_hours: 6, archive_after_days: 0,
    },
    recall: { limit: 3, timeout_ms: 3000, max_chars: 400, labels: { user: 'User', assistant: 'Assistant' } },
    capture: {
      enabled: true, min_prose: 25, daily_cap: 150, embed_retry_minutes: 5,
      max_user_chars: 2000, max_assistant_chars: 4000,
    },
    files: {
      db: join(dir, 'memories.sqlite3'),
    },
  };
}

function openStore(dir, cfg) {
  return new Store({ dataDir: dir, dimensions: cfg.embedding.dimensions, model: 'fake', scopeId: 'default' });
}

test('insert dedupes by content hash and lands in FTS', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    const a = store.insertMemory({ content: '用户说周末要去杭州出差三天', kind: 'turn', memoryCfg: cfg.memory });
    assert.equal(a.inserted, true);
    const b = store.insertMemory({ content: '用户说周末要去杭州出差三天', kind: 'turn', memoryCfg: cfg.memory });
    assert.equal(b.inserted, false);
    assert.equal(b.id, a.id);
    assert.equal(store.countAll(), 1);

    const hits = store.searchFts(['杭州出差'], 5);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, a.id);
  } finally {
    store.close();
    cleanup();
  }
});

test('queryTerms 丢掉问句脚手架词，保住内容词', () => {
  assert.deepEqual(queryTerms('Python 的 GIL 是什么'), ['Python', 'GIL']);
  assert.deepEqual(queryTerms('这个项目怎么构建'), ['这个项目怎么构建']);
  assert.deepEqual(queryTerms('怎么样'), []);
  // 标识符这类短而独特的词不能被当脚手架扔掉
  assert.deepEqual(queryTerms('0x80070005 怎么解决'), ['0x80070005', '怎么解决']);
});

test('问句语法词不能伪造命中：正文含「是什么」不该被无关查询捞出来', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    store.insertMemory({
      content: '本项目确立间距规则：折叠块与相邻内容的间距取决于后一条是什么——后一条是折叠块则紧凑',
      kind: 'note',
      memoryCfg: cfg.memory,
    });
    // 「是什么」被滤掉后，剩下 Python / GIL 在全库无匹配 → 一条都不该返回
    const hits = store.searchFts(queryTerms('Python 的 GIL 是什么'), 5);
    assert.equal(hits.length, 0);
  } finally {
    store.close();
    cleanup();
  }
});

test('自适应分层：100 条也有 100 条的冷热，不按绝对容量', () => {
  // 100 条记忆全部热度相近、全部原本 hot：旧逻辑 hot_max=3000 会让 100 条全留 hot
  const items = Array.from({ length: 100 }, (_, i) => ({
    id: `m${i}`,
    heat: 3 - i * 0.01,
    pinned: false,
    prev: 'hot',
  }));
  const out = assignTiers(items, { hot_ratio: 0.2, warm_ratio: 0.3 });
  const count = (t) => out.filter((x) => x.tier === t).length;
  assert.equal(count('hot'), 20);
  assert.equal(count('warm'), 30);
  assert.equal(count('cold'), 50);
});

test('自适应分层随库规模缩放：10 条和 1000 条都切出同样的比例', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({
    id: `m${i}`, heat: 3 - (i * 3) / n, pinned: false, prev: 'hot',
  }));
  for (const n of [10, 1000]) {
    const out = assignTiers(mk(n), { hot_ratio: 0.2, warm_ratio: 0.3 });
    const hot = out.filter((x) => x.tier === 'hot').length;
    assert.ok(Math.abs(hot - n * 0.2) <= 1, `${n} 条的 hot 数 ${hot} 偏离 20%`);
  }
});

test('sweep demotes cold memories and keeps pinned warm', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    const old = store.insertMemory({ content: '很老的一条日常对话记录，关于打印机驱动', kind: 'turn', memoryCfg: cfg.memory });
    const pin = store.insertMemory({ content: '手动记的偏好：缩进用两个空格', kind: 'note', pinned: true, memoryCfg: cfg.memory });
    const longAgo = new Date(Date.now() - 400 * 86_400_000).toISOString();
    store.mem.prepare('UPDATE memories SET reinforced_at = ? WHERE id IN (?, ?)').run(longAgo, old.id, pin.id);

    const out = store.sweep({ memoryCfg: cfg.memory });
    assert.ok(out.scanned >= 2);
    assert.equal(store.getMemory(old.id).tier, 'cold');
    assert.notEqual(store.getMemory(pin.id).tier, 'cold');
  } finally {
    store.close();
    cleanup();
  }
});

test('vector index returns nearest neighbour', async () => {
  const index = new VectorIndex(4, { preferWorker: false });
  try {
    index.set('a', new Float32Array([1, 0, 0, 0]));
    index.set('b', new Float32Array([0, 1, 0, 0]));
    index.set('c', new Float32Array([0.6, 0.8, 0, 0]));
    const hits = await index.search(new Float32Array([1, 0, 0, 0]), 2);
    assert.equal(hits[0].id, 'a');
    assert.ok(hits[0].score > 0.99);
    index.delete('a');
    const after = await index.search(new Float32Array([1, 0, 0, 0]), 1);
    assert.equal(after[0].id, 'c');
  } finally {
    index.close();
  }
});

test('capture 粗筛只拦形式噪声，内容价值交给 LLM 裁决', () => {
  const cfg = makeCfg('x');
  assert.equal(isWorthKeeping({ text: '嗯', cfg }).keep, false);
  assert.equal(isWorthKeeping({ text: '/help', cfg }).keep, false);
  assert.equal(
    isWorthKeeping({ text: '帮我把这个视频按照两遍码率压一下，目标 500MB 以内', cfg }).keep,
    true,
  );
  // 长度闸门按「去标点后的实字」算：≤4 字直接不进池（黑名单维护不动长尾，用长度兜）
  assert.equal(isWorthKeeping({ text: '那这个呢', cfg }).keep, false, '≤4 字不进池');
  assert.equal(isWorthKeeping({ text: '再改一次', cfg }).keep, false, '≤4 字不进池');
  assert.equal(isWorthKeeping({ text: '那这个怎么改呢', cfg }).keep, true, '5 字以上交给 LLM 裁决');
});

test('手动 remember 绕过粗筛；记下来默认不置顶，用户明确要求才置顶', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const saved = await remember({ store, index, embedder, cfg, text: '嗯' });
    assert.equal(saved.ok, true);
    assert.equal(store.countAll(), 1);
    assert.equal(store.getMemory(saved.id).pinned, 0);
    const pinned = await remember({ store, index, embedder, cfg, text: '用户明确要求置顶这条：发布前必查重名', pinned: true });
    assert.equal(store.getMemory(pinned.id).pinned, 1);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('hybrid search finds exact text via FTS and vectors', async () => {
  const { dir, cleanup } = tmp();
  // 维度太低时假向量的余弦会乱撞（8 维下无关文本能到 0.66），这里测的是检索不是运气
  const cfg = makeCfg(dir, 64);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const text = '用户的笔记根目录在 D 盘的 notes 文件夹里';
    const { id } = store.insertMemory({ content: text, kind: 'turn', memoryCfg: cfg.memory });
    store.setVector(id, hashVector(text, cfg.embedding.dimensions));
    loadIndex({ store, index, cfg });

    const res = await hybridSearch({ store, index, embedder, cfg, query: text, limit: 3 });
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, id);
    assert.match(res.items[0].via, /vector/);

    const lexical = await hybridSearch({ store, index, embedder, cfg, query: 'notes 文件夹', limit: 3 });
    assert.ok(lexical.items.some((i) => i.id === id));

    const miss = await hybridSearch({ store, index, embedder, cfg, query: '完全不相关的一条查询内容', limit: 3 });
    assert.equal(miss.items.length, 0);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('recall reinforces what it injects', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const text = '用户偏好把结论放到最前面，过程一句带过';
    const { id } = store.insertMemory({ content: text, kind: 'turn', memoryCfg: cfg.memory });
    store.setVector(id, hashVector(text, cfg.embedding.dimensions));
    loadIndex({ store, index, cfg });

    const res = await recallForPrompt({ store, index, embedder, cfg, query: text });
    assert.equal(res.count, 1);
    assert.match(res.context, /结论放到最前面/);
    assert.equal(store.getMemory(id).access_count, 1);
    assert.ok(store.getMemory(id).last_access_at);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('remember / forget roundtrip', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const saved = await remember({ store, index, embedder, cfg, text: '代理由本地 127.0.0.1:7890' });
    assert.equal(saved.ok, true);
    assert.equal(saved.vector, true);
    assert.equal(store.countVectors(), 1);

    const dup = await remember({ store, index, embedder, cfg, text: '代理由本地 127.0.0.1:7890' });
    assert.equal(dup.deduped, true);

    // query 是模糊匹配：默认只列命中，必须带 confirm 才真删
    const bare = forget({ store, index, cfg, query: '7890' });
    assert.equal(bare.removed, 0);
    assert.equal(bare.pendingConfirm, true);
    assert.equal(bare.events.length, 1);
    assert.equal(store.countAll(), 1);

    const gone = forget({ store, index, cfg, query: '7890', confirm: true });
    assert.equal(gone.removed, 1);
    assert.equal(store.countAll(), 0);
    assert.equal(store.countVectors(), 0);
    assert.equal(store.countTombstones(), 1);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('prune needs the token unless forced', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  try {
    const { id } = store.insertMemory({ content: '一条很久以前的冷记忆，关于旧的压缩参数', kind: 'turn', memoryCfg: cfg.memory });
    const longAgo = new Date(Date.now() - 400 * 86_400_000).toISOString();
    store.mem.prepare('UPDATE memories SET tier = ?, reinforced_at = ?, last_access_at = NULL WHERE id = ?').run('cold', longAgo, id);

    const preview = prunePreview({ store, cfg, olderThanDays: 90 });
    assert.equal(preview.total, 1);
    assert.ok(preview.token.length >= 8);

    const bad = pruneApply({ store, index, cfg, olderThanDays: 90, token: 'nope' });
    assert.equal(bad.ok, false);
    assert.equal(store.countAll(), 1);

    const good = pruneApply({ store, index, cfg, olderThanDays: 90, token: preview.token });
    assert.equal(good.ok, true);
    assert.equal(good.removed, 1);
    assert.equal(store.countAll(), 0);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('orphan vectors are pruned', () => {
  const { dir, cleanup } = tmp();
  const store = new Store({ dataDir: dir, dimensions: 1024, model: 'BAAI/bge-m3', scopeId: 'default' });
  try {
    const { id } = store.insertMemory({
      occurredAt: new Date().toISOString(),
      localDate: localDate(new Date()),
      kind: 'note',
      userText: '孤儿向量测试',
      assistantText: '',
      content: '孤儿向量测试',
      sessionId: null,
      scopeId: 'default',
      source: 'manual',
    });
    assert.equal(store.setVector(id, hashVector('孤儿向量测试', 1024)), true);
    assert.equal(store.countVectors(), 1);

    // 绕过 deleteMemory 直接删记忆行，模拟迁移中断留下的半截数据
    store.mem.prepare('DELETE FROM memories WHERE id = ?').run(id);
    assert.equal(store.countVectors(), 1);
    assert.equal(store.pruneOrphanVectors(), 1);
    assert.equal(store.countVectors(), 0);
  } finally {
    store.close();
    cleanup();
  }
});
test('legacy two-file layout folds into the single database', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  let store = openStore(dir, cfg);
  let a;
  let b;
  try {
    a = store.insertMemory({ content: '第一条记忆：周一要交报告', kind: 'turn', memoryCfg: cfg.memory });
    b = store.insertMemory({ content: '第二条记忆：周四回访客户', kind: 'turn', memoryCfg: cfg.memory });
    store.setVector(a.id, hashVector('第一条记忆', 8));
  } finally {
    store.close();
  }

  // 造一个老版本留下的独立向量库
  const legacy = new DatabaseSync(join(dir, 'vectors.sqlite3'));
  legacy.exec(`
    CREATE TABLE vectors (
      memory_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, model TEXT NOT NULL,
      dimensions INTEGER NOT NULL, updated_at TEXT NOT NULL, vector BLOB NOT NULL
    ) STRICT;
  `);
  const vec = hashVector('第二条记忆', 8);
  legacy
    .prepare('INSERT INTO vectors VALUES (?,?,?,?,?,?)')
    .run(b.id, 'default', 'fake', 8, new Date().toISOString(), new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength));
  legacy.close();

  store = openStore(dir, cfg);
  try {
    assert.equal(existsSync(join(dir, 'vectors.sqlite3')), false, 'legacy file should be moved away');
    assert.ok(existsSync(join(dir, 'legacy')), 'legacy backup folder exists');
    assert.equal(store.countVectors(), 2);
    assert.equal(store.countAll(), 2);
    assert.equal(store.getMemory(b.id).embedding_status, 'ok');
  } finally {
    store.close();
    cleanup();
  }
});

test('scattered store imports into the unified library and purges cleanly', () => {
  const target = tmp();
  const source = tmp();
  const cfg = makeCfg(target.dir);
  const srcStore = openStore(source.dir, cfg);
  try {
    srcStore.insertMemory({ content: '重复的一条：代理走 127.0.0.1:7890', kind: 'turn', memoryCfg: cfg.memory });
    const uniq = srcStore.insertMemory({ content: '只在这个散落库里的一条：打印机驱动路径', kind: 'note', memoryCfg: cfg.memory });
    srcStore.setVector(uniq.id, hashVector('打印机', 8));
  } finally {
    srcStore.close();
  }

  const store = openStore(target.dir, cfg);
  try {
    store.insertMemory({ content: '重复的一条：代理走 127.0.0.1:7890', kind: 'turn', memoryCfg: cfg.memory });

    const dry = importFromPath({ db: store.db, path: source.dir, targetScopeId: 'default', dimensions: 8, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.imported, 1);
    assert.equal(store.countAll(), 1, 'dry run writes nothing');

    const res = importFromPath({ db: store.db, path: source.dir, targetScopeId: 'default', dimensions: 8 });
    assert.equal(res.imported, 1);
    assert.equal(res.duplicates, 1);
    assert.equal(res.vectors, 1);
    assert.equal(store.countAll(), 2);
    assert.equal(store.countVectors(), 1);

    // 目录里还有别的东西时不许整目录删
    writeFileSync(join(source.dir, 'notes.txt'), 'keep me');
    assert.equal(purgeStoreDir(source.dir).ok, false);
    rmSync(join(source.dir, 'notes.txt'));
    assert.equal(purgeStoreDir(source.dir).ok, true);
    assert.equal(existsSync(source.dir), false);
  } finally {
    store.close();
    target.cleanup();
    source.cleanup();
  }
});

// ---------- 整理：翻页 / 批删 / 合并 / 候选裁剪 ----------

function seed(store, items) {
  return items.map((it, i) => store.insertMemory({
    kind: 'turn',
    content: it.content,
    userText: it.content,
    scopeId: 'default',
    source: it.source ?? 'auto',
    importance: it.importance,
    pinned: it.pinned,
    occurredAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
    localDate: `2026-01-${String(1 + i).padStart(2, '0')}`,
    embeddingStatus: 'pending',
  }).id);
}

test('listEntries pages, filters and reports totals', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    seed(store, [
      { content: '关于代理端口 7890 的配置说明' },
      { content: '关于知识库根目录在 F 盘的记录文档' },
      { content: '关于知识库备份策略的另一条说明' },
    ]);

    const page1 = listEntries({ store, limit: 2, offset: 0 });
    assert.equal(page1.total, 3);
    assert.equal(page1.count, 2);
    assert.equal(page1.hasMore, true);

    const page2 = listEntries({ store, limit: 2, offset: 2 });
    assert.equal(page2.count, 1);
    assert.equal(page2.hasMore, false);

    const hit = listEntries({ store, keyword: '知识库' });
    assert.equal(hit.total, 2);

    assert.equal(listEntries({ store, tier: 'cold' }).total, 0);
  } finally {
    store.close();
    cleanup();
  }
});

test('forgetMany removes a batch atomically and clears vectors', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  try {
    const ids = seed(store, [
      { content: '第一条要删除的记忆内容' },
      { content: '第二条要删除的记忆内容' },
      { content: '第三条要保留的记忆内容' },
    ]);
    for (const id of ids) store.setVector(id, hashVector('x' + id, cfg.embedding.dimensions), 'fake');
    assert.equal(store.countVectors(), 3);

    const out = forgetMany({ store, index, ids: [ids[0], ids[1], ids[0], 'mem-not-exist'] });
    assert.equal(out.removed, 2);
    assert.equal(store.countAll(), 1);
    assert.equal(store.countVectors(), 1);
    assert.equal(store.countTombstones(), 2);

    // 空输入不该碰库
    assert.equal(forgetMany({ store, index, ids: [] }).removed, 0);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('merge rewrites the representative in place and drops the other sources', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const ids = seed(store, [
      { content: '代理端口是 7890，备用 7897' },
      { content: '代理走本地 127.0.0.1，端口 7890' },
      { content: '无关的第三方内容' },
    ]);

    // 少于两条不给合并
    const bad = await mergeMemories({ store, index, embedder, cfg, ids: [ids[0]], content: 'x' });
    assert.equal(bad.ok, false);

    // dry-run 不写库
    const dry = await mergeMemories({ store, index, embedder, cfg, ids: [ids[0], ids[1]], content: '合并正文', dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(store.countAll(), 3);

    const out = await mergeMemories({
      store, index, embedder, cfg,
      ids: [ids[0], ids[1]],
      content: '本地代理指向 127.0.0.1:7890，备用 7897',
    });
    assert.equal(out.ok, true);
    // 代表条目就地改写，只删掉其余源条目：不再另写一条新的置顶条目
    assert.equal(out.removed, 1);
    assert.equal(store.countAll(), 2); // 改写的代表 + 1 条无关的
    assert.equal(store.countTombstones(), 1);

    const merged = store.getMemory(out.id);
    assert.match(merged.content, /7890/);
    assert.equal(merged.source, 'merge');
    assert.equal(merged.pinned, 0);
    assert.equal(merged.embedding_status, 'ok');
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('isShell only flags genuinely empty confirmations', () => {
  const base = { pinned: 0, source: 'auto', importance: 1 };
  assert.equal(isShell({ ...base, content: 'User: 弄好了吗\nAssistant: 弄好了' }), true);
  assert.equal(isShell({ ...base, content: 'User: 好的' }), true);
  assert.equal(isShell({ ...base, content: 'User: 嗯嗯' }), true);
  // 有实质内容的不许碰
  assert.equal(isShell({ ...base, content: 'User: 把代理端口改成 7890\nAssistant: 改好了，重启后生效' }), false);
  // 手记的和 pinned 的一律不动
  assert.equal(isShell({ ...base, pinned: 1, content: 'User: 好的' }), false);
  assert.equal(isShell({ ...base, source: 'manual', content: 'User: 好的' }), false);
});

test('clusterBySimilarity groups duplicates and spares distinct rows', () => {
  const v = (n) => Float32Array.from(n);
  const vecs = [
    { id: 'a', vec: v([1, 0, 0, 0]), chars: 10 },
    { id: 'b', vec: v([0.99, 0.02, 0, 0]), chars: 20 }, // 与 a 近重复，字数更多
    { id: 'c', vec: v([0, 1, 0, 0]), chars: 30 },
    { id: 'd', vec: v([0, 0, 1, 0]), chars: 40 },
  ];
  const out = clusterBySimilarity({ vecs, threshold: 0.92 });
  assert.equal(out.clusters.length, 1);
  assert.equal(out.clusters[0].size, 2);
  assert.equal(out.clusters[0].rep, 'b'); // 代表取字数最多的
  assert.ok(out.clusters[0].minScore >= 0.92);

  // 同一个簇在低阈值下也只是同一簇，不会把无关的连进来
  const loose = clusterBySimilarity({ vecs, threshold: 0.5 });
  assert.equal(loose.clusters.length, 1);

  assert.equal(cosine(v([1, 0]), v([1, 0])), 1);
  assert.equal(cosine(v([1, 0]), v([0, 1])), 0);
  assert.equal(cosine(null, v([1, 0])), 0);
});

test('tidyScan separates auto tier from candidate tier', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    const ids = seed(store, [
      { content: 'User: 弄好了吗\nAssistant: 弄好了' },          // 空壳
      { content: '代理端口 7890 的说明条目' },
      { content: '代理端口 7890 的另一条说明' },
    ]);
    // 前两条给近乎相同的向量，第三条独立
    store.setVector(ids[1], Float32Array.from([1, 0, 0, 0, 0, 0, 0, 0]), 'fake');
    store.setVector(ids[2], Float32Array.from([0.999, 0.01, 0, 0, 0, 0, 0, 0]), 'fake');

    const out = tidyScan({ store });
    assert.equal(out.ok, true);
    assert.equal(out.summary.shells, 1);
    assert.equal(out.summary.clusters, 1);
    assert.equal(out.clusters[0].size, 2);
    assert.ok(out.clusters[0].minScore >= 0.78);

    // 锚点：未设置 → 全库；写入后能被读回来
    assert.equal(readAnchor({ store }), '');
    writeAnchor({ store, at: '2026-02-01T00:00:00.000Z' });
    assert.equal(readAnchor({ store }), '2026-02-01T00:00:00.000Z');
  } finally {
    store.close();
    cleanup();
  }
});

test('未配置 embedding 时不得把整库向量判成「别家模型」', () => {
  const { dir, cleanup } = tmp();
  try {
    const s1 = new Store({ dataDir: dir, dimensions: 1024, model: 'qwen-ish', scopeId: 'default' });
    const { id } = s1.insertMemory({
      occurredAt: new Date().toISOString(),
      localDate: localDate(new Date()),
      kind: 'note',
      userText: '未配置时不应误判',
      assistantText: '',
      content: '未配置时不应误判',
      sessionId: null,
      scopeId: 'default',
      source: 'manual',
      embeddingStatus: 'ok',
    });
    s1.setVector(id, hashVector('未配置时不应误判', 1024));
    s1.close();

    // model 为空 = 没配 embedding：不能把「没配」当成「换了模型」，否则整库打回 pending
    const s2 = new Store({ dataDir: dir, dimensions: 1024, model: '', scopeId: 'default' });
    assert.equal(s2.countVectors(), 1);
    assert.equal(s2.db.prepare("SELECT count(*) AS n FROM memories WHERE embedding_status = 'pending'").get().n, 0);
    s2.close();

    // 真换了模型才该打回 pending 重嵌
    const s3 = new Store({ dataDir: dir, dimensions: 1024, model: 'other-model', scopeId: 'default' });
    assert.equal(s3.db.prepare("SELECT count(*) AS n FROM memories WHERE embedding_status = 'pending'").get().n, 1);
    s3.close();
  } finally {
    cleanup();
  }
});

test('state 条目带过期天数，rule 永不自动过期', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    const state = store.insertMemory({
      content: '示例项目 当前版本 0.7.7', kind: 'turn', source: 'extracted',
      memoryClass: 'state', anchor: '示例项目', staleAfterDays: 90,
      memoryCfg: { ...cfg.memory, state_stale_days: 90 },
    });
    const rule = store.insertMemory({
      content: '用户偏好大白话解释', kind: 'turn', source: 'extracted',
      memoryClass: 'rule', anchor: '用户', staleAfterDays: 0,
      memoryCfg: { ...cfg.memory, state_stale_days: 90 },
    });
    const s = store.getMemory(state.id);
    const r = store.getMemory(rule.id);
    assert.equal(s.memory_class, 'state');
    assert.equal(s.stale_after_days, 90);
    assert.equal(s.anchor, '示例项目');
    assert.equal(r.memory_class, 'rule');
    assert.equal(r.stale_after_days, 0);
    // state 半衰期取配置的 state 值，而不是 turn 的 45 天
    assert.equal(s.half_life_days, 60);
  } finally {
    store.close();
    cleanup();
  }
});

test('sweep 把超期的 state 标记过期并降冷；召回默认跳过它', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const { id } = store.insertMemory({
      content: '示例项目 当前版本 0.7.2，缓存位于 D:\\Demo\\Data\\cache',
      kind: 'turn', source: 'extracted', memoryClass: 'state', anchor: '示例项目',
      staleAfterDays: 10, updatedAt: old, now: old,
      memoryCfg: { ...cfg.memory, state_stale_days: 10, state_archive_days: 180 },
    });
    const out = store.sweep({ memoryCfg: { ...cfg.memory, state_stale_days: 10, state_archive_days: 180 } });
    assert.equal(out.staleNow, 1);
    const row = store.getMemory(id);
    assert.ok(row.stale_since);
    assert.equal(row.tier, 'cold');

    // 有向量时召回也不该把它带出来（过期状态比没有更糟）
    store.setVector(id, hashVector(row.content, cfg.embedding.dimensions));
    index.set(id, hashVector(row.content, cfg.embedding.dimensions));
    const res = await recallForPrompt({
      store, index, embedder, cfg, query: '示例项目 版本缓存', limit: 5,
    });
    assert.equal(res.count, 0);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('updateMemory 原地改写保留 id，并刷新正文与向量', async () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  const index = new VectorIndex(cfg.embedding.dimensions, { preferWorker: false });
  const embedder = new FakeEmbedder(cfg.embedding.dimensions);
  try {
    const { id } = store.insertMemory({
      content: '示例项目 当前版本 0.6.1', kind: 'turn', source: 'extracted',
      memoryClass: 'state', anchor: '示例项目', staleAfterDays: 90,
    });
    const out = await updateMemory({
      store, index, embedder, cfg,
      id, content: '示例项目 当前版本 0.7.7',
    });
    assert.equal(out.ok, true);
    assert.equal(out.id, id);
    assert.equal(out.contentChanged, true);
    const row = store.getMemory(id);
    assert.equal(row.content, '示例项目 当前版本 0.7.7');
    assert.equal(row.embedding_status, 'ok');
    assert.ok(row.updated_at);
    // 旧正文的 sha 不该再占用唯一索引：旧值可以正常作为一条新记录写回
    const back = store.insertMemory({
      content: '示例项目 当前版本 0.6.1', kind: 'turn', source: 'extracted',
    });
    assert.equal(back.inserted, true);
    assert.equal(store.countAll(), 2);
  } finally {
    index.close();
    store.close();
    cleanup();
  }
});

test('整理候选按 anchor 聚组，不依赖余弦恰好够高', () => {
  const { dir, cleanup } = tmp();
  const cfg = makeCfg(dir);
  const store = openStore(dir, cfg);
  try {
    store.insertMemory({
      content: '示例工具 安装于 D:\\Demo\\Tool-v0.6.2', kind: 'turn', source: 'extracted',
      memoryClass: 'state', anchor: '示例工具', staleAfterDays: 90,
    });
    store.insertMemory({
      content: '示例工具 的 GUI 语言是硬编码的，改不了中文', kind: 'turn', source: 'extracted',
      memoryClass: 'rule', anchor: '示例工具', staleAfterDays: 0,
    });
    store.insertMemory({
      content: '与 示例工具 无关的一条', kind: 'turn', source: 'extracted',
    });
    const cand = buildCandidates({ store, cfg: { ...cfg, tidy: { threshold: 0.99 } } });
    const anchorGroup = cand.groups.find((g) => g.reason === 'anchor' && g.anchor === '示例工具');
    assert.ok(anchorGroup);
    assert.equal(anchorGroup.ids.length, 2);
  } finally {
    store.close();
    cleanup();
  }
});

test('裁决输出解析：容忍 ```json 包裹、前后拼接，过滤非法操作', () => {
  const text = '```json\n{"ops":[{"op":"merge","ids":["a","b"],"content":"合并","class":"rule","anchor":"X","confidence":0.9},{"op":"delete","ids":["c"]}]}\n```';
  const ops = parseAdjudication(text);
  assert.equal(ops.length, 1);
  assert.equal(ops[0].op, 'merge');
  assert.equal(ops[0].memoryClass, 'rule');
  assert.equal(ops[0].anchor, 'X');
  const two = parseAdjudication('{"ops":[{"op":"merge","ids":["a","b"],"content":"合并","confidence":0.9}]}\n{"ops":[]}');
  assert.equal(two.length, 1);
});

test('合并/拆分门禁：丢了路径或数字的提案覆盖率不足，不许落地', () => {
  const src = '示例项目 存档在 D:\\Demo\\Data\\data\\7952987A\\saves，版本 0.7.7，指南基于 0.5.5。';
  const lossy = '示例项目 当前版本 0.7.7，升级时原地覆盖即可。';
  const faithful = '示例项目 当前版本 0.7.7；存档在 D:\\Demo\\Data\\data\\7952987A\\saves，指南基于 0.5.5。';
  assert.ok(valueCoverage(src, lossy) < 0.9);
  assert.ok(valueCoverage(src, faithful) >= 0.9);
});

test('历史条目启发式分类：规矩与状态分开，锚点取标题附近最早命中', () => {
  const r1 = classifyRow({ content: '用户偏好：脚本一律 UTF-8，禁止自带压缩库' }, {});
  assert.equal(r1.memoryClass, 'rule');
  assert.equal(r1.staleAfterDays, 0);
  const r2 = classifyRow({ content: '示例工具 安装于 D:\\Demo\\Tool-v0.6.2，缓存从旧版本拷来 v0.6.2' }, { memory: { state_stale_days: 90 } });
  assert.equal(r2.memoryClass, 'state');
  assert.equal(r2.anchor, '示例工具');
  assert.equal(r2.staleAfterDays, 90);
});
