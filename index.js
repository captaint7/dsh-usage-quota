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
 * Session lineage & stats (see docs/spec/requirements.md): session headers
 * contribute parentSession/origin/delegationDepth/agentPreset to meta rows,
 * and turn/start, step/start, tool/call events roll per-session counters into
 * the same rows. The snapshot API accepts an optional half-open [from, to)
 * range filter and always adds sessionTree (self + descendant totals) and
 * sessions[].stats beside the legacy fields — all additive, LEDGER_VERSION 1.
 * Dimension rows carry a tokens total, kpi.range adds tokens/hitRate in range
 * mode, and a per-day heatmap follows the range filter (trailing twelve months
 * when unbounded) with its exact window announced as heatmapWindow
 * {from, to, clamped} so the client can lay the grid out precisely. The heatmap
 * also accepts its own optional half-open window via hfrom/hto (same parsing
 * rules, 366-day cap, inverted requests collapse to zero width): when either
 * bound is present the heatmap — and only the heatmap — follows it instead of
 * from/to, so the chart can zoom without re-scoping every other snapshot block.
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
/** 第三十五轮：额度接口探测（只读 GET，用于接入新供应商时先看响应结构）。 */
const PROBE_PATH = '/usage-quota/api/probe'
/** 按需拉取「最近请求明细」的增量行（不进常规快照请求）。 */
const RECENT_PATH = '/usage-quota/api/recent'
/** 快照里最多带回的最新请求条数（面板默认只显示 10 条，更多走 RECENT_PATH）。 */
const RECENT_SNAPSHOT_MAX = 100
/** RECENT_PATH 单次最多返回的行数：约 1 MB，挡住 rlimit=天文数字 的请求。 */
const RECENT_ROUTE_MAX = 5000

const FIVE_HOURS = 5 * 3600e3
const SEVEN_DAYS = 7 * 86400e3

// Provider quota official endpoints (read-only GETs, keyed from the harness
// credential store; keys never leave the Host).
const KIMI_USAGE_URL = 'https://api.kimi.com/coding/v1/usages'
const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage'
// Command Code：窗口额度点在 /v1/billing/credits，套餐周期在 /v1/billing/subscriptions
// （两个端点都是 CLI 自己在用的，鉴权同 Provider API：Authorization: Bearer <key>）。
const COMMAND_CODE_CREDITS_URL = 'https://api.commandcode.ai/v1/billing/credits'
const COMMAND_CODE_SUBSCRIPTION_URL = 'https://api.commandcode.ai/v1/billing/subscriptions'
const KIMI_KEY_REFS = ['KIMI_CODING_API_KEY']
const OPENCODE_GO_KEY_REFS = ['OPENCODE_GO_API_KEY', 'OPENCODEGO_API_KEY']
const COMMAND_CODE_KEY_REFS = ['COMMAND_CODE_GOAT_API_KEY', 'COMMAND_CODE_API_KEY']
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

/**
 * Empty bucket: six additive counters only. `firstTime`/`lastTime` are lazy —
 * they appear on the first addToBucket and an empty bucket never carries them
 * (the client shows "no data" from their absence, not from a 0 timestamp).
 */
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
  // Range-scoped span of the lines folded into this bucket (epoch ms): the
  // earliest/latest line.time, so a narrower scope narrows the span with it.
  if (bucket.firstTime === undefined || line.time < bucket.firstTime) bucket.firstTime = line.time
  if (bucket.lastTime === undefined || line.time > bucket.lastTime) bucket.lastTime = line.time
}

/** Total token volume of one bucket (input + output + all cache + reasoning). */
function tokensOf(bucket) {
  return bucket.input + bucket.output + bucket.cacheRead + bucket.cacheWrite + bucket.reasoning
}

/**
 * Cache hit rate per the README convention (cacheHit / (input + cacheHit)),
 * null when nothing was prompt-fed inside the bucket.
 */
function hitRateOf(bucket) {
  const prompt = bucket.input + bucket.cacheRead
  return prompt > 0 ? bucket.cacheRead / prompt : null
}

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * @param {unknown} value an ISO timestamp or a numeric epoch (seconds or ms).
 * @returns {number|undefined} epoch ms.
 */
