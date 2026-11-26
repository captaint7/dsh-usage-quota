# dsh-usage-quota 六项新功能：数据模型可行性研究

> 任务 t1 产出。研究日期：2026-11-24。基线：v1.0.1（git be9c291 + 未提交修复）。
> 本文只研究数据层，不改代码。所有「真实证据」均来自本机 `%USERPROFILE%\.dsh\sessions`
> 下的真实 DSH 会话日志与 `%LOCALAPPDATA%\dsh-usage-quota\ledger.jsonl`，样例已脱敏
>（消息正文、工具参数一律不摘录；会话 id 只截取前 13 位）。

---

## 1. 现有数据层 schema 摘要

### 1.1 账本文件（`ledger.jsonl`，追加式 JSONL，`v:1`）

每行写入时统一带 `v: 1`（`createLedgerWriter` 把 `{v, ...line}` 序列化）。
`loadLedger` 的校验是**「必需字段存在且合法」式白名单**：只检查列出的字段，
多余字段不检查、不剔除。这一点是第 4 节向后兼容方案的基础。

三类行：

| 行类型 | 判定 | 结构 | 说明 |
|---|---|---|---|
| usage 行 | 无 `meta`/`hist` | `{v, sessionId, seq, time, provider, model, kind, d}` | 账本体；`d` 为稀疏对象，只写 >0 的字段：`{requests, input, output, cacheRead, cacheWrite, reasoning}` |
| meta 行 | `meta === true` | `{v, meta, sessionId, title, cwd, createdAt, lastActive}` | 会话展示元数据；`applyMeta` 逐字段「存在才覆盖」，缺失字段不改动已有值 |
| hist 标记行 | `hist === true` | `{v, hist, sessionId, seq}` | 历史回填水位，只进 `histSeq`，不进 `lines` |

`kind` 现有取值（`foldEvent` + `llm/stream` 拦截器）：`step`（模型响应，
一响应一行）、`compaction`（压缩摘要/失败压缩）、`aux`（会话标题等目的标记的辅助调用）。

### 1.2 内存模型（`index.js apply()`）

- `lines[]`：全部 usage 行（回放 + 实时折叠），常驻内存。
- `sessions: Map<id, {id, title, cwd, createdAt, lastActive}>`：meta 汇聚结果，**不含任何父子/子会话字段**。
- 水位：`histSeq` / `lastSeq` / `ledgerLastSeq` / `liveFloor`，保证重启不重折叠（DEF-1 等）。
- 折叠入口：`foldEvent(event)` 只消费 3 类事件（`assistant/message` 带 model source、
  `compaction/summary`、`session/title-llm-request`）；实时通道 `session/event`，
  历史通道 `backfillSession()` 经 `sessionPersistence.open/read` 回放。

### 1.3 快照 API（`GET /usage-quota/api/snapshot`）

`buildSnapshot()` 每次请求全量 O(n) 重算（`aggregate()`）：

- `kpi: {today, total}`（本地日历日重置）；
- `dimensions: {day, month, model, provider, session}`：每个维度是 `rowOf()` 数组，
  行 = `{key, label, requests, input, cacheRead, cacheWrite, output, reasoning, models:[{key,label,...}]}`；
  **day / month 两个时间维度天然存在且已按 key 分桶**；
- `recent`：最近 60 行；`sessions`：meta 数组；`pressure`、`counts{lines, sessions, firstTime, lastTime}`。

另有 `intervalStats(providerId, start, end)`（index.js:643）已实现对**任意半开区间**
的 O(n) 求和——功能 6 的服务端区间原语已经存在。

### 1.4 真实账本规模（本机实测）

- 4,577 行 / ~1.0 MB / 53 个会话 / 覆盖 2026-11-21 ~ 2026-11-24（4 天）。
- usage 行 4,413（`step` 4,406、`aux` 6、`compaction` 1），meta 113 行，hist 标记 53 行。
- 结论：当前规模下全量 O(n) 聚合每次快照 <1ms 量级；即使一年重度使用涨到数十万行，
  单次区间过滤聚合仍是毫秒级，**性能不是功能 6 的门槛**（长期优化见 MISS-1，属另一议题）。

