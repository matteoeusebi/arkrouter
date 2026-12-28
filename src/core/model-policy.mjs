// Compatibility rules for the two model rollouts. Existing catalogs get variants of their configured arms.
import { armId } from './arms.mjs'
import { versionOf } from './model-versions.mjs'

export const SOL = 'gpt-6.2-sol'
export const ASTRA = 'gpt-6.3-astra'
export const FABLE = 'claude-fable-5-2'
const ASTRA_ROLES = new Set(['writer', 'reviewer', 'verifier', 'researcher'])

export function isAstra(arm) {
  return arm.agent === 'codex' && arm.model === ASTRA
}

/** Any Astra, whichever agent runs it: the rules on roles and security work follow the model. */
export function isAstraModel(arm) {
  return /(?:^|\/)gpt-[\d.]+-astra(?:-|$)/.test(arm.model)
}

/** Any Opus release. Which one runs comes from the config and Orca's list (model-versions.mjs). */
export function isOpus(arm) {
  return arm.agent === 'claude' && versionOf(arm.model)?.line === 'claude-opus'
}

export function isFable(arm) {
  return arm.agent === 'claude' && arm.model === FABLE
}

export function rolloutVariant(arm) {
  const model = arm.agent === 'codex' && arm.model === SOL ? ASTRA :
    isAstra(arm) ? SOL :
    isOpus(arm) && arm.effort === 'high' ? FABLE : null
  if (!model) return null
  const variant = { ...arm, model }
  return { ...variant, id: armId(variant) }
}

export function fableStepFrom(arm) {
  return Boolean(arm) && isOpus(arm) && arm.effort === 'high'
}

export function modelPolicy(config, available, role, level, escalateFrom, security = false) {
  if (config.rules.rollouts === false) return { arms: config.arms, rules: config.rules, notes: [] }
  // Security checks are an explicit flag on a reviewer or verifier, never a guess from the task text.
  const securityWork = security === true && (role === 'reviewer' || role === 'verifier')
  const claudeOpen = available.claude !== false
  const astra = !securityWork && available.codex === true && ASTRA_ROLES.has(role) && config.arms.some(isAstra)
  const solPin = config.rules.pins.codex?.model === SOL
  const rules = astra && solPin
    ? { ...config.rules, pins: { ...config.rules.pins, codex: { model: ASTRA } } }
    : config.rules
  const arms = config.arms.filter((arm) => {
    if (isAstra(arm)) return astra
    if (isAstraModel(arm)) return !securityWork && ASTRA_ROLES.has(role)
    if (securityWork && !claudeOpen && arm.agent === 'claude') return false
    if (isFable(arm)) return claudeOpen && (level === 'L' || fableStepFrom(escalateFrom))
    return true
  })
  const notes = available.codex !== true && !securityWork && ASTRA_ROLES.has(role) && config.arms.some(isAstra) &&
    (!config.rules.pins.codex || solPin)
    ? [`${ASTRA} unavailable in Orca: Codex falls back to ${SOL}`] : []
  if (securityWork) notes.push(`${ASTRA} excluded: security work is not sent to Astra`)
  if (securityWork && !claudeOpen && config.arms.some((arm) => arm.agent === 'claude')) {
    notes.push('Claude unavailable in Orca: security work uses another family')
  }
  if (!securityWork && claudeOpen === false && config.arms.some(isFable) && (level === 'L' || fableStepFrom(escalateFrom))) {
    notes.push(`${FABLE} unavailable in Orca`)
  }
  return { arms, rules, notes }
}
