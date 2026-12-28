// Imports an annotated run history (JSONL) as starting scores. The file is only read.
//
// Each line names a dispatch and may hold: role text, model id, effort text, status
// (completed or failed), and a scorecard (true, false and missed findings, with a date).
// Field names are read in English or Italian. A row without a model cannot be tied to an arm and
// is skipped. Without an effort, a row is shared among the catalog arms of that agent and model.
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { orcaDir } from './paths.mjs'
import { agentForModel, armId, CHECK_ROLES, EFFORTS, levelFromEffort, normalizeEffort, normalizeRole } from './arms.mjs'
import { benchmarkDispatchIds, BENCHMARK_TITLE, isBenchmarkTitle } from './link.mjs'
import { knownArms } from './model-versions.mjs'
import { scorecardReward } from './rewards.mjs'
import { ID, isId } from './util.mjs'

export { agentForModel }

const MAX_DISPATCH = 64

/**
 * The dedup key of one imported entry: dispatch, kind and arm. When that is longer than a stored
 * id may be, the arm part is replaced by a short hash, so the key is still stored and deduped.
 */
export function importKey(dispatch, kind, arm) {
  const key = `${dispatch}|${kind}|${arm}`
  if (ID.test(key)) return key
  return `${dispatch}|${kind}|h${createHash('sha256').update(arm).digest('hex').slice(0, 24)}`
}

const pick = (row, ...names) => {
  for (const name of names) if (row[name] !== undefined && row[name] !== null) return row[name]
  return undefined
}

export function historyScorecard(row) {
  const card = pick(row, 'scorecard', 'pagella')
  if (!card || typeof card !== 'object') return null
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0)
  const date = pick(card, 'date', 'data')
  const at = typeof date === 'string' ? Date.parse(`${date.slice(0, 10)}T12:00:00Z`) : NaN
  return {
    found: num(pick(card, 'true', 'found', 'veri')),
    falseAlarms: num(pick(card, 'false', 'falseAlarms', 'falsi')),
    missed: num(pick(card, 'missed', 'mancati')),
    at: Number.isNaN(at) ? null : at
  }
}

/**
 * Turns history rows into import events. `seenAt` is when each row was first imported: rows
 * without a date of their own are dated then, so they fade like any other run.
 */
export function historyEvents(rows, config, now) {
  const events = []
  const skipped = { noModel: 0, noArm: 0, noOutcome: 0, badRow: 0 }
  for (const row of rows) {
    try {
      rowEvents(row, config, now, events, skipped)
    } catch {
      // One malformed row is skipped; it never stops the import.
      skipped.badRow++
    }
  }
  return { events, skipped }
}

function rowEvents(row, config, now, events, skipped) {
  {
    const dispatch = pick(row, 'dispatch', 'id')
    if (!isId(dispatch) || dispatch.includes('|') || dispatch.length > MAX_DISPATCH) {
      skipped.badRow++
      return
    }
    const model = pick(row, 'model', 'modello')
    if (typeof model !== 'string' || !model) {
      skipped.noModel++
      return
    }
    const agent = agentForModel(model, config.history.agents)
    if (!agent) {
      skipped.noModel++
      return
    }
    const effort = normalizeEffort(pick(row, 'effort', 'sforzo'))
    const role = normalizeRole(pick(row, 'role', 'ruolo'))
    const status = String(pick(row, 'status', 'stato') ?? '').toLowerCase()
    const candidates = armsFor(knownArms(config), agent, model, effort)
    const card = historyScorecard(row)
    if (!candidates.length && !card) {
      skipped.noArm++
      return
    }
    let reward = null
    let at = null
    let kind = 'run'
    if (card && (CHECK_ROLES.has(role) || role === null)) {
      reward = scorecardReward(card)
      at = card.at
      kind = 'scorecard'
    } else if (status === 'failed' || status === 'failure') reward = 0
    else if (status === 'completed' || status === 'success') reward = 1
    if (reward === null && kind !== 'scorecard') {
      skipped.noOutcome++
      return
    }
    const slots = candidates.length ? candidates : [null]
    const part = 1 / slots.length
    for (const arm of slots) {
      events.push({
        type: 'import',
        t: now,
        key: importKey(dispatch, kind, arm?.id ?? `${agent}/${model}`),
        arm: arm ? armId(arm) : undefined,
        agent,
        model,
        effort: effort ?? undefined,
        ...(kind === 'scorecard' ? { found: card.found, falseAlarms: card.falseAlarms, missed: card.missed } : {}),
        role: kind === 'scorecard' && !role ? 'reviewer' : role,
        level: levelFromEffort(effort) ?? undefined,
        reward,
        at: at ?? now,
        part
      })
    }
  }
}

