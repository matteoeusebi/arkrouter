// route, record and status: the three tools, over the same core for the CLI, MCP and the panel.
import { armId, CHECK_ROLES, EFFORTS, familyOf, LEVELS, normalizeLevel, normalizeRole, parseArmId, poolOf, ROLES, shortArm } from './arms.mjs'
import { aggregate, choose, posterior } from './bandit.mjs'
import { activePauses, applyPauses, parseLimitMessage, parseLimitUntil } from './limits.mjs'
import { applyCredits, creditAlerts, describeAlert, describePool, PACE_BAND, poolStates, rebudgetCredits } from './quota.mjs'
import { buildRuns, observations } from './rewards.mjs'
import { burnRates, jobSpans, learnCosts, pendingUse, poolOfJob, windowKey } from './consumption.mjs'
import { activeReservations, benchmarkDispatchIds, startOf } from './link.mjs'
import { applyRules, forbiddenWhy, lastResortAgents, levelRules, pinFor } from './rules.mjs'
import { creditCode, creditReason, markUnusable, unavailableArms } from './credits.mjs'
import { fableStepFrom, isAstra, isAstraModel, isFable, isOpus, modelPolicy } from './model-policy.mjs'
import { describeBorrowedStart, describeUpgrade, knownArms, newestArms, previousArms, successorOf, upgradeConfig } from './model-versions.mjs'
import { cleanBenefits, describeReset, knownSubscriptionPools, manualResets, resetView } from './subscriptions.mjs'
import { DAY, isId, MINUTE, seededRandom } from './util.mjs'

export class RouteError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Reservations still open: route events of the last reservation window, moved to the pool of the arm a worker really used. */
export function reservations(events, quotaCfg, now) {
  return activeReservations(events, quotaCfg.reservationMinutes, now)
}

/** Everything the three tools need, computed once from the log, the config and the quota. */
export function snapshot({ config: configured, events, quota: read, now, evidence, modelAvailability = {} }) {
  const config = upgradeConfig(configured, modelAvailability)
  // Budgets, renewal days and recorded balances apply now, not when the quota was read.
  const quota = applyCredits(read, config.credits, events, now)
  const { observations: obs, index, jobs, benchmarkDispatches } = observations(events, now, config, evidence)
  const stats = aggregate(obs, config.learning, now)
  const previous = previousArms(config, obs.map((item) => item.arm).filter(Boolean))
  // A pool with a recorded balance is listed even when no reading can be shown for it: unknown.
  const balanced = events.filter((event) => event.type === 'balance' && Object.hasOwn(config.credits, event.provider)).map((event) => `credits:${event.provider}`)
  const pools = [...config.arms.map((arm) => arm.pool), ...balanced]
  const base = { config, events, now, quota, stats, previous, index, jobs, benchmarkDispatches, evidence, modelAvailability, unavailable: unavailableArms(config.arms, events, now, modelAvailability.models?.pi), observationCount: obs.length }
  return { ...base, ...poolView(base, pools) }
}

/** The pools of a snapshot: learned costs, use still to come, pace and pauses. */
export function poolView({ config, events, now, quota, index, jobs, evidence, unavailable }, pools = config.arms.map((arm) => arm.pool)) {
  const poolFor = poolOfJob(knownArms(config))
  const running = evidence?.running ?? []
  const costs = learnCosts({
    history: quota?.history, jobs: jobSpans(jobs.values(), running, poolFor), reserve: config.quota.reserve, cap: config.quota.reserveCap, now
  })
  const routed = new Map([...jobs.values(), ...running].filter((job) => job.route).map((job) => [job.route, job.dispatch]))
  const pending = pendingUse({
    routes: reservations(events, config.quota, now), jobs, running, poolOfJob: poolFor, now,
    dispatchOf: (route) => index.byRoute?.get(route)?.dispatch ?? startOf(events, route)?.dispatch ?? routed.get(route)
  })
  const benefits = config.sources.orca ? cleanBenefits(quota?.benefits) : {}
  const subscriptions = knownSubscriptionPools(config.arms, { readings: quota?.readings, benefits })
  const noted = manualResets(events, now)
  const read = poolStates(quota?.readings ?? [], pending, config.quota, now,
    [...pools, ...subscriptions], { costs, rates: burnRates(quota?.history) }, benefits)
  // A usage limit someone recorded pauses its pool until the reset, over whatever the reading says.
  const states = markUnusable(applyPauses(read, activePauses(events, now)), config.arms, unavailable).map((state) => {
    if (!subscriptions.includes(state.pool)) return state
    const reset = resetView(benefits[state.pool]?.reset, noted.get(state.pool), state.windows, now)
    return reset ? { ...state, reset } : state
  })
  return { costs, states, poolByName: new Map(states.map((state) => [state.pool, state])) }
}

const UNREAD = {
  en: 'job history could not be read, so scores and running jobs are missing',
  it: 'storico dei lavori non letto, mancano voti e lavori in corso'
}

const LONGEST = ['monthly', 'weekly', 'session']

/** What one job is expected to use of a pool's longest window: learned, else the configured default. */
export function jobCost(snap, pool, level) {
  const learned = LONGEST.map((window) => snap.costs?.get(windowKey(pool, window))).find(Boolean)
  return learned?.[level] ?? snap.config.quota.reserve[level] ?? 1.5
}

/** The run a job id names: a run id, a dispatch id, or a route id whose worker was linked. */
const runOfJob = (snap, id) => snap.index.runs.get(id) ?? snap.index.byDispatch.get(id) ?? snap.index.byRoute?.get(id) ?? null

/** One key per job, whichever of its ids is given: the run id when known, else the id itself. */
const jobKey = (snap, id) => runOfJob(snap, id)?.run ?? id

/** The route that started a job, if it was routed. */
function routeOfJob(snap, id) {
  const routeId = runOfJob(snap, id)?.route ?? id
  return snap.events.filter((event) => event.type === 'route' && event.route === routeId).at(-1) ?? null
}

/**
 * The arm a job was escalated from, when it or an earlier attempt it retried or reworked was
 * itself an escalated route. Further retries escalate from that arm again, so one job never
 * climbs more than one step above where it started.
 */
function escalatedBefore(snap, id) {
  const seen = new Set()
  let event = routeOfJob(snap, id)
  while (event && !seen.has(event.route) && seen.size < 50) {
    seen.add(event.route)
    if (event.escalatedFrom) return event.escalatedFrom
    const parent = event.retryOf ?? event.reworkOf
    if (!parent) return null
    event = routeOfJob(snap, parent)
  }
  return null
}

const currentId = (config, id) => successorOf(config, id) ?? id

const scoreOf = (snap, id, role, level) =>
  posterior(snap.stats, id, role, level, snap.config.learning, snap.config.order, snap.previous.get(id))

