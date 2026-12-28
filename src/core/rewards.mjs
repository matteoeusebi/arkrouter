// From the event log to one reward per finished run, with the source of every part.
//
// Completion records coverage. A reward requires evidence about the result.
import { agentForModel, armId, CHECK_ROLES, familyOf, levelFromEffort, parseArmId, resolveArm } from './arms.mjs'
import { benchmarkDispatchIds } from './link.mjs'
import { knownArms, successorOf } from './model-versions.mjs'
import { DAY, HOUR, MINUTE, repositoryId, sameCommit } from './util.mjs'

export const FINAL_MS = 7 * DAY
export const FAILED = new Set(['failure'])
export const OUTCOMES = new Set(['success', 'failure', 'cancellation', 'interruption', 'superseded', 'unconfirmed'])

export function writerReward({ failed, rework = 0, findings = 0 }) {
  if (failed) return 0
  return Math.max(0, 1 - 0.2 * rework - 0.1 * findings)
}

export function scorecardReward({ found = 0, falseAlarms = 0, missed = 0 }) {
  if (found + falseAlarms + missed === 0) return null
  return (found + 1) / (found + falseAlarms + 2 * missed + 1)
}

const count = (value) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)

/**
 * Builds runs from launch, tag, outcome and record events. Keys: run id and dispatch id; a route
 * id finds the run its link names (`byRoute`), so a record may name a run by any of the three.
 */
export function buildRuns(events) {
  const runs = new Map()
  const byDispatch = new Map()
  const byRoute = new Map()
  const routeIds = new Set()
  const records = []
  const get = (id, t) => {
    let run = runs.get(id)
    if (!run) {
      run = { run: id, t, arm: null, role: null, level: null, tagged: false, outcome: null, records: [] }
      runs.set(id, run)
    }
    return run
  }
  for (const event of events) {
    if (event.type === 'launch' && event.run) {
      const run = get(event.run, event.t)
      run.t = Math.min(run.t, event.t)
      run.agent = event.agent
      if (event.terminal) run.terminal = event.terminal
      if (event.session) run.session = event.session
      if (event.arm) run.arm = event.arm
    } else if (event.type === 'alias' && event.run) {
      const run = get(event.run, event.t)
      if (event.terminal) run.terminal = event.terminal
      if (event.session) run.session = event.session
    } else if (event.type === 'tag' && event.run) {
      const run = get(event.run, event.t)
      run.tagged = true
      run.taggedAt = event.t
      if (event.task) run.task = event.task
      if (event.terminal) run.terminal = event.terminal
      if (event.role) run.role = event.role
      if (event.level) run.level = event.level
      run.labelSource = event.labelSource
      if (event.dispatch) {
        run.dispatch = event.dispatch
        byDispatch.set(event.dispatch, run)
      }
    } else if (event.type === 'link' && event.run) {
      // The route that started this run: it names the arm that ran (when the launch did not) and,
      // when the task text carried no role line, the role and level the route was asked for.
      const run = get(event.run, event.t)
      run.route = event.route
      if (event.route) byRoute.set(event.route, run)
      if (event.arm && !run.arm) run.arm = event.arm
      if (event.role && run.labelSource !== 'spec') run.role = event.role
      if (event.level && run.labelSource !== 'spec') run.level = event.level
      if (event.dispatch && !run.dispatch) {
        run.dispatch = event.dispatch
        byDispatch.set(event.dispatch, run)
      }
    } else if (event.type === 'outcome' && event.run && OUTCOMES.has(event.outcome)) {
      const run = get(event.run, event.t)
      // Final means final: no outcome more than 7 days after the launch, and none that would
      // change an outcome already final.
      if (event.t > run.t + FINAL_MS) continue
      if (run.outcomeAt !== undefined && event.t > run.outcomeAt + FINAL_MS) continue
      run.outcome = event.outcome
      run.outcomeAt = event.t
    } else if (event.type === 'record' && typeof event.target === 'string') {
      records.push(event)
    } else if (event.type === 'route' && event.route) {
      routeIds.add(event.route)
    }
  }
  const find = (target) => runs.get(target) ?? byDispatch.get(target) ?? byRoute.get(target)
  // A "run" record creates a run that Orca never showed us (a CLI-only setup).
  for (const record of records) {
    if (record.kind !== 'run' || record.via === 'mcp' || !parseArmId(record.arm)) continue
    // On a route id whose worker was linked (before or after), the record joins that run.
    const existing = find(record.target)
    const run = existing ?? get(record.target, record.t)
    run.arm = run.arm ?? record.arm
    run.role = record.role ?? run.role
    run.level = record.level ?? run.level
    run.tagged = true
    if (OUTCOMES.has(record.outcome)) {
      run.outcome = record.outcome
      run.outcomeAt = record.t
    }
    if (!existing) {
      run.dispatch = record.target
      byDispatch.set(record.target, run)
      if (routeIds.has(record.target)) {
        run.route = record.target
        byRoute.set(record.target, run)
      }
    }
  }
  for (const record of records) {
    if (record.kind === 'run') continue
    const run = find(record.target)
    if (run) run.records.push(record)
  }
  return { runs, byDispatch, byRoute, records }
}

