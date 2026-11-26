# 交付报告：dsh-usage-quota 热力图修正（空日无色 / 多色相 4 档 / 窗口跟随筛选）

- 日期：2026-11-25
- 任务：t5 集成验证与交付（依赖 t1 Host、t2 浏览器、t3+t9 审者A、t6 修复、t7 审者B 全部 pass）
- 最终验证字节：`client.js` sha256 `DAF87153…`、`index.js` `A3812F60…`、`test/selfcheck.mjs` `9005EB4D…`、`README.md` `AF2DB154…`（终验前后 hash 一致）
- 版本号：**不变（1.0.1，package.json 未改）**
- 生效方式：本插件已安装在 **desktop profile**。**Host 半（`index.js`，快照新增 `heatmapWindow`）需重启 DSH 才生效**；浏览器半（`client.js` / `locale/*.json`）由 HMR 热更新**即时生效**。
- 交付范围：本轮插件源码由 t1（Host）/ t2（浏览器）/ t6（月标签修复）交付；本报告与文档侧改动为 `README.md`、`output/chart-enhancements-delivery.md`（旧口径更正）、本报告。经 grep 核对 `docs/**` 无热力图 / 12 个月口径描述，本轮**无需改动 docs**。

## 一、三条用户反馈逐条状态

| # | 用户反馈 | 状态 | 实现与验证要点 |
|---|---------|------|----------------|
| 1 | 热力图空日（当日无消耗）不填色（无色，仅细描边） | ✅ 完成 | `client.js:1377` 格子 fill 为 ``day.level > 0 ? `var(--uq-heat-${day.level})` : 'transparent'``，全格保留 1px `var(--dsw-alias-border-l1)` 描边；`levelOf` 仅对 `tokens <= 0` 返回 0 档；CSS 已无 `--uq-heat-0`（源码内 0 引用）。用 `transparent` 而非 `none`，空日悬停 tooltip（日期 + tokens + 请求数）仍可命中。 |
| 2 | 有数据档位改多色相顺序色阶（不再单一绿） | ✅ 完成 | 4 档多色相：亮主题 `#7cc4ff → #35b0c4 → #8f6ef0 → #c73a76`（蓝→青→紫→玫红，`client.js:611`），暗主题 `#17606f → #2f6bb0 → #8b6cf0 → #ff6fae`（`client.js:621`）；档位按**当前窗口内**非零值四分位计算（`heatCellsOf`，client.js:1260-1342）。审者B 实测 deutan 相邻 ΔE 最差 19.76（>10 可辨阈值），亮/暗对白底/深底对比度单调递进（数值见审者B t4/t7 证据）。 |
| 3 | 热力图窗口与分档跟随顶部时间筛选 | ✅ 完成 | Host：`heatmapWindowOf(now, range)`（index.js:770-787）为唯一窗口真相源，`buildHeatmap`（:796-808）按该窗口过滤，`buildSnapshot`（:868/:877）把 `{from,to,clamped}` 作为快照根字段下发。Client：`heatWindowOf`（client.js:1223-1250）优先用快照窗口并原样透传 `clamped`，缺字段/非法时按当前区间本地推算（逐字对齐 Host 口径），再无区间回退最近 12 个月；`heatCellsOf` 按半开窗口逐日补零。无区间 = 最近 12 个月（含当月）；跨度上限 371 天，超出截断为最近 371 天并在图右上角提示（`heatClampedHint`）；全未来/零宽区间显示「所选区间内没有可展示的日期」（`heatEmpty`）。 |

补充复核（团队目标 ④）：柱/折线/走势/饼图**已随区间联动**——`ChartsPanel` 以 `snap.dimensions.day` 供柱/折线/走势、以 `snap.dimensions[pieDim]` 供饼图（client.js:1412-1445），`range: activeRange` 传入（client.js:2024-2028）；Host `buildSnapshot` 按 from/to 收窄 `dimensions`。终验探针实测近 4 天区间：`dimensions.day` 仅剩区间内有数据的 3 天、model/provider 各 1 行、`kpi.range.tokens=180`，而 `kpi.total` 保持终身口径。

## 二、复审闭环（t3/t4 → t6/t7，RB-3 文档由集成轮承接）

