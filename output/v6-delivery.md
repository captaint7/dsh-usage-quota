# 交付报告：dsh-usage-quota 第六轮（子行去父名 / 浮层多行 / 热力图独立范围 / 单一色相）

- 日期：2026-11-25
- 任务：t5 集成验证与交付（依赖 t1 Host 窗口参数、t2 客户端四项、t3/t4 双审、t6 打磨七项、t7 打磨复核）
- 最终验证字节（终验时点 sha256 前 16 位）：
  `client.js` `3A3EC83424AE046D`、`index.js` `9BCF3164B6F02E29`、`locale/zh.json` `09AB48700FAD631E`、
  `locale/en.json` `798C06543A1A8F8D`、`test/selfcheck.mjs` `5E3CB6AAC5D8E978`；
  文档 `README.md` 与 `docs/spec/requirements.md` 的哈希见 §3.1（终验时点）。
- 版本号：**不变（1.0.1，`package.json` 未改，`LEDGER_VERSION` 仍为 1）**
- 生效方式：**Host 半新增可选请求参数 `hfrom` / `hto`（热力图独立窗口）→ 需重启 DSH 才生效**；
  浏览器半（`client.js`、内嵌 zh/en 词典、`locale/*.json` 面板描述）由 **HMR 热更新即时生效**。
  未重启 DSH 时热力图范围条存在并持久化，但窗口仍按旧 Host 口径（顶部筛选或最近 12 个月），
  不报错、不影响其余三条改动（`README.md`「已知限制」已注明）。
- 交付范围：实现由 t1（`index.js`、Host 侧断言 9 条）+ t2（`client.js`/`locale`/12 条断言）+
  t6（打磨七项 + 7 条断言）交付；文档侧由本任务改动 `README.md`、`docs/spec/requirements.md`
  （追加 §12）与本报告 `output/v6-delivery.md`。**本任务未改任何实现代码。**

## 一、四条用户反馈逐条状态

