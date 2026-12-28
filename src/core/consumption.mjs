// What a job really costs its pool, learned from how the quota readings moved while jobs ran.
//
// Between two readings of one window the rise is shared among the jobs that were running, by time.
// Time with no known job is not charged to any. Other chats on the same subscription that run at
// the same moment cannot be told apart, so a cost errs high, never low. A pair of readings across
// a reset, or one that goes down, teaches nothing. A job across a clear mid-window reset is no sample.
import { poolOf } from './arms.mjs'
import { clamp, DAY, HOUR, MINUTE } from './util.mjs'

/** How many jobs the default counts as: a few odd jobs cannot move the estimate far. */
const PRIOR_JOBS = 5
const HALF_LIFE_MS = 7 * DAY
const MIN_COST = 0.1
const MIN_JOB_MS = MINUTE
/** A job still running teaches only once it has run for a while. */
const MIN_RUNNING_MS = 30 * MINUTE
/** A dispatch open for longer than this is a stuck or forgotten one, not a running job. */
export const RUNNING_MS = DAY
const SAME_RESET_MS = HOUR
/** The share of a job's life the readings must cover for it to count as a sample. */
const COVERED = 0.9
/** A few points down can be rounding. Only a large drop before the weekly renewal signals a free reset. */
const RESET_DROP = 10
const BURN_MS = 6 * HOUR

export const windowKey = (pool, window) => `${pool}|${window}`

function pairsOf(history) {
  const out = new Map()
  for (const [key, points] of Map.groupBy(history, (point) => windowKey(point.pool, point.window))) {
    const pairs = []
    for (let i = 1; i < points.length; i++) {
      const [a, b] = [points[i - 1], points[i]]
      if (b.t <= a.t) continue
      const rise = b.used - a.used
      const reset = a.window === 'weekly' && b.t < a.resetsAt && rise <= -RESET_DROP
      pairs.push({ from: a.t, to: b.t, rise, reset, valid: Math.abs(a.resetsAt - b.resetsAt) < SAME_RESET_MS && rise >= 0 })
    }
    out.set(key, pairs)
  }
  return out
}

const overlap = (job, pair) => Math.max(0, Math.min(job.end, pair.to) - Math.max(job.start, pair.from))

/** How much of `pair` had at least one job running, 0 to 1. */
function busyShare(jobs, pair) {
  const spans = jobs.map((job) => [Math.max(job.start, pair.from), Math.min(job.end, pair.to)]).sort((a, b) => a[0] - b[0])
  let busy = 0
  let reached = pair.from
  for (const [from, to] of spans) {
    busy += Math.max(0, to - Math.max(from, reached))
    reached = Math.max(reached, to)
  }
  return busy / (pair.to - pair.from)
}

/** The points each job used in one window, with how much of its life the readings cover. */
function chargeJobs(jobs, pairs) {
  const charged = new Map(jobs.map((job) => [job, { cost: 0, covered: 0 }]))
  for (const pair of pairs) {
    if (!pair.valid) continue
    const on = jobs.filter((job) => overlap(job, pair) > 0)
    const total = on.reduce((sum, job) => sum + overlap(job, pair), 0)
    if (!total) continue
    const rise = pair.rise * busyShare(on, pair)
    for (const job of on) {
      const entry = charged.get(job)
      entry.cost += rise * overlap(job, pair) / total
      entry.covered += overlap(job, pair)
    }
  }
  return charged
}

/**
 * Cost per job, by pool, window and level: Map "pool|window" -> { S, M, L, jobs }. The average of
 * recent jobs plus one standard error, drawn toward the configured default while jobs are few, and
 * never above `cap`. A window with no readings is absent, so the default applies.
 */