---

## 2. 真实会话日志字段证据（功能 4/5 的关键事实）

### 2.1 会话 header 携带父子血缘字段（v4 格式，权威）

会话日志首行为 header（`{"type":"session","version":4,...}`）。本机 54 个会话 header
键集合实测为：

```
type, version, id, createdAt, cwd, parentSession, isSeeded, origin, delegationDepth, agentPreset
```

- 47/54 带 `parentSession`（全部 `origin: "subagent"`、`delegationDepth: 1`）；
  7 个根会话无 `origin`/`parentSession`（`delegationDepth: 0`）。
- **48 个 parent 指针 100% 可在本机会话目录中找到对应会话实体，0 缺失、0 断链。**
- 脱敏样例（子会话 header，本机真实数据）：

```json
{"type":"session","version":4,"id":"033da96e-2c68-…(截断)","createdAt":1795484361002,
 "cwd":"D:\\Workspaces\\AIWorkspaces\\dsh-usage-quota",
 "parentSession":"session-26b1c0b3-1b54-…(截断)","isSeeded":false,
 "origin":"subagent","delegationDepth":1,"agentPreset":"standard"}
```

### 2.2 插件侧可见性（非凭空断言）

以下均为本机已安装插件的真实消费代码，证明 `session.header` 对插件暴露这些字段：

| 证据 | 位置（本机 node_modules） | 说明 |
|---|---|---|
| `session.header.parentSession` / `header.origin` | `@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js:92` | 官方子代理工具按 `origin==='subagent'` 取 `parentSession` |
| `snapshot?.header?.parentSession`（持久层快照） | `dsh-retrace/lib/lineage.js:42`、`lib/versioning.js:395` | **持久层 `persistence.list()` 返回的 header 也带 parentSession**，沿链向上遍历、带环保护 |
| `header.parentSession` 血缘链 | `@nanmicoder/dsh-agent-teams/lib/lineage.d.ts:31` | 「Ancestor session ids reachable through header.parentSession, nearest first」 |
| v3/v4 老格式兼容 | `dsh-log-contract/lib/contracts.js:171`（I2 条款） | v3/v4 头均可带 `parentSession`；血缘与 seedLength 是两件事 |

`dsh-usage-quota` 自己的 `backfillSession(snap.header)`（index.js:1005）拿到的就是
同一个 header 对象，因此 **功能 4 的关联字段获取路径现成**：`adoptMeta` /
`persistMeta` 处顺手把 `header.parentSession` 等写进 meta 行即可，无需新开文件、
无需直接读 `.dsh` 会话文件（插件设计红线：不碰他人文件）。

### 2.3 事件流可推导耗时 / 轮次 / 步骤（功能 5 的关键事实）

对真实子会话日志（372 个事件）逐帧解压（该文件为 ~200 个拼接 zstd 帧，
`zstdDecompressSync` 只解首帧——分析时用偏移逐帧解，**插件实现禁止这样读，
必须走 `sessionPersistence` API**）后的类型统计：

```
subagent/descriptor 1   turn/start 3    step/start 52    step/end 52
assistant/message 52    tool/call 68    tool/result 68   turn/end 3
user/message 9          job/registered 21  job/settled 21  …（其余略）
事件时间范围：2026-11-24T01:39:21Z → 02:03:40Z（≈24 min，含等待空闲）
```

关键结构事实（脱敏样例，真实字段名原样保留）：

```json
{"type":"turn/start","seq":6,"time":1795484361020,"data":{"turn":1}}
{"type":"step/start","seq":8,"time":1795484361134,"data":{"turn":1,"step":1}}
{"type":"tool/call","seq":18,"time":1795484365497,"data":{"turn":1,"step":1,"callId":"tool_…","name":"agent_teams_claim_task","arguments":"<脱敏>"}}
{"type":"assistant/message","seq":17,"time":1795484365496,"data":{"turn":1,"step":1,"usage":{"inputTokens":16531,"outputTokens":64,"totalTokens":17619,"cacheReadTokens":1024}}}
{"type":"turn/end","seq":171,"time":1795484833573,"data":{"turn":1,"reason":{"kind":"completed"}}}
{"type":"subagent/descriptor","seq":0,"time":…,"data":{"label":"agent-teams:usage-quota-audit:analyst","agentProvider":"kimi-coding","agentModel":"kimi-for-coding","agentReasoningEffort":"high"}}
```

