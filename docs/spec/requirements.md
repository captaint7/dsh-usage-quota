# dsh-usage-quota 六项新功能：需求契约（唯一实现依据）

> 任务 t2 产出。撰写日期：2026-11-24。基线：v1.0.1（git be9c291 + 未提交修复）。
> 本文是前后端实现的**唯一契约**：凡本文未约定的事，实现者不得自行发明；
> 凡与 [data-model.md](data-model.md)（t1 产出）冲突的表述，以本文引述 t1 证据处为准。
> 数据可行性结论全部来自 t1，本文不再重复论证，只在「降级方案」处引用。

---

## 0. 总体约定

| 项 | 约定 |
|---|---|
| 技术栈 | 前端 `client.js`（Preact `h()` 渲染，已内嵌于插件，不引入任何新依赖）；后端 `index.js`（Host 同源自认证路由） |
| 图表实现 | **纯手写 SVG**（前端 `<svg>` 字符串/`h()` 构建），禁止任何外部图表库、CDN、npm 依赖 |
| 数据通道 | 全部数据来自 `GET /usage-quota/api/snapshot` 的增量字段；旧客户端收到新字段可安全忽略 |
| 时区口径 | 所有「当日/本周/当月」等日历口径以快照响应的 `timezone` 字段（服务端本地时区）为准；day 桶按服务端本地日历日（`dayKey`）分桶，t1 §3 已确认；功能 6 顶部快捷维度在客户端按浏览器时区换算（B3：DSH 桌面端浏览器与本机服务端同处一时区，两者一致；若未来部署远程面板，须改为按快照 `timezone` 字段换算） |
| 向后兼容 | `LEDGER_VERSION` 保持 `1` 不动，账本只增列不改写（t1 §4.1 双向兼容原则）；快照 API 全部增量 |
| 隐私边界 | 账本与快照只存计数，不存消息正文、工具参数（t1 §2.3） |
| 红线 | 插件严禁直读 `%USERPROFILE%\.dsh` 会话文件；一切会话信息经 `sessionPersistence` / `session.header` API（t1 风险 R6） |

### 0.1 模块清单（功能 1/3 的作用对象）

页面上由「标题 + 可折叠内容」组成的区块定义为一个**模块**。模块清单与默认顺序如下（顺序即默认渲染顺序）：

| 模块 id | 名称 | 默认状态 | 说明 |
|---|---|---|---|
| `quota` | 供应商配额 | 展开 | 现有 `QuotaPanel`（配额卡片网格） |
| `charts` | 用量图表 | 展开 | **新增**（功能 2） |
| `dimensions` | 聚合表 | 展开 | 现有 `dimTitle` 区块（日/月/模型/供应商/会话页签 + 表） |
| `sessionTree` | 会话树 | 展开 | **新增**（功能 4，含功能 5 的三项统计列） |
| `recent` | 最近记录 | 展开 | 现有 `RecentTable` |

不属于模块、不参与折叠/拖拽的部分（保持现状）：页面标题栏（功能 6 的时间筛选条放在此处）、KPI 卡片区、设置区（仍由标题栏「设置」按钮开合）、页脚。设置区开合状态沿用现有前端 state，不进 localStorage 约定。

---

## 1. 功能 1：模块收起/展开

### 1.1 目标
每个模块标题行右侧提供收起/展开按钮，点击切换内容区显隐，状态持久化到 localStorage，重启面板后恢复。

### 1.2 交互细节
- 每个模块标题行（`.uq-section-title` 所在行）右侧渲染展开状态图标：`▾`（展开）/ `▸`（收起），整行可点击（含键盘 Enter/Space 可达）。
- 收起时隐藏模块内容区，标题行保留；图表、表格等重型子组件在收起时不渲染（`null` 短路），避免无谓的 SVG 构建。
- 状态持久化键：`dsh-usage-quota:moduleCollapsed`，值为 JSON 对象 `{[moduleId]: boolean}`；**缺省（键不存在）= 全部展开**。某模块 id 在对象中缺失视为展开。
- 读取时做防御解析：JSON 非法或值为非对象时按缺省处理，不得崩溃。
- 与功能 3 共存：折叠状态与模块顺序是两份独立状态，互不影响（见 §3）。

### 1.3 验收标准
1. 五个模块均有收起/展开按钮，切换即时生效。
2. 收起某模块后刷新页面/重启 DSH，该模块保持收起，其余保持展开。
3. localStorage 值被手工破坏（非法 JSON）时页面正常渲染且全部展开。
4. 收起的模块不发起图表构建等重渲染工作。

---

## 2. 功能 2：图表区（柱状图 / 折线图 / 走势图 / 饼图）

### 2.1 目标
新增 `charts` 模块，用纯手写 SVG 展示 token 用量、缓存命中率、请求数等指标的图形化视图，作为现有聚合表的补充（不替代表格）。

### 2.2 总体规格
- **渲染**：前端手写 SVG。坐标轴、柱、线、扇区全部以 `<svg>` 元素构建；数值提示用原生 `<title>` 子元素（无自定义浮层库）。图表宽度 100% 自适应容器，固定高度（建议 200–260px），`viewBox` 保比例缩放。
- **配色**：复用现有 CSS 变量与 `rateColor`/`barColor` 色调；多系列按现有调色规则循环取色，与主题明暗无关硬编码色。
- **数据源**：只读快照已有字段，**零 API 变更**（t1 §4.4 第 4 条）。所有图表受功能 6 的时间区间约束：前端把当前选中的 from/to 传给快照请求，图表渲染 `dimensions` 的区间过滤结果。
- **与聚合表的关系**：图表是 `dimensions` 的同源可视化；聚合表保留为精确数值入口，二者数据必须一致（同一快照响应）。图表不提供排序/下钻之外的新口径。

### 2.3 四种图表各自的定义

| 图表 | 数据源 | 维度 | 指标 | 空态 |
|---|---|---|---|---|
| **柱状图** | `dimensions.day` | x = 日（`key` 升序），y = 值 | token 总量（默认，= input+cacheRead+cacheWrite+output+reasoning，与表格 `totalOf` 同口径）；可切换为请求数 `requests`、缓存读 `cacheRead` | 区间内无 day 桶 → 占位文字「所选区间暂无数据」（沿用 `empty` 文案） |
| **折线图** | `dimensions.day[].models` | x = 日，多条线 = 该日各模型 | token 总量；图例点击可显隐单条模型线（≥2 个模型时显示图例） | 同上；仅单模型时不显示图例 |
| **走势图** | `dimensions.day` | x = 日 | 缓存命中率 `cacheRead/(cacheRead+input)`（与表格 `hitRateOf` 同口径），y 轴 0–100%；折线 + 区域填充 | 分母为 0 的日不画点（跳过连线）；全部日分母为 0 → 占位文字 |
| **饼图** | `dimensions.model`（可切换为 `dimensions.provider`） | 扇区 = 模型 | token 总量；中心/旁注显示合计与扇区占比百分比；点击扇区展开该模型的 provider 子桶（`row.models` 同源下钻，再点收回） | 区间内无模型桶 → 占位文字 |

- 图表间用页签切换（复用现有 `.uq-tabs` 样式），默认选中柱状图。
- 「请求数」作为柱状图的指标切换项之一，满足需求原文「请求数等信息」；指标切换器在图表页签内（小下拉或分段按钮）。
- **空态统一规则**：任一图表数据行数为 0 时不渲染坐标系，显示占位文字；数据存在但某行指标分母为 0（命中率）按上表跳过，不算空态。

### 2.4 验收标准
1. 四种图表均可渲染，SVG 由前端手写生成，代码与产物中不出现任何外部图表库/CDN 引用。
2. 柱状图指标切换（token 总量/请求数/缓存读）后数值与聚合表同行同列一致。
3. 走势图命中率与表格命中率列同口径；分母为 0 的日不产生 NaN/Infinity。
4. 饼图占比合计为 100%（±舍入误差），点击扇区可下钻 provider 并收回。
5. 区间筛选（功能 6）变化后四种图表随之刷新；区间内无数据显示占位文字而非空白或报错。

---

## 3. 功能 3：模块拖拽排序

### 3.1 目标
用户可通过拖拽调整五个模块（§0.1）的显示顺序，顺序持久化到 localStorage。

### 3.2 交互细节
- 使用 **HTML5 原生拖放**（`draggable` + `dragstart/dragover/drop/dragend`），不使用拖放库。
- 拖拽手柄：模块标题行左侧「⠿」图标（`cursor: grab`）；仅手柄可发起拖拽，避免与折叠点击、表格排序点击冲突。
- 拖放目标为模块之间的间隙：拖拽过程中在半高位置显示插入指示线；`drop` 时把模块插入该位置。拖到自身原位置 = 无操作。
- 顺序持久化键：`dsh-usage-quota:moduleOrder`，值为 JSON 字符串数组（模块 id，如 `["quota","charts","dimensions","sessionTree","recent"]`）。
  - **缺省（键不存在）= 默认顺序**（§0.1）。
  - 防御解析：非法 JSON、含未知 id、缺 id 或重复 id 时，按「已知 id 按缺省顺序补齐、未知 id 丢弃」归一化，不崩溃。
- **与功能 1 共存**：折叠状态按模块 id 索引，与顺序数组正交；排序变化不影响任何模块的折叠状态。
- **不进账本/config.json**：模块顺序是纯 UI 偏好，禁止写入账本与 `config.json`（后者是供应商配额语义，t1 §3 功能 3 已明确）。
- 辅助技术：拖放是增强交互；无鼠标用户可通过键盘（手柄聚焦后 ↑/↓ 移动）完成同等排序。

### 3.3 验收标准
1. 拖动手柄可将任一模块移到任一位置，指示线与落点一致。
2. 顺序刷新后保持；手工把 localStorage 值改为非法内容后页面恢复默认顺序且不报错。
3. 排序后折叠状态不丢失；折叠某模块后再排序、再展开，内容正常。
4. 账本文件与 config.json 内容不因排序/折叠操作发生任何变化。

---

## 4. 功能 4：子对话树（父对话展示自身 + 子对话合计与明细）

### 4.1 目标
新增 `sessionTree` 模块：以树形展示会话血缘——父对话行同时显示**自身消耗**与**含全部子对话的合计消耗**，可展开查看每个子对话的明细。同时满足需求原文「子对话展示父对话的名称」（子对话行展示父对话名称/标题作为归属标识）。

### 4.2 数据结构（后端产出，前端消费）
后端在快照中新增 `sessionTree`（契约见 §7.2）：

```
SessionNode = { sessionId, title, parentSession, depth,
                self: Bucket, children: SessionNode[], total: Bucket }
Bucket = { requests, input, cacheRead, cacheWrite, output, reasoning }
total = self + 递归子合计（数值逐字段相加）
```

- `self` 与会话自身 usage 行合计一致；`total` 含全部后代。
- 树只按 `parentSession` 指针链构建（child→parent 单向，沿 parent 链上溯），**不按 `origin` 过滤**（t1 风险 R7：origin 取值全集未知）。
- 建树必须带**环保护**：沿 parent 链上溯时 revisit 则截断为根；`parentSession` 指向不存在会话的断链会话降级为根。**任何情况下不得因环/断链崩溃**（t1 风险 R2）。
- `delegationDepth > 1` 的多级树本机无实例，按通用指针链建树即可，不依赖 depth 字段做深度（t1 风险 R3）。