| # | 用户反馈 | 状态 | 实现与验证要点（integrator 亲自读码 + 独立静态探针 + selfcheck 断言） |
|---|---------|------|--------------------------------------------------------------|
| ① | 会话树子行去掉父对话名称后缀 | ✅ 完成 | 子行 `td.uq-row-label` 的 `title` 与可见文本只留**自身标题**（`client.js:2053`），原「`← {父标题}`」渲染与 `treeRowElements` 的 `parentTitle` 参数一并删除（vi 全文零 `treeChildOf` / `parentTitle` 残留）；缩进 `paddingLeft: depth*16`（`:2053` 附近 `uq-expand`）、`▸/▾` 与 `·`、父行「含 N 个子对话」与子树合计、展开 state、环保护、三项统计、行内「打开」全部保留。内嵌 zh/en 词典各删 1 键（165:165、同键同序）。**selfcheck r6**：静态断言（键与文案）+ 展开后真实 DOM（子行只含「另一个会话」、不含「当前会话」与「←」，title 只自身）2 条通过。 |
| ② | 图表悬浮信息窗改结构化多行（不再糅合一行） | ✅ 完成 | 统一 `ChartTip` + `useChartTip` + `tipHost`（`client.js:1229` / `:1253` / `:1271`），**五处图表全部接入**（`useChartTip()` × 5、`tipHost(` × 5；源码 `h('title')` 计数 0，唯一 `<title>` 字样在注释里）。浮层结构：标题行 `.uq-tip-title` + 每项一行 `.uq-tip-row`（两列 grid `minmax(0,1fr) auto`），柱=日期/Tokens/各模型·占比、折线=模型/时间/Tokens、走势=日期/命中率、饼=名称/总 Token/占比（`tipShare`）、热力=日期/Tokens/请求数。定位纯函数 `tipPlacementOf`（`:1198`）：默认右下 14px、右侧/下方翻转、整体夹进 `TIP_EDGE=8`；打磨轮加 `maxHeight` 夹取 + CSS `overflow:hidden`，`tipSizeOf(rowCount)`（`:1220`）统一估尺寸；`pointer-events:none`、绝对定位、暗主题变体；五个 `<svg>` 均 `role="img"` + `aria-label`。**selfcheck r6/r6+**：结构/隐藏/内容、指针跟随与夹取、10+ 行高度夹取 3 条通过。 |
| ③ | 热力图独立时间范围（当月/最近三个月/最近半年/自定义） | ✅ 完成 | **Host**：`parseRange` 增加 `range.hfrom/hto`（`index.js:768`，复用 `rangeBound`：trim 空串=未传、非有限/负数→undefined）；`heatRangeOf`（`:787`）任一有效即 `{from,to}`；`buildSnapshot`（`:913-914`、`:922`）以 `heatRangeOf(range) ?? range` 只驱动 `heatmapWindow` / `buildHeatmap`，`from/to` 仍只作用于 `scopeLines`（kpi.range / counts / dimensions / recent / sessionTree / sessions）。窗口语义不变（371 天 `clamped`、逆区间零宽、`to` 截到明日、缺省 12 个月）。**客户端**：四档预设 `HEAT_RANGE_PRESETS` 默认 `quarter`（`client.js:53-60`）、`heatWindowFor`（`:553`，半开换算）、打磨轮 `heatWindowResolved`（`:587`，清空/非法回退默认档）、`readHeatRange` 防御解析（`:539`）、`HeatRangeBar`（`:1833`，含 `aria-pressed` 与回退提示）、`heatTodayKey` 跨午夜重算（`:2427-2431`）、`heatKey` effect 立即重拉（`:2500`）、`loadSnapshot(range, heatRange)` 下发 `hfrom/hto`（`:2792`、`:2799-2800`）、`HeatmapSvg` 优先快照 `heatmapWindow`（`:1866`）。持久化 `dsh-usage-quota:heatRange`。**selfcheck r6/r6+**：窗口换算 9 组（含半开、逆区间、半开边界、超 371 天）、四档预设、持久化/恢复、清空回退、月末与闰日钳制、跨午夜、独立请求窗口 9 条通过。 |
| ④ | 热力图改单一色相由浅到深表达用量 | ✅ 完成 | `--uq-heat-1..4` 固定 HSL 212° 蓝色相（`client.js:741` / `:751`）：亮 `#add3ff → #84b9f5 → #5c97db → #2a64a7`，暗 `#14365c → #1f5189 → #3573bb → #74aae7`；档位计算（非零值四分位 1..4）不变，0 档空日 `fill: transparent` + 1px 主题描边（`:1884` 附近），图例 5 色块 + 可见档位文字同源（`:1878`）。**integrator 独立换算**（§3.3）：8 个色值色相 211.7°–212.2°，亮主题亮度 0.627→0.462→0.295→0.124 严格递减、暗主题 0.036→0.080→0.166→0.382 严格递增；亮主题 1 档对白底 1.55:1、1↔2 档 1.32:1（打磨轮由 `#cce4ff` 加深）。**selfcheck r6/r6+**：单色相 + 双主题单调、亮主题 1 档对比度 2 条通过。 |

## 二、t6 打磨与复核闭环

### 2.1 t6 打磨（七项，均为边界 / 回退 / 可访问性）

| # | 打磨项 | 处置（integrator 亲自读码确认） |
|---|---|---|
| 1 | 相对档位月末钳制 | `monthsAgo` 改为日历月回退 + 日钳到目标月最后一天（`new Date(y, m+1, 0).getDate()`，`client.js:560-569`）；5/31 回退三个月 = 2/28（闰年 2/29），窗口恰 N 个日历月。 |
| 2 | 自定义清空 / 非法回退默认档 | 新增 `heatWindowResolved`（`:587`）：`range` 为空或非法时回退 `quarter` 窗口并 `fallback: true`；档位高亮与 `aria-pressed` 跟随生效档，输入框保留，`heatFallbackHint` / `heatRangeInvalid` 提示（`:1856-1857`）。请求 `hfrom/hto` 与控件高亮永远自洽。 |
| 3 | 跨午夜重算 | `heatTodayKey = fmtDay(Date.now())` 进入 `heatInfo` memo 依赖（`:2427-2431`），跨 00:00 后相对档位窗口按新一天重算 → `heatKey` 变化 → 立即重拉，不依赖 3 s tick 恰好跨日。 |
| 4 | 亮主题 1 档对比度 | `--uq-heat-1` `#cce4ff`(0.755) → `#add3ff`(0.627)，对白底 1.30:1 → **1.55:1**；`--uq-heat-2` 同步 `#84b9f5`(0.462)，1↔2 档层次 1.32:1（`client.js:735-741`，注释给出完整推导）。 |
| 5 | 浮层高度夹取 | `tipPlacementOf` 增加 `maxHeight`、`ChartTip` 内联 `maxHeight`、CSS `.uq-tip { overflow: hidden }`（`:1202-1216`、`:788`）；10+ 行浮层不越出容器底边；新增 `tipSizeOf` 纯函数。 |
| 6 | ARIA | 档位按钮 `aria-pressed={active(preset.id)}`（`:1842`），组 `role="group"` + `aria-label`。 |
| 7 | 窄屏 | 范围条三容器 `min-width: 0`；提示 `.uq-heat-range-hint` 独占一行（`flex: 1 1 100%`）+ `overflow-wrap: anywhere` / `word-break: break-word` / `white-space: normal`（`:783`），≤360px 不撑破容器、不挤变形日期输入。 |

