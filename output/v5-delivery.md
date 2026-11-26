# 交付报告：dsh-usage-quota 第五轮（柱状堆叠分色 / 时间列降级 / 会话跳转 / 列裁剪 / 子行对齐）

- 日期：2026-11-25
- 任务：t4 集成验证与交付（依赖 t1 客户端五项、t5 修复 RB5-F1..F7、t7 增补 11 项回归断言、
  t6 / t8 双审者复核 pass）
- 最终验证字节（终验时点，sha256 前 12 位；完整摘要见 §3.1）：
  `client.js` `535718A172FB`、`index.js` `06DFB3966567`、`locale/zh.json` `C28F4E3856B5`、
  `locale/en.json` `5C566579B21B`、`test/selfcheck.mjs` `E0EC29A289A2`、`README.md` `FCCEE7D955EF`、
  `docs/spec/requirements.md` `B706102FFC02`
- 版本号：**不变（1.0.1，`package.json` 未改，`LEDGER_VERSION` 仍为 1）**
- 生效方式：本轮为**纯客户端改动**（`client.js` 含内嵌 zh/en 词典、`locale/*.json` 面板描述）——
  **浏览器半由 HMR 热更新即时生效**；时间列的**区间口径**依赖第四轮 Host 半的
  `firstTime`/`lastTime`，**Host 半需重启过 DSH 才下发**，未重启时按第 ② 条自动降级并标注。
- 交付范围：实现由 t1 交付五项、t5 第二轮修复、t7 回归基线；文档侧由本任务改动 `README.md`、
  `docs/spec/requirements.md`（追加 §11）与本报告 `output/v5-delivery.md`。

## 一、五条用户反馈逐条状态

| # | 用户反馈 | 状态 | 实现与验证要点（integrator 亲自读码 + 独立探针 + selfcheck 断言） |
|---|---------|------|--------------------------------------------------------------|
| ① | 柱状图按模型堆叠分色（当日柱由各模型占比构成） | ✅ 完成 | `orderedModelsOf`（`client.js:1010-1020`）按窗口内模型 token 合计降序定序，`modelColorsOf`（`:1021`）= `catColor(index)`；`BarChartSvg`（`:1075-1175`）对每根柱 `segmentsOf` 自底向上按模型占比堆叠，段高 = `innerH × value/max`、仅最顶段 `rx=1.5`（`:1132-1143`）；图例按钮带 `aria-pressed` / `uq-legend-off`（`:1151-1160`），全隐藏显示 `legendAllHidden`（`:1165`）；透明整柱覆盖层 tooltip 列当日合计 + 各模型 tokens（占比）（`:1113-1125`、`:1144-1149`）；当日无模型明细才退单色整柱，图例隐藏不会让柱「复活」（`:1091-1108`）。折线图改用同一映射（`:1182`、`:1200-1214`）。**selfcheck r5**：模型顺序 / 配色、柱图例、折线同映射 3 条断言通过；另有审者渲染探针实测「各段像素高度 = 占比 × 轴高、自底向上连续、跨日同色且与折线同色」。 |
| ② | 聚合维度开始 / 结束时间优雅降级（Host 无区间时间时回退终身首末并在表头标注） | ✅ 完成 | 按对话表：`fallbackTimes` = 所有行都没有区间 `firstTime`/`lastTime`（`client.js:877-886`）；降级取 `sessions[].stats` 的 `firstEventAt`/`lastEventAt`（`spanOfRow`），表头 † + `timeFallbackNote` 说明行（`:912-919`、`:969`）；排序与显示同源（`sortAccessorOf`，`:887-893`）。会话树：`treeHasRangeSpan` 全树检测（`:1684-1699`）、`lifetimeSpanOfTree` 后代 min/max（`:1702-1721`），节点行 / 子树合计行降级取值与表头 † + 说明行（`:1760-1762`、`:1797-1809`、`:1831-1851`）；Host 提供区间时间时自动切回且不显示标注。**selfcheck r5**：旧 Host † / 说明行、旧 Host 时间表头真实重排 2 条断言通过。 |
| ③ | 会话行与会话树行支持跳转到该会话 | ✅ 完成（实现与最初设想不同，见下） | 每行「打开」按钮 `OpenSessionButton`（`client.js:839-858`），点击 `stopPropagation`/`preventDefault` 后调用 `sessionNav.open(targetId)`；`apply` 内惰性解析 DSH 客户端服务 `ctx.get('uiWorkspace') ?? ctx.uiWorkspace`（`:2433-2440`）并调用 `workspace.openSession(sessionId)`（`:2441-2450`）；当前会话由 `currentSessionIdOf` 读 `uiWorkspace.selection` 快照、服务缺失时读 `dsh.sessions.current` 持久化快照（`:507-529`）。目标为当前会话 / 服务缺失时 `aria-disabled` + 对应提示且不导航；无目标不渲染。按对话表在标题单元渲染（`:933`），会话树行同样渲染（`:1774`）。**selfcheck r5**：会话行 / 树行 / 服务缺失禁用 3 条断言通过。**说明**：最初计划「替换 URL 中的 sessionId」，第一轮复核（审者A）指出 **DSH Web 的 URL 不参与会话路由**（blob 为 blocker R5-A-1），已按审者要求改为 DSH 客户端服务导航，全文已无 `window.location` / `?sessionId=` / `SESSION_ID_RE` / `detectSid`。 |
| ④ | 移除聚合维度「新增 Token」「推理」两列 | ✅ 完成 | `MAIN_COLUMNS`（`client.js:860-867`）恰 6 列：名称 / 请求数 / 总 Token / 缓存读 / 命中率 / 输出；`colReasoning` 全文零命中（内嵌 zh/en 词典已删），`colNew` 仅剩 `RecentTable` 表头与 zh/en 两个键（`client.js:114/273/975`），最近请求明细表列不变；表头 / 主行 / 子行 / 排序入口均由列定义派生，默认排序仍 `columns[2]`（总 Token 降序）。**selfcheck r5**：六列且无 input/reasoning 断言通过。 |
| ⑤ | 修复展开子列表列错位（改为与表头同结构的行） | ✅ 完成 | 删除嵌套 `uq-sub-table`（HTML/CSS 全文零残留）；展开后在同一 `tbody` 追加 `<tr class="uq-sub-row">`，每列一个 `<td>`（`client.js:941-961`），模型名缩进 `uq-sub-label` + 展开图标占位「·」，占比并入总 Token 单元格（`「1.2万 · 35.8%」`），会话维度追加模型桶开始 / 结束时间；单元格数与表头恒等（**按对话 8/8、按天等 6 列维度 6/6**）。**selfcheck r5**：子行单元格数按两种维度真实渲染断言通过。 |