### 4.3 行结构与交互
- 顶层只显示**根会话**（`parentSession` 为空的节点）。子会话不出现在顶层，避免与父行重复计数。
- 父对话行：`▸/▾` + 标题 + 「自身 X tok」+「合计 Y tok（含 N 个子对话）」；展开后列出每个子对话行（缩进 `depth` 层）：`标题 + 自身消耗 + 占父合计百分比`，子对话若还有子级则递归同样可展开。
- 子对话行标题旁显示其父对话名称（如 `← 父标题`），满足「子 agent 的对话展示父对话的名称」。
- 行内同时展示功能 5 的三项统计（耗时/轮次/步骤），列定义见 §5。
- 标题缺省时回退 `sessionId` 前 8 位（沿用现有 `RecentTable` 回退规则）。
- 展开状态为前端内存 state，不持久化。

### 4.4 降级方案（受限处明确标注）
| 受限场景 | 表现 |
|---|---|
| 历史 meta 行无 `parentSession`（旧账本） | 该会话按根会话展示；启动 backfill 时若 `persistence.list()` header 带 `parentSession` 而内存 meta 无，补写一行 meta（沿用追加不改写，t1 §4.2） |
| 树数据缺失/为空 | 整块显示占位文字（如仅有平铺会话），**不**退化为把 `dimensions.session` 平铺表伪装成树 |
| 环/断链 | 截断为根/降级为根，UI 无任何异常 |
| 会话无 title | 回退 sessionId 截断显示 |

### 4.5 验收标准
1. 有子会话的父行同时显示自身消耗与含子合计，且 合计 = 自身 + 各子 total 之和（与快照 `sessionTree` 数值一致，可抽查对账）。
2. 展开父行可见每个子对话的明细行（含其父名称与子级缩进），再展开子级可递归下钻。
3. 环/断链注入测试（手工构造 parentSession 自指与悬空指针）下页面不崩溃、渲染为根。
4. 与平铺 `dimensions.session` 表并存且不互相干扰；树仅统计父子血缘内会话，无重复计数。

---

## 5. 功能 5：耗时 / 轮次 / 步骤统计

### 5.1 目标
在 `sessionTree` 模块的行内展示每个会话的**耗时、轮次、步骤**三项统计；父行同时展示自身口径与子树合计口径（轮次/步骤/工具调用合计；耗时合计=各会话 durationMs 之和，标注口径）。

### 5.2 口径定义（与 t1 §3.1 一致，作为唯一口径）

| 指标 | 定义 | 实时（新事件） | 历史（账本重放） | 缺失展示 |
|---|---|---|---|---|
| 步骤 steps | `step/start` 事件数（与 `step/end` 一一成对） | fold 新增 `step/start` 计数，滚动累计入 meta.stats | `kind:'step'` usage 行数（一一对应，**精确**） | 永不缺失 |
| 轮次 turns | `turn/start` 事件数（按事件实际出现次数计数，不依赖 `data.turn` 序号，t1 风险 R9） | fold 新增 `turn/start` 计数 | **不可得**：仅 backfill 重扫事件流补录 | 显示「—」，**不显示 0** |
| 工具调用 toolCalls | `tool/call` 事件数 | fold 新增 `tool/call` 计数 | **不可得**：同 turns | 显示「—」 |
| 耗时 durationMs | 末事件 `time` − 首事件 `time`（epoch ms，与账本行同源时钟） | 随每个事件滚动更新 `firstEventAt`/`lastEventAt` | `lastActive − createdAt` 近似（含空闲） | 字段缺失显示「—」 |

- **耗时口径标注**：durationMs 含会话空闲等待（子会话等父会话派活的间隔计入，t1 风险 R4），UI 在表头/tooltip 标注「含等待」；历史近似值标注「≈」。
- `activeMs`（纯活跃耗时）**不在本轮范围**（配对/嵌套语义待验证，t1 §3.1），列入 §8 非目标。
- 持久化：三项统计滚动累计进 meta 行 `stats` 子对象（`{turns, steps, toolCalls, firstEventAt, lastEventAt}`），随 meta 追加持久化，建议节流（每会话每 ≥5s 至多一行，t1 风险 R5）。`LEDGER_VERSION` 保持 1。
- 隐私：只存计数与时间戳，不存正文与工具参数。

### 5.3 展示
- 列：耗时 | 轮次 | 步骤（子级行同列）。父行在其自身行显示自身口径；展开后的子树合计行（§4.3 父行已含合计 token）中 turns/steps/toolCalls 为子树求和，耗时为各会话 durationMs 求和并标注「含等待」。
- 耗时格式化：<1 min 显示秒；<1 h 显示分:秒；否则小时.分（均为向下取整展示）。

### 5.4 验收标准
1. 新建会话实时累计：轮次 = `turn/start` 实际次数、步骤 = `step/start` 次数、工具调用 = `tool/call` 次数，与真实事件流逐帧核对一致（t1 实测样例基准：3 轮 / 52 步 / 68 工具调用）。
2. 历史会话步骤数由 `kind:'step'` 行数精确重放，与实时累计一致。
3. 无 backfill 补录的历史会话，轮次/工具调用显示「—」而非 0；补录后显示真实值。
4. 耗时标注「含等待」，历史近似值标注「≈」；durationMs 不产生负值。

---

## 6. 功能 6：顶部时间维度快捷选项 + 自定义区间筛选

### 6.1 目标
页面顶部新增时间筛选条（标题行区域，KPI 卡片上方）：快捷选项「当日、昨天、近三天、本周、当月、近三月、半年、一年」+ 自定义起止区间。全页数据（KPI、图表、聚合表、会话树、最近记录）按所选区间过滤。

### 6.2 快捷维度定义（前端换算为 epoch ms 传参，服务端不解析日历词，t1 §3 功能 6）

| 枚举值 | 文案 | 区间定义（服务端本地日历，`timezone` 为准） |
|---|---|---|
| `all` | 全部（缺省） | 不传 from/to |
| `today` | 当日 | 本地今日 00:00:00 → 明日 00:00:00 |
| `yesterday` | 昨天 | 本地昨日 00:00:00 → 今日 00:00:00 |
| `last3days` | 近三天 | 当日+前两日：本地（今日−2日）00:00:00 → 明日 00:00:00 |
| `thisweek` | 本周 | 本地本周一 00:00:00 → 下周一 00:00:00 |
| `thismonth` | 当月 | 本地本月 1 日 00:00:00 → 次月 1 日 00:00:00 |
| `last3months` | 近三月 | 当月+前两月：本地（本月 1 日−2 月）00:00:00 → 次月 1 日 00:00:00 |
| `halfyear` | 半年 | 本地（今日−6 月）→ 明日 00:00:00（滚动半年） |
| `year` | 一年 | 本地（今日−12 月）→ 明日 00:00:00（滚动一年） |
| `custom` | 自定义 | 由用户选择起止，换算为 from/to |

- 除 `all`/`custom` 外，前端按上表换算成 `from`/`to`（epoch ms）发起请求；快捷选项的选中状态持久化（见 §7.3），**换算结果不持久化**（重启后按持久化的枚举值重新相对今日换算，保证「当日」永远是当天）。
- 自定义区间：两个日期时间选择器（起、止，精确到分钟，本地时间）；止缺省=当前时刻；**from ≥ to 视为无效区间**：前端提示并回退为无区间（=全部）请求，自动刷新维持不变（B2 澄清：客户端现有行为即如此，纯契约措辞明确）。
- 服务端语义：`from`/`to` 为 **半开区间 `[from, to)`**，与现有 `intervalStats` 一致（t1 §1.3）；过滤在聚合前作用于 `lines`，`dimensions.day/month` 只含区间内桶，`counts.firstTime/lastTime` 相应收窄。
- 区间模式下的 KPI：第一张卡（当日）改为展示 `kpi.range`（区间合计），卡片标题随维度文案变化；`kpi.today/total` 字段保留（`total` 恒为全量，不受区间影响），保证旧前端行为不变（t1 风险 R8）。
- 最近记录 `recent` 只含区间内行（保持最近 60 行语义不变）。
- **`sessions[]` 不随区间收窄**：数组仍覆盖账本全部会话；`sessions[].stats`（turns/steps/toolCalls/firstEventAt/lastEventAt/durationMs）一律为**终身口径**——`steps` 由全量 `kind:'step'` usage 行派生（与终身计数一致），而非区间内的行；会话树行的三项统计列经 `sessions[].stats` join（§4.3/§5.3），同为终身口径，与区间内 token 口径并列展示。

### 6.3 验收标准
1. 九个快捷项 + 自定义均可选；选择后全页数据在 1 个刷新周期内切换。
2. 快捷维度换算与聚合结果正确：「昨天」只含昨日数据，与聚合表按日核对一致。
3. 半开区间边界：恰在 `from` 的行计入、恰在 `to` 的行不计入。
4. 缺省（全部）行为与现状逐字段一致；`kpi.total` 在任何区间下保持全量。
5. 刷新/重启后面板恢复上次选中的时间维度，且「当日」类相对维度按新当前时间重新换算。

---

## 7. 前后端契约表

### 7.1 快照 API 新增请求参数

`GET /usage-quota/api/snapshot`（现有路由不变，全部增量）：

| 参数名 | 类型 | 含义 | 示例 | 缺省 |
|---|---|---|---|---|
| `from` | number (epoch ms) | 半开区间起点（含） | `1761427200000` | 不传 = 不限起点 |
| `to` | number (epoch ms) | 半开区间终点（不含） | `1761513600000` | 不传 = 不限终点 |

- 仅传一个或两个都传均合法；`from ≥ to` 时返回空聚合（不报错）。
- 非法值（非数字、负数、NaN）按缺省处理。

### 7.2 快照响应新增字段（顶层 `SessionNode` 树见 §4.2）

| 字段名 | 类型 | 含义 | 示例 |
|---|---|---|---|
| `kpi.range` | `Bucket|null` | 区间合计（仅传了 from/to 时非 null；否则 null） | `{requests: 120, input: 9000, cacheRead: 3000, cacheWrite: 0, output: 2000, reasoning: 0}` |
| `sessionTree` | `SessionNode[]` | 会话血缘树（根节点数组，见 §4.2） | `[{sessionId:"session-26b1…", title:"主会话", parentSession:null, depth:0, self:{…}, total:{…}, children:[…]}]` |
| `sessions[].parentSession` | string\|null | 父会话 id（t1 §2.1 header 字段透传） | `"session-26b1c0b3-…"` |
| `sessions[].origin` | string\|undefined | 会话来源（如 `"subagent"`） | `"subagent"` |
| `sessions[].delegationDepth` | number\|undefined | 委派深度 | `1` |
| `sessions[].agentPreset` | string\|undefined | 代理预设 | `"standard"` |
| `sessions[].stats` | object\|undefined | 会话级统计（t1 §4.2），**终身口径，不随 from/to 收窄**（§6.2） | `{turns:3, steps:52, toolCalls:68, firstEventAt:1795484361007, lastEventAt:1795484620742}` |
| `sessions[].stats.durationMs`（派生） | number\|undefined | `lastEventAt − firstEventAt`（服务端派生，前端不自行算） | `262735` |
| `counts.firstTime/lastTime` | number | 现有字段，区间模式下收窄为区间内的首末时间 | 语义不变 |

