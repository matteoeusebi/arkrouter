// The quota gate. Reads how much of each subscription window and monthly credit budget is used,
// and turns it into a state per pool: ok, ahead, behind, paused, blocked, extra, unusable or unknown.
// blocked: at or above stopAt (exhausted). paused: monthly credits ahead of the month's pace.
// unusable: credits no arm can spend (credits.mjs).
//
// pace = used % - elapsed % of the window (elapsed floored at 10 %); the tightest window wins.
// A reading older than window/48, or one whose reset has passed, is unknown, and unknown is never
// treated as free. Monthly credits are paced to the day of the month: behind the target they go
// first, ahead of it they stop. Each route and each running job reserves what a job of that pool and
// level usually costs (consumption.mjs), so parallel launches spread out.
import { orcaCommand } from './paths.mjs'
import { execFile } from 'node:child_process'
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { creditReason } from './credits.mjs'
import { formatUntil } from './limits.mjs'
import { cleanBenefits, currentExtraBalance, describeExtraUsage, parseOrcaBenefits } from './subscriptions.mjs'
import { clamp, DAY, formatAge, HOUR, isFiniteNumber, MINUTE, signed, WEEK } from './util.mjs'

export const WINDOW_LABEL = { session: '5h', weekly: 'week', monthly: 'month' }
const STALE_DIVISOR = 48
/** Points around the even pace that still count as on pace. */
export const PACE_BAND = 15

/** One validated reading, or null. Times are ms since the epoch. */
export function reading({ pool, window, used, resetsAt, windowMs, updatedAt, source, extra }) {
  if (!isFiniteNumber(used) || used < 0) return null
  if (!pool.startsWith('credits:') && used > 100) return null
  if (!isFiniteNumber(windowMs) || windowMs <= 0) return null
  if (!isFiniteNumber(updatedAt) || updatedAt < 0) return null
  const reset = isFiniteNumber(resetsAt) && resetsAt > 0 ? resetsAt : null
  return { pool, window, used, resetsAt: reset, windowMs, updatedAt, source, ...(extra ? { extra } : {}) }
}

/** A reading stamped later than this ahead of the clock is not trusted. */
const FUTURE_SLACK_MS = MINUTE

export function isCurrent(r, now) {
  return Boolean(
    r &&
      r.resetsAt &&
      r.updatedAt < r.resetsAt &&
      now < r.resetsAt &&
      r.updatedAt <= now + FUTURE_SLACK_MS &&
      now - r.updatedAt <= r.windowMs / STALE_DIVISOR
  )
}

export function unknownReason(r, now) {
  if (!r) return 'no reading'
  if (!r.resetsAt) return 'no reset time'
  if (r.updatedAt > now + FUTURE_SLACK_MS) return 'reading dated in the future'
  if (r.resetsAt <= now) return 'reset already passed'
  if (r.updatedAt >= r.resetsAt) return 'reading not valid for that reset'
  return `reading ${formatAge(now - r.updatedAt)} old`
}

const windowKey = (windowMs) => (windowMs >= 28 * DAY ? 'monthly' : windowMs >= WEEK ? 'weekly' : 'session')

const ORCA_POOLS = { claude: 'claude', codex: 'codex', gemini: 'gemini', grok: 'grok' }
const AGY_GROUPS = { 'Gemini Models': 'antigravity:gemini', 'Claude and GPT models': 'antigravity:other' }

function orcaWindow(pool, window, value, updatedAt) {
  if (!value || typeof value !== 'object') return null
  const minutes = value.windowMinutes
  if (!isFiniteNumber(minutes) || minutes <= 0) return null
  return reading({
    pool,
    window,
    used: value.usedPercent,
    resetsAt: value.resetsAt,
    windowMs: minutes * MINUTE,
    updatedAt,
    source: 'orca'
  })
}