/** The arm a job ran on: by run, dispatch or route id (the arm the worker really used), or an arm id. */
export function armOfJob(snap, id) {
  if (!id) return null
  const run = runOfJob(snap, id)
  if (run?.arm) return run.arm
  const link = snap.events.filter((event) => event.type === 'link' && event.route === id).at(-1)
  if (link?.arm) return link.arm
  const start = startOf(snap.events, id)
  if (start?.arm) return start.arm
  const routed = snap.events.filter((event) => event.type === 'route' && event.route === id).at(-1)
  return routed?.arm ?? (parseArmId(id) ? id : null)
}

const writerArmOf = armOfJob

/** Tier codes, in the order they are tried. Unknown quota comes only after every known option. */
export const TIERS = ['main', 'last-resort', 'main-unknown', 'last-resort-unknown', 'exhausted']

/**
 * The fixed reason code of a route, beside its free text:
 *   pinned              a rule fixed the arm (an automation's own arm)
 *   best                the best adjusted score among the pools that pass
 *   exploring           a little-used arm, tried on purpose
 *   escalated           a retry or a second rework round: one step stronger than the last run
 *   last-resort         only a last-resort agent was left
 *   quota-unknown       no pool with a known reading was left
 *   paused-skip         the best of the rest, after skipping paused or used-up pools
 *   exhausted-fallback  every allowed pool was used up or paused: launched anyway
 *   forbidden-fallback  the level forbids every arm the rules allow: one was used anyway
 */
export const CODES = ['pinned', 'best', 'exploring', 'escalated', 'last-resort', 'quota-unknown', 'paused-skip', 'exhausted-fallback', 'forbidden-fallback']

/**
 * Whether this route escalates, and from which arm. A retry always does; a rework does from its
 * second round on (an earlier route already reworked the same job).
 */
function escalationOf(snap, input) {
  const retryOf = input.retryOf
  const reworkOf = input.reworkOf
  if (!retryOf && !reworkOf) return null
  const job = retryOf ?? reworkOf
  if (!retryOf) {
    // The same job under any of its ids; or the job is itself the run of an earlier rework round.
    const key = jobKey(snap, reworkOf)
    const earlier = snap.events.some((event) => event.type === 'route' && event.reworkOf && (jobKey(snap, event.reworkOf) === key || jobKey(snap, event.route) === key))
    if (!earlier) return { job, why: 'first rework round', from: null, skip: 'first rework round: no escalation yet' }
  }
  const before = escalatedBefore(snap, job)
  const from = before ?? armOfJob(snap, job)
  // A job that ran on a replaced version steps up from the version that took its place.
  const arm = from ? snap.config.arms.find((item) => item.id === currentId(snap.config, from)) ?? null : null
  if (!arm) return { job, why: retryOf ? 'retry' : 'second rework round', from: null, skip: `the arm of ${job} is not known: no escalation` }
  return { job, why: retryOf ? 'retry' : 'second rework round', from: arm, ran: from, skip: null, again: Boolean(before) }
}

/**
 * One step stronger than `from`, among the arms of tiers 0..`maxTier` (never an exhausted or paused
 * pool, never past the usual quota order): the same model at the next higher effort, else the arm
 * with the best score for this role and level, if it beats `from`. Null when there is no such step.
 */
function escalationStep(snap, tiers, maxTier, from, role, level) {
  const { config } = snap
  const usable = tiers.slice(0, maxTier + 1)
  if (fableStepFrom(from)) {
    const fable = usable.flat().find(isFable)
    if (fable) return { arm: fable, how: 'Fable for a hard escalation' }
  }
  const rank = (arm) => EFFORTS.indexOf(arm.effort)
  const higher = usable
    .flat()
    .filter((arm) => arm.agent === from.agent && arm.model === from.model && rank(arm) > rank(from))
    .sort((a, b) => rank(a) - rank(b))[0]
  if (higher) return { arm: higher, how: 'higher effort' }
  const mean = (arm) => scoreOf(snap, arm.id, role, level).mean
  const base = mean(from)
  for (const list of usable) {
    const stronger = list.filter((arm) => (level === 'L' || !isFable(arm)) && arm.id !== from.id && mean(arm) > base).sort((a, b) => mean(b) - mean(a) || a.cost - b.cost)
    if (stronger.length) return { arm: stronger[0], how: `best score for ${role} ${level}` }
  }
  return null
}

const AUTHOR_FAMILY = { claude: 'anthropic', grok: 'xai', codex: 'openai' }

/** Who wrote the code, named by agent. Security uses this instead of guessing from the task text. */
function authorFamily(value) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new RouteError('bad_input', 'author must be the writer agent: claude, grok or codex.')
  const family = AUTHOR_FAMILY[value.trim().toLowerCase()]
  if (!family) throw new RouteError('bad_input', 'author must be the writer agent: claude, grok or codex.')
  return family
}

function optionalId(value, name) {
  if (value === undefined || value === null || value === '') return undefined
  if (!isId(value)) throw new RouteError('bad_input', `${name} must be a dispatch id, run id or arm id.`)
  return value
}

/**
 * Apply rules first, then quota eligibility, then scores. Compare picks with the same random
 * draws when the pace gate removes a candidate, so the explanation reflects that gate alone.
 */
export function route(snap, input, rand) {
  const draws = []
  const sameDraws = () => {
    let i = 0
    return () => {
      if (i === draws.length) draws.push(rand())
      return draws[i++]
    }
  }
  let filtered = false
  const optedIn = Object.values(snap.config.quota.extraUsage ?? {}).some((policy) => policy.enabled)
  const result = pickRoute(snap, input, sameDraws(), true, optedIn ? () => { filtered = true } : null)
  const paced = filtered ? pickRoute(snap, input, sameDraws(), true) : result
  if (paced.paceDeferred.length || paced.paceStopped.length) {
    const prior = pickRoute(snap, input, sameDraws(), false)
    if (prior.arm !== paced.arm) result.notes.push(`pace rule changed the pick from ${prior.arm} to ${paced.arm}`)
  }
  if (paced.arm !== result.arm) result.notes.push(input.locale === 'it'
    ? `l'ordine dei crediti extra ha cambiato la scelta da ${paced.arm} a ${result.arm}`
    : `extra-credit order changed the pick from ${paced.arm} to ${result.arm}`)
  return result
}

