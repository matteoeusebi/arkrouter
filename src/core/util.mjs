// Small shared helpers: time units, a seedable random source and Beta sampling.

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const WEEK = 7 * DAY

export function repositoryId(workspace) {
  const separator = typeof workspace === 'string' ? workspace.indexOf('::') : -1
  return separator > 0 ? workspace.slice(0, separator) : null
}

export const sameCommit = (a, b) => a.startsWith(b) || b.startsWith(a)

/** A seedable uniform [0, 1) source (mulberry32), so tests can repeat a draw. */
export function seededRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function normal(rand) {
  // Box-Muller; 1 - u keeps log away from 0.
  const u = 1 - rand()
  const v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

/** Gamma(shape, 1) by Marsaglia and Tsang; shapes below 1 use the usual boost. */
export function gammaSample(shape, rand) {
  if (!(shape > 0)) throw new RangeError('gamma shape must be positive')
  if (shape < 1) return gammaSample(shape + 1, rand) * Math.pow(1 - rand(), 1 / shape)
  const d = shape - 1 / 3
  const c = 1 / Math.sqrt(9 * d)
  for (;;) {
    let x, v
    do {
      x = normal(rand)
      v = 1 + c * x
    } while (v <= 0)
    v = v * v * v
    const u = 1 - rand()
    if (u < 1 - 0.0331 * x * x * x * x) return d * v
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v
  }
}

/** One draw from Beta(alpha, beta). */
export function betaSample(alpha, beta, rand) {
  const x = gammaSample(alpha, rand)
  const y = gammaSample(beta, rand)
  return x / (x + y)
}

export const clamp = (value, low, high) => Math.min(high, Math.max(low, value))

export const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value)

/** "3.4 h" or "12 min": how old a reading is, for reason lines. */
export function formatAge(ms) {
  if (ms < HOUR) return `${Math.max(0, Math.round(ms / MINUTE))} min`
  if (ms < 2 * DAY) return `${(ms / HOUR).toFixed(1)} h`
  return `${Math.round(ms / DAY)} d`
}

/** Signed whole number with a real minus sign, as in "−14" or "+3". */
export function signed(value) {
  const rounded = Math.round(value)
  if (rounded === 0) return '0'
  return rounded > 0 ? `+${rounded}` : `−${Math.abs(rounded)}`
}

/**
 * Ids: a letter or digit, then letters, digits and . : + / | = _ - only, at most 160 characters.
 * No spaces, no "@" and no leading "/" or "~", so prompt text, emails and local paths never fit.
 */
export const ID = /^[A-Za-z0-9][\w.:+\/|=-]{0,159}$/

export function isId(value) {
  return typeof value === 'string' && ID.test(value)
}