function reviewerFamily(reviewer, index, catalog) {
  if (typeof reviewer !== 'string' || !reviewer) return null
  const run = index.runs.get(reviewer) ?? index.byDispatch.get(reviewer)
  return run ? jobFamily(run, catalog) : modelFamily(reviewer, catalog)
}

function modelFamily(arm, catalog) {
  const resolved = resolveArm(arm, catalog)
  return resolved ? familyOf(resolved) : null
}

function jobFamily(job, catalog) {
  return modelFamily(job.arm, catalog) ?? (job.agent && job.model ? familyOf(job) : null)
}

function independent(a, b, catalog) {
  const family = jobFamily(a, catalog)
  const other = jobFamily(b, catalog)
  return Boolean(family && other && family !== other)
}

/**
 * A record counts only when the owner or a coordinator wrote it. `author` is set after the caller
 * was checked against Orca (authority.mjs). Command-line records from before that check carry no
 * author and were the owner's; MCP records without one could come from any local process.
 */
export function trustedRecord(record) {
  // Over MCP the caller cannot be verified; on the command line the author was checked.
  if (record.via !== 'cli') return false
  return !record.author || record.author === 'owner' || record.author === 'coordinator'
}

/** The latest trusted card wins, then the registry. */
function scorecardOf(records, registry) {
  return records.filter((record) => record.kind === 'scorecard' && trustedRecord(record)).at(-1) ?? registry ?? null
}

function worktreeMatches(a, b) {
  return Boolean(a.workspace && b.workspace && a.workspace === b.workspace)
}

const reviewRepo = (job) => repositoryId(job.workspace) ??
  (job.workspace ? `worktree:${job.workspace}` : null)
const contributor = (job) => job && job.role && !CHECK_ROLES.has(job.role)
const ADJACENT_MS = 12 * HOUR

/** The contributor that finished last in the review's worktree before the review started. */
function adjacentContributor(job, byWorkspace) {
  if (!job.workspace || !Number.isFinite(job.started)) return null
  let best = null
  let tied = false
  for (const candidate of byWorkspace.get(job.workspace) ?? []) {
    if (candidate.dispatch === job.dispatch || !Number.isFinite(candidate.completed)) continue
    if (candidate.completed > job.started || job.started - candidate.completed > ADJACENT_MS) continue
    if (best && candidate.completed === best.completed) tied = true
    else if (!best || candidate.completed > best.completed) [best, tied] = [candidate, false]
  }
  // Two contributors finishing at the same instant leave the reviewed state unknown.
  return tied ? null : best
}

/**
 * The work a review checked. Explicit links first (the route's `after`, a dispatch named in the
 * assignment, the registry's resume link), then a commit both name, then Orca's task relations,
 * and last the contributor that finished just before the review in the same worktree. The
 * writer's own report is never needed: a writer cannot escape a review by naming no commit.
 */
