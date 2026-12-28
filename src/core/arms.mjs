// Arms (agent + exact model + effort), model families, and the labels a task carries:
// role, level and effort, read from English or Italian text.

export const ROLES = ['writer', 'reviewer', 'researcher', 'architect', 'translator', 'verifier']
export const LEVELS = ['S', 'M', 'L']
export const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
/** Roles scored by a scorecard (true, false and missed findings) instead of the writer formula. */
export const CHECK_ROLES = new Set(['reviewer', 'verifier'])

/** "codex/gpt-x/high". The model may hold slashes ("anthropic/claude-x"), the agent and effort never do. */
export function armId(arm) {
  return `${arm.agent}/${arm.model}/${arm.effort}`
}

export function parseArmId(id) {
  if (typeof id !== 'string') return null
  const parts = id.split('/')
  if (parts.length < 3 || parts.some((part) => !part)) return null
  return { agent: parts[0], model: parts.slice(1, -1).join('/'), effort: parts.at(-1) }
}

/** An arm id resolved through the catalog first, so a configured family or pool is kept. */
export function resolveArm(id, catalog = []) {
  if (id && typeof id === 'object') return id
  return catalog.find((arm) => arm.id === id) ?? parseArmId(id)
}

const FAMILY_PATTERNS = [
  [/^(anthropic\/|claude)/, 'anthropic'],
  [/^(openai\/|gpt|o\d|codex)/, 'openai'],
  [/^(google\/|gemini|gemma)/, 'google'],
  [/^(xai\/|grok)/, 'xai'],
  [/^(mistral\/|mistral|codestral)/, 'mistral'],
  [/^(deepseek\/|deepseek)/, 'deepseek'],
  [/^(moonshot\/|kimi)/, 'moonshot'],
  [/^(qwen\/|qwen)/, 'qwen']
]

/** The model family, for the writer and reviewer rule. An explicit `family` on the arm wins. */
export function familyOf(arm) {
  if (arm && typeof arm.family === 'string' && arm.family) return arm.family
  const model = String(arm?.model ?? '').toLowerCase()
  for (const [pattern, family] of FAMILY_PATTERNS) if (pattern.test(model)) return family
  const agent = String(arm?.agent ?? '').toLowerCase()
  if (agent === 'claude') return 'anthropic'
  if (agent === 'codex') return 'openai'
  if (agent === 'gemini' || agent === 'antigravity') return 'google'
  if (agent === 'grok') return 'xai'
  return model.split(/[-/]/)[0] || agent || 'unknown'
}

// Order matters: "revisore di un disegno di architettura" is a reviewer, not an architect.
const ROLE_WORDS = [
  ['reviewer', ['review', 'revisor', 'revisore', 'rilett', 'recensor']],
  ['verifier', ['verif', 'collaud', 'quality assurance']],
  ['researcher', ['research', 'ricerc', 'investig', 'indagin', 'analyst', 'analist']],
  ['architect', ['architect', 'architett', 'progettist']],
  ['translator', ['translat', 'tradutt']]
]

/** Free role text ("revisore della wiki", "Builder") to one of ROLES; null when there is none. */
export function normalizeRole(text) {
  if (typeof text !== 'string') return null
  const value = text.trim().toLowerCase()
  if (!value || value === '?') return null
  if (ROLES.includes(value)) return value
  for (const [role, words] of ROLE_WORDS) if (words.some((word) => value.includes(word))) return role
  return 'writer'
}

const EFFORT_WORDS = {
  minimal: ['minimal', 'minimo', 'minima'],
  low: ['low', 'basso', 'bassa', 'leggero', 'leggera'],
  medium: ['medium', 'medio', 'media', 'standard', 'normal', 'normale'],
  high: ['high', 'alto', 'alta', 'elevato', 'elevata'],
  xhigh: ['xhigh', 'x-high', 'very high', 'altissimo', 'altissima'],
  max: ['max', 'maximum', 'massimo', 'massima']
}

export function normalizeEffort(text) {
  if (typeof text !== 'string') return null
  const value = text.trim().toLowerCase()
  for (const [effort, words] of Object.entries(EFFORT_WORDS)) if (words.includes(value)) return effort
  return null
}

const LEVEL_WORDS = {
  S: ['s', 'small', 'piccolo', 'piccola', 'facile', 'easy'],
  M: ['m', 'medium', 'medio', 'media'],
  L: ['l', 'large', 'grande', 'difficile', 'hard', 'big']
}

export function normalizeLevel(text) {
  if (typeof text !== 'string') return null
  const value = text.trim().toLowerCase()
  for (const [level, words] of Object.entries(LEVEL_WORDS)) if (words.includes(value)) return level
  return null
}

/** A task's level from its effort: low work is S, medium M, high and above L. */
export function levelFromEffort(effort) {
  if (effort === 'minimal' || effort === 'low') return 'S'
  if (effort === 'medium') return 'M'
  if (effort === 'high' || effort === 'xhigh' || effort === 'max') return 'L'
  return null
}

/** The quota pool an arm draws from, unless the arm names one. */
export function poolOf(arm) {
  if (arm && typeof arm.pool === 'string' && arm.pool) return arm.pool
  const agent = String(arm?.agent ?? '')
  const model = String(arm?.model ?? '')
  if (agent === 'antigravity') return /gemini/i.test(model) ? 'antigravity:gemini' : 'antigravity:other'
  // pi runs on API keys: provider/model draws on that provider's monthly credits.
  if (agent === 'pi' && model.includes('/')) return `credits:${model.split('/')[0]}`
  return agent
}

/** A short arm name for reason lines: the model without its provider prefix. */
export function shortArm(arm) {
  return `${arm.agent}/${String(arm.model).split('/').at(-1)}/${arm.effort}`
}

/** The agent that ran a model id, from the config's prefix map ("gpt-" -> codex, "/" -> pi). */
export function agentForModel(model, agents) {
  if (typeof model !== 'string' || !model) return null
  if (model.includes('/') && agents['/']) return agents['/']
  let best = null
  for (const [prefix, agent] of Object.entries(agents)) {
    if (prefix !== '/' && model.startsWith(prefix) && (!best || prefix.length > best[0].length)) best = [prefix, agent]
  }
  return best ? best[1] : null
}
