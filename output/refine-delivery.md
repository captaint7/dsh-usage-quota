# 交付报告：dsh-usage-quota 第四轮细化（柱状单系列 / 时间维度收敛 / 会话树并入维度 + 首末时间列 / 热力图图例）

- 日期：2026-11-25
- 任务：t5 集成验证与交付（依赖 t1 Host、t2 浏览器、t3 审者A、t4 审者B、t6 打磨、t7 审者A 增量复核）
- 最终验证字节（终验时点，sha256 前 12 位）：`client.js` `33F986A5779D`、`index.js` `06DFB3966567`、
  `locale/zh.json` `CDB1B2D703DF`、`locale/en.json` `B564C0B421D7`、`test/selfcheck.mjs` `488E758C12A2`、
  `README.md` `DF5C904AE33B`
- 版本号：**不变（1.0.1，`package.json` 未改，`LEDGER_VERSION` 仍为 1）**
- 生效方式：本插件已安装在 **desktop profile**。**Host 半（`index.js`：维度行 / 会话树节点新增区间口径
  `firstTime`/`lastTime`）需重启 DSH 才生效**；浏览器半（`client.js`、`locale/*.json`）由 HMR 热更新
  **即时生效**。
- 交付范围：插件源码由 t1（Host 首末时间）/ t2（四项 UI）/ t6（口径统一、图例可见档位、柱状标注、
  静态断言）交付；文档侧由本任务改动 `README.md`、`docs/spec/requirements.md`（追加 §10）、
  `docs/spec/data-model.md`（追加 §4.6）与本报告 `output/refine-delivery.md`。

## 一、四条用户反馈逐条状态

| # | 用户反馈 | 状态 | 实现与验证要点（integrator 亲自读码 + 探针） |
|---|---------|------|--------------------------------------------|
| ① | 柱状图去掉指标勾选（仅 token 用量，复选框全移除） | ✅ 完成 | `client.js:35/619` 常量与注释层面已无独立指标组；`barValueOf`（`:957`）固定取 `row.tokens`，缺省退 `totalOf(row)`（六项合计）；`BarChartSvg`（`:963-1002`）只渲染一组 `rect`（`fill: catColor(0)`，`:986`），tooltip 仍为「日期 · Token 用量: 值」（`:987`），并在图上方常显小字标注「Token 用量」（`uq-chart-caption`，`:991`，CSS `:592`）。全文 grep：`BAR_METRICS` / `barMetrics` / `LS_BAR_METRICS` / `readBarMetrics` / `hiddenBarMetrics` / `className: 'uq-metric'` / `.uq-metrics {` / `.uq-metric {` **零命中**（只剩 `:619` 一行说明性注释）；`.uq-metrics` 字样仅出现在该注释里。折线 / 走势 / 饼图与页签切换未动。 |
| ② | 顶部时间维度移除近三天/近三月/半年/一年，自定义只选到日（无时分秒） | ✅ 完成 | `TIME_PRESETS`（`:38-45`）恰为 `all/today/yesterday/thisweek/thismonth/custom`；`rangeForPreset`（`:458-476`）只剩 today/yesterday/thisweek/thismonth 四个分支，`last3days/last3months/halfyear/year` 返回 `null`，四个 i18n 键与 `addMonths` 全部不存在（grep 零命中）；自定义起止为两个 `input[type='date']`（`:2106`、`:2111`），`dayStartOfInput`（`:480-483`）显式拼 `T00:00:00` 走本地解析，`rangeInfo`（`:1868-1879`）起 = 起日 00:00、止 = 止日次日 00:00（半开），`from >= to` → `error: true, range: null` 并显示 `timeInvalid`；区间文字用 `fmtDay` 只到日（`:2100-2103`）。全文唯一 `datetime-local` 是设置区「配额重置时刻」（`:1742`，`step: 1`，既有功能 DEF-11，非时间维度控件）。探针实测：同日 `[03-10 00:00, 03-11 00:00)`、跨年 `[12-30 00:00, 01-03 00:00)`、仅起 `[起日, now)`、仅止 `[不限, 次日 00:00)`、倒置被拦截、周日/跨年本周与本月换算全部正确。 |
| ③ | 会话树并入聚合维度模块；按对话与会话树均增加开始/结束时间两列 | ✅ 完成 | `MODULE_IDS`（`:35`）只剩 `quota/charts/dimensions/recent`，`moduleTitles`/`moduleBodies`（`:2043-2046`、`:2058-2080`）无 `sessionTree` 模块，旧 localStorage 的 `sessionTree` 顺序/折叠项被 `readCollapsed`/`readOrder`（`:437-447`）静默丢弃；`DIM_TABS`（`:1782-1789`）第六项 `{id:'tree', key:'dimTree'}`，`dim === 'tree'` 时渲染 `SessionTreePanel`（`:2072-2073`），面板本身保留展开/环保护/子树合计（`:1529-1618`）。时间两列：按对话表 `TIME_COLUMNS`（`:805-808`）仅在 `dim === 'session'` 拼接（`:811`、`:848-849`），可排序、切维度失效键回退总 Token 降序（`:812-824`）；会话树表头与行各加两列（`:1615-1616`、`:1561-1562`），节点行只认 `node.self.firstTime/lastTime`（`spanOfNode`，`:1499-1502`，**t6 已删除终身 stats 回退**），合计行取 `node.total` 的子树 min/max（`:1571-1582`），缺失一律「—」；两表外层 `.uq-table-wrap` 横滚（CSS `:542`，使用点 `:1606` 与 DimTable）。Host 侧 `newBucket()` 仍只返回六键（`index.js:104-106`），`addToBucket()` 以 `undefined` 为种子做 min/max（`:117-118`），`totalOf()` 对子树时间做 min/max 而非求和（`:680-687`），周期切断分支 `{...node.self}` 同样可被合并（`:667`）。 |
| ④ | 热力图增加颜色图例说明每档含义 | ✅ 完成 | `heatCellsOf`（`:1262-1357`）除格子外返回四分位 `bounds`（`:1354`）；`heatLegend`（`:1395-1411`）渲染一行图例：无色色块 + 可见文案「无色 = 无用量」+ 4 个 `--uq-heat-1..4` 色块 + 「少 → 多」，其下再一行**可见文字**列出各档区间（`heatBandsTextOf`，`:1383-1392`，i18n `heatBands: '档位：{bands} tokens'`），无数据（`bounds === null`）时整行显示「暂无数据」；每个色块 `title`/`aria-label` 为「第 n 档：a–b tokens」（`heatLevelTextOf`，`:1372-1379`，不可达档「暂无数据」）。色块统一 1px `var(--dsw-alias-border-l1)` 描边、无色块与有色块同尺寸（CSS `:636-637`）。探针实测：`{b0:10,b1:20,b2:40}` → `1–9 · 10–19 · 20–39 · 40+`，阈值并列只列可达档（单日数据 `1+`），`bounds=null` → null（渲染「暂无数据」）。 |

