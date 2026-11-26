# 交付报告：dsh-usage-quota 第七轮（走势图移除 / 热力兜底 / 跳转文案 / 固定列宽 / K/M / 格子自适应 / 点击取日）

- 日期：2026-11-26
- 任务：t4 集成验证与交付（依赖 t1 客户端七项、t2/t3 首轮复核、t5 修复、t6 审者B pass、
  t7 补缺、t8 审者A needs_revision、t9 roving tabindex 修复、t10 审者A pass 于最终字节）
- 最终验证字节（sha256 全长 / 大小）：
  - `client.js` `CDB81234CAF67B73825E1760C373E13D1336AEE2D3B16951AD83C4DE11249F49` / 195,521 B
  - `test/selfcheck.mjs` `CD2E3D0F5DB826A9EE7AA9AB4C6145379FC05789E08602144BD350E5675F315B` / 196,846 B
  - `index.js` `9BCF3164B6F02E291A5F2AAE570D08832B28879C7CA4D3C8C96F98629D03E0CB` / 72,408 B（**本轮未改**，与第六轮终验字节一致）
  - `locale/zh.json` `3CCCEB5A3E6D6FFA4540DE70F5CD923DB7338717926F810B24082F8D34A5D2E8` / 1,537 B
  - `locale/en.json` `8C5DF184679027F32AAFEE3BCE6B58C07C6D56F3FF32A657D119B8A89CE7F7E7` / 1,742 B
  - `README.md` `809BD33A4C0BE935626E1BAD559809DE63D4861DB6655D5DBFEC4166DEA00900` / 33,195 B（本任务）
  - `docs/spec/requirements.md` `5C7B3E4C4EE99B594BEABE8946B0907162F4482591215F9D53DDEAB4A99DAD8A` / 80,122 B（本任务）
- 版本号：**不变（1.0.1；`package.json` 未改，`LEDGER_VERSION` 仍为 1）**
- 生效方式：**纯客户端轮次**——`client.js`（含内嵌 zh/en 词典）、`locale/*.json` 面板描述、
  `test/selfcheck.mjs` 由 **HMR 热更新即时生效**。`index.js` / `ledger.js` 未改动，
  热力图独立窗口参数 `hfrom` / `hto` 仍是第六轮 Host 字节：**没重启过 DSH 时第 ② 条由客户端切片
  兜底并提示，重启 DSH 后完全生效**（自动回 Host 路径）。
- 交付范围：实现由 t1（七项首版）+ t5（第二轮修复）+ t7（图例精确 title）+ t9（roving tabindex）
  交付；文档由本任务改 `README.md`、`docs/spec/requirements.md`（追加 §13）与本报告。
  **本任务未改任何实现代码**（终验前后 `client.js` / `test/selfcheck.mjs` / `locale/*` 哈希不变）。

## 一、七条用户反馈逐条状态

> 状态依据 = integrator **亲自读当前字节源码**（行号为终验时点）+ `node test/selfcheck.mjs` 对应断言
> 全绿 + t10（审者A）对最终字节的独立探针复核；不是仅采信审者结论。