function reviewTarget(job, jobs, index, routes, writersByTask, writersByRepo, byWorkspace, config) {
  const prior = (candidate) => contributor(candidate) && candidate.dispatch !== job.dispatch &&
    (config.rules?.differentFamily === false || independent(job, candidate, config.arms ?? [])) &&
    (!Number.isFinite(candidate.completed) || !Number.isFinite(job.started) || candidate.completed <= job.started)
  const found = (candidate, how) => (prior(candidate) ? { target: candidate, how } : null)
  const routed = routes.get(job.route)?.after
  const explicit = index.byDispatch.get(routed) ?? index.byRoute.get(routed) ?? index.runs.get(routed)
  const authored = found(jobs.get(explicit?.dispatch ?? routed), 'route')
  if (authored) return authored
  const named = [...new Set(job.refs ?? [])].map((id) => jobs.get(id)).filter(prior)
  if (named.length === 1) return { target: named[0], how: 'named' }
  const resumed = jobs.get(job.resumeOf)
  const fromRegistry = found(resumed, 'registry')
  // A resume link to work whose commits the review contradicts is not the reviewed state.
  if (fromRegistry && !(job.heads?.length && resumed.heads?.length && !sharesCommit(job, resumed))) return fromRegistry
  const matchingCommit = (writersByRepo.get(reviewRepo(job)) ?? []).filter((candidate) =>
    prior(candidate) && job.heads?.some((head) => candidate.heads?.some((commit) => sameCommit(head, commit))))
  if (matchingCommit.length === 1) return { target: matchingCommit[0], how: 'commit' }
  const sameWorktree = matchingCommit.filter((candidate) => worktreeMatches(candidate, job))
  if (sameWorktree.length === 1) return { target: sameWorktree[0], how: 'commit' }
  // A re-review resumed from an earlier review checks the latest round of that review's work,
  // and only when it names a commit of that round: a commit of an earlier round, or one no round
  // reported, leaves the reviewed state unknown, so the chain gives no link.
  if (resumed?.reviewOf) {
    const root = jobs.get(resumed.reviewOf)?.reworkRoot ?? resumed.reviewOf
    const [latest] = [jobs.get(root), ...(jobs.get(root)?.rounds ?? [])].filter(prior)
      .sort((a, b) => (b.completed ?? 0) - (a.completed ?? 0))
    if (latest && sharesCommit(job, latest)) return { target: latest, how: 'registry' }
  }
  const tasks = [job.task, job.parentTask, ...(job.dependencies ?? [])].filter(Boolean)
  const related = [job.creator, job.followUp, job.retry].map((id) => jobs.get(id)).find((candidate) =>
    prior(candidate) && candidate.task && tasks.includes(candidate.task))
  if (related) return { target: related, how: 'task' }
  const sameTask = [...new Set(tasks.flatMap((id) => writersByTask.get(id) ?? []))].filter(prior)
  if (sameTask.length === 1) return { target: sameTask[0], how: 'task' }
  return found(adjacentContributor(job, byWorkspace), 'worktree')
}

/** For each kind of key both sides name, they name none in common. */
function otherDelivery(keys, chain) {
  const kinds = new Set(keys.map((key) => key.slice(0, key.indexOf(':'))))
  for (const kind of kinds) {
    const mine = keys.filter((key) => key.startsWith(`${kind}:`))
    const theirs = [...chain].filter((key) => key.startsWith(`${kind}:`))
    if (theirs.length && !mine.some((key) => chain.has(key))) return true
  }
  return false
}

function sharesCommit(a, b) {
  return Boolean(a.heads?.some((head) => b.heads?.some((commit) => sameCommit(head, commit))))
}

/**
 * Two reviews of the same work saw the same state: no contributor to that work (its worktree or
 * its rework chain) finished between their starts, and, when both name commits, they share one.
 * With no worktree and no chain there is no way to tell, so the answer is no.
 */
