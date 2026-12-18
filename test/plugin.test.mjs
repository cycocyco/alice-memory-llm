import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { apply } from '../index.mjs';
import { Store } from '../lib/store.mjs';

function makeCtx() {
  const hooks = {};
  const tools = {
    register(tool) {
      tools[tool.name] = tool;
    },
  };
  return {
    hooks,
    tools,
    on(event, fn) {
      (hooks[event] ??= []).push(fn);
    },
  };
}

/** 本机假网关：只认 /chat/completions，回一条固定的提炼结果 */
function startFakeGateway(items) {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify({ items }) } }],
        usage: { completion_tokens: 42 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, calls, port: server.address().port }));
  });
}

test('钉住注入开关：关掉后 pre-step 不再带钉住条目，运行时切换立即生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-pin-'));
  const prevDir = process.env.ALICE_MEMORY_DATA_DIR;
  const prevHome = process.env.DSH_HOME;
  const prevCfg = process.env.ALICE_MEMORY_CONFIG;
  process.env.ALICE_MEMORY_DATA_DIR = dir;
  process.env.ALICE_MEMORY_CONFIG = join(dir, 'no-local-config.json');
  process.env.DSH_HOME = dir;

  try {
    const ctx = makeCtx();
    apply(ctx, { log_level: 'error', recall: { enabled: 'first' }, capture: { idleMs: 600000 } });

    // 记一条并置顶
    const saved = await ctx.tools.alice_memory_save.execute({ text: '本项目约定：脚本一律 UTF-8 编码' });
    assert.equal(saved.ok, true);
    const pinned = await ctx.tools.alice_memory_tidy.execute({ action: 'pin', ids: [saved.id], apply: true });
    assert.equal(pinned.applied, true);

    const step = (session) => ctx.hooks['agent/pre-step'][0](
      { agent: { session: { id: session } } },
      async () => ({
        kind: 'enter',
        messages: [{ role: 'user', content: [{ type: 'text', text: '帮我看看这个项目的构建脚本怎么写' }] }],
      }),
    );
    const blockText = (out) => extractBlockText(out);

    // 默认（config pinned_inject 未设 = 开）：首轮注入带钉住条目
    const first = await step('s1');
    assert.equal(first.messages.length, 2);
    assert.match(blockText(first), /【钉住的规矩】/);
    // 同会话第二轮不再注入
    assert.equal((await step('s1')).messages.length, 1);

    // 关掉开关：新会话也不带钉住条目（meta 运行时覆盖，立即生效）
    const off = await ctx.tools.alice_memory_tidy.execute({ action: 'pin-inject', on: false });
    assert.equal(off.applied, true);
    assert.match(off.summary, /关闭/);
    const closed = await step('s2');
    assert.equal(closed.messages.length, 1, '开关关闭后钉住条目不再随行');

    // 状态查询
    const status = await ctx.tools.alice_memory_tidy.execute({ action: 'pin-inject' });
    assert.match(status.summary, /关/);
    assert.match(status.summary, /运行时开关/);

    // 再打开：立即恢复随行
    await ctx.tools.alice_memory_tidy.execute({ action: 'pin-inject', on: true });
    const reopened = await step('s3');
    assert.equal(reopened.messages.length, 2);
    assert.match(blockText(reopened), /【钉住的规矩】/);

    await ctx.hooks.dispose[0]();
  } finally {
    if (prevDir === undefined) delete process.env.ALICE_MEMORY_DATA_DIR;
    else process.env.ALICE_MEMORY_DATA_DIR = prevDir;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.ALICE_MEMORY_CONFIG;
    else process.env.ALICE_MEMORY_CONFIG = prevCfg;
    for (let i = 0; i < 3; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        break;
      } catch (err) {
        if (i === 2) console.warn(`temp dir left behind: ${dir} (${err.code})`);
        else await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});

function extractBlockText(out) {
  const last = out.messages.at(-1);
  const part = Array.isArray(last?.content) ? last.content[0] : last?.content;
  return typeof part?.text === 'string' ? part.text : String(part ?? '');
}

