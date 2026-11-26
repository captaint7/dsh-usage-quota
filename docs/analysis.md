# dsh-usage-quota 源码审计分析报告

- 审计对象：`dsh-usage-quota` v1.0.1（git 基线 `be9c291`，Initial commit）
- 审计范围：`index.js`（Host 半，1051 行）、`client.js`（浏览器半，845 行）、`ledger.js`（账本模块，158 行）、`locale/{zh,en}.json`、`test/{selfcheck,dedupe-ledger}.mjs`、`cordis.patch.yml`、`package.json`；`README.md` 作为设计意图事实来源
- 审计维度：正确性 / 健壮性 / DSH 集成 / 安全 / i18n / 可测试性与 README 已知限制核实
- 说明：DSH 实现参考（app.asar）为归档文件无法直接检索，涉及 DSH 内部 API（插槽名、`llm/stream` 拦截协议、`tokenMeter` 服务名、HMR 行为）的结论以 README 声明与 `test/selfcheck.mjs` 桩验证为依据，均标注「待复核」。

---

## 1 概览

插件由三部分组成：

1. **Host 半（index.js）**：通过 cordis 生命周期挂载，监听 `session/event` 实时折叠用量行，监听 `llm/stream` 拦截补记 purpose 标记的辅助调用，通过 `sessionPersistence`/`sessionQuery` 回填历史会话，把结果写入自有追加式账本 `ledger.jsonl`；向浏览器提供三个同源路由（`/usage-quota/api/snapshot|quota|config`）；注册 `/usage` 命令；周期性（5 分钟）从 Kimi / OpenCode Go 官方接口拉取配额窗口。
2. **账本模块（ledger.js）**：`ledger.jsonl` 追加写（串行队列）与回放（逐行 JSON 解析容错）、`config.json` 原子写（tmp + rename）、跨平台默认数据目录推导。
3. **浏览器半（client.js）**：侧栏面板入口 + 全局页，3 秒自动刷新，五个聚合维度，供应商配额卡片与独立倒计时，设置区（手工配额 + 推断规则）。

总体评价：架构清晰，账本水位线设计（1.0.1 修复）经离线回归验证可靠，token 口径与 README 承诺一致，安全面（凭据、注入）干净。主要问题集中在**回填与实时折叠的竞态（可复现的数据丢失）**、**手工固定窗口口径错误**、**/usage month 无本月桶**，以及一组低severity 的健壮性/体验问题。

**缺陷统计**：blocker 0，high 1，medium 4，low 11（共 16 条，见第 4 节；DEF-15/16 为审者B独立复核新发现）。**处理状态（t6 修复轮）**：DEF-1~8、DEF-10~14 已修复，DEF-9 经评估「不修复」（与 MISS-1 同根因，本轮不实现 MISS-*），DEF-15/16 核验 t10 修复无误——各条结论见第 4 节「修复结论」。

---

## 2 功能点清单（FEAT-*，对照 README 逐条核实）

| 编号 | 功能点（README 出处） | 实现状态 | 依据（文件:行号） |
|---|---|---|---|
| FEAT-1 | 侧栏「Token用量统计」入口与全局面板（README L3） | 已实现 | client.js:829-841（slots 注册 'main' / 'sidebar.panellist'）；入口名见 locale/zh.json:3 |
| FEAT-2 | `/usage [today|week|month|all]` 命令（README L76） | **部分实现** | index.js:914-923 注册与分发；`month` 输出与 `all` 完全相同且无「本月」桶，见 DEF-3 |
| FEAT-3 | 按天/月/模型/供应商/对话五维聚合（README L4） | 已实现 | index.js:366-409（aggregate）；client.js:645-651 维度切换 |
| FEAT-4 | 缓存命中率同一公式三处一致（README L37） | 已实现 | client.js:229-232；index.js:887-890、905；与 README「缓存命中/(输入+缓存命中)」一致 |
| FEAT-5 | Kimi 官方 API 配额（ratio + reset_time，无 ratio 回退 limits[]）（README L48） | **部分实现** | index.js:514-540；回退仅映射 5h/7d（L530-531），month 在回退路径缺失 |
| FEAT-6 | OpenCode Go 官方 API 配额（percent + resetsAt + status）（README L49） | 已实现 | index.js:543-557 |
| FEAT-7 | 无权威来源供应商显示本机推算、上限「—（上限未知）」（README L50） | 已实现 | index.js:690-696；client.js:372（limitUnknown） |
| FEAT-8 | 官方数据缓存 90 秒、后台 5 分钟刷新、20 秒超时重试一次、失败保留上轮好数据并标 stale（README L52） | **部分实现** | index.js:43-47 常量；559-612 缓存与后台刷新；588-595 stale 保留。重试仅对 TIMEOUT/NETWORK 生效（index.js:497-505），HTTP 5xx 不重试，与 README 字面承诺有差异，见 DEF-14 |
| FEAT-9 | 凭据只从凭据库解析、不出 Host，浏览器只拿窗口数字（README L53） | 已实现 | index.js:463-495：key 仅用于发往两个硬编码 URL（L39-40）的 Authorization 头；snapshot/quota 响应体无任何凭据字段 |
| FEAT-10 | 按本机时区聚合与固定窗口、面板标注时区（README L54） | 已实现 | index.js:66-75（dayKey/monthKey 用本地日历）、446、726 |
| FEAT-11 | 重置倒计时每秒独立跳动、不重算不刷新整页（README L56） | 已实现 | client.js:340-355（Countdown 独立 setInterval，仅更新自身文本） |
| FEAT-12 | 按供应商分别计算，不跨供应商相加（README L57） | 已实现 | index.js:619-654（localWindowStats 按单 provider 过滤）、711-723 |
| FEAT-13 | 手工配置：上限/重置时刻/窗口类型，原子写盘，优先级 官方>手工>本机>未知（README L59-62） | 已实现 | index.js:656-697（buildWindow 优先级链）、740-787（normalizeConfig）、152-158 ledger.js（tmp+rename 原子写）。固定窗口口径缺陷见 DEF-2 |
| FEAT-14 | 供应商推断规则（正则 => 供应商名），仅对缺供应商字段记录生效，未匹配归「其他」并提示（README L63-64） | 已实现 | index.js:343-364（raw 为空/'unknown' 才走规则，L350-351）；client.js:729、781（otherProviderHint） |
| FEAT-15 | 顶部指标卡（今日/命中率/累计/当前会话/上下文占用）（README L68） | **部分实现** | client.js:743-769。「当前会话」回退逻辑与 README「最近活动会话」不符，见 DEF-13；上下文占用依赖 `tokenMeter` 服务（index.js:426-437），服务名待复核 |
| FEAT-16 | 表头点击排序、点击行展开模型明细（README L71-72） | 已实现 | client.js:436-493 |
| FEAT-17 | 最近请求明细 30 条（README L73） | 已实现 | index.js:413-424（快照带最近 60 条）；client.js:496（slice(0, 30)） |
| FEAT-18 | 3 秒自动刷新且维度/排序/展开状态不丢（README L74） | 已实现 | client.js:22、669-687（状态在数据生命周期外）、685 |
| FEAT-19 | 主题跟随 DSH 明暗、命中率高冷色低暖色（README L74-75） | 已实现 | client.js:269-333（全部 `--dsw-alias-*` token）、248-253（rateColor） |
| FEAT-20 | 账本水位线从账本内容推导，重启回填不重折实时段（README L9-10） | 已实现并经回归验证 | index.js:166-176（lastSeq/watermarkOf 水位线定义）、101-102 ledger.js（回放推导）；test/selfcheck.mjs:132-191 重启回归通过 |
| FEAT-21 | 卸载/重载等待追加队列落盘（README L11） | 已实现 | index.js:290（disposer `await writer.flush()`）；selfcheck.mjs:166-169 验证 |
| FEAT-22 | 1.0.0 重复账本去重工具（README L12） | 已实现 | test/dedupe-ledger.mjs（先备份后原子重写，L51-57） |
| FEAT-23 | 离线自检（README L80-86） | 已实现，基线全绿 | test/selfcheck.mjs；本次运行 ALL CHECKS PASSED，exit 0（见附录） |

