// Where Arkrouter keeps its data, and the rules file (config.json) with its defaults.
// Everything machine-specific (history file, credit budgets, the arm catalog) comes from the
// config file, never from code.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { armId, EFFORTS, poolOf, ROLES } from './arms.mjs'
import { isAstra, isFable, rolloutVariant } from './model-policy.mjs'
import { budgetOf } from './quota.mjs'
import { subscriptionPool } from './subscriptions.mjs'
import { isFiniteNumber, isId } from './util.mjs'

export const CONFIG_FILE = 'config.json'
export const EVENTS_FILE = 'events.jsonl'
export const QUOTA_CACHE_FILE = 'quota.json'

/** Shared by the plugin worker and the CLI. ARKROUTER_HOME overrides it (tests, other machines). */
export function dataDir(env = process.env, platform = process.platform, home = os.homedir()) {
  if (env.ARKROUTER_HOME) return path.resolve(env.ARKROUTER_HOME)
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'arkrouter')
  if (platform === 'win32') return path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'arkrouter')
  return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'arkrouter')
}

export const DEFAULTS = Object.freeze({
  arms: [],
  order: [],
  rules: { differentFamily: true, pins: {}, lastResort: [], fixed: [] },
  quota: {
    stopAt: 95,
    // Points a job is expected to use, until enough jobs of that pool have run to learn it.
    reserve: { S: 0.5, M: 1.5, L: 3.5 },
    // The most points one learned job may reserve.
    reserveCap: 15,
    reservationMinutes: 30,
    linkMinutes: 15,
    pollMinutes: 3,
    // Windows a pool must always have read, or it is unknown. Empty by default: a source may not
    // report a window at all (Orca can report only the weekly one). A window that a source did
    // report and then drops is still caught: its last reading is carried forward until stale.
    expect: {},
    // Per subscription: { enabled: true, minBalance: 100 }. Empty: never use extra credits.
    extraUsage: {},
    // A usage-limit message with no readable reset time pauses its pool for this long.
    limitPauseMinutes: 60,
    // Monthly API credits warn at this share of the budget (and again at 100%).
    creditWarnAt: 80
  },
  // Per provider: a monthly budget in dollars, or { budget, renewsOn: day of the month }.
  credits: {},
  // Per level: { minEffort: "high", deny: ["agent/model/effort"] }. Empty: nothing is forbidden.
  levels: {},
  // { config: { ...settings to try } }: every route also computes what those settings would pick,
  // logs it beside the real pick and never uses it. Empty: off.
  shadow: {},
  learning: {
    halfLifeDays: 14,
    cutoffDays: 30,
    backoffRuns: 5,
    borrowedWeight: 2,
    priorWeight: 4,
    explore: 0.05,
    exploreBelowRuns: 3,
    pacePenalty: 0.002,
    tieMargin: 0.03,
    probationReviews: 3,
    // A writer scored only by passing CI (no review, no rework) counts this much of one run:
    // CI says the checks pass, not that the work is right, and local repositories have no CI.
    ciOnlyWeight: 0.3,
    // Most pseudo-runs an arm with little evidence borrows from the same model at other efforts.
    modelBorrowWeight: 2
  },
  history: {
    path: null,
    agents: { 'claude-': 'claude', 'gpt-': 'codex', 'gemini-': 'gemini', 'grok-': 'grok', '/': 'pi' }
  },
  agentFlags: {
    claude: { binary: 'claude', model: ['--model'], effort: '--effort' },
    codex: { binary: 'codex', model: ['--model', '-m'], effort: '-c model_reasoning_effort={effort}' },
    pi: { binary: 'pi', model: ['--model'], effort: '--thinking' }
  },
  sources: { orca: true, agyUsage: true, claudeCache: true, codexLogs: true, piLogs: true },
  launch: { fill: true, pins: true }
})

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Deep merge of plain objects; arrays and scalars from `over` replace those in `base`. */
function merge(base, over) {
  if (!plainObject(base) || !plainObject(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [key, value] of Object.entries(over)) out[key] = merge(base[key], value)
  return out
}

// An id that cannot be read as a command-line option: it never starts with "-".
const SAFE = /^[\w.:@+][\w.:@+-]*(\/[\w.:@+-]+)*$/

// Caps that keep the launch hook inside its deadline whatever the file holds.
export const MAX_ARMS = 500
export const MAX_MODEL_FLAGS = 8
export const MAX_AGENT_FLAGS = 32

function checkArm(raw, index, errors) {
  if (!plainObject(raw)) {
    errors.push(`arms[${index}] is not an object`)
    return null
  }
  const { agent, model, effort } = raw
  for (const [name, value] of Object.entries({ agent, model, effort })) {
    if (typeof value !== 'string' || !SAFE.test(value)) {
      errors.push(`arms[${index}].${name} must be a plain id such as "high"`)
      return null
    }
  }
  if (agent.includes('/') || effort.includes('/')) {
    errors.push(`arms[${index}]: agent and effort cannot contain "/"`)
    return null
  }
  if (!EFFORTS.includes(effort)) errors.push(`arms[${index}].effort "${effort}" is not one of ${EFFORTS.join(', ')}`)
  const arm = { agent, model, effort }
  if (typeof raw.family === 'string' && raw.family) arm.family = raw.family
  if (typeof raw.pool === 'string' && raw.pool) arm.pool = raw.pool
  arm.cost = isFiniteNumber(raw.cost) ? raw.cost : 1
  arm.id = armId(arm)
  arm.pool = poolOf(arm)
  if (!isId(arm.id) || !isId(arm.pool)) {
    errors.push(`arms[${index}]: ${arm.id} has characters an id cannot hold (no "@", spaces or leading "/")`)
    return null
  }
  return arm
}

/** Expands a leading "~/" so a config written by hand works. */
export function expandHome(file, home = os.homedir()) {
  if (typeof file !== 'string' || !file) return null
  if (file === '~') return home
  if (file.startsWith('~/') || file.startsWith('~\\')) return path.join(home, file.slice(2))
  return file
}

const LIMITS = {
  learning: {
    halfLifeDays: [0.5, 365],
    cutoffDays: [1, 365],
    backoffRuns: [0, 100],
    borrowedWeight: [0, 100],
    priorWeight: [0, 1000],
    explore: [0, 1],
    exploreBelowRuns: [0, 100],
    pacePenalty: [0, 1],
    tieMargin: [0, 1],
    probationReviews: [0, 100],
    ciOnlyWeight: [0, 1],
    modelBorrowWeight: [0, 100]
  },
  quota: { stopAt: [1, 100], reserveCap: [0.1, 100], reservationMinutes: [0, 1440], linkMinutes: [1, 1440], pollMinutes: [1, 1440], limitPauseMinutes: [1, 10080], creditWarnAt: [1, 100] }
}
const FLAG = /^-{1,2}[A-Za-z][\w-]*$/
const KEYED_EFFORT = /^(-{1,2}[A-Za-z][\w-]* )?[\w.-]+=\{effort\}$/
const BINARY = /^[\w.-]{1,64}$/
const WINDOWS = ['session', 'weekly', 'monthly']

/** Agent flag specs are spliced into command lines, so only plain option names pass. */
function checkFlags(name, spec, errors) {
  const ok =
    plainObject(spec) &&
    typeof spec.binary === 'string' &&
    BINARY.test(spec.binary) &&
    Array.isArray(spec.model) &&
    spec.model.length > 0 &&
    spec.model.length <= MAX_MODEL_FLAGS &&
    spec.model.every((flag) => typeof flag === 'string' && FLAG.test(flag)) &&
    typeof spec.effort === 'string' &&
    (FLAG.test(spec.effort) || KEYED_EFFORT.test(spec.effort))
  if (!ok) errors.push(`agentFlags.${name} must be { binary, model: ["--flag"] (at most ${MAX_MODEL_FLAGS}), effort: "--flag" or "-c key={effort}" }`)
  return ok ? { binary: spec.binary, model: [...spec.model], effort: spec.effort } : null
}

function numbersIn(section, name, errors) {
  for (const [key, [min, max]] of Object.entries(LIMITS[name])) {
    const value = section[key]
    if (!isFiniteNumber(value) || value < min || value > max) {
      if (value !== DEFAULTS[name][key]) errors.push(`${name}.${key} must be a number from ${min} to ${max}`)
      section[key] = DEFAULTS[name][key]
    }
  }
}

function validate(raw, home, errors, shape = []) {
  // A section of the wrong shape (null, a string, a list) falls back to its default, and is listed
  // in `shape`: the file as a whole is then not trusted, so a caller can keep its last good config.
  const input = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue
    if (plainObject(DEFAULTS[key]) && !plainObject(value)) shape.push(`${key} must be an object`)
    else if (Array.isArray(DEFAULTS[key]) && !Array.isArray(value)) shape.push(`${key} must be a list`)
    else input[key] = value
  }
  const merged = merge(structuredClone(DEFAULTS), input)
  for (const key of ['rules', 'quota', 'learning', 'history', 'sources', 'launch']) {
    for (const [inner, value] of Object.entries(merged[key])) {
      const base = DEFAULTS[key][inner]
      if (plainObject(base) && !plainObject(value)) {
        shape.push(`${key}.${inner} must be an object`)
        merged[key][inner] = structuredClone(base)
      }
    }
  }
  const seen = new Set()
  const arms = []
  if (merged.arms.length > MAX_ARMS) {
    errors.push(`arms: only the first ${MAX_ARMS} are used`)
    merged.arms = merged.arms.slice(0, MAX_ARMS)
  }
  merged.arms.forEach((value, index) => {
    const arm = checkArm(value, index, errors)
    if (!arm) return
    if (seen.has(arm.id)) {
      errors.push(`arms[${index}] repeats ${arm.id}`)
      return
    }
    seen.add(arm.id)
    arms.push(arm)
  })
  for (const arm of merged.rules.rollouts === false ? [] : [...arms]) {
    const variant = rolloutVariant(arm)
    if (!variant || seen.has(variant.id)) continue
    seen.add(variant.id)
    arms.push(variant)
  }
  merged.arms = arms
  const neutral = new Set(arms.filter((arm) => isAstra(arm) || isFable(arm)).map((arm) => arm.id))
  merged.order = merged.order.filter((id) => typeof id === 'string' && seen.has(id) && !neutral.has(id))
  numbersIn(merged.learning, 'learning', errors)
  numbersIn(merged.quota, 'quota', errors)
  const reserve = {}
  for (const level of ['S', 'M', 'L']) {
    const value = merged.quota.reserve[level]
    if (isFiniteNumber(value) && value >= 0 && value <= 100) reserve[level] = value
    else {
      errors.push(`quota.reserve.${level} must be a number from 0 to 100`)
      reserve[level] = DEFAULTS.quota.reserve[level]
    }
  }
  merged.quota.reserve = reserve
  const expect = {}
  for (const [pool, windows] of Object.entries(merged.quota.expect)) {
    if (Array.isArray(windows) && windows.every((w) => WINDOWS.includes(w))) expect[pool] = [...windows]
    else errors.push(`quota.expect.${pool} must list windows: ${WINDOWS.join(', ')}`)
  }
  merged.quota.expect = expect
  merged.quota.extraUsage = Object.fromEntries(Object.entries(merged.quota.extraUsage).filter(([pool, policy]) => {
    if (subscriptionPool(pool) && plainObject(policy) && typeof policy.enabled === 'boolean' &&
      isFiniteNumber(policy.minBalance) && policy.minBalance >= 0) return true
    errors.push(`quota.extraUsage.${pool} must be { enabled: true or false, minBalance: a non-negative number }`)
    return false
  }))
  const credits = {}
  for (const [provider, plan] of Object.entries(merged.credits)) {
    if (!SAFE.test(provider) || provider.includes('/')) errors.push(`credits: "${provider}" is not a provider id`)
    else if (!isFiniteNumber(budgetOf(plan)) || budgetOf(plan) <= 0) errors.push(`credits.${provider} must be a positive number, or { "budget": 100, "renewsOn": 15 }`)
    else if (plan.renewsOn === undefined) credits[provider] = budgetOf(plan)
    else if (Number.isInteger(plan.renewsOn) && plan.renewsOn >= 1 && plan.renewsOn <= 31) credits[provider] = { budget: plan.budget, renewsOn: plan.renewsOn }
    else {
      errors.push(`credits.${provider}.renewsOn must be a day of the month, 1 to 31: using the 1st`)
      credits[provider] = plan.budget
    }
  }
  merged.credits = credits
  for (const key of ['sources', 'launch']) {
    for (const [name, value] of Object.entries(merged[key])) {
      if (typeof value !== 'boolean') {
        errors.push(`${key}.${name} must be true or false`)
        merged[key][name] = DEFAULTS[key][name] ?? false
      }
    }
  }
  const flags = {}
  for (const [name, spec] of Object.entries(merged.agentFlags).slice(0, MAX_AGENT_FLAGS)) {
    if (!SAFE.test(name) || name.includes('/')) continue
    const checked = checkFlags(name, spec, errors)
    if (checked) flags[name] = checked
  }
  merged.agentFlags = flags
  const pins = {}
  for (const [agent, pin] of Object.entries(merged.rules.pins)) {
    const model = typeof pin === 'string' ? pin : plainObject(pin) ? pin.model : null
    if (typeof model === 'string' && SAFE.test(model)) pins[agent] = { model }
    else errors.push(`rules.pins.${agent} must name a model id`)
  }
  merged.rules.pins = pins
  merged.rules.differentFamily = merged.rules.differentFamily !== false
  const last = merged.rules.lastResort
  const agentList = (list) => [...new Set(list.filter((agent) => typeof agent === 'string'))]
  if (Array.isArray(last)) merged.rules.lastResort = agentList(last)
  else if (plainObject(last)) {
    merged.rules.lastResort = {}
    for (const [role, list] of Object.entries(last)) {
      if (ROLES.includes(role) && Array.isArray(list)) merged.rules.lastResort[role] = agentList(list)
      else errors.push(`rules.lastResort.${role} must be a list for a supported role`)
    }
  } else {
    errors.push('rules.lastResort must be a list of agents or an object keyed by role')
    merged.rules.lastResort = []
  }
  const fixed = []
  for (const rule of Array.isArray(merged.rules.fixed) ? merged.rules.fixed : []) {
    if (!plainObject(rule) || typeof rule.automation !== 'string' || typeof rule.arm !== 'string') {
      errors.push('rules.fixed entries must be { automation, arm }')
      continue
    }
    const arm = arms.find((item) => item.id === rule.arm)
    const pin = pins[arm?.agent]?.model
    if (!arm) errors.push(`rules.fixed: ${rule.arm} is not in the catalog`)
    else if (pin && pin !== arm.model) errors.push(`rules.fixed: ${rule.arm} breaks the pin ${arm.agent} -> ${pin}`)
    else fixed.push({ automation: rule.automation, arm: rule.arm })
  }
  merged.rules.fixed = fixed
  const agents = {}
  for (const [prefix, agent] of Object.entries(merged.history.agents)) {
    if (typeof agent === 'string' && SAFE.test(agent)) agents[prefix] = agent
  }
  merged.history.agents = agents
  merged.history.path = expandHome(merged.history.path, home)
  if (merged.history.path && !path.isAbsolute(merged.history.path)) {
    errors.push('history.path must be an absolute path')
    merged.history.path = null
  }
  merged.levels = checkLevels(merged.levels, seen, errors)
  return merged
}

