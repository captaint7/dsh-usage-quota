/**
 * Browser half of dsh-usage-quota: the sidebar「Token用量统计」entry and its
 * global panel. Data arrives from the Host's authenticated same-origin routes
 * /usage-quota/api/{snapshot,quota,config}; all styling consumes --dsw-alias-*
 * theme tokens so light and dark themes both apply. UI state (dimension,
 * sort, expanded rows) lives outside the data lifecycle, so a refresh never
 * resets it; reset countdowns tick on their own 1 s timer and re-render
 * nothing but their own text node.
 * Refresh policy (第十一轮): the panel does NOT poll. A fetch runs on mount and
 * then only when the user presses「刷新」, changes the time range / heatmap range,
 * saves a config, or a quota window's reset countdown fires. Everything above
 * the fetch (labels, layout, persisted UI state) is independent of that timing.
 * 功能 7：分类色板（8 色，明暗两套，data-uq-theme 随主题 token 探测切换）、
 * 柱状图按当日各模型占比堆叠分色（第五轮；无模型明细退化为单色整柱，图例可点
 * 显隐并与折线图共用模型配色）、顶部 KPI 随
 * 时间区间联动（kpi.range.tokens/hitRate）、GitHub 样式方块热力图
 * （snap.heatmap + snap.heatmapWindow，窗口由第六轮的独立范围选择经 hfrom/hto 下发，
 * 与顶部时间筛选正交；空日不填色，有数据日取单一蓝色相由浅到深的 4 级档位）。
 * 第六轮：图表悬浮信息改成统一的结构化多行浮层（ChartTip：标题行 + 指标名/数值两列），
 * 会话树子行不再回挂父对话名，只保留缩进层级。
 * 第七轮：①走势图移除（页签只剩柱状/折线/饼图）②旧 Host 忽略 hfrom/hto 时按请求
 * 窗口在客户端切片补零，覆盖不足则提示重启 DSH ③会话按钮文案改「跳转」/「Go」
 * ④主表与会话树表 table-layout:fixed + colgroup 固定列宽 ⑤token 数值 K/M 紧凑显示、
 * title 留千分位精确值 ⑥热力图格子按窗口天数分档缩放 ⑦点击日格把顶部时间筛选切到
 * 该日（自定义单日半开区间）。
 * 第七轮修复（复核 findings F1/F3/F4/F5/F6 + RA-F1/RA-F2）：兜底态把渲染窗口裁到
 * 「请求窗口 ∩ 日级缓存覆盖」（未覆盖日不画成零、只给说明覆盖范围的提示；缓存让旧
 * Host 下点击某日不再塌缩）；K/M 按四舍五入进位并去掉无意义 .0（最大 M）；热力图格子
 * 不再逐格占 Tab 停靠点（roving tabindex：仅焦点日 tabIndex=0，方向键/Home/End 移动、
 *  Enter/Space 应用 + 底部说明行）；Y 轴/饼图圆心的精确值改用
 * aria-label 与浮层内可见括号值（SVG title 属性不显示提示）；加宽柱状图改用独立
 * .uq-chart-wide 类；图例档位 title 带精确区间。
 * 第十轮：①token 紧凑单位增加 B 档（K/M/B，满 1000 进位到下一档），KPI 卡下方补一行
 * 小字说明换算关系 ②供应商配额模块默认排到最下方（拖拽过的用户仍以 localStorage 为准）
 * ③配额配置全部搬进卡片（就地展开、每卡独立保存），页尾设置区移除，只剩标题行的
 * 推断规则弹层 ④每张卡片带一键「移除」，被移除的卡片在配额区下方以「已隐藏」列表恢复
 * ⑤主按钮文字改用 --dsw-alias-label-primary-foreground，修掉深色模式下白底白字。
 */