---

## 3 遗漏功能点（MISS-*）

| 编号 | 说明 | 用户价值 | 建议优先级 |
|---|---|---|---|
| MISS-1 | **账本无轮转/压缩机制**：`lines` 数组常驻内存且无界增长（index.js:161），每次快照请求全量 O(n) 重算聚合（index.js:366-409），启动时全量回放 JSONL。重度使用一年后账本可达数十万行，面板刷新与启动变慢。 | 长期使用的性能与内存可预期性 | **P1** |
| MISS-2 | **配额解析层无测试覆盖**：`parseKimiUsage`/`parseOpenCodeGo`（index.js:514-557）、`buildWindow`/窗口推算（619-697）、`normalizeConfig` 大部分分支（740-787）均无单测；selfcheck 只覆盖折叠/命令/配置 happy path 与一条负 limit。官方接口返回结构演变时无法回归。 | 官方口径是面板核心卖点，防回归 | **P1** |
| MISS-3 | **数据导出**：聚合结果与账本无法导出 CSV/JSON。 | 用户做个人用量复盘、报销对账 | P2 |
| MISS-4 | **时间范围筛选与趋势图**：只能按天/月整维查看，无日期区间、无用量曲线。 | 定位用量峰值、观察趋势 | P2 |
| MISS-5 | **配额阈值告警**：进度条已有 80%/95% 变色（client.js:254-258），但无任何主动通知。 | 防止配额耗尽中断工作 | P2 |
| MISS-6 | **自定义官方配额 API 端点**：仅硬编码 Kimi/OpenCode Go 两家（index.js:39-40）；新增供应商需改代码发版。 | 供应商生态扩展性 | P2 |
| MISS-7 | **设置区无法预配置未见供应商**：设置面板的供应商列表只来自已有配置键 + 配额卡片 id（client.js:534），用户不能为尚未出现在日志里的供应商预先录入配额。 | 提前配置、开箱即看 | P2 |
| MISS-8 | **账本管理 UI**：无查看/清理/重置账本的界面（dedupe 工具只能命令行手动跑）。 | 自助运维、排查统计异常 | P2 |

说明：费用/账单、多设备聚合两项 README 明确声明不做（README L40-42），不视为遗漏。

---

## 4 缺陷明细（DEF-*）

### DEF-1（high）首次实时事件早于回填预热时，该会话全部历史被永久跳过

- **文件:行号**：index.js:257-280（`onEvent` 设置 liveFloor 并推进 lastSeq）、index.js:929-935（`backfillSession` 的早退判断）
- **问题描述**：`backfillSession` 的下界取 `from = watermarkOf(sid) + 1`、上界取 `watermark = liveFloor.get(sid)`，并早退于 `if (from >= watermark) return`（index.js:930-935）。若某会话存在持久化历史（seq 1..N），而插件挂载后、1.5 秒回填定时器（index.js:1017）触发前，该会话的第一个实时事件到达（seq N+1 的模型消息），则：`onEvent` 先把 liveFloor 设为 N+1，折叠该事件并把 lastSeq 推进到 N+1（index.js:259、271-279）；随后回填计算 from = N+2 ≥ watermark = N+1，直接返回——**seq 1..N 的历史永远不会被折叠**（histSeq 与 lastSeq 均已高于它们，后续 30 秒重试定时器同样空转）。典型场景：新装插件或重载后 1.5 秒内用户立刻发消息。
- **源码证据**：
  - index.js:259 `if (!liveFloor.has(session.id)) liveFloor.set(session.id, event.seq)`（首个实时事件即锁定上界）
  - index.js:271-279 首个模型事件通过水位线检查后 `lastSeq.set(session.id, event.seq)`
  - index.js:930-935 `const watermark = liveFloor.get(sid) ?? Infinity` / `const from = watermarkOf(sid) + 1` / `if (from >= watermark) return`
  - index.js:1017 `setTimeout(() => { void runBackfill() }, 1500)`（窗口期）