| # | 用户反馈 | 状态 | 实现与验证要点（亲自读码） |
|---|---------|------|------------------------------|
| ① | 移除走势图 | ✅ 完成 | `CHART_TABS` 恰 3 项 `bar/line/pie`（`client.js:2261-2265`），默认柱状不变；`TrendChartSvg` 组件与 `chart === 'trend'` 渲染分支已删，渲染处只剩 bar/line/pie（`:2294-2296`）；内嵌 zh/en 词典无 `chartTrend`（全源码 `TrendChart`/`chartTrend` 0 命中，`走势` 只出现在 `:17`/`:2260` 注释）；`locale/zh.json` / `locale/en.json` 的 `meta.description` 无「走势 / trend」。selfcheck：r7「趋势图移除 + 词典无死键 + 另外三图仍渲染」通过。 |
| ② | 热力范围切换失效修复（旧 Host 兜底 + 重启提示） | ✅ 完成 | 请求窗口归一 `heatRequestWindowOf`（`:1756`，与 Host 同口径：`end=min(to,明日0时)`、`start=from ?? 前 12 月`、>371 天截断 `clamped`、逆区间零宽）；一致判定 `heatFallbackOf`（`:1785`）：请求为 null→`host`、快照无窗口→`local`、两端全等→`host`、否则→`local`；本地路径渲染窗口 = `heatCoverageCropOf(请求窗口, 缓存覆盖)`（`:1852`，交集，多段取跨度最大），条目取 `heatCacheEntriesOf`（`:1869`），**未覆盖日不画格**；日级缓存 `heatCacheInit/heatCacheMerge`（`:1813`/`:1822`，`HEAT_CACHE_MAX_DAYS=800`、覆盖 ≤32 段、重叠相接合并）保证旧 Host 下点击某日后**不塌缩**；提示 `heatHostCoverage`（覆盖不足）与 `heatHostStale`（无法判断，`:2200-2208`、`.uq-heat-stale` `:818`）；客户端确实下发 `hfrom/hto`（`:3188-3189`）。selfcheck：r7 纯函数四场景 + 旧 Host 三态渲染 + 切片补零 + 点击不塌缩通过；t10 探针复核 93 格/单格覆盖/0 格三态与缓存不塌缩。 |
| ③ | 会话按钮文案改「跳转」 | ✅ 完成 | 内嵌词典 zh `openSession: '跳转'` / en `'Go'`（`:155`/`:327`）；`openSessionHint` =「在 DSH 中跳转到该会话 / Go to this session in DSH」（`:156`/`:328`），`openSessionCurrent` / `openSessionUnavailable` 同步为跳转口径；`OpenSessionButton`（`:1015-1034`）`title` 与 `aria-label = title + ': ' + sessionId`（`:1024`）、`aria-disabled`、`stopPropagation/preventDefault`、命中区全部保留。selfcheck：r7 静态断言 + DOM 按钮文案/aria 通过。 |
| ④ | 聚合维度收起/展开列宽固定 | ✅ 完成 | `MAIN_COLUMNS` 增 `width`：280/84/116/116/92/92（`:1039-1046`），`TIME_COLUMNS` 各 130（`:1050-1053`）；会话树 `TREE_COLUMN_WIDTHS = [280,136,156,96,68,68,130,130]`（`:1055`）；`fixedColgroup` 下发 `<colgroup>`（`:1057-1058`）；CSS `table-layout: fixed` + `th/td overflow:hidden/ellipsis`（`:708-713`）；主表 `uq-table uq-table-fixed`（`:1152`）、树表同（`:2483-2484`）。selfcheck：r7 三表（按对话 8 列 / 按天 6 列 / 会话树 8 列）展开前后 colgroup 数组完全相等，树行 1→2、子行 1 通过。 |
| ⑤ | Token 以 K/M 显示 + 悬停千分位精确值 | ✅ 完成 | `fmtTokensCompact`（`:431-438`：<1000 原样、K/M 1 位、**最大 M**、`999,950→1M`、去 `.0`）与 `fmtExact`（`:440-443`）；覆盖 KPI 卡（`:3090-3121`）、聚合表 total/cacheRead/output 与模型子行（`:1120-1175`）、会话树（`:2418-2447`）、最近请求表、图表 Y 轴（`:1233` aria 精确；`:1488`/`:1555` 紧凑）、柱/折/饼/热力浮层 `tipTokenRow`（`:1336-1342`，浮层可见「紧凑（千分位）」如 `5.6M（5,626,297）`）、饼图圆心（`:1647-1652` aria + 浮层）、图例档位（`:2022-2029` title/aria 精确区间）、可见档位行 title（`:2067-2070`）、热力日格 aria（`:2242-2243`）。请求数/轮次/步骤仍 `fmt` 精确。selfcheck：r7 K/M 边界（999/999,949/999,950/999,999/1e6/1.2e6/1.2e9）+ title 精确 + 计数原样、饼图圆心、浮层内联精确值、图例 title 全部通过。 |
| ⑥ | 热力格子尺寸随区间长短自适应 | ✅ 完成 | `HEAT_SIZE_TIERS`（`:1701-1706`）≤35 天 20、≤100 天 14、≤200 天 11、其余 8；`heatSizeTierOf`（`:1707-1712`）返回 `{cell,pitch,rx}`；`heatCellsOf` 用同一 `metrics` 计算日格坐标（`:1928`）、月份标签 x（`:1965`）、画布宽（`:1993`）、行高（`:2000`），`rect` 宽高/rx 取 metrics（`:2236-2237`）。selfcheck：r7 分档映射 + 单日 20px / 近三月 14px 渲染通过；t10 探针四档实测 20/14/11/8 与画布高同步。 |
| ⑦ | 点击热力格子自动应用该日为时间区间 | ✅ 完成 | `selectHeatDay`（`:2795-2801`）：校验 `YYYY-MM-DD`、`customFrom=customTo=该日`、`preset='custom'`、持久化；`rangeKey` effect（`:2873-2879`）立即重拉（KPI/图表/聚合表/会话树/最近请求随该日刷新），不展开行、不改热力档位；日格 `onClick`（`:2249`）并同步焦点日。键盘：roving tabindex——`heatFocusDay` + 越界钳位 + 默认今天/窗口末日（`:2149-2161`），每格 `tabIndex = 焦点日 ? 0 : -1` + `data-day`（`:2239-2241`，全网格恰 1 个 Tab 停靠点），容器 `role="group"` + 范围 aria + `onKeyDown`（`:2231`/`:2172-2196`：←/→ ±1 天、↑/↓ ±1 周、Home/End 首末、Enter/Space 应用；effect 用 `[data-day]` 把 DOM 焦点跟上，`:2163-2170`）；可见提示 `heatGridHint`（`:2257`）；CSS hover/focus-visible 区分（`:821-825`）。selfcheck：r7 点击取日、r9 单一 Tab 停靠点 + 方向键/Home/End/Enter/Space + 窗口切换钳位通过。 |