function sameState(earlier, later, writer, byWorkspace, jobs) {
  if (earlier.heads?.length && later.heads?.length && !sharesCommit(earlier, later)) return false
  const from = earlier.started ?? earlier.t
  const to = later.started ?? later.t
  const root = jobs.get(writer.reworkRoot) ?? writer
  const contributors = new Set([...(byWorkspace.get(writer.workspace) ?? []), root, ...(root.rounds ?? [])])
  if (!writer.workspace && contributors.size === 1) return false
  for (const other of contributors) {
    if (contributor(other) && Number.isFinite(other.completed) && other.completed > from && other.completed <= to) return false
  }
  return true
}

function latestCard(job) {
  return scorecardOf(job.records, job.card)
}

function asScorecard(card, extraMissed) {
  return {
    found: count(card?.found), falseAlarms: count(card?.falseAlarms),
    missed: Math.max(count(card?.missed), extraMissed)
  }
}

const meaningfulCard = (card) => count(card?.found) + count(card?.falseAlarms) + count(card?.missed) > 0
const LEGACY_SCORECARD_WEIGHT = 0.25

/** Rework or findings recorded by hand: trusted, and never by the job itself or its own family. */
function recordedPenalties(job, index, catalog) {
  const family = jobFamily(job, catalog)
  const runOf = (id) => {
    const run = index.runs.get(id) ?? index.byDispatch.get(id)
    return run ? (run.dispatch ?? run.run) : id
  }
  const self = (id) => typeof id === 'string' && (runOf(id) === job.dispatch || runOf(id) === job.run || id === job.dispatch || id === job.run)
  const authorFamily = (id) => (typeof id === 'string' && id ? reviewerFamily(id, index, catalog) : null)
  let rework = 0
  let findings = 0
  for (const record of job.records) {
    if (!trustedRecord(record) || self(record.by)) continue
    if (record.by && family && authorFamily(record.by) === family) continue
    if (record.kind === 'rework') rework += count(record.rounds)
    if (record.kind === 'findings' && !self(record.reviewer)) {
      const other = authorFamily(record.reviewer)
      if (family && other && other !== family) findings = Math.max(findings, count(record.count))
    }
  }
  return { rework, findings }
}

/** Scores exist only when outcome, review, verified CI or owner evidence supports them. */
export function rewardOf(job, index, _now, catalog = [], learning = {}) {
  if (!job.tagged) return null
  const { role, outcome, records } = job
  const ci = role === 'writer' && ['passed', 'failed'].includes(job.ci) ? job.ci : null
  const manualRetry = records.some((item) => item.kind === 'retried' && item.source !== 'auto' && trustedRecord(item))
  // Infrastructure, billing and a worker's own "failed" are not a measured failure of the model.
  const failed = !job.infrastructure && !job.selfReported && (FAILED.has(outcome) || (role !== 'writer' && manualRetry))
  const owner = records.filter((r) => trustedRecord(r) && r.via === 'cli' && (r.kind === 'approve' || r.kind === 'correct')).at(-1)
  const parts = []
  let reward = null
  let weight = 1
  if (failed) {
    reward = 0
    parts.push({ name: 'failedDispatch', value: 0, source: 'auto' })
  } else if (CHECK_ROLES.has(role)) {
    const card = latestCard(job)
    if (meaningfulCard(card) || job.extraMissed) {
      reward = scorecardReward(asScorecard(card, job.extraMissed ?? 0))
      parts.push({ name: 'scorecard', value: reward, source: 'review' })
    } else if (!card && Number.isFinite(job.legacyCard)) {
      // A perfect scalar could be a 0/0/0 card, so only a non-perfect legacy score is retained.
      reward = job.legacyCard
      weight = LEGACY_SCORECARD_WEIGHT
      parts.push({ name: 'legacyScorecard', value: reward, source: 'history' })
    }
  } else if (role) {
    const recorded = recordedPenalties(job, index, catalog)
    const findings = Math.max(job.confirmedFindings ?? 0, recorded.findings)
    // Rounds that fixed findings already charged are not charged again.
    const rework = Math.max(job.chargedRework ?? 0, recorded.rework)
    const rounds = Math.max(job.reworkRounds ?? 0, recorded.rework)
    if (ci || rounds || findings || job.reviewed) {
      reward = ci === 'failed' ? 0 : writerReward({ rework, findings })
      if (ci === 'passed' && !rounds && !findings && !job.reviewed) weight = learning.ciOnlyWeight ?? 0.3
      if (ci) parts.push({
        name: ci === 'failed' ? 'failedChecks' : 'passedChecks', value: ci === 'failed' ? 0 : 1, source: 'github'
      })
      if (job.reviewed) parts.push({ name: 'reviewed', value: findings, source: 'review' })
      if (rework) parts.push({ name: 'rework', value: -0.2 * rework, source: 'review' })
      if (findings) parts.push({ name: 'findings', value: -0.1 * findings, source: 'review' })
    }
    job.chargedFindings = findings
  }
  if (owner) {
    reward = owner.kind === 'approve' ? 1 : Math.min(reward ?? 0.3, 0.3)
    weight = 1
    parts.push({ name: owner.kind, value: reward, source: 'owner' })
  }
  if (reward === null) return null
  return { run: job.run, dispatch: job.dispatch, arm: job.arm, role, level: job.level ?? null, t: job.completed ?? job.t, reward, weight, parts }
}