- **复现路径**：挂载 Host（带 stub `sessionPersistence`，会话 s 持久化 seq 1..10 共 10 条模型事件）→ 在 1.5 秒内调用 `onEvent(session, msg(seq=11))` → 等待回填定时器触发 → 读取快照：会话行 requests=1、input=500，而期望 requests=11、input=1500。**已实测复现**（附录 A.3）。
- **建议修复**：早退条件应区分「实时段已覆盖」与「历史未折叠」：仅在 `watermarkOf(sid) >= watermark - 1` 时返回；或回填下界改为「账本未覆盖的最小 seq」（histSeq+1 与 lastSeq 不适用于此处时改用 0），并保证 `from` 不超过 liveFloor-1 时仍扫描 `[from, liveFloor)` 段。
- **修复结论：已修复**。回填下界改为「磁盘已覆盖内容」口径：新增 `ledgerLastSeq`（回放时从账本冻结的 lastSeq 副本，本会话实时折叠不再改它），`backfillSession` 的 `from = max(histSeq+1, ledgerLastSeq+1)`——跨运行永不重折实时段（FEAT-20 不变式保留），而本会话实时事件不再抬高下界，`[from, liveFloor)` 历史段必被扫描。新增时序回归：桩 persistence 供 seq 1..10、挂载后立刻注入 seq 11 实时事件、等 1.5 s 回填触发后快照断言 requests=11 / input=6600（修复前为 1 / 1100）。**修复后轮次补强（t14）**：回填折行处的 `lastSeq.set` 再改为单调推进 `Math.max(lastSeq.get(sid) ?? -1, event.seq)`（index.js:1057，当前树行号），堵住「回填区间低于实时推进水位时内存水位回退」的边角（实时 seq 11 先到、回填 1..10 随后到达时，原写法会把内存水位回退到 10）；DEF-1 时序回归与 FEAT-20 重启回归保持绿。改动：index.js（selfcheck.mjs DEF-1 用例）。

### DEF-2（medium）手工「固定」窗口的已用量仍按滚动窗口计算

- **文件:行号**：index.js:619-654、index.js:674-689
- **问题描述**：用户在设置区把某供应商 5h/7d 窗口类型设为「固定」（manual.kind='fixed'）并配置重置时刻后，`buildWindow` 手工分支的 `used` 取 `local.tokens`，而 `local.tokens` 由 `localWindowStats` 按窗口 id 写死为滚动区间（5h/7d → `now - span`，index.js:623-627）。`manual.kind` 只影响标签与 resetAt 回退（index.js:677、685-686），不影响已用量的统计区间。结果：固定窗口从某天 9:00 起算时，已用比例却按「最近 5 小时」计算，比例与剩余全部失真。
- **源码证据**：index.js:624-627（`'5h'/'7d'` 一律 `start = now - span, kind = 'rolling'`）；index.js:676-681（`const used = local.tokens` … `ratio: used / manual.limit`）
- **复现路径**：设置区给供应商 P 的 5h 窗口录入上限与 kind='fixed'、resetAt=今晨 9:00 → 面板比例 = 最近 5 小时 token / 上限，而非自 9:00 起累计。
- **建议修复**：手工固定窗口应按 `manual.resetAt` 所在固定周期的起点（如 resetAt 所在日/自定义周期起点）到 now 累计；或明确限制 kind 只对 month 窗口生效并在 UI 禁用 5h/7d 的 fixed 选项。
- **修复结论：已修复**（按建议第一种方案）。抽出 `intervalStats(providerId, start, end)` 供区间计量复用；`buildWindow` 手工分支对 kind='fixed' 且带有效 `manual.resetAt` 的 5h/7d 窗口按锚点周期计量：窗口起点 `start = resetAt + floor((now-resetAt)/span)·span`（窗口含 now，故天然覆盖「resetAt 在未来」的情形），`used` 取 `[start, start+span)` 区间本机 token，显示的重置时刻为该周期的下一次重置（`start+span`，resetSource='manual'），`localTokens/localRequests/localSince` 同步改为该区间值；kind 缺省仍为 'fixed'，故「只录上限+重置时刻」的旧配置语义从「滚动计量」修正为「固定锚点计量」（用户录重置时刻即意图固定窗口）。month 固定窗口维持自然月口径不变。新增回归：锚定 10 分钟前的 5h 固定窗，3 小时前的 5000 tok（滚动内/锚点窗外）与 5 分钟前的 7000 tok（窗内）两行，断言窗口 localTokens=7000、resetAt=锚点+5h（滚动口径会得出 12000）。改动：index.js（selfcheck.mjs DEF-2 用例 ×3）。

### DEF-3（medium）`/usage month` 输出与 `/usage all` 完全相同，且命令无「本月」桶

