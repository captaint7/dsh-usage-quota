/**
 * One-shot ledger deduper for dsh-usage-quota.
 *
 * Removes byte-identical duplicate contribution lines produced by pre-1.0.1
 * restart re-folds: the first occurrence of every
 * (sessionId, seq, kind, time, d) key wins; hist markers and meta lines are
 * deduplicated by the same rule. The original file is backed up next to the
 * ledger before an atomic temp-file+rename rewrite.
 *
 * Usage: node test/dedupe-ledger.mjs [ledger-file]
 *   (default: the per-user data dir's ledger.jsonl)
 *
 * Run it while the plugin is removed or DSH is stopped, so no writer has the
 * file open for appends.
 */
import { copyFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const file = process.argv[2] ?? path.join(
  process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
  'dsh-usage-quota', 'ledger.jsonl',
)

const text = await readFile(file, 'utf8')
const rows = text.split('\n').filter((line) => line.trim() !== '')
const seen = new Set()
const kept = []
let duplicates = 0
let unreadable = 0
for (const raw of rows) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    unreadable += 1
    kept.push(raw)
    continue
  }
  const key = parsed?.meta === true || parsed?.hist === true
    ? `${parsed.sessionId}|${parsed.meta === true ? 'meta' : 'hist'}|${parsed.seq}|${parsed.title ?? ''}|${parsed.lastActive ?? ''}`
    : `${parsed?.sessionId}|${parsed?.seq}|${parsed?.kind}|${parsed?.time}|${JSON.stringify(parsed?.d ?? {})}`
  if (seen.has(key)) {
    duplicates += 1
    continue
  }
  seen.add(key)
  kept.push(raw)
}

const stamp = new Date().toISOString().replace(/[-:T]/g, '').replace(/\..+$/, '')
const backup = `${file}.bak-dedup-${stamp}`
await copyFile(file, backup)
const tmp = `${file}.dedup-tmp`
await mkdir(path.dirname(file), { recursive: true })
await writeFile(tmp, kept.join('\n') + '\n', 'utf8')
await rename(tmp, file)

console.log(JSON.stringify({
  file,
  backup,
  before: rows.length,
  after: kept.length,
  duplicatesRemoved: duplicates,
  unreadableKept: unreadable,
}, null, 2))