## 二、修复闭环与字节归属（如实记录，含一处必须澄清的口径）

### 2.1 首轮复核（t2 审者A / t3 审者B）→ `needs_revision`

首轮 findings 覆盖：RA-F1（精确值必须在浮层**可见**，不能只挂 title）、RA-F2（图例档位 title/aria
用精确区间）、F1a（旧 Host 未覆盖日 ≠ 零）、F1b（旧 Host 点击某日不塌缩）、F3（K/M 进位边界，
不出现 `1000.0K`）、F4（键盘停靠）、F5（精确值提示改为 aria/浮层，不新增 SVG `<title>`）、
F6（加宽柱状图与热力图误共用 `.uq-heat-svg` 类名）等。

### 2.2 闭环链（按团队实际任务状态）

| 轮次 | 任务 | 结论 | 说明 |
|---|---|---|---|
| 第二轮修复 | t5（client-eng） | completed | 修 F1a/F1b/F3/F4（临时全格 `tabIndex=-1`）/F5/F6 并同批做掉 RA-F1/RA-F2；改 `client.js` + `test/selfcheck.mjs` |
| 第二轮复核 | t6（审者B） | **pass** | 亲自跑 156 项全绿；**verdict 绑定 t5 时点字节**（`client.js 9ad28ed5…`） |
| 第二轮补缺 | t7（client-eng，verify-only） | completed | 只补「图例可见档位行 title 用 fmtExact」一处（`heatBandsTextOf(exact)` + `title`），另补 selfcheck 断言；**此举改变 `client.js` 字节 → t6 的 pass 不再覆盖其后字节** |
| 第二轮复核 | t8（审者A） | **needs_revision**（RA2-F1 high） | 键盘可达性回归：t5 把全部日格改成 `tabIndex=-1`，网格无键盘入口（无 roving、容器不可聚焦） |
| 第三轮修复 | t9（client-eng） | completed | 按 captain 指定方案实现 **roving tabindex**（1 个 Tab 停靠点、方向键/Home/End/Enter/Space、越界钳位、focus 跟随）+ 2 条 r9 断言；改 `client.js` + `test/selfcheck.mjs` |
| 第三轮复核 | t10（审者A） | **pass**，无 findings | **对最终字节**：`client.js cdb81234…` / 195,521 B、`test/selfcheck.mjs cd2e3d0f…` / 196,846 B（复核期间哈希未变）；亲自跑 158 项全绿 + 独立探针复核七项与 F1–F6 行为 |