/** levels: { S|M|L: { minEffort, deny } }. Anything else is reported and dropped. */
function checkLevels(raw, known, errors) {
  const out = {}
  for (const [level, rule] of Object.entries(raw ?? {})) {
    if (!['S', 'M', 'L'].includes(level)) {
      errors.push(`levels.${level}: levels are S, M and L`)
      continue
    }
    if (!plainObject(rule)) {
      errors.push(`levels.${level} must be { minEffort, deny }`)
      continue
    }
    const clean = {}
    for (const key of Object.keys(rule)) if (key !== 'minEffort' && key !== 'deny') errors.push(`levels.${level}.${key} is not a setting (minEffort, deny)`)
    if (rule.minEffort !== undefined) {
      if (EFFORTS.includes(rule.minEffort)) clean.minEffort = rule.minEffort
      else errors.push(`levels.${level}.minEffort must be one of ${EFFORTS.join(', ')}`)
    }
    if (rule.deny !== undefined) {
      if (!Array.isArray(rule.deny)) errors.push(`levels.${level}.deny must list arm ids`)
      else {
        clean.deny = []
        for (const id of rule.deny) {
          if (typeof id !== 'string' || !SAFE.test(id)) errors.push(`levels.${level}.deny: "${String(id).slice(0, 80)}" is not an arm id`)
          else {
            if (!known.has(id)) errors.push(`levels.${level}.deny: ${id} is not in the catalog`)
            clean.deny.push(id)
          }
        }
      }
    }
    out[level] = clean
  }
  return out
}

