# 架构与实现细节

本文档记录 `alice-memory-llm` 的底层运行机制、存储结构、模型解析链路与开发测试规范。快速上手与常用配置请见 [README.md](./README.md)。

---

## 一、提炼管线与设计决策

```
消息进入
  → 粗筛（撤销命令 / 斜杠命令 / 纯应答词 / 纯标点 emoji / 自产文本 / 过短输入）
  → 通过则进内存池 pendingTurns（带轮次号，不落盘）
        ↓
  一轮对话结束 → 起闲置计时（每条新消息都会重置）
        ↓
  静默满 idleMs → 取 turnId > lastProcessedTurnId 的已完成轮次（原文按角色截断入池）
        ↓
  LLM 提炼（独立请求，固定规则前置吃满缓存，只输出结构化条目）
        ↓
  向量判重与三态分流（NOOP 丢弃 / REPLACE 软覆盖旧条 / ADD 放行）
        ↓
  SQLite 单事务：写条目 + 软覆盖标记 + 推进游标 + 记一次提炼（全成功才提交）
        ↓
  发状态事件 memory-capture:start / :success / :failed（Cordis 事件，仅供宿主侧订阅）
```

几个刻意的设计决定：

- **只处理已完成的轮次。** assistant 还在生成时到点触发，不会截断，那一轮留到下次。
- **失败静默重试，游标不动。** 断网、超时、JSON 解析失败、DB 报错，一律回滚，下次空闲自动重提。失败也计一次额度，否则解析一直失败就会每 10 分钟重试到天亮。
- **空数组是合法输出。** 没值得记的就 `[]`，照样推进游标、照样报 `count=0`，不硬凑。
- **只存条目，不存原文。** 池里的原文不落盘，进程一崩就丢，接受这个损失，不做启动补提，也不做崩溃恢复。
- **没有串行队列。** 提炼请求走独立通道，绝不跟主对话请求排队。

### 软覆盖与向量判重（三态分流）

已有记忆不进提炼提示词，提示词成本不随记忆库变大而变贵。提炼结果在入库前先算向量，与热区/温区索引比对：

- **高相似且有词法话题交集（`NOOP` / `REPLACE`）**：通过确定性值标记对比（数字、路径、开关词等）判断——值标记相同则判为真重复丢弃（`NOOP`）；值标记不同（如偏好变更）则对旧条目写入 `superseded_by` 软覆盖标记，新条目正常入库（`REPLACE`）。
- **同话题超量**：相似度 `≥ similar_floor` 的条数超过 `similar_max` 时不再进库。
- **灰区与兜底**：落在灰区的条目先放行入库，交由 `alice_memory_tidy` 定期扫描兜底合并；`embedding` 挂了整道闸放行（fail-open），不因判重服务异常而丢记忆。

### prompt 结构

固定规则与约束前置（`system`），动态对话原文 `{{turns}}` 放在末尾，以尽可能复用推理后端的 KV / Prefix Cache：

- **禁止提取**：寒暄、应答词、追问、纯问句、情绪表达；「用户+动词」的过程叙述；只对本次任务有效的临时指令。
- **只认四类**：`preference`（偏好/习惯）、`fact`（长期事实）、`decision`（拍板决定）、`correction`（纠错结论）。
- **输出格式**：`{"items":[{"content":"一句话记忆","type":"preference|fact|decision|correction","class":"rule|state","anchor":"主题短标签","stale_after_days":0}]}`。class/anchor 语义见第五节。

---

## 二、召回与分层热度

```
用户这轮的话（'first' 模式下先过短输入/纯应答闸门，不消耗首轮名额）
   └─ embed（带超时预算，超长粘贴与代码块先骨架化截断）
        ├─ hot + warm 内存扫描（SharedArrayBuffer + worker 线程）
        ├─ FTS5 全文（始终跑，兜住精确词与术语）
        └─ 命中不足 → worker 扫全库冷层
   └─ RRF 融合 → 过滤已覆盖条目 → 热度与置顶微调 → MMR 话题去重 → 注入上下文
```

- **热度不进 SQL。** 存 `heat0 / reinforced_at / half_life_days`，衰减在 JS 里现算。
- **分层与滞回。** `hot_max` 3000、`warm_max` 12000，超了按热度往下压；双阈值滞回（hot 进 0.6 / 出 0.4，warm 进 0.3 / 出 0.15）。
- **只有真的被注入上下文才强化。** 候选集里没用上的不加热度；自动注入路径默认不刷热度。

实测（Windows 11 / Node 26 / 1 万条 × 1024 维）：热区向量扫描 20–30ms、FTS5 约 3ms、端到端召回 289ms，大头是 embedding 网络往返（200–380ms）。

---

## 三、数据表结构、脱敏与隐私

**一个数据目录只有一个库文件**：`<data_dir>/memories.sqlite3`，WAL 模式。正文、向量、墓碑、FTS 全在同一个 SQLite 里，单事务写入。