/** Readings from `orca account list --json` (its result.rateLimits). Account details are ignored. */
export function parseOrcaAccounts(payload) {
  const limits = payload?.result?.rateLimits
  if (!limits || typeof limits !== 'object') return []
  const out = []
  for (const [provider, data] of Object.entries(limits)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(provider)) continue
    if (!data || typeof data !== 'object' || data.error || (data.status !== undefined && data.status !== 'ok')) continue
    const updatedAt = isFiniteNumber(data.updatedAt) ? data.updatedAt : 0
    if (provider === 'antigravity') {
      const own = []
      for (const bucket of Array.isArray(data.buckets) ? data.buckets : []) {
        const pool = AGY_GROUPS[bucket?.group]
        if (!pool || !isFiniteNumber(bucket.windowMinutes)) continue
        const r = orcaWindow(pool, windowKey(bucket.windowMinutes * MINUTE), bucket, updatedAt)
        if (r) out.push(r)
      }
      for (const window of ['session', 'weekly']) {
        const r = orcaWindow('antigravity:gemini', window, data[window], updatedAt)
        if (r) own.push(r)
      }
      // The account's own windows count for Gemini only when no bucket gave that window.
      for (const r of own) if (!out.some((x) => x.pool === r.pool && x.window === r.window)) out.push(r)
      continue
    }
    const pool = ORCA_POOLS[provider] ?? provider
    for (const window of ['session', 'weekly', 'monthly']) {
      const r = orcaWindow(pool, window, data[window], updatedAt)
      if (r) out.push(r)
    }
  }
  return out
}

/**
 * Pools of providers Orca lists but has no usage for at all: status "unavailable", no error, never
 * read (a subscription that ended, or an agent that was never set up). Whatever an older reading
 * said about them is no longer true, so it must not be carried forward.
 */
export function unusedOrcaPools(payload) {
  const limits = payload?.result?.rateLimits
  if (!limits || typeof limits !== 'object') return []
  const out = []
  for (const [provider, data] of Object.entries(limits)) {
    if (!/^[a-z0-9_-]{1,32}$/i.test(provider) || !data || typeof data !== 'object') continue
    if (data.status !== 'unavailable' || data.error || (isFiniteNumber(data.updatedAt) && data.updatedAt > 0)) continue
    if (provider === 'antigravity') out.push('antigravity:gemini', 'antigravity:other')
    else out.push(ORCA_POOLS[provider] ?? provider)
  }
  return out
}

// agy prints remaining percentages in tab-separated rows, while Orca reports usage.
export function parseAgyUsage(stdout, updatedAt) {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const [group, kind, remaining, reset] = line.split('\t')
    const pool = AGY_GROUPS[group]
    if (!pool || !/^(?:Weekly|Five Hour) Limit Remaining$/.test(kind) || !/^\d+(?:\.\d+)?%$/.test(remaining)) return []
    const window = kind.startsWith('Weekly') ? 'weekly' : 'session'
    const result = reading({
      pool, window, used: 100 - Number.parseFloat(remaining), resetsAt: Date.parse(reset),
      windowMs: window === 'weekly' ? WEEK : 5 * HOUR, updatedAt, source: 'agy usage'
    })
    return result ? [result] : []
  })
}

/** Claude Code's own usage cache in ~/.claude.json, a fallback when Orca has no reading. */
export function parseClaudeCache(json) {
  const data = json?.cachedUsageUtilization
  const usage = data?.utilization
  if (!data || !isFiniteNumber(data.fetchedAtMs) || !usage || typeof usage !== 'object') return []
  const out = []
  for (const [window, field, windowMs] of [
    ['weekly', 'seven_day', WEEK],
    ['session', 'five_hour', 5 * HOUR]
  ]) {
    const value = usage[field]
    if (!value || typeof value !== 'object') continue
    const resetsAt = value.resets_at ? Date.parse(value.resets_at) : null
    const r = reading({
      pool: 'claude',
      window,
      used: value.utilization,
      resetsAt: Number.isNaN(resetsAt) ? null : resetsAt,
      windowMs,
      updatedAt: data.fetchedAtMs,
      source: 'claude cache'
    })
    if (r) out.push(r)
  }
  return out
}