## 二、复核闭环（t3 / t4 → t6 → t7）

- **t3（审者A：正确性/边界/回归）**：**pass**。亲手跑 selfcheck（96 项全绿）、`node --check` 双文件，
  另用「真实源码渲染」探针（125/125）与「Host 真机挂载」探针（17/17）实测四项调整与边界。
- **t4（审者B：独立性/体验）**：**pass**（明确声明未读审者A 的任何产出）。stub-React 渲染真实组件树 +
  headless Chrome 量测，四项反馈全部闭环；非阻断观察项（图例色块缺描边、档位数值不可见、柱状图缺可见
  指标标注、会话树时间回退终身 stats）已由 t6 逐条处理。
- **t6（client-eng 打磨）**：只改 `client.js` + `test/selfcheck.mjs`——① 会话树时间口径统一（删
  `sessions[].stats` 终身首末事件戳回退，缺失显「—」，合计行仍取 `node.total` 子树 min/max）；
  ② 热力图图例：色块 1px 描边、无色块同尺寸、图例下新增可见档位区间行；③ 柱状图新增可见
  「Token 用量」标注；④ selfcheck 新增 4 条客户端静态断言（96 → 100 项）。`index.js` / `locale` /
  `README` / `docs` / `ledger.js` 未触碰。
- **t7（审者A：t6 增量单独复核）**：**pass**——时间口径 / 图例可见档位 / 柱状标注 / 静态断言有效性
  在 t6 后的最终字节上复核通过，无回归、无阻断项。
- **覆盖版本说明（重要）**：t3 / t4 的 pass 基于 t2 完成时的字节（`client.js` `93BC534505C8`、
  `test/selfcheck.mjs` `3500FCD52CDD`）；t6 之后 `client.js` 变为 `33F986A5779D`、
  `selfcheck.mjs` `488E758C12A2`，这批增量由 **t7 在最终字节上单独复核 pass**。
  本报告的全部命令与探针均在最终字节上执行。