- 每个事件都有**单调 `seq` 与 `time`（epoch ms）**——耗时、轮次、步骤全部可推导。
- `turn/start`（含 `data.turn` 序号）⇒ 轮次；`step/start`/`step/end` ⇒ 步骤；
  `tool/call` ⇒ 工具调用数；首末事件 `time` 差 ⇒ 会话耗时。
- `subagent/descriptor` 事件（子会话 seq 0 处）带 `label`/`agentProvider`/`agentModel`，
  是子对话树展示名的现成数据源。
- `user/message` 内容为正文（脱敏时不可摘录）；**账本与快照只应存计数，不存正文**，
  现状 foldEvent 也不碰正文，隐私边界保持。

---

## 3. 六项功能逐项可行性结论

| # | 功能 | 结论 | 证据与说明 |
|---|---|---|---|
| 1 | 模块收起/展开 | **可行（纯 UI）** | 快照结构无需任何变化；前端本地 state（建议 localStorage 持久化）即可。无数据层工作。 |
| 2 | 柱状/折线/走势/饼图 | **可行** | `dimensions.day` / `dimensions.month` 已按日/月分桶且带 models 子桶（饼图二级下钻也可用）；`counts.firstTime/lastTime` 已给时间轴范围。走势 = day 维按 key 排序后折线。**注意**：day 桶是本地日历日（`dayKey` 用本地时区），图表跨时区展示以快照 `timezone` 为准即可。 |
| 3 | 模块拖拽排序 | **可行（纯 UI）** | 同功能 1，纯 client.js 状态 + localStorage；**不要**进账本/config.json（配置是供应商配额语义，混排会污染）。 |
| 4 | 子对话树（父+子合计与明细） | **可行** | 关联字段 `header.parentSession` 真实存在且插件可见（§2.2 三处第三方消费代码为证）；本机 48/48 指针闭环。树由指针链式构建（child→parent 单向，建树需做环保护，参照 dsh-retrace 做法）；`delegationDepth` 可做多级缩进深度提示。展示名取自 meta.title + `subagent/descriptor.label`（待验证：非 subagent 来源的 origin 取值，本机只有 `subagent`/`undefined` 两类）。 |
| 5 | 耗时/轮次/步骤统计 | **可行，「轮次/工具数」对历史数据受限** | 口径与证据见 §3.1。新增 fold 事件类型即可实时累计；**已入账的历史**只有 step 行：步骤数 ≈ `kind:'step'` 行数（精确），轮次与工具调用数**无法从账本重放得出**（foldEvent 从不消费 `turn/*`、`tool/*` 事件）——历史会话这两项只能在 backfill 重扫事件流时补录，或展示「—」。 |
| 6 | 顶部时间维度快捷选项 + 自定义区间筛选 | **可行** | 服务端原语 `intervalStats(providerId, start, end)` 已支持任意半开区间；快照聚合加 `from/to` 参数过滤 `lines` 即可，O(n) 在当前 4.4k 行与未来数十万行规模均可接受（§1.4）。快捷选项（今日/近7天/近30天/本月/自定义）由前端换算成 epoch ms 传参，避免 `dayKey` 本地日历口径混进 API。预聚合（按日分桶缓存）**非必需**，列为可选优化。 |

### 3.1 功能 5 的推导口径（写进需求契约的建议口径）

