// The append-only event log (events.jsonl). Each line is one JSON event; nothing is ever
// rewritten, so several bots and the plugin can append at once. Prompts, specs, code, titles
// and tokens are never stored: only ids, labels, arms, outcomes and numbers.
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { EVENTS_FILE } from './config.mjs'
import { EFFORTS } from './arms.mjs'
import { isId } from './util.mjs'

export { isId }

export const SCHEMA = 1
const MAX_LINE = 4096

const CODE = /^[a-z][a-z_]{0,31}$/
// A short name: letters, digits, spaces, "." "_" "-". No "@", slash or newline, so an email or a path cannot fit.
const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/

const id = (value) => (isId(value) ? value : undefined)
const label = (value) => (typeof value === 'string' && LABEL.test(value) ? value : undefined)
// Efforts are stored only as one of the known words, never as free text from a command line.
const effortWord = (value) => (typeof value === 'string' && EFFORTS.includes(value) ? value : undefined)
const num = (value) => (Number.isFinite(value) ? value : undefined)
const bool = (value) => (typeof value === 'boolean' ? value : undefined)
const codes = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && CODE.test(item)).slice(0, 16) : undefined)
// Why the score line picked this arm, when the printed code is only "best" or "paused-skip".
const VERDICTS = new Set(['best', 'drawn', 'trying'])
const verdict = (value) => (VERDICTS.has(value) ? value : undefined)
// Who wrote a record, as checked against Orca before the write (authority.mjs).
const AUTHORS = new Set(['owner', 'coordinator', 'worker'])
const author = (value) => (AUTHORS.has(value) ? value : undefined)

/** Event types, the only fields each may keep, and the type each field must have. */
const FIELDS = {
  launch: { run: id, agent: id, model: id, effort: effortWord, arm: id, terminal: id, session: id, changes: codes, warnings: codes, bot: label, owner: label, chat: id, dispatch: id, via: id, follow: bool, pair: id },
  // A terminal or session learned after the launch line. Ids only, so a restart still sees that process.
  alias: { run: id, terminal: id, session: id },
  tag: { run: id, route: id, terminal: id, role: id, level: id, effort: effortWord, dispatch: id, task: id, labelSource: id, inputKind: id },
  outcome: { run: id, terminal: id, session: id, outcome: id, author },
  route: {
    route: id,
    policy: num,
    arm: id,
    pool: id,
    role: id,
    level: id,
    reserved: num,
    explored: bool,
    plannedReviewer: id,
    tier: id,
    code: id,
    // Score verdict (best, drawn, trying). The printed code stays as it was.
    verdict,
    skipped: bool,
    skippedPools: (value) => Array.isArray(value) ? value.filter(isId).slice(0, 16) : undefined,
    after: id,
    automation: id,
    retryOf: id,
    reworkOf: id,
    escalatedFrom: id,
    upgradedFrom: id,
    borrowedStart: bool,
    // Shadow mode: what the shadow settings would have picked; never used.
    shadowArm: id,
    shadowCode: id,
    bot: label,
    chat: id,
    dispatch: id
  },
  // One `arkrouter start`: which dispatch came of a route, and the caller's own choice with its reason.
  start: { route: id, dispatch: id, status: id, arm: id, proposed: id, pool: id, override: bool, reason: label, bot: label, chat: id },
  link: { route: id, run: id, dispatch: id, arm: id, proposed: id, pool: id, reserved: num, role: id, level: id, same: bool },
  record: {
    target: id,
    kind: id,
    found: num,
    falseAlarms: num,
    missed: num,
    rounds: num,
    count: num,
    reviewer: id,
    by: id,
    source: id,
    via: id,
    arm: id,
    role: id,
    level: id,
    outcome: id,
    // A usage limit: the pool it pauses and until when (ms). The message text is never kept.
    pool: id,
    until: num,
    parsed: bool,
    author
  },
  // What the owner read on a provider's page (`credits set`): dollars left, and when it was read.
  balance: { provider: id, remaining: num, at: num, author },
  // A free reset seen on the provider's page, or marked used. Never an action at the provider.
  reset: { provider: id, expiresAt: num, used: bool, dispatch: id, author },
  // One model's answer to `arkrouter credits check`. The provider's message is never kept.
  credit: { model: id, ok: bool, code: id },
  benchmark: {
    suite: id, task: id, dispatch: id, terminal: id, arm: id, pool: id, role: id, level: id, status: id,
    score: num, passed: num, checks: num, found: num, falseAlarms: num, missed: num,
    wallMs: num, inputTokens: num, outputTokens: num, costUsd: num, reason: id
  },
  import: { key: id, arm: id, agent: id, model: id, effort: id, role: id, level: id, reward: num, at: num, part: num, found: num, falseAlarms: num, missed: num }
}

/** Keeps only known fields of known event types, each of the right type; null for anything else. */
export function cleanEvent(event) {
  if (!event || typeof event !== 'object') return null
  const fields = FIELDS[event.type]
  if (!fields) return null
  const out = { v: SCHEMA, type: event.type, t: Number.isFinite(event.t) ? event.t : Date.now() }
  for (const [field, check] of Object.entries(fields)) {
    const value = check(event[field])
    if (value !== undefined) out[field] = value
  }
  return out
}

function line(event) {
  const clean = cleanEvent(event)
  if (!clean) throw new Error(`unknown event type: ${String(event?.type)}`)
  const text = JSON.stringify(clean)
  if (text.length > MAX_LINE) throw new Error('event too large')
  return text + '\n'
}

export function newId(prefix) {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 12)}`
}

/** Benchmark exclusions and manual reset notes can outlive the scoring window. */
export function keepEvent(event, since) {
  return event && typeof event.type === 'string' && Number.isFinite(event.t) &&
    (event.t >= since || event.type === 'reset' || (event.type === 'benchmark' && Boolean(event.dispatch)))
}

/** Parses the log, skipping torn or foreign lines. */
export function parseEvents(text, since = 0) {
  const events = []
  for (const raw of text.split('\n')) {
    if (!raw) continue
    try {
      const event = JSON.parse(raw)
      if (keepEvent(event, since)) events.push(event)
    } catch {
      /* A line cut by a crash: skip it. */
    }
  }
  return events
}

export function createStore(dir) {
  const file = path.join(dir, EVENTS_FILE)
  return {
    dir,
    file,
    /** Synchronous append for the CLI. */
    appendSync(event) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      appendFileSync(file, line(event), { mode: 0o600 })
    },
    /** Asynchronous append for the plugin worker; one write per event, so lines never interleave. */
    async append(event) {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await appendFile(file, line(event), { mode: 0o600 })
    },
    readSync(since = 0) {
      try {
        return parseEvents(readFileSync(file, 'utf8'), since)
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
    },
    async read(since = 0) {
      try {
        return parseEvents(await readFile(file, 'utf8'), since)
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
    }
  }
}