/** One line of a Codex session log; only `token_count` events carry rate limits. */
export function parseCodexLogLine(line) {
  if (!line.includes('"rate_limits"')) return []
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return []
  }
  const payload = event?.payload
  const limits = payload?.rate_limits
  if (payload?.type !== 'token_count' || !limits || typeof limits !== 'object') return []
  const updatedAt = Date.parse(event.timestamp)
  if (Number.isNaN(updatedAt)) return []
  const out = []
  for (const key of ['primary', 'secondary']) {
    const value = limits[key]
    if (!value || !isFiniteNumber(value.window_minutes)) continue
    const windowMs = value.window_minutes * MINUTE
    const r = reading({
      pool: 'codex',
      window: windowKey(windowMs),
      used: value.used_percent,
      resetsAt: isFiniteNumber(value.resets_at) ? value.resets_at * 1000 : null,
      windowMs,
      updatedAt,
      source: 'codex log'
    })
    if (r) out.push(r)
  }
  return out
}

/** One paid message of a pi session log: { t, provider, cost }, or null. */
export function parsePiCost(line) {
  if (!line.includes('"cost"')) return null
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return null
  }
  const t = Date.parse(event?.timestamp)
  const cost = event?.message?.usage?.cost?.total
  const provider = event?.message?.provider
  return Number.isFinite(t) && isFiniteNumber(cost) && typeof provider === 'string' ? { t, provider, cost } : null
}

/** A `credits` entry is a budget in dollars, or { budget, renewsOn } with the day of the month it renews. */
export const budgetOf = (plan) => (isFiniteNumber(plan) ? plan : plan?.budget)

/**
 * The budget period around `now`, in UTC as pi's logs: from the last renewal to the next. A month
 * without that day renews on its last day. No renewal day means the 1st.
 */
export function creditWindow(plan, now) {
  const date = new Date(now)
  const year = date.getUTCFullYear()
  const month = date.getUTCMonth()
  const renewal = (m) => Date.UTC(year, m, Math.min(plan?.renewsOn ?? 1, new Date(Date.UTC(year, m + 1, 0)).getUTCDate()))
  const first = renewal(month) <= now ? month : month - 1
  return { start: renewal(first), end: renewal(first + 1) }
}

/** Dollars each budgeted provider spent since its last renewal. */
export function spendSince(items, credits, now) {
  const spent = {}
  const starts = new Map(Object.entries(credits).map(([provider, plan]) => [provider, creditWindow(plan, now).start]))
  for (const { t, provider, cost } of items) {
    if (starts.has(provider) && t >= starts.get(provider) && t <= now + FUTURE_SLACK_MS) spent[provider] = (spent[provider] ?? 0) + cost
  }
  return spent
}

export function creditReadings(spent, credits, now, { updatedAt = now, balanceAt = {} } = {}) {
  return Object.entries(credits).map(([provider, plan]) => {
    const { start, end } = creditWindow(plan, now)
    const budget = budgetOf(plan)
    return reading({
      pool: `credits:${provider}`,
      window: 'monthly',
      used: ((spent[provider] ?? 0) / budget) * 100,
      resetsAt: end,
      windowMs: end - start,
      updatedAt,
      source: 'pi logs',
      extra: {
        spent: Math.round((spent[provider] ?? 0) * 100) / 100, budget, ...(plan?.renewsOn ? { renewsOn: plan.renewsOn } : {}),
        ...(balanceAt[provider] === undefined ? {} : { balanceAt: balanceAt[provider] })
      }
    })
  })
}

/** pi's paid messages are kept this long: the longest renewal window and a day. */
export const PAID_DAYS = 32

/**
 * The credit readings for the budgets in config.json as they are now, from the paid messages kept
 * with the quota reading and the balances the owner recorded (`credits set`). The last recorded
 * balance of the current window wins: spent is the budget minus it, plus what pi logged after it
 * was read. With no such balance, spent is what pi logged since the renewal.
 *
 * Without paid messages (`quota.paid` null, or undefined) a reading cannot take a balance into
 * account, so one that does not already hold it is dropped and the pool is unknown. Null (pi's logs
 * not kept) also keeps only the readings made for a budget and renewal day still in config.json.
 */