- t3 / t9（审者A）：正确性/边界复核两轮均 **pass**；t9 在最终字节（client.js `DAF87153…`）上复跑全套命令，150 项独立探针 + 25 条定向断言全绿。
- t4（审者B）：首轮 needs_revision，findings：**RB-1** 短窗口月标签被根 `<svg>` 视口裁切（1~3 天窗口只显示「202」）；**RB-2** 窗口起始在月中时首月占位导致半年/一年视图丢月（缺 12 月/6 月）；**RB-3** README 与历史交付文档仍写「恒全量 / 5 档 / 不受筛选影响」旧口径。
- t6（client-eng 修复）：仅改 `client.js` 月标签布局——画布宽 = `max(按列宽, 最右标签 x + 估算宽 + 4)`（client.js:1348-1351）、不完整首月让位给随后完整月份（:1303-1304）、固定 30px 避让改为按估算宽度四档阶梯、`.uq-heat-svg` 加 `overflow: visible` 兜底（:635）。色板 / 窗口 / 空日逻辑未动。
- t7（审者B round-2）：**pass**——RB-1/RB-2 实测消除（真实浏览器 getBBox：当日/昨天/近三天/本周画布 25→34px，一年视图 12 个连续月标含 12 月，半年 6 个连续月标含 6 月），无回归；RB-3 文档已由集成侧修正并核对一致。
- RB-3（本任务落地）：`README.md` 新增本轮「热力图修正」条目（:9-20）并把「图表增强·方块热力图」（:31-35）、「界面结构」热力图句（:130-132）、时间筛选条（:134）改为新语义；`output/chart-enhancements-delivery.md` 顶部加「后续修订（热力图修正轮）」说明，并更正 §一 表格热力行（:17）与 §五 第 1-2 条（:49-50）。版本号未改。

## 三、终验证据（integrator 亲自执行，非仅信审者结论）

### 3.1 契约命令