## 三、终验证据（integrator 亲自执行）

### 3.1 契约命令

| 命令 | 结果 | 证据 |
|------|------|------|
| `node test/selfcheck.mjs` | exit 0 | **100 条 `ok` / 0 `FAIL`**，末行 `ALL CHECKS PASSED`（既有 87 条基线 + t1 的 9 条区间首末时间断言 + t6 的 4 条客户端静态断言） |
| `node --check client.js` | exit 0 | 无输出（语法通过） |
| `node --check index.js` | exit 0 | 无输出（语法通过） |
| `git diff --name-only` | exit 0 | `README.md`、`client.js`、`index.js`、`locale/en.json`、`locale/zh.json`、`test/selfcheck.mjs` —— 全部落在允许范围（index / client / locale / test / README）；无 `package.json`、`ledger.js`、`cordis.patch.yml`、`icon.svg` 等越界改动 |

未跟踪项：`.agent-teams/`（团队状态）、`docs/`（既有规格文档目录，本任务追加 §10 与 §4.6）、`output/`
（交付报告目录）——均非插件源码，且 `docs/**`、`output/**` 是本任务契约内的写入范围。

### 3.2 integrator 自写探针（`%TEMP%\uq-integrator-probe.mjs`，不入库，36/36 全绿）

探针直接从真实源码切片求值，不依赖任何审者结论：

- **① 柱状图（4 条）**：源码零命中 `BAR_METRICS`/`barMetrics`/`LS_BAR_METRICS`/`readBarMetrics`/
  `hiddenBarMetrics`/指标勾选组 JSX 与 CSS；`barValueOf` + 可见「Token 用量」标注 + `fill: catColor(0)` 存在；
  仍为单一 `rect` 循环（无多系列并列柱）。
- **② 时间维度（14 条）**：`rangeForPreset` 对 `last3days/last3months/halfyear/year` 及未知枚举一律 `null`；
  today/yesterday/thisweek/thismonth 的 epoch 逐毫秒等于本地日历边界（含周日、12 月跨年）；
  `dayStartOfInput('2026-03-10')` = 本地 03-10 00:00（非 UTC 偏移）、非法输入 NaN；
  自定义同日半开 `[00:00, 次日 00:00)`、跨年、仅起、仅止、倒置拦截逐项断言。
- **③ 会话树并入 + 时间列（7 条）**：`MODULE_IDS` 四项无 `sessionTree`；`DIM_TABS` 恰
  `day/month/model/provider/session/tree`；`dim === 'tree'` 渲染 `SessionTreePanel`；
  `spanOfNode` 只认 `self.firstTime/lastTime`（无 `statsOfNode` 形参）；合计行两列取 `spanTotal`
  （`node.total`）；按对话两列仅 `session` 维度渲染且进排序列；两表都有 `.uq-table-wrap`。
- **④ 热力图图例（6 条）**：四档区间与 `levelOf` 阈值一致；可见档位行拼接「1–9 · 10–19 · 20–39 · 40+」；
  阈值并列跳过不可达档；`bounds=null` → 无可见档位（渲染「暂无数据」）；色块 title/aria 为
  「第 n 档：… tokens」、不可达档「暂无数据」；图例结构（无色 + 4 档 + 方向 + 可见档位行）与 1px 描边 CSS 存在。
- **Host 侧（5 条）**：`newBucket()` 仍只返回六键（时间键惰性、空桶不带）；`addToBucket()` 以
  `undefined` 为种子做 min/max；`totalOf()` 时间键做子树 min/max（无 `+=` 求和）；周期切断返回
  `{...node.self}` 可被合并。

### 3.3 integrator 亲自读码抽查（非仅信审者）

逐段读过并核对行号：`client.js:35-45`（模块清单 / 时间维度）、`:456-487`（换算与持久化归一）、
`:957-1000`（柱状）、`:795-849`（按对话表两列与排序回退）、`:1262-1411`（热力分档 / 图例 / 可见档位行）、
`:1499-1618`（会话树时间口径与表头）、`:1782-1789`、`:1868-1879`、`:2035-2115`（维度标签、区间状态、
自定义 date 输入、KPI 区间名）；`index.js:99-119`、`:661-692`（桶时间键与子树 min/max）。全部与四项
反馈一致，无「只在报告里成立」的结论。

## 四、文档更新明细（本任务交付）