/**
 * The shadow settings: the file's own settings with `shadow.config` laid over them, checked like
 * the real ones. Returns null when shadow mode is off.
 */
function shadowOf(raw, home, errors) {
  const block = raw.shadow
  if (block === undefined || (plainObject(block) && block.config === undefined && Object.keys(block).length === 0)) return null
  if (!plainObject(block) || !plainObject(block.config)) {
    errors.push('shadow must be { "config": { ...settings to try } }')
    return null
  }
  const { shadow: _drop, ...base } = raw
  const inner = []
  const shape = []
  const config = validate(merge(base, block.config), home, inner, shape)
  config.shadow = null
  for (const error of [...shape, ...inner]) errors.push(`shadow: ${error}`)
  return { config }
}

/**
 * Validates and completes a parsed config. Problems are reported, never thrown. `fatal` is true
 * when the file is not one object, a section has the wrong shape, or validation threw: the result
 * is then defaults or partial values, and a caller with a good config should keep that one.
 */
/**
 * How many days of the log the tools read: the scoring window, or the shadow's when it is
 * longer, plus 8 days for runs that settle late.
 */
export function logDays(config) {
  const days = Math.max(config.learning.cutoffDays, config.shadow?.config?.learning?.cutoffDays ?? 0) + 8
  // A balance recorded for a monthly budget counts until the renewal.
  return Object.keys(config.credits ?? {}).length ? Math.max(days, 32) : days
}