export function applyCredits(quota, credits, events, now) {
  if (!quota) return quota
  const { paid, ...rest } = quota
  const isCredit = (r) => r.pool.startsWith('credits:')
  const providerOf = (r) => r.pool.slice('credits:'.length)
  // The last recorded balance read since `start`: the one that counts.
  const balanceSince = (provider, start) => events.findLast((event) => event.type === 'balance' && event.provider === provider &&
    isFiniteNumber(event.remaining) && event.at >= start && event.at <= now + FUTURE_SLACK_MS)
  if (!paid) {
    const readings = (rest.readings ?? []).filter((r) => {
      if (!isCredit(r)) return true
      const plan = credits[providerOf(r)]
      if (paid === null && (plan === undefined || r.extra?.budget !== budgetOf(plan) || r.extra?.renewsOn !== plan.renewsOn)) return false
      // The reading's own window: shadow mode rescales it and keeps the real renewal day.
      const last = balanceSince(providerOf(r), r.resetsAt ? r.resetsAt - r.windowMs : -Infinity)
      return !last || r.extra?.balanceAt === last.at
    })
    return { ...rest, readings }
  }
  const items = Object.entries(paid.items).flatMap(([provider, rows]) => rows.map(([t, cost]) => ({ t, provider, cost })))
  const spent = spendSince(items, credits, now)
  const balanceAt = {}
  for (const [provider, plan] of Object.entries(credits)) {
    const last = balanceSince(provider, creditWindow(plan, now).start)
    if (!last) continue
    const after = items.filter((item) => item.provider === provider && item.t > last.at && item.t <= now + FUTURE_SLACK_MS)
    spent[provider] = after.reduce((sum, item) => sum + item.cost, Math.max(0, budgetOf(plan) - last.remaining))
    balanceAt[provider] = last.at
  }
  const readings = creditReadings(spent, credits, now, { updatedAt: paid.at, balanceAt }).filter(Boolean)
  return { ...rest, readings: [...rest.readings.filter((r) => !isCredit(r)), ...readings] }
}

/** pi's paid messages as the cache keeps them, or null when they are not of that shape. */
function cachedPaid(paid) {
  if (!isFiniteNumber(paid?.at) || !paid.items || typeof paid.items !== 'object' || Array.isArray(paid.items)) return null
  const row = (item) => Array.isArray(item) && item.length === 2 && item.every(isFiniteNumber)
  return Object.values(paid.items).every((list) => Array.isArray(list) && list.every(row)) ? paid : null
}

/**
 * The same spend measured against other budgets (shadow mode): a credits reading whose budget
 * differs is rescaled from its spend; one whose budget the other settings drop is dropped. The
 * renewal day stays the real one: the reading holds no spend from before it.
 */
export function rebudgetCredits(readings, from, to) {
  return readings.flatMap((r) => {
    if (!r?.pool?.startsWith('credits:')) return [r]
    const provider = r.pool.slice('credits:'.length)
    const budget = budgetOf(to[provider])
    if (budget === budgetOf(from[provider])) return [r]
    if (!isFiniteNumber(budget)) return []
    if (!isFiniteNumber(r.extra?.spent)) return [r]
    return [{ ...r, used: (r.extra.spent / budget) * 100, extra: { ...r.extra, budget } }]
  })
}

/** Newest reading per pool and window; on a tie the earlier source (Orca first) wins. */
export function mergeReadings(readings) {
  const best = new Map()
  for (const r of readings) {
    if (!r) continue
    const k = `${r.pool}|${r.window}`
    const previous = best.get(k)
    if (!previous || r.updatedAt > previous.updatedAt) best.set(k, r)
  }
  return [...best.values()]
}

/**
 * Readings of the previous poll for windows this poll did not report. A window a source reported
 * and then dropped keeps its last reading, which turns unknown once stale; it is never silently
 * forgotten. Readings older than eight days are let go: a window missing for more than a week
 * means the source no longer reports it, and the pool is then judged on the windows it does report.
 */
export function carryForward(previous, fresh, now, gone = []) {
  const have = new Set(fresh.map((r) => `${r.pool}|${r.window}`))
  const dropped = new Set(gone)
  const kept = (previous ?? []).filter(
    (r) =>
      r && typeof r.pool === 'string' && !dropped.has(r.pool) && !have.has(`${r.pool}|${r.window}`) && isFiniteNumber(r.updatedAt) && now - r.updatedAt < 8 * DAY
  )
  return [...fresh, ...kept]
}