function pickRoute(snap, input, rand, enforcePace, orderApplied = null) {
  const { config, now } = snap
  const notes = []
  let role = normalizeRole(input.role)
  let level = normalizeLevel(input.level)
  if (!role || !level) notes.push(`${!role ? 'no role given' : 'no level given'}: counted as ${role ?? 'writer'} ${level ?? 'M'}`)
  role = role ?? 'writer'
  level = level ?? 'M'
  if (!config.arms.length) throw new RouteError('no_arms', 'No available models. Run arkrouter setup and check your Orca installation.')
  const after = optionalId(input.after, 'after')
  const writer = optionalId(input.writer, 'writer')
  const automation = optionalId(input.automation, 'automation')
  if (writer && !parseArmId(writer)) throw new RouteError('bad_input', 'writer must be an arm id: agent/model/effort.')
  const writerArm = CHECK_ROLES.has(role) ? writer ?? writerArmOf(snap, after) : null
  // Only the family rule needs the writer; with it off, an unknown writer is no reason to refuse.
  if (CHECK_ROLES.has(role) && after && !writerArm && config.rules.differentFamily) {
    throw new RouteError('unknown_writer', `The writer of ${after} is not known, so the family rule cannot be checked. Give the writer's arm as agent/model/effort: "writer" over MCP, --writer on the command line.`)
  }
  let escalation = escalationOf(snap, input)
  const securityWork = input.security === true && CHECK_ROLES.has(role)
  const author = securityWork ? authorFamily(input.author) : null
  const policy = modelPolicy(config, snap.modelAvailability, role, level, escalation?.from, securityWork)
  const open = policy.arms.filter((arm) => !snap.unavailable.has(arm.id))
  const closed = new Map(policy.arms.filter((arm) => snap.unavailable.has(arm.id)).map((arm) => [arm.model, snap.unavailable.get(arm.id).code]))
  for (const [model, code] of closed) notes.push(`${model} left out: ${creditReason(code)}`)
  const ruled = applyRules({ arms: open, retired: config.retired, role, writerArm, automation, rules: policy.rules })
  if (ruled.fixed) escalation = null
  const ruleNotes = [...ruled.notes, ...policy.notes]
  if (!ruled.main.length && !ruled.lastResort.length) throw new RouteError('no_allowed_arm', `No arm passes the rules (${ruleNotes.join('; ')}).`)
  // Forbidden picks per level: never returned while any other arm the rules allow is left.
  const levelMain = levelRules(ruled.main, level, config.levels)
  const levelLast = levelRules(ruled.lastResort, level, config.levels)
  let mainArms = levelMain.allowed
  let lastArms = levelLast.allowed
  if (author) {
    const drop = (arm) => familyOf(arm) !== author
    const before = mainArms.length + lastArms.length
    mainArms = mainArms.filter(drop)
    lastArms = lastArms.filter(drop)
    if (mainArms.length + lastArms.length < before) ruleNotes.push(`author is ${input.author.trim().toLowerCase()}: not the ${author} family`)
    if (!mainArms.length && !lastArms.length) throw new RouteError('no_allowed_arm', `No arm passes the rules (${ruleNotes.join('; ')}).`)
  }
  const forbidden = [...levelMain.forbidden, ...levelLast.forbidden]
  const forbiddenFallback = !mainArms.length && !lastArms.length
  if (forbiddenFallback) {
    mainArms = levelMain.forbidden
    lastArms = levelLast.forbidden
    ruleNotes.push(`level ${level} forbids every allowed arm (${forbiddenWhy(forbidden[0], level, config.levels)}): using one anyway`)
  } else if (forbidden.length) {
    ruleNotes.push(`level ${level} forbids ${forbidden.length} ${forbidden.length === 1 ? 'arm' : 'arms'}`)
  }
  const stateOf = (arm) => snap.poolByName.get(arm.pool)
  const tierOf = (arm, last) => {
    const state = stateOf(arm)?.state ?? 'unknown'
    // Paused credits route like an exhausted pool (last tier, with a warning), but are not called exhausted.
    if (state === 'blocked' || state === 'paused') return 4
    return (state === 'unknown' ? 2 : 0) + (last ? 1 : 0)
  }
  const onExtra = (arm) => stateOf(arm)?.state === 'extra'
  const hardStopped = (arm) => !onExtra(arm) && stateOf(arm)?.windows.some((window) => window.current && window.used >= 95)
  const ahead = (arm) => {
    const state = stateOf(arm)
    return state && !state.credits && state.state !== 'unknown' && !onExtra(arm) && state.pace > 0
  }
  const eligible = [...mainArms, ...lastArms]
  const fits = (arm) => tierOf(arm, false) === 0 && !hardStopped(arm) && !onExtra(arm)
  const hasPoolAtPace = enforcePace && eligible.some((arm) => fits(arm) && !ahead(arm))
  // With every known plan ahead, only the plans close to the least ahead stay. Extra credits do
  // not set that level, and last-resort agents do not set it while a main plan fits.
  const reference = (mainArms.some(fits) ? mainArms : lastArms).filter(fits).map((arm) => stateOf(arm).pace)
  const leastAhead = enforcePace && !hasPoolAtPace && reference.length ? Math.min(...reference) : null
  const tooFarAhead = (arm) => ahead(arm) && (hasPoolAtPace || (leastAhead !== null && stateOf(arm).pace > leastAhead + PACE_BAND))
  const paceStopped = new Set()
  const paceDeferred = new Set()
  const tiers = [[], [], [], [], []]
  for (const [arms, last] of [[mainArms, false], [lastArms, true]]) {
    for (const arm of arms) {
      if (enforcePace && hardStopped(arm)) paceStopped.add(arm.pool)
      // Security work keeps Claude while it is only ahead of pace. It drops out at 95% or when Orca has no Claude models.
      else if (tooFarAhead(arm) && tierOf(arm, last) < 4 && !(securityWork && arm.agent === 'claude')) paceDeferred.add(arm.pool)
      else tiers[tierOf(arm, last)].push(arm)
    }
  }
  if (tiers.every((list) => !list.length)) {
    throw new RouteError('quota_stopped', `Every allowed pool is at or above 95% usage (${[...paceStopped].join(', ')}).`)
  }
  if (paceDeferred.size) notes.push(`pace rule: deferred ${[...paceDeferred].join(', ')} (${hasPoolAtPace ? 'ahead of pace' : 'much further ahead of pace than the rest'})`)
  if (paceStopped.size) notes.push(`pace rule: stopped ${[...paceStopped].join(', ')} (95% usage or more)`)
  let tier = tiers.findIndex((list) => list.length)
  const warnings = []
  if (forbiddenFallback) warnings.push(`only arms that level ${level} forbids are left: using one`)
  if (tier === 4) warnings.push('every allowed pool is exhausted or paused: launching anyway')
  else if (tier >= 2) warnings.push('no known pool passes: using a pool with unknown quota')
  const penalty = (arm) => {
    const state = stateOf(arm)
    if (!state || state.pace === null) return 0
    const pace = state.credits ? state.pace : Math.max(0, state.pace)
    return config.learning.pacePenalty * pace
  }
  const reviewerId = optionalId(input.reviewer, 'reviewer')
  const reviewer = config.arms.find((candidate) => candidate.id === currentId(config, reviewerId))
  if (reviewerId && !reviewer) throw new RouteError('bad_input', 'reviewer must be a catalog arm id.')
  const minimumCards = Math.max(3, config.learning.probationReviews)
  const recent = reviewer ? recentScorecards(snap, reviewer.id).slice(0, minimumCards) : []
  const reviewerReady = reviewer && ['ok', 'ahead', 'behind'].includes(stateOf(reviewer)?.state) &&
    recent.length >= minimumCards && recent.every((job) => job.scorecardQuality >= 0.8)
  const explore = Boolean(reviewerReady) && ['writer', 'architect', 'translator'].includes(role) &&
    tier === 0 && !ruled.fixed && !forbiddenFallback && !input.retryOf && !input.reworkOf &&
    ((candidate) => {
      if (familyOf(candidate) === familyOf(reviewer)) return false
      const reviewPolicy = modelPolicy(config, snap.modelAvailability, 'reviewer', level)
      const reviewers = applyRules({ arms: reviewPolicy.arms, role: 'reviewer', writerArm: candidate.id, rules: reviewPolicy.rules })
      return levelRules(reviewers.main, level, config.levels).allowed.includes(reviewer)
    })
  // A retry or a second rework round goes one step stronger than the run it follows.
  if (escalation?.skip) notes.push(escalation.skip)
  const step = escalation?.from && tier < 4 ? escalationStep(snap, tiers, tier, escalation.from, role, level) : null
  if (escalation?.from && !step) notes.push(`no stronger step than ${shortArm(escalation.from)}: routed as usual`)
  let contenders = config.rules.rollouts === false || level === 'L' ? tiers[tier] : tiers[tier].filter((arm) => !isFable(arm))
  // Prefer the newest Opus on security work. Pace does not defer Claude; a stopped pool or a missing
  // catalogue leaves no Opus arm, and an author of claude already removed that family.
  if (securityWork && !step && tier < 4) {
    const opus = newestArms(contenders.filter(isOpus))
    if (opus.length) contenders = opus
  }
  if (orderApplied && !step && tier <= 1 && contenders.length > 1) {
    // Rank only ordinary picks, not the stronger step of an eligible retry or rework.
    const rank = (arm) => stateOf(arm).credits ? 0 : onExtra(arm) ? 2 : ahead(arm) ? 3 : 1
    const first = Math.min(...contenders.map(rank))
    const ranked = contenders.filter((arm) => rank(arm) === first)
    if (ranked.length !== contenders.length) orderApplied()
    contenders = ranked
  }
  if (!contenders.length && !step) throw new RouteError('no_allowed_arm', 'No arm passes the model rules for this task.')
  const picked = choose({
    arms: contenders.length ? contenders : [step.arm],
    role,
    level,
    stats: snap.stats,
    previous: snap.previous,
    learning: config.learning,
    order: config.order,
    rand,
    penalty,
    explore,
    sample: false
  })
  let arm = picked.pick.arm
  let post = picked.pick.post
  if (step) {
    arm = step.arm
    post = scoreOf(snap, arm.id, role, level)
    tier = tiers.findIndex((list) => list.includes(arm))
  }
  const state = stateOf(arm)
  const reserved = jobCost(snap, arm.pool, level)
  const quotaLine = `quota: ${describePool(state, now, input.locale)}.${input.dryRun ? '' : ` Reserved ${reserved}.`}`
  const runner = picked.scored.find((item) => item.arm.id !== arm.id)
  const versus = runner ? ` vs ${shortArm(runner.arm)} ${runner.post.mean.toFixed(2)} (${runner.post.runs})` : ''
  const basis = post.runs >= config.learning.backoffRuns ? '' : post.borrowed ? `, from ${post.borrowed}` : post.borrowedStart ? ', borrowed start' : post.modelWeight ? ', from model evidence' : post.prior === 'order' ? ', from your list' : post.benchmarks ? '' : ', no data yet'
  const explored = !step && picked.explored
  const verdict = step
    ? `escalated after a ${escalation.why}: ${step.how}, one step up from ${shortArm(parseArmId(escalation.ran))}${escalation.again ? ' (already escalated once: no higher)' : ''}`
    : explored
      ? `trying: ${post.roleRuns} scored jobs in this role. Follow-up reviewer: ${reviewer.id}`
      : 'best'
  const rules = ruleNotes.length ? ` Rule: ${ruleNotes.join('; ')}.` : ''
  const bench = post.benchmarks ? `, ${post.benchmarks} benchmarks` : ''
  const scoreLine = `score: ${role} ${level} ${post.mean.toFixed(2)} (${post.runs} runs${bench}, ${config.learning.cutoffDays} d${basis})${versus}: ${verdict}.${rules}`
  const probation = isAstraModel(arm) || isFable(arm) ? Math.max(3, config.learning.probationReviews) : config.learning.probationReviews
  const secondCheck = CHECK_ROLES.has(role) && reviewCount(snap, arm.id) < probation
  const skippedPools = [...new Set([...paceStopped, ...(tier < 4 ? tiers[4].map((candidate) => candidate.pool) : [])])]
  const skipped = skippedPools.length > 0
  let code = 'best'
  if (forbiddenFallback) code = 'forbidden-fallback'
  else if (ruled.fixed) code = 'pinned'
  else if (tier === 4) code = 'exhausted-fallback'
  else if (step) code = 'escalated'
  else if (tier === 1 || tier === 3) code = 'last-resort'
  else if (tier === 2) code = 'quota-unknown'
  else if (explored) code = 'exploring'
  else if (skipped) code = 'paused-skip'
  if (snap.evidence?.unread) notes.unshift(UNREAD[input.locale] ?? UNREAD.en)
  const alerts = creditAlerts(snap.states, config.quota.creditWarnAt).map((alert) => describeAlert(alert, input.locale))
  return {
    agent: arm.agent,
    model: arm.model,
    effort: arm.effort,
    arm: arm.id,
    pool: arm.pool,
    role,
    level,
    flags: `--agent ${arm.agent} --model ${arm.model} --effort ${arm.effort}`,
    quota: quotaLine,
    score: scoreLine,
    code,
    notes,
    // Set when Orca's list moved this arm to a newer version of the configured model.
    upgrade: config.upgrades?.get(arm.id) ?? null,
    // Set when the score starts from the version this arm replaced.
    borrowedStart: post.borrowedStart,
    warnings,
    alerts,
    explored,
    plannedReviewer: explored ? reviewer.id : null,
    tier: TIERS[tier],
    // A used-up or paused pool was passed over for this pick (whatever code won).
    skipped,
    skippedPools,
    paceDeferred: [...paceDeferred],
    paceStopped: [...paceStopped],
    retryOf: optionalId(input.retryOf, 'retryOf'),
    reworkOf: optionalId(input.reworkOf, 'reworkOf'),
    escalatedFrom: step ? escalation.ran : null,
    secondCheck,
    reserved,
    candidates: picked.scored.map((item) => ({ arm: item.arm.id, mean: round(item.post.mean), runs: item.post.runs, draw: round(item.draw) }))
  }
}