- **文件:行号**：index.js:896-897
- **问题描述**：`scope === 'month'` 落入与 `'all'`/缺省相同的分支，输出「今日/近 7 天/累计」三行，用户拿不到任何月度数字；README L76 列出的四个档位中 `month` 名不副实。同处 `scope === ''` 为死分支——handler 在 index.js:921 已 `rawInput.trim() || undefined`，空串不可能到达。
- **源码证据**：index.js:896-897 `scope === 'month' || scope === 'all' || scope === undefined || scope === '' ? [['今日', kpiToday], ['近 7 天', kpiWeek], ['累计', kpiTotal]] : null`；index.js:921 `.trim() || undefined`
- **复现路径**：会话中执行 `/usage month` 与 `/usage all`，输出逐字相同。
- **建议修复**：增加本月桶（`monthKey` 区间累计，index.js:72-75 已有工具函数）；删除 `scope === ''` 死分支。
- **修复结论：已修复**。`usageCommandText` 在既有行扫描中顺带累计 `kpiMonth`（本自然月起点至今，与 monthKey 聚合同口径）；`month` 档输出「今日/本月/累计」三行，`all`/缺省维持「今日/近 7 天/累计」，`scope === ''` 死分支删除并留注释说明（handler 已将空输入归一为 undefined）。新增回归：`/usage month` 含「本月」且与 `all` 输出不同；空输入与 `all` 输出逐字相同。改动：index.js（selfcheck.mjs DEF-3 用例 ×2）。

### DEF-4（medium）配额卡片按原始 provider id 分区，与聚合表的供应商推断口径不一致

- **文件:行号**：index.js:715、index.js:637-638、index.js:349-364
- **问题描述**：配额卡片的供应商集合与本地窗口统计都用**原始** `line.provider`（index.js:715 `ids.add(line.provider)`、638 `if (line.provider !== providerId) continue`），而五维聚合表用 `displayProvider`（含用户规则与内置规则推断，index.js:349-364）。同一台机器上，日志里 provider 为 `'unknown'` 的 DeepSeek 请求在聚合表归入「DeepSeek」，在配额卡片却归到一张名为 `unknown` 的卡片，两处的「按供应商」数字对不上；推断规则改变后卡片口径也不随之更新。README L57 宣称「按供应商分别计算」，用户会自然认为两处是同一分区。
- **源码证据**：index.js:715、638 vs 376（聚合走 `displayProvider(line)`）；index.js:699-702 仅 kimi-coding/opencode-go 有友好显示名，其余原样展示
- **复现路径**：制造一条 provider='unknown'、model='deepseek-chat' 的用量 → 聚合表「按供应商」出现 DeepSeek 行；配额区出现 id 为 `unknown` 的卡片，其本机 token 只含未标注 provider 的行。
- **建议修复**：buildQuota 的卡片集合与 localWindowStats 统一改用 displayProvider 口径（并对官方 API 供应商保留原始 id 映射）。
- **修复结论：已修复**。`buildQuota` 卡片集合由 `ids.add(line.provider)` 改为 `ids.add(displayProvider(line))`；区间计量 `intervalStats`（DEF-2 抽出）的过滤条件同步改为 `displayProvider(line) === providerId`。显式 provider 字段非空时 displayProvider 原样返回，故官方卡（kimi-coding / opencode-go）的本机统计不受影响；推断规则改变时（配置 POST 清 ruleCache）卡片口径随聚合表一起更新。新增回归：注入 provider='unknown'、model='deepseek-chat' 的用量行后，配额路由返回 'DeepSeek' 卡片且无 'unknown' 卡片，其 month 窗口 localTokens 计入该行。改动：index.js（selfcheck.mjs DEF-4 用例 ×2）。

### DEF-5（low，待复核）Kimi `reset_time` 若为非 ISO 字符串格式则官方重置时刻静默丢失

- **文件:行号**：index.js:111-115、index.js:521
- **问题描述**：`instant()` 仅接受字符串且只按 `Date.parse` 解析（index.js:111-115）；若 Kimi 接口把重置时刻返回为**数字型** epoch 秒/毫秒（非字符串），`instant()` 在类型检查处直接返回 undefined → resetAt=undefined → 面板重置来源降级为「未知」，官方数据仍在但倒计时消失；epoch 数字的字符串形态（如 `'1763946000'`）经 `Date.parse` 亦返回 NaN（已实测）。注：V8 对 `2026-11-24 09:00:00` 这类无 T 分隔的空格格式实际可解析（非标准行为，已实测，不建议依赖）。实际返回格式未在本审计中联网验证，**待复核**。
- **建议修复**：`instant()` 增加数字型 epoch（秒/毫秒按量级换算）与常见格式的容错解析。
- **修复结论：已修复**。`instant()` 按建议扩展：数字型入参按量级换算（绝对值 <1e11 视为秒、乘 1000）；字符串先走 `Date.parse`（ISO 与已实测的 V8 空格分隔格式行为不变），NaN 时回退纯数字字符串的同款量级换算；空串/垃圾仍返回 undefined。函数加 `export`（与 foldEvent 同一可测性惯例）供自检直测。新增回归：秒/毫秒数字、秒/毫秒数字串、ISO、空格分隔格式、垃圾输入五组断言。改动：index.js（selfcheck.mjs DEF-5 用例 ×2）。

### DEF-6（low）normalizeConfig 对 `__proto__` 等键的赋值污染原型，配置静默丢失