function importedJobs(events) {
  const jobs = new Map()
  for (const event of events) {
    if (event.type !== 'import' || typeof event.key !== 'string') continue
    const [dispatch, kind] = event.key.split('|')
    const job = jobs.get(dispatch) ?? { dispatch, arms: new Set(), t: event.at ?? event.t, role: null, level: null, outcome: null }
    // A legacy split must never turn one dispatch into several scored arms.
    if (parseArmId(event.arm)) job.arms.add(event.arm)
    job.t = Math.min(job.t, event.at ?? event.t)
    job.role = job.role ?? event.role
    job.level = job.level ?? event.level
    if (event.agent && event.model) {
      job.agent = event.agent
      job.model = event.model
      job.effort = event.effort
      job.actualIdentity = true
    }
    if (kind === 'scorecard' && [event.found, event.falseAlarms, event.missed].every(Number.isFinite)) {
      job.card = { found: event.found, falseAlarms: event.falseAlarms, missed: event.missed }
    } else if (kind === 'scorecard' && Number.isFinite(event.reward) && event.reward >= 0 && event.reward < 1) {
      job.legacyCard = event.reward
    }
    if (kind === 'run') job.outcome = event.reward === 0 ? 'failure' : event.reward === 1 ? 'success' : null
    jobs.set(dispatch, job)
  }
  return jobs
}

/** A bare alias ran before a newer version was picked up, so it resolves among the configured models. */
function normalizeCatalogModel(agent, model, arms) {
  if (agent !== 'claude' || !['opus', 'sonnet', 'haiku'].includes(model) ||
    arms.some((arm) => arm.agent === agent && arm.model === model)) return model
  const matches = new Set(arms.filter((arm) => arm.agent === agent && arm.model.startsWith(`claude-${model}-`)).map((arm) => arm.model))
  return matches.size === 1 ? matches.values().next().value : model
}

function mergedJob(dispatch, live, old, source, config) {
  const previous = parseArmId(live?.arm ?? (!source?.database && !old?.actualIdentity && old?.arms.size === 1 ? [...old.arms][0] : null))
  const rawModel = source?.model || previous?.model || old?.model
  const agent = source?.agent || (previous?.model === rawModel ? previous?.agent : null) || old?.agent ||
    agentForModel(rawModel, config.history?.agents ?? {})
  const model = normalizeCatalogModel(agent, rawModel, config.configuredArms ?? config.arms ?? [])
  const effort = source?.effort || (previous?.agent === agent && previous?.model === rawModel ? previous?.effort : null) || old?.effort
  const arm = agent && model && effort ? armId({ agent, model, effort }) : null
  const completed = Number.isFinite(source?.completed) ? source.completed : live?.outcomeAt ?? null
  const t = Number.isFinite(source?.started) ? source.started : live?.t ?? completed ?? old?.t ?? source?.card?.at ?? null
  return {
    ...source, ...live, dispatch, agent, model, effort, arm, t, completed,
    run: live?.run ?? dispatch,
    route: live?.route ?? source?.route ?? null,
    role: source?.role ?? live?.role ?? old?.role ?? (live?.tagged ? 'writer' : null),
    level: source?.level ?? live?.level ?? (effort ? levelFromEffort(effort) : old?.level) ?? null,
    outcome: source?.outcome ?? live?.outcome ?? old?.outcome ?? null,
    card: source?.card ?? old?.card ?? null,
    legacyCard: old?.legacyCard,
    records: [...(live?.records ?? [])],
    imported: !live?.tagged,
    tagged: true
  }
}

