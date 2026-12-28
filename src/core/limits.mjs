// Timed pauses after a usage limit. When a worker stops on "usage limit reached, resets at 3pm"
// or "rate limit, try again in 20 minutes", its pool is paused until that time; with no readable
// time, for `quota.limitPauseMinutes`. A paused pool routes like an exhausted one: skipped while
// another has room. The message text itself is never stored, only the pool and the end time.
import { DAY, HOUR, isFiniteNumber, MINUTE } from './util.mjs'

/** The longest pause one record can set. */
export const MAX_PAUSE_MS = 7 * DAY

const LIMIT_WORDS = /\b(usage limit|rate limit|rate-limit|limit reached|limit exceeded|quota exceeded|too many requests|resets? at|resets? in|try again (in|at|after)|limite di utilizzo|riprova (tra|fra|alle))\b/i

/**
 * `--limit-until` as given on the command line or over MCP: minutes from now ("90"), or a date and
 * time ("2026-12-10T15:30:00Z"). 0 or "now" ends a pause. Returns the end time in ms, or null.
 */
export function parseLimitUntil(value, now) {
  if (isFiniteNumber(value)) return minutesFrom(value, now)
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (text === 'now') return now
  if (/^\d+(\.\d+)?$/.test(text)) return minutesFrom(Number(text), now)
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text)) return null
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return null
  if (at <= now) return now
  return at - now > MAX_PAUSE_MS ? null : at
}

function minutesFrom(minutes, now) {
  if (!(minutes >= 0) || minutes * MINUTE > MAX_PAUSE_MS) return null
  return now + Math.round(minutes * MINUTE)
}

const UNIT_MS = { s: 1000, sec: 1000, second: 1000, m: MINUTE, min: MINUTE, minute: MINUTE, h: HOUR, hr: HOUR, hour: HOUR, d: DAY, day: DAY, ora: HOUR, ore: HOUR, minuto: MINUTE, minuti: MINUTE, giorno: DAY, giorni: DAY }

function unitMs(word) {
  const w = word.toLowerCase()
  if (UNIT_MS[w]) return UNIT_MS[w]
  return UNIT_MS[w.replace(/s$/, '')] ?? null
}

/** "2 hours 30 minutes", "45m", "1h30m": a duration in ms, or null. */
function durationIn(text) {
  let total = 0
  let found = false
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const ms = unitMs(match[2])
    if (!ms) break
    total += Number(match[1]) * ms
    found = true
  }
  return found ? total : null
}

/** The wall clock of `at` in an IANA time zone: [year, month (0-11), day, hours, minutes]. */
function wallClock(at, zone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(at))
  const part = (type) => Number(parts.find((item) => item.type === type).value)
  return [part('year'), part('month') - 1, part('day'), part('hour'), part('minute')]
}

/**
 * The instant of a wall-clock time in `zone`: 'local' (this computer), 'UTC', or an IANA name.
 * Days past the end of a month roll over, as in Date.UTC.
 */
function instantOf(year, month, day, hours, minutes, zone) {
  if (zone === 'local') return new Date(year, month, day, hours, minutes, 0, 0).getTime()
  const wall = Date.UTC(year, month, day, hours, minutes)
  if (zone === 'UTC') return wall
  // Guess with the zone's offset at the wall time, then once more at the guess (offsets change).
  let at = wall
  for (let i = 0; i < 2; i++) {
    const [y, mo, d, h, mi] = wallClock(at, zone)
    at = wall - (Date.UTC(y, mo, d, h, mi) - at)
  }
  return at
}

/** Today's date in `zone` at `now`. */
function dateIn(now, zone) {
  if (zone === 'UTC') {
    const date = new Date(now)
    return [date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()]
  }
  if (zone === 'local') {
    const date = new Date(now)
    return [date.getFullYear(), date.getMonth(), date.getDate()]
  }
  return wallClock(now, zone).slice(0, 3)
}

/** A zone a message names: "UTC", "GMT", or "(Area/City)"; anything else is local time. */
function zoneOf(word) {
  if (!word) return 'local'
  if (/^(utc|gmt|z)$/i.test(word)) return 'UTC'
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: word })
    return word
  } catch {
    return 'local'
  }
}

/**
 * "3pm", "3:30 PM", "15:30": the next such time after `now`, on the clock of `zone`. The next day
 * is the next calendar day on that clock, so a change to or from summer time moves nothing.
 */