export function normalizeConfig(raw, home = os.homedir()) {
  const errors = []
  const shape = []
  if (raw !== undefined && !plainObject(raw)) shape.push('config.json must hold one JSON object')
  try {
    const config = validate(plainObject(raw) ? raw : {}, home, errors, shape)
    config.shadow = shadowOf(plainObject(raw) ? raw : {}, home, errors)
    return { config, errors: [...shape, ...errors], fatal: shape.length > 0 }
  } catch (error) {
    errors.push(`config.json could not be used (${error?.name ?? 'error'}): using the defaults`)
    const config = validate({}, home, [])
    config.shadow = null
    return { config, errors: [...shape, ...errors], fatal: true }
  }
}

/**
 * Reads a regular file of at most `limit` bytes through one descriptor: opened without blocking
 * (a pipe never stalls), then checked and read through the same descriptor, so the file cannot be
 * swapped between the check and the read.
 */
function readSmallFile(file, limit) {
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const info = fstatSync(fd)
    if (!info.isFile()) return { info, error: 'config.json is not a regular file' }
    if (info.size > limit) return { info, error: 'config.json is larger than 1 MB' }
    const buffer = Buffer.alloc(limit + 1)
    let length = 0
    for (let n; length <= limit && (n = readSync(fd, buffer, length, limit + 1 - length, null)) > 0; ) length += n
    if (length > limit) return { info, error: 'config.json is larger than 1 MB' }
    return { info, text: buffer.toString('utf8', 0, length) }
  } finally {
    closeSync(fd)
  }
}