**一致性说明（不得含糊）**：t6（审者B）的 `pass` 只覆盖 **t5 时点字节**；此后 t7 / t9 又改了
`client.js` / `test/selfcheck.mjs`，因此 **t6 没有复核最终字节**。最终字节的独立复核只有
**t10（审者A，round-3）pass**；本报告不以「双审者都复核了最终字节」表述。t2/t3 首轮结论同样不覆盖最终字节。

## 三、终验证据（integrator 亲自执行，最终字节）

### 3.1 契约命令

| 命令 / 项 | 结果 | 证据 |
|------|------|------|
| `node test/selfcheck.mjs` | **exit 0** | **158 条 `ok` / 0 `FAIL` / 末行 `ALL CHECKS PASSED`**（139 项第六轮基线 + 14 项 client r7 + 3 项 client r7 repair + 2 项 client r9），多次运行一致 |
| `node --check client.js` | **exit 0** | 无输出 |
| `node --check index.js` | **exit 0** | 无输出（Host 半本轮未改，仅作语法终验） |
| `git diff --name-only` | **exit 0** | `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、`test/selfcheck.mjs`；未跟踪：`.agent-teams/`（团队状态，只读）、`docs/**`、`output/**`（本任务文档 + 历史轮次文档） |

### 3.2 diff 范围核对与 `index.js` 归属

- 实现/测试：`client.js`、`test/selfcheck.mjs`、`locale/zh.json`、`locale/en.json`（本轮 t1/t5/t7/t9）；
  文档：`README.md`、`docs/**`、`output/**`（本任务）。均在验收允许范围（client.js / locale / test /
  README / docs）内；`ledger.js`、`package.json`、`cordis.patch.yml`、`icon.svg`、`test/` 其它文件未动。
- **`index.js` 出现在 `git diff` 但不是本轮改动**：其 mtime 为 **2026-11-25 21:20:21**（早于本轮开始），
  且 sha256 `9BCF3164B6F02E29…` 与 `output/v6-delivery.md` 记载的第六轮终验字节**完全一致**；
  本轮 `hfrom` / `hto` Host 语义沿用第六轮（`index.js` 仅有第六轮加入的 `heatRangeOf` / `heatmapWindowOf`）。
  `git diff` 是对 v1.0.1 初始提交的全量差异，故包含第二至六轮历史改动，不能据此判定 `index.js` 属本轮。
- `test/selfcheck.mjs` 未写进 t7/t9 的 `changedPaths`（auto inScope 限制）属**任务声明遗漏**，
  实际 diff 含该文件，本集成以 `git diff --name-only` 实际清单为准并已收录。

### 3.3 七项抽查方式（integrator 亲自读码）

- 逐项在当前字节上定位实现（行号见 §一），核对：页签数组与词典键、兜底纯函数与渲染分支、
  提示条件、按钮文案与 aria、colgroup/CSS、K/M 格式函数及全部调用点、四档尺寸与画布计算、点击与键盘事件；
- 对照 `test/selfcheck.mjs` 中 r7 / r7 repair / r9 断言确认每项都有自动化覆盖；
- 对照 t10 最终字节探针结论（93 格三态、colgroup 相等、K/M 边界、四档尺寸、roving 键盘）交叉验证。
  未发现需要回退的偏差。

## 四、文档同步

- `README.md`：
  - 「最近更新」顶部新增**第七轮**条目（七项 + 兜底语义 + 键盘操作 + 版本号不变 + Host 半需重启 /
    浏览器半 HMR）；
  - 「界面结构」同步：三张图表（走势图移除）、聚合表 / 会话树固定列宽与 K/M、热力格子尺寸与
    点击 / 键盘取日、「跳转」按钮；
  - 「自检」：断言总数 139 → **158**，并列出第七轮 19 项覆盖点；
  - 「已知限制」：热力图独立范围改为「旧 Host 客户端兜底 + 覆盖不足提示 + 重启后完全生效」，
    另补极旧 Host 空态与焦点日钳位两条。
- `docs/spec/requirements.md`：追加 **§13 本轮修订（第七轮，2026-11-26）**——13.1 变更总览、
  13.2 走势图移除、13.3 旧 Host 兜底语义（请求窗口归一 / 一致判定 / 请求窗口 ∩ 缓存覆盖 /
  点击不塌缩 / 提示条件 / 极旧 Host 边界）、13.4「跳转」文案、13.5 固定列宽、13.6 K/M + 精确值、
  13.7 尺寸自适应、13.8 点击 / 键盘取日（roving tabindex）、13.9 i18n 与兼容、13.10 被取代旧描述
  清单（9 条）、13.11 验证与交付（含**复核字节归属澄清**与遗留）。
  正文 §0–§12 保持原貌，只追加不重写。

## 五、需人工验证项（本机浏览器桥未运行，自动化只能覆盖 DOM-less 渲染）

1. **真实 GUI 悬停**：图表浮层 token 行看「紧凑（千分位）」双值（如 `5.6M（5,626,297）`）、
   表格 / KPI 的 `title` 精确值、图例档位 hover title 精确区间。
2. **真实 GUI 点击热力格子**：顶部时间筛选切到「自定义 = 该日」，KPI / 图表 / 聚合表 / 会话树 /
   最近请求按该日刷新；热力自己的档位不变。
3. **真实 GUI 键盘**：Tab 进入热力图（全网格只有 1 个停靠点）→ ←/→/↑/↓ 移动、Home/End 到首末、
   Enter/Space 应用该日；焦点描边可见。
4. **真实 GUI 切换热力四档**：当月 / 最近三个月 / 最近半年 / 自定义，观察格子尺寸（20/14/11/8px）
   与窗口变化、窄屏横向滚动不破版。
5. **重启 DSH 后**：真实 Host 下热力独立范围完全生效、兜底提示消失、旧范围切换正常；
   若未重启，确认旧 Host 下出现覆盖不足提示且点击某日不塌缩（本机当前 Host 字节已是第六轮，
   但需在真实进程内确认加载）。

## 六、已知遗留 / 非阻塞观察

1. **极旧 Host（无 `heatmapWindow`）**：无法推断覆盖，热力图只出空态 +「重启 DSH 后生效」提示
   （0 格、不虚构零、不崩）；后续可用返回条目 min/max dayKey 推覆盖。
2. **多段覆盖且与请求完全不相交**时，提示用覆盖区间的 min–max 跨度，可能被读成「连续提供该区间」。
3. **Y 轴精确值在 `role="img"` 的 SVG 内对辅助技术不可见**：刻度 aria-label 是精确值，但整棵
   子树对 AT 折叠；该值仅供自检 / DOM 读取，聚合表与浮层另有精确值（不阻塞）。
4. **焦点日钳位不移动 DOM 焦点**：窗口变化后 `tabIndex` 只保留钳位后的 1 个停靠点，但若焦点当时
   在别处（如范围按钮），不会主动把焦点移进网格；键盘用户 Tab 到网格即可。
5. **任务声明遗漏**：t7 / t9 实际改了 `test/selfcheck.mjs` 而 `changedPaths` 只声明 `client.js`
   （auto inScope 校验所限）；本集成按实际 diff 收录，不影响代码正确性。

## 七、范围与一致性声明

- 本任务只改 `README.md`、`docs/spec/requirements.md`、`output/v7-delivery.md`；**未改任何实现代码**，
  `client.js` / `test/selfcheck.mjs` / `locale/*` 在终验前后哈希与 t10 复核快照一致。
- 版本号不变（1.0.1），`LEDGER_VERSION = 1`，无新增 localStorage 键，无破坏性变更。
- 自动化终验全部通过：158 项 selfcheck 全绿、双文件 `node --check` 通过、diff 范围合规；
  剩余风险仅是「真实 GUI 交互观感」与「重启 DSH 后真实 Host 行为」，已列入 §五。