const round = (value) => Math.round(value * 1000) / 1000

/**
 * Shadow mode: what the settings in `shadow.config` would pick for the same input, from the same
 * log, quota and random draws. Logged beside the real pick, never used. Null when shadow is off.
 */
export function shadowPick(snap, input, seed) {
  const alt = snap.config.shadow?.config
  if (!alt) return null
  try {
    // Credits are measured against the shadow's own budgets, from the same spend.
    const quota = { ...snap.quota, readings: rebudgetCredits(snap.quota?.readings ?? [], snap.config.credits, alt.credits) }
    const altSnap = snapshot({ config: alt, events: snap.events, quota, now: snap.now, evidence: snap.evidence, modelAvailability: snap.modelAvailability })
    const result = route(altSnap, { ...input, dryRun: true }, seededRandom(seed))
    return { arm: result.arm, code: result.code }
  } catch (error) {
    return { arm: null, code: error instanceof RouteError && isId(error.code) ? error.code : 'error' }
  }
}

/**
 * route() plus shadow mode. With shadow on, both picks use one seed, so with the same settings
 * they agree, and every difference comes from the settings.
 */
export function routeWithShadow(snap, input, rand) {
  if (!snap.config.shadow?.config) return route(snap, input, rand)
  const seed = Math.floor(rand() * 2 ** 32)
  const result = route(snap, input, seededRandom(seed))
  return { ...result, shadow: shadowPick(snap, input, seed) }
}

