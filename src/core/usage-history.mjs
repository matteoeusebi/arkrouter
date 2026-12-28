// Past quota readings, kept so a job's real cost can be learned from how the numbers moved.
//
// Two sources: Arkrouter's own file (quota-history.jsonl, one line each time a number changes) and
// the series Orca keeps for its own charts, which is only read. Orca's series wins for a window it
// covers, because it is older; its file is internal to Orca, so anything unexpected in it is ignored.
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { orcaDir } from './paths.mjs'
import { DAY, isFiniteNumber, MINUTE } from './util.mjs'

export const USAGE_HISTORY_FILE = 'quota-history.jsonl'
const KEEP_MS = 35 * DAY
const MAX_BYTES = 4 * 1024 * 1024
/** Dollar credits move with every message: a change below this many points is not stored. */
const MIN_CHANGE = 0.5
const ORCA_LAG_MS = DAY

const ORCA_WINDOWS = {
  'claude|weekly': ['claude', 'weekly'],
  'claude|session': ['claude', 'session'],
  'codex|weekly': ['codex', 'weekly'],
  'codex|session': ['codex', 'session'],
  'grok|weekly': ['grok', 'weekly'],
  'antigravity|gemini-weekly': ['antigravity:gemini', 'weekly'],
  'antigravity|gemini-5h': ['antigravity:gemini', 'session'],
  'antigravity|3p-weekly': ['antigravity:other', 'weekly'],
  'antigravity|3p-5h': ['antigravity:other', 'session']
}

const keyOf = (point) => `${point.pool}|${point.window}`
const byTime = (a, b) => a.t - b.t

/** Orca's stored series (`orca-usage-readings.json`): times in seconds, one point per change. */
export function parseOrcaSeries(json) {
  const out = []
  for (const [key, series] of Object.entries(json?.series ?? {})) {
    const parts = key.split('|')
    const target = ORCA_WINDOWS[`${parts[1]}|${parts.at(-1)}`]
    if (parts[0] !== 'local' || !target || !isFiniteNumber(series?.windowMinutes) || !Array.isArray(series.points)) continue
    for (const point of series.points) {
      if (!Array.isArray(point)) continue
      const [at, used, resetsAt] = point
      if (!isFiniteNumber(at) || !isFiniteNumber(used) || !isFiniteNumber(resetsAt)) continue
      out.push({ pool: target[0], window: target[1], t: at * 1000, used, resetsAt: resetsAt * 1000, windowMs: series.windowMinutes * MINUTE })
    }
  }
  return out.sort(byTime)
}

function parseOwn(text) {
  const out = []
  for (const raw of text.split('\n')) {
    if (!raw) continue
    try {
      const point = JSON.parse(raw)
      if (typeof point.pool === 'string' && typeof point.window === 'string' && [point.t, point.used, point.resetsAt, point.windowMs].every(isFiniteNumber)) out.push(point)
    } catch { /* A line cut by a crash. */ }
  }
  return out.sort(byTime)
}

/** One source per window: Orca's while it is alive, else Arkrouter's own. They round differently, so they never mix. */
export function mergeHistory(own, orca) {
  const group = (points) => Map.groupBy(points, keyOf)
  const mine = group(own)
  const theirs = group(orca)
  const out = []
  for (const key of new Set([...mine.keys(), ...theirs.keys()])) {
    const a = mine.get(key) ?? []
    const b = theirs.get(key) ?? []
    out.push(...(b.length > 1 && b.at(-1).t >= (a.at(-1)?.t ?? 0) - ORCA_LAG_MS ? b : a))
  }
  return out.sort(byTime)
}

/** Every reading of the last weeks, oldest first. Never throws. */
export async function loadUsageHistory(dir, config, { home, now = Date.now(), platform = process.platform } = {}) {
  const read = (file) => readFile(file, 'utf8').catch(() => '')
  const orcaFile = home && config.sources.orca
    ? path.join(orcaDir(home, platform), 'orca-usage-readings.json') : null
  const [own, orca] = await Promise.all([read(path.join(dir, USAGE_HISTORY_FILE)), orcaFile ? read(orcaFile) : ''])
  let series = []
  try { series = parseOrcaSeries(JSON.parse(orca || '{}')) } catch { /* Not a file we know how to read. */ }
  return mergeHistory(parseOwn(own), series).filter((point) => point.t >= now - KEEP_MS)
}

/** Appends the readings whose number or reset changed since the last stored line. */
export async function recordUsage(dir, readings, now = Date.now()) {
  const file = path.join(dir, USAGE_HISTORY_FILE)
  const own = parseOwn(await readFile(file, 'utf8').catch(() => ''))
  const last = new Map(own.map((point) => [keyOf(point), point]))
  const fresh = readings.flatMap((r) => {
    if (!isFiniteNumber(r?.resetsAt) || !isFiniteNumber(r.used) || r.updatedAt > now + MINUTE) return []
    const previous = last.get(keyOf(r))
    if (previous && (r.updatedAt <= previous.t || (Math.abs(r.resetsAt - previous.resetsAt) < MINUTE && Math.abs(r.used - previous.used) < MIN_CHANGE))) return []
    return [{ pool: r.pool, window: r.window, t: r.updatedAt, used: r.used, resetsAt: r.resetsAt, windowMs: r.windowMs }]
  })
  if (!fresh.length) return 0
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const lines = (points) => points.map((point) => JSON.stringify(point) + '\n').join('')
  const size = (await stat(file).catch(() => null))?.size ?? 0
  if (size > MAX_BYTES) {
    const temp = `${file}.${process.pid}.tmp`
    await writeFile(temp, lines([...own.filter((point) => point.t >= now - KEEP_MS), ...fresh]), { mode: 0o600 })
    await rename(temp, file)
  } else await appendFile(file, lines(fresh), { mode: 0o600 })
  return fresh.length
}
