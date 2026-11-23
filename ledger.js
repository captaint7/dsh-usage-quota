/**
 * Durable stores for dsh-usage-quota: one append-only JSONL ledger plus one
 * atomically written JSON config, both inside the plugin's own per-user data
 * directory. The plugin never opens, rewrites, or migrates any other plugin's
 * files (usage-stat, dsh-usage, token-metrics, session logs, …).
 */
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

export const LEDGER_VERSION = 1

/**
 * Default per-user data directory (survives plugin removal and DSH
 * reinstall): %LOCALAPPDATA%\dsh-usage-quota on Windows,
 * ~/Library/Application Support/dsh-usage-quota on macOS,
 * $XDG_DATA_HOME/dsh-usage-quota (or ~/.local/share) elsewhere.
 * DSH_USAGE_QUOTA_HOME overrides the whole directory.
 */
export function defaultDataDir() {
  if (typeof process.env.DSH_USAGE_QUOTA_HOME === 'string' && process.env.DSH_USAGE_QUOTA_HOME !== '') {
    return process.env.DSH_USAGE_QUOTA_HOME
  }
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'dsh-usage-quota')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'dsh-usage-quota')
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'dsh-usage-quota')
}

export function dataFiles(dir) {
  return {
    ledger: path.join(dir, 'ledger.jsonl'),
    config: path.join(dir, 'config.json'),
  }
}

/**
 * Replay persisted ledger lines.
 * @param {string} file absolute ledger path; a missing file is an empty ledger.
 * @param {(line: object) => void} applyLine receives each valid line:
 *   usage lines {sessionId, seq, time, provider, model, kind, d},
 *   {hist: true} markers, and {meta: true} session metadata lines.
 * @returns {Promise<{histSeq: Map<string, number>, lastSeq: Map<string, number>, skipped: number}>}
 *   histSeq: per-session backfill coverage markers; lastSeq: per-session
 *   highest seq carried by ANY usage line — the restart-safe watermark that
 *   covers events folded live (which write no markers).
 */
export async function loadLedger(file, applyLine) {
  const histSeq = new Map()
  const lastSeq = new Map()
  let skipped = 0
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return { histSeq, lastSeq, skipped }
    throw error
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '') continue
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      skipped += 1
      continue
    }
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== LEDGER_VERSION) {
      skipped += 1
      continue
    }
    if (parsed.hist === true) {
      if (typeof parsed.sessionId !== 'string' || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0) {
        skipped += 1
        continue
      }
      const prev = histSeq.get(parsed.sessionId) ?? -1
      if (parsed.seq > prev) histSeq.set(parsed.sessionId, parsed.seq)
      continue
    }
    if (parsed.meta === true) {
      if (typeof parsed.sessionId !== 'string') { skipped += 1; continue }
      applyLine(parsed)
      continue
    }
    if (typeof parsed.sessionId !== 'string'
      || !Number.isSafeInteger(parsed.seq) || parsed.seq < 0
      || typeof parsed.time !== 'number' || !Number.isFinite(parsed.time)
      || typeof parsed.provider !== 'string' || typeof parsed.model !== 'string'
      || typeof parsed.kind !== 'string'
      || parsed.d === null || typeof parsed.d !== 'object') {
      skipped += 1
      continue
    }
    applyLine(parsed)
    const prevLast = lastSeq.get(parsed.sessionId) ?? -1
    if (parsed.seq > prevLast) lastSeq.set(parsed.sessionId, parsed.seq)
  }
  return { histSeq, lastSeq, skipped }
}

/**
 * Serial append-only ledger writer; every line is durable when its append
 * resolves. The parent directory is created on demand.
 */
export function createLedgerWriter(file) {
  let queue = Promise.resolve()
  let dirReady = false
  const append = (line) => {
    const run = async () => {
      if (!dirReady) {
        await mkdir(path.dirname(file), { recursive: true })
        dirReady = true
      }
      await appendFile(file, JSON.stringify({ v: LEDGER_VERSION, ...line }) + '\n', 'utf8')
    }
    queue = queue.then(run, run)
    return queue
  }
  return {
    append,
    /** Await every queued append; failures surface to the caller that waits. */
    flush: () => queue,
  }
}

/** Empty plugin config: manual quota overrides + provider inference rules. */
export function emptyConfig() {
  return { version: 1, providers: {}, providerRules: [] }
}

/** Read config.json; any failure (missing, unreadable) yields the empty config. */
export async function loadConfig(file) {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return emptyConfig()
    return {
      version: 1,
      providers: parsed.providers !== null && typeof parsed.providers === 'object' ? parsed.providers : {},
      providerRules: Array.isArray(parsed.providerRules) ? parsed.providerRules : [],
    }
  } catch {
    return emptyConfig()
  }
}

/** Atomically write config.json (temp file + rename) so a crash never halves it. */
export async function saveConfig(file, config) {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  await writeFile(tmp, JSON.stringify(config, null, 2) + '\n', 'utf8')
  await rename(tmp, file)
}