- **文件:行号**：index.js:768、index.js:742
- **问题描述**：`normalized` 来自 `emptyConfig()` 的普通对象（ledger.js:133-135），`normalized.providers[providerId] = ...` 在 providerId 为 `'__proto__'` 时修改的是原型而非自有属性：写盘时 `JSON.stringify` 不序列化该键（配置静默丢失），且 `normalized.providers` 的原型被替换为 `{windows: kept}`，后续属性查找行为异常。`providers` 键来自 `Object.entries(body.providers)`，POST 请求体是攻击者/误操作可控的。同族键（`constructor`/`prototype`）影响较小。
- **源码证据**：index.js:742 `const normalized = emptyConfig()`；index.js:768 `normalized.providers[providerId] = { windows: kept }`
- **建议修复**：改用 `Object.create(null)` 或 `Object.defineProperty`，或在入口拒绝 `__proto__`/`constructor`/`prototype` 作为 providerId。
- **修复结论：已修复**（按建议第三种方案，入口拒绝）。`normalizeConfig` 在遍历 providers 键时拒绝 `__proto__`/`constructor`/`prototype`，抛 400「无效的供应商名称：…」—— loud failure 替代静默丢失，与既有校验（负数上限 400 等）同一风格；读取侧本就经可选链不受影响（审者B备注维持）。新增回归：POST `__proto__`/`prototype` 键均 400，且磁盘上既有合法配置不被污染请求覆盖。改动：index.js（selfcheck.mjs DEF-6 用例）。
- **复核备注**（审者B，t5）：读取侧不受影响——`buildWindow` 经 `pluginConfig.providers?.[providerId]?.windows?.[windowId]` 可选链查询（index.js:674），原型污染不改变查询结果；影响仅限写入侧配置静默丢失。维持 low 定级。

### DEF-7（low）面板首次打开可能串行等待上游配额接口最长约 40 秒

- **文件:行号**：index.js:707、index.js:43-44、client.js:809-813
- **问题描述**：`buildQuota` 在缓存为空时 `await revalidateQuota()`；每次上游读取超时 20 秒、网络类错误重试 1 次（index.js:43-44、497-507），首次打开最坏等待约 40 秒。预热定时器在挂载 2.5 秒后触发（index.js:609），仅当面板在预热完成前打开且配置了 key、网络缓慢时命中。浏览器侧 fetch 无超时/无 AbortController，期间配额区无「正在加载」状态（仅整个 Page 等待 snapshot，quota 是独立 catch，但请求本身挂起）。
- **建议修复**：`buildQuota` 缓存为空时先返回「刷新中」空壳并后台填充（已有 `refreshing` 字段 client.js:727、420），或缩短首次等待并把 await 改为触发式。
- **修复结论：已修复**（按建议第一种方案）。`buildQuota` 在 `quotaCache.value === undefined` 时不再 `await revalidateQuota()`，改为 `void revalidateQuota()` 后台填充并立即返回本机口径卡片（`refreshing: true`）；面板侧既有 `quotaRefreshing` 文案即时可见，官方数字到达后由 3 秒自动刷新带上。`revalidateQuota` 自带 inFlight 去重，与 2.5 s 预热定时器天然合并；`fetchOfficial` 内部本就几乎不抛异常（各读失败降级为 error 状态），「缓存永空」导致的反复后台重试间隔由路由访问量决定，语义与既有 stale 保留一致。审者B备注的 40 秒并行口径与触发条件维持不变。改动：index.js。
- **复核备注**（审者B，t5）：40 秒最坏值是两个供应商**并行**拉取（`Promise.all`，index.js:587）而非串行累加，原估算口径正确；另确认该等待仅在「面板于预热（2.5s，index.js:609）完成前打开且缓存为空」时命中。维持 low 定级。

### DEF-8（low）倒计时归零后无主动刷新，重置后数据残留至下一刷新周期

- **文件:行号**：client.js:348-349（基线）
- **问题描述**：`Countdown` 到期后固定显示 `0:00:00:00`，不触发数据刷新；重置实际发生后，窗口数字要等 3 秒自动刷新（或 5 分钟后台刷新）才更新，用户可能看到「已重置但旧比例」的短暂错态。
- **建议修复**：检测到 left≤0 时回调一次父级刷新（去抖）。
- **修复结论：已修复**。`Countdown` 新增 `onExpire` 回调：每秒滴答里首次检测到 `target - now <= 0` 时置一次性标记并回调（effect 依 `target` 重置，窗口推进到下一重置时刻后可再次触发）；父级 `Page` 以 `tickRef` 暴露当前刷新闭包（保持 `alive` 卸载语义），`refreshOnExpire` 10 秒去抖后整轮刷新——多张卡片/多窗口同刻归零只触发一次。回调在 interval 回调内发起、不在渲染期 setState，无 React 告警；归零后仍显示 `0:00:00:00` 直至新数据到达。浏览器半无法离线挂载，selfcheck 以源码静态断言覆盖（onExpire/tickRef/refreshOnExpire/去抖阈值）。改动：client.js（selfcheck.mjs client DEF-8 用例）。

### DEF-9（low）快照每次请求全量重算聚合 + 账本常驻内存无界

- **文件:行号**：index.js:161、index.js:366-409、index.js:854
- **问题描述**：`lines` 常驻内存且无上限；`aggregate()` 对每个快照请求（面板每 3 秒一个）全量扫描所有行与五个维度的 Map 构建。行数大时 CPU 与内存双高。与 MISS-1 同根因，此处记为缺陷级的性能隐患。
- **建议修复**：按账本追加位置做增量聚合缓存，或按日分桶预聚合。
- **修复结论：不修复**。理由：本条与 MISS-1 同根因，两条建议修复方案（增量聚合缓存、按日分桶预聚合）本质上都是 MISS-1「账本轮转/压缩机制」的实现路径，属架构级性能增强而非缺陷修补；团队约定本轮不实现 MISS-* 遗漏功能。且正确实现需处理日/月边界、推断规则热更新、无用量行进账的 meta 变更等多处失效条件，回归风险高于 low 定级的收益（审者B t5 复核确认估算口径与触发条件、维持 low 定级；审者A t4 确认属实）。建议并入 MISS-1 统一规划，届时与账本体积治理一起设计。本轮不做代码改动。

### DEF-10（low）面板只显示最后一条运行警告，历史警告被遮蔽