/** Reviews and verifications an arm has done in the window (for the probation of a new arm). */
function recentScorecards(snap, arm) {
  const cutoff = snap.now - snap.config.learning.cutoffDays * DAY
  const at = (job) => job.completed ?? job.t
  return [...snap.jobs.values()].filter((job) =>
    job.arm === arm && job.scorecard && at(job) >= cutoff && at(job) <= snap.now)
    .sort((a, b) => at(b) - at(a) || a.dispatch.localeCompare(b.dispatch))
}

export function reviewCount(snap, arm) {
  return recentScorecards(snap, arm).length
}

/**
 * The score line's own verdict: best, drawn, or trying. Parsed from text `route` already
 * returns, so the route object and `formatRoute` stay unchanged. Undefined for an escalation
 * sentence or anything else.
 */
export function verdictOf(score) {
  if (typeof score !== 'string') return undefined
  const head = score.split(' Rule:')[0]
  const match = head.match(/: (best|drawn|trying:)/)
  if (!match) return undefined
  return match[1] === 'trying:' ? 'trying' : match[1]
}

/** The route event to append (the reservation), or null for a dry run. `caller` is who asked; it does not change the pick. */
export function routeEvent(result, input, now, id, caller = null) {
  if (input.dryRun) return null
  return {
    type: 'route',
    policy: 2,
    t: now,
    route: id,
    arm: result.arm,
    pool: result.pool,
    role: result.role,
    level: result.level,
    reserved: result.reserved,
    explored: result.explored,
    plannedReviewer: result.plannedReviewer,
    tier: result.tier,
    code: result.code,
    verdict: verdictOf(result.score),
    skipped: result.skipped,
    skippedPools: result.skippedPools,
    after: input.after,
    automation: input.automation,
    retryOf: result.retryOf,
    reworkOf: result.reworkOf,
    escalatedFrom: result.escalatedFrom ?? undefined,
    upgradedFrom: result.upgrade?.from,
    borrowedStart: result.borrowedStart ? true : undefined,
    shadowArm: result.shadow ? result.shadow.arm ?? 'none' : undefined,
    shadowCode: result.shadow?.code,
    bot: caller?.bot,
    chat: caller?.chat,
    dispatch: caller?.dispatch
  }
}

/** A route for a retry logs the original run: a "retried" record on it (design: --retry-of). */
export function retryEvent(result, input, now, from) {
  if (input.dryRun || !result.retryOf) return null
  return { type: 'record', t: now, target: result.retryOf, kind: 'retried', source: 'auto', via: from }
}

/** The text a person or an orchestrator reads: the flags, then the two reason lines. */
export function formatRoute(result, locale = 'en') {
  const lines = [result.flags, result.quota, result.score]
  if (result.code) lines.push(`code: ${result.code}`)
  if (result.route) lines.push(`route id: ${result.route}`)
  if (result.upgrade) lines.push(`note: ${describeUpgrade(result.upgrade, locale)}`)
  if (result.borrowedStart) lines.push(`note: ${describeBorrowedStart(result.borrowedStart, locale)}`)
  for (const note of result.notes) lines.push(`note: ${note}`)
  for (const warning of result.warnings) lines.push(`warning: ${warning}`)
  for (const alert of result.alerts ?? []) lines.push(`alert: ${alert}`)
  if (result.secondCheck) lines.push('second check: new reviewer, have a known one check its first reviews')
  return lines.join('\n')
}

const RECORD_KINDS = new Set(['scorecard', 'rework', 'findings', 'retried', 'approve', 'correct', 'run', 'limit'])
const OWNER_KINDS = new Set(['approve', 'correct'])
/** What an agent may record over MCP. Owner verdicts and synthetic runs are command line only. */
export const AGENT_KINDS = new Set(['scorecard', 'rework', 'findings', 'retried', 'limit'])

/**
 * The pool a usage-limit record pauses: the pool of the arm a run, dispatch or route used, or a
 * pool named directly ("codex", "credits:openai"). Null when the target is none of these.
 */
export function limitPool(target, index, context) {
  const arms = knownArms(context?.config)
  const poolOfArm = (id) => arms.find((arm) => arm.id === id)?.pool ?? (parseArmId(id) ? poolOf(parseArmId(id)) : null)
  const run = index?.runs.get(target) ?? index?.byDispatch.get(target)
  if (run?.arm) return poolOfArm(run.arm)
  const events = context?.events ?? []
  const link = events.filter((event) => event.type === 'link' && event.route === target).at(-1)
  if (link?.pool) return link.pool
  const start = startOf(events, target)
  if (start?.pool) return start.pool
  const routed = events.filter((event) => event.type === 'route' && event.route === target).at(-1)
  if (routed?.pool) return routed.pool
  const pools = new Set([...arms.map((arm) => arm.pool), ...Object.keys(context?.config?.credits ?? {}).map((provider) => `credits:${provider}`)])
  return pools.has(target) ? target : null
}

/**
 * Builds a record event. `from` is "cli" or "mcp". Over MCP only AGENT_KINDS pass: any local
 * process can reach it, so owner verdicts and "run" records (which could invent a success) are
 * refused, and so is a record a run makes about itself: `by` or `reviewer` naming the target's run,
 * by its run id or its dispatch id (`index`, from buildRuns, resolves one to the other).
 */