- 现有字段（`kpi.today/total`、`dimensions`、`recent`、`pressure`、`sessions` 其余键）全部保留、语义不变或在 §6.2 中声明；**`sessions[]` 数组与其 `stats` 为终身口径，不随区间收窄**（§6.2）。
- 账本 meta 行新增列（后端存储契约，非 API）：`parentSession`、`origin`、`delegationDepth`、`agentPreset`、`stats`（t1 §4.2 样例行为准）、`statsSeq`（t6/t10 引入的统计独立水位 = 该会话已计入统计 turns/steps/toolCalls/首末事件时间的最大事件 seq；live/backfill 双通道共用此水位、只增不减，backfill 的统计缺口据此补齐且防重，与 usage 折叠水位相互独立；旧账本无此列按缺省处理）。`v` 恒为 `1`。

### 7.3 localStorage 键名约定（前缀 `dsh-usage-quota:`）

| 键名 | 值类型 | 缺省 | 用途 |
|---|---|---|---|
| `dsh-usage-quota:moduleCollapsed` | JSON `{[moduleId]: boolean}` | `{}`（全展开） | 功能 1 折叠状态 |
| `dsh-usage-quota:moduleOrder` | JSON `string[]`（模块 id 数组） | `["quota","charts","dimensions","sessionTree","recent"]` | 功能 3 模块顺序 |
| `dsh-usage-quota:timeRange` | JSON `{preset: string}`，preset ∈ §6.2 枚举（含 `custom`） | `{preset:"all"}` | 功能 6 时间维度选中项（custom 不持久化起止值，重开回退 `all` 或按实现约定取当日） |

- 所有键读取必须防御非法 JSON；写入为静默失败可容忍（不得抛错打断渲染）。

---

## 8. 非目标清单（本轮明确不做）

1. **预聚合 / 按小时分桶 / 按日分桶缓存**：O(n) 区间过滤当前与未来规模均可接受（t1 §1.4）；「区间内按小时分桶」留待后续。
2. **activeMs（纯活跃耗时）**：step 配对/嵌套语义待验证（t1 §3.1），本轮不做。
3. **账本迁移/压缩/改写旧行**（MISS-1 议题）：本轮只增列。
4. **会话树编辑操作**（改名、拖拽入会话语义等）：树只读。
5. **导出/截图/分享**图表与会话数据。
6. **设置区、KPI 卡片区、页脚**的折叠与拖拽。
7. **图表库的引入**（任何 npm/CDN 依赖）：图表必须纯手写 SVG。
8. **直读 `.dsh` 会话文件**：一律经 `sessionPersistence` API（t1 R6）。
9. **多级树（delegationDepth>1）的专项可视化优化**：按通用指针链建树即可（t1 R3），不为多级设计专用 UI。
10. **turns/toolCalls 历史数据的强制补录策略**：backfill 顺手补录，不做一次性全量重扫任务。

---

## 9. 需求 ↔ 用户原文对照

| 用户原文 | 本文条款 |
|---|---|
| 1. 每个模块支持收起/展开 | §1（模块清单 §0.1） |
| 2. 柱状/折线/走势/饼图，token、缓存命中率、请求数 | §2 |
| 3. 自定义拖拽调整模块顺序 | §3 |
| 4. 父对话展示自身+子对话合计，展开展示子对话明细（含展示父名称） | §4 |
| 5. 耗时、轮次、步骤统计 | §5 |
| 6. 当日/昨天/近三天/本周/当月/近三月/半年/一年 + 自定义区间 | §6 |

---

## 10. 本轮修订（第四轮，2026-11-25）

> 本节由集成任务 t5 在第四轮细化交付时**追加**，只记录被取代或新增的条款；正文 §0–§9 保持原貌。
> **与正文冲突时以本节为准**，被取代的旧描述清单见 §10.7。版本号（1.0.1）与 `LEDGER_VERSION`（1）均不变。
> 本轮性质是**体验收敛**：删掉用户反馈里多余的控件与维度，不改口径公式、不改账本格式、不加外部依赖。

### 10.1 变更总览

| # | 用户反馈 | 新条款 | 取代/新增 |
|---|---|---|---|
| ① | 柱状图去掉指标勾选（仅 token 用量） | §10.3 | 取代 §2.3 柱状图行、§2.4-2 |
| ② | 顶部时间维度移除近三天/近三月/半年/一年，自定义只选到日 | §10.2 | 取代 §6.1、§6.2 快捷项表、§6.3-1、§9 第 6 条 |
| ③ | 会话树并入聚合维度；按对话与会话树各加开始/结束时间两列 | §10.4、§10.5 | 取代 §0.1 模块清单、§4.1 表述、§3.2/§7.3 默认顺序；新增 §10.5 |
| ④ | 热力图增加颜色图例说明每档含义 | §10.6 | 新增 |

### 10.2 时间维度收敛（取代 §6.1 / §6.2 快捷项表 / §6.3-1 / §9 第 6 条）

- 快捷项**只剩 6 项**：`all` 全部（缺省）、`today` 当日、`yesterday` 昨天、`thisweek` 本周、`thismonth` 当月、`custom` 自定义。
- **移除**：`last3days` 近三天、`last3months` 近三月、`halfyear` 半年、`year` 一年——按钮、i18n 键
  （`timeLast3days` / `timeLast3months` / `timeHalfyear` / `timeYear`）、`rangeForPreset` 的四个分支、
  仅它们使用的 `addMonths` 辅助全部删除（`rangeForPreset` 对这四个枚举返回 `null`）。
  旧 `dsh-usage-quota:timeRange` 中残留的这四个枚举值读取时归一为 `all`，不报错。
- **自定义区间只到「日」**：两个原生 `type=date` 输入（`YYYY-MM-DD`，无时分秒控件）。换算：
  `from` = 所选**起日的本地 00:00**；`to` = 所选**止日的次日本地 00:00**，即半开区间 `[from, to)`。
  空起 = 不限起点；空止 = 当前时刻。日期串按本地解析（显式拼 `T00:00:00`，避免 UTC 解析在西半球落成前一天）。
- `from >= to` 仍视为无效：提示「起始日期必须早于结束日期」并回退为无区间（= 全部），与 §6.2 B2 一致。
- 区间文字改为纯日期跨度（不再显示时分秒）；KPI 区间名仍由 `TIME_PRESETS` + `rangeLabelKey` 驱动
  （自定义 = 「自定义」）；热力图窗口、图表、聚合表、会话树、最近记录的区间联动语义不变。
- 不在本轮范围：Settings 里「配额重置时刻」的 `datetime-local`（`step=1` 秒级精度，属既有功能
  DEF-11），**保留不动**。

### 10.3 柱状图仅 token 用量（取代 §2.3 柱状图行、§2.4-2）

- 柱状图**固定单系列 token 用量**：y = `row.tokens`（缺省回退 `totalOf(row)` = input+cacheRead+cacheWrite+output+reasoning，与表格同口径），
  fill = `var(--uq-cat-0)`，图上小字标注「Token 用量」。Y 轴刻度、横轴滚动、原生 `<title>` tooltip 保留。
- **移除**：`BAR_METRICS` 指标表、`.uq-metrics` / `.uq-metric` 勾选组与其 CSS、页面 `barMetrics` /
  `hiddenBarMetrics` state、`LS_BAR_METRICS` 与 `readBarMetrics`。**不再有任何指标勾选框**，也不再读写
  `barMetrics` 本地偏好（旧键残留无害）。
- §2.3 表中折线 / 走势 / 饼图三行**继续有效**；四图页签切换与配色不变。

### 10.4 会话树并入聚合维度（取代 §0.1 模块清单的 `sessionTree` 行与「五模块」表述、§3.2 / §7.3 默认顺序示例）

- 模块清单只剩 **4 个**：`quota`、`charts`、`dimensions`、`recent`（顺序即默认渲染顺序）。
  独立「会话树」模块及其折叠/拖拽位置移除，`moduleTitles` / `moduleBodies` 同步删除 `moduleSessionTree`。
- 聚合维度页签由 5 个变 **6 个**：`day` 按天、`month` 按月、`model` 按模型、`provider` 按供应商、
  `session` 按对话、`tree` **会话树**（新增，i18n 键 `dimTree`）。选中「会话树」时该模块内容区渲染
  原会话树表，替代平铺表。
- 会话树语义**不变**（§4.2–§4.5 继续有效）：父行自身 + 含子合计、展开下钻、环保护、断链降级为根、
  耗时/轮次/步骤三列（终身口径见 §5.2 / §6.2）。
- 旧 localStorage 归一化：`moduleOrder` 中残留的 `"sessionTree"` 与其它未知 id 一并丢弃、重复去重、
  缺失按新的 4 项默认顺序补齐；`moduleCollapsed` 中的 `sessionTree` 键被丢弃。**不报错、不影响其它模块的状态**。
- `moduleOrder` 缺省值更新为 `["quota","charts","dimensions","recent"]`。

### 10.5 开始 / 结束时间两列（新增契约；不改变 §5.3 三项统计的终身口径）

- **Host 侧新增区间口径首末时间字段**（`index.js`）：
  - 维度行（`dimensions.*` 的 `rowOf()`，含 `models` 子行）：`firstTime` / `lastTime` = 该桶内计费用行 `time` 的 min / max。
  - 会话树 `SessionNode`：`self.firstTime` / `self.lastTime` 同口径；`total.firstTime` / `total.lastTime` =
    **子树内 min / max（不是求和）**，且以 `undefined` 判定种子，因此「自身无用量、子树有用量」的空 self 也能从子节点取到区间。
  - 两字段是**惰性键**：桶内无计费用行时**不出现**（不写 0 / null），客户端据此显示「—」。
    区间过滤在分桶前作用于 `lines`，故两字段天然随 `from`/`to` 收窄。
- **前端渲染**：
  - 「按对话」（`dim === 'session'`）表末尾追加两列（i18n 键 `colStartTime` / `colEndTime`），取
    `row.firstTime` / `row.lastTime`，参与既有表头排序（缺失按 `-1` 参与）；切到其它维度时不渲染这两列，
    若当前排序键正是它们则回退默认「总 Token 降序」。
  - 会话树表头与每行同样追加这两列：节点行取 `node.self` 的区间时间，**子树合计行**取 `node.total`
    （子树 min/max）；区间内无用量时显示「—」，**不回退 `sessions[].stats` 的终身
    `firstEventAt` / `lastEventAt`**（口径统一为区间口径）。
  - 时间格式 `YYYY-MM-DD HH:mm`（本地时区，不含秒）；非法 / 缺失一律「—」。
  - 两张表外层加 `.uq-table-wrap` 横向滚动容器，窄屏不撑破页面。
- 快照兼容：两字段为**追加**字段，旧客户端忽略即可；`kpi.*` / `counts` / `recent` / `sessions[].stats` 语义不变。

### 10.6 热力图颜色图例（新增；§2 原契约未覆盖）