/**
 * Points booked on one window: every `open` item (see consumption.mjs), and the others only while
 * no newer reading has seen them, for at most `reservationMinutes`. The learned cost of the item's
 * level wins over the number the route stored.
 */
export function reservedPoints(pool, reservations, newestReading, quotaCfg, now, cost = null) {
  let total = 0
  for (const item of reservations) {
    if (item.pool !== pool) continue
    if (!item.open && (now - item.t >= quotaCfg.reservationMinutes * MINUTE || item.t <= newestReading)) continue
    const points = cost?.[item.level] ?? item.reserved ?? quotaCfg.reserve?.[item.level]
    total += isFiniteNumber(points) ? points : 0
  }
  return Math.round(total * 100) / 100
}

const DRIFT_FROM_MS = 10 * MINUTE
const DRIFT_CAP = 15

/**
 * Points an old reading has probably missed: its age at the window's recent rate, or at the even
 * pace of the window when no rate is known. Zero for a fresh reading.
 */
function driftOf(r, rates, now) {
  const age = now - r.updatedAt
  if (age <= DRIFT_FROM_MS || !isCurrent(r, now)) return 0
  const rate = rates?.get(`${r.pool}|${r.window}`) ?? 100 / (r.windowMs / HOUR)
  return Math.round(Math.min(DRIFT_CAP, rate * (age / HOUR)) * 100) / 100
}

/**
 * The state of every pool that has a reading, plus any extra pools named (as unknown). `learned`
 * holds what consumption.mjs knows: `costs` per job and recent `rates`, both by pool and window.
 */
export function poolStates(readings, reservations, quotaCfg, now, extraPools = [], learned = {}, benefits = {}) {
  const byPool = new Map()
  for (const r of readings) {
    if (!byPool.has(r.pool)) byPool.set(r.pool, [])
    byPool.get(r.pool).push(r)
  }
  for (const pool of extraPools) if (!byPool.has(pool)) byPool.set(pool, [])
  const states = []
  for (const [pool, list] of byPool) {
    const credits = pool.startsWith('credits:')
    const newest = list.reduce((max, r) => Math.max(max, r.updatedAt), 0)
    const reservedOn = (window) => reservedPoints(pool, reservations, newest, quotaCfg, now, learned.costs?.get(`${pool}|${window}`))
    // Credits are paced to the day (today's share is spendable); subscriptions keep the 10% floor.
    const floorOf = (r) => (credits ? (DAY / r.windowMs) * 100 : 10)
    const windows = list
      .map((r) => {
        const current = isCurrent(r, now)
        const elapsed = r.resetsAt ? clamp(((now - (r.resetsAt - r.windowMs)) / r.windowMs) * 100, floorOf(r), 100) : null
        const reserved = reservedOn(r.window)
        const drift = driftOf(r, learned.rates, now)
        const used = r.used + reserved + drift
        return {
          window: r.window,
          used,
          rawUsed: r.used,
          reserved,
          drift,
          elapsed,
          pace: elapsed === null ? null : used - elapsed,
          current,
          ageMs: Math.max(0, now - r.updatedAt),
          source: r.source,
          resetsAt: r.resetsAt,
          reason: current ? null : unknownReason(r, now),
          ...(r.extra ? { extra: r.extra } : {})
        }
      })
      .sort((a, b) => (a.window === 'session' ? -1 : 1) - (b.window === 'session' ? -1 : 1))
    const known = windows.filter((w) => w.current)
    const pace = known.length ? Math.max(...known.map((w) => w.pace)) : null
    const missing = (quotaCfg.expect?.[pool] ?? []).filter((window) => !windows.some((w) => w.window === window))
    let state
    let reason = null
    const atCutoff = known.some((w) => w.used >= Math.min(95, quotaCfg.stopAt))
    const complete = windows.length > 0 && known.length === windows.length && !missing.length
    const extraBalance = !credits && atCutoff && complete
      ? currentExtraBalance(benefits[pool]?.extraUsage, quotaCfg.extraUsage?.[pool], list, now) : null
    if (atCutoff) state = extraBalance === null ? 'blocked' : 'extra'
    else if (!windows.length || known.length < windows.length || missing.length) {
      state = 'unknown'
      reason = windows.find((w) => !w.current)?.reason ?? (windows.length && missing.length ? `no ${missing[0]} reading` : 'no reading')
    } else if (credits) state = pace > 0 ? 'paused' : 'behind'
    else state = pace > PACE_BAND ? 'ahead' : pace < -PACE_BAND ? 'behind' : 'ok'
    if (state === 'paused') reason = 'ahead of month pace'
    // The longest window says what is booked on the pool as a whole.
    const longest = list.reduce((max, r) => (!max || r.windowMs > max.windowMs ? r : max), null)
    const reserved = longest ? windows.find((w) => w.window === longest.window).reserved : reservedOn(null)
    states.push({ pool, credits, state, pace, reserved, windows, reason, ...(extraBalance === null ? {} : { extraBalance }) })
  }
  return states.sort((a, b) => a.pool.localeCompare(b.pool))
}