| 指标 | 口径 | 实时（新事件） | 历史（账本重放） |
|---|---|---|---|
| 步骤 steps | `step/start` 事件数（= `step/end` 数，成对出现，实测一致） | fold 新增 `step/start` 计数 | `kind:'step'` 行数（与 step/start 一一对应，**精确**） |
| 轮次 turns | `turn/start` 事件数（`data.turn` 为会话内序号，实测从 1 起） | fold 新增 `turn/start` 计数 | **不可得**（backfill 补录或显示「—」） |
| 工具调用 toolCalls | `tool/call` 事件数（callId 与 tool/result 成对，68/68 实测一致） | fold 新增 `tool/call` 计数 | **不可得**（backfill 补录或显示「—」） |
| 耗时 durationMs | 末事件 `time` − 首事件 `time`（同一 `time` 字段，与账本行同源时钟） | 随每个事件滚动更新 lastEventAt | `lastActive − createdAt` 近似（meta 行已有两字段；近似值含空闲，需 UI 标注口径） |
| 活跃耗时 activeMs（可选） | Σ(step/start→step/end) 区间并集 | fold 可累加（待验证：step/end 与 start 严格配对、无嵌套——本机 52/52 配对，嵌套情况未见实例） | 不可得 |

**口径注意**：durationMs 含会话空闲等待（子会话等父会话派活的间隔计入），
这是事件时间差的固有语义，UI 需标注「含等待」。foldEvent 是纯函数且按 seq 水位
去重，扩展为「同时返回计数增量」不破坏现有防重模型。

---

## 4. 账本 schema 与快照 API 扩展建议

### 4.1 设计原则：只增不改，双向兼容

1. `loadLedger` 是必需字段白名单校验——**新代码读旧行**：缺失的新字段一律给默认值
   （`parentSession: undefined` 视为根会话；统计字段缺失视为「未采集」）。
2. **旧代码读新行**：额外字段通过校验（不检查多余字段），`applyMeta` 逐字段
   「存在才覆盖」，未知字段无副作用。实测 meta 行校验只要求 `sessionId` 是字符串。
3. 因此 `LEDGER_VERSION` **保持 1 不动**，只增列；任何需要「改写旧行」的方案
   （迁移、压缩）都排除在本轮之外（属 MISS-1 议题）。

### 4.2 meta 行扩展（功能 4 + 功能 5 的载体）

```json
{"v":1,"meta":true,"sessionId":"…","title":"…","cwd":"…","createdAt":1795484361002,"lastActive":179…,
 "parentSession":"session-26b1c…(仅子会话有)","origin":"subagent","delegationDepth":1,"agentPreset":"standard",
 "stats":{"turns":3,"steps":52,"toolCalls":68,"firstEventAt":1795484361007,"lastEventAt":1795484620742}}
```

- `parentSession`/`origin`/`delegationDepth`/`agentPreset`：`adoptMeta(sid, header)` 处
  从 `session.header` 直接取（§2.2 已证 header 带这些字段）；backfill 通道的
  `snap.header` 同源。旧 meta 行无这些字段 ⇒ 视为根/普通会话；可选的一次性补写：
  启动 backfill 时若 `persistence.list()` header 有 `parentSession` 而内存 meta 无，
  补写一行 meta（沿用「追加不改写」）。
- `stats` 子对象：实时通道在 `onEvent` 里对 `turn/start`、`step/start`、`tool/call`
  事件滚动累计并随 meta 持久化（meta 行本就有「lastActive 变化即追加」的先例，
  index.js:244/288）；backfill 通道扫事件流时一并累计——**历史会话的 turns/toolCalls
  由此补录**，解决 §3.1 的历史受限项。stats 字段全部可选，旧行缺失 = 显示「—」。
  持久化节奏建议节流（如每会话每 ≥5s 至多一行 meta），避免高频事件放大账本。

### 4.3 usage 行：本轮不动

`kind` 枚举与 `d` 字段保持不变。步骤数与 `step` 行一一对应，无需新 kind；
轮次/工具数是会话级计数，放 meta.stats 比放 usage 行更省（否则每行重复携带）。
`subagent/descriptor` 的 `label` 属展示信息，进 meta 行可选（如新增 `agentLabel` 列），
不做亦可——title 已够用。

### 4.4 快照 API 扩展

`GET /usage-quota/api/snapshot` 全部增量、旧客户端可忽略新字段：

1. **区间参数**：`?from=<epochMs>&to=<epochMs>`（半开区间，与 `intervalStats` 一致；
   缺省 = 全量，行为与现状一致）。聚合前过滤 `lines`，`kpi.today` 在区间模式下改为
   `kpi.range`；`dimensions.day/month` 只含区间内桶。