### 2.2 复核闭环（三份 verdict，覆盖最终字节）

- **t3（审者A 第一轮）**：`verdict=pass` —— 针对 t2 字节（`client.js 0de826…`）。自写 Host 桩请求探针
  47 项 + 客户端 DOM-less 探针 79 项 + 亲自跑 selfcheck 132 项；窗口独立性四组合、控件四档、
  浮层五图、色阶明暗单调逐项闭环。
- **t4（审者B 第一轮）**：`verdict=pass` —— 针对 t2 字节（独立复核，未读取审者A 结论）；契约命令
  132 项、四条反馈文件:行号证据、无阻塞问题。
- **t6 打磨改变字节**：`client.js 0de8264e → 3a3ec834`、`test/selfcheck.mjs 241bfd57 → 5e3cb6aa`
  （调度器在 t6 完成后明确标记 t3/t4 的 verdict 已不覆盖当前字节，不能作为本版本已验证依据）。
- **t7（审者A 打磨复核）**：`verdict=pass` —— **在最终字节上复核**（`client.js 3A3EC83424AE…`、
  `test/selfcheck.mjs 5E3CB6AAC5D8…`），并用真实 headless Chrome 复核窄屏与浮层夹取；
  `node test/selfcheck.mjs` 139 项全绿、`node --check` 双文件通过。
- **结论**：四条反馈 + 打磨七项均在**最终字节**上有独立复核 verdict；本报告的终验在 t7 之后执行。

## 三、终验证据（integrator 亲自执行，最终字节）

### 3.1 契约命令与字节