/** A reused session is useful only with an exact identity and a unique time-compatible attempt. */
function dispatchForLive(live, dbRows) {
  const matches = dbRows.filter((row) => {
    if (live.task && row.task && live.task !== row.task) return false
    const exact = (live.task && live.task === row.task) || (live.terminal && live.terminal === row.terminal) ||
      (live.session && live.session === row.session)
    return exact && (Math.abs((live.taggedAt ?? live.t) - row.started) <= 5 * MINUTE ||
      Math.abs(live.outcomeAt - row.completed) <= MINUTE)
  })
  return matches.length === 1 ? matches[0].dispatch : null
}

/**
 * The job this one continues: the route's `reworkOf`, the registry's resume link, or an Orca
 * follow-up or retry in the same worktree.
 */
function predecessorOf(job, jobs, index, routes) {
  const requested = routes.get(job.route)?.reworkOf
  if (requested) {
    const original = index.byRoute.get(requested) ?? index.runs.get(requested)
    const previous = jobs.get(original?.dispatch ?? requested)
    if (previous && previous !== job) return { job: previous, explicit: true }
  }
  const resumed = jobs.get(job.resumeOf)
  if (resumed && resumed !== job) return { job: resumed, explicit: false }
  for (const id of [job.followUp, job.retry]) {
    const previous = jobs.get(id)
    if (previous && previous !== job && worktreeMatches(job, previous)) return { job: previous, explicit: false }
  }
  return null
}