/**
 * The amounts add up what pi logged on this computer, from the renewal or from the last balance the
 * owner read on the provider's page. They are never the account's live balance.
 */
const CREDIT_TEXT = {
  en: {
    money: (spent, budget) => `${spent} of ${budget}`, estimate: 'estimate from local logs', balance: (day) => `balance read on ${day}, then estimated from local logs`, renews: (day) => `renews ${day}`,
    assumed: 'renewal day not set, 1st assumed', stopped: 'stopped by this estimate',
    spent: (provider, used) => `${provider} API credits: monthly budget reached by estimate, ${used}%`,
    near: (provider, used) => `${provider} API credits: about ${used}% of the monthly budget used`,
    gone: (elapsed) => `month ${elapsed}% gone`
  },
  it: {
    money: (spent, budget) => `${spent} su ${budget}`, estimate: 'stima dai log locali', balance: (day) => `saldo letto il ${day}, poi stimato dai log locali`, renews: (day) => `rinnovo ${day}`,
    assumed: 'giorno di rinnovo non impostato, si assume il 1°', stopped: 'fermato da questa stima',
    spent: (provider, used) => `crediti API ${provider}: budget del mese raggiunto secondo la stima, ${used}%`,
    near: (provider, used) => `crediti API ${provider}: usato circa ${used}% del budget del mese`,
    gone: (elapsed) => `mese trascorso al ${elapsed}%`
  }
}

const dayOf = (at) => new Date(at).toISOString().slice(0, 10)
const sourceText = (t, balanceAt) => (isFiniteNumber(balanceAt) ? t.balance(dayOf(balanceAt)) : t.estimate)

/** "codex week 41% used / 55% elapsed (−14), 5h −16: ok" */
export function describePool(state, now = Date.now(), locale = 'en') {
  if (!state) return 'quota unknown (no reading)'
  if (state.pausedUntil) return `${state.pool} paused by a usage limit until ${formatUntil(state.pausedUntil, now)}`
  if (state.state === 'unknown') return `${state.pool} quota unknown (${state.reason})`
  const parts = state.windows
    .filter((w) => w.current)
    .map((w, i) =>
      i === 0
        ? `${WINDOW_LABEL[w.window] ?? w.window} ${Math.round(w.used)}% used / ${Math.round(w.elapsed)}% elapsed (${signed(w.pace)})`
        : `${WINDOW_LABEL[w.window] ?? w.window} ${signed(w.pace)}`
    )
  const credit = state.windows.find((w) => w.extra)?.extra
  const renews = state.credits && state.windows.find((w) => w.window === 'monthly')?.resetsAt
  const t = CREDIT_TEXT[locale] ?? CREDIT_TEXT.en
  const renewal = !credit?.renewsOn ? t.assumed : renews ? t.renews(new Date(renews).toISOString().slice(0, 10)) : null
  const money = credit ? ` (${[t.money(credit.spent, credit.budget), sourceText(t, credit.balanceAt), renewal].filter(Boolean).join(', ')})` : ''
  const old = state.windows.filter((w) => w.current && w.drift >= 1).sort((a, b) => b.drift - a.drift)[0]
  const doubt = old ? ` (reading ${formatAge(old.ageMs)} old, +${Math.round(old.drift)} assumed)` : ''
  const label = { ok: 'ok', ahead: 'ahead of pace, use sparingly', behind: 'behind pace, use first', paused: 'ahead of month pace, paused', blocked: state.credits ? t.stopped : 'exhausted', unusable: `not usable, ${creditReason(state.reason, locale)}` }[state.state]
  return `${state.pool} ${parts.join(', ')}${money}${doubt}: ${state.state === 'extra' ? describeExtraUsage(state.extraBalance, locale) : label}`
}