/**
 * The catalog arms a history row is credited to: the arm with the row's effort; with no effort
 * ("?" or none), every arm of that agent and model; with an effort no arm has, the arm(s) of the
 * nearest effort. The row's weight is split evenly among them.
 */
export function armsFor(arms, agent, model, effort) {
  const same = arms.filter((arm) => arm.agent === agent && arm.model === model)
  if (!effort || !same.length) return same
  const exact = same.filter((arm) => arm.effort === effort)
  if (exact.length) return exact
  const rank = (value) => EFFORTS.indexOf(value)
  const distance = (arm) => Math.abs(rank(arm.effort) - rank(effort))
  const nearest = Math.min(...same.map(distance))
  return same.filter((arm) => distance(arm) === nearest)
}

export function parseHistory(text) {
  const rows = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line)
      if (row && typeof row === 'object') rows.push(row)
    } catch {
      bad++
    }
  }
  return { rows, bad }
}

const DISPATCH_ID = /^[A-Za-z0-9_-]{4,64}$/

/** Orca's own orchestration database (read only), where a dispatch's model is kept; null when unknown or "off". */
export function orcaDbPath(history, home = os.homedir(), platform = process.platform) {
  if (history?.orcaDb === 'off') return null
  if (typeof history?.orcaDb === 'string' && history.orcaDb) return history.orcaDb
  return path.join(orcaDir(home, platform), 'orchestration.db')
}

