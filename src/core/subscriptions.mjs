// Benefits Orca reports separately from subscription windows. Never carry them across polls.
import { DAY, isFiniteNumber, MINUTE } from './util.mjs'

export const subscriptionPool = (value) => typeof value === 'string' && /^(?:[a-z0-9][a-z0-9_-]{0,31})(?::[a-z0-9][a-z0-9_-]{0,31})?$/.test(value) && !value.startsWith('credits:')

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/
const validTime = (value) => isFiniteNumber(value) && value > 0 && value <= 8.64e15

/** Expiry is an epoch timestamp in ms or ISO time with a zone. */
export function resetExpiry(value) {
  if (typeof value === 'string' && ISO.test(value)) {
    const day = Date.parse(`${value.slice(0, 10)}T00:00:00Z`)
    if (!validTime(day) || new Date(day).toISOString().slice(0, 10) !== value.slice(0, 10)) return null
    value = Date.parse(value)
  }
  return validTime(value) ? value : null
}

function reportedReset(value) {
  const { availableCount, nextExpiresAt } = value ?? {}
  if (!Number.isSafeInteger(availableCount) || availableCount < 0) return null
  const expiry = nextExpiresAt == null ? null : resetExpiry(nextExpiresAt)
  if ((nextExpiresAt != null && !expiry) || (!availableCount && expiry)) return null
  return { availableCount, nextExpiresAt: expiry }
}

function extraBalance(value) {
  return value?.enabled === true && value.disabledReason == null && value.unit === 'credits' && (value.unlimited === undefined || typeof value.unlimited === 'boolean') &&
    isFiniteNumber(value.balance) && value.balance > 0 ? value.balance : null
}

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const current = (at, now) => validTime(at) && at <= now + MINUTE && now - at <= 30 * MINUTE
const windowNames = ['session', 'weekly', 'monthly']

/** Keep only the balance, its matching Orca windows, and the timestamped reset count. */
export function cleanBenefits(data) {
  if (!object(data)) return {}
  return Object.fromEntries(Object.entries(data).flatMap(([pool, value]) => {
    if (!subscriptionPool(pool) || !object(value)) return []
    const extra = value.extraUsage
    const extraUsage = object(extra) && validTime(extra.updatedAt) && isFiniteNumber(extra.balance) && extra.balance > 0 &&
      Array.isArray(extra.windows) && extra.windows.length && extra.windows.every((w) => windowNames.includes(w))
      ? { balance: extra.balance, updatedAt: extra.updatedAt, windows: [...new Set(extra.windows)] } : null
    const resetInfo = object(value.reset) && validTime(value.reset.updatedAt) ? reportedReset(value.reset) : null
    const reset = resetInfo ? { ...resetInfo, updatedAt: value.reset.updatedAt } : null
    return extraUsage || reset ? [[pool, { extraUsage, reset }]] : []
  }))
}

export function parseOrcaBenefits(payload, readings) {
  const limits = payload?.result?.rateLimits
  if (!object(limits)) return {}
  return cleanBenefits(Object.fromEntries(Object.entries(limits).flatMap(([pool, data]) => {
    if (!subscriptionPool(pool) || !object(data) || data.error || (data.status !== undefined && data.status !== 'ok')) return []
    const attempted = data.usageMetadata?.attemptedAccount?.accountId
    const read = data.usageMetadata?.readingAccount?.accountId
    const balance = attempted != null && read != null && attempted !== read ? null : extraBalance(data.extraUsage)
    const { updatedAt } = data
    const windows = readings.filter((r) => r.pool === pool && r.updatedAt === updatedAt).map((r) => r.window)
    const reset = object(data.rateLimitResetCredits) ? { ...data.rateLimitResetCredits, updatedAt } : null
    return [[pool, { extraUsage: { balance, updatedAt, windows }, reset }]]
  })))
}

export function knownSubscriptionPools(arms, quota) {
  return [...new Set([...arms.map((arm) => arm.pool), ...(quota?.readings ?? []).map((r) => r.pool),
    ...Object.keys(cleanBenefits(quota?.benefits))].filter(subscriptionPool))].sort()
}