export function recordEvent(input, from, now, index = null, context = null) {
  const target = typeof input.target === 'string' ? input.target.trim() : ''
  if (!isId(target)) throw new RouteError('bad_target', 'Name the run: a dispatch id or a run id.')
  const kind = input.kind
  if (!RECORD_KINDS.has(kind)) throw new RouteError('bad_kind', `Unknown record kind: ${String(kind).slice(0, 32)}.`)
  if (OWNER_KINDS.has(kind) && from !== 'cli') throw new RouteError('owner_only', 'Only the owner can approve or correct, from the command line.')
  if (from !== 'cli' && !AGENT_KINDS.has(kind)) throw new RouteError('cli_only', `"${kind}" records are accepted only from the command line.`)
  const by = optionalId(input.by, 'by')
  const reviewer = optionalId(input.reviewer, 'reviewer')
  const runOf = (value) => {
    const run = index?.runs.get(value) ?? index?.byDispatch.get(value)
    return run ? run.run : value
  }
  const self = runOf(target)
  if ((by && runOf(by) === self) || (reviewer && runOf(reviewer) === self)) throw new RouteError('self_record', 'A run cannot record about itself.')
  const count = (value) => (Number.isInteger(value) && value >= 0 && value < 10_000 ? value : null)
  const event = { type: 'record', t: now, target, kind, via: from === 'cli' ? 'cli' : 'mcp', source: OWNER_KINDS.has(kind) ? 'owner' : kind === 'limit' ? 'auto' : 'review' }
  // Who wrote it, as checked against Orca before the call (authority.mjs). Scoring trusts only
  // records written by the owner or a coordinator session.
  if (context?.author) event.author = context.author
  if (by) event.by = by
  if (kind === 'scorecard') {
    const found = count(input.found)
    const falseAlarms = count(input.falseAlarms)
    const missed = count(input.missed ?? 0)
    if (found === null || falseAlarms === null || missed === null) throw new RouteError('bad_numbers', 'A scorecard needs whole numbers: true, false and missed findings.')
    Object.assign(event, { found, falseAlarms, missed })
  } else if (kind === 'rework') {
    const rounds = count(input.rounds)
    if (rounds === null) throw new RouteError('bad_numbers', 'Rework needs a whole number of rounds.')
    event.rounds = rounds
  } else if (kind === 'findings') {
    const value = count(input.count)
    if (value === null) throw new RouteError('bad_numbers', 'Findings need a whole number.')
    event.count = value
    if (reviewer) event.reviewer = reviewer
  } else if (kind === 'limit') {
    const pool = limitPool(target, index, context)
    if (!pool) throw new RouteError('bad_target', 'Name the worker that hit the limit (dispatch, run or route id) or its pool, such as codex.')
    const fallback = context?.config?.quota?.limitPauseMinutes ?? 60
    let until
    if (input.until !== undefined && input.until !== null && input.until !== '') {
      until = parseLimitUntil(input.until, now)
      if (until === null) throw new RouteError('bad_until', 'The limit end must be minutes from now (0 ends a pause) or a date and time such as 2026-12-10T15:30:00Z, at most 7 days ahead.')
    } else if (typeof input.message === 'string' && input.message.trim()) {
      // A refused account is no usage limit. It may stop its own API credits, never a subscription.
      const refused = pool.startsWith('credits:') && ['free-tier', 'billing', 'key'].includes(creditCode(input.message))
      const parsed = parseLimitMessage(input.message, now, fallback) ?? (refused ? { until: now + fallback * MINUTE, parsed: false } : null)
      if (!parsed) throw new RouteError('not_a_limit', 'That message does not read as a usage limit or a rate limit.')
      until = parsed.until
      event.parsed = parsed.parsed
    } else {
      until = now + fallback * MINUTE
      event.parsed = false
    }
    event.pool = pool
    event.until = until
  } else if (kind === 'run') {
    const arm = parseArmId(input.arm)
    if (!arm) throw new RouteError('bad_arm', 'A run needs its arm as agent/model/effort.')
    event.arm = armId(arm)
    event.role = normalizeRole(input.role) ?? 'writer'
    event.level = normalizeLevel(input.level) ?? 'M'
    if (input.outcome) event.outcome = String(input.outcome)
  }
  return event
}

/** Arms of one cell with their scores, for the panel and `status`. */
export function cellTable(snap, role, level) {
  const { config } = snap
  const policy = modelPolicy(config, snap.modelAvailability, role, level)
  const ruled = applyRules({ arms: policy.arms, role, writerArm: null, rules: policy.rules })
  const lastResort = new Set(ruled.lastResort.map((arm) => arm.id))
  const allowed = new Set([...ruled.main, ...ruled.lastResort].map((arm) => arm.id))
  const rows = config.arms.map((arm) => {
    const post = scoreOf(snap, arm.id, role, level)
    const pool = snap.poolByName.get(arm.pool)
    let status = 'ok'
    if (!allowed.has(arm.id)) status = 'ruled out'
    else if (snap.unavailable.has(arm.id)) status = 'unavailable'
    else if (forbiddenWhy(arm, level, config.levels)) status = 'forbidden'
    else if (pool?.state === 'blocked') status = 'exhausted'
    else if (pool?.state === 'paused') status = 'paused'
    else if (lastResort.has(arm.id)) status = 'last resort'
    else if (!pool || pool.state === 'unknown') status = 'quota unknown'
    else if (post.roleRuns < config.learning.exploreBelowRuns) status = 'trying'
    return { arm: arm.id, agent: arm.agent, model: arm.model, effort: arm.effort, score: round(post.mean), runs: post.runs, roleRuns: post.roleRuns, totalRuns: post.globalRuns, benchmarks: post.benchmarks, imported: post.imported, modelRuns: post.modelRuns, modelWeight: post.modelWeight, borrowedStart: post.borrowedStart, borrowed: post.borrowed, status, pool: arm.pool }
  })
  rows.sort((a, b) => b.score - a.score)
  const best = rows.find((row) => row.status === 'ok')
  if (best) best.status = 'best'
  return rows
}

/**
 * Arms whose configured `pool` hides data: the arm names a pool with no reading, while the pool
 * its agent would use by default has one. This is how a hand-written `pool` that is a typo or a
 * leftover shows up, instead of the arm sitting at "quota unknown".
 */
export function poolWarnings(snap) {
  const out = []
  for (const arm of snap.config.arms) {
    const own = poolOf({ agent: arm.agent, model: arm.model })
    if (own === arm.pool) continue
    const used = snap.poolByName.get(arm.pool)
    const usual = snap.poolByName.get(own)
    if ((!used || used.state === 'unknown') && usual && usual.state !== 'unknown') {
      out.push(`${arm.id} uses pool "${arm.pool}", which has no current reading, but pool "${own}" does: check "pool" in config.json.`)
    }
  }
  return out
}

/** One row per model moved to a newer version, whatever its efforts. */
function upgradeList(config) {
  return [...new Map([...(config.upgrades?.values() ?? [])].map((move) => [`${move.from}|${move.to}`, move])).values()]
}

