// Newer versions of a configured model, from Orca's exact model list. The list only ever moves an
// arm forward inside its own line (opus to opus, neon to neon). Moves between lines, such as Sol to
// Astra or Opus to Fable, belong to model-policy.mjs, so GPT and Fable ids have no pattern here.
import { armId, EFFORTS, parseArmId } from './arms.mjs'
import { pinFor } from './rules.mjs'

// Whole ids only: dated snapshots, previews, aliases and variants such as "[1m]" never match.
const LINES = [
  /^(?<line>(?:anthropic\/)?claude-(?:opus|sonnet|haiku))-(?<major>\d{1,2})(?:-(?<minor>\d{1,2}))?$/,
  /^(?<line>(?:xai\/)?grok)-(?<major>\d{1,2})(?:\.(?<minor>\d{1,2}))?$/,
  /^(?<line>(?:google\/)?gemini)-(?<major>\d{1,2})(?:\.(?<minor>\d{1,2}))?-(?<tag>[a-z]+)$/
]
const UNSTABLE = new Set(['preview', 'latest', 'beta', 'alpha', 'exp', 'experimental', 'rc'])

/** The line a model id belongs to and its version, or null when the id is not a plain release. */
export function versionOf(model) {
  for (const pattern of LINES) {
    const found = pattern.exec(model ?? '')?.groups
    if (!found) continue
    if (UNSTABLE.has(found.tag)) return null
    return { line: found.tag ? `${found.line}-${found.tag}` : found.line, major: Number(found.major), minor: Number(found.minor ?? 0) }
  }
  return null
}

const compare = (a, b) => a.major - b.major || a.minor - b.minor

/** The arms whose model has the highest version among them. */
export function newestArms(arms) {
  const versions = arms.map((arm) => versionOf(arm.model))
  const top = versions.filter(Boolean).sort(compare).at(-1)
  return top ? arms.filter((_, i) => versions[i] && compare(versions[i], top) === 0) : arms
}

/** An arm whose model may move to a newer version: a plain release of an agent with no pin. */
export function upgradable(arm, rules) {
  return !pinFor(arm.agent, rules) && versionOf(arm.model) !== null
}

function newerModel(arm, listed) {
  const own = versionOf(arm.model)
  let best = null
  for (const { id, efforts } of listed) {
    const version = versionOf(id)
    if (version?.line !== own.line || compare(version, best?.version ?? own) <= 0) continue
    // A list that names efforts must name this one: the launch would fail otherwise.
    const known = (efforts ?? []).filter((effort) => EFFORTS.includes(effort))
    if (known.length && !known.includes(arm.effort)) continue
    best = { id, version }
  }
  return best?.id ?? null
}

/**
 * The config with every arm moved to the newest listed version of its model. The old arm leaves the
 * catalog, so the two never compete, and stays in `retired` for old jobs and owner-fixed automations.
 * `replacedBy` maps old arm ids to new ones; `replaced` maps a new arm id to the newest configured
 * model it took over from; `upgrades` maps a new arm id to the models of the move.
 * Without a usable list the config comes back unchanged.
 */
export function upgradeConfig(config, modelAvailability) {
  if (config.automatic && modelAvailability?.automatic) return modelAvailability.automatic
  if (modelAvailability?.installed) {
    const arms = config.arms.filter((arm) => modelAvailability.installed.includes(arm.agent))
    if (arms.length !== config.arms.length) {
      // Retired versions can still run via fixed automations. Absent agents cannot.
      const absentArms = config.arms.filter((arm) => !modelAvailability.installed.includes(arm.agent))
      config = { ...config, arms, absentArms, configuredArms: config.arms }
    }
  }
  const lists = modelAvailability?.models
  if (!lists || config.replacedBy) return config
  const configured = new Set(config.arms.map((arm) => arm.id))
  const arms = new Map()
  const retired = []
  const replacedBy = new Map()
  const replaced = new Map()
  const upgrades = new Map()
  for (const arm of config.arms) {
    const model = upgradable(arm, config.rules) ? newerModel(arm, lists[arm.agent] ?? []) : null
    if (!model) {
      arms.set(arm.id, arm)
      continue
    }
    const next = { ...arm, model }
    next.id = armId(next)
    retired.push(arm)
    replacedBy.set(arm.id, next.id)
    const from = replaced.get(next.id)
    const newest = !from || compare(versionOf(arm.model), versionOf(from)) > 0
    if (newest) replaced.set(next.id, arm.model)
    if (configured.has(next.id)) continue
    // Cost, pool and family come from the newest version it replaces.
    if (newest) arms.set(next.id, next)
    upgrades.set(next.id, { from: replaced.get(next.id), to: model })
  }
  if (!retired.length) return config
  const current = (id) => replacedBy.get(id) ?? id
  // A pick the owner forbade stays forbidden under the new version.
  const levels = Object.fromEntries(Object.entries(config.levels).map(([level, rule]) =>
    [level, rule.deny ? { ...rule, deny: [...new Set(rule.deny.flatMap((id) => [id, current(id)]))] } : rule]))
  return { ...config, arms: [...arms.values()], order: [...new Set(config.order.map(current))], levels, configuredArms: config.configuredArms ?? config.arms, retired, replacedBy, replaced, upgrades }
}

/**
 * The catalog arm that took over from an older version: a configured one, or one between it and the
 * version in use, which ran while it was the newest. Null when no arm replaced it.
 */
export function successorOf(config, id) {
  const direct = config?.replacedBy?.get(id)
  if (direct || !config?.replaced) return direct ?? null
  const old = parseArmId(id)
  const version = versionOf(old?.model)
  if (!version) return null
  for (const [next, from] of config.replaced) {
    const arm = parseArmId(next)
    const top = versionOf(arm.model)
    if (arm.agent === old.agent && arm.effort === old.effort && top.line === version.line &&
      compare(version, top) < 0 && compare(version, versionOf(from)) > 0) return next
  }
  return null
}

/** For each arm that replaced an older version, the older arm ids among `ids`, newest first. */
export function previousArms(config, ids) {
  const out = new Map()
  for (const id of new Set(ids)) {
    const next = successorOf(config, id)
    if (next) out.set(next, [...(out.get(next) ?? []), id])
  }
  const version = (id) => versionOf(parseArmId(id).model)
  for (const list of out.values()) list.sort((a, b) => compare(version(b), version(a)))
  return out
}

/** Every arm the config knows: the catalog, then the versions a newer one replaced. */
export function knownArms(config) {
  return [...(config?.arms ?? []), ...(config?.retired ?? []), ...(config?.absentArms ?? [])]
}

const NEWER = { en: 'newer version available', it: 'versione più recente disponibile' }

export function describeUpgrade({ from, to }, locale = 'en') {
  return `${from} -> ${to} (${NEWER[locale] ?? NEWER.en})`
}

const BORROWED = {
  en: ({ from, runs, weight }) => `starting score borrowed from ${from} (${runs} ${runs === 1 ? 'run' : 'runs'}, ${weight.toFixed(2)} weight)`,
  it: ({ from, runs, weight }) => `voto iniziale preso in prestito da ${from} (${runs} ${runs === 1 ? 'lavoro' : 'lavori'}, peso ${weight.toFixed(2)})`
}

export function describeBorrowedStart(start, locale = 'en') {
  return (BORROWED[locale] ?? BORROWED.en)(start)
}