/** The plan windows must be from the same recent Orca reading as the balance. */
export function currentExtraBalance(value, policy, windows, now) {
  if (policy?.enabled !== true || !isFiniteNumber(policy.minBalance) || policy.minBalance < 0) return null
  return current(value?.updatedAt, now) && isFiniteNumber(value.balance) && value.balance > 0 && value.balance >= policy.minBalance &&
    windows.every((w) => w.source === 'orca' && w.updatedAt === value.updatedAt && value.windows?.includes(w.window)) ? value.balance : null
}

export function currentReportedReset(value, now) {
  const reset = current(value?.updatedAt, now) ? reportedReset(value) : null
  return reset && (!reset.nextExpiresAt || reset.nextExpiresAt > now) ? reset : null
}

/** One manually noted reset per pool, kept until it expires or is marked used. */
export function manualResets(events, now) {
  const out = new Map()
  for (const event of events) {
    if (event.type !== 'reset' || !subscriptionPool(event.provider) || !['owner', 'coordinator'].includes(event.author) || event.t > now) continue
    if (event.used === true) out.delete(event.provider)
    else if (validTime(event.expiresAt)) out.set(event.provider, event.expiresAt)
  }
  for (const [provider, expiry] of out) if (expiry <= now) out.delete(provider)
  return out
}

export function resetView(reported, noted, windows, now) {
  const seen = currentReportedReset(reported, now)
  const reset = seen ? { ...seen, source: 'orca' }
    : noted ? { availableCount: 1, nextExpiresAt: noted, source: 'manual' } : null
  if (!reset || !reset.availableCount) return reset
  const week = windows.find((window) => window.window === 'weekly' && window.current)
  const advice = reset.nextExpiresAt && reset.nextExpiresAt - now <= 2 * DAY ? 'expiring'
    : week?.rawUsed >= 90 && week.resetsAt - now >= DAY ? 'high' : 'wait'
  return { ...reset, advice }
}

const TEXT = {
  en: {
    extra: (balance) => `plan at routing cutoff, extra credits (${Math.floor(balance)} left)`,
    count: (n) => `${n} free ${n === 1 ? 'reset' : 'resets'} available`,
    expiry: (time) => `next expires ${time} UTC`,
    manual: 'noted by hand',
    pause: (pool) => `A recorded pause stays in effect. If the limit is gone, end it separately: arkrouter record ${pool} --limit-until 0.`,
    expiring: 'Expires soon. Consider using it if you need more quota.',
    high: 'Worth considering now: weekly use is high and at least a day remains.',
    wait: 'Save it for high use with at least a day left, or until it is close to expiry.'
  },
  it: {
    extra: (balance) => `piano alla soglia di utilizzo, crediti extra (${Math.floor(balance)} rimasti)`,
    count: (n) => `${n} ${n === 1 ? 'reset gratuito disponibile' : 'reset gratuiti disponibili'}`,
    expiry: (time) => `prossima scadenza ${time} UTC`,
    manual: 'segnato a mano',
    pause: (pool) => `Una pausa registrata resta attiva. Se il limite è finito, togli la pausa a parte: arkrouter record ${pool} --limit-until 0.`,
    expiring: 'Scade a breve. Valuta se usarlo se ti serve più quota.',
    high: 'Può valere la pena usarlo ora: il consumo settimanale è alto e manca almeno un giorno.',
    wait: 'Tienilo per quando il consumo è alto e manca almeno un giorno, o quando è vicino alla scadenza.'
  }
}

export const describeExtraUsage = (balance, locale) => (TEXT[locale] ?? TEXT.en).extra(balance)

export const describeResetPause = (pool, locale) => (TEXT[locale] ?? TEXT.en).pause(pool)

export function describeReset(reset, locale, pausedPool) {
  const t = TEXT[locale] ?? TEXT.en
  const expiry = reset.nextExpiresAt ? new Date(reset.nextExpiresAt).toISOString().slice(0, 16).replace('T', ' ') : null
  const line = [t.count(reset.availableCount), expiry ? t.expiry(expiry) : null, reset.source === 'manual' ? t.manual : null].filter(Boolean).join(', ')
  return `${line}${reset.advice ? `. ${t[reset.advice]}` : ''}${pausedPool ? `${reset.advice ? ' ' : '. '}${t.pause(pausedPool)}` : ''}`
}
