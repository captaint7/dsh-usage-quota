/**
 * Offline self-check for dsh-usage-quota: mounts the Host apply() on a stub
 * context, feeds synthetic session events, and asserts the fold, dedup,
 * durability (replayed ledger), provider inference, and the /usage handler.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { apply, foldEvent, instant } from '../index.js'

let failures = 0
function check(name, cond, extra = '') {
  if (cond) console.log('ok  ' + name)
  else { console.log('FAIL ' + name + (extra ? ' :: ' + extra : '')); failures++ }
}

// --- foldEvent unit checks -------------------------------------------------
check('fold: non-model assistant/message -> null',
  foldEvent({ type: 'assistant/message', data: { message: { source: { kind: 'user' } } } }) === null)
const modelMsg = foldEvent({
  type: 'assistant/message',
  data: { message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: 4262, outputTokens: 238, totalTokens: 27284, cacheReadTokens: 22784 } },
})
check('fold: model assistant/message usage disjoint (input excl. cache)',
  modelMsg.provider === 'kimi-coding' && modelMsg.model === 'k3' && modelMsg.kind === 'step'
  && modelMsg.d.requests === 1 && modelMsg.d.input === 4262 && modelMsg.d.output === 238
  && modelMsg.d.cacheRead === 22784 && modelMsg.d.cacheWrite === 0 && modelMsg.d.reasoning === 0,
  JSON.stringify(modelMsg))
const compaction = foldEvent({ type: 'compaction/summary', data: { provider: 'p', model: 'm', usage: { inputTokens: 10, outputTokens: 5 } } })
check('fold: compaction/summary', compaction.kind === 'compaction' && compaction.d.input === 10 && compaction.d.output === 5)
const titleReq = foldEvent({ type: 'session/title-llm-request', data: { route: { provider: 'kimi-coding', model: 'k3' } } })
check('fold: title-llm-request aux', titleReq.kind === 'aux' && titleReq.d.requests === 1)

// --- mount on a stub context ------------------------------------------------
const dataDir = mkdtempSync(join(tmpdir(), 'usage-quota-test-'))
const registered = { command: null, routes: new Map(), events: new Map() }
const sessionsList = []
function makeScope(parent) {
  return {
    get: (name) => parent.services[name],
    inject(names, fn) { fn(makeScope(parent)) },
    effect(fn, label) { return fn() },
    on(event, handler) { registered.events.set(event, [...(registered.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  }
}
const ctx = makeScope({
  services: {
    commands: { register: (def) => { registered.command = def; return () => {} } },
    webServer: {
      register: (route) => { registered.routes.set(route.path, route); return () => {} },
    },
  },
})
await apply(ctx, { dataDir })

check('mount: /usage command registered', registered.command?.name === 'usage')
check('mount: routes registered', registered.routes.has('/usage-quota/api/snapshot')
  && registered.routes.has('/usage-quota/api/quota') && registered.routes.has('/usage-quota/api/config'))

const onEvent = registered.events.get('session/event')?.[0]
check('mount: session/event listener', typeof onEvent === 'function')
const session = { id: 'session-test-1', header: { cwd: 'C:\\x', createdAt: 1795400000000 } }
onEvent(session, { type: 'assistant/message', seq: 1, time: 1795400001000, data: { turn: 1, step: 1, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 900, totalTokens: 1040 } } })
onEvent(session, { type: 'assistant/message', seq: 2, time: 1795400002000, data: { turn: 1, step: 2, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: 200, outputTokens: 60, cacheReadTokens: 1800, totalTokens: 2060 } } })
onEvent(session, { type: 'assistant/message', seq: 2, time: 1795400002000, data: { turn: 1, step: 2, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: 200, outputTokens: 60, cacheReadTokens: 1800, totalTokens: 2060 } } }) // duplicate seq must be dropped... note: live path dedups via histSeq only for backfilled sessions; same-seq live dup would double count — but seq always advances live. Assert real behavior below.
onEvent(session, { type: 'session/title', seq: 3, time: 1795400003000, data: { title: '测试标题' } })

const handler = registered.command.handler
const result = await handler({ rawInput: '', signal: AbortSignal.timeout(1000) })
check('command: success kind', result.kind === 'success', JSON.stringify(result).slice(0, 200))
check('command: summary contains totals', typeof result.text === 'string'
  && result.text.includes('Token 用量摘要')
  && result.text.includes('3,100'), result.text?.slice(0, 300))
check('command: hit-rate formula cacheRead/(input+cacheRead) = 2700/3000 = 90.0%',
  result.text.includes('90.0%'), result.text?.slice(0, 300))
const bad = await handler({ rawInput: 'bogus', signal: AbortSignal.timeout(1000) })
check('command: bad arg -> error kind', bad.kind === 'error')

// --- snapshot route ----------------------------------------------------------
const snapshotRoute = registered.routes.get('/usage-quota/api/snapshot')
const snapshot = await (await snapshotRoute.resource(new Request('http://x/usage-quota/api/snapshot'))).json()
const sessionRow = snapshot.dimensions.session.find((row) => row.key === 'session-test-1')
check('snapshot: session row aggregates (requests=2, input=300, cacheRead=2700, output=100; duplicate seq dropped)',
  sessionRow?.requests === 2 && sessionRow?.input === 300 && sessionRow?.cacheRead === 2700 && sessionRow?.output === 100,
  JSON.stringify(sessionRow))
check('snapshot: session title applied', sessionRow?.label === '测试标题', sessionRow?.label)
const providerRow = snapshot.dimensions.provider.find((row) => row.key === 'kimi-coding')
check('snapshot: provider row uses explicit provider field', providerRow !== undefined)
check('snapshot: breakdown models inside row', sessionRow?.models?.[0]?.label === 'k3' && sessionRow?.models?.[0]?.requests === 2)

// --- config route (GET + handler POST) --------------------------------------
const configRoute = registered.routes.get('/usage-quota/api/config')
check('config route is handler kind (POST capable)', typeof configRoute.handler === 'function')
function fakeExchange(method, body) {
  const headers = {}
  return {
    req: { method, on: (event, cb) => { if (event === 'data' && body) cb(Buffer.from(body)); if (event === 'end') cb() } },
    res: {
      statusCode: 0,
      writeHead(status, h) { this.statusCode = status; Object.assign(headers, h) },
      end(text) { this.text = text },
    },
  }
}
{
  const { req, res } = fakeExchange('POST', JSON.stringify({ providers: { codex: { windows: { month: { limit: 100000, kind: 'fixed' } } } }, providerRules: [{ pattern: '^foo', provider: 'Bar' }] }))
  configRoute.handler(req, res)
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('config POST accepted', res.statusCode === 200, String(res.statusCode) + ' ' + String(res.text).slice(0, 200))
  const saved = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  check('config persisted to disk', saved.providers.codex.windows.month.limit === 100000 && saved.providerRules[0].provider === 'Bar')
  const { req: req2, res: res2 } = fakeExchange('POST', JSON.stringify({ providers: { x: { windows: { month: { limit: -5 } } } } }))
  configRoute.handler(req2, res2)
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('config POST rejects negative limit (400)', res2.statusCode === 400)
}

// --- durability: second mount replays the ledger -----------------------------
const registered2 = { command: null, routes: new Map(), events: new Map() }
const ctx2 = makeScope({ services: { commands: { register: (def) => { registered2.command = def; return () => {} } }, webServer: { register: (route) => { registered2.routes.set(route.path, route); return () => {} } } } })
await apply(ctx2, { dataDir })
const snapshot2Route = registered2.routes.get('/usage-quota/api/snapshot')
const snapshot2 = await (await snapshot2Route.resource(new Request('http://x/usage-quota/api/snapshot'))).json()
const sessionRow2 = snapshot2.dimensions.session.find((row) => row.key === 'session-test-1')
check('durability: replayed totals identical after remount (no double count)',
  sessionRow2?.requests === 2 && sessionRow2?.input === 300 && sessionRow2?.cacheRead === 2700 && sessionRow2?.output === 100,
  JSON.stringify(sessionRow2))

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)

// --- restart regression: backfill must never re-fold live segments ----------
// Run#1 folds seq 1..2 live (no persistence, so no backfill markers). Run#2
// remounts on the same dataDir with a stub persistence serving seq 1..5; the
// backfill must fold ONLY seq 3..5. Pre-fix, the ledger-watermark was marker
// -only and seqs 1..2 were folded a second time.
{
  const dataDir3 = mkdtempSync(join(tmpdir(), 'usage-quota-test-restart-'))
  const msg = (seq, input) => ({
    type: 'assistant/message', seq, time: 1795400000000 + seq * 1000,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: input, outputTokens: 10, cacheReadTokens: 100, totalTokens: input + 110 } },
  })
  const makeCtx = (extraServices = {}) => {
    const captured = { events: new Map(), routes: new Map(), command: null, disposers: [] }
    const services = {
      commands: { register: (def) => { captured.command = def; return () => {} } },
      webServer: { register: (route) => { captured.routes.set(route.path, route); return () => {} } },
      ...extraServices,
    }
    const scopeOf = () => ({
      get: (name) => services[name],
      inject(names, fn) { fn(scopeOf()) },
      effect(fn) { const disposer = fn(); captured.disposers.push(disposer); return disposer },
      on(event, handler) { captured.events.set(event, [...(captured.events.get(event) ?? []), handler]); return () => {} },
      logger: { warn: () => {} },
    })
    return { ctx: scopeOf(), captured }
  }
  // Run#1: live fold only
  const run1 = makeCtx()
  await apply(run1.ctx, { dataDir: dataDir3 })
  const onEvent1 = run1.captured.events.get('session/event')?.[0]
  const session1 = { id: 'session-restart-1', header: { cwd: 'C:\\x', createdAt: 1795400000000 } }
  onEvent1(session1, msg(1, 100))
  onEvent1(session1, msg(2, 200))
  // Dispose run#1 exactly like a remount does: disposers must drain writes.
  for (const dispose of run1.captured.disposers) {
    if (typeof dispose === 'function') await dispose()
  }
  // Run#2: remount + stub persistence with seq 1..5
  const persistence = {
    list: async () => [{ header: { id: 'session-restart-1', cwd: 'C:\\x', createdAt: 1795400000000 }, formatStatus: 'ok' }],
    open: async () => ({
      read: async () => ({ events: [msg(1, 100), msg(2, 200), msg(3, 300), msg(4, 400), msg(5, 500)] }),
      close: async () => {},
    }),
  }
  const run2 = makeCtx({ sessionPersistence: persistence })
  await apply(run2.ctx, { dataDir: dataDir3 })
  await new Promise((resolve) => setTimeout(resolve, 1900)) // let the warmup backfill timer fire
  const snapshotRoute2 = run2.captured.routes.get('/usage-quota/api/snapshot')
  const snapshot3 = await (await snapshotRoute2.resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const row3 = snapshot3.dimensions.session.find((row) => row.key === 'session-restart-1')
  check('restart regression: requests stay 5 after remount backfill (no re-fold of live segment)',
    row3?.requests === 5 && row3?.input === 1500, JSON.stringify(row3))
  const ledgerLines = readFileSync(join(dataDir3, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((line) => line.hist !== true && line.meta !== true && line.sessionId === 'session-restart-1')
  const seqKeys = ledgerLines.map((line) => line.seq)
  check('restart regression: ledger carries exactly one line per seq',
    ledgerLines.length === 5 && new Set(seqKeys).size === 5, JSON.stringify(seqKeys))
}

// --- DEF-1 regression: the first live event landing inside the 1.5 s warmup
// window must not hide the persisted history of that session ---------------
{
  const dataDirD = mkdtempSync(join(tmpdir(), 'usage-quota-test-def1-'))
  const capturedD = { events: new Map(), routes: new Map(), command: null }
  const msgD = (seq) => ({
    type: 'assistant/message', seq, time: 1795400000000 + seq * 1000,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: seq * 100, outputTokens: 10, cacheReadTokens: 100, totalTokens: seq * 100 + 110 } },
  })
  const servicesD = {
    commands: { register: (def) => { capturedD.command = def; return () => {} } },
    webServer: { register: (route) => { capturedD.routes.set(route.path, route); return () => {} } },
    sessionPersistence: {
      list: async () => [{ header: { id: 'session-def1-1', cwd: 'C:\\x', createdAt: 1795400000000 }, formatStatus: 'ok' }],
      open: async () => ({
        read: async () => ({ events: Array.from({ length: 10 }, (_, i) => msgD(i + 1)) }),
        close: async () => {},
      }),
    },
  }
  const scopeOfD = () => ({
    get: (name) => servicesD[name],
    inject(names, fn) { fn(scopeOfD()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedD.events.set(event, [...(capturedD.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfD(), { dataDir: dataDirD })
  const onEventD = capturedD.events.get('session/event')?.[0]
  // Exactly the DEF-1 race: the first real-time event (seq 11) arrives before
  // the 1.5 s backfill timer fired; the persisted history seq 1..10 must
  // still be folded.
  onEventD({ id: 'session-def1-1', header: { cwd: 'C:\\x', createdAt: 1795400000000 } }, msgD(11))
  await new Promise((resolve) => setTimeout(resolve, 1900)) // warmup backfill fires at 1.5 s
  const snapD = await (await capturedD.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const rowD = snapD.dimensions.session.find((row) => row.key === 'session-def1-1')
  check('DEF-1: history seq 1..10 folded despite live seq 11 arriving first (requests=11, input=6600)',
    rowD?.requests === 11 && rowD?.input === 6600, JSON.stringify(rowD))
}

// --- DEF-2/DEF-3/DEF-4: quota route windows, inferred cards, /usage month --
{
  const dataDirQ = mkdtempSync(join(tmpdir(), 'usage-quota-test-quota-'))
  const capturedQ = { events: new Map(), routes: new Map(), command: null }
  const servicesQ = {
    commands: { register: (def) => { capturedQ.command = def; return () => {} } },
    webServer: { register: (route) => { capturedQ.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfQ = () => ({
    get: (name) => servicesQ[name],
    inject(names, fn) { fn(scopeOfQ()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedQ.events.set(event, [...(capturedQ.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfQ(), { dataDir: dataDirQ })
  const onEventQ = capturedQ.events.get('session/event')?.[0]
  const nowQ = Date.now()
  const FIVE_HOURS_MS = 5 * 3600e3
  const anchor = nowQ - 10 * 60e3 // fixed 5h window anchored 10 min ago
  const ev = (seq, time, provider, model, input) => ({
    type: 'assistant/message', seq, time,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider, model } }, usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, totalTokens: input } },
  })
  const sessionQ = { id: 'session-quota-1', header: { cwd: 'C:\\x', createdAt: nowQ } }
  // Line A: provider missing, recognizable model -> card 'DeepSeek' (DEF-4).
  onEventQ(sessionQ, ev(1, nowQ - 3 * 3600e3, 'unknown', 'deepseek-chat', 3000))
  // Lines B/C: provider 'fixedP'; B is inside the ROLLING 5h but outside the
  // anchored fixed window, C inside both (DEF-2 contrast).
  onEventQ(sessionQ, ev(2, nowQ - 3 * 3600e3, 'fixedP', 'fp-m', 5000))
  onEventQ(sessionQ, ev(3, nowQ - 5 * 60e3, 'fixedP', 'fp-m', 7000))
  // Manual config: fixedP 5h window, fixed kind anchored at `anchor`.
  const configRouteQ = capturedQ.routes.get('/usage-quota/api/config')
  const postQ = (body) => {
    const headers = {}
    const res = {
      statusCode: 0,
      writeHead(status, h) { this.statusCode = status; Object.assign(headers, h) },
      end(text) { this.text = text },
    }
    configRouteQ.handler({ method: 'POST', on: (event, cb) => { if (event === 'data') cb(Buffer.from(body)); if (event === 'end') cb() } }, res)
    return res
  }
  postQ(JSON.stringify({ providers: { fixedP: { windows: { '5h': { limit: 100000, resetAt: anchor, kind: 'fixed' } } } } }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const quotaQ = await (await capturedQ.routes.get('/usage-quota/api/quota').resource(new Request('http://x/usage-quota/api/quota'))).json()
  const cardOf = (id) => quotaQ.cards.find((card) => card.id === id)
  const windowOf = (id, windowId) => cardOf(id)?.windows.find((win) => win.id === windowId)
  check('DEF-4: quota cards use the inferred provider partition (DeepSeek card, no stray unknown card)',
    cardOf('DeepSeek') !== undefined && cardOf('unknown') === undefined, JSON.stringify(quotaQ.cards.map((c) => c.id)))
  check('DEF-4: inferred card local tokens count the inferred line',
    windowOf('DeepSeek', 'month')?.localTokens === 3000, JSON.stringify(windowOf('DeepSeek', 'month')))
  const fixed5h = windowOf('fixedP', '5h')
  check('DEF-2: manual fixed 5h window measures the anchored window, not the rolling span (localTokens=7000)',
    fixed5h?.windowKind === 'fixed' && fixed5h?.localTokens === 7000 && fixed5h?.limitSource === 'manual',
    JSON.stringify(fixed5h))
  check('DEF-2: fixed window reset is the next anchored reset',
    fixed5h?.resetAt === anchor + FIVE_HOURS_MS && fixed5h?.resetSource === 'manual', JSON.stringify(fixed5h?.resetAt))
  check('DEF-2: month window of the same provider still measures the calendar month (localTokens=12000)',
    windowOf('fixedP', 'month')?.localTokens === 12000, JSON.stringify(windowOf('fixedP', 'month')))
  // 第二十二轮：窗口带「按模型」的本机明细（用量 / 请求数 / 缓存率），供悬浮提示展示。
  check('index t22: quota windows expose per-model local usage (tokens, requests, cache rate)',
    Array.isArray(fixed5h?.localModels) && fixed5h.localModels.length === 1
    && fixed5h.localModels[0].model === 'fp-m' && fixed5h.localModels[0].tokens === 7000
    && fixed5h.localModels[0].requests === 1
    // fixture 里 cacheRead=0、input>0 → 缓存率是 0（不是 undefined）
    && fixed5h.localModels[0].cacheRate === 0
    // 月窗口跨两个小时的同一模型：合并成一个桶（5000 + 7000）
    && windowOf('fixedP', 'month')?.localModels?.[0]?.tokens === 12000,
    JSON.stringify({ fiveHour: fixed5h?.localModels, month: windowOf('fixedP', 'month')?.localModels }))

  // 第二十七轮：会话 / 供应商 / 模型三维筛选 + 联动候选项。
  {
    const SNAP = '/usage-quota/api/snapshot'
    const snapWith = async (query) => (await capturedQ.routes.get(SNAP)
      .resource(new Request('http://x' + SNAP + query))).json()
    const plain = await snapWith('')
    const byProvider = await snapWith('?provider=fixedP')
    const byModel = await snapWith('?model=fp-m')
    const bySession = await snapWith('?session=session-quota-1')
    const impossible = await snapWith('?provider=fixedP&model=deepseek-chat')

    const providerRows = (snap) => (snap.dimensions.provider ?? []).map((row) => row.key)
    const modelRows = (snap) => (snap.dimensions.model ?? []).map((row) => row.key)
    check('index t27: snapshot filters by session/provider/model and narrows the linked facet lists',
      // 无筛选：三个候选项都齐
      plain.filters?.facets !== undefined
      && JSON.stringify(plain.filters.facets.providers) === JSON.stringify(['DeepSeek', 'fixedP'])
      && JSON.stringify(plain.filters.facets.models) === JSON.stringify(['deepseek-chat', 'fp-m'])
      && plain.filters.facets.sessions.length === 1 && plain.filters.facets.sessions[0].id === 'session-quota-1'
      // 选中 fixedP：维度表只剩 fixedP，模型候选被收窄成 fp-m；供应商候选仍给两个（忽略自身）
      && JSON.stringify(providerRows(byProvider)) === JSON.stringify(['fixedP'])
      && JSON.stringify(byProvider.filters.facets.models) === JSON.stringify(['fp-m'])
      && JSON.stringify(byProvider.filters.facets.providers) === JSON.stringify(['DeepSeek', 'fixedP'])
      && byProvider.filters.provider === 'fixedP'
      // 选中 fp-m：供应商候选只剩 fixedP，维度表只剩一个模型
      && JSON.stringify(byModel.filters.facets.providers) === JSON.stringify(['fixedP'])
      && JSON.stringify(modelRows(byModel)) === JSON.stringify(['fp-m'])
      // 选中该会话：行数与非空 KPI
      && bySession.counts.lines === plain.counts.lines
      && bySession.filters.session === 'session-quota-1'
      // 互斥组合：没有任何行，但候选项仍给出「模型属于哪个供应商」，
      // 并且当前选中的值始终留在列表首位（否则用户无法回到该值）
      && impossible.counts.lines === 0
      && JSON.stringify(impossible.filters.facets.providers) === JSON.stringify(['fixedP', 'DeepSeek'])
      && JSON.stringify(impossible.dimensions.model ?? []) === JSON.stringify([])
      // 筛选同样作用于热力图与最近明细
      && Array.isArray(byProvider.heatmap) && byProvider.heatmap.length <= plain.heatmap.length,
      JSON.stringify({
        plain: plain.filters.facets,
        byProvider: { rows: providerRows(byProvider), models: byProvider.filters.facets.models, providers: byProvider.filters.facets.providers },
        byModel: byModel.filters.facets.providers,
        impossible: { lines: impossible.counts.lines, providers: impossible.filters.facets.providers },
      }))
  }
  const handlerQ = capturedQ.command.handler
  const monthText = await handlerQ({ rawInput: 'month', signal: AbortSignal.timeout(1000) })
  const allText = await handlerQ({ rawInput: 'all', signal: AbortSignal.timeout(1000) })
  const emptyText = await handlerQ({ rawInput: '', signal: AbortSignal.timeout(1000) })
  check('DEF-3: /usage month carries a real 本月 bucket and differs from all',
    monthText.kind === 'success' && monthText.text.includes('本月') && !allText.text.includes('本月') && monthText.text !== allText.text)
  check('DEF-3: empty input maps to the all-scope (dead branch removed, output identical)',
    emptyText.text === allText.text)
}

// --- DEF-5: instant() tolerates numeric epochs --------------------------------
check('DEF-5: instant accepts epoch seconds/ms as numbers and digit strings',
  instant(1795482000) === 1795482000000 && instant(1795482000000) === 1795482000000
  && instant('1795482000') === 1795482000000 && instant('1795482000000') === 1795482000000)
check('DEF-5: ISO strings still parse and garbage stays undefined',
  instant('2026-11-24T09:00:00Z') === Date.parse('2026-11-24T09:00:00Z')
  && instant('2026-11-24 09:00:00') === Date.parse('2026-11-24 09:00:00')
  && instant('not-a-date') === undefined && instant('') === undefined && instant(undefined) === undefined)

// --- DEF-6: dangerous provider keys rejected ----------------------------------
{
  const configRoute6 = registered.routes.get('/usage-quota/api/config')
  const post6 = (body) => {
    const res = { statusCode: 0, writeHead(status) { this.statusCode = status }, end(text) { this.text = text } }
    configRoute6.handler({ method: 'POST', on: (event, cb) => { if (event === 'data') cb(Buffer.from(body)); if (event === 'end') cb() } }, res)
    return res
  }
  const resProto = post6(JSON.stringify({ providers: { ['__proto__']: { windows: { month: { limit: 5 } } } } }))
  const resCtor = post6(JSON.stringify({ providers: { prototype: { windows: { month: { limit: 5 } } } } }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  // Rejected payloads must not clobber the config saved by the earlier test.
  const saved6 = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  check('DEF-6: __proto__/prototype provider ids rejected with 400 and never persisted',
    resProto.statusCode === 400 && resCtor.statusCode === 400
    && !Object.prototype.hasOwnProperty.call(saved6.providers, '__proto__')
    && Object.keys(saved6.providers).length === 1 && saved6.providers.codex !== undefined,
    JSON.stringify(saved6.providers))
}

// --- 自定义移除/增加供应商卡片与配额窗口 --------------------------------------
{
  const dataDirV = mkdtempSync(join(tmpdir(), 'usage-quota-test-visibility-'))
  const capturedV = { events: new Map(), routes: new Map(), command: null }
  const servicesV = {
    commands: { register: (def) => { capturedV.command = def; return () => {} } },
    webServer: { register: (route) => { capturedV.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfV = () => ({
    get: (name) => servicesV[name],
    inject(names, fn) { fn(scopeOfV()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedV.events.set(event, [...(capturedV.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfV(), { dataDir: dataDirV })
  const onEventV = capturedV.events.get('session/event')?.[0]
  const nowV = Date.now()
  const evV = (seq, provider, input) => ({
    type: 'assistant/message', seq, time: nowV - 60e3,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider, model: 'm' } }, usage: { inputTokens: input, outputTokens: 0, cacheReadTokens: 0, totalTokens: input } },
  })
  const sessionV = { id: 'session-visibility-1', header: { cwd: 'C:\\x', createdAt: nowV } }
  onEventV(sessionV, evV(1, 'alpha', 1000))
  onEventV(sessionV, evV(2, 'beta', 2000))
  const configRouteV = capturedV.routes.get('/usage-quota/api/config')
  const postV = (body) => {
    const res = { statusCode: 0, writeHead(status) { this.statusCode = status }, end(text) { this.text = text } }
    configRouteV.handler({ method: 'POST', on: (event, cb) => { if (event === 'data') cb(Buffer.from(body)); if (event === 'end') cb() } }, res)
    return res
  }
  const quotaOf = async () => (await capturedV.routes.get('/usage-quota/api/quota').resource(new Request('http://x/usage-quota/api/quota'))).json()
  const base = await quotaOf()
  check('visibility: baseline cards carry the standard three windows',
    base.cards.find((card) => card.id === 'alpha')?.windows.length === 3
    && base.cards.find((card) => card.id === 'beta')?.windows.length === 3,
    JSON.stringify(base.cards.map((card) => [card.id, card.windows.map((win) => win.id)])))
  // Hide alpha's 7d window, hide the whole beta card, and register 'gamma'
  // (no traffic, no official data) as an added card.
  const resV = postV(JSON.stringify({
    providers: {
      alpha: { windows: { '7d': { hidden: true } } },
      beta: { hidden: true, windows: {} },
      gamma: { windows: {} },
    },
  }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  check('visibility: hidden flags plus the empty registered provider are accepted',
    resV.statusCode === 200, String(resV.statusCode) + ' ' + String(resV.text).slice(0, 200))
  const savedV = JSON.parse(readFileSync(join(dataDirV, 'config.json'), 'utf8'))
  check('visibility: config keeps windows.7d.hidden, the card hidden flag and the gamma key',
    savedV.providers.alpha?.windows?.['7d']?.hidden === true
    && savedV.providers.beta?.hidden === true
    && savedV.providers.gamma !== undefined,
    JSON.stringify(savedV.providers))
  const after = await quotaOf()
  const cardV = (id) => after.cards.find((card) => card.id === id)
  check('visibility: a hidden window disappears from its card (2 windows left)',
    cardV('alpha')?.windows.length === 2 && cardV('alpha').windows.every((win) => win.id !== '7d'),
    JSON.stringify(cardV('alpha')?.windows.map((win) => win.id)))
  check('visibility: a hidden provider card disappears entirely',
    cardV('beta') === undefined, JSON.stringify(after.cards.map((card) => card.id)))
  check('visibility: a registered provider without traffic gets a local-only card',
    cardV('gamma') !== undefined && cardV('gamma').windows.length === 3
    && cardV('gamma').windows.every((win) => win.limitSource === 'unknown'),
    JSON.stringify(cardV('gamma')))
  // Un-hiding must restore both the window and the card.
  postV(JSON.stringify({ providers: { alpha: { windows: {} }, beta: { windows: {} }, gamma: { windows: {} } } }))
  await new Promise((resolve) => setTimeout(resolve, 200))
  const restored = await quotaOf()
  check('visibility: un-hiding restores the window and the card',
    restored.cards.find((card) => card.id === 'alpha')?.windows.length === 3
    && restored.cards.find((card) => card.id === 'beta') !== undefined,
    JSON.stringify(restored.cards.map((card) => [card.id, card.windows.length])))
}

// --- 第十轮：最近请求明细的条数档位 + 全量按需路由 ------------------------------
{
  const dataDirR = mkdtempSync(join(tmpdir(), 'usage-quota-test-recent-'))
  const capturedR = { events: new Map(), routes: new Map(), command: null }
  const servicesR = {
    commands: { register: (def) => { capturedR.command = def; return () => {} } },
    webServer: { register: (route) => { capturedR.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfR = () => ({
    get: (name) => servicesR[name],
    inject(names, fn) { fn(scopeOfR()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedR.events.set(event, [...(capturedR.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfR(), { dataDir: dataDirR })
  const onEventR = capturedR.events.get('session/event')?.[0]
  const nowR = Date.now()
  // 150 条用量行：足以验证「快照默认上限 100」与「全量路由不限量」。
  const ROWS = 150
  for (let i = 1; i <= ROWS; i++) {
    onEventR({ id: 'session-recent-1', header: { cwd: 'C:\\x', createdAt: nowR } }, {
      type: 'assistant/message', seq: i, time: nowR - 60e3 + i,
      data: { turn: 1, step: i, message: { source: { kind: 'model', provider: 'p1', model: 'm1' } }, usage: { inputTokens: i, outputTokens: 0, cacheReadTokens: 0, totalTokens: i } },
    })
  }
  const snapOf = async (query) => (await capturedR.routes.get('/usage-quota/api/snapshot')
    .resource(new Request('http://x/usage-quota/api/snapshot' + query))).json()
  const defaultSnap = await snapOf('')
  check('recent: the periodic snapshot carries at most 100 rows by default',
    defaultSnap.recent.length === 100 && defaultSnap.recent[0].time > defaultSnap.recent[1].time,
    'len=' + defaultSnap.recent.length)
  const smallSnap = await snapOf('?rlimit=10')
  check('recent: rlimit trims the snapshot list to the newest N rows',
    smallSnap.recent.length === 10 && smallSnap.recent[0].time === nowR - 60e3 + ROWS,
    'len=' + smallSnap.recent.length + ' newest=' + smallSnap.recent[0]?.time)
  const badLimitSnap = await snapOf('?rlimit=abc')
  check('recent: an invalid rlimit falls back to the default cap',
    badLimitSnap.recent.length === 100, 'len=' + badLimitSnap.recent.length)
  const allRoute = capturedR.routes.get('/usage-quota/api/recent')
  check('recent: the on-demand /recent route is registered', allRoute !== undefined)
  const allRows = await (await allRoute.resource(new Request('http://x/usage-quota/api/recent'))).json()
  check('recent: the on-demand route returns the whole range plus its total',
    allRows.rows.length === ROWS && allRows.total === ROWS
    && allRows.rows[0].time === nowR - 60e3 + ROWS,
    'rows=' + allRows.rows.length + ' total=' + allRows.total)
}

// --- client.js static assertions ----------------------------------------------
// The browser half cannot be mounted offline; the fixes there are asserted as
// source invariants plus the zh/en dictionary alignment.
const clientSrc = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const indexSrc = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
check('client DEF-8: countdown expiry wired to a debounced parent refresh',
  clientSrc.includes('onExpire') && clientSrc.includes('tickRef') && clientSrc.includes('refreshOnExpire')
  && /lastExpireRefresh\.current < 10_000/.test(clientSrc))
check('client DEF-10: all runtime warnings rendered (last-only access gone)',
  !clientSrc.includes('snap.warnings[snap.warnings.length - 1]') && clientSrc.includes('snap.warnings.map'))
check('client DEF-11: limit pre-validation with inline error',
  clientSrc.includes('settingsLimitInvalid') && clientSrc.includes('setLimitError'))
check('client DEF-11: reset-at input accepts seconds (step=1, seconds in value)',
  clientSrc.includes("type: 'datetime-local', step: 1") && /function toLocalInput[\s\S]*?pad2\(d\.getSeconds\(\)\)/.test(clientSrc))
check('client DEF-12: fmtDateTime carries the year',
  /const fmtDateTime[\s\S]*?getFullYear\(\)/.test(clientSrc))
check('client t11: the panel does not poll — refresh is manual via the header button',
  // 数据轮询定时器已移除；只剩倒计时自己的 1 s 计时器（只刷新它自己的文本节点）。
  !/setInterval\(\(\) => \{ void tick\(\) \}/.test(clientSrc) && !clientSrc.includes('REFRESH_MS')
  && clientSrc.includes("t('refresh')") && clientSrc.includes("t('refreshing')")
  && clientSrc.includes('const refreshNow = useCallback(')
  && clientSrc.includes('uq-refresh-btn')
  // 首次挂载仍要拉一次，否则面板空白。
  && /void tick\(\)\r?\n\s+refreshConfig\(\)/.test(clientSrc))
check('client t10: KPI labels are time-neutral (no 今日/本周/当月 prefix, no range-name interpolation)',
  clientSrc.includes("kpiTokens: 'Token 用量'") && clientSrc.includes("kpiHit: '缓存命中率'")
  && !clientSrc.includes('kpiToday') && !clientSrc.includes('kpiRangeHit')
  && !clientSrc.includes('kpiPeakDayRange') && !clientSrc.includes('rangeLabelKey'))
check('client t10: the current-session and context-pressure cards are gone',
  !clientSrc.includes('kpiSession') && !clientSrc.includes('kpiPressure')
  && !clientSrc.includes('subPressure') && !clientSrc.includes('pressureOf'))
check('client t10: KPI row renders the single-day peak card, and TPS stays removed',
  clientSrc.includes("t('kpiPeakDay')") && clientSrc.includes('peakDayOf(')
  && !clientSrc.includes('throughputOf') && !clientSrc.includes("t('kpiTps')"))
check('client DEF-15 (t11): card editor snapshots its draft from config at mount, so a cfg refresh cannot clobber edits',
  /function providerDraftOf\(manual\)[\s\S]*?manual\?\.windows\?\.\[winId\]/.test(clientSrc)
  && clientSrc.includes('useState(() => providerDraftOf(manual))'))
check('client DEF-16 (t10, verified): any refresh failure sets/resets the stale banner flag',
  clientSrc.includes('setFailed(true)') && clientSrc.includes('setFailed(false)')
  && clientSrc.includes("t('refreshFail')"))
check('client: quota card configures in place and saves only that card',
  clientSrc.includes("t('adjustCard')") && clientSrc.includes('uq-editor-actions')
  && /editingId === card\.id && h\(ProviderEditor/.test(clientSrc)
  && /const saveProvider = useCallback\(async \(id, entry\)[\s\S]*?providers: \{ \.\.\.base\.providers, \[id\]: entry \}/.test(clientSrc))
check('client: the page-bottom settings area is gone (per-provider config lives in the card)',
  !clientSrc.includes('function SettingsPanel') && !clientSrc.includes('settingsOpen')
  && /const moduleBodies[\s\S]*?quota: h\(QuotaPanel/.test(clientSrc)
  && clientSrc.includes('RulesPopover'))
check('client: primary button label follows the theme (no hardcoded white that vanishes in dark mode)',
  !clientSrc.includes('color: #fff')
  && /\.uq-btn-primary \{[^}]*color: var\(--dsw-alias-label-primary-foreground\)/.test(clientSrc))
check('client: quota card has a one-click remove plus a restore list for hidden cards',
  clientSrc.includes("t('removeCard')") && clientSrc.includes('uq-danger-link')
  && /const hiddenIds = Object\.keys\(cfg\?\.config\?\.providers \?\? \{\}\)[\s\S]*?hidden === true/.test(clientSrc)
  && /const restoreProviderCard[\s\S]*?windows: manual\.windows \?\? \{\}/.test(clientSrc))
{
  const dictKeys = (name) => {
    const start = clientSrc.indexOf(`const ${name} = {`)
    const body = clientSrc.slice(start, clientSrc.indexOf('\n    }', start))
    return [...body.matchAll(/^\s{6}([A-Za-z0-9_]+):/gm)].map((match) => match[1])
  }
  const zhKeys = dictKeys('zh')
  const enKeys = dictKeys('en')
  check('client i18n: zh/en dictionaries aligned (same keys, same order)',
    zhKeys.length === enKeys.length && zhKeys.every((key, index) => key === enKeys[index]),
    `${zhKeys.length} zh vs ${enKeys.length} en`)
}
// --- t6 static assertions: round-4 polish regressions -------------------------
{
  /** Slice a top-level `const NAME = [...]` block (source text, brackets excluded). */
  const blockOf = (marker) => {
    const start = clientSrc.indexOf(marker)
    if (start < 0) return ''
    const end = clientSrc.indexOf(']', start)
    return end < 0 ? '' : clientSrc.slice(start, end)
  }
  const presetIds = [...blockOf('const TIME_PRESETS = [').matchAll(/\{ id: '([a-z0-9]+)'/g)].map((match) => match[1])
  const removedPresets = ['last3days', 'last3months', 'halfyear', 'year']
  check('client t6: time presets are exactly the six kept ids and the removed presets are gone',
    JSON.stringify(presetIds) === JSON.stringify(['all', 'today', 'yesterday', 'thisweek', 'thismonth', 'custom'])
    && removedPresets.every((id) => !clientSrc.includes(`'${id}'`)),
    JSON.stringify(presetIds))
  check('client t6: bar chart is token-only (metric checkbox group and its persistence removed)',
    !clientSrc.includes('BAR_METRICS') && !clientSrc.includes('barMetrics'))
  const moduleIdsBlock = blockOf('const MODULE_IDS = [')
  check('client t6: conversation tree is a dimension tab and no longer a standalone module',
    /const DIM_TABS = \[[\s\S]*?id: 'tree', key: 'dimTree'/.test(clientSrc)
    && moduleIdsBlock.includes("'details'")
    && !moduleIdsBlock.includes("'sessionTree'"),
    moduleIdsBlock)
  // 第三十二轮：原「用量图表」与「聚合维度」合并成一个「用量明细」模块。
  check('client: default module order is details → recent → quota (charts merged into details)',
    /const MODULE_IDS = \['details', 'recent', 'quota'\]/.test(clientSrc)
    && !moduleIdsBlock.includes("'charts'") && !moduleIdsBlock.includes("'dimensions'")
    && clientSrc.includes("moduleDetails: '用量明细'")
    // 合并后的顺序：列表 → 图表 → 热力图
    && /const moduleBodies = \{[\s\S]*?details: h\('div', null,[\s\S]*?uq-details-section[\s\S]*?SessionTreePanel[\s\S]*?ChartsPanel[\s\S]*?HeatmapSvg/.test(clientSrc),
    moduleIdsBlock)
  check('client: the KPI row states the K/M/B conversion in a small note',
    clientSrc.includes("t('scaleHint')") && clientSrc.includes('uq-note uq-scale-hint'))
  check('client: every module header can hide the whole module, with a restore row',
    clientSrc.includes("t('hideModule')") && clientSrc.includes('uq-hide-btn')
    && /const readHiddenModules = \(\)[\s\S]*?MODULE_IDS\.includes\(id\)/.test(clientSrc)
    && clientSrc.includes('visibleOrder') && clientSrc.includes("t('hiddenModules')"))
  check('client t13: recent rows default to 10 with a bottom "show N more" plus a customisable step',
    clientSrc.includes('const RECENT_DEFAULT_SHOWN = 10')
    && clientSrc.includes('const RECENT_STEP_DEFAULT = 10')
    && clientSrc.includes('const RECENT_STEP_MAX = 5000')
    && clientSrc.includes("t('recentShowMore', { n: fmt(step) })")
    && clientSrc.includes("t('recentStepLabel')") && clientSrc.includes('uq-recent-step')
    && clientSrc.includes("t('recentRefresh')")
    // 旧的 6 档快捷按钮整组消失
    && !clientSrc.includes('RECENT_LIMITS') && !clientSrc.includes('RECENT_PAGE')
    && !clientSrc.includes('RECENT_SNAPSHOT_ASK') && !clientSrc.includes('recentLimit')
    // 行数据走 /recent 的 rlimit，且每次追加都按「已显示 + 步长」请求
    && /const loadRecent = async \(range, limit, filters\)/.test(clientSrc)
    && /params\.set\('rlimit', String\(limit\)\)/.test(clientSrc)
    && /fetchRecent\(recentShownRef\.current \+ recentStep\)/.test(clientSrc)
    && /lsWrite\(LS_RECENT_STEP, next\)/.test(clientSrc))
  check('client heat-week: tooltip wording follows the view (week title + week click hint, not the day one)',
    clientSrc.includes("t('heatWeekClickHint')") && clientSrc.includes("t('heatWeekCovered')")
    && /isWeek \? day\.pickFrom \+ ' ~ ' \+ day\.pickTo : day\.key/.test(clientSrc)
    && /isWeek \? t\('heatWeekClickHint'\) : t\('heatClickHint'\)/.test(clientSrc)
    && !clientSrc.includes('heatWeekRange'))
  check('client: categorical palette follows the reference-image anchors (blue/teal/lavender/peach), same order in both themes',
    /--uq-cat-0: #4281f5; --uq-cat-1: #f6b879; --uq-cat-2: #9f8ff0;/.test(clientSrc)
    && clientSrc.includes('#3cc7dd') && clientSrc.includes('#f2cd5f')
    && /--uq-cat-0: #7ca8f8; --uq-cat-1: #fad6b2; --uq-cat-2: #cdc5f7;/.test(clientSrc)
    && clientSrc.includes('#70d6e6') && clientSrc.includes('#f7df97'))
  const legendKeys = ['heatNoUse', 'heatScale', 'heatLevelLabel', 'heatRange', 'heatRangeTop', 'heatNoData']
  check('client t11: heatmap legend i18n keys declared once in each dictionary, and the visible band line is gone',
    legendKeys.every((key) => (clientSrc.match(new RegExp(`^\\s{6}${key}:`, 'gm')) ?? []).length === 2)
    // 档位区间只在色块 title/aria 里，不再有可见的「档位：…」文字行
    && !clientSrc.includes('uq-heat-bands') && !clientSrc.includes('heatBands')
    && !clientSrc.includes("heatBands: "))
}
// 第三十五轮：声明式额度解析 + 探测守卫（新供应商不改代码）。
{
  const sliceFn = (marker) => {
    const start = indexSrc.indexOf(marker)
    if (start < 0) return ''
    let depth = 0
    for (let index = indexSrc.indexOf('{', start); index < indexSrc.length; index += 1) {
      if (indexSrc[index] === '{') depth += 1
      else if (indexSrc[index] === '}') {
        depth -= 1
        if (depth === 0) return indexSrc.slice(start, index + 1)
      }
    }
    return ''
  }
  let parsed = {}
  let parseError = ''
  try {
    const finiteOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
    const instantMs = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
    const pickPath = new Function(sliceFn('const pickPath = (value, path) => {') + '\nreturn pickPath')()
    const windowFromRule = new Function('finite', 'instant', 'pickPath', 'QUOTA_MODES',
      sliceFn('const windowFromRule = (body, rule) => {') + '\nreturn windowFromRule')(finiteOf, instantMs, pickPath, ['ratio', 'percent', 'usedOverCap'])
    const parseDeclaredQuota = new Function('finite', 'instant', 'pickPath', 'QUOTA_MODES', 'windowFromRule',
      sliceFn('const parseDeclaredQuota = (rule, sources) => {') + '\nreturn parseDeclaredQuota')(finiteOf, instantMs, pickPath, ['ratio', 'percent', 'usedOverCap'], windowFromRule)

    // 模拟一家「新供应商」：完全用配置描述，不写任何解析代码
    const creditBody = { windowLimits: { fiveHour: { used: 2, cap: 8, resetAt: 1796730826765 }, weekly: { used: 10, cap: 40, resetAt: 1797317626765 } } }
    const ratioBody = { usages: { limit_5h: { used_ratio: 0.25, reset_time: 1796730826765 } } }
    const percentBody = { usage: { rolling: { percent: 5, resetsAt: 1796730826765 } } }
    parsed = {
      credit: parseDeclaredQuota({
        urls: ['https://a/v1/credits'],
        windows: {
          '5h': { mode: 'usedOverCap', used: 'windowLimits.fiveHour.used', cap: 'windowLimits.fiveHour.cap', reset: 'windowLimits.fiveHour.resetAt' },
          '7d': { mode: 'usedOverCap', used: 'windowLimits.weekly.used', cap: 'windowLimits.weekly.cap' },
        },
      }, { 'https://a/v1/credits': creditBody }),
      ratio: parseDeclaredQuota({ urls: ['https://b/usages'], windows: { '5h': { mode: 'ratio', used: 'usages.limit_5h.used_ratio', reset: 'usages.limit_5h.reset_time' } } },
        { 'https://b/usages': ratioBody }),
      percent: parseDeclaredQuota({ urls: ['https://c/usage'], windows: { '5h': { mode: 'percent', used: 'usage.rolling.percent', reset: 'usage.rolling.resetsAt' } } },
        { 'https://c/usage': percentBody }),
      // 多端点：窗口可各自指定 url
      multi: parseDeclaredQuota({
        urls: ['https://d/credits', 'https://d/sub'],
        windows: {
          '5h': { mode: 'usedOverCap', used: 'a.used', cap: 'a.cap', url: 'https://d/credits' },
          month: { mode: 'ratio', used: 'p', url: 'https://d/sub' },
        },
      }, { 'https://d/credits': { a: { used: 1, cap: 4 } }, 'https://d/sub': { p: 0.5 } }),
      // 缺字段 / cap=0 / 无 body → 该窗口跳过
      broken: parseDeclaredQuota({ urls: ['https://e/x'], windows: { '5h': { mode: 'usedOverCap', used: 'a', cap: 'b' }, '7d': { mode: 'ratio', used: 'missing' } } },
        { 'https://e/x': { a: 3, b: 0 } }),
    }
    // pickPath 单独验
    parsed.path = [pickPath({ a: { b: [{ c: 7 }] } }, 'a.b.0.c'), pickPath({ a: 1 }, 'a.b.c'), pickPath({ a: 1 }, '')]
    parsed.guard = ['http://localhost/x', 'https://127.0.0.1/x', 'https://192.168.1.1/x', 'https://172.16.0.1/x', 'ftp://x/y', 'file:///c:/x', 'https://api.example.com/ok']
      .map((url) => {
        const probeUrlAllowed = new Function('URL', sliceFn('const probeUrlAllowed = (raw) => {') + '\nreturn probeUrlAllowed')(URL)
        return probeUrlAllowed(url) === undefined
      })
  } catch (error) {
    parseError = String(error?.message ?? error)
  }
  const byId = (list, id) => (list ?? []).find((entry) => entry.id === id)
  check('index t35: declarative quota rule turns a plain-JSON description into windows (no code per provider)',
    parseError === ''
    // usedOverCap：2/8 = 0.25，上限 8 点、剩 6 点
    && Math.abs(byId(parsed.credit, '5h').ratio - 0.25) < 1e-9
    && byId(parsed.credit, '5h').limitTokens === 8 && byId(parsed.credit, '5h').remainingTokens === 6
    && byId(parsed.credit, '5h').resetAt === 1796730826765
    && Math.abs(byId(parsed.credit, '7d').ratio - 0.25) < 1e-9
    // ratio 直接用；percent 除 100
    && Math.abs(byId(parsed.ratio, '5h').ratio - 0.25) < 1e-9
    && Math.abs(byId(parsed.percent, '5h').ratio - 0.05) < 1e-9
    // 多端点：两个窗口各取各自 URL
    && Math.abs(byId(parsed.multi, '5h').ratio - 0.25) < 1e-9
    && Math.abs(byId(parsed.multi, 'month').ratio - 0.5) < 1e-9
    // 异常输入不产生窗口
    && parsed.broken.length === 0
    // 路径取值
    && parsed.path[0] === 7 && parsed.path[1] === undefined && parsed.path[2] === undefined
    // 探测守卫：内网/本机/非 http(s) 一律拒绝，公网 https 放行
    && JSON.stringify(parsed.guard) === JSON.stringify([false, false, false, false, false, false, true])
    // 路由与配置归一化都接上了
    && indexSrc.includes("PROBE_PATH = '/usage-quota/api/probe'")
    && indexSrc.includes('probeHandler')
    && indexSrc.includes('quotaRule: declaredRule')
    && indexSrc.includes('parseDeclaredQuota(rule, sources)'),
    parseError !== '' ? parseError : JSON.stringify(parsed).slice(0, 400))
}

// 第三十五轮：前端探测 UI 与规则编辑器存在，且探测只走 POST /api/probe。
{
  check('client t35: card editor exposes URL probe + field mapping, and probes only via the probe route',
    clientSrc.includes("const PROBE_URL = '/usage-quota/api/probe'")
    && clientSrc.includes('const probeUrl = async (url, keyRef) =>')
    && /fetch\(PROBE_URL, \{\s*\n\s*method: 'POST'/.test(clientSrc)
    // 编辑器里有 URL 文本框、探测按钮与三种模式
    && clientSrc.includes('uq-rule-urls') && clientSrc.includes("t('ruleProbe')")
    && clientSrc.includes("value: 'ratio'") && clientSrc.includes("value: 'percent'") && clientSrc.includes("value: 'usedOverCap'")
    // 规则草稿能回写成 quotaRule（保存链路完整）
    && clientSrc.includes('const quotaRuleOf = (draft) =>')
    && clientSrc.includes('quotaRule: quotaRuleOf(draft)')
    && /urlsText/.test(clientSrc) && /ruleWindows/.test(clientSrc))
}

// 第三十四轮：Command Code 官方额度（/v1/billing/credits + /v1/billing/subscriptions）。
{
  const parseSrc = (() => {
    const start = indexSrc.indexOf('const parseCommandCode = (body) => {')
    if (start < 0) return ''
    let depth = 0
    for (let index = indexSrc.indexOf('{', start); index < indexSrc.length; index += 1) {
      if (indexSrc[index] === '{') depth += 1
      else if (indexSrc[index] === '}') {
        depth -= 1
        if (depth === 0) return indexSrc.slice(start, index + 1)
      }
    }
    return ''
  })()
  let parsed = {}
  let parseError = ''
  try {
    // 这两个纯函数在这里内联，避免依赖后面才定义的测试辅助。
    const finiteOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
    const instantMs = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
    const parseCommandCode = new Function('finite', 'instant',
      parseSrc + '\nreturn parseCommandCode')(finiteOf, instantMs)
    // 真实响应节选（cap 14 / 35，used 0.932022924）
    parsed = parseCommandCode({
      credits: { monthlyCredits: 69.067977076 },
      windowLimits: {
        limited: true,
        fiveHour: { used: 0.932022924, cap: 14, exceeded: false, resetAt: 1796730826765 },
        weekly: { used: 0.932022924, cap: 35, exceeded: false, resetAt: 1797317626765 },
      },
    })
    // cap 为 0 / 缺失 → 跳过该窗口，不能算出 Infinity
    parsed.zeroCap = parseCommandCode({ windowLimits: { fiveHour: { used: 1, cap: 0 }, weekly: { used: 1 } } })
    parsed.empty = parseCommandCode({})
  } catch (error) {
    parseError = String(error?.message ?? error)
  }
  const byId = (list, id) => (list ?? []).find((entry) => entry.id === id)
  check('index t34: Command Code credits endpoint maps 5h/weekly windows (used/cap → ratio)',
    parseError === ''
    // 比例 = used / cap；重置时刻透传
    && Math.abs(byId(parsed, '5h').used - 0.932022924 / 14) < 1e-9
    && byId(parsed, '5h').resetAt === 1796730826765
    && Math.abs(byId(parsed, '7d').used - 0.932022924 / 35) < 1e-9
    && byId(parsed, '7d').resetAt === 1797317626765
    // 额度点当「上限 / 剩余」下发：卡片能显示 14 点、剩 13.07 点
    && byId(parsed, '5h').limitTokens === 14 && byId(parsed, '5h').remainingTokens === 13
    && byId(parsed, '5h').exceeded === false
    // 异常输入不产生垃圾窗口
    && parsed.zeroCap.length === 0 && parsed.empty.length === 0
    // 端点、凭据 ref、卡片显示名都接上了
    && indexSrc.includes("COMMAND_CODE_CREDITS_URL = 'https://api.commandcode.ai/v1/billing/credits'")
    && indexSrc.includes("COMMAND_CODE_SUBSCRIPTION_URL = 'https://api.commandcode.ai/v1/billing/subscriptions'")
    && indexSrc.includes("'COMMAND_CODE_GOAT_API_KEY'")
    && indexSrc.includes("'command-code-goat': 'Command Code'")
    // 月窗口用套餐周期结束时间
    && indexSrc.includes("windows.push({ id: 'month', used: 0, resetAt: plan.periodEnd")
    // 官方分支把额度点透传给前端（否则卡片只有百分比，看不到 14 点 / 剩 13 点）
    && /limitTokens: Number\.isFinite\(official\.limitTokens\)/.test(indexSrc)
    && /remainingTokens: Number\.isFinite\(official\.remainingTokens\)/.test(indexSrc)
    && clientSrc.includes("limitOfficialNumber: '{n} 点（官方 API）'")
    && clientSrc.includes("t('limitOfficialNumber', { n: fmtTokensCompact(win.limitTokens) })"),
    parseError !== '' ? parseError : JSON.stringify(parsed))
}

check('index t15: official quota entries record the upstream URL and forward it per window',
  indexSrc.includes('url: KIMI_USAGE_URL') && indexSrc.includes('url: OPENCODE_GO_USAGE_URL')
  && /apiUrl: typeof officialEntry\.url === 'string' \&\& officialEntry\.url !== '' \? officialEntry\.url : undefined/.test(indexSrc)
  // 卡片级来源标也要能拿到地址
  && indexSrc.includes('url: official[id].url'))
check('index: /usage dead empty-scope branch removed', !indexSrc.includes("scope === ''"))
// 第二十三轮：官方窗口的本机明细要按「官方当前周期」统计（不是滚动窗口）。
{
  // 从 index.js 里切出纯函数源码（与客户端用的 r5ArrowDecl 同思路，这里只针对 indexSrc）。
  const sliceDecl = (marker) => {
    const start = indexSrc.indexOf(marker)
    if (start < 0) return ''
    let depth = 0
    for (let index = indexSrc.indexOf('{', start); index < indexSrc.length; index += 1) {
      if (indexSrc[index] === '{') depth += 1
      else if (indexSrc[index] === '}') {
        depth -= 1
        if (depth === 0) return indexSrc.slice(start, index + 1)
      }
    }
    return ''
  }
  const periodSrc = sliceDecl('const officialPeriodOf = (windowId, resetAt, now) => {')
  let period = {}
  let periodError = ''
  const nowP = 1795000000000
  try {
    const officialPeriodOf = new Function('Number', 'Date', 'FIVE_HOURS', 'SEVEN_DAYS',
      periodSrc + '\nreturn officialPeriodOf')(Number, Date, 5 * 3600e3, 7 * 86400e3)
    period = {
      // 下一次重置在 2 小时后 → 当前周期 = [重置-5h, now) = 3 小时前起
      future: officialPeriodOf('5h', nowP + 2 * 3600e3, nowP),
      // 重置时刻已过去 1 小时 → 周期滚到 [重置, now)
      past: officialPeriodOf('5h', nowP - 1 * 3600e3, nowP),
      // 官方没给重置时刻 → 返回 undefined，走原逻辑
      missing: officialPeriodOf('5h', undefined, nowP),
      weekly: officialPeriodOf('7d', nowP + 2 * 86400e3, nowP),
    }
  } catch (error) {
    periodError = String(error?.message ?? error)
  }
  check('index t23: official windows scope the local breakdown to the official period (not the rolling span)',
    periodError === ''
    && period.future.start === nowP - 3 * 3600e3 && period.future.end === nowP
    && period.past.start === nowP - 3600e3 && period.past.end === nowP
    && period.missing === undefined
    && period.weekly.start === nowP - 5 * 86400e3 && period.weekly.end === nowP
    && /const period = officialPeriodOf\(windowId, official\.resetAt, now\)/.test(indexSrc)
    && /base\.localTokens = scoped\.tokens/.test(indexSrc),
    periodError !== '' ? periodError : JSON.stringify(period))
}
check('index: backfill lower bound tracks on-disk coverage only (DEF-1)',
  indexSrc.includes('ledgerLastSeq'))
check('DEF-7: first quota open returns local shell without awaiting upstream',
  indexSrc.includes('void revalidateQuota()') && !indexSrc.includes('await revalidateQuota()'))
check('visibility: buildWindow drops a hidden window before consulting the official entry',
  /const buildWindow[\s\S]*?manual\?\.hidden === true\) return undefined[\s\S]*?officialEntry\?\.status/.test(indexSrc))
check('visibility: buildQuota filters hidden cards and hidden windows',
  /const cards = \[\.\.\.ids\][\s\S]*?\.filter\(\(id\) => pluginConfig\.providers\?\.\[id\]\?\.hidden !== true\)/.test(indexSrc)
  && /\.filter\(\(window\) => window !== undefined\)/.test(indexSrc))

// --- t3 (contract §4/§5/§6/§7): lineage, session stats, session tree, range --
{
  const dataDirT = mkdtempSync(join(tmpdir(), 'usage-quota-test-t3-'))
  const capturedT = { events: new Map(), routes: new Map(), command: null, disposers: [] }
  const servicesT = {
    commands: { register: (def) => { capturedT.command = def; return () => {} } },
    webServer: { register: (route) => { capturedT.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfT = () => ({
    get: (name) => servicesT[name],
    inject(names, fn) { fn(scopeOfT()) },
    effect(fn) { const disposer = fn(); capturedT.disposers.push(disposer); return disposer },
    on(event, handler) { capturedT.events.set(event, [...(capturedT.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfT(), { dataDir: dataDirT })
  const onEventT = capturedT.events.get('session/event')?.[0]
  const T0 = 1795400000000
  const assistantT = (seq, time, input) => ({
    type: 'assistant/message', seq, time,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: input, outputTokens: 10, cacheReadTokens: 100, totalTokens: input + 110 } },
  })
  const parentT = { id: 'session-t3-parent', header: { cwd: 'C:\\x', createdAt: T0 } }
  const childT = { id: 'session-t3-child', header: { cwd: 'C:\\x', createdAt: T0, parentSession: 'session-t3-parent', origin: 'subagent', delegationDepth: 1, agentPreset: 'standard' } }
  onEventT(parentT, { type: 'turn/start', seq: 1, time: T0 + 1000, data: { turn: 1 } })
  onEventT(parentT, { type: 'step/start', seq: 2, time: T0 + 2000, data: { turn: 1, step: 1 } })
  onEventT(parentT, assistantT(3, T0 + 3000, 100))
  onEventT(parentT, { type: 'tool/call', seq: 4, time: T0 + 4000, data: { turn: 1, step: 1, callId: 'tool_1', name: 'x' } })
  onEventT(parentT, assistantT(5, T0 + 5000, 50))
  onEventT(childT, { type: 'turn/start', seq: 1, time: T0 + 6000, data: { turn: 1 } })
  onEventT(childT, assistantT(2, T0 + 7000, 200))
  const snapshotT = await (await capturedT.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const parentEntry = snapshotT.sessions.find((entry) => entry.id === 'session-t3-parent')
  const childEntry = snapshotT.sessions.find((entry) => entry.id === 'session-t3-child')
  check('t3: sessions[] lineage passthrough (root parentSession null; child carries parentSession/origin/delegationDepth/agentPreset)',
    parentEntry?.parentSession === null && childEntry?.parentSession === 'session-t3-parent'
    && childEntry?.origin === 'subagent' && childEntry?.delegationDepth === 1 && childEntry?.agentPreset === 'standard',
    JSON.stringify({ parent: parentEntry, child: childEntry }))
  check('t3: live stats counters (parent turns=1 steps=1 toolCalls=1 durationMs=4000; child turns=1 steps=1)',
    parentEntry?.stats?.turns === 1 && parentEntry?.stats?.steps === 1 && parentEntry?.stats?.toolCalls === 1
    && parentEntry?.stats?.durationMs === 4000 && childEntry?.stats?.turns === 1 && childEntry?.stats?.steps === 1,
    JSON.stringify({ parent: parentEntry?.stats, child: childEntry?.stats }))
  const treeParent = snapshotT.sessionTree.find((node) => node.sessionId === 'session-t3-parent')
  check('t3: sessionTree single root, child nested (depth=1) with parent pointer',
    snapshotT.sessionTree.length === 1 && treeParent?.children?.length === 1
    && treeParent?.children?.[0]?.sessionId === 'session-t3-child' && treeParent?.children?.[0]?.depth === 1
    && treeParent?.children?.[0]?.parentSession === 'session-t3-parent',
    JSON.stringify(snapshotT.sessionTree))
  check('t3: sessionTree self vs total (parent self.input=150 total.input=350; child total.input=200)',
    treeParent?.self?.input === 150 && treeParent?.total?.input === 350 && treeParent?.children?.[0]?.self?.input === 200
    && treeParent?.children?.[0]?.total?.input === 200,
    JSON.stringify(treeParent))

  // Range API (contract §7.1/§6.2): half-open [from, to) over the same lines.
  const getRange = async (query) => (await capturedT.routes.get('/usage-quota/api/snapshot')
    .resource(new Request('http://x/usage-quota/api/snapshot' + (query ? `?${query}` : '')))).json()
  const ranged = await getRange(`from=${T0 + 2500}&to=${T0 + 6500}`)
  check('t3: range narrows kpi.range (input=150, requests=2) while kpi.total stays full (input=350)',
    ranged.kpi.range?.input === 150 && ranged.kpi.range?.requests === 2 && ranged.kpi.total?.input === 350,
    JSON.stringify(ranged.kpi))
  check('t3: range narrows counts.firstTime/lastTime and recent to the scope',
    ranged.counts.firstTime === T0 + 3000 && ranged.counts.lastTime === T0 + 5000
    && ranged.recent.length === 2 && ranged.recent.every((row) => row.time >= T0 + 2500 && row.time < T0 + 6500),
    JSON.stringify(ranged.counts))
  check('t3: range sessionTree narrows with the scope (parent total.input=150)',
    ranged.sessionTree.find((node) => node.sessionId === 'session-t3-parent')?.total?.input === 150,
    JSON.stringify(ranged.sessionTree.map((node) => [node.sessionId, node.total])))
  const boundary = await getRange(`from=${T0 + 3000}&to=${T0 + 5000}`)
  check('t3: half-open boundary (line exactly at from counts, at to excluded: input=100)',
    boundary.kpi.range?.input === 100, JSON.stringify(boundary.kpi.range))
  const inverted = await getRange(`from=${T0 + 9000}&to=${T0 + 1000}`)
  check('t3: from>=to returns empty aggregation without error',
    inverted.kpi.range?.requests === 0 && inverted.dimensions.day.length === 0 && inverted.counts.firstTime === undefined,
    JSON.stringify(inverted.kpi.range))
  const invalid = await getRange('from=abc&to=-5')
  check('t3: invalid range params fall back to unbounded (kpi.range null, full totals)',
    invalid.kpi.range === null && invalid.kpi.total?.input === 350 && invalid.counts.lastTime === T0 + 7000,
    JSON.stringify(invalid.kpi))
  const blank = await getRange('from=%20&to=%20')
  check('t10: whitespace-only range params count as unbounded (Number("") would be the epoch)',
    blank.kpi.range === null && blank.kpi.total?.input === 350 && blank.counts.lastTime === T0 + 7000,
    JSON.stringify(blank.kpi))
  const rangedChild = ranged.sessions.find((entry) => entry.id === 'session-t3-child')
  check('t10: steps derive from the full ledger under a range (lifetime steps=1, not scope-scoped)',
    rangedChild?.stats?.steps === 1, JSON.stringify(rangedChild?.stats))

  // --- t1 (this round): range-scoped firstTime/lastTime on every bucket -------
  // Every dimension row and every session-tree bucket carries the earliest /
  // latest line.time of the lines folded into it (epoch ms), so the panel can
  // render 开始/结束 columns straight from one snapshot. The span is min/max,
  // never a sum, and an empty bucket simply has no such keys.
  const dayKeyT = (time) => {
    const d = new Date(time)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const parentRowT = snapshotT.dimensions.session.find((row) => row.key === 'session-t3-parent')
  const childRowT = snapshotT.dimensions.session.find((row) => row.key === 'session-t3-child')
  check('t1: dimensions.session rows carry range-scoped firstTime/lastTime (parent 3000..5000, child 7000..7000)',
    parentRowT?.firstTime === T0 + 3000 && parentRowT?.lastTime === T0 + 5000
    && childRowT?.firstTime === T0 + 7000 && childRowT?.lastTime === T0 + 7000
    && parentRowT?.models?.[0]?.firstTime === T0 + 3000 && parentRowT?.models?.[0]?.lastTime === T0 + 5000,
    JSON.stringify({ parent: parentRowT, child: childRowT }))
  check('t1: the other dimensions carry the span too (provider/model k3 3000..7000; each day row stays inside its own day)',
    snapshotT.dimensions.provider.find((row) => row.key === 'kimi-coding')?.firstTime === T0 + 3000
    && snapshotT.dimensions.provider.find((row) => row.key === 'kimi-coding')?.lastTime === T0 + 7000
    && snapshotT.dimensions.model.find((row) => row.key === 'k3')?.firstTime === T0 + 3000
    && snapshotT.dimensions.model.find((row) => row.key === 'k3')?.lastTime === T0 + 7000
    && snapshotT.dimensions.day.length > 0
    && snapshotT.dimensions.day.every((row) => row.firstTime !== undefined && row.lastTime !== undefined
      && dayKeyT(row.firstTime) === row.key && dayKeyT(row.lastTime) === row.key && row.firstTime <= row.lastTime),
    JSON.stringify({ provider: snapshotT.dimensions.provider, day: snapshotT.dimensions.day }))
  check('t1: sessionTree self keeps its own span, total takes the subtree min/max (3000..7000, not a sum)',
    treeParent?.self?.firstTime === T0 + 3000 && treeParent?.self?.lastTime === T0 + 5000
    && treeParent?.total?.firstTime === T0 + 3000 && treeParent?.total?.lastTime === T0 + 7000
    && treeParent?.children?.[0]?.self?.firstTime === T0 + 7000
    && treeParent?.children?.[0]?.self?.lastTime === T0 + 7000
    && treeParent?.children?.[0]?.total?.firstTime === T0 + 7000
    && treeParent?.children?.[0]?.total?.lastTime === T0 + 7000,
    JSON.stringify(treeParent))
  const rangedParentRowT = ranged.dimensions.session.find((row) => row.key === 'session-t3-parent')
  const boundaryRowT = boundary.dimensions.session.find((row) => row.key === 'session-t3-parent')
  check('t1: narrowing the range narrows the row span (ranged parent 3000..5000; boundary collapses to 3000..3000; child drops out)',
    rangedParentRowT?.firstTime === T0 + 3000 && rangedParentRowT?.lastTime === T0 + 5000
    && boundaryRowT?.firstTime === T0 + 3000 && boundaryRowT?.lastTime === T0 + 3000
    && ranged.dimensions.session.every((row) => row.key !== 'session-t3-child'),
    JSON.stringify({ ranged: rangedParentRowT, boundary: boundaryRowT, rangedRows: ranged.dimensions.session }))
  const rangedTreeParent = ranged.sessionTree.find((node) => node.sessionId === 'session-t3-parent')
  // Only roots sit at the top level under any scope: the child is nested.
  const rangedTreeChild = rangedTreeParent?.children?.[0]
  check('t1: ranged sessionTree self/total spans narrow with the scope; an empty bucket carries no time keys',
    rangedTreeParent?.self?.firstTime === T0 + 3000 && rangedTreeParent?.self?.lastTime === T0 + 5000
    && rangedTreeParent?.total?.firstTime === T0 + 3000 && rangedTreeParent?.total?.lastTime === T0 + 5000
    && rangedTreeChild !== undefined
    && rangedTreeChild?.self?.firstTime === undefined && !('firstTime' in (rangedTreeChild?.self ?? {}))
    && !('lastTime' in (rangedTreeChild?.self ?? {}))
    && rangedTreeChild?.total?.firstTime === undefined && !('firstTime' in (rangedTreeChild?.total ?? {}))
    && !('lastTime' in (rangedTreeChild?.total ?? {}))
    && !('firstTime' in (inverted.kpi.range ?? {})) && inverted.dimensions.session.length === 0,
    JSON.stringify({ parent: rangedTreeParent, child: rangedTreeChild, invertedRange: inverted.kpi.range }))
  check('t1: existing consumers unaffected (kpi totals keep their counters; the extra span keys are additive)',
    invalid.kpi.total?.input === 350 && invalid.kpi.total?.requests === 3
    && invalid.kpi.total?.firstTime === T0 + 3000 && invalid.kpi.total?.lastTime === T0 + 7000
    && snapshotT.kpi.total.requests === 3 && snapshotT.kpi.total.input === 350
    && ranged.kpi.total?.input === 350 && ranged.kpi.range?.input === 150,
    JSON.stringify({ total: invalid.kpi.total, range: ranged.kpi.range }))

  // Stats durability: the throttled meta rows carry stats + lineage into the
  // ledger and replay identically on remount (no re-count, no re-fold). The
  // remount re-registers into the same servicesT.webServer map, replacing the
  // first mount's route closure. Dispose run #1 first so its append queue is
  // durably on disk before the replay reads the ledger.
  for (const dispose of capturedT.disposers) {
    if (typeof dispose === 'function') await dispose()
  }
  const ctxT2 = {
    get: (name) => servicesT[name],
    inject(names, fn) { fn(ctxT2) },
    effect(fn) { return fn() },
    on(event, handler) { capturedT.events.set(event, [...(capturedT.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  }
  await apply(ctxT2, { dataDir: dataDirT })
  const snapshotT2 = await (await capturedT.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const parentReplay = snapshotT2.sessions.find((entry) => entry.id === 'session-t3-parent')
  const childReplay = snapshotT2.sessions.find((entry) => entry.id === 'session-t3-child')
  check('t3: stats + lineage survive ledger replay (identical counters, child still nested)',
    parentReplay?.stats?.turns === 1 && parentReplay?.stats?.toolCalls === 1 && parentReplay?.stats?.durationMs === 4000
    && childReplay?.stats?.turns === 1 && childReplay?.parentSession === 'session-t3-parent'
    && snapshotT2.sessionTree.length === 1 && snapshotT2.sessionTree[0]?.total?.input === 350,
    JSON.stringify({ parent: parentReplay?.stats, child: childReplay }))
  const metaLines = readFileSync(join(dataDirT, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((line) => line.meta === true)
  const childMeta = metaLines.find((line) => line.sessionId === 'session-t3-child' && line.stats !== undefined)
  check('t3: ledger meta rows persist lineage columns and stats (v stays 1; steps may derive at snapshot)',
    childMeta?.v === 1 && childMeta?.parentSession === 'session-t3-parent' && childMeta?.origin === 'subagent'
    && typeof childMeta?.stats?.turns === 'number' && typeof childMeta?.stats?.firstEventAt === 'number',
    JSON.stringify(childMeta))
  const lastChildMeta = [...metaLines].reverse().find((line) => line.sessionId === 'session-t3-child')
  const lastParentMeta = [...metaLines].reverse().find((line) => line.sessionId === 'session-t3-parent')
  check('t10: dispose lands one final meta per moved session with the exact statsSeq watermark (child=2, parent=5)',
    lastChildMeta?.statsSeq === 2 && lastChildMeta?.stats?.turns === 1
    && lastParentMeta?.statsSeq === 5 && lastParentMeta?.stats?.turns === 1
    && lastParentMeta?.stats?.steps === 1 && lastParentMeta?.stats?.toolCalls === 1,
    JSON.stringify({ child: lastChildMeta, parent: lastParentMeta }))
}

// --- t3 backward compat: legacy ledger rows (no lineage/stats columns) ------
{
  const dataDirL = mkdtempSync(join(tmpdir(), 'usage-quota-test-legacy-'))
  const legacyRows = [
    { v: 1, meta: true, sessionId: 'session-legacy-1', title: '旧会话', cwd: 'C:\\x', createdAt: 1000, lastActive: 9000 },
    { v: 1, sessionId: 'session-legacy-1', seq: 1, time: 2000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 10 } },
    { v: 1, sessionId: 'session-legacy-1', seq: 2, time: 3000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 20 } },
    { v: 1, sessionId: 'session-legacy-1', seq: 3, time: 4000, provider: 'kimi-coding', model: 'k3', kind: 'aux', d: { requests: 1 } },
  ]
  writeFileSync(join(dataDirL, 'ledger.jsonl'), legacyRows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const capturedL = { events: new Map(), routes: new Map(), command: null }
  const servicesL = {
    commands: { register: (def) => { capturedL.command = def; return () => {} } },
    webServer: { register: (route) => { capturedL.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfL = () => ({
    get: (name) => servicesL[name],
    inject(names, fn) { fn(scopeOfL()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedL.events.set(event, [...(capturedL.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfL(), { dataDir: dataDirL })
  const snapshotL = await (await capturedL.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const legacyEntry = snapshotL.sessions.find((entry) => entry.id === 'session-legacy-1')
  check('t3: legacy meta rows replay without error (root, no lineage)',
    legacyEntry?.parentSession === null && legacyEntry?.title === '旧会话',
    JSON.stringify(legacyEntry))
  check('t3: legacy steps derived exactly from step lines (=2), turns/toolCalls absent (显示「—」)',
    legacyEntry?.stats?.steps === 2 && legacyEntry?.stats?.turns === undefined && legacyEntry?.stats?.toolCalls === undefined,
    JSON.stringify(legacyEntry?.stats))
  check('t3: legacy durationMs approximated as lastActive-createdAt (=8000, 含空闲)',
    legacyEntry?.stats?.durationMs === 8000, JSON.stringify(legacyEntry?.stats))
  const legacyRow = snapshotL.dimensions.session.find((row) => row.key === 'session-legacy-1')
  check('t3: legacy usage rows aggregate unchanged (requests=3, input=30; aux not a step)',
    legacyRow?.requests === 3 && legacyRow?.input === 30, JSON.stringify(legacyRow))
  const legacyTree = snapshotL.sessionTree.find((node) => node.sessionId === 'session-legacy-1')
  check('t1: replayed legacy rows carry the span too (session row 2000..4000, tree root self/total 2000..4000)',
    legacyRow?.firstTime === 2000 && legacyRow?.lastTime === 4000
    && legacyTree?.self?.firstTime === 2000 && legacyTree?.self?.lastTime === 4000
    && legacyTree?.total?.firstTime === 2000 && legacyTree?.total?.lastTime === 4000,
    JSON.stringify({ row: legacyRow, tree: legacyTree }))
}

// --- t3 session tree hardening: cycle cut + dangling parent degrade to roots -
{
  const dataDirC = mkdtempSync(join(tmpdir(), 'usage-quota-test-cycle-'))
  const cycleRows = [
    { v: 1, meta: true, sessionId: 's-a', title: 'A', cwd: '', createdAt: 1000, lastActive: 8000, parentSession: 's-b', stats: { turns: 1, steps: 2, toolCalls: 3, firstEventAt: 1000, lastEventAt: 4000 } },
    { v: 1, meta: true, sessionId: 's-b', title: 'B', cwd: '', createdAt: 1000, lastActive: 8000, parentSession: 's-a' },
    { v: 1, meta: true, sessionId: 's-c', title: 'C', cwd: '', createdAt: 1000, lastActive: 8000, parentSession: 's-missing' },
    { v: 1, sessionId: 's-a', seq: 1, time: 5000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 10 } },
    { v: 1, sessionId: 's-b', seq: 1, time: 6000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 20 } },
    { v: 1, sessionId: 's-c', seq: 1, time: 7000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 40 } },
  ]
  writeFileSync(join(dataDirC, 'ledger.jsonl'), cycleRows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const capturedC = { events: new Map(), routes: new Map(), command: null }
  const servicesC = {
    commands: { register: (def) => { capturedC.command = def; return () => {} } },
    webServer: { register: (route) => { capturedC.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfC = () => ({
    get: (name) => servicesC[name],
    inject(names, fn) { fn(scopeOfC()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedC.events.set(event, [...(capturedC.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfC(), { dataDir: dataDirC })
  const snapshotC = await (await capturedC.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const rootIds = snapshotC.sessionTree.map((node) => node.sessionId).sort()
  const nodeB = snapshotC.sessionTree.find((node) => node.sessionId === 's-b')
  check('t3: parentSession cycle resolves to one deterministic root, no mutual nesting',
    rootIds.length === 2 && rootIds[0] === 's-a' && rootIds[1] === 's-c'
    && nodeB === undefined,
    JSON.stringify(rootIds))
  const nodeA = snapshotC.sessionTree.find((node) => node.sessionId === 's-a')
  const nodeCb = snapshotC.sessionTree.find((node) => node.sessionId === 's-c')
  check('t3: cycle totals sum exactly once (root s-a total.input=30 = 10+20; s-c dangling root total.input=40)',
    nodeA?.children?.length === 1 && nodeA?.children?.[0]?.sessionId === 's-b' && nodeA?.total?.input === 30
    && nodeA?.children?.[0]?.total?.input === 20 && nodeCb?.total?.input === 40,
    JSON.stringify(snapshotC.sessionTree))
  check('t1: replayed tree spans follow the lines (cycle root total 5000..6000 over two nodes; dangling root 7000..7000)',
    nodeA?.self?.firstTime === 5000 && nodeA?.self?.lastTime === 5000
    && nodeA?.total?.firstTime === 5000 && nodeA?.total?.lastTime === 6000
    && nodeCb?.self?.firstTime === 7000 && nodeCb?.total?.lastTime === 7000,
    JSON.stringify({ a: nodeA, c: nodeCb }))
}

// --- t1: a subtree total takes its span from descendants when self is empty --
// A parent session whose usage all happened in subagents has no lines of its
// own: its self bucket stays key-less while total must still span the subtree
// (the min/max merge has to seed an empty total from its children).
{
  const dataDirZ = mkdtempSync(join(tmpdir(), 'usage-quota-test-span-'))
  const spanRows = [
    { v: 1, meta: true, sessionId: 's-root', title: '空父会话', cwd: '', createdAt: 1000, lastActive: 12000 },
    { v: 1, meta: true, sessionId: 's-child', title: '子会话', cwd: '', createdAt: 1000, lastActive: 12000, parentSession: 's-root' },
    { v: 1, sessionId: 's-child', seq: 1, time: 9000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 10 } },
    { v: 1, sessionId: 's-child', seq: 2, time: 12000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 20 } },
  ]
  writeFileSync(join(dataDirZ, 'ledger.jsonl'), spanRows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const capturedZ = { events: new Map(), routes: new Map(), command: null }
  const servicesZ = {
    commands: { register: (def) => { capturedZ.command = def; return () => {} } },
    webServer: { register: (route) => { capturedZ.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfZ = () => ({
    get: (name) => servicesZ[name],
    inject(names, fn) { fn(scopeOfZ()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedZ.events.set(event, [...(capturedZ.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfZ(), { dataDir: dataDirZ })
  const snapZ = await (await capturedZ.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const rootZ = snapZ.sessionTree.find((node) => node.sessionId === 's-root')
  check('t1: a root with no own lines keeps self key-less while total spans the child (9000..12000)',
    rootZ !== undefined && rootZ?.self?.firstTime === undefined && !('firstTime' in (rootZ?.self ?? {}))
    && !('lastTime' in (rootZ?.self ?? {}))
    && rootZ?.total?.firstTime === 9000 && rootZ?.total?.lastTime === 12000
    && rootZ?.children?.[0]?.self?.firstTime === 9000
    && snapZ.dimensions.session.every((row) => row.key !== 's-root'),
    JSON.stringify(rootZ))
}

// --- t10: stats watermark (statsSeq) — gap fill without double count --------
// A legacy run persisted usage lines seq 1..5 but its throttled meta rows only
// covered events up to seq 3 (turns=2, statsSeq=3). The backfill must count
// events 4..8 for stats WITHOUT re-folding usage below its own floor.
{
  const dataDirW = mkdtempSync(join(tmpdir(), 'usage-quota-test-wm-'))
  const wmRows = [
    { v: 1, meta: true, sessionId: 'session-wm-1', title: '', cwd: 'C:\\x', createdAt: 1000, lastActive: 5000, stats: { turns: 2, firstEventAt: 1000, lastEventAt: 3000 }, statsSeq: 3 },
    { v: 1, sessionId: 'session-wm-1', seq: 3, time: 3000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 10 } },
    { v: 1, sessionId: 'session-wm-1', seq: 5, time: 5000, provider: 'kimi-coding', model: 'k3', kind: 'step', d: { requests: 1, input: 20 } },
  ]
  writeFileSync(join(dataDirW, 'ledger.jsonl'), wmRows.map((row) => JSON.stringify(row)).join('\n') + '\n')
  const turnW = (seq) => ({ type: 'turn/start', seq, time: 1000 + seq, data: { turn: seq } })
  const msgW = (seq) => ({
    type: 'assistant/message', seq, time: 1000 + seq,
    data: { turn: seq, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: seq, outputTokens: 1, cacheReadTokens: 0, totalTokens: seq + 1 } },
  })
  const eventsW = [turnW(1), turnW(2), msgW(3), turnW(4), msgW(5), turnW(6), msgW(7), turnW(8)]
  const capturedW = { events: new Map(), routes: new Map(), command: null }
  const servicesW = {
    commands: { register: (def) => { capturedW.command = def; return () => {} } },
    webServer: { register: (route) => { capturedW.routes.set(route.path, route); return () => {} } },
    sessionPersistence: {
      list: async () => [{ header: { id: 'session-wm-1', cwd: 'C:\\x', createdAt: 1000 }, formatStatus: 'ok' }],
      open: async () => ({ read: async () => ({ events: eventsW }), close: async () => {} }),
    },
  }
  const scopeOfW = () => ({
    get: (name) => servicesW[name],
    inject(names, fn) { fn(scopeOfW()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedW.events.set(event, [...(capturedW.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfW(), { dataDir: dataDirW })
  await new Promise((resolve) => setTimeout(resolve, 1900)) // warmup backfill fires at 1.5 s
  const snapW = await (await capturedW.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const entryW = snapW.sessions.find((entry) => entry.id === 'session-wm-1')
  const rowW = snapW.dimensions.session.find((row) => row.key === 'session-wm-1')
  check('t10: stats watermark fills the persistence gap without double count (turns=5: seq 4/6/8 atop persisted 2)',
    entryW?.stats?.turns === 5, JSON.stringify(entryW?.stats))
  check('t10: usage fold keeps its own lower bound (only seq 7 folds: requests=3, input=10+20+7=37)',
    rowW?.requests === 3 && rowW?.input === 37, JSON.stringify(rowW))
  const wmMeta = readFileSync(join(dataDirW, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line)).filter((line) => line.meta === true && line.sessionId === 'session-wm-1')
  const lastWmMeta = wmMeta[wmMeta.length - 1]
  check('t10: stats watermark persisted at segment end (on-disk statsSeq=8)',
    lastWmMeta?.statsSeq === 8 && lastWmMeta?.stats?.turns === 5, JSON.stringify(lastWmMeta))
}

// --- t15: foldable live events landing mid-read claim the live channel ------
// The backfill read is held on a gate; foldable assistant/message events seq
// 9,10 arrive WHILE the read is pending and set liveFloor. The lazy live-floor
// break must hand everything >= 9 to the live channel (folded exactly once
// there) while the history segment 1..8 is still fully scanned.
{
  const dataDirMR = mkdtempSync(join(tmpdir(), 'usage-quota-test-midread-'))
  const msgMR = (seq) => ({
    type: 'assistant/message', seq, time: 1795400000000 + seq * 1000,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: seq * 100, outputTokens: 10, cacheReadTokens: 0, totalTokens: seq * 100 + 10 } },
  })
  let releaseRead
  const readGate = new Promise((resolve) => { releaseRead = resolve })
  const capturedMR = { events: new Map(), routes: new Map(), command: null }
  const servicesMR = {
    commands: { register: (def) => { capturedMR.command = def; return () => {} } },
    webServer: { register: (route) => { capturedMR.routes.set(route.path, route); return () => {} } },
    sessionPersistence: {
      list: async () => [{ header: { id: 'session-mr-1', cwd: 'C:\\x', createdAt: 1795400000000 }, formatStatus: 'ok' }],
      open: async () => ({
        read: async () => { await readGate; return { events: Array.from({ length: 8 }, (_, i) => msgMR(i + 1)) } },
        close: async () => {},
      }),
    },
  }
  const scopeOfMR = () => ({
    get: (name) => servicesMR[name],
    inject(names, fn) { fn(scopeOfMR()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedMR.events.set(event, [...(capturedMR.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfMR(), { dataDir: dataDirMR })
  await new Promise((resolve) => setTimeout(resolve, 1600)) // warmup backfill is now blocked inside read()
  const onEventMR = capturedMR.events.get('session/event')?.[0]
  const sessionMR = { id: 'session-mr-1', header: { cwd: 'C:\\x', createdAt: 1795400000000 } }
  onEventMR(sessionMR, msgMR(9))
  onEventMR(sessionMR, msgMR(10))
  releaseRead()
  await new Promise((resolve) => setTimeout(resolve, 400))
  const snapMR = await (await capturedMR.routes.get('/usage-quota/api/snapshot').resource(new Request('http://x/usage-quota/api/snapshot'))).json()
  const rowMR = snapMR.dimensions.session.find((row) => row.key === 'session-mr-1')
  check('t15: foldable events mid-read go to the live channel, history still fully scanned (requests=10, input=5500, no double fold)',
    rowMR?.requests === 10 && rowMR?.input === 5500, JSON.stringify(rowMR))
}

// --- charts host data (t1): heatmap series, kpi.range fields, day tokens -----
// Events: a local-midnight boundary pair (yesterday 23:30 / today 00:30), a
// cross-month pair (previous month / the 1st of this month), and one line 13
// months ago that must never surface in the trailing-12-month heatmap.
{
  const dataDirH = mkdtempSync(join(tmpdir(), 'usage-quota-test-charts-'))
  const capturedH = { events: new Map(), routes: new Map(), command: null }
  const servicesH = {
    commands: { register: (def) => { capturedH.command = def; return () => {} } },
    webServer: { register: (route) => { capturedH.routes.set(route.path, route); return () => {} } },
  }
  const scopeOfH = () => ({
    get: (name) => servicesH[name],
    inject(names, fn) { fn(scopeOfH()) },
    effect(fn) { return fn() },
    on(event, handler) { capturedH.events.set(event, [...(capturedH.events.get(event) ?? []), handler]); return () => {} },
    logger: { warn: () => {} },
  })
  await apply(scopeOfH(), { dataDir: dataDirH })
  const onEventH = capturedH.events.get('session/event')?.[0]
  const sessionH = { id: 'session-charts-1', header: { cwd: 'C:\\x', createdAt: 0 } }
  const localH = (year, month, date, hour, minute) => new Date(year, month, date, hour, minute).getTime()
  const dayKeyOf = (time) => {
    const d = new Date(time)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const todayH = new Date()
  const yH = todayH.getFullYear(); const mH = todayH.getMonth(); const dateH = todayH.getDate()
  const msgH = (seq, time, input, cacheRead) => ({
    type: 'assistant/message', seq, time,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider: 'kimi-coding', model: 'k3' } }, usage: { inputTokens: input, outputTokens: 10, cacheReadTokens: cacheRead, totalTokens: input + cacheRead + 10 } },
  })
  const lateTimeH = localH(yH, mH, dateH - 1, 23, 30)
  const earlyTimeH = localH(yH, mH, dateH, 0, 30)
  onEventH(sessionH, msgH(1, lateTimeH, 100, 900))
  onEventH(sessionH, msgH(2, earlyTimeH, 200, 1800))
  // Keep the previous-month probe clear of the boundary day (yesterday):
  // the 15th collides only on the 16th, the 5th only on the 6th.
  const prevDayH = dateH <= 15 ? 15 : 5
  onEventH(sessionH, msgH(3, localH(yH, mH - 1, prevDayH, 12, 0), 50, 450))
  onEventH(sessionH, msgH(4, localH(yH, mH, 1, 12, 0), 50, 450))
  const staleH = localH(yH, mH - 13, 1, 12, 0)
  onEventH(sessionH, msgH(5, staleH, 999, 999))
  const getSnapH = async (query) => (await capturedH.routes.get('/usage-quota/api/snapshot')
    .resource(new Request('http://x/usage-quota/api/snapshot' + (query ? `?${query}` : '')))).json()
  const snapH = await getSnapH('')
  const heatmapH = snapH.heatmap
  const keyLateH = dayKeyOf(lateTimeH)
  const keyEarlyH = dayKeyOf(earlyTimeH)
  const prevKeyH = dayKeyOf(localH(yH, mH - 1, prevDayH, 12, 0))
  const firstKeyH = dayKeyOf(localH(yH, mH, 1, 12, 0))
  // heatmapWindow helpers: local midnight, day-range overlap, and the trailing
  // 12-calendar-month bounds the Host must report when no from/to was passed.
  const startOfDayH = (time) => {
    const d = new Date(time)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const dayOverlapsH = (key, window) => {
    const start = startOfDayH(new Date(Number(key.slice(0, 4)), Number(key.slice(5, 7)) - 1, Number(key.slice(8, 10))).getTime())
    return start < window.to && start + 86400e3 > window.from
  }
  const windowH = snapH.heatmapWindow
  const monthStartH = new Date(yH, mH - 11, 1).getTime()
  const tomorrowH = new Date(yH, mH, dateH + 1).getTime()
  check('charts: unbounded snapshot carries heatmap while kpi.range stays null (existing behavior)',
    Array.isArray(heatmapH) && snapH.kpi.range === null,
    JSON.stringify({ heatmap: heatmapH, range: snapH.kpi.range }))
  check('charts: unbounded heatmapWindow is still the trailing 12 calendar months ([month-11 1st, tomorrow 00:00), clamped=false)',
    windowH?.from === monthStartH && windowH?.to === tomorrowH && windowH?.clamped === false,
    JSON.stringify({ window: windowH, monthStart: monthStartH, tomorrow: tomorrowH }))
  check('charts: heatmap entries are {d,tokens,requests,cacheRead} with calendar-day keys',
    heatmapH.length > 0 && heatmapH.every((day) => /^\d{4}-\d{2}-\d{2}$/.test(day.d)
      && typeof day.tokens === 'number' && typeof day.requests === 'number' && typeof day.cacheRead === 'number'),
    JSON.stringify(heatmapH))
  check('charts: heatmap day boundary follows the local calendar day (yesterday 23:30 is its own day, tokens=1010)',
    keyLateH !== keyEarlyH && heatmapH.find((day) => day.d === keyLateH)?.tokens === 1010,
    JSON.stringify({ keyLate: keyLateH, keyEarly: keyEarlyH, heatmap: heatmapH }))
  check('charts: heatmap keeps every day that has data (one entry per distinct local day)',
    heatmapH.length === new Set([keyLateH, keyEarlyH, prevKeyH, firstKeyH]).size
    && heatmapH.every((day) => [keyLateH, keyEarlyH, prevKeyH, firstKeyH].includes(day.d)),
    JSON.stringify(heatmapH))
  check('charts: heatmap spans two calendar months (previous-month day + the 1st of this month)',
    [...new Set(heatmapH.map((day) => day.d.slice(0, 7)))].length === 2
    && heatmapH.some((day) => day.d === prevKeyH) && heatmapH.some((day) => day.d === firstKeyH),
    JSON.stringify(heatmapH))
  check('charts: heatmap is ascending, totals match the in-window lines, and the 13-months-old line is excluded',
    heatmapH.every((day, index) => index === 0 || heatmapH[index - 1].d < day.d)
    && heatmapH.reduce((sum, day) => sum + day.tokens, 0) === 4040
    && heatmapH.reduce((sum, day) => sum + day.requests, 0) === 4
    && heatmapH.reduce((sum, day) => sum + day.cacheRead, 0) === 3600
    && heatmapH.every((day) => day.d !== dayKeyOf(staleH)),
    JSON.stringify(heatmapH))
  check('charts: heatmapWindow brackets every heatmap day and ends on the last day with data',
    heatmapH.every((day) => dayOverlapsH(day.d, windowH))
    && heatmapH[heatmapH.length - 1]?.d === dayKeyOf(tomorrowH - 1),
    JSON.stringify({ window: windowH, heatmap: heatmapH }))
  // A narrow from/to request must narrow the heatmap itself (no longer the
  // full 12 months): window = [yesterday 00:00, tomorrow 00:00), so only the
  // local-boundary pair survives, while kpi.range counts the same lines.
  const narrowFromH = startOfDayH(lateTimeH)
  const narrowToH = tomorrowH
  const narrowH = await getSnapH(`from=${narrowFromH}&to=${narrowToH}`)
  const narrowLinesH = [lateTimeH, earlyTimeH, localH(yH, mH - 1, prevDayH, 12, 0), localH(yH, mH, 1, 12, 0)]
    .filter((time) => time >= narrowFromH && time < narrowToH)
  const narrowKeysH = [...new Set(narrowLinesH.map(dayKeyOf))].sort()
  check('charts: heatmap window follows from/to (series narrows with the filter instead of staying full)',
    JSON.stringify(narrowH.heatmapWindow) === JSON.stringify({ from: narrowFromH, to: narrowToH, clamped: false })
    && JSON.stringify(narrowH.heatmap.map((day) => day.d)) === JSON.stringify(narrowKeysH)
    && narrowH.kpi.range?.requests === narrowLinesH.length,
    JSON.stringify({ window: narrowH.heatmapWindow, heatmap: narrowH.heatmap, range: narrowH.kpi.range }))
  check('charts: narrow-range heatmapWindow starts/ends exactly on the series first/last day',
    narrowH.heatmap[0]?.d === dayKeyOf(narrowFromH)
    && narrowH.heatmap[narrowH.heatmap.length - 1]?.d === dayKeyOf(narrowToH - 1),
    JSON.stringify({ window: narrowH.heatmapWindow, heatmap: narrowH.heatmap }))
  // A custom window below the 366-day cap is used verbatim, and its series is
  // exactly the lines inside it.
  const customFromH = Date.now() - 200 * 86400e3
  const customToH = Date.now()
  const customH = await getSnapH(`from=${customFromH}&to=${customToH}`)
  const customKeysH = [...new Set([lateTimeH, earlyTimeH, localH(yH, mH - 1, prevDayH, 12, 0), localH(yH, mH, 1, 12, 0)]
    .filter((time) => time >= customFromH && time < customToH).map(dayKeyOf))].sort()
  check('charts: a custom window under the 366-day cap is honoured verbatim (clamped=false, exact bounds)',
    customH.heatmapWindow?.from === customFromH && customH.heatmapWindow?.to === customToH
    && customH.heatmapWindow?.clamped === false
    && JSON.stringify(customH.heatmap.map((day) => day.d)) === JSON.stringify(customKeysH),
    JSON.stringify({ window: customH.heatmapWindow, heatmap: customH.heatmap }))
  // An over-long window (epoch -> now) is cut to the most recent 366 days and
  // flagged so the client knows it is not showing the whole requested span.
  const clampToH = Date.now()
  const clampFromH = clampToH - 366 * 86400e3
  const clampedH = await getSnapH(`from=1&to=${clampToH}`)
  const clampSpanH = clampedH.heatmapWindow.to - clampedH.heatmapWindow.from
  const clampKeysH = [...new Set([lateTimeH, earlyTimeH, localH(yH, mH - 1, prevDayH, 12, 0), localH(yH, mH, 1, 12, 0)]
    .filter((time) => time >= clampFromH && time < clampToH).map(dayKeyOf))].sort()
  check('charts: an over-long custom window is cut to the latest 366 days and flagged clamped=true',
    clampedH.heatmapWindow?.clamped === true && clampedH.heatmapWindow?.to === clampToH
    && clampSpanH === 366 * 86400e3
    && JSON.stringify(clampedH.heatmap.map((day) => day.d)) === JSON.stringify(clampKeysH),
    JSON.stringify({ window: clampedH.heatmapWindow, spanDays: clampSpanH / 86400e3, heatmap: clampedH.heatmap }))
  check('charts: the clamped window still never resurfaces the 13-months-old line',
    clampedH.heatmap.every((day) => day.d !== dayKeyOf(staleH)),
    JSON.stringify({ heatmap: clampedH.heatmap, stale: dayKeyOf(staleH) }))
  // 第十轮：跨度上限跟着「是否自然年」走 —— 自然年整年不截断（平年 365 / 闰年 366），
  // 其它区间最多 366 天。
  {
    const yearOf = (year) => ({ from: new Date(year, 0, 1).getTime(), to: new Date(year + 1, 0, 1).getTime() })
    const leapH = await getSnapH(`from=${yearOf(2024).from}&to=${yearOf(2024).to}`)
    const plainH = await getSnapH(`from=${yearOf(2025).from}&to=${yearOf(2025).to}`)
    const leapSpan = leapH.heatmapWindow.to - leapH.heatmapWindow.from
    const plainSpan = plainH.heatmapWindow.to - plainH.heatmapWindow.from
    check('charts: a natural LEAP year (366 days) is shown whole and never flagged clamped',
      leapH.heatmapWindow?.clamped === false
      && leapH.heatmapWindow?.from === yearOf(2024).from && leapH.heatmapWindow?.to === yearOf(2024).to
      && leapSpan === 366 * 86400e3,
      JSON.stringify({ window: leapH.heatmapWindow, days: leapSpan / 86400e3 }))
    check('charts: a natural NON-leap year (365 days) is shown whole and never flagged clamped',
      plainH.heatmapWindow?.clamped === false
      && plainH.heatmapWindow?.from === yearOf(2025).from && plainH.heatmapWindow?.to === yearOf(2025).to
      && plainSpan === 365 * 86400e3,
      JSON.stringify({ window: plainH.heatmapWindow, days: plainSpan / 86400e3 }))
    // 起点不是 1 月 1 日的 367 天区间：不是自然年 → 仍截到 366 天。
    const oddFrom = new Date(2024, 0, 2).getTime()
    const oddTo = new Date(2025, 0, 3).getTime()
    const oddH = await getSnapH(`from=${oddFrom}&to=${oddTo}`)
    check('charts: a 366-day-long non-year range is still clamped to 366 days',
      oddH.heatmapWindow?.clamped === true
      && oddH.heatmapWindow.to - oddH.heatmapWindow.from === 366 * 86400e3,
      JSON.stringify({ window: oddH.heatmapWindow, days: (oddH.heatmapWindow.to - oddH.heatmapWindow.from) / 86400e3 }))
  }
  // `to` without `from` keeps a trailing 12-month start (the documented
  // fallback) and stays under the cap.
  const toOnlyH = await getSnapH(`to=${tomorrowH}`)
  check('charts: a to-only request falls back to a trailing 12-month start (clamped=false)',
    toOnlyH.heatmapWindow?.to === tomorrowH && toOnlyH.heatmapWindow?.clamped === false
    && toOnlyH.heatmapWindow?.from < toOnlyH.heatmapWindow?.to
    && toOnlyH.heatmapWindow.to - toOnlyH.heatmapWindow.from <= 366 * 86400e3
    && toOnlyH.heatmapWindow.from > startOfDayH(staleH)
    && JSON.stringify(toOnlyH.heatmap) === JSON.stringify(heatmapH),
    JSON.stringify({ window: toOnlyH.heatmapWindow, heatmap: toOnlyH.heatmap }))
  // A range entirely in the future collapses to a zero-width window: empty
  // series, from === to (never from > to), not flagged clamped.
  const futureFromH = Date.now() + 86400e3
  const futureH = await getSnapH(`from=${futureFromH}&to=${futureFromH + 86400e3}`)
  check('charts: a range entirely in the future yields a zero-width window and an empty series',
    futureH.heatmap.length === 0 && futureH.heatmapWindow?.from === futureH.heatmapWindow?.to
    && futureH.heatmapWindow?.to === tomorrowH && futureH.heatmapWindow?.clamped === false,
    JSON.stringify({ window: futureH.heatmapWindow, heatmap: futureH.heatmap }))
  // --- hfrom/hto: the heatmap's independent window (round 6, host half) -------
  // The heatmap takes its window from hfrom/hto when either bound parses;
  // kpi, counts, dimensions, recent and sessionTree keep obeying from/to only.
  const heatLineTimesH = [lateTimeH, earlyTimeH, localH(yH, mH - 1, prevDayH, 12, 0), localH(yH, mH, 1, 12, 0), staleH]
  const keysInH = (from, to) => [...new Set(heatLineTimesH.filter((time) => time >= from && time < to).map(dayKeyOf))].sort()
  const heatOnlyFromH = startOfDayH(earlyTimeH)
  const heatOnlyToH = tomorrowH
  const heatOnlyH = await getSnapH(`hfrom=${heatOnlyFromH}&hto=${heatOnlyToH}`)
  check('charts: hfrom/hto alone narrows the heatmap series while every other snapshot block stays unbounded',
    JSON.stringify(heatOnlyH.heatmapWindow) === JSON.stringify({ from: heatOnlyFromH, to: heatOnlyToH, clamped: false })
    && JSON.stringify(heatOnlyH.heatmap.map((day) => day.d)) === JSON.stringify(keysInH(heatOnlyFromH, heatOnlyToH))
    && heatOnlyH.heatmap.length < heatmapH.length
    && heatOnlyH.heatmap.some((day) => day.d === keyEarlyH)
    && heatOnlyH.heatmap.every((day) => day.d !== keyLateH && day.d !== prevKeyH)
    && heatOnlyH.heatmap.every((day) => day.tokens > 0 && day.requests > 0)
    && heatOnlyH.heatmap.every((day) => dayOverlapsH(day.d, heatOnlyH.heatmapWindow))
    && heatOnlyH.kpi.range === null
    && JSON.stringify(heatOnlyH.dimensions) === JSON.stringify(snapH.dimensions)
    && JSON.stringify(heatOnlyH.counts) === JSON.stringify(snapH.counts)
    && JSON.stringify(heatOnlyH.recent) === JSON.stringify(snapH.recent)
    && JSON.stringify(heatOnlyH.sessionTree) === JSON.stringify(snapH.sessionTree),
    JSON.stringify({ window: heatOnlyH.heatmapWindow, heatmap: heatOnlyH.heatmap, kpiRange: heatOnlyH.kpi.range, counts: heatOnlyH.counts }))
  // Both windows at once: from/to scopes the aggregate blocks, hfrom/hto the
  // heatmap, and neither leaks into the other.
  const prevTimeH = localH(yH, mH - 1, prevDayH, 12, 0)
  const mixFromH = startOfDayH(prevTimeH)
  const mixToH = mixFromH + 86400e3
  const mixedH = await getSnapH(`from=${mixFromH}&to=${mixToH}&hfrom=${heatOnlyFromH}&hto=${heatOnlyToH}`)
  const mixedRowH = mixedH.dimensions.session.find((row) => row.key === 'session-charts-1')
  check('charts: from/to + hfrom/hto together keep the two windows apart (kpi/dimensions follow from/to, heatmap follows hfrom/hto)',
    JSON.stringify(mixedH.heatmapWindow) === JSON.stringify({ from: heatOnlyFromH, to: heatOnlyToH, clamped: false })
    && JSON.stringify(mixedH.heatmap) === JSON.stringify(heatOnlyH.heatmap)
    && mixedH.kpi.range?.requests === 1 && mixedH.kpi.range?.input === 50 && mixedH.kpi.range?.tokens === 510
    && mixedRowH?.requests === 1 && mixedRowH?.input === 50
    && mixedH.counts.firstTime === prevTimeH && mixedH.counts.lastTime === prevTimeH
    && mixedH.recent.length === 1 && mixedH.recent[0]?.time === prevTimeH
    && mixedH.heatmap.every((day) => day.d !== dayKeyOf(prevTimeH)),
    JSON.stringify({ window: mixedH.heatmapWindow, heatmap: mixedH.heatmap, kpiRange: mixedH.kpi.range, row: mixedRowH }))
  // Invalid hfrom/hto are "not passed": the heatmap falls back to from/to and
  // then to the trailing 12 months — never to an epoch-wide window.
  const invalidHeatH = await getSnapH('hfrom=abc&hto=-5')
  check('charts: invalid hfrom/hto fall back to the default heatmap window exactly like passing nothing',
    JSON.stringify(invalidHeatH.heatmapWindow) === JSON.stringify(windowH)
    && JSON.stringify(invalidHeatH.heatmap) === JSON.stringify(heatmapH)
    && invalidHeatH.kpi.range === null,
    JSON.stringify({ window: invalidHeatH.heatmapWindow, heatmap: invalidHeatH.heatmap }))
  const blankHeatH = await getSnapH('hfrom=%20&hto=%20')
  check('charts: whitespace-only hfrom/hto also count as not passed',
    JSON.stringify(blankHeatH.heatmapWindow) === JSON.stringify(windowH)
    && JSON.stringify(blankHeatH.heatmap) === JSON.stringify(heatmapH),
    JSON.stringify({ window: blankHeatH.heatmapWindow, heatmap: blankHeatH.heatmap }))
  const invalidWithRangeH = await getSnapH(`from=${narrowFromH}&to=${narrowToH}&hfrom=abc&hto=-5`)
  check('charts: invalid hfrom/hto fall back to the from/to window instead of dropping it',
    JSON.stringify(invalidWithRangeH.heatmapWindow) === JSON.stringify(narrowH.heatmapWindow)
    && JSON.stringify(invalidWithRangeH.heatmap) === JSON.stringify(narrowH.heatmap),
    JSON.stringify({ window: invalidWithRangeH.heatmapWindow, expected: narrowH.heatmapWindow }))
  // An inverted hfrom > hto collapses to a zero-width window at hto (empty
  // series, never a negative span) and still leaves the rest of the snapshot
  // unbounded.
  const invertedHeatH = await getSnapH(`hfrom=${heatOnlyToH + 86400e3}&hto=${heatOnlyFromH}`)
  check('charts: an inverted hfrom/hto collapses to a zero-width window at hto (empty series, rest stays full)',
    invertedHeatH.heatmap.length === 0
    && invertedHeatH.heatmapWindow?.from === heatOnlyFromH
    && invertedHeatH.heatmapWindow?.to === heatOnlyFromH
    && invertedHeatH.heatmapWindow?.clamped === false
    && invertedHeatH.kpi.range === null
    && JSON.stringify(invertedHeatH.dimensions) === JSON.stringify(snapH.dimensions),
    JSON.stringify({ window: invertedHeatH.heatmapWindow, heatmap: invertedHeatH.heatmap }))
  // The 366-day cap and its clamped flag apply to the independent window too.
  const longHeatToH = tomorrowH
  const longHeatFromH = longHeatToH - 366 * 86400e3
  const longHeatH = await getSnapH(`hfrom=1&hto=${longHeatToH}`)
  check('charts: an over-long hfrom/hto window is cut to the latest 366 days and flagged clamped',
    longHeatH.heatmapWindow?.clamped === true && longHeatH.heatmapWindow?.to === longHeatToH
    && longHeatH.heatmapWindow.to - longHeatH.heatmapWindow.from === 366 * 86400e3
    && JSON.stringify(longHeatH.heatmap.map((day) => day.d)) === JSON.stringify(keysInH(longHeatFromH, longHeatToH))
    && longHeatH.heatmap.every((day) => day.d !== dayKeyOf(staleH))
    && longHeatH.kpi.range === null,
    JSON.stringify({ window: longHeatH.heatmapWindow, spanDays: (longHeatH.heatmapWindow.to - longHeatH.heatmapWindow.from) / 86400e3, heatmap: longHeatH.heatmap }))
  // Half-open bounds behave like from/to: a lone hfrom runs up to tomorrow 00:00,
  // a lone hto keeps the documented trailing-12-month start, both under the cap.
  const hfromOnlyH = await getSnapH(`hfrom=${heatOnlyFromH}`)
  check('charts: hfrom without hto ends at tomorrow 00:00 and yields the same series as the closed window',
    hfromOnlyH.heatmapWindow?.from === heatOnlyFromH && hfromOnlyH.heatmapWindow?.to === heatOnlyToH
    && hfromOnlyH.heatmapWindow?.clamped === false
    && JSON.stringify(hfromOnlyH.heatmap) === JSON.stringify(heatOnlyH.heatmap),
    JSON.stringify({ window: hfromOnlyH.heatmapWindow, heatmap: hfromOnlyH.heatmap }))
  const htoOnlyH = await getSnapH(`hto=${heatOnlyToH}`)
  check('charts: hto without hfrom keeps a trailing 12-month start (clamped=false) and the full in-window series',
    htoOnlyH.heatmapWindow?.to === heatOnlyToH && htoOnlyH.heatmapWindow?.clamped === false
    && htoOnlyH.heatmapWindow.to - htoOnlyH.heatmapWindow.from <= 366 * 86400e3
    && htoOnlyH.heatmapWindow.from > startOfDayH(staleH)
    && JSON.stringify(htoOnlyH.heatmap) === JSON.stringify(heatmapH),
    JSON.stringify({ window: htoOnlyH.heatmapWindow, heatmap: htoOnlyH.heatmap }))
  // Range over the trailing window: the four in-window lines, whose totals are
  // requests=4, input=400, cacheRead=3600, output=40 -> tokens=4040, hitRate=0.9.
  const windowStartH = new Date(yH, mH - 11, 1).getTime()
  const rangedAllH = await getSnapH(`from=${windowStartH}&to=${Date.now() + 86400000}`)
  check('charts: kpi.range carries tokens and the README hitRate formula (0.9 = 3600/(400+3600))',
    rangedAllH.kpi.range?.tokens === 4040 && rangedAllH.kpi.range?.requests === 4
    && rangedAllH.kpi.range?.input === 400 && rangedAllH.kpi.range?.cacheRead === 3600
    && rangedAllH.kpi.range?.output === 40 && rangedAllH.kpi.range?.cacheWrite === 0
    && Math.abs(rangedAllH.kpi.range?.hitRate - 0.9) < 1e-12,
    JSON.stringify(rangedAllH.kpi.range))
  const dayRowH = snapH.dimensions.day.find((row) => row.key === keyEarlyH)
  check('charts: dimensions.day rows carry tokens (sum of components) beside requests/input/cacheRead/cacheWrite/output',
    dayRowH?.tokens === dayRowH?.input + dayRowH?.output + dayRowH?.cacheRead + dayRowH?.cacheWrite + dayRowH?.reasoning
    && dayRowH?.requests === (keyEarlyH === firstKeyH ? 2 : 1)
    && dayRowH?.cacheRead === (keyEarlyH === firstKeyH ? 2250 : 1800),
    JSON.stringify(dayRowH))
}

// --- round-5 client regression harness (DOM-less) ---------------------------
// client.js registers through window.__ModuleLoader__ and expects browser
// globals, so the browser half is loaded into an isolated vm context with a
// minimal React shim and rendered without a DOM. These checks pin the round-5
// behaviours that previously lived only in an external probe: stacked-bar
// model order/colour, trimmed columns, fallback time-sort parity, uq-sub-row
// cell alignment and uiWorkspace session navigation.
{
  const r5T0 = 1795400000000
  const r5SidCurrent = 'session-11111111-2222-3333-4444-555555555555'
  const r5SidOther = 'session-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const r5Bucket = (input, cacheRead, output) => ({ requests: 1, input, cacheRead, cacheWrite: 0, output, reasoning: 0 })
  const r5Total = (bucket) => bucket.input + bucket.cacheRead + bucket.cacheWrite + bucket.output + bucket.reasoning
  const r5Model = (key, bucket, first, last) => {
    const out = { key, label: key, ...bucket, tokens: r5Total(bucket) }
    if (first !== undefined) { out.firstTime = first; out.lastTime = last }
    return out
  }
  const r5Row = (key, label, models, first, last) => {
    const sum = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }
    for (const model of models) for (const field of Object.keys(sum)) sum[field] += model[field] ?? 0
    const out = { key, label, ...sum, tokens: r5Total(sum), models }
    if (first !== undefined) { out.firstTime = first; out.lastTime = last }
    return out
  }
  /** Snapshot fixture for the client panel; fallbackTimes=true simulates an old
   *  Host that does not stamp range-scoped firstTime/lastTime on its buckets.
   *  heatWindowOverride lets a test present a stale Host `heatmapWindow` (round 7:
   *  old Hosts ignore hfrom/hto, so the announced window is the top-filter one). */
  const r5Fixture = (fallbackTimes = false, heatWindowOverride) => {
    const span = (first, last) => (fallbackTimes ? {} : { firstTime: first, lastTime: last })
    // The heatmap's own default request is「最近三个月」([day-3mo, tomorrow)); a
    // current Host echoes exactly that window, so the panel takes the Host branch
    // and shows no restart hint. Computed per call so a midnight crossing stays sane.
    const heatNow = new Date()
    const heatSod = new Date(heatNow.getFullYear(), heatNow.getMonth(), heatNow.getDate()).getTime()
    const heatTomorrow = new Date(heatNow.getFullYear(), heatNow.getMonth(), heatNow.getDate() + 1).getTime()
    const heatMonthsAgo = (count) => {
      const d = new Date(heatSod)
      const year = d.getFullYear()
      const month = d.getMonth() - count
      const lastDay = new Date(year, month + 1, 0).getDate()
      return new Date(year, month, Math.min(d.getDate(), lastDay)).getTime()
    }
    return {
      generatedAt: r5T0 + 10000,
      timezone: 'Asia/Shanghai',
      dataDir: 'C:/x',
      counts: { lines: 6, sessions: 2, firstTime: r5T0, lastTime: r5T0 + 9000 },
      providers: [],
      kpi: {
        today: { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, tokens: 0 },
        total: { ...r5Bucket(400, 300, 130), requests: 4, tokens: 830 },
        range: null,
      },
      heatmap: [],
      heatmapWindow: heatWindowOverride === undefined
        ? { from: heatMonthsAgo(3), to: heatTomorrow, clamped: false }
        : heatWindowOverride,
      pressure: [],
      dimensions: {
        day: [
          r5Row('2026-11-24', '2026-11-24', [
            r5Model('model-a', r5Bucket(100, 200, 50), fallbackTimes ? undefined : r5T0, r5T0 + 1000),
            r5Model('model-b', r5Bucket(300, 100, 80), fallbackTimes ? undefined : r5T0 + 2000, r5T0 + 3000),
          ], fallbackTimes ? undefined : r5T0, r5T0 + 3000),
          r5Row('2026-11-25', '2026-11-25', [
            r5Model('model-a', r5Bucket(50, 10, 20), fallbackTimes ? undefined : r5T0 + 4000, r5T0 + 4000),
            r5Model('model-c', r5Bucket(200, 0, 40), fallbackTimes ? undefined : r5T0 + 5000, r5T0 + 6000),
          ], fallbackTimes ? undefined : r5T0 + 4000, r5T0 + 6000),
        ],
        month: [],
        model: [],
        provider: [],
        session: [
          r5Row(r5SidCurrent, '当前会话', [
            r5Model('model-a', r5Bucket(100, 200, 50), fallbackTimes ? undefined : r5T0, r5T0 + 5000),
          ], fallbackTimes ? undefined : r5T0, r5T0 + 5000),
          r5Row(r5SidOther, '另一个会话', [
            r5Model('model-b', r5Bucket(300, 100, 80), fallbackTimes ? undefined : r5T0 + 6000, r5T0 + 9000),
          ], fallbackTimes ? undefined : r5T0 + 6000, r5T0 + 9000),
        ],
      },
      recent: [],
      sessionTree: [
        {
          sessionId: r5SidCurrent, title: '当前会话', parentSession: null, depth: 0,
          self: { ...r5Bucket(100, 200, 50), tokens: 350, ...span(r5T0, r5T0 + 5000) },
          total: { ...r5Bucket(400, 300, 130), tokens: 830, ...span(r5T0, r5T0 + 9000) },
          children: [{
            sessionId: r5SidOther, title: '另一个会话', parentSession: r5SidCurrent, depth: 1,
            self: { ...r5Bucket(300, 100, 80), tokens: 480, ...span(r5T0 + 6000, r5T0 + 9000) },
            total: { ...r5Bucket(300, 100, 80), tokens: 480, ...span(r5T0 + 6000, r5T0 + 9000) },
            children: [],
          }],
        },
      ],
      sessions: [
        { id: r5SidCurrent, title: '当前会话', lastActive: r5T0 + 5000, stats: { turns: 1, steps: 2, durationMs: 5000, firstEventAt: r5T0, lastEventAt: r5T0 + 5000 } },
        { id: r5SidOther, title: '另一个会话', lastActive: r5T0 + 9000, stats: { turns: 2, steps: 3, durationMs: 3000, firstEventAt: r5T0 + 6000, lastEventAt: r5T0 + 9000 } },
      ],
      warnings: [],
    }
  }

  // --- static / pure-function assertions against the real client source ------
  const r5MainStart = clientSrc.indexOf('const MAIN_COLUMNS = [')
  const r5MainIds = [...clientSrc.slice(r5MainStart, clientSrc.indexOf(']', r5MainStart)).matchAll(/\{ id: '([A-Za-z]+)'/g)].map((match) => match[1])
  check('client r5: aggregation columns trimmed to label/requests/total/cacheRead/hitRate/output',
    JSON.stringify(r5MainIds) === JSON.stringify(['label', 'requests', 'total', 'cacheRead', 'hitRate', 'output'])
    && !clientSrc.includes('colReasoning') && clientSrc.includes('const TIME_COLUMNS = ['),
    JSON.stringify(r5MainIds))

  /** Extract one `const NAME = (...) => { ... }` declaration by content anchor. */
  const r5ArrowDecl = (marker) => {
    const start = clientSrc.indexOf(marker)
    if (start < 0) return ''
    let depth = 0
    for (let index = clientSrc.indexOf('{', start); index < clientSrc.length; index += 1) {
      if (clientSrc[index] === '{') depth += 1
      else if (clientSrc[index] === '}') {
        depth -= 1
        if (depth === 0) return clientSrc.slice(start, index + 1)
      }
    }
    return ''
  }
  const r5FiniteOr = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  // Round-5 stacked-bar colour mapping: shared model order by total tokens desc.
  {
    const helperSrc = clientSrc.slice(
      clientSrc.indexOf('const orderedModelsOf = (days) => {'),
      clientSrc.indexOf('\n', clientSrc.indexOf('const modelColorsOf = (models) =>')),
    )
    let order
    let colors
    let helperError = ''
    try {
      const helpers = new Function('totalOf', 'catColor',
        helperSrc + '\nreturn { orderedModelsOf, modelColorsOf }')(r5Total, (index) => 'cat-' + index)
      const days = [
        { models: [{ key: 'a', input: 10, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, { key: 'b', input: 30, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }] },
        { models: [{ key: 'b', input: 5, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }, { key: 'c', input: 20, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 }] },
      ]
      order = helpers.orderedModelsOf(days)
      colors = helpers.modelColorsOf(order)
    } catch (error) {
      helperError = String(error?.message ?? error)
    }
    check('client r5: orderedModelsOf/modelColorsOf give a stable total-desc model order with catColor colours',
      helperError === '' && JSON.stringify(order) === JSON.stringify(['b', 'c', 'a'])
      && colors.get('b') === 'cat-0' && colors.get('c') === 'cat-1' && colors.get('a') === 'cat-2',
      helperError !== '' ? helperError : JSON.stringify({ order, colors: [...colors] }))
  }
  // Round-5 fallback time sort: accessor must use spanOfRow (stats) when degraded.
  {
    const spanSrc = r5ArrowDecl('const spanOfRow = (row) => {')
    const accessorSrc = r5ArrowDecl('const sortAccessorOf = (column) => {')
    const statsMap = new Map([
      ['r-early', { firstEventAt: 100, lastEventAt: 400 }],
      ['r-mid', { firstEventAt: 200, lastEventAt: 500 }],
      ['r-late', { firstEventAt: 300, lastEventAt: 600 }],
    ])
    let asc = []
    let desc = []
    let failureDetail = ''
    try {
      const accessorOf = (fallbackTimesFlag) => new Function('fallbackTimes', 'sessionStats', 'finiteOr',
        spanSrc + '\n' + accessorSrc + '\nreturn sortAccessorOf')(fallbackTimesFlag, statsMap, r5FiniteOr)
      const fallbackFirst = accessorOf(true)({ id: 'firstTime' })
      const fallbackLast = accessorOf(true)({ id: 'lastTime' })
      const rangeFirst = accessorOf(false)({ id: 'firstTime', acc: (row) => r5FiniteOr(row.firstTime) ?? -1 })
      const rows = [{ key: 'r-late' }, { key: 'r-early' }, { key: 'r-mid' }]
      asc = [...rows].sort((left, right) => fallbackFirst(left) - fallbackFirst(right)).map((row) => row.key)
      desc = [...rows].sort((left, right) => fallbackFirst(right) - fallbackFirst(left)).map((row) => row.key)
      if (fallbackFirst({ key: 'missing' }) !== -1
        || fallbackLast({ key: 'r-mid' }) !== 500
        || rangeFirst({ key: 'x', firstTime: 42 }) !== 42
        || rangeFirst({ key: 'y' }) !== -1) failureDetail = 'accessor values mismatch'
    } catch (error) {
      failureDetail = String(error?.message ?? error)
    }
    check('client r5: fallback time-sort accessor uses spanOfRow stats (asc/desc reorder, missing → -1)',
      failureDetail === ''
      && JSON.stringify(asc) === JSON.stringify(['r-early', 'r-mid', 'r-late'])
      && JSON.stringify(desc) === JSON.stringify(['r-late', 'r-mid', 'r-early']),
      failureDetail !== '' ? failureDetail : JSON.stringify({ asc, desc }))
  }

  // --- minimal React shim + renderer (no DOM) --------------------------------
  const r5Flatten = (list, out = []) => {
    for (const item of list) {
      if (Array.isArray(item)) r5Flatten(item, out)
      else out.push(item)
    }
    return out
  }
  let r5Dirty = false
  let r5Current = null
  let r5Instances = new Map()
  let r5Pending = []
  const r5Slot = () => {
    const inst = r5Current
    const idx = inst.idx++
    return { inst, idx }
  }
  const r5React = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children: r5Flatten(children) } }
    },
    useState(init) {
      const { inst, idx } = r5Slot()
      if (!(idx in inst.hooks)) inst.hooks[idx] = typeof init === 'function' ? init() : init
      const set = (value) => {
        const next = typeof value === 'function' ? value(inst.hooks[idx]) : value
        if (!Object.is(next, inst.hooks[idx])) { inst.hooks[idx] = next; r5Dirty = true }
      }
      return [inst.hooks[idx], set]
    },
    useMemo(fn) { r5Slot(); return fn() },
    useCallback(fn) { r5Slot(); return fn },
    useRef(init) {
      const { inst, idx } = r5Slot()
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init }
      return inst.hooks[idx]
    },
    useEffect(fn, deps) {
      const { inst, idx } = r5Slot()
      if (!(idx in inst.hooks)) {
        inst.hooks[idx] = Array.isArray(deps) ? deps.slice() : []
        inst.effects.push(fn)
        return
      }
      // 第六轮：只对「全部为原始值」的依赖做浅比较重跑（rangeKey / heatKey 这类字符串
      // 依赖），含函数/对象的依赖仍维持一次性执行，避免闭包身份变化导致自激重跑。
      const prev = inst.hooks[idx]
      if (!Array.isArray(deps) || !Array.isArray(prev)) return
      const simple = deps.every((value) => value === null || value === undefined
        || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      if (!simple) return
      const changed = deps.length !== prev.length || deps.some((value, i) => !Object.is(value, prev[i]))
      if (!changed) return
      inst.hooks[idx] = deps.slice()
      inst.effects.push(fn)
    },
  }
  const r5RenderNode = (node, path) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return { text: String(node) }
    if (Array.isArray(node)) {
      return { children: node.map((child, index) => r5RenderNode(child, path + '.' + index)).filter((child) => child !== null) }
    }
    if (typeof node.type === 'function') return r5RenderComponent(node.type, node.props, path + '/' + (node.type.name || 'anon'))
    return {
      tag: node.type,
      props: node.props,
      children: r5Flatten([node.props.children]).map((child, index) => r5RenderNode(child, path + '/' + index)).filter((child) => child !== null),
    }
  }
  const r5RenderComponent = (Component, props, path) => {
    const key = path + '#' + (Component.name || 'anon')
    let inst = r5Instances.get(key)
    if (inst === undefined) { inst = { hooks: [], idx: 0, effects: [] }; r5Instances.set(key, inst) }
    inst.idx = 0
    const previous = r5Current
    r5Current = inst
    const out = Component(props)
    r5Current = previous
    for (const effect of inst.effects.splice(0)) r5Pending.push(effect)
    return r5RenderNode(out, key)
  }
  const r5Settle = async (Component, props) => {
    for (let round = 0; round < 40; round += 1) {
      r5Dirty = false
      const tree = r5RenderComponent(Component, props, 'root')
      for (const effect of r5Pending.splice(0)) effect()
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (!r5Dirty) return tree
    }
    throw new Error('client render did not settle')
  }

  // --- isolated browser-ish sandbox + module load ----------------------------
  const r5Window = { location: { href: 'http://127.0.0.1:61252/' }, matchMedia: () => ({ matches: false }) }
  const r5StorageData = new Map()
  const r5Storage = {
    getItem: (key) => (r5StorageData.has(key) ? r5StorageData.get(key) : null),
    setItem: (key, value) => { r5StorageData.set(key, value) },
  }
  const r5State = { fixture: r5Fixture(), currentId: r5SidCurrent, opened: [], available: true, urls: [], recentTotal: 0, quotaCards: null, facetTable: undefined }
  const r5Workspace = {
    selection: { getSnapshot: () => ({ sessionId: r5State.currentId }) },
    openSession: (sessionId) => { r5State.opened.push(sessionId) },
  }
  const r5Sandbox = {
    console,
    URL,
    URLSearchParams,
    window: r5Window,
    document: { documentElement: {}, body: {} },
    localStorage: r5Storage,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: async (url) => {
      r5State.urls.push(String(url))
      if (String(url).includes('/quota')) return { ok: true, json: async () => ({ cards: r5State.quotaCards ?? [] }) }
      if (String(url).includes('/config')) return { ok: true, json: async () => ({ config: { providers: {} } }) }
      // 第十三轮：最近明细走 /recent?rlimit=N，桩按 rlimit 生成对应行数并回同一个 total。
      if (String(url).includes('/api/recent')) {        const rlimit = Number(new URL(String(url), 'http://x').searchParams.get('rlimit') ?? '0')
        const total = r5State.recentTotal ?? 0
        const count = Math.min(Number.isSafeInteger(rlimit) && rlimit > 0 ? rlimit : 0, total)
        const rows = Array.from({ length: count }, (_, index) => ({
          time: Date.now() - index * 1000, kind: 'step', provider: 'kimi-coding', model: 'model-a',
          sessionId: 'recent-sid', input: 1, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0,
        }))
        return { ok: true, json: async () => ({ rows, total }) }
      }
      // 第二十七轮：三维筛选——测试可注入 facetTable，按查询参数返回联动后的快照。
      if (String(url).includes('/api/snapshot') && typeof r5State.facetTable === 'function') {
        return { ok: true, json: async () => r5State.facetTable(new URL(String(url), 'http://x').searchParams) }
      }
      return { ok: true, json: async () => r5State.fixture }
    },
  }
  r5Window.document = r5Sandbox.document
  r5Window.localStorage = r5Storage
  let r5Definition = null
  r5Window.__ModuleLoader__ = { load(definition) { r5Definition = definition } }
  vm.createContext(r5Sandbox)
  vm.runInContext(clientSrc, r5Sandbox, { filename: 'client.js' })
  const r5Dictionaries = {}
  let r5Page = null
  let r5PageDefinition = null
  const r5Ctx = {
    effect(fn) { fn() },
    get(name) { return name === 'uiWorkspace' && r5State.available ? r5Workspace : undefined },
    locale: {
      register(ns, dicts) { r5Dictionaries[ns] = dicts },
      bind(ns) {
        return (key, params) => {
          const raw = r5Dictionaries[ns]?.zh?.[key]
          if (raw === undefined) return key
          if (params === undefined) return raw
          return String(raw).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (params[name] !== undefined ? String(params[name]) : match))
        }
      },
    },
    slots: {
      inject(name, fn) { fn() },
      register(definition, Component) {
        if (definition.name === 'main') { r5Page = Component; r5PageDefinition = definition }
        return () => {}
      },
    },
  }
  const r5Module = r5Definition.factory((name) => {
    if (name === 'react') return r5React
    throw new Error('unexpected client dependency: ' + name)
  })
  r5Module.apply(r5Ctx)
  const r5Props = r5PageDefinition.inject()
  const r5Walk = function* (node) {
    if (node === null || node === undefined) return
    yield node
    for (const child of node.children ?? []) yield* r5Walk(child)
  }
  const r5All = (tree) => [...r5Walk(tree)]
  const r5Text = (node) => r5All(node).map((entry) => entry.text ?? '').join('')
  const r5ByTag = (tree, tag) => r5All(tree).filter((entry) => entry.tag === tag)
  const r5Cells = (row) => (row.children ?? []).filter((child) => child.tag === 'td')
  const r5Click = (node) => node.props.onClick({ stopPropagation() {}, preventDefault() {} })
  const r5Rows = (tree) => r5All(tree).filter((node) => node.tag === 'tr' && String(node.props.className ?? '') === 'uq-row')
  const r5Legends = (tree) => r5ByTag(tree, 'button')
    .filter((node) => String(node.props.className ?? '').includes('uq-legend-item'))
    .map((node) => ({
      model: r5Text(node).trim(),
      color: (node.children ?? []).find((child) => child.tag === 'i')?.props.style?.background,
    }))
  const r5Mount = async (fixture) => {
    r5State.fixture = fixture
    r5State.opened.length = 0
    r5Instances = new Map()
    r5Pending = []
    return r5Settle(r5Page, r5Props)
  }
  const r5ClickText = async (tree, text) => {
    r5Click(r5ByTag(tree, 'button').find((node) => r5Text(node).trim() === text || r5Text(node).includes(text)))
    return r5Settle(r5Page, r5Props)
  }
  const r5ClickHeader = async (tree, text) => {
    r5Click(r5ByTag(tree, 'th').find((node) => r5Text(node).includes(text)))
    return r5Settle(r5Page, r5Props)
  }

  // --- rendering assertions --------------------------------------------------
  let r5Tree = await r5Mount(r5Fixture())
  const r5BarLegend = r5Legends(r5Tree)
  check('client r5: bar legend lists models by full-window total desc with palette colours',
    JSON.stringify(r5BarLegend.map((entry) => entry.model)) === JSON.stringify(['model-b', 'model-a', 'model-c'])
    && r5BarLegend.map((entry) => entry.color).join(',') === 'var(--uq-cat-0),var(--uq-cat-1),var(--uq-cat-2)',
    JSON.stringify(r5BarLegend))
  r5Tree = await r5ClickText(r5Tree, '折线图')
  check('client r5: line chart reuses the exact bar model order/colours',
    JSON.stringify(r5Legends(r5Tree)) === JSON.stringify(r5BarLegend), JSON.stringify(r5Legends(r5Tree)))

  // 第十二轮：图例双击 = 只看这一个模型（其余隐藏），再双击恢复全部。
  // 真实双击会先发两次 click 再发 dblclick，这里按同样顺序模拟。
  {
    const legendNodes = (tree) => r5ByTag(tree, 'button')
      .filter((node) => String(node.props.className ?? '').includes('uq-legend-item'))
    const hiddenNames = (tree) => legendNodes(tree)
      .filter((node) => String(node.props.className ?? '').includes('uq-legend-off'))
      .map((node) => r5Text(node).trim())
    const dbl = (node) => node.props.onDoubleClick({ stopPropagation() {}, preventDefault() {} })
    const runChart = async (tab) => {
      let tree = await r5Mount(r5Fixture())
      tree = await r5ClickText(tree, tab)
      const names = legendNodes(tree).map((node) => r5Text(node).trim())
      // 双击第一个模型：两次 click（净效果回到原样）+ dblclick
      const first = legendNodes(tree)[0]
      r5Click(first); r5Click(first); dbl(legendNodes(tree)[0])
      tree = await r5Settle(r5Page, r5Props)
      const soloHidden = hiddenNames(tree)
      // 再双击同一个：恢复全部
      const again = legendNodes(tree)[0]
      r5Click(again); r5Click(again); dbl(legendNodes(tree)[0])
      tree = await r5Settle(r5Page, r5Props)
      return { names, soloHidden, restored: hiddenNames(tree) }
    }
    const barRun = await runChart('柱状图')
    const lineRun = await runChart('折线图')
    const expectedSolo = (run) => JSON.stringify(run.soloHidden) === JSON.stringify(run.names.slice(1))
    check('client t12: double-clicking a chart legend model solos it (bar + line), double-click again restores',
      barRun.names.length === 3 && lineRun.names.length === 3
      && expectedSolo(barRun) && barRun.restored.length === 0
      && expectedSolo(lineRun) && lineRun.restored.length === 0,
      JSON.stringify({ bar: barRun, line: lineRun }))
    // 单击仍是逐个显隐：一次 click 只切换它自己
    let single = await r5Mount(r5Fixture())
    const singleItem = legendNodes(single).find((node) => r5Text(node).trim() === barRun.names[0])
    r5Click(singleItem)
    single = await r5Settle(r5Page, r5Props)
    check('client t12: a single click still toggles only that model (solo untouched by normal clicks)',
      JSON.stringify(hiddenNames(single)) === JSON.stringify([barRun.names[0]]),
      JSON.stringify({ hidden: hiddenNames(single) }))
  }

  // 第十四轮：聚合维度列表分页（每页 10 条），首页 / 尾页快捷键，切维度/换排序回到第 1 页。
  {
    const pageRows = (tree) => r5Rows(tree)
    // 占位行只用来撑高度，不能算进「本页数据行」，也不该有点击行为。
    const fillerRows = (tree) => r5All(tree)
      .filter((node) => node.tag === 'tr' && String(node.props.className ?? '') === 'uq-row-filler')
    // 占位行必须与所在表的列数一致（按模型 6 列、会话树 8 列），否则会挤歪列宽
    const fillerCells = (tree, expected) => fillerRows(tree).every((row) => (row.children ?? []).length === expected)
    const pagerText = (tree) => {
      const node = r5All(tree).find((entry) => String(entry.props?.className ?? '') === 'uq-pager')
      return node === undefined ? '' : r5Text(node)
    }
    const pagerButton = (tree, label) => r5ByTag(tree, 'button')
      .find((node) => r5Text(node).trim() === label)
    const firstButton = (tree) => pagerButton(tree, '首页')
    const prevButton = (tree) => pagerButton(tree, '上一页')
    const nextButton = (tree) => pagerButton(tree, '下一页')
    const lastButton = (tree) => pagerButton(tree, '尾页')

    const many = r5Fixture()
    many.dimensions.model = Array.from({ length: 25 }, (_, index) => ({
      key: 'pg-' + String(index).padStart(2, '0'), label: 'pg-' + index,
      requests: 1, input: 100 - index, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0, models: [],
    }))
    many.sessionTree = Array.from({ length: 25 }, (_, index) => ({
      sessionId: 'tree-' + index,
      title: 'tree-' + index,
      self: { requests: 1, input: 100 - index, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      total: { requests: 1, input: 100 - index, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0 },
      children: [],
    }))

    let tree = await r5Mount(many)
    tree = await r5ClickText(tree, '按模型')
    // 四个按钮统一记成「是否禁用」
    const controlsOf = (view) => ({
      first: firstButton(view).props.disabled === true,
      prev: prevButton(view).props.disabled === true,
      next: nextButton(view).props.disabled === true,
      last: lastButton(view).props.disabled === true,
    })
    const pageOneControls = controlsOf(tree)
    const firstPageRows = pageRows(tree).length
    const firstPageText = pagerText(tree)
    // 尾页：直接跳到最后一页（25 条 → 3 页，末页 5 行）
    r5Click(lastButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const lastPageRows = pageRows(tree).length
    const lastPageText = pagerText(tree)
    const lastPageControls = controlsOf(tree)
    // 末页只有 5 行数据 → 补 5 行占位，整表高度与满页一致（分页条不上下跳）
    const lastPageFillers = fillerRows(tree).length
    const lastPageRowTotal = pageRows(tree).length + lastPageFillers
    const lastPageFillerCells = fillerCells(tree, 6)
    // 首页：从第 3 页一键回到第 1 页
    r5Click(firstButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const backToFirstRows = pageRows(tree).length
    const backToFirstText = pagerText(tree)
    // 满页（10 行）不需要占位行
    const firstPageFillersAfterReturn = fillerRows(tree).length
    // 上一页 / 下一页仍可用
    r5Click(nextButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const secondPageRows = pageRows(tree).length
    const secondPageText = pagerText(tree)
    // 换排序 → 回到第 1 页
    r5Click(r5ByTag(tree, 'th')[1])
    tree = await r5Settle(r5Page, r5Props)
    const afterSortRows = pageRows(tree).length
    const afterSortText = pagerText(tree)

    let treeView = await r5Mount(many)
    treeView = await r5ClickText(treeView, '会话树')
    const treeFirstRows = pageRows(treeView).length
    const treePagerText = pagerText(treeView)
    r5Click(lastButton(treeView))
    treeView = await r5Settle(r5Page, r5Props)
    const treeLastRows = pageRows(treeView).length
    const treeLastText = pagerText(treeView)
    const treeLastFillers = fillerRows(treeView).length
    const treeFillerCells = fillerCells(treeView, 8)

    // 第十六轮①：不足一页（单页）时也要补满一页高度并显示分页条
    const small = r5Fixture()
    small.dimensions.model = Array.from({ length: 3 }, (_, index) => ({
      key: 'sm-' + index, label: 'sm-' + index,
      requests: 1, input: 10, cacheRead: 0, cacheWrite: 0, output: 1, reasoning: 0, models: [],
    }))
    let single = await r5Mount(small)
    single = await r5ClickText(single, '按模型')
    const singleRows = pageRows(single).length
    const singleFillers = fillerRows(single).length
    const singlePagerText = pagerText(single)
    const singleControls = controlsOf(single)

    check('client t14: 10 rows per page, 首页 / 尾页 shortcuts, and short pages padded to a fixed height',
      firstPageRows === 10 && firstPageText.includes('第 1 / 3 页') && firstPageText.includes('共 25 条')
      && (pageOneControls.first && pageOneControls.prev && !pageOneControls.next && !pageOneControls.last)
      && lastPageRows === 5 && lastPageText.includes('第 3 / 3 页')
      && (lastPageControls.next && lastPageControls.last && !lastPageControls.first && !lastPageControls.prev)
      && backToFirstRows === 10 && backToFirstText.includes('第 1 / 3 页')
      && secondPageRows === 10 && secondPageText.includes('第 2 / 3 页')
      && afterSortRows === 10 && afterSortText.includes('第 1 / 3 页')
      // 会话树同样分页（按根会话计页）+ 尾页快捷键
      && treeFirstRows === 10 && treePagerText.includes('第 1 / 3 页')
      // 高度固定：末页 5 行数据 + 5 行占位 = 满页 10 行；满页不补；占位行列数与表头一致
      && lastPageFillers === 5 && lastPageRowTotal === 10 && lastPageFillerCells
      && firstPageFillersAfterReturn === 0
      && treeLastRows === 5 && treeLastText.includes('第 3 / 3 页') && treeLastFillers === 5 && treeFillerCells
      // 单页数据：分页条照常显示（四个按钮全禁用），仍补满一页高度
      && singleRows === 3 && singleFillers === 7 && singlePagerText.includes('第 1 / 1 页')
      && singlePagerText.includes('共 3 条')
      && (singleControls.first && singleControls.prev && singleControls.next && singleControls.last),
      JSON.stringify({
        firstPageRows, firstPageText, lastPageRows, lastPageText,
        lastPageFillers, lastPageRowTotal, lastPageFillerCells, firstPageFillersAfterReturn,
        pageOneControls, lastPageControls,
        backToFirstRows, backToFirstText, secondPageRows, secondPageText,
        afterSortRows, afterSortText, treeFirstRows, treePagerText, treeLastRows, treeLastText, treeLastFillers, treeFillerCells,
        singleRows, singleFillers, singlePagerText, singleControls,
      }))
  }

  // 第十四轮：附属说明挪进悬浮提示 + 表头问号弹出列口径说明。
  {
    const hintButtons = (tree) => r5All(tree)
      .filter((node) => node.tag === 'button' && String(node.props.className ?? '').includes('uq-hint-btn'))
    const hintPopover = (tree) => r5All(tree)
      .find((node) => String(node.props?.className ?? '') === 'uq-col-hint')
    const headerOf = (tree, label) => r5ByTag(tree, 'th')
      .find((node) => r5Text(node).includes(label))

    // ① 问号：只在带说明的列出现；点击弹出说明，且不会改变排序
    let tree = await r5Mount(r5Fixture())
    tree = await r5ClickText(tree, '按天')
    const dayHintCount = hintButtons(tree).length
    const totalHeader = headerOf(tree, '总 Token')
    const sortBefore = totalHeader.props['aria-sort']
    r5Click(hintButtons(tree)[0])
    tree = await r5Settle(r5Page, r5Props)
    const openedText = hintPopover(tree) === undefined ? '' : r5Text(hintPopover(tree))
    const sortAfter = headerOf(tree, '总 Token').props['aria-sort']
    // 点「知道了」收起
    const closeBtn = r5ByTag(tree, 'button').find((node) => r5Text(node).trim() === '知道了')
    r5Click(closeBtn)
    tree = await r5Settle(r5Page, r5Props)
    const closedAfterAck = hintPopover(tree) === undefined

    // ② 按对话：展开子行的「· 35%」不再画在行内，只在 title 里
    tree = await r5ClickText(tree, '按对话')
    r5Click(r5Rows(tree)[0])
    tree = await r5Settle(r5Page, r5Props)
    const subRow = r5All(tree).find((node) => node.tag === 'tr'
      && String(node.props.className ?? '').includes('uq-sub-row'))
    const subTotalCell = r5Cells(subRow)[2]
    const subTotalText = r5Text(subTotalCell)

    // ③ 会话树：「(50%)」与「（含 N 个子对话）」同样只进提示
    tree = await r5ClickText(tree, '会话树')
    r5Click(r5Rows(tree)[0])
    tree = await r5Settle(r5Page, r5Props)
    const treeParent = r5Rows(tree)[0]
    const treeChild = r5Rows(tree)[1]
    const parentTotalCell = r5Cells(treeParent)[2]
    const childSelfCell = r5Cells(treeChild)[1]
    const subtotalLabel = r5All(tree).find((node) => node.tag === 'tr'
      && String(node.props.className ?? '') === 'uq-subtotal')

    check('client t14: inline notes move into tooltips, and column hints open from the header "?"',
      dayHintCount >= 1
      && openedText.length > 0 && sortBefore === sortAfter && closedAfterAck
      // 子行占比：行内只剩 token，占比在 title 里
      && !subTotalText.includes('%') && String(subTotalCell.props.title).includes('%')
      // 树的自身占比 / 子对话数 / 合计含子对话
      && !r5Text(childSelfCell).includes('%') && String(childSelfCell.props.title).includes('%')
      && !r5Text(parentTotalCell).includes('个子对话') && String(parentTotalCell.props.title).includes('个子对话')
      && subtotalLabel !== undefined && !r5Text(subtotalLabel).includes('含等待')
      && String(r5Cells(subtotalLabel)[0].props.title).includes('含等待'),
      JSON.stringify({
        dayHintCount, openedText, sortBefore, sortAfter, closedAfterAck,
        subTotalText, subTotalTitle: subTotalCell.props.title,
        childSelfText: r5Text(childSelfCell), childSelfTitle: childSelfCell.props.title,
        parentTotalText: r5Text(parentTotalCell), parentTotalTitle: parentTotalCell.props.title,
        subtotalText: subtotalLabel === undefined ? '' : r5Text(subtotalLabel),
      }))
  }

  // 第十三轮：最近明细改成「默认 10 条 + 底部再展示 N 条（N 可自定义）」。
  {
    const recentUrls = () => r5State.urls.filter((url) => url.includes('/api/recent'))
    const lastLimit = () => {
      const list = recentUrls()
      if (list.length === 0) return undefined
      return Number(new URL(list[list.length - 1], 'http://x').searchParams.get('rlimit'))
    }
    // 只数数据行（表头那行是 10 个 <th>，排除掉）
    const rowCount = (tree) => r5ByTag(tree, 'tr')
      .filter((row) => (row.children ?? []).length === 10 && (row.children ?? []).every((cell) => cell.tag === 'td')).length
    const moreButton = (tree) => r5ByTag(tree, 'button')
      .find((node) => r5Text(node).includes('再展示'))
    const stepInput = (tree) => r5ByTag(tree, 'input')
      .find((node) => String(node.props.className ?? '').includes('uq-recent-step'))

    r5State.recentTotal = 42
    r5State.urls.length = 0
    let tree = await r5Mount(r5Fixture())
    const firstLimit = lastLimit()
    const firstRows = rowCount(tree)
    // 点两次「再展示」→ rlimit 累加默认步长 10
    r5Click(moreButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const afterOne = lastLimit()
    r5Click(moreButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const afterTwo = lastLimit()
    const afterTwoRows = rowCount(tree)
    // 把步长改成 12 → 下一次点击只加 12
    stepInput(tree).props.onChange({ target: { value: '12' } })
    tree = await r5Settle(r5Page, r5Props)
    stepInput(tree).props.onBlur()
    tree = await r5Settle(r5Page, r5Props)
    r5Click(moreButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const afterCustom = lastLimit()
    // 非法输入回落上一次的有效值，不会把 rlimit 变成 NaN
    stepInput(tree).props.onChange({ target: { value: '-3' } })
    tree = await r5Settle(r5Page, r5Props)
    stepInput(tree).props.onBlur()
    tree = await r5Settle(r5Page, r5Props)
    const stepTextAfterInvalid = stepInput(tree).props.value
    r5Click(moreButton(tree))
    tree = await r5Settle(r5Page, r5Props)
    const afterInvalid = lastLimit()

    check('client t13: "show more" appends the step, the step is editable, and invalid input keeps the last value',
      firstLimit === 10 && firstRows === 10
      && afterOne === 20 && afterTwo === 30 && afterTwoRows === 30
      && afterCustom === 42 && stepTextAfterInvalid === '12' && afterInvalid === 54
      // 到末尾后按钮禁用，不会无谓地再请求
      && moreButton(tree).props.disabled === true,
      JSON.stringify({ firstLimit, firstRows, afterOne, afterTwo, afterTwoRows, afterCustom, stepTextAfterInvalid, afterInvalid }))
    r5State.recentTotal = 0
  }

  // 第十六轮②：会话树支持表头排序（兄弟节点逐层排序，默认合计降序）。
  {
    const labelText = (row) => {
      const inner = r5All(row).find((node) => String(node.props?.className ?? '') === 'uq-row-label-text')
      return inner === undefined ? '' : r5Text(inner)
    }
    const labelsOf = (view) => r5Rows(view).map(labelText)
    const treeColumn = (view, label) => r5ByTag(view, 'th')
      .find((node) => r5Text(node).includes(label))

    const sortFixture = r5Fixture()
    const node = (id, title, total, children) => ({
      sessionId: id,
      title,
      self: { requests: 1, input: total, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      total: { requests: 1, input: total, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
      children: children ?? [],
    })
    // 三个根：名称顺序 b/a/c，合计顺序 a(300) > c(200) > b(100)
    sortFixture.sessionTree = [
      node('r-b', 'zeta', 100),
      node('r-a', 'alpha', 300, [node('c-1', 'child-y', 20), node('c-2', 'child-x', 60)]),
      node('r-c', 'mid', 200),
    ]

    let view = await r5Mount(sortFixture)
    view = await r5ClickText(view, '会话树')
    const defaultOrder = labelsOf(view)
    // 点「名称」→ 第二十六轮起首次点击为**倒序**（Z→A）
    r5Click(treeColumn(view, '名称'))
    view = await r5Settle(r5Page, r5Props)
    const byNameDesc = labelsOf(view)
    // 再点一次 → 切换成正序
    r5Click(treeColumn(view, '名称'))
    view = await r5Settle(r5Page, r5Props)
    const byNameAsc = labelsOf(view)
    // 点「合计」→ 默认降序
    r5Click(treeColumn(view, '合计'))
    view = await r5Settle(r5Page, r5Props)
    const byTotalDesc = labelsOf(view)
    // 展开 alpha（名称排序下降序第一行是 zeta；用合计降序下第一行 alpha 更稳）
    r5Click(r5Rows(view)[0])
    view = await r5Settle(r5Page, r5Props)
    const expandedOrder = labelsOf(view)

    check('client t16: the conversation tree sorts by every column, children included',
      // 默认合计降序：alpha(300) → mid(200) → zeta(100)
      JSON.stringify(defaultOrder) === JSON.stringify(['alpha', 'mid', 'zeta'])
      // 名称：首次点击即倒序（zeta→alpha），再点切换成正序
      && JSON.stringify(byNameDesc) === JSON.stringify(['zeta', 'mid', 'alpha'])
      && JSON.stringify(byNameAsc) === JSON.stringify(['alpha', 'mid', 'zeta'])
      // 合计降序与默认一致
      && JSON.stringify(byTotalDesc) === JSON.stringify(['alpha', 'mid', 'zeta'])
      // 展开首行（alpha）后，子对话同样按合计降序：child-x(60) → child-y(20)
      && JSON.stringify(expandedOrder.slice(0, 3)) === JSON.stringify(['alpha', 'child-x', 'child-y'])
      && treeColumn(view, '合计').props['aria-sort'] === 'descending',
      JSON.stringify({ defaultOrder, byNameAsc, byNameDesc, byTotalDesc, expandedOrder }))
  }

  // 第二十七轮：会话 / 供应商 / 模型三维筛选条 + 联动。
  {
    const baseFixture = r5Fixture()
    /** 桩：按 provider 收窄模型候选（模拟 Host 的联动 facets）。 */
    r5State.facetTable = (params) => {
      const provider = params.get('provider') ?? ''
      const model = params.get('model') ?? ''
      const session = params.get('session') ?? ''
      return {
        ...baseFixture,
        filters: {
          provider, model, session,
          facets: {
            // 每一维忽略自身：provider 选择不影响 provider 列表
            providers: ['alpha-ai', 'beta-ai'],
            models: provider === 'alpha-ai' ? ['a-1'] : provider === 'beta-ai' ? ['b-1'] : ['a-1', 'b-1'],
            sessions: [{ id: 's-1', title: 'first session' }, { id: 's-2', title: 'second session' }],
          },
        },
      }
    }
    const snapUrls = () => r5State.urls.filter((url) => url.includes('/api/snapshot'))
    const lastParams = () => new URL(snapUrls()[snapUrls().length - 1], 'http://x').searchParams
    /** FilterSelect 的函数体（用来断言它没有回退成原生 select）。 */
    const filterSrc = (() => {
      const start = clientSrc.indexOf('function FilterSelect(')
      const end = clientSrc.indexOf('function ModuleShell(')
      return start < 0 || end < start ? '' : clientSrc.slice(start, end)
    })()
    /** 第三十轮：筛选控件改成自绘浮层——按钮 + 展开后的 .uq-filter-option 列表。 */
    const filterButton = (view, label) => r5ByTag(view, 'button')
      .find((node) => String(node.props.className ?? '').includes('uq-filter-select')
        && String(node.props['aria-label'] ?? '') === label)
    const menuOf = (view, label) => r5All(view)
      .find((node) => String(node.props?.className ?? '') === 'uq-filter-menu'
        && String(node.props['aria-label'] ?? '') === label)
    const itemsOf = (view, label) => (menuOf(view, label)?.children ?? [])
    const menuTexts = (view, label) => itemsOf(view, label).map((node) => r5Text(node))
    const menuTitles = (view, label) => itemsOf(view, label).map((node) => String(node.props?.title ?? ''))
    /** 打开某个下拉并读出它的选项（按 aria-label 定位，互不串味；已展开则不重复点击）。 */
    const openMenu = async (view, label) => {
      let current = view
      if (menuOf(current, label) === undefined) {
        r5Click(filterButton(current, label))
        current = await r5Settle(r5Page, r5Props)
      }
      return { view: current, texts: menuTexts(current, label), titles: menuTitles(current, label) }
    }
    /** 在菜单里点某个选项（先打开、再点、再等一次渲染）。 */
    const chooseOption = async (view, label, text) => {
      const opened = await openMenu(view, label)
      const target = itemsOf(opened.view, label).find((node) => r5Text(node) === text)
      if (target === undefined) throw new Error('option not found: ' + text)
      r5Click(target)
      return r5Settle(r5Page, r5Props)
    }

    let view = await r5Mount(baseFixture)
    const providerSelect = filterButton(view, '供应商')
    const modelSelect = filterButton(view, '模型')
    const sessionSelect = filterButton(view, '会话')
    const modelMenu = await openMenu(view, '模型')
    const sessionMenu = await openMenu(modelMenu.view, '会话')
    view = await r5Settle(r5Page, r5Props)
    const initialModels = modelMenu.texts
    const initialSessions = sessionMenu.texts

    // 选供应商 → 发一次带 provider 的快照请求，模型候选随之收窄
    view = await chooseOption(view, '供应商', 'beta-ai')
    const afterProviderParams = lastParams().get('provider')
    const narrowedModels = (await openMenu(view, '模型')).texts
    view = await r5Settle(r5Page, r5Props)
    // 选模型 → 请求带 model；清除筛选把三项一起清掉
    view = await chooseOption(view, '模型', 'b-1')
    const afterModelParams = lastParams().get('model')
    const clearButton = r5ByTag(view, 'button').find((node) => r5Text(node).includes('清除筛选'))
    if (clearButton !== undefined) clearButton.props.onClick({ stopPropagation: () => {} })
    view = await r5Settle(r5Page, r5Props)
    const afterClear = { provider: lastParams().get('provider'), model: lastParams().get('model') }
    const restoredModels = (await openMenu(view, '模型')).texts
    view = await r5Settle(r5Page, r5Props)

    check('client t28: session/provider/model filters are linked and drive the snapshot request',
      // 三个下拉都在，且默认「全部」
      providerSelect !== undefined && modelSelect !== undefined && sessionSelect !== undefined
      && filterButton(view, '供应商').props.title === '全部'
      && JSON.stringify(initialModels) === JSON.stringify(['全部', 'a-1', 'b-1'])
      && initialSessions.length === 3
      // 选供应商后：请求带 provider=beta-ai，模型候选只剩 b-1（联动）
      && afterProviderParams === 'beta-ai'
      && JSON.stringify(narrowedModels) === JSON.stringify(['全部', 'b-1'])
      // 选模型后：请求带 model=b-1
      && afterModelParams === 'b-1'
      // 清除筛选：回到不带筛选的快照请求
      && afterClear.provider === null && afterClear.model === null
      && JSON.stringify(restoredModels) === JSON.stringify(['全部', 'a-1', 'b-1'])
      // 第三十轮：筛选框与浮层**同为 168px**，超长项省略号 + title 全名
      && /\.uq-filter-select \{[^}]*width: 168px/.test(clientSrc)
      && /\.uq-filter-menu \{[^}]*width: 168px/.test(clientSrc)
      && /\.uq-filter-option \{[^}]*text-overflow: ellipsis/.test(clientSrc)
      // 筛选控件本身不再是原生 select（别的模块还有 select，所以要按函数体切出来看）
      && filterSrc.includes("className: 'uq-filter-menu'") && !filterSrc.includes("h('select'")
      // 第三十一轮回归：组件必须用 h(Component) 渲染。直接调用 FilterSelect({...}) 会把它的
      // useState 记进 Page 的 hook 链，而 Page 在 snap 未加载时会提前 return——两轮 hook
      // 数量不同，React 抛错整块面板白屏。
      && clientSrc.includes('h(FilterSelect, {') && !/^\s+FilterSelect\(\{/m.test(clientSrc)
      && JSON.stringify(sessionMenu.titles) === JSON.stringify(['全部', 'first session', 'second session'])
      && filterButton(view, '会话').props.title === '全部',
      JSON.stringify({ initialModels, initialSessions, afterProviderParams, narrowedModels, afterModelParams, afterClear, restoredModels }))
    r5State.facetTable = undefined
  }

  // 第三十三轮：① 热力图 日/周 分段控件的选中态能看出来；② 区间超限说明挪到
  // 「截至日期」输入框右侧。
  {
    const heatFixture = r5Fixture()
    const from = new Date(2026, 0, 1).getTime()
    // 快照宣告的窗口带 clamped=true → 说明「所选区间超限，只画最近 366 天」要出现
    heatFixture.heatmapWindow = { from, to: from + 366 * 86400e3, clamped: true }
    r5StorageData.clear()
    // 自定义区间（只有自定义档会显示两个日期输入）
    r5StorageData.set('dsh-usage-quota:heatRange', JSON.stringify({ preset: 'custom', from: '2024-01-01', to: '2026-12-31' }))
    let view = await r5Mount(heatFixture)
    const classNameOf = (node) => String(node.props?.className ?? '')
    const grainButtons = () => r5All(view).filter((node) => node.tag === 'button'
      && ['日', '周'].includes(r5Text(node).trim()) && classNameOf(node).includes('uq-seg') === false)
      .filter((node) => ['日', '周'].includes(r5Text(node).trim()))
    const onOf = () => r5All(view).filter((node) => classNameOf(node).includes('uq-seg-on')).map((node) => r5Text(node).trim())
    const initialOn = onOf()
    const weekButton = r5All(view).find((node) => node.tag === 'button' && r5Text(node).trim() === '周')
    r5Click(weekButton)
    view = await r5Settle(r5Page, r5Props)
    const afterWeekOn = onOf()

    // ② 说明行在自定义日期行的「截至日期」输入框右侧
    const customRow = r5All(view).find((node) => classNameOf(node) === 'uq-heat-range-custom')
    const customKids = customRow?.children ?? []
    const clampIndex = customKids.findIndex((node) => classNameOf(node).includes('uq-heat-clamped'))
    const toInputIndex = customKids.findIndex((node) => node.tag === 'input' && String(node.props['aria-label'] ?? '') === '结束日期')
    const headHasClamp = r5All(view)
      .filter((node) => classNameOf(node) === 'uq-heat-head')
      .some((node) => r5All(node).some((child) => classNameOf(child).includes('uq-heat-clamped')))

    check('client t33: heat grain toggle shows its selected state, and the clamp note sits next to the end date',
      // ① 选中态：默认「日」选中，点「周」后转移
      JSON.stringify(initialOn) === JSON.stringify(['日'])
      && JSON.stringify(afterWeekOn) === JSON.stringify(['周'])
      // CSS 特异性修复（原 .uq-seg-on 被 .uq-seg > button 覆盖）
      && /\.uq-seg > button\.uq-seg-on \{[^}]*background/.test(clientSrc)
      // ② 说明行在自定义行内、且紧跟在截至日期输入框之后
      && customRow !== undefined && clampIndex >= 0 && toInputIndex >= 0 && clampIndex === toInputIndex + 1
      && r5Text(customKids[clampIndex]).includes('366')
      // 标题行里不再有这条说明
      && headHasClamp === false
      // 传给 HeatRangeBar 的 clampHint 来自 cells.clamped
      && clientSrc.includes('clampHint: cells.clamped ? t(\'heatClampedHint\')'),
      JSON.stringify({ initialOn, afterWeekOn, clampIndex, toInputIndex, headHasClamp }))
    r5StorageData.clear()
  }

  // 第三十二轮：「用量图表」与「聚合维度」合并为「用量明细」，
  // 自上而下 = 聚合列表 → 图表 → 热力图。
  {
    const view = await r5Mount(r5Fixture())
    const all = r5All(view)
    const idxOf = (predicate) => all.findIndex(predicate)
    const classNameOf = (node) => String(node.props?.className ?? '')
    const moduleTitles = all.filter((node) => classNameOf(node) === 'uq-section-title').map((node) => r5Text(node))
    // 三个分区按文档顺序排列
    const dimTabsIndex = idxOf((node) => node.tag === 'div' && classNameOf(node) === 'uq-tabs' && r5Text(node).includes('按对话'))
    const chartTabsIndex = idxOf((node) => node.tag === 'div' && classNameOf(node) === 'uq-tabs' && r5Text(node).includes('柱状图'))
    const heatIndex = idxOf((node) => classNameOf(node) === 'uq-heat-svg')
    const sections = all.filter((node) => classNameOf(node) === 'uq-details-section').length
    const moduleCount = all.filter((node) => classNameOf(node) === 'uq-module').length

    check('client t32: charts and aggregations merged into one 用量明细 module (lists → charts → heatmap)',
      // 只剩 3 个模块；合并后的模块叫「用量明细」，热力图的小标题落在它内部
      moduleCount === 3
      && JSON.stringify(moduleTitles) === JSON.stringify(['用量明细', '用量热力图', '最近请求明细', '供应商配额窗口'])
      && sections === 3
      // 文档顺序：维度切换 < 图表切换 < 热力图
      && dimTabsIndex > 0 && dimTabsIndex < chartTabsIndex && chartTabsIndex < heatIndex
      // 聚合列表与图表同属一个模块（同一个 .uq-details-section 的兄弟位置）
      && clientSrc.includes("details: h('div', null,")
      && !clientSrc.includes('charts: h(ChartsPanel')
      && !clientSrc.includes('dimensions: h('),
      JSON.stringify({ moduleTitles, sections, dimTabsIndex, chartTabsIndex, heatIndex }))
  }

  // 第二十六轮：聚合维度各表的名称列，首次点击就按**倒序**排（不再先给正序）。
  {
    const labelText = (row) => {
      const inner = r5All(row).find((node) => String(node.props?.className ?? '') === 'uq-row-label-text')
      return inner === undefined ? '' : r5Text(inner)
    }
    const labelsOf = (view) => r5Rows(view).map(labelText)
    const dimFixture = r5Fixture()
    // 用量刻意与名称顺序相反：默认（合计降序）是 alpha→charlie，名称倒序是 charlie→alpha，
    // 这样「点名称后变成 charlie 打头」只可能来自排序方向，而不是原本的顺序。
    dimFixture.dimensions.model = [
      { key: 'alpha', label: 'alpha', requests: 1, input: 30, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, models: [] },
      { key: 'bravo', label: 'bravo', requests: 1, input: 20, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, models: [] },
      { key: 'charlie', label: 'charlie', requests: 1, input: 10, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, models: [] },
    ]
    let view = await r5Mount(dimFixture)
    view = await r5ClickText(view, '按模型')
    const beforeClick = labelsOf(view)
    const nameHeader = r5ByTag(view, 'th').find((node) => r5Text(node).includes('名称'))
    r5Click(nameHeader)
    view = await r5Settle(r5Page, r5Props)
    const afterFirstClick = labelsOf(view)
    r5Click(r5ByTag(view, 'th').find((node) => r5Text(node).includes('名称')))
    view = await r5Settle(r5Page, r5Props)
    const afterSecondClick = labelsOf(view)

    check('client t26: the aggregation name column starts descending on the first header click',
      // 默认合计降序：alpha(30) → bravo(20) → charlie(10)
      JSON.stringify(beforeClick) === JSON.stringify(['alpha', 'bravo', 'charlie'])
      // 首次点名称 → 倒序
      && JSON.stringify(afterFirstClick) === JSON.stringify(['charlie', 'bravo', 'alpha'])
      // 再点 → 正序
      && JSON.stringify(afterSecondClick) === JSON.stringify(['alpha', 'bravo', 'charlie'])
      && r5ByTag(view, 'th').find((node) => r5Text(node).includes('名称')).props['aria-sort'] === 'ascending',
      JSON.stringify({ beforeClick, afterFirstClick, afterSecondClick }))
  }

  // 第十九轮：配额窗口里的 token 用 K/M/B 紧凑显示，精确值在悬浮提示里。
  {
    const since = 1795000000000
    r5State.quotaCards = [{
      id: 'kimi-coding', displayName: 'Kimi for Coding',
      official: { status: 'none' },
      windows: [{
        id: '7d', windowKind: 'rolling', limitSource: 'manual',
        limitTokens: 5000000, remainingTokens: 3765433,
        localTokens: 1234567, localRequests: 7, localSince: since,
        localModels: [
          { model: 'model-a', tokens: 1234000, requests: 6, cacheRate: 0.923 },
          { model: 'model-b', tokens: 567, requests: 1 },
        ],
        resetSource: 'none',
      }],
    }]
    const tree = await r5Mount(r5Fixture())
    const texts = r5All(tree).map((node) => r5Text(node)).join('\n')
    const titled = r5All(tree).filter((node) => typeof node.props?.title === 'string')
      .map((node) => node.props.title)
    const hasTitle = (needle) => titled.some((title) => title.includes(needle))
    check('client t19: quota window tokens are K/M/B compact with the exact value on hover',
      // 紧凑显示：1,234,567 → 1.2M；5,000,000 → 5M；3,765,433 → 3.8M
      texts.includes('1.2M') && texts.includes('5M') && texts.includes('3.8M')
      // 不能再出现全量千分位数字
      && !texts.includes('1,234,567') && !texts.includes('3,765,433')
      // 悬浮提示里给出精确数与请求数，且**一个数据一行**（\n 分段）
      && titled.some((title) => title.includes('1,234,567') && title.includes('\n'))
      && hasTitle('1,234,567') && hasTitle('5,000,000') && hasTitle('3,765,433')
      // 起始统计时间带时:分（第二十四轮），不是只有日期
      && titled.some((title) => /自 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 起累计/.test(title))
      // 第二十二轮：按模型明细（用量 / 请求数 / 缓存率）
      && hasTitle('Token 总数：1.2M') && hasTitle('请求总数：7 次') && hasTitle('按模型：')
      && hasTitle('model-a · 1.2M · 6 次请求 · 缓存 92.3%')
      && hasTitle('model-b · 567 · 1 次请求 · 缓存 —'),
      JSON.stringify({ hasCompact: texts.includes('1.2M'), hasExactInText: texts.includes('1,234,567'), titles: titled.filter((title) => title.includes('1,234,567') || title.includes('3,765,433')) }))
    r5State.quotaCards = null
  }

  // 第十七轮：聚合维度的用法提示移到「筛选条件」（维度切换）上方，会话树用对应措辞。
  {
    // 页面上有多处 .uq-tabs（时间筛选也有），这里只认「含按天等维度按钮」的那个。
    const dimTabsOf = (view) => r5All(view).find((node) => node.tag === 'div'
      && String(node.props?.className ?? '').includes('uq-tabs') && r5Text(node).includes('按天'))
    const hintNodeOf = (view) => r5All(view)
      .find((node) => String(node.props?.className ?? '').includes('uq-dim-hint'))
    const positions = (view) => {
      // 找同时包含「提示行」与「维度切换」的父容器，比它们在该容器内的先后
      const hint = hintNodeOf(view)
      const tabs = dimTabsOf(view)
      const box = r5All(view).find((node) => (node.children ?? []).includes(hint) && (node.children ?? []).includes(tabs))
      const kids = box === undefined ? [] : box.children
      return { hint: kids.indexOf(hint), tabs: kids.indexOf(tabs) }
    }
    const hintText = (view) => {
      const node = hintNodeOf(view)
      return node === undefined ? '' : r5Text(node)
    }

    let view = await r5Mount(r5Fixture())
    const dayPosition = positions(view)
    const dayText = hintText(view)
    view = await r5ClickText(view, '会话树')
    const treePosition = positions(view)
    const treeText = hintText(view)

    check('client t17: the aggregation usage hint sits above the filter row and follows the active tab',
      // 在同一个容器里，提示行排在维度切换之前
      dayPosition.hint >= 0 && dayPosition.hint === dayPosition.tabs - 1
      && treePosition.hint === treePosition.tabs - 1
      && dayText.includes('模型明细') && dayText.includes('表头排序')
      // 会话树展开的是子对话，不是模型明细
      && treeText.includes('子对话') && !treeText.includes('模型明细'),
      JSON.stringify({ dayPosition, treePosition, dayText, treeText }))
  }

  // 第十八轮：展开箭头换成内联 SVG 折角（原 ▾/▸ 文本字形）。
  {
    // 只统计表格行里的折角；模块标题栏的折叠按钮也用同一套折角（第二十五轮），
    // 两者分开断言，避免互相污染计数。
    const chevronsIn = (node) => r5All(node)
      .filter((child) => child.tag === 'svg' && String(child.props?.className ?? '').includes('uq-chevron'))
    const chevrons = (view) => r5ByTag(view, 'tr').flatMap((row) => chevronsIn(row))
    const openChevrons = (view) => chevrons(view)
      .filter((node) => String(node.props.className).includes('uq-chevron-open'))
    // 模块标题栏：每个 .uq-collapse-btn 里都是一个同款折角，收起时没有 -open
    const moduleCarets = (view) => r5All(view)
      .filter((node) => String(node.props?.className ?? '') === 'uq-collapse-btn')
      .map((button) => ({ expanded: String(button.props['aria-expanded']), icon: chevronsIn(button) }))
    const dots = (view) => r5All(view)
      .filter((node) => String(node.props?.className ?? '') === 'uq-expand-dot')
    const fillerRowsOf = (view) => r5All(view)
      .filter((node) => node.tag === 'tr' && String(node.props?.className ?? '') === 'uq-row-filler')

    let view = await r5Mount(r5Fixture())
    view = await r5ClickText(view, '按对话')
    const closedCount = chevrons(view).length
    const closedOpenCount = openChevrons(view).length
    // 展开首行：该行箭头旋转 90°
    r5Click(r5Rows(view)[0])
    view = await r5Settle(r5Page, r5Props)
    const afterExpandOpen = openChevrons(view).length
    // 模型子行用圆点占位（叶子节点）
    const dotCount = dots(view).length
    // 占位行不能画箭头，否则空行里会冒出一排折角
    const fillerHasChevron = fillerRowsOf(view)
      .some((row) => r5All(row).some((node) => node.tag === 'svg'))

    check('client t18: expand arrows are inline SVG chevrons that rotate open, leaves use a dot',
      closedCount > 0 && closedOpenCount === 0
      && afterExpandOpen === 1
      // 子行（叶子）只有圆点、没有折角
      && dotCount > 0
      && fillerHasChevron === false
      // 所有箭头对读屏隐藏（行的 aria-expanded 才是语义来源）
      && r5All(view).filter((node) => String(node.props?.className ?? '').startsWith('uq-expand'))
        .every((node) => node.props['aria-hidden'] === true),
      JSON.stringify({ closedCount, closedOpenCount, afterExpandOpen, dotCount, fillerHasChevron }))
  }

  // 第二十五轮：模块标题栏的展开/收起箭头与表格行用同一套 SVG 折角。
  {
    const chevronsIn = (node) => r5All(node)
      .filter((child) => child.tag === 'svg' && String(child.props?.className ?? '').includes('uq-chevron'))
    const caretButtons = (view) => r5All(view)
      .filter((node) => String(node.props?.className ?? '') === 'uq-collapse-btn')
    const stateOf = (view) => caretButtons(view).map((button) => ({
      expanded: button.props['aria-expanded'] === true,
      icons: chevronsIn(button),
    }))

    let view = await r5Mount(r5Fixture())
    const initial = stateOf(view)
    // 点第一个模块的折叠按钮 → 收起，折角不再旋转
    const moduleTitle = r5Text(r5All(view).find((node) => String(node.props?.className ?? '') === 'uq-section-title'))
    r5Click(caretButtons(view)[0])
    view = await r5Settle(r5Page, r5Props)
    const afterCollapse = stateOf(view)

    check('client t25: module header carets reuse the same SVG chevron (rotates when expanded)',
      initial.length > 0
      // 每个模块标题都有且仅有一个折角（不再是 ▾/▸ 文本字形）
      && initial.every((entry) => entry.icons.length === 1)
      // 展开态带 uq-chevron-open，收起态没有
      && initial.every((entry) => entry.expanded === entry.icons[0].props.className.includes('uq-chevron-open'))
      && afterCollapse.some((entry) => entry.expanded === false && !entry.icons[0].props.className.includes('uq-chevron-open'))
      // 仍是同一套图形与类名
      && initial[0].icons[0].props.viewBox === '0 0 24 24'
      && r5All(view).filter((node) => String(node.props?.className ?? '').startsWith('uq-expand'))
        .every((node) => node.props['aria-hidden'] === true)
      // 旧的字形字符已彻底移除
      && !clientSrc.includes("collapsed ? '▸' : '▾'"),
      JSON.stringify({ moduleTitle, before: initial.length, after: afterCollapse.slice(0, 2) }))
    // 收起的模块状态会写进 localStorage：这里恢复展开并清空存储，
    // 否则后面的用例拿到的首模块（现在就是「用量明细」）是收起状态。
    r5Click(caretButtons(view)[0])
    await r5Settle(r5Page, r5Props)
    r5StorageData.clear()
  }

  // 第十五轮：官方数据悬浮显示对应接口地址。
  {
    const kimiUrl = 'https://api.kimi.com/coding/v1/usages'
    r5State.quotaCards = [{
      id: 'kimi-coding', displayName: 'Kimi for Coding',
      official: { status: 'ok', stale: false, url: kimiUrl },
      windows: [
        // 官方口径窗口：带 apiUrl
        {
          id: '5h', windowKind: 'api', ratio: 0.1, limitSource: 'official-api',
          resetAt: 1795400000000, resetSource: 'official-api', localTokens: 0, localRequests: 0, apiUrl: kimiUrl,
        },
        // 本机推算窗口：没有 apiUrl，不应出现接口地址提示
        { id: '7d', windowKind: 'rolling', limitSource: 'unknown', resetSource: 'none', localTokens: 5, localRequests: 1 },
      ],
    }]
    const tree = await r5Mount(r5Fixture())
    const tags = r5All(tree).filter((node) => String(node.props?.className ?? '').includes('uq-tag'))
    const titleOf = (node) => String(node.props?.title ?? '')
    const withUrl = tags.filter((node) => titleOf(node).includes(kimiUrl))
    // 官方窗口的三个落点：卡片来源标、窗口状态标、上限标记（+ 重置时刻那行）
    const hasLabel = withUrl.some((node) => titleOf(node).includes('官方 API'))
    const plainWindowTags = tags.filter((node) => titleOf(node) === '')
    check('client t15: official quota windows expose the upstream API URL on hover',
      withUrl.length >= 3 && hasLabel && plainWindowTags.length > 0
      // 隐藏的接口地址不能出现在非官方窗口上
      && !tags.some((node) => titleOf(node).includes(kimiUrl) && titleOf(node).includes('本机')),
      JSON.stringify({ totalTags: tags.length, withUrl: withUrl.map(titleOf), plain: plainWindowTags.length }))
    r5State.quotaCards = null
  }

  // Session dimension: 8 columns incl. the two time columns; expanding a row
  // emits real <tr class="uq-sub-row"> rows with one <td> per header column.
  r5Tree = await r5Mount(r5Fixture())
  r5Tree = await r5ClickText(r5Tree, '按对话')
  const r5SessionTable = r5All(r5Tree).find((node) => node.tag === 'table' && r5Text(node).includes('开始时间'))
  const r5SessionCols = r5All(r5SessionTable).filter((node) => node.tag === 'th').length
  r5Click(r5Rows(r5Tree)[0])
  r5Tree = await r5Settle(r5Page, r5Props)
  const r5SessionSubRows = r5All(r5Tree).filter((node) => node.tag === 'tr' && String(node.props.className ?? '').includes('uq-sub-row'))
  const r5SessionAligned = r5SessionSubRows.length === 1 && r5Cells(r5SessionSubRows[0]).length === r5SessionCols && r5SessionCols === 8
  let r5DayCols = 0
  let r5DayAligned = false
  r5Tree = await r5ClickText(r5Tree, '按天')
  const r5DayTable = r5All(r5Tree).find((node) => node.tag === 'table' && r5Text(node).includes('请求数'))
  r5DayCols = r5All(r5DayTable).filter((node) => node.tag === 'th').length
  r5Click(r5Rows(r5Tree)[0])
  r5Tree = await r5Settle(r5Page, r5Props)
  const r5DaySubRows = r5All(r5Tree).filter((node) => node.tag === 'tr' && String(node.props.className ?? '').includes('uq-sub-row'))
  r5DayAligned = r5DaySubRows.length === 2 && r5DaySubRows.every((row) => r5Cells(row).length === r5DayCols) && r5DayCols === 6
  check('client r5: uq-sub-row has one cell per header column (session 8/8, day 6/6)',
    r5SessionAligned && r5DayAligned, JSON.stringify({ sessionCols: r5SessionCols, sessionSubRows: r5SessionSubRows.length, dayCols: r5DayCols, daySubRows: r5DaySubRows.length }))

  // Old-Host fixture: degraded columns show stats times and really re-sort.
  let r5Fallback = await r5Mount(r5Fixture(true))
  r5Fallback = await r5ClickText(r5Fallback, '按对话')
  check('client r5: old-Host fixture marks the degraded time columns with † and the note',
    r5Text(r5Fallback).includes('开始时间 †') && r5Text(r5Fallback).includes('当前 Host 未提供区间时间'))
  r5Fallback = await r5ClickHeader(r5Fallback, '开始时间')
  const r5DescOrder = r5Rows(r5Fallback).map((row) => r5Text(r5Cells(row)[0]))
  r5Fallback = await r5ClickHeader(r5Fallback, '开始时间')
  const r5AscOrder = r5Rows(r5Fallback).map((row) => r5Text(r5Cells(row)[0]))
  check('client r5: old-Host time-header sorting really reorders rows by stats span',
    r5DescOrder[0].includes('另一个会话') && r5AscOrder[0].includes('当前会话'),
    JSON.stringify({ desc: r5DescOrder, asc: r5AscOrder }))

  // uiWorkspace navigation: click opens the target through the client service
  // (no URL / full-page navigation), and a missing service disables controls.
  r5Tree = await r5Mount(r5Fixture())
  r5Tree = await r5ClickText(r5Tree, '按对话')
  let r5OpenButtons = r5ByTag(r5Tree, 'button').filter((node) => r5Text(node).trim() === '跳转')
  const r5HrefBefore = r5Window.location.href
  const r5TargetButton = r5OpenButtons.find((node) => node.props['aria-disabled'] !== 'true')
  r5Click(r5TargetButton)
  check('client r5: open control calls uiWorkspace.openSession(target) without URL navigation',
    r5OpenButtons.length === 2 && r5OpenButtons.filter((node) => node.props['aria-disabled'] === 'true').length === 1
    && r5State.opened.length === 1 && r5State.opened[0] === r5SidOther
    && r5Window.location.href === r5HrefBefore,
    JSON.stringify({ opened: r5State.opened, href: r5Window.location.href }))
  r5State.available = false
  r5Tree = await r5Mount(r5Fixture())
  r5Tree = await r5ClickText(r5Tree, '按对话')
  r5OpenButtons = r5ByTag(r5Tree, 'button').filter((node) => r5Text(node).trim() === '跳转')
  r5State.opened.length = 0
  r5Click(r5OpenButtons[0])
  check('client r5: missing uiWorkspace keeps controls disabled with a hint and never navigates',
    r5OpenButtons.length === 2
    && r5OpenButtons.every((node) => node.props['aria-disabled'] === 'true' && String(node.props.title).includes('当前环境不支持会话跳转'))
    && r5State.opened.length === 0 && r5Window.location.href === r5HrefBefore,
    JSON.stringify({ titles: r5OpenButtons.map((node) => node.props.title), opened: r5State.opened }))
  r5State.available = true
  // Conversation-tree rows use the same uiWorkspace control: expand the root
  // node, then open the child session through the service.
  r5Tree = await r5Mount(r5Fixture())
  r5Tree = await r5ClickText(r5Tree, '会话树')
  r5Click(r5Rows(r5Tree)[0])
  r5Tree = await r5Settle(r5Page, r5Props)
  const r5TreeOpenButtons = r5ByTag(r5Tree, 'button').filter((node) => r5Text(node).trim() === '跳转')
  const r5TreeTarget = r5TreeOpenButtons.find((node) => node.props['aria-disabled'] !== 'true')
  r5State.opened.length = 0
  r5Click(r5TreeTarget)
  check('client r5: conversation-tree row open control also navigates through uiWorkspace',
    r5TreeOpenButtons.length === 2 && r5State.opened.length === 1 && r5State.opened[0] === r5SidOther
    && r5Window.location.href === r5HrefBefore,
    JSON.stringify({ buttons: r5TreeOpenButtons.length, opened: r5State.opened }))

  // =========================================================================
  // 第六轮（t2）：①子行去父名 ②结构化多行浮层 ③热力图独立范围 ④单一色相
  // =========================================================================
  const r6DictBody = (name) => {
    const start = clientSrc.indexOf(`const ${name} = {`)
    return start < 0 ? '' : clientSrc.slice(start, clientSrc.indexOf('\n    }', start))
  }
  // =========================================================================
  // 第十二轮：名称列「展开箭头 / 名称 / 跳转按钮」垂直对齐
  // =========================================================================
  {
    // 三处名称单元格都必须走同一条 flex 行（箭头 + 文字 + 按钮），并统一垂直居中。
    const labelRows = (tree) => r5All(tree).filter((node) => node.tag === 'td'
      && String(node.props.className ?? '').includes('uq-row-label'))
    const innerOf = (row) => (row.children ?? []).find((child) => child.tag === 'span'
      && String(child.props.className ?? '') === 'uq-row-label-inner')
    const leadOf = (row) => (innerOf(row)?.children ?? []).find((child) => child.tag === 'span'
      && String(child.props.className ?? '') === 'uq-row-label-lead')
    const shapeOk = (row) => {
      const inner = innerOf(row)
      const lead = leadOf(row)
      if (inner === undefined || lead === undefined) return false
      const kids = lead.children ?? []
      // 名称列分两组：left = 箭头 + 名称，right = 跳转按钮（固定在右侧，不受名字长短影响）
      return String(kids[0]?.props?.className ?? '').startsWith('uq-expand')
        && String(kids[1]?.props?.className ?? '') === 'uq-row-label-text'
        && (inner.children ?? []).slice(1)
          .every((child) => String(child.props?.className ?? '').includes('uq-open-btn'))
    }
    let tree = await r5Mount(r5Fixture())
    tree = await r5ClickText(tree, '按对话')
    const r12SessionRows = labelRows(tree).filter((row) => innerOf(row) !== undefined)
    const r12SessionWithButton = r12SessionRows.filter((row) => (innerOf(row).children ?? []).some((child) => String(child.props?.className ?? '').includes('uq-open-btn')))
    tree = await r5ClickText(tree, '会话树')
    const r12TreeRows = labelRows(tree).filter((row) => innerOf(row) !== undefined)
    const r12TreeWithButton = r12TreeRows.filter((row) => (innerOf(row).children ?? []).some((child) => String(child.props?.className ?? '').includes('uq-open-btn')))
    check('client t12: name cells use one centred flex row (arrow + label + jump button) in both tables',
      r12SessionRows.length > 0 && r12SessionWithButton.length > 0
      && r12SessionRows.every(shapeOk)
      && r12TreeRows.length > 0 && r12TreeWithButton.length > 0 && r12TreeRows.every(shapeOk)
      // 旧写法把三个行内盒各自 vertical-align，正是「文字偏下 / 按钮不齐」的根因
      && !/\.uq-row-label-text \{[^}]*vertical-align: bottom/.test(clientSrc)
      && /\.uq-row-label-inner \{[^}]*display: flex; align-items: center/.test(clientSrc)
      // 名称文字必须 flex-grow 占满固定宽度，否则名字长短会把「跳转」按钮顶到不同位置
      && /\.uq-row-label-lead \{[^}]*flex: 1 1 auto/.test(clientSrc)
      && /\.uq-open-btn \{[^}]*flex: 0 0 auto/.test(clientSrc)
      // 行高被 24px 按钮撑高后，其它列若仍按 baseline 对齐就会贴着行顶
      && /\.uq-table td \{[^}]*vertical-align: middle/.test(clientSrc),
      JSON.stringify({
        sessionRows: r12SessionRows.length, sessionWithButton: r12SessionWithButton.length,
        treeRows: r12TreeRows.length, treeWithButton: r12TreeWithButton.length,
      }))
  }

  check('client r6: conversation-tree child rows drop the parent-name suffix (i18n key removed on both sides)',
    !clientSrc.includes('treeChildOf') && !clientSrc.includes('parentTitle')
    && !r6DictBody('zh').includes('treeChildOf') && !r6DictBody('en').includes('treeChildOf')
    && clientSrc.includes("h('td', { className: 'uq-row-label', title },")
    && clientSrc.includes("style: { paddingLeft: depth * 16 + 'px' }"),
    JSON.stringify({ zh: r6DictBody('zh').includes('treeChildOf'), en: r6DictBody('en').includes('treeChildOf') }))

  // ② 统一浮层：一个 .uq-tip（标题 + 两列指标行），四个图表（柱/折线/饼/热力）共用；
  //    走势图已在第七轮移除，原生单行 <title> 全部退场，svg 保留 role=img + aria-label。
  const r6TipHosts = (clientSrc.match(/tipHost\(tipCtl,/g) ?? []).length
  check('client r6: the four charts share one structured multi-line tooltip overlay (single-line <title> gone)',
    clientSrc.includes("className: 'uq-tip'")
    && clientSrc.includes("className: 'uq-tip-title'")
    && clientSrc.includes("className: 'uq-tip-row'")
    && /\.uq-tip \{[^}]*pointer-events: none/.test(clientSrc)
    // 第二十轮：整张浮层共用一张 grid（行用 display:contents 让两个 span 参与同一列宽），
    // 否则每行各成一张 grid，数值左边缘参差不齐。
    && /\.uq-tip \{[^}]*display: grid; grid-template-columns: minmax\(0, max-content\) auto/.test(clientSrc)
    && /\.uq-tip-row \{ display: contents/.test(clientSrc)
    // 第二十一轮：浮层只画换算值，精确值不再以行内小字出现
    && !clientSrc.includes('uq-tip-exact')
    && /\.uq-page\[data-uq-theme='dark'\] \.uq-tip \{[^}]*background/.test(clientSrc)
    && r6TipHosts === 4
    && !clientSrc.includes("h('title'")
    && clientSrc.includes("role: 'img', 'aria-label': label"),
    JSON.stringify({ tipHosts: r6TipHosts }))

  // ② 浮层定位：默认指针右下、贴边翻转、最后夹进容器（纯函数，无 DOM 驱动）
  {
    const placementSrc = r5ArrowDecl('const tipPlacementOf = (pointer, box, size) => {')
    const box = { width: 400, height: 300 }
    const smallBox = { width: 300, height: 120 }
    const cases = [
      { pointer: { x: 10, y: 10 }, box, size: { width: 200, height: 80 } },
      { pointer: { x: 390, y: 290 }, box, size: { width: 200, height: 80 } },
      { pointer: { x: 200, y: 150 }, box, size: { width: 900, height: 700 } },
      { pointer: { x: Number.NaN, y: undefined }, box, size: {} },
      // 与 useChartTip 的估高一致：靠右下悬停时翻转并整体收进小容器。
      { pointer: { x: 295, y: 115 }, box: smallBox, size: { width: 260, height: 85 } },
    ]
    let placed = []
    let placementError = ''
    try {
      const place = new Function('finiteOr', 'TIP_EDGE', 'TIP_WIDTH', 'TIP_MIN_CLAMP_HEIGHT',
        placementSrc + '\nreturn tipPlacementOf')(r5FiniteOr, 8, 260, 72)
      placed = cases.map((entry) => place(entry.pointer, entry.box, entry.size))
    } catch (error) {
      placementError = String(error?.message ?? error)
    }
    const fits = placed.length === cases.length && cases.every((entry, index) => {
      const tipW = Math.min(entry.size.width ?? 260, Math.max(0, entry.box.width - 16))
      const tipH = Math.min(entry.size.height ?? 0, Math.max(0, entry.box.height - 16))
      const at = placed[index]
      return Number.isFinite(at.left) && Number.isFinite(at.top)
        && at.left >= 8 && at.top >= 8
        && at.left + tipW <= entry.box.width - 8 + 1e-6
        && at.top + tipH <= entry.box.height - 8 + 1e-6
    })
    check('client r6: tooltip follows the pointer and clamps inside the chart container',
      placementError === '' && fits
      // show() 必须真的把「估宽/估高」交给定位函数，否则真实浏览器里仍会越界。
      && /const size = tipSizeOf\(rows\)/.test(clientSrc)
      && placed[0].left === 24 && placed[0].top === 24
      && placed[1].left === 176 && placed[1].top === 196
      && placed[2].left === 8 && placed[2].top === 8
      && placed[4].left === 21 && placed[4].top === 16,
      placementError !== '' ? placementError : JSON.stringify(placed))
  }

  // ⑤ 打磨轮：浮层极高时按容器夹取高度（10+ 模型的多行提示也不越界）
  {
    const placementSrc = r5ArrowDecl('const tipPlacementOf = (pointer, box, size) => {')
    const sizeSrc = r5ArrowDecl('const tipSizeOf = (rows) => {')
    let tall = {}
    let tallError = ''
    try {
      const place = new Function('finiteOr', 'TIP_EDGE', 'TIP_WIDTH', 'TIP_MIN_CLAMP_HEIGHT',
        placementSrc + '\nreturn tipPlacementOf')(r5FiniteOr, 8, 260, 72)
      const sizeOf = new Function('finiteOr', 'TIP_WIDTH', 'TIP_TITLE_HEIGHT', 'TIP_ROW_HEIGHT',
        sizeSrc + '\nreturn tipSizeOf')(r5FiniteOr, 260, 34, 17)
      const rowsOf = (n) => Array.from({ length: n }, () => ({ label: 'x', value: '1' }))
      const box = { width: 520, height: 220 }
      tall = {
        size13: sizeOf(rowsOf(13)),
        size0: sizeOf([]),
        // 带精确值的行占两行：否则估高偏小，maxHeight 会把末尾内容裁掉
        at: place({ x: 500, y: 210 }, box, sizeOf(rowsOf(13))),
        box,
      }
    } catch (error) {
      tallError = String(error?.message ?? error)
    }
    check('client r6+: tall tooltip (10+ model rows) is clamped to the container height',
      tallError === ''
      // 13 行（1 标题 + 12 模型）估高 34 + 17*13 = 255，超过 220 高的容器可用高度
      && tall.size13.height === 34 + 17 * 13 && tall.size13.width === 260 && tall.size0.height === 34
      && tall.at.maxHeight === 220 - 16
      && tall.at.top === 8 && tall.at.top + tall.at.maxHeight === 220 - 8
      && tall.at.left === 226 && tall.at.left + 260 <= 520 - 8
      // 浮层自身按 max-height 截断（CSS overflow:hidden + border-box，总高含内边距）
      && /\.uq-tip \{[^}]*overflow: hidden/.test(clientSrc)
      && /\.uq-tip \{[^}]*box-sizing: border-box/.test(clientSrc)
      && clientSrc.includes('maxHeight: tip.maxHeight'),
      tallError !== '' ? tallError : JSON.stringify(tall))
  }

  // ⑩ 周视图热力图：容器只有一行格子（约 48px 高），浮层必须溢出而不是被截断
  {
    const placementSrc = r5ArrowDecl('const tipPlacementOf = (pointer, box, size) => {')
    const sizeSrc = r5ArrowDecl('const tipSizeOf = (rows) => {')
    let short = {}
    let shortError = ''
    try {
      const place = new Function('finiteOr', 'TIP_EDGE', 'TIP_WIDTH', 'TIP_MIN_CLAMP_HEIGHT',
        placementSrc + '\nreturn tipPlacementOf')(r5FiniteOr, 8, 260, 72)
      const sizeOf = new Function('finiteOr', 'TIP_WIDTH', 'TIP_TITLE_HEIGHT', 'TIP_ROW_HEIGHT',
        sizeSrc + '\nreturn tipSizeOf')(r5FiniteOr, 260, 34, 17)
      const rowsOf = (n) => Array.from({ length: n }, () => ({ label: 'x', value: '1' }))
      // 单行周视图宿主：宽 830、高 48（HEAT_TOP 20 + pitch 24 + 4）
      const box = { width: 830, height: 48 }
      short = {
        at: place({ x: 400, y: 24 }, box, sizeOf(rowsOf(4))),
        size: sizeOf(rowsOf(4)),
        edge: place({ x: 820, y: 24 }, box, sizeOf(4)),
      }
    } catch (error) {
      shortError = String(error?.message ?? error)
    }
    check('client heat-week: a single-row host lets the tooltip overflow instead of truncating it',
      shortError === ''
      // 4 行估高 102 > 48，旧规则会夹成 32px 把内容截成两行；现在不设 maxHeight。
      && short.size.height === 34 + 17 * 4
      && short.at.maxHeight === undefined
      && short.at.top === 24 + 14
      // 横向仍然夹进容器（靠右悬停不越界）。
      && short.edge.left + 260 <= 830 - 8 + 1e-6
      && clientSrc.includes('TIP_MIN_CLAMP_HEIGHT'),
      shortError !== '' ? shortError : JSON.stringify(short))
  }

  // ④ 单一色相：4 档同色相（HSL 212°）、明主题由浅到深/暗主题由暗到亮各自单调
  {
    const hueOf = (hex) => {
      const r = parseInt(hex.slice(1, 3), 16) / 255
      const g = parseInt(hex.slice(3, 5), 16) / 255
      const b = parseInt(hex.slice(5, 7), 16) / 255
      const max = Math.max(r, g, b)
      const min = Math.min(r, g, b)
      const delta = max - min
      if (delta === 0) return 0
      let hue
      if (max === r) hue = ((g - b) / delta) % 6
      else if (max === g) hue = (b - r) / delta + 2
      else hue = (r - g) / delta + 4
      hue *= 60
      return hue < 0 ? hue + 360 : hue
    }
    const lumOf = (hex) => {
      const channel = (value) => {
        const scaled = value / 255
        return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4)
      }
      return 0.2126 * channel(parseInt(hex.slice(1, 3), 16))
        + 0.7152 * channel(parseInt(hex.slice(3, 5), 16))
        + 0.0722 * channel(parseInt(hex.slice(5, 7), 16))
    }
    // 源码里两处色阶声明：前 10 条属亮主题 .uq-page，后 10 条属暗主题规则。
    const declared = [...clientSrc.matchAll(/--uq-heat-(\d{1,2}): (#[0-9a-f]{6})/g)]
      .map((match) => ({ level: Number(match[1]), hex: match[2], at: match.index }))
    const selectorOf = (entry) => {
      const brace = clientSrc.lastIndexOf('{', entry.at)
      return clientSrc.slice(Math.max(0, brace - 70), brace + 1)
    }
    const rampOf = (entries) => [...entries].sort((left, right) => left.level - right.level).map((entry) => entry.hex)
    const lightHexes = rampOf(declared.slice(0, 10))
    const darkHexes = rampOf(declared.slice(10, 20))
    const selectorsOk = declared.length === 20
      && declared.slice(0, 10).every((entry) => selectorOf(entry).includes('.uq-page {'))
      && declared.slice(10, 20).every((entry) => selectorOf(entry).includes("[data-uq-theme='dark']"))
    const hues = [...lightHexes, ...darkHexes].map(hueOf)
    const hueSpread = Math.max(...hues) - Math.min(...hues)
    const lightLum = lightHexes.map(lumOf)
    const darkLum = darkHexes.map(lumOf)
    const lightMono = lightLum.every((value, index) => index === 0 || value < lightLum[index - 1])
    const darkMono = darkLum.every((value, index) => index === 0 || value > darkLum[index - 1])
    check('client r11: heatmap scale is one hue in TEN light→dark steps (light desc, dark asc luminance)',
      declared.length === 20 && selectorsOk
      && lightHexes.length === 10 && darkHexes.length === 10 && hueSpread <= 2 && lightMono && darkMono
      && clientSrc.includes("fill: day.level > 0 ? `var(--uq-heat-${day.level})` : 'transparent'")
      && clientSrc.includes('background: `var(--uq-heat-${level})`')
      && clientSrc.includes('const HEAT_LEVELS = 10'),
      JSON.stringify({
        lightHexes, darkHexes, selectorsOk,
        hueSpread: Number(hueSpread.toFixed(2)),
        lightLum: lightLum.map((value) => Number(value.toFixed(3))),
        darkLum: darkLum.map((value) => Number(value.toFixed(3))),
      }))

    // ④ 打磨轮：亮主题 1 档对白底 ≥1.45:1，且相邻档仍看得出层次。
    //    第十一轮改成 10 档后，相邻档对比自然更小（4 档时 1.32 → 10 档约 1.13），
    //    阈值改为「每级 ≥1.10」——再小就分不出档了。
    const whiteContrast = (lum) => 1.05 / (lum + 0.05)
    const stepContrast = (lighter, darker) => (lighter + 0.05) / (darker + 0.05)
    const lightSteps = lightLum.slice(1).map((value, index) => stepContrast(lightLum[index], value))
    const darkSteps = darkLum.slice(1).map((value, index) => stepContrast(value, darkLum[index]))
    check('client r11: 10-step ramps keep ≥1.45:1 on white and ≥1.10 per adjacent step',
      lightHexes.length === 10 && darkHexes.length === 10
      && lightHexes.length === 10 && darkHexes.length === 10
      && whiteContrast(lightLum[0]) >= 1.45
      && Math.min(...lightSteps) >= 1.1
      && lightLum.every((value, index) => index === 0 || value < lightLum[index - 1])
      && darkLum.every((value, index) => index === 0 || value > darkLum[index - 1])
      && Math.min(...darkSteps) >= 1.1
      && hueSpread <= 2,
      JSON.stringify({
        lightHexes,
        level1OnWhite: Number(whiteContrast(lightLum[0]).toFixed(3)),
        lightMinStep: Number(Math.min(...lightSteps).toFixed(3)),
        darkMinStep: Number(Math.min(...darkSteps).toFixed(3)),
        darkHexes,
      }))
  }

  // ⑪ 第十轮：区间单日峰值（TPS 已按用户要求移除，只保留峰值卡的纯函数）
  {
    const peakSrc = r5ArrowDecl('const peakDayOf = (days) => {')
    const totalSrc = r5ArrowDecl('const totalOf = (bucket) =>')
    let helpers
    let helperError = ''
    try {
      helpers = new Function('finiteOr',
        totalSrc + '\n' + peakSrc + '\nreturn { peakDayOf }')(r5FiniteOr)
    } catch (error) {
      helperError = String(error?.message ?? error)
    }
    check('client t10: peak day returns the highest-token day with its date, and undefined when empty',
      helperError === ''
      && helpers?.peakDayOf([
        { key: '2026-11-01', tokens: 100 },
        { key: '2026-11-02', tokens: 900 },
        { key: '2026-11-03', tokens: 300 },
      ])?.day === '2026-11-02'
      && helpers?.peakDayOf([{ key: '2026-11-01', tokens: 100 }, { key: '2026-11-02', tokens: 900 }])?.tokens === 900
      // 缺 tokens 字段时退六项合计，不把有数据的日算成 0
      && helpers?.peakDayOf([{ key: '2026-11-04', input: 400, output: 100, cacheRead: 0, cacheWrite: 0, reasoning: 0 }])?.tokens === 500
      && helpers?.peakDayOf([]) === undefined,
      helperError !== '' ? helperError : JSON.stringify(helpers?.peakDayOf([])))
  }

  // ⑩ 周维度热力图：把逐日日格聚合为「周一打头」的周格（第十轮）
  {
    const decl = (marker) => r5ArrowDecl(marker)
    const pieces = [
      decl('const pad2 = (n) =>'),
      decl('const fmtDay = (epoch) =>'),
      decl('const addDays = (epoch, n) =>'),
      decl('const heatMonthName = (date) =>'),
      decl('const heatTextWidth = (text) =>'),
      decl('const heatThresholdsOf = (values) =>'),
      decl('const heatWeekSizeTierOf = (weekCount) =>'),
      decl('const heatWeekStartOf = (dayKey) =>'),
      decl('const heatWeekCellsOf = (dailyCells) =>'),
    ]
    const consts = 'const HEAT_TOP = 20\nconst HEAT_LEFT = 8\nconst HEAT_LABEL_GAP = 4\nconst HEAT_LEVELS = 10\n'
    // 15 天（2026-11-16 周一 → 11-30 周一），跨 3 个自然周
    const makeDay = (day, tokens) => ({ key: day, tokens, requests: tokens > 0 ? 1 : 0 })
    const dayList = []
    for (let i = 0; i < 15; i += 1) {
      const date = new Date(2026, 10, 16 + i)
      const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
      dayList.push(makeDay(key, i < 7 ? 100 : i < 14 ? 200 : 0))
    }
    // 首尾都按半周裁剪的窗口：11-18（周三）→ 11-30（周一）
    const daily = { days: dayList.slice(2, 15), clamped: false }
    let weekCells
    let weekError = ''
    try {
      const build = new Function('finiteOr',
        consts + pieces.join('\n') + '\nreturn { heatWeekCellsOf, heatWeekStartOf }')(r5FiniteOr)
      weekCells = build.heatWeekCellsOf(daily)
      weekCells.weekStartOf = build.heatWeekStartOf
    } catch (error) {
      weekError = String(error?.message ?? error)
    }
    const weeks = weekCells?.days ?? []
    check('client heat-week: daily cells aggregate into Monday-based weeks (single row, no zero padding)',
      weekError === ''
      && weeks.length === 3
      && weeks.every((week) => week.row === 0 && week.col === weeks.indexOf(week))
      && weeks[0].key === '2026-11-16' && weeks[1].key === '2026-11-23' && weeks[2].key === '2026-11-30',
      weekError !== '' ? weekError : JSON.stringify(weeks.map((w) => [w.key, w.tokens])))
    check('client heat-week: weekly tokens/requests sum their days, and partial edge weeks keep the covered span',
      weeks[0]?.tokens === 500 && weeks[0]?.requests === 5 && weeks[0]?.fromDay === '2026-11-18' && weeks[0]?.toDay === '2026-11-22'
      && weeks[1]?.tokens === 1400 && weeks[1]?.activeDays === 7
      && weeks[2]?.tokens === 0 && weeks[2]?.fromDay === '2026-11-30' && weeks[2]?.toDay === '2026-11-30',
      JSON.stringify(weeks.map((w) => ({ k: w.key, t: w.tokens, r: w.requests, f: w.fromDay, to: w.toDay }))))
    check('client heat-week: pick bounds are the FULL week (Mon..Sun) so clicking applies the whole week',
      weeks[0]?.pickFrom === '2026-11-16' && weeks[0]?.pickTo === '2026-11-22'
      && weeks[2]?.pickFrom === '2026-11-30' && weeks[2]?.pickTo === '2026-12-06',
      JSON.stringify(weeks.map((w) => [w.pickFrom, w.pickTo])))
    check('client heat-week: levels reuse the same decile tiers over weekly totals (zero week stays 0)',
      weeks[1]?.level === 10 && weeks[2]?.level === 0 && weekCells?.bounds !== null,
      JSON.stringify({ levels: weeks.map((w) => w.level), bounds: weekCells?.bounds }))
    check('client heat-week: the grid is one row tall and carries month labels',
      weekCells?.height === 20 + weekCells?.metrics.pitch + 4
      && weekCells?.metrics.cell >= 14 && weekCells?.labels.length >= 1,
      JSON.stringify({ h: weekCells?.height, m: weekCells?.metrics, labels: weekCells?.labels?.length }))
  }

  // ③ 热力图独立范围：预设换算（半开窗口）+ 自定义非法拦截 + 防御解析
  {
    const startSrc = r5ArrowDecl('const startOfDay = (epoch) =>')
    const addSrc = r5ArrowDecl('const addDays = (epoch, n) =>')
    const inputSrc = r5ArrowDecl('const dayStartOfInput = (value) =>')
    const windowSrc = r5ArrowDecl('const heatWindowFor = (preset, fromInput, toInput, now) =>')
    const day = (year, month, date) => new Date(year, month, date).getTime()
    const now = new Date(2026, 10, 25, 15, 30).getTime()
    let windowOf
    let cases = {}
    let windowError = ''
    try {
      windowOf = new Function('finiteOr',
        startSrc + '\n' + addSrc + '\n' + inputSrc + '\n' + windowSrc + '\nreturn heatWindowFor')(r5FiniteOr)
      cases = {
        quarter: windowOf('quarter', '', '', now),
        half: windowOf('half', '', '', now),
        month: windowOf('month', '', '', now),
        monthLastDay: windowOf('month', '', '', new Date(2026, 10, 30, 9).getTime()),
        custom: windowOf('custom', '2026-11-01', '2026-11-20', now),
        reversed: windowOf('custom', '2026-11-20', '2026-11-01', now),
        sameDay: windowOf('custom', '2026-11-20', '2026-11-20', now),
        empty: windowOf('custom', '', '', now),
        openEnd: windowOf('custom', '', '2026-11-20', now),
      }
    } catch (error) {
      windowError = String(error?.message ?? error)
    }
    check('client r6: heat range presets convert to half-open windows and reject reversed custom ranges',
      windowError === ''
      && cases.quarter.error === false && cases.quarter.range.from === day(2026, 7, 25) && cases.quarter.range.to === day(2026, 10, 26)
      && cases.half.range.from === day(2026, 4, 25)
      && cases.month.range.from === day(2026, 10, 1) && cases.month.range.to === day(2026, 10, 26)
      && cases.monthLastDay.range.from === day(2026, 10, 1) && cases.monthLastDay.range.to === day(2026, 11, 1)
      && cases.custom.range.from === day(2026, 10, 1) && cases.custom.range.to === day(2026, 10, 21)
      && cases.reversed.error === true && cases.reversed.range === null
      && cases.sameDay.range.from === day(2026, 10, 20) && cases.sameDay.range.to === day(2026, 10, 21)
      && cases.empty.range === null && cases.empty.error === false
      && cases.openEnd.range.from === undefined && cases.openEnd.range.to === day(2026, 10, 21),
      windowError !== '' ? windowError : JSON.stringify(cases))

    // ① 相对档位月末钳制 + 闰年：起点必须落在目标月同一天（不存在则月末），
    //    不能像日历溢出那样滑到下个月（5/31 差 3 天 → 3/3），跨度误差为 0 天。
    let clampCases = {}
    let clampError = ''
    try {
      clampCases = {
        may31: windowOf('quarter', '', '', new Date(2026, 4, 31, 10).getTime()),
        may31Half: windowOf('half', '', '', new Date(2026, 4, 31, 10).getTime()),
        jan31: windowOf('quarter', '', '', new Date(2026, 0, 31, 10).getTime()),
        dec31: windowOf('quarter', '', '', new Date(2025, 11, 31, 10).getTime()),
        leapFeb29: windowOf('quarter', '', '', new Date(2024, 1, 29, 10).getTime()),
        leapMay31: windowOf('quarter', '', '', new Date(2024, 4, 31, 10).getTime()),
        leapMay31Half: windowOf('half', '', '', new Date(2024, 4, 31, 10).getTime()),
        midMonth: windowOf('quarter', '', '', new Date(2026, 4, 15, 10).getTime()),
      }
    } catch (error) {
      clampError = String(error?.message ?? error)
    }
    const spanDays = (range) => Math.round((range.to - range.from) / 86400e3)
    check('client r6+: month-end and leap-day clamping keeps relative heat windows exactly N calendar months back',
      clampError === ''
      // 5/31 近三月 → 2/28（非闰年），而不是溢出成 3/3（旧实现：day(2026,2,3)）
      && clampCases.may31.range.from === day(2026, 1, 28) && clampCases.may31.range.from !== day(2026, 2, 3)
      && clampCases.may31.range.to === day(2026, 5, 1) && spanDays(clampCases.may31.range) === 93
      // 近半年 → 11/30（11 月只有 30 天）
      && clampCases.may31Half.range.from === day(2025, 10, 30)
      // 1/31 近三月 → 10/31（10 月有 31 天，不钳制）
      && clampCases.jan31.range.from === day(2025, 9, 31) && spanDays(clampCases.jan31.range) === 93
      // 12/31 近三月 → 9/30
      && clampCases.dec31.range.from === day(2025, 8, 30)
      // 闰年：2/29 回退 3 个月 → 11/29；5/31 回退 3 个月 → 2/29（闰年 2 月末）
      && clampCases.leapFeb29.range.from === day(2023, 10, 29)
      && clampCases.leapMay31.range.from === day(2024, 1, 29)
      && clampCases.leapMay31Half.range.from === day(2023, 10, 30)
      // 月中不受影响：5/15 回退 3 个月仍是 2/15
      && clampCases.midMonth.range.from === day(2026, 1, 15),
      clampError !== '' ? clampError : JSON.stringify(Object.fromEntries(Object.entries(clampCases).map(([key, value]) => [key, { from: value.range.from, to: value.range.to }]))))

    // ② 自定义清空/非法 → 回退默认档「最近三个月」（不是跟随顶部筛选的空窗口）
    const resolvedSrc = r5ArrowDecl('const heatWindowResolved = (preset, fromInput, toInput, now) => {')
    let resolved = {}
    let resolvedError = ''
    try {
      const resolveOf = new Function('heatWindowFor', 'HEAT_DEFAULT_PRESET',
        resolvedSrc + '\nreturn heatWindowResolved')(windowOf, 'quarter')
      resolved = {
        empty: resolveOf('custom', '', '', now),
        reversed: resolveOf('custom', '2026-11-20', '2026-11-01', now),
        valid: resolveOf('custom', '2026-11-01', '2026-11-20', now),
        quarter: resolveOf('quarter', '', '', now),
        half: resolveOf('half', '', '', now),
      }
    } catch (error) {
      resolvedError = String(error?.message ?? error)
    }
    check('client r6+: empty or invalid custom heat range resolves to the default quarter window',
      resolvedError === ''
      && resolved.empty.fallback === true && resolved.empty.preset === 'quarter' && resolved.empty.error === false
      && resolved.empty.range?.from === day(2026, 7, 25) && resolved.empty.range?.to === day(2026, 10, 26)
      && resolved.reversed.fallback === true && resolved.reversed.preset === 'quarter' && resolved.reversed.error === true
      && resolved.reversed.range?.from === day(2026, 7, 25) && resolved.reversed.range?.to === day(2026, 10, 26)
      && resolved.valid.fallback === false && resolved.valid.preset === 'custom' && resolved.valid.error === false
      && resolved.valid.range?.from === day(2026, 10, 1) && resolved.valid.range?.to === day(2026, 10, 21)
      && resolved.quarter.fallback === false && resolved.quarter.preset === 'quarter'
      && resolved.half.fallback === false && resolved.half.range?.from === day(2026, 4, 25),
      resolvedError !== '' ? resolvedError : JSON.stringify(resolved))

    // ③ 跨午夜：同一档位在「次日」求值必须整体前移一天（纯函数层可验证）
    let midnight = {}
    let midnightError = ''
    try {
      midnight = {
        day1: windowOf('quarter', '', '', new Date(2026, 5, 15, 10).getTime()),
        day2: windowOf('quarter', '', '', new Date(2026, 5, 16, 10).getTime()),
        month1: windowOf('month', '', '', new Date(2026, 5, 30, 23, 59).getTime()),
        month2: windowOf('month', '', '', new Date(2026, 6, 1, 0, 1).getTime()),
      }
    } catch (error) {
      midnightError = String(error?.message ?? error)
    }
    check('client r6+: relative heat windows shift by exactly one day across midnight (pure)',
      midnightError === ''
      && midnight.day1.range?.from === day(2026, 2, 15) && midnight.day1.range?.to === day(2026, 5, 16)
      && midnight.day2.range?.from === day(2026, 2, 16) && midnight.day2.range?.to === day(2026, 5, 17)
      && midnight.day2.range?.from - midnight.day1.range?.from === 86400e3
      && midnight.day2.range?.to - midnight.day1.range?.to === 86400e3
      // 跨月：6/30 → 7/1 时「当月」窗口从 6 月整月切到 7 月（到明日为止）
      && midnight.month1.range?.from === day(2026, 5, 1) && midnight.month1.range?.to === day(2026, 6, 1)
      && midnight.month2.range?.from === day(2026, 6, 1) && midnight.month2.range?.to === day(2026, 6, 2),
      midnightError !== '' ? midnightError : JSON.stringify(midnight))


    const readSrc = r5ArrowDecl('const readHeatRange = () => {')
    let parsed = []
    let readError = ''
    try {
      const readOf = (raw) => new Function('lsRead', 'LS_HEAT_RANGE', 'HEAT_RANGE_IDS', 'HEAT_DEFAULT_PRESET',
        readSrc + '\nreturn readHeatRange')(() => raw, 'dsh-usage-quota:heatRange', ['month', 'quarter', 'half', 'custom'], 'quarter')()
      parsed = [
        readOf(null),
        readOf({ preset: 'bogus', from: 42, to: '2026-1-1' }),
        readOf({ preset: 'custom', from: '2026-11-01', to: '2026-11-20' }),
      ]
    } catch (error) {
      readError = String(error?.message ?? error)
    }
    check('client r6: heat range persistence parses defensively (default quarter, whitelist, date-only strings)',
      readError === ''
      && parsed[0].preset === 'quarter' && parsed[0].from === '' && parsed[0].to === ''
      && parsed[1].preset === 'quarter' && parsed[1].from === '' && parsed[1].to === ''
      && parsed[2].preset === 'custom' && parsed[2].from === '2026-11-01' && parsed[2].to === '2026-11-20',
      readError !== '' ? readError : JSON.stringify(parsed))
  }

  // ③/②/① DOM 断言：范围控件 + 独立请求参数 + 浮层结构 + 子行无父名 + 图例色块
  const r6FmtInput = (epoch) => {
    const d = new Date(epoch)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  }
  const r6Sod = (() => {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  })()
  const r6Tomorrow = (() => {
    const d = new Date(r6Sod)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
  })()
  // 与实现同口径但独立重写：按日历月回退并把日钳到目标月最后一天（月末不溢出）。
  const r6MonthsAgo = (count) => {
    const d = new Date(r6Sod)
    const year = d.getFullYear()
    const month = d.getMonth() - count
    const lastDay = new Date(year, month + 1, 0).getDate()
    return new Date(year, month, Math.min(d.getDate(), lastDay)).getTime()
  }
  const r6GroupOf = (tree, label) => r5All(tree).find((node) => node.tag === 'div'
    && node.props.role === 'group' && node.props['aria-label'] === label)
  const r6ActiveTabText = (tree, label) => {
    const group = r6GroupOf(tree, label)
    if (group === undefined) return ''
    const active = r5ByTag(group, 'button').find((node) => String(node.props.className ?? '').includes('uq-tab-active'))
    return active === undefined ? '' : r5Text(active).trim()
  }
  const r6PressedOf = (tree, label, text) => {
    const group = r6GroupOf(tree, label)
    if (group === undefined) return undefined
    const button = r5ByTag(group, 'button').find((node) => r5Text(node).trim() === text)
    return button === undefined ? undefined : button.props['aria-pressed']
  }
  const r6ButtonIn = (tree, className, text) => {
    const host = r5All(tree).find((node) => node.tag === 'div' && String(node.props.className ?? '').includes(className))
    if (host === undefined) return undefined
    return r5ByTag(host, 'button').find((node) => r5Text(node).trim() === text)
  }
  const r6SnapshotUrl = () => [...r5State.urls].reverse().find((url) => url.includes('/usage-quota/api/snapshot')) ?? ''
  const r6Param = (url, name) => {
    const match = new RegExp('[?&]' + name + '=([^&]*)').exec(url)
    return match === null ? undefined : Number(decodeURIComponent(match[1]))
  }
  const r6SvgOf = (tree, label) => r5ByTag(tree, 'svg')
    .find((node) => String(node.props['aria-label'] ?? '').includes(label))
  const r6Hoverables = (tree, label) => {
    const svg = r6SvgOf(tree, label)
    return svg === undefined ? [] : r5All(svg).filter((node) => typeof node.props?.onMouseMove === 'function')
  }
  const r6TipOf = (tree) => r5All(tree)
    .find((node) => node.tag === 'div' && String(node.props.className ?? '') === 'uq-tip')
  const r6RowsOf = (tip) => (tip?.children ?? [])
    .filter((node) => node.tag === 'div' && String(node.props.className ?? '') === 'uq-tip-row')
  const r6SpansOf = (row) => (row.children ?? []).filter((node) => node.tag === 'span')
  const r6TextOf = (tip, className) => {
    const node = (tip?.children ?? []).find((child) => String(child.props?.className ?? '') === className)
    return node === undefined ? undefined : r5Text(node)
  }

  {
    // 默认「最近三个月」→ 请求带 hfrom/hto；顶部筛选只加 from/to；热力图切换只换 hfrom/hto
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    const r6DefaultHeat = r6ActiveTabText(r5Tree, '热力图范围')
    const r6InitialUrl = r6SnapshotUrl()
    const r6InitialHeat = { from: r6Param(r6InitialUrl, 'hfrom'), to: r6Param(r6InitialUrl, 'hto') }
    const r6TopMonthFrom = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime()
    const r6TopMonthTo = new Date(new Date().getFullYear(), new Date().getMonth() + 1, 1).getTime()
    r5Tree = await r5ClickText(r5Tree, '当月')
    const r6AfterTopUrl = r6SnapshotUrl()
    r5Tree = await r5ClickText(r5Tree, '最近半年')
    const r6AfterHeatUrl = r6SnapshotUrl()
    check('client r6: heat range defaults to last 3 months and its request window is independent of the top filter',
      r6DefaultHeat === '最近三个月'
      && r6InitialHeat.from === r6MonthsAgo(3) && r6InitialHeat.to === r6Tomorrow
      && r6Param(r6InitialUrl, 'from') === undefined && r6Param(r6InitialUrl, 'to') === undefined
      // 顶部切「当月」：只多了 from/to，热力图窗口原地不动
      && r6Param(r6AfterTopUrl, 'from') === r6TopMonthFrom && r6Param(r6AfterTopUrl, 'to') === r6TopMonthTo
      && r6Param(r6AfterTopUrl, 'hfrom') === r6MonthsAgo(3) && r6Param(r6AfterTopUrl, 'hto') === r6Tomorrow
      // 热力图切「最近半年」：只换 hfrom/hto，顶部区间原地不动
      && r6Param(r6AfterHeatUrl, 'hfrom') === r6MonthsAgo(6) && r6Param(r6AfterHeatUrl, 'hto') === r6Tomorrow
      && r6Param(r6AfterHeatUrl, 'from') === r6TopMonthFrom && r6Param(r6AfterHeatUrl, 'to') === r6TopMonthTo,
      JSON.stringify({
        defaultHeat: r6DefaultHeat, initialHeat: r6InitialHeat,
        afterTop: [r6Param(r6AfterTopUrl, 'from'), r6Param(r6AfterTopUrl, 'to'), r6Param(r6AfterTopUrl, 'hfrom'), r6Param(r6AfterTopUrl, 'hto')],
        afterHeat: [r6Param(r6AfterHeatUrl, 'from'), r6Param(r6AfterHeatUrl, 'to'), r6Param(r6AfterHeatUrl, 'hfrom'), r6Param(r6AfterHeatUrl, 'hto')],
      }))

    // ⑥ 打磨轮：四档按钮补 aria-pressed（当前档 true，其余 false）；
    //    极窄屏（≤360px）下档位/回退提示文字可换行，不撑破容器。
    r5Tree = await r5Mount(r5Fixture())
    const r6RangeButtons = r5ByTag(r6GroupOf(r5Tree, '热力图范围'), 'button')
    const r6Pressed = r6RangeButtons.map((node) => node.props['aria-pressed'])
    const r6ActiveButton = r6RangeButtons.find((node) => node.props['aria-pressed'] === true)
    check('client r6+: heat range buttons expose aria-pressed and the narrow-screen hint wraps',
      r6RangeButtons.length === 4
      && r6Pressed.every((value) => typeof value === 'boolean')
      && r6Pressed.filter(Boolean).length === 1
      && r6ActiveButton !== undefined && r5Text(r6ActiveButton).trim() === r6ActiveTabText(r5Tree, '热力图范围')
      && /\.uq-heat-range-hint \{[^}]*flex: 1 1 100%/.test(clientSrc)
      && /\.uq-heat-range-hint \{[^}]*overflow-wrap: anywhere/.test(clientSrc)
      && /\.uq-heat-range-hint \{[^}]*word-break: break-word/.test(clientSrc)
      && /\.uq-heat-range \{[^}]*flex-wrap: wrap/.test(clientSrc),
      JSON.stringify({ buttons: r6RangeButtons.length, pressed: r6Pressed }))

    // 选择持久化：切「当月」后落盘，重新挂载仍生效
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r6BeforeClick = r6ActiveTabText(r5Tree, '热力图范围')
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '当月'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6Stored = JSON.parse(r5StorageData.get('dsh-usage-quota:heatRange'))
    const r6AfterClick = r6ActiveTabText(r5Tree, '热力图范围')
    r5Tree = await r5Mount(r5Fixture())
    const r6AfterRemount = r6ActiveTabText(r5Tree, '热力图范围')
    check('client r6: heat range choice persists to localStorage and is restored on remount',
      r6BeforeClick === '最近三个月' && r6AfterClick === '当月' && r6AfterRemount === '当月'
      && r6Stored.preset === 'month',
      JSON.stringify({ before: r6BeforeClick, after: r6AfterClick, remount: r6AfterRemount, stored: r6Stored }))
  }

  {
    // 自定义区间：起日 00:00 ~ 止日次日 00:00 半开；清空或 from ≥ to 时回退默认档
    // 「最近三个月」（第六轮打磨：不再跟随顶部筛选），控件高亮/aria-pressed 与请求
    // 参数保持一致。
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '自定义'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6DateInputs = () => r5All(r5Tree).filter((node) => node.tag === 'input' && node.props.type === 'date')
    const r6Prefilled = r6DateInputs().map((node) => node.props.value)
    const r6LaterDay = r6FmtInput(r6Tomorrow)
    const r6EarlierDay = r6FmtInput(r6MonthsAgo(1))
    // 非法：起日晚于止日 → 错误提示 + 回退默认档（请求仍是近三月窗口）
    r5State.urls.length = 0
    r6DateInputs()[0].props.onChange({ target: { value: r6LaterDay } })
    r5Tree = await r5Settle(r5Page, r5Props)
    r6DateInputs()[1].props.onChange({ target: { value: r6EarlierDay } })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6InvalidUrl = r6SnapshotUrl()
    const r6InvalidShown = r5Text(r5Tree).includes('热力图起始日期必须早于结束日期')
    const r6FallbackShown = r5Text(r5Tree).includes('自定义范围不可用')
    const r6InvalidActive = r6ActiveTabText(r5Tree, '热力图范围')
    const r6InvalidPressed = r6PressedOf(r5Tree, '热力图范围', '最近三个月')
    const r6InvalidCustomPressed = r6PressedOf(r5Tree, '热力图范围', '自定义')
    // 清空两端 → 同样回退默认档，且不再报「起止顺序」错误；顺手触发一次刷新，
    // 确认请求里的 hfrom/hto 仍是回退后的默认窗口。
    r6DateInputs()[0].props.onChange({ target: { value: '' } })
    r6DateInputs()[1].props.onChange({ target: { value: '' } })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6ClearedActive = r6ActiveTabText(r5Tree, '热力图范围')
    const r6ClearedError = r5Text(r5Tree).includes('热力图起始日期必须早于结束日期')
    r5State.urls.length = 0
    r5Tree = await r5ClickText(r5Tree, '昨天')
    const r6ClearedUrl = r6SnapshotUrl()
    // 合法：起日 ≤ 止日 → 回到自定义窗口
    r5State.urls.length = 0
    r6DateInputs()[0].props.onChange({ target: { value: r6EarlierDay } })
    r6DateInputs()[1].props.onChange({ target: { value: r6LaterDay } })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6ValidUrl = r6SnapshotUrl()
    const r6ValidActive = r6ActiveTabText(r5Tree, '热力图范围')
    const r6StoredCustom = JSON.parse(r5StorageData.get('dsh-usage-quota:heatRange'))
    const r6ExpectedFrom = new Date(r6EarlierDay + 'T00:00:00').getTime()
    const r6ExpectedTo = new Date(r6LaterDay + 'T00:00:00').getTime() + 86400e3
    check('client r6: custom heat range is a half-open day window; empty/invalid fall back to quarter',
      JSON.stringify(r6Prefilled) === JSON.stringify([r6FmtInput(r6Sod), r6FmtInput(r6Sod)])
      && r6InvalidShown === true && r6FallbackShown === true
      // 回退：控件高亮「最近三个月」、aria-pressed 同步，请求带默认档窗口
      && r6InvalidActive === '最近三个月' && r6InvalidPressed === true && r6InvalidCustomPressed === false
      && r6Param(r6InvalidUrl, 'hfrom') === r6MonthsAgo(3) && r6Param(r6InvalidUrl, 'hto') === r6Tomorrow
      // 清空：同样回退默认档，错误提示消失
      && r6ClearedActive === '最近三个月' && r6ClearedError === false
      && r6Param(r6ClearedUrl, 'hfrom') === r6MonthsAgo(3) && r6Param(r6ClearedUrl, 'hto') === r6Tomorrow
      // 合法自定义：回到自定义窗口与自定义高亮
      && r6ValidActive === '自定义'
      && r6Param(r6ValidUrl, 'hfrom') === r6ExpectedFrom && r6Param(r6ValidUrl, 'hto') === r6ExpectedTo
      && r6StoredCustom.preset === 'custom' && r6StoredCustom.from === r6EarlierDay && r6StoredCustom.to === r6LaterDay,
      JSON.stringify({
        prefilled: r6Prefilled, invalidShown: r6InvalidShown, fallbackShown: r6FallbackShown,
        invalidActive: r6InvalidActive, invalidPressed: r6InvalidPressed,
        invalid: [r6Param(r6InvalidUrl, 'hfrom'), r6Param(r6InvalidUrl, 'hto')],
        clearedActive: r6ClearedActive, clearedError: r6ClearedError,
        cleared: [r6Param(r6ClearedUrl, 'hfrom'), r6Param(r6ClearedUrl, 'hto')],
        validActive: r6ValidActive, valid: [r6Param(r6ValidUrl, 'hfrom'), r6Param(r6ValidUrl, 'hto')],
        expected: [r6ExpectedFrom, r6ExpectedTo], stored: r6StoredCustom,
      }))
  }

  {
    // ② 浮层 DOM：柱状图 = 标题 + 合计/各模型两列行；热力图 = 日期 + tokens/请求数
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r6BarSvg = r6SvgOf(r5Tree, '柱状图')
    const r6BarHover = r6Hoverables(r5Tree, '柱状图')
    r6BarHover[0].props.onMouseMove({ clientX: 120, clientY: 80 })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6BarTip = r6TipOf(r5Tree)
    const r6BarRows = r6RowsOf(r6BarTip)
    const r6BarTitle = r6TextOf(r6BarTip, 'uq-tip-title')
    const r6BarLabels = r6BarRows.map((row) => r5Text(r6SpansOf(row)[0]))
    const r6BarValues = r6BarRows.map((row) => r5Text(r6SpansOf(row)[1]))
    const r6TipStyle = r6BarTip?.props.style ?? {}
    const r6Host = r5All(r5Tree).find((node) => node.tag === 'div'
      && String(node.props.className ?? '') === 'uq-tip-host' && typeof node.props.onMouseLeave === 'function')
    let r6Hidden = false
    if (r6Host !== undefined) {
      r6Host.props.onMouseLeave()
      r5Tree = await r5Settle(r5Page, r5Props)
      r6Hidden = r6TipOf(r5Tree) === undefined
    }
    check('client r6: bar tooltip renders a title line plus one label/value row per metric and hides on leave',
      r6BarSvg !== undefined && r6BarSvg.props.role === 'img' && String(r6BarSvg.props['aria-label']).includes('柱状图')
      && r6BarTip !== undefined && r6BarTip.props.role === 'tooltip'
      && /^\d+px$/.test(String(r6TipStyle.left)) && /^\d+px$/.test(String(r6TipStyle.top))
      && r6BarTitle === '2026-11-24'
      && r6BarRows.length === 3 && r6BarRows.every((row) => r6SpansOf(row).length === 2)
      && JSON.stringify(r6BarLabels) === JSON.stringify(['Token 用量', 'model-a', 'model-b'])
      && r6BarValues[0] === '830' && r6BarValues[1].includes('350') && r6BarValues[1].includes('%')
      && r6Hidden,
      JSON.stringify({ title: r6BarTitle, labels: r6BarLabels, values: r6BarValues, hidden: r6Hidden, style: r6TipStyle }))

    r5Tree = await r5Mount(r5Fixture())
    const r6HeatHover = r6Hoverables(r5Tree, '用量热力图')
    r6HeatHover[0].props.onMouseMove({ clientX: 60, clientY: 40 })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6HeatTip = r6TipOf(r5Tree)
    const r6HeatRows = r6RowsOf(r6HeatTip)
    const r6HeatTitle = r6TextOf(r6HeatTip, 'uq-tip-title')
    const r6HeatLabels = r6HeatRows.map((row) => r5Text(r6SpansOf(row)[0]))
    check('client r6: heatmap cell tooltip puts date, tokens and request count on separate rows',
      r6HeatHover.length > 0 && r6HeatTip !== undefined
      && /^\d{4}-\d{2}-\d{2}$/.test(String(r6HeatTitle))
      // 第七轮：末尾多一行「点击查看该日明细」提示（值列留空）。
      && JSON.stringify(r6HeatLabels) === JSON.stringify(['Token 用量', '请求数', '点击查看该日明细'])
      && r6HeatRows.every((row) => r6SpansOf(row).length === 2),
      JSON.stringify({ title: r6HeatTitle, labels: r6HeatLabels }))
  }

  {
    // ① 子行无父名 + ④ 图例色块仍绑定单一色阶
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r6Swatches = r5All(r5Tree).filter((node) => node.tag === 'i'
      && String(node.props.className ?? '').includes('uq-heat-swatch'))
    const r6SwatchColors = r6Swatches.map((node) => node.props.style?.background)
    const r6Bands = r5All(r5Tree).find((node) => node.tag === 'p'
      && String(node.props.className ?? '').includes('uq-heat-bands'))
    const r6LegendItems = r5All(r5Tree).filter((node) => node.tag === 'span'
      && String(node.props.className ?? '').includes('uq-heat-legend-item'))
    r5Tree = await r5ClickText(r5Tree, '会话树')
    r5Click(r5Rows(r5Tree)[0])
    r5Tree = await r5Settle(r5Page, r5Props)
    const r6TreeRows = r5Rows(r5Tree)
    const r6ChildLabel = r6TreeRows.length > 1 ? r5Cells(r6TreeRows[1])[0] : undefined
    const r6ChildText = r6ChildLabel === undefined ? '' : r5Text(r6ChildLabel)
    check('client r6: tree child rows show no parent suffix while the legend stays bound to the hue ramp',
      r6Swatches.length === 11
      && String(r6Swatches[0].props.className).includes('uq-heat-swatch-empty')
      && JSON.stringify(r6SwatchColors.slice(1))
        === JSON.stringify(['var(--uq-heat-1)', 'var(--uq-heat-2)', 'var(--uq-heat-3)', 'var(--uq-heat-4)',
          'var(--uq-heat-5)', 'var(--uq-heat-6)', 'var(--uq-heat-7)', 'var(--uq-heat-8)',
          'var(--uq-heat-9)', 'var(--uq-heat-10)'])
      && r6LegendItems.length === 11
      && r6LegendItems.every((node) => typeof node.props['aria-label'] === 'string' && node.props['aria-label'] !== '')
      && r6TreeRows.length === 2
      && r6ChildText.includes('另一个会话') && !r6ChildText.includes('←') && !r6ChildText.includes('当前会话')
      && r6ChildLabel.props.title === '另一个会话',
      JSON.stringify({ swatches: r6SwatchColors, legendItems: r6LegendItems.length, child: r6ChildText, title: r6ChildLabel?.props.title }))
  }

  {
    // ③ 打磨轮：跨午夜重算——把沙箱时钟推到次日并触发一次普通重渲染后，相对档位
    //    窗口必须按新的一天重算并立即重拉（hfrom/hto 整体前移一天），不残留昨日窗口。
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    const r6BeforeMidnight = { from: r6Param(r6SnapshotUrl(), 'hfrom'), to: r6Param(r6SnapshotUrl(), 'hto') }
    const r6DayMs = 86400e3
    let r6AfterMidnight = {}
    let r6MidnightError = ''
    try {
      vm.runInContext('globalThis.__r6RealNow = Date.now', r5Sandbox)
      vm.runInContext(`Date.now = () => globalThis.__r6RealNow() + ${r6DayMs}`, r5Sandbox)
      // 顶部切「昨天」：只制造一次普通渲染（3 s 刷新节拍的等价物），不改变热力图选择
      r5Tree = await r5ClickText(r5Tree, '昨天')
      r6AfterMidnight = { from: r6Param(r6SnapshotUrl(), 'hfrom'), to: r6Param(r6SnapshotUrl(), 'hto') }
    } catch (error) {
      r6MidnightError = String(error?.message ?? error)
    } finally {
      vm.runInContext('Date.now = globalThis.__r6RealNow', r5Sandbox)
    }
    const r6Shifted = new Date(Date.now() + r6DayMs)
    const r6ShiftedFrom = (() => {
      const year = r6Shifted.getFullYear()
      const month = r6Shifted.getMonth() - 3
      const lastDay = new Date(year, month + 1, 0).getDate()
      return new Date(year, month, Math.min(r6Shifted.getDate(), lastDay)).getTime()
    })()
    const r6ShiftedTo = new Date(r6Shifted.getFullYear(), r6Shifted.getMonth(), r6Shifted.getDate() + 1).getTime()
    check('client r6+: relative heat window re-windows after the page crosses midnight',
      r6MidnightError === ''
      // memo 必须以「今天」为依赖，跨 00:00 后才会重算（纯函数层已证明窗口随 now 前移一天）
      && /const heatTodayKey = fmtDay\(Date\.now\(\)\)/.test(clientSrc)
      && /\[heatSel, heatTodayKey\]/.test(clientSrc)
      && r6BeforeMidnight.from === r6MonthsAgo(3) && r6BeforeMidnight.to === r6Tomorrow
      && r6AfterMidnight.from === r6ShiftedFrom && r6AfterMidnight.to === r6ShiftedTo
      && r6AfterMidnight.to === r6BeforeMidnight.to + r6DayMs
      && r6AfterMidnight.from !== r6BeforeMidnight.from,
      JSON.stringify({ before: r6BeforeMidnight, after: r6AfterMidnight, expected: [r6ShiftedFrom, r6ShiftedTo], error: r6MidnightError }))
  }

  // =========================================================================
  // 第七轮（t1）：①走势图移除 ②热力兜底 ③跳转文案 ④列宽固定 ⑤K/M 单位
  //              ⑥格子自适应 ⑦点击取日
  // =========================================================================
  {
    // ① 走势图：页签只剩 柱状/折线/饼图，组件与 zh/en 的 i18n 键彻底清掉，无死引用。
    const r7TabIds = [...clientSrc.slice(
      clientSrc.indexOf('const CHART_TABS = ['),
      clientSrc.indexOf(']', clientSrc.indexOf('const CHART_TABS = [')),
    ).matchAll(/\{ id: '([a-z]+)'/g)].map((match) => match[1])
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r7ChartTabs = r5All(r5Tree).find((node) => node.tag === 'div'
      && String(node.props.className ?? '') === 'uq-tabs' && r5Text(node).includes('柱状图'))
    const r7TabLabels = r5ByTag(r7ChartTabs, 'button').map((node) => r5Text(node).trim())
    // locale 元描述同样不能残留走势图（面板说明随实现一起清）
    const r7ZhLocale = readFileSync(new URL('../locale/zh.json', import.meta.url), 'utf8')
    const r7EnLocale = readFileSync(new URL('../locale/en.json', import.meta.url), 'utf8')
    check('client r7: trend chart removed — bar/line/pie tabs only, no component and no dead i18n key',
      JSON.stringify(r7TabIds) === JSON.stringify(['bar', 'line', 'pie'])
      && JSON.stringify(r7TabLabels) === JSON.stringify(['柱状图', '折线图', '饼图'])
      && !clientSrc.includes('TrendChart') && !clientSrc.includes('chartTrend')
      && !r6DictBody('zh').includes('chartTrend') && !r6DictBody('en').includes('chartTrend')
      && !r7ZhLocale.includes('走势') && !r7EnLocale.includes('/ trend /'),
      JSON.stringify({ r7TabIds, r7TabLabels }))
  }

  {
    // ③ 会话跳转按钮文案：zh「跳转」/ en「Go」，title 说明与 aria-label 保持完整。
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    r5Tree = await r5ClickText(r5Tree, '按对话')
    const r7JumpButtons = r5ByTag(r5Tree, 'button').filter((node) => r5Text(node).trim() === '跳转')
    const r7JumpTarget = r7JumpButtons.find((node) => node.props['aria-disabled'] !== 'true')
    check('client r7: session button reads 跳转 (en: Go) with the full title/aria intact',
      /openSession: '跳转'/.test(r6DictBody('zh')) && /openSession: 'Go'/.test(r6DictBody('en'))
      && !r6DictBody('zh').includes("openSession: '打开'")
      && r7JumpButtons.length === 2
      && r7JumpButtons.every((node) => typeof node.props.title === 'string' && node.props.title !== ''
        && String(node.props['aria-label']).startsWith(node.props.title + ': session-'))
      && r7JumpTarget !== undefined && String(r7JumpTarget.props.title).includes('跳转到该会话'),
      JSON.stringify({ buttons: r7JumpButtons.length, titles: r7JumpButtons.map((node) => node.props.title) }))
  }

  {
    // ② 热力兜底（纯函数）：请求窗口 vs 快照 heatmapWindow → host/local 分支。
    const r7ReqSrc = r5ArrowDecl('const heatRequestWindowOf = (range, now) => {')
    const r7FallbackSrc = r5ArrowDecl('const heatFallbackOf = (snapshotHeatWindow, requestRange, now) => {')
    const r7Day = (year, month, date) => new Date(year, month, date).getTime()
    const r7Now = new Date(2026, 10, 25, 15, 30).getTime()
    const r7Request = { from: r7Day(2026, 7, 25), to: r7Day(2026, 10, 26) }
    let r7FallbackCases = {}
    let r7FallbackError = ''
    try {
      // 第十轮：跨度上限跟着「是否自然年」走，这两个纯函数也必须一起传进去。
      const naturalYearSrc = r5ArrowDecl('const naturalYearSpanOf = (from, to) => {')
      const capSrc = r5ArrowDecl('const heatSpanCapOf = (from, to) =>')
      const helpers = new Function('finiteOr', 'HEAT_MAX_SPAN',
        naturalYearSrc + '\n' + capSrc + '\n' + r7ReqSrc + '\n' + r7FallbackSrc
        + '\nreturn { heatRequestWindowOf, heatFallbackOf, heatSpanCapOf }')(r5FiniteOr, 366 * 86400e3)
      r7FallbackCases = {
        match: helpers.heatFallbackOf({ from: r7Request.from, to: r7Request.to, clamped: false }, r7Request, r7Now),
        staleWide: helpers.heatFallbackOf({ from: r7Day(2025, 10, 1), to: r7Request.to, clamped: false }, r7Request, r7Now),
        staleNarrow: helpers.heatFallbackOf({ from: r7Day(2026, 10, 1), to: r7Day(2026, 11, 1), clamped: false }, r7Request, r7Now),
        missingWindow: helpers.heatFallbackOf(undefined, r7Request, r7Now),
        noRequest: helpers.heatFallbackOf({ from: r7Request.from, to: r7Request.to }, null, r7Now),
        toOnly: helpers.heatRequestWindowOf({ to: r7Day(2026, 10, 21) }, r7Now),
        clamped: helpers.heatRequestWindowOf({ from: r7Day(2024, 0, 1), to: r7Request.to }, r7Now),
      }
    } catch (error) {
      r7FallbackError = String(error?.message || error)
    }
    check('client r7: requested heat window vs Host window decides host/local mode',
      r7FallbackError === ''
      // 当前 Host：快照窗口 = 请求窗口 → 走 Host
      && r7FallbackCases.match.mode === 'host' && r7FallbackCases.match.window === null
      // 旧 Host（返回近 12 个月 / 顶部筛选收窄 / 缺窗口字段）→ 本地路径，window = 请求窗口
      && r7FallbackCases.staleWide.mode === 'local'
      && r7FallbackCases.staleWide.window?.from === r7Request.from && r7FallbackCases.staleWide.window?.to === r7Request.to
      && r7FallbackCases.staleNarrow.mode === 'local' && r7FallbackCases.staleNarrow.window?.from === r7Request.from
      && r7FallbackCases.missingWindow.mode === 'local' && r7FallbackCases.missingWindow.window?.to === r7Request.to
      && r7FallbackCases.noRequest.mode === 'host' && r7FallbackCases.noRequest.window === null
      // 只带 to：起点按 Host 口径回退 12 个月（2026-11-21 → 2025-11-21）；超长窗口截到最近 366 天并置 clamped
      && r7FallbackCases.toOnly?.from === r7Day(2025, 10, 21) && r7FallbackCases.toOnly?.to === r7Day(2026, 10, 21)
      && r7FallbackCases.toOnly?.clamped === false
      && r7FallbackCases.clamped.clamped === true
      && r7FallbackCases.clamped.to - r7FallbackCases.clamped.from === 366 * 86400e3,
      r7FallbackError !== '' ? r7FallbackError : JSON.stringify(r7FallbackCases))
  }

  {
    // ② 覆盖裁剪 + 日级缓存（纯函数）：兜底态只画「请求窗口 ∩ 缓存覆盖」，未覆盖日不画；
    //    缓存按 dayKey 合并、窗口并集记录覆盖，点击后 Host 收窄窗口也不丢此前覆盖。
    const r7LineOf = (marker) => {
      const at = clientSrc.indexOf(marker)
      if (at < 0) return ''
      const end = clientSrc.indexOf('\n', at)
      return clientSrc.slice(at, end < 0 ? clientSrc.length : end)
    }
    const r7CoverageSrc = r5ArrowDecl('const heatCoverageAdd = (intervals, from, to) => {')
    const r7CacheInitSrc = r7LineOf('const heatCacheInit = () => (')
    const r7CacheMergeSrc = r5ArrowDecl('const heatCacheMerge = (cache, entries, heatWindow) => {')
    const r7CropSrc = r5ArrowDecl('const heatCoverageCropOf = (request, intervals) => {')
    const r7CacheEntriesSrc = r5ArrowDecl('const heatCacheEntriesOf = (cache, window) => {')
    const r7SpanSrc = r5ArrowDecl('const heatCoverageSpanOf = (intervals) => {')
    const r7Preamble = [
      r7LineOf('const pad2 = (n) =>'),
      r7LineOf('const startOfDay = (epoch) =>'),
      r7LineOf('const addDays = (epoch, n) =>'),
      r5ArrowDecl('const fmtDay = (epoch) => {'),
    ].join('\n')
    const r7Day = (year, month, date) => new Date(year, month, date).getTime()
    let r7Coverage = {}
    let r7CoverageError = ''
    try {
      const helpers = new Function('finiteOr', 'HEAT_CACHE_MAX_DAYS',
        r7Preamble + '\n' + r7CoverageSrc + '\n' + r7CacheInitSrc + '\n' + r7CacheMergeSrc + '\n'
        + r7CropSrc + '\n' + r7CacheEntriesSrc + '\n' + r7SpanSrc
        + '\nreturn { heatCoverageAdd, heatCacheInit, heatCacheMerge, heatCoverageCropOf, heatCacheEntriesOf, heatCoverageSpanOf, fmtDay }')(
        r5FiniteOr, 800,
      )
      const request = { from: r7Day(2026, 7, 1), to: r7Day(2026, 8, 1) }
      const cache = helpers.heatCacheInit()
      helpers.heatCacheMerge(cache, [{ d: '2026-07-20', tokens: 50, requests: 2 }], { from: r7Day(2026, 6, 1), to: r7Day(2026, 7, 1), clamped: false })
      helpers.heatCacheMerge(cache, [{ d: '2026-08-05', tokens: 7, requests: 1 }], { from: r7Day(2026, 7, 1), to: r7Day(2026, 8, 1), clamped: false })
      const mergedCoverage = helpers.heatCacheMerge(cache, [], { from: r7Day(2026, 8, 1), to: r7Day(2026, 9, 1), clamped: false }).coverage
      r7Coverage = {
        crop: {
          full: helpers.heatCoverageCropOf(request, [{ from: r7Day(2026, 0, 1), to: r7Day(2026, 8, 1) }]),
          partial: helpers.heatCoverageCropOf(request, [{ from: r7Day(2026, 7, 10), to: r7Day(2026, 11, 1) }]),
          none: helpers.heatCoverageCropOf(request, [{ from: r7Day(2026, 9, 1), to: r7Day(2026, 10, 1) }]),
          empty: helpers.heatCoverageCropOf(request, []),
          disjoint: helpers.heatCoverageCropOf(
            { from: r7Day(2026, 0, 1), to: r7Day(2026, 10, 1) },
            [{ from: r7Day(2026, 0, 1), to: r7Day(2026, 2, 1) }, { from: r7Day(2026, 6, 1), to: r7Day(2026, 8, 1) }],
          ),
          coverageMerge: helpers.heatCoverageAdd([{ from: r7Day(2026, 0, 1), to: r7Day(2026, 1, 1) }], r7Day(2026, 1, 1), r7Day(2026, 2, 1)),
          coverageGap: helpers.heatCoverageAdd([{ from: r7Day(2026, 0, 1), to: r7Day(2026, 1, 1) }], r7Day(2026, 1, 2), r7Day(2026, 2, 1)),
        },
        cacheDays: [...cache.days.keys()].sort(),
        cacheCoverage: mergedCoverage,
        entries: helpers.heatCacheEntriesOf(cache, { from: r7Day(2026, 6, 1), to: r7Day(2026, 6, 21) }).map((entry) => entry.d),
        entriesOutside: helpers.heatCacheEntriesOf(cache, { from: r7Day(2026, 9, 1), to: r7Day(2026, 10, 1) }),
        coverageSpan: helpers.heatCoverageSpanOf(cache.coverage),
        emptySpan: helpers.heatCoverageSpanOf([]),
      }
    } catch (error) {
      r7CoverageError = String(error?.message || error)
    }
    const r7PartialSpan = r7Coverage.crop?.partial === null || r7Coverage.crop?.partial === undefined
      ? -1 : r7Coverage.crop.partial.to - r7Coverage.crop.partial.from
    check('client r7: fallback crops the grid to the covered intersection (uncovered days are not drawn as zero)',
      r7CoverageError === ''
      // 请求窗口 ∩ 覆盖：全覆盖 = 请求窗口本身；部分覆盖 = 被截短的那段；无重叠 = null
      && r7Coverage.crop.full?.from === r7Day(2026, 7, 1) && r7Coverage.crop.full?.to === r7Day(2026, 8, 1)
      && r7Coverage.crop.partial?.from === r7Day(2026, 7, 10) && r7Coverage.crop.partial?.to === r7Day(2026, 8, 1)
      && r7PartialSpan === r7Day(2026, 8, 1) - r7Day(2026, 7, 10)
      && r7PartialSpan < r7Day(2026, 8, 1) - r7Day(2026, 7, 1)
      && r7Coverage.crop.none === null && r7Coverage.crop.empty === null
      // 多段相交取跨度最大的一段（3 月短、7-8 月长 → 取后者）
      && r7Coverage.crop.disjoint?.from === r7Day(2026, 6, 1) && r7Coverage.crop.disjoint?.to === r7Day(2026, 8, 1)
      // 覆盖区间：相接合并、有间隔不合并
      && r7Coverage.crop.coverageMerge.length === 1 && r7Coverage.crop.coverageMerge[0].to === r7Day(2026, 2, 1)
      && r7Coverage.crop.coverageGap.length === 2
      // 日级缓存：两次快照的条目都保留，覆盖区间取并集（6 月 + 7 月 + 8 月 = 6/1 ~ 9/1）
      && JSON.stringify(r7Coverage.cacheDays) === JSON.stringify(['2026-07-20', '2026-08-05'])
      && r7Coverage.cacheCoverage.length === 1
      && r7Coverage.cacheCoverage[0].from === r7Day(2026, 6, 1) && r7Coverage.cacheCoverage[0].to === r7Day(2026, 9, 1)
      && JSON.stringify(r7Coverage.entries) === JSON.stringify(['2026-07-20'])
      && r7Coverage.entriesOutside.length === 0
      // 覆盖总跨度（请求窗口与覆盖完全不相交时用来说明 Host 实际给了哪一段）
      && r7Coverage.coverageSpan?.from === r7Day(2026, 6, 1) && r7Coverage.coverageSpan?.to === r7Day(2026, 9, 1)
      && r7Coverage.emptySpan === null
      && /HEAT_CACHE_MAX_DAYS = 800/.test(clientSrc)
      && clientSrc.includes('heatCacheMerge(heatCacheRef.current, snapshot?.heatmap, snapshot?.heatmapWindow)')
      && clientSrc.includes('heatCoverageSpanOf(heatCache?.coverage)'),
      r7CoverageError !== '' ? r7CoverageError : JSON.stringify(r7Coverage))
  }

  {
    // ② 兜底态渲染（↔ F1a）：覆盖不足 → 网格裁到交集，未覆盖日不画格（不是画成零），
    //    提示行说明 Host 实际提供的数据范围；覆盖足够 → 不提示、整窗渲染。
    const r7HeatCellsIn = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r7RequestDays = Math.round((r6Tomorrow - r6MonthsAgo(3)) / 86400e3)
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture(false, { from: r6MonthsAgo(12), to: r6Tomorrow, clamped: false }))
    const r7StaleWide = {
      cells: r7HeatCellsIn(r5Tree).length,
      coverageHint: r5Text(r5Tree).includes('仅提供'),
    }
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture(false, { from: r6Sod, to: r6Tomorrow, clamped: false }))
    const r7StaleNarrowCells = r7HeatCellsIn(r5Tree)
    const r7StaleNarrow = {
      cells: r7StaleNarrowCells.length,
      coverageHint: r5Text(r5Tree).includes('仅提供'),
      onlyCoveredDay: r7StaleNarrowCells.length === 1
        && String(r7StaleNarrowCells[0].props['aria-label']).startsWith(r6FmtInput(r6Sod)),
      hintText: r5Text(r5Tree).match(/当前 Host 仅提供[^。]*。/)?.[0] ?? '',
    }
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r7HostMatch = {
      cells: r7HeatCellsIn(r5Tree).length,
      coverageHint: r5Text(r5Tree).includes('仅提供'),
    }
    check('client r7: short coverage crops the grid to the intersection and explains the real Host range',
      r7RequestDays > 1
      // 覆盖足够（旧 Host 近 12 个月）：整窗渲染、无提示
      && r7StaleWide.cells === r7RequestDays && r7StaleWide.coverageHint === false
      // 覆盖不足（旧 Host 只剩当日）：只画覆盖到的那 1 天，未覆盖日不画成零，并给出范围说明
      && r7StaleNarrow.cells === 1 && r7StaleNarrow.onlyCoveredDay === true
      && r7StaleNarrow.coverageHint === true
      && r7StaleNarrow.hintText.includes(r6FmtInput(r6Sod))
      // 当前 Host：窗口一致 → 整窗渲染、无提示
      && r7HostMatch.cells === r7RequestDays && r7HostMatch.coverageHint === false
      && r6DictBody('zh').includes('heatHostCoverage') && r6DictBody('en').includes('heatHostCoverage')
      && /\.uq-heat-stale \{[^}]*state-warn-primary/.test(clientSrc),
      JSON.stringify({ r7RequestDays, r7StaleWide, r7StaleNarrow, r7HostMatch }))
  }

  {
    // ② 完全不相交（↔ F1a）：旧 Host 只回近 12 个月，而用户把热力图自定义到很久以前
    //    → 不铺任何格（不把未知画成零），提示说明 Host 实际提供的那一段。
    const r7HeatCellsIn = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture(false, { from: r6MonthsAgo(12), to: r6Tomorrow, clamped: false }))
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '自定义'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7PastInputs = () => r5All(r5Tree).filter((node) => node.tag === 'input' && node.props.type === 'date')
    r7PastInputs()[0].props.onChange({ target: { value: '2020-01-01' } })
    r5Tree = await r5Settle(r5Page, r5Props)
    r7PastInputs()[1].props.onChange({ target: { value: '2020-01-31' } })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7PastHint = r5Text(r5Tree).match(/当前 Host 仅提供[^。]*。/)?.[0] ?? ''
    check('client r7: a request window with no cached coverage draws no cells and names the covered span',
      r7HeatCellsIn(r5Tree).length === 0
      && r5Text(r5Tree).includes('所选区间内没有可展示的日期')
      && r7PastHint.includes(r6FmtInput(r6MonthsAgo(12))) && r7PastHint.includes(r6FmtInput(r6Sod))
      && /fallback\.mode === 'local'\s*\?\s*\{ from: 0, to: 0, clamped: false \}/.test(clientSrc),
      JSON.stringify({ cells: r7HeatCellsIn(r5Tree).length, hint: r7PastHint }))
  }

  {
    // ② 点击不塌缩（↔ F1b）：旧 Host 下点击某日格 → 顶部筛选收窄 → Host 只回 1 天窗口，
    //    日级缓存保留此前覆盖，热力图仍展示原来的宽窗口（此前会塌缩成 1 格）。
    const r7HeatCellsIn = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r7RequestDays = Math.round((r6Tomorrow - r6MonthsAgo(3)) / 86400e3)
    const r7FirstDayKey = r6FmtInput(r6MonthsAgo(3))
    const r7WideFixture = r5Fixture(false, { from: r6MonthsAgo(12), to: r6Tomorrow, clamped: false })
    r7WideFixture.heatmap = [{ d: r7FirstDayKey, tokens: 500, requests: 2 }]
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r7WideFixture)
    const r7BeforeClick = r7HeatCellsIn(r5Tree).length
    // 旧 Host：点击后按新的顶部筛选只回当天窗口（并用空数组模拟该窗口内无数据）
    r5State.fixture = { ...r7WideFixture, heatmap: [], heatmapWindow: { from: r6Sod, to: r6Tomorrow, clamped: false } }
    r5Click(r7HeatCellsIn(r5Tree)[0])
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7AfterCells = r7HeatCellsIn(r5Tree)
    const r7AfterDayCells = r7AfterCells.filter((cell) => String(cell.props['aria-label']).startsWith(r7FirstDayKey))
    const r7AfterUrl = r6SnapshotUrl()
    check('client r7: clicking a heat cell on a stale Host keeps the wide grid (day cache, no collapse)',
      r7RequestDays > 1
      && r7BeforeClick === r7RequestDays
      && r7AfterCells.length === r7RequestDays
      // 点击日前一天的数据来自缓存（新快照窗口里没有它）→ 仍着色为最高档
      && r7AfterDayCells.length === 1 && String(r7AfterDayCells[0].props.fill) === 'var(--uq-heat-10)'
      && r5Text(r5Tree).includes('仅提供') === false
      && r6Param(r7AfterUrl, 'from') === new Date(r7FirstDayKey + 'T00:00:00').getTime()
      && r6Param(r7AfterUrl, 'to') === new Date(r7FirstDayKey + 'T00:00:00').getTime() + 86400e3,
      JSON.stringify({
        requestDays: r7RequestDays, before: r7BeforeClick, after: r7AfterCells.length,
        dayCells: r7AfterDayCells.length, fill: r7AfterDayCells[0]?.props.fill, url: r7AfterUrl,
      }))
  }

  {
    // ② 切片 + 补零：旧 Host 返回的条目跨到请求窗口外 → 只取窗口内那一天着色，
    //    窗口外的日期不铺格，其余日格补零（不填色）。
    const r7HeatCellsIn = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r7TodayKey = r6FmtInput(r6Sod)
    const r7OutKey = r6FmtInput(r6MonthsAgo(12))
    const r7SliceFixture = r5Fixture(false, { from: r6MonthsAgo(12), to: r6Tomorrow, clamped: false })
    r7SliceFixture.heatmap = [
      { d: r7TodayKey, tokens: 4321, requests: 3 },
      { d: r7OutKey, tokens: 999, requests: 9 },
    ]
    r5StorageData.clear()
    r5Tree = await r5Mount(r7SliceFixture)
    const r7SliceCells = r7HeatCellsIn(r5Tree)
    const r7TodayCell = r7SliceCells.find((cell) => String(cell.props['aria-label']).startsWith(r7TodayKey))
    const r7OutCell = r7SliceCells.find((cell) => String(cell.props['aria-label']).startsWith(r7OutKey))
    const r7FilledCells = r7SliceCells.filter((cell) => String(cell.props.fill).startsWith('var(--uq-heat-'))
    check('client r7: local fallback slices the returned series to the requested window and zero-pads the rest',
      r7TodayCell !== undefined && String(r7TodayCell.props.fill) === 'var(--uq-heat-10)'
      && r7OutCell === undefined
      && r7SliceCells.length === Math.round((r6Tomorrow - r6MonthsAgo(3)) / 86400e3)
      && r7FilledCells.length === 1,
      JSON.stringify({
        cells: r7SliceCells.length, filled: r7FilledCells.length,
        todayFill: r7TodayCell?.props.fill, outsideRendered: r7OutCell !== undefined,
      }))
  }

  {
    // ④ 列宽固定：table-layout:fixed + <colgroup> 像素列宽；展开/收起前后列宽数组完全相等。
    const r7ColWidthsOf = (table) => {
      if (table === undefined) return []
      const group = r5All(table).find((node) => node.tag === 'colgroup')
      return group === undefined ? [] : (group.children ?? [])
        .filter((node) => node.tag === 'col')
        .map((node) => node.props.style?.width)
    }
    const r7TableWith = (tree, ...texts) => r5All(tree).find((node) => node.tag === 'table'
      && texts.every((text) => r5Text(node).includes(text)))
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    r5Tree = await r5ClickText(r5Tree, '按对话')
    const r7SessionWidthsBefore = r7ColWidthsOf(r7TableWith(r5Tree, '开始时间', '缓存命中'))
    /** 列宽合计（"280px" → 280），用于校验整表不超出内容区。 */
    const sumWidths = (widths) => widths.reduce((total, width) => total + Number.parseInt(String(width), 10), 0)
    r5Click(r5Rows(r5Tree)[0])
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7SessionTable = r7TableWith(r5Tree, '开始时间', '缓存命中')
    const r7SessionWidthsAfter = r7ColWidthsOf(r7SessionTable)
    const r7SessionSubRows = r5All(r5Tree).filter((node) => node.tag === 'tr'
      && String(node.props.className ?? '').includes('uq-sub-row'))
    r5Tree = await r5ClickText(r5Tree, '按天')
    const r7DayTable = r7TableWith(r5Tree, '请求数', '缓存命中')
    const r7DayWidthsBefore = r7ColWidthsOf(r7DayTable)
    r5Click(r5Rows(r5Tree)[0])
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7DayWidthsAfter = r7ColWidthsOf(r7TableWith(r5Tree, '请求数', '缓存命中'))
    r5Tree = await r5ClickText(r5Tree, '会话树')
    const r7TreeTable = r7TableWith(r5Tree, '合计（含子对话）', '轮次')
    const r7TreeWidthsBefore = r7ColWidthsOf(r7TreeTable)
    r5Click(r5Rows(r5Tree)[0])
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7TreeWidthsAfter = r7ColWidthsOf(r7TableWith(r5Tree, '合计（含子对话）', '轮次'))
    const r7TreeRowsExpanded = r5Rows(r5Tree).length
    check('client r7: fixed column widths (table-layout:fixed + colgroup) stay identical across expand/collapse',
      JSON.stringify(r7SessionWidthsBefore) === JSON.stringify(r7SessionWidthsAfter)
      && JSON.stringify(r7DayWidthsBefore) === JSON.stringify(r7DayWidthsAfter)
      && JSON.stringify(r7TreeWidthsBefore) === JSON.stringify(r7TreeWidthsAfter)
      && r7SessionWidthsBefore.length === 8 && r7DayWidthsBefore.length === 6 && r7TreeWidthsBefore.length === 8
      && [...r7SessionWidthsBefore, ...r7DayWidthsBefore, ...r7TreeWidthsBefore]
        .every((width) => /^\d+px$/.test(String(width)))
      // 展开确实发生了（会话维度多出模型子行、会话树多出子行），但列宽一字未动
      && r7SessionSubRows.length === 1 && r7TreeRowsExpanded === 2
      && [r7SessionTable, r7DayTable, r7TreeTable]
        .every((table) => String(table.props.className).includes('uq-table-fixed'))
      && /\.uq-table-fixed \{ table-layout: fixed/.test(clientSrc)
      && clientSrc.includes('fixedColgroup(columns)') && clientSrc.includes('TREE_COLUMNS.map((column) => h(\'col\'')
      // 第十八轮：两张 8 列表都必须装进内容区（约 1046px），否则最后一列「结束时间」被裁。
      // 名称列也必须一致，否则切标签时列位置会跳。
      && sumWidths(r7SessionWidthsBefore) <= 1010
      && sumWidths(r7TreeWidthsBefore) <= 1010
      && r7SessionWidthsBefore[0] === r7TreeWidthsBefore[0]
      && sumWidths(r7TreeWidthsBefore.slice(-2)) === 260,
      JSON.stringify({
        session: [r7SessionWidthsBefore, r7SessionWidthsAfter], day: [r7DayWidthsBefore, r7DayWidthsAfter],
        tree: [r7TreeWidthsBefore, r7TreeWidthsAfter], sessionSubRows: r7SessionSubRows.length, treeRows: r7TreeRowsExpanded,
      }))
  }

  {
    // ⑤ token 单位：K/M 紧凑 + 精确千分位；请求数/轮次/步骤等计数保持原样。
    const r7TrimSrc = (() => {
      const at = clientSrc.indexOf('const trimTrailingZero = (text) =>')
      if (at < 0) return ''
      const end = clientSrc.indexOf('\n', at)
      return clientSrc.slice(at, end < 0 ? clientSrc.length : end)
    })()
    const r7CompactSrc = r5ArrowDecl('const fmtTokensCompact = (value) => {')
    const r7ExactSrc = r5ArrowDecl('const fmtExact = (value) => {')
    let r7Compact
    let r7Exact
    let r7FormatError = ''
    try {
      const helpers = new Function(r7TrimSrc + '\n' + r7CompactSrc + '\n' + r7ExactSrc
        + '\nreturn { fmtTokensCompact, fmtExact }')()
      r7Compact = helpers.fmtTokensCompact
      r7Exact = helpers.fmtExact
    } catch (error) {
      r7FormatError = String(error?.message ?? error)
    }
    const r7Formatted = r7FormatError === '' ? {
      zero: r7Compact(0), plain: r7Compact(999), k: r7Compact(1234), k12: r7Compact(12345),
      k999: r7Compact(999000), kMax: r7Compact(999949),
      // 第七轮修复（↔ F3）：四舍五入后到 1000 必须进位到 M，不能出现 1000.0K / 无意义 .0
      kCarry: r7Compact(999950), k999999: r7Compact(999999), oneM: r7Compact(1000000),
      m: r7Compact(1234567), m12: r7Compact(1200000), m34: r7Compact(3400000), mBig: r7Compact(1200000000),
      mMax: r7Compact(999999999), twelveM: r7Compact(12500000),
      // 第十轮：新增 B 档，并沿用「四舍五入后满 1000 进位到下一单位」的规则。
      mJust: r7Compact(999949999), bCarry: r7Compact(999950000), bBig: r7Compact(9876543210),
      missing: r7Compact(undefined), exact: r7Exact(1234567), exactSmall: r7Exact(830), exactMissing: r7Exact(undefined),
    } : {}
    const r7ExactBig = (1234567).toLocaleString()
    const r7BigFixture = r5Fixture()
    r7BigFixture.kpi.total = { requests: 7, input: 1234567, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, tokens: 1234567 }
    r5StorageData.clear()
    r5Tree = await r5Mount(r7BigFixture)
    const r7CardValues = r5All(r5Tree)
      .filter((node) => node.tag === 'div' && String(node.props.className ?? '') === 'uq-card-value')
      .map((node) => ({ text: r5Text(node), title: node.props.title }))
    const r7TotalCard = r7CardValues.find((entry) => entry.text === '1.2M')
    r5Tree = await r5ClickText(r5Tree, '按天')
    const r7DayCells = r5Cells(r5Rows(r5Tree)[0])
    const r7TokensCell = r7DayCells[2]
    const r7CacheCell = r7DayCells[3]
    const r7RequestsCell = r7DayCells[1]
    check('client r7: token values render K/M/B with the exact thousands value in title (counts stay exact)',
      r7FormatError === ''
      && r7Formatted.zero === '0' && r7Formatted.plain === '999' && r7Formatted.k === '1.2K' && r7Formatted.k12 === '12.3K'
      && r7Formatted.k999 === '999K' && r7Formatted.kMax === '999.9K'
      // 999,950 → 1M（进位到下一单位）、999,999 → 1M、1,000,000 → 1M
      && r7Formatted.kCarry === '1M' && r7Formatted.k999999 === '1M' && r7Formatted.oneM === '1M'
      && r7Formatted.m === '1.2M' && r7Formatted.m12 === '1.2M' && r7Formatted.m34 === '3.4M'
      // 第十轮：M 档上限 999.9M，再进位就是 B 档；1.2e9 不再显示 1200M 而是 1.2B
      && r7Formatted.mJust === '999.9M' && r7Formatted.mBig === '1.2B' && r7Formatted.mMax === '1B'
      && r7Formatted.bCarry === '1B' && r7Formatted.bBig === '9.9B' && r7Formatted.twelveM === '12.5M'
      && r7Formatted.missing === '—'
      && r7Formatted.exact === r7ExactBig && r7Formatted.exactSmall === '830' && r7Formatted.exactMissing === '—'
      && r7TotalCard !== undefined && r7TotalCard.title === r7ExactBig
      // 830 token → 原样 830；title 千分位精确值；请求数仍走 fmt（精确计数）
      && r5Text(r7TokensCell) === '830' && r7TokensCell.props.title === '830'
      && r5Text(r7CacheCell) === '300' && r7CacheCell.props.title === '300'
      && r5Text(r7RequestsCell) === '2'
      // 图表轴：紧凑刻度 + aria-label 精确值（第七轮修复：SVG 的 title 属性不显示提示）
      && clientSrc.includes('format: fmtTokensCompact') && clientSrc.includes("'aria-label': fmtExact(max * fraction)")
      && !clientSrc.includes('title: fmtExact(max * fraction)')
      && clientSrc.includes('fmtTokensCompact(total)'),
      r7FormatError !== '' ? r7FormatError : JSON.stringify({
        r7Formatted, totalCard: r7TotalCard, tokens: r5Text(r7TokensCell), tokensTitle: r7TokensCell?.props.title,
        cache: r5Text(r7CacheCell), requests: r5Text(r7RequestsCell),
      }))
  }

  {
    // ⑤ 饼图圆心合计也走 K/M（补一个模型桶让饼图有扇区）；第七轮修复（↔ RA-F1/F5）：
    //    圆心 aria-label 带精确值、悬停有浮层；扇区浮层同时给括号精确值。
    const r7PieFixture = r5Fixture()
    r7PieFixture.dimensions.model = [
      r5Row('model-a', 'model-a', [r5Model('model-a', r5Bucket(1234567, 0, 0))]),
    ]
    const r7PieExact = (1234567).toLocaleString()
    r5StorageData.clear()
    r5Tree = await r5Mount(r7PieFixture)
    r5Tree = await r5ClickText(r5Tree, '饼图')
    const r7PieSvg = r6SvgOf(r5Tree, '饼图')
    const r7PieTexts = r7PieSvg === undefined ? []
      : r5All(r7PieSvg).filter((node) => node.tag === 'text').map((node) => r5Text(node))
    const r7PieCenter = r7PieSvg === undefined ? undefined
      : r5All(r7PieSvg).find((node) => node.tag === 'text' && r5Text(node) === '1.2M')
    const r7PieSlice = r7PieSvg === undefined ? undefined
      : r5All(r7PieSvg).find((node) => (node.tag === 'circle' || node.tag === 'path')
        && String(node.props['aria-label'] ?? '').includes(r7PieExact))
    if (r7PieCenter !== undefined && typeof r7PieCenter.props.onMouseMove === 'function') {
      r7PieCenter.props.onMouseMove({ clientX: 200, clientY: 100 })
      r5Tree = await r5Settle(r5Page, r5Props)
    }
    const r7PieTip = r6TipOf(r5Tree)
    const r7PieTipRows = r6RowsOf(r7PieTip)
    const r7PieTipExact = r7PieTipRows.length === 0 ? ''
      : r5All(r7PieTipRows[0]).filter((node) => String(node.props?.className ?? '') === 'uq-tip-exact').map((node) => r5Text(node)).join('')
    const r7PieTipText = r7PieTipRows.length === 0 ? '' : r5Text(r7PieTipRows[0])
    check('client r7: pie chart centre total uses K/M and exposes the exact value (aria only, not in the tip)',
      r7PieSvg !== undefined && r7PieTexts.includes('1.2M') && r7PieTexts.includes('合计')
      && r7PieCenter !== undefined && String(r7PieCenter.props['aria-label']).includes(r7PieExact)
      && r7PieSlice !== undefined
      && r7PieTip !== undefined && r7PieTipRows.length === 2
      // 第二十一轮：浮层里只给换算值，精确值留在 aria-label 上
      && r7PieTipExact === '' && r7PieTipText.includes('1.2M') && !r7PieTipText.includes(r7PieExact),
      JSON.stringify({
        texts: r7PieTexts, center: r7PieCenter?.props['aria-label'], slice: r7PieSlice?.props['aria-label'],
        rows: r7PieTipRows.length, tipExact: r7PieTipExact, tipText: r7PieTipText,
      }))
  }

  {
    // RA-F1：浮层里出现千分位精确值（不是只写在不显示的 title 上），四处图表都要覆盖——
    // 柱（合计 + 模型行）、折线、饼（扇区行）、热力图；图形元素另带含精确值的 aria-label。
    const r7ExactBig = (1234567).toLocaleString()
    const r7BigDay = (() => {
      const fixture = r5Fixture()
      fixture.dimensions.day = [r5Row('2026-11-24', '2026-11-24', [r5Model('model-a', r5Bucket(1234567, 0, 0))])]
      return fixture
    })()
    const r7ExactSpansIn = (row) => (row === undefined ? [] : r5All(row)
      .filter((node) => String(node.props?.className ?? '') === 'uq-tip-exact')
      .map((node) => r5Text(node)))
    const r7RowTexts = (row) => (row === undefined ? '' : r5Text(row))
    r5StorageData.clear()
    r5Tree = await r5Mount(r7BigDay)
    const r7BarHoverBig = r6Hoverables(r5Tree, '柱状图')
    r7BarHoverBig[r7BarHoverBig.length - 1].props.onMouseMove({ clientX: 120, clientY: 80 })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7BarTipRowsBig = r6RowsOf(r6TipOf(r5Tree))
    const r7BarTotalExact = r7ExactSpansIn(r7BarTipRowsBig[0])
    const r7BarModelExact = r7ExactSpansIn(r7BarTipRowsBig[1])
    const r7BarSegmentAria = r6SvgOf(r5Tree, '柱状图') === undefined ? ''
      : r5All(r6SvgOf(r5Tree, '柱状图'))
        .filter((node) => node.tag === 'rect' && String(node.props['aria-label'] ?? '').includes('model-a'))
        .map((node) => String(node.props['aria-label'])).join(' | ')
    // 折线
    r5StorageData.clear()
    r5Tree = await r5Mount(r7BigDay)
    r5Tree = await r5ClickText(r5Tree, '折线图')
    const r7LineHover = r6Hoverables(r5Tree, '折线图')
    r7LineHover[0].props.onMouseMove({ clientX: 120, clientY: 80 })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7LineTipRows = r6RowsOf(r6TipOf(r5Tree))
    const r7LineExact = r7ExactSpansIn(r7LineTipRows[1])
    const r7LineDotAria = String(r7LineHover[0].props['aria-label'] ?? '')
    // 热力图（窗口与请求一致：走快照路径；把当天 token 设成同一个大数）
    const r7BigHeat = r5Fixture()
    r7BigHeat.heatmap = [{ d: r6FmtInput(r6Sod), tokens: 1234567, requests: 4 }]
    r5StorageData.clear()
    r5Tree = await r5Mount(r7BigHeat)
    const r7HeatHoverBig = r6Hoverables(r5Tree, '用量热力图')
    const r7TodayHeatCell = r7HeatHoverBig.find((node) => String(node.props['aria-label'] ?? '').startsWith(r6FmtInput(r6Sod)))
    r7TodayHeatCell.props.onMouseMove({ clientX: 60, clientY: 40 })
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7HeatTipRowsBig = r6RowsOf(r6TipOf(r5Tree))
    const r7HeatExact = r7ExactSpansIn(r7HeatTipRowsBig[0])
    // 图例（阈值 >999）：档位 title/aria 与可见档位行的 hover title 都要能读到千分位精确值，
    // 可见行本身仍是紧凑值（不拥挤）。
    const r7LegendNodes = r5All(r5Tree).filter((node) => String(node.props?.className ?? '') === 'uq-heat-legend-item'
      && typeof node.props?.title === 'string')
    // 只取「有 token 区间」的档位项（无色项/不可达档的「暂无数据」没有逗号，不参与精确值断言）
    const r7LegendPairs = r7LegendNodes
      .map((node) => ({ title: String(node.props.title), aria: String(node.props['aria-label'] ?? '') }))
      .filter((entry) => entry.title.includes('tokens'))
    check('client t21: chart/heatmap tooltips show ONLY the compact token value (no inline exact value)',
      r7BarTipRowsBig.length === 2
      && r7RowTexts(r7BarTipRowsBig[0]).includes('1.2M') && r7BarTotalExact.length === 0
      && r7RowTexts(r7BarTipRowsBig[1]).includes('1.2M') && r7BarModelExact.length === 0
      // 精确值仍保留在 svg 图元的 aria-label 上（读屏可读），只是不再画在浮层里
      && r7BarSegmentAria.includes(r7ExactBig)
      && r7LineTipRows.length === 2 && r7LineExact.length === 0
      && r7LineDotAria.includes(r7ExactBig)
      && r7HeatTipRowsBig.length === 3 && r7HeatExact.length === 0
      // 浮层正文里不再出现千分位原值
      && !r7RowTexts(r7BarTipRowsBig[0]).includes(r7ExactBig)
      && !r7RowTexts(r7HeatTipRowsBig[0]).includes(r7ExactBig)
      // 阈值 >999 的图例：title 带千分位精确区间、aria-label 与 title 一致
      && r7LegendPairs.length === 2 && r7LegendPairs.every((entry) => entry.title.includes(',') && entry.title.includes('（'))
      && r7LegendPairs.every((entry) => entry.aria === entry.title)
      && clientSrc.includes('const tipTokenRow = (t, label, value) => ({'),
      JSON.stringify({
        barText: r7BarTipRowsBig.map((row) => r7RowTexts(row)), barExact: [r7BarTotalExact, r7BarModelExact],
        barAria: r7BarSegmentAria, lineExact: r7LineExact, lineAria: r7LineDotAria, heatExact: r7HeatExact,
        legendTitles: r7LegendPairs.map((entry) => entry.title),
      }))
  }

  {
    // RA-F2/t7（第十一轮更新）：热力图图例各档的 title/aria 带千分位精确区间——
    // 这是档位区间**唯一**的说明途径（原先那行可见的「档位：…」已按要求移除）。
    const r7LevelSrc = r5ArrowDecl('const heatLevelTextOf = (t, bounds, level) => {')
    const r7RangeSrc = r5ArrowDecl('const heatLevelRangeOf = (bounds, level) => {')
    const r7T = (key, params) => {
      const dict = {
        heatNoData: '暂无数据', heatRange: '{from}–{to} tokens', heatRangeTop: '{from} tokens 及以上',
        heatLevelLabel: '第 {n} 档：{range}', parenOpen: '（', parenClose: '）',
      }
      const raw = dict[key] ?? key
      return String(raw).replace(/\{([A-Za-z0-9_]+)\}/g, (match, name) => (params?.[name] !== undefined ? String(params[name]) : match))
    }
    let r7Level = {}
    let r7LevelError = ''
    try {
      const helpers = new Function('fmtTokensCompact', 'fmtExact', 'trimTrailingZero', 'HEAT_LEVELS',
        r7RangeSrc + '\n' + r7LevelSrc + '\nreturn { heatLevelTextOf }')(
        (value) => (value >= 1e6 ? '1.2M' : value >= 1000 ? Math.round(value / 100) / 10 + 'K' : String(value)),
        (value) => Math.round(value).toLocaleString(),
        (text) => (text.endsWith('.0') ? text.slice(0, -2) : text),
        10,
      )
      // 第十一轮：阈值结构改为 {thresholds}（9 个十分位阈值），换算出 10 档区间。
      const bounds = { thresholds: [12345, 20000, 30000, 40000, 50000, 60000, 70000, 80000, 90000] }
      r7Level = {
        first: helpers.heatLevelTextOf(r7T, bounds, 1),
        top: helpers.heatLevelTextOf(r7T, bounds, 10),
        small: helpers.heatLevelTextOf(r7T, { thresholds: [5, 10, 20, 30, 40, 50, 60, 70, 80] }, 1),
      }
    } catch (error) {
      r7LevelError = String(error?.message || error)
    }
    check('client r11: heat legend swatch titles carry the exact token band (only place it is explained)',
      r7LevelError === ''
      // 档位 title/aria：紧凑区间 + 括号精确区间（阈值 >999 → 精确值带千分位）
      && r7Level.first.includes('12.3K') && r7Level.first.includes('（1–12,344）')
      && r7Level.top.includes('90K tokens 及以上') && r7Level.top.includes('（90,000+）')
      // 小数值时紧凑 = 精确，不叠加括号
      && !r7Level.small.includes('（') && r7Level.small.includes('1–4')
      && clientSrc.includes('const exactRange = range.to === undefined')
      // 可见的档位文字行已移除：不再有这一行的渲染与文案
      && !clientSrc.includes('heatBands') && !clientSrc.includes('uq-heat-bands'),
      r7LevelError !== '' ? r7LevelError : JSON.stringify(r7Level))
  }

  {
    // F6：加宽柱状图用独立中性 class（不再借用 .uq-heat-svg），共用定宽 SVG 规则。
    const r7WideFixture = r5Fixture()
    r7WideFixture.dimensions.day = Array.from({ length: 120 }, (_, index) => r5Row(
      `2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
      `2026-01-${String((index % 28) + 1).padStart(2, '0')}`,
      [r5Model('model-a', r5Bucket(10, 0, 0))],
    ))
    r5StorageData.clear()
    r5Tree = await r5Mount(r7WideFixture)
    const r7WideSvg = r6SvgOf(r5Tree, '柱状图')
    const r7WideClass = String(r7WideSvg?.props.className ?? '')
    const r7HeatSvg = r6SvgOf(r5Tree, '用量热力图')
    const r7HeatClass = String(r7HeatSvg?.props.className ?? '')
    check('client r7 repair: the widened bar chart uses its own neutral class instead of the heatmap one',
      r7WideSvg !== undefined && r7WideSvg.props.width > 720
      && r7WideClass.includes('uq-chart-wide') && r7WideClass.includes('uq-chart')
      && !r7WideClass.includes('uq-heat-svg')
      && r7HeatSvg !== undefined && r7HeatClass.includes('uq-heat-svg') && !r7HeatClass.includes('uq-chart-wide')
      && /\.uq-chart-wide, \.uq-heat-svg \{[^}]*display: block/.test(clientSrc)
      && /\.uq-chart-wide, \.uq-heat-svg \{[^}]*max-width: none/.test(clientSrc)
      && /\.uq-chart-wide, \.uq-heat-svg \{[^}]*overflow: visible/.test(clientSrc)
      && /\.uq-chart-wide \{ width: auto/.test(clientSrc),
      JSON.stringify({ wideWidth: r7WideSvg?.props.width, wideClass: r7WideClass, heatClass: r7HeatClass }))
  }

  {
    // ⑥ 格子尺寸按窗口天数分档（纯函数）：区间越短格子越大，间距/圆角/行高同档。
    const r7TiersSrc = (() => {
      const start = clientSrc.indexOf('const HEAT_SIZE_TIERS = [')
      if (start < 0) return ''
      const end = clientSrc.indexOf(']', start)
      return end < 0 ? '' : clientSrc.slice(start, end + 1)
    })()
    const r7TierSrc = r5ArrowDecl('const heatSizeTierOf = (dayCount) => {')
    let r7TierOf
    let r7TierError = ''
    try {
      const tiers = new Function(r7TiersSrc + '\nreturn HEAT_SIZE_TIERS')()
      r7TierOf = new Function('HEAT_SIZE_TIERS', 'finiteOr', r7TierSrc + '\nreturn heatSizeTierOf')(tiers, r5FiniteOr)
    } catch (error) {
      r7TierError = String(error?.message ?? error)
    }
    const r7TierMapping = r7TierOf === undefined ? [] : [1, 7, 35, 36, 100, 101, 200, 201, 366]
      .map((days) => ({ days, ...r7TierOf(days) }))
    const r7TierCells = r7TierMapping.map((entry) => entry.cell)
    const r7TierMonotonic = r7TierCells.every((cell, index) => index === 0 || cell <= r7TierCells[index - 1])
    check('client r7: heat cell size shrinks in tiers as the window grows (pitch/rx follow)',
      r7TierError === ''
      && JSON.stringify(r7TierCells) === JSON.stringify([20, 20, 20, 18, 18, 16, 16, 13, 13])
      && r7TierMapping.every((entry) => entry.pitch === entry.cell + (entry.cell >= 20 ? 3 : 2))
      && r7TierMapping.every((entry) => entry.rx === (entry.cell >= 14 ? 3 : 2))
      // 第十轮：最小档也至少 11px（原 8px 在一年视图里太小）。
      && Math.min(...r7TierCells) >= 11
      && r7TierMonotonic
      && /const metrics = heatSizeTierOf\(days.length\)/.test(clientSrc)
      && clientSrc.includes('height: HEAT_TOP + 7 * metrics.pitch + 4')
      && clientSrc.includes('width: metrics.cell, height: metrics.cell, rx: metrics.rx'),
      r7TierError !== '' ? r7TierError : JSON.stringify(r7TierMapping))
  }

  {
    // ⑥ 渲染层：近三月窗口取 18px 档、行高按同档 pitch；单日窗口放大到 20px 档。
    const r7HeatCellsIn = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r7ExpectedDays = Math.round((r6Tomorrow - r6MonthsAgo(3)) / 86400e3)
    r5StorageData.clear()
    r5Tree = await r5Mount(r5Fixture())
    const r7QuarterCells = r7HeatCellsIn(r5Tree)
    const r7QuarterSvg = r6SvgOf(r5Tree, '用量热力图')
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '自定义'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7OneDayCells = r7HeatCellsIn(r5Tree)
    check('client r7: a one-day heat window renders one 20px cell while the quarter window uses the 18px tier',
      r7ExpectedDays > 1
      && r7QuarterCells.length === r7ExpectedDays
      && r7QuarterCells.every((cell) => cell.props.width === 18 && cell.props.height === 18)
      && r7QuarterSvg.props.height === 20 + 7 * 20 + 4
      && r7OneDayCells.length === 1
      && r7OneDayCells[0].props.width === 20 && r7OneDayCells[0].props.height === 20,
      JSON.stringify({
        expectedDays: r7ExpectedDays, quarter: r7QuarterCells.length,
        quarterWidth: r7QuarterCells[0]?.props.width, quarterHeight: r7QuarterSvg?.props.height,
        oneDay: r7OneDayCells.length, oneDayWidth: r7OneDayCells[0]?.props.width,
      }))
  }

  {
    // ⑦ 点击日格：顶部时间筛选切到该日（自定义单日半开区间）→ 明细随该日刷新。
    const r7HeatCellsAll = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r7HeatCellIn = (tree) => r7HeatCellsAll(tree)[0]
    const r7ActiveTopPreset = (tree) => {
      const bar = r5All(tree).find((node) => node.tag === 'div' && String(node.props.className ?? '') === 'uq-timebar')
      if (bar === undefined) return ''
      const active = r5ByTag(bar, 'button').find((node) => String(node.props.className ?? '').includes('uq-tab-active'))
      return active === undefined ? '' : r5Text(active).trim()
    }
    const r7DateInputsIn = (tree) => r5All(tree).filter((node) => node.tag === 'input' && node.props.type === 'date')
    const r7DayOfLabel = (node) => (/^\d{4}-\d{2}-\d{2}/.exec(String(node.props['aria-label'] ?? '')) ?? [''])[0]
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    const r7Cell = r7HeatCellIn(r5Tree)
    const r7CellLabel = String(r7Cell.props['aria-label'])
    const r7DayKey = r7DayOfLabel(r7Cell)
    const r7DayFrom = new Date(r7DayKey + 'T00:00:00').getTime()
    const r7GridHint = r5All(r5Tree).find((node) => node.tag === 'p'
      && String(node.props.className ?? '').includes('uq-heat-grid-hint'))
    r5Click(r7Cell)
    r5Tree = await r5Settle(r5Page, r5Props)
    const r7ClickUrl = r6SnapshotUrl()
    const r7ClickInputs = r7DateInputsIn(r5Tree).map((node) => node.props.value)
    const r7ClickStored = JSON.parse(r5StorageData.get('dsh-usage-quota:timeRange'))
    check('client r7: clicking a heat cell applies that day as the top time range',
      /^\d{4}-\d{2}-\d{2}$/.test(String(r7DayKey))
      && r7Cell.props.role === 'button'
      // 格子 aria-label 只放日期/Token/请求（键盘用法由网格说明行交代）
      && r7CellLabel.includes(r7DayKey) && r7CellLabel.includes('Token') && r7CellLabel.includes('请求')
      && !r7CellLabel.includes('回车')
      // 网格底部说明行：鼠标点击 + 方向键 + 回车三种用法
      && r7GridHint !== undefined && r5Text(r7GridHint).includes('点击格子')
      && r5Text(r7GridHint).includes('方向键') && r5Text(r7GridHint).includes('回车')
      && r7ActiveTopPreset(r5Tree) === '自定义'
      && JSON.stringify(r7ClickInputs) === JSON.stringify([r7DayKey, r7DayKey])
      && r6Param(r7ClickUrl, 'from') === r7DayFrom && r6Param(r7ClickUrl, 'to') === r7DayFrom + 86400e3
      && r7ClickStored?.preset === 'custom'
      && /\.uq-heat-cell \{ cursor: pointer/.test(clientSrc)
      && /\.uq-heat-cell:hover/.test(clientSrc)
      && /\.uq-heat-cell:focus-visible \{[^}]*drop-shadow/.test(clientSrc)
      && r6DictBody('zh').includes('heatGridHint') && r6DictBody('en').includes('heatGridHint')
      && r6DictBody('zh').includes('heatCellLabel') && r6DictBody('en').includes('heatCellLabel'),
      JSON.stringify({
        dayKey: r7DayKey, label: r7CellLabel,
        gridHint: r7GridHint === undefined ? '' : r5Text(r7GridHint),
        active: r7ActiveTopPreset(r5Tree), inputs: r7ClickInputs, clickUrl: r7ClickUrl, stored: r7ClickStored,
      }))
  }

  {
    // ↕ RA2-F1：热力图网格单一 Tab 停靠点（roving tabindex）——仅焦点日 tabIndex=0，
    //   方向键 ←/→ 改一天、↑/↓ 改一周、Home/End 到首末、Enter/Space 应用焦点日；
    //   快照刷新后焦点日保持，越界时钳到窗口边缘。
    const r9HeatCells = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r9DayOf = (node) => String(node.props?.['data-day'] ?? '')
    const r9FocusStops = (tree) => r9HeatCells(tree).filter((cell) => cell.props.tabIndex === 0)
    const r9FocusDay = (tree) => {
      const stops = r9FocusStops(tree)
      return stops.length === 1 ? r9DayOf(stops[0]) : null
    }
    const r9Grid = (tree) => r6SvgOf(tree, '用量热力图')
    const r9Press = async (tree, key) => {
      r9Grid(tree).props.onKeyDown({ key, preventDefault() {} })
      return r5Settle(r5Page, r5Props)
    }
    const r9UrlFromTo = (url) => [r6Param(url, 'from'), r6Param(url, 'to')]
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    const r9Days = r9HeatCells(r5Tree).map(r9DayOf)
    const r9LabelsMatchData = r9HeatCells(r5Tree).every((cell) => String(cell.props['aria-label']).startsWith(r9DayOf(cell)))
    const r9Svg = r9Grid(r5Tree)
    const r9SvgLabel = String(r9Svg?.props['aria-label'] ?? '')
    const r9DefaultFocus = r9FocusDay(r5Tree)
    const r9DefaultStops = r9FocusStops(r5Tree).length
    const r9CellsAll = r9HeatCells(r5Tree).length
    const r9Yesterday = r6FmtInput(r6Sod - 86400e3)
    const r9WeekAgo = r6FmtInput(r6Sod - 7 * 86400e3)
    r5Tree = await r9Press(r5Tree, 'ArrowLeft')
    const r9AfterLeft = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'ArrowRight')
    const r9AfterRight = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'ArrowRight')
    const r9RightClamped = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'ArrowUp')
    const r9AfterUp = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'ArrowDown')
    const r9AfterDown = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'Home')
    const r9AfterHome = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'ArrowLeft')
    const r9HomeClamped = r9FocusDay(r5Tree)
    r5Tree = await r9Press(r5Tree, 'End')
    const r9AfterEnd = r9FocusDay(r5Tree)
    // Enter 应用焦点日（先把焦点移到首日）
    r5Tree = await r9Press(r5Tree, 'Home')
    const r9EnterDay = r9FocusDay(r5Tree)
    r5State.urls.length = 0
    r5Tree = await r9Press(r5Tree, 'Enter')
    const r9EnterUrl = r6SnapshotUrl()
    // Space 等价于 Enter（焦点移到末日）
    r5Tree = await r9Press(r5Tree, 'End')
    const r9SpaceDay = r9FocusDay(r5Tree)
    r5State.urls.length = 0
    r5Tree = await r9Press(r5Tree, ' ')
    const r9SpaceUrl = r6SnapshotUrl()
    const r9DayMs = 86400e3
    check('client r9: heat grid has exactly one Tab stop and arrow/Home/End move the roving focus',
      r9CellsAll > 8 && r9Days.length === r9CellsAll && r9LabelsMatchData
      // 默认焦点日 = 窗口内今天；且只有一个 tabIndex=0，其余 -1
      && r9DefaultFocus === r6FmtInput(r6Sod) && r9DefaultStops === 1
      && r9HeatCells(r5Tree).filter((cell) => cell.props.tabIndex === -1).length === r9CellsAll - 1
      // 容器：role=group + 含窗口范围的 aria-label + onKeyDown
      && String(r9Svg?.props.role) === 'group' && r9SvgLabel.includes(r9Days[0]) && r9SvgLabel.includes(r9Days[r9Days.length - 1])
      && typeof r9Svg?.props.onKeyDown === 'function'
      // ←/→ 改一天（末日再 → 钳住）；↑/↓ 改一周
      && r9AfterLeft === r9Yesterday && r9AfterRight === r6FmtInput(r6Sod) && r9RightClamped === r6FmtInput(r6Sod)
      && r9AfterUp === r9WeekAgo && r9AfterDown === r6FmtInput(r6Sod)
      // Home/End 到首末，越界钳住
      && r9AfterHome === r9Days[0] && r9HomeClamped === r9Days[0] && r9AfterEnd === r9Days[r9Days.length - 1]
      // Enter / Space 应用的是「焦点日」而不是别的格子
      && r9EnterDay === r9Days[0]
      && JSON.stringify(r9UrlFromTo(r9EnterUrl)) === JSON.stringify([
        new Date(r9EnterDay + 'T00:00:00').getTime(), new Date(r9EnterDay + 'T00:00:00').getTime() + r9DayMs,
      ])
      && r9SpaceDay === r9Days[r9Days.length - 1]
      && JSON.stringify(r9UrlFromTo(r9SpaceUrl)) === JSON.stringify([
        new Date(r9SpaceDay + 'T00:00:00').getTime(), new Date(r9SpaceDay + 'T00:00:00').getTime() + r9DayMs,
      ])
      && clientSrc.includes("'data-day': day.key")
      && clientSrc.includes('tabIndex: day.key === focusDayKey ? 0 : -1')
      && /const onGridKeyDown = \(event\) => \{/.test(clientSrc)
      && clientSrc.includes("key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : key === 'ArrowUp' ? -7 : key === 'ArrowDown' ? 7 : 0")
      && clientSrc.includes("grid.querySelector('[data-day=\"' + heatFocusDay + '\"]')"),
      JSON.stringify({
        days: r9Days.length, defaultFocus: r9DefaultFocus, stops: r9DefaultStops, svgLabel: r9SvgLabel,
        left: r9AfterLeft, right: r9AfterRight, rightClamped: r9RightClamped, up: r9AfterUp, down: r9AfterDown,
        home: r9AfterHome, homeClamped: r9HomeClamped, end: r9AfterEnd,
        enterDay: r9EnterDay, enterUrl: r9EnterUrl, spaceDay: r9SpaceDay, spaceUrl: r9SpaceUrl,
      }))
  }

  {
    // ↕ RA2-F1（续）：快照刷新后保持焦点日；原焦点日越界时钳到新窗口边缘。
    const r9HeatCells = (tree) => r5All(tree).filter((node) => node.tag === 'rect'
      && String(node.props.className ?? '') === 'uq-heat-cell')
    const r9DayOf = (node) => String(node.props?.['data-day'] ?? '')
    const r9FocusDay = (tree) => {
      const stops = r9HeatCells(tree).filter((cell) => cell.props.tabIndex === 0)
      return stops.length === 1 ? r9DayOf(stops[0]) : null
    }
    const r9Press = async (tree, key) => {
      r6SvgOf(tree, '用量热力图').props.onKeyDown({ key, preventDefault() {} })
      return r5Settle(r5Page, r5Props)
    }
    r5StorageData.clear()
    r5State.urls.length = 0
    r5Tree = await r5Mount(r5Fixture())
    const r9QuarterFirst = r9HeatCells(r5Tree).map(r9DayOf)[0]
    // 焦点移到窗口首日，再把热力图范围切到「当月」→ 新窗口不含原焦点日 → 钳到新窗口首日
    r5Tree = await r9Press(r5Tree, 'Home')
    const r9BeforeClamp = r9FocusDay(r5Tree)
    r5State.urls.length = 0
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '当月'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r9ClampUrl = r6SnapshotUrl()
    const r9MonthFirst = r9HeatCells(r5Tree).map(r9DayOf)[0]
    const r9AfterClamp = r9FocusDay(r5Tree)
    // 再切「最近半年」：快照刷新但焦点日仍在窗口内 → 焦点日不变
    r5Tree = await r9Press(r5Tree, 'End')
    const r9Keep = r9FocusDay(r5Tree)
    r5State.urls.length = 0
    r5Click(r6ButtonIn(r5Tree, 'uq-heat-range-tabs', '最近半年'))
    r5Tree = await r5Settle(r5Page, r5Props)
    const r9KeepUrl = r6SnapshotUrl()
    const r9KeepAfter = r9FocusDay(r5Tree)
    const r9KeepStops = r9HeatCells(r5Tree).filter((cell) => cell.props.tabIndex === 0).length
    // 全新挂载 + 预置「历史自定义区间」（今天不在窗口）→ 默认焦点日 = 窗口最后一天
    r5StorageData.clear()
    r5StorageData.set('dsh-usage-quota:heatRange', JSON.stringify({
      preset: 'custom', from: r6FmtInput(r6MonthsAgo(3)), to: r6FmtInput(r6MonthsAgo(1)),
    }))
    r5Tree = await r5Mount(r5Fixture())
    const r9PastCells = r9HeatCells(r5Tree).map(r9DayOf)
    const r9PastFocus = r9FocusDay(r5Tree)
    check('client r9: roving focus survives a snapshot refresh and clamps into the new window',
      r9BeforeClamp === r9QuarterFirst
      && r9AfterClamp === r9MonthFirst && r9AfterClamp !== r9BeforeClamp
      && r6Param(r9ClampUrl, 'hfrom') === new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime()
      && r9Keep !== null && r9KeepAfter === r9Keep
      && r6Param(r9KeepUrl, 'hfrom') === r6MonthsAgo(6)
      && r9KeepStops === 1
      // 今天不在窗口（历史自定义区间）→ 默认焦点日取窗口最后一天，且仍只有一个 Tab 停靠点
      && r9PastCells.length > 1 && !r9PastCells.includes(r6FmtInput(r6Sod))
      && r9PastFocus === r9PastCells[r9PastCells.length - 1]
      && r9HeatCells(r5Tree).filter((cell) => cell.props.tabIndex === 0).length === 1,
      JSON.stringify({
        quarterFirst: r9QuarterFirst, beforeClamp: r9BeforeClamp, monthFirst: r9MonthFirst,
        afterClamp: r9AfterClamp, keep: r9Keep, keepAfter: r9KeepAfter, clampUrl: r9ClampUrl, keepUrl: r9KeepUrl,
        pastFocus: r9PastFocus, pastLast: r9PastCells[r9PastCells.length - 1], pastDays: r9PastCells.length,
      }))
  }
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)

