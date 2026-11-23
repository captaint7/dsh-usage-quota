/**
 * Host half of dsh-usage-quota.
 *
 * Folds committed session events into a durable, append-only usage ledger of
 * the plugin's own (never touching any other plugin's or DSH's files), serves
 * aggregated snapshots, per-provider quota windows and a manual-config store
 * to the browser panel over authenticated same-origin web-server routes, and
 * registers a `/usage` human command.
 *
 * Counting model (one usage record per model response, never double):
 * - `assistant/message` with a model source  -> one 'step' line (usage attached).
 * - `compaction/summary`                     -> one 'compaction' line.
 * - `session/title-llm-request`              -> one 'aux' request (no usage).
 * - `llm/stream` interceptor                 -> only purpose-tagged auxiliary
 *   calls: adds usage to 'session-title', counts a failed 'compaction'
 *   (successful ones are already covered by the log), and counts any other
 *   declared purpose as 'aux'. Ordinary loop calls (no purpose) pass through
 *   untouched because the log fold already covers them.
 *
 * Token semantics, verified against this installation's session logs and
 * matching @deepseek-ai/dsh-token-meter and the dsh-usage-stat plugin:
 *   usage.inputTokens is the UNCACHED prompt share (cache is NOT included);
 *   totalTokens = input + output + cacheRead + cacheWrite (+ reasoning).
 * Zero-valued cache/reasoning fields are absent from the payload, hence `?? 0`.
 */
import {
  createLedgerWriter, dataFiles, defaultDataDir, emptyConfig, loadConfig, loadLedger, saveConfig,
} from './ledger.js'

const SNAPSHOT_PATH = '/usage-quota/api/snapshot'
const QUOTA_PATH = '/usage-quota/api/quota'
const CONFIG_PATH = '/usage-quota/api/config'

const FIVE_HOURS = 5 * 3600e3
const SEVEN_DAYS = 7 * 86400e3

// Provider quota official endpoints (read-only GETs, keyed from the harness
// credential store; keys never leave the Host).
const KIMI_USAGE_URL = 'https://api.kimi.com/coding/v1/usages'
const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
const KIMI_KEY_REFS = ['KIMI_CODING_API_KEY']
const OPENCODE_GO_KEY_REFS = ['OPENCODE_GO_API_KEY', 'OPENCODEGO_API_KEY']
const UPSTREAM_TIMEOUT_MS = 20_000
const UPSTREAM_ATTEMPTS = 2
const QUOTA_FRESH_MS = 90_000
const QUOTA_BACKGROUND_MS = 5 * 60_000
const QUOTA_WARMUP_MS = 2_500

/** Built-in provider inference rules (model id -> provider display name). */
const DEFAULT_PROVIDER_RULES = [
  { pattern: '^deepseek', provider: 'DeepSeek' },
  { pattern: '^(gpt|o[0-9]|openai)', provider: 'OpenAI' },
  { pattern: '^claude', provider: 'Anthropic' },
  { pattern: '^qwen', provider: '阿里通义' },
  { pattern: '^(kimi|moonshot|k[0-9])', provider: 'Kimi' },
  { pattern: '^glm', provider: '智谱' },
  { pattern: '^gemini', provider: 'Google' },
  { pattern: '^grok', provider: 'xAI' },
  { pattern: '^(minimax|mimo)', provider: 'MiniMax' },
  { pattern: '^longcat', provider: '美团 LongCat' },
  { pattern: '^(hy[0-9]|hunyuan)', provider: '腾讯混元' },
  { pattern: '^step', provider: '阶跃星辰' },
]