/**
 * Monthly API credits at or past `warnAt` % of the budget (and past 100 %), from the raw spend,
 * without reservations. One entry per credit pool that passes: { pool, provider, used, level,
 * spent, budget, elapsed, assumed }. `level` is 100 once the estimate reaches the budget, else
 * `warnAt`. `assumed` is true when no renewal day is set, so the month is counted from the 1st.
 */
export function creditAlerts(states, warnAt = 80) {
  const out = []
  for (const state of states) {
    if (!state.credits) continue
    const w = state.windows.find((item) => item.window === 'monthly' && item.current)
    if (!w) continue
    const used = w.rawUsed ?? w.used
    if (used < warnAt) continue
    out.push({
      pool: state.pool,
      provider: state.pool.slice('credits:'.length),
      // Below 100 % never rounds up to 100: the panel and the bar read 100 as "spent".
      used: used >= 100 ? Math.round(used) : Math.min(99, Math.round(used)),
      level: used >= 100 ? 100 : warnAt,
      spent: w.extra?.spent ?? null,
      budget: w.extra?.budget ?? null,
      elapsed: w.elapsed === null ? null : Math.round(w.elapsed),
      assumed: !w.extra?.renewsOn,
      ...(w.extra?.balanceAt === undefined ? {} : { balanceAt: w.extra.balanceAt })
    })
  }
  return out
}

/** "openai API credits: about 85% of the monthly budget used (85 of 100, estimate from local logs, month 33% gone)" */
export function describeAlert(alert, locale = 'en') {
  const t = CREDIT_TEXT[locale] ?? CREDIT_TEXT.en
  const reached = alert.level >= 100
  const details = [
    alert.spent !== null && alert.budget !== null ? t.money(alert.spent, alert.budget) : null, sourceText(t, alert.balanceAt),
    !reached && alert.elapsed !== null ? t.gone(alert.elapsed) : null, alert.assumed ? t.assumed : null
  ].filter(Boolean).join(', ')
  return `${(reached ? t.spent : t.near)(alert.provider, alert.used)} (${details})`
}

// ---------------------------------------------------------------- reading the sources (I/O)

function runFile(bin, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) =>
      resolve(error ? '' : String(stdout))
    )
  })
}

/** Files under `dir` ending in `suffix`, or null when the folder cannot be read at all. */
async function listFiles(dir, suffix) {
  try {
    const names = await readdir(dir, { recursive: true })
    return names.filter((name) => name.endsWith(suffix)).map((name) => path.join(dir, name))
  } catch {
    return null
  }
}

async function newestFiles(files, limit, notBefore = 0) {
  const stamped = []
  for (const file of files) {
    try {
      const info = await stat(file)
      if (info.mtimeMs >= notBefore) stamped.push([info.mtimeMs, file])
    } catch {
      /* Gone since the listing. */
    }
  }
  return stamped.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, file]) => file)
}

/** The last quota reading the plugin worker saved, so the CLI need not read every source again. */
export async function loadQuotaCache(file, maxAgeMs, now = Date.now()) {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'))
    if (!isFiniteNumber(data?.at) || !Array.isArray(data.readings) || now - data.at > maxAgeMs) return null
    // A cache with no `paid` (an older version wrote it) is read as "pi's logs not kept": null.
    return { at: data.at, readings: data.readings.filter((r) => r && typeof r.pool === 'string'), errors: data.errors ?? [], paid: cachedPaid(data.paid), benefits: cleanBenefits(data.benefits) }
  } catch {
    return null
  }
}