/** The whole picture: pools, a cell table, run counts and problems. */
export function status(snap, { role = 'writer', level = 'M', bot = null, sessionArms = null, locale = 'en' } = {}) {
  const cleanRole = normalizeRole(role) ?? 'writer'
  const cleanLevel = normalizeLevel(level) ?? 'M'
  const { rules } = modelPolicy(snap.config, snap.modelAvailability, cleanRole, cleanLevel)
  const pinned = Object.keys(rules.pins).map((agent) => `${agent}: ${pinFor(agent, rules)}`)
  let runs = 0
  let finished = 0
  let objective = 0
  const since = snap.now - snap.config.learning.cutoffDays * DAY
  for (const job of snap.jobs.values()) {
    if ((job.completed ?? job.t) < since) continue
    runs++
    if (job.outcome) finished++
    if (job.objective !== null) objective++
  }
  return {
    role: cleanRole,
    level: cleanLevel,
    roles: ROLES,
    levels: LEVELS,
    arms: cellTable(snap, cleanRole, cleanLevel),
    pools: snap.states.map((state) => ({
      pool: state.pool,
      state: state.state,
      pace: state.pace === null ? null : Math.round(state.pace),
      reserved: state.reserved,
      jobCost: { S: jobCost(snap, state.pool, 'S'), M: jobCost(snap, state.pool, 'M'), L: jobCost(snap, state.pool, 'L'), jobs: LONGEST.map((window) => snap.costs?.get(windowKey(state.pool, window))).find(Boolean)?.jobs ?? 0 },
      reason: state.reason,
      credits: state.credits,
      pausedUntil: state.pausedUntil ?? null,
      ...(state.state === 'extra' ? { extraBalance: state.extraBalance } : {}),
      ...(state.reset ? { reset: state.reset } : {}),
      line: describePool(state, snap.now, locale),
      windows: state.windows.map((w) => ({
        window: w.window,
        used: Math.round(w.used),
        elapsed: w.elapsed === null ? null : Math.round(w.elapsed),
        pace: w.pace === null ? null : Math.round(w.pace),
        current: w.current,
        ageMinutes: Math.round(w.ageMs / MINUTE),
        source: w.source,
        ...(w.extra ? { spent: w.extra.spent, budget: w.extra.budget, renewsAt: w.resetsAt, renewsOn: w.extra.renewsOn ?? null, balanceAt: w.extra.balanceAt ?? null } : {})
      }))
    })),
    runs,
    finished,
    objective,
    observations: snap.observationCount,
    imported: snap.config.arms.reduce((sum, arm) => sum + (snap.stats.get(`${arm.id}|*|*`)?.imported ?? 0), 0),
    pins: pinned,
    lastResort: lastResortAgents(snap.config.rules, cleanRole),
    upgrades: upgradeList(snap.config),
    ...(snap.evidence?.unread ? { historyUnread: true } : {}),
    warnings: poolWarnings(snap),
    alerts: creditAlerts(snap.states, snap.config.quota.creditWarnAt),
    recent: recentChoices(snap.events, 50, bot, sessionArms),
    bots: choiceBots(snap.events)
  }
}

/** Bot names on routes and launches, newest first, at most 32. Owner counts when who asked was not stored. */
export function choiceBots(events) {
  const seen = new Set()
  const out = []
  const push = (name) => {
    if (typeof name !== 'string' || seen.has(name) || out.length >= 32) return
    seen.add(name)
    out.push(name)
  }
  for (let i = events.length - 1; i >= 0 && out.length < 32; i--) {
    const event = events[i]
    if (event.type !== 'route' && event.type !== 'launch') continue
    push(event.bot)
    if (event.type === 'launch') push(event.owner)
  }
  return out
}

/**
 * Runs a route is actually linked to. Only a link event counts. The same agent, the same
 * dispatch, or a later route does not. Continuation launches (`follow`) stay off the panel
 * because they are a new scored run on a process the panel already shows.
 */
function routedRuns(events) {
  const linked = new Set()
  for (const event of events) if (event.type === 'link' && event.run) linked.add(event.run)
  return linked
}

function knownArm(event) {
  const parsed = parseArmId(event.arm)
  if (parsed && EFFORTS.includes(parsed.effort)) return parsed
  if (typeof event.model === 'string' && event.model && (event.agent || parsed?.agent)) {
    return {
      agent: event.agent || parsed.agent,
      model: event.model,
      effort: EFFORTS.includes(event.effort) ? event.effort : null
    }
  }
  return null
}

/** Remember an arm under an id. A second, different arm on that id is a conflict (`null`). */
function addTied(map, id, arm) {
  if (!id || !arm?.model) return
  if (!map.has(id)) {
    map.set(id, { agent: arm.agent ?? null, model: arm.model, effort: arm.effort ?? null })
    return
  }
  const prev = map.get(id)
  if (prev == null) return
  const sameModel = prev.model === arm.model
  const sameEffort = !prev.effort || !arm.effort || prev.effort === arm.effort
  const sameAgent = !prev.agent || !arm.agent || prev.agent === arm.agent
  if (!sameModel || !sameEffort || !sameAgent) {
    map.set(id, null)
    return
  }
  if (!prev.effort && arm.effort) prev.effort = arm.effort
  if (!prev.agent && arm.agent) prev.agent = arm.agent
}

/**
 * Arms that belong to a worker, keyed by that worker's run. A route's chat and dispatch name
 * who asked, not the worker that ran, so they are not keys. A link names the worker's run.
 * No key by agent. A conflict is `null`.
 */
function tiedArms(events) {
  const byRun = new Map()
  for (const event of events) {
    if (event.type !== 'link' && event.type !== 'launch') continue
    const arm = knownArm(event)
    if (arm) addTied(byRun, event.run, arm)
  }
  return { byRun }
}

/** Session ids learned after the launch line. An alias names the same run. */
function sessionsByRun(events) {
  const byRun = new Map()
  for (const event of events) {
    if (event.type !== 'alias' || !event.run || !event.session) continue
    if (!byRun.has(event.run)) byRun.set(event.run, [])
    byRun.get(event.run).push(event.session)
  }
  return byRun
}

function mergeTied(hits) {
  let agent = null
  let model = null
  let effort = null
  for (const hit of hits) {
    if (hit.model) {
      if (model && model !== hit.model) return null
      model = hit.model
    }
    if (hit.effort) {
      if (effort && effort !== hit.effort) return null
      effort = hit.effort
    }
    if (hit.agent) {
      if (agent && agent !== hit.agent) return null
      agent = hit.agent
    }
  }
  if (!model) return null
  return { agent, model, effort }
}

/**
 * Model and effort for a launch that did not store them. Only a tie to this worker counts:
 * its run (its own stored arm, or a link that names the run), and its session ids (the launch
 * plus later alias events). A route's chat or dispatch is who asked, and is not a source.
 * A conflict on an id is skipped. Hits that disagree are unknown.
 */
function resolveLaunch(event, index, sessionArms) {
  const own = knownArm(event)
  if (own?.model && own.effort) return own
  const hits = []
  if (own?.model) hits.push(own)
  if (event.run && index.byRun.has(event.run)) {
    const found = index.byRun.get(event.run)
    if (found) hits.push(found)
  }
  if (sessionArms instanceof Map) {
    const sessions = []
    if (event.session) sessions.push(event.session)
    for (const id of index.sessions.get(event.run) ?? []) if (!sessions.includes(id)) sessions.push(id)
    for (const id of sessions) {
      if (!sessionArms.has(id)) continue
      const header = sessionArms.get(id)
      if (header?.model) hits.push({ agent: event.agent || header.agent || null, model: header.model, effort: header.effort ?? null })
    }
  }
  const merged = mergeTied(hits)
  if (!merged) return own?.model ? own : null
  if (event.agent && merged.agent && event.agent !== merged.agent) return own?.model ? own : null
  return { agent: event.agent || merged.agent, model: merged.model, effort: merged.effort }
}