window.__ModuleLoader__.load({
  id: 'dsh-usage-quota',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback, useRef } = React

    const NS = 'usageQuota'
    const PANEL_ID = 'usage-quota'
    const SNAPSHOT_URL = '/usage-quota/api/snapshot'
    const QUOTA_URL = '/usage-quota/api/quota'
    const CONFIG_URL = '/usage-quota/api/config'
    /** 第三十五轮：额度接口探测（只读 GET），用于接入新供应商时先看响应结构。 */
    const PROBE_URL = '/usage-quota/api/probe'
    /** 最近请求明细的按需路由（不进常规快照请求），支持 rlimit 取最新 N 条。 */
    const RECENT_URL = '/usage-quota/api/recent'
    /**
     * 第十三轮：撤掉 10/15/20/50/100/全量 快捷档位，改成「默认 10 条 + 底部再展示 N 条」。
     * 每次追加的条数（默认 10）可由用户在底部输入框改成 12、100 等，持久化到 localStorage。
     */
    const RECENT_DEFAULT_SHOWN = 10
    const RECENT_STEP_DEFAULT = 10
    /** 单次追加上限：与 Host 的 RECENT_ROUTE_MAX 对齐，避免输入 100000 拉爆。 */
    const RECENT_STEP_MAX = 5000
    const LS_RECENT_STEP = 'dsh-usage-quota:recentStep'
    /** 第十轮：热力图维度（日 / 周）。 */
    const LS_HEAT_GRAIN = 'dsh-usage-quota:heatGranularity'
    /** 功能 1/3/6：折叠状态、模块顺序、时间维度的 localStorage 键（契约 §7.3）。 */
    const LS_COLLAPSED = 'dsh-usage-quota:moduleCollapsed'
    const LS_ORDER = 'dsh-usage-quota:moduleOrder'
    /** 第十轮：模块显隐（隐藏的模块整块不渲染，与折叠状态互不影响）。 */
    const LS_HIDDEN_MODULES = 'dsh-usage-quota:moduleHidden'
    const LS_TIME_RANGE = 'dsh-usage-quota:timeRange'
    /** 第六轮：热力图独立时间范围（与顶部时间筛选正交）的持久化键。 */
    const LS_HEAT_RANGE = 'dsh-usage-quota:heatRange'
    /** 模块清单与默认顺序（契约 §0.1，顺序即默认渲染顺序）。会话树已并入
     *  dimensions 模块的第六个标签，不再是独立模块；readCollapsed/readOrder 只认
     *  本清单内的 id，旧 localStorage 里残留的 'sessionTree' 会被静默丢弃。
     *  第十轮：供应商配额窗口默认排到最下方（用量分析优先），用户拖拽过的顺序
     *  仍以 localStorage 为准，不被这次默认值变更覆盖。 */
    const MODULE_IDS = ['details', 'recent', 'quota']
    /** 功能 6 快捷维度（契约 §6.2；第四轮只保留 全部/当日/昨天/本周/当月/自定义）；
     *  all 不传参，custom 由用户选择起止「日」换算为半开 from/to。 */
    const TIME_PRESETS = [
      { id: 'all', key: 'timeAll' },
      { id: 'today', key: 'timeToday' },
      { id: 'yesterday', key: 'timeYesterday' },
      { id: 'thisweek', key: 'timeThisweek' },
      { id: 'thismonth', key: 'timeThismonth' },
      { id: 'custom', key: 'timeCustom' },
    ]
    /** 第六轮：热力图独立范围（与顶部时间筛选互不影响，默认「最近三个月」）。
     *  month = 当月、quarter = 最近三个月、half = 最近半年、custom = 两个日期输入。 */
    const HEAT_RANGE_PRESETS = [
      { id: 'month', key: 'heatRangeMonth' },
      { id: 'quarter', key: 'heatRangeQuarter' },
      { id: 'half', key: 'heatRangeHalf' },
      { id: 'custom', key: 'heatRangeCustom' },
    ]
    const HEAT_RANGE_IDS = HEAT_RANGE_PRESETS.map((entry) => entry.id)
    const HEAT_DEFAULT_PRESET = 'quarter'

    const zh = {
      panel: 'Token用量统计',
      title: 'Token用量统计',
      updatedAt: '更新于 {time}',
      refresh: '刷新',
      refreshing: '刷新中…',
      refreshHint: '立即重新拉取统计数据（面板不会自动刷新）',
      refreshFail: '本次自动刷新失败，展示的是上一次成功数据',
      loading: '正在读取用量数据…',
      errorHttp: '服务返回错误（HTTP {code}）',
      parenOpen: '（',
      parenClose: '）',
      colon: '：',
      empty: '还没有统计到模型请求，开始一段对话后这里会显示用量。',
      kpiTokens: 'Token 用量',
      kpiHit: '缓存命中率',
      kpiCacheHit: '缓存命中数',
      kpiTotal: '累计 Token',
      kpiTotalHit: '累计缓存命中率',
      kpiCacheHitTotal: '累计缓存命中数',
      kpiPeakDay: '单日峰值',
      subRequests: '{n} 次请求',
      subIn: '输入 {in_}',
      subCache: '命中 {cache}',
      subOut: '输出 {out}',
      subSince: '自 {at} 起累计',
      subPeakDayDate: '{day}',
      subPeakDayNone: '区间内暂无数据',
      quotaTitle: '供应商配额窗口',
      quotaNoteOfficial: '标注「官方 API」的比例与重置时刻来自供应商接口（账户口径）；「本机」开头的数字只统计这台机器上 DSH 的日志。',
      quotaNoteLocal: '本机统计 ≠ 账户实际用量（不含其它设备/客户端的调用），仅供参考。',
      quotaRefreshing: '正在刷新官方数据…',
      quotaStale: '官方数据为缓存（{time}），本次刷新失败：{message}',
      win5h: '5 小时窗口',
      win7d: '每周窗口',
      winMonth: '月度窗口',
      kindRolling: '滚动',
      kindFixed: '固定',
      kindApi: '官方接口',
      apiUrlHint: '官方 API：{url}',
      used: '已用',
      limit: '上限',
      remaining: '剩余',
      resetIn: '重置倒计时',
      resetAt: '重置时刻',
      localTokens: '本机 {tokens} tok · {requests} 请求',
      tokensExact: '精确 {n} tokens',
      quotaTipTokens: 'Token 总数：{n}',
      quotaTipRequests: '请求总数：{n} 次',
      quotaTipByModel: '按模型：',
      quotaTipModelLine: '{model} · {tokens} · {requests} 次请求 · 缓存 {cache}',
      quotaTipMoreModels: '…还有 {n} 个模型',
      quotaTipEmptyModels: '该窗口内没有本机用量记录',
      limitOfficial: '100%（官方 API）',
      limitOfficialNumber: '{n} 点（官方 API）',
      limitManual: '{n}（手工配置）',
      limitUnknown: '—（上限未知）',
      remainPercent: '{p}（官方）',
      remainTokens: '{n}（按上限推算）',
      exhausted: '已耗尽',
      notStarted: '未开始',
      unknown: '未知',
      srcOfficial: '官方 API',
      srcManual: '手工配置',
      srcLocalRolling: '本机滚动',
      srcLocalFixed: '本机固定',
      srcUnknown: '未知',
      officialError: '官方接口读取失败：{message}',
      moduleDetails: '用量明细',
      dimDay: '按天',
      dimMonth: '按月',
      dimModel: '按模型',
      dimProvider: '按供应商',
      dimSession: '按对话',
      dimTree: '会话树',
      colName: '名称',
      colRequests: '请求数',
      colTotal: '总 Token',
      colNew: '新增 Token',
      colCache: '缓存命中',
      colHitRate: '命中率',
      colOutput: '输出',
      colShare: '占父行比例',
      colTime: '时间',
      colStartTime: '开始时间',
      colEndTime: '结束时间',
      /* 第十三轮：占比 / 子对话数等附属说明从行内挪到悬浮提示，表头问号给出对应口径说明。 */
      timeFallbackMark: ' †',
      timeFallbackNote: '当前 Host 未提供区间时间，显示会话终身首末事件时间；重启 DSH 后为区间口径。',
      colKind: '类型',
      colProvider: '供应商',
      colModel: '模型',
      colSession: '会话',
      expandHint: '点击行展开模型明细；点击表头排序。',
      expandHintTree: '点击行展开子对话；点击表头排序。',
      colHintToggle: '查看该列口径说明',
      colHintClose: '知道了',
      colTotalHint: '每行是该维度下的 token 合计。展开后的模型子行，悬停合计数字可看精确值与该模型在本行中的占比。',
      treeColSelfHint: '该对话自身产生的 token（不含子对话）。缩进子行悬停数字可看它占父对话的比例。',
      treeColTotalHint: '该对话自身 token + 其全部子对话 token 的合计；悬停数字可看精确值与子对话数量。',
      pageFirst: '首页',
      pagePrev: '上一页',
      pageNext: '下一页',
      pageLast: '尾页',
      pageInfo: '第 {page} / {total} 页',
      pageRows: '共 {rows} 条',
      openSession: '跳转',
      openSessionHint: '在 DSH 中跳转到该会话',
      openSessionCurrent: '该会话就是当前会话，无需跳转',
      openSessionUnavailable: '当前环境不支持会话跳转，请联系 DSH 客户端开启会话工作区',
      providerOther: '其他',
      otherProviderHint: '出现「其他」供应商时，可在下方设置里添加模型 ID 推断规则。',
      recentTitle: '最近请求明细',
      kindStep: '对话',
      kindCompaction: '压缩',
      kindAux: '辅助',
      settings: '推断规则',
      settingsClose: '收起',
      settingsCardVisible: '显示这张供应商卡片',
      settingsWindowVisible: '显示该窗口（取消勾选后官方数据也不显示）',
      ruleHint: '额度接口（可选）：填 URL → 点探测 → 按返回的 JSON 填字段路径，即可接入内置未支持的供应商，无需改代码。探测只发 GET，并会用下方 key 的凭据。',
      ruleUrls: '额度接口 URL（每行一个）',
      ruleKeyRef: '凭据库中的 key 名（留空则用默认）',
      ruleProbe: '探测',
      ruleProbing: '探测中…',
      ruleProbeFailed: '请求失败',
      ruleProbeTruncated: '（已截断）',
      ruleWindowEnabled: '用接口数据填充「{window}」',
      ruleModeRatio: '已用比例（0~1）',
      ruleModePercent: '百分比（0~100）',
      ruleModeUsedOverCap: '已用 / 上限',
      ruleFieldUsed: '已用字段路径，如 windowLimits.fiveHour.used',
      ruleFieldCap: '上限字段路径',
      ruleFieldReset: '重置时刻字段路径（可选）',
      editorSave: '保存这张卡片',
      editorClose: '收起',
      configNotLoaded: '配置尚未加载，请稍后再试',
      removeCard: '移除',
      removeCardHint: '直接从配额区移除这张卡片（可在下方「已隐藏的卡片」恢复）',
      restoreCard: '恢复这张卡片',
      hiddenCards: '已隐藏的卡片：',
      scaleHint: '单位换算：1K = 1,000 · 1M = 1,000K = 1,000,000 · 1B = 1,000M = 1,000,000,000（悬停数字可看精确值）',
      hideModule: '隐藏这个模块',
      showModule: '恢复显示这个模块',
      hiddenModules: '已隐藏的模块：',
      recentRefresh: '重新拉取',
      recentShown: '已显示 {shown} / 共 {total} 条',
      recentShowMore: '再展示 {n} 条',
      recentStepLabel: '每次增加',
      recentStepUnit: '条',
      recentAllShown: '已经到末尾了',
      settingsAddProvider: '新增供应商卡片',
      settingsAddProviderHint: '填供应商 id（与 DSH 里的 provider 一致，如 kimi-coding）。新增后即使没有日志流量或官方数据，也会出现一张只含本机统计的卡片。',
      settingsAddProviderPlaceholder: '供应商 id',
      settingsAddProviderBtn: '新增',
      windowAllHidden: '该供应商的所有配额窗口已隐藏。',
      adjustCard: '配置',
      adjustCardHint: '就地展开这张卡片的显示与上限配置',
      settingsLimit: '上限（token）',
      settingsSave: '保存配置',
      settingsSaved: '已保存并写盘',
      settingsSaveFail: '保存失败：{message}',
      settingsLimitInvalid: '上限必须是正数：{fields}',
      settingsRules: '供应商推断规则（每行一条：正则 => 供应商名）',
      settingsRulesHint: '仅对日志中缺少供应商字段的记录生效；内置规则在其后追加匹配。',
      footSource: '数据来源：本机 DSH 会话日志（只读折叠进插件账本），不调用任何联网统计接口。',
      footSemantics: '口径：input 与缓存互斥（缓存命中不重复计入输入）；新增 Token = 输入；缓存命中率 = 缓存命中 /（输入 + 缓存命中）；总量 = 输入 + 缓存 + 输出（+ 推理）。',
      footCoverage: '覆盖范围：仅本机、本 DSH 账户目录下的请求；其它设备或客户端的调用不在其中。',
      footLedger: '账本：{dir}（{lines} 行 · {sessions} 个会话）',
      footWarnings: '运行警告',
      tz: '时区 {tz}',
      collapseModule: '收起模块',
      expandModule: '展开模块',
      dragHandle: '拖拽排序（聚焦后 ↑/↓ 移动）',
      moduleCharts: '用量图表',
      timeAll: '全部',
      timeToday: '当日',
      timeYesterday: '昨天',
      timeThisweek: '本周',
      timeThismonth: '当月',
      timeCustom: '自定义',
      timeFrom: '起始日期',
      timeTo: '结束日期',
      timeCustomHint: '只选日期：起始日 00:00 起、截止日次日 00:00 止；留空起始视为不限，留空截止视为当前时刻',
      timeInvalid: '起始日期必须早于结束日期',
      filterGroup: '维度筛选',
      filterAll: '全部',
      filterProvider: '供应商',
      filterModel: '模型',
      filterSession: '会话',
      filterClear: '清除筛选',
      filterActive: '已筛选 {n} 项',
      chartBar: '柱状图',
      chartLine: '折线图',
      chartPie: '饼图',
      chartMetricTokens: 'Token 用量',
      legendToggleHint: '单击显示/隐藏该模型，双击只看这一个',
      legendAllHidden: '已隐藏全部模型，点击图例恢复显示',
      chartDimModel: '按模型',
      chartDimProvider: '按供应商',
      chartBack: '← 返回',
      chartTotal: '合计',
      tipShare: '占比',
      chartHeatmap: '用量热力图',
      heatClampedHint: '所选区间超过 366 天，热力图仅显示最近 366 天。',
      heatEmpty: '所选区间内没有可展示的日期。',
      heatNoUse: '无色 = 无用量',
      heatScale: '少 → 多',
      heatLevelLabel: '第 {n} 档：{range}',
      heatRange: '{from}–{to} tokens',
      heatRangeTop: '{from} tokens 及以上',
      heatNoData: '暂无数据',
      heatRangeLabel: '热力图范围',
      heatRangeMonth: '当月',
      heatRangeQuarter: '最近三个月',
      heatRangeHalf: '最近半年',
      heatRangeCustom: '自定义',
      heatRangeHint: '独立于顶部时间筛选：起始日 00:00 起、截止日次日 00:00 止',
      heatRangeInvalid: '热力图起始日期必须早于结束日期',
      heatFallbackHint: '自定义范围不可用，热力图暂按最近三个月显示',
      heatHostStale: '当前 Host 未支持独立热力图范围，重启 DSH 后生效。',
      heatHostCoverage: '当前 Host 仅提供 {from} 至 {to} 的热力数据；重启 DSH 后可显示完整范围。',
      heatClickHint: '点击查看该日明细',
      heatGridHint: '点击格子，或按方向键选择后回车查看该日明细',
      heatCellLabel: '{day}：Token {tokens}，请求 {requests}',
      heatGridLabel: '用量热力图：{from} 至 {to}',
      heatByDay: '日',
      heatByWeek: '周',
      chartHeatmapWeek: '用量周热力图',
      heatWeekCovered: '窗口内覆盖',
      heatWeekClickHint: '点击把时间区间切到这一周',
      heatWeekCellLabel: '{from} 至 {to} 这一周：Token {tokens}，请求 {requests}',
      heatWeekGridLabel: '用量周热力图：{from} 至 {to}（周一打头）',
      heatWeekGridHint: '每格 = 周一打头的完整一周；点格把顶部时间筛选切到该周，方向键逐周移动，Enter/Space 应用',
      treeEmpty: '暂无会话血缘数据。',
      treeColSelf: '自身',
      treeColTotal: '合计（含子对话）',
      treeChildren: '（含 {n} 个子对话）',
      treeSubtreeTotal: '子树合计',
      treeInclWait: '含等待',
      colDuration: '耗时',
      colTurns: '轮次',
      colSteps: '步骤',
      durHint: '耗时含空闲等待（子会话等父会话派活计入）；≈ 为历史近似值',
      durSec: '{n} 秒',
      durMinSec: '{m}:{s}',
      durHourMin: '{h}.{m} 时',
      tagStale: '过期',
    }
    const en = {
      panel: 'Token usage',
      title: 'Token usage',
      updatedAt: 'Updated {time}',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      refreshHint: 'Fetch the latest statistics now (the panel does not poll)',
      refreshFail: 'Auto refresh failed; showing the last successful data',
      loading: 'Loading usage data…',
      errorHttp: 'Server error (HTTP {code})',
      parenOpen: ' (',
      parenClose: ')',
      colon: ':',
      empty: 'No model requests recorded yet. Start a conversation and usage appears here.',
      kpiTokens: 'Tokens',
      kpiHit: 'Cache hit rate',
      kpiCacheHit: 'Cache-hit tokens',
      kpiTotal: 'Total tokens',
      kpiTotalHit: 'Total cache hit rate',
      kpiCacheHitTotal: 'Total cache-hit tokens',
      kpiPeakDay: 'Peak day',
      subRequests: '{n} requests',
      subIn: 'in {in_}',
      subCache: 'hit {cache}',
      subOut: 'out {out}',
      subSince: 'since {at}',
      subPeakDayDate: '{day}',
      subPeakDayNone: 'no data in range',
      quotaTitle: 'Provider quota windows',
      quotaNoteOfficial: 'Ratios and reset times tagged "official API" come from the provider (account scope); numbers prefixed "local" count only this machine\'s DSH logs.',
      quotaNoteLocal: 'Local statistics ≠ account usage (other devices/clients are not included); for reference only.',
      quotaRefreshing: 'Refreshing official data…',
      quotaStale: 'Official data is cached ({time}); refresh failed: {message}',
      win5h: '5-hour window',
      win7d: 'Weekly window',
      winMonth: 'Monthly window',
      kindRolling: 'rolling',
      kindFixed: 'fixed',
      kindApi: 'official API',
      apiUrlHint: 'Official API: {url}',
      used: 'Used',
      limit: 'Limit',
      remaining: 'Remaining',
      resetIn: 'Resets in',
      resetAt: 'Reset at',
      localTokens: 'local {tokens} tok · {requests} req',
      tokensExact: '{n} tokens exactly',
      quotaTipTokens: 'Total tokens: {n}',
      quotaTipRequests: 'Total requests: {n}',
      quotaTipByModel: 'By model:',
      quotaTipModelLine: '{model} · {tokens} · {requests} req · cache {cache}',
      quotaTipMoreModels: '…{n} more models',
      quotaTipEmptyModels: 'No local usage in this window',
      limitOfficial: '100% (official API)',
      limitOfficialNumber: '{n} credits (official API)',
      limitManual: '{n} (manual)',
      limitUnknown: '— (limit unknown)',
      remainPercent: '{p} (official)',
      remainTokens: '{n} (derived)',
      exhausted: 'exhausted',
      notStarted: 'not started',
      unknown: 'unknown',
      srcOfficial: 'official API',
      srcManual: 'manual',
      srcLocalRolling: 'local rolling',
      srcLocalFixed: 'local fixed',
      srcUnknown: 'unknown',
      officialError: 'Official read failed: {message}',
      moduleDetails: 'Usage details',
      dimDay: 'By day',
      dimMonth: 'By month',
      dimModel: 'By model',
      dimProvider: 'By provider',
      dimSession: 'By conversation',
      dimTree: 'Conversation tree',
      colName: 'Name',
      colRequests: 'Requests',
      colTotal: 'Total tokens',
      colNew: 'New tokens',
      colCache: 'Cache hit',
      colHitRate: 'Hit rate',
      colOutput: 'Output',
      colShare: 'Share of parent',
      colTime: 'Time',
      colStartTime: 'Start time',
      colEndTime: 'End time',
      timeFallbackMark: ' †',
      timeFallbackNote: 'The host did not provide range-scoped times; showing each session\'s lifetime first/last event times. Restart DSH for range-scoped values.',
      colKind: 'Kind',
      colProvider: 'Provider',
      colModel: 'Model',
      colSession: 'Session',
      expandHint: 'Click a row for its model breakdown; click a header to sort.',
      expandHintTree: 'Click a row to expand its child sessions; click a header to sort.',
      colHintToggle: 'Show this column definition',
      colHintClose: 'Got it',
      colTotalHint: 'Each row totals that dimension. For expanded model sub-rows, hover the total to see the exact value and that model\'s share of the row.',
      treeColSelfHint: 'Tokens this session produced itself (excluding child sessions). Hover a child row number to see its share of the parent.',
      treeColTotalHint: 'This session plus all of its child sessions; hover the number for the exact value and the child count.',
      pageFirst: 'First',
      pagePrev: 'Previous',
      pageNext: 'Next',
      pageLast: 'Last',
      pageInfo: 'Page {page} of {total}',
      pageRows: '{rows} rows',
      openSession: 'Go',
      openSessionHint: 'Go to this session in DSH',
      openSessionCurrent: 'This is the session you are viewing',
      openSessionUnavailable: 'Session navigation is not available in this environment',
      providerOther: 'Other',
      otherProviderHint: 'When "其他/other" shows up, add model-id inference rules in Settings below.',
      recentTitle: 'Recent requests',
      kindStep: 'step',
      kindCompaction: 'compaction',
      kindAux: 'aux',
      settings: 'Inference rules',
      settingsClose: 'Close',
      settingsCardVisible: 'Show this provider card',
      settingsWindowVisible: 'Show this window (official data is hidden too when unchecked)',
      ruleHint: 'Quota endpoint (optional): enter URLs, probe, then map the JSON fields — this adds a provider the built-in list does not support without touching code. Probe only issues GET and uses the key below.',
      ruleUrls: 'Quota endpoint URLs (one per line)',
      ruleKeyRef: 'Credential key name (empty = default)',
      ruleProbe: 'Probe',
      ruleProbing: 'Probing…',
      ruleProbeFailed: 'Request failed',
      ruleProbeTruncated: '(truncated)',
      ruleWindowEnabled: 'Populate "{window}" from the endpoint',
      ruleModeRatio: 'Used ratio (0–1)',
      ruleModePercent: 'Percent (0–100)',
      ruleModeUsedOverCap: 'Used / cap',
      ruleFieldUsed: 'Used field path, e.g. windowLimits.fiveHour.used',
      ruleFieldCap: 'Cap field path',
      ruleFieldReset: 'Reset field path (optional)',
      editorSave: 'Save this card',
      editorClose: 'Close',
      configNotLoaded: 'Configuration is not loaded yet; try again in a moment',
      removeCard: 'Remove',
      removeCardHint: 'Remove this card from the quota area (restore it from the list below)',
      restoreCard: 'Restore this card',
      hiddenCards: 'Hidden cards:',
      scaleHint: 'Units: 1K = 1,000 · 1M = 1,000K = 1,000,000 · 1B = 1,000M = 1,000,000,000 (hover a number for the exact value)',
      hideModule: 'Hide this module',
      showModule: 'Show this module again',
      hiddenModules: 'Hidden modules:',
      recentRefresh: 'Reload',
      recentShown: '{shown} of {total} rows shown',
      recentShowMore: 'Show {n} more',
      recentStepLabel: 'add',
      recentStepUnit: 'rows each time',
      recentAllShown: 'end of the list',
      settingsAddProvider: 'Add a provider card',
      settingsAddProviderHint: 'Enter a provider id (the same id DSH uses, e.g. kimi-coding). Once added, a local-only card appears even with no logged traffic or official data.',
      settingsAddProviderPlaceholder: 'Provider id',
      settingsAddProviderBtn: 'Add',
      windowAllHidden: 'All quota windows of this provider are hidden.',
      adjustCard: 'Configure',
      adjustCardHint: 'Expand this card\'s visibility and limit settings in place',
      settingsLimit: 'Limit (tokens)',
      settingsSave: 'Save configuration',
      settingsSaved: 'Saved to disk',
      settingsSaveFail: 'Save failed: {message}',
      settingsLimitInvalid: 'Limit must be a positive number: {fields}',
      settingsRules: 'Provider inference rules (one per line: regex => provider)',
      settingsRulesHint: 'Applies only to records without a provider field; built-in rules match afterwards.',
      footSource: 'Source: this machine\'s DSH session logs, folded read-only into the plugin ledger; no statistics network calls.',
      footSemantics: 'Semantics: input excludes cache (hits are never double-counted); new tokens = input; hit rate = cache hit / (input + cache hit); total = input + cache + output (+ reasoning).',
      footCoverage: 'Coverage: only requests made on this machine under this DSH home; other devices or clients are not included.',
      footLedger: 'Ledger: {dir} ({lines} lines · {sessions} sessions)',
      footWarnings: 'Runtime warnings',
      tz: 'tz {tz}',
      collapseModule: 'Collapse module',
      expandModule: 'Expand module',
      dragHandle: 'Drag to reorder (↑/↓ when focused)',
      moduleCharts: 'Usage charts',
      timeAll: 'All',
      timeToday: 'Today',
      timeYesterday: 'Yesterday',
      timeThisweek: 'This week',
      timeThismonth: 'This month',
      timeCustom: 'Custom',
      timeFrom: 'Start date',
      timeTo: 'End date',
      timeCustomHint: 'Dates only: start at 00:00 of the start day, end at 00:00 of the day after the end day; empty start = no lower bound, empty end = now',
      timeInvalid: 'Start date must be earlier than end date',
      filterGroup: 'Dimension filters',
      filterAll: 'All',
      filterProvider: 'Provider',
      filterModel: 'Model',
      filterSession: 'Session',
      filterClear: 'Clear filters',
      filterActive: '{n} active',
      chartBar: 'Bar',
      chartLine: 'Line',
      chartPie: 'Pie',
      chartMetricTokens: 'Token usage',
      legendToggleHint: 'Click to show/hide, double-click to show only this model',
      legendAllHidden: 'All models are hidden; click a legend item to show them again',
      chartDimModel: 'By model',
      chartDimProvider: 'By provider',
      chartBack: 'Back',
      chartTotal: 'Total',
      tipShare: 'Share',
      chartHeatmap: 'Usage heatmap',
      heatClampedHint: 'Range exceeds 366 days: the heatmap shows the latest 366 days only.',
      heatEmpty: 'No days to display in the selected range.',
      heatNoUse: 'No color = no usage',
      heatScale: 'less → more',
      heatLevelLabel: 'Level {n}: {range}',
      heatRange: '{from}–{to} tokens',
      heatRangeTop: '{from}+ tokens',
      heatNoData: 'No data',
      heatRangeLabel: 'Heatmap range',
      heatRangeMonth: 'This month',
      heatRangeQuarter: 'Last 3 months',
      heatRangeHalf: 'Last 6 months',
      heatRangeCustom: 'Custom',
      heatRangeHint: 'Independent of the top time filter: start at 00:00 of the start day, end at 00:00 of the day after the end day',
      heatRangeInvalid: 'Heatmap start date must be earlier than the end date',
      heatFallbackHint: 'Custom range unavailable; showing the last 3 months',
      heatHostStale: 'This Host does not support an independent heatmap range yet; restart DSH to apply it.',
      heatHostCoverage: 'This Host only provides heatmap data from {from} to {to}; restart DSH to see the full range.',
      heatClickHint: 'Click to see that day in detail',
      heatGridHint: 'Click a cell, or move with the arrow keys and press Enter to see that day in detail',
      heatCellLabel: '{day}: {tokens} tokens, {requests} requests',
      heatGridLabel: 'Usage heatmap: {from} to {to}',
      heatByDay: 'Day',
      heatByWeek: 'Week',
      chartHeatmapWeek: 'Weekly usage heatmap',
      heatWeekCovered: 'Covered by the window',
      heatWeekClickHint: 'Click to set the time range to this week',
      heatWeekCellLabel: 'Week {from} to {to}: {tokens} tokens, {requests} requests',
      heatWeekGridLabel: 'Weekly usage heatmap: {from} to {to} (weeks start Monday)',
      heatWeekGridHint: 'One cell per Monday-based week; click a cell to apply that week as the time range, arrow keys step by week, Enter/Space applies',
      treeEmpty: 'No conversation lineage yet.',
      treeColSelf: 'Self',
      treeColTotal: 'Total (incl. children)',
      treeChildren: '({n} children)',
      treeSubtreeTotal: 'Subtree total',
      treeInclWait: 'incl. wait',
      colDuration: 'Duration',
      colTurns: 'Turns',
      colSteps: 'Steps',
      durHint: 'Duration includes idle waiting (children waiting on the parent); ≈ marks historical estimates',
      durSec: '{n}s',
      durMinSec: '{m}:{s}',
      durHourMin: '{h}.{m} h',
      tagStale: 'stale',
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    const fmt = (value) => Math.round(value).toLocaleString()
    /** token 数值的紧凑显示（K/M/B，最大到 B）——<1000 原样、<1e6 用 K、<1e9 用 M、
     *  ≥1e9 用 B，各档保留 1 位小数（如 12.3K / 3.4M / 1.2B）。
     *  只用于 token 量；请求数/轮次/步骤等计数继续走 fmt（精确千分位）。
     *  先按四舍五入到 1 位小数再定档——999,950 会进位成 1000K，此时转 M
     *  （1M，不再出现 1000.0K）；无意义的小数 .0 去掉（1.0B → 1B）。 */
    const trimTrailingZero = (text) => (text.endsWith('.0') ? text.slice(0, -2) : text)
    const fmtTokensCompact = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      const n = Math.round(value)
      if (n < 1000) return String(n)
      const thousands = Math.round(n / 100) / 10
      if (thousands < 1000) return trimTrailingZero(thousands.toFixed(1)) + 'K'
      const millions = Math.round(n / 1e5) / 10
      if (millions < 1000) return trimTrailingZero(millions.toFixed(1)) + 'M'
      return trimTrailingZero((Math.round(n / 1e8) / 10).toFixed(1)) + 'B'
    }
    /** 第七轮：千分位精确值，给紧凑显示的元素做 title/aria 兜底（如 1,234,567）。 */
    const fmtExact = (value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return Math.round(value).toLocaleString()
    }
    const totalOf = (bucket) => bucket.input + bucket.cacheRead + bucket.cacheWrite + bucket.output + bucket.reasoning
    const hitRateOf = (bucket) => {
      const prompt = bucket.input + bucket.cacheRead
      return prompt > 0 ? bucket.cacheRead / prompt : undefined
    }
    /** 区间内单日峰值：dimensions.day 里 token 最大的一天（空集返回 undefined）。 */
    const peakDayOf = (days) => {
      let peak
      for (const row of Array.isArray(days) ? days : []) {
        const value = Number.isFinite(row?.tokens) ? row.tokens : totalOf(row ?? {})
        if (!(value > 0)) continue
        if (peak === undefined || value > peak.tokens) peak = { day: row.key, tokens: value }
      }
      return peak
    }
    const pct = (ratio, digits = 1) => ratio === undefined ? '—' : (ratio * 100).toFixed(digits) + '%'
    const pad2 = (n) => String(n).padStart(2, '0')
    const fmtTime = (epoch) => {
      const d = new Date(epoch)
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    const fmtDateTime = (epoch) => {
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    const fmtDay = (epoch) => {
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }
    /** 表格首末时间列（第四轮）：本地 YYYY-MM-DD HH:mm，不含秒；缺失值显示「—」。 */
    const fmtDayMinute = (epoch) => {
      if (!Number.isFinite(epoch) || epoch <= 0) return '—'
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }
    /** Cool colors for high hit rates, warm for low; readable in both themes. */
    const rateColor = (rate) => {
      if (rate === undefined) return undefined
      if (rate >= 0.5) return 'var(--dsw-alias-state-success-primary)'
      if (rate >= 0.2) return 'var(--dsw-alias-brand-primary)'
      return 'var(--dsw-alias-state-warn-primary)'
    }
    const barColor = (ratio) => {
      if (ratio >= 0.95) return 'var(--dsw-alias-state-error-primary)'
      if (ratio >= 0.8) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-success-primary)'
    }

    /** 功能 7 主题探测：解析 --dsw-alias-bg-base 的亮度判断明暗——直接接入现有主题
     * token 切换机制，token 缺失时退 prefers-color-scheme。Page 用 MutationObserver
     * 监听 html/body 属性变化，即时刷新 .uq-page 的 data-uq-theme。 */
    const luminanceOf = (raw) => {
      const text = String(raw ?? '').trim()
      const hex = text.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i)
      if (hex) {
        let body = hex[1]
        if (body.length === 3) body = body.split('').map((ch) => ch + ch).join('')
        const r = parseInt(body.slice(0, 2), 16) / 255
        const g = parseInt(body.slice(2, 4), 16) / 255
        const b = parseInt(body.slice(4, 6), 16) / 255
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
      }
      const rgb = text.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/)
      if (rgb) return (0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3])) / 255
      return undefined
    }
    const detectDarkTheme = (el) => {
      try {
        const target = el ?? document.documentElement
        const lum = luminanceOf(getComputedStyle(target).getPropertyValue('--dsw-alias-bg-base'))
        if (lum !== undefined) return lum < 0.5
      } catch { /* 继续退化 */ }
      try { return window.matchMedia('(prefers-color-scheme: dark)').matches } catch { return false }
    }

    /** localStorage 读取一律防御解析；写入静默失败（契约 §7.3）。 */
    const lsRead = (key, fallback) => {
      try {
        const raw = localStorage.getItem(key)
        if (raw === null || raw === undefined) return fallback
        const parsed = JSON.parse(raw)
        return parsed === null ? fallback : parsed
      } catch { return fallback }
    }
    const lsWrite = (key, value) => {
      try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* 静默失败，不打断渲染 */ }
    }
    /** 折叠状态：缺省/非法 JSON = 全部展开；只保留已知模块 id 的 true 值。 */
    const readCollapsed = () => {
      const raw = lsRead(LS_COLLAPSED, null)
      const out = {}
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const id of MODULE_IDS) if (raw[id] === true) out[id] = true
      }
      return out
    }
    /** 第三十二轮：charts + dimensions 合并成 details，旧顺序里的这两个 id
     *  一律折算成 details（保留用户原来的相对位置，不会被甩到最后）。 */
    const LEGACY_MODULE_IDS = { charts: 'details', dimensions: 'details' }
    /** 模块顺序：缺省/非法 = 默认顺序；未知 id 丢弃、重复去重、缺失按缺省补齐（契约 §3.2）。 */
    const readOrder = () => {
      const raw = lsRead(LS_ORDER, null)
      const source = Array.isArray(raw)
        ? raw.map((id) => LEGACY_MODULE_IDS[id] ?? id).filter((id) => MODULE_IDS.includes(id))
        : []
      const dedup = [...new Set(source)]
      return [...dedup, ...MODULE_IDS.filter((id) => !dedup.includes(id))]
    }
    /** 模块显隐（第十轮）：与「折叠」正交——隐藏的模块整块不渲染，不是收起来。
     *  缺省/非法 = 全部可见；未知 id 丢弃，避免旧键把新模块误判为隐藏。 */
    const readHiddenModules = () => {
      const raw = lsRead(LS_HIDDEN_MODULES, null)
      return Array.isArray(raw) ? [...new Set(raw.filter((id) => MODULE_IDS.includes(id)))] : []
    }
    /** 每次追加的条数：缺省/非法回落 10，夹在 1..RECENT_STEP_MAX。 */
    const readRecentStep = () => {
      const raw = lsRead(LS_RECENT_STEP, null)
      const n = Number.parseInt(String(raw ?? ''), 10)
      if (!Number.isSafeInteger(n) || n <= 0) return RECENT_STEP_DEFAULT
      return Math.min(n, RECENT_STEP_MAX)
    }
    /** 热力图维度：缺省/非法回落日视图。 */
    const readHeatGrain = () => {
      const raw = lsRead(LS_HEAT_GRAIN, null)
      return raw === 'week' ? 'week' : 'day'
    }
    // ----- 功能 6：时间维度换算（本地日历口径，契约 §6.2） -----
    // 时区口径显式声明（契约 §0）：以下换算一律用浏览器本地时区，与快照 snap.timezone
    // （服务端本地时区）一致——DSH 面板与 Host 同机运行。若未来支持远程面板，
    // 须改为按 snap.timezone 经 Intl.DateTimeFormat 求 UTC 偏移后代入换算。
    const startOfDay = (epoch) => { const d = new Date(epoch); d.setHours(0, 0, 0, 0); return d.getTime() }
    const addDays = (epoch, n) => { const d = new Date(epoch); d.setDate(d.getDate() + n); return d.getTime() }
    /** 快捷维度 → {from, to}（epoch ms，半开区间 [from, to)）；all 返回 null。
     *  第四轮只剩 全部/当日/昨天/本周/当月；近三天/近三月/半年/一年 已移除。 */
    const rangeForPreset = (preset, now) => {
      const sod = startOfDay(now)
      switch (preset) {
        case 'today': return { from: sod, to: addDays(sod, 1) }
        case 'yesterday': return { from: addDays(sod, -1), to: sod }
        case 'thisweek': {
          const monday = addDays(sod, -((new Date(sod).getDay() + 6) % 7))
          return { from: monday, to: addDays(monday, 7) }
        }
        case 'thismonth': {
          const d = new Date(sod)
          return {
            from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(),
            to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(),
          }
        }
        default: return null
      }
    }
    /** 自定义区间只到「日」（第四轮）：type=date 的 YYYY-MM-DD → 本地当日 0 时；
     *  非法/空值返回 NaN。显式拼 T00:00:00 走本地解析，避免 new Date('YYYY-MM-DD')
     *  按 UTC 解析在西半球时区落成前一天。 */
    const dayStartOfInput = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
      return startOfDay(new Date(value + 'T00:00:00').getTime())
    }
    /** 时间维度选中项持久化：仅存 preset 枚举；custom 不持久化起止（契约 §7.3）。 */
    const readTimePreset = () => {
      const raw = lsRead(LS_TIME_RANGE, null)
      const preset = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && typeof raw.preset === 'string'
        ? raw.preset : 'all'
      return TIME_PRESETS.some((entry) => entry.id === preset) ? preset : 'all'
    }
    // ----- 第六轮：热力图独立范围（与顶部时间筛选正交） -----
    /** 热力图范围持久化：preset 白名单 + custom 起止日期（YYYY-MM-DD）；缺省/非法
     *  一律回退「最近三个月」，日期非法回退空串（等于不限）。 */
    const readHeatRange = () => {
      const raw = lsRead(LS_HEAT_RANGE, null)
      const source = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
      const preset = typeof source.preset === 'string' && HEAT_RANGE_IDS.includes(source.preset)
        ? source.preset : HEAT_DEFAULT_PRESET
      const dayOf = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : '')
      return { preset, from: dayOf(source.from), to: dayOf(source.to) }
    }
    /** 热力图独立窗口换算（本地日历口径，半开 [from, to)）：
     *  month = 当月 1 日 0 时 ~ min(下月 1 日, 明日) 0 时（不铺未来日）；
     *  quarter / half = 今天 0 时按日历月回退 3 / 6 个月（日钳制到目标月最后一天，
     *  避免 5/31 - 3 月溢出成 3/3 而让窗口短 2-3 天）~ 明日 0 时；
     *  custom = 起日 00:00 ~ 止日次日 00:00；from ≥ to 视为非法（error，调用方回退
     *  默认档并提示）；起止都空 → null（由 heatWindowResolved 回退默认档）。 */
    const heatWindowFor = (preset, fromInput, toInput, now) => {
      const sod = startOfDay(finiteOr(now) ?? Date.now())
      const tomorrow = addDays(sod, 1)
      const monthStart = (offset) => {
        const d = new Date(sod)
        return new Date(d.getFullYear(), d.getMonth() + offset, 1).getTime()
      }
      /** 按日历月回退并把「日」钳制到目标月最后一天：目标月没有该日时取月末
       *  （5/31 回退 3 个月 → 2/28，闰年 → 2/29），窗口跨度不再被日历溢出吃掉。 */
      const monthsAgo = (count) => {
        const d = new Date(sod)
        const year = d.getFullYear()
        const month = d.getMonth() - count
        // 「下个月第 0 天」= 目标月最后一天；日历溢出由 Date 规范化自动回卷。
        const lastDay = new Date(year, month + 1, 0).getDate()
        return new Date(year, month, Math.min(d.getDate(), lastDay)).getTime()
      }
      if (preset === 'month') return { range: { from: monthStart(0), to: Math.min(monthStart(1), tomorrow) }, error: false }
      if (preset === 'quarter') return { range: { from: monthsAgo(3), to: tomorrow }, error: false }
      if (preset === 'half') return { range: { from: monthsAgo(6), to: tomorrow }, error: false }
      const from = dayStartOfInput(fromInput)
      const toDay = dayStartOfInput(toInput)
      if (Number.isNaN(from) && Number.isNaN(toDay)) return { range: null, error: false }
      const to = Number.isNaN(toDay) ? tomorrow : addDays(toDay, 1)
      if (Number.isNaN(from)) return { range: { to }, error: false }
      if (from >= to) return { range: null, error: true }
      return { range: { from, to }, error: false }
    }
    /**
     * 生效窗口（第六轮打磨）：自定义清空或起止非法时回退默认档「最近三个月」，
     * 不再退回「跟随顶部筛选」的空窗口——保证控件显示的档位与请求里的 hfrom/hto
     * 始终自洽。返回 { range, error, fallback, preset }：fallback=true 时 preset 为
     * 默认档、error 保留原判据（非法时仍提示），range 一定是可用窗口。
     */
    const heatWindowResolved = (preset, fromInput, toInput, now) => {
      const raw = heatWindowFor(preset, fromInput, toInput, now)
      if (raw.range !== null && raw.range !== undefined) {
        return { range: raw.range, error: raw.error, fallback: false, preset }
      }
      const fallback = heatWindowFor(HEAT_DEFAULT_PRESET, '', '', now)
      return { range: fallback.range, error: raw.error, fallback: true, preset: HEAT_DEFAULT_PRESET }
    }

    /** 当前会话 id（第五轮修复）：DSH Web 的地址不参与会话路由，会话选择由
     *  @deepseek-ai/dsh-client-ui-workspace 的 UiWorkspaceService 持有（其 selection
     *  快照持久化在 localStorage 的 dsh.sessions.current）；优先读服务快照，服务未
     *  挂载时读同一持久化快照。不再从 window.location 猜测。 */
    const CURRENT_SESSION_KEY = 'dsh.sessions.current'
    const currentSessionIdOf = (workspace) => {
      try {
        const selection = workspace !== null && workspace !== undefined ? workspace.selection : undefined
        const snapshot = selection !== null && typeof selection === 'object' && typeof selection.getSnapshot === 'function'
          ? selection.getSnapshot() : undefined
        if (snapshot !== null && typeof snapshot === 'object'
          && typeof snapshot.sessionId === 'string' && snapshot.sessionId !== '') return snapshot.sessionId
      } catch { /* 服务快照不可读时退持久化快照 */ }
      try {
        const raw = window.localStorage.getItem(CURRENT_SESSION_KEY)
        if (raw === null) return undefined
        const parsed = JSON.parse(raw)
        if (typeof parsed === 'string' && parsed !== '') return parsed
        if (parsed !== null && typeof parsed === 'object'
          && typeof parsed.sessionId === 'string' && parsed.sessionId !== '') return parsed.sessionId
      } catch { /* 持久化快照不可读：当前会话未知 */ }
      return undefined
    }
    /** 服务端把无法推断的供应商标为「其他」；英文界面用 providerOther 渲染。 */
    const OTHER_PROVIDER_LABEL = '其他'
    const providerLabelOf = (t, label) => (label === OTHER_PROVIDER_LABEL ? t('providerOther') : label)

    const CSS = `
      .uq-page { padding: 20px 24px 40px; color: var(--dsw-alias-label-primary); font: inherit; overflow-y: auto; height: 100%; box-sizing: border-box; }
      .uq-inner { max-width: 1080px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
      .uq-head { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; }
      .uq-title { font-size: 18px; font-weight: 600; margin: 0; }
      .uq-dim { color: var(--dsw-alias-label-secondary); font-size: 12px; }
      .uq-warn { color: var(--dsw-alias-state-warn-primary); font-size: 12px; }
      .uq-cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
      .uq-card { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 12px 14px; min-width: 0; }
      .uq-card-label { font-size: 12px; color: var(--dsw-alias-label-secondary); margin-bottom: 6px; }
      .uq-card-value { font-size: 20px; font-weight: 600; font-variant-numeric: tabular-nums; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .uq-card-sub { font-size: 11px; color: var(--dsw-alias-label-secondary); margin-top: 6px; font-variant-numeric: tabular-nums; }
      .uq-section { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; padding: 14px 16px; }
      .uq-section-title { font-size: 14px; font-weight: 600; margin: 0 0 8px; }
      .uq-note { font-size: 12px; color: var(--dsw-alias-label-secondary); line-height: 1.6; margin: 4px 0; }
      /* 第五轮：时间列降级（Host 未提供区间时间）时的表头 † 标注与表格下方说明行。 */
      .uq-time-mark { color: var(--dsw-alias-state-warn-primary); font-weight: 600; }
      .uq-time-fallback { margin: 6px 0 0; }
      .uq-quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-top: 10px; }
      .uq-provider { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); }
      .uq-provider-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
      .uq-provider-name { font-weight: 600; font-size: 13px; }
      /* 卡片内联配置（第九轮）：配置就地展开在卡片里，不再有页尾设置区。
         卡片只有 300px 起，共享的 .uq-field 四列栅格在这里挤爆，改为纵向堆叠。 */
      .uq-editor { border-top: 1px solid var(--dsw-alias-border-l1); margin-top: 6px; padding-top: 8px; }
      .uq-editor .uq-field { grid-template-columns: 1fr; gap: 4px; }
      .uq-editor-window { margin: 2px 0 8px; }
      .uq-editor-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 8px; }
      .uq-add-tile { border-style: dashed; }
      .uq-popover { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); padding: 10px 12px; margin: 8px 0 0; }
      .uq-tag { display: inline-block; font-size: 10px; line-height: 1; padding: 3px 6px; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .uq-tag-api { color: var(--dsw-alias-state-success-primary); border-color: var(--dsw-alias-state-success-primary); }
      .uq-tag-manual { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .uq-tag-warn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }
      .uq-window { border-top: 1px solid var(--dsw-alias-border-l1); padding: 8px 0; }
      .uq-window:first-of-type { border-top: none; }
      .uq-window-head { display: flex; align-items: baseline; gap: 8px; margin-bottom: 4px; }
      .uq-window-name { font-size: 12px; font-weight: 600; }
      .uq-kv { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 1.7; font-variant-numeric: tabular-nums; }
      .uq-kv > span:first-child { color: var(--dsw-alias-label-secondary); flex-shrink: 0; }
      .uq-kv > span:last-child { text-align: right; overflow-wrap: anywhere; }
      .uq-bar { height: 6px; border-radius: 3px; background: var(--dsw-alias-border-l1); overflow: hidden; margin: 6px 0; }
      .uq-bar > i { display: block; height: 100%; border-radius: 3px; transition: width .4s ease; }
      .uq-count { font-variant-numeric: tabular-nums; font-weight: 600; }
      .uq-error-text { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
      .uq-tabs { display: flex; gap: 4px; flex-wrap: wrap; margin-bottom: 10px; }
      .uq-tab { border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; padding: 5px 12px; border-radius: 6px; cursor: pointer; }
      .uq-tab:hover { background: var(--dsw-alias-bg-layer-2); }
      .uq-tab-active { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 16%, transparent); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); font-weight: 600; }
      .uq-tab-active:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent); }
      .uq-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
      /* 第七轮：主表与会话树表列宽固定——table-layout:fixed + <colgroup> 像素列宽，
         展开/收起子行、内容长短变化都不再改列宽（旧实现按内容自适应会跳）；超宽由
         .uq-table-wrap 横向滚动兜底，单元格按列宽裁切。 */
      .uq-table-fixed { table-layout: fixed; }
      .uq-table-fixed th, .uq-table-fixed td { overflow: hidden; text-overflow: ellipsis; }
      .uq-table-fixed .uq-row-label-text { max-width: 180px; }
      /* 第四轮：按对话/会话树各加两列时间，列多时表格自身横向滚动，不撑破模块。 */
      .uq-table-wrap { overflow-x: auto; }
      .uq-table th { text-align: right; color: var(--dsw-alias-label-secondary); font-weight: 500; padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); cursor: pointer; user-select: none; white-space: nowrap; }
      .uq-table th:first-child, .uq-table td:first-child { text-align: left; }
      .uq-table th:hover { color: var(--dsw-alias-label-primary); }
      /* 第十二轮：单元格统一垂直居中。默认 vertical-align 是 baseline，行高被名称列里
         24px 高的「跳转」按钮撑高后，数字列的文本会贴着行顶、名称居中，看起来整体错位。 */
      .uq-table td { padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); text-align: right; white-space: nowrap; vertical-align: middle; }
      .uq-table tbody tr.uq-row:hover { background: var(--dsw-alias-bg-layer-2); cursor: pointer; }
      /* 第五轮：名称单元格内嵌「跳转」控件（第七轮文案由「打开」改为「跳转」），
         标签文字单独承担省略号，避免按钮被裁掉。
         第十二轮：展开箭头 / 名称 / 跳转按钮改由一层 flex 行承载并**统一垂直居中**——
         原来是三个行内盒各自设 vertical-align（箭头 baseline、文字 bottom、按钮 middle），
         导致文字比箭头和按钮「陷下去一截」，两张表的按钮落点也不一致。 */
      .uq-row-label { max-width: 340px; }
      /* 名称列分两组：left = 箭头 + 名称（吃掉剩余宽度，承载缩进），right = 跳转按钮。
         这样按钮永远贴在该列右缘，名字长短、会话树层级深浅都不改变它的横向位置。 */
      .uq-row-label-inner { display: flex; align-items: center; gap: 6px; min-width: 0; line-height: 1.4; }
      .uq-row-label-lead { display: flex; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0; }
      .uq-row-label-text { display: block; flex: 0 1 auto; min-width: 0; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      /* RB5-F7：会话跳转按钮按触控目标放大（≥24px 高、≥44px 宽）并给 hover/focus 反馈；
         仍为原生 button，点击 stopPropagation 不会误触发行展开。 */
      .uq-open-btn { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; flex: 0 0 auto; min-width: 44px; min-height: 24px; padding: 3px 9px; border-radius: 4px; font-size: 11px; line-height: 1.4; touch-action: manipulation; }
      .uq-open-btn:hover { background: var(--dsw-alias-bg-layer-2); text-decoration: underline; }
      .uq-open-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .uq-open-btn[aria-disabled="true"] { color: var(--dsw-alias-label-secondary); cursor: default; text-decoration: none; background: none; }
      /* 第五轮子行：不再是嵌套表格，改为与表头同结构的 <tr class="uq-sub-row">，
         每列一个 <td>，模型名缩进 + 展开图标占位，逐列与表头对齐。 */
      .uq-sub-row > td { background: var(--dsw-alias-bg-layer-2); font-size: 11px; }
      .uq-sub-row > td.uq-sub-label { padding-left: 28px; }
      /* 第十八轮：展开箭头改成内联 SVG 折角（原 ▸/▾ 文本字形粗细与基线不稳），
         尺寸盒固定 14×14，展开时旋转 90° 并带过渡；叶子节点用同尺寸小圆点占位。 */
      .uq-expand { display: inline-flex; flex: 0 0 auto; align-items: center; justify-content: center; width: 14px; height: 14px; color: var(--dsw-alias-label-secondary); }
      .uq-chevron { transition: transform 0.15s ease; transform-origin: 50% 50%; }
      .uq-chevron-open { transform: rotate(90deg); }
      .uq-row:hover .uq-expand { color: var(--dsw-alias-label-primary); }
      .uq-expand-dot { width: 3px; height: 3px; border-radius: 50%; background: currentColor; opacity: 0.5; }
      .uq-scale-hint { font-size: 11px; margin: 2px 0 12px; }
      .uq-recent-bar { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-bottom: 8px; }
      /* 第十四轮：聚合维度分页条（每页 10 条）。 */
      .uq-pager { display: flex; align-items: center; gap: 10px; margin-top: 8px; font-size: 11px; }
      .uq-pager .uq-link-btn:disabled { opacity: 0.5; cursor: default; }
      /* 表头问号 + 点击弹出的口径说明浮层（宿主 position:relative，浮层绝对定位不挤动分页条）。 */
      .uq-table-host { position: relative; }
      .uq-hint-btn { margin-left: 4px; padding: 0; width: 14px; height: 14px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l2); border-radius: 50%; background: none; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 9px; line-height: 12px; text-align: center; cursor: pointer; vertical-align: middle; }
      .uq-hint-btn:hover, .uq-hint-btn.uq-hint-on { color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
      .uq-col-hint { position: absolute; z-index: 30; top: 26px; left: 0; max-width: 460px; padding: 8px 10px; border-radius: 6px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); box-shadow: 0 6px 18px rgba(0, 0, 0, 0.18); font-size: 11px; line-height: 1.6; color: var(--dsw-alias-label-primary); text-align: left; }
      .uq-col-hint-text { display: block; }
      .uq-col-hint-close { margin-top: 6px; font-size: 11px; }
      /* 末页补的占位行：只占高度，不画分隔线、不响应 hover/点击。 */
      .uq-row-filler > td { border-bottom-color: transparent; }
      .uq-filler-btn { visibility: hidden; }
      /* 第十三轮：底部的「再展示 N 条」与自定义步长输入框。 */
      .uq-recent-more { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
      .uq-recent-step { width: 68px; padding: 2px 6px; font: inherit; font-size: 12px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
      .uq-recent-bar .uq-tab { padding: 3px 9px; }
      .uq-field { display: grid; grid-template-columns: 150px 1fr 1fr 130px; gap: 8px; align-items: center; margin: 6px 0; font-size: 12px; }
      .uq-input { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px; width: 100%; box-sizing: border-box; }
      .uq-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
      .uq-textarea { width: 100%; min-height: 90px; box-sizing: border-box; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 8px; font: inherit; font-size: 12px; font-family: inherit; }
      .uq-btn { border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; padding: 6px 14px; border-radius: 6px; cursor: pointer; }
      .uq-btn:hover { border-color: var(--dsw-alias-brand-primary); }
      /* 主色面在浅色主题是近黑（bluish-1000）、深色主题是近白（bluish-50），
         压在上面的文字必须跟着反转：label-primary-foreground 正是这对配对色。
         硬编码 #fff 在深色主题下会变成白底白字。 */
      .uq-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary-foreground); }
      .uq-danger-link { color: var(--dsw-alias-state-error-primary); }
      .uq-hidden-row { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-top: 8px; }
      /* 第十一轮：手动刷新按钮（面板不再自动轮询），忙态禁用并降低不透明度。 */
      .uq-refresh-btn { padding: 3px 10px; font-size: 12px; }
      .uq-refresh-btn:disabled { opacity: 0.55; cursor: default; }
      .uq-link-btn { border: none; background: none; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 12px; cursor: pointer; padding: 0; }
      .uq-foot { font-size: 11px; color: var(--dsw-alias-label-secondary); line-height: 1.7; }
      .uq-muted { color: var(--dsw-alias-label-secondary); }
      .uq-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .uq-module-head { display: flex; align-items: center; gap: 8px; cursor: pointer; user-select: none; margin-bottom: 8px; border-radius: 6px; }
      .uq-module-head:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
      .uq-module-head .uq-section-title { margin: 0; flex: 1; }
      .uq-drag-handle { cursor: grab; color: var(--dsw-alias-label-secondary); padding: 2px 4px; border-radius: 4px; font-size: 13px; line-height: 1; }
      .uq-drag-handle:hover, .uq-drag-handle:focus-visible { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); outline: none; }
      .uq-drag-handle:active { cursor: grabbing; }
      /* 第二十五轮：按钮里现在装的是 SVG 折角，用 flex 居中（原先是文本字形靠 line-height 撑）。 */
      .uq-collapse-btn { display: inline-flex; align-items: center; justify-content: center; border: none; background: none; color: var(--dsw-alias-label-secondary); font: inherit; cursor: pointer; padding: 2px 6px; border-radius: 4px; font-size: 13px; line-height: 1; }
      .uq-collapse-btn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
      .uq-hide-btn { font-size: 11px; }
      .uq-hide-btn:hover { color: var(--dsw-alias-state-error-primary); }
      .uq-module-dragging { opacity: 0.45; }
      .uq-timebar { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
      .uq-timebar > .uq-tab { padding: 4px 10px; }
      /* 第二十七轮：会话 / 供应商 / 模型三维筛选条（在时间筛选条下方）。
         第三十轮：原生 select 换成自绘浮层——浮层与筛选框**同为 168px**，
         超长项由省略号截断、title 悬浮给全名（原生 select 的浮层宽度改不动）。 */
      .uq-filterbar { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; margin-top: 8px; }
      .uq-filter { display: inline-flex; align-items: center; gap: 4px; }
      .uq-filter-label { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .uq-filter-control { position: relative; display: inline-flex; }
      .uq-filter-select { width: 168px; display: inline-flex; align-items: center; justify-content: space-between; gap: 6px; cursor: pointer; text-align: left; }
      .uq-filter-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .uq-filter-caret { flex: 0 0 auto; color: var(--dsw-alias-label-secondary); font-size: 10px; }
      .uq-filter-backdrop { position: fixed; inset: 0; z-index: 20; }
      .uq-filter-menu { position: absolute; top: calc(100% + 4px); left: 0; width: 168px; max-height: 260px; overflow-y: auto; z-index: 21;
        padding: 4px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
        box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18); }
      .uq-filter-option { display: block; width: 100%; padding: 4px 8px; border: none; border-radius: 4px; background: none;
        color: inherit; font: inherit; text-align: left; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .uq-filter-option:hover { background: var(--dsw-alias-bg-layer-2); }
      .uq-filter-option-active { font-weight: 600; color: var(--dsw-alias-label-primary); }
      /* 第三十五轮：卡片配置里的「额度接口」小节（探测 + 字段映射）。 */
      .uq-editor-rule { margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--dsw-alias-border-l1); }
      .uq-rule-urls { width: 100%; font-family: inherit; resize: vertical; }
      .uq-probe-list { display: flex; flex-direction: column; gap: 4px; margin: 6px 0; }
      .uq-probe { border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; padding: 4px 6px; }
      .uq-probe-url { overflow-wrap: anywhere; }
      .uq-probe-ok { color: var(--dsw-alias-state-success-primary); }
      .uq-probe-bad { color: var(--dsw-alias-state-error-primary); }
      .uq-probe-body { margin: 4px 0 0; max-height: 160px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 10px; color: var(--dsw-alias-label-secondary); }
      /* 第三十二轮：合并后的「用量明细」内部三个分区（列表 / 图表 / 热力图）。 */
      .uq-details-section + .uq-details-section { margin-top: 18px; }
      /* 第十轮：自定义起止输入框跟在按钮右侧，不再另起一行（窄屏仍由父级 flex-wrap 自然换行）。 */
      .uq-time-custom { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
      .uq-time-custom .uq-input { width: auto; }
      .uq-time-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
      .uq-chart { width: 100%; height: auto; display: block; }
      /* 第七轮修复：定宽 SVG（热力图、日组加宽的柱状图）共用这套中性规则——原先加宽
         柱状图借用 .uq-heat-svg 类名，同一页面两个 svg 同类名、role 语义混淆，现改用
         独立的 .uq-chart-wide。overflow:visible 兜底短窗口月份标签不被根 svg 视口裁掉。 */
      .uq-chart-wide, .uq-heat-svg { display: block; max-width: none; overflow: visible; }
      .uq-chart-wide { width: auto; height: auto; }
      .uq-heat-grid-hint { margin: 2px 0 0; }
      .uq-axis { stroke: var(--dsw-alias-border-l2); stroke-width: 1; }
      .uq-grid { stroke: var(--dsw-alias-border-l1); stroke-width: 1; }
      .uq-axis-text { fill: var(--dsw-alias-label-secondary); font-size: 10px; }
      .uq-chart-legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 11px; margin: 2px 0 8px; }
      .uq-legend-item { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; border: none; background: none; color: var(--dsw-alias-label-secondary); font: inherit; padding: 0; max-width: 220px; }
      .uq-legend-item:hover { color: var(--dsw-alias-label-primary); }
      .uq-legend-off { opacity: 0.4; }
      .uq-legend-swatch { width: 8px; height: 8px; border-radius: 2px; flex-shrink: 0; }
      .uq-legend-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      /* t6：柱状图去掉指标勾选组后的常显系列标注（唯一系列 = Token 用量）。 */
      .uq-chart-caption { margin: 0 0 6px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
      .uq-seg { display: inline-flex; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; overflow: hidden; margin-bottom: 8px; }
      .uq-seg > button { border: none; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; padding: 4px 10px; cursor: pointer; }
      .uq-seg > button + button { border-left: 1px solid var(--dsw-alias-border-l1); }
      /* 第三十三轮：分段控件的选中态原来只有单类名 uq-seg-on（特异性 0,1,0），
         被 .uq-seg > button（0,1,1）的 background/color 覆盖，选中与未选中看起来一样。
         这里把选择器提到 .uq-seg > button.uq-seg-on，热力图 日/周 与饼图维度都能看出选中。 */
      .uq-seg > button.uq-seg-on { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); color: var(--dsw-alias-brand-primary); font-weight: 600; }
      .uq-subtotal > td { background: var(--dsw-alias-bg-layer-2); font-weight: 600; }
      /* 功能 7 分类色板：≥8 色、明暗两套；Page 探测主题 token 亮度后把 data-uq-theme
         写在 .uq-page 上，此处整组切换，图表一律 var(--uq-cat-N) 循环取色。 */
      .uq-page {
        /* 第十轮：分类色板按用户提供的参考图取色。四个锚点从图里实测（图例色块）：
           蓝 #4080f8、青 #40c8d8、淡紫 #a090f0、奶橙 #f8b878；另在同族色相里补
           薄荷 #4ed0b2、紫罗兰 #b67ee7、琥珀 #f2cd5f、珊瑚 #f27c5f 共 8 色。
           顺序按「环形相邻 ΔE 最大」排列（蓝→奶橙→淡紫→薄荷→紫罗兰→琥珀→青→珊瑚），
           保证饼扇区 / 堆叠柱里相邻两色差异最大；两套主题共用同一顺序，
           同一模型在明暗主题下索引一致。CIE76 最差配对 13.9（绿色盲模拟 3.9——
           橙系与青系在红绿色盲下必然接近，这是参考图配色本身的性质）。 */
        --uq-cat-0: #4281f5; --uq-cat-1: #f6b879; --uq-cat-2: #9f8ff0; --uq-cat-3: #4ed0b2;
        --uq-cat-4: #b67ee7; --uq-cat-5: #f2cd5f; --uq-cat-6: #3cc7dd; --uq-cat-7: #f27c5f;
        /* 热力图色阶（第十一轮：4 档 → 10 档）：单一蓝色相（HSL 212°），
           1..10 由浅到深；0 档（空日）不取色——fill:transparent + 1px 主题描边。
           由端点 #add3ff(L*≈83, 相对亮度 0.627) 到 #2a64a7(0.124) 等距插值，
           相对亮度严格单调递减，相邻档对比 1.13–1.19（看得出一级一级的层次）；
           最低档对白底 1.55:1，与上一轮一致（靠 1px 描边兜住边界）。 */
        --uq-heat-1: #add3ff; --uq-heat-2: #9ec7f5; --uq-heat-3: #90baeb; --uq-heat-4: #81aee2;
        --uq-heat-5: #73a2d8; --uq-heat-6: #6495ce; --uq-heat-7: #5689c4; --uq-heat-8: #477dbb;
        --uq-heat-9: #3970b1; --uq-heat-10: #2a64a7;
      }
      .uq-page[data-uq-theme='dark'] {
        /* 同一组色相、同一索引顺序，明度整体上移约 12 个点：深底上读作柔和粉彩，
           相对 #151517 的对比度 7.7–13.9。CIE76 最差配对 11.9（绿色盲 4.3）。 */
        --uq-cat-0: #7ca8f8; --uq-cat-1: #fad6b2; --uq-cat-2: #cdc5f7; --uq-cat-3: #7eddc7;
        --uq-cat-4: #d3b2f0; --uq-cat-5: #f7df97; --uq-cat-6: #70d6e6; --uq-cat-7: #f7aa97;
        /* 暗主题同色相（212°）反向亮度：1..10 由暗到亮；端点 #14365c(0.036) →
           #74aae7(0.382) 等距插值，相对亮度严格单调递增，相邻档对比 1.17–1.22；
           最低档对深底偏淡（1.5:1），由 1px 描边补足边界。 */
        --uq-heat-1: #14365c; --uq-heat-2: #1f436b; --uq-heat-3: #29507b; --uq-heat-4: #345d8a;
        --uq-heat-5: #3f6a9a; --uq-heat-6: #4976a9; --uq-heat-7: #5483b9; --uq-heat-8: #5f90c8;
        --uq-heat-9: #699dd8; --uq-heat-10: #74aae7;
      }
      /* 第五轮：柱状图按模型占比堆叠分色（图例可点显隐），原指标勾选组已移除。 */
      /* 热力图：横向滚动容器 + 定宽 SVG（不用 viewBox，保证方块 1:1 像素）。
         .uq-chart-scroll 复用同一滚动容器职责，服务日组加宽的柱状图（RB-f1）。
         定宽 SVG 的 display/max-width/overflow 规则已与 .uq-chart-wide 合并到上方共用。 */
      .uq-heat-wrap, .uq-chart-scroll { overflow-x: auto; padding-bottom: 4px; }
      /* 热力图区块头：左标题 + 右上角窗口截断小字（复用 .uq-note 的字号/次要色）。 */
      .uq-heat-head { display: flex; align-items: baseline; gap: 8px; margin: 14px 0 8px; }
      .uq-heat-head .uq-section-title { margin: 0; flex: 1; }
      .uq-heat-clamped { margin: 0; text-align: right; flex-shrink: 0; }
      /* 第七轮：旧 Host 忽略 hfrom/hto 时的覆盖不足/不识别提示（走 warn 色，不挤布局）。 */
      .uq-heat-stale { margin: 0 0 8px; color: var(--dsw-alias-state-warn-primary); }
      /* 第七轮：日格可点击（把顶部时间筛选切到该日）——指针手型 + 悬停高亮描边。
         第七轮修复（↔ RA2-F1）：键盘焦点用「描边 + 外发光」与 hover 区分，焦点格可见。 */
      .uq-heat-cell { cursor: pointer; }
      .uq-heat-cell:hover { stroke: var(--dsw-alias-brand-primary); stroke-width: 2; }
      .uq-heat-cell:focus-visible {
        stroke: var(--dsw-alias-brand-primary); stroke-width: 2; outline: none;
        filter: drop-shadow(0 0 3px var(--dsw-alias-brand-primary));
      }
      /* 第四轮热力图图例：无色 + 4 档色块（--uq-heat-1..4）+「少 → 多」方向说明；
         每档的 token 区间写在色块的 title/aria 上（阈值取自 heatCellsOf 的四分位），
         t6 起 5 个色块统一 1px 描边、同尺寸，并在图例下方加一行可见档位文字。 */
      /* 第十一轮：档位说明行移除后，原来由它承担的 8px 下间距并到这里，图例与网格不贴住。 */
      .uq-heat-legend { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 11px; color: var(--dsw-alias-label-secondary); margin: 0 0 8px; }
      .uq-heat-legend-item { display: inline-flex; align-items: center; gap: 4px; }
      .uq-heat-swatch { display: inline-block; width: 11px; height: 11px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1); border-radius: 2px; flex-shrink: 0; }
      .uq-heat-swatch-empty { background: transparent; }
      .uq-heat-legend-dir { letter-spacing: 1px; }
      /* 第六轮：热力图独立范围选择条（当月/最近三个月/最近半年/自定义），
         与顶部时间筛选并列但互不影响；自定义给两个 date 输入。 */
      .uq-heat-range { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin: 0 0 8px; min-width: 0; }
      .uq-heat-range-tabs { display: flex; gap: 4px; flex-wrap: wrap; min-width: 0; }
      .uq-heat-range-tabs .uq-tab { padding: 4px 10px; }
      .uq-heat-range-custom { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; width: 100%; min-width: 0; }
      .uq-heat-range-custom .uq-input { width: auto; }
      /* 打磨轮：极窄屏（≤360px）下档位/回退提示文字可换行、长 token 可在任意处断开，
         不撑破模块容器；提示独占一行，不把两个日期输入挤变形。 */
      .uq-heat-range-hint { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; word-break: break-word; white-space: normal; }
      /* 第六轮：图表浮层（结构化多行 tooltip）。宿主 position:relative，浮层绝对定位
         其上；pointer-events:none 不抢悬停；两列 grid 让「指标名 …… 数值」右对齐；
         底色/描边/文字全走主题 token，明暗两套自动跟随（暗主题另加阴影）。 */
      .uq-tip-host { position: relative; }
      /* 第二十轮：浮层改成**一张整体网格**（每行 display:contents 把两个 span 交给同一张 grid），
         这样所有行的「指标名 / 数值」共用同一列宽——原先是每行各成一张 grid，
         同一列在不同行宽度不同，数值的左边缘参差不齐。 */
      .uq-tip { position: absolute; z-index: 5; pointer-events: none; box-sizing: border-box; display: grid; grid-template-columns: minmax(0, max-content) auto; column-gap: 10px; align-items: baseline; min-width: 132px; max-width: 260px; overflow: hidden; padding: 6px 9px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 11px; line-height: 1.55; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.16); }
      .uq-page[data-uq-theme='dark'] .uq-tip { background: var(--dsw-alias-bg-layer-2); box-shadow: 0 2px 10px rgba(0, 0, 0, 0.55); }
      .uq-tip-title { grid-column: 1 / -1; font-weight: 600; margin-bottom: 3px; overflow-wrap: anywhere; }
      .uq-tip-row { display: contents; font-variant-numeric: tabular-nums; }
      .uq-tip-label { color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .uq-tip-value { justify-self: end; text-align: right; white-space: nowrap; }
      /* 第七轮修复（↔ RA-F1）：浮层里的千分位精确值片段。第二十轮改成**独占一行**——
    `

    // -----------------------------------------------------------------------
    // Small components
    // -----------------------------------------------------------------------

    /** Per-second countdown with its own timer: nothing else re-renders. */
    function Countdown({ target, emptyText, onExpire }) {
      const [now, setNow] = useState(() => Date.now())
      const expired = useRef(false)
      useEffect(() => {
        expired.current = false
        if (target === undefined || target === null) return undefined
        const timer = setInterval(() => {
          setNow(Date.now())
          // The reset just happened: nudge the parent refresh once (debounced
          // there) so the new window's numbers replace the stale ones without
          // waiting for the user to press refresh (DEF-8). This is a one-shot
          // event, not polling: the panel no longer refreshes on a timer.
          if (!expired.current && onExpire !== undefined && target - Date.now() <= 0) {
            expired.current = true
            onExpire()
          }
        }, 1000)
        return () => clearInterval(timer)
      }, [target, onExpire])
      if (target === undefined || target === null) return h('span', { className: 'uq-dim' }, emptyText)
      const left = target - now
      if (left <= 0) return h('span', { className: 'uq-count' }, '0:00:00:00')
      const days = Math.floor(left / 86400000)
      const hours = Math.floor((left % 86400000) / 3600000)
      const minutes = Math.floor((left % 3600000) / 60000)
      const seconds = Math.floor((left % 60000) / 1000)
      return h('span', { className: 'uq-count' }, `${days}:${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`)
    }

    /** 第七轮：卡片数值用 K/M 紧凑显示，title 保留千分位精确值（vw 窄屏不挤爆）。 */
    function KpiCard({ label, value, valueTitle, valueStyle, sub, subTitle }) {
      return h('div', { className: 'uq-card' },
        h('div', { className: 'uq-card-label' }, label),
        h('div', { className: 'uq-card-value', style: valueStyle, title: valueTitle }, value),
        sub !== undefined && h('div', { className: 'uq-card-sub', title: subTitle }, sub))
    }

    const WINDOW_LABEL_KEYS = { '5h': 'win5h', '7d': 'win7d', month: 'winMonth' }
    const KIND_TAG = { rolling: 'kindRolling', fixed: 'kindFixed', api: 'kindApi' }

    function QuotaWindow({ t, win, timezone, onExpire }) {
      const ratio = win.ratio
      const exhausted = win.exceeded === true || (ratio !== undefined && ratio >= 1)
      // 第十五轮：数据来自官方接口时，来源标 / 状态标悬浮显示该接口地址。
      const apiTitle = typeof win.apiUrl === 'string' && win.apiUrl !== '' ? t('apiUrlHint', { url: win.apiUrl }) : undefined
      /**
       * 第十九轮：窗口里的 token 一律用 K/M/B 紧凑显示，精确值挂到悬浮提示上
       * （原先是千分位全量数字，四位以上就把「已用 / 剩余」挤成两行）。
       * 第二十轮：提示里**一个数据一行**（`\n` 分段），不再用「·」堆成一行。
       * 第二十二轮：再加「按模型」的明细——用量、请求数、缓存率各一行一个模型。
       */
      const modelLines = () => {
        const list = Array.isArray(win.localModels) ? win.localModels : []
        if (list.length === 0) return [t('quotaTipEmptyModels')]
        // 太多的模型会让原生提示过长：只列前 8 个，其余给一行汇总。
        const head = list.slice(0, 8).map((entry) => t('quotaTipModelLine', {
          model: String(entry.model ?? ''),
          tokens: fmtTokensCompact(entry.tokens),
          requests: fmtExact(entry.requests),
          cache: pct(entry.cacheRate),
        }))
        if (list.length > 8) head.push(t('quotaTipMoreModels', { n: fmtExact(list.length - 8) }))
        return head
      }
      const tokenTitle = (value) => {
        const parts = []
        if (Number.isFinite(value)) parts.push(t('tokensExact', { n: fmtExact(value) }))
        if (Number.isFinite(win.localTokens)) parts.push(t('quotaTipTokens', { n: fmtTokensCompact(win.localTokens) }))
        if (Number.isFinite(win.localRequests)) parts.push(t('quotaTipRequests', { n: fmtExact(win.localRequests) }))
        // 第二十四轮：起始统计时间给到时:分（滚动窗口的起点经常落在某个小时里，
        // 只给日期看不出「这次窗口从几点开始算」）。
        if (Number.isFinite(win.localSince)) parts.push(t('subSince', { at: fmtDayMinute(win.localSince) }))
        parts.push(t('quotaTipByModel'))
        parts.push(...modelLines())
        return parts.join('\n')
      }
      // 第三十四轮：官方接口给了绝对上限时显示实际数量（Command Code 的「额度点」），
      // 只给比例的老供应商仍回落到「100%（官方 API）」。
      const limitText = win.limitSource === 'official-api'
        ? (Number.isFinite(win.limitTokens) ? t('limitOfficialNumber', { n: fmtTokensCompact(win.limitTokens) }) : t('limitOfficial'))
        : win.limitSource === 'manual' ? t('limitManual', { n: fmtTokensCompact(win.limitTokens) })
        : t('limitUnknown')
      const limitTag = win.limitSource === 'official-api' ? h('span', { className: 'uq-tag uq-tag-api', title: apiTitle }, t('srcOfficial'))
        : win.limitSource === 'manual' ? h('span', { className: 'uq-tag uq-tag-manual' }, t('srcManual'))
        : h('span', { className: 'uq-tag uq-tag-warn' }, t('srcUnknown'))
      const remainingText = win.remainingRatio !== undefined ? t('remainPercent', { p: pct(win.remainingRatio) })
        : win.remainingTokens !== undefined ? t('remainTokens', { n: fmtTokensCompact(win.remainingTokens) })
        : '—'
      const resetSourceText = win.resetSource === 'official-api' ? t('srcOfficial')
        : win.resetSource === 'manual' ? t('srcManual')
        : win.resetSource === 'local-rolling' ? t('srcLocalRolling')
        : win.resetSource === 'local-fixed' ? t('srcLocalFixed')
        : t('srcUnknown')
      return h('div', { className: 'uq-window' },
        h('div', { className: 'uq-window-head' },
          h('span', { className: 'uq-window-name' }, t(WINDOW_LABEL_KEYS[win.id])),
          h('span', { className: 'uq-tag', title: apiTitle }, t(KIND_TAG[win.windowKind] ?? 'unknown'))),
        h('div', { className: 'uq-kv' },
          h('span', null, t('used')),
          h('span', null,
            ratio !== undefined
              ? h('b', { style: { color: exhausted ? 'var(--dsw-alias-state-error-primary)' : undefined } }, pct(ratio) + (exhausted ? ` (${t('exhausted')})` : ''))
              : h('b', { title: tokenTitle(win.localTokens) }, fmtTokensCompact(win.localTokens), ' tok'),
            ' · ', h('span', {
              className: 'uq-dim',
              title: tokenTitle(win.localTokens),
            }, t('localTokens', { tokens: fmtTokensCompact(win.localTokens), requests: fmt(win.localRequests) })))),
        h('div', { className: 'uq-kv' },
          h('span', null, t('limit')),
          h('span', { title: tokenTitle(win.limitTokens) }, limitText, ' ', limitTag)),
        h('div', { className: 'uq-kv' },
          h('span', null, t('remaining')),
          h('span', { title: tokenTitle(win.remainingTokens) }, remainingText)),
        ratio !== undefined && h('div', { className: 'uq-bar', role: 'progressbar', 'aria-valuenow': Math.round(ratio * 100) },
          h('i', { style: { width: Math.min(100, Math.max(0, ratio * 100)) + '%', background: barColor(ratio) } })),
        h('div', { className: 'uq-kv' },
          h('span', null, t('resetIn')),
          h('span', null, h(Countdown, { target: win.resetAt, emptyText: win.resetSource === 'none' ? t('notStarted') : t('unknown'), onExpire }))),
        h('div', { className: 'uq-kv' },
          h('span', null, t('resetAt')),
          h('span', { title: apiTitle }, win.resetAt !== undefined ? `${fmtDateTime(win.resetAt)} (${timezone}) · ${resetSourceText}` : '—')))
    }

    /**
     * 第二十七轮：单个维度筛选下拉（会话 / 供应商 / 模型共用）。
     * 选项由 Host 按另外两维联动收窄后下发，「全部」永远排在最前。
     * 第三十轮：原生 `<select>` 的下拉浮层宽度由浏览器决定（选项长就被撑宽），
     * 改成自绘浮层——**浮层与筛选框同为 168px**，超长项省略号截断、悬浮给全名。
     */
    function FilterSelect({ t, label, value, onChange, options }) {
      const [open, setOpen] = useState(false)
      const list = Array.isArray(options) ? options : []
      // 当前值不在候选里时仍然补一条，避免控件显示空白/自动跳到第一项。
      const entries = value !== '' && !list.some((entry) => entry.value === value)
        ? [{ value, label: value }, ...list]
        : list
      const items = [{ value: '', label: t('filterAll') }, ...entries]
      const selected = items.find((entry) => entry.value === value)
      const selectedLabel = selected === undefined ? t('filterAll') : selected.label
      const pick = (next) => {
        setOpen(false)
        if (next !== value) onChange(next)
      }
      return h('div', { className: 'uq-filter' },
        h('span', { className: 'uq-filter-label' }, label),
        h('div', { className: 'uq-filter-control' },
          h('button', {
            className: 'uq-input uq-filter-select' + (open ? ' uq-filter-open' : ''),
            type: 'button',
            'aria-label': label,
            'aria-haspopup': 'listbox',
            'aria-expanded': open === true,
            // 收起时只显示截断后的名字，完整名字挂 title 悬浮可见。
            title: selectedLabel,
            onClick: () => setOpen((prev) => !prev),
            onKeyDown: (event) => { if (event.key === 'Escape') setOpen(false) },
          },
            h('span', { className: 'uq-filter-text' }, selectedLabel),
            h('span', { className: 'uq-filter-caret', 'aria-hidden': true }, '▾')),
          open && h('div', { className: 'uq-filter-backdrop', onClick: () => setOpen(false) }),
          open && h('div', { className: 'uq-filter-menu', role: 'listbox', 'aria-label': label },
            items.map((entry) => h('button', {
              key: entry.value === '' ? '\u0000all' : entry.value,
              type: 'button',
              role: 'option',
              'aria-selected': entry.value === value,
              className: 'uq-filter-option' + (entry.value === value ? ' uq-filter-option-active' : ''),
              title: entry.label,
              onClick: () => pick(entry.value),
              onKeyDown: (event) => { if (event.key === 'Escape') setOpen(false) },
            }, entry.label)))))
    }

    /**
     * 可折叠模块容器（功能 1）：标题行右侧渲染 ▾/▸，整行可点击
     * （Enter/Space 可达）；收起时内容 null 短路，重型子组件不渲染。
     * 折叠状态由父组件按模块 id 持久化到 localStorage。
     */
    function ModuleShell({ t, id, title, collapsed, onToggle, onHide, onHandleDragStart, onHandleDragEnd, onKeyMove, children }) {
      const toggle = () => onToggle(id)
      return h('section', { className: 'uq-section' },
        h('div', {
          className: 'uq-module-head',
          role: 'button',
          tabIndex: 0,
          'aria-expanded': !collapsed,
          onClick: toggle,
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              toggle()
            }
          },
        },
          h('span', {
            className: 'uq-drag-handle',
            role: 'button',
            tabIndex: 0,
            title: t('dragHandle'),
            draggable: true,
            onClick: (event) => event.stopPropagation(),
            onDragStart: (event) => onHandleDragStart(event, id),
            onDragEnd: onHandleDragEnd,
            onKeyDown: (event) => {
              if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
                event.preventDefault()
                event.stopPropagation()
                onKeyMove(id, event.key === 'ArrowUp' ? -1 : 1)
              } else if (event.key === 'Enter' || event.key === ' ') {
                event.stopPropagation()
              }
            },
          }, '⠿'),
          h('h2', { className: 'uq-section-title' }, title),
          h('button', {
            className: 'uq-collapse-btn',
            'aria-label': collapsed ? t('expandModule') : t('collapseModule'),
            'aria-expanded': !collapsed,
            onClick: (event) => { event.stopPropagation(); toggle() },
            onKeyDown: (event) => event.stopPropagation(),
            // 第二十五轮：与聚合维度列表里的展开箭头同一套 SVG 折角（原先是 ▾/▸ 文本字形）。
          }, h(ExpandArrow, { open: !collapsed })),
          // 显隐（第十轮）：整块不渲染，与「收起」不同；隐藏后可在页首的
          // 「已隐藏模块」一行恢复，所以不需要二次确认。
          h('button', {
            className: 'uq-collapse-btn uq-hide-btn',
            'aria-label': t('hideModule'),
            title: t('hideModule'),
            onClick: (event) => { event.stopPropagation(); onHide(id) },
            onKeyDown: (event) => { event.preventDefault(); event.stopPropagation(); onHide(id) },
          }, '✕')),
        !collapsed && children)
    }

    function QuotaPanel({ t, quota, cfg, onExpire, editingId, onToggleEditor, onSaveProvider, onAddProvider, onRemoveProvider, onRestoreProvider }) {
      if (quota === null || quota === undefined) return null
      const manualOf = (id) => cfg?.config?.providers?.[id]
      // 被隐藏的卡片不再出现在 quota.cards 里，只能靠配置反查——「恢复」入口必须留在这里，
      // 否则移除就是不可逆的（配置区已经搬进卡片，卡片没了就没有地方能勾回来）。
      const hiddenIds = Object.keys(cfg?.config?.providers ?? {})
        .filter((id) => cfg.config.providers[id]?.hidden === true)
        .sort()
      const cards = quota.cards.map((card) => h('div', { className: 'uq-provider', key: card.id },
        h('div', { className: 'uq-provider-head' },
          h('span', { className: 'uq-provider-name' }, card.displayName),
          card.official.status === 'ok' && !card.official.stale && h('span', {
            className: 'uq-tag uq-tag-api',
            // 第十五轮：官方数据时，卡片来源标悬浮显示接口地址。
            title: typeof card.official.url === 'string' && card.official.url !== ''
              ? t('apiUrlHint', { url: card.official.url }) : undefined,
          }, t('srcOfficial')),
          card.official.stale && h('span', { className: 'uq-tag uq-tag-warn' }, t('tagStale')),
          (card.official.status === 'none' || card.official.status === 'no-key') && h('span', { className: 'uq-tag' }, t('kindRolling') + ' / ' + t('kindFixed')),
          h('span', { style: { flex: 1 } }),
          h('button', {
            className: 'uq-link-btn',
            title: t('adjustCardHint'),
            'aria-expanded': editingId === card.id,
            onClick: () => onToggleEditor(card.id),
          }, editingId === card.id ? t('editorClose') : t('adjustCard')),
          h('button', {
            className: 'uq-link-btn uq-danger-link',
            title: t('removeCardHint'),
            onClick: () => onRemoveProvider(card.id),
          }, t('removeCard'))),
        editingId === card.id && h(ProviderEditor, {
          key: card.id,
          t,
          manual: manualOf(card.id),
          onSave: (entry) => onSaveProvider(card.id, entry),
          onClose: () => onToggleEditor(card.id),
        }),
        card.official.stale && h('p', { className: 'uq-warn' }, t('quotaStale', { time: fmtDateTime(card.official.fetchedAt ?? quota.officialFetchedAt ?? Date.now()), message: card.official.message ?? '' })),
        card.official.status === 'error' && h('p', { className: 'uq-error-text' }, t('officialError', { message: card.official.message ?? '' })),
        (card.official.status === 'none' || card.official.status === 'no-key') && h('p', { className: 'uq-note' }, t('quotaNoteLocal')),
        card.windows.length === 0 && h('p', { className: 'uq-note uq-muted' }, t('windowAllHidden')),
        card.windows.map((win) => h(QuotaWindow, { key: win.id, t, win, timezone: quota.timezone, onExpire }))))
      return h('div', null,
        h('p', { className: 'uq-note' }, t('quotaNoteOfficial')),
        quota.refreshing && h('p', { className: 'uq-note uq-muted' }, t('quotaRefreshing')),
        quota.cards.length === 0 && h('p', { className: 'uq-note' }, t('empty')),
        h('div', { className: 'uq-quota-grid' },
          cards,
          typeof onAddProvider === 'function' && h(AddProviderTile, { t, onAdd: onAddProvider })),
        hiddenIds.length > 0 && h('div', { className: 'uq-hidden-row' },
          h('span', { className: 'uq-note' }, t('hiddenCards')),
          hiddenIds.map((id) => h('button', {
            key: id,
            className: 'uq-link-btn',
            title: t('restoreCard'),
            onClick: () => onRestoreProvider(id),
          }, id + ' ↺'))))
    }

    /** 会话跳转控件（第五轮修复）：通过 DSH 客户端服务 uiWorkspace.openSession
     *  切换会话（会话路由不经过 URL）；服务不可用时 aria-disabled + 提示、不导航。
     *  当前会话由 uiWorkspace 的会话选择快照判定；点击阻止冒泡，不触发行展开。 */
    function OpenSessionButton({ t, targetId, sessionNav }) {
      if (typeof targetId !== 'string' || targetId === '') return null
      const isCurrent = sessionNav !== undefined && sessionNav.currentId === targetId
      const available = sessionNav !== undefined && sessionNav.available === true
      const title = isCurrent ? t('openSessionCurrent') : available ? t('openSessionHint') : t('openSessionUnavailable')
      return h('button', {
        type: 'button',
        className: 'uq-link-btn uq-open-btn',
        title,
        'aria-label': title + ': ' + targetId,
        'aria-disabled': (isCurrent || !available) ? 'true' : undefined,
        onClick: (event) => {
          event.stopPropagation()
          event.preventDefault()
          if (isCurrent || !available) return
          sessionNav.open(targetId)
        },
        onKeyDown: (event) => event.stopPropagation(),
      }, t('openSession'))
    }

    /** 第七轮：聚合表固定列宽（px）——table-layout: fixed + <colgroup> 逐列下发，
     *  展开/收起模型子行、内容长短变化都不再改列宽（旧实现按内容自适应会跳）；
     *  超宽时由 .uq-table-wrap 横向滚动，长文本由既有 ellipsis/title 兜底。
     *  第十八轮：名称列 280 → 240。内容区约 1046px，原 280 让「按对话」整表 1040px、
     *  会话树 1064px——会话树的「结束时间」被右侧裁掉一截。收窄名称列后两张表都在
     *  1000px 上下，留出约 45px 余量，同时两张表的列位置保持一致。 */
    const MAIN_COLUMNS = [
      { id: 'label', key: 'colName', acc: (row) => row.label, text: true, width: 240 },
      { id: 'requests', key: 'colRequests', acc: (row) => row.requests, width: 84 },
      { id: 'total', key: 'colTotal', acc: (row) => totalOf(row), width: 116, hint: 'colTotalHint' },
      { id: 'cacheRead', key: 'colCache', acc: (row) => row.cacheRead, width: 116 },
      { id: 'hitRate', key: 'colHitRate', acc: (row) => hitRateOf(row) ?? -1, width: 92 },
      { id: 'output', key: 'colOutput', acc: (row) => row.output, width: 92 },
    ]
    /** 第四轮：按对话表追加「开始/结束时间」两列（Host t1 的区间口径 firstTime/lastTime）；
     * 缺失时间排序按 -1 处理（升序时排最前），与命中率缺省 -1 的既有写法一致。
     * 第七轮：两列各 130px，加入主表 780px 后整表 1040px 恰好落在内容区宽度内。 */
    const TIME_COLUMNS = [
      { id: 'firstTime', key: 'colStartTime', acc: (row) => finiteOr(row.firstTime) ?? -1, width: 130 },
      { id: 'lastTime', key: 'colEndTime', acc: (row) => finiteOr(row.lastTime) ?? -1, width: 130 },
    ]
    /** 会话树表的列定义（列序与表头一致：名称/自身/合计/耗时/轮次/步骤/开始/结束）。
     *  `hint` 存在的列在表头带一个问号，点击弹出该列的口径说明（第十四轮）。
     *  第十八轮：整表原 1064px 超出内容区（结束时间被裁），名称列 280 → 240、
     *  自身 136 → 128、合计 156 → 148、耗时 96 → 92、轮次/步骤 68 → 64，
     *  合计 996px；时间列保持 130px 不动（`YYYY-MM-DD HH:mm` 刚好放得下）。 */
    const TREE_COLUMNS = [
      { id: 'label', key: 'colName', width: 240 },
      { id: 'self', key: 'treeColSelf', width: 128, hint: 'treeColSelfHint' },
      { id: 'total', key: 'treeColTotal', width: 148, hint: 'treeColTotalHint' },
      { id: 'duration', key: 'colDuration', width: 92, hint: 'durHint' },
      { id: 'turns', key: 'colTurns', width: 64 },
      { id: 'steps', key: 'colSteps', width: 64 },
      { id: 'firstTime', key: 'colStartTime', width: 130 },
      { id: 'lastTime', key: 'colEndTime', width: 130 },
    ]
    /** 表头问号：点击切换该列说明的展开状态；不会触发表头排序。 */
    function ColHintButton({ t, hintKey, open, onToggle }) {
      return h('button', {
        type: 'button',
        className: 'uq-hint-btn' + (open === true ? ' uq-hint-on' : ''),
        title: t('colHintToggle'),
        'aria-label': t('colHintToggle'),
        'aria-expanded': open === true,
        onClick: (event) => { event.stopPropagation(); onToggle(hintKey) },
        onKeyDown: (event) => event.stopPropagation(),
      }, '?')
    }
    /** 列说明浮层：覆盖在表格上方（宿主 position:relative），不挤动分页条。 */
    function ColHintPopover({ t, hintKey, onClose }) {
      if (hintKey === null) return null
      return h('div', { className: 'uq-col-hint', role: 'note' },
        h('span', { className: 'uq-col-hint-text' }, t(hintKey)),
        h('button', {
          type: 'button', className: 'uq-link-btn uq-col-hint-close',
          onClick: () => onClose(null),
        }, t('colHintClose')))
    }
    /**
     * 展开 / 收起箭头（第十八轮）：用内联 SVG 画的折角，展开时旋转 90°。
     * 原来的 ▸ / ▾ 是文本字形，不同字体下粗细、基线、留白都不一致，看起来「歪、脏」；
     * SVG 描边在任何 DPI 下都均匀，旋转还有 150ms 过渡。
     * 无子节点的行用同尺寸的小圆点占位（保持列对齐，同时暗示「这里没有下级」）。
     */
    function ExpandArrow({ open, leaf }) {
      if (leaf === true) {
        return h('span', { className: 'uq-expand uq-expand-leaf', 'aria-hidden': true },
          h('i', { className: 'uq-expand-dot', 'aria-hidden': true }))
      }
      return h('span', { className: 'uq-expand', 'aria-hidden': true },
        h('svg', {
          viewBox: '0 0 24 24', width: 12, height: 12, focusable: 'false',
          className: 'uq-chevron' + (open === true ? ' uq-chevron-open' : ''),
        }, h('path', {
          d: 'M9 5l7 7-7 7', fill: 'none', stroke: 'currentColor',
          strokeWidth: 3, strokeLinecap: 'round', strokeLinejoin: 'round',
        })))
    }

    /** 聚合维度列表的分页大小（第十四轮）：六个维度与会话树都是每页 10 条。 */
    const DIM_PAGE_SIZE = 10
    /**
     * 分页高度固定：某页渲染行数不足一页时补**占位行**把表格撑到满页高度，
     * 底部分页条就不会随页内行数上下跳（末页只剩 2 行时尤其明显）。
     * 占位行用同结构的空单元格撑行高（`\u00a0` 保证形成行盒；有「跳转」按钮的表
     * 连按钮的占位一起给，`visibility:hidden` 只占位不可见），所以行高自动跟真实行一致，
     * 不需要写死像素。展开子行使页内行数超过 10 行时自然不补。
     */
    const fillerRowsOf = ({ keyPrefix, columnCount, withButton, count }) => Array.from({ length: Math.max(0, count) }, (_, index) =>
      h('tr', { key: keyPrefix + index, className: 'uq-row-filler', 'aria-hidden': true },
        h('td', { className: 'uq-row-label' },
          // 与真实行完全同构（lead 分组 + 右侧按钮占位），否则行高会略有偏差。
          h('span', { className: 'uq-row-label-inner' },
            h('span', { className: 'uq-row-label-lead' },
              // 占位行只占尺寸盒，不画箭头（否则空行里会冒出一排折角）。
              h('span', { className: 'uq-expand', 'aria-hidden': true }),
              h('span', { className: 'uq-row-label-text' }, '\u00a0')),
            withButton && h('span', { className: 'uq-open-btn uq-filler-btn' }, '\u00a0'))),
        Array.from({ length: columnCount - 1 }, (_, cellIndex) => h('td', { key: cellIndex }, '\u00a0'))))
    /** 聚合表底部分页条：首页 / 上一页 / 页码 / 下一页 / 尾页。
     *  第十六轮：即使只有一页也照常显示（四个按钮全部禁用），保持模块高度与信息完整。 */
    function Pager({ t, page, pageCount, total, onPage }) {
      const atFirst = page <= 0
      const atLast = page >= pageCount - 1
      return h('div', { className: 'uq-pager' },
        h('button', {
          className: 'uq-link-btn', disabled: atFirst,
          onClick: () => onPage(0),
        }, t('pageFirst')),
        h('button', {
          className: 'uq-link-btn', disabled: atFirst,
          onClick: () => onPage(page - 1),
        }, t('pagePrev')),
        h('span', { className: 'uq-note' },
          t('pageInfo', { page: page + 1, total: pageCount }), ' · ', t('pageRows', { rows: fmt(total) })),
        h('button', {
          className: 'uq-link-btn', disabled: atLast,
          onClick: () => onPage(page + 1),
        }, t('pageNext')),
        h('button', {
          className: 'uq-link-btn', disabled: atLast,
          onClick: () => onPage(pageCount - 1),
        }, t('pageLast')))
    }
    /** 固定列宽的表格（主表/会话树）：列宽来自 <colgroup>，内容再长也不撑列。 */
    const fixedColgroup = (columns) => h('colgroup', null,
      columns.map((column) => h('col', { key: column.id, style: { width: column.width + 'px' } })))

    function DimTable({ t, dim, rows, sessionStats, sessionNav, sort, setSort, expanded, toggleExpand }) {
      const columns = dim === 'session' ? [...MAIN_COLUMNS, ...TIME_COLUMNS] : MAIN_COLUMNS
      /** 时间列降级（第五轮）：该表所有行都没有区间口径 firstTime/lastTime 时，说明
       *  Host 未提供区间时间，回退 sessions[].stats 的终身首末事件戳，并在表头加 †
       *  与表下说明行；Host 一旦提供区间时间自动切回区间口径且不显示说明行。 */
      const fallbackTimes = dim === 'session' && rows.length > 0
        && !rows.some((row) => Number.isFinite(row.firstTime) || Number.isFinite(row.lastTime))
      const spanOfRow = (row) => {
        if (!fallbackTimes) return { first: finiteOr(row.firstTime), last: finiteOr(row.lastTime) }
        const stats = sessionStats?.get(row.key)
        return { first: finiteOr(stats?.firstEventAt), last: finiteOr(stats?.lastEventAt) }
      }
      /** 排序必须与显示同源（第五轮修复 RB5-F2）：降级模式下时间列显示的是
       *  sessions[].stats，排序也走 spanOfRow，而不是恒为 -1 的 row.firstTime。 */
      const sortAccessorOf = (column) => {
        if (fallbackTimes && column.id === 'firstTime') return (row) => finiteOr(spanOfRow(row).first) ?? -1
        if (fallbackTimes && column.id === 'lastTime') return (row) => finiteOr(spanOfRow(row).last) ?? -1
        return column.acc
      }
      /**
       * 第十四轮分页：每页 DIM_PAGE_SIZE 条。切维度或换排序时回到第 1 页；
       * 行数变少（切区间）时把页码夹回最后一页，避免停在空白页。
       */
      const [page, setPage] = useState(0)
      useEffect(() => { setPage(0) }, [dim, sort.col, sort.dir])
      /** 第十四轮：表头问号弹出的「该列口径说明」；同一时刻只开一个。 */
      const [hintKey, setHintKey] = useState(null)
      const toggleHint = useCallback((key) => {
        setHintKey((prev) => (prev === key ? null : key))
      }, [])
      const sorted = useMemo(() => {
        // 时间列只在「按对话」存在：切换维度后旧排序键可能不在当前列里，此时按默认
        // 口径（总 Token 降序）排，而不是沿用上一个维度留下的方向。
        const column = columns.find((entry) => entry.id === sort.col)
        const dir = column === undefined ? -1 : sort.dir
        const active = column ?? columns[2]
        const acc = sortAccessorOf(active)
        return [...rows].sort((left, right) => {
          const a = acc(left)
          const b = acc(right)
          const order = typeof a === 'string' ? a.localeCompare(b) : a - b
          return dir * order
        })
      }, [rows, sort, dim, fallbackTimes, sessionStats])
      const pageCount = Math.max(1, Math.ceil(sorted.length / DIM_PAGE_SIZE))
      const current = Math.min(page, pageCount - 1)
      const pageRows = sorted.slice(current * DIM_PAGE_SIZE, current * DIM_PAGE_SIZE + DIM_PAGE_SIZE)
      const clickHeader = (id) => {
        // 第二十六轮：换列时一律从**倒序**开始（名称列也从 Z→A，不再先给升序）。
        setSort((prev) => prev.col === id ? { col: id, dir: -prev.dir } : { col: id, dir: -1 })
      }
      const headerCells = columns.map((column) => {
        const marked = fallbackTimes && (column.id === 'firstTime' || column.id === 'lastTime')
        return h('th', {
          key: column.id,
          onClick: () => clickHeader(column.id),
          'aria-sort': sort.col === column.id ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined,
        }, t(column.key),
          marked && h('span', { className: 'uq-time-mark', title: t('timeFallbackNote') }, t('timeFallbackMark')),
          sort.col === column.id ? (sort.dir === 1 ? ' ▲' : ' ▼') : '',
          // 第十四轮：带 hint 的列在表头挂问号，点击弹出该列口径说明。
          column.hint !== undefined && h(ColHintButton, {
            t, hintKey: column.hint, open: hintKey === column.hint, onToggle: toggleHint,
          }))
      })
      const bodyRows = []
      for (const row of pageRows) {
        const isOpen = expanded.has(row.key)
        const total = totalOf(row)
        const rate = hitRateOf(row)
        const span = spanOfRow(row)
        // 未知供应商在服务端标记为「其他」，英文界面按 providerOther 渲染（RB5-F5）。
        const label = dim === 'provider' ? providerLabelOf(t, row.label) : row.label
        bodyRows.push(h('tr', { key: row.key, className: 'uq-row', onClick: () => toggleExpand(row.key), 'aria-expanded': isOpen },
          h('td', { className: 'uq-row-label', title: label },
            h('span', { className: 'uq-row-label-inner' },
              h('span', { className: 'uq-row-label-lead' },
                h(ExpandArrow, { open: isOpen }),
                h('span', { className: 'uq-row-label-text' }, label)),
              dim === 'session' && h(OpenSessionButton, { t, targetId: row.key, sessionNav }))),
          h('td', null, fmt(row.requests)),
          h('td', { title: fmtExact(total) }, h('b', null, fmtTokensCompact(total))),
          h('td', { title: fmtExact(row.cacheRead) }, fmtTokensCompact(row.cacheRead)),
          h('td', { style: { color: rateColor(rate) } }, pct(rate)),
          h('td', { title: fmtExact(row.output) }, fmtTokensCompact(row.output)),
          dim === 'session' && h('td', null, fmtDayMinute(span.first)),
          dim === 'session' && h('td', null, fmtDayMinute(span.last))))
        if (isOpen) {
          // 第五轮：子行与主表同一 table/tbody，每列一个 <td>，与表头逐列对齐；
          // 模型名缩进 + 展开图标占位，占比并入总 Token 单元格（第七轮起 token 用
          // K/M 紧凑显示，如「1.2K · 35%」，title 里保留千分位精确值）。
          const models = Array.isArray(row.models) ? row.models : []
          for (const model of models) {
            const modelTotal = totalOf(model)
            const modelRate = hitRateOf(model)
            const share = total > 0 ? modelTotal / total : undefined
            bodyRows.push(h('tr', { key: row.key + ':' + model.key, className: 'uq-sub-row' },
              h('td', { className: 'uq-row-label uq-sub-label', title: model.label },
                h('span', { className: 'uq-row-label-inner' },
                  h('span', { className: 'uq-row-label-lead' },
                    h(ExpandArrow, { leaf: true }),
                    h('span', { className: 'uq-row-label-text' }, model.label)))),
              h('td', null, fmt(model.requests)),
              // 第十四轮：占比不再画在行内（会与父行数字挤在一起），只留在悬浮提示里。
              h('td', { title: fmtExact(modelTotal) + (share === undefined ? '' : ' · ' + t('colShare') + ': ' + pct(share)) },
                h('b', null, fmtTokensCompact(modelTotal))),
              h('td', { title: fmtExact(model.cacheRead) }, fmtTokensCompact(model.cacheRead)),
              h('td', { style: { color: rateColor(modelRate) } }, pct(modelRate)),
              h('td', { title: fmtExact(model.output) }, fmtTokensCompact(model.output)),
              dim === 'session' && h('td', null, fmtDayMinute(finiteOr(model.firstTime))),
              dim === 'session' && h('td', null, fmtDayMinute(finiteOr(model.lastTime)))))
          }
        }
      }
      return h('div', { className: 'uq-table-host' },
        h(ColHintPopover, { t, hintKey, onClose: setHintKey }),
        h('div', { className: 'uq-table-wrap' },
          h('table', { className: 'uq-table uq-table-fixed' },
            fixedColgroup(columns),
            h('thead', null, h('tr', null, headerCells)),
            h('tbody', null,
              bodyRows,
              // 不足一页时补占位行，让分页条停在固定高度（见 fillerRowsOf）。
              fillerRowsOf({
                keyPrefix: 'filler:',
                columnCount: columns.length,
                withButton: dim === 'session',
                // 第十六轮：不足一页也补满——单页数据同样保持一页高度。
                count: DIM_PAGE_SIZE - bodyRows.length,
              })))),
        h(Pager, { t, page: current, pageCount, total: sorted.length, onPage: setPage }),
        fallbackTimes && h('p', { className: 'uq-note uq-time-fallback' }, t('timeFallbackNote')))
    }

    /**
     * 最近请求明细（第十三轮）：撤掉条数快捷档位，改为「默认 10 条 + 底部再展示 N 条」。     * 每点一次向 Host 追加 N 条（`/recent?rlimit=<已显示+N>`，只回最新的若干行），
     * 所以放大到几千行也不会一次拖整段区间；N 由底部输入框自定义并持久化。
     * 顶部保留「重新拉取」（按当前已显示条数重新请求）。
     */
    function RecentTable({ t, rows, total, shown, step, stepText, onStepText, onStepCommit, onShowMore, onRefresh, loading, error }) {
      const headerLabels = [t('colTime'), t('colKind'), t('colProvider'), t('colModel'), t('colSession'), t('colNew'), t('colCache'), t('colOutput'), t('colTotal'), t('colHitRate')]
      const bodyRows = rows.map((row, index) => {
        const rate = hitRateOf(row)
        const kindLabel = row.kind === 'compaction' ? t('kindCompaction') : row.kind === 'aux' ? t('kindAux') : t('kindStep')
        return h('tr', { key: index },
          h('td', null, fmtDateTime(row.time)),
          h('td', null, kindLabel),
          h('td', null, providerLabelOf(t, row.provider)),
          h('td', { className: 'uq-ellipsis', style: { maxWidth: '150px' }, title: row.model }, row.model),
          h('td', { className: 'uq-ellipsis', style: { maxWidth: '150px' }, title: row.title || row.sessionId }, row.title || row.sessionId.slice(0, 8)),
          h('td', { title: fmtExact(row.input) }, fmtTokensCompact(row.input)),
          h('td', { title: fmtExact(row.cacheRead) }, fmtTokensCompact(row.cacheRead)),
          h('td', { title: fmtExact(row.output) }, fmtTokensCompact(row.output)),
          h('td', { title: fmtExact(totalOf(row)) }, fmtTokensCompact(totalOf(row))),
          h('td', { style: { color: rateColor(rate) } }, pct(rate)))
      })
      const exhausted = total > 0 && shown >= total
      return h('div', null,
        h('div', { className: 'uq-recent-bar' },
          h('button', { className: 'uq-link-btn', onClick: onRefresh, disabled: loading }, t('recentRefresh')),
          loading && h('span', { className: 'uq-note uq-muted' }, t('quotaRefreshing')),
          error !== '' && h('span', { className: 'uq-error-text' }, error),
          h('span', { className: 'uq-note uq-muted' }, t('recentShown', { shown: fmt(rows.length), total: fmt(total) }))),
        rows.length === 0
          ? h('p', { className: 'uq-note' }, t('empty'))
          : h('table', { className: 'uq-table' },
            h('thead', null, h('tr', null, headerLabels.map((label, index) => h('th', { key: index }, label)))),
            h('tbody', null, bodyRows)),
        // 底部：再展示 N 条 + 自定义每次增加多少条
        h('div', { className: 'uq-recent-more' },
          h('button', {
            className: 'uq-btn',
            disabled: loading || exhausted,
            onClick: onShowMore,
          }, t('recentShowMore', { n: fmt(step) })),
          h('span', { className: 'uq-note' }, t('recentStepLabel')),
          h('input', {
            className: 'uq-recent-step',
            type: 'number',
            min: 1,
            max: RECENT_STEP_MAX,
            step: 1,
            value: stepText,
            'aria-label': t('recentStepLabel'),
            onChange: (event) => onStepText(event.target.value),
            onBlur: onStepCommit,
            onKeyDown: (event) => { if (event.key === 'Enter') onStepCommit() },
          }),
          h('span', { className: 'uq-note' }, t('recentStepUnit')),
          exhausted && h('span', { className: 'uq-note uq-muted' }, t('recentAllShown'))))
    }

    // -----------------------------------------------------------------------
    // 功能 2：图表区（纯手写 SVG，契约 §2；禁止外部图表库/CDN）
    // -----------------------------------------------------------------------

    const CHART_W = 720
    const CHART_H = 220
    const CHART_PAD = { top: 10, right: 12, bottom: 26, left: 48 }
    /** 功能 7 多系列循环取色：统一分类色板（8 色，明暗两套随 data-uq-theme 切换），
     * 饼扇区/柱系列/折线模型各按序号循环取用（契约 §2.2 由色板变量接管）。 */
    const PALETTE_SIZE = 8
    const catColor = (index) => `var(--uq-cat-${index % PALETTE_SIZE})`
    /** 全窗口模型顺序（第五轮）：按模型总 token 降序编号，颜色 = catColor(index)，
     *  柱状堆叠与折线图共用同一映射，同一模型在两图中颜色一致、跨刷新稳定。 */
    const orderedModelsOf = (days) => {
      const totals = new Map()
      for (const row of days) {
        for (const sub of (Array.isArray(row.models) ? row.models : [])) {
          totals.set(sub.key, (totals.get(sub.key) ?? 0) + totalOf(sub))
        }
      }
      return [...totals.entries()]
        .sort((left, right) => right[1] - left[1])
        .map(([model]) => model)
    }
    const modelColorsOf = (models) => new Map(models.map((model, index) => [model, catColor(index)]))
    const niceCeil = (value) => {
      if (value <= 0) return 1
      const base = Math.pow(10, Math.floor(Math.log10(value)))
      const frac = value / base
      return (frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10) * base
    }
    const dayLabelOf = (key) => typeof key === 'string' && key.length >= 10 ? key.slice(5, 10) : String(key)

    /** Y 轴网格线 + 刻度文字（0 线为坐标轴）；width 供加宽画布（横轴滚动）时覆盖。
     *  第七轮：刻度文字用紧凑格式（fmtTokensCompact）。
     *  第七轮修复：SVG `<text>` 的 title 属性在 Chrome 不显示原生提示 → 精确值改放
     *  aria-label（可被辅助技术与自检读到），不再用一个不会显示的悬停承诺误导用户。 */
    function YAxis({ max, format, width }) {
      const innerH = CHART_H - CHART_PAD.top - CHART_PAD.bottom
      const w = width ?? CHART_W
      return [0, 0.25, 0.5, 0.75, 1].map((fraction) => {
        const y = CHART_PAD.top + innerH * (1 - fraction)
        return h('g', { key: 'y' + fraction },
          h('line', {
            x1: CHART_PAD.left, x2: w - CHART_PAD.right, y1: y, y2: y,
            className: fraction === 0 ? 'uq-axis' : 'uq-grid',
          }),
          h('text', {
            x: CHART_PAD.left - 6, y: y + 3, textAnchor: 'end', className: 'uq-axis-text',
            'aria-label': fmtExact(max * fraction),
          }, format(max * fraction)))
      })
    }

    /** X 轴日标签；桶过多时抽样保证可读。 */
    function XLabels({ data, xOf }) {
      const step = Math.max(1, Math.ceil(data.length / 12))
      const labels = []
      for (let i = 0; i < data.length; i += step) {
        labels.push(h('text', { key: 'x' + i, x: xOf(i), y: CHART_H - 8, textAnchor: 'middle', className: 'uq-axis-text' }, dayLabelOf(data[i].key)))
      }
      return labels
    }

    const xScaleOf = (data) => {
      const slot = (CHART_W - CHART_PAD.left - CHART_PAD.right) / data.length
      return (i) => CHART_PAD.left + slot * (i + 0.5)
    }

    /** 空态统一规则：区间内无数据行 → 占位文字，不渲染坐标系（契约 §2.3）。 */
    const chartEmpty = (t) => h('p', { className: 'uq-note' }, t('empty'))

    /** 柱状图单系列取值（第四轮）：固定 token 用量，缺 tokens 字段时退六项合计；
     *  第五轮用于「当日无模型明细」时单色整柱的取值。 */
    const barValueOf = (row) => Number.isFinite(row.tokens) ? row.tokens : totalOf(row)

    // -----------------------------------------------------------------------
    // 第六轮：统一图表浮层（结构化多行，替代原先糊成一行的 SVG <title>）
    // -----------------------------------------------------------------------

    /** 浮层与容器四边的最小留白（px）。 */
    const TIP_EDGE = 8
    /** 浮层宽度上限（px，与 .uq-tip 的 max-width 同值）：按上限夹取，宁可左移也不越界。 */
    const TIP_WIDTH = 260
    /** 浮层高度估算（px）：标题行 + 每行指标（11px 字号 / 1.55 行高 + 内边距），
     *  只用于定位夹取——估高偏大只会让浮层更靠内，不会越出容器。 */
    const TIP_TITLE_HEIGHT = 34
    const TIP_ROW_HEIGHT = 17
    /**
     * 容器低于这个高度时不再把浮层高度夹进容器（第十轮）。
     * 来历：周维度热力图只有一行格子，宿主 `.uq-tip-host` 高度约 48px；旧规则把
     * `maxHeight` 夹成 `48-16=32px`，配合 `.uq-tip { overflow: hidden }` 会把 4 行内容
     * 截成残缺的两行。宿主是 `position: relative` 且没有 `overflow: hidden`，祖先
     * （`.uq-section` / `.uq-module`）也不裁剪，只有 `.uq-page` 纵向滚动——
     * 所以这种「容器比浮层还矮」的场景让浮层向下溢出反而完整可读。
     * 72 ≈ 标题 34 + 两行 34 + 内边距 4：容器连两行都放不下时，夹取已无意义。
     */
    const TIP_MIN_CLAMP_HEIGHT = 72
    /**
     * 浮层定位（纯函数，供 DOM-less 自检直接驱动）：指针坐标 → 容器内 left/top。
     * 默认落在指针右下 14px；右侧/下方放不下就翻到指针左侧/上方；最后整体夹进
     * [TIP_EDGE, 容器尺寸 - TIP_EDGE] 内，所以靠右/靠底悬停也不越出图表容器。
     * 容器高度低于 TIP_MIN_CLAMP_HEIGHT 时只夹横向，纵向交给自然溢出。
     */
    const tipPlacementOf = (pointer, box, size) => {
      const boxW = Math.max(0, finiteOr(box?.width) ?? 0)
      const boxH = Math.max(0, finiteOr(box?.height) ?? 0)
      const tipW = Math.min(Math.max(0, finiteOr(size?.width) ?? TIP_WIDTH), Math.max(0, boxW - TIP_EDGE * 2))
      const estimateH = Math.max(0, finiteOr(size?.height) ?? 0)
      const clampVertically = boxH >= TIP_MIN_CLAMP_HEIGHT
      const tipH = clampVertically ? Math.min(estimateH, Math.max(0, boxH - TIP_EDGE * 2)) : estimateH
      const px = finiteOr(pointer?.x) ?? 0
      const py = finiteOr(pointer?.y) ?? 0
      let left = px + 14
      if (left + tipW > boxW - TIP_EDGE) left = px - tipW - 14
      const clampedLeft = Math.min(Math.max(TIP_EDGE, left), Math.max(TIP_EDGE, boxW - TIP_EDGE - tipW))
      if (!clampVertically) return { left: clampedLeft, top: py + 14 }
      let top = py + 14
      if (top + tipH > boxH - TIP_EDGE) top = py - tipH - 14
      return {
        left: clampedLeft,
        top: Math.min(Math.max(TIP_EDGE, top), Math.max(TIP_EDGE, boxH - TIP_EDGE - tipH)),
        // 浮层极高时把高度夹进容器（CSS overflow:hidden 截断超出部分）：10+ 行的
        // 多行提示也不会越出容器底边。容器尺寸未知时退回估算高度。
        maxHeight: estimateH > 0 ? (boxH > 0 ? tipH : estimateH) : undefined,
      }
    }
    /** 浮层尺寸估算（纯函数）：宽度按 CSS max-width，高度 = 标题行 + 每行指标。
     *  show() 用它把行数换算成夹取用的尺寸，自检可直接验证 10+ 行的估值。
     *  （第二十一轮起浮层每行都只有一行文字，行高即 TIP_ROW_HEIGHT。） */
    const tipSizeOf = (rows) => {
      const lines = Array.isArray(rows) ? rows.length : 0
      return { width: TIP_WIDTH, height: TIP_TITLE_HEIGHT + TIP_ROW_HEIGHT * lines }
    }
    /**
     * 浮层状态 + 宿主容器：四个图表与热力图共用同一套定位/清空逻辑。
     * show(event, title, rows) 把鼠标视口坐标换算成宿主内坐标；rows 为
     * [{ label, value }]（label 左、value 右两列），由 ChartTip 统一排版。
     */
    const useChartTip = () => {
      const [tip, setTip] = useState(null)
      const host = useRef(null)
      const hide = () => setTip(null)
      const show = (event, title, rows) => {
        const node = host.current
        const box = { width: 0, height: 0 }
        let px = finiteOr(event?.clientX) ?? 0
        let py = finiteOr(event?.clientY) ?? 0
        if (node !== null && node !== undefined && typeof node.getBoundingClientRect === 'function') {
          const rect = node.getBoundingClientRect()
          px -= finiteOr(rect?.left) ?? 0
          py -= finiteOr(rect?.top) ?? 0
          box.width = finiteOr(rect?.width) ?? 0
          box.height = finiteOr(rect?.height) ?? 0
        }
        const size = tipSizeOf(rows)
        setTip({ ...tipPlacementOf({ x: px, y: py }, box, size), title, rows })
      }
      return { tip, hostProps: { ref: host, className: 'uq-tip-host', onMouseLeave: hide }, show, hide }
    }
    /**
     * 第二十一轮：浮层里的 Token 用量**只展示换算后的 K/M/B 值**，不再附括号精确原值
     * （用户要求：提示里只要紧凑值）。精确值仍写在该值的 `title` 上，
     * 供读屏与 DOM 断言使用——浮层本身 pointer-events:none，可见文本里已不再有原值。
     */
    const tipTokenRow = (t, label, value) => ({
      label,
      value: fmtTokensCompact(value),
      title: fmtExact(value),
    })
    /** 浮层视图：首行标题 + 每项一行「指标名 …… 数值」两列 grid；pointer-events:none
     *  （CSS）不抢悬停，配色走主题 token 跟随明暗。tip 为 null 时不渲染。
     *  第七轮：数值行可带 title（token 行放千分位精确值）；第七轮修复：可再带 exact
     *  （浮层里可见的精确值片段），紧凑显示与精确值同时可读。 */
    function ChartTip({ tip }) {
      if (tip === null || tip === undefined) return null
      const rows = Array.isArray(tip.rows) ? tip.rows : []
      return h('div', {
        className: 'uq-tip',
        role: 'tooltip',
        style: {
          left: tip.left + 'px',
          top: tip.top + 'px',
          maxHeight: tip.maxHeight === undefined ? undefined : tip.maxHeight + 'px',
        },
      },
        h('div', { className: 'uq-tip-title' }, tip.title),
        rows.map((row, index) => h('div', { key: index, className: 'uq-tip-row' },
          h('span', { className: 'uq-tip-label' }, row.label),
          h('span', { className: 'uq-tip-value', title: row.title }, row.value))))
    }
    /** 浮层宿主：包住图表视口（滚动容器/ SVG），把浮层本身固定在最上层。 */
    const tipHost = (tipCtl, ...children) => h('div', tipCtl.hostProps, ...children, h(ChartTip, { tip: tipCtl.tip }))

    /** 柱状图（功能 7 / 第五轮）：dimensions.day（key 升序），每根柱自底向上按当日
     *  各模型 token 占比堆叠，模型颜色取全窗口稳定映射（orderedModelsOf → catColor）；
     *  图例可点显隐（与折线图共用 hidden 状态），tooltip 列当日合计与各模型明细；
     *  当日没有模型明细时退化为单色整柱。日组过密时加宽画布横轴滚动（RB-f1），
     *  坐标轴与空态规则不变。 */
    function BarChartSvg({ t, days, hidden, onToggleModel, onSoloModel, label }) {
      const tipCtl = useChartTip()
      const data = days
      if (data.length === 0) return chartEmpty(t)
      const hiddenSet = hidden ?? new Set()
      const models = orderedModelsOf(data)
      const colors = modelColorsOf(models)
      const visible = models.filter((model) => !hiddenSet.has(model))
      const allHidden = models.length > 0 && visible.length === 0
      const innerH = CHART_H - CHART_PAD.top - CHART_PAD.bottom
      // RB-f1：日组过密时加宽画布、容器横轴滚动——下限布局保证柱宽 ≥2px、
      // 相邻日组间距 ≥4px（最小日距 3+4=7px），任何日数下都不相压；日数少时
      // width=CHART_W，行为与原先一致。
      const width = Math.max(CHART_W, Math.ceil(data.length * 7 + CHART_PAD.left + CHART_PAD.right))
      const plotW = width - CHART_PAD.left - CHART_PAD.right
      const slot = plotW / data.length
      const barW = Math.max(2, Math.min(slot * 0.72, 12))
      /** 一根柱的可见分段（自底向上）：按全窗口模型顺序堆叠。仅当该行完全没有
       *  模型明细（无 models 或模型桶全为 0）时才退化为单色整柱——图例隐藏掉的
       *  模型不会以整柱形式重新出现。 */
      const segmentsOf = (row) => {
        const buckets = Array.isArray(row.models) ? row.models : []
        const segments = []
        for (const model of visible) {
          const sub = buckets.find((entry) => entry.key === model)
          const value = sub ? totalOf(sub) : 0
          if (value > 0) segments.push({ model, value })
        }
        const hasDetail = buckets.some((sub) => totalOf(sub) > 0)
        if (!hasDetail) {
          const value = barValueOf(row)
          if (value > 0) segments.push({ model: null, value })
        }
        return segments
      }
      const stacks = data.map(segmentsOf)
      const max = niceCeil(Math.max(1, ...stacks.map((segments) => segments.reduce((sum, segment) => sum + segment.value, 0))))
      const xOf = (i) => CHART_PAD.left + slot * (i + 0.5)
      const topOf = CHART_PAD.top + innerH
      /** tooltip 内容（第六轮结构化多行）：标题 = 日期，其后一行当日合计、
       *  再逐模型一行 tokens 与占比；口径始终是当日全量（含图例隐藏项）。
       *  第七轮：token 数值紧凑显示（K/M）；第七轮修复：浮层里同时给括号精确值。 */
      const tipOf = (row) => {
        const total = barValueOf(row)
        const buckets = Array.isArray(row.models) ? row.models : []
        const rows = [tipTokenRow(t, t('chartMetricTokens'), total)]
        for (const sub of buckets) {
          const value = totalOf(sub)
          if (value <= 0) continue
          // 第二十一轮：同样只给换算后的值（+ 占比），精确原值只留在 title 上。
          rows.push({
            label: sub.key,
            value: fmtTokensCompact(value) + ' · ' + pct(total > 0 ? value / total : undefined),
            title: fmtExact(value),
          })
        }
        return { title: row.key, rows }
      }
      const bars = []
      for (let i = 0; i < data.length; i += 1) {
        const row = data[i]
        const segments = stacks[i]
        let acc = 0
        segments.forEach((segment, index) => {
          const hgt = innerH * (segment.value / max)
          bars.push(h('rect', {
            key: row.key + ':' + (segment.model ?? 'total'),
            x: xOf(i) - barW / 2,
            y: topOf - innerH * ((acc + segment.value) / max),
            width: barW, height: Math.max(0, hgt),
            // 仅最顶段圆角，堆叠接缝不留圆角裂缝。
            rx: index === segments.length - 1 ? 1.5 : 0,
            fill: segment.model === null ? catColor(0) : (colors.get(segment.model) ?? catColor(0)),
            // 第七轮修复（↔ RA-F1）：图形元素带含千分位精确值的 aria-label（读屏可达）。
            'aria-label': (segment.model ?? t('chartMetricTokens')) + ': ' + fmtExact(segment.value),
          }))
          acc += segment.value
        })
        // 透明覆盖层：整柱浮层（当日合计 + 各模型明细），避免分段只报局部值。
        bars.push(h('rect', {
          key: row.key + ':hit',
          x: xOf(i) - barW / 2, y: CHART_PAD.top,
          width: barW, height: innerH, fill: 'transparent',
          'aria-label': row.key + ' ' + t('chartMetricTokens') + ': ' + fmtExact(barValueOf(row)),
          onMouseMove: (event) => {
            const content = tipOf(row)
            tipCtl.show(event, content.title, content.rows)
          },
        }))
      }
      const legend = models.length > 0 && h('div', { className: 'uq-chart-legend' },
        models.map((model) => h('button', {
          key: model,
          className: 'uq-legend-item' + (hiddenSet.has(model) ? ' uq-legend-off' : ''),
          title: t('legendToggleHint') + ': ' + model,
          'aria-pressed': !hiddenSet.has(model),
          onClick: () => onToggleModel(model),
          // 双击 = 只看这一个模型；已只看它时再双击恢复全部。
          onDoubleClick: () => { if (typeof onSoloModel === 'function') onSoloModel(model, models) },
        },
          h('i', { className: 'uq-legend-swatch', style: { background: colors.get(model) } }),
          h('span', { className: 'uq-legend-text' }, model))))
      return h('div', null,
        // 一行可见小字标明系列口径（复用 chartMetricTokens，与 tooltip 同文案）。
        h('p', { className: 'uq-chart-caption' }, t('chartMetricTokens')),
        legend,
        allHidden ? h('p', { className: 'uq-note' }, t('legendAllHidden')) : tipHost(tipCtl,
          h('div', { className: 'uq-chart-scroll' },
            h('svg', {
              viewBox: `0 0 ${width} ${CHART_H}`, width,
              className: width > CHART_W ? 'uq-chart uq-chart-wide' : 'uq-chart',
              role: 'img', 'aria-label': label,
            },
              h(YAxis, { max, format: fmtTokensCompact, width }),
              h('line', { x1: CHART_PAD.left, y1: CHART_PAD.top, x2: CHART_PAD.left, y2: topOf, className: 'uq-axis' }),
              bars,
              h(XLabels, { data, xOf })))))
    }

    /** 折线图：dimensions.day[].models，一线一模型；图例点击显隐（≥2 模型才显示）。 */
    function LineChartSvg({ t, days, hidden, onToggleModel, onSoloModel, label }) {
      const tipCtl = useChartTip()
      const data = days
      if (data.length === 0) return chartEmpty(t)
      // 第五轮：模型顺序与柱状图共用（按总 token 降序），两图同一模型同色。
      const models = orderedModelsOf(data)
      // 第五轮修复：无模型桶 → 统一空态；有模型但全被图例隐藏 → 专门文案（数据仍在）。
      const allHidden = models.length > 0 && models.every((model) => hidden.has(model))
      const seriesOf = (model) => data.map((row, i) => {
        const sub = (Array.isArray(row.models) ? row.models : []).find((entry) => entry.key === model)
        return sub ? { i, v: totalOf(sub) } : null
      })
      let peak = 1
      for (const model of models) {
        if (hidden.has(model)) continue
        for (const point of seriesOf(model)) if (point !== null && point.v > peak) peak = point.v
      }
      const max = niceCeil(peak)
      const innerH = CHART_H - CHART_PAD.top - CHART_PAD.bottom
      const xOf = xScaleOf(data)
      const yOf = (v) => CHART_PAD.top + innerH * (1 - v / max)
      const pathEls = []
      const dotEls = []
      models.forEach((model, mi) => {
        if (hidden.has(model)) return
        const color = catColor(mi)
        let d = ''
        let openSeg = false
        for (const point of seriesOf(model)) {
          if (point === null) { openSeg = false; continue }
          const x = xOf(point.i)
          const y = yOf(point.v)
          d += (openSeg ? ' L ' : ' M ') + x.toFixed(2) + ' ' + y.toFixed(2)
          openSeg = true
          dotEls.push(h('circle', {
            key: model + ':' + point.i, cx: x, cy: y, r: 2.5, fill: color,
            // 第六轮浮层：标题 = 模型，其后一行日期、一行 tokens。
            // 第七轮修复（↔ RA-F1）：浮层给括号精确值，圆点本身带含精确值的 aria-label。
            'aria-label': model + ' ' + data[point.i].key + ': ' + fmtExact(point.v),
            onMouseMove: (event) => tipCtl.show(event, model, [
              { label: t('colTime'), value: data[point.i].key },
              tipTokenRow(t, t('chartMetricTokens'), point.v),
            ]),
          }))
        }
        if (d !== '') pathEls.push(h('path', { key: model, d, fill: 'none', stroke: color, strokeWidth: 2 }))
      })
      return h('div', null,
        // 单模型不占一行图例；但全部隐藏时必须保留图例，否则无法点回（RB5-F3）。
        (models.length >= 2 || allHidden) && h('div', { className: 'uq-chart-legend' },
          models.map((model, mi) => h('button', {
            key: model,
            className: 'uq-legend-item' + (hidden.has(model) ? ' uq-legend-off' : ''),
            title: model, onClick: () => onToggleModel(model),
            // 双击 = 只看这一个模型；已只看它时再双击恢复全部。
            onDoubleClick: () => { if (typeof onSoloModel === 'function') onSoloModel(model, models) },
            'aria-pressed': !hidden.has(model),
          },
            h('i', { className: 'uq-legend-swatch', style: { background: catColor(mi) } }),
            h('span', { className: 'uq-legend-text' }, model)))),
        models.length === 0 || allHidden ? (allHidden ? h('p', { className: 'uq-note' }, t('legendAllHidden')) : chartEmpty(t)) : tipHost(tipCtl,
          h('svg', { viewBox: `0 0 ${CHART_W} ${CHART_H}`, className: 'uq-chart', role: 'img', 'aria-label': label },
            h(YAxis, { max, format: fmtTokensCompact }),
            h('line', { x1: CHART_PAD.left, y1: CHART_PAD.top, x2: CHART_PAD.left, y2: CHART_PAD.top + innerH, className: 'uq-axis' }),
            pathEls, dotEls,
            h(XLabels, { data, xOf }))))
    }

    /** 饼图：dimensions.model（可切 provider）；点击扇区下钻 row.models 子桶，再点收回。
     *  labelOf 让调用方按维度本地化标签（如供应商「其他」→ Other，RB5-F5）。 */
    function PieChartSvg({ t, rows, drill, canDrill, onDrill, label, labelOf }) {
      const tipCtl = useChartTip()
      const source = drill !== null ? (rows.find((row) => row.key === drill)?.models ?? []) : rows
      const list = source
        .map((row) => {
          const rawLabel = labelOf !== undefined ? labelOf(row) : row.label
          return { key: row.key, label: typeof rawLabel === 'string' && rawLabel !== '' ? rawLabel : String(row.key), value: totalOf(row) }
        })
        .filter((entry) => entry.value > 0)
        .sort((a, b) => b.value - a.value)
      if (list.length === 0) return chartEmpty(t)
      const total = list.reduce((sum, entry) => sum + entry.value, 0)
      const cx = CHART_W / 2
      const cy = CHART_H / 2 - 4
      const R = 84
      const rad = (deg) => (deg * Math.PI) / 180
      // 单扇区（仅一个桶，或最大 share ≥ 0.999 即圆心角 ≥ 359.64°）改用 <circle> 绘制：
      // 整圆的 A 命令路径在部分渲染器上有退化/接缝风险；多扇区维持 A 命令。
      // 逻辑探针：list.length === 1 或 share ≥ 0.999 时 slices[0] 必为 circle 元素。
      const single = list.length === 1 || list[0].value / total >= 0.999
      /** 第六轮浮层：标题 = 扇区名，其后 tokens 合计与占比两行（单扇区占比 100%）。
       *  第七轮：tokens 紧凑显示（K/M）；第七轮修复：浮层里同时给括号精确值。 */
      const tipOfSlice = (label, value, share) => ({
        title: label,
        rows: [
          tipTokenRow(t, t('colTotal'), value),
          { label: t('tipShare'), value: pct(share) },
        ],
      })
      const slices = single
        ? [h('circle', {
            key: list[0].key, cx, cy, r: R,
            fill: catColor(0),
            stroke: 'var(--dsw-alias-bg-layer-1)',
            strokeWidth: 1,
            'aria-label': list[0].label + ': ' + fmtExact(list[0].value),
            style: canDrill ? { cursor: 'pointer' } : undefined,
            onClick: canDrill ? () => onDrill(list[0].key) : undefined,
            onMouseMove: (event) => {
              const content = tipOfSlice(list[0].label, list[0].value, 1)
              tipCtl.show(event, content.title, content.rows)
            },
          })]
        : (() => {
            let angle = -90
            return list.map((entry, i) => {
        const a0 = angle
        const a1 = angle + (entry.value / total) * 360
        angle = a1
        const x0 = cx + R * Math.cos(rad(a0))
        const y0 = cy + R * Math.sin(rad(a0))
        const x1 = cx + R * Math.cos(rad(a1))
        const y1 = cy + R * Math.sin(rad(a1))
        const share = entry.value / total
        return h('path', {
          key: entry.key,
          d: 'M ' + cx + ' ' + cy
            + ' L ' + x0.toFixed(2) + ' ' + y0.toFixed(2)
            + ' A ' + R + ' ' + R + ' 0 ' + (a1 - a0 > 180 ? 1 : 0) + ' 1 ' + x1.toFixed(2) + ' ' + y1.toFixed(2)
            + ' Z',
          fill: catColor(i),
          stroke: 'var(--dsw-alias-bg-layer-1)',
          strokeWidth: 1,
          'aria-label': entry.label + ': ' + fmtExact(entry.value),
          style: canDrill ? { cursor: 'pointer' } : undefined,
          onClick: canDrill ? () => onDrill(entry.key) : undefined,
          onMouseMove: (event) => {
            const content = tipOfSlice(entry.label, entry.value, share)
            tipCtl.show(event, content.title, content.rows)
          },
        })
            })
          })()
      return h('div', null,
        drill !== null && h('button', { className: 'uq-link-btn', style: { marginBottom: '6px' }, onClick: () => onDrill(null) }, t('chartBack')),
        tipHost(tipCtl,
          h('svg', { viewBox: `0 0 ${CHART_W} ${CHART_H}`, className: 'uq-chart', role: 'img', 'aria-label': label },
            slices,
            // 第七轮修复（↔ F5）：圆心合计是紧凑值，SVG <text> 的 title 属性不显示原生提示，
            // 因此把千分位精确值放进 aria-label，并让圆心悬停走统一浮层（HTML 浮层里的
            // title 才真的会显示）。
            h('text', {
              x: cx, y: cy - 2, textAnchor: 'middle',
              style: { fill: 'var(--dsw-alias-label-primary)', fontSize: '16px', fontWeight: 600 },
              'aria-label': t('chartTotal') + ': ' + fmtExact(total),
              onMouseMove: (event) => tipCtl.show(event, t('chartTotal'), [
                tipTokenRow(t, t('colTotal'), total),
                { label: t('tipShare'), value: pct(1) },
              ]),
            }, fmtTokensCompact(total)),
            h('text', { x: cx, y: cy + 14, textAnchor: 'middle', className: 'uq-axis-text' }, t('chartTotal')))),
        h('div', { className: 'uq-chart-legend' },
          list.map((entry, i) => h('button', {
            key: entry.key,
            className: 'uq-legend-item',
            title: entry.label,
            style: { cursor: canDrill ? 'pointer' : 'default' },
            onClick: canDrill ? () => onDrill(entry.key) : undefined,
          },
            h('i', { className: 'uq-legend-swatch', style: { background: catColor(i) } }),
            h('span', { className: 'uq-legend-text' }, entry.label + ' ' + pct(entry.value / total))))))
    }

    // 功能 7 热力图：GitHub 贡献图样式（周一起头的周列 × 周一~周日行，圆角小方块）。
    // 第七轮：格子尺寸不再固定 11px，改成按窗口天数分档（见 heatSizeTierOf）。
    const HEAT_TOP = 20
    /** 热力图色阶档位数（第十一轮由 4 档提升到 10 档，阈值用十分位）。 */
    const HEAT_LEVELS = 10
    const HEAT_LEFT = 8
    /** 窗口上限与 Host heatmapWindowOf 同源：非自然年最多 366 天。 */
    const HEAT_MAX_SPAN = 366 * 86400e3
    /** 补零格数上限：一个自然年闰年 366 天；窗口起点不是 0 点时最多会触及 367 个
     *  日历日，这里留一格余量，避免把最后一天静默吞掉（数据跨度仍受上面的上限约束）。 */
    const HEAT_MAX_DAYS = 367
    /**
     * 当区间正好是一个自然年时返回该年的跨度（平年 365 天 / 闰年 366 天），否则
     * undefined。判定用本地日历：起点必须是 1 月 1 日 00:00:00.000，终点必须是次年
     * 1 月 1 日 00:00:00.000 —— 只按天数判断会被闰年/时区误判。
     * 与 Host naturalYearSpanOf 同口径，两边必须一致，否则旧 Host 兜底会错位。
     */
    const naturalYearSpanOf = (from, to) => {
      if (!Number.isFinite(from) || !Number.isFinite(to)) return undefined
      const start = new Date(from)
      if (start.getMonth() !== 0 || start.getDate() !== 1) return undefined
      if (start.getHours() !== 0 || start.getMinutes() !== 0 || start.getSeconds() !== 0 || start.getMilliseconds() !== 0) return undefined
      const end = new Date(start.getFullYear() + 1, 0, 1).getTime()
      return to === end ? end - from : undefined
    }
    /** 窗口跨度上限：自然年以该年为准，其余区间最多 366 天。 */
    const heatSpanCapOf = (from, to) => naturalYearSpanOf(from, to) ?? HEAT_MAX_SPAN
    /** 第七轮修复：热力图日级缓存上限（天）——旧 Host 场景下保留历史覆盖，超出按日期淘汰。 */
    const HEAT_CACHE_MAX_DAYS = 800
    /** 月份标签：短月名走 toLocaleDateString（zh「11月」/ en「Nov」）；解析失败退月数字。
     *  年份不在这里硬塞：heatCellsOf 按「窗口跨度 > 90 天 / 跨年 / 1 月」决定是否加年份前缀。 */
    const heatMonthName = (date) => {
      try { return date.toLocaleDateString(undefined, { month: 'short' }) }
      catch { return pad2(date.getMonth() + 1) }
    }
    /** 标签宽度估算：.uq-axis-text 是 10px 字号，拉丁/数字约 5.8px、CJK 约 10.4px。
     *  文本无法同步量宽，取略偏保守的估值（实测「2026 11月」≈48-52px → 估 51px）；
     *  画布宽度再按最大标签兜底，避免短窗口标签被根 <svg> 视口裁掉（见 heatCellsOf）。 */
    const heatTextWidth = (text) => {
      let width = 0
      for (const char of String(text ?? '')) {
        width += /[\u2e80-\u9fff\u3000-\u303f\uff01-\uff60]/.test(char) ? 10.4 : 5.8
      }
      return Math.ceil(width)
    }
    /** 标签左起安全边（HEAT_LEFT 之外再留 4px，标签永远不贴左边界）。 */
    const HEAT_LABEL_GAP = 4
    /** 数值防御：只认有限数字，其余一律视为「未提供」。 */
    const finiteOr = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
    /**
     * 第七轮：热力图格子尺寸随所选区间长短自适应——区间越短格子越大（当日/昨天/本周
     * 放大到 20px，一眼可辨），越长越小（整图不无限变宽）。
     * 第十轮：14/11/8 → 16/13/11。
     * 第十一轮再上调：中长档仍然偏小（最近三个月 16px、最近半年 13px 反馈看不清），
     * 定为 ≤35 天 20px、≤100 天 18px、≤200 天 16px、其余 13px。
     * 宽度核对：近三月（93 天≈14 列）约 280px；近半年（183 天≈27 列）约 486px；
     * 366 天（53 列）约 795px——一年视图可能轻微横向滚动，换来格子可读。
     * 间距（pitch）与圆角同步缩放，行高/画布宽/图例全部取自同一档，不破版。
     */
    const HEAT_SIZE_TIERS = [
      { maxDays: 35, cell: 20 },
      { maxDays: 100, cell: 18 },
      { maxDays: 200, cell: 16 },
      { maxDays: Infinity, cell: 13 },
    ]
    const heatSizeTierOf = (dayCount) => {
      const count = Math.max(0, finiteOr(dayCount) ?? 0)
      const tier = HEAT_SIZE_TIERS.find((entry) => count <= entry.maxDays) ?? HEAT_SIZE_TIERS[HEAT_SIZE_TIERS.length - 1]
      // 大格留 3px 缝（方块边界更清晰），小格留 2px（长窗口更紧凑）。
      return { cell: tier.cell, pitch: tier.cell + (tier.cell >= 20 ? 3 : 2), rx: tier.cell >= 14 ? 3 : 2 }
    }
    /** 周视图的格子尺寸：只有一列行高，按周数分三档（半年内大格、一年中格、更长小格）。
     *  第十一轮同步上调（14 → 16）：与日视图的中长档保持一致的观感。 */
    const heatWeekSizeTierOf = (weekCount) => {
      const count = Math.max(0, finiteOr(weekCount) ?? 0)
      const cell = count <= 27 ? 20 : count <= 54 ? 16 : 12
      return { cell, pitch: cell + (cell >= 20 ? 4 : 3), rx: cell >= 14 ? 3 : 2 }
    }
    /**
     * 分档（第十一轮：4 档 → 10 档）：把窗口内的正用量按**十分位**切成 HEAT_LEVELS 档，
     * 返回 9 个阈值与 levelOf。levelOf：tokens ≤ 0 → 0 档（不填色）；否则数它跨过了
     * 几个阈值，1..10 档；「大于等于最后一个阈值」就是最高档（10）。
     * 阈值并列（如窗口只有一天数据）时高档次不可达，图例对应档显示「暂无数据」。
     */
    const heatThresholdsOf = (values) => {
      const thresholds = []
      for (let index = 1; index < HEAT_LEVELS; index += 1) {
        const p = index / HEAT_LEVELS
        thresholds.push(values.length === 0 ? 0 : values[Math.min(values.length - 1, Math.floor(values.length * p))])
      }
      const levelOf = (tokens) => {
        if (!(tokens > 0)) return 0
        let level = 1
        for (const threshold of thresholds) if (tokens >= threshold) level += 1
        return level
      }
      return { thresholds, levelOf }
    }
    /**
     * 热力图窗口解析（半开区间 [from, to)，毫秒 epoch）：
     * 1) 优先快照 heatmapWindow（Host 唯一真相源，第六轮由独立的 hfrom/hto 决定；
     *    clamped 原样透传）；
     * 2) 快照缺字段/字段非法时按热力图自己的生效区间（heatWindowFor 的结果，注意不是
     *    顶部时间筛选）本地推算，与 Host heatmapWindowOf 同口径：
     *    end = min(to ?? 明日 0 时, 明日 0 时)；start = from ?? end 前 12 个月；
     *    跨度超 366 天截断到最近 366 天并置 clamped；逆区间归一为零宽 [end, end)；
     * 3) 无区间（自定义两端都空）回退最近 12 个月 [当月-11 月 1 日, 明日 0 时)。
     */
    const heatWindowOf = (heatWindow, range, now) => {
      const base = finiteOr(now) ?? Date.now()
      const today = new Date(base)
      const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime()
      const snapshot = heatWindow !== null && typeof heatWindow === 'object' ? heatWindow : null
      const snapshotFrom = snapshot !== null ? finiteOr(snapshot.from) : undefined
      const snapshotTo = snapshot !== null ? finiteOr(snapshot.to) : undefined
      if (snapshotFrom !== undefined && snapshotTo !== undefined && snapshotTo >= snapshotFrom) {
        return { from: snapshotFrom, to: snapshotTo, clamped: snapshot.clamped === true }
      }
      const active = range !== null && typeof range === 'object' ? range : null
      const rangeFrom = active !== null ? finiteOr(active.from) : undefined
      const rangeTo = active !== null ? finiteOr(active.to) : undefined
      if (rangeFrom === undefined && rangeTo === undefined) {
        return { from: new Date(today.getFullYear(), today.getMonth() - 11, 1).getTime(), to: tomorrow, clamped: false }
      }
      const end = Math.min(rangeTo ?? tomorrow, tomorrow)
      // 与 Host 一致：按日历月回退 12 个月（不做月末钳制，跨月溢出语义与 Host 相同）。
      const endDate = new Date(end)
      let start = rangeFrom ?? new Date(endDate.getFullYear(), endDate.getMonth() - 12, endDate.getDate()).getTime()
      let clamped = false
      const cap = heatSpanCapOf(rangeFrom, end)
      if (start < end - cap) {
        start = end - cap
        clamped = true
      }
      if (start > end) start = end
      return { from: start, to: end, clamped }
    }
    /**
     * 第七轮兜底①：把「本次实际请求的热力图窗口」按与 Host 同口径归一成半开区间
     * {from, to, clamped}（end = min(to ?? 明日 0 时, 明日 0 时)，start = from ?? end
     * 前 12 个月，跨度超 366 天截到最近 366 天）。range 为空/两端都缺 → null（不比较）。
     */
    const heatRequestWindowOf = (range, now) => {
      const active = range !== null && typeof range === 'object' ? range : null
      if (active === null) return null
      const rangeFrom = finiteOr(active.from)
      const rangeTo = finiteOr(active.to)
      if (rangeFrom === undefined && rangeTo === undefined) return null
      const base = finiteOr(now) ?? Date.now()
      const today = new Date(base)
      const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime()
      const end = Math.min(rangeTo ?? tomorrow, tomorrow)
      const endDate = new Date(end)
      let start = rangeFrom ?? new Date(endDate.getFullYear(), endDate.getMonth() - 12, endDate.getDate()).getTime()
      let clamped = false
      const cap = heatSpanCapOf(rangeFrom, end)
      if (start < end - cap) {
        start = end - cap
        clamped = true
      }
      if (start > end) start = end
      return { from: start, to: end, clamped }
    }
    /**
     * 第七轮兜底②（重点）：旧 Host 会忽略 hfrom/hto，heatmapWindow 仍是顶部筛选
     * 窗口（无筛选时是近 12 个月）。拿到快照后比较「请求窗口」与「快照窗口」：
     * - 请求没带窗口（range 为空）→ mode 'host'：按快照窗口渲染；
     * - 两者一致（当前 Host 已支持独立范围）→ mode 'host'；
     * - 不一致（旧 Host）→ mode 'local'：window = 请求窗口，渲染时再按「请求窗口 ∩
     *   缓存覆盖」裁剪（heatCoverageCropOf），覆盖不到的日期不画格。
     * 返回 { mode, window }：window 只在 local 路径有值（请求窗口，含 clamped）。
     */
    const heatFallbackOf = (snapshotHeatWindow, requestRange, now) => {
      const request = heatRequestWindowOf(requestRange, now)
      if (request === null) return { mode: 'host', window: null }
      const snapshot = snapshotHeatWindow !== null && typeof snapshotHeatWindow === 'object' ? snapshotHeatWindow : null
      const snapshotFrom = snapshot !== null ? finiteOr(snapshot.from) : undefined
      const snapshotTo = snapshot !== null ? finiteOr(snapshot.to) : undefined
      // 快照没有窗口字段（更老的 Host）：无从比较，只能按请求窗口本地铺格。
      if (snapshotFrom === undefined || snapshotTo === undefined) return { mode: 'local', window: request }
      if (snapshotFrom === request.from && snapshotTo === request.to) return { mode: 'host', window: null }
      return { mode: 'local', window: request }
    }
    /**
     * 第七轮修复（↔ 审者 findings F1）：旧 Host 下「未覆盖日」不能当零用量画。
     * 覆盖区间表：把 [from, to) 并入按起点排序的区间表，重叠/相邻的合并（半开区间，
     * item.from <= last.to 即视为相接）。
     */
    const heatCoverageAdd = (intervals, from, to) => {
      if (!(to > from)) return intervals
      const list = [...(Array.isArray(intervals) ? intervals : []), { from, to }].sort((left, right) => left.from - right.from)
      const merged = []
      for (const item of list) {
        const last = merged[merged.length - 1]
        if (last !== undefined && item.from <= last.to) last.to = Math.max(last.to, item.to)
        else merged.push({ from: item.from, to: item.to })
      }
      return merged
    }
    /** 日级缓存初始化（Page 用 useRef 持有，重挂载即重置）。 */
    const heatCacheInit = () => ({ days: new Map(), order: [], coverage: [] })
    /**
     * 第七轮修复（↔ F1b）：把每次快照返回的 heatmap 条目与宣告的 heatmapWindow 并入缓存——
     * - 条目按 dayKey 覆盖写入（新快照更权威）；
     * - 宣告窗口并入覆盖区间：该窗口内的缺失日 = 真实零用量，可以安全裁剪出来；
     * - 日级上限 HEAT_CACHE_MAX_DAYS（超出按日期淘汰最旧）、覆盖区间最多 32 段。
     * 旧 Host 忽略 hfrom/hto 时，点击某日格会让它只回 1 天窗口；缓存保留此前窗口的覆盖，
     * 热力图不会塌缩成一天。Host 升级后窗口与请求一致，渲染改走快照、缓存不参与。
     */
    const heatCacheMerge = (cache, entries, heatWindow) => {
      if (cache === null || typeof cache !== 'object') return cache
      if (!(cache.days instanceof Map)) cache.days = new Map()
      if (!Array.isArray(cache.order)) cache.order = []
      if (!Array.isArray(cache.coverage)) cache.coverage = []
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry === null || typeof entry !== 'object' || typeof entry.d !== 'string') continue
        if (!cache.days.has(entry.d)) cache.order.push(entry.d)
        cache.days.set(entry.d, {
          tokens: Math.max(0, finiteOr(entry.tokens) ?? 0),
          requests: Math.max(0, finiteOr(entry.requests) ?? 0),
        })
      }
      const snapshot = heatWindow !== null && typeof heatWindow === 'object' ? heatWindow : null
      const from = snapshot !== null ? finiteOr(snapshot.from) : undefined
      const to = snapshot !== null ? finiteOr(snapshot.to) : undefined
      if (from !== undefined && to !== undefined) cache.coverage = heatCoverageAdd(cache.coverage, from, to)
      if (cache.order.length > HEAT_CACHE_MAX_DAYS) {
        const keep = new Set([...cache.order].sort().slice(-HEAT_CACHE_MAX_DAYS))
        for (const key of cache.order) if (!keep.has(key)) cache.days.delete(key)
        cache.order = [...keep].sort()
      }
      if (cache.coverage.length > 32) cache.coverage = cache.coverage.slice(-32)
      return cache
    }
    /**
     * 第七轮修复（↔ F1a）：兜底态渲染窗口 = 请求窗口 ∩ 缓存覆盖——保证画出来的每一格
     * 都有 Host 数据；覆盖不到的日期不画格（而不是画成 0 假装无用量）。多段相交时取
     * 跨度最大的连通片段（同跨度取更晚的一段）。无覆盖 → null（调用方只给提示）。
     */
    const heatCoverageCropOf = (request, intervals) => {
      const active = request !== null && typeof request === 'object' ? request : null
      if (active === null) return null
      let best = null
      for (const item of Array.isArray(intervals) ? intervals : []) {
        const from = Math.max(active.from, finiteOr(item?.from) ?? active.from)
        const to = Math.min(active.to, finiteOr(item?.to) ?? active.to)
        if (!(to > from)) continue
        const candidate = { from: startOfDay(from), to: startOfDay(to) }
        if (!(candidate.to > candidate.from)) continue
        if (best === null
          || candidate.to - candidate.from > best.to - best.from
          || (candidate.to - candidate.from === best.to - best.from && candidate.to > best.to)) best = candidate
      }
      return best
    }
    /** 缓存里落在窗口内的条目（heatCellsOf 再补零：缓存缺失日 = 真实零用量）。 */
    const heatCacheEntriesOf = (cache, window) => {
      const out = []
      if (cache === null || typeof cache !== 'object' || !(cache.days instanceof Map)) return out
      if (window === null || typeof window !== 'object') return out
      const fromKey = fmtDay(window.from)
      const toKey = fmtDay(window.to)
      for (const [key, day] of cache.days) {
        if (key < fromKey || key >= toKey) continue
        out.push({ d: key, tokens: day.tokens, requests: day.requests })
      }
      return out
    }
    /** 覆盖区间的总跨度（min from / max to）——请求窗口与覆盖完全不相交时用它说明
     *  「Host 实际给了哪一段」；无覆盖 → null。 */
    const heatCoverageSpanOf = (intervals) => {
      let from
      let to
      for (const item of Array.isArray(intervals) ? intervals : []) {
        const itemFrom = finiteOr(item?.from)
        const itemTo = finiteOr(item?.to)
        if (itemFrom === undefined || itemTo === undefined || !(itemTo > itemFrom)) continue
        if (from === undefined || itemFrom < from) from = itemFrom
        if (to === undefined || itemTo > to) to = itemTo
      }
      return from === undefined || to === undefined ? null : { from, to }
    }
    /**
     * snap.heatmap（仅含数据日）+ 窗口 → 完整逐日日格（前端补零）：窗口由
     * heatWindowOf 决定（快照优先，来自热力图独立范围；缺字段回退该范围本地推算，
     * 再无区间回退最近 12 个月），与 Host buildHeatmap 同口径。按半开窗口铺满
     * 日历日：本窗口触及的日历日全出格（首日从 0 时算、末日按 to 是否 0 点决定
     * 是否计入），逆/零宽窗口得 0 格。tokens 仅在窗口内非零日上做四分位分档：
     * 1..4 档取单一蓝色相由浅到深的色阶，0 档 = 当日无消耗 → 不填色（仅细描边）。
     * col/row 按周一打头布局。
     */
    const heatCellsOf = (entries, heatWindow) => {
      const { from, to, clamped } = heatWindow
      const byDay = new Map()
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry !== null && typeof entry === 'object' && typeof entry.d === 'string') byDay.set(entry.d, entry)
      }
      const days = []
      const startDay = startOfDay(from)
      const toDay = startOfDay(to)
      const endDay = toDay === to ? toDay : addDays(toDay, 1)
      // 零宽/逆窗口（Host 会把全未来区间归一化成 from === to）不铺任何格子。
      for (let time = startDay; to > from && time < endDay && days.length < HEAT_MAX_DAYS; time = addDays(time, 1)) {
        const key = fmtDay(time)
        const entry = byDay.get(key)
        days.push({ key, tokens: Math.max(0, entry?.tokens ?? 0), requests: Math.max(0, entry?.requests ?? 0) })
      }
      const values = days.map((day) => day.tokens).filter((value) => value > 0).sort((a, b) => a - b)
      const { thresholds, levelOf } = heatThresholdsOf(values)
      const offset = (new Date(startDay).getDay() + 6) % 7
      // 第七轮：格子尺寸/间距按窗口天数分档（见 heatSizeTierOf），标签、画布宽与行高同步。
      const metrics = heatSizeTierOf(days.length)
      let cols = 0
      for (let i = 0; i < days.length; i += 1) {
        days[i].col = Math.floor((i + offset) / 7)
        days[i].row = (i + offset) % 7
        days[i].level = levelOf(days[i].tokens)
        if (days[i].col + 1 > cols) cols = days[i].col + 1
      }
      // 月份标签：窗口内每个自然月的首格标一次。起始月不完整（不是 1 号起）且后面还有
      // 其他月份时，把标签位让给紧随其后的完整月份——半年/一年视图不再因 5 月占位而丢 6 月。
      // 标签按估算宽度避让：挤不下先退成「仅月份」，仍挤才跳过且不占用后续月份位；首标签只在
      // 窗口跨度 > 90 天或跨年时带年份（短窗口的「11月」更窄，不容易被 SVG 视口裁掉）。
      const months = []
      let monthSeen = ''
      for (const day of days) {
        const month = day.key.slice(0, 7)
        if (month === monthSeen) continue
        monthSeen = month
        months.push({ month, day })
      }
      // 窗口首月不是从 1 号开始 → 视为不完整月份，只有在它是唯一月份时才给它标签。
      const firstIsPartial = days.length > 0 && days[0].key.slice(8, 10) !== '01'
      const candidates = firstIsPartial && months.length > 1 ? months.slice(1) : months
      const startYear = days.length > 0 ? Number(days[0].key.slice(0, 4)) : 0
      const labels = []
      let lastRight = -Infinity
      let lastLabelYear = null
      for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]
        const parts = candidate.day.key.split('-')
        const monthDate = new Date(Number(parts[0]), Number(parts[1]) - 1, 1)
        const monthOnly = heatMonthName(monthDate)
        const yearChanged = lastLabelYear !== null && monthDate.getFullYear() !== lastLabelYear
        const withYear = labels.length === 0
          ? (monthDate.getFullYear() !== startYear || days.length > 90)
          : (monthDate.getMonth() === 0 || yearChanged)
        // 左起至少留 4px：HEAT_LEFT 收窄时标签也不会贴死左边界（首标签靠左锚定，左侧不裁）。
        const columnX = Math.max(4, HEAT_LEFT + candidate.day.col * metrics.pitch)
        // 右邻月份首格的 x：标签若顶到它就跟它错开几像素（左移最多到 4px），既不丢月也不压字。
        const nextX = index + 1 < candidates.length
          ? Math.max(4, HEAT_LEFT + candidates[index + 1].day.col * metrics.pitch)
          : Infinity
        // 避让阶梯：完整标签留 4px → 仅月份留 4px → 完整标签紧贴 → 仅月份紧贴；四档都
        // 放不下才跳过，且不占用后续月份的位置（跳过但不消费该月）。
        const variants = withYear ? [parts[0] + ' ' + monthOnly, monthOnly] : [monthOnly]
        const attempts = [
          ...variants.map((text) => ({ text, gap: HEAT_LABEL_GAP })),
          ...variants.map((text) => ({ text, gap: 0 })),
        ]
        let placed = null
        for (const attempt of attempts) {
          const width = heatTextWidth(attempt.text)
          let x = columnX
          if (x + width + attempt.gap > nextX) x = Math.max(4, nextX - width - attempt.gap)
          if (x < lastRight + attempt.gap) continue
          placed = { x, width, text: attempt.text }
          break
        }
        if (placed === null) continue
        labels.push({ key: candidate.month, x: placed.x, text: placed.text, width: placed.width })
        lastRight = placed.x + placed.width
        lastLabelYear = monthDate.getFullYear()
      }
      // 画布宽度取「日格宽」与「最右标签宽」的较大者：短窗口（当日/昨天/本周）的
      // 月份标签因此完整落在视口内，不再被根 <svg> 的默认 overflow:hidden 裁成「202」。
      const gridWidth = HEAT_LEFT + cols * metrics.pitch + 4
      const labelRight = labels.reduce((right, label) => Math.max(right, label.x + label.width), 0)
      return {
        days, labels, clamped, metrics,
        // 第四轮图例用：四分位分档阈值（无正用量日时 null），供各档 token 区间文案。
        bounds: values.length > 0 ? { thresholds } : null,
        width: Math.max(gridWidth, labelRight + 4),
        height: HEAT_TOP + 7 * metrics.pitch + 4,
      }
    }
    /** 某一天所在周的周一（本地日历，周一打头）。 */
    const heatWeekStartOf = (dayKey) => {
      const parts = dayKey.split('-')
      const date = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]))
      return fmtDay(addDays(date.getTime(), -((date.getDay() + 6) % 7)))
    }
    /**
     * 周维度热力图（第十轮）：把已经补零的逐日日格按「周一打头」聚合成一行周格，
     * 每格 token/请求数取该周合计，分档仍用同一套四分位。
     * 返回结构与 heatCellsOf 一致（days/labels/metrics/bounds/width/height），
     * 渲染层因此可以按同一套代码画日视图或周视图。
     *
     * 每个周格携带两种区间：
     * - fromDay/toDay：**窗口内实际覆盖**的日子（tooltip / aria 用，边界周不会说谎）；
     * - pickFrom/pickTo：完整的一周（周一 ~ 周日，点选顶部时间筛选用）。
     */
    const heatWeekCellsOf = (dailyCells) => {
      const days = Array.isArray(dailyCells?.days) ? dailyCells.days : []
      const weeks = []
      const byWeek = new Map()
      for (const day of days) {
        const key = heatWeekStartOf(day.key)
        let week = byWeek.get(key)
        if (week === undefined) {
          const startTime = new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10))).getTime()
          week = {
            key, row: 0,
            fromDay: day.key, toDay: day.key,
            pickFrom: key, pickTo: fmtDay(addDays(startTime, 6)),
            tokens: 0, requests: 0, activeDays: 0,
          }
          byWeek.set(key, week)
          weeks.push(week)
        }
        week.tokens += day.tokens
        week.requests += day.requests
        week.toDay = day.key
        if (day.tokens > 0) week.activeDays += 1
      }
      const values = weeks.map((week) => week.tokens).filter((value) => value > 0).sort((a, b) => a - b)
      const { thresholds, levelOf } = heatThresholdsOf(values)
      const metrics = heatWeekSizeTierOf(weeks.length)
      for (let index = 0; index < weeks.length; index += 1) {
        weeks[index].col = index
        weeks[index].level = levelOf(weeks[index].tokens)
      }
      // 月份标签：每出现一个新月份就标一次（周按时间升序，天然有序）。
      const labels = []
      let lastRight = -Infinity
      let lastYear = null
      let monthSeen = ''
      for (const week of weeks) {
        const month = week.key.slice(0, 7)
        if (month === monthSeen) continue
        monthSeen = month
        const parts = month.split('-')
        const year = Number(parts[0])
        const monthDate = new Date(year, Number(parts[1]) - 1, 1)
        const text = labels.length === 0 || year !== lastYear || Number(parts[1]) === 1
          ? parts[0] + ' ' + heatMonthName(monthDate)
          : heatMonthName(monthDate)
        const width = heatTextWidth(text)
        const x = Math.max(4, HEAT_LEFT + week.col * metrics.pitch)
        if (x < lastRight + HEAT_LABEL_GAP) continue
        labels.push({ key: month, x, text, width })
        lastRight = x + width
        lastYear = year
      }
      const gridWidth = HEAT_LEFT + weeks.length * metrics.pitch + 4
      const labelRight = labels.reduce((right, label) => Math.max(right, label.x + label.width), 0)
      return {
        days: weeks, labels,
        clamped: dailyCells?.clamped === true,
        metrics,
        bounds: values.length > 0 ? { thresholds } : null,
        width: Math.max(gridWidth, labelRight + 4),
        // 单行周格 + 顶部月份标签；比日视图矮很多，不占垂直空间。
        height: HEAT_TOP + metrics.pitch + 4,
        granularity: 'week',
      }
    }
    /**
     * 热力图图例（第十一轮：10 档）：无色 = 无用量，随后 HEAT_LEVELS 个档位色块
     * （--uq-heat-1..10，由浅到深），下方一行列出各档 token 区间（紧凑值，title 给精确值）。
     * 档位区间由当前窗口的十分位阈值反推；某档不可达（阈值并列）或整个窗口无正用量时
     * 该档 title/aria 说明「暂无数据」。
     */
    const heatLevelRangeOf = (bounds, level) => {
      if (bounds === null || !Array.isArray(bounds.thresholds)) return null
      const thresholds = bounds.thresholds
      const from = level <= 1 ? 1 : thresholds[level - 2]
      const to = level >= HEAT_LEVELS ? undefined : thresholds[level - 1] - 1
      return { from, to }
    }
    const heatLevelTextOf = (t, bounds, level) => {
      const range = heatLevelRangeOf(bounds, level)
      if (range === null || (range.to !== undefined && range.to < range.from)) return t('heatNoData')
      const compactText = range.to === undefined
        ? t('heatRangeTop', { from: fmtTokensCompact(range.from) })
        : t('heatRange', { from: fmtTokensCompact(range.from), to: fmtTokensCompact(range.to) })
      // 第七轮修复（↔ RA-F2）：title/aria 里补千分位精确区间（可见档位行保持紧凑不拥挤）。
      const compactRange = range.to === undefined
        ? fmtTokensCompact(range.from) + '+' : fmtTokensCompact(range.from) + '–' + fmtTokensCompact(range.to)
      const exactRange = range.to === undefined
        ? fmtExact(range.from) + '+' : fmtExact(range.from) + '–' + fmtExact(range.to)
      const text = compactRange === exactRange
        ? compactText
        : compactText + t('parenOpen') + exactRange + t('parenClose')
      return t('heatLevelLabel', { n: level, range: text })
    }
    /**
     * 热力图图例（第十一轮）：一行色块（无色 + HEAT_LEVELS 档，统一描边同尺寸）+ 方向说明。
     * 各档 token 区间只在**色块的悬浮提示**（title）与 aria-label 里说明，不再单占一行可见文字
     * （原先那行「档位：1–55.3K · …」太长，已按要求移除）。
     * 某档不可达（阈值并列）或整个窗口无正用量时，该色块的提示是「暂无数据」。
     */
    const heatLegend = (t, bounds) => h('div', { className: 'uq-heat-legend' },
      h('span', { className: 'uq-heat-legend-item', role: 'img', title: t('heatNoUse'), 'aria-label': t('heatNoUse') },
        h('i', { className: 'uq-heat-swatch uq-heat-swatch-empty', 'aria-hidden': true }),
        h('span', null, t('heatNoUse'))),
      Array.from({ length: HEAT_LEVELS }, (_, index) => index + 1).map((level) => {
        const label = heatLevelTextOf(t, bounds, level)
        return h('span', {
          key: level, className: 'uq-heat-legend-item', role: 'img',
          title: label, 'aria-label': label,
        }, h('i', { className: 'uq-heat-swatch', style: { background: `var(--uq-heat-${level})` }, 'aria-hidden': true }))
      }),
      h('span', { className: 'uq-heat-legend-dir' }, t('heatScale')))
    /** 热力图范围选择（第六轮）：当月 / 最近三个月 / 最近半年 / 自定义（两个 date
     *  输入，起日 00:00 ~ 止日次日 00:00 半开；from ≥ to 前端拦截并提示）。它与顶部
     *  时间筛选相互独立，切换后由 Page 的 heatKey effect 立即重拉快照。
     *  打磨轮：自定义清空/非法时热力图按默认档「最近三个月」出图（按钮高亮与
     *  aria-pressed 都跟随生效档），自定义输入框保留以便继续修正，并给出回退提示。 */
    function HeatRangeBar({ t, heat, clampHint }) {
      if (heat === undefined || heat === null) return null
      const active = (id) => heat.preset === id
      return h('div', { className: 'uq-heat-range', role: 'group', 'aria-label': t('heatRangeLabel') },
        h('span', { className: 'uq-dim' }, t('heatRangeLabel')),
        h('div', { className: 'uq-heat-range-tabs' },
          HEAT_RANGE_PRESETS.map((preset) => h('button', {
            key: preset.id,
            className: 'uq-tab' + (active(preset.id) ? ' uq-tab-active' : ''),
            'aria-pressed': active(preset.id),
            onClick: () => heat.select(preset.id),
          }, t(preset.key)))),
        heat.custom && h('div', { className: 'uq-heat-range-custom' },
          h('input', {
            className: 'uq-input', type: 'date', value: heat.from, 'aria-label': t('timeFrom'),
            onChange: (event) => heat.setFrom(event.target.value),
          }),
          h('span', { className: 'uq-dim' }, '→'),
          h('input', {
            className: 'uq-input', type: 'date', value: heat.to, 'aria-label': t('timeTo'),
            onChange: (event) => heat.setTo(event.target.value),
          }),
          // 第三十三轮：区间超限的说明挪到「截至日期」输入框右侧（原来占标题行右侧）。
          typeof clampHint === 'string' && clampHint !== '' && h('span', { className: 'uq-note uq-heat-clamped' }, clampHint),
          h('span', { className: 'uq-dim uq-heat-range-hint' }, t('heatRangeHint')),
          heat.fallback && h('span', { className: 'uq-heat-range-hint uq-note' }, t('heatFallbackHint')),
          heat.error && h('span', { className: 'uq-time-error uq-heat-range-hint' }, t('heatRangeInvalid'))))
    }
    /** 热力图区块：横向滚动展示当前窗口日格。窗口优先取快照 heatmapWindow（Host 按
     *  独立的 hfrom/hto 下发），缺字段回退本区块自己的范围换算（heatWindowFor），
     *  与顶部时间筛选正交。第七轮：旧 Host 忽略 hfrom/hto 时按请求窗口本地切片补零
     *  （heatFallbackOf），格子尺寸按窗口长短分档，点击把顶部时间筛选切到该日。
     *  第七轮修复：兜底态渲染窗口裁到「请求窗口 ∩ 缓存覆盖」（heatCoverageCropOf），
     *  覆盖不到的日期不画格、只给一行说明覆盖范围的提示，不再把未覆盖日画成零用量；
     *  日级缓存（heatCacheMerge）让旧 Host 下点击某日导致窗口收窄时热力图不塌缩。
     *  空日不填色（fill:transparent + 1px 主题描边，仍可悬停），有数据日取
     *  --uq-heat-1..10（第十一轮：单一蓝色相由浅到深的 10 级）；标题下只有一行档位色图例，
     *  各档 token 区间只在该色块的 hover title / aria 里说明（不再有可见的档位文字行），
     *  窗口被 Host 截到 366 天时右上角小字提示，零宽窗口提示无日期；悬停日格显示统一
     *  多行浮层（日期 / tokens / 请求数 / 点击提示）。
     *  第七轮修复（↔ RA2-F1）：格子走 roving tabindex —— 整个网格只有 1 个 Tab 停靠点
     *  （heatFocusDay 那格 tabIndex=0，其余 -1）；方向键/Home/End 在 svg 容器上处理，
     *  移动后 effect 通过 [data-day] 把 DOM 焦点跟到新格子；Enter/Space 应用焦点日。
     *  默认焦点日 = 窗口内的今天，今天不在窗口则取窗口最后一天；越界时钳到窗口边缘。 */
    function HeatmapSvg({ t, entries, heatWindow, heat, grain, onGrainChange, onPickDay, onPickWeek, heatCache }) {
      const tipCtl = useChartTip()
      const heatRange = heat !== undefined && heat !== null && heat.range !== undefined ? heat.range : null
      /** 第七轮兜底：请求窗口与快照窗口不一致（旧 Host）时走本地路径。 */
      const fallback = useMemo(
        () => heatFallbackOf(heatWindow, heatRange, Date.now()),
        [heatWindow, heatRange],
      )
      /** 第七轮修复：本地路径下把渲染窗口裁到「请求窗口 ∩ 缓存覆盖」。 */
      const crop = useMemo(
        () => (fallback.mode === 'local' ? heatCoverageCropOf(fallback.window, heatCache?.coverage) : null),
        [fallback, heatCache],
      )
      /** 本地路径下从日级缓存取数（缓存缺失日才是真实零）；Host 路径以当前快照为准。 */
      const renderedEntries = useMemo(
        () => (fallback.mode === 'local' && crop !== null ? heatCacheEntriesOf(heatCache, crop) : entries),
        [fallback, crop, entries, heatCache],
      )
      const viewWindow = crop !== null
        ? { ...crop, clamped: fallback.window?.clamped === true }
        // 本地路径且完全没有覆盖：不铺任何格（不把未知日画成零），只给说明覆盖范围的提示。
        : fallback.mode === 'local'
          ? { from: 0, to: 0, clamped: false }
          : fallback.window ?? heatWindowOf(heatWindow, heatRange, Date.now())
      const dayCells = useMemo(
        () => heatCellsOf(renderedEntries, viewWindow),
        [renderedEntries, crop, fallback, heatWindow, heatRange],
      )
      /** 周维度：在已补零的日格上再聚合一层，渲染复用同一套格子结构。 */
      const isWeek = grain === 'week'
      const weekCells = useMemo(() => heatWeekCellsOf(dayCells), [dayCells])
      const cells = isWeek ? weekCells : dayCells
      const metrics = cells.metrics
      /** 日视图点格 → 应用该日；周视图点格 → 应用完整一周（周一 ~ 周日）。 */
      const pick = (cell) => {
        if (cell === null || cell === undefined) return
        if (isWeek) {
          if (typeof onPickWeek === 'function') onPickWeek(cell)
        } else if (typeof onPickDay === 'function') onPickDay(cell.key)
      }
      /** 第七轮修复（↔ RA2-F1）：roving tabindex 的焦点日（null = 还没移动过，用默认值）。 */
      const [heatFocusDay, setHeatFocusDay] = useState(null)
      const gridRef = useRef(null)
      const days = cells.days
      const todayKey = fmtDay(Date.now())
      /** 焦点日解析：在窗口内原样用；越界（快照刷新/切范围后原日消失）钳到窗口首/末；
       *  首次渲染用「窗口内的今天，否则窗口最后一天」。 */
      const focusDayKey = (() => {
        if (days.length === 0) return null
        if (heatFocusDay !== null && days.some((day) => day.key === heatFocusDay)) return heatFocusDay
        if (heatFocusDay !== null) return heatFocusDay < days[0].key ? days[0].key : days[days.length - 1].key
        return days.some((day) => day.key === todayKey) ? todayKey : days[days.length - 1].key
      })()
      /** 键盘移动后把 DOM 焦点跟到新格子（roving tabindex 的标准做法）。 */
      useEffect(() => {
        if (heatFocusDay === null) return
        const grid = gridRef.current
        if (grid === null || grid === undefined || typeof grid.querySelector !== 'function') return
        const target = grid.querySelector('[data-day="' + heatFocusDay + '"]')
        if (target === null || target === undefined || typeof target.focus !== 'function') return
        target.focus()
      }, [heatFocusDay])
      /** 网格容器上的键盘处理：←/→ 改一天、↑/↓ 改一周、Home/End 到首末、Enter/Space 应用。 */
      const onGridKeyDown = (event) => {
        const key = event?.key
        if (key === undefined || days.length === 0) return
        const prevent = () => { if (typeof event.preventDefault === 'function') event.preventDefault() }
        if (key === 'Enter' || key === ' ') {
          prevent()
          if (focusDayKey === null) return
          // 首次直接回车时把默认焦点日固化成状态，后续窗口变化仍能保持该焦点日。
          setHeatFocusDay(focusDayKey)
          pick(days.find((day) => day.key === focusDayKey))
          return
        }
        if (key === 'Home' || key === 'End') {
          prevent()
          setHeatFocusDay(key === 'Home' ? days[0].key : days[days.length - 1].key)
          return
        }
        // 日视图：←/→ 一天、↑/↓ 一周；周视图只有一行，四个方向都按「上一周 / 下一周」走。
        const step = isWeek
          ? key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : key === 'ArrowRight' || key === 'ArrowDown' ? 1 : 0
          : key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : key === 'ArrowUp' ? -7 : key === 'ArrowDown' ? 7 : 0
        if (step === 0) return
        prevent()
        const index = days.findIndex((day) => day.key === focusDayKey)
        const from = index < 0 ? days.length - 1 : index
        const next = Math.min(days.length - 1, Math.max(0, from + step))
        if (days[next].key !== focusDayKey) setHeatFocusDay(days[next].key)
      }
      /** 提示文案：本地路径下说明「Host 实际给了哪段数据」；无权判断覆盖时退回通用提示。 */
      const staleHint = (() => {
        if (fallback.mode !== 'local') return null
        if (crop === null) {
          // 请求窗口与覆盖完全不相交：用覆盖总跨度说明 Host 到底给了哪一段。
          const span = heatCoverageSpanOf(heatCache?.coverage)
          return span === null
            ? t('heatHostStale')
            : t('heatHostCoverage', { from: fmtDay(span.from), to: fmtDay(span.to - 1) })
        }
        if (crop.from === fallback.window.from && crop.to === fallback.window.to) return null
        return t('heatHostCoverage', { from: fmtDay(crop.from), to: fmtDay(crop.to - 1) })
      })()
      const gridLabel = days.length === 0
        ? t(isWeek ? 'chartHeatmapWeek' : 'chartHeatmap')
        : t(isWeek ? 'heatWeekGridLabel' : 'heatGridLabel', {
          from: isWeek ? days[0].fromDay : days[0].key,
          to: isWeek ? days[days.length - 1].toDay : days[days.length - 1].key,
        })
      return h('div', null,
        h('div', { className: 'uq-heat-head' },
          h('p', { className: 'uq-section-title' }, t('chartHeatmap')),
          // 第十轮：日 / 周维度切换（纯客户端聚合，不改 Host 请求）。
          h('div', { className: 'uq-seg' },
            [{ id: 'day', key: 'heatByDay' }, { id: 'week', key: 'heatByWeek' }].map((option) => h('button', {
              key: option.id,
              className: grain === option.id ? 'uq-seg-on' : '',
              'aria-pressed': grain === option.id,
              onClick: () => { if (typeof onGrainChange === 'function') onGrainChange(option.id) },
            }, t(option.key))))),
        staleHint !== null && h('p', { className: 'uq-note uq-heat-stale' }, staleHint),
        h(HeatRangeBar, { t, heat, clampHint: cells.clamped ? t('heatClampedHint') : '' }),
        heatLegend(t, cells.bounds),
        days.length === 0
          ? h('p', { className: 'uq-note' }, t('heatEmpty'))
          : h('div', null,
            tipHost(tipCtl,
              h('div', { className: 'uq-heat-wrap' },
                // 第七轮：容器用 role=group（而不是 role=img）——日格是可点击的 role=button
                // 控件，role=img 会把整棵子树对辅助技术折叠掉。
                // 第七轮修复（↔ RA2-F1）：整格用 roving tabindex，页内只有 1 个 Tab 停靠点；
                // 方向键/Home/End/Enter 统一在容器上处理（事件从聚焦格子冒泡上来）。
                h('svg', {
                  width: cells.width, height: cells.height, className: 'uq-heat-svg',
                  role: 'group', 'aria-label': gridLabel,
                  ref: gridRef, onKeyDown: onGridKeyDown,
                },
                  cells.labels.map((item) => h('text', { key: item.key, x: item.x, y: 12, className: 'uq-axis-text' }, item.text)),
                  days.map((day) => h('rect', {
                    key: day.key, x: HEAT_LEFT + day.col * metrics.pitch, y: HEAT_TOP + day.row * metrics.pitch,
                    width: metrics.cell, height: metrics.cell, rx: metrics.rx,
                    className: 'uq-heat-cell',
                    // roving tabindex：只有焦点日进 Tab 序列，其余 -1；data-day 供 effect 定位。
                    role: 'button', tabIndex: day.key === focusDayKey ? 0 : -1,
                    'data-day': day.key,
                    'aria-label': isWeek
                      ? t('heatWeekCellLabel', { from: day.fromDay, to: day.toDay, tokens: fmtTokensCompact(day.tokens), requests: fmt(day.requests) })
                      : t('heatCellLabel', {
                        day: day.key, tokens: fmtTokensCompact(day.tokens), requests: fmt(day.requests),
                      }),
                    // 0 档 = 当日无消耗：不填色（transparent 仍可命中悬停），仅留细描边让空网格可辨识。
                    fill: day.level > 0 ? `var(--uq-heat-${day.level})` : 'transparent',
                    stroke: 'var(--dsw-alias-border-l1)', strokeWidth: 1,
                    // 鼠标点击仍按原逻辑应用区间，同时把焦点日挪到该格。
                    onClick: () => { setHeatFocusDay(day.key); pick(day) },
                    onFocus: () => setHeatFocusDay(day.key),
                    onMouseMove: (event) => tipCtl.show(
                      event,
                      // 周视图标题给完整一周（周一 ~ 周日）；日视图仍是那一天的日期。
                      isWeek ? day.pickFrom + ' ~ ' + day.pickTo : day.key,
                      [
                        // 边界周被窗口裁掉时，补一行说明「实际只有哪几天有数据」。
                        ...(isWeek && (day.fromDay !== day.pickFrom || day.toDay !== day.pickTo)
                          ? [{ label: t('heatWeekCovered'), value: day.fromDay + ' ~ ' + day.toDay }]
                          : []),
                        tipTokenRow(t, t('chartMetricTokens'), day.tokens),
                        { label: t('colRequests'), value: fmt(day.requests) },
                        // 点击行为不同：日格切到该日，周格切到整周。
                        { label: isWeek ? t('heatWeekClickHint') : t('heatClickHint'), value: '' },
                      ]),
                  })))))),
            h('p', { className: 'uq-note uq-heat-grid-hint' }, t(isWeek ? 'heatWeekGridHint' : 'heatGridHint')))
    }

    /** 第七轮：走势图已移除，页签只剩 柱状/折线/饼图（热力图常驻页签之下）。 */
    const CHART_TABS = [
      { id: 'bar', key: 'chartBar' },
      { id: 'line', key: 'chartLine' },
      { id: 'pie', key: 'chartPie' },
    ]
    const PIE_DIMS = [
      { id: 'model', key: 'chartDimModel' },
      { id: 'provider', key: 'chartDimProvider' },
    ]

    /** 图表区模块：页签切换三种手写 SVG 图表，数据与聚合表同源（契约 §2.2）；
     * 第五轮柱状图按当日模型占比堆叠（图例与折线图共用 hidden 状态），
     * 热力图区块常驻页签之下，范围由 heat（独立的 heat 选择）决定。 */
    function ChartsPanel({ t, snap, chart, setChart, pieDim, setPieDim, drill, setDrill, hidden, onToggleModel, onSoloModel }) {
      const days = useMemo(
        () => [...(snap.dimensions?.day ?? [])].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
        [snap],
      )
      const pieRows = snap.dimensions?.[pieDim] ?? []
      const seg = (options, current, select) => h('div', { className: 'uq-seg' },
        options.map((option) => h('button', {
          key: option.id,
          className: current === option.id ? 'uq-seg-on' : '',
          onClick: () => select(option.id),
        }, t(option.key))))
      return h('div', null,
        h('div', { className: 'uq-tabs' },
          CHART_TABS.map((tab) => h('button', {
            key: tab.id,
            className: 'uq-tab' + (chart === tab.id ? ' uq-tab-active' : ''),
            onClick: () => setChart(tab.id),
          }, t(tab.key)))),
        chart === 'pie' && seg(PIE_DIMS, pieDim, (id) => { setPieDim(id); setDrill(null) }),
        chart === 'bar' && h(BarChartSvg, { t, days, hidden, onToggleModel, onSoloModel, label: t('moduleCharts') + ' · ' + t('chartBar') }),
        chart === 'line' && h(LineChartSvg, { t, days, hidden, onToggleModel, onSoloModel, label: t('moduleCharts') + ' · ' + t('chartLine') }),
        chart === 'pie' && h(PieChartSvg, {
          t, rows: pieRows, drill, canDrill: drill === null, onDrill: setDrill,
          label: t('moduleCharts') + ' · ' + t('chartPie'),
          labelOf: (row) => (pieDim === 'provider' ? providerLabelOf(t, row.label) : row.label),
        }))
    }

    // -----------------------------------------------------------------------
    // 功能 4 + 5：会话树（父对话自身 + 含子合计，可展开明细）与耗时/轮次/步骤
    // -----------------------------------------------------------------------

    /** 功能 5 耗时格式化（契约 §5.3）：<1 min 显示秒；<1 h 显示分:秒；否则小时.分（向下取整）。 */
    const fmtDuration = (t, ms) => {
      if (!Number.isFinite(ms) || ms < 0) return '—'
      if (ms < 60000) return t('durSec', { n: Math.floor(ms / 1000) })
      if (ms < 3600000) return t('durMinSec', { m: Math.floor(ms / 60000), s: pad2(Math.floor((ms % 60000) / 1000)) })
      return t('durHourMin', { h: Math.floor(ms / 3600000), m: pad2(Math.floor((ms % 3600000) / 60000)) })
    }
    const statsOf = (node) => (node !== null && typeof node === 'object' && node.stats !== null && typeof node.stats === 'object') ? node.stats : undefined
    /** 首末时间列取值（第四轮口径，t6 统一）：优先只认节点 self 桶的区间口径
     *  （Host t1 的 firstTime/lastTime）。区间内自身无用量 → self 桶缺这两个键 →
     *  该行显示「—」；子树区间见合计行的 node.total。第五轮起若整棵树都没有区间
     *  时间（Host 未提供），调用方切到 sessions[].stats 的终身首末事件戳。 */
    const spanOfNode = (node) => {
      const self = node !== null && typeof node === 'object' && node.self !== null && typeof node.self === 'object' ? node.self : {}
      return { first: finiteOr(self.firstTime), last: finiteOr(self.lastTime) }
    }
    /** 整棵树是否带区间口径时间（任一节点的 self/total 有 firstTime/lastTime 即视为
     *  Host 已提供）；false → 时间列降级到 sessions[].stats 的终身首末事件戳。
     *  sessionId 去重做环保护（契约 §4.2）。 */
    const treeHasRangeSpan = (nodes) => {
      const seen = new Set()
      const walk = (list) => (Array.isArray(list) ? list : []).some((node) => {
        if (node === null || typeof node !== 'object') return false
        const key = typeof node.sessionId === 'string' && node.sessionId !== '' ? node.sessionId : undefined
        if (key !== undefined) {
          if (seen.has(key)) return false
          seen.add(key)
        }
        const buckets = [node.self, node.total]
        if (buckets.some((bucket) => bucket !== null && typeof bucket === 'object'
          && (Number.isFinite(bucket.firstTime) || Number.isFinite(bucket.lastTime)))) return true
        return walk(node.children)
      })
      return walk(nodes)
    }
    /** 子树终身时间跨度（降级模式）：自身 + 全部后代 stats 的 firstEventAt 最小值 /
     *  lastEventAt 最大值；visited 环保护（契约 §4.2）。 */
    const lifetimeSpanOfTree = (node, statsOfNode) => {
      const out = { first: undefined, last: undefined }
      const visited = new Set()
      const walk = (current) => {
        if (current === null || typeof current !== 'object') return
        const key = typeof current.sessionId === 'string' && current.sessionId !== '' ? current.sessionId : undefined
        if (key !== undefined) {
          if (visited.has(key)) return
          visited.add(key)
        }
        const stats = statsOfNode(current)
        if (stats !== undefined) {
          if (Number.isFinite(stats.firstEventAt) && (out.first === undefined || stats.firstEventAt < out.first)) out.first = stats.firstEventAt
          if (Number.isFinite(stats.lastEventAt) && (out.last === undefined || stats.lastEventAt > out.last)) out.last = stats.lastEventAt
        }
        for (const child of (Array.isArray(current.children) ? current.children : [])) walk(child)
      }
      walk(node)
      return out
    }
    /** 会话行耗时文本：字段缺失 → 「—」；无首末事件戳的历史近似值标 ≈（契约 §5.2）。 */
    const fmtNodeDuration = (t, stats) => {
      if (stats === undefined || !Number.isFinite(stats.durationMs) || stats.durationMs < 0) return '—'
      const approx = !(Number.isFinite(stats.firstEventAt) && Number.isFinite(stats.lastEventAt))
      return (approx ? '≈' : '') + fmtDuration(t, stats.durationMs)
    }
    /** 子树统计求和（自身 + 全部后代；visited 环保护，契约 §4.2）。 */
    const sumTreeStats = (node, acc, visited, statsOfNode) => {
      if (visited.has(node.sessionId)) return acc
      visited.add(node.sessionId)
      const stats = statsOfNode(node)
      if (stats !== undefined) {
        if (Number.isFinite(stats.turns)) { acc.turns += stats.turns; acc.hasTurns = true }
        if (Number.isFinite(stats.steps)) { acc.steps += stats.steps; acc.hasSteps = true }
        if (Number.isFinite(stats.durationMs) && stats.durationMs >= 0) {
          acc.durationMs += stats.durationMs
          acc.hasDuration = true
          if (!(Number.isFinite(stats.firstEventAt) && Number.isFinite(stats.lastEventAt))) acc.approx = true
        }
      }
      for (const child of (Array.isArray(node.children) ? node.children : [])) sumTreeStats(child, acc, visited, statsOfNode)
      return acc
    }

    /** 递归渲染会话树行：父行 = ▸/▾ + 标题 + 自身消耗 + 合计（含 N 子对话）+ 三项统计
     *  + 两列首末时间（第四轮）；第五轮加会话跳转控件，并在 Host 未提供区间时间时
     *  把两列时间降级为 sessions[].stats 的终身首末事件戳（表头 † + 表下说明）。 */
    function treeRowElements({ t, node, depth, parentTotal, expanded, toggleExpand, visited, statsOfNode, sessionNav, fallbackTimes, sortNodes }) {
      if (node === null || typeof node !== 'object') return []
      const key = typeof node.sessionId === 'string' && node.sessionId !== '' ? node.sessionId : String(node.title ?? 'node') + ':' + depth
      if (visited.has(key)) return []
      visited.add(key)
      const children = Array.isArray(node.children) ? node.children : []
      const open = expanded.has(key)
      const selfTok = totalOf(node.self ?? {})
      const totalTok = node.total !== undefined && node.total !== null ? totalOf(node.total) : selfTok
      const title = typeof node.title === 'string' && node.title !== '' ? node.title : String(key).slice(0, 8)
      const stats = statsOfNode(node)
      const span = fallbackTimes
        ? { first: finiteOr(stats?.firstEventAt), last: finiteOr(stats?.lastEventAt) }
        : spanOfNode(node)
      const rows = []
      rows.push(h('tr', {
        key,
        className: 'uq-row',
        onClick: () => { if (children.length > 0) toggleExpand(key) },
        'aria-expanded': children.length > 0 ? open : undefined,
      },
        // 第六轮：子行不再回挂父对话名（只保留缩进/层级视觉），title 也只留自身标题。
        h('td', { className: 'uq-row-label', title },
          h('span', { className: 'uq-row-label-inner' },
            h('span', { className: 'uq-row-label-lead', style: { paddingLeft: depth * 16 + 'px' } },
              h(ExpandArrow, { open, leaf: children.length === 0 }),
              h('span', { className: 'uq-row-label-text' }, title)),
            h(OpenSessionButton, { t, targetId: node.sessionId, sessionNav }))),
        // 第十四轮：自身占比与子对话数不再画在行内，只在悬浮提示里说明。
        h('td', {
          title: fmtExact(selfTok) + (depth > 0 && parentTotal > 0
            ? ' · ' + t('colShare') + ': ' + pct(selfTok / parentTotal, 0) : ''),
        }, fmtTokensCompact(selfTok)),
        h('td', {
          title: fmtExact(totalTok) + (children.length > 0 ? ' · ' + t('treeChildren', { n: children.length }) : ''),
        }, h('b', null, fmtTokensCompact(totalTok))),
        h('td', { title: t('durHint') }, fmtNodeDuration(t, stats)),
        h('td', null, stats !== undefined && Number.isFinite(stats.turns) ? fmt(stats.turns) : '—'),
        h('td', null, stats !== undefined && Number.isFinite(stats.steps) ? fmt(stats.steps) : '—'),
        h('td', null, fmtDayMinute(span.first)),
        h('td', null, fmtDayMinute(span.last))))
      if (open && children.length > 0) {
        // 第十六轮：子对话与根节点用同一排序列（sortNodes 缺省时退化为原顺序）。
        const orderedChildren = typeof sortNodes === 'function' ? sortNodes(children) : children
        for (const child of orderedChildren) {
          rows.push(...treeRowElements({
            t, node: child, depth: depth + 1, parentTotal: totalTok,
            expanded, toggleExpand, visited, statsOfNode, sessionNav, fallbackTimes, sortNodes,
          }))
        }
        const acc = sumTreeStats(node, { turns: 0, steps: 0, durationMs: 0, hasTurns: false, hasSteps: false, hasDuration: false, approx: false }, new Set(), statsOfNode)
        // 子树合计行的时间列：区间口径取节点 total 桶（t1 的子树 min/max），与
        // 「合计（含子对话）」列同口径；降级模式取子树 stats 终身首末事件戳 min/max。
        const totalBucket = node.total !== undefined && node.total !== null && typeof node.total === 'object' ? node.total : {}
        const spanTotal = fallbackTimes
          ? lifetimeSpanOfTree(node, statsOfNode)
          : { first: finiteOr(totalBucket.firstTime), last: finiteOr(totalBucket.lastTime) }
        rows.push(h('tr', { key: key + ':subtotal', className: 'uq-subtotal' },
          // 第十四轮：「（含子对话）」不再画在行内，改为该单元格的悬浮提示。
          h('td', { className: 'uq-row-label', title: t('treeSubtreeTotal') + t('parenOpen') + t('treeInclWait') + t('parenClose') },
            h('span', { className: 'uq-row-label-inner' },
              h('span', { className: 'uq-row-label-lead', style: { paddingLeft: (depth + 1) * 16 + 'px' } },
                h('span', null, t('treeSubtreeTotal'))))),
          h('td', null, '—'),
          h('td', { title: fmtExact(totalTok) }, h('b', null, fmtTokensCompact(totalTok))),
          h('td', { title: t('durHint') }, acc.hasDuration ? (acc.approx ? '≈' : '') + fmtDuration(t, acc.durationMs) : '—'),
          h('td', null, acc.hasTurns ? fmt(acc.turns) : '—'),
          h('td', null, acc.hasSteps ? fmt(acc.steps) : '—'),
          h('td', null, fmtDayMinute(spanTotal.first)),
          h('td', null, fmtDayMinute(spanTotal.last))))
      }
      return rows
    }

    /**
     * 功能 4：会话树模块（第四轮并入聚合维度的「会话树」标签）。顶层仅根会话
     * （parentSession 为空的节点，服务端建树）；树数据缺失/为空 → 占位文字，
     * 不退化为平铺表（契约 §4.4）；展开状态为内存 state。第五轮：行内「跳转」
     * 跳转；整棵树都没有区间时间时降级为终身首末事件戳并加表头 † 与说明行。
     */
    function SessionTreePanel({ t, snap, expanded, toggleExpand, sessionNav }) {
      const roots = snap.sessionTree
      if (!Array.isArray(roots) || roots.length === 0) return h('p', { className: 'uq-note' }, t('treeEmpty'))
      // 统计 join：节点自带 stats 优先，否则按 sessionId 查快照 sessions[]（契约 §7.2）。
      // 口径（t6-RB-4 已定稿）：sessions[].stats 全部为终身口径——steps 由全量 lines 派生，
      // 与 turns/toolCalls 一致，不随时间区间收窄（见 docs/spec/requirements.md §6.2/§7.2）。
      const statsMap = new Map((snap.sessions ?? []).map((s) => [s.id, s.stats]))
      const statsOfNode = (node) => statsOf(node) ?? statsMap.get(node.sessionId)
      // 时间列降级检测（第五轮）：整棵树（任何节点的 self/total）都没有区间时间 →
      // Host 未提供区间口径，改显 sessions[].stats 的终身首末事件时间。
      const fallbackTimes = !treeHasRangeSpan(roots)
      /**
       * 第十六轮：会话树支持表头排序（默认合计降序，与原行为一致）。
       * 排序作用于**每一层兄弟节点**——根按列排序，展开后的子对话也按同一列排序，
       * 这样深层结构不会出现「父按金额排、子还按原顺序」的错乱感。
       */
      const [sort, setSort] = useState({ col: 'total', dir: -1 })
      const spanForSort = (node) => (fallbackTimes
        ? { first: finiteOr(statsOfNode(node)?.firstEventAt), last: finiteOr(statsOfNode(node)?.lastEventAt) }
        : spanOfNode(node))
      const sortValueOf = (node) => {
        const stats = statsOfNode(node)
        switch (sort.col) {
          case 'label': return String(node.title ?? node.sessionId ?? '')
          case 'self': return totalOf(node.self ?? {})
          case 'duration': return finiteOr(stats?.durationMs) ?? -1
          case 'turns': return finiteOr(stats?.turns) ?? -1
          case 'steps': return finiteOr(stats?.steps) ?? -1
          case 'firstTime': return finiteOr(spanForSort(node).first) ?? -1
          case 'lastTime': return finiteOr(spanForSort(node).last) ?? -1
          default: return node.total !== undefined && node.total !== null ? totalOf(node.total) : totalOf(node.self ?? {})
        }
      }
      const sortNodes = useCallback((list) => [...list].sort((left, right) => {
        const a = sortValueOf(left)
        const b = sortValueOf(right)
        const order = typeof a === 'string' ? a.localeCompare(b) : a - b
        return sort.dir * order
      }), [sort.col, sort.dir, fallbackTimes])
      const sorted = sortNodes(roots)
      const clickHeader = (id) => {
        // 第二十六轮：换列时一律从**倒序**开始（名称列也从 Z→A，不再先给升序）。
        setSort((prev) => prev.col === id ? { col: id, dir: -prev.dir } : { col: id, dir: -1 })
        setPage(0)
      }
      const visited = new Set()
      const bodyRows = []
      // 第十四轮分页：按「根会话」分页，每页 DIM_PAGE_SIZE 个根节点（子对话跟着父行走）。
      const [page, setPage] = useState(0)
      const pageCount = Math.max(1, Math.ceil(sorted.length / DIM_PAGE_SIZE))
      const current = Math.min(page, pageCount - 1)
      for (const node of sorted.slice(current * DIM_PAGE_SIZE, current * DIM_PAGE_SIZE + DIM_PAGE_SIZE)) {
        bodyRows.push(...treeRowElements({ t, node, depth: 0, parentTotal: 0, expanded, toggleExpand, visited, statsOfNode, sessionNav, fallbackTimes, sortNodes }))
      }
      const timeMark = fallbackTimes && h('span', { className: 'uq-time-mark', title: t('timeFallbackNote') }, t('timeFallbackMark'))
      /** 第十四轮：表头问号弹出的「该列口径说明」。 */
      const [hintKey, setHintKey] = useState(null)
      const toggleHint = useCallback((key) => {
        setHintKey((prev) => (prev === key ? null : key))
      }, [])
      return h('div', { className: 'uq-table-host' },
        h(ColHintPopover, { t, hintKey, onClose: setHintKey }),
        h('div', { className: 'uq-table-wrap' },
          h('table', { className: 'uq-table uq-table-fixed' },
            h('colgroup', null, TREE_COLUMNS.map((column) => h('col', { key: column.id, style: { width: column.width + 'px' } }))),
            h('thead', null, h('tr', null, TREE_COLUMNS.map((column) => h('th', {
              key: column.id,
              onClick: () => clickHeader(column.id),
              'aria-sort': sort.col === column.id ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined,
            },
              t(column.key),
              (column.id === 'firstTime' || column.id === 'lastTime') && timeMark,
              sort.col === column.id ? (sort.dir === 1 ? ' ▲' : ' ▼') : '',
              // 第十四轮：带 hint 的列在表头挂问号，点击弹出该列口径说明（不触发排序）。
              column.hint !== undefined && h(ColHintButton, {
                t, hintKey: column.hint, open: hintKey === column.hint, onToggle: toggleHint,
              }))))),
            h('tbody', null,
              bodyRows,
              fillerRowsOf({
                keyPrefix: 'tree-filler:',
                columnCount: TREE_COLUMNS.length,
                withButton: true,
                // 第十六轮：不足一页也补满。
                count: DIM_PAGE_SIZE - bodyRows.length,
              })))),
        h(Pager, { t, page: current, pageCount, total: sorted.length, onPage: setPage }),
        fallbackTimes && h('p', { className: 'uq-note uq-time-fallback' }, t('timeFallbackNote')))
    }

    function toLocalInput(epoch) {
      if (!Number.isFinite(epoch) || epoch <= 0) return ''
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }

    /** 从已有的手工配置生成一张卡片的编辑草稿。 */
    function providerDraftOf(manual) {
      const windows = {}
      for (const winId of ['5h', '7d', 'month']) {
        const win = manual?.windows?.[winId] ?? {}
        windows[winId] = {
          limit: win.limit !== undefined ? String(win.limit) : '',
          resetAt: win.resetAt !== undefined ? toLocalInput(win.resetAt) : '',
          kind: win.kind ?? 'rolling',
          hidden: win.hidden === true,
        }
      }
      // 第三十五轮：声明式额度规则草稿（URL 多行文本 + 每窗口 mode/used/cap/reset）。
      const rule = manual?.quotaRule
      const ruleWindows = {}
      for (const winId of ['5h', '7d', 'month']) {
        const entry = rule?.windows?.[winId]
        ruleWindows[winId] = {
          enabled: entry !== undefined,
          mode: entry?.mode ?? 'ratio',
          used: entry?.used ?? '',
          cap: entry?.cap ?? '',
          reset: entry?.reset ?? '',
        }
      }
      return {
        hidden: manual?.hidden === true,
        windows,
        urlsText: Array.isArray(rule?.urls) ? rule.urls.join('\n') : '',
        keyRef: typeof rule?.keyRef === 'string' ? rule.keyRef : '',
        ruleWindows,
      }
    }

    /** 规则草稿 → 保存用的 quotaRule（没有 URL 或没有任何窗口时返回 undefined）。 */
    const quotaRuleOf = (draft) => {
      const urls = String(draft.urlsText ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
      const windows = {}
      for (const [winId, entry] of Object.entries(draft.ruleWindows ?? {})) {
        if (entry.enabled !== true) continue
        if (String(entry.used ?? '').trim() === '') continue
        if (entry.mode === 'usedOverCap' && String(entry.cap ?? '').trim() === '') continue
        windows[winId] = {
          mode: entry.mode,
          used: String(entry.used).trim(),
          ...(entry.mode === 'usedOverCap' ? { cap: String(entry.cap).trim() } : {}),
          ...(String(entry.reset ?? '').trim() !== '' ? { reset: String(entry.reset).trim() } : {}),
        }
      }
      if (urls.length === 0 || Object.keys(windows).length === 0) return undefined
      return {
        urls,
        windows,
        ...(String(draft.keyRef ?? '').trim() !== '' ? { keyRef: String(draft.keyRef).trim() } : {}),
      }
    }

    /** 探测一个 URL：Host 侧只发 GET、带凭据库里对应的 key、响应体截断后原样返回。 */
    const probeUrl = async (url, keyRef) => {
      const response = await fetch(PROBE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url, keyRef }),
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response.json()
    }

    /**
     * 卡片内联配置（第九轮）：把原先集中在页尾设置区的「每供应商」配置搬进卡片本身。
     * 点卡片标题行的「配置」就地展开，改完点「保存这张卡片」只提交这一张。
     */
    function ProviderEditor({ t, manual, onSave, onClose }) {
      const [draft, setDraft] = useState(() => providerDraftOf(manual))
      const [saving, setSaving] = useState('')
      const [limitError, setLimitError] = useState('')
      /** 第三十五轮：探测结果（按 URL 顺序展示状态码 + 原始片段）。 */
      const [probes, setProbes] = useState([])
      const [probing, setProbing] = useState(false)
      const setWindow = (winId, field, value) => {
        setDraft((prev) => ({
          ...prev,
          windows: { ...prev.windows, [winId]: { ...prev.windows[winId], [field]: value } },
        }))
      }
      const setRuleWindow = (winId, field, value) => {
        setDraft((prev) => ({
          ...prev,
          ruleWindows: { ...prev.ruleWindows, [winId]: { ...prev.ruleWindows[winId], [field]: value } },
        }))
      }
      /** 探一遍 urlsText 里的每个地址：串行，避免同时打爆对方接口。 */
      const runProbe = async () => {
        const urls = String(draft.urlsText ?? '').split('\n').map((line) => line.trim()).filter((line) => line !== '')
        if (urls.length === 0) return
        setProbing(true)
        const results = []
        for (const url of urls) {
          try {
            results.push(await probeUrl(url, String(draft.keyRef ?? '').trim()))
          } catch (error) {
            results.push({ url, status: 0, error: String(error?.message ?? error) })
          }
          setProbes([...results])
        }
        setProbing(false)
      }
      const submit = async () => {
        // 提交前先校验：非数字上限会被 Host 当成 null 静默丢弃（DEF-11）。
        const invalid = []
        const windows = {}
        for (const [winId, win] of Object.entries(draft.windows)) {
          const out = {}
          if (win.limit.trim() !== '') {
            const limit = Number(win.limit)
            if (!Number.isFinite(limit) || limit <= 0) {
              invalid.push(t(WINDOW_LABEL_KEYS[winId]))
              continue
            }
            out.limit = limit
          }
          if (win.resetAt !== '') {
            const at = new Date(win.resetAt).getTime()
            if (!Number.isNaN(at)) out.resetAt = at
          }
          if (win.kind === 'rolling' || win.kind === 'fixed') out.kind = win.kind
          if (win.hidden === true) out.hidden = true
          if (Object.keys(out).length > 0) windows[winId] = out
        }
        if (invalid.length > 0) {
          setLimitError(t('settingsLimitInvalid', { fields: invalid.join(', ') }))
          return
        }
        setLimitError('')
        setSaving('…')
        try {
          await onSave({
            ...(draft.hidden ? { hidden: true } : {}),
            windows,
            // 第三十五轮：声明式规则（没有填就不写这个键，保持旧配置形状）。
            ...(quotaRuleOf(draft) !== undefined ? { quotaRule: quotaRuleOf(draft) } : {}),
          })
          setSaving('ok')
        } catch (error) {
          setSaving(String(error?.message ?? error))
        }
      }
      return h('div', { className: 'uq-editor' },
        h('label', { className: 'uq-note', style: { display: 'block', cursor: 'pointer' } },
          h('input', {
            type: 'checkbox',
            checked: draft.hidden !== true,
            onChange: (event) => setDraft((prev) => ({ ...prev, hidden: !event.target.checked })),
          }),
          ' ', t('settingsCardVisible')),
        ['5h', '7d', 'month'].map((winId) => h('div', { className: 'uq-editor-window', key: winId },
          h('div', { className: 'uq-field' },
            h('span', null, t(WINDOW_LABEL_KEYS[winId])),
            h('input', {
              className: 'uq-input', type: 'number', min: '0', placeholder: t('settingsLimit'),
              value: draft.windows[winId].limit,
              onChange: (event) => setWindow(winId, 'limit', event.target.value),
            }),
            h('input', {
              className: 'uq-input', type: 'datetime-local', step: 1,
              value: draft.windows[winId].resetAt,
              onChange: (event) => setWindow(winId, 'resetAt', event.target.value),
            }),
            h('select', {
              className: 'uq-input',
              value: draft.windows[winId].kind,
              onChange: (event) => setWindow(winId, 'kind', event.target.value),
            },
              h('option', { value: 'rolling' }, t('kindRolling')),
              h('option', { value: 'fixed' }, t('kindFixed')))),
          h('label', { className: 'uq-note', style: { display: 'block', cursor: 'pointer' } },
            h('input', {
              type: 'checkbox',
              checked: draft.windows[winId].hidden !== true,
              onChange: (event) => setWindow(winId, 'hidden', !event.target.checked),
            }),
            ' ', t('settingsWindowVisible')))),
        /**
         * 第三十五轮：额度接口 + 声明式字段映射。
         * 有了它，接一家新供应商不用改 index.js：填 URL、点探测、照响应填字段路径即可。
         */
        h('div', { className: 'uq-editor-rule' },
          h('p', { className: 'uq-note' }, t('ruleHint')),
          h('div', { className: 'uq-field' },
            h('span', null, t('ruleUrls')),
            h('textarea', {
              className: 'uq-input uq-rule-urls', rows: 3, placeholder: 'https://api.example.com/v1/billing/credits',
              value: draft.urlsText,
              onChange: (event) => setDraft((prev) => ({ ...prev, urlsText: event.target.value })),
            })),
          h('div', { className: 'uq-field' },
            h('span', null, t('ruleKeyRef')),
            h('input', {
              className: 'uq-input', placeholder: 'COMMAND_CODE_GOAT_API_KEY',
              value: draft.keyRef,
              onChange: (event) => setDraft((prev) => ({ ...prev, keyRef: event.target.value })),
            })),
          h('div', { className: 'uq-editor-actions' },
            h('button', {
              className: 'uq-btn', disabled: probing, 'aria-busy': probing,
              onClick: () => { void runProbe() },
            }, probing ? t('ruleProbing') : t('ruleProbe'))),
          probes.length > 0 && h('div', { className: 'uq-probe-list', role: 'list' },
            probes.map((probe, index) => h('details', { className: 'uq-probe', key: index, role: 'listitem' },
              h('summary', null,
                h('span', { className: 'uq-probe-url' }, probe.url),
                ' ',
                h('b', { className: probe.ok ? 'uq-probe-ok' : 'uq-probe-bad' },
                  probe.error !== undefined ? t('ruleProbeFailed') : 'HTTP ' + probe.status),
                probe.truncated === true && h('span', { className: 'uq-dim' }, ' ' + t('ruleProbeTruncated'))),
              h('pre', { className: 'uq-probe-body' }, probe.error !== undefined ? String(probe.error) : String(probe.body ?? '')))))),
          ['5h', '7d', 'month'].map((winId) => h('div', { className: 'uq-editor-window', key: 'rule-' + winId },
            h('label', { className: 'uq-note', style: { display: 'block', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: draft.ruleWindows[winId].enabled === true,
                onChange: (event) => setRuleWindow(winId, 'enabled', event.target.checked),
              }),
              ' ', t('ruleWindowEnabled', { window: t(WINDOW_LABEL_KEYS[winId]) })),
            draft.ruleWindows[winId].enabled === true && h('div', { className: 'uq-field' },
              h('select', {
                className: 'uq-input',
                value: draft.ruleWindows[winId].mode,
                onChange: (event) => setRuleWindow(winId, 'mode', event.target.value),
              },
                h('option', { value: 'ratio' }, t('ruleModeRatio')),
                h('option', { value: 'percent' }, t('ruleModePercent')),
                h('option', { value: 'usedOverCap' }, t('ruleModeUsedOverCap'))),
              h('input', {
                className: 'uq-input', placeholder: t('ruleFieldUsed'),
                value: draft.ruleWindows[winId].used,
                onChange: (event) => setRuleWindow(winId, 'used', event.target.value),
              }),
              draft.ruleWindows[winId].mode === 'usedOverCap' && h('input', {
                className: 'uq-input', placeholder: t('ruleFieldCap'),
                value: draft.ruleWindows[winId].cap,
                onChange: (event) => setRuleWindow(winId, 'cap', event.target.value),
              }),
              h('input', {
                className: 'uq-input', placeholder: t('ruleFieldReset'),
                value: draft.ruleWindows[winId].reset,
                onChange: (event) => setRuleWindow(winId, 'reset', event.target.value),
              })))),
        h('div', { className: 'uq-editor-actions' },
          h('button', { className: 'uq-btn uq-btn-primary', onClick: submit }, t('editorSave')),
          h('button', { className: 'uq-btn', onClick: onClose }, t('editorClose')),
          saving === 'ok' && h('span', { className: 'uq-note' }, t('settingsSaved')),
          saving !== '' && saving !== 'ok' && saving !== '…' && h('span', { className: 'uq-error-text' }, t('settingsSaveFail', { message: saving })),
          limitError !== '' && h('span', { className: 'uq-error-text' }, limitError)))
    }

    /** 配额网格末尾的「新增供应商」瓦片：填 id 即注册一张新卡片。 */
    function AddProviderTile({ t, onAdd }) {
      const [name, setName] = useState('')
      const [error, setError] = useState('')
      const add = async () => {
        const id = name.trim()
        if (id === '') return
        setError('')
        try {
          await onAdd(id)
          setName('')
        } catch (err) {
          setError(String(err?.message ?? err))
        }
      }
      return h('div', { className: 'uq-provider uq-add-tile' },
        h('div', { className: 'uq-provider-head' },
          h('span', { className: 'uq-provider-name' }, t('settingsAddProvider'))),
        h('p', { className: 'uq-note' }, t('settingsAddProviderHint')),
        h('div', { className: 'uq-editor-actions' },
          h('input', {
            className: 'uq-input', style: { width: '140px' }, placeholder: t('settingsAddProviderPlaceholder'),
            value: name,
            onChange: (event) => setName(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); void add() } },
          }),
          h('button', { className: 'uq-btn', onClick: add }, t('settingsAddProviderBtn'))),
        error !== '' && h('span', { className: 'uq-error-text' }, error))
    }

    /** 面板标题行的「推断规则」弹层：卡片化之后唯一还留在卡片外的全局配置。 */
    function RulesPopover({ t, rulesText, onSave, onClose }) {
      const [text, setText] = useState(rulesText)
      const [saving, setSaving] = useState('')
      const submit = async () => {
        const providerRules = []
        for (const line of text.split('\n')) {
          const match = line.match(/^\s*(.+?)\s*=>\s*(.+?)\s*$/)
          if (match) providerRules.push({ pattern: match[1], provider: match[2] })
        }
        setSaving('…')
        try {
          await onSave(providerRules)
          setSaving('ok')
        } catch (error) {
          setSaving(String(error?.message ?? error))
        }
      }
      return h('div', { className: 'uq-popover' },
        h('p', { className: 'uq-note', style: { fontWeight: 600 } }, t('settingsRules')),
        h('p', { className: 'uq-note' }, t('settingsRulesHint')),
        h('textarea', {
          className: 'uq-textarea',
          value: text,
          onChange: (event) => setText(event.target.value),
        }),
        h('div', { className: 'uq-editor-actions' },
          h('button', { className: 'uq-btn uq-btn-primary', onClick: submit }, t('settingsSave')),
          h('button', { className: 'uq-btn', onClick: onClose }, t('settingsClose')),
          saving === 'ok' && h('span', { className: 'uq-note' }, t('settingsSaved')),
          saving !== '' && saving !== 'ok' && saving !== '…' && h('span', { className: 'uq-error-text' }, t('settingsSaveFail', { message: saving }))))
    }

    function PanelIcon({ size }) {
      const edge = size ?? 16
      return h('svg', { viewBox: '0 0 24 24', width: edge, height: edge, 'aria-hidden': true, style: { display: 'block' } },
        h('rect', { x: 3, y: 14, width: 4, height: 7, rx: 1, fill: 'currentColor', opacity: 0.5 }),
        h('rect', { x: 9.5, y: 9, width: 4, height: 12, rx: 1, fill: 'currentColor', opacity: 0.75 }),
        h('rect', { x: 16, y: 4, width: 4, height: 17, rx: 1, fill: 'currentColor' }))
    }

    // -----------------------------------------------------------------------
    // Page
    // -----------------------------------------------------------------------

    /** 聚合维度标签：第四轮把原独立「会话树」模块并入为第六个标签（tree）。 */
    const DIM_TABS = [
      { id: 'day', key: 'dimDay' },
      { id: 'month', key: 'dimMonth' },
      { id: 'model', key: 'dimModel' },
      { id: 'provider', key: 'dimProvider' },
      { id: 'session', key: 'dimSession' },
      { id: 'tree', key: 'dimTree' },
    ]

    function Page(props) {
      const { t, loadSnapshot, loadQuota, loadConfig, saveConfig, loadRecent, resolveUiWorkspace, openWorkspaceSession } = props
      const [snap, setSnap] = useState(null)
      const [quota, setQuota] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [failed, setFailed] = useState(false)
      const [dim, setDim] = useState('day')
      const [sort, setSort] = useState({ col: 'total', dir: -1 })
      const [expanded, setExpanded] = useState(() => new Set())
      const [editingId, setEditingId] = useState(null)
      /** 面板标题行的「推断规则」弹层开关（卡片化后唯一还留在卡片外的全局配置）。 */
      const [rulesOpen, setRulesOpen] = useState(false)
      /** 功能 1：模块折叠状态（localStorage 持久化，刷新数据不触碰）。 */
      const [collapsed, setCollapsed] = useState(readCollapsed)
      /** 当前会话（第五轮修复 RB5-F1）：由 uiWorkspace 的会话选择快照判定，不依赖
       *  页面 URL；变量名沿用 sid，仍用于会话跳转按钮的「当前会话」判定。 */
      const resolveWorkspace = typeof resolveUiWorkspace === 'function' ? resolveUiWorkspace : () => undefined
      const openSession = typeof openWorkspaceSession === 'function' ? openWorkspaceSession : () => false
      const uiWorkspace = resolveWorkspace()
      const sid = currentSessionIdOf(uiWorkspace)
      /** 会话跳转（第五轮修复 RB5-F1）：DSH 客户端导航，服务缺失时控件禁用并提示。 */
      const sessionNav = {
        available: typeof uiWorkspace?.openSession === 'function',
        currentId: sid,
        open: openSession,
      }
      /** Latest refresh cycle, exposed to the countdown expiry callback (DEF-8). */
      const tickRef = useRef(() => {})
      const lastExpireRefresh = useRef(0)
      const lastRangeKey = useRef(null)
      const lastHeatKey = useRef(null)
      /** 第七轮修复（↔ F1b）：热力图日级缓存——旧 Host 忽略 hfrom/hto 时按「请求窗口 ∩
       *  缓存覆盖」渲染；点击某日让 Host 只回 1 天窗口时不再塌缩成单格。Host 升级后
       *  渲染走快照路径，缓存只作后备（不参与正确性）。 */
      const heatCacheRef = useRef(null)
      if (heatCacheRef.current === null) heatCacheRef.current = heatCacheInit()

      const refreshConfig = useCallback(() => {
        loadConfig().then(setCfg).catch(() => {})
      }, [loadConfig])

      /**
       * 第十一轮：取消自动轮询，改为用户点「刷新」才拉数据。
       * tickRef 在首次挂载的 effect 里赋值，点击时若无（挂载尚未完成）也只是空转。
       */
      const [refreshing, setRefreshing] = useState(false)
      const refreshNow = useCallback(() => {
        setRefreshing(true)
        Promise.resolve(tickRef.current())
          .catch(() => { /* tick 内部已落 failed 态，这里只负责收起按钮忙态 */ })
          .finally(() => setRefreshing(false))
      }, [])

      /** 卡片保存只需要刷新配额区（隐藏/显示立即生效），不必等下一轮全量刷新。 */
      const refreshQuota = useCallback(() => {
        loadQuota().then(setQuota).catch(() => {})
      }, [loadQuota])

      /** 当前配置的其余部分原样带回：Host 的 POST 是整份替换，不能只提交被改的那一块。 */
      const configBase = useCallback(() => ({
        providers: { ...(cfg?.config?.providers ?? {}) },
        providerRules: [...(cfg?.config?.providerRules ?? [])],
      }), [cfg])

      const saveProvider = useCallback(async (id, entry) => {
        if (cfg === null || cfg === undefined) throw new Error(t('configNotLoaded'))
        const base = configBase()
        const body = await saveConfig({ ...base, providers: { ...base.providers, [id]: entry } })
        // POST 直接回写刚保存的配置：比再发一次 GET 更早，避免连着保存两张卡片时
        // 第二张拿旧 cfg 当基线、把第一张的改动覆盖掉。
        if (body?.config !== undefined) setCfg((prev) => ({ ...(prev ?? {}), config: body.config }))
        else refreshConfig()
        refreshQuota()
      }, [cfg, configBase, saveConfig, refreshConfig, refreshQuota, t])

      const addProviderCard = useCallback(async (id) => {
        if (cfg === null || cfg === undefined) throw new Error(t('configNotLoaded'))
        const base = configBase()
        // provider 键本身就是注册标记：空 windows 即可让 Host 出一张卡。
        const body = await saveConfig({ ...base, providers: { ...base.providers, [id]: { windows: {} } } })
        if (body?.config !== undefined) setCfg((prev) => ({ ...(prev ?? {}), config: body.config }))
        else refreshConfig()
        refreshQuota()
      }, [cfg, configBase, saveConfig, refreshConfig, refreshQuota, t])

      const saveRules = useCallback(async (providerRules) => {
        if (cfg === null || cfg === undefined) throw new Error(t('configNotLoaded'))
        const base = configBase()
        const body = await saveConfig({ ...base, providerRules })
        if (body?.config !== undefined) setCfg((prev) => ({ ...(prev ?? {}), config: body.config }))
        else refreshConfig()
      }, [cfg, configBase, saveConfig, refreshConfig, t])

      const toggleEditor = useCallback((id) => {
        setEditingId((prev) => (prev === id ? null : id))
      }, [])

      /** 卡片快捷「移除」：只打隐藏标记，窗口配置与账本原样保留，随时可恢复。 */
      const removeProviderCard = useCallback((id) => {
        if (cfg === null || cfg === undefined) return
        const manual = cfg.config.providers?.[id] ?? { windows: {} }
        void saveProvider(id, { ...manual, hidden: true }).catch((error) => {
          // 一键按钮没有表单可以显示错误：失败时卡片不会消失，本身就是反馈。
          console.warn('usage-quota: 移除卡片失败', error)
        })
      }, [cfg, saveProvider])

      /** 与移除配对：去掉 hidden 标记即恢复卡片。 */
      const restoreProviderCard = useCallback((id) => {
        if (cfg === null || cfg === undefined) return
        const manual = cfg.config.providers?.[id] ?? { windows: {} }
        void saveProvider(id, { windows: manual.windows ?? {} }).catch((error) => {
          console.warn('usage-quota: 恢复卡片失败', error)
        })
      }, [cfg, saveProvider])

      /**
       * 第十三轮：最近请求明细改为「默认 10 条 + 底部再展示 N 条」。
       * 行数据统一走 /recent?rlimit=<已显示条数>（只回最新若干行），快照里不再携带；
       * N 由底部输入框自定义（默认 10，持久化），输入非法时保留上一次的有效值。
       */
      const [recentRows, setRecentRows] = useState([])
      const [recentTotal, setRecentTotal] = useState(0)
      const [recentShown, setRecentShown] = useState(RECENT_DEFAULT_SHOWN)
      const [recentLoading, setRecentLoading] = useState(false)
      const [recentError, setRecentError] = useState('')
      const [recentStep, setRecentStep] = useState(readRecentStep)
      const [recentStepText, setRecentStepText] = useState(() => String(readRecentStep()))
      /** 供 rangeKey effect 读取最新已显示条数（不把函数/数字混进依赖里）。 */
      const recentShownRef = useRef(RECENT_DEFAULT_SHOWN)
      const fetchRecent = useCallback((limit) => {
        const count = Math.max(1, limit)
        recentShownRef.current = count
        setRecentLoading(true)
        setRecentError('')
        loadRecent(rangeRef.current, count, filtersRef.current)
          .then((data) => {
            setRecentRows(Array.isArray(data?.rows) ? data.rows : [])
            setRecentTotal(Number.isFinite(data?.total) ? data.total : 0)
            setRecentShown(count)
          })
          .catch((error) => setRecentError(String(error?.message ?? error)))
          .finally(() => setRecentLoading(false))
      }, [loadRecent])
      /** 提交底部输入框：非法/空值回落上一次的有效值，并持久化。 */
      const commitRecentStep = useCallback(() => {
        const parsed = Number.parseInt(recentStepText, 10)
        const next = Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, RECENT_STEP_MAX) : recentStep
        setRecentStep(next)
        setRecentStepText(String(next))
        lsWrite(LS_RECENT_STEP, next)
      }, [recentStepText, recentStep])
      const showMoreRecent = useCallback(() => {
        fetchRecent(recentShownRef.current + recentStep)
      }, [fetchRecent, recentStep])

      useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            // 最近明细已改走 /recent，快照里只要 1 行占位即可（省下 ~21 KB/次）。
            const snapshot = await loadSnapshot(rangeRef.current, heatRangeRef.current, 1, filtersRef.current)
            if (alive) {
              // 先并入日级缓存再落地快照：HeatmapSvg 同一次渲染就能看到新覆盖。
              heatCacheMerge(heatCacheRef.current, snapshot?.heatmap, snapshot?.heatmapWindow)
              setSnap(snapshot)
              setFailed(false)
            }
          } catch {
            // 任何一轮刷新失败都置 failed：snap 为 null 时走错误页，已有数据时
            // 顶部显示「展示的是上一次成功数据」横幅（refreshFail）。
            if (alive) setFailed(true)
          }
          try {
            const nextQuota = await loadQuota()
            if (alive) setQuota(nextQuota)
          } catch { /* quota section keeps its last good data */ }
        }
        tickRef.current = tick
        void tick()
        refreshConfig()
        // 第十一轮：取消 3 秒轮询——数据只在「首次打开 / 点刷新 / 切时间区间 /
        // 切热力图范围 / 保存配置 / 配额窗口到点」时更新，刷新时机由用户决定。
        return () => { alive = false }
      }, [loadSnapshot, loadQuota, refreshConfig])

      const toggleExpand = useCallback((key) => {
        setExpanded((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      /** 功能 1：切换折叠并持久化；缺省（键缺失）= 展开，故只存 true 值。 */
      const toggleModule = useCallback((id) => {
        setCollapsed((prev) => {
          const next = { ...prev }
          if (next[id] === true) delete next[id]
          else next[id] = true
          lsWrite(LS_COLLAPSED, next)
          return next
        })
      }, [])

      /** 功能 3：模块顺序（localStorage 持久化）+ HTML5 拖放状态。 */
      const [order, setOrder] = useState(readOrder)
      /** 第十轮：模块显隐（整块不渲染），与折叠/排序三者相互独立。 */
      const [hiddenModules, setHiddenModules] = useState(readHiddenModules)
      const toggleModuleHidden = useCallback((id) => {
        setHiddenModules((prev) => {
          const next = prev.includes(id) ? prev.filter((entry) => entry !== id) : [...prev, id]
          lsWrite(LS_HIDDEN_MODULES, next)
          return next
        })
      }, [])
      const visibleOrder = useMemo(
        () => order.filter((id) => !hiddenModules.includes(id)),
        [order, hiddenModules])
      const dragId = useRef(null)
      const [draggingId, setDraggingId] = useState(null)
      const [dropAt, setDropAt] = useState(null)

      /** 功能 6：时间维度。preset 持久化；换算结果不持久化，重启按新「今日」重算。
       *  第四轮自定义区间只到「日」：date 输入 → 起始日 00:00 起、截止日次日 00:00 止。 */
      const [timePreset, setTimePreset] = useState(readTimePreset)
      const [customFrom, setCustomFrom] = useState('')
      const [customTo, setCustomTo] = useState('')
      /** 当前生效区间（null = 全部）；custom 的 from ≥ to 由前端拦截（不发区间请求）。 */
      const rangeInfo = useMemo(() => {
        if (timePreset === 'custom') {
          const from = dayStartOfInput(customFrom)
          const toDay = dayStartOfInput(customTo)
          if (Number.isNaN(from) && Number.isNaN(toDay)) return { range: null, error: false }
          const to = Number.isNaN(toDay) ? Date.now() : addDays(toDay, 1)
          if (Number.isNaN(from)) return { range: { to }, error: false }
          if (from >= to) return { range: null, error: true }
          return { range: { from, to }, error: false }
        }
        return { range: rangeForPreset(timePreset, Date.now()), error: false }
      }, [timePreset, customFrom, customTo])
      /** 刷新轮次通过 ref 读取最新区间，避免闭包捕获旧值。 */
      const rangeRef = useRef(null)
      rangeRef.current = rangeInfo.error ? null : rangeInfo.range

      /**
       * 第二十七轮：会话 / 供应商 / 模型三维筛选（单值，'' = 全部），与时间区间一起下发。
       * 选项来自快照的 `filters.facets`（服务端已按另外两维联动收窄）；仅在内存里保存。
       */
      const [filterProvider, setFilterProvider] = useState('')
      const [filterModel, setFilterModel] = useState('')
      const [filterSession, setFilterSession] = useState('')
      const filtersRef = useRef({ provider: '', model: '', session: '' })
      filtersRef.current = { provider: filterProvider, model: filterModel, session: filterSession }
      const filterKey = `${filterProvider}\u0001${filterModel}\u0001${filterSession}`

      const selectPreset = useCallback((preset) => {
        if (preset === 'custom') {
          setCustomFrom((prev) => (prev === '' ? fmtDay(Date.now()) : prev))
          setCustomTo((prev) => (prev === '' ? fmtDay(Date.now()) : prev))
        }
        setTimePreset(preset)
        lsWrite(LS_TIME_RANGE, { preset })
      }, [])
      /** 第七轮：点热力图日格 → 顶部时间筛选切到该日。自定义区间只到「日」，
       *  起=止=该日即 [该日 00:00, 次日 00:00) 半开窗口；preset/custom 一变，
       *  rangeKey effect 立即重拉一轮，聚合维度/最近请求等明细随该日刷新。 */
      const selectHeatDay = useCallback((dayKey) => {
        if (typeof dayKey !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return
        setCustomFrom(dayKey)
        setCustomTo(dayKey)
        setTimePreset('custom')
        lsWrite(LS_TIME_RANGE, { preset: 'custom' })
      }, [])
      /** 第十轮：周视图点格 → 顶部时间筛选切到该周（周一 ~ 周日，仍走日期级 custom 区间）。 */
      const selectHeatWeek = useCallback((week) => {
        const from = week?.pickFrom
        const to = week?.pickTo
        if (typeof from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(from)) return
        if (typeof to !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return
        setCustomFrom(from)
        setCustomTo(to)
        setTimePreset('custom')
        lsWrite(LS_TIME_RANGE, { preset: 'custom' })
      }, [])
      /** 第十轮：热力图维度（日 / 周），纯展示层选择，持久化在 LS_HEAT_GRAIN。 */
      const [heatGrain, setHeatGrain] = useState(readHeatGrain)
      const changeHeatGrain = useCallback((value) => {
        if (value !== 'day' && value !== 'week') return
        lsWrite(LS_HEAT_GRAIN, value)
        setHeatGrain(value)
      }, [])

      /** 第六轮：热力图独立范围（与顶部时间筛选正交，默认「最近三个月」）。
       *  选择持久化在 LS_HEAT_RANGE；custom 的起止日期一并存，读取时防御解析。
       *  跨午夜：把「今天」作为 memo 依赖——只要组件重新渲染（任一交互 / 一次刷新），
       *  todayKey 一变，相对档位窗口就按新的一天重算并重拉。第十一轮取消定时轮询后，
       *  **面板长时间空开着不动，跨午夜不会自动跨到新的一天**，按一次「刷新」即可。 */
      const [heatSel, setHeatSel] = useState(readHeatRange)
      const heatTodayKey = fmtDay(Date.now())
      const heatInfo = useMemo(
        () => heatWindowResolved(heatSel.preset, heatSel.from, heatSel.to, Date.now()),
        [heatSel, heatTodayKey],
      )
      /** 刷新轮次通过 ref 读取最新热力图窗口（自定义非法时已是回退的默认窗口）。 */
      const heatRangeRef = useRef(null)
      heatRangeRef.current = heatInfo.range
      const selectHeatPreset = useCallback((preset) => {
        setHeatSel((prev) => {
          const next = preset === 'custom' && prev.from === '' && prev.to === ''
            ? { preset, from: fmtDay(Date.now()), to: fmtDay(Date.now()) }
            : { preset, from: prev.from, to: prev.to }
          lsWrite(LS_HEAT_RANGE, next)
          return next
        })
      }, [])
      const setHeatDate = useCallback((field, value) => {
        setHeatSel((prev) => {
          const next = { ...prev, [field]: value }
          lsWrite(LS_HEAT_RANGE, next)
          return next
        })
      }, [])

      /** 功能 2：图表区 UI 状态（页签/饼图维度/下钻/图例显隐）。 */
      const [chart, setChart] = useState('bar')
      const [pieDim, setPieDim] = useState('model')
      /** 功能 7：明暗主题探测（接入现有主题 token 切换），写入 .uq-page 的
       * data-uq-theme；MutationObserver 监听 html/body 属性变化即时切换色板。 */
      const pageRef = useRef(null)
      const [darkTheme, setDarkTheme] = useState(() => detectDarkTheme())
      useEffect(() => {
        const update = () => setDarkTheme(detectDarkTheme(pageRef.current))
        update()
        const observer = new MutationObserver(update)
        observer.observe(document.documentElement, { attributes: true })
        if (document.body !== null) observer.observe(document.body, { attributes: true })
        return () => observer.disconnect()
      }, [])
      const pageProps = { className: 'uq-page', ref: pageRef, 'data-uq-theme': darkTheme ? 'dark' : 'light' }
      const [drill, setDrill] = useState(null)
      const [hiddenModels, setHiddenModels] = useState(() => new Set())
      const toggleHiddenModel = useCallback((model) => {
        setHiddenModels((prev) => {
          const next = new Set(prev)
          if (next.has(model)) next.delete(model)
          else next.add(model)
          return next
        })
      }, [])
      /**
       * 双击图例 = 只看这一个模型（其余全部隐藏）；已经处于「只看它」时再双击则恢复全部。
       * 单击仍是逐个显示/隐藏，两者互不影响：双击会先触发两次单击（净效果回到原样），
       * 随后再置为「只看它」，React 18 会把同一事件里的更新合并渲染，不会闪。
       */
      const soloHiddenModel = useCallback((model, allModels) => {
        setHiddenModels((prev) => {
          const others = (Array.isArray(allModels) ? allModels : []).filter((entry) => entry !== model)
          const isSolo = !prev.has(model) && prev.size === others.length && others.every((entry) => prev.has(entry))
          return isSolo ? new Set() : new Set(others)
        })
      }, [])

      /** 功能 4：会话树行展开状态（前端内存 state，不持久化，契约 §4.3）。 */
      const [treeExpanded, setTreeExpanded] = useState(() => new Set())
      const toggleTreeExpand = useCallback((key) => {
        setTreeExpanded((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      // 区间变化后立即刷新一轮（跳过挂载首次，避免与挂载时的立即 tick 重复）。
      const rangeKey = rangeRef.current ? `${rangeRef.current.from ?? ''}~${rangeRef.current.to ?? ''}` : ''
      useEffect(() => {
        if (lastRangeKey.current === null) { lastRangeKey.current = rangeKey; return }
        if (lastRangeKey.current === rangeKey) return
        lastRangeKey.current = rangeKey
        void tickRef.current()
      }, [rangeKey])

      // 热力图独立范围变化后同样立即刷新一轮（与顶部时间筛选的变化互不牵连）。
      const heatKey = heatRangeRef.current ? `${heatRangeRef.current.from ?? ''}~${heatRangeRef.current.to ?? ''}` : ''
      useEffect(() => {
        if (lastHeatKey.current === null) { lastHeatKey.current = heatKey; return }
        if (lastHeatKey.current === heatKey) return
        lastHeatKey.current = heatKey
        void tickRef.current()
      }, [heatKey])

      /** 最近明细：首次挂载、时间区间或三维筛选变化时，按当前已显示条数重拉一次。 */
      useEffect(() => {
        void fetchRecent(recentShownRef.current)
      }, [fetchRecent, rangeKey, filterKey])

      /** 第二十七轮：三维筛选变化 → 立即重拉快照（与切时间区间同一条路径）。 */
      const lastFilterKey = useRef(null)
      useEffect(() => {
        if (lastFilterKey.current === null) { lastFilterKey.current = filterKey; return }
        if (lastFilterKey.current === filterKey) return
        lastFilterKey.current = filterKey
        void tickRef.current()
      }, [filterKey])

      const handleDragStart = useCallback((event, id) => {
        event.stopPropagation()
        dragId.current = id
        event.dataTransfer.setData('text/plain', id)
        event.dataTransfer.effectAllowed = 'move'
        setDraggingId(id)
      }, [])
      const handleDragEnd = useCallback(() => {
        dragId.current = null
        setDraggingId(null)
        setDropAt(null)
      }, [])
      const handleDragOver = useCallback((event, id) => {
        if (dragId.current === null) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = event.currentTarget.getBoundingClientRect()
        const before = event.clientY < rect.top + rect.height / 2
        setDropAt((prev) => (prev !== null && prev.id === id && prev.before === before ? prev : { id, before }))
      }, [])
      const handleDrop = useCallback((event) => {
        event.preventDefault()
        const fromId = dragId.current
        dragId.current = null
        setDraggingId(null)
        const at = dropAt
        setDropAt(null)
        if (fromId === null || at === null) return
        setOrder((prev) => {
          if (fromId === at.id) return prev
          const next = prev.filter((entry) => entry !== fromId)
          let index = next.indexOf(at.id)
          if (index === -1) return prev
          if (!at.before) index += 1
          next.splice(index, 0, fromId)
          lsWrite(LS_ORDER, next)
          return next
        })
      }, [dropAt])
      /** 键盘可达的等价排序：手柄聚焦后 ↑/↓ 移动（契约 §3.2）。 */
      const moveModuleByKey = useCallback((id, dir) => {
        setOrder((prev) => {
          const index = prev.indexOf(id)
          const target = index + dir
          if (index === -1 || target < 0 || target >= prev.length) return prev
          const next = [...prev]
          const tmp = next[index]
          next[index] = next[target]
          next[target] = tmp
          lsWrite(LS_ORDER, next)
          return next
        })
      }, [])

      // A window reset just fired one or more countdown expiries: run one
      // refresh (debounced across cards/windows) instead of waiting for the
      // next manual refresh, so post-reset numbers replace the stale ones (DEF-8).
      const refreshOnExpire = useCallback(() => {
        const at = Date.now()
        if (at - lastExpireRefresh.current < 10_000) return
        lastExpireRefresh.current = at
        void tickRef.current()
      }, [])

      /** 时间列降级（第五轮）：按 sessionId 建 sessions[].stats 的 Map；Host 未提供
       *  区间口径时间时，按对话表与会话树表回退取 firstEventAt/lastEventAt。 */
      const sessionStats = useMemo(() => new Map((snap?.sessions ?? []).map((meta) => [meta.id, meta.stats])), [snap])

      /** 第十轮：区间吞吐（活跃时长并集口径）与区间内单日峰值，取代两张会话相关卡片。 */
      const peakDay = useMemo(
        () => peakDayOf(snap?.dimensions?.day ?? []),
        [snap],
      )

      if (snap === null) {
        return h('div', pageProps, h('style', null, CSS),
          h('div', { className: 'uq-inner' },
            h('p', { className: 'uq-dim' }, failed ? t('errorHttp', { code: '—' }) : t('loading'))))
      }

      const todayRate = hitRateOf(snap.kpi.today)
      const totalRate = hitRateOf(snap.kpi.total)
      const rows = snap.dimensions[dim] ?? []
      const hasOther = rows.some((row) => row.label === OTHER_PROVIDER_LABEL) || (snap.dimensions.provider ?? []).some((row) => row.label === OTHER_PROVIDER_LABEL)

      const moduleTitles = {
        quota: t('quotaTitle'), details: t('moduleDetails'),
        recent: t('recentTitle'),
      }
      /** 功能 6/7 区间联动：选中区间（非「全部」）时前两张卡取 kpi.range 口径
       * （tokens 合计 / hitRate），标题标注所选区间名；「全部」或非区间态（含区间
       * 刷新落地前的一瞬）维持今日口径。切换即时生效：rangeKey effect 立即触发
       * 一轮刷新，不等用户手动刷新（契约 §6.2）。 */
      const activeRange = rangeInfo.error ? null : rangeInfo.range
      /** 第二十七轮：当前生效的三维筛选（用于「清除筛选」按钮与计数提示）。 */
      const activeFilters = [filterProvider, filterModel, filterSession].filter((value) => value !== '')
      const rangeKpi = activeRange !== null ? snap.kpi.range : null
      const rangeBucket = rangeKpi ?? snap.kpi.today
      const rangeRate = rangeKpi !== null && typeof rangeKpi.hitRate === 'number' ? rangeKpi.hitRate : undefined
      /** 第六轮：热力图区块的独立范围控件 + 生效窗口（与顶部时间筛选无关）。
       *  打磨轮：自定义清空/非法时 preset 报「生效档」（默认最近三个月），custom
       *  仍标记「正在编辑自定义」，保证控件显示与请求参数自洽。 */
      const heatCtl = {
        preset: heatInfo.preset,
        custom: heatSel.preset === 'custom',
        fallback: heatInfo.fallback,
        from: heatSel.from,
        to: heatSel.to,
        error: heatInfo.error,
        range: heatInfo.range,
        select: selectHeatPreset,
        setFrom: (value) => setHeatDate('from', value),
        setTo: (value) => setHeatDate('to', value),
      }
      /** 模块的内容体；渲染顺序由 order 决定，与折叠状态正交。
       *  第三十二轮：原「用量图表」与「聚合维度」合并为**用量明细**，自上而下是
       *  聚合列表 → 图表 → 热力图；会话树仍是聚合列表的最后一个标签。 */
      const moduleBodies = {
        quota: h(QuotaPanel, {
          t, quota, cfg,
          onExpire: refreshOnExpire,
          editingId,
          onToggleEditor: toggleEditor,
          onSaveProvider: saveProvider,
          onAddProvider: addProviderCard,
          onRemoveProvider: removeProviderCard,
          onRestoreProvider: restoreProviderCard,
        }),
        details: h('div', null,
          // ① 聚合列表（维度切换 + 表格/会话树）
          h('div', { className: 'uq-details-section' },
            h('p', { className: 'uq-note uq-dim-hint' },
              dim === 'tree' ? t('expandHintTree') : t('expandHint'),
              dim !== 'tree' && hasOther ? ' ' + t('otherProviderHint') : ''),
            h('div', { className: 'uq-tabs' },
              DIM_TABS.map((tab) => h('button', {
                key: tab.id,
                className: 'uq-tab' + (dim === tab.id ? ' uq-tab-active' : ''),
                onClick: () => setDim(tab.id),
              }, t(tab.key)))),
            dim === 'tree'
              ? h(SessionTreePanel, { t, snap, expanded: treeExpanded, toggleExpand: toggleTreeExpand, sessionNav })
              : rows.length === 0
                ? h('p', { className: 'uq-note' }, t('empty'))
                : h(DimTable, { t, dim, rows, sessionStats, sessionNav, sort, setSort, expanded, toggleExpand })),
          // ② 图表（柱状 / 折线 / 饼图）
          h('div', { className: 'uq-details-section' },
            h(ChartsPanel, {
              t, snap, chart, setChart,
              pieDim, setPieDim, drill, setDrill, hidden: hiddenModels,
              onToggleModel: toggleHiddenModel, onSoloModel: soloHiddenModel,
            })),
          // ③ 热力图（自带范围条与图例）
          h('div', { className: 'uq-details-section' },
            h(HeatmapSvg, {
              t, entries: snap.heatmap ?? [], heatWindow: snap.heatmapWindow, heat: heatCtl, onPickDay: selectHeatDay,
              heatCache: heatCacheRef.current, grain: heatGrain, onGrainChange: changeHeatGrain, onPickWeek: selectHeatWeek,
            }))),
        recent: h(RecentTable, {
          t,
          rows: recentRows,
          total: recentTotal,
          shown: recentShown,
          step: recentStep,
          stepText: recentStepText,
          onStepText: setRecentStepText,
          onStepCommit: commitRecentStep,
          onShowMore: showMoreRecent,
          onRefresh: () => fetchRecent(recentShownRef.current),
          loading: recentLoading,
          error: recentError,
        }),
      }

      return h('div', pageProps,
        h('style', null, CSS),
        h('div', { className: 'uq-inner' },
          h('div', { className: 'uq-head' },
            h('h1', { className: 'uq-title' }, t('title')),
            h('span', { className: 'uq-dim' }, t('updatedAt', { time: fmtTime(snap.generatedAt) })),
            h('span', { className: 'uq-dim' }, t('tz', { tz: snap.timezone })),
            failed && h('span', { className: 'uq-warn' }, t('refreshFail')),
            h('span', { style: { flex: 1 } }),
            // 第十一轮：手动刷新（不再自动轮询），按钮在请求进行中禁用并显示「刷新中…」。
            h('button', {
              className: 'uq-btn uq-refresh-btn',
              disabled: refreshing,
              'aria-busy': refreshing,
              title: t('refreshHint'),
              onClick: refreshNow,
            }, refreshing ? t('refreshing') : t('refresh')),
            h('button', { className: 'uq-link-btn', 'aria-expanded': rulesOpen, onClick: () => setRulesOpen((prev) => !prev) },
              rulesOpen ? t('settingsClose') : t('settings'))),
          rulesOpen && h(RulesPopover, {
            t,
            rulesText: (cfg?.config?.providerRules ?? []).map((rule) => `${rule.pattern} => ${rule.provider}`).join('\n'),
            onSave: saveRules,
            onClose: () => setRulesOpen(false),
          }),

          h('div', { className: 'uq-timebar', role: 'group' },
            TIME_PRESETS.map((preset) => h('button', {
              key: preset.id,
              className: 'uq-tab' + (timePreset === preset.id ? ' uq-tab-active' : ''),
              onClick: () => selectPreset(preset.id),
            }, t(preset.key))),
            activeRange !== null && h('span', { className: 'uq-dim' },
              // 区间是半开 [from, to)：显示成闭区间日跨度（末日 = to - 1ms 的日历日），
              // 自定义区间只到「日」后不再显示时分秒。
              `${activeRange.from !== undefined ? fmtDay(activeRange.from) : '…'} → ${activeRange.to !== undefined ? fmtDay(activeRange.to - 1) : '…'}`),
            timePreset === 'custom' && h('div', { className: 'uq-time-custom' },
              h('input', {
                className: 'uq-input', type: 'date', value: customFrom, 'aria-label': t('timeFrom'),
                onChange: (event) => setCustomFrom(event.target.value),
              }),
              h('span', { className: 'uq-dim' }, '→'),
              h('input', {
                className: 'uq-input', type: 'date', value: customTo, 'aria-label': t('timeTo'),
                onChange: (event) => setCustomTo(event.target.value),
              }),
              h('span', { className: 'uq-dim' }, t('timeCustomHint')),
              rangeInfo.error && h('span', { className: 'uq-time-error' }, t('timeInvalid')))),

          /**
           * 第二十七轮：会话 / 供应商 / 模型三维筛选。选项来自 Host 下发的
           * `filters.facets`——每一维的候选已按另外两维收窄，所以三个下拉天然联动。
           */
          h('div', { className: 'uq-filterbar', role: 'group', 'aria-label': t('filterGroup') },
            // 必须用 h(Component) 而不是直接调用函数：直接调用会把 FilterSelect 的
            // useState 记到 Page 的 hook 链上，而 Page 在 snap 未加载时会提前 return，
            // 两轮渲染的 hook 数量不同 → React 抛「Rendered more hooks than during the
            // previous render」，整块面板白屏。
            h(FilterSelect, {
              key: 'filter-provider',
              t, label: t('filterProvider'), value: filterProvider, onChange: setFilterProvider,
              options: (snap?.filters?.facets?.providers ?? []).map((id) => ({ value: id, label: id })),
            }),
            h(FilterSelect, {
              key: 'filter-model',
              t, label: t('filterModel'), value: filterModel, onChange: setFilterModel,
              options: (snap?.filters?.facets?.models ?? []).map((id) => ({ value: id, label: id })),
            }),
            h(FilterSelect, {
              key: 'filter-session',
              t, label: t('filterSession'), value: filterSession, onChange: setFilterSession,
              options: (snap?.filters?.facets?.sessions ?? []).map((entry) => ({
                value: entry.id,
                // 会话标题可能为空（老账本没记标题），退回 id 前 8 位。
                label: entry.title !== '' ? entry.title : entry.id.slice(0, 8),
              })),
            }),
            activeFilters.length > 0 && h('button', {
              className: 'uq-link-btn',
              onClick: () => { setFilterProvider(''); setFilterModel(''); setFilterSession('') },
            }, t('filterClear')),
            activeFilters.length > 0 && h('span', { className: 'uq-dim' },
              t('filterActive', { n: fmt(activeFilters.length) }))),

          h('div', { className: 'uq-cards' },
            h(KpiCard, {
              label: t('kpiTokens'),
              value: fmtTokensCompact(rangeKpi !== null && Number.isFinite(rangeKpi.tokens) ? rangeKpi.tokens : totalOf(rangeBucket)),
              valueTitle: fmtExact(rangeKpi !== null && Number.isFinite(rangeKpi.tokens) ? rangeKpi.tokens : totalOf(rangeBucket)),
              sub: t('subRequests', { n: fmt(rangeBucket.requests) }) + ' · ' + t('subCache', { cache: fmtTokensCompact(rangeBucket.cacheRead) }),
              subTitle: t('subRequests', { n: fmtExact(rangeBucket.requests) }) + ' · ' + t('subCache', { cache: fmtExact(rangeBucket.cacheRead) }),
            }),
            h(KpiCard, {
              label: t('kpiHit'),
              value: pct(rangeKpi !== null ? rangeRate : todayRate),
              valueStyle: { color: rateColor(rangeKpi !== null ? rangeRate : todayRate) },
              sub: t('subIn', { in_: fmtTokensCompact(rangeBucket.input) }) + ' · ' + t('subOut', { out: fmtTokensCompact(rangeBucket.output) }),
              subTitle: t('subIn', { in_: fmtExact(rangeBucket.input) }) + ' · ' + t('subOut', { out: fmtExact(rangeBucket.output) }),
            }),
            // 第十四轮：缓存命中数（绝对量）。未选区间时与第 1、2 张卡一样是今日口径。
            h(KpiCard, {
              label: t('kpiCacheHit'),
              value: fmtTokensCompact(rangeBucket.cacheRead),
              valueTitle: fmtExact(rangeBucket.cacheRead),
            }),
            h(KpiCard, {
              label: t('kpiTotal'), value: fmtTokensCompact(totalOf(snap.kpi.total)),
              valueTitle: fmtExact(totalOf(snap.kpi.total)),
              sub: snap.counts.firstTime !== undefined ? t('subSince', { at: fmtDay(snap.counts.firstTime) }) + ' · ' + t('subRequests', { n: fmt(snap.kpi.total.requests) }) : t('subRequests', { n: fmt(snap.kpi.total.requests) }),
            }),
            h(KpiCard, {
              label: t('kpiTotalHit'), value: pct(totalRate), valueStyle: { color: rateColor(totalRate) },
              sub: t('subCache', { cache: fmtTokensCompact(snap.kpi.total.cacheRead) }) + ' · ' + t('subIn', { in_: fmtTokensCompact(snap.kpi.total.input) }),
              subTitle: t('subCache', { cache: fmtExact(snap.kpi.total.cacheRead) }) + ' · ' + t('subIn', { in_: fmtExact(snap.kpi.total.input) }),
            }),
            // 第十四轮：累计缓存命中数（绝对量，终身口径）。
            h(KpiCard, {
              label: t('kpiCacheHitTotal'),
              value: fmtTokensCompact(snap.kpi.total.cacheRead),
              valueTitle: fmtExact(snap.kpi.total.cacheRead),
            }),
            // 第十轮：区间内单日峰值用量取代原「上下文占用」卡。
            h(KpiCard, {
              label: t('kpiPeakDay'),
              value: peakDay === undefined ? '—' : fmtTokensCompact(peakDay.tokens),
              valueTitle: peakDay === undefined ? '' : fmtExact(peakDay.tokens),
              sub: peakDay === undefined ? t('subPeakDayNone') : t('subPeakDayDate', { day: peakDay.day }),
            })),
          // 小字说明 K/M/B 的换算关系：卡片只用紧凑单位，悬停才给精确值。
          h('p', { className: 'uq-note uq-scale-hint' }, t('scaleHint')),
          // 已隐藏模块的恢复入口。隐藏的模块不渲染，没有这行就再也找不回来。
          hiddenModules.length > 0 && h('p', { className: 'uq-note uq-hidden-row' },
            h('span', null, t('hiddenModules')),
            hiddenModules.map((id) => h('button', {
              key: id,
              className: 'uq-link-btn',
              title: t('showModule'),
              onClick: () => toggleModuleHidden(id),
            }, moduleTitles[id] + ' ↺'))),

          ...visibleOrder.map((id) => h('div', {
            key: id,
            className: 'uq-module' + (draggingId === id ? ' uq-module-dragging' : ''),
            style: dropAt !== null && dropAt.id === id
              ? { boxShadow: (dropAt.before ? '0 -2px 0 0 ' : '0 2px 0 0 ') + 'var(--dsw-alias-brand-primary)' }
              : undefined,
            onDragOver: (event) => handleDragOver(event, id),
            onDrop: handleDrop,
            onDragLeave: () => setDropAt((prev) => (prev !== null && prev.id === id ? null : prev)),
          }, h(ModuleShell, {
            t, id, title: moduleTitles[id],
            collapsed: collapsed[id] === true, onToggle: toggleModule, onHide: toggleModuleHidden,
            onHandleDragStart: handleDragStart, onHandleDragEnd: handleDragEnd, onKeyMove: moveModuleByKey,
          }, moduleBodies[id]))),

          h('div', { className: 'uq-foot' },
            h('p', null, t('footSource')),
            h('p', null, t('footSemantics')),
            h('p', null, t('footCoverage')),
            h('p', null, t('footLedger', { dir: snap.dataDir, lines: fmt(snap.counts.lines), sessions: fmt(snap.counts.sessions) })),
            snap.warnings.length > 0 && h('div', null,
              h('p', null, t('footWarnings') + t('colon')),
              snap.warnings.map((warning, index) => h('p', { key: index, className: 'uq-warn', style: { margin: 0 } }, warning))))),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'usage-quota: dictionaries')
        const t = ctx.locale.bind(NS)
        /** DSH 客户端会话导航（第五轮修复 RB5-F1）：由 @deepseek-ai/dsh-client-ui-workspace
         *  以 cordis 服务名 uiWorkspace 提供；URL 不参与会话路由。惰性解析：服务可能在
         *  本插件 apply 之后才挂载，渲染/点击时再取，不把插件绑死为硬依赖。 */
        const resolveUiWorkspace = () => {
          try {
            const fromGet = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
            return fromGet ?? ctx.uiWorkspace
          } catch {
            return undefined
          }
        }
        const openWorkspaceSession = (sessionId) => {
          const workspace = resolveUiWorkspace()
          if (workspace === null || workspace === undefined || typeof workspace.openSession !== 'function') return false
          try {
            workspace.openSession(sessionId)
            return true
          } catch {
            return false
          }
        }
        /** 快照请求（第六轮）：range → from/to（顶部时间筛选，作用于 KPI/聚合表/
         *  会话树/最近请求），heatRange → hfrom/hto（热力图独立窗口，Host 只影响
         *  heatmap/heatmapWindow）。两者都缺省时不带查询串。 */
        /** 第二十七轮：三维筛选统一拼进查询串（空值不发，Host 侧等价于「全部」）。 */
        const appendFilters = (params, filters) => {
          if (filters === null || filters === undefined) return
          if (typeof filters.provider === 'string' && filters.provider !== '') params.set('provider', filters.provider)
          if (typeof filters.model === 'string' && filters.model !== '') params.set('model', filters.model)
          if (typeof filters.session === 'string' && filters.session !== '') params.set('session', filters.session)
        }
        const loadSnapshot = async (range, heatRange, recentAsk, filters) => {
          const params = new URLSearchParams()
          if (range !== null && range !== undefined) {
            if (range.from !== undefined) params.set('from', String(range.from))
            if (range.to !== undefined) params.set('to', String(range.to))
          }
          if (heatRange !== null && heatRange !== undefined) {
            if (heatRange.from !== undefined) params.set('hfrom', String(heatRange.from))
            if (heatRange.to !== undefined) params.set('hto', String(heatRange.to))
          }
          appendFilters(params, filters)
          // 只按当前档位要这么多行：选「全量」时不再让快照捎带 100 行。
          if (Number.isSafeInteger(recentAsk) && recentAsk > 0) params.set('rlimit', String(recentAsk))
          const qs = params.toString()
          const url = qs === '' ? SNAPSHOT_URL : SNAPSHOT_URL + '?' + qs
          const response = await fetch(url, { cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        }
        /** 最近明细：按已显示条数取最新 N 行（`/recent?rlimit=N`）。 */
        const loadRecent = async (range, limit, filters) => {
          const params = new URLSearchParams()
          if (range !== null && range !== undefined) {
            if (range.from !== undefined) params.set('from', String(range.from))
            if (range.to !== undefined) params.set('to', String(range.to))
          }
          appendFilters(params, filters)
          if (Number.isSafeInteger(limit) && limit > 0) params.set('rlimit', String(limit))
          const qs = params.toString()
          const url = qs === '' ? RECENT_URL : RECENT_URL + '?' + qs
          const response = await fetch(url, { cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        }
        const loadQuota = async () => {
          const response = await fetch(QUOTA_URL, { cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        }
        const loadConfig = async () => {
          const response = await fetch(CONFIG_URL, { cache: 'no-store' })
          if (!response.ok) throw new Error('HTTP ' + response.status)
          return response.json()
        }
        const saveConfig = async (config) => {
          const response = await fetch(CONFIG_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(config),
          })
          const body = await response.json().catch(() => ({}))
          if (!response.ok) throw new Error(body?.error ?? ('HTTP ' + response.status))
          return body
        }
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: PANEL_ID,
          locale: NS,
          inject: () => ({ t, loadSnapshot, loadQuota, loadConfig, saveConfig, loadRecent, resolveUiWorkspace, openWorkspaceSession }),
        }, Page))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 30,
          label: () => t('panel'),
          locale: NS,
        }, PanelIcon))
      },
    }
  },
})