`memories` 表在本支线新增两列：

| 列 | 说明 |
| --- | --- |
| `memory_type` | `preference` / `fact` / `decision` / `correction`，手工 `remember` 为 `NULL`（覆盖时视为通配） |
| `extract_meta` | JSON：`confidence` 和 `source_turn_ids` |

`source` 列区分来源：`extracted`（本版提炼）、`manual`（手动记）、`auto`（主线规则捕获的历史行）。

**两处会出网**：
1. **embedding**：正文会发给你配的 embedding 服务商。不想外发就换本地模型，或把 `embedding.url` 指到自己的网关。
2. **提炼请求**：会给你的模型网关发一次独立请求，请求体里带待提炼的对话原文（仅过路，不落盘）。

**脱敏**：入库前会擦 `sk-`、`ghp_`、`github_pat_`、`xoxb-`、`AKIA`、`Bearer`、JWT、长 hex、base64 块、`-----BEGIN ... PRIVATE KEY-----`。

---

## 四、`inherit` 模型解析链路

默认 `capture.model = "inherit"`，含义是「跟当前主对话一样」。三层来源：

| 要什么 | 从哪来 | 什么时候读 |
| --- | --- | --- |
| provider 和 model | `agent/pre-step` 事件里的 `modelSelection` | **每一轮**都刷新 |
| `baseURL` 和凭证变量名 | `$DSH_HOME/settings.yaml` 的 `llm-pi-ai.providers.<provider>` | **每次提炼**重新读盘，不缓存 |
| 真实密钥 | 环境变量 → `$DSH_HOME/.env` → `$DSH_HOME/.credentials.yaml` 的 `refs:` | 每次提炼 |

- 在 GUI 里换模型，下一轮提炼跟着换；手改 `settings.yaml` 里的 `baseURL` 不用重启立刻生效。
- 写死具体模型名（如 `capture.model = "workbuddy/hy4free"`）时，插件会按模型名去 `providers` 里找归属，网关和凭证一起跟着换；也可直接配 `capture.base_url` 走独立端点。
- 主模型不在 `providers` 里就明确报错，不会把 key 发到错的网关。

---

## 五、记忆分层、过期与批量裁决（v4）

自由文本单层记忆用久了会碎片化、互相矛盾——项目版本会变成多条快照并存。v4 起：

### 5.1 两类条目 + 锚点

| 字段 | 说明 |
| --- | --- |
| `memory_class` | `rule` = 长期稳定的规矩（偏好/约定/禁令/拍板结论），永不自动过期；`state` = 会变的当前状态（版本/路径/账号/开关/进度） |
| `anchor` | 项目名/人名/主题的短标签，整理时按它聚组、召回时展示 |
| `stale_after_days` | state 多少天后视为过期（默认 90）；rule 恒为 0 |
| `stale_since` | 过期标记时间，一旦置上就不再自动恢复 |
| `updated_at` | 最后更新时间；补分类不刷它，原地改正文会刷 |

提炼 prompt 直接要求模型输出 `class / anchor / stale_after_days`；历史条目由
`classifyAll()` 用确定性关键词规则补标（文件名、路径、版本号等「状态信号」→ state）。

### 5.2 过期与召回

- `sweep()` 每次跑时检查 state：超过 `stale_after_days` → 标记 `stale_since`、强制降 cold；
  过期满 `state_archive_days`（默认 180）→ 归档。
- 召回永远排除 `archive`；`stale` 默认也排除（`recall.include_stale=false`），
  **过期的「当前值」比没有更糟**。显式 `alice_memory_recall` 带 `include_stale:true` 可翻旧账，注入时标「旧状态，可能已过期」。

### 5.3 原地维护：同一条线索不断更新，不再追加快照

- **写入口只有一个 `alice_memory_save`，靠 id 分流**：不带 id = 新增（用户说「记一下」）；
  带 `id` + `text` = 原地更正已有那条，保留 id/时间/置顶/来源，只改正文和可选元信息；
  正文变了才重算向量，并清掉 `stale_since`、刷新 `updated_at`。不再单独注册 `alice_memory_update`。
- **被动维护授权（1.8.2）**：记忆只是线索。模型沿着 recall 给的线索去核对事实（读文件、查版本、问用户）
  发现与刚查到的不符时，可直接调用 `alice_memory_save(id, text=当前正确完整正文)` 更正，无需先问用户、
  不要另记一条；没有核实或只是猜测就不改。只顺手处理自然遇到的不符，**不专门巡检、不额外核对**。
- **线索必须带 id**：`alice_memory_recall` 默认返回 items（含 id），渲染文本附「维护提示」；
  自动注入的上下文每条也带 `(id:mem-xxx)`，并在块尾附授权说明。