- `heatCellsOf` 除格子外返回四分位阈值 `bounds = {b0,b1,b2}`（无可分档数据时为 `null`）；档位 `levelOf` 仍为 1..4。
- 热力图标题下渲染一行图例：无色色块 + 可见文案「无色 = 无用量」、4 个色块（`--uq-heat-1..4`）、
  方向说明「少 → 多」；色块统一 1px `var(--dsw-alias-border-l1)` 描边，无色块与有色块同尺寸。
- 图例下方一行**可见文字**（i18n 键 `heatBands`，渲染为「档位：1–9 · 20–39 · 40+ tokens」）列出
  **可达档**的 token 区间；阈值并列导致的不可达档跳过；整个窗口没有正用量（`bounds === null`）
  或全档不可达时该行显示「暂无数据」。每个色块另有 `title` / `aria-label`（「第 n 档：a–b tokens」，
  不可达档为「暂无数据」）保留可访问性。
- 阈值随窗口（顶部时间区间）变化，图例文案同步重算。

### 10.7 被本节取代的旧描述（清点，便于检索）

| 旧章节 | 旧表述 | 现状 |
|---|---|---|
| §0.1 模块清单 | 5 个模块，含独立 `sessionTree` 会话树 | 4 个模块；会话树并入 `dimensions` 页签（§10.4） |
| §1.3-1 验收 | 「五个模块均有收起/展开按钮」 | 四个模块（§10.4） |
| §2.2 配色 / §2.3 柱状图行 | 柱状图可切换请求数 / 缓存读等指标 | 固定 token 用量单系列（§10.3） |
| §2.4-2 验收 | 柱状图指标切换后与表格对账 | 该验收项作废，改为「单系列数值与聚合表同口径」（§10.3） |
| §3.1 / §3.2 | 「调整五个模块顺序」，示例含 `sessionTree` | 四个模块，示例见 §10.4 |
| §4.1 | 「新增 `sessionTree` 模块」 | 不再独立成模块，作为聚合维度第六个标签（§10.4） |
| §5.3 / §6.2 | 会话树行仅提三项统计（耗时/轮次/步骤） | 三项统计口径不变，另加区间口径的开始/结束时间两列（§10.5） |
| §6.1 / §6.2 | 九项快捷维度（含近三天/近三月/半年/一年），自定义行情含时分 | 六项快捷维度，自定义只到日、按本地日半开换算（§10.2） |
| §6.3-1 | 「九个快捷项 + 自定义均可选」 | 六项（§10.2） |
| §7.2 `SessionNode` | `self`/`total` 仅六个计数键 | 追加区间口径 `firstTime`/`lastTime`（§10.5） |
| §7.3 `moduleOrder` | 缺省 `["quota","charts","dimensions","sessionTree","recent"]` | `["quota","charts","dimensions","recent"]`（§10.4） |
| §9 第 6 条 | 九项时间维度对照 | 六项（§10.2） |

未被取代、继续有效的部分：§1 折叠、§3 拖拽排序（模块数量改 4）、§5 三项统计口径与 §4 建树/环保护规则、
§6.2 区间半开语义与 `kpi.range` / `kpi.total` 约定、§7.1 请求参数、§7.2 其余追加字段、§8 非目标清单。

### 10.8 验证与交付

- `node test/selfcheck.mjs` → exit 0，**100 项** `ok` / 0 `FAIL`，末行 `ALL CHECKS PASSED`
  （既有 87 条基线 + t1 的 9 条区间首末时间断言 + t6 的 4 条客户端静态断言）。
- `node --check client.js`、`node --check index.js` → exit 0。
- 复核：t3（审者A：正确性/边界/回归）与 t4（审者B：独立性/体验）对四项均 **pass**；
  t6 增量（会话树时间口径统一、图例可见档位、柱状图标注、静态断言）由 t7（审者A）**单独复核 pass**。
- 交付清单：插件源码 `index.js` / `client.js` / `locale/*.json` / `test/selfcheck.mjs`；文档 `README.md`、
  本文件 §10、`output/refine-delivery.md`。`package.json` 版本保持 1.0.1。

---

## 11. 本轮修订（第五轮，2026-11-25）

> 本节由集成任务 t4 在第五轮交付时**追加**，只记录被取代或新增的条款；正文 §0–§9 与 §10 保持原貌。
> **与正文或 §10 冲突时以本节为准**，被取代的旧描述清单见 §11.9。版本号（1.0.1）与
> `LEDGER_VERSION`（1）均不变。本轮是**纯客户端体验修正**：改动 `client.js`（含内嵌 zh/en 词典）与
> `locale/*.json` 的面板描述；**`index.js` 本轮无改动**。时间降级所用的区间时间字段仍来自 §10.5 的
> Host 半，**需重启 DSH 后才下发**。

### 11.1 变更总览

| # | 用户反馈 | 新条款 | 取代 / 新增 |
|---|---|---|---|
| ① | 柱状图按模型堆叠分色（当日柱由各模型占比构成） | §11.2 | 取代 §10.3（柱状图固定单系列 token） |
| ② | 聚合维度开始 / 结束时间优雅降级 | §11.3 | 取代 §10.5「区间内无用量即显示 —、不回退终身 stats」的绝对表述 |
| ③ | 会话行与会话树行支持跳转到该会话 | §11.4 | 新增；当前会话识别改由 DSH 客户端服务 |
| ④ | 移除聚合维度「新增 Token」「推理」两列 | §11.5 | 取代 §10.5 / §2.3 的列清单 |
| ⑤ | 展开子列表列错位（改为与表头同结构的行） | §11.6 | 取代「点击行展开模型明细」的嵌套小表结构 |

### 11.2 柱状图按模型堆叠分色（取代 §10.3）

- 数据源与 y 口径不变：`dimensions.day`（`key` 升序），y 仍为 token 用量（`row.tokens`，缺省退
  `totalOf(row)`）；空态、Y 轴刻度、横轴滚动（RB-f1）与「Token 用量」可见标注保留。
- **全窗口模型顺序** `orderedModelsOf(days)`：对窗口内 `day[].models` 按模型 token 合计**降序**编号；
  颜色 `modelColorsOf(models)` = `catColor(index)`（8 色分类色板循环，随明暗主题）。**折线图改用同一
  映射**——同一模型在柱状图与折线图中同色，跨刷新、增删模型都稳定（顺序只由窗口合计决定）。
- 每根柱**自底向上按当日各模型 token 占比堆叠**：段高 = `innerH × value / max`；仅最顶段 `rx = 1.5`
  圆角（接缝不圆角）；柱顶 = 当日**可见**模型合计（默认无隐藏时即当日总量）。
- **图例**：`.uq-chart-legend` 按钮列出全窗口模型（`swatch` 同色），点按切换 `hidden`（`aria-pressed`、
  `uq-legend-off`），与折线图**共用** `hiddenModels` state；全部隐藏时保留图例（可点回）并显示
  `legendAllHidden` 文案，不渲染坐标系。单模型时柱状图图例仍显示，折线图保持「≥2 模型或全隐藏才显示」。
- **tooltip**：透明整柱覆盖层 `<title>` = 「日期 · Token 用量: 合计 · 模型A tokens (占比%) · …」；
  占比分母为当日全量（含被图例隐藏的模型），避免分段 `title` 只报局部值。
- **退化**：当日无模型明细（`models` 缺失或模型桶全为 0）→ 单色整柱（`barValueOf`）；
  **仅图例隐藏不会让柱子退化成整柱**（隐藏段不参与堆叠，也不以整柱复活）。

### 11.3 开始 / 结束时间优雅降级（取代 §10.5 的绝对表述）

- **触发条件（按对话 `dim === 'session'`）**：`rows.length > 0` 且**所有行**都没有区间口径
  `firstTime` / `lastTime`（`!rows.some(Number.isFinite(firstTime) || Number.isFinite(lastTime))`）
  → 判定 Host 未提供区间时间，整表降级；任一行有区间时间即不降级（混合场景仍按 §10.5，缺值行「—」）。
- **降级取值**：按 `row.key`（sessionId）查 `sessions[].stats`，显示 `firstEventAt` / `lastEventAt`
  （本地 `YYYY-MM-DD HH:mm`）；缺失显示「—」。这是**会话终身口径**，不随 `from/to` 收窄。
- **标注**：两列表头追加 **†**（i18n `timeFallbackMark`，`title` 为完整说明），表下渲染
  `.uq-note.uq-time-fallback` 说明行（`timeFallbackNote`：「当前 Host 未提供区间时间……重启 DSH 后为
  区间口径」）。**Host 提供区间时间后自动切回区间口径，† 与说明行都不出现**。
- **排序与显示同源**：`sortAccessorOf` 在降级模式下对 `firstTime` / `lastTime` 列改用
  `spanOfRow(row)`（即 stats 首末事件戳）作排序键（缺失 `-1`）；区间模式仍用 `row.firstTime/lastTime`。
- **会话树（`SessionTreePanel`）**：用 `treeHasRangeSpan(roots)` 做**全树检测**——任一节点
  `self` / `total` 带 `firstTime` / `lastTime` 即视为 Host 已提供，不降级；整树都没有则降级。
  降级时节点行取该会话 `sessions[].stats` 首末事件戳，**子树合计行**取后代 stats 的
  min(`firstEventAt`) / max(`lastEventAt`)（`lifetimeSpanOfTree`，sessionId 去重环保护）；区间模式仍取
  `node.self` / `node.total` 的子树 min/max（§10.5）。
- 生效条件：区间字段来自第四轮 Host 半，**未重启 DSH 时自然走降级**；重启后自动恢复区间口径。

### 11.4 会话跳转（新增；取代「从页面 URL 识别会话」的旧实现）

- **控件**：按对话表与会话树表每行的标题单元各渲染「打开」按钮（`OpenSessionButton`，原生
  `<button type="button">`，键盘可达，`title` / `aria-label`；命中区 ≥ 44×24px）。点击
  `stopPropagation` + `preventDefault`，**不触发行展开**。
- **导航通道**：DSH 客户端服务 `uiWorkspace.openSession(sessionId)`（`@deepseek-ai/dsh-client-ui-workspace`
  以 cordis 服务名 `uiWorkspace` 提供）。插件在 `apply` 内**惰性解析**
  `ctx.get('uiWorkspace') ?? ctx.uiWorkspace`（try/catch），`openWorkspaceSession(id)` 仅在
  `typeof workspace.openSession === 'function'` 时调用；**不使用 `window.location`，URL 不参与会话路由**。
- **当前会话判定**：`currentSessionIdOf(uiWorkspace)` 优先读 `workspace.selection.getSnapshot().sessionId`；
  服务不可用时读同一持久化快照 `localStorage['dsh.sessions.current']`（兼容字符串或 `{sessionId}`，
  异常安全）。KPI「当前会话」沿用同一 sid 来源（识别不到仍回退最近活动会话）。
- **状态**：目标 = 当前会话 → `aria-disabled` + `openSessionCurrent` 提示，不导航；服务缺失 →
  `aria-disabled` + `openSessionUnavailable` 提示，不导航；无目标 sessionId → 不渲染。
- i18n：`openSession` / `openSessionHint` / `openSessionCurrent` / `openSessionUnavailable`（zh/en 同键同序）。

### 11.5 聚合维度列裁剪（取代 §10.5 / §2.3 的列清单）

- `MAIN_COLUMNS` 恰 **6 列**：名称、请求数、总 Token、缓存读、命中率、输出。**移除**「新增 Token」
  （`colNew`）与「推理」（`colReasoning`）两列；「按对话」表另加时间两列共 **8 列**，其它维度 6 列。