/**
 * Newest routes, plus launches that no route is linked to. A launch that belongs to a route is
 * omitted: its route row is the choice. `bot` keeps rows for that bot, including a launch whose
 * workspace owner is that bot. Missing who stays null. `sessionArms` fills model and effort
 * only from this worker's session id, including a session an alias added to its run.
 */
export function recentChoices(events, limit = 50, bot = null, sessionArms = null) {
  const routed = routedRuns(events)
  const dispatches = benchmarkDispatchIds(events)
  const benchmarkTerminals = new Set(events.filter((event) => event.type === 'benchmark' && event.terminal).map((event) => event.terminal))
  const benchmarkRuns = new Set(events.filter((event) => dispatches.has(event.dispatch) && event.run).map((event) => event.run))
  const wanted = typeof bot === 'string' && bot && bot !== 'all' ? bot : null
  const index = { ...tiedArms(events), sessions: sessionsByRun(events) }
  const out = []
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const event = events[i]
    if (event.type === 'route' && event.arm) {
      if (wanted && event.bot !== wanted) continue
      out.push({
        kind: 'route',
        t: event.t,
        route: event.route,
        run: null,
        arm: event.arm,
        role: event.role ?? null,
        level: event.level ?? null,
        code: event.code ?? null,
        verdict: event.verdict ?? null,
        skipped: event.skipped === true,
        escalatedFrom: event.escalatedFrom ?? null,
        upgradedFrom: event.upgradedFrom ?? null,
        borrowedStart: event.borrowedStart === true,
        shadowArm: event.shadowArm ?? null,
        bot: event.bot ?? null,
        owner: null,
        chat: event.chat ?? null,
        dispatch: event.dispatch ?? null,
        via: null,
        unrouted: false
      })
    } else if (event.type === 'launch' && !event.follow) {
      if (routed.has(event.run) || benchmarkRuns.has(event.run) || benchmarkTerminals.has(event.terminal)) continue
      if (wanted && event.bot !== wanted && event.owner !== wanted) continue
      const resolved = resolveLaunch(event, index, sessionArms)
      const agent = resolved?.agent || event.agent || ''
      const model = resolved?.model ?? null
      const effort = resolved?.effort ?? null
      out.push({
        kind: 'launch',
        t: event.t,
        route: event.run ?? `launch_${event.t}`,
        run: event.run ?? null,
        arm: model && effort && agent ? `${agent}/${model}/${effort}` : event.arm ?? event.agent ?? '',
        model,
        effort,
        role: null,
        level: null,
        code: null,
        verdict: null,
        skipped: false,
        escalatedFrom: null,
        shadowArm: null,
        bot: event.bot ?? null,
        owner: event.owner ?? null,
        chat: event.chat ?? null,
        dispatch: event.dispatch ?? null,
        via: event.via ?? null,
        unrouted: true
      })
    }
  }
  return out
}

/** The newest route events, newest first, with their reason codes. */
export function recentRoutes(events, limit = 10) {
  const out = []
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const event = events[i]
    if (event.type !== 'route' || !event.arm) continue
    out.push({
      t: event.t,
      route: event.route,
      arm: event.arm,
      role: event.role ?? null,
      level: event.level ?? null,
      code: event.code ?? null,
      escalatedFrom: event.escalatedFrom ?? null,
      shadowArm: event.shadowArm ?? null
    })
  }
  return out
}

const COST = { en: 'one job uses about (points, from % jobs):', it: 'un lavoro consuma circa (punti, da % lavori):' }

/** An arm whose credits budget is reached: only an estimate says so. */
const STOPPED = { en: 'stopped by estimate', it: 'fermo per la stima' }

export function formatStatus(view, locale = 'en') {
  const lines = ['pools:']
  for (const pool of view.pools) {
    lines.push(`  ${pool.line}${pool.reserved ? ` (reserved ${pool.reserved})` : ''}`)
    if (pool.reset) lines.push(`    ${describeReset(pool.reset, locale, pool.pausedUntil ? pool.pool : null)}`)
    if (pool.jobCost?.jobs) lines.push(`    ${COST[locale] ?? COST.en}`.replace('%', pool.jobCost.jobs) + ` S ${pool.jobCost.S}, M ${pool.jobCost.M}, L ${pool.jobCost.L}`)
  }
  if (!view.pools.length) lines.push('  none read yet')
  lines.push(`scores: ${view.role} ${view.level}, last 30 days`)
  for (const row of view.arms) {
    const bench = row.benchmarks ? `  ${row.benchmarks} benchmarks` : ''
    const start = row.borrowedStart ? `  ${describeBorrowedStart(row.borrowedStart, locale)}` : ''
    const model = row.modelWeight ? `  ${row.modelRuns} same-model (${row.modelWeight.toFixed(2)} weight)` : ''
    lines.push(`  ${row.arm.padEnd(44)} ${row.score.toFixed(2)}  ${String(row.runs).padStart(3)} runs  ${String(row.imported).padStart(3)} of them without hook${model}${start}${bench}  ${row.status === 'exhausted' && row.pool.startsWith('credits:') ? STOPPED[locale] ?? STOPPED.en : row.status}`)
  }
  if (!view.arms.length) lines.push('  no arms in the catalog')
  lines.push(`jobs seen: ${view.runs}, with an outcome: ${view.finished}, objectively scored: ${view.objective}; scored at a catalog arm without hook: ${view.imported}`)
  if (view.historyUnread) lines.push(`note: ${UNREAD[locale] ?? UNREAD.en}`)
  for (const upgrade of view.upgrades ?? []) lines.push(`note: ${describeUpgrade(upgrade, locale)}`)
  for (const warning of view.warnings ?? []) lines.push(`warning: ${warning}`)
  for (const alert of view.alerts ?? []) lines.push(`alert: ${describeAlert(alert, locale)}`)
  return lines.join('\n')
}

/** Arms of the catalog an agent may run, best first for writer M: used by the launch hook. */
export function bestArmFor(snap, agent, model = null) {
  // A command that names a replaced version keeps it, and still gets an effort.
  const candidates = (model ? [...snap.config.arms, ...(snap.config.retired ?? [])] : snap.config.arms).filter((arm) => arm.agent === agent && (model ? arm.model === model : !snap.unavailable.has(arm.id)) &&
    (snap.config.rules.rollouts === false || (
      (!isAstra(arm) || (model && snap.modelAvailability.codex === true)) &&
      (!isFable(arm) || (model && snap.modelAvailability.claude !== false)))))
  if (!candidates.length) return null
  let best = null
  for (const arm of candidates) {
    const post = scoreOf(snap, arm.id, 'writer', 'M')
    if (!best || post.mean > best.mean) best = { arm, mean: post.mean }
  }
  return best.arm
}

export { poolOf, buildRuns }