- **文件:行号**：index.js:177-185、455；client.js:795（基线）
- **问题描述**：Host 保留最近 20 条 warnings（index.js:183），但快照只取 `warnings.slice()` 全量返回；客户端却仅渲染 `snap.warnings[snap.warnings.length - 1]`（client.js:795）。多次回填失败/坏行告警时用户只能看到最后一条，排查信息丢失。
- **建议修复**：客户端展开全部 warnings（最多 20 条，量可控）。
- **修复结论：已修复**。页脚运行警告由「只渲染末条字符串」改为标题 + 每条独立一行（`snap.warnings.map`，套既有 `.uq-warn` 样式）；Host 侧保持最近 20 条上限不变，量可控。selfcheck 静态断言：末条索引访问不存在、map 渲染存在。改动：client.js（selfcheck.mjs client DEF-10 用例）。

### DEF-11（low）设置区保存非数字上限时该窗口被静默丢弃且无提示

- **文件:行号**：client.js:571-577（基线）、index.js:755-758
- **问题描述**：`Number(win.limit)` 对 '1.5.2' 之类输入产出 NaN，JSON 序列化为 null，服务端 normalizeConfig 把 null 视为「未填写」直接跳过该窗口（index.js:755），保存显示成功但配置缺失。`datetime-local` 输入无秒精度（client.js:607-611），重置时刻被截断到分钟。
- **建议修复**：客户端预校验（isFinite 且 >0）并就地报错；resetAt 输入增加秒级或说明精度。
- **修复结论：已修复**。按建议两项均做：①保存前在 `save()` 内校验每个非空上限（`Number.isFinite && >0`），非法即收集「供应商 · 窗口」清单、置 `limitError` 就地展示（新增 i18n 键 `settingsLimitInvalid`，zh/en 同步）并中止提交——服务端「null 视为未填写」路径保留为纵深防御；②重置时刻输入加 `step: 1` 支持秒级编辑，`toLocalInput` 回显带秒，`settingsNote` 补充精度说明。selfcheck 静态断言：校验键/错误态存在、datetime-local 带 step=1、toLocalInput 含秒。改动：client.js（selfcheck.mjs client DEF-11 用例 ×2）。
- **复核备注**（审者B，t5）：`input type="number"`（client.js:603）的浏览器净化使 NaN 触发面变窄（非法输入多数进不了 onChange），但服务端把 null 视为「未填写」静默跳过该窗口（index.js:755）的机制属实。维持 low 定级。

### DEF-12（low）重置时刻显示缺少年份，跨年重置时刻有歧义

- **文件:行号**：client.js:239-242（基线）
- **问题描述**：`fmtDateTime` 输出 `MM-DD HH:MM:SS`，无年份；月度窗口重置在次月 1 日时显示为「01-01 00:00:00」，用户无法区分本年还是次年。
- **建议修复**：格式化为 `YYYY-MM-DD HH:MM:SS`。
- **修复结论：已修复**。`fmtDateTime` 输出改为 `YYYY-MM-DD HH:MM:SS`（与 `fmtDay` 同用 `getFullYear()`，跨年/次月 1 日重置不再有歧义）；显示变宽但在既有 `.uq-kv` 布局内（`overflow-wrap: anywhere`）。该格式同时作用于配额区「重置时刻」与「最近请求明细」时间列。selfcheck 静态断言 fmtDateTime 含年份。改动：client.js（selfcheck.mjs client DEF-12 用例）。

### DEF-13（low）「当前会话」回退取首个有压力读数的会话，与 README「最近活动会话」不符

- **文件:行号**：client.js:705-710（基线）
- **问题描述**：URL 识别不到会话时，回退逻辑遍历 `snap.pressure` 取**第一个**匹配行即停（循环内的更新分支不可达，client.js:709-710），而非按 `lastActive` 取最近活动会话；pressure 为空时退回用量最大的会话。README L90 承诺回退到「最近活动会话」，实现是「列表序第一个活动会话」。另外若 `tokenMeter` 服务不存在（pressure 恒空），回退口径进一步退化为「用量最大」。
- **建议修复**：按快照携带的 `lastActive` 排序取最大；pressure 与 meta 解耦。
- **修复结论：已修复**。`currentSession` 回退改为按快照 `sessions`（meta 含 `lastActive`）排序取最近活动：pressure 行内按 `lastActive` 取最大（修掉原循环内不可达的更新分支），pressure 无匹配时退化为全部会话行按 `lastActive` 取最大——与 README「最近活动会话」承诺一致，不再退化为「用量最大」。URL 识别命中路径不变。selfcheck 静态断言 currentSession 按 lastActive 排序。改动：client.js（selfcheck.mjs client DEF-13 用例）。
- **备注**：tokenMeter/contextPressure 的服务名为 DSH 内部 API，待复核。

### DEF-14（low）README 承诺「失败重试一次」与实现不符：HTTP 错误状态不重试

- **文件:行号**：index.js:497-505；README L52
- **问题描述**：`readWithRetry` 仅在结果为 TIMEOUT/NETWORK 时重试，`HTTP_*`/`BAD_JSON`/`BAD_PAYLOAD` 一次即败。README 表述为「每次请求 20 秒超时并重试一次」，字面上覆盖所有失败。口径差异不大（官方接口 5xx 时重试价值有限），但文档与实现应一致。
- **建议修复**：二选一——README 改为「网络错误重试一次」，或实现对 5xx/429 也重试（带退避）。
- **修复结论：已修复**（按建议第一种方案，文档对齐实现）。README L52 改为「每次请求 20 秒超时，仅超时/网络错误重试一次（HTTP 错误状态不重试）」；实现对 5xx/429 不重试的语义保持不变（对可能被限流的端点避免盲目重试，且 stale 保留机制已覆盖体验）。「最近更新」补一行口径澄清。改动：README.md，无代码变更。