2. **树形会话结构**：新增 `sessionTree: SessionNode[]`，`SessionNode = {sessionId, title,
   parentSession, depth, self: Bucket, children: SessionNode[], total: Bucket}`；
   `total` = self + 递归子合计（功能 4「父展示自身+子合计与明细」的直接数据形态）。
   平铺 `dimensions.session` 与 `sessions` 保留不动。建树在聚合时 O(sessions) 完成，
   环保护：沿 parent 链向上走若 revisit 则截断为根。
3. **会话级统计**：`sessions[]` 元素增加 `stats`（透传 meta.stats + `durationMs` 派生）
   与 `parentSession`/`origin`/`delegationDepth`。时间轴字段 `counts.firstTime/lastTime` 已有。
4. 图表（功能 2）零 API 变更；如后续要「区间内按小时分桶」再议（day 桶已够 MVP）。

### 4.5 风险清单

| # | 风险 | 等级 | 缓解 |
|---|---|---|---|
| R1 | 历史会话的 turns/toolCalls 无法从账本重放（§3.1），只 backfill 可补；若 backfill 读不到的事件（如被清理的会话）将永久缺失 | 中 | UI 对缺失显示「—」而非 0；需求契约明确此口径 |
| R2 | `parentSession` 链理论可成环/断链（本机 54 会话 0 实例；dsh-retrace 曾实测修复过 3 例丢失） | 中 | 建树带环保护 + 断链会话降级为根；不可因环崩溃 |
| R3 | `delegationDepth > 1` 的多级树本机无实例（当前最大 1） | 低 | 按指针链通用建树，不依赖 depth 字段；多级展示标「待验证」 |
| R4 | durationMs 含空闲等待，用户可能误解为纯计算耗时 | 低 | UI 标注口径；activeMs 作为可选项（§3.1，pairing 语义待验证） |
| R5 | meta.stats 高频持久化放大账本 | 低 | 节流写入；stats 行与 usage 行同机读旧代码无感（§4.1） |
| R6 | 会话日志为多帧拼接 zstd，自行解压只会读到首帧（本次研究已踩坑） | 中 | 插件严禁直读 `.dsh` 文件，一律走 `sessionPersistence`/`session.header` API（与插件现有红线一致） |
| R7 | 子会话 `origin` 取值全集未知（本机仅 `subagent`；fork/resume 等是否也带 parentSession 待验证） | 低 | 树只按 parentSession 是否存在判定，不按 origin 过滤 |
| R8 | 区间筛选改变 `kpi.today` 语义可能影响现有面板 | 低 | 缺省全量保持现状；区间模式用独立 `kpi.range` 字段 |
| R9 | `turn/start` 在 seeded（继承）会话中的语义未实测（`isSeeded`/`seedLength` 场合） | 低 | 标「待验证」；计数口径以事件实际出现次数为准，不依赖 turn 序号 |

### 4.6 第四轮追加：区间口径 `firstTime` / `lastTime`

第四轮「按对话与会话树各加开始 / 结束时间两列」在 Host 侧做最小扩展（§4.4 既有字段与语义全部不动）：

- 维度行（`rowOf()`，含 `models` 子行）与 `SessionNode.self` 追加 `firstTime` / `lastTime`——该桶内
  计费用行 `time` 的 min / max（在 `addToBucket()` 内以 `undefined` 为种子做 min/max）。
- `SessionNode.total` 的两个时间键取**子树 min / max**（`totalOf()` 内计数键照旧求和、时间键另做
  min/max 合并），因此「自身零用量、子树有用量」的节点也能给出区间；循环切断节点同理。
- 两键为**惰性键**：`newBucket()` 仍只返回六个计数键，空桶不含时间键；客户端按「键缺失」显示「—」，
  不会误显示 0 或 1970。
- 区间语义：过滤在分桶前作用于 `lines`，故时间键随 `from`/`to` 收窄，与 §4.4 的 `kpi.range` 同源。
- 完整契约（列名、排序、缺失展示、与会话树三项统计终身口径的区别）见
  [requirements.md](requirements.md) §10.5。