- 表头、主行、子行、排序入口随列定义自动同步；双击表头排序、默认「总 Token 降序」（`columns[2]`）不变；
  切维度后失效排序键回退默认口径的逻辑不变。
- `colReasoning` 从内嵌 zh/en 词典**删除**（全文零引用）；`colNew` 因最近请求明细表（`RecentTable`）
  仍在使用而**保留**——该表列不变（时间、类型、供应商、模型、会话、输入/缓存/输出/合计、命中率）。

### 11.6 展开子列表列对齐（取代嵌套小表结构）

- **删除**嵌套 `uq-sub-table`（HTML 与 CSS 全文零残留）。展开某行后，模型明细以
  `<tr class="uq-sub-row">` 追加到**同一 `tbody`**，每列一个 `<td>`，与表头**逐列对齐**：
  1) 名称列：缩进 `uq-sub-label` + 展开图标占位「·」+ 模型名；
  2) 请求数；3) 总 Token（`<b>` 模型合计 + 占父行比例，如「1.2万 · 35.8%」；比例 = 模型 total ÷
  父行 total，父行为 0 时不显示）；4) 缓存读；5) 命中率（同 `rateColor` 着色）；6) 输出；
  会话维度追加 7) 开始时间、8) 结束时间（模型桶 `firstTime` / `lastTime`，缺失「—」）。
- 单元格数恒等于表头列数：**按对话 8/8，按天（及其它 6 列维度）6/6**，由 §11.10 的渲染回归断言固定。

### 11.7 复核修复（第二轮，RB5-F1..F7）

| 编号 | 级别 | 问题 | 修复 |
|---|---|---|---|
| RB5-F1 | blocker | 初始实现用 `window.location` / `?sessionId=` 整页跳转，但 DSH Web 的 URL 不参与会话路由 | 改走 `uiWorkspace.openSession`；服务缺失禁用 + 提示（§11.4） |
| RB5-F2 | medium | 降级模式下时间列显示 stats，但排序仍用恒为 -1 的 `row.firstTime` | `sortAccessorOf` 排序与显示同源（§11.3） |
| RB5-F3 | low | 图例全隐藏时误用「暂无数据」文案且折线图可能无图例可点回 | 新增 `legendAllHidden`，柱 / 线都保留图例 |
| RB5-F5 | low | 树「（含等待）」、KPI「（最近活动会话）」、页脚「运行警告：」硬编码全角标点；未知供应商英文界面未本地化 | 新增 `parenOpen` / `parenClose` / `colon` / `providerOther` 键，按语言渲染（服务端「其他」标签保持兼容） |
| RB5-F6 | low | 死键 `noLiveSession` / `noKey` / `settingsReset` / `settingsKind` | 删除；zh/en 各 157 键、同键同序、零未引用 |
| RB5-F7 | low | 「打开」按钮命中区偏小 | `.uq-open-btn` 增加 `min-width:44px` / `min-height:24px`、`touch-action: manipulation`、`:focus-visible` 描边 |

### 11.8 i18n 与兼容

- 内嵌 zh/en 词典各 **157 键**、**同键同序**；第五轮新增 `timeFallbackMark` / `timeFallbackNote` /
  `openSession` / `openSessionHint` / `openSessionCurrent` / `openSessionUnavailable` /
  `legendToggleHint`（以及 RB5-F3/F5 的 `legendAllHidden` / `parenOpen` / `parenClose` / `colon` /
  `providerOther`），删除 `colReasoning` 与四个死键。
- `locale/zh.json` / `locale/en.json` 仅含 `meta`（面板标题与描述），本轮同步更新描述：柱状堆叠与图例、
  时间列降级与 †、会话跳转由 DSH 客户端导航且不支持时禁用提示。
- 无新增 localStorage 键；模块顺序 / 折叠 / 时间维度等既有键与归一化逻辑不变。旧 Host（无区间字段）
  下唯一变化是时间列降级 + 标注，其余功能不受影响。

### 11.9 被本节取代的旧描述（清点）

| 旧章节 / 位置 | 旧表述 | 现状 |
|---|---|---|
| §10.3 / §2.3 柱状图行 | 柱状图固定单系列 token 用量 | 按模型占比堆叠分色 + 图例（§11.2） |
| §2.2 配色 | 多系列按现有调色规则循环取色 | 柱 / 线共用全窗口模型顺序 + `catColor(index)`（§11.2） |
| §10.5 末段 | 「区间内无用量时显示 —，**不回退** `sessions[].stats` 的终身时间」 | 整表 / 整树无区间时间时降级为终身首末并标注；混合场景仍「—」（§11.3） |
| §10.5 / §2.3 列清单 | 含「新增 Token」「推理」 | 六列（按对话八列），`colNew` 仅用于最近请求表（§11.5） |
| 展开行结构（§4.3 / 旧实现） | 行内嵌套 `uq-sub-table` 小表 | 同 `tbody` 的 `uq-sub-row`，逐列对齐（§11.6） |
| 旧实现 / README 旧限制 | 「当前会话」从页面 URL 识别 | `uiWorkspace.selection` 快照 + `dsh.sessions.current` 回退（§11.4） |
| 旧实现（会话行） | 无会话跳转 | 每行「打开」按钮，DSH 客户端导航（§11.4） |

§1 折叠、§3 拖拽排序（模块数量仍为 4）、§4 建树 / 环保护、§5 三项统计口径、§6.2 半开区间与
`kpi.range` / `kpi.total` 约定、§7.1 请求参数、§7.2 其余追加字段、§8 非目标清单、§10.2 / §10.4 /
§10.6 继续有效。

### 11.10 验证与交付

- `node test/selfcheck.mjs` → exit 0，**111 项** `ok` / 0 `FAIL`，末行 `ALL CHECKS PASSED`
  （100 项既有基线 + t7 追加的 11 项第五轮 DOM-less 渲染回归断言：列裁剪、模型顺序 / 配色、降级排序、
  柱 / 线同映射、子行单元格数、旧 Host 表头 † 与说明行、旧 Host 时间排序、会话行 / 树行跳转、
  服务缺失禁用）。
- `node --check client.js`、`node --check index.js`、`node --check test/selfcheck.mjs` → exit 0。
- 复核闭环：t5 修复（RB5-F1/F2/F3/F5/F6/F7）→ t6 独立复核 **pass** → t7 增补 11 项回归断言
  （变异测试证明断言有效）→ t8 独立复核 **pass**。
- 交付：`client.js` / 内嵌词典 / `locale/*.json` / `test/selfcheck.mjs`（本轮实现与测试）；
  `README.md`（第五轮条目与界面结构说明）、本文件 §11、`output/v5-delivery.md`。
  `package.json` 版本保持 1.0.1。
- **需人工验证**：真实 GUI 中点击会话行 / 会话树行的「打开」按钮（本机浏览器桥未运行，代码契约已对照
  DSH 安装包 `@deepseek-ai/dsh-client-ui-workspace` 源码与 selfcheck 的 DOM-less 断言交叉验证）。

---

## 12. 本轮修订（第六轮，2026-11-25）

> 本节由集成任务 t5 在第六轮交付时**追加**，只记录被取代或新增的条款；正文 §0–§9 与 §10、§11 保持原貌。
> **与正文、§10、§11 冲突时以本节为准**，被取代的旧描述清单见 §12.8。版本号（1.0.1）与
> `LEDGER_VERSION`（1）均不变。本轮四项用户反馈 + 一轮打磨：①会话树子行去掉父对话名称后缀
> ②图表悬浮信息窗改为结构化多行浮层 ③热力图独立时间范围（当月/最近三个月/最近半年/自定义）
> ④热力图改单一色相由浅到深。**Host 半新增 `hfrom` / `hto` 请求参数（需重启 DSH 才生效）**，
> 客户端半由 HMR 即时生效；`from` / `to` 语义与口径公式（§5.2、§10.5）完全不变。

### 12.1 变更总览

| # | 用户反馈 | 新条款 | 取代 / 新增 |
|---|---|---|---|
| ① | 会话树子行去掉父对话名称后缀 | §12.2 | 取代 §4.3「子对话行标题旁显示其父对话名称」、§4.5-2 的「含其父名称」 |
| ② | 图表悬浮信息窗改结构化多行（不再糅合一行） | §12.3 | 取代 §2.2「数值提示用原生 `<title>`」、§11.2 的单行 tooltip 格式 |
| ③ | 热力图独立时间范围选择（当月/最近三个月/最近半年/自定义） | §12.4 | 取代 §10.2 末句「热力图窗口…区间联动语义不变」、§2.2「所有图表受功能 6 区间约束」的绝对表述；§7.1 新增 `hfrom`/`hto` |
| ④ | 热力图改单一色相由浅到深表达用量 | §12.5 | 取代 §10.6 的 4 档取色口径（原多色相） |
| ⑤ | 打磨（月末钳制、自定义清空回退、跨午夜重算、对比度、浮层夹取、ARIA/窄屏） | §12.6 | 新增 |

### 12.2 会话树子行去掉父对话名称后缀（取代 §4.3 相应表述）

- **删除**子行「`← {父标题}`」渲染与 `treeRowElements` 的 `parentTitle` 参数（递归 / 顶层调用一并收敛）；
  子行 `td.uq-row-label` 的 `title` 与可见文本都只留**自身标题**。i18n 键 `treeChildOf` 从内嵌 zh/en
  词典与 `locale` 描述中移除（两侧各 −1 键，键序仍一一对应）。
- **保留**：缩进 `paddingLeft: depth * 16px`（层级仍可辨）、`▸/▾`（有子节点）与 `·`（叶节点）图标、
  父行「含 N 个子对话」与**子树合计**、展开 state 为内存不持久化（§4.3）、环 / 断链降级为根（§4.4）、
  逐行「打开」跳转（§11.4）与耗时 / 轮次 / 步骤三项统计（§5）。
- 需求原文「子 agent 的对话展示父对话的名称」**本轮按用户反馈撤销后缀展示**：父子关系仍由缩进 +
  可展开结构表达，不再在子行重复父标题。

### 12.3 图表悬浮信息窗改结构化多行浮层（取代 §2.2 的原生 `<title>` 口径）

- **统一组件**：`ChartTip` + `useChartTip` + `tipHost` 一套，柱状 / 折线 / 走势 / 饼图 / **热力图**五处
  图表共用；原 SVG `<title>` 元素**全部退场**（源码零 `h('title')`），每个 `<svg>` 保留 `role="img"` +
  `aria-label` 以保可访问性。仍然**不引入任何外部浮层/图表库**（§2.2 该限制继续有效）。
- **排版（结构化多行）**：`.uq-tip`（`role="tooltip"`）内首行标题 `.uq-tip-title`（日期或模型名，
  600 字重），其下每项指标一行 `.uq-tip-row` —— 两列 grid（`minmax(0, 1fr) auto`）：左「指标名」省略号
  截断、右「数值」右对齐并 `tabular-nums`。各图行内容：
  | 图表 | 标题 | 指标行 |
  |---|---|---|
  | 柱状 | 日期 | Token 用量、各模型 tokens（占比 %） |
  | 折线 | 模型 | 时间、Token 用量 |
  | 走势 | 日期 | 缓存命中率 |
  | 饼图 | 名称（模型 / 供应商 / 下钻桶） | 总 Token、占比（i18n `tipShare`） |
  | 热力图 | 日期 | Token 用量、请求数 |