/** Waits up to a second for a lock, and `timeoutMs` in all. */
export function sqliteRun(db, sql, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    execFile('sqlite3', ['-readonly', '-json', '-cmd', '.timeout 1000', db, sql], { timeout: timeoutMs, maxBuffer: 48 * 1024 * 1024, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
}

/**
 * Rows the registry wrote before it knew the run (a scorecard for a dispatch, with no model yet)
 * get their model, role and effort from Orca's own database, the same place the registry fills
 * them from later. Read only; a missing database, a missing sqlite3 or any error leaves the rows
 * as they are (they stay skipped until the registry fills them in).
 */
export async function fillFromOrca(rows, db, run = sqliteRun) {
  if (!db) return rows
  const ids = [...new Set(rows.filter((row) => !pick(row, 'model', 'modello')).map((row) => pick(row, 'dispatch', 'id')).filter((id) => typeof id === 'string' && DISPATCH_ID.test(id)))]
  if (!ids.length) return rows
  const found = new Map()
  try {
    for (let i = 0; i < ids.length; i += 100) {
      const list = ids.slice(i, i + 100).map((id) => `'${id}'`).join(',')
      const out = await run(db, `select d.id as id, f.model as model, t.spec as spec from dispatch_contexts d join tasks t on t.id=d.task_id left join worker_dock_facts f on f.dispatch_id=d.id where d.id in (${list}) and f.model is not null`)
      for (const item of JSON.parse(out || '[]')) {
        if (typeof item?.id !== 'string' || typeof item.model !== 'string' || !item.model) continue
        const spec = typeof item.spec === 'string' ? item.spec.slice(0, 2000) : ''
        found.set(item.id, {
          model: item.model,
          role: /Ruolo:\s*([\w -]+?)[.\n:,]/i.exec(spec)?.[1]?.trim() ?? /Role:\s*([\w -]+?)[.\n:,]/i.exec(spec)?.[1]?.trim() ?? null,
          effort: /Sforzo:\s*([\w-]+)/i.exec(spec)?.[1] ?? /Effort:\s*([\w-]+)/i.exec(spec)?.[1] ?? null
        })
      }
    }
  } catch {
    return rows
  }
  return rows.map((row) => {
    const known = found.get(pick(row, 'dispatch', 'id'))
    if (!known || pick(row, 'model', 'modello')) return row
    const filled = { ...row, modello: known.model }
    if (pick(row, 'role', 'ruolo') === undefined && known.role) filled.ruolo = known.role
    if (pick(row, 'effort', 'sforzo') === undefined && known.effort) filled.sforzo = known.effort
    return filled
  })
}

async function orcaBenchmarkDispatches(db, run = sqliteRun) {
  if (!db) return new Set()
  try {
    const out = await run(db, `select d.id as id, t.task_title as title from tasks t join dispatch_contexts d on d.task_id=t.id where t.task_title = '${BENCHMARK_TITLE}' or t.task_title like '${BENCHMARK_TITLE} %'`)
    return new Set(JSON.parse(out || '[]').filter((row) => isId(row?.id) && isBenchmarkTitle(row.title)).map((row) => row.id))
  } catch {
    return new Set()
  }
}

/**
 * Adds the history rows not imported yet. An already imported key is never written again, so
 * a row keeps its first date. Returns a summary for the CLI and the panel.
 */
export async function importHistory({ config, store, now = Date.now(), run, home }) {
  const file = config.history.path
  if (!file) return { imported: 0, total: 0, file: null, skipped: null, reason: 'history.path is not set' }
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return { imported: 0, total: 0, file, skipped: null, reason: `cannot read the history file (${error.code ?? 'error'})` }
  }
  const parsed = parseHistory(text)
  // Read IDs and import keys from the whole event log, beyond the scoring window.
  const log = await store.read(0)
  const excluded = benchmarkDispatchIds(log)
  const known = new Set(log.filter((event) => event.type === 'import' && typeof event.key === 'string').map((event) => event.key))
  const db = orcaDbPath(config.history, home)
  const dbDispatches = await orcaBenchmarkDispatches(db, run)
  for (const row of parsed.rows) {
    const dispatch = pick(row, 'dispatch', 'id')
    if (!isId(dispatch) || dispatch.includes('|') || dispatch.length > MAX_DISPATCH) continue
    if (!excluded.has(dispatch) && (dbDispatches.has(dispatch) || isBenchmarkTitle(pick(row, 'title', 'titolo')))) {
      // Repair previously imported entries as well, even after an interrupted benchmark start.
      excluded.add(dispatch)
      await store.append({ type: 'benchmark', t: now, dispatch, status: 'excluded' })
    }
  }
  const eligible = parsed.rows.filter((row) => !excluded.has(pick(row, 'dispatch', 'id')) && !isBenchmarkTitle(pick(row, 'title', 'titolo')))
  const rows = await fillFromOrca(eligible, db, run)
  const { events, skipped } = historyEvents(rows, config, now)
  skipped.benchmark = parsed.rows.length - rows.length
  // A dispatch and kind imported before stays credited as it was: when the catalog changes (an arm
  // added for a row that was split), re-importing must not credit the same row a second time.
  const group = (key) => key.split('|', 2).join('|')
  const done = new Set([...known].map(group))
  const cardGroups = new Set(log.filter((event) => event.type === 'import' &&
    typeof event.key === 'string' && Number.isFinite(event.found)).map((event) => group(event.key)))
  const upgraded = new Set()
  let imported = 0
  for (const event of events) {
    const slot = group(event.key)
    if (Number.isFinite(event.found) && done.has(slot) && !cardGroups.has(slot) && !upgraded.has(slot)) {
      // Older import records retained only the scalar. Recover counts once while the raw card exists.
      await store.append(event)
      upgraded.add(slot)
      imported++
      continue
    }
    if (known.has(event.key) || done.has(slot)) continue
    await store.append(event)
    known.add(event.key)
    imported++
  }
  return { imported, total: parsed.rows.length, file, skipped: { ...skipped, unreadable: parsed.bad }, reason: null }
}
