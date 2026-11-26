# 交付报告：dsh-usage-quota 图表增强（四条用户反馈闭环）

> **后续修订（热力图修正轮）**：本报告记录「图表增强」轮交付；其中热力图的「恒全量 / 5 档 / 不受筛选影响」口径随后被「热力图修正」轮取代——窗口已跟随顶部时间筛选（无区间 = 最近 12 个月；跨度上限 371 天，超出截断并提示）、空日不填色、有数据日 4 档多色相。下文相关条目已同步更正，最新交付见 `output/heatmap-fix-delivery.md`。

- 日期：2026-11-24
- 任务：t5 集成验证与交付（依赖 t1 Host / t2 浏览器 / t3 审者A / t4 审者B 全部 pass）
- 交付范围：`index.js`（Host）、`client.js`（浏览器）、`locale/zh.json`、`locale/en.json`、`test/selfcheck.mjs`、`README.md`、本报告
- 生效方式：本插件已安装在 **desktop profile**；**Host 半（index.js）需重启 DSH 才生效**；浏览器半（client.js / locale）由 HMR 热更新**即时生效**。

## 一、四条反馈逐条状态

| # | 用户反馈 | 状态 | 实现与验证要点 |
|---|---------|------|----------------|
| 1 | 图表多配色（饼扇区 / 柱系列 / 折线模型分色） | ✅ 完成 | 统一 `catColor()` 8 色分类色板（client.js:876），`.uq-page` 亮 / `[data-uq-theme='dark']` 暗两套 CSS 变量（:600-606）；Page 用 `luminanceOf` 探测生效 `--dsw-alias-bg-base` 亮度 + `MutationObserver` 监听 html/body 即时切换主题（:388-406、:1705-1716）；饼扇区（:1123）、柱系列（:946）、折线模型（:994）统一循环取色。审者B实测对比度亮主题 ≥3.05、暗主题 ≥6.23。 |
| 2 | 柱状图多指标勾选叠加（默认 token，可勾选请求数等追加展示） | ✅ 完成 | `BAR_METRICS` 五指标（tokens/requests/cacheRead/cacheWrite/output，:1231-1236），acc 对齐 t1 快照字段（`row.tokens` 优先、回退 `totalOf`）；checkbox 勾选组替代原单指标 seg（:1273-1281，末项禁勾），按日分组并列柱 + 可点图例显隐（:946、:958）；`dsh-usage-quota:barMetrics` localStorage 持久化（防御解析 / 未知 id 丢弃 / 去重 / 全非法回退 tokens，:1240-1246）；状态存于 Page，3 s 刷新不打乱。 |
| 3 | 顶部 KPI 卡全面跟随时间维度区间 | ✅ 完成 | 区间（非「全部」）时卡 1 = `kpi.range.tokens` + 区间名标注、卡 2 = `kpi.range.hitRate` +「{range}缓存命中率」（client.js:1859-1931）；「全部」或非区间态回退今日口径；`rangeKey` effect 立即刷新不等 3 s tick（:1740-1746）。Host 侧 `kpi.range` 补齐 tokens 合计与 hitRate（index.js:786-792），非区间态仍为 null。 |
| 4 | 新增方块热力图（一天一方块，用量越大颜色越深，GitHub 贡献图样式） | ✅ 完成（窗口口径已由后续「热力图修正」轮更新，见第五节） | Host `buildHeatmap`（index.js:758-773）逐日 `{d,tokens,requests,cacheRead}`；无区间时 trailing 12 个月（含当月，`[当月-11月1日, 明日0时)`，本机时区日历日，与 `dimensions.day` 同 dayKey 口径），**窗口已改为跟随 from/to 区间（快照 `heatmapWindow`）**；Client `heatCellsOf`（client.js:1168-1211）同口径补零成全窗口，周一起头周列 × 星期行、11px rx2 方块、非零四分位 4 档多色相、空日无色、`<title>` tooltip（日期 + tokens + 请求数）、月首列短月名标签防重叠、overflow-x 横向滚动。 |

## 二、契约一致性抽查（integrator 亲自核对，非仅信审者结论）

- `kpi.range.tokens / hitRate`：Host `hitRateOf = cacheRead/(input+cacheRead)`（index.js:120-123），与 README 全局口径（README.md:73「缓存命中率 = 缓存命中 /（输入 + 缓存命中）」）一致；Client 消费处 :1860-1931。
- `heatmap {d,tokens,requests}` 字段：Host 产出（index.js:767）与 Client 消费（client.js:1173-1180）一致；双端窗口口径逐行核对一致（`new Date(y, m-11, 1)` ～ `new Date(y, m, d+1)`）。
- `dimensions.day` 行 `tokens` 字段：Host `rowOf` 补 tokens（selfcheck「day 行 tokens=分量之和」断言通过），Client `BAR_METRICS` acc 消费。
- i18n：zh/en 内嵌字典各补 7 键同键同序（kpiRangeHit、chartMetricTokens/CacheRead/CacheWrite/Output、chartMetrics、chartHeatmap），locale/zh.json、en.json meta 描述同步；selfcheck「client i18n: zh/en dictionaries aligned」通过。