## 二、复核闭环

- **t5（修复第二轮）**：RB5-F1（会话跳转改 DSH 客户端导航，blocker）、RB5-F2（降级时间排序与显示同源）、
  RB5-F3（图例全隐藏文案与可点回）、RB5-F5（全角标点 / `providerOther` i18n）、RB5-F6（四个死键清理，
  zh/en 各 157 键同键同序）、RB5-F7（「打开」按钮命中区 44×24、focus 描边）。
- **t6（独立复核，审者B）**：**pass**——未读审者A 结论，基于真实代码 / 实时快照 / DSH `app.asar` 源码与
  自写渲染探针逐项复核。
- **t7（回归基线）**：在 `test/selfcheck.mjs` 追加 **DOM-less 渲染回归 harness**（`node:vm` + 最小 React 桩
  加载真实 `client.js`），断言 100 → **111** 项；并用定向变异测试证明断言有效（4 个变异全部被对应断言捕获）。
- **t8（独立复核，审者A）**：**pass**——三项 round-1 findings（R5-A-1 blocker / R5-A-2 medium /
  R5-A-3 low）全部闭环；复核字节 `client.js 535718a1…` / `test/selfcheck.mjs e0ec29a2…`，另用仓库外
  只读探针 170/170 与新增自检 111/111 交叉验证。
- **覆盖字节说明**：t6 审阅的 `client.js` 即最终字节 `535718A172FB`；t7 只改 `test/selfcheck.mjs`
  （最终 `E0EC29A289A2`）；t8 在 t7 后字节上复核通过。本报告全部命令与探针均在最终字节上执行。

## 三、终验证据（integrator 亲自执行）

### 3.1 契约命令与字节