| 命令 / 项 | 结果 | 证据 |
|------|------|------|
| `node test/selfcheck.mjs` | **exit 0** | **139 条 `ok` / 0 `FAIL`**，末行 `ALL CHECKS PASSED`（111 基线 + t1 9 + t2 12 + t6 7；r6/r6+ 共 19 条），两次运行一致 |
| `node --check client.js` | **exit 0** | 无输出 |
| `node --check index.js` | **exit 0** | 无输出 |
| `node --check test/selfcheck.mjs` | **exit 0** | 无输出 |
| `git diff --name-only` | **exit 0** | `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、`test/selfcheck.mjs` —— 全部在预期范围内（前者本任务文档，后五者为 t1/t2/t6 实现与测试）；`ledger.js`、`package.json`、`test/` 其它文件、`cordis.patch.yml`、`icon.svg` 均未改 |
| 未跟踪项 | 预期 | `.agent-teams/`（团队状态，只读诊断）、`docs/**`、`output/**`（本任务契约内文档范围） |

最终字节 sha256（前 16 位）：`client.js` `3A3EC83424AE046D`、`index.js` `9BCF3164B6F02E29`、
`locale/zh.json` `09AB48700FAD631E`、`locale/en.json` `798C06543A1A8F8D`、
`test/selfcheck.mjs` `5E3CB6AAC5D8E978`。

### 3.2 integrator 亲自读码抽查（非仅信审者）

- **① 子行去父名**：读 `client.js:2035-2075`（`treeRowElements` 签名、`td.uq-row-label` 的 title 与
  文本、缩进 / 图标、父行合计与「含 N 个子对话」）；`grep treeChildOf|parentTitle` 0 命中。
- **② 浮层多行**：读 `client.js:1181-1275`（`TIP_EDGE/TIP_WIDTH/tipPlacementOf/tipSizeOf/useChartTip/
  ChartTip/tipHost`）、`:1320-1360`（柱：`tipOf(row)` 的行构造与整柱覆盖层）、`:1400-1445`（折线）、
  `:1470-1510`（走势）、`:1540-1590`（饼，含单扇区分支）、`:1880-1895`（热力图日格）；
  `grep "h('title'"` 0 命中、`useChartTip()` 恰 5 处、`tipHost(` 恰 5 处。
- **③ 热力图独立范围**：读 `index.js:753-931`（`rangeBound` / `parseRange` 四参 / `heatRangeOf` /
  `heatmapWindowOf` / `buildHeatmap` / `buildSnapshot` 的 `heatRange` 与 `scopeLines` 分流）；
  读 `client.js:51-60`（预设）、`:534-594`（`readHeatRange` / `heatWindowFor` / `heatWindowResolved`）、
  `:775-783`（范围条与窄屏 CSS）、`:1828-1858`（`HeatRangeBar` 四档 + 回退提示）、
  `:1866-1895`（`HeatmapSvg` 取快照 `heatmapWindow`）、`:2421-2450`（memo + 跨午夜）、
  `:2500-2506`（`heatKey` effect）、`:2792-2802`（`loadSnapshot` 分别下发 `from/to` 与 `hfrom/hto`）。
- **④ 单一色相**：读 `client.js:730-752`（两套 `--uq-heat-1..4` 与注释）、`:1795-1827`（图例 5 色块 +
  可见档位文字）、`:1880-1888`（`fill: day.level > 0 ? var(--uq-heat-N) : transparent` + 1px 描边）。
- 四项均与需求一致，未发现「只在报告里成立」的结论；t6 七项亦逐项在源码中确认（§2.1）。

### 3.3 integrator 独立核算与静态探针（不依赖审者结论）

在系统临时目录用一次性 `node -e` 脚本（不落工作树）独立核算：

- **色相 / 亮度（8 个色值）**：色相 211.7°–212.2°（同一 212° 色相，±0.3°）；亮主题相对亮度
  0.627 → 0.462 → 0.295 → 0.124 **严格递减**，暗主题 0.036 → 0.080 → 0.166 → 0.382 **严格递增**；
  亮主题 1 档对白底 **1.55:1**、1↔2 档 **1.32:1**、暗主题 1 档对深底 ≈1.36:1（另有描边）。
- **i18n**：内嵌 zh/en 各 **165 键、同键同序**；`t('…')` 引用键 143 个**零缺失**；`treeChildOf` 0 命中
  （已删除）；`locale/*.json` 仅 `meta.description` 变化。
- **浮层**：`h('title')` 0 处（唯一 `<title>` 字符串在注释）、`useChartTip()` × 5、`tipHost(` × 5、
  `.uq-tip` 具备 `position:absolute; pointer-events:none; max-width:260px; overflow:hidden`、
  暗主题变体存在、五个 `<svg>` 均带 `role="img"` 与 `aria-label`。
- **selfcheck 增量核对**：139 = 111（既有）+ 9（t1）+ 12（t2）+ 7（t6），基线无丢失；r6/r6+ 19 条
  名称逐条核对（子行去父名、五图浮层、夹取、10+ 行夹取、单色相、亮主题对比度、窗口换算、
  月末/闰日钳制、清空回退、跨午夜（纯函数 + 页面级）、持久化防御、独立请求窗口、`aria-pressed` +
  窄屏、持久化恢复、自定义半开）。

## 四、文档更新明细（本任务交付）

1. `README.md`
   - 「最近更新」顶部新增「**第六轮**」条目（版本号不变）：①子行去父名；②浮层结构化多行
     （含高度夹取）；③热力图独立范围（四档、默认近三月、持久化、月末钳制、跨午夜重算、
     清空/非法回退默认档）；④单一蓝色相由浅到深（亮/暗两套 hex 与亮度、亮主题 1 档 1.55:1）；
     并注明 **Host 新增 `hfrom`/`hto` 需重启 DSH、浏览器半 HMR**、未重启时的降级表现。
   - 「最近更新」末尾历史说明更新：第六轮取代「子行附父名」「原生 `<title>` 提示」
     「热力图窗口跟顶部筛选」「多色相 4 档」。
   - 「界面结构」更新：会话树子行只保留缩进；图表区五处浮层与热力图独立范围 / 单一色相；
     时间筛选条明确「热力图不再跟随它」。
   - 「自检」段更新为 **139 项**（111 既有 + 9 Host + 12 第六轮 UI + 7 打磨），列出 r6/r6+ 覆盖点。
   - 「已知限制」新增：热力图独立范围依赖本轮 Host（未重启时选择条存在但窗口不变）。
2. `docs/spec/requirements.md`：**追加 §12「本轮修订（第六轮，2026-11-25）」**（正文 §0–§9 与 §10/§11
   保持原貌）—— 变更总览 §12.1；子行去父名 §12.2；浮层结构化 §12.3（含 Host `hfrom/hto` 契约与
   窗口语义）；热力图独立范围 §12.4；单一色相 §12.5；**打磨七项 §12.6**；i18n 与兼容 §12.7；
   **被取代旧描述清点 §12.8**；验证与交付 §12.9（含已知遗留）。
3. 本报告 `output/v6-delivery.md`。

## 五、遗留说明与需人工验证项（重要）

1. **【需人工验证】真实 GUI 悬停浮层**：本机浏览器桥未运行（Chrome 未开 / 扩展未加载），无法在真实
   DSH 面板内 hover。已由 ① selfcheck 的 DOM-less 真实渲染 + 真实 `onMouseMove`（结构 / 内容 /
   隐藏 / 贴边夹取 / 10+ 行高度夹取）；② t3/t4/t7 审者的独立渲染探针与 headless Chrome（含明暗两套
   CSS、窄屏 ≤360px、两列对齐、长模型名省略）三路交叉验证。**建议**：重启 DSH 打开面板后，依次
   悬停柱状 / 折线 / 走势 / 饼图 / 热力图各一次，确认多行排版、靠右/靠底时翻转且不越出图表容器。
2. **【需人工验证】热力图范围切换**：**先重启 DSH**（否则 Host 忽略 `hfrom/hto`，切档窗口不变）。
   然后依次点「当月 / 最近三个月 / 最近半年 / 自定义」（自定义填起止各一次、试一次起日 > 止日），
   确认：窗口与分档即时变化、顶部时间筛选不再影响热力图、热力图切档不影响顶部筛选、刷新/重开面板
   后档位恢复；跨 00:00 后「最近三个月」窗口自动前移一天。
3. **已知遗留（不阻断本轮，已写入 requirements §12.9）**：
   - 浮层高度用估高（34 + 17 × 行数）夹取；估高偏大时 `overflow:hidden` 可能截掉最后一行半截
     （不会越界，只影响极端多行时的最后一行可见性）。
   - 跨午夜重算依赖一次**成功**刷新才能把新窗口落到界面；刷新失败时保留旧数据并显示既有 stale 提示。
   - Host 端自定义窗口只把「止日次日」钳到明日，**仅填止日**时起点按「止日 − 12 个月」推算
     （沿用 `heatmapWindowOf` 既有语义，未做月末钳制）；客户端四档预设本身已做月末钳制。
4. **降级是预期行为**：未重启 DSH 时热力图范围条可点、可持久化，但窗口仍按旧 Host 口径
   （顶部筛选 / 最近 12 个月）；重启后自动生效，不需要重装插件。
5. **环境说明**：本轮未做真实浏览器像素级终验（浏览器桥不可用）；t7 已用 headless Chrome 覆盖窄屏
   与浮层夹取。`output/refine-delivery.md`、`output/heatmap-fix-delivery.md`、
   `output/chart-enhancements-delivery.md`、`output/v5-delivery.md` 为往轮报告，保持原貌；
   `docs/analysis.md`、`docs/spec/data-model.md` 为早轮审计/分析稿，本轮未改。

## 附录 A：终验时点文档哈希

- `README.md` `66869BE59827D769`
- `docs/spec/requirements.md` `F1A8AEA434D0AABB`
- `output/v6-delivery.md`（本报告自身不列入哈希，内容随本行之后不再变化）