export function learnCosts({ history = [], jobs = [], reserve, cap, now }) {
  const costs = new Map()
  const byPool = Map.groupBy(jobs.map((job) => ({ ...job, end: job.end ?? now })), (job) => job.pool)
  for (const [key, pairs] of pairsOf(history)) {
    const pool = key.slice(0, key.lastIndexOf('|'))
    const own = (byPool.get(pool) ?? []).filter((job) => job.end > job.start)
    const samples = []
    const resets = pairs.filter((pair) => pair.reset)
    for (const [job, { cost, covered }] of chargeJobs(own, pairs)) {
      const life = job.end - job.start
      if (!reserve[job.level] || life < (job.running ? MIN_RUNNING_MS : MIN_JOB_MS) || covered < COVERED * life) continue
      // Even a short interval across a reset makes this job an unsafe cost sample.
      if (resets.some((pair) => overlap(job, pair) > 0)) continue
      // What a running job used so far is a lower bound: it may raise the estimate, never lower it.
      if (job.running && cost < reserve[job.level]) continue
      samples.push({ level: job.level, cost, weight: Math.pow(0.5, Math.max(0, now - job.end) / HALF_LIFE_MS) })
    }
    const sum = (list, value) => list.reduce((total, item) => total + item.weight * value(item), 0)
    // How this pool compares with the defaults, over every level: the prior of a level with few jobs.
    const factor = (PRIOR_JOBS * reserve.M + sum(samples, (item) => item.cost)) / (PRIOR_JOBS * reserve.M + sum(samples, (item) => reserve[item.level]))
    const entry = { jobs: samples.length }
    for (const level of ['S', 'M', 'L']) {
      const list = samples.filter((item) => item.level === level)
      const weight = sum(list, () => 1)
      const prior = reserve[level] * factor
      const mean = (PRIOR_JOBS * prior + sum(list, (item) => item.cost)) / (PRIOR_JOBS + weight)
      const spread = weight ? Math.sqrt(sum(list, (item) => (item.cost - mean) ** 2) / weight / (PRIOR_JOBS + weight)) : 0
      entry[level] = Math.round(clamp(mean + spread, Math.min(MIN_COST, reserve[level]), cap) * 100) / 100
    }
    costs.set(key, entry)
  }
  return costs
}

/** Points per hour each window used lately, up to its newest reading: Map "pool|window" -> rate. */
export function burnRates(history = []) {
  const rates = new Map()
  for (const [key, pairs] of pairsOf(history)) {
    const end = pairs.at(-1)?.to
    if (!end) continue
    let rise = 0
    let covered = 0
    for (const pair of pairs) {
      const inside = Math.min(pair.to, end) - Math.max(pair.from, end - BURN_MS)
      if (!pair.valid || inside <= 0) continue
      rise += pair.rise * inside / (pair.to - pair.from)
      covered += inside
    }
    if (covered >= HOUR) rates.set(key, rise / (covered / HOUR))
  }
  return rates
}

/** The jobs of a snapshot as spans on a pool, finished and still running. */
export function jobSpans(jobs, running, poolOfJob) {
  const out = []
  for (const job of jobs) {
    if (!Number.isFinite(job.started) || !Number.isFinite(job.completed)) continue
    const pool = poolOfJob(job)
    if (pool) out.push({ dispatch: job.dispatch, pool, level: job.level, start: job.started, end: job.completed })
  }
  for (const job of running) {
    const pool = poolOfJob(job)
    if (pool) out.push({ dispatch: job.dispatch, pool, level: job.level, start: job.started, end: null, running: true })
  }
  return out
}

/** The pool a job drew from, or null when its agent alone does not say (pi, antigravity). */
export function poolOfJob(arms) {
  return (job) => {
    if (!job.agent) return null
    if (!job.model) return ['pi', 'antigravity'].includes(job.agent) ? null : poolOf({ agent: job.agent })
    return arms.find((arm) => arm.agent === job.agent && arm.model === job.model)?.pool ?? poolOf({ agent: job.agent, model: job.model })
  }
}

/**
 * Use that is coming but not in the readings yet. A route holds its cost until its worker ends or
 * the reservation window closes. A job still running holds one whole job: the longer a job has run,
 * the longer it tends to go on, so what is left does not shrink with its age. `open` items count
 * whatever the age of the reading; the others only until a newer one.
 */
export function pendingUse({ routes, dispatchOf, jobs, running, poolOfJob, now }) {
  const alive = running.filter((job) => now - job.started < RUNNING_MS)
  const live = new Set(alive.map((job) => job.dispatch))
  const out = []
  for (const item of routes) {
    const dispatch = dispatchOf(item.route)
    if (dispatch && live.has(dispatch)) continue
    const completed = dispatch ? jobs.get(dispatch)?.completed : null
    out.push(Number.isFinite(completed) ? { ...item, t: completed, open: false } : { ...item, open: true })
  }
  for (const job of alive) {
    const pool = poolOfJob(job)
    if (pool) out.push({ pool, level: job.level ?? 'M', t: job.started, open: true, running: true })
  }
  return out
}