- **样式**：绝对定位（`z-index: 5`）、`pointer-events: none`（不抢悬停）、`max-width: 260px`，
  底色 / 描边 / 文字全走 `--dsw-alias-*` 主题 token；暗主题加 `.uq-page[data-uq-theme='dark'] .uq-tip`
  变体（`bg-layer-2` + 更深阴影）。
- **定位**：纯函数 `tipPlacementOf(pointer, box, size)` —— 默认指针右下 14px；右侧放不下翻到左侧、
  下方放不下翻到上方；最后整体夹进容器 `TIP_EDGE = 8px` 内边距，保证任何靠边悬停都不越出图表容器。
  每次 `show` 传估宽 260（= CSS `max-width`）与估高 `34 + 17 × 行数`（只用于夹取，估高偏大只会更靠内）。
  `mouseleave` 立即隐藏。
- 取代 §11.2 的「tooltip：透明整柱覆盖层 `<title>` = 日期 · Token 用量 · 各模型…」单行格式，
  数值口径（占比分母为当日全量）不变。

### 12.4 热力图独立时间范围（取代「窗口跟随顶部筛选」）

- **Host 契约（§7.1 扩展）**：快照请求新增可选 `hfrom` / `hto`（epoch ms，半开 `[hfrom, hto)`），
  解析规则与 `from` / `to` 完全一致（`rangeBound`：trim 后空串视为未传；`Number` 解析；非有限或负数
  → `undefined` 回退）。`heatRangeOf(range)`：`hfrom` / `hto` **任一有效**即得 `{from: hfrom, to: hto}`，
  两个都无效返回 `undefined`。`buildSnapshot` 取 `heatRange = heatRangeOf(range) ?? range` 后只用于
  `heatmapWindow` / `heatmap`；`from` / `to` 仍只作用于 `scopeLines` → `kpi.range`、`counts`、
  `dimensions`、`recent`、`sessionTree`、`sessions`。**两者同传时各走各的，互不牵连**；旧 Host 忽略
  `hfrom` / `hto` 时行为与第六轮之前完全一致（向后兼容）。
- **窗口语义不变**：仍为半开窗口；超过 **371 天**截断为最近 371 天并 `clamped: true`（客户端右上角
  提示）；逆区间归零宽（`from === to === hto`，非负跨度、空序列）；未来日不覆盖（`to` 截到明日 0 点）；
  缺省仍为最近 12 个日历月；零日不下发、由客户端按 `heatmapWindow` 补零。
- **客户端控件**：图表区热力图上方新增范围条 `HeatRangeBar` —— 四档
  `month` 当月 / `quarter` 最近三个月（**默认**）/ `half` 最近半年 / `custom` 自定义。
  `heatWindowFor` 换算（本地日历、半开）：
  - `month` = 当月 1 日 00:00 ~ min(下月 1 日 00:00, 明日 00:00)，不铺未来日；
  - `quarter` / `half` = 今天 00:00 回退 3 / 6 个日历月 ~ 明日 00:00；
  - `custom` = 两个 `type=date`，起日 00:00 ~ 止日次日 00:00；起止都空 → 回退缺省窗口；
    `from ≥ to` → 非法（拦截、不发 `hfrom`/`hto`、显示提示）。
- **持久化**：`dsh-usage-quota:heatRange`，值为 `{preset, from?, to?}`（`preset` 白名单校验、
  `from`/`to` 仅接受 `YYYY-MM-DD`）；缺键 / 坏 JSON / 未知 preset / 坏日期一律回退默认 `quarter`。
- **刷新**：`loadSnapshot(range, heatRange)` 分别下发 `from`/`to` 与 `hfrom`/`hto`；Page 增加
  `heatKey` effect——热力图窗口一变立即重拉（与顶部 `rangeKey` effect 并列、互不触发）。
- **渲染口径**：`HeatmapSvg` 优先用快照 `heatmapWindow`（Host 唯一真相源），缺字段 / 非法时才回退
  自身 `heatWindowFor` 结果；顶部时间筛选不再影响热力图窗口与分档（`ChartsPanel` 以 `heat` 取代 `range`）。
- 取代 §10.2 末句「热力图窗口、图表、聚合表、会话树、最近记录的区间联动语义不变」中的热力图部分，
  以及 §2.2「所有图表受功能 6 的时间区间约束」——**热力图自本轮起以自身范围为准**（其余图表不变）。

### 12.5 热力图单一色相由浅到深（取代 §10.6 的取色口径）

- `--uq-heat-1..4` 改为**同一色相（HSL 212°，蓝）的 4 级明度**，只用一个色相由浅到深表达用量：
  亮主题 `#add3ff → #84b9f5 → #5c97db → #2a64a7`（WCAG 相对亮度 0.627 → 0.462 → 0.295 → 0.124
  单调递减；1 档对白底对比 1.55:1、1↔2 档层次 1.32:1，打磨轮由 `#cce4ff`/`#9cc6f7` 加深）；
  暗主题 `#14365c → #1f5189 → #3573bb → #74aae7`（0.036 → 0.080 → 0.166 → 0.382 单调递增）。
  8 个色值实测色相 211.7°–212.2°（同一色相），两套各自亮度严格单调。
- **档位计算不变**（§10.6）：有数据日按窗口内非零值四分位分 1..4 档，`heatCellsOf` 仍返回
  `bounds` 与 `levelOf`；0 档（无用量日）不取色 —— `fill: transparent` + 1px 主题描边
  （`--dsw-alias-border-l1`），空网格仍可辨识、仍可悬停。
- **图例**：5 个色块（无色「无色 = 无用量」+ `var(--uq-heat-1..4)`）与可见档位文字（`heatBands`）、
  每档 `title` / `aria-label`（`heatLevelTextOf`）同步绑定同一色阶；图例不再出现多色相。

### 12.6 交互打磨（打磨轮 t6，七项边界 / 回退 / 可访问性）

1. **相对档位月末钳制**：`heatWindowFor` 的 `monthsAgo(count)` 改为「按日历月回退 + 把日钳到目标月
   最后一天」（`new Date(year, month + 1, 0).getDate()`）；5/31 回退三个月得 2/28（闰年 2/29），
   窗口恰为 N 个日历月，不再被 `Date` 的日历溢出吃掉 2–3 天。
2. **自定义清空 / 非法回退默认档**：新增 `heatWindowResolved(preset, from, to, now)`——`heatWindowFor`
   返回 `null`（起止都空 / 清空）或 `error`（`from >= to`）时**回退默认档 `quarter` 的窗口**，
   返回 `{range, error, fallback: true, preset: 'quarter'}`。此时档位高亮与 `aria-pressed` 跟随
   **生效档**（最近三个月），自定义两个 date 输入框保留可继续修正；清空显示 `heatFallbackHint`，
   非法显示 `heatRangeInvalid`。请求里的 `hfrom`/`hto` 因此**永远对应控件上高亮的档位**，不再出现
   「控件显示自定义、请求不带窗口」的不自洽。
3. **跨午夜重算**：`heatTodayKey = fmtDay(Date.now())` 进入 `heatInfo` 的 `useMemo` 依赖；跨过 00:00
   后相对档位（当月 / 最近三个月 / 最近半年）按新的一天重算 → `heatKey` 变化 → 立即重拉，
   不依赖 3 s tick 恰好落在新的一天。
4. **亮主题 1 档对比度**：`--uq-heat-1` 由 `#cce4ff`（相对亮度 0.755，对白底 1.30:1）加深为
   `#add3ff`（0.627，**1.55:1 ≥ 1.45**），`--uq-heat-2` 同步 `#9cc6f7 → #84b9f5`（0.462），
   1↔2 档仍留 **1.32:1** 的层次；暗主题色值不变（已 2.4:1 起步）。
5. **浮层高度夹取**：`tipPlacementOf` 增加 `maxHeight`（= min(估高, 容器高 − 2×`TIP_EDGE`)），
   `ChartTip` 把它写进内联 `maxHeight`，CSS `.uq-tip` 加 `overflow: hidden`——10+ 行的多行提示
   （柱状图模型多时）也不会越出容器底边；容器尺寸未知时退回估高。新增纯函数
   `tipSizeOf(rowCount)`（宽 = 260、高 = 34 + 17 × 行数）供 `show` 与自检共用。
6. **ARIA**：`HeatRangeBar` 每个档位按钮带 `aria-pressed={生效档}`（此前只有视觉 `uq-tab-active`）；
   档位组仍是 `role="group"` + `aria-label`。
7. **窄屏**：`.uq-heat-range` / `.uq-heat-range-tabs` / `.uq-heat-range-custom` 加 `min-width: 0`；
   两条提示 `.uq-heat-range-hint` 独占一行（`flex: 1 1 100%`）+ `overflow-wrap: anywhere` /
   `word-break: break-word` / `white-space: normal`，≤360px 时不撑破模块容器、不把两个日期输入挤变形。

### 12.7 i18n 与兼容

- 内嵌 zh/en 词典各 **165 键**、**同键同序**（`client.js` 全部 `t('…')` 引用键都有译文）。
  第六轮新增 **9 键**：`tipShare`、`heatRangeLabel` / `heatRangeMonth` / `heatRangeQuarter` /
  `heatRangeHalf` / `heatRangeCustom` / `heatRangeHint` / `heatRangeInvalid`、打磨轮 `heatFallbackHint`；
  **删除 1 键** `treeChildOf`（子行父名后缀）。`locale/zh.json` / `locale/en.json` 仅同步面板
  `meta.description`（会话树子行去父名、独立范围热力图、单一色相色阶、多行浮层、顶部 KPI 与热力图
  范围各自独立）。
- **localStorage**：新增 `dsh-usage-quota:heatRange`（值 `{preset, from?, to?}`，`preset` 白名单
  `month|quarter|half|custom`，日期仅接受 `YYYY-MM-DD`；缺键 / 坏 JSON / 未知 preset / 坏日期
  一律回退 `quarter`）。其余既有键（模块顺序 / 折叠 / 时间维度）语义不变。
- **兼容**：旧 Host 忽略 `hfrom`/`hto`，快照仍回 `heatmapWindow`——客户端优先用它渲染，因此
  **未重启 DSH 时范围选择条存在但不改变热力图窗口**（回退旧口径：顶部筛选或最近 12 个月），
  不报错、不影响其余四条改动。`from`/`to` 参数语义与 `kpi.range` 口径零变化。

### 12.8 被本节取代的旧描述（清点）

| 旧章节 / 位置 | 旧表述 | 现状 |
|---|---|---|
| §4.3 行结构 / §4.5-2 | 子对话行标题旁显示父对话名称（`← 父标题`）、明细行「含其父名称」 | 删除后缀，只保留缩进与 ▸/▾（§12.2） |
| §2.2 渲染 | 「数值提示用原生 `<title>` 子元素」 | 自绘结构化多行浮层（`role="tooltip"`），仍**不引入外部库**（§12.3） |
| §2.2 数据源 | 「所有图表受功能 6 的时间区间约束」 | 热力图改为按自身范围取数，其余图表不变（§12.4） |
| §10.2 末句 | 「热力图窗口…区间联动语义不变」 | 热力图与顶部时间筛选**解耦**（§12.4） |
| §7.1 请求参数 | 仅 `?from` / `?to` | 增加可选 `hfrom` / `hto`（§12.4） |
| §10.6 取色口径 | 4 档色块 `--uq-heat-1..4`（原多色相顺序色阶） | 固定单一 212° 色相由浅到深（§12.5） |
| §11.2 tooltip | 透明整柱覆盖层单行 `<title>` 文本 | 标题行 + 指标行的两列多行浮层（§12.3） |