- `mergeMemories` 改为**把代表条目就地改成总结**，删掉其余源条目，不再另写一条新的置顶条目
  （那会把置顶比例越整理越高、id 断链）。置顶状态原样保留。

- 置顶只由用户明确要求：`alice_memory_save` 默认 `pinned=false`，`remember()` 只有显式传 `pinned:true` 才置顶；
  置顶也可用 `tidy action=pin` 单独操作。置顶条目不衰减、不参与冷热竞争，所以不能默认钉住。

### 5.4 批量裁决整理（`lib/adjudicate.mjs`）

- 候选 = 向量成簇（≥ `tidy.threshold`）+ **同 anchor 聚组** + 超长条目（> `max_entry_chars`）
  + 已过期状态。同 anchor 聚组解决「同一项目不同侧面余弦只有 0.4」判不出来的问题。
- 模型输出 ops：`merge`（并成一条完整档案）/ `update`（改当前值）/ `split`（超长且多主题）/
  `archive`（仅 state）。**一次只喂一个候选单元**：整库塞一个 prompt 时模型会写几千字分析、
  截断后吐不出 JSON；拆成单组 2~4 秒就稳定返回。
- 安全边界：manual / pinned 条目永不动；置信度 < `tidy.min_confidence` 不做；一轮最多 `max_ops` 个操作；
  不允许模型直接 delete（删除只来自 split 删源）。
- **事实值覆盖率门禁**：merge/split 落地前用 `valueCoverage()` 检查源文本里的路径、数字、
  ASCII 术语有多少还出现在新文本里；< 90% 直接拒绝。模型会润色式丢事实——实测一条项目状态被拆成
  3 条后丢掉了存档路径、指南文件名、遗留目录，之后补回并加了这道闸。
- 定时：`tidy.auto_hours`（默认 12h，0 关）；`tidy.auto_apply` 默认 true。也可用
  `alice_memory_tidy action=auto` 手动触发（默认只出提案，带 `apply=true` 才落地）。

### 5.5 提炼网关与模型兼容

- `capture.base_url / api_key / model` 走 OpenAI 兼容的 `/chat/completions`；
  `capture.model = "inherit"`（默认）跟随主对话模型，也可单独指定。
- `capture.timeout_ms` 默认 120s；`capture.extra_body` 是透传给网关的原样 JSON 字段，
  可用来传模型私有参数（例如某些推理模型的 `chat_template_kwargs.enable_thinking = false`）。
- 推理型模型默认会先烧几千 reasoning token，结构化输出任务建议关闭思考或调高 `max_tokens`。
- **坑**：无 User-Agent 的 POST 可能被部分 CDN/WAF 挂到超时再断连（GET 正常）。`lib/http.mjs` 已默认带 UA。
- **坑**：传输层只认 `init.timeoutMs`，`transport(url, init, timeoutMs)` 的第三个参数不生效——已在 doPost 里写入 init。

---

## 六、开发、测试与目录结构

```bash
node --test test/     # 全量单测，不联网
```

测试全程 mock：`FakeEmbedder` 给确定性 hash 向量，`test/extract.test.mjs` 用假 transport 模拟提炼，`test/plugin.test.mjs` 起本机 http 假网关跑端到端，`test/upgrade.test.mjs` 守 v2 双库升级路径。

```
index.mjs                 插件入口：hook 挂载、工具注册、定时器
cli.mjs                   命令行
lib/config.mjs            配置合并 + 路径与 key 解析
lib/http.mjs              原生 http/https 传输
lib/store.mjs             SQLite：建表、写入、检索、分层、清理
lib/migrate.mjs           单文件库收束：旧双库并库、散落库导入
lib/vector-index.mjs      热区连续缓冲 + worker 调度
lib/vector-worker.mjs     worker：热区扫描 + 冷层全库扫
lib/embedding.mjs         HTTP embedding（可换 Fake）
lib/search.mjs            RRF 融合 + MMR 去重
lib/recall.mjs            召回 + 超时降级
lib/heat.mjs              热度与分层
lib/capture.mjs           粗筛规则 + 向量 backfill
lib/pool.mjs              待提炼池、空闲 debounce、flush 编排
lib/extractor.mjs         主模型连接解析、提炼 prompt、JSON 解析
lib/dedup.mjs             入库前向量判重与三态分流，fail-open
lib/extraction-store.mjs  单事务写条目 + 游标 + 每日计数
lib/adjudicate.mjs        批量裁决整理、锚点聚组、事实值覆盖率门禁、确定性分类
```

### 为什么 HTTP 不用 `globalThis.fetch`

DSH 后端会把全局 `fetch` 换成自己的实现（`globalThis.fetch = carrierFetch`）。在它下面用 `fetch` 发提炼请求，会拿到 200 但解析不出 `choices[0].message.content`，日志表现为 `extractor returned no content`。因此 `lib/http.mjs` 直接用 `node:http` / `node:https` 原生 socket，绕开宿主替换。