export async function saveQuotaCache(file, quota) {
  const { mkdir, rename, writeFile } = await import('node:fs/promises')
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify({ at: quota.at, readings: quota.readings, errors: quota.errors, benefits: quota.benefits, ...(quota.paid ? { paid: quota.paid } : {}) }), { mode: 0o600 })
  await rename(temp, file)
}

/**
 * Reads every enabled source. Never throws: a source that fails adds a note to `errors`.
 * `deps` lets tests replace the Orca CLI and the home folder.
 */
export async function readQuota(config, deps = {}) {
  const now = deps.now ?? Date.now()
  const home = deps.home
  const orcaBin = deps.orcaBin ?? (orcaCommand())
  const run = deps.run ?? runFile
  const sources = config.sources
  const readings = []
  const errors = []
  let gone = []
  let benefits = {}
  // Null until pi's logs are read, also when there is nothing to read them for: a credit reading
  // carried from an earlier poll is then checked against the budgets of now.
  let paidLog = null
  if (sources.orca) {
    const out = await run(orcaBin, ['account', 'list', '--json'], 20_000)
    try {
      const payload = JSON.parse(out)
      const own = parseOrcaAccounts(payload)
      readings.push(...own)
      benefits = parseOrcaBenefits(payload, own)
      gone = unusedOrcaPools(payload)
    } catch {
      errors.push('orca account list gave no readable answer')
    }
  }
  if (sources.agyUsage && config.arms.some((arm) => arm.agent === 'antigravity')) {
    const fresh = new Set(readings.filter((r) => isCurrent(r, now)).map((r) => `${r.pool}|${r.window}`))
    const pools = config.arms.filter((arm) => arm.agent === 'antigravity').map((arm) => arm.pool)
    if (pools.some((pool) => !['session', 'weekly'].every((window) => fresh.has(`${pool}|${window}`)))) {
      const out = await run('agy', ['usage'], 20_000)
      readings.push(...parseAgyUsage(out, deps.now ?? Date.now()).filter((r) => r.resetsAt && !fresh.has(`${r.pool}|${r.window}`)))
    }
  }
  if (home && sources.claudeCache) {
    try {
      readings.push(...parseClaudeCache(JSON.parse(await readFile(path.join(home, '.claude.json'), 'utf8'))))
    } catch {
      /* No Claude Code on this machine, or no cache yet. */
    }
  }
  if (home && sources.codexLogs) {
    const files = await newestFiles((await listFiles(path.join(home, '.codex', 'sessions'), '.jsonl')) ?? [], 30, now - 8 * DAY)
    for (const file of files) {
      try {
        for (const line of (await readFile(file, 'utf8')).split('\n')) readings.push(...parseCodexLogLine(line))
      } catch {
        /* Unreadable log: skip. */
      }
    }
  }
  const providers = Object.keys(config.credits)
  if (home && sources.piLogs && providers.length) {
    const paid = []
    const listed = await listFiles(path.join(home, '.pi', 'agent', 'sessions'), '.jsonl')
    if (listed === null) {
      // No pi log folder is no data, not zero spend: the credit pools stay unknown.
      errors.push('pi session logs not found')
    } else {
      let unreadable = 0
      for (const file of await newestFiles(listed, 5000, now - PAID_DAYS * DAY)) {
        try {
          for (const line of (await readFile(file, 'utf8')).split('\n')) {
            const item = parsePiCost(line)
            if (item) paid.push(item)
          }
        } catch {
          unreadable++
        }
      }
      if (unreadable) errors.push('some pi session logs could not be read')
      else {
        readings.push(...creditReadings(spendSince(paid, config.credits, now), config.credits, now))
        const items = new Map()
        for (const { t, provider, cost } of paid) {
          if (t < now - PAID_DAYS * DAY) continue
          if (!items.has(provider)) items.set(provider, [])
          items.get(provider).push([t, cost])
        }
        paidLog = { at: now, items: Object.fromEntries(items) }
      }
    }
  }
  // Pools Orca reports as having no usage at all, unless another source did read them.
  const read = new Set(readings.map((r) => r.pool))
  return { at: now, readings: mergeReadings(readings), errors, gone: gone.filter((pool) => !read.has(pool)), paid: paidLog, benefits }
}
