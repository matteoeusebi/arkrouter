// What the worker sends the panel. Mirrors status() in src/core/router.mjs plus `meta`.
export type ArmRow = {
  arm: string
  agent: string
  model: string
  effort: string
  score: number
  runs: number
  roleRuns: number
  totalRuns: number
  borrowed: 'role' | 'global' | null
  /** The older version whose runs give this arm its starting score. */
  borrowedStart?: { from: string; runs: number; weight: number } | null
  status: 'best' | 'ok' | 'trying' | 'last resort' | 'paused' | 'exhausted' | 'ruled out' | 'forbidden' | 'quota unknown'
  pool: string
  imported: number
}
export type PoolWindow = {
  window: 'session' | 'weekly' | 'monthly'
  used: number
  elapsed: number | null
  pace: number | null
  current: boolean
  ageMinutes: number
  source: string
  spent?: number
  budget?: number
  /** When the credits renew (ms, midnight UTC). */
  renewsAt?: number | null
  /** The day of the month in the config; null when it is not set and the 1st is assumed. */
  renewsOn?: number | null
  /** When the owner read the balance the amounts start from (ms); null with no reading. */
  balanceAt?: number | null
}
export type PoolRow = {
  pool: string
  state: 'ok' | 'ahead' | 'behind' | 'paused' | 'blocked' | 'extra' | 'unusable' | 'unknown'
  pace: number | null
  reserved: number
  reason: string | null
  credits: boolean
  /** Set while a usage limit pauses the pool: until when (ms). */
  pausedUntil?: number | null
  extraBalance?: number
  reset?: { availableCount: number; nextExpiresAt: number | null; source: 'orca' | 'manual'; advice?: 'expiring' | 'high' | 'wait' }
  line: string
  windows: PoolWindow[]
}
/** Monthly API credits past the warning share (80% by default) or past the budget. */
export type CreditAlert = {
  pool: string
  provider: string
  used: number
  level: number
  spent: number | null
  budget: number | null
  elapsed: number | null
  /** No renewal day is set, so the month is counted from the 1st. */
  assumed?: boolean
  /** When the owner read the balance the amounts start from (ms). */
  balanceAt?: number
}
/** One recent route, or a launch that never got a route. */
export type RecentRoute = {
  t: number
  route: string
  arm: string
  role: string | null
  level: string | null
  code: string | null
  /** Score verdict stored on new routes: best, drawn or trying. Old events omit it. */
  verdict?: 'best' | 'drawn' | 'trying' | null
  /** A paused or used-up pool was passed over. Old paused-skip rows omit it; the code still counts. */
  skipped?: boolean
  model?: string | null
  effort?: string | null
  escalatedFrom: string | null
  /** The configured model a newer listed version replaced for this choice. */
  upgradedFrom?: string | null
  /** The score still started from the version this one replaced. */
  borrowedStart?: boolean
  shadowArm: string | null
  kind?: 'route' | 'launch'
  run?: string | null
  bot?: string | null
  /** Bot that owns the workspace, when that is not the same as who asked. */
  owner?: string | null
  chat?: string | null
  dispatch?: string | null
  /** How the row was recorded: hook, status or prompt. */
  via?: string | null
  unrouted?: boolean
}
export type Meta = {
  dataDir: string
  configPath: string
  configExists: boolean
  configErrors: string[]
  armCount: number
  quotaAt: number | null
  quotaErrors: string[]
  history: { imported: number; total: number; reason: string | null } | null
  warning: { en: string; it: string } | null
}
export type View = {
  role: string
  level: string
  roles: string[]
  levels: string[]
  arms: ArmRow[]
  pools: PoolRow[]
  runs: number
  finished: number
  observations: number
  imported: number
  pins: string[]
  lastResort: string[]
  /** Configured models moved to a newer version Orca lists. */
  upgrades?: { from: string; to: string }[]
  alerts?: CreditAlert[]
  recent?: RecentRoute[]
  /** Bot names seen on choices, newest first. */
  bots?: string[]
  meta: Meta
}
export type ViewInput = { role: string; level: string; bot?: string }

declare module 'orca' {
  interface PluginRequests {
    'arkrouter.view': { input: ViewInput; output: View }
    'arkrouter.refresh': { input: ViewInput; output: View }
    'arkrouter.locale': { input: { locale: 'en' | 'it' }; output: { locale: 'en' | 'it' } }
  }
}