export function instant(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Numeric epoch: seconds below 1e11, milliseconds above (DEF-5).
    return Math.abs(value) < 1e11 ? value * 1000 : value
  }
  if (typeof value !== 'string' || value === '') return undefined
  const at = Date.parse(value)
  if (!Number.isNaN(at)) return at
  // Stringified epoch ('1763946000' / '1763946000000'): Date.parse gives NaN,
  // so fall back to the same magnitude-based conversion.
  const epoch = Number(value.trim())
  if (value.trim() !== '' && Number.isFinite(epoch)) {
    return Math.abs(epoch) < 1e11 ? epoch * 1000 : epoch
  }
  return undefined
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
  /**
   * Replay-time copy of lastSeq: the seq coverage proven by on-disk usage
   * lines. The backfill lower bound must respect it (a segment persisted by
   * a previous run is never re-folded), but a live fold from THIS run sits
   * at/above the live floor and must not raise that bound — otherwise a
   * history gap below the first live event would be skipped forever (DEF-1).
   */
  const ledgerLastSeq = new Map()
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

  /**
   * Pick the session-stat counters out of an untrusted ledger payload:
   * only finite, non-negative numbers survive (contract §7.2, t1 §4.1).
   */
  const sanitizeStats = (raw) => {
    const stats = {}
    for (const key of ['turns', 'steps', 'toolCalls', 'firstEventAt', 'lastEventAt']) {
      const value = raw?.[key]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) stats[key] = value
    }
    return stats
  }

  const applyMeta = (line) => {
    const meta = sessions.get(line.sessionId) ?? {
      id: line.sessionId, title: '', cwd: '', createdAt: undefined, lastActive: 0, parentSession: null,
    }
    if (typeof line.title === 'string' && line.title !== '') meta.title = line.title
    if (typeof line.cwd === 'string' && line.cwd !== '') meta.cwd = line.cwd
    if (typeof line.createdAt === 'number') meta.createdAt = line.createdAt
    if (typeof line.lastActive === 'number' && line.lastActive > meta.lastActive) meta.lastActive = line.lastActive
    // Lineage + rolling stats are additive columns: old meta lines simply lack
    // them and every field applies only when present (t1 §4.1 双向兼容).
    if (typeof line.parentSession === 'string') meta.parentSession = line.parentSession
    if (typeof line.origin === 'string') meta.origin = line.origin
    if (typeof line.delegationDepth === 'number' && Number.isFinite(line.delegationDepth)) meta.delegationDepth = line.delegationDepth
    if (typeof line.agentPreset === 'string') meta.agentPreset = line.agentPreset
    if (line.stats !== null && typeof line.stats === 'object' && !Array.isArray(line.stats)) meta.stats = sanitizeStats(line.stats)
    // Stats watermark: additive column, old rows lack it (default -1). Applied
    // monotonically so a stale or reordered meta line can never regress it;
    // the replayed value doubles as the persist baseline, so a remounted
    // session with no new events is not rewritten at disposal.
    if (typeof line.statsSeq === 'number' && Number.isFinite(line.statsSeq) && line.statsSeq >= 0) {
      meta.statsSeq = Math.max(meta.statsSeq ?? -1, Math.floor(line.statsSeq))
      statsPersistedSeq.set(line.sessionId, meta.statsSeq)
    }
    sessions.set(line.sessionId, meta)
  }

  /** Persist a metadata line (best-effort; never breaks the live fold). */
  const persistMeta = (meta) => {
    const line = { meta: true, sessionId: meta.id, title: meta.title, cwd: meta.cwd, createdAt: meta.createdAt, lastActive: meta.lastActive }
    if (typeof meta.parentSession === 'string') line.parentSession = meta.parentSession
    if (typeof meta.origin === 'string') line.origin = meta.origin
    if (typeof meta.delegationDepth === 'number') line.delegationDepth = meta.delegationDepth
    if (typeof meta.agentPreset === 'string') line.agentPreset = meta.agentPreset
    if (meta.stats !== undefined) line.stats = meta.stats
    if (typeof meta.statsSeq === 'number') line.statsSeq = meta.statsSeq
    void writer.append(line)
      .catch((error) => warn(`ledger meta append failed: ${error.message}`))
  }

  /** Copy the lineage fields out of a session header; true when anything changed. */
  const adoptLineage = (meta, header) => {
    let changed = false
    if (typeof header?.parentSession === 'string' && meta.parentSession !== header.parentSession) {
      meta.parentSession = header.parentSession
      changed = true
    }
    if (typeof header?.origin === 'string' && meta.origin !== header.origin) { meta.origin = header.origin; changed = true }
    if (typeof header?.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) && meta.delegationDepth !== header.delegationDepth) {
      meta.delegationDepth = header.delegationDepth
      changed = true
    }
    if (typeof header?.agentPreset === 'string' && meta.agentPreset !== header.agentPreset) { meta.agentPreset = header.agentPreset; changed = true }
    return changed
  }

  const adoptMeta = (id, header, persist) => {
    if (sessions.has(id)) return
    const meta = {
      id,
      title: '',
      cwd: typeof header?.cwd === 'string' ? header.cwd : '',
      createdAt: typeof header?.createdAt === 'number' ? header.createdAt : undefined,
      lastActive: typeof header?.createdAt === 'number' ? header.createdAt : 0,
      parentSession: null,
    }
    adoptLineage(meta, header)
    sessions.set(id, meta)
    if (persist) persistMeta(meta)
  }

  /**
   * Rolling per-session statistics (contract §5.2): turns = turn/start count,
   * steps = step/start count, toolCalls = tool/call count, and the first/last
   * event timestamps every event rolls forward. The stats channel keeps its
   * own watermark — meta.statsSeq, the highest event seq counted, persisted as
   * an additive meta column — so it never double-counts what a previous run
   * already persisted even when the usage fold watermark differs (usage lines
   * and meta rows throttle independently). `persist` throttles the meta line
   * to one per session per 5 s so a busy session cannot inflate the ledger
   * (t1 risk R5); counters themselves always advance in memory.
   */
  const STATS_PERSIST_GAP_MS = 5000
  const statsPersistedAt = new Map()
  const statsPersistedSeq = new Map()
  /** Persist one meta row and remember the stats watermark it carries. */
  const persistStats = (meta) => {
    statsPersistedAt.set(meta.id, Date.now())
    if (typeof meta.statsSeq === 'number') statsPersistedSeq.set(meta.id, meta.statsSeq)
    persistMeta(meta)
  }
  const bumpStats = (sid, event, persist) => {
    const meta = sessions.get(sid)
    if (meta === undefined) return false
    if (!Number.isSafeInteger(event.seq) || event.seq < 0) return false
    if (event.seq <= (meta.statsSeq ?? -1)) return false
    const countsTurn = event.type === 'turn/start'
    const countsStep = event.type === 'step/start'
    const countsCall = event.type === 'tool/call'
    const time = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : undefined
    if (!countsTurn && !countsStep && !countsCall && time === undefined) return false
    let stats = meta.stats
    if (stats === undefined) stats = meta.stats = {}
    if (countsTurn) stats.turns = (stats.turns ?? 0) + 1
    if (countsStep) stats.steps = (stats.steps ?? 0) + 1
    if (countsCall) stats.toolCalls = (stats.toolCalls ?? 0) + 1
    if (time !== undefined) {
      if (stats.firstEventAt === undefined || time < stats.firstEventAt) stats.firstEventAt = time
      if (stats.lastEventAt === undefined || time > stats.lastEventAt) stats.lastEventAt = time
    }
    // The watermark only advances past events that actually carried something
    // to count; skipped (counter-less, time-less) events stay below it.
    meta.statsSeq = event.seq
    if (!persist) return true
    const now = Date.now()
    if (now - (statsPersistedAt.get(sid) ?? 0) < STATS_PERSIST_GAP_MS) return true
    persistStats(meta)
    return true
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
    for (const [id, seq] of loaded.lastSeq) ledgerLastSeq.set(id, seq)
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
    // Stats guard on their own persisted watermark (meta.statsSeq), not on the
    // usage fold watermark: an event counted by a previous run (even one whose
    // usage line was never persisted) is never counted twice.
    bumpStats(session.id, event, true)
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
  // It also lands one final meta row per session whose stats moved since the
  // last throttled persist (at most one line per session, negligible), so the
  // persisted statsSeq watermark always matches the counted state.
  ctx.effect(() => async () => {
    for (const meta of sessions.values()) {
      if (meta.stats !== undefined && meta.statsSeq !== statsPersistedSeq.get(meta.id)) persistMeta(meta)
    }
    await writer.flush().catch(() => {})
  }, 'usage-quota: ledger flush')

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

  /**
   * Aggregate one line scope into dimension buckets. `kpiToday`/`kpiTotal`
   * always measure the full ledger so the legacy KPI cards keep their meaning
   * under any range filter (contract §6.2, t1 risk R8); only the dimensions
   * narrow to the scope.
   */
  const aggregate = (scopeLines) => {
    const scope = scopeLines ?? lines
    const today = dayKey(Date.now())
    const kpiToday = newBucket()
    const kpiTotal = newBucket()
    const dims = { day: new Map(), month: new Map(), model: new Map(), provider: new Map(), session: new Map() }
    const subs = { day: new Map(), month: new Map(), model: new Map(), provider: new Map(), session: new Map() }
    for (const line of lines) {
      addToBucket(kpiTotal, line)
      if (dayKey(line.time) === today) addToBucket(kpiToday, line)
    }
    for (const line of scope) {
      const lineDay = dayKey(line.time)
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
      tokens: tokensOf(bucket),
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

  /**
   * Session lineage tree (contract §4.2): every known session becomes a node
   * (self = its usage inside the scope); total = self + all descendants, and
   * only roots (no resolvable parent) sit at the top level. Parent chains are
   * followed child -> parent with a revisit set, so a cycle is cut at the
   * revisiting node and a dangling parentSession degrades that node to a
   * root — the tree can never crash or double-count on a corrupt chain
   * (t1 risks R2/R3; depth comes from the resolved tree, not delegationDepth).
   */
  const buildSessionTree = (scopeLines) => {
    const selfOf = new Map()
    for (const line of scopeLines) {
      let bucket = selfOf.get(line.sessionId)
      if (bucket === undefined) { bucket = newBucket(); selfOf.set(line.sessionId, bucket) }
      addToBucket(bucket, line)
    }
    const nodeOf = new Map()
    const nodeFor = (id) => {
      let node = nodeOf.get(id)
      if (node === undefined) {
        const meta = sessions.get(id)
        node = {
          sessionId: id,
          title: typeof meta?.title === 'string' ? meta.title : '',
          parentSession: typeof meta?.parentSession === 'string' ? meta.parentSession : null,
          depth: 0,
          self: selfOf.get(id) ?? newBucket(),
          children: [],
          total: newBucket(),
        }
        nodeOf.set(id, node)
      }
      return node
    }
    for (const id of sessions.keys()) nodeFor(id)
    for (const id of selfOf.keys()) nodeFor(id)
    const rootOf = new Map()
    const resolveRoot = (id) => {
      const known = rootOf.get(id)
      if (known !== undefined) return known
      const seen = new Set([id])
      let cursor = id
      let cyclic = false
      for (;;) {
        const parent = nodeOf.get(cursor).parentSession
        if (typeof parent !== 'string' || !nodeOf.has(parent)) break
        if (seen.has(parent)) { cyclic = true; break }
        seen.add(parent)
        cursor = parent
      }
      // A revisit cuts the chain: the whole ring degrades to its
      // deterministically smallest member, so every node of the cycle resolves
      // to the SAME root and can never attach to each other (contract §4.2,
      // t1 risk R2); a dangling parent resolves to the chain top.
      const root = cyclic ? [...seen].reduce((smallest, member) => (member < smallest ? member : smallest)) : cursor
      for (const member of seen) rootOf.set(member, root)
      return root
    }
    const childMap = new Map()
    for (const id of nodeOf.keys()) {
      const root = resolveRoot(id)
      if (root === id) continue
      const parent = nodeOf.get(id).parentSession
      let list = childMap.get(parent)
      if (list === undefined) { list = []; childMap.set(parent, list) }
      list.push(id)
    }
    const totals = new Map()
    const totalOf = (id, visiting) => {
      const cached = totals.get(id)
      if (cached !== undefined) return cached
      const node = nodeOf.get(id)
      // Cycle cut: answer self without caching so a corrupt ring still sums.
      if (visiting.has(id)) return { ...node.self }
      visiting.add(id)
      const total = { ...node.self }
      for (const child of childMap.get(id) ?? []) {
        const childTotal = totalOf(child, visiting)
        total.requests += childTotal.requests
        total.input += childTotal.input
        total.cacheRead += childTotal.cacheRead
        total.cacheWrite += childTotal.cacheWrite
        total.output += childTotal.output
        total.reasoning += childTotal.reasoning
        // The time span is a case of min/max, not a sum: a subtree total starts
        // at the earliest and ends at the latest line of any node in it.
        if (childTotal.firstTime !== undefined
          && (total.firstTime === undefined || childTotal.firstTime < total.firstTime)) {
          total.firstTime = childTotal.firstTime
        }
        if (childTotal.lastTime !== undefined
          && (total.lastTime === undefined || childTotal.lastTime > total.lastTime)) {
          total.lastTime = childTotal.lastTime
        }
      }
      visiting.delete(id)
      totals.set(id, total)
      return total
    }
    const setDepth = (id, depth, visiting) => {
      nodeOf.get(id).depth = depth
      if (visiting.has(id)) return
      visiting.add(id)
      for (const child of childMap.get(id) ?? []) setDepth(child, depth + 1, visiting)
      visiting.delete(id)
    }
    const roots = []
    for (const id of nodeOf.keys()) {
      const node = nodeOf.get(id)
      node.total = totalOf(id, new Set())
      if (resolveRoot(id) !== id) {
        nodeOf.get(node.parentSession).children.push(node)
        continue
      }
      setDepth(id, 0, new Set())
      roots.push(node)
    }
    return roots
  }

  /**
   * Serialize one session for the snapshot (contract §7.2): lineage fields and
   * the rolling stats object, with steps derived from the full ledger, never
   * the range scope (lifetime count, consistent with the persisted counters)
   * when no persisted counter exists (exact historical replay, §5.2), and
   * durationMs = lastEventAt - firstEventAt, falling back to the idle-inclusive
   * lastActive - createdAt approximation for legacy sessions.
   */
  const serializeSession = (meta, stepCount) => {
    const out = {
      id: meta.id,
      title: meta.title,
      cwd: meta.cwd,
      createdAt: meta.createdAt,
      lastActive: meta.lastActive,
      parentSession: typeof meta.parentSession === 'string' ? meta.parentSession : null,
    }
    if (meta.origin !== undefined) out.origin = meta.origin
    if (meta.delegationDepth !== undefined) out.delegationDepth = meta.delegationDepth
    if (meta.agentPreset !== undefined) out.agentPreset = meta.agentPreset
    const stats = meta.stats !== undefined ? { ...meta.stats } : {}
    if (stats.steps === undefined && stepCount !== undefined) stats.steps = stepCount
    if (Object.keys(stats).length > 0) {
      let durationMs
      if (stats.firstEventAt !== undefined && stats.lastEventAt !== undefined && stats.lastEventAt >= stats.firstEventAt) {
        durationMs = stats.lastEventAt - stats.firstEventAt
      } else if (typeof meta.createdAt === 'number' && typeof meta.lastActive === 'number' && meta.lastActive >= meta.createdAt) {
        durationMs = meta.lastActive - meta.createdAt
      }
      if (durationMs !== undefined) stats.durationMs = durationMs
      out.stats = stats
    }
    return out
  }

  /**
   * Half-open [from, to) range for one snapshot request (contract §7.1):
   * invalid values (non-numeric, negative, NaN) fall back to unbounded, and
   * from >= to simply filters everything out — never an error.
   *
   * `hfrom`/`hto` are the heatmap's own window bounds and follow exactly the
   * same parsing rules; they never scope any other snapshot block.
   */
  const rangeBound = (raw) => {
    // Blank (or whitespace-only) values mean "not passed": Number('') === 0
    // would otherwise turn an empty from/to into the epoch.
    if (raw === null || String(raw).trim() === '') return undefined
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  const parseRange = (request) => {
    const range = { from: undefined, to: undefined, hfrom: undefined, hto: undefined }
    try {
      const params = new URL(request.url).searchParams
      range.from = rangeBound(params.get('from'))
      range.to = rangeBound(params.get('to'))
      range.hfrom = rangeBound(params.get('hfrom'))
      range.hto = rangeBound(params.get('hto'))
    } catch { /* no request object: unbounded, same as a parameterless GET */ }
    return range
  }

  /**
   * The heatmap's own half-open window request: `{from: hfrom, to: hto}` as
   * soon as one of the two is a valid bound, otherwise undefined so the heatmap
   * falls back to the top-bar from/to (and then to the trailing 12 months).
   * This is what makes the heatmap independent of the top-bar filter: kpi,
   * dimensions, recent, counts and sessionTree keep following from/to only.
   */
  const heatRangeOf = (range) => {
    const from = range?.hfrom
    const to = range?.hto
    return from === undefined && to === undefined ? undefined : { from, to }
  }

  /**
   * How many newest request rows the periodic snapshot carries (`?rlimit=N`).
   * Measured on a real ledger: one row is ~211 bytes, so 100 rows ≈ 21 KB per
   * 3 s poll — cheap. Anything larger goes through the on-demand /recent route
   * instead, because a full list of this profile's 6k+ rows would be >1 MB on
   * every poll.
   */
  const parseRecentLimit = (request, cap = RECENT_SNAPSHOT_MAX) => {
    try {
      const raw = new URL(request.url).searchParams.get('rlimit')
      const n = Number.parseInt(raw ?? '', 10)
      if (!Number.isSafeInteger(n) || n <= 0) return cap
      return Math.min(n, cap)
    } catch { return cap }
  }

  /**
   * Half-open [from, to) window (epoch ms) the per-day heatmap series covers,
   * announced to the client as snapshot.heatmapWindow so it can lay out the
   * grid without guessing. `range` here is the heatmap's own request (see
   * heatRangeOf — either hfrom/hto or the top-bar from/to):
   * - unbounded request: unchanged trailing 12 calendar months, i.e.
   *   [first day of 11 months ago, tomorrow 00:00) — still the full window;
   * - ranged request: [range.from ?? (to minus 12 months), min(range.to ?? tomorrow, tomorrow))
   *   so the heatmap follows the range it was given, never covering future days;
   * - the span cap is NOT a fixed day count: a request that is exactly one natural
   *   year (local Jan 1 00:00 → next Jan 1 00:00) keeps that whole year (365 days,
   *   366 in a leap year); anything else is cut to its most recent 366 days and
   *   flagged clamped (the client still gets a bounded number of day cells);
   *   an inverted request (from > to after the tomorrow clamp) collapses to a
   *   zero-width window at `to` — an empty series, never a negative span.
   */
  const HEATMAP_MAX_SPAN = 366 * 86400e3
  /**
   * 当区间正好是一个自然年时返回该年的跨度（平年 365 天 / 闰年 366 天），否则
   * undefined。自然年的判定用本地日历：起点必须是 1 月 1 日 00:00:00.000，
   * 终点必须是次年 1 月 1 日 00:00:00.000 —— 只看天数会被闰年/跨时区误判。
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
  const heatSpanCapOf = (from, to) => naturalYearSpanOf(from, to) ?? HEATMAP_MAX_SPAN
  const shiftMonths = (time, months) => {
    const date = new Date(time)
    return new Date(date.getFullYear(), date.getMonth() + months, date.getDate()).getTime()
  }
  const heatmapWindowOf = (now, range) => {
    const today = new Date(now)
    const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1).getTime()
    const from = range?.from
    const to = range?.to
    if (from === undefined && to === undefined) {
      return { from: new Date(today.getFullYear(), today.getMonth() - 11, 1).getTime(), to: tomorrow, clamped: false }
    }
    const end = Math.min(to ?? tomorrow, tomorrow)
    let start = from ?? shiftMonths(end, -12)
    let clamped = false
    // 上限跟着所选区间走：自然年整年不截断（平年 365 / 闰年 366），其余最多 366 天。
    const cap = heatSpanCapOf(from, end)
    if (start < end - cap) {
      start = end - cap
      clamped = true
    }
    if (start > end) start = end
    return { from: start, to: end, clamped }
  }

  /**
   * Per-day totals for the contribution-style heatmap:
   * [{d, tokens, requests, cacheRead}] bucketed by local calendar day — the
   * same dayKey convention as dimensions.day — over the heatmapWindow of this
   * request. Zero days are left to the client to pad (the window metadata
   * tells it exactly which days to pad).
   */
  const buildHeatmap = (now, range, heatmapWindow = heatmapWindowOf(now, range), match = true) => {
    const days = new Map()
    for (const line of lines) {
      if (line.time < heatmapWindow.from || line.time >= heatmapWindow.to) continue
      // 第二十七轮：热力图与其它模块共用「会话 / 供应商 / 模型」筛选。
      if (match !== true && !match(line)) continue
      const key = dayKey(line.time)
      let day = days.get(key)
      if (day === undefined) { day = { d: key, tokens: 0, requests: 0, cacheRead: 0 }; days.set(key, day) }
      day.tokens += tokensOf(line)
      day.requests += line.requests
      day.cacheRead += line.cacheRead
    }
    return [...days.values()].sort((left, right) => (left.d < right.d ? -1 : left.d > right.d ? 1 : 0))
  }

  /**
   * 第二十七轮：Token 用量统计的「会话 / 供应商 / 模型」三维筛选。
   * 都是单值（空串 = 全部），由 `/snapshot` 的 `session` / `provider` / `model` 查询参数传入。
   * 三者的选项列表**互相联动**：某一维的选项 = 在时间区间 + 另外两维筛选下仍然出现的取值。
   */
  const parseFilters = (request) => {
    let url
    try {
      url = new URL(request?.url ?? '', 'http://localhost')
    } catch {
      return { provider: '', model: '', session: '' }
    }
    const pick = (name) => {
      const value = url.searchParams.get(name)
      return typeof value === 'string' ? value.trim().slice(0, 200) : ''
    }
    return { provider: pick('provider'), model: pick('model'), session: pick('session') }
  }

  /** 单行是否命中三维筛选（空串表示该维不筛）。 */
  const filterMatchOf = (filters) => (line) => {
    if (filters.provider !== '' && displayProvider(line) !== filters.provider) return false
    if (filters.model !== '' && (line.model ?? '') !== filters.model) return false
    if (filters.session !== '' && line.sessionId !== filters.session) return false
    return true
  }

  /**
   * 联动选项：一次遍历同时取三组候选值，每维**忽略自身的筛选**、只看另外两维
   * （这样下拉里才有「换成别的」的余地）。`baseLines` 已按时间区间收窄。
   */
  const buildFilterFacets = (baseLines, filters) => {
    const providers = new Set()
    const models = new Set()
    const sessionIds = new Set()
    for (const line of baseLines) {
      const provider = displayProvider(line)
      const model = line.model ?? ''
      const matchesProvider = filters.provider === '' || provider === filters.provider
      const matchesModel = filters.model === '' || model === filters.model
      const matchesSession = filters.session === '' || line.sessionId === filters.session
      // 每一维都忽略「自己」的选中值，只受另外两维约束。
      if (matchesModel && matchesSession) providers.add(provider)
      if (matchesProvider && matchesSession) models.add(model)
      if (matchesProvider && matchesModel) sessionIds.add(line.sessionId)
    }
    return { providers, models, sessionIds }
  }

  /** 下拉选项：稳定排序，并保证「当前选中值」始终在列表里（哪怕它已经没有数据）。 */
  const facetListOf = (values, selected) => {
    const list = [...values].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    if (selected !== '' && !list.includes(selected)) list.unshift(selected)
    return list
  }

  /**
   * @param {{from?: number, to?: number, hfrom?: number, hto?: number}} range
   * @param {number} recentLimit how many newest request rows to embed; the
   *   periodic snapshot passes RECENT_SNAPSHOT_MAX, the on-demand /recent route
   *   passes Infinity to return the whole range.
   */
  const buildSnapshot = (range, recentLimit = RECENT_SNAPSHOT_MAX, filters = { provider: '', model: '', session: '' }) => {
    const now = Date.now()
    const from = range?.from
    const to = range?.to
    const ranged = from !== undefined || to !== undefined
    const match = filterMatchOf(filters)
    const rangeLines = ranged
      ? lines.filter((line) => (from === undefined || line.time >= from) && (to === undefined || line.time < to))
      : lines
    const scopeLines = filters.provider === '' && filters.model === '' && filters.session === ''
      ? rangeLines
      : rangeLines.filter(match)
    const { kpiToday, kpiTotal, dimensions } = aggregate(scopeLines)
    // Range mode only (unchanged: null when unbounded), with the total-token
    // volume and the README hit rate beside the raw bucket fields.
    let kpiRange = null
    if (ranged) {
      kpiRange = newBucket()
      for (const line of scopeLines) addToBucket(kpiRange, line)
      kpiRange.tokens = tokensOf(kpiRange)
      kpiRange.hitRate = hitRateOf(kpiRange)
    }
    // Steps are derived from the FULL ledger, never the range scope: the
    // persisted counters they backfill are lifetime counts (contract §5.2),
    // and mixing a range-scoped derivation with lifetime stats would show
    // inconsistent rows under a time filter.
    const stepCounts = new Map()
    for (const line of lines) {
      if (line.kind !== 'step') continue
      stepCounts.set(line.sessionId, (stepCounts.get(line.sessionId) ?? 0) + 1)
    }
    const recent = []
    // recentLimit = Infinity collapses the lower bound to 0 → the whole range.
    const start = Math.max(0, scopeLines.length - recentLimit)
    for (let index = scopeLines.length - 1; index >= start; index -= 1) {
      const line = scopeLines[index]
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
    for (const line of scopeLines) {
      if (firstTime === undefined || line.time < firstTime) firstTime = line.time
      if (lastTime === undefined || line.time > lastTime) lastTime = line.time
    }
    // The heatmap follows its own window when the request carries hfrom/hto,
    // else the top-bar from/to, else the trailing 12 months. Everything above
    // (kpi/dimensions/recent/counts/sessionTree) is scoped by from/to only.
    const heatRange = heatRangeOf(range) ?? range
    const heatmapWindow = heatmapWindowOf(now, heatRange)
    // 第二十七轮：三维筛选的联动候选项。时间区间用「快照区间」（不含热力图自己的窗口）。
    const facetSets = buildFilterFacets(rangeLines, filters)
    const facets = {
      providers: facetListOf(facetSets.providers, filters.provider),
      models: facetListOf(facetSets.models, filters.model),
      sessions: facetListOf(facetSets.sessionIds, filters.session).map((id) => ({
        id,
        title: sessions.get(id)?.title ?? '',
      })),
    }
    return {
      generatedAt: now,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      dataDir,
      counts: { lines: scopeLines.length, sessions: sessions.size, firstTime, lastTime },
      providers: (ctx.get('llm')?.listProviders?.() ?? []).map((p) => ({ id: p.id, name: p.name })),
      kpi: { today: kpiToday, total: kpiTotal, range: kpiRange },
      heatmap: buildHeatmap(now, heatRange, heatmapWindow, match),
      heatmapWindow,
      pressure,
      dimensions,
      recent,
      sessionTree: buildSessionTree(scopeLines),
      sessions: [...sessions.values()].map((meta) => serializeSession(meta, stepCounts.get(meta.id))),
      // 第二十七轮：三维筛选的当前值 + 联动候选项（已按另外两维收窄）。
      filters: {
        provider: filters.provider,
        model: filters.model,
        session: filters.session,
        facets: facets,
      },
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

  /**
   * 第三十五轮：声明式额度解析。
   *
   * 目标是「接一家新供应商不用改代码」：用户在卡片配置里填
   *   - urls：候选 URL 列表（探测用）
   *   - rule：每个窗口从哪条 URL、取什么字段
   * Host 只实现三种**计算模式**（覆盖目前见到的全部形态），不做表达式引擎：
   *   ratio    已用比例直接给（Kimi：0.0553）
   *   percent  百分比（OpenCode Go：4 → 0.04）
   *   usedOverCap  已用 / 上限（Command Code：0.93 / 14）
   */
  const QUOTA_MODES = ['ratio', 'percent', 'usedOverCap']
  const MAX_PROBE_URLS = 6
  const MAX_PROBE_BYTES = 120_000

  /** 点路径取值：`a.b.0.c`，容忍缺字段与数组下标。 */
  const pickPath = (value, path) => {
    if (typeof path !== 'string' || path === '') return undefined
    let cursor = value
    for (const part of path.split('.')) {
      if (cursor === null || cursor === undefined) return undefined
      if (Array.isArray(cursor)) {
        const index = Number.parseInt(part, 10)
        if (!Number.isSafeInteger(index)) return undefined
        cursor = cursor[index]
        continue
      }
      if (typeof cursor !== 'object') return undefined
      cursor = cursor[part]
    }
    return cursor
  }

  /** 单窗口取值：按 mode 把 (used/percent/cap) 换算成 0..1 的比例。 */
  const windowFromRule = (body, rule) => {
    if (rule === null || typeof rule !== 'object') return undefined
    const mode = QUOTA_MODES.includes(rule.mode) ? rule.mode : 'ratio'
    const reset = instant(pickPath(body, rule.reset))
    if (mode === 'ratio' || mode === 'percent') {
      const raw = finite(pickPath(body, rule.used))
      if (raw === undefined) return undefined
      const used = mode === 'percent' ? raw / 100 : raw
      if (!(used >= 0)) return undefined
      return { ratio: Math.min(1, Math.max(0, used)), resetAt: reset, exceeded: rule.exceeded === true }
    }
    const used = finite(pickPath(body, rule.used))
    const cap = finite(pickPath(body, rule.cap))
    if (used === undefined || cap === undefined || cap <= 0) return undefined
    return {
      ratio: Math.min(1, Math.max(0, used / cap)),
      resetAt: reset,
      exceeded: rule.exceeded === true,
      limitTokens: Math.round(cap),
      remainingTokens: Math.max(0, Math.round(cap - used)),
    }
  }

  /**
   * 声明式规则 → windows。`sources` 是 {url: body} 的映射（同一家的多个端点），
   * rule.url 指向用哪一个；缺省用第一条。
   */
  const parseDeclaredQuota = (rule, sources) => {
    const windows = []
    if (rule === null || typeof rule !== 'object') return windows
    const byWindow = rule.windows
    if (byWindow === null || typeof byWindow !== 'object') return windows
    const defaultUrl = Array.isArray(rule.urls) && rule.urls.length > 0 ? rule.urls[0] : undefined
    for (const [windowId, entry] of Object.entries(byWindow)) {
      if (entry === null || typeof entry !== 'object') continue
      const url = typeof entry.url === 'string' && entry.url !== '' ? entry.url : defaultUrl
      const body = url === undefined ? undefined : sources?.[url]
      if (body === undefined) continue
      const parsed = windowFromRule(body, entry)
      if (parsed === undefined) continue
      windows.push({ id: windowId, ...parsed })
    }
    return windows
  }

  /** 该供应商是否配了声明式规则（有它就不再走内置解析）。 */
  const declareOf = (providerId) => {
    const rule = pluginConfig.providers?.[providerId]?.quotaRule
    if (rule === null || typeof rule !== 'object') return undefined
    if (!Array.isArray(rule.urls) || rule.urls.length === 0) return undefined
    return rule
  }

  /**
   * Command Code（`/v1/billing/credits`，CLI 自己用的就是这个端点）：
   * `windowLimits.fiveHour | weekly` 各带 {used, cap, resetAt, exceeded}，单位是**额度点**
   * （credit），不是 token；`credits.monthlyCredits` 是当月剩余额度点。
   * used/cap → 比例；cap 为 0 或缺失时无法算比例，直接跳过该窗口。
   * 另取 `/v1/billing/subscriptions` 的 `currentPeriodStart/End`（planId 供卡片显示）。
   */
  const parseCommandCode = (body) => {
    const windows = []
    const limits = body?.windowLimits ?? {}
    const windowOf = (key, id) => {
      const entry = limits[key]
      if (entry === null || typeof entry !== 'object') return
      const cap = finite(entry.cap)
      const used = finite(entry.used)
      if (cap === undefined || cap <= 0 || used === undefined) return
      windows.push({
        id,
        used: Math.max(0, used) / cap,
        resetAt: instant(entry.resetAt),
        exceeded: entry.exceeded === true,
        // 额度点也算「上限」：卡片显示「已用 0.93 / 14 点」比只有百分比更有用。
        limitTokens: Math.round(cap),
        remainingTokens: Math.max(0, Math.round(cap - used)),
      })
    }
    windowOf('fiveHour', '5h')
    windowOf('weekly', '7d')
    return windows
  }

  let quotaCache = { at: 0, value: undefined, inFlight: undefined }

  const fetchOfficial = async () => {
    const [kimiKey, goKey, ccKey] = await Promise.all([
      resolveKey(KIMI_KEY_REFS), resolveKey(OPENCODE_GO_KEY_REFS), resolveKey(COMMAND_CODE_KEY_REFS),
    ])
    const providers = {}
    const reads = []
    if (kimiKey === undefined) {
      providers['kimi-coding'] = { status: 'no-key', windows: [] }
    } else {
      reads.push(readJson(KIMI_USAGE_URL, kimiKey).then((result) => {
        if (!result.ok) { providers['kimi-coding'] = { status: 'error', message: result.message, code: result.code, windows: [] }; return }
        const windows = parseKimiUsage(result.body)
        providers['kimi-coding'] = windows.length > 0
          ? { status: 'ok', windows, fetchedAt: Date.now(), url: KIMI_USAGE_URL }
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
          ? { status: 'ok', windows, fetchedAt: Date.now(), url: OPENCODE_GO_USAGE_URL }
          : { status: 'error', message: '官方接口返回了无法识别的内容', code: 'BAD_PAYLOAD', windows: [] }
      }))
    }
    if (ccKey === undefined) {
      providers['command-code-goat'] = { status: 'no-key', windows: [] }
    } else {
      reads.push(readJson(COMMAND_CODE_CREDITS_URL, ccKey).then(async (result) => {
        if (!result.ok) { providers['command-code-goat'] = { status: 'error', message: result.message, code: result.code, windows: [] }; return }
        const windows = parseCommandCode(result.body)
        // 套餐周期（月窗口的重置时刻 + 套餐名）是第二个端点；它失败不影响窗口数据。
        const plan = await readJson(COMMAND_CODE_SUBSCRIPTION_URL, ccKey).then((sub) => {
          if (!sub.ok) return undefined
          const data = sub.body?.data ?? {}
          const planId = typeof data.planId === 'string' ? data.planId : undefined
          const periodEnd = instant(data.currentPeriodEnd)
          return planId === undefined && periodEnd === undefined ? undefined : { planId, periodEnd, periodStart: instant(data.currentPeriodStart) }
        })
        if (plan?.periodEnd !== undefined) windows.push({ id: 'month', used: 0, resetAt: plan.periodEnd, exceeded: false })
        providers['command-code-goat'] = windows.length > 0
          ? { status: 'ok', windows, fetchedAt: Date.now(), url: COMMAND_CODE_CREDITS_URL, planId: plan?.planId }
          : { status: 'error', message: '官方接口返回了无法识别的内容', code: 'BAD_PAYLOAD', windows: [] }
      }))
    }
    await Promise.all(reads)
    // 第三十五轮：配了声明式规则的供应商走通用路径——按 urls 逐个取回 body，
    // 再交给 parseDeclaredQuota。这样新供应商只改 config.json，不动 index.js。
    const declared = Object.entries(pluginConfig.providers ?? {})
      .filter(([, entry]) => entry?.quotaRule !== null && typeof entry?.quotaRule === 'object')
    for (const [providerId, entry] of declared) {
      const rule = declareOf(providerId)
      if (rule === undefined) continue
        const keyRef = typeof rule.keyRef === 'string' ? [rule.keyRef] : COMMAND_CODE_KEY_REFS
      reads.push((async () => {
        const key = await resolveKey(keyRef)
        if (key === undefined) { providers[providerId] = { status: 'no-key', windows: [] }; return }
        const sources = {}
        let firstUrl
        let failure
        await Promise.all(rule.urls.map((url) => readJson(url, key).then((result) => {
          if (result.ok) { sources[url] = result.body; if (firstUrl === undefined) firstUrl = url; return }
          if (failure === undefined) failure = result
        })))
        const windows = parseDeclaredQuota(rule, sources)
        if (windows.length > 0) {
          providers[providerId] = {
            status: 'ok', windows, fetchedAt: Date.now(), url: firstUrl,
            planId: typeof rule.planIdPath === 'string' ? pickPath(sources[firstUrl], rule.planIdPath) : undefined,
          }
          return
        }
        providers[providerId] = failure !== undefined
          ? { status: 'error', message: failure.message, code: failure.code, windows: [] }
          : { status: 'error', message: '声明式规则没有匹配到任何窗口', code: 'BAD_PAYLOAD', windows: [] }
      })())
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
  /** Sum one provider's ledger lines inside an arbitrary half-open interval.
   *  第二十二轮：同时按模型分桶（token / 请求数 / 缓存读 / 输入），供配额窗口的
   *  悬浮明细展示「按模型的用量、请求数、缓存率」——这些只有本机账本能给出。 */
  const intervalStats = (providerId, start, end) => {
    let tokens = 0
    let requests = 0
    let earliest
    const models = new Map()
    for (const line of lines) {
      // Provider ids are the display-inferred ones (DEF-4), matching the
      // aggregation table and the quota card set.
      if (displayProvider(line) !== providerId) continue
      if (line.time < start || line.time >= end) continue
      const lineTokens = line.input + line.output + line.cacheRead + line.cacheWrite + line.reasoning
      tokens += lineTokens
      requests += line.requests
      if (earliest === undefined || line.time < earliest) earliest = line.time
      const key = typeof line.model === 'string' && line.model !== '' ? line.model : 'unknown'
      let bucket = models.get(key)
      if (bucket === undefined) {
        bucket = { tokens: 0, requests: 0, cacheRead: 0, input: 0 }
        models.set(key, bucket)
      }
      bucket.tokens += lineTokens
      bucket.requests += line.requests
      bucket.cacheRead += line.cacheRead
      bucket.input += line.input
    }
    return { tokens, requests, earliest, models }
  }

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
    const stats = intervalStats(providerId, start, end)
    let resetAt
    let resetSource
    if (kind === 'rolling') {
      resetAt = stats.earliest === undefined ? undefined : stats.earliest + (windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS)
      resetSource = stats.earliest === undefined ? 'none' : 'local-rolling'
    } else {
      resetAt = end
      resetSource = 'local-fixed'
    }
    return { ...stats, kind, resetAt, resetSource }
  }

  /**
   * 官方窗口的「当前周期」：官方只给**下一次重置时刻**，据此反推本机明细该统计哪一段。
   * 23 轮修复：原先官方窗口的本机明细取的是**滚动窗口**（now-5h..now），与官方周期
   * 不同步——官方刚重置成 0% 时，本机明细里还留着重置前的用量，看起来像「只累加不刷新」。
   * 现在按 [下一次重置 - 跨度, now) 统计（重置后那一小段自然从 0 开始），
   * 若 resetAt 已经过去则把周期向前滚到包含 now 的那一段。
   *
   * 34 轮：日历月用**日历月**而不是「往后推一个月」——把 12-31 推一个月会落到 01-31
   * （Date 的月份溢出语义），周期就错位了。
   */
  const officialPeriodOf = (windowId, resetAt, now) => {
    if (!Number.isFinite(resetAt)) return undefined
    const stepOf = (time) => {
      if (windowId !== 'month') return time + (windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS)
      const date = new Date(time)
      return new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()
    }
    const backOf = (time) => {
      if (windowId !== 'month') return time - (windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS)
      const date = new Date(time)
      return new Date(date.getFullYear(), date.getMonth(), 1).getTime()
    }
    let start = backOf(resetAt)
    // 重置时刻可能已经过去：向前滚到包含 now 的那一段（上限保护，避免异常值死循环）。
    for (let guard = 0; guard < 1000 && stepOf(start) <= now; guard += 1) start = stepOf(start)
    const end = Math.min(now, stepOf(start))
    if (!(end > start)) return undefined
    return { start, end }
  }

  /** 模型分桶 → 下发结构：用量降序，缓存率按 (cacheRead / (input + cacheRead)) 计算。 */
  const buildLocalModels = (models) => [...models.entries()]
    .map(([model, stat]) => ({
      model,
      tokens: stat.tokens,
      requests: stat.requests,
      cacheRate: stat.input + stat.cacheRead > 0 ? stat.cacheRead / (stat.input + stat.cacheRead) : undefined,
    }))
    .sort((left, right) => right.tokens - left.tokens)

  const buildWindow = (providerId, windowId, now, officialEntry) => {
    // The panel lets the user hide a window. A hidden window is not produced at
    // all: user choice wins even when the official API has data for it.
    const manual = pluginConfig.providers?.[providerId]?.windows?.[windowId]
    if (manual?.hidden === true) return undefined
    const local = localWindowStats(providerId, now, windowId)
    // 第二十二轮：窗口内按模型的明细（用量降序）；固定窗口分支会按锚定区间重算。
    let localModels = buildLocalModels(local.models)
    const base = { id: windowId, localTokens: local.tokens, localRequests: local.requests, localSince: local.earliest, localModels }
    const official = officialEntry?.status === 'ok'
      ? officialEntry.windows.find((entry) => entry.id === windowId)
      : undefined
    if (official !== undefined) {
      // 第二十三轮：有官方数据时，本机明细按**官方当前周期**统计，而不是滚动窗口——
      // 否则官方刚重置成 0% 时，明细里还留着重置前的用量，看起来像只累加不刷新。
      const period = officialPeriodOf(windowId, official.resetAt, now)
      if (period !== undefined) {
        const scoped = intervalStats(providerId, period.start, period.end)
        base.localTokens = scoped.tokens
        base.localRequests = scoped.requests
        base.localSince = scoped.earliest
        localModels = buildLocalModels(scoped.models)
      }
      return {
        ...base,
        localModels,
        windowKind: 'api',
        ratio: official.used,
        limitSource: 'official-api',
        remainingRatio: Math.max(0, 1 - official.used),
        resetAt: official.resetAt,
        resetSource: official.resetAt !== undefined ? 'official-api' : 'unknown',
        exceeded: official.exceeded === true,
        // 第三十四轮：官方给的「上限 / 剩余」绝对值也透传（Command Code 给的是额度点：
        // 14 点 / 35 点），没有就不下发，前端照旧显示「官方」而不编造数量。
        limitTokens: Number.isFinite(official.limitTokens) ? official.limitTokens : undefined,
        remainingTokens: Number.isFinite(official.remainingTokens) ? official.remainingTokens : undefined,
        // 第十五轮：把数据来源的官方接口地址一并下发，前端在「官方 API」标记上悬浮可见。
        apiUrl: typeof officialEntry.url === 'string' && officialEntry.url !== '' ? officialEntry.url : undefined,
      }
    }
    if (manual !== undefined && Number.isFinite(manual.limit) && manual.limit > 0) {
      const kind = manual.kind === 'rolling' ? 'rolling' : manual.kind === 'fixed' ? 'fixed' : undefined
      const manualReset = Number.isFinite(manual.resetAt) && manual.resetAt > 0
      let used = local.tokens
      let localTokens = local.tokens
      let localRequests = local.requests
      let localSince = local.earliest
      let resetAt = manualReset ? manual.resetAt : local.resetAt
      let resetSource = manualReset ? 'manual' : local.resetSource
      if (kind === 'fixed' && windowId !== 'month' && manualReset) {
        // A fixed 5h/7d window recurs every `span`, anchored at the configured
        // reset moment: measure the current anchored window (not the rolling
        // span) so the ratio reflects the fixed period (DEF-2). The displayed
        // reset is the NEXT reset of the anchored cadence.
        const span = windowId === '5h' ? FIVE_HOURS : SEVEN_DAYS
        const start = manual.resetAt + Math.floor((now - manual.resetAt) / span) * span
        const stats = intervalStats(providerId, start, start + span)
        used = stats.tokens
        localTokens = stats.tokens
        localRequests = stats.requests
        localSince = stats.earliest
        // 第二十二轮：按模型明细必须与「已用」同口径（锚定窗口），否则悬浮明细
        // 会显示滚动 5h 的模型合计，和卡片上的数字对不上。
        localModels = buildLocalModels(stats.models)
        resetAt = start + span
        resetSource = 'manual'
      }
      return {
        ...base,
        localModels,
        localTokens,
        localRequests,
        localSince,
        windowKind: kind,
        ratio: used / manual.limit,
        limitSource: 'manual',
        limitTokens: manual.limit,
        remainingTokens: Math.max(manual.limit - used, 0),
        resetAt,
        resetSource,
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
    'command-code-goat': 'Command Code',
  }

  const buildQuota = async () => {
    // First open returns the local-only shell immediately and fills the
    // official cache in the background (`refreshing: true`); later opens get
    // the cache plus a background revalidation once it is older than
    // QUOTA_FRESH_MS. Awaiting the provider round trip here used to block the
    // first panel open for up to ~40 s (DEF-7).
    if (quotaCache.value === undefined) void revalidateQuota()
    else if (Date.now() - quotaCache.at >= QUOTA_FRESH_MS) void revalidateQuota()
    const now = Date.now()
    const official = quotaCache.value?.providers ?? {}
    const ids = new Set()
    for (const [id, entry] of Object.entries(official)) {
      if (entry.status !== 'no-key') ids.add(id)
    }
    // Same display-inferred partition as the aggregation table (DEF-4): a
    // line logged with provider 'unknown' but a recognizable model id joins
    // the inferred provider's card instead of a stray 'unknown' card.
    for (const line of lines) ids.add(displayProvider(line))
    // Providers registered in the manual config always get a card; that is how
    // the settings panel adds one. A `hidden: true` entry drops the card
    // entirely (user choice wins over official data), and buildWindow drops
    // individually hidden windows.
    for (const id of Object.keys(pluginConfig.providers ?? {})) ids.add(id)
    const cards = [...ids]
      .filter((id) => pluginConfig.providers?.[id]?.hidden !== true)
      .sort()
      .map((id) => ({
        id,
        displayName: PROVIDER_DISPLAY[id] ?? id,
        official: official[id] !== undefined
          ? { status: official[id].status, stale: official[id].stale === true, message: official[id].message, fetchedAt: official[id].fetchedAt, url: official[id].url }
          : { status: 'none' },
        windows: ['5h', '7d', 'month']
          .map((windowId) => buildWindow(id, windowId, now, official[id]))
          .filter((window) => window !== undefined),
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
        // Plain-object assignment of '__proto__' would hit the prototype
        // setter: the entry would vanish from JSON.stringify (silent config
        // loss) and pollute the object behind `providers` (DEF-6).
        if (providerId === '__proto__' || providerId === 'constructor' || providerId === 'prototype') {
          throw new Error(`无效的供应商名称：${providerId}`)
        }
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
        /**
         * 第三十五轮：声明式额度规则归一化。
         * 只保留认识的字段，URL 限 http(s)、去重、最多 MAX_PROBE_URLS 条；
         * 窗口 id 限定 5h/7d/month，mode 必须在 QUOTA_MODES 内。
         * 规则整体非法时**丢弃**（而不是报错）：一份坏配置不该让面板打不开。
         */
        let declaredRule
        if (entry.quotaRule !== null && typeof entry.quotaRule === 'object' && !Array.isArray(entry.quotaRule)) {
          const urls = [...new Set(
            (Array.isArray(entry.quotaRule.urls) ? entry.quotaRule.urls : [])
              .filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
              .map((url) => url.trim()),
          )].slice(0, MAX_PROBE_URLS)
          const ruleWindows = {}
          const rawWindows = entry.quotaRule.windows
          if (rawWindows !== null && typeof rawWindows === 'object' && !Array.isArray(rawWindows)) {
            for (const [windowId, rule] of Object.entries(rawWindows)) {
              if (!['5h', '7d', 'month'].includes(windowId)) continue
              if (rule === null || typeof rule !== 'object') continue
              const mode = QUOTA_MODES.includes(rule.mode) ? rule.mode : 'ratio'
              const textField = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
              const used = textField(rule.used)
              const cap = mode === 'usedOverCap' ? textField(rule.cap) : undefined
              if (used === undefined) continue
              if (mode === 'usedOverCap' && cap === undefined) continue
              ruleWindows[windowId] = {
                mode,
                used,
                ...(cap !== undefined ? { cap } : {}),
                ...(textField(rule.reset) !== undefined ? { reset: textField(rule.reset) } : {}),
                ...(textField(rule.url) !== undefined ? { url: textField(rule.url) } : {}),
              }
            }
          }
          if (urls.length > 0 && Object.keys(ruleWindows).length > 0) {
            declaredRule = {
              urls,
              windows: ruleWindows,
              ...(typeof entry.quotaRule.keyRef === 'string' && entry.quotaRule.keyRef.trim() !== ''
                ? { keyRef: entry.quotaRule.keyRef.trim() } : {}),
              ...(typeof entry.quotaRule.planIdPath === 'string' && entry.quotaRule.planIdPath.trim() !== ''
                ? { planIdPath: entry.quotaRule.planIdPath.trim() } : {}),
            }
          }
        }
        const windows = entry.windows
        const kept = {}
        if (windows !== null && typeof windows === 'object' && !Array.isArray(windows)) {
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
            const hidden = window.hidden === true
            // A bare kind without limit/resetAt/hidden changes nothing and is dropped.
            if (limit === undefined && resetAt === undefined && !hidden) continue
            kept[windowId] = {
              ...(limit !== undefined ? { limit } : {}),
              ...(resetAt !== undefined ? { resetAt } : {}),
              ...(kind !== undefined ? { kind } : {}),
              ...(hidden ? { hidden: true } : {}),
            }
          }
        }
        // The provider key itself is the registration: an entry with no windows
        // and no hidden flag is still stored, so a provider the settings panel
        // added keeps a card even before it logs any traffic or returns official
        // quota data.
        normalized.providers[providerId] = {
          ...(entry.hidden === true ? { hidden: true } : {}),
          windows: kept,
          // 第三十五轮：声明式额度规则（探测得到的 URL 列表 + 字段映射）。
          ...(declaredRule !== undefined ? { quotaRule: declaredRule } : {}),
        }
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

  /**
   * 第三十五轮：额度接口探测（只读 GET）。
   *
   * 目的：接新供应商时先在页面上看清「这个 URL 到底返回什么」，再决定字段映射。
   * 安全约束：
   *   - 只发 GET，绝不触发有副作用的端点（重置额度、开发票之类）；
   *   - 只允许 http(s)，拒绝本机/内网地址（避免把 key 发到 localhost 或内网服务）；
   *   - 响应体截断到 MAX_PROBE_BYTES，标记 truncated；
   *   - key 从凭据库取，不出 Host。
   */
  const probeHandler = async (req, res) => {
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(payload))
    }
    if (req.method !== 'POST') { send(405, { error: '只支持 POST' }); return }
    let body
    try {
      const text = await new Promise((resolve, reject) => {
        let size = 0
        let acc = ''
        req.on('data', (chunk) => {
          size += chunk.length
          if (size > 100_000) { reject(new Error('请求体过大')); req.destroy() }
          acc += chunk
        })
        req.on('end', () => resolve(acc))
        req.on('error', reject)
      })
      body = JSON.parse(text)
    } catch (error) {
      send(400, { error: String(error?.message ?? error) })
      return
    }
    const url = typeof body?.url === 'string' ? body.url.trim() : ''
    if (url === '') { send(400, { error: '缺少 url' }); return }
    const guard = probeUrlAllowed(url)
    if (guard !== undefined) { send(400, { error: guard }); return }
    const keyRef = typeof body?.keyRef === 'string' && body.keyRef !== '' ? [body.keyRef] : COMMAND_CODE_KEY_REFS
    const key = await resolveKey(keyRef)
    if (key === undefined) { send(200, { url, keyRef, status: 0, error: '凭据库里没有这个 key，已跳过（不发送请求）' }); return }
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
        redirect: 'follow',
      })
      const text = await response.text()
      const truncated = text.length > MAX_PROBE_BYTES
      send(200, {
        url,
        keyRef,
        status: response.status,
        ok: response.ok,
        contentType: response.headers.get('content-type') ?? '',
        truncated,
        // 原样回前 N 字节：用户据此判断字段名，不做任何「智能猜测」。
        body: text.slice(0, MAX_PROBE_BYTES),
      })
    } catch (error) {
      const code = error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK'
      send(200, { url, keyRef, status: 0, error: `${code}: ${String(error?.message ?? error)}` })
    }
  }

  /** 只允许公网 http(s)；挡掉 localhost、私有网段与 file/其它协议。 */
  const probeUrlAllowed = (raw) => {
    let parsed
    try {
      parsed = new URL(raw)
    } catch {
      return 'URL 不合法'
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '只支持 http/https'
    const host = parsed.hostname.toLowerCase()
    if (host === 'localhost' || host === '::1' || host.endsWith('.localhost')) return '不允许探测本机地址'
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return '不允许探测内网地址'
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return '不允许探测内网地址'
    if (host === '0.0.0.0') return '不允许探测本机地址'
    return undefined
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
      // 第二十七轮：三维筛选随查询参数一起进来（provider / model / session）。
      resource: async (request) => Response.json(buildSnapshot(parseRange(request), parseRecentLimit(request), parseFilters(request))),
    }), 'usage-quota: snapshot route')
    // 「全量」最近请求明细：只在这一档被选中时按需拉取一次，不参与每 3 秒的轮询。
    // 返回 rows + total，客户端据此提示「共 N 条」并分批渲染。
    scope.effect(() => server.register({
      kind: 'exact',
      path: RECENT_PATH,
      resource: async (request) => {
        // 第十三轮：按 rlimit 只回最新的 N 条（原先固定回全量，配合「再展示 N 条」会每次
        // 拖整段区间 —— 实测 6k+ 行约 1.3 MB）。total 仍是该区间的总行数，供「共 N 条」显示。
        const snapshot = buildSnapshot(parseRange(request), parseRecentLimit(request, RECENT_ROUTE_MAX), parseFilters(request))
        return Response.json({ rows: snapshot.recent, total: snapshot.counts.lines })
      },
    }), 'usage-quota: recent route')
    scope.effect(() => server.register({
      kind: 'exact',
      path: QUOTA_PATH,
      resource: async () => Response.json(await buildQuota()),
    }), 'usage-quota: quota route')
    scope.effect(() => server.register({
      kind: 'exact',
      path: PROBE_PATH,
      handler: (req, res) => {
        probeHandler(req, res).catch((error) => {
          try {
            res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
            res.end(JSON.stringify({ error: String(error?.message ?? error) }))
          } catch { /* socket already gone */ }
        })
      },
    }), 'usage-quota: probe route')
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
    const now = Date.now()
    const weekStart = now - SEVEN_DAYS
    const monthDate = new Date(now)
    const monthStart = new Date(monthDate.getFullYear(), monthDate.getMonth(), 1).getTime()
    const kpiWeek = newBucket()
    const kpiMonth = newBucket()
    const modelTotals = new Map()
    for (const line of lines) {
      if (line.time >= weekStart) addToBucket(kpiWeek, line)
      if (line.time >= monthStart) addToBucket(kpiMonth, line)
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
    // scope '' cannot occur: the handler maps empty input to undefined.
    const chosen = scope === 'today' ? [['今日', kpiToday]]
      : scope === 'week' ? [['近 7 天', kpiWeek]]
        : scope === 'month' ? [['今日', kpiToday], ['本月', kpiMonth], ['累计', kpiTotal]]
          : scope === 'all' || scope === undefined ? [['今日', kpiToday], ['近 7 天', kpiWeek], ['累计', kpiTotal]]
            : null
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
    // Frozen at entry for the early-exit decision only; the scan loop itself
    // re-reads liveFloor lazily so that a live event arriving WHILE the
    // history read is in flight claims its segment immediately: events at or
    // above the fresh floor belong to the live channel and must not be
    // folded a second time here.
    const entryWatermark = liveFloor.get(sid) ?? Infinity
    // The fold floor comes from the ledger itself: usage lines (live and
    // backfilled alike) plus backfill markers, so a live segment folded by a
    // previous run is never re-folded here. The lower bound counts only
    // on-disk coverage, though: a live fold from THIS run sits at/above the
    // floor and must not hide a history gap below it (DEF-1).
    const from = Math.max((histSeq.get(sid) ?? -1) + 1, (ledgerLastSeq.get(sid) ?? -1) + 1)
    // Nothing to do only when BOTH channels are covered: the usage watermark
    // reached the live floor AND the persisted stats watermark reached the
    // usage floor (legacy meta rows without statsSeq stay at -1 and are
    // rescanned once for their stats, without re-folding any usage line).
    if (from >= entryWatermark && (sessions.get(sid)?.statsSeq ?? -1) + 1 >= from) return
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
      const adopted = sessions.get(sid)
      // Backfill-time lineage top-up (contract §4.4): a legacy in-memory meta
      // (old ledger rows carry no parentSession) is rewritten by one appended
      // meta row when the persisted header knows better — never an in-place edit.
      if (adopted !== undefined && adoptLineage(adopted, header)) persistMeta(adopted)
      // Two channels, two lower bounds (t6 repair): usage folding keeps the
      // ledger-watermark floor `from`, while stats counting starts at its own
      // persisted watermark meta.statsSeq — a session whose meta rows were
      // throttled behind its usage lines must not lose the events in between.
      const statsFloor = (adopted?.statsSeq ?? -1) + 1
      const scanFrom = Math.min(from, statsFloor)
      let statsCounted = false
      for (const event of events) {
        if (event.seq < scanFrom) continue
        // Lazy live-floor read (t5 repair): a first live event may land while
        // this read is pending; everything at/above that floor is the live
        // channel's, everything below stays this scan's responsibility.
        if (event.seq >= (liveFloor.get(sid) ?? Infinity)) break
        // Stats count anything above their own watermark; usage folds only
        // above the ledger floor — the channels never share a bound.
        if (bumpStats(sid, event, false)) statsCounted = true
        if (event.seq < from) continue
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
        // Monotonic push: the backfill range can sit below a live-advanced
        // lastSeq (the DEF-1 window), which must never regress the watermark.
        lastSeq.set(sid, Math.max(lastSeq.get(sid) ?? -1, event.seq))
      }
      if (scanned >= from) {
        histSeq.set(sid, scanned)
        void writer.append({ sessionId: sid, seq: scanned, hist: true })
          .catch((error) => warn(`ledger marker failed: ${error.message}`))
      }
      // Persist the stats accumulated over the scanned segment once (relaxed:
      // any stats object, timestamps alone included), so the counters
      // (turns/toolCalls in particular, which ledger usage lines cannot
      // replay) and their statsSeq watermark survive the next restart
      // (contract §5.2 补录).
      const meta = sessions.get(sid)
      if (statsCounted && meta?.stats !== undefined) persistStats(meta)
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
      return () => { clearInterval(initial); clearInterval(timer) }
    }, 'usage-quota: titles')
  })
}