| 命令 / 项 | 结果 | 证据 |
|------|------|------|
| `node test/selfcheck.mjs` | **exit 0** | **111 条 `ok` / 0 `FAIL`**，末行 `ALL CHECKS PASSED`（100 条既有基线 + 11 条第五轮 DOM-less 回归断言；两次运行一致，约 9 s） |
| `node --check client.js` | **exit 0** | 无输出（语法通过） |
| `node --check index.js` | **exit 0** | 无输出（语法通过） |
| `node --check test/selfcheck.mjs` | **exit 0** | 无输出（语法通过） |
| `git diff --name-only` | **exit 0** | `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、`test/selfcheck.mjs` —— 全部落在允许范围（`index.js` 属前几轮累计改动，本轮未触碰：mtime 08:59 早于本轮 18:xx）；无 `package.json`、`ledger.js`、`cordis.patch.yml`、`icon.svg` 越界改动 |
| 未跟踪项 | 预期 | `.agent-teams/`（团队状态）、`docs/`（本任务追加 §11）、`output/`（本报告）——`docs/**`、`output/**` 是本任务契约内范围 |

最终字节 sha256（前 16 位）：`client.js` `535718A172FB9129`、`index.js` `06DFB39665673062`、
`locale/zh.json` `C28F4E3856B5F951`、`locale/en.json` `5C566579B21BA753`、
`test/selfcheck.mjs` `E0EC29A289A2CAD6`、`README.md` `FCCEE7D955EF06C9`。

### 3.2 integrator 独立静态探针（`%TEMP%\uq-t4-integration-probe.mjs`，不入库，26/26 全绿）

直接从真实 `client.js` 源码切片断言，不依赖任何审者结论：

- **① 柱状堆叠（6 条）**：`orderedModelsOf` 定义且柱 / 线两处使用；`y = topOf - innerH × ((acc+value)/max)`
  与 height 计算存在；仅最顶段圆角；`hasDetail` 守卫单色退化；图例 `aria-pressed` 与 `legendAllHidden`；
  tooltip 合计 + 各模型占比。
- **② 时间降级（5 条）**：按对话表「所有行都无区间时间」条件；表头 † + 说明行；降级排序用 `spanOfRow`；
  树 `treeHasRangeSpan` + `lifetimeSpanOfTree` + `!treeHasRangeSpan(roots)` 触发。
- **③ 会话跳转（6 条）**：按钮调用 `sessionNav.open(targetId)`；`ctx.get('uiWorkspace') ?? ctx.uiWorkspace`
  惰性解析；调用 `workspace.openSession(sessionId)`；无 `location.href/assign/replace`、无 `SESSION_ID_RE`/
  `detectSid`；当前 / 不可用禁用提示；`stopPropagation` + `preventDefault`。
- **④ 列裁剪（4 条）**：`MAIN_COLUMNS` 恰 6 列且无 input/reasoning；`colReasoning` 全文零引用；
  `colNew` 仅 RecentTable + 两键；默认排序仍 `columns[2]`。
- **⑤ 子行对齐（3 条）**：同 `tbody` 的 `uq-sub-row`、无 `uq-sub-table`；子行恰 **8 个 `<td>`**
  （6 基础 + 2 会话时间列）；`uq-sub-label` 缩进 + 占比并入合计格。
- **i18n（2 条）**：内嵌 zh/en 各 157 键且同键同序；四个死键不存在。

### 3.3 integrator 亲自读码抽查（非仅信审者）

逐段读过并核对：`client.js:507-532`（当前会话来源与 `providerOther`）、`:549-551`（降级标注 CSS）、
`:836-970`（会话跳转控件 / 六列定义 / 降级判定与排序 / 主行与子行逐列渲染）、`:1004-1232`（模型顺序 /
配色 / 柱状堆叠 / 图例 / tooltip / 折线复用映射）、`:1672-1852`（树降级检测、终身跨度、节点与合计行、
表头 † 与说明行）、`:2025-2052`（`sessionNav` 组装与 KPI sid 来源）、`:2427-2490`（`apply` 惰性解析服务 /
`openSession` 调用 / slots 注入）。全部与五条反馈一致，无「只在报告里成立」的结论；同时复核了第一轮
blocker 的收敛结果（无 URL 跳转残留）。

## 四、文档更新明细（本任务交付）

1. `README.md`
   - 「最近更新」顶部新增「**第五轮**」条目（版本号不变），逐条写清任务要求五点：①柱状图按当日模型
     占比堆叠分色（柱 / 线同模型同色、图例可显隐）②开始 / 结束时间在旧 Host 下降级为会话终身首末事件
     时间并标 † 与说明行、**重启 DSH 后自动切回区间口径**③会话跳转改用 DSH 客户端服务
     `uiWorkspace.openSession`（**URL 不参与路由**，服务不可用时按钮禁用并提示）④移除「新增 Token」
     「推理」两列 ⑤展开子列表改为与表头同结构的行、逐列对齐；并注明**本轮为客户端改动、浏览器半 HMR**，
     区间口径依赖 Host 半重启。
   - 「最近更新」末尾历史说明更新：第四轮「柱状单系列」「时间列不回退终身」已被第五轮取代。
   - 「界面结构」更新：指标卡当前会话来源、聚合维度（展开行同结构 / 时间降级 / 每行「打开」）、
     图表区（柱状堆叠 + 图例 + 同色折线）。
   - 「自检」段更新为 **111 项**（100 基线 + 11 第五轮 DOM-less 回归 harness 说明）。
   - 「已知限制」更新：当前会话由 `uiWorkspace.selection` / `dsh.sessions.current` 识别、URL 不参与路由；
     会话跳转依赖 DSH 客户端服务，缺失时禁用提示。
2. `docs/spec/requirements.md`：**追加 §11「本轮修订（第五轮，2026-11-25）」**（未重写正文 §0–§9 与 §10）——
   变更总览 §11.1；柱状堆叠 §11.2；时间降级 §11.3；会话跳转 §11.4；列裁剪 §11.5；子行对齐 §11.6；
   复核修复 RB5-F1..F7 §11.7；i18n 与兼容 §11.8；**被取代旧描述清点表** §11.9；验证与交付 §11.10。
3. 本报告 `output/v5-delivery.md`。

## 五、遗留说明与需人工验证项（重要）

1. **【需人工验证】真实 GUI 点击「打开」按钮**：本机浏览器桥未运行（Chrome 未开 / 扩展未加载），
   无法在真实面板里点一次会话行与会话树行的「打开」按钮。代码契约已由三路证据交叉验证：
   ① DSH 安装包 `@deepseek-ai/dsh-client-ui-workspace` 源码确认服务名 `uiWorkspace`、
   `openSession(sessionId)` 为公共导航入口、`selection` 快照持久化名 `dsh.sessions.current`；
   ② selfcheck r5 的 DOM-less 渲染断言真实触发 `openSession` 且不导航 URL；③ integrator 读码。
   **建议**：重启 DSH、打开「Token用量统计」面板后，点一次按对话表某行的「打开」与会话树某行的「打开」，
   确认切换到目标会话；当前会话那一行的按钮应禁用并提示「该会话就是当前会话，无需跳转」。
2. **时间列两种口径是预期行为**：Host 未下发区间时间（未重启 DSH / 旧版 Host）→ 整表（整树）降级为
   会话终身首末事件时间 + 表头 † + 表下说明；重启后自动切回**区间口径**且标注消失。面板可同时出现
   「区间口径的 token 列」与「终身口径的耗时 / 轮次 / 步骤 + 降级时间列」，属契约设计
   （`docs/spec/requirements.md` §11.3）。
3. **会话跳转的服务依赖**：`uiWorkspace` 缺失（非 DSH Web 环境 / 服务未挂载）时按钮禁用并提示，
   不整页跳转；服务在插件 apply 之后才挂载也可用（惰性解析），服务恢复后按钮自动可用。
4. **柱状图 tooltip 分母**：tooltip 的合计与各模型占比始终按**当日全量**计算（含被图例隐藏的模型）；
   图例隐藏只影响柱段可见性，不让数据「消失」——这是与「全隐藏」提示配套的既定口径（§11.2）。
5. **后续建议（不阻断本轮）**：第五轮新增的 DOM-less 渲染回归 harness 机制可复用——后续可低成本为
   热力图纯函数（分档 / 图例区间文案 / 窗口）补充同类 selfcheck 断言，避免只靠审者探针覆盖。
6. **环境说明**：本轮未做真实浏览器像素级终验；审者已用渲染探针（含像素高度 / 颜色 / tooltip / 排序）
   覆盖视觉与交互细节。`output/refine-delivery.md`、`output/heatmap-fix-delivery.md`、
   `output/chart-enhancements-delivery.md` 为往轮报告，保持原貌；`docs/analysis.md` 为审计原稿，未改。
