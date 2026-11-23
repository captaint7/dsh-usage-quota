/**
 * Browser half of dsh-usage-quota: the sidebar「Token用量统计」entry and its
 * global panel. Data arrives from the Host's authenticated same-origin routes
 * /usage-quota/api/{snapshot,quota,config}; all styling consumes --dsw-alias-*
 * theme tokens so light and dark themes both apply. UI state (dimension,
 * sort, expanded rows) lives outside the data lifecycle, so the 3 s auto
 * refresh never resets it; reset countdowns tick on their own 1 s timer and
 * re-render nothing but their own text node.
 */
window.__ModuleLoader__.load({
  id: 'dsh-usage-quota',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback } = React

    const NS = 'usageQuota'
    const PANEL_ID = 'usage-quota'
    const SNAPSHOT_URL = '/usage-quota/api/snapshot'
    const QUOTA_URL = '/usage-quota/api/quota'
    const CONFIG_URL = '/usage-quota/api/config'
    const REFRESH_MS = 3000

    const zh = {
      panel: 'Token用量统计',
      title: 'Token用量统计',
      updatedAt: '更新于 {time}',
      refreshFail: '本次自动刷新失败，展示的是上一次成功数据',
      loading: '正在读取用量数据…',
      errorHttp: '服务返回错误（HTTP {code}）',
      empty: '还没有统计到模型请求，开始一段对话后这里会显示用量。',
      kpiToday: '今日 Token',
      kpiTodayHit: '今日缓存命中率',
      kpiTotal: '累计 Token',
      kpiTotalHit: '累计缓存命中率',
      kpiSession: '当前会话',
      kpiPressure: '上下文占用',
      latestActive: '最近活动会话',
      noLiveSession: '暂无活动会话',
      subRequests: '{n} 次请求',
      subIn: '输入 {in_}',
      subCache: '命中 {cache}',
      subOut: '输出 {out}',
      subSince: '自 {day} 起累计',
      subPressure: '{used} / {total}',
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
      used: '已用',
      limit: '上限',
      remaining: '剩余',
      resetIn: '重置倒计时',
      resetAt: '重置时刻',
      localTokens: '本机 {tokens} tok · {requests} 请求',
      limitOfficial: '100%（官方 API）',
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
      noKey: '未在凭据库找到该供应商的 API key，显示本机推算。',
      officialError: '官方接口读取失败：{message}',
      dimTitle: '聚合维度',
      dimDay: '按天',
      dimMonth: '按月',
      dimModel: '按模型',
      dimProvider: '按供应商',
      dimSession: '按对话',
      colName: '名称',
      colRequests: '请求数',
      colTotal: '总 Token',
      colNew: '新增 Token',
      colCache: '缓存命中',
      colHitRate: '命中率',
      colOutput: '输出',
      colReasoning: '推理',
      colShare: '占父行比例',
      colTime: '时间',
      colKind: '类型',
      colProvider: '供应商',
      colModel: '模型',
      colSession: '会话',
      expandHint: '点击行展开模型明细；点击表头排序。',
      otherProviderHint: '出现「其他」供应商时，可在下方设置里添加模型 ID 推断规则。',
      recentTitle: '最近请求明细',
      kindStep: '对话',
      kindCompaction: '压缩',
      kindAux: '辅助',
      settings: '设置',
      settingsClose: '收起设置',
      settingsTitle: '配额手工配置（持久化到本机配置文件）',
      settingsNote: '官方 API 可用时优先采用官方口径；手工配置用于官方不可用的供应商，重启后保留。留空的字段不保存。',
      settingsLimit: '上限（token）',
      settingsReset: '重置时刻',
      settingsKind: '窗口类型',
      settingsSave: '保存配置',
      settingsSaved: '已保存并写盘',
      settingsSaveFail: '保存失败：{message}',
      settingsRules: '供应商推断规则（每行一条：正则 => 供应商名）',
      settingsRulesHint: '仅对日志中缺少供应商字段的记录生效；内置规则在其后追加匹配。',
      footSource: '数据来源：本机 DSH 会话日志（只读折叠进插件账本），不调用任何联网统计接口。',
      footSemantics: '口径：input 与缓存互斥（缓存命中不重复计入输入）；新增 Token = 输入；缓存命中率 = 缓存命中 /（输入 + 缓存命中）；总量 = 输入 + 缓存 + 输出（+ 推理）。',
      footCoverage: '覆盖范围：仅本机、本 DSH 账户目录下的请求；其它设备或客户端的调用不在其中。',
      footLedger: '账本：{dir}（{lines} 行 · {sessions} 个会话）',
      footWarnings: '运行警告',
      tz: '时区 {tz}',
    }
    const en = {
      panel: 'Token usage',
      title: 'Token usage',
      updatedAt: 'Updated {time}',
      refreshFail: 'Auto refresh failed; showing the last successful data',
      loading: 'Loading usage data…',
      errorHttp: 'Server error (HTTP {code})',
      empty: 'No model requests recorded yet. Start a conversation and usage appears here.',
      kpiToday: 'Today tokens',
      kpiTodayHit: 'Today cache hit rate',
      kpiTotal: 'Total tokens',
      kpiTotalHit: 'Total cache hit rate',
      kpiSession: 'Current session',
      kpiPressure: 'Context pressure',
      latestActive: 'Latest active session',
      noLiveSession: 'No live session',
      subRequests: '{n} requests',
      subIn: 'in {in_}',
      subCache: 'hit {cache}',
      subOut: 'out {out}',
      subSince: 'since {day}',
      subPressure: '{used} / {total}',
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
      used: 'Used',
      limit: 'Limit',
      remaining: 'Remaining',
      resetIn: 'Resets in',
      resetAt: 'Reset at',
      localTokens: 'local {tokens} tok · {requests} req',
      limitOfficial: '100% (official API)',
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
      noKey: 'No API key for this provider in the credential store; showing local estimates.',
      officialError: 'Official read failed: {message}',
      dimTitle: 'Aggregations',
      dimDay: 'By day',
      dimMonth: 'By month',
      dimModel: 'By model',
      dimProvider: 'By provider',
      dimSession: 'By conversation',
      colName: 'Name',
      colRequests: 'Requests',
      colTotal: 'Total tokens',
      colNew: 'New tokens',
      colCache: 'Cache hit',
      colHitRate: 'Hit rate',
      colOutput: 'Output',
      colReasoning: 'Reasoning',
      colShare: 'Share of parent',
      colTime: 'Time',
      colKind: 'Kind',
      colProvider: 'Provider',
      colModel: 'Model',
      colSession: 'Session',
      expandHint: 'Click a row for its model breakdown; click a header to sort.',
      otherProviderHint: 'When "其他/other" shows up, add model-id inference rules in Settings below.',
      recentTitle: 'Recent requests',
      kindStep: 'step',
      kindCompaction: 'compaction',
      kindAux: 'aux',
      settings: 'Settings',
      settingsClose: 'Close settings',
      settingsTitle: 'Manual quota configuration (persisted to the local config file)',
      settingsNote: 'Official API values win when available; manual entries serve providers without an official source and survive restarts. Empty fields are not stored.',
      settingsLimit: 'Limit (tokens)',
      settingsReset: 'Reset at',
      settingsKind: 'Window kind',
      settingsSave: 'Save configuration',
      settingsSaved: 'Saved to disk',
      settingsSaveFail: 'Save failed: {message}',
      settingsRules: 'Provider inference rules (one per line: regex => provider)',
      settingsRulesHint: 'Applies only to records without a provider field; built-in rules match afterwards.',
      footSource: 'Source: this machine\'s DSH session logs, folded read-only into the plugin ledger; no statistics network calls.',
      footSemantics: 'Semantics: input excludes cache (hits are never double-counted); new tokens = input; hit rate = cache hit / (input + cache hit); total = input + cache + output (+ reasoning).',
      footCoverage: 'Coverage: only requests made on this machine under this DSH home; other devices or clients are not included.',
      footLedger: 'Ledger: {dir} ({lines} lines · {sessions} sessions)',
      footWarnings: 'Runtime warnings',
      tz: 'tz {tz}',
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    const fmt = (value) => Math.round(value).toLocaleString()
    const totalOf = (bucket) => bucket.input + bucket.cacheRead + bucket.cacheWrite + bucket.output + bucket.reasoning
    const hitRateOf = (bucket) => {
      const prompt = bucket.input + bucket.cacheRead
      return prompt > 0 ? bucket.cacheRead / prompt : undefined
    }
    const pct = (ratio, digits = 1) => ratio === undefined ? '—' : (ratio * 100).toFixed(digits) + '%'
    const pad2 = (n) => String(n).padStart(2, '0')
    const fmtTime = (epoch) => {
      const d = new Date(epoch)
      return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    const fmtDateTime = (epoch) => {
      const d = new Date(epoch)
      return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
    }
    const fmtDay = (epoch) => {
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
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

    function detectSid() {
      try {
        const match = window.location.href.match(/(session-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/)
        return match ? match[1] : undefined
      } catch {
        return undefined
      }
    }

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
      .uq-quota-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; margin-top: 10px; }
      .uq-provider { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 10px 12px; background: var(--dsw-alias-bg-layer-2); }
      .uq-provider-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
      .uq-provider-name { font-weight: 600; font-size: 13px; }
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
      .uq-table th { text-align: right; color: var(--dsw-alias-label-secondary); font-weight: 500; padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l2); cursor: pointer; user-select: none; white-space: nowrap; }
      .uq-table th:first-child, .uq-table td:first-child { text-align: left; }
      .uq-table th:hover { color: var(--dsw-alias-label-primary); }
      .uq-table td { padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); text-align: right; white-space: nowrap; }
      .uq-table tbody tr.uq-row:hover { background: var(--dsw-alias-bg-layer-2); cursor: pointer; }
      .uq-row-label { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
      .uq-sub-row > td { background: var(--dsw-alias-bg-layer-2); padding: 0; }
      .uq-sub-table { width: 100%; border-collapse: collapse; font-size: 11px; }
      .uq-sub-table td { padding: 4px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1); text-align: right; white-space: nowrap; }
      .uq-sub-table td:first-child { text-align: left; padding-left: 24px; }
      .uq-sub-table tr:last-child td { border-bottom: none; }
      .uq-expand { display: inline-block; width: 14px; color: var(--dsw-alias-label-secondary); }
      .uq-settings { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; padding: 12px; margin-top: 10px; }
      .uq-field { display: grid; grid-template-columns: 150px 1fr 1fr 130px; gap: 8px; align-items: center; margin: 6px 0; font-size: 12px; }
      .uq-input { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 5px 8px; font: inherit; font-size: 12px; width: 100%; box-sizing: border-box; }
      .uq-input:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
      .uq-textarea { width: 100%; min-height: 90px; box-sizing: border-box; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; padding: 8px; font: inherit; font-size: 12px; font-family: inherit; }
      .uq-btn { border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; padding: 6px 14px; border-radius: 6px; cursor: pointer; }
      .uq-btn:hover { border-color: var(--dsw-alias-brand-primary); }
      .uq-btn-primary { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); color: #fff; }
      .uq-link-btn { border: none; background: none; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 12px; cursor: pointer; padding: 0; }
      .uq-foot { font-size: 11px; color: var(--dsw-alias-label-secondary); line-height: 1.7; }
      .uq-muted { color: var(--dsw-alias-label-secondary); }
      .uq-ellipsis { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    `

    // -----------------------------------------------------------------------
    // Small components
    // -----------------------------------------------------------------------

    /** Per-second countdown with its own timer: nothing else re-renders. */
    function Countdown({ target, emptyText }) {
      const [now, setNow] = useState(() => Date.now())
      useEffect(() => {
        if (target === undefined || target === null) return undefined
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [target])
      if (target === undefined || target === null) return h('span', { className: 'uq-dim' }, emptyText)
      const left = target - now
      if (left <= 0) return h('span', { className: 'uq-count' }, '0:00:00:00')
      const days = Math.floor(left / 86400000)
      const hours = Math.floor((left % 86400000) / 3600000)
      const minutes = Math.floor((left % 3600000) / 60000)
      const seconds = Math.floor((left % 60000) / 1000)
      return h('span', { className: 'uq-count' }, `${days}:${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`)
    }

    function KpiCard({ label, value, valueStyle, sub }) {
      return h('div', { className: 'uq-card' },
        h('div', { className: 'uq-card-label' }, label),
        h('div', { className: 'uq-card-value', style: valueStyle }, value),
        sub !== undefined && h('div', { className: 'uq-card-sub' }, sub))
    }

    const WINDOW_LABEL_KEYS = { '5h': 'win5h', '7d': 'win7d', month: 'winMonth' }
    const KIND_TAG = { rolling: 'kindRolling', fixed: 'kindFixed', api: 'kindApi' }

    function QuotaWindow({ t, win, timezone }) {
      const ratio = win.ratio
      const exhausted = win.exceeded === true || (ratio !== undefined && ratio >= 1)
      const limitText = win.limitSource === 'official-api' ? t('limitOfficial')
        : win.limitSource === 'manual' ? t('limitManual', { n: fmt(win.limitTokens) })
        : t('limitUnknown')
      const limitTag = win.limitSource === 'official-api' ? h('span', { className: 'uq-tag uq-tag-api' }, t('srcOfficial'))
        : win.limitSource === 'manual' ? h('span', { className: 'uq-tag uq-tag-manual' }, t('srcManual'))
        : h('span', { className: 'uq-tag uq-tag-warn' }, t('srcUnknown'))
      const remainingText = win.remainingRatio !== undefined ? t('remainPercent', { p: pct(win.remainingRatio) })
        : win.remainingTokens !== undefined ? t('remainTokens', { n: fmt(win.remainingTokens) })
        : '—'
      const resetSourceText = win.resetSource === 'official-api' ? t('srcOfficial')
        : win.resetSource === 'manual' ? t('srcManual')
        : win.resetSource === 'local-rolling' ? t('srcLocalRolling')
        : win.resetSource === 'local-fixed' ? t('srcLocalFixed')
        : t('srcUnknown')
      return h('div', { className: 'uq-window' },
        h('div', { className: 'uq-window-head' },
          h('span', { className: 'uq-window-name' }, t(WINDOW_LABEL_KEYS[win.id])),
          h('span', { className: 'uq-tag' }, t(KIND_TAG[win.windowKind] ?? 'unknown'))),
        h('div', { className: 'uq-kv' },
          h('span', null, t('used')),
          h('span', null,
            ratio !== undefined ? h('b', { style: { color: exhausted ? 'var(--dsw-alias-state-error-primary)' : undefined } }, pct(ratio) + (exhausted ? ` (${t('exhausted')})` : '')) : h('b', null, fmt(win.localTokens), ' tok'),
            ' · ', h('span', { className: 'uq-dim' }, t('localTokens', { tokens: fmt(win.localTokens), requests: fmt(win.localRequests) })))),
        h('div', { className: 'uq-kv' }, h('span', null, t('limit')), h('span', null, limitText, ' ', limitTag)),
        h('div', { className: 'uq-kv' }, h('span', null, t('remaining')), h('span', null, remainingText)),
        ratio !== undefined && h('div', { className: 'uq-bar', role: 'progressbar', 'aria-valuenow': Math.round(ratio * 100) },
          h('i', { style: { width: Math.min(100, Math.max(0, ratio * 100)) + '%', background: barColor(ratio) } })),
        h('div', { className: 'uq-kv' },
          h('span', null, t('resetIn')),
          h('span', null, h(Countdown, { target: win.resetAt, emptyText: win.resetSource === 'none' ? t('notStarted') : t('unknown') }))),
        h('div', { className: 'uq-kv' },
          h('span', null, t('resetAt')),
          h('span', null, win.resetAt !== undefined ? `${fmtDateTime(win.resetAt)} (${timezone}) · ${resetSourceText}` : '—')))
    }

    function QuotaPanel({ t, quota }) {
      if (quota === null || quota === undefined) return null
      const cards = quota.cards.map((card) => h('div', { className: 'uq-provider', key: card.id },
        h('div', { className: 'uq-provider-head' },
          h('span', { className: 'uq-provider-name' }, card.displayName),
          card.official.status === 'ok' && !card.official.stale && h('span', { className: 'uq-tag uq-tag-api' }, t('srcOfficial')),
          card.official.stale && h('span', { className: 'uq-tag uq-tag-warn' }, 'stale'),
          (card.official.status === 'none' || card.official.status === 'no-key') && h('span', { className: 'uq-tag' }, t('kindRolling') + ' / ' + t('kindFixed'))),
        card.official.stale && h('p', { className: 'uq-warn' }, t('quotaStale', { time: fmtDateTime(card.official.fetchedAt ?? quota.officialFetchedAt ?? Date.now()), message: card.official.message ?? '' })),
        card.official.status === 'error' && h('p', { className: 'uq-error-text' }, t('officialError', { message: card.official.message ?? '' })),
        (card.official.status === 'none' || card.official.status === 'no-key') && h('p', { className: 'uq-note' }, t('quotaNoteLocal')),
        card.windows.map((win) => h(QuotaWindow, { key: win.id, t, win, timezone: quota.timezone }))))
      return h('section', { className: 'uq-section' },
        h('h2', { className: 'uq-section-title' }, t('quotaTitle')),
        h('p', { className: 'uq-note' }, t('quotaNoteOfficial')),
        quota.refreshing && h('p', { className: 'uq-note uq-muted' }, t('quotaRefreshing')),
        quota.cards.length === 0 && h('p', { className: 'uq-note' }, t('empty')),
        h('div', { className: 'uq-quota-grid' }, cards))
    }

    const MAIN_COLUMNS = [
      { id: 'label', key: 'colName', acc: (row) => row.label, text: true },
      { id: 'requests', key: 'colRequests', acc: (row) => row.requests },
      { id: 'total', key: 'colTotal', acc: (row) => totalOf(row) },
      { id: 'input', key: 'colNew', acc: (row) => row.input },
      { id: 'cacheRead', key: 'colCache', acc: (row) => row.cacheRead },
      { id: 'hitRate', key: 'colHitRate', acc: (row) => hitRateOf(row) ?? -1 },
      { id: 'output', key: 'colOutput', acc: (row) => row.output },
      { id: 'reasoning', key: 'colReasoning', acc: (row) => row.reasoning },
    ]

    function DimTable({ t, rows, sort, setSort, expanded, toggleExpand }) {
      const sorted = useMemo(() => {
        const column = MAIN_COLUMNS.find((entry) => entry.id === sort.col) ?? MAIN_COLUMNS[2]
        return [...rows].sort((left, right) => {
          const a = column.acc(left)
          const b = column.acc(right)
          const order = typeof a === 'string' ? a.localeCompare(b) : a - b
          return sort.dir * order
        })
      }, [rows, sort])
      const clickHeader = (id) => {
        setSort((prev) => prev.col === id ? { col: id, dir: -prev.dir } : { col: id, dir: id === 'label' ? 1 : -1 })
      }
      const headerCells = MAIN_COLUMNS.map((column) => h('th', {
        key: column.id,
        onClick: () => clickHeader(column.id),
        'aria-sort': sort.col === column.id ? (sort.dir === 1 ? 'ascending' : 'descending') : undefined,
      }, t(column.key), sort.col === column.id ? (sort.dir === 1 ? ' ▲' : ' ▼') : ''))
      const bodyRows = []
      for (const row of sorted) {
        const isOpen = expanded.has(row.key)
        const total = totalOf(row)
        const rate = hitRateOf(row)
        bodyRows.push(h('tr', { key: row.key, className: 'uq-row', onClick: () => toggleExpand(row.key), 'aria-expanded': isOpen },
          h('td', { className: 'uq-row-label', title: row.label },
            h('span', { className: 'uq-expand' }, isOpen ? '▾' : '▸'), row.label),
          h('td', null, fmt(row.requests)),
          h('td', null, h('b', null, fmt(total))),
          h('td', null, fmt(row.input)),
          h('td', null, fmt(row.cacheRead)),
          h('td', { style: { color: rateColor(rate) } }, pct(rate)),
          h('td', null, fmt(row.output)),
          h('td', null, row.reasoning > 0 ? fmt(row.reasoning) : '—')))
        if (isOpen) {
          const subRows = row.models.map((model) => {
            const modelTotal = totalOf(model)
            const modelRate = hitRateOf(model)
            const share = total > 0 ? modelTotal / total : undefined
            return h('tr', { key: model.key },
              h('td', { className: 'uq-ellipsis', title: model.label }, model.label),
              h('td', null, t('colRequests') + ' ' + fmt(model.requests)),
              h('td', null, t('colTotal') + ' ' + fmt(modelTotal)),
              h('td', null, t('colCache') + ' ' + fmt(model.cacheRead)),
              h('td', { style: { color: rateColor(modelRate) } }, t('colHitRate') + ' ' + pct(modelRate)),
              h('td', null, t('colNew') + ' ' + fmt(model.input)),
              h('td', null, t('colShare') + ' ' + pct(share)))
          })
          bodyRows.push(h('tr', { key: row.key + ':sub', className: 'uq-sub-row' },
            h('td', { colSpan: MAIN_COLUMNS.length },
              h('table', { className: 'uq-sub-table' },
                h('tbody', null, subRows)))))
        }
      }
      return h('div', null,
        h('table', { className: 'uq-table' },
          h('thead', null, h('tr', null, headerCells)),
          h('tbody', null, bodyRows)))
    }

    function RecentTable({ t, recent }) {
      const rows = recent.slice(0, 30)
      if (rows.length === 0) return null
      const headerLabels = [t('colTime'), t('colKind'), t('colProvider'), t('colModel'), t('colSession'), t('colNew'), t('colCache'), t('colOutput'), t('colTotal'), t('colHitRate')]
      const bodyRows = rows.map((row, index) => {
        const rate = hitRateOf(row)
        const kindLabel = row.kind === 'compaction' ? t('kindCompaction') : row.kind === 'aux' ? t('kindAux') : t('kindStep')
        return h('tr', { key: index },
          h('td', null, fmtDateTime(row.time)),
          h('td', null, kindLabel),
          h('td', null, row.provider),
          h('td', { className: 'uq-ellipsis', style: { maxWidth: '150px' }, title: row.model }, row.model),
          h('td', { className: 'uq-ellipsis', style: { maxWidth: '150px' }, title: row.title || row.sessionId }, row.title || row.sessionId.slice(0, 8)),
          h('td', null, fmt(row.input)),
          h('td', null, fmt(row.cacheRead)),
          h('td', null, fmt(row.output)),
          h('td', null, fmt(totalOf(row))),
          h('td', { style: { color: rateColor(rate) } }, pct(rate)))
      })
      return h('section', { className: 'uq-section' },
        h('h2', { className: 'uq-section-title' }, t('recentTitle')),
        h('table', { className: 'uq-table' },
          h('thead', null, h('tr', null, headerLabels.map((label, index) => h('th', { key: index }, label)))),
          h('tbody', null, bodyRows)))
    }

    function toLocalInput(epoch) {
      if (!Number.isFinite(epoch) || epoch <= 0) return ''
      const d = new Date(epoch)
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
    }

    function SettingsPanel({ t, cfg, quota, saveConfig, onSaved }) {
      const [draft, setDraft] = useState(null)
      const [saving, setSaving] = useState('')
      useEffect(() => {
        if (draft !== null || cfg === null || cfg === undefined) return
        const providers = {}
        const source = cfg.config?.providers ?? {}
        const ids = new Set([...Object.keys(source), ...(quota?.cards ?? []).map((card) => card.id)])
        for (const id of ids) {
          const windows = {}
          for (const winId of ['5h', '7d', 'month']) {
            const manual = source[id]?.windows?.[winId] ?? {}
            windows[winId] = {
              limit: manual.limit !== undefined ? String(manual.limit) : '',
              resetAt: manual.resetAt !== undefined ? toLocalInput(manual.resetAt) : '',
              kind: manual.kind ?? 'rolling',
            }
          }
          providers[id] = { windows }
        }
        const rulesText = (cfg.config?.providerRules ?? []).map((rule) => `${rule.pattern} => ${rule.provider}`).join('\n')
        setDraft({ providers, rulesText })
      }, [draft, cfg, quota])
      if (draft === null) return null
      const updateWindow = (providerId, winId, field, value) => {
        setDraft((prev) => ({
          ...prev,
          providers: {
            ...prev.providers,
            [providerId]: {
              windows: {
                ...prev.providers[providerId].windows,
                [winId]: { ...prev.providers[providerId].windows[winId], [field]: value },
              },
            },
          },
        }))
      }
      const save = async () => {
        const providers = {}
        for (const [providerId, entry] of Object.entries(draft.providers)) {
          const windows = {}
          for (const [winId, win] of Object.entries(entry.windows)) {
            const out = {}
            if (win.limit.trim() !== '') out.limit = Number(win.limit)
            if (win.resetAt !== '') {
              const at = new Date(win.resetAt).getTime()
              if (!Number.isNaN(at)) out.resetAt = at
            }
            if (win.kind === 'rolling' || win.kind === 'fixed') out.kind = win.kind
            if (Object.keys(out).length > 0) windows[winId] = out
          }
          if (Object.keys(windows).length > 0) providers[providerId] = { windows }
        }
        const providerRules = []
        for (const line of draft.rulesText.split('\n')) {
          const match = line.match(/^\s*(.+?)\s*=>\s*(.+?)\s*$/)
          if (match) providerRules.push({ pattern: match[1], provider: match[2] })
        }
        setSaving('…')
        try {
          await saveConfig({ providers, providerRules })
          setSaving('ok')
          onSaved()
        } catch (error) {
          setSaving(String(error?.message ?? error))
        }
      }
      return h('div', { className: 'uq-settings' },
        h('h3', { className: 'uq-section-title' }, t('settingsTitle')),
        h('p', { className: 'uq-note' }, t('settingsNote')),
        Object.keys(draft.providers).map((providerId) => h('div', { key: providerId },
          h('p', { className: 'uq-note', style: { fontWeight: 600, marginTop: '10px' } }, providerId),
          ['5h', '7d', 'month'].map((winId) => h('div', { className: 'uq-field', key: winId },
            h('span', null, t(WINDOW_LABEL_KEYS[winId])),
            h('input', {
              className: 'uq-input', type: 'number', min: '0', placeholder: t('settingsLimit'),
              value: draft.providers[providerId].windows[winId].limit,
              onChange: (event) => updateWindow(providerId, winId, 'limit', event.target.value),
            }),
            h('input', {
              className: 'uq-input', type: 'datetime-local',
              value: draft.providers[providerId].windows[winId].resetAt,
              onChange: (event) => updateWindow(providerId, winId, 'resetAt', event.target.value),
            }),
            h('select', {
              className: 'uq-input',
              value: draft.providers[providerId].windows[winId].kind,
              onChange: (event) => updateWindow(providerId, winId, 'kind', event.target.value),
            },
              h('option', { value: 'rolling' }, t('kindRolling')),
              h('option', { value: 'fixed' }, t('kindFixed'))))))),
        h('p', { className: 'uq-note', style: { fontWeight: 600, marginTop: '10px' } }, t('settingsRules')),
        h('p', { className: 'uq-note' }, t('settingsRulesHint')),
        h('textarea', {
          className: 'uq-textarea',
          value: draft.rulesText,
          onChange: (event) => setDraft((prev) => ({ ...prev, rulesText: event.target.value })),
        }),
        h('div', { style: { marginTop: '10px', display: 'flex', gap: '10px', alignItems: 'center' } },
          h('button', { className: 'uq-btn uq-btn-primary', onClick: save }, t('settingsSave')),
          saving === 'ok' && h('span', { className: 'uq-note' }, t('settingsSaved')),
          saving !== '' && saving !== 'ok' && saving !== '…' && h('span', { className: 'uq-error-text' }, t('settingsSaveFail', { message: saving }))),
      )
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

    const DIM_TABS = [
      { id: 'day', key: 'dimDay' },
      { id: 'month', key: 'dimMonth' },
      { id: 'model', key: 'dimModel' },
      { id: 'provider', key: 'dimProvider' },
      { id: 'session', key: 'dimSession' },
    ]

    function Page(props) {
      const { t, loadSnapshot, loadQuota, loadConfig, saveConfig } = props
      const [snap, setSnap] = useState(null)
      const [quota, setQuota] = useState(null)
      const [cfg, setCfg] = useState(null)
      const [failed, setFailed] = useState(false)
      const [dim, setDim] = useState('day')
      const [sort, setSort] = useState({ col: 'total', dir: -1 })
      const [expanded, setExpanded] = useState(() => new Set())
      const [settingsOpen, setSettingsOpen] = useState(false)
      const sid = useMemo(detectSid, [])

      const refreshConfig = useCallback(() => {
        loadConfig().then(setCfg).catch(() => {})
      }, [loadConfig])

      useEffect(() => {
        let alive = true
        const tick = async (first) => {
          try {
            const snapshot = await loadSnapshot()
            if (alive) { setSnap(snapshot); setFailed(false) }
          } catch {
            if (alive && first) setFailed(true)
          }
          try {
            const nextQuota = await loadQuota()
            if (alive) setQuota(nextQuota)
          } catch { /* quota section keeps its last good data */ }
        }
        void tick(true)
        refreshConfig()
        const timer = setInterval(() => { void tick(false) }, REFRESH_MS)
        return () => { alive = false; clearInterval(timer) }
      }, [loadSnapshot, loadQuota, refreshConfig])

      const toggleExpand = useCallback((key) => {
        setExpanded((prev) => {
          const next = new Set(prev)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }, [])

      const currentSession = useMemo(() => {
        if (snap === null) return undefined
        const rows = snap.dimensions.session
        if (sid !== undefined) {
          const row = rows.find((entry) => entry.key === sid)
          if (row !== undefined) return { row, sid, fallback: false }
        }
        let latest
        for (const entry of snap.pressure) {
          const row = rows.find((candidate) => candidate.key === entry.id)
          if (row === undefined) continue
          if (latest === undefined) { latest = { row, sid: entry.id, fallback: true }; continue }
        }
        if (latest === undefined) {
          const sorted = [...rows].sort((a, b) => totalOf(b) - totalOf(a))
          if (sorted.length > 0) latest = { row: sorted[0], sid: sorted[0].key, fallback: true }
        }
        return latest
      }, [snap, sid])

      const pressureOf = (id) => snap?.pressure.find((entry) => entry.id === id)

      if (snap === null) {
        return h('div', { className: 'uq-page' }, h('style', null, CSS),
          h('div', { className: 'uq-inner' },
            h('p', { className: 'uq-dim' }, failed ? t('errorHttp', { code: '—' }) : t('loading'))))
      }

      const todayRate = hitRateOf(snap.kpi.today)
      const totalRate = hitRateOf(snap.kpi.total)
      const rows = snap.dimensions[dim] ?? []
      const hasOther = rows.some((row) => row.label === '其他') || (snap.dimensions.provider ?? []).some((row) => row.label === '其他')

      return h('div', { className: 'uq-page' },
        h('style', null, CSS),
        h('div', { className: 'uq-inner' },
          h('div', { className: 'uq-head' },
            h('h1', { className: 'uq-title' }, t('title')),
            h('span', { className: 'uq-dim' }, t('updatedAt', { time: fmtTime(snap.generatedAt) })),
            h('span', { className: 'uq-dim' }, t('tz', { tz: snap.timezone })),
            failed && h('span', { className: 'uq-warn' }, t('refreshFail')),
            h('span', { style: { flex: 1 } }),
            h('button', { className: 'uq-link-btn', onClick: () => setSettingsOpen((prev) => !prev) },
              settingsOpen ? t('settingsClose') : t('settings'))),

          h('div', { className: 'uq-cards' },
            h(KpiCard, {
              label: t('kpiToday'), value: fmt(totalOf(snap.kpi.today)),
              sub: t('subRequests', { n: fmt(snap.kpi.today.requests) }) + ' · ' + t('subCache', { cache: fmt(snap.kpi.today.cacheRead) }),
            }),
            h(KpiCard, {
              label: t('kpiTodayHit'), value: pct(todayRate), valueStyle: { color: rateColor(todayRate) },
              sub: t('subIn', { in_: fmt(snap.kpi.today.input) }) + ' · ' + t('subOut', { out: fmt(snap.kpi.today.output) }),
            }),
            h(KpiCard, {
              label: t('kpiTotal'), value: fmt(totalOf(snap.kpi.total)),
              sub: snap.counts.firstTime !== undefined ? t('subSince', { day: fmtDay(snap.counts.firstTime) }) + ' · ' + t('subRequests', { n: fmt(snap.kpi.total.requests) }) : t('subRequests', { n: fmt(snap.kpi.total.requests) }),
            }),
            h(KpiCard, {
              label: t('kpiTotalHit'), value: pct(totalRate), valueStyle: { color: rateColor(totalRate) },
              sub: t('subCache', { cache: fmt(snap.kpi.total.cacheRead) }) + ' · ' + t('subIn', { in_: fmt(snap.kpi.total.input) }),
            }),
            currentSession !== undefined && h(KpiCard, {
              label: t('kpiSession') + (currentSession.fallback ? `（${t('latestActive')}）` : ''),
              value: fmt(totalOf(currentSession.row)),
              sub: h('span', { className: 'uq-ellipsis', style: { display: 'block' }, title: currentSession.row.label }, currentSession.row.label),
            }),
            currentSession !== undefined && pressureOf(currentSession.sid) !== undefined && h(KpiCard, {
              label: t('kpiPressure'),
              value: pct(pressureOf(currentSession.sid).contextWindow > 0 ? pressureOf(currentSession.sid).pressureTokens / pressureOf(currentSession.sid).contextWindow : undefined),
              sub: t('subPressure', { used: fmt(pressureOf(currentSession.sid).pressureTokens), total: fmt(pressureOf(currentSession.sid).contextWindow) }),
            })),

          h(QuotaPanel, { t, quota }),

          h('section', { className: 'uq-section' },
            h('h2', { className: 'uq-section-title' }, t('dimTitle')),
            h('div', { className: 'uq-tabs' },
              DIM_TABS.map((tab) => h('button', {
                key: tab.id,
                className: 'uq-tab' + (dim === tab.id ? ' uq-tab-active' : ''),
                onClick: () => setDim(tab.id),
              }, t(tab.key)))),
            h('p', { className: 'uq-note' }, t('expandHint'), hasOther ? ' ' + t('otherProviderHint') : ''),
            rows.length === 0
              ? h('p', { className: 'uq-note' }, t('empty'))
              : h(DimTable, { t, rows, sort, setSort, expanded, toggleExpand })),

          h(RecentTable, { t, recent: snap.recent }),

          settingsOpen && h(SettingsPanel, { t, cfg, quota, saveConfig, onSaved: refreshConfig }),

          h('div', { className: 'uq-foot' },
            h('p', null, t('footSource')),
            h('p', null, t('footSemantics')),
            h('p', null, t('footCoverage')),
            h('p', null, t('footLedger', { dir: snap.dataDir, lines: fmt(snap.counts.lines), sessions: fmt(snap.counts.sessions) })),
            snap.warnings.length > 0 && h('p', null, t('footWarnings') + '：' + snap.warnings[snap.warnings.length - 1]))),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'usage-quota: dictionaries')
        const t = ctx.locale.bind(NS)
        const loadSnapshot = async () => {
          const response = await fetch(SNAPSHOT_URL, { cache: 'no-store' })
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
          inject: () => ({ t, loadSnapshot, loadQuota, loadConfig, saveConfig }),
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
