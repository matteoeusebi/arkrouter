#!/usr/bin/env node
// Replays logged routes against the router: for every route of the last days, what the code in
// --src would pick with the log, the quota readings and the finished jobs as they were then.
// Read only. Point --data at a COPY of the data folder.
//
//   node tools/replay-routes.mjs --data COPY [--src src] [--days 7] [--until ISO] [--shard 1/3] [--json]
//
// Scores are rebuilt every two hours of log time, quota for every route. The quota is the one that
// was read then: a different pick would have changed the readings after it, which no replay shows.
// Not in the log, so not replayed: --security, --author and --reviewer. --writer is not in it either:
// when the log cannot name the writer, the agent Orca's database has for that dispatch stands in.
import { readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { orcaDir } from '../src/core/paths.mjs'

const { values: args } = parseArgs({ options: {
  data: { type: 'string' }, src: { type: 'string', default: 'src' }, days: { type: 'string', default: '7' },
  until: { type: 'string' }, config: { type: 'string' }, shard: { type: 'string', default: '1/1' }, json: { type: 'boolean', default: false }
} })
if (!args.data) throw new Error('--data must name a copy of the data folder')
const load = (file) => import(pathToFileURL(path.resolve(args.src, file)).href)
const [{ loadConfig, normalizeConfig }, { readJobEvidence }, { poolView, reservations, route, snapshot }, quotaCode, { seededRandom }, { lookupModels }] = await Promise.all(
  ['core/config.mjs', 'core/jobs.mjs', 'core/router.mjs', 'core/quota.mjs', 'core/util.mjs', 'core/model-availability.mjs'].map(load))

const DAY = 86_400_000
const home = os.homedir()
const config = args.config ? normalizeConfig(JSON.parse(readFileSync(args.config, 'utf8'))).config : loadConfig(args.data).config
const events = readFileSync(path.join(args.data, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
const until = args.until ? Date.parse(args.until) : events.at(-1).t
const since = until - Number(args.days) * DAY

/** Every reading Orca kept, as [{ pool, window, t, used, resetsAt, windowMs }]. */
function orcaSeries() {
  const file = path.join(orcaDir(home), 'orca-usage-readings.json')
  const out = []
  for (const [key, { windowMinutes, points }] of Object.entries(JSON.parse(readFileSync(file, 'utf8')).series)) {
    const [, provider, , name] = key.split('|')
    const target = { 'claude|weekly': ['claude', 'weekly'], 'codex|weekly': ['codex', 'weekly'], 'grok|weekly': ['grok', 'weekly'],
      'antigravity|gemini-weekly': ['antigravity:gemini', 'weekly'], 'antigravity|gemini-5h': ['antigravity:gemini', 'session'] }[`${provider}|${name}`]
    if (!target) continue
    for (const [t, used, resetsAt] of points) out.push({ pool: target[0], window: target[1], t: t * 1000, used, resetsAt: resetsAt ? resetsAt * 1000 : null, windowMs: windowMinutes * 60_000 })
  }
  return out.sort((a, b) => a.t - b.t)
}

/** Each paid pi message: when, which provider, how much. */
async function piSpend() {
  const dir = path.join(home, '.pi', 'agent', 'sessions')
  const out = []
  for (const name of await readdir(dir, { recursive: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of (await readFile(path.join(dir, name), 'utf8')).split('\n')) {
      if (!line.includes('"cost"')) continue
      try {
        const event = JSON.parse(line)
        const cost = event.message?.usage?.cost?.total
        if (Number.isFinite(cost)) out.push({ t: Date.parse(event.timestamp), provider: event.message.provider, cost })
      } catch { /* A torn line. */ }
    }
  }
  return out
}

const series = orcaSeries()
const spend = await piSpend()
const evidence = await readJobEvidence(config, since - 38 * DAY, { home, ciCacheOnly: true, ciCacheFile: path.join(args.data, 'github-ci.jsonl') })
const modelAvailability = await lookupModels(config)

function quotaAt(now) {
  const last = new Map()
  for (const point of series) if (point.t <= now) last.set(`${point.pool}|${point.window}`, point)
  // Orca stores a point when the number changes and polls every few minutes: the value still held.
  const readings = [...last.values()].filter((p) => p.resetsAt > now).map((p) => quotaCode.reading({ ...p, updatedAt: now - 60_000, source: 'replay' }))
  const paid = spend.filter((item) => item.t <= now)
  const credits = quotaCode.creditReadings.length >= 3 && !quotaCode.creditWindow
    ? quotaCode.creditReadings(monthSpend(paid, now), config.credits, now)
    : quotaCode.creditReadings(quotaCode.spendSince(paid, config.credits, now), config.credits, now)
  return { at: now, readings: [...readings, ...credits], errors: [], history: series.filter((p) => p.t <= now) }
}
function monthSpend(paid, now) {
  const { start } = quotaCode.monthBounds(now)
  const spent = {}
  for (const item of paid) if (item.t >= start) spent[item.provider] = (spent[item.provider] ?? 0) + item.cost
  return spent
}

/** The same snapshot with the quota, the log and the running jobs of another moment. */
function atMoment(snap, moment) {
  const next = { ...snap, ...moment }
  if (poolView) return { ...next, ...poolView(next) }
  // Older code has no poolView: the same three lines its snapshot() runs.
  const pools = next.config.arms.map((arm) => arm.pool)
  const states = quotaCode.poolStates(next.quota.readings, reservations(next.events, next.config.quota, next.now), next.config.quota, next.now, pools)
  return { ...next, states, poolByName: new Map(states.map((state) => [state.pool, state])) }
}

const agentOf = new Map([...evidence.rows, ...(evidence.running ?? [])].map((job) => [job.dispatch, job]))
function writerFor(event) {
  const job = agentOf.get(event.after)
  return job?.agent ? `${job.agent}/${job.model ?? 'unknown'}/medium` : undefined
}

const BLOCK = 2 * 3_600_000
let scored = null
let block = null
const [part, parts] = args.shard.split('/').map(Number)
const wanted = events.filter((event) => event.type === 'route' && event.t >= since && event.t <= until)
  .filter((event) => Math.floor(event.t / BLOCK) % parts === part - 1)
const rows = []
for (const event of wanted) {
  const now = event.t
  const past = events.filter((item) => item.t < now)
  const running = (evidence.rows ?? []).filter((job) => job.started <= now && !(job.completed <= now))
  const then = { ...evidence, rows: evidence.rows.filter((job) => job.completed <= now),
    running: [...running, ...(evidence.running ?? []).filter((job) => job.started <= now)] }
  const quota = quotaAt(now)
  let pick
  let result
  try {
    if (Math.floor(now / BLOCK) !== block) {
      block = Math.floor(now / BLOCK)
      scored = snapshot({ config, events: past, quota, now, evidence: then, modelAvailability })
    }
    const snap = atMoment(scored, { events: past, quota, now, evidence: then })
    result = route(snap, { role: event.role, level: event.level, after: event.after, writer: writerFor(event), automation: event.automation, retryOf: event.retryOf, reworkOf: event.reworkOf, dryRun: true }, seededRandom(now % 2 ** 32))
    pick = result.arm
    rows.push({ t: now, role: event.role, level: event.level, logged: event.arm, loggedPool: event.pool, pick, pool: result.pool, code: result.code, reserved: result.reserved,
      costs: snap.costs ? Object.fromEntries(snap.costs) : null, deferred: result.paceDeferred, stopped: result.paceStopped, pace: Object.fromEntries(snap.states.map((s) => [s.pool, s.pace === null ? s.state : Math.round(s.pace)])), candidates: result.candidates })
  } catch (error) {
    rows.push({ t: now, role: event.role, level: event.level, logged: event.arm, loggedPool: event.pool, pick: null, pool: `none (${error.code ?? error.message})` })
  }
}
if (args.json) console.log(JSON.stringify(rows))
else {
  const count = (key) => rows.reduce((map, row) => map.set(row[key], (map.get(row[key]) ?? 0) + 1), new Map())
  const logged = count('loggedPool')
  const replayed = count('pool')
  console.log(`${rows.length} routes; same pool as the log: ${rows.filter((row) => row.pool === row.loggedPool).length}`)
  for (const pool of new Set([...logged.keys(), ...replayed.keys()])) console.log(`${String(pool).padEnd(28)} logged ${String(logged.get(pool) ?? 0).padStart(4)}  replayed ${String(replayed.get(pool) ?? 0).padStart(4)}`)
}