### DEF-15（medium，已于本轮修复）设置区供应商清单在 draft 首建后冻结，新出现的供应商无法配置

- **来源**：审者B独立复核（t5 findings，NEW-DEF-1）
- **文件:行号**：client.js:531（基线；`if (draft !== null || cfg === null || cfg === undefined) return` 守卫）、client.js:534（基线；draft 取自 cfg + 当时的 quota.cards）、client.js:788（基线；`settingsOpen && h(SettingsPanel, …)`）、index.js:707（基线）
- **问题描述**：SettingsPanel 的初始化 effect 以 `draft !== null` 早退，draft 构建后无任何路径重置为 null，effect 依赖 `[draft, cfg, quota]` 再触发也被早退。后果：(a) 稳态——首次打开设置后账本/配额中新出现的供应商永远不会出现在设置列表（设置区保持打开期间），与 README L59-62「面板『设置』里可为每个供应商的每个窗口录入」相悖；(b) 首开竞态——draft 取自 cfg + 当时的 quota.cards，而首开时 quota 路由在缓存为空时会 await 官方拉取（index.js:707，最坏约 40 秒，见 DEF-7），配置 GET（本地文件）几乎必然先返回，此时 draft 只含手工配置键，新装用户首开设置可能看到完全空的供应商区，且配额到达后也不会补齐。
- **源码证据**：client.js:531 守卫（基线）；client.js:534 `const ids = new Set([...Object.keys(source), ...(quota?.cards ?? []).map((card) => card.id)])`（基线）；index.js:707 `if (quotaCache.value === undefined) await revalidateQuota()`
- **复现路径**：面板打开后立即点「设置」（此时 quota 尚未返回）→ 设置区供应商列表为空或缺项 → 保持设置区打开，待 3 秒自动刷新把新供应商配额卡补入 → 设置列表不变。
- **建议修复**（已实施）：设置打开期间 cfg/quota 刷新时按当前 cfg+quota 重算供应商 id 集合，与既有 draft 做并集合并、保留已编辑未保存的字段。
- **修复记录**（t10，client.js）：初始化 effect 重构为「draft 为 null 时初始化，否则对缺失 id 并集补入空白窗口草稿」：守卫改为仅挡 cfg 空（client.js:553），并集合并分支在 client.js:575-581（`hasOwnProperty` 判缺失、`emptyWindows()` 默认值，client.js:545-551），effect 依赖保持 `[draft, cfg, quota]`（client.js:582）——配额每 3 秒刷新触发补入，已编辑字段不受影响。
- **修复结论：已修复（t10 实施，本任务核验）**。fixer 复核：守卫仅挡 cfg 为空的早退正确；首开竞态（cfg 先到、quota 迟到）与稳态冻结（设置打开期间新供应商出现）两路径均由并集补入分支闭环，合并只新增缺失 id 且 spread 保留已编辑未保存字段、无 React 渲染环（无缺失时返回 prev）；与审者B（t5）、审者A（t11）结论一致。selfcheck 增补静态断言（emptyWindows + hasOwnProperty）。本轮未改该处代码。

### DEF-16（low，已于本轮修复）refreshFail「刷新失败」横幅为不可达死代码，后续刷新失败静默展示旧数据

- **来源**：审者B独立复核（t5 findings，NEW-DEF-2）
- **文件:行号**：client.js:674-677（基线；`if (alive && first) setFailed(true)`）vs client.js:738（基线；`failed && h('span', …, t('refreshFail'))`）
- **问题描述**：failed 仅在首轮刷新失败时置 true，且唯一清除路径与 setSnap 同批发生（client.js:674 基线）；因此 `failed===true` 蕴含 `snap===null`，页面走 errorHttp 全屏错误分支（基线 client.js:723），而 refreshFail 横幅位于 `snap!==null` 的渲染分支内，其 `failed &&` 条件永不成立。后果：设计意图中的「后续自动刷新失败时提示正在展示旧数据」从未生效，Host 短暂不可用时面板静默展示无年龄提示的过期数据。
- **源码证据**：client.js:676（基线；`if (alive && first) setFailed(true)`）；client.js:738（基线；横幅渲染点）
- **复现路径**：面板正常展示 → Host 侧 snapshot 路由短暂 5xx → 3 秒 tick 失败但 snap 非 null → 无任何「刷新失败/展示旧数据」提示。
- **建议修复**（已实施）：后续 tick 失败时也置 `failed=true`（成功时复位），使 refreshFail 横幅可达。
- **修复记录**（t10，client.js）：tick 的 catch 改为 `if (alive) setFailed(true)`（client.js:729-731），`first` 参数移除（调用点 client.js:739、741）；`failed===true && snap!==null` 时横幅在 client.js:810 渲染，`snap===null && failed` 仍走错误页（client.js:792-796），refreshFail 文案无需清理、现为可达。
- **修复结论：已修复（t10 实施，本任务核验）**。fixer 复核边界：①失败置位对每一轮 tick 生效（不止首轮）；②复位时机——snapshot 成功即 `setFailed(false)`，与 setSnap 同批提交，快照恢复后横幅立即消失；quota 拉取失败不影响 failed（配额区维持上轮好数据的独立语义，正确）；③`snap===null && failed` 仍走 errorHttp 错误页、与横幅互斥，两个渲染分支无重叠。与审者B（t5）、审者A（t11）结论一致。selfcheck 增补静态断言（setFailed(true/false) + refreshFail 渲染点）。本轮未改该处代码。

---

## 5 附录

### 5.1 基线结果