function clockTime(text, now, zone = 'local') {
  const match = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/i.exec(text.trim())
  if (!match) return null
  let hours = Number(match[1])
  const minutes = Number(match[2] ?? 0)
  const half = match[3]?.toLowerCase()
  if (!half && match[2] === undefined) return null
  if (minutes > 59 || hours > 23 || (half && (hours < 1 || hours > 12))) return null
  if (half === 'pm' && hours < 12) hours += 12
  if (half === 'am' && hours === 12) hours = 0
  const [year, month, day] = dateIn(now, zone)
  const today = instantOf(year, month, day, hours, minutes, zone)
  return today > now ? today : instantOf(year, month, day + 1, hours, minutes, zone)
}

/**
 * Reads a usage-limit message. Returns null when the text is not about a limit; otherwise
 * `{ until, parsed }`, where `parsed` is false when no time could be read and the default applies.
 */
export function parseLimitMessage(text, now, defaultMinutes) {
  if (typeof text !== 'string') return null
  const message = text.slice(0, 4096)
  if (!LIMIT_WORDS.test(message)) return null
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(message)
  if (iso) {
    const at = Date.parse(iso[1])
    if (Number.isFinite(at) && at > now && at - now <= MAX_PAUSE_MS) return { until: at, parsed: true }
  }
  const relative = /\b(?:in|tra|fra|after)\s+((?:\d+(?:\.\d+)?\s*[a-z]+[\s,]*(?:and\s+|e\s+)?){1,3})/i.exec(message)
  if (relative) {
    const ms = durationIn(relative[1])
    if (ms && ms <= MAX_PAUSE_MS) return { until: now + Math.round(ms), parsed: true }
  }
  const clock = /\b(?:resets?|try again|riprova)\s+(?:at|alle|after)\s+([0-9][0-9:.]*\s*(?:am|pm)?)(?:\s*(?:(UTC|GMT)\b|\(\s*(UTC|GMT|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)\s*\)))?/i.exec(message)
  if (clock) {
    const at = clockTime(clock[1], now, zoneOf(clock[2] ?? clock[3]))
    if (at) return { until: at, parsed: true }
  }
  return { until: now + defaultMinutes * MINUTE, parsed: false }
}

/**
 * The latest limit record per pool, if it still runs at `now`: Map pool -> { until, t, via }.
 * A capped record (author `worker`: a worker, or anyone over MCP) may start or extend a pause,
 * never end or shorten one; only the owner or the work's coordinator may.
 */
export function activePauses(events, now) {
  const latest = new Map()
  for (const event of events) {
    if (event.type !== 'record' || event.kind !== 'limit' || typeof event.pool !== 'string' || !isFiniteNumber(event.until)) continue
    const previous = latest.get(event.pool)
    if (previous && event.t < previous.t) continue
    if (previous && event.author === 'worker' && previous.until > event.until && previous.until > event.t) continue
    latest.set(event.pool, event)
  }
  const out = new Map()
  for (const [pool, event] of latest) {
    if (event.until > now && event.until - event.t <= MAX_PAUSE_MS + MINUTE) out.set(pool, { until: event.until, t: event.t, via: event.via })
  }
  return out
}

/**
 * Pool states with the running pauses laid over them. A paused pool keeps its readings, but its
 * state is "paused" and `pausedUntil` says until when. A pool with no reading gets a state.
 */
export function applyPauses(states, pauses) {
  if (!pauses.size) return states
  const out = states.map((state) => {
    const pause = pauses.get(state.pool)
    return pause ? { ...state, state: 'paused', pausedUntil: pause.until, reason: 'usage limit' } : state
  })
  for (const [pool, pause] of pauses) {
    if (out.some((state) => state.pool === pool)) continue
    out.push({ pool, credits: pool.startsWith('credits:'), state: 'paused', pace: null, reserved: 0, windows: [], reason: 'usage limit', pausedUntil: pause.until })
  }
  return out.sort((a, b) => a.pool.localeCompare(b.pool))
}

/** "15:30", or "2026-12-11 15:30" when not today: a local time for reason lines. */
export function formatUntil(until, now) {
  const date = new Date(until)
  const pad = (n) => String(n).padStart(2, '0')
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const today = new Date(now)
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
  return sameDay ? time : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`
}
