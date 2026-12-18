// 提炼层：复用主对话模型（base_url / apiKey / model），独立请求，输出结构化条目数组。
// 零第三方依赖：宿主 settings.yaml 只用一个极简 YAML 子集解析器读。
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnvText } from './config.mjs';
import { createHttpTransport } from './http.mjs';
import { withAiLock } from './ai-lock.mjs';
import { loadPromptTemplate, resolvePromptPath } from './prompt-file.mjs';

const TYPES = new Set(['preference', 'fact', 'decision', 'correction']);
const CLASSES = new Set(['rule', 'state']);
// 提炼超时：CPU 推理的本地/自建端点慢，30s 不够，给到 2 分钟
// 提炼一次的真实耗时在 2 核机器上是 10~20 秒。原来给 120 秒，等于允许一个
// 卡住的请求把自己的车道占满两分钟——现在两条车道分开，但也没必要给这么长。
const TIMEOUT_MS = 30000;
const TEMPERATURE = 0.2;
// 推理型模型会先烧 reasoning token，给够余量，别让正文被截成空串。
// 慢机器（CPU 推理）可用 capture.max_tokens 压低上限，既省等待也防跑飞。
const MAX_TOKENS = 2048;

function readText(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

function unquote(value) {
  return String(value ?? '').trim().replace(/^["']|["']$/g, '');
}

/**
 * 解析 $DSH_HOME/settings.yaml 里 llm-pi-ai.providers.<name> 的
 * apiKeyEnv / baseURL / api / models[].id。
 * 切块解析而不是按固定缩进：宿主重排缩进（2 或 4 空格）也认，块内出现
 * baseURL / apiKeyEnv / models 之一才算 provider，避免把 headers、compat 子对象认成 provider。
 */
export function readHostProviders(settingsPath) {
  const lines = String(readText(settingsPath)).split(/\r?\n/).map((raw) => raw.replace(/\s+#.*$/, ''));
  const start = lines.findIndex((line) => /^\s*providers\s*:/.test(line));
  if (start < 0) return {};

  const blocks = [];
  let current = null;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    // 回到顶层键（缩进 0）就说明 providers 段结束了
    if (/^\S/.test(line) && !/^\s*-\s/.test(line)) break;
    const head = line.match(/^(\s{2,10})([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:\s*$/);
    if (head && (!current || head[1].length <= current.indent)) {
      current = { name: head[2], indent: head[1].length, body: [] };
      blocks.push(current);
      continue;
    }
    if (current) current.body.push(line);
  }

  const out = {};
  for (const block of blocks) {
    const body = block.body.join('\n');
    if (!/baseURL|apiKeyEnv|models/.test(body)) continue; // 子对象不是 provider
    const entry = { apiKeyEnv: '', baseURL: '', api: '', models: [] };
    for (const line of block.body) {
      const kv = line.match(/^\s+([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.+?)\s*$/);
      if (kv) {
        const [, key, value] = kv;
        if (key === 'apiKeyEnv') entry.apiKeyEnv = unquote(value);
        else if (key === 'baseURL') entry.baseURL = unquote(value);
        else if (key === 'api') entry.api = unquote(value);
        continue;
      }
      const modelId = line.match(/^\s*-\s*id\s*:\s*(.+?)\s*$/);
      if (modelId) entry.models.push(unquote(modelId[1]));
    }
    out[block.name] = entry;
  }
  return out;
}

function resolveApiKey(name, cfg, env) {
  if (!name) return '';
  if (env[name]) return String(env[name]);
  const envFile = parseEnvText(readText(cfg.files?.env ?? join(cfg.dshHome ?? '', '.env')));
  if (envFile[name]) return envFile[name];
  // 宿主把凭证引用平铺在 .credentials.yaml 的 refs: 段里
  const creds = readText(cfg.files?.credentials ?? join(cfg.dshHome ?? '', '.credentials.yaml'));
  const refsAt = creds.search(/^refs\s*:/m);
  if (refsAt >= 0) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const hit = creds.slice(refsAt).match(new RegExp(`^\\s{2}${escaped}\\s*:\\s*(.+?)\\s*$`, 'm'));
    if (hit) return unquote(hit[1]);
  }
  return '';
}

/**
 * provider 解析顺序：模型归属优先，其次主对话当前 provider，最后唯一 provider。
 * 每次 flush 都重新解析，settings.yaml 改了立刻生效，不缓存。
 * @param selection 主对话的 {provider, model}，来自 agent/pre-step 的 modelSelection
 */
export function resolveLlmConfig({ cfg, selection = null, env = process.env }) {
  const inherit = !cfg.capture?.model || cfg.capture.model === 'inherit';
  // 支持 capture 直接配独立端点（不走主对话与 settings.yaml）
  if (!inherit && cfg.capture?.base_url) {
    const apiKey = cfg.capture.api_key || cfg.api_key || '';
    if (!apiKey) return { ok: false, error: 'capture.base_url 已配置但缺少 api_key' };
    return {
      ok: true,
      url: `${String(cfg.capture.base_url).replace(/\/+$/, '')}/chat/completions`,
      apiKey,
      model: String(cfg.capture.model),
      max_tokens: Number(cfg.capture.max_tokens) || 0,
      timeoutMs: Math.max(5000, Number(cfg.capture.timeout_ms) || TIMEOUT_MS),
      extra_body: cfg.capture.extra_body ?? null,
      api: 'openai-completions',
    };
  }
  const settings = cfg.files?.settings ?? join(cfg.dshHome ?? '', 'settings.yaml');
  const providers = readHostProviders(settings);
  const names = Object.keys(providers);
  if (!names.length) return { ok: false, error: `宿主 LLM provider 未找到：${settings}` };

  const wantModel = String((inherit ? selection?.model : cfg.capture.model) ?? '');
  // ① 这个模型名属于哪个 provider：覆盖成别家模型时也能找到正确的网关和凭证
  const owner = wantModel
    ? names.find((name) => providers[name].models.includes(wantModel))
    : undefined;
  // ② 主对话当前的 provider
  const declared = selection?.provider && providers[selection.provider] ? selection.provider : undefined;
  // ③ 只有一个 provider 且拿不到主对话选择时，才用它兜底
  const only = !wantModel && !selection?.provider && names.length === 1 ? names[0] : undefined;

  const providerName = owner ?? declared ?? only;
  if (!providerName) {
    const why = selection?.provider
      ? `主对话 provider "${selection.provider}" 不在 ${settings} 的 llm-pi-ai.providers 里（内置账号登录的 provider 由宿主内部 catalog 描述，插件读不到它的 baseURL 和凭证）`
      : `拿不到主对话的 provider/model，也无法从 ${settings} 推断`;
    return { ok: false, error: `${why}；请把 capture.model 设成已配置 provider 下的模型名` };
  }

  const provider = providers[providerName];
  const model = wantModel || provider.models[0] || '';
  if (!provider.baseURL) return { ok: false, error: `provider ${providerName} 缺 baseURL` };
  if (!model) return { ok: false, error: '拿不到主对话 model，也无法从 provider 推断' };

  const apiKey = resolveApiKey(provider.apiKeyEnv, cfg, env);
  if (!apiKey) return { ok: false, error: `缺少凭证 ${provider.apiKeyEnv}` };
  return {
    ok: true,
    url: `${provider.baseURL.replace(/\/+$/, '')}/chat/completions`,
    apiKey,
    model,
    max_tokens: Number(cfg.capture?.max_tokens) || 0,
    timeoutMs: Math.max(5000, Number(cfg.capture?.timeout_ms) || TIMEOUT_MS),
    extra_body: cfg.capture?.extra_body ?? null,
    provider: providerName,
    api: provider.api,
  };
}

// 提炼 prompt 的兜底副本：文件读不到时用它，保证功能不至于全废。
// 真正生效的是 prompts/extract.md（改文件即生效，不用重启）。
const FALLBACK_PROMPT = {
  system: [
    '你是记忆提炼器。只依据【本次待提炼的对话原文】产出条目，不解释、不寒暄、不照抄。',
    '【入库门槛】不是所有对话都值得写进长期记忆。入库标准：几个月后读到它，还能影响某次决定或做法（偏好、长期事实、拍板结论、纠错教训）。只是让对话显得完整的，一律不要——拿不准该不该记，就不记。这批一轮产出 0 条是完全正常的结局，大多数对话本来就只该产出 0 条。',
    '与库内记忆的重复与冲突由向量判重裁决，你不需要查重；但同一主题若已在库里，写全即可，不因为「像旧条目」就刻意少写。',
    '【禁止提取清单】',
    '寒暄应答、追问与指代、纯问句、情绪吐槽、助手自己的汇报与讲解。',
    '「用户+动词」的过程叙述一律不要（用户质疑/指出/提出/询问/希望/说明/要求/确认…）——那是「发生过什么」，不是结论。',
    '只对本次任务有效的临时指令（这次改哪、这次测什么、这次看哪个会话）。',
    '本次任务里产生的中间产物、临时方案与一次性结论（本次命名/路径/脚本/参数/样例文本/排错步骤，任务做完即失效）。',
    '【提取】只认四类：用户偏好/习惯；长期事实（路径、账号、约定、禁令）；拍板决定；用户的纠错结论。',
    '每条必须离开本次对话仍然成立：写「用户偏好 X」「本项目约定 Y」，不写「用户要求助手做 Z」。',
    '【两类，必须区分】class=rule：长期稳定的规矩（偏好、约定、禁令、拍板结论），永不自动过期；class=state：会变的当前状态（项目版本、路径、账号、开关、当前计划、进度），必须写清当前值，默认 90 天后视为过期。',
    '同一 anchor 的 state 只写「当前值」，不要写历史链路；旧值由入库判定处理。',
    '每条给 anchor：项目名/人名/主题的短标签（如 示例项目、某主题），没有就留空字符串。',
    'state 可给 stale_after_days（正整数天数；短周期计划 14~30，常规状态 90）；rule 一律 0。',
    '句式示意（只示意句式，严禁把这些句子当内容输出）：✗「用户质疑了某个数值异常」→ ✓「用户偏好 A 方案，理由是不需要额外依赖」。',
    '【合并与粒度】粒度按「一条 = 一个主题的一份完整档案」，不按「一句话一个事实」（以下 ✓✗ 均为句式示意，严禁照抄）：',
    '✗ 零散错误：「A 项目在路径 P」＋「A 项目约定一」＋「A 项目约定二」＋「A 项目构建用脚本 S」',
    '✓ 正确合并：「A 项目（路径 P）约定：编码一律 UTF-8；改动必须实际渲染截图确认；构建走脚本 S，先删旧包再重打」',
    '✗ 反向错误：把「A 项目的玩法」和「A 项目的构建流程」硬塞进同一条——不同侧面拆成不同条目，各自按主题归拢。',
    '结构 = 锚点（项目名/人名/主题）＋分号串联的同类要点。同一主题的多条要点必须并成一条，禁止一件小事一条。',
    '【长度】rule 单条以 150~250 字为常态区间，硬上限 400 字；state 单条 100~200 字，硬上限 250 字。到上限还有内容没说完，说明这是两个主题，按主题拆成两条，绝不靠截断丢信息、也不靠无限追加堆成一条。全批通常 1～4 条。',
    '产出 0～5 条。宁可少而完整，不要多而零碎；合并后仍不值入库门槛的，直接舍弃。',
    '没有可提取内容时输出 {"items":[]}。只输出 JSON：',
    '{"items":[{"content":"一句话记忆","type":"preference|fact|decision|correction","class":"rule|state","anchor":"项目名或主题短标签","stale_after_days":0}]}',
  ].join('\n'),
  user: [
    '【本次待提炼的对话原文】',
    '{{turns}}',
  ].join('\n'),
};

/**
 * 提炼 prompt：只发原文与约束；与库内记忆是否重复由入库前的向量判重裁决。
 * 模板优先从 prompts/extract.md 读（按 mtime 缓存，改完即生效），读不到用内置兜底。
 */
export function buildPrompt({ turns, cfg = null, logger = null }) {
  const lines = turns.map(
    (t) => `turn ${t.turnId} [${t.role}]: ${String(t.text).replace(/\s+/g, ' ').trim()}`,
  );
  const template = loadPromptTemplate(resolvePromptPath(cfg?.capture?.prompt_file), { logger })
    ?? FALLBACK_PROMPT;
  const user = template.user.split('{{turns}}').join(lines.join('\n'));
  return [
    { role: 'system', content: template.system },
    { role: 'user', content: user },
  ];
}

/**
 * 默认传输：原生 socket 直连（见 lib/http.mjs 的说明，不能用 globalThis.fetch）。
 */
async function doPost(connection, payload, transport, timeoutMs) {
  // 与 embedding 各走各的车道：提炼可能跑十几秒，不能把召回堵在后面。
  // （曾经共用一条链，结果提炼卡在网络重置上时，召回每回合都要等满预算）
  const res = await withAiLock(() => transport(connection.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${connection.apiKey}`,
    },
    body: JSON.stringify(payload),
    // 传输层只认 init.timeoutMs（第三个参数是历史签名，传了也不生效）
    timeoutMs,
  }, timeoutMs), 'extract');
  if (res.ok) return { ok: true, status: res.status, body: await res.text() };
  return { ok: false, status: res.status, detail: (await res.text().catch(() => '')).slice(0, 200) };
}

/**
 * 通用的 OpenAI 兼容 chat 调用：提炼与批量整理共用同一条通道、同一套重试。
 * @returns {Promise<string>} 助手正文
 */
export async function callChat({
  connection, messages,
  transport = createHttpTransport({ timeoutMs: TIMEOUT_MS }),
  timeoutMs = connection?.timeoutMs || TIMEOUT_MS,
  maxTokens = 0, temperature = TEMPERATURE, jsonMode = true,
}) {
  const payload = {
    model: connection.model,
    messages,
    temperature,
    max_tokens: Number(maxTokens) > 0
      ? Number(maxTokens)
      : Number(connection.max_tokens) > 0
        ? Number(connection.max_tokens)
        : MAX_TOKENS,
    stream: false,
  };
  if (jsonMode) payload.response_format = { type: 'json_object' };
  // 网关/模型的私有参数（如 chat_template_kwargs.enable_thinking=false）：
  // 推理型模型默认会先烧几千 token 思考，结构化输出的任务不需要。
  if (connection.extra_body && typeof connection.extra_body === 'object' && !Array.isArray(connection.extra_body)) {
    Object.assign(payload, connection.extra_body);
  }
  let res = await doPost(connection, payload, transport, timeoutMs);
  // 部分网关不认 json_object：去掉该字段再试一次，仍是同一批内容
  if (!res.ok && res.status === 400 && /response_format|json_object/i.test(res.detail)) {
    const { response_format, ...plain } = payload;
    res = await doPost(connection, plain, transport, timeoutMs);
  }
  if (!res.ok) throw new Error(`extractor HTTP ${res.status}: ${res.detail}`);
  let json;
  try {
    json = JSON.parse(res.body);
  } catch (err) {
    throw new Error(`extractor response is not JSON: ${err?.message ?? err}`);
  }
  const choice = json?.choices?.[0];
  const message = choice?.message ?? {};
  // 推理型模型可能把正文写进 reasoning_content，content 留空。
  // 只把 reasoning 当兜底：它常是「思考过程」，不是最终答案。
  const text = typeof message.content === 'string' && message.content.trim()
    ? message.content
    : typeof message.reasoning_content === 'string'
      ? message.reasoning_content
      : typeof message.reasoning === 'string'
        ? message.reasoning
        : '';
  if (!text) {
    const usage = json?.usage ?? {};
    throw new Error(
      `extractor returned no content (finish_reason=${choice?.finish_reason ?? '-'}, `
      + `completion_tokens=${usage.completion_tokens ?? '-'})`,
    );
  }
  return text;
}

export async function callExtractor({
  connection, messages, transport = createHttpTransport({ timeoutMs: TIMEOUT_MS }), timeoutMs,
}) {
  const text = await callChat({
    connection, messages, transport, timeoutMs: timeoutMs ?? connection?.timeoutMs ?? TIMEOUT_MS,
  });
  return parseItems(text);
}

/** 兼容顶层数组 [] 与对象包装 {"items":[...]}；空数组是合法输出 */
export function parseItems(text) {
  const s = String(text ?? '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '')
    .trim();
  let parsed;
  try {
    parsed = JSON.parse(s);
  } catch (err) {
    throw new Error(`extractor JSON parse failed: ${err?.message ?? err}`);
  }
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : Array.isArray(parsed?.memories)
        ? parsed.memories
        : null;
  if (!arr) throw new Error('extractor output is not an item array');
  return arr
    .filter((x) => x && typeof x.content === 'string' && x.content.trim())
    .map((x) => {
      const cls = CLASSES.has(x.class) ? x.class : (CLASSES.has(x.memory_class) ? x.memory_class : 'rule');
      const days = Number(x.stale_after_days);
      const anchor = String(x.anchor ?? '').replace(/\s+/g, ' ').trim().slice(0, 48);
      return {
        content: x.content.trim(),
        type: TYPES.has(x.type) ? x.type : 'fact',
        memoryClass: cls,
        anchor: anchor || null,
        staleAfterDays: cls === 'state' && Number.isFinite(days) && days > 0 ? days : 0,
        confidence: Number.isFinite(Number(x.confidence))
          ? Math.min(1, Math.max(0, Number(x.confidence)))
          : 0,
        sourceTurnIds: Array.isArray(x.source_turn_ids)
          ? x.source_turn_ids.filter((n) => Number.isFinite(Number(n))).map(Number)
          : [],
      };
    });
}