test('plugin apply wires hooks and tools, extracts a batch on idle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-plugin-'));
  const prevDir = process.env.ALICE_MEMORY_DATA_DIR;
  const prevHome = process.env.DSH_HOME;
  const prevKey = process.env.ALICE_MEMORY_API_KEY;
  const prevCfg = process.env.ALICE_MEMORY_CONFIG;
  const gateway = await startFakeGateway([{
    content: '决定：给项目 README 补上安装说明和隐私声明',
    type: 'decision',
    confidence: 0.9,
    source_turn_ids: [1],
  }]);

  process.env.ALICE_MEMORY_DATA_DIR = dir;
  // 隔离本机 config.json：不隔离的话，开发机上的 base_url/model 会把提炼请求
  // 直接发去真实网关，假网关收到 0 次调用，测试就变成了「看本机配置脸色」
  process.env.ALICE_MEMORY_CONFIG = join(dir, 'no-local-config.json');
  // 断网：不给 embedding key，向量留 pending；提炼走本机假网关
  process.env.DSH_HOME = dir;
  process.env.ALICE_MEMORY_API_KEY = '';
  writeFileSync(join(dir, 'settings.yaml'), [
    'llm-pi-ai:',
    '  providers:',
    '    local:',
    '      apiKeyEnv : LOCAL_KEY',
    '      api : openai-completions',
    `      baseURL : http://127.0.0.1:${gateway.port}/v1`,
    '      models:',
    '        - id : fake/chat',
    '',
  ].join('\n'));
  writeFileSync(join(dir, '.env'), 'LOCAL_KEY=k\n');

  try {
    const ctx = makeCtx();
    apply(ctx, { log_level: 'error', capture: { idleMs: 30 } });

    assert.ok(ctx.hooks['agent/pre-step']?.length, 'pre-step hook registered');
    assert.ok(ctx.hooks['session/event']?.length, 'session hook registered');
    assert.ok(ctx.hooks.dispose?.length, 'dispose hook registered');
    for (const name of ['alice_memory_save', 'alice_memory_recall', 'alice_memory_forget', 'alice_memory_prune']) {
      assert.ok(ctx.tools[name], `${name} registered`);
    }

    // pre-step: 没命中也要原样放行，同时把主模型选择交给提炼层
    const decision = {
      kind: 'enter',
      messages: [{ role: 'user', content: [{ type: 'text', text: '这是一句没有记忆命中过的随机问题' }] }],
    };
    const out = await ctx.hooks['agent/pre-step'][0](
      { agent: { session: { id: 's1' } }, modelSelection: { provider: 'local', model: 'fake/chat' } },
      async () => decision,
    );
    assert.equal(out.kind, 'enter');
    assert.equal(out.messages.length, 1);

    // 一轮消息只入池；空闲 debounce 后才由 LLM 提炼落库
    const events = ctx.hooks['session/event'][0];
    events({ id: 's1' }, {
      type: 'user/message',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把这个项目的 README 补上安装说明和隐私声明' }] },
    });
    events({ id: 's1' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '好，先写安装再看隐私那节。' }] } },
    });
    events({ id: 's1' }, { type: 'turn/end', data: {} });

    await new Promise((r) => setTimeout(r, 400));

    assert.equal(gateway.calls.length, 1, '提炼请求真的发出了');
    assert.equal(gateway.calls[0].body.model, 'fake/chat');
    assert.equal(gateway.calls[0].url, '/v1/chat/completions');

    const store = new Store({ dataDir: dir, dimensions: 1024, model: 'BAAI/bge-m3', scopeId: 'default' });
    try {
      assert.equal(store.countAll(), 1);
      const row = store.exportAll()[0];
      assert.equal(row.memory_type, 'decision');
      assert.match(row.content, /README/);
      assert.equal(row.user_text, null, '不存原文');
      assert.equal(row.assistant_text, null, '不存原文');
      assert.equal(row.source, 'extracted');
      assert.equal(row.embedding_status, 'pending'); // 没 key，等 backfill
    } finally {
      store.close();
    }

    // 工具：回想 + 忘掉
    const recalled = await ctx.tools.alice_memory_recall.execute({ query: 'README 安装说明' });
    assert.equal(recalled.ok, true);

    const pruned = ctx.tools.alice_memory_prune.execute({ older_than_days: 30 });
    assert.equal(pruned.ok, true);
    assert.equal(pruned.preview, true);
    assert.equal(typeof pruned.token, 'string');

    await ctx.hooks.dispose[0]();
  } finally {
    if (prevDir === undefined) delete process.env.ALICE_MEMORY_DATA_DIR;
    else process.env.ALICE_MEMORY_DATA_DIR = prevDir;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    if (prevKey === undefined) delete process.env.ALICE_MEMORY_API_KEY;
    else process.env.ALICE_MEMORY_API_KEY = prevKey;
    if (prevCfg === undefined) delete process.env.ALICE_MEMORY_CONFIG;
    else process.env.ALICE_MEMORY_CONFIG = prevCfg;
    gateway.server.close();
    await new Promise((r) => setTimeout(r, 100));
    // Windows 上临时目录偶尔报 EPERM（句柄释放比 unlink 慢一拍），两遍清 + 最终降级为警告
    for (let i = 0; i < 3; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        break;
      } catch (err) {
        if (i === 2) console.warn(`temp dir left behind: ${dir} (${err.code})`);
        else await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});