| 命令 | 结果 | 证据 |
|------|------|------|
| `node test/selfcheck.mjs` | exit 0 | 87 条 `ok` / 0 `FAIL`，`ALL CHECKS PASSED`（79 条基线中 1 条旧语义断言改写 + 9 条新增，算术自洽） |
| `node --check client.js` | exit 0 | 无输出（语法通过） |
| `node --check index.js` | exit 0 | 无输出（语法通过） |
| `git diff --name-only` | exit 0 | `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、`test/selfcheck.mjs`，均在允许范围（index/client/locale/test/README）；无 `package.json`、`ledger.js` 等越界改动 |

未跟踪项：`.agent-teams/`（团队状态）、`docs/`（基线提交即未跟踪的既有规格文档，本轮未改）、`output/`（交付报告目录），均非插件源码改动。

### 3.2 integrator 自写探针（写在 `%TEMP%`，不入库，50/50 全绿）

- **Host 实测（18 条，真实 `index.js` + 桩上下文 + 跨日账本）**：无区间窗口 = `[当月-11月1日 00:00, 明日 00:00)` 且 `clamped=false`；「昨天/今天」区间窗口精确等于请求、序列收窄到 1 天、`dimensions.day` 同步收窄、`kpi.range.tokens` 正确而 `kpi.total` 保持终身口径；单日历史区间逐字生效；>371 天区间截断为最近 371 天（`clamped=true`、跨度恰 371 天、400 天前旧行不复活、200 天前行保留）；全未来区间得 `from===to` 零宽窗口 + 空序列；仅传 `to` 回退 12 个日历月；所有快照均满足「窗口包住每个热力日、`clamped` 仅在触顶时为 true」。
- **Client 实测（19 条，真实 `client.js` 注入一行 capture 后载入 `vm`，直接调用 `heatWindowOf`/`heatCellsOf`）**：无区间回退 12 个月（360 格、首格=2025-12-01、末格=今日）；快照窗口优先且 `clamped` 透传、非法快照字段回退当前区间；本地推算 >371 天与 Host 同口径截断（371 格）；零宽窗口 0 格；空日 `level=0`（不取色），有数据日 1/2/3/4 档精确（10/20/30/40 → 1/2/3/4），窗口外 999999 行既不渲染也不参与四分位；一年窗口 12 个连续月标（不完整首月让位）、每个标签 `x + 估算宽 + 4 ≤ 画布宽`、相邻不重叠；1 天窗口标签完整且画布 > 旧 25px；请求数进入格子 tooltip 数据。
- **静态/文档核对（13 条）**：空日 fill 守卫与 1px 描边、每主题恰 4 个热力档变量且无 `--uq-heat-0`、明暗两套多色相序列、`heatClampedHint`/`heatEmpty` zh/en 文案、`chartHeatmap` 不再硬编码「近 12 个月」、`.uq-heat-svg overflow: visible`、月标签宽度兜底与不完整首月逻辑；README 本轮条目覆盖三反馈且旧口径消失；历史交付文档含「后续修订」且旧口径已更正；`package.json` 版本仍为 1.0.1。

### 3.3 评审覆盖版本说明

初审 t3/t4 基于 t2 完成时的 `client.js`（sha256 `f4aeb241…`）；t6 仅改月标签布局，最终 `client.js` 为 `DAF87153…`，由 t9（审者A round-2）与 t7（审者B round-2）在**最终字节**上复核通过；integrator 本报告全部命令与探针同样在最终字节上执行。

## 四、文档更新明细（本任务交付）

1. `README.md`
   - 「最近更新」顶部新增「**热力图修正**」条目：空日不填色（仅 1px 细描边）、有数据 4 档多色相顺序色阶（蓝→青→紫→玫红）、窗口跟随顶部时间筛选（「全部」= 最近 12 个月；区间跟随起止；跨度上限 371 天截断并提示；无日期区间空态）、月标签随窗口适配；并注明 **Host 半需重启 DSH、浏览器半 HMR**、版本号不变。
   - 「图表增强·方块热力图」旧口径改写为新语义并注明旧口径已被本轮取代；「界面结构」热力图句与时间筛选条同步；其余历史条目保持原貌。
2. `output/chart-enhancements-delivery.md`（历史报告）：顶部加「后续修订（热力图修正轮）」说明；§一 热力图表行与 §五 第 1-2 条由「恒全量 / 5 档 / 不受筛选影响」更正为「窗口跟随 from/to / 空日无色 / 4 档多色相 / 371 天截断提示」。
3. 本报告 `output/heatmap-fix-delivery.md`。

## 五、遗留说明与口径（重要）

1. **「全部」口径**：未选时间区间时，热力图窗口仍为**最近 12 个月（含当月）**，即 `[当月-11月1日 00:00, 明日 00:00)`，并非全部历史；有区间时窗口跟随 `from/to`。窗口跨度上限 371 天，超出时截断为最近 371 天并在图右上角提示。
2. **Host 生效条件**：当前运行中的 DSH 仍是旧 Host（审者A 01:06 实测线上 `snapshot` 还没有 `heatmapWindow`、`heatmap` 不随 `from` 收窄）——**必须重启 DSH** 后 Host 半才生效；浏览器半 HMR 即时生效。重启后建议在「用量热力图」切当日 / 近三天 / 一年各看一眼（空日无色、4 档色阶、窗口收窄与 371 天提示）。
3. **切换瞬态**：客户端优先使用快照 `heatmapWindow`，顶部区间切换后、新快照返回前的一瞬可能仍显示上一窗口，下一次 3 秒自动刷新自愈（与全站既有刷新行为一致，非缺陷）。
4. **测试覆盖提示**：`selfcheck` 的 87 项覆盖 Host 窗口/序列与 i18n 字典对齐，客户端热力图纯函数（`heatWindowOf`/`heatCellsOf`/标签几何）目前无 selfcheck 断言，本轮由审者探针 + integrator 探针覆盖；建议后续补 3 条静态/纯函数断言防回归。
5. **对比度**：亮主题第 1 档 `#7cc4ff` 对白底 1.88:1（任务建议色板固有），配合 1px 描边与档位递进可辨；若后续要求 WCAG AA 可再调色（本轮不改）。
6. **防御性上限**：客户端补零循环上限 372 天（从窗口起点数），Host 371 天截断的正常路径只出 371 格；两者同源常量，避免异常窗口拖垮渲染。
7. **环境说明**：本机未连 DSH Chrome bridge，无法做面板级的实时像素终验；审者A/B 已用 headless Chrome + 真实 CSS/组件计算样式与截图覆盖标签几何、空日 fill、4 档色相；重启 DSH 后按第 2 条做一次目视确认即可。