/** Local-calendar day key (YYYY-MM-DD) for one epoch-ms timestamp. */
function dayKey(time) {
  const d = new Date(time)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Local-calendar month key (YYYY-MM) for one epoch-ms timestamp. */
function monthKey(time) {
  const d = new Date(time)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function usageDeltas(usage) {
  if (usage === undefined || usage === null) return {}
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    reasoning: usage.reasoningTokens ?? 0,
  }
}

function newBucket() {
  return { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
}

function addToBucket(bucket, line) {
  bucket.requests += line.requests
  bucket.input += line.input
  bucket.cacheRead += line.cacheRead
  bucket.cacheWrite += line.cacheWrite
  bucket.output += line.output
  bucket.reasoning += line.reasoning
}

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** @param {unknown} value an ISO timestamp. @returns {number|undefined} epoch ms. */
function instant(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : at
}

/**
 * Fold one committed session event into a ledger line, or null for events
 * that carry no billable record (meta events are handled by the caller).
 * Pure: the caller applies and persists the returned line.
 */
export function foldEvent(event) {
  const data = event.data
  switch (event.type) {
    case 'assistant/message': {
      const source = data?.message?.source
      if (source?.kind !== 'model') return null
      return {
        provider: source.provider ?? 'unknown',
        model: source.model ?? 'unknown',
        kind: 'step',
        d: { requests: 1, ...usageDeltas(data.usage) },
      }
    }
    case 'compaction/summary':
      return {
        provider: data?.provider ?? 'unknown',
        model: data?.model ?? 'unknown',
        kind: 'compaction',
        d: { requests: 1, ...usageDeltas(data?.usage) },
      }
    case 'session/title-llm-request':
      return {
        provider: data?.route?.provider ?? 'unknown',
        model: data?.route?.model ?? 'unknown',
        kind: 'aux',
        d: { requests: 1 },
      }
    default:
      return null
  }
}

export async function apply(ctx, config) {
  const dataDir = typeof config?.dataDir === 'string' && config.dataDir !== ''
    ? config.dataDir : defaultDataDir()
  const files = dataFiles(dataDir)
  const writer = createLedgerWriter(files.ledger)

  /** All usage lines in memory: replayed ledger + live folds. */
  const lines = []
  /** Session display metadata: id -> {id, title, cwd, createdAt, lastActive}. */
  const sessions = new Map()
  /** Per-session highest seq folded through the history channel. */
  const histSeq = new Map()
  /**
   * Per-session highest seq carried by any ledger usage line, restored from
   * the ledger itself on replay and advanced by every live fold. The ledger
   * content is the restart-safe watermark: live-folded segments are covered
   * by it, so the next run's backfill can never re-fold them.
   */
  const lastSeq = new Map()
  /** Per-session first seq folded live; history backfill stays below it. */
  const liveFloor = new Map()
  /** Fold watermark shared by the live and history channels. */
  const watermarkOf = (sid) => Math.max(histSeq.get(sid) ?? -1, lastSeq.get(sid) ?? -1)
  const warnings = []

  let pluginConfig = await loadConfig(files.config)

  const warn = (message) => {
    warnings.push(message)
    if (warnings.length > 20) warnings.shift()
    ctx.logger?.warn?.(`usage-quota: ${message}`)
  }

  // -------------------------------------------------------------------------
  // Ledger replay & append
  // -------------------------------------------------------------------------

  const applyMeta = (line) => {
    const meta = sessions.get(line.sessionId) ?? { id: line.sessionId, title: '', cwd: '', createdAt: undefined, lastActive: 0 }
    if (typeof line.title === 'string' && line.title !== '') meta.title = line.title
    if (typeof line.cwd === 'string' && line.cwd !== '') meta.cwd = line.cwd
    if (typeof line.createdAt === 'number') meta.createdAt = line.createdAt
    if (typeof line.lastActive === 'number' && line.lastActive > meta.lastActive) meta.lastActive = line.lastActive
    sessions.set(line.sessionId, meta)
  }

  /** Persist a metadata line (best-effort; never breaks the live fold). */
  const persistMeta = (meta) => {
    void writer.append({ meta: true, sessionId: meta.id, title: meta.title, cwd: meta.cwd, createdAt: meta.createdAt, lastActive: meta.lastActive })
      .catch((error) => warn(`ledger meta append failed: ${error.message}`))
  }

  const adoptMeta = (id, header, persist) => {
    if (sessions.has(id)) return
    const meta = {
      id,
      title: '',
      cwd: typeof header?.cwd === 'string' ? header.cwd : '',
      createdAt: typeof header?.createdAt === 'number' ? header.createdAt : undefined,
      lastActive: typeof header?.createdAt === 'number' ? header.createdAt : 0,
    }
    sessions.set(id, meta)
    if (persist) persistMeta(meta)
  }

  const applyLine = (line, persist) => {
    lines.push(line)
    const meta = sessions.get(line.sessionId)
    if (meta !== undefined && line.time > meta.lastActive) meta.lastActive = line.time
    if (persist) {
      const d = {}
      for (const field of ['requests', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']) {
        if (line[field] > 0) d[field] = line[field]
      }
      void writer.append({
        sessionId: line.sessionId, seq: line.seq, time: line.time,
        provider: line.provider, model: line.model, kind: line.kind, d,
      }).catch((error) => warn(`ledger append failed: ${error.message}`))
    }
  }

  try {
    const loaded = await loadLedger(files.ledger, (line) => {
      if (line.meta === true) { applyMeta(line); return }
      const d = line.d ?? {}
      lines.push({
        sessionId: line.sessionId, seq: line.seq, time: line.time,
        provider: line.provider, model: line.model, kind: line.kind,
        requests: d.requests ?? 0, input: d.input ?? 0, output: d.output ?? 0,
        cacheRead: d.cacheRead ?? 0, cacheWrite: d.cacheWrite ?? 0, reasoning: d.reasoning ?? 0,
      })
    })
    for (const [id, seq] of loaded.histSeq) histSeq.set(id, seq)
    for (const [id, seq] of loaded.lastSeq) lastSeq.set(id, seq)
    if (loaded.skipped > 0) warn(`ignored ${loaded.skipped} unreadable ledger line(s)`)
  } catch (error) {
    warn(`ledger unreadable, starting empty: ${error.message}`)
  }

  // -------------------------------------------------------------------------
  // Live fold
  // -------------------------------------------------------------------------

  const onEvent = (session, event) => {
    adoptMeta(session.id, session.header, true)
    if (!liveFloor.has(session.id)) liveFloor.set(session.id, event.seq)
    if (event.type === 'session/title') {
      const title = event.data?.title
      const meta = sessions.get(session.id)
      if (typeof title === 'string' && title !== '' && meta !== undefined && meta.title !== title) {
        meta.title = title
        persistMeta(meta)
      }
      return
    }
    const contribution = foldEvent(event)
    if (contribution === null) return
    if (event.seq <= watermarkOf(session.id)) return
    applyLine({
      sessionId: session.id, seq: event.seq, time: event.time, ...contribution,
      requests: contribution.d.requests ?? 0,
      input: contribution.d.input ?? 0, output: contribution.d.output ?? 0,
      cacheRead: contribution.d.cacheRead ?? 0, cacheWrite: contribution.d.cacheWrite ?? 0,
      reasoning: contribution.d.reasoning ?? 0,
    }, true)
    lastSeq.set(session.id, event.seq)
  }

  const live = ctx.get('sessions')
  if (live !== undefined) {
    for (const session of live.list()) adoptMeta(session.id, session.header, true)
  }
  ctx.effect(() => ctx.on('session/created', (session) => adoptMeta(session.id, session.header, true)), 'usage-quota: session adoption')
  ctx.effect(() => ctx.on('session/event', onEvent), 'usage-quota: live fold')
  // Disposal must actually drain the append queue: a remount that replays the
  // ledger before the previous mount's writes landed would re-fold the tail.
  ctx.effect(() => async () => { await writer.flush().catch(() => {}) }, 'usage-quota: ledger flush')

  // Auxiliary usage that bypasses the step log (session titles, failed
  // compactions, other purpose-tagged calls). Lines ride the session's history
  // watermark seq: they never advance backfill and replay exactly once.
  ctx.effect(() => ctx.on('llm/stream', (options, next) => {
    const purpose = options?.purpose
    if (purpose === undefined) return next()
    const provider = typeof options.provider === 'string' ? options.provider : 'unknown'
    const model = typeof options.model === 'string' ? options.model : 'unknown'
    const sid = typeof options.sessionId === 'string' ? options.sessionId : 'unknown'
    const inner = next()
    async function* observe() {
      let usage
      let failed = false
      try {
        for await (const chunk of inner) {
          if (chunk?.type === 'usage') usage = chunk.usage
          if (chunk?.type === 'finish' && (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted')) failed = true
          yield chunk
        }
      } finally {
        const d = usageDeltas(usage)
        const hasUsage = Object.values(d).some((value) => value > 0)
        let contribution = null
        if (purpose === 'session-title') {
          if (hasUsage) contribution = { kind: 'aux', d: { requests: 0, ...d } }
        } else if (purpose === 'compaction') {
          if (failed) contribution = { kind: 'compaction', d: { requests: 1, ...d } }
        } else {
          contribution = { kind: 'aux', d: { requests: 1, ...d } }
        }
        if (contribution !== null) {
          // Auxiliary lines ride the fold watermark (not a log seq): they never
          // advance the watermark themselves and replay exactly once.
          applyLine({
            sessionId: sid, seq: Math.max(watermarkOf(sid), 0), time: Date.now(),
            provider, model, kind: contribution.kind,
            requests: contribution.d.requests ?? 0,
            input: contribution.d.input ?? 0, output: contribution.d.output ?? 0,
            cacheRead: contribution.d.cacheRead ?? 0, cacheWrite: contribution.d.cacheWrite ?? 0,
            reasoning: contribution.d.reasoning ?? 0,
          }, true)
        }
      }
    }
    return observe()
  }), 'usage-quota: auxiliary usage')

  // -------------------------------------------------------------------------
  // Aggregation
  // -------------------------------------------------------------------------

  const mergedRules = () => {
    const user = Array.isArray(pluginConfig.providerRules) ? pluginConfig.providerRules : []
    return [...user, ...DEFAULT_PROVIDER_RULES]
  }

  const ruleCache = new Map()
  const displayProvider = (line) => {
    const raw = line.provider
    if (raw !== '' && raw !== 'unknown') return raw
    const cacheKey = line.model
    const cached = ruleCache.get(cacheKey)
    if (cached !== undefined) return cached
    let resolved = '其他'
    const model = line.model.toLowerCase()
    for (const rule of mergedRules()) {
      try {
        if (new RegExp(rule.pattern, 'i').test(model)) { resolved = rule.provider; break }
      } catch { /* invalid user rule: skipped */ }
    }
    ruleCache.set(cacheKey, resolved)
    return resolved
  }

  const aggregate = () => {
    const today = dayKey(Date.now())
    const kpiToday = newBucket()
    const kpiTotal = newBucket()
    const dims = { day: new Map(), month: new Map(), model: new Map(), provider: new Map(), session: new Map() }
    const subs = { day: new Map(), month: new Map(), model: new Map(), provider: new Map(), session: new Map() }
    for (const line of lines) {
      addToBucket(kpiTotal, line)
      const lineDay = dayKey(line.time)
      if (lineDay === today) addToBucket(kpiToday, line)
      const provider = displayProvider(line)
      const keys = { day: lineDay, month: monthKey(line.time), model: line.model, provider, session: line.sessionId }
      for (const dim of Object.keys(dims)) {
        const key = keys[dim]
        let bucket = dims[dim].get(key)
        if (bucket === undefined) { bucket = newBucket(); dims[dim].set(key, bucket) }
        addToBucket(bucket, line)
        const subKey = dim === 'model' ? provider : line.model
        let subMap = subs[dim].get(key)
        if (subMap === undefined) { subMap = new Map(); subs[dim].set(key, subMap) }
        let subBucket = subMap.get(subKey)
        if (subBucket === undefined) { subBucket = newBucket(); subMap.set(subKey, subBucket) }
        addToBucket(subBucket, line)
      }
    }
    const rowOf = (key, bucket, subMap, label) => ({
      key,
      label,
      ...bucket,
      models: [...subMap.entries()]
        .map(([subKey, subBucket]) => ({ key: subKey, label: subKey, ...subBucket }))
        .sort((left, right) => (right.input + right.output + right.cacheRead + right.cacheWrite + right.reasoning)
          - (left.input + left.output + left.cacheRead + left.cacheWrite + left.reasoning)),
    })
    const dimensions = {}
    for (const dim of Object.keys(dims)) {
      dimensions[dim] = [...dims[dim].entries()].map(([key, bucket]) => {
        const meta = dim === 'session' ? sessions.get(key) : undefined
        const label = dim === 'session' ? ((meta?.title !== undefined && meta?.title !== '') ? meta.title : key.slice(0, 8)) : key
        return rowOf(key, bucket, subs[dim].get(key) ?? new Map(), label)
      })
    }
    return { kpiToday, kpiTotal, dimensions }
  }

  const buildSnapshot = () => {
    const { kpiToday, kpiTotal, dimensions } = aggregate()
    const recent = []
    const start = Math.max(0, lines.length - 60)
    for (let index = lines.length - 1; index >= start; index -= 1) {
      const line = lines[index]
      const meta = sessions.get(line.sessionId)
      recent.push({
        time: line.time, kind: line.kind, provider: displayProvider(line), model: line.model,
        sessionId: line.sessionId, title: meta?.title ?? '',
        requests: line.requests, input: line.input, output: line.output,
        cacheRead: line.cacheRead, cacheWrite: line.cacheWrite, reasoning: line.reasoning,
      })
    }
    const pressure = []
    const meter = ctx.get('tokenMeter')
    const liveSessions = ctx.get('sessions')?.list() ?? []
    if (meter !== undefined) {
      for (const session of liveSessions) {
        try {
          const reading = meter.contextPressure(session)
          if (reading !== undefined && reading !== null) {
            pressure.push({ id: session.id, pressureTokens: reading.pressureTokens, contextWindow: reading.contextWindow })
          }
        } catch { /* a session without a fold yet: skipped */ }
      }
    }
    let firstTime
    let lastTime
    for (const line of lines) {
      if (firstTime === undefined || line.time < firstTime) firstTime = line.time
      if (lastTime === undefined || line.time > lastTime) lastTime = line.time
    }
    return {
      generatedAt: Date.now(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dataDir,
      counts: { lines: lines.length, sessions: sessions.size, firstTime, lastTime },
      providers: (ctx.get('llm')?.listProviders?.() ?? []).map((p) => ({ id: p.id, name: p.name })),
      kpi: { today: kpiToday, total: kpiTotal },
      pressure,
      dimensions,
      recent,
      sessions: [...sessions.values()],
      warnings: warnings.slice(),
    }
  }

  // -------------------------------------------------------------------------
  // Quota windows
  // -------------------------------------------------------------------------

  const resolveKey = async (refs) => {
    const credentials = ctx.get('credentials')
    if (credentials === undefined) return undefined
    for (const ref of refs) {
      try {
        const resolved = await credentials.resolve(ref)
        const value = resolved?.value
        if (typeof value === 'string' && value.length > 0) return value
      } catch { /* try the next reference */ }
    }
    return undefined
  }

  const getJson = async (url, key, signal) => {
    let response
    try {
      response = await fetch(url, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' }, signal })
    } catch (error) {
      return { ok: false, code: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', message: String(error?.message ?? error) }
    }
    let body
    try {
      body = await response.json()
    } catch {
      return { ok: false, code: 'BAD_JSON', message: `HTTP ${response.status}: response is not JSON` }
    }
    if (!response.ok) {
      const message = typeof body?.error?.message === 'string' ? body.error.message
        : typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`
      return { ok: false, code: `HTTP_${response.status}`, message }
    }
    return { ok: true, body }
  }

  const readWithRetry = async (read) => {
    let result
    for (let attempt = 1; attempt <= UPSTREAM_ATTEMPTS; attempt += 1) {
      result = await read()
      if (result === undefined || result.ok === true) break
      if (result.code !== 'TIMEOUT' && result.code !== 'NETWORK') break
    }
    return result
  }

  const readJson = (url, key) => readWithRetry(() => getJson(url, key, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)))

  /**
   * Kimi for Coding /usages: `usages.limit_5h | limit_7d | limit_month_total`
   * each carry {used_ratio, reset_time}; the sibling `limits[]` array is the
   * count-based fallback for plans that report no ratio entry.
   */
  const parseKimiUsage = (body) => {
    const usages = body?.usages ?? {}
    const windows = []
    const ratioWindow = (key, id) => {
      const entry = usages[key]
      const used = finite(entry?.used_ratio)
      if (used === undefined) return
      windows.push({ id, used, resetAt: instant(entry?.reset_time) })
    }
    ratioWindow('limit_5h', '5h')
    ratioWindow('limit_7d', '7d')
    ratioWindow('limit_month_total', 'month')
    if (windows.length === 0 && Array.isArray(body?.limits)) {
      for (const entry of body.limits) {
        const duration = finite(entry?.window?.duration) ?? 0
        const unit = String(entry?.window?.timeUnit ?? '')
        const id = unit === 'TIME_UNIT_MINUTE' && duration === 300 ? '5h'
          : unit === 'TIME_UNIT_MINUTE' && duration === 10080 ? '7d' : undefined
        if (id === undefined) continue
        const cap = finite(entry?.detail?.limit)
        const remaining = finite(entry?.detail?.remaining)
        if (cap === undefined || remaining === undefined || cap <= 0) continue
        windows.push({ id, used: Math.max(0, cap - remaining) / cap, resetAt: instant(entry?.detail?.resetTime) })
      }
    }
    return windows
  }

  /** OpenCode Go /zen/go/v1/usage: `usage.{rolling,weekly,monthly}` each carry {percent, resetsAt, status}. */
  const parseOpenCodeGo = (body) => {
    const usage = body?.usage ?? {}
    const windows = []
    const windowOf = (key, id) => {
      const entry = usage[key]
      const percent = finite(entry?.percent)
      if (percent === undefined) return
      const status = typeof entry?.status === 'string' ? entry.status : 'ok'
      windows.push({ id, used: Math.max(0, percent / 100), resetAt: instant(entry?.resetsAt), exceeded: status !== 'ok' })
    }
    windowOf('rolling', '5h')
    windowOf('weekly', '7d')
    windowOf('monthly', 'month')
    return windows
  }

  let quotaCache = { at: 0, value: undefined, inFlight: undefined }

  const fetchOfficial = async () => {
    const [kimiKey, goKey] = await Promise.all([resolveKey(KIMI_KEY_REFS), resolveKey(OPENCODE_GO_KEY_REFS)])
    const providers = {}
    const reads = []
    if (kimiKey === undefined) {
      providers['kimi-coding'] = { status: 'no-key', windows: [] }
    } else {
      reads.push(readJson(KIMI_USAGE_URL, kimiKey).then((result) => {
        if (!result.ok) { providers['kimi-coding'] = { status: 'error', message: result.message, code: result.code, windows: [] }; return }
        const windows = parseKimiUsage(result.body)
        providers['kimi-coding'] = windows.length > 0
          ? { status: 'ok', windows, fetchedAt: Date.now() }
          : { status: 'error', message: '官方接口返回了无法识别的内容', code: 'BAD_PAYLOAD', windows: [] }
      }))
    }
    if (goKey === undefined) {
      providers['opencode-go'] = { status: 'no-key', windows: [] }
    } else {
      reads.push(readJson(OPENCODE_GO_USAGE_URL, goKey).then((result) => {
        if (!result.ok) { providers['opencode-go'] = { status: 'error', message: result.message, code: result.code, windows: [] }; return }
        const windows = parseOpenCodeGo(result.body)
        providers['opencode-go'] = windows.length > 0
          ? { status: 'ok', windows, fetchedAt: Date.now() }
          : { status: 'error', message: '官方接口返回了无法识别的内容', code: 'BAD_PAYLOAD', windows: [] }
      }))
    }
    await Promise.all(reads)
    // A provider blip must not blank a card that already has numbers: carry
    // the last good windows over an error and label them stale.
    const previous = quotaCache.value?.providers ?? {}
    for (const [id, entry] of Object.entries(providers)) {
      if (entry.status !== 'error') continue
      const before = previous[id]
      if (before?.status === 'ok') providers[id] = { ...before, stale: true, message: entry.message, code: entry.code }
    }
    return { fetchedAt: Date.now(), providers }
  }

  const revalidateQuota = () => {
    if (quotaCache.inFlight !== undefined) return quotaCache.inFlight
    const pending = fetchOfficial()
      .then((value) => { quotaCache = { at: Date.now(), value, inFlight: undefined }; return value })
      .catch(() => { quotaCache = { ...quotaCache, inFlight: undefined }; return quotaCache.value })
    quotaCache = { ...quotaCache, inFlight: pending }
    return pending
  }

  ctx.effect(() => {
    const warmup = setTimeout(() => { void revalidateQuota() }, QUOTA_WARMUP_MS)
    const timer = setInterval(() => { void revalidateQuota() }, QUOTA_BACKGROUND_MS)
    return () => { clearTimeout(warmup); clearInterval(timer) }
  }, 'usage-quota: quota refresh')

  /**
   * Local window statistics for one provider from the ledger alone.
   * 5h/7d are rolling windows (reset = earliest request inside + span, or
   * "not started" when empty); month is the fixed local calendar month.
   */
  const localWindowStats = (providerId, now, windowId) => {
    let start
    let end
    let kind
    if (windowId === '5h' || windowId === '7d') {
      const span = windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS
      start = now - span
      end = now
      kind = 'rolling'
    } else {
      const date = new Date(now)
      start = new Date(date.getFullYear(), date.getMonth(), 1).getTime()
      end = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()
      kind = 'fixed'
    }
    let tokens = 0
    let requests = 0
    let earliest
    for (const line of lines) {
      if (line.provider !== providerId) continue
      if (line.time < start || line.time >= end) continue
      tokens += line.input + line.output + line.cacheRead + line.cacheWrite + line.reasoning
      requests += line.requests
      if (earliest === undefined || line.time < earliest) earliest = line.time
    }
    let resetAt
    let resetSource
    if (kind === 'rolling') {
      resetAt = earliest === undefined ? undefined : earliest + (windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS)
      resetSource = earliest === undefined ? 'none' : 'local-rolling'
    } else {
      resetAt = end
      resetSource = 'local-fixed'
    }
    return { tokens, requests, earliest, kind, resetAt, resetSource }
  }

  const buildWindow = (providerId, windowId, now, officialEntry) => {
    const local = localWindowStats(providerId, now, windowId)
    const base = { id: windowId, localTokens: local.tokens, localRequests: local.requests, localSince: local.earliest }
    const official = officialEntry?.status === 'ok'
      ? officialEntry.windows.find((entry) => entry.id === windowId)
      : undefined
    if (official !== undefined) {
      return {
        ...base,
        windowKind: 'api',
        ratio: official.used,
        limitSource: 'official-api',
        remainingRatio: Math.max(0, 1 - official.used),
        resetAt: official.resetAt,
        resetSource: official.resetAt !== undefined ? 'official-api' : 'unknown',
        exceeded: official.exceeded === true,
      }
    }
    const manual = pluginConfig.providers?.[providerId]?.windows?.[windowId]
    if (manual !== undefined && Number.isFinite(manual.limit) && manual.limit > 0) {
      const used = local.tokens
      const kind = manual.kind === 'rolling' ? 'rolling' : 'fixed'
      return {
        ...base,
        windowKind: kind,
        ratio: used / manual.limit,
        limitSource: 'manual',
        limitTokens: manual.limit,
        remainingTokens: Math.max(manual.limit - used, 0),
        resetAt: Number.isFinite(manual.resetAt) && manual.resetAt > 0 ? manual.resetAt : local.resetAt,
        resetSource: Number.isFinite(manual.resetAt) && manual.resetAt > 0 ? 'manual' : local.resetSource,
        exceeded: used >= manual.limit,
      }
    }
    return {
      ...base,
      windowKind: local.kind,
      limitSource: 'unknown',
      resetAt: local.resetAt,
      resetSource: local.resetSource,
    }
  }

  const PROVIDER_DISPLAY = {
    'kimi-coding': 'Kimi for Coding',
    'opencode-go': 'OpenCode Go',
  }

  const buildQuota = async () => {
    // First open pays the provider round trip; later opens get the cache and a
    // background revalidation once the snapshot is older than QUOTA_FRESH_MS.
    if (quotaCache.value === undefined) await revalidateQuota()
    else if (Date.now() - quotaCache.at >= QUOTA_FRESH_MS) void revalidateQuota()
    const now = Date.now()
    const official = quotaCache.value?.providers ?? {}
    const ids = new Set()
    for (const [id, entry] of Object.entries(official)) {
      if (entry.status !== 'no-key') ids.add(id)
    }
    for (const line of lines) ids.add(line.provider)
    const cards = [...ids].sort().map((id) => ({
      id,
      displayName: PROVIDER_DISPLAY[id] ?? id,
      official: official[id] !== undefined
        ? { status: official[id].status, stale: official[id].stale === true, message: official[id].message, fetchedAt: official[id].fetchedAt }
        : { status: 'none' },
      windows: ['5h', '7d', 'month'].map((windowId) => buildWindow(id, windowId, now, official[id])),
    }))
    return {
      generatedAt: now,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      refreshing: quotaCache.inFlight !== undefined,
      officialFetchedAt: quotaCache.value?.fetchedAt,
      cards,
    }
  }

  // -------------------------------------------------------------------------
  // Manual configuration
  // -------------------------------------------------------------------------

  const WINDOW_IDS = new Set(['5h', '7d', 'month'])

  /** Validate and normalize a config payload from the panel. Throws on bad input. */
  const normalizeConfig = (body) => {
    if (body === null || typeof body !== 'object') throw new Error('配置必须是 JSON 对象')
    const normalized = emptyConfig()
    const providers = body.providers
    if (providers !== undefined) {
      if (providers === null || typeof providers !== 'object' || Array.isArray(providers)) {
        throw new Error('providers 必须是对象')
      }
      for (const [providerId, entry] of Object.entries(providers)) {
        if (entry === null || typeof entry !== 'object') continue
        const windows = entry.windows
        if (windows === null || typeof windows !== 'object') continue
        const kept = {}
        for (const [windowId, window] of Object.entries(windows)) {
          if (!WINDOW_IDS.has(windowId) || window === null || typeof window !== 'object') continue
          const limit = window.limit === undefined || window.limit === null || window.limit === '' ? undefined : finite(window.limit)
          if (window.limit !== undefined && window.limit !== null && window.limit !== '' && (limit === undefined || limit <= 0)) {
            throw new Error(`${providerId} ${windowId} 的上限必须是正数`)
          }
          const resetAt = window.resetAt === undefined || window.resetAt === null || window.resetAt === '' ? undefined : finite(window.resetAt)
          if (window.resetAt !== undefined && window.resetAt !== null && window.resetAt !== '' && (resetAt === undefined || resetAt <= 0)) {
            throw new Error(`${providerId} ${windowId} 的重置时刻必须是 epoch 毫秒`)
          }
          const kind = window.kind === 'rolling' ? 'rolling' : window.kind === 'fixed' ? 'fixed' : undefined
          // A bare kind without limit/resetAt changes nothing and is dropped.
          if (limit === undefined && resetAt === undefined) continue
          kept[windowId] = { ...(limit !== undefined ? { limit } : {}), ...(resetAt !== undefined ? { resetAt } : {}), ...(kind !== undefined ? { kind } : {}) }
        }
        if (Object.keys(kept).length > 0) normalized.providers[providerId] = { windows: kept }
      }
    }
    if (body.providerRules !== undefined) {
      if (!Array.isArray(body.providerRules)) throw new Error('providerRules 必须是数组')
      for (const rule of body.providerRules) {
        if (rule === null || typeof rule !== 'object') continue
        const pattern = typeof rule.pattern === 'string' ? rule.pattern : ''
        const provider = typeof rule.provider === 'string' ? rule.provider.trim() : ''
        if (pattern === '' || provider === '') continue
        try {
          new RegExp(pattern, 'i')
        } catch {
          throw new Error(`无效的供应商推断正则：${pattern}`)
        }
        normalized.providerRules.push({ pattern, provider })
      }
    }
    return normalized
  }

  const configHandler = async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    if (req.method === 'GET') {
      send(200, { config: pluginConfig, dataDir, defaults: { providerRules: DEFAULT_PROVIDER_RULES } })
      return
    }
    if (req.method === 'POST') {
      let text = ''
      try {
        text = await new Promise((resolve, reject) => {
          let size = 0
          req.on('data', (chunk) => {
            size += chunk.length
            if (size > 1_000_000) { reject(new Error('配置体过大')); req.destroy() }
            text += chunk
          })
          req.on('end', () => resolve(text))
          req.on('error', reject)
        })
      } catch (error) {
        send(400, { error: String(error?.message ?? error) })
        return
      }
      let body
      try {
        body = JSON.parse(text)
      } catch {
        send(400, { error: '请求体不是合法的 JSON' })
        return
      }
      let normalized
      try {
        normalized = normalizeConfig(body)
      } catch (error) {
        send(400, { error: String(error?.message ?? error) })
        return
      }
      try {
        await saveConfig(files.config, normalized)
      } catch (error) {
        send(500, { error: `配置写盘失败：${String(error?.message ?? error)}` })
        return
      }
      pluginConfig = normalized
      ruleCache.clear()
      send(200, { ok: true, config: pluginConfig })
      return
    }
    res.writeHead(405, { allow: 'GET, POST' })
    res.end()
  }

  // -------------------------------------------------------------------------
  // Routes & command
  // -------------------------------------------------------------------------

  ctx.inject(['webServer'], (scope) => {
    const server = scope.get('webServer')
    if (server === undefined) return
    scope.effect(() => server.register({
      kind: 'exact',
      path: SNAPSHOT_PATH,
      resource: async () => Response.json(buildSnapshot()),
    }), 'usage-quota: snapshot route')
    scope.effect(() => server.register({
      kind: 'exact',
      path: QUOTA_PATH,
      resource: async () => Response.json(await buildQuota()),
    }), 'usage-quota: quota route')
    scope.effect(() => server.register({
      kind: 'exact',
      path: CONFIG_PATH,
      handler: (req, res) => {
        configHandler(req, res).catch((error) => {
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: String(error?.message ?? error) }))
          } catch { /* socket already gone */ }
        })
      },
    }), 'usage-quota: config route')
  })

  const usageCommandText = (scope) => {
    const { kpiToday, kpiTotal } = aggregate()
    const weekStart = Date.now() - SEVEN_DAYS
    const kpiWeek = newBucket()
    const modelTotals = new Map()
    for (const line of lines) {
      if (line.time >= weekStart) addToBucket(kpiWeek, line)
      let bucket = modelTotals.get(line.model)
      if (bucket === undefined) { bucket = newBucket(); modelTotals.set(line.model, bucket) }
      addToBucket(bucket, line)
    }
    const totalOf = (bucket) => bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite + bucket.reasoning
    const rateOf = (bucket) => {
      const prompt = bucket.input + bucket.cacheRead
      return prompt > 0 ? ((bucket.cacheRead / prompt) * 100).toFixed(1) + '%' : '—'
    }
    const fmt = (value) => value.toLocaleString('en-US')
    const top = [...modelTotals.entries()]
      .sort((left, right) => totalOf(right[1]) - totalOf(left[1]))
      .slice(0, 3)
      .map(([model, bucket], index) => `${index + 1}. ${model} — ${fmt(totalOf(bucket))} tokens（命中率 ${rateOf(bucket)}）`)
    const chosen = scope === 'today' ? [['今日', kpiToday]] : scope === 'week' ? [['近 7 天', kpiWeek]] : scope === 'month' || scope === 'all' || scope === undefined || scope === ''
      ? [['今日', kpiToday], ['近 7 天', kpiWeek], ['累计', kpiTotal]] : null
    if (chosen === null) {
      return { kind: 'error', text: '用法：/usage [today|week|month|all]' }
    }
    const rows = chosen.map(([label, bucket]) => `${label}：${fmt(totalOf(bucket))} tokens（请求 ${fmt(bucket.requests)} · 输入 ${fmt(bucket.input)} · 缓存命中 ${fmt(bucket.cacheRead)} · 输出 ${fmt(bucket.output)} · 命中率 ${rateOf(bucket)}）`)
    return {
      kind: 'success',
      text: [
        'Token 用量摘要（本机口径，缓存命中率 = 缓存命中 / (输入 + 缓存命中)）',
        ...rows,
        ...(top.length > 0 ? ['', '累计 Top 模型：', ...top] : []),
        '',
        '完整五维聚合、配额窗口与重置倒计时见侧栏「Token用量统计」面板。',
      ].join('\n'),
    }
  }

  ctx.inject(['commands'], (scope) => {
    const commands = scope.get('commands')
    if (commands === undefined) return
    scope.effect(() => commands.register({
      name: 'usage',
      description: '显示本机 token 用量摘要（完整面板在侧栏「Token用量统计」）',
      input: { hint: '[today|week|month|all]' },
      handler: (invocation) => usageCommandText(invocation.rawInput.trim() || undefined),
    }), 'usage-quota: /usage command')
  })

  // -------------------------------------------------------------------------
  // History backfill & titles
  // -------------------------------------------------------------------------

  const backfillSession = async (sid, header, persistence, query, liveNow) => {
    const watermark = liveFloor.get(sid) ?? Infinity
    // The fold floor comes from the ledger itself: usage lines (live and
    // backfilled alike) plus backfill markers, so a live segment folded by a
    // previous run is never re-folded here.
    const from = watermarkOf(sid) + 1
    if (from >= watermark) return
    let events
    let handle
    try {
      if (liveNow.has(sid) && query !== undefined) {
        const inspection = await query.readSession(sid)
        events = inspection.events
      } else {
        handle = await persistence.open(sid, 'read')
        const result = await handle.read(0, undefined)
        events = result.events
      }
    } catch (error) {
      warn(`backfill read failed for ${sid}: ${String(error?.message ?? error)}`)
      return
    }
    let scanned = from - 1
    try {
      adoptMeta(sid, header, true)
      for (const event of events) {
        if (event.seq < from) continue
        if (event.seq >= watermark) break
        scanned = event.seq
        const meta = sessions.get(sid)
        if (meta !== undefined && event.time > meta.lastActive) meta.lastActive = event.time
        if (event.type === 'session/title') {
          const title = event.data?.title
          if (typeof title === 'string' && title !== '' && meta !== undefined && meta.title !== title) {
            meta.title = title
            persistMeta(meta)
          }
          continue
        }
        const contribution = foldEvent(event)
        if (contribution === null) continue
        applyLine({
          sessionId: sid, seq: event.seq, time: event.time, ...contribution,
          requests: contribution.d.requests ?? 0,
          input: contribution.d.input ?? 0, output: contribution.d.output ?? 0,
          cacheRead: contribution.d.cacheRead ?? 0, cacheWrite: contribution.d.cacheWrite ?? 0,
          reasoning: contribution.d.reasoning ?? 0,
        }, true)
        lastSeq.set(sid, event.seq)
      }
      if (scanned >= from) {
        histSeq.set(sid, scanned)
        void writer.append({ sessionId: sid, seq: scanned, hist: true })
          .catch((error) => warn(`ledger marker failed: ${error.message}`))
      }
    } finally {
      if (handle !== undefined) await handle.close().catch(() => {})
    }
  }

  ctx.inject(['sessionPersistence'], (scope) => {
    const persistence = scope.get('sessionPersistence')
    if (persistence === undefined) return
    let backfillRunning = false
    const runBackfill = async () => {
      // One in-flight pass at a time: the warmup and retry timers may overlap
      // on a slow disk, and two concurrent passes would fold history twice.
      if (backfillRunning) return
      backfillRunning = true
      try {
        let snapshots
        try {
          snapshots = await persistence.list()
        } catch {
          return
        }
        const liveNow = new Set((ctx.get('sessions')?.list() ?? []).map((session) => session.id))
        const query = ctx.get('sessionQuery')
        for (const snap of snapshots) {
          if (snap.formatStatus === 'migration-required') continue
          await backfillSession(snap.header.id, snap.header, persistence, query, liveNow)
        }
        void refreshTitles()
      } finally {
        backfillRunning = false
      }
    }
    scope.effect(() => {
      const timer = setTimeout(() => { void runBackfill() }, 1500)
      const retry = setTimeout(() => { void runBackfill() }, 30000)
      return () => { clearTimeout(timer); clearTimeout(retry) }
    }, 'usage-quota: backfill')
  })

  let refreshTitles = async () => {}
  ctx.inject(['sessionQuery'], (scope) => {
    const query = scope.get('sessionQuery')
    if (query === undefined) return
    refreshTitles = async () => {
      const ids = [...sessions.keys()]
      if (ids.length === 0) return
      try {
        const results = await query.readTitleSnapshots(ids)
        for (const result of results) {
          if (result.status === 'rejected') continue
          const title = result.value?.title?.title
          const meta = sessions.get(result.sessionId)
          if (meta !== undefined && typeof title === 'string' && title !== '' && meta.title !== title) {
            meta.title = title
            persistMeta(meta)
          }
        }
      } catch (error) {
        warn(`title refresh failed: ${error.message}`)
      }
    }
    scope.effect(() => {
      const initial = setTimeout(() => { void refreshTitles() }, 4000)
      const timer = setInterval(() => { void refreshTitles() }, 60000)
      return () => { clearTimeout(initial); clearInterval(timer) }
    }, 'usage-quota: titles')
  })
}