test('原地维护：recall 自带 id，发现事实不符直接用 save 带 id 更正，不新建条目', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'alice-inplace-'));
  const prevDir = process.env.ALICE_MEMORY_DATA_DIR;
  const prevHome = process.env.DSH_HOME;
  const prevCfg = process.env.ALICE_MEMORY_CONFIG;
  process.env.ALICE_MEMORY_DATA_DIR = dir;
  process.env.DSH_HOME = dir;
  process.env.ALICE_MEMORY_CONFIG = join(dir, 'no-local-config.json');
  try {
    const ctx = makeCtx();
    apply(ctx, { log_level: 'error', capture: { enabled: false }, recall: { enabled: false } });
    // 更新能力已并入 save：不再单独注册 alice_memory_update
    assert.equal(ctx.tools.alice_memory_update, undefined);
    assert.match(ctx.tools.alice_memory_save.description, /原地更正/);
    assert.match(ctx.tools.alice_memory_recall.description, /alice_memory_save/);

    const saved = await ctx.tools.alice_memory_save.execute({ text: '示例项目 当前版本 0.7.7' });
    assert.equal(saved.ok, true);
    const recalled = await ctx.tools.alice_memory_recall.execute({ query: '示例项目 版本' });
    assert.equal(recalled.ok, true);
    assert.ok(recalled.items.some((i) => i.id === saved.id), '默认返回 items，带 id');
    assert.match(recalled.context, new RegExp(saved.id));
    const shown = ctx.tools.alice_memory_recall.output.render({ query: '示例项目 版本' }, recalled)
      .map((b) => b.text).join('\n');
    assert.match(shown, /维护提示/);
    assert.match(shown, new RegExp(saved.id));

    // 顺着线索核对后发现版本已是 0.7.8：带同一 id 原地更正
    const upd = await ctx.tools.alice_memory_save.execute({ id: saved.id, text: '示例项目 当前版本 0.7.8' });
    assert.equal(upd.ok, true);
    assert.equal(upd.updated, true);
    assert.equal(upd.id, saved.id);

    const store = new Store({ dataDir: dir, dimensions: 1024, model: 'BAAI/bge-m3', scopeId: 'default' });
    try {
      assert.equal(store.countAll(), 1, '仍然只有同一条线索，没有新建 V2');
      const row = store.getMemory(saved.id);
      assert.equal(row.content, '示例项目 当前版本 0.7.8');
      assert.equal(row.stale_since, null);
    } finally {
      store.close();
    }
    await ctx.hooks.dispose[0]();
  } finally {
    if (prevDir === undefined) delete process.env.ALICE_MEMORY_DATA_DIR; else process.env.ALICE_MEMORY_DATA_DIR = prevDir;
    if (prevHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prevHome;
    if (prevCfg === undefined) delete process.env.ALICE_MEMORY_CONFIG; else process.env.ALICE_MEMORY_CONFIG = prevCfg;
    // Windows 上句柄释放比 unlink 慢一拍，照其它用例一样重试
    for (let i = 0; i < 4; i += 1) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        break;
      } catch (err) {
        if (i === 3) console.warn(`temp dir left behind: ${dir} (${err.code})`);
        else await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});