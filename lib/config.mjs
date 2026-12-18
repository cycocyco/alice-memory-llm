// 配置解析：默认值 ← config.json ← config.local.json ← 插件配置(DSH) ← 环境变量
// 任何机器路径都靠运行时推导，源码里不出现绝对路径。
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export const DEFAULTS = {
  data_dir: '', // 留空 → $DSH_HOME/alice-memory
  scope_id: 'default',
  // 不预设任何向量服务商：装好就能跑（退回纯关键词召回），要语义召回自己填。
  api_key_env: 'EMBEDDING_API_KEY',
  api_key: '',
  embedding: {
    url: '',
    model: '',
    dimensions: 1024,
    timeout_ms: 3500,
    max_input_chars: 2000,
    batch: 16,
  },
  search: {
    query_prefix: 'task: question answering | query: ',
    doc_prefix: 'title: none | text: ',
    min_score: 0.5,
    vector_weight: 1.0,
    lexical_weight: 0.35,
    rrf_k: 60,
    // 查询侧嵌入输入上限：跨境 embedding 耗时线性于长度，整段用户消息又长又糊
    query_max_chars: 400,
    candidate_multiplier: 4,
    cold_wake: true, // hot+warm 命中不足时，让 worker 扫全库补刀
    cold_scan_budget_ms: 900,
    cold_scan_cap: 200000,
  },
  recall: {
    // 三态：true = 每轮注入；'first' = 每个会话只注入一次；false = 关闭（靠工具按需取）
    enabled: true,
    // 钉住条目是否随「一次注入」那轮带出。运行时可用 tidy 的 pin-inject 随时切换（meta 覆盖，不用重启）
    pinned_inject: true,
    limit: 3,
    timeout_ms: 6000,
    max_chars: 400,
    // 已过期的 state 条目默认不进自动注入；显式 recall 可以带 include_stale 强制看
    include_stale: false,
    // 注入路径的强化系数。0 = 只看不升温，避免自动注入把热度自己刷到 cap
    inject_reinforce_gain: 0,
    marker: '[memory]',
    instruction: '(请在对话中自然融入这些历史信息，无需刻意声明你在翻看记忆)',
    labels: { user: 'User', assistant: 'Assistant' },
  },
  capture: {
    enabled: true,
    idleMs: 600000,           // 空闲 debounce，默认 10 分钟
    model: 'inherit',         // 复用主对话模型；可填具体模型名覆盖
    maxDailyExtractions: 50, // 每日 LLM 提炼次数上限
    timeout_ms: 120000,       // 推理型模型会先烧 reasoning token，30s 常不够
    extra_body: {},           // 网关/模型私有参数，如 chat_template_kwargs.enable_thinking=false
    max_tokens: 0,            // 提炼输出上限；0 = 用内置默认 2048。慢机器可压低
    max_turns_per_extract: 0, // 每批最多送几轮；0 = 不限制。慢机器建议 4~8
    embed_retry_minutes: 5,  // 保留：补向量 backfill 定时器
    // 入池截断：提炼目标在用户侧，助手长回复与贴进来的长日志都是纯噪音
    max_turn_chars: { user: 500, assistant: 200 },
    // 入库前向量判重：近重复直接跳；同话题相似条数超上限视为已覆盖，不再进
    dedup: { enabled: true, near_dup: 0.9, supersede_floor: 0.75, similar_floor: 0.75, similar_max: 3 },
  },
  // 定期批量裁决：模型看「同锚点/同主题的成组条目」，决定合并、就地拆分、过期。
  // manual 条目不参与；事实值覆盖率不足或置信度不够就不动。
  tidy: {
    auto_hours: 12,        // 0 = 关闭定时整理
    auto_apply: true,      // false = 只出报告，等人拍板
    min_confidence: 0.8,
    threshold: 0.78,       // 向量相似度候选线（成组交给模型判断）
    max_entry_chars: 400,  // 超过这个长度的条目列为「该拆分」候选
    max_ops: 20,           // 一轮最多落地几个操作，防模型一次大改
    max_groups: 12,        // 一轮最多看几组候选（一次只喂一组，避免模型写长分析）
    max_longs: 6,          // 一轮最多看几条超长条目
    max_tokens: 6144,
  },
  memory: {
    // 分层比例：按热度分位切层，随库规模自适应（100 条也有 100 条的冷热）
    hot_ratio: 0.2,
    warm_ratio: 0.3,
    // 索引容量是性能旋钮，与分层无关：按热度取前 N 条进向量索引
    index_capacity: 15000,
    hot_max: 3000,
    warm_max: 12000,
    // 半衰期（天）。0 表示不衰减
    half_life_days: 45,
    half_life: { task: 3, turn: 45, preference: 365, manual: 0, state: 60 },
    // 带日期的状态条目：多久后标记过期、过期多久后归档（退出召回候选）
    state_stale_days: 90,
    state_archive_days: 180,
    hot_in: 0.6,
    hot_out: 0.4,
    warm_in: 0.3,
    warm_out: 0.15,
    reinforce_base: 1.0,
    reinforce_gain: 0.25,
    reinforce_cap: 6.0,
    // 墓碑回收：只用于「删掉的别再被重新捕捉」，过期即清，否则只涨不降
    tombstone_keep_days: 30,
    sweep_hours: 6,
    archive_after_days: 0, // 0 = 永不归档
    prefer_worker: true,
  },
  redact: true,
  log_level: 'info',
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge(base, ...layers) {
  const out = isPlainObject(base) ? { ...base } : {};
  for (const layer of layers) {
    if (!isPlainObject(layer)) continue;
    for (const [k, v] of Object.entries(layer)) {
      out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
    }
  }
  return out;
}

function readJsonIfExists(file) {
  try {
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 极简 .env 解析，只为拿密钥；不写回环境变量表 */
export function parseEnvText(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const at = trimmed.indexOf('=');
    if (at <= 0) continue;
    const key = trimmed.slice(0, at).trim();
    const value = trimmed.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

export function readEnvFiles(home) {
  const out = {};
  for (const file of [join(home, '.env'), join(PLUGIN_DIR, '.env')]) {
    try {
      if (!existsSync(file)) continue;
      Object.assign(out, { ...parseEnvText(readFileSync(file, 'utf8')), ...out });
    } catch {
      // 读不到就当没有，最后会报缺密钥
    }
  }
  return out;
}

export function resolveDshHome(env = process.env) {
  if (env.DSH_HOME) return env.DSH_HOME;
  if (env.DSH_DATA_DIR) return env.DSH_DATA_DIR;
  const base = env.USERPROFILE || env.HOME || homedir();
  return join(base, '.dsh');
}

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * @param {object} [pluginConfig] 从 cordis.patch.yml 传进来的配置
 * @param {object} [options] { env, now }
 */
export function loadConfig(pluginConfig = {}, options = {}) {
  const env = options.env ?? process.env;
  const home = resolveDshHome(env);
  const envFile = readEnvFiles(home);

  const explicit = env.ALICE_MEMORY_CONFIG ? resolve(env.ALICE_MEMORY_CONFIG) : '';
  const files = explicit
    ? [explicit]
    : [join(PLUGIN_DIR, 'config.json'), join(PLUGIN_DIR, 'config.local.json')];
  const fileLayers = files.map(readJsonIfExists).filter(Boolean);

  const merged = deepMerge(DEFAULTS, ...fileLayers, pluginConfig);

  // 环境变量覆盖（最高优先级）
  if (env.ALICE_MEMORY_DATA_DIR) merged.data_dir = env.ALICE_MEMORY_DATA_DIR;
  if (env.ALICE_MEMORY_SCOPE) merged.scope_id = env.ALICE_MEMORY_SCOPE;
  if (env.ALICE_MEMORY_LOG_LEVEL) merged.log_level = env.ALICE_MEMORY_LOG_LEVEL;
  if (env.ALICE_MEMORY_EMBEDDING_URL) merged.embedding.url = env.ALICE_MEMORY_EMBEDDING_URL;
  if (env.ALICE_MEMORY_MODEL) merged.embedding.model = env.ALICE_MEMORY_MODEL;
  if (env.ALICE_MEMORY_DIMENSIONS) merged.embedding.dimensions = num(env.ALICE_MEMORY_DIMENSIONS, 1024);
  if (env.ALICE_MEMORY_MIN_SCORE) merged.search.min_score = num(env.ALICE_MEMORY_MIN_SCORE, 0.5);
  if (env.ALICE_MEMORY_RECALL_LIMIT) merged.recall.limit = num(env.ALICE_MEMORY_RECALL_LIMIT, 3);

  const dataDir = merged.data_dir
    ? (isAbsolute(merged.data_dir) ? merged.data_dir : resolve(PLUGIN_DIR, merged.data_dir))
    : join(home, 'alice-memory');

  const cfg = {
    ...merged,
    dataDir,
    dshHome: home,
    // 单文件库：正文和向量同库，只有一个 sqlite 文件
    files: {
      db: join(dataDir, 'memories.sqlite3'),
      settings: join(home, 'settings.yaml'),
      env: join(home, '.env'),
      credentials: join(home, '.credentials.yaml'),
    },
    configSource: explicit || fileLayers.length ? files.filter(existsSync) : [],
  };

  // 数值兜底，防止配置文件手滑写出 NaN
  cfg.embedding.dimensions = Math.max(64, Math.round(num(cfg.embedding.dimensions, 1024)));
  cfg.embedding.timeout_ms = Math.max(500, Math.round(num(cfg.embedding.timeout_ms, 3500)));
  cfg.embedding.batch = Math.max(1, Math.round(num(cfg.embedding.batch, 16)));
  cfg.search.min_score = Math.min(1, Math.max(-1, num(cfg.search.min_score, 0.5)));
  cfg.recall.limit = Math.max(1, Math.round(num(cfg.recall.limit, 3)));
  cfg.recall.timeout_ms = Math.max(500, Math.round(num(cfg.recall.timeout_ms, 6000)));
  cfg.memory.hot_max = Math.max(0, Math.round(num(cfg.memory.hot_max, 3000)));
  cfg.memory.warm_max = Math.max(0, Math.round(num(cfg.memory.warm_max, 12000)));
  cfg.capture.idleMs = Math.max(1, Math.round(num(cfg.capture.idleMs, 600000)));
  cfg.capture.maxDailyExtractions = Math.max(1, Math.round(num(cfg.capture.maxDailyExtractions, 50)));
  cfg.capture.timeout_ms = Math.max(5000, Math.round(num(cfg.capture.timeout_ms, 120000)));
  cfg.tidy.auto_hours = Math.max(0, num(cfg.tidy.auto_hours, 12));
  cfg.tidy.min_confidence = Math.min(1, Math.max(0, num(cfg.tidy.min_confidence, 0.8)));
  cfg.tidy.threshold = Math.min(1, Math.max(0.3, num(cfg.tidy.threshold, 0.78)));
  cfg.tidy.max_entry_chars = Math.max(100, Math.round(num(cfg.tidy.max_entry_chars, 400)));
  cfg.tidy.max_ops = Math.max(1, Math.round(num(cfg.tidy.max_ops, 20)));
  cfg.memory.state_stale_days = Math.max(1, Math.round(num(cfg.memory.state_stale_days, 90)));
  cfg.memory.state_archive_days = Math.max(0, Math.round(num(cfg.memory.state_archive_days, 180)));

  // 入池截断：数字配置则两角色同限，对象配置按角色取
  const caps = cfg.capture.max_turn_chars;
  if (caps === undefined || caps === null || typeof caps === 'number') {
    const n = Math.round(num(caps, 0));
    cfg.capture.max_turn_chars = n >= 1
      ? { user: n, assistant: n }
      : { user: 500, assistant: 200 };
  } else {
    const clampCap = (v, fb) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 1 ? Math.round(n) : fb;
    };
    cfg.capture.max_turn_chars = {
      user: clampCap(caps.user, 500),
      assistant: clampCap(caps.assistant, 200),
    };
  }
  // 入库前向量判重 + 软覆盖
  const dd = cfg.capture.dedup;
  cfg.capture.dedup = {
    enabled: dd?.enabled !== false,
    near_dup: Math.min(1, Math.max(0, num(dd?.near_dup, 0.9))),
    // 命中它就分流「真重复 / 值被改写」，而不是一律当重复丢掉；缺省跟 similar_floor 走
    supersede_floor: Math.min(1, Math.max(0, num(dd?.supersede_floor, num(dd?.similar_floor, 0.75)))),
    similar_floor: Math.min(1, Math.max(0, num(dd?.similar_floor, 0.75))),
    similar_max: Math.max(0, Math.round(num(dd?.similar_max, 3))),
  };

  // 密钥：环境变量 > .env > 配置文件明文（不推荐）
  const keyName = cfg.api_key_env || 'EMBEDDING_API_KEY';
  cfg.embedding.apiKey = env[keyName] || envFile[keyName] || (cfg.api_key ? String(cfg.api_key) : '');

  return cfg;
}

/** 给 CLI 用：没有密钥时提前说清楚，而不是等 HTTP 401 */
/** 配置里到底填齐了没有：url / model / key 三者缺一，向量通道就不工作 */
export function embeddingReady(cfg) {
  return Boolean(cfg?.embedding?.url && cfg?.embedding?.model && cfg?.embedding?.apiKey);
}

/** 给 CLI 用：没有密钥时提前说清楚，而不是等 HTTP 401 */
export function describeConfig(cfg) {
  const ready = embeddingReady(cfg);
  return {
    dataDir: cfg.dataDir,
    scopeId: cfg.scope_id,
    model: ready ? `${cfg.embedding.model} (${cfg.embedding.dimensions}d)` : 'not configured (keyword-only recall)',
    apiKey: ready ? `set (${cfg.embedding.apiKey.length} chars via ${cfg.api_key_env})` : 'MISSING',
    configSource: cfg.configSource,
  };
}
