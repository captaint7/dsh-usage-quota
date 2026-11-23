/**
 * Offline self-check for dsh-usage-quota: mounts the Host apply() on a stub
 * context, feeds synthetic session events, and asserts the fold, dedup,
 * durability (replayed ledger), provider inference, and the /usage handler.
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, foldEvent } from '../index.js'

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

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)

