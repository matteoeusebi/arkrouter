// Hard rules, applied before any score: a rule always beats a score.
//   fixed        an automation the owner tied to one arm keeps it
//   pins         an agent always runs one model (for example a coding agent pinned to one model id)
//   differentFamily  a reviewer or verifier never shares the writer's model family
//   lastResort   these agents are offered only when nothing else is left
import { CHECK_ROLES, EFFORTS, familyOf, resolveArm } from './arms.mjs'

/**
 * Returns the arms the rules allow, split into a main list and a last-resort list, with one
 * short note per rule that removed or moved something.
 */
export function applyRules({ arms, retired = [], role, writerArm, automation, rules }) {
  const notes = []
  const writer = rules.differentFamily && CHECK_ROLES.has(role) && writerArm ? resolveArm(writerArm, [...arms, ...retired]) : null
  const family = writer ? familyOf(writer) : null
  if (automation) {
    const fixed = rules.fixed.find((rule) => rule.automation === automation)
    if (fixed) {
      // Config already drops a fixed arm that breaks a pin; the family rule still applies here.
      // The owner named an exact version: it stays, even when a newer one replaced it elsewhere.
      const arm = [...arms, ...retired].find((item) => item.id === fixed.arm)
      if (!arm) notes.push(`fixed arm ${fixed.arm} is not in the catalog`)
      else if (family && familyOf(arm) === family) notes.push(`fixed arm ${fixed.arm} is the writer's family: not used`)
      else return { main: [arm], lastResort: [], notes: [`fixed for automation ${automation}`], fixed: true }
    }
  }
  let allowed = arms
  const pinned = []
  for (const [agent, pin] of Object.entries(rules.pins)) {
    const model = typeof pin === 'string' ? pin : pin?.model
    if (!model) continue
    const before = allowed.length
    allowed = allowed.filter((arm) => arm.agent !== agent || arm.model === model)
    if (allowed.length < before || arms.some((arm) => arm.agent === agent)) pinned.push(`${agent} pinned to ${model}`)
  }
  if (pinned.length) notes.push(...pinned)
  if (family) {
    const before = allowed.length
    allowed = allowed.filter((arm) => familyOf(arm) !== family)
    if (allowed.length < before) notes.push(`not ${family}: the writer is ${family}`)
  }
  const last = new Set(lastResortAgents(rules, role))
  const main = allowed.filter((arm) => !last.has(arm.agent))
  const lastResort = allowed.filter((arm) => last.has(arm.agent))
  if (lastResort.length) notes.push(`${[...new Set(lastResort.map((arm) => arm.agent))].join(', ')} last resort`)
  return { main, lastResort, notes, fixed: false }
}

export function lastResortAgents(rules, role) {
  const last = rules.lastResort
  if (Array.isArray(last)) return last
  return last && Object.hasOwn(last, role) && Array.isArray(last[role]) ? last[role] : []
}

/** The pinned model for an agent, or null. */
export function pinFor(agent, rules) {
  const pin = rules.pins?.[agent]
  const model = typeof pin === 'string' ? pin : pin?.model
  return typeof model === 'string' && model ? model : null
}

/**
 * Forbidden picks per level (config `levels`): an effort below `minEffort`, or an arm in `deny`.
 * Returns the arms still allowed and the ones this level forbids.
 */
export function levelRules(arms, level, levels = {}) {
  const rule = levels?.[level]
  if (!rule) return { allowed: arms, forbidden: [] }
  const floor = rule.minEffort ? EFFORTS.indexOf(rule.minEffort) : -1
  const deny = new Set(rule.deny ?? [])
  const allowed = []
  const forbidden = []
  for (const arm of arms) {
    if (deny.has(arm.id) || (floor >= 0 && EFFORTS.indexOf(arm.effort) < floor)) forbidden.push(arm)
    else allowed.push(arm)
  }
  return { allowed, forbidden }
}

/** Why one arm is forbidden at a level, for reason lines; null when it is not. */
export function forbiddenWhy(arm, level, levels = {}) {
  const rule = levels?.[level]
  if (!rule) return null
  if ((rule.deny ?? []).includes(arm.id)) return `${arm.id} is denied for level ${level}`
  if (rule.minEffort && EFFORTS.indexOf(arm.effort) < EFFORTS.indexOf(rule.minEffort)) return `level ${level} needs effort ${rule.minEffort} or more`
  return null
}