1. `README.md`
   - 「最近更新」顶部新增「**第四轮细化**」条目（版本号不变；注明 **Host 半需重启 DSH、浏览器半 HMR**）：
     柱状图仅 token 且图上标注、时间维度 6 项且自定义只到日、会话树并入聚合维度为第六个标签、
     按对话/会话树新增区间口径首末时间两列、热力图颜色图例（含可见档位区间行）。
   - 「最近更新」末尾加历史口径说明：多指标勾选 / 独立会话树模块 / 九项快捷维度 / 自定义含时分
     等旧描述**已被第四轮取代**，当前形态以上方条目与「界面结构」为准（历史轮次记录保持原貌）。
   - 「界面结构」重写聚合维度段（六标签、两表时间列、树口径）、图表区段（柱状单系列 + 可见标注、
     热力图图例、四模块折叠拖拽）与时间筛选条段（6 项 + 只到日的自定义）。
   - 「自检」段补记新增覆盖范围与「当前共 100 项断言」。
2. `docs/spec/requirements.md`：**追加 §10「本轮修订（第四轮，2026-11-25）」**（未重写正文 §0–§9）——
   变更总览、时间维度收敛（§10.2）、柱状图仅 token（§10.3）、会话树并入聚合维度（§10.4）、
   首末时间两列区间口径（§10.5）、热力图图例（§10.6）、**被取代旧描述清点表**（§10.7，逐条列出
   §0.1/§1.3-1/§2.3/§2.4-2/§3.1-3.2/§4.1/§5.3/§6.1-6.3/§7.2-7.3/§9 的旧表述与现状）、验证与交付（§10.8）。
3. `docs/spec/data-model.md`：追加 **§4.6「第四轮追加：区间口径 `firstTime` / `lastTime`」**（惰性键、
   `addToBucket` min/max、`totalOf` 子树 min/max、空格桶、「缺失 = —」、与 `kpi.range` 同源）。
4. 本报告 `output/refine-delivery.md`。

## 五、遗留说明与口径（重要）

1. **生效条件**：Host 半（`index.js` 的 `firstTime`/`lastTime`）**必须重启 DSH** 才生效；浏览器半由
   HMR 即时生效。若只更了浏览器半就打开面板，两列会全部显示「—」（Host 还没下发时间键），
   重启后即有值——这是预期的版本错配表现，不是数据缺失。
2. **会话树时间列 = 区间口径**：节点行只认 `self.firstTime/lastTime`，**区间内该会话没有计费用量时
   显示「—」**，不再回退终身 `stats.firstEventAt/lastEventAt`；子树合计行取 `node.total` 的子树
   min/max。耗时 / 轮次 / 步骤三列仍是**终身口径**（`sessions[].stats`），两者并列展示属有意设计，
   契约见 `docs/spec/requirements.md` §10.5。
3. **热力图图例含可见档位区间**：色块 `title/aria` 之外，图例下方有一行可见文字（「档位：
   1–9 · 20–39 · 40+ tokens」）；阈值随所选时间窗口（四分位）变化，切换区间后文案同步重算；
   整个窗口没有正用量时显示「暂无数据」。
4. **自定义区间语义**：只到日；起日 00:00 → 止日**次日** 00:00 的半开区间（`from >= to` 被拦截并回退
   「全部」）；空起 = 不限起点，空止 = 当前时刻。旧 localStorage 里的 `last3days/last3months/
   halfyear/year` 会被归一为「全部」。
5. **旧 localStorage 兼容**：`moduleOrder` / `moduleCollapsed` 中残留的 `sessionTree` 条目被静默丢弃，
   其它模块的折叠与顺序不受影响，不报错。
6. **测试覆盖提示**：selfcheck 100 项覆盖 Host 聚合口径、i18n 字典对齐与第四轮 4 条客户端静态断言；
   纯前端渲染细节（图例排版、列宽/横滚）仍由审者探针与本报告 §3.2 探针覆盖，未纳入 selfcheck。
7. **环境说明**：本机未连 DSH Chrome bridge，未做面板级像素终验；t4 已用 headless Chrome + 复刻
   CSS 量测过窄屏/暗色/横滚。重启 DSH 后建议目视确认三处：柱状图上「Token 用量」小字、热力图图例的
   可见档位行、按对话/会话树两表末尾的时间两列。
8. **历史文档**：`output/chart-enhancements-delivery.md`、`output/heatmap-fix-delivery.md` 属往轮报告，
   保持原貌（其描述的九项快捷维度等已被本轮取代，README 已有总说明）；`docs/analysis.md` 为审计分析
   原稿，未改。