### 12.9 验证与交付

- `node test/selfcheck.mjs` → **exit 0**，**139 项** `ok` / 0 `FAIL`，末行 `ALL CHECKS PASSED`
  （111 项既有基线 + t1 的 9 项 Host 窗口参数 + t2 的 12 项第六轮 UI + t6 的 7 项打磨断言；
  r6 / r6+ 共 19 项）。`node --check client.js` / `index.js` / `test/selfcheck.mjs` → exit 0。
- `git diff --name-only` → `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、
  `test/selfcheck.mjs`（本轮实现与测试），另有未跟踪的 `docs/**`、`output/**`（文档与报告）；
  `ledger.js`、`package.json` 等未触碰。版本号保持 **1.0.1**，`LEDGER_VERSION` 仍为 **1**。
- **复核闭环**：t3（审者A 第一轮）**pass**、t4（审者B 第一轮）**pass**（针对 t2 字节）→ t6 打磨改变
  `client.js` / `test/selfcheck.mjs` 字节 → **t7（审者A 打磨复核）pass** 于最终字节（`client.js`
  `3A3EC83424AE…`、`test/selfcheck.mjs` `5E3CB6AAC5D8…`），并用真实 headless Chrome 复核窄屏与
  浮层夹取。
- 交付：`client.js` / `index.js` / `locale/*.json` / `test/selfcheck.mjs`（实现与测试）；
  `README.md`（第六轮条目与界面结构 / 限制说明）、本文件 §12、`output/v6-delivery.md`。
- **需人工验证**：真实 GUI 中悬停五处图表看浮层排版与贴边翻转、切换热力图四档范围看窗口与
  分档变化（本机浏览器桥未运行；t7 已用 headless Chrome 覆盖窄屏与夹取，但未在真实 DSH 面板内操作）。
- **已知遗留**：①浮层高度用估高（34 + 17 × 行数）夹取，估高偏大时 `overflow:hidden` 可能截掉一行
  的半截（不会越界，只影响极端多行时的最后一行可见性）；②跨午夜重算依赖一次成功刷新才能把新窗口
  落到界面（刷新失败时保留旧数据并显示既有 stale 提示）；③Host 端自定义窗口只钳「止日次日」，
  仅填止日时起点按「止日 − 12 个月」推算（与既有 `heatmapWindowOf` 语义一致，未做月末钳制）。


## 13. 本轮修订（第七轮，2026-11-26）

> 本节由集成任务 t4 在第七轮交付时**追加**，只记录被取代或新增的条款；正文 §0–§9 与 §10–§12 保持原貌。
> 第七轮是**纯客户端轮次**：`index.js` / `ledger.js` 未改动（Host 的 `hfrom` / `hto` 仍是第六轮字节），
> `client.js`（含内嵌 zh/en 词典）、`locale/*.json` 面板描述、`test/selfcheck.mjs` 为本轮实现与测试。

### 13.1 变更总览

| # | 用户反馈 | 处置 | 主要落点 |
|---|---|---|---|
| ① | 移除走势图 | 页签只剩柱状 / 折线 / 饼图，组件、分支与词典键全删 | §13.2 |
| ② | 热力图范围切换失效修复 | 旧 Host 忽略 `hfrom`/`hto` 时客户端切片兜底 + 覆盖提示；重启 DSH 后完全生效 | §13.3 |
| ③ | 会话按钮文案改「跳转」 | zh「跳转」/ en `Go`，机制与可访问名不变 | §13.4 |
| ④ | 聚合维度收起/展开列宽固定 | `table-layout:fixed` + `<colgroup>` 像素列宽 | §13.5 |
| ⑤ | Token 以 K/M 显示 + 悬停精确值 | `fmtTokensCompact` / `fmtExact`，浮层与 title/aria 给千分位 | §13.6 |
| ⑥ | 热力格子尺寸随区间自适应 | 四档 20/14/11/8px，pitch / rx / 画布同源 | §13.7 |
| ⑦ | 点击热力格子应用该日 | 鼠标点击 + roving tabindex 键盘选中，切顶部区间为半开该日 | §13.8 |

### 13.2 走势图移除（取代 §2 标题、§2.3 走势图行、§2.4-1 / §2.4-3 / §2.4-5 的「四种图表」表述）

- 图表页签 `CHART_TABS` 恰 **3 项**：柱状图 / 折线图 / 饼图（默认柱状不变）；`TrendChartSvg` 组件与
  `chart === 'trend'` 渲染分支删除；内嵌 zh/en 词典删除 `chartTrend`；`locale/zh.json` / `locale/en.json`
  的 `meta.description` 去掉「走势 / trend」。
- 全树（除注释与本节）零 `TrendChart` / `chartTrend` / 「走势」残留；其余三图的数据源、模型堆叠分色、
  图例显隐、扇区下钻、结构化多行浮层口径全部不变（§11.2 / §12.3 / §12.5 继续有效）。

### 13.3 热力图范围的旧 Host 兜底（补充 §12.4；取代 §12.7 末条与 README 旧「已知限制」中「未重启 DSH 时切档只重拉、窗口不变」的表述）

- **请求窗口归一**：`heatRequestWindowOf(range, now)`——`range` 为空或两端都缺 → `null`；否则按 Host
  同口径换算半开窗口：`end = min(to ?? 明日 0 时, 明日 0 时)`、`start = from ?? end 前 12 个日历月`、
  跨度超 371 天截到最近 371 天并置 `clamped`、逆区间归一为零宽。
- **一致判定**：`heatFallbackOf(snapshotHeatWindow, requestRange, now)` → `{mode, window}`：
  请求窗口为 `null` → `host`（不比较）；快照无合法 `from/to`（更老的 Host）→ `local`；
  快照窗口与请求窗口两端完全相等（当前 Host 已兑现 `hfrom`/`hto`）→ `host`；其余 → `local`（旧 Host），
  `window` = 请求窗口（含 `clamped`）。
- **本地切片**：`local` 路径的渲染窗口 = `heatCoverageCropOf(请求窗口, 缓存覆盖)`（两者交集；
  多段相交取跨度最大的连通片段，同跨度取更晚一段）；窗口内条目由 `heatCacheEntriesOf(日级缓存, crop)`
  取得，**缓存缺失日才是真实零**；覆盖不到的日期**不画格**（不能画成 0 假装无用量）。覆盖与请求
  完全不相交 → 0 格 + 用覆盖总跨度说明「Host 实际给了哪段」；`crop == 请求窗口`（覆盖足够）→
  **不提示**。提示仅在覆盖不足 / 无法判断时出现；用户反馈原句「+ 重启提示」为概括说法，以本节
  三态语义为准（t1 任务书 / t5 验收 / t10 复核口径一致）。
- **日级缓存（点击不塌缩）**：Page 持有 `heatCacheRef`（`heatCacheInit`），每次快照落地前
  `heatCacheMerge(快照 heatmap, 快照 heatmapWindow)`：条目按 `dayKey` 覆盖写入（新快照更权威）、
  宣告窗口并入覆盖区间（重叠 / 相接合并）、日级上限 `HEAT_CACHE_MAX_DAYS = 800`（超出按日期淘汰最旧）、
  覆盖最多 32 段。旧 Host 下点击某日使顶部筛选收窄、接口只回 1 天时，缓存保留此前覆盖与条目 →
  热力图**不塌缩**。Host 升级后窗口一致 → 走快照路径，缓存不参与。
- **提示文案**：`heatHostCoverage`「当前 Host 仅提供 {from} 至 {to} 的热力数据；重启 DSH 后可显示
  完整范围。」；无任何覆盖信息时退回 `heatHostStale`「当前 Host 未支持独立热力图范围，重启 DSH 后
  生效。」；两者都挂 `.uq-heat-stale`（warn 色）。Host 升级后窗口一致，提示自动消失。
- **极旧 Host 边界（已知遗留，不阻塞）**：快照完全没有 `heatmapWindow` 时无法判断覆盖，只出
  空态 + `heatHostStale`（0 格、不虚构零、不崩）；后续可按返回条目 min/max dayKey 推覆盖。

### 13.4 会话按钮文案「跳转」（取代 §11.4 的「打开」措辞与 §11.7 RB5-F7 的名称；机制不变）

- 内嵌 zh/en `openSession`：`跳转` / `Go`；`openSessionHint`：`在 DSH 中跳转到该会话` /
  `Go to this session in DSH`；`openSessionCurrent` / `openSessionUnavailable` 同步为跳转口径。
- `OpenSessionButton` 的 `title`、`aria-label`（= title + `: ` + sessionId）、`aria-disabled`、
  `stopPropagation` / `preventDefault`、命中区（≥44×24px）与焦点样式全部不变；导航仍走
  `uiWorkspace.openSession`，**URL 不参与会话路由**（§11.4 其余条款继续有效）。

### 13.5 表格固定列宽（补充 §11.5 / §11.6；取代「列宽按内容自适应」的旧行为）

- `MAIN_COLUMNS` 增加 `width`：名称 280、请求数 84、总 Token 116、缓存读 116、命中率 92、输出 92；
  `TIME_COLUMNS` 开始 / 结束各 130；会话树 `TREE_COLUMN_WIDTHS = [280, 136, 156, 96, 68, 68, 130, 130]`
  （名称 / 自身 / 合计 / 耗时 / 轮次 / 步骤 / 开始 / 结束）。
- 主表与会话树表 `<table>` 加 `uq-table-fixed`（`table-layout: fixed`），列宽由 `fixedColgroup` /
  树表 `<colgroup>` 逐列下发；`.uq-table-fixed th, td` 加 `overflow: hidden` + `text-overflow: ellipsis`，
  行内名称 `.uq-row-label-text` 固定省略宽度（180px，`title` 保留全文），超宽由 `.uq-table-wrap`
  横向滚动兜底。
- 展开 / 收起模型子行前后**逐列宽度完全相等**（按对话 8 列 / 按天等 6 列 / 会话树 8 列，colgroup
  数组断言相等）；列定义、表头、主行、子行、排序入口、双击表头排序与「切维度后失效排序键回退」
  逻辑均不变（§11.6 继续有效）。

### 13.6 Token K/M 紧凑显示 + 千分位精确值（新增展示口径；数据字段与计算口径不变）

- `fmtTokensCompact(value)`：非有限 → `—`；`< 1000` 原样；否则先四舍五入到 1 位小数的 K，若进位到
  1000K 则转 M；`≥ 1e6` 用 M（1 位小数）；去掉无意义的 `.0`；**最大单位 M**（1.2e9 → `1200M`，
  不出现 G）。边界：`999 → 999`、`999,949 → 999.9K`、`999,950 / 999,999 → 1M`、`1e6 → 1M`、
  `1.2e6 → 1.2M`、`1.2e9 → 1200M`。
- `fmtExact(value)`：千分位精确值（`1,234,567`），用于 `title` / `aria-label` 与浮层可见括号值。
- 应用面：KPI 卡（值 + 副行，`title` 精确值）、聚合维度 total / cacheRead / output 与模型子行、
  会话树自身 / 合计 / 子树合计、最近请求表、图表 Y 轴刻度（文字紧凑 + `aria-label` 精确；按
  t5-F5 决策不再使用不显示的 SVG `title`）、柱 / 折线 / 饼 / 热力浮层（`tipTokenRow`：紧凑值 +
  `.uq-tip-exact` 括号精确值，紧凑 = 精确时不重复；图形元素 `aria-label` 带精确值）、饼图圆心
  （aria + 悬停浮层）、热力图图例可见档位行（紧凑）与其 `title`（精确区间）、日格 aria / 浮层。
- **不参与换算**：请求数 / 轮次 / 步骤仍走 `fmt` 精确计数；token 计算口径与数据来源不变。
- 第二轮修正：先四舍五入再定档（消除 `1000.0K`）；`fmtExact` 仍给 `title` / `aria`，而「悬停可见
  精确值」由 `tipTokenRow` 在浮层内可见兑现（避免 pointer-events:none 的浮层 title 不可见问题）。

### 13.7 热力图格子尺寸自适应（新增；色阶与档位口径不变）

- `HEAT_SIZE_TIERS`：≤35 天 `cell = 20`、≤100 天 `14`、≤200 天 `11`、其余 `8`；
  `heatSizeTierOf(dayCount)` 返回 `{cell, pitch, rx}`——大格缝 3px、其余 2px；rx 大格 3、小格 2。
- `heatCellsOf` 用同一 `metrics` 计算日格 `x/y/宽/高/rx`、月份标签坐标（`pitch`）、画布宽
  （`HEAT_LEFT + cols × pitch + 4`，与最右标签宽取大）与行高（`HEAT_TOP + 7 × pitch + 4`）；
  图例尺寸不变。短窗口（单日 / 昨天 / 本周）格子 20px 一眼可辨，长窗口（一年 / 371 天）8px 不无限变宽。

### 13.8 点击 / 键盘把该日应用为时间区间（新增交互；与 §6.2 半开区间一致）

- **鼠标**：点击日格 → `selectHeatDay(dayKey)`（仅接受 `YYYY-MM-DD`）：`setCustomFrom(dayKey)` 与
  `setCustomTo(dayKey)` 同时设为该日、`setTimePreset('custom')`、持久化
  `dsh-usage-quota:timeRange = {preset: 'custom'}`；按 §6.2 换算为半开 `[该日 00:00, 次日 00:00)`
  （即 `from = to = 该日`）；`rangeKey` effect 立即重拉一轮（KPI / 图表 / 聚合表 / 会话树 / 最近请求
  随该日刷新），**不展开行**，也不改热力图自身的范围档位。
- **键盘（roving tabindex）**：`HeatmapSvg` 维护 `heatFocusDay`；`focusDayKey` 在窗口内原样用、
  越界（快照刷新 / 切范围后原日消失）钳到窗口首 / 末、首次渲染取「窗口内今天，否则窗口最后一天」。
  每格 `tabIndex = day.key === focusDayKey ? 0 : -1`（**整张网格恰好 1 个 Tab 停靠点**）并带 `data-day`；
  `svg` 容器 `role="group"` + 含窗口范围的 `aria-label`（`heatGridLabel`）+ `onKeyDown`：←/→ ±1 天、
  ↑/↓ ±1 周（均 clamp 在窗口内）、Home / End 到首末、Enter / Space 应用焦点日（首次回车把默认焦点日
  固化进 state）；每次移动后 effect 通过 `[data-day="…"]` 把 DOM 焦点跟到新格子；鼠标点击同步焦点日。
- 日格 `role="button"`、`aria-label` = `{day}：Token {tokens}，请求 {requests}`（`heatCellLabel`，
  日期 / 紧凑 Token / 精确请求数）；网格下可见提示 `heatGridHint`「点击格子，或按方向键选择后回车
  查看该日明细」。`.uq-heat-cell`：`cursor: pointer` + hover 描边 + `:focus-visible` 描边 + drop-shadow
  （与 hover 区分）。
- 容器由 `role="img"` 改为 `role="group"`，避免把可聚焦的 `role="button"` 子控件对辅助技术折叠。
- **取代** t5 临时口径：全部日格 `tabIndex = -1`（整块热力图无键盘入口）不再使用；t5 的
  「全格 -1」断言已替换为 roving 断言（单一停靠点 + 方向键 / Home / End / Enter / Space + 越界钳位）。

### 13.9 i18n 与兼容

- 内嵌 zh/en 词典各 **170 键**、同键同序：新增 `heatHostStale` / `heatHostCoverage`（兜底提示）、
  `heatGridHint` / `heatCellLabel` / `heatGridLabel`（键盘与网格语义）、`heatClickHint`（日格浮层
  点击提示行）；删除 `chartTrend`；修改 `openSession` / `openSessionHint` / `openSessionCurrent` /
  `openSessionUnavailable` 与 `heatGridHint` 文案。`locale/zh.json` / `locale/en.json` 只同步
  `meta.description`（去走势、补热力兜底与格子点击 / K/M 描述）。
- **localStorage 无新增键**：`dsh-usage-quota:heatRange` 语义不变；`dsh-usage-quota:timeRange`
  仍只存 `{preset, from?, to?}`（点击日格写入 `preset: 'custom'` + 该日）。
- **兼容**：`index.js` / `ledger.js` / 请求参数完全未变（Host 半仍是第六轮字节）——旧 Host 下第 ②
  条走客户端兜底并提示，其余六条不依赖 Host；未重启 DSH 时热力图的独立范围由客户端切片
  **近似兑现**（覆盖以 Host 实际返回为准），重启后与 Host 完全一致（替代 §12.7 末条的旧表述）。

### 13.10 被本节取代的旧描述（清点）

| 旧章节 / 位置 | 旧表述 | 现状 |
|---|---|---|
| §2 标题 / §2.3 走势图行 / §2.4-1·3·5 | 「四种图表」含走势图（缓存命中率） | 走势图移除，页签只剩柱 / 折 / 饼（§13.2） |
| §11.4 / §11.7 RB5-F7 / README 旧条目 | 会话按钮文案「打开」 | 「跳转」/ `Go`，机制与可访问名不变（§13.4） |
| §11.5 / §11.6 | 列宽未规定（表格按内容自适应） | `table-layout:fixed` + 固定像素列宽（§13.5） |
| 全文展示口径 | token 一律精确千分位（`fmt`） | token 用 K/M 紧凑，精确值走 title / aria / 浮层（§13.6）；计数仍精确 |
| §12.4 末 / §12.7 兼容段 / README 旧「已知限制」 | 「未重启 DSH 时切档只触发重拉、窗口不变」 | 客户端按请求窗口切片兜底 + 覆盖提示，重启后完全生效（§13.3） |
| §10.6 / 旧热力实现 | 热力格子固定 11px | 四档 20 / 14 / 11 / 8px（§13.7） |
| 热力图交互（旧） | 日格只可悬停 / 不可点击 | 点击 / 键盘应用该日为顶部区间（§13.8） |
| t5 临时键盘口径 | 全部日格 `tabIndex = -1`（无键盘入口） | roving tabindex：1 个 Tab 停靠点 + 方向键 / Home / End / Enter（§13.8） |
| 热力日格 aria（t5） | `{day}：Token {tokens}，请求 {requests}，回车查看该日明细` | `{day}：Token {tokens}，请求 {requests}`（键盘说明移到 `heatGridHint` 与容器，§13.8） |

### 13.11 验证与交付

- `node test/selfcheck.mjs` → **exit 0**，**158 项** `ok` / 0 `FAIL`，末行 `ALL CHECKS PASSED`
  （139 项第六轮基线 + 14 项 client r7 + 3 项 client r7 repair + 2 项 client r9）；
  `node --check client.js` / `node --check index.js` → **exit 0**。
- `git diff --name-only` → `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、
  `test/selfcheck.mjs`；另有未跟踪的 `docs/**`、`output/**`（文档与报告）。其中 `index.js` 的 diff
  来自第六轮（mtime 早于本轮开始，本轮未触碰；Host 半字节 `9BCF3164B6F02E29…` 与第六轮终验一致）；
  `ledger.js` / `package.json` / `cordis.patch.yml` / `icon.svg` 未改。版本号保持 **1.0.1**，
  `LEDGER_VERSION` 仍为 **1**。
- **复核闭环（如实记录字节归属）**：
  - 第一轮：t2（审者A）/ t3（审者B）均 `needs_revision`——findings 覆盖 RA-F1（浮层精确值）、
    RA-F2（图例 title 精确区间）、F1a（未覆盖日 ≠ 零）、F1b（点击不塌缩）、F3（单位进位边界）、
    F4（键盘停靠）、F5（精确值提示）、F6（图表类名混用）等。
  - 第二轮：t5 修复（F1a/F1b/F3/F4/F5/F6 + RA-F1/RA-F2）→ **t6（审者B）`pass`，绑定 t5 字节**；
    t7 追加图例可见档位行的精确 `title`（只加一个属性）→ **t6 的 verdict 不再覆盖此后字节**；
    **t8（审者A）`needs_revision`**（RA2-F1：键盘可达性回归，全格 `tabIndex=-1`）。
  - 第三轮：t9 实现 roving tabindex + 2 条 r9 断言 → **t10（审者A）`pass`**，对**最终字节**
    （`client.js cdb81234caf67b73825e1760c373e13d1336aee2d3b16951ad83c4de11249f49` / 195,521 B；
    `test/selfcheck.mjs cd2e3d0f5db826a9ee7aa9ab4c6145379fc05789e08602144bd350e5675f315b` / 196,846 B；
    复核期间哈希未变），无 findings。
  - 因此**最终字节的独立复核只有 t10**；t6 的 `pass` 只覆盖 t5 时点，**不得表述为「审者B 复核了
    最终字节」**。
- 交付：`client.js` / `locale/*.json` / `test/selfcheck.mjs`（实现与测试）、`README.md`
  （第七轮条目 + 界面结构 / 已知限制 / 自检同步）、本文件 §13、`output/v7-delivery.md`。
- **需人工验证**：真实 GUI 中悬停图表与表格看「K/M（千分位）」；点击 / 键盘（方向键 + 回车）选热力
  格子看顶部区间与明细刷新；切换热力图四档看格子尺寸与窗口变化；热力独立范围**重启 DSH 后**在真实
  Host 上确认兜底与提示退出。
- **已知遗留（低优先，不阻塞）**：①极旧 Host 无 `heatmapWindow` → 热力图空态（见 §13.3 末）；
  ②多段覆盖且与请求不相交时，提示用 min–max 跨度，可能被读成连续区间；③Y 轴精确值在 `role="img"`
  的 SVG 内对辅助技术不可见（仅供自检 / DOM 读取；聚合表与浮层另有精确值）；④窗口变化后焦点日
  会钳到新窗口（`tabIndex` 仍只 1 个）但不主动移动 DOM 焦点，Tab 到网格即可进入。