/** Merge database, registry and runtime evidence into one job per dispatch before scoring it. */
export function observations(events, now, config = {}, evidence = {}) {
  // Older direct callers supply only the catalog.
  if (Array.isArray(config)) config = { arms: config }
  const catalog = knownArms(config)
  const index = buildRuns(events)
  const benchmarkDispatches = benchmarkDispatchIds(events)
  for (const id of evidence.excluded ?? []) benchmarkDispatches.add(id)
  const imported = importedJobs(events)
  const source = new Map((evidence.rows ?? []).map((row) => [row.dispatch, row]))
  const dbRows = [...source.values()].filter((row) => row.database || Number.isFinite(row.completed))
  const aliases = new Map()
  for (const live of index.runs.values()) {
    if (!live.tagged || live.dispatch) continue
    const dispatch = dispatchForLive(live, dbRows)
    if (dispatch) {
      aliases.set(live.run, dispatch)
      if (!index.byDispatch.has(dispatch)) index.byDispatch.set(dispatch, live)
    }
  }
  const ids = new Set([...index.byDispatch.keys(), ...imported.keys(), ...source.keys()])
  const jobs = new Map()
  for (const dispatch of ids) {
    if (benchmarkDispatches.has(dispatch)) continue
    const job = mergedJob(dispatch, index.byDispatch.get(dispatch), imported.get(dispatch), source.get(dispatch), config)
    // An undated registry row can enrich a linked dispatch, but cannot be placed in a period alone.
    if (!Number.isFinite(job.t)) continue
    jobs.set(dispatch, job)
  }
  for (const live of index.runs.values()) {
    if (live.tagged && !live.dispatch && !dbRows.length) jobs.set(live.run, mergedJob(live.run, live, null, null, config))
  }
  for (const job of jobs.values()) index.byDispatch.set(job.dispatch, job)
  for (const record of index.records) {
    const live = index.runs.get(record.target) ?? index.byRoute.get(record.target)
    const dispatch = live?.dispatch ?? aliases.get(live?.run) ?? record.target
    const job = jobs.get(dispatch)
    if (job && record.kind !== 'run' && !job.records.includes(record)) job.records.push(record)
  }

  const writersByTask = new Map()
  const writersByRepo = new Map()
  const byWorkspace = new Map()
  for (const job of jobs.values()) {
    if (!contributor(job)) continue
    for (const [groups, key] of [[writersByTask, job.task], [writersByRepo, reviewRepo(job)], [byWorkspace, job.workspace]]) {
      if (!key) continue
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(job)
    }
  }
  const routes = new Map(events.filter((event) => event.type === 'route').map((event) => [event.route, event]))
  const ordered = [...jobs.values()].sort((a, b) => (a.started ?? a.t) - (b.started ?? b.t))

  // 1. Continuations of contributors form one chain per piece of work, rooted at the first job.
  const chainRoot = (job) => {
    let root = job
    while (root.predecessor) root = root.predecessor
    root.chainKeys ??= new Set(root.workKeys ?? [])
    return root
  }
  // The new deliveries started by resuming each job's session, in start order.
  const startedFrom = new Map()
  for (const job of ordered) {
    if (!contributor(job)) continue
    const link = predecessorOf(job, jobs, index, routes)
    if (!link || !contributor(link.job) || job.reworkExcluded || job.infrastructure) continue
    // A continuation that names another delivery (pull request, slice, step, phase) than its
    // chain is new work. The first round that names one binds a chain whose root named none.
    const keys = job.workKeys ?? []
    let previous = link.job
    let root = chainRoot(previous)
    if (otherDelivery(keys, root.chainKeys)) {
      // A later round of that new delivery, resumed from the same session, continues it.
      const others = startedFrom.get(link.job.dispatch) ?? []
      startedFrom.set(link.job.dispatch, [...others, job])
      previous = others.filter((other) => (other.workKeys ?? []).some((key) => keys.includes(key))).at(-1)
      if (!previous) continue
      root = chainRoot(previous)
      if (otherDelivery(keys, root.chainKeys)) continue
    }
    for (const key of keys) root.chainKeys.add(key)
    job.predecessor = previous
    job.explicitRework = link.explicit
  }
  const rootOf = (job) => job.reworkRoot ? jobs.get(job.reworkRoot) ?? job : job

  // 2. Reviews, in the order they started, each linked to the work it checked.
  const reviewsByWriter = new Map()
  for (const job of ordered) {
    if (!CHECK_ROLES.has(job.role)) continue
    // A continuation round is decided before any review that started after it, so a re-review
    // sees every round that came before it. Its decision reads only reviews that finished before
    // the round started, which are already linked.
    for (const next of ordered) {
      if (next.predecessor && !next.reworkDecided && (next.started ?? next.t) <= (job.started ?? job.t)) decideRound(next)
    }
    const link = reviewTarget(job, jobs, index, routes, writersByTask, writersByRepo, byWorkspace, config)
    if (!link) continue
    const { target } = link
    job.reviewOf = target.dispatch
    job.linkedBy = link.how
    if (!reviewsByWriter.has(target.dispatch)) reviewsByWriter.set(target.dispatch, [])
    reviewsByWriter.get(target.dispatch).push(job)
  }
  for (const job of ordered) if (job.predecessor && !job.reworkDecided) decideRound(job)

  function chainFindingsBefore(root, at) {
    for (const member of [root, ...(root.rounds ?? [])]) {
      for (const review of reviewsByWriter.get(member.dispatch) ?? []) {
        const done = review.completed ?? review.t
        if (done <= at && review.outcome !== 'failure' && count(latestCard(review)?.found) > 0 && independent(review, member, catalog)) return true
      }
    }
    return false
  }

  /** A continuation is a rework round when it corrects the work, retries a failure or follows findings. */
  function decideRound(job) {
    job.reworkDecided = true
    const previous = job.predecessor
    const root = rootOf(previous)
    const started = job.started ?? job.t
    const afterFindings = chainFindingsBefore(root, started)
    const failedBefore = previous.outcome === 'failure' && !previous.infrastructure
    if (!(job.explicitRework || job.rework || afterFindings || failedBefore)) return
    job.reworkRoot = root.dispatch
    root.rounds = [...(root.rounds ?? []), job]
    root.reworkRounds = (root.reworkRounds ?? 0) + 1
    // The findings already cost the writer: the round that fixes them is not charged again.
    if (!afterFindings) root.chargedRework = (root.chargedRework ?? 0) + 1
  }

  // 3. Independent confirmed findings, the clean-review credit, and findings a review missed.
  for (const [dispatch, reviews] of reviewsByWriter) {
    const writer = jobs.get(dispatch)
    reviews.sort((a, b) => (a.completed ?? a.t) - (b.completed ?? b.t))
    for (const review of reviews) {
      const card = latestCard(review)
      if (review.outcome === 'failure' || !independent(review, writer, catalog)) continue
      if (count(card?.found) > 0) {
        writer.reviewed = true
        // The registry has totals, not finding IDs. Max avoids charging overlapping reports twice.
        writer.confirmedFindings = Math.max(writer.confirmedFindings ?? 0, count(card.found))
      } else if (card && review.outcome === 'success' && reviewedFinalState(review, writer, byWorkspace)) {
        // A confirmed card with no true finding on the writer's last state. No wording is read.
        writer.reviewed = true
        writer.cleanReviews = (writer.cleanReviews ?? 0) + 1
      }
    }
    // Findings a later review confirms on the same work, beyond what an earlier one found, were
    // missed by the earlier one. Overlap is unknown, so only the excess counts.
    for (const [i, review] of reviews.entries()) {
      const card = latestCard(review)
      if (!card || review.outcome === 'failure') continue
      const done = review.completed ?? review.t
      for (const later of reviews.slice(i + 1)) {
        if (later.dispatch === review.dispatch || later.outcome === 'failure' || (later.started ?? later.t) < done) continue
        if (!sameState(review, later, writer, byWorkspace, jobs)) continue
        const extra = count(latestCard(later)?.found) - count(card.found)
        if (extra > 0) review.extraMissed = Math.max(review.extraMissed ?? 0, extra)
      }
    }
  }

  const out = []
  for (const job of jobs.values()) {
    const score = rewardOf(job, index, now, catalog, config.learning)
    job.objective = score?.reward ?? null
    job.objectiveWeight = score?.weight ?? null
    const card = latestCard(job)
    const rated = asScorecard(card, job.extraMissed ?? 0)
    job.scorecard = CHECK_ROLES.has(job.role) && meaningfulCard(rated) && job.outcome !== 'failure'
    job.scorecardQuality = job.scorecard ? scorecardReward(rated) : null
    if (!score || !job.role || !job.agent || !job.model) continue
    const atArm = job.arm && (catalog.length === 0 || catalog.some((arm) => arm.id === job.arm) || successorOf(config, job.arm))
    out.push({
      arm: atArm ? job.arm : null, model: `${job.agent}/${job.model}`, role: job.role, level: job.level,
      r: score.reward, t: score.t, w: score.weight, imported: job.imported, objective: true
    })
  }
  return { observations: out, index, jobs, benchmarkDispatches }
}

/**
 * The review saw the writer's last state: it started after the writer finished, and no other
 * contributor finished in that worktree in between. Without a worktree, only an explicit link counts.
 */
function reviewedFinalState(review, writer, byWorkspace) {
  const started = review.started ?? review.t
  const finished = writer.completed ?? writer.t
  if (!Number.isFinite(started) || !Number.isFinite(finished) || started < finished) return false
  if (!writer.workspace) return ['route', 'named', 'registry'].includes(review.linkedBy)
  return !(byWorkspace.get(writer.workspace) ?? []).some((other) => other !== writer &&
    Number.isFinite(other.completed) && other.completed > finished && other.completed <= started)
}