- `node test/selfcheck.mjs`：**全部通过，退出码 0**。输出含 22 项 `ok` 与两轮 `ALL CHECKS PASSED`（fold 口径 4 项、挂载 3 项、命令 4 项、快照 4 项、config 4 项、重挂载回放 1 项、重启回归 2 项）。
- git 基线：`be9c291 Initial commit: dsh-usage-quota v1.0.1`。
- **基线结论：全绿，无 pre-existing failure。**
- **修复后自检（t6，t14 增补）**：DEF-1~14 修复 + DEF-15/16 核验后，`node test/selfcheck.mjs` 输出 **45 项 `ok`、两轮 ALL CHECKS PASSED、退出码 0**。新增 23 项：DEF-1 时序回归 1、DEF-2 锚点窗口 3、DEF-3 月桶 2、DEF-4 推断卡片 2、DEF-5 instant 2、DEF-6 危险键 1、DEF-7 首开不阻塞 1（t14 增补）、client.js 静态断言 8（DEF-8/10/11×2/12/13/15/16）、zh/en i18n 对齐 1、index.js 静态断言 2（死分支移除、ledgerLastSeq 下界）。

### 5.2 验证方法

1. 静态通读全部源码（index.js / client.js / ledger.js / locale / test / cordis.patch.yml / package.json，合计约 2100 行），逐条对照 README 声明。
2. `node test/selfcheck.mjs` 离线基线（桩上下文装载 Host 半），结果见 5.1。
3. i18n 对齐核查：脚本提取 client.js 内联 zh/en 字典，97/97 键完全对齐、占位符一致；locale/zh.json 与 locale/en.json 仅含 meta 节且互为翻译。
4. DEF-1 竞态复现（A.3）：临时目录数据盘 + 桩 `sessionPersistence`（10 条历史事件）+ 挂载后 1.5 秒内注入 seq=11 实时事件，快照显示仅 1 条请求被折叠（期望 11）。复现脚本位于系统临时目录，未写入仓库。
5. DSH 参考实现（app.asar）为归档格式无法逐文件检索，DSH 内部 API 事实（插槽名、`llm/stream` 拦截协议、`tokenMeter`、HMR 行为）以 README 与 selfcheck 桩行为为准，相关结论已在正文标注「待复核」。

### 5.3 审计过程留痕

- 复现脚本与 i18n 检查脚本均写入系统临时目录（`%TEMP%`），未改动仓库任何文件；`git status --porcelain` 仅显示 `.agent-teams/`（团队状态）与本报告 `docs/analysis.md`。
- README 已知限制逐条核实：限制 1（URL 识别回退）→ 部分属实，回退口径见 DEF-13；限制 2（无凭据退化本机推算）→ 属实且实现完整（index.js:566、576、690-696）；限制 3（标题经 `llm/stream` 补记、请求数由预记录事件计 1）→ 属实（index.js:142-148 计 1，315-316 补用量 requests=0）；限制 4（会话日志删除后新增无法统计）→ 属实，架构使然。

### 5.4 复核记录

- **审者B（t5，needs_revision → 已补录）**：独立通读三文件全文后确认 DEF-1~14 全部属实、分级与修复建议可行；确认 i18n 97/97 与 selfcheck 基线（两轮全绿 EXIT=0）并独立复现。两项疑似遗漏经复核排除：ruleCache 在配置 POST 后确实 clear（index.js:836）；回填每挂载仅两轮 setTimeout 非周期重扫（index.js:1017-1018），不构成缺陷。新发现 2 条文档遗漏缺陷已编为 DEF-15（medium）/DEF-16（low）补录，并已于修复轮（t10）在 client.js 完成修复。DEF-6/7/11 的补充确认见各条「复核备注」。
- **修订说明**：DEF-15/16 的「文件:行号」证据按基线（be9c291）行号引用（index.js 未变，client.js 行号在修复后整体下移）；「修复记录」给出的是当前 client.js 行号。除这两处修订与三条复核备注外，其余条目结论未变。
- **审者A（t4，needs_revision → 已修正）**：独立复核确认 DEF-1~14 证据链成立，并指出 4 处文档表述错误，已修正：DEF-5 反例错误（V8 实测 `Date.parse('2026-11-24 09:00:00')` 空格分隔格式可解析， NaN 仅出现于数字型 epoch 与其字符串形态，条目已改写）；DEF-10 标题与正文矛盾（快照实际全量回传 warnings，遮蔽发生在面板渲染侧，标题改为「面板只显示最后一条运行警告」）；FEAT-20 括注符号笔误（lastMap → lastSeq/watermarkOf）；附录 selfcheck 分项计数（fold 口径 5 项 → 4 项，与 22 项总数一致）。
- **修复实施（t6，fixer）**：DEF-1~8、DEF-10~14 已修复（方式与回归断言见各条「修复结论」），DEF-9 经评估标「不修复」（与 MISS-1 同根因的架构级增强，本轮不实现 MISS-*），DEF-15/16 核验 t10 修复无误并标注。未实现任何 MISS-*；未触碰 cordis.patch.yml / package.json / icon.svg；README 仅在行为可见修复处更新「最近更新」与 L52 重试口径、版本号未改。改动文件：index.js、client.js、test/selfcheck.mjs、README.md、docs/analysis.md。行号引用说明：本任务对 index.js/client.js 的改动使行号较基线/修复记录再漂移，条目中函数名优先于行号。
- **补强与复核（t14 fixer / t15 审者B：pass）**：审者B（t8）提出两条 findings——CRB-1：DEF-1 修复后回填折行处 `lastSeq.set` 非单调推进，回填区间低于实时水位时会把内存水位回退；CRB-2：selfcheck 缺 DEF-7 静态断言。t14 修复（index.js:1057 单调推进 selfcheck:370-371 增补 DEF-7 断言，45 项 ok 两轮 EXIT=0），t15 独立复核 pass（探针复验：重复投递 seq11 后快照 requests=11 不回退、历史折叠不丢）。修复详情已并入 DEF-1「修复结论」与 5.1。