## 三、测试结果（终验）

> 本节证据为 t6（client-eng 视觉打磨）落地后的最终字节复跑结果（client.js sha256 前缀 `077A5EC2`、index.js `EBC54787`；t6 仅改 client.js）。

- `node test/selfcheck.mjs` → ALL CHECKS PASSED，退出码 0（79 项：70 基线不丢 + 9 图表新增全过，含 heatmap 口径 / kpi.range 公式 / i18n 对齐）。
- `node --check client.js` → 退出码 0。
- `node --check index.js` → 退出码 0。
- `git diff --name-only` → `README.md` `client.js` `index.js` `locale/en.json` `locale/zh.json` `test/selfcheck.mjs`，全部在允许范围（index.js / client.js / locale / test / README）内，无越界文件；未跟踪的 `.agent-teams/`（团队状态）与 `docs/`、`output/` 均非插件源码改动。
- t6 增量抽查：RB-f1 横滚容器 `.uq-chart-scroll` + `minSlot=n*3+4` + 柱宽下限 2px（:940-946、:974）；RB-f2 暗色 cat-3 `#e05260`（:607-611）；RB-f3 热力 0 档调深 + `stroke` 细描边（:602-612、:1243）；RB-f4 折线空态 `chartEmpty`（:989、:1039）。四反馈核心实现 post-t6 完好（catColor :876、heatCellsOf :1189、BAR_METRICS :1254、kpiRangeHit :1950）。

## 四、变更文件清单

| 文件 | 本轮内容 |
|------|---------|
| `index.js` | `buildHeatmap` 逐日序列；`kpi.range` 补 tokens/hitRate；维度行补 tokens |
| `client.js` | 分类色板 / 柱状多指标勾选叠加 / KPI 区间联动 / 方块热力图；饼图死 `<text>` 标记移除；t6 视觉打磨 4 项（RB-f1 柱组横滚+最小柱宽 2px、RB-f2 暗色 cat-3 改 #e05260 色弱距离 23.4→61.8、RB-f3 热力 0 档调深+细描边、RB-f4 折线空态占位），均由 client-eng 以 edit 靶向落地 |
| `locale/zh.json`、`locale/en.json` | 新键与 meta 描述 |
| `test/selfcheck.mjs` | 新增 9 项图表断言（合计 79 项） |
| `README.md` | 「最近更新」补「图表增强」条目（版本号不改，注明 desktop profile 已安装、Host 半重启生效、浏览器半 HMR 即时）；旧「六项新功能」第 2 条柱状图描述漂移修正；「界面结构」同步 |
| `output/chart-enhancements-delivery.md` | 本报告 |

## 五、遗留说明

1. **热力图数据口径（重要；已由本轮修正为跟随筛选）**：热力图窗口跟随顶部时间筛选——无区间（「全部」）仍为最近 12 个月（含当月，`[当月-11月1日, 明日0时)`，本机时区日历日）；选中区间时窗口跟随 `from/to`，跨度上限 371 天，超出时截断为最近 371 天并在图右上角提示（`heatmapWindow.clamped`）；顶部 from/to 同时收窄 KPI / 图表 / 聚合表 / 会话树 / 最近记录与热力图窗口。0 用量日由前端补零渲染，但**不再填色**（仅 1px 细描边）。
2. 热力图 token 合计口径 = 输入 + 缓存读取 + 缓存写入 + 输出（+ 推理），与全站「总量」一致；分档由「非零值四分位 5 档 + 空日 0 档」改为「当前窗口内**非零**值四分位 4 档多色相顺序色阶（蓝→青→紫→玫红），空日无色」；窗口内无数据时显示空态提示。
3. **评审覆盖版本提示**：t3/t4 双审 verdict 基于 t2 完成时的 client.js（sha256 `4d665053`）；其后 client-eng 执行 t6 仅落地 4 项视觉打磨（RB-f1~f4），最终 client.js 为 `077a5ec2`。集成侧已对 t6 增量逐一抽查（见「三、测试结果」），功能与契约断言（selfcheck 79 项）在最终字节上全部通过；如需对 t6 增量走正式复审，请 captain 裁定（打磨均为低 severity 观感项）。
4. 柱状图在多日区间叠加多指标时按日距 `3n+4` 像素横滚（t6 已修复重叠），365 天 × 5 指标时画布较宽属预期行为。