const MAX_CONFIG_BYTES = 1024 * 1024

/**
 * Reads <dir>/config.json. A missing file gives the defaults. A file that cannot be used (not a
 * regular file, too large, not JSON) gives the defaults with `failed: true`, so a caller that
 * already has a good config can keep it. Only regular files are read, so a pipe never blocks.
 */
export function loadConfig(dir, home = os.homedir()) {
  const file = path.join(dir, CONFIG_FILE)
  const fallback = (message, mtimeMs = 0) => {
    const result = normalizeConfig(undefined, home)
    return { ...result, errors: [message], path: file, exists: true, mtimeMs, failed: true }
  }
  let read
  try {
    read = readSmallFile(file, MAX_CONFIG_BYTES)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      const result = normalizeConfig({ sources: { agyUsage: false, claudeCache: false, codexLogs: false, piLogs: false } }, home)
      result.config.automatic = true
      return { ...result, path: file, exists: false, mtimeMs: 0, failed: false }
    }
    return fallback(`config.json could not be read (${error?.code ?? 'error'})`)
  }
  if (read.error) return fallback(read.error, read.info.mtimeMs)
  let raw
  try {
    raw = JSON.parse(read.text)
  } catch (error) {
    return fallback(`config.json could not be read (${error?.name ?? 'error'})`, read.info.mtimeMs)
  }
  const result = normalizeConfig(raw, home)
  // A file that parses but is not usable (null, a section of the wrong shape) is a failed load too.
  return { ...result, path: file, exists: true, mtimeMs: read.info.mtimeMs, failed: result.fatal }
}
