// Ties a `route` decision to the worker that was really started, so the worker's outcome scores
// the arm that ran. Pure functions over the event log; the worker and the tests share them.
//
// A route event is "open" until a `link` event names it. A worker is matched to an open route:
//   1. by the route id, when the task text carries it (`route_…`);
//   2. else by parent chat and role: newest exact-arm match, then newest eligible route.
// Anything else is left unlinked, and its reservation simply runs out.
import { armId, EFFORTS, parseArmId, poolOf } from './arms.mjs'
import { knownArms } from './model-versions.mjs'
import { isId, MINUTE } from './util.mjs'

export const BENCHMARK_PROMPT_MARKER = 'Arkrouter benchmark task (isolated scoring).'
export const BENCHMARK_TITLE = 'Arkrouter benchmark'

export function isBenchmarkTitle(title) {
  return typeof title === 'string' && (title === BENCHMARK_TITLE || title.startsWith(`${BENCHMARK_TITLE} `))
}

export function isBenchmarkWorkspace(workspace) {
  return typeof workspace === 'string' && /(?:^|::|[/\\])arkrouter-bench[.-][A-Za-z0-9]{6}$/.test(workspace)
}

export function benchmarkDispatchIds(events) {
  return new Set(events.filter((event) => event.type === 'benchmark' && event.dispatch).map((event) => event.dispatch))
}


/** A route id written in a task's text, or null. */
export function routeIdIn(text) {
  const match = /\broute_[0-9a-f]{12}\b/.exec(typeof text === 'string' ? text.slice(0, 64 * 1024) : '')
  return match ? match[0] : null
}

/** The `start` event of a route or a dispatch id: what `arkrouter start` launched. */
export function startOf(events, id) {
  return events.findLast((event) => event.type === 'start' && id && (event.route === id || event.dispatch === id)) ?? null
}

/** Route events (real, not dry-run) that no link names yet and that are still inside the window. */
export function openRoutes(events, windowMinutes, now) {
  const linked = new Set()
  const benchmarks = benchmarkDispatchIds(events)
  const routes = new Map()
  for (const event of events) {
    if (event.type === 'link' && event.route && !benchmarks.has(event.dispatch)) linked.add(event.route)
    else if (event.type === 'route' && event.route && event.arm && event.t <= now && now - event.t <= windowMinutes * MINUTE) routes.set(event.route, event)
  }
  return [...routes.values()].filter((event) => !linked.has(event.route)).sort((a, b) => a.t - b.t)
}

/** The open route for a started worker: `{ route, same }`, or null when nothing fits. */
export function matchRoute(open, { arm, parentChat, role, routeId }, available = () => true) {
  const eligible = (event) => (!role || event.role === role) && available(event)
  const forParent = (event) => sameChat(event.chat, parentChat) && eligible(event)
  const route = routeId
    ? open.find((event) => event.route === routeId && eligible(event) && (!parentChat || sameChat(event.chat, parentChat)))
    : (arm && open.findLast((event) => event.arm === arm && forParent(event))) || open.findLast(forParent)
  return route ? { route, same: arm ? route.arm === arm : undefined } : null
}

function bareSession(id) {
  return typeof id === 'string' ? id.replace(/^orca_session_id:/, '') : null
}

function sameChat(a, b) {
  return Boolean(a && b && bareSession(a) === bareSession(b))
}

/**
 * The `link` event for a matched route. `arm` is the arm that ran: the launch's own arm when it
 * had one. Unknown launched arms remain unknown.
 */
export function linkEvent({ match, run, dispatch, arm, poolOfArm, now }) {
  const proposed = match.route
  const same = arm ? arm === proposed.arm : undefined
  return {
    type: 'link',
    t: now,
    route: proposed.route,
    run,
    dispatch: dispatch ?? undefined,
    arm,
    proposed: proposed.arm,
    pool: same ? proposed.pool : poolOfArm ?? undefined,
    reserved: proposed.reserved,
    role: proposed.role,
    level: proposed.level,
    same
  }
}

/**
 * Open reservations: every route in the window. A route whose worker used another arm gives its
 * reservation up on the proposed pool and takes it on the pool that arm really draws from. A start
 * that Orca refused or that failed holds nothing.
 */
export function activeReservations(events, windowMinutes, now) {
  const links = new Map()
  const benchmarks = benchmarkDispatchIds(events)
  for (const event of events) if (event.type === 'link' && event.route && !benchmarks.has(event.dispatch)) links.set(event.route, event)
  const starts = new Map(events.filter((event) => event.type === 'start' && event.route).map((event) => [event.route, event]))
  const out = []
  for (const event of events) {
    if (event.type !== 'route' || !event.pool || now - event.t >= windowMinutes * MINUTE) continue
    const start = starts.get(event.route)
    if (start?.status === 'refused' || start?.status === 'failed') continue
    const link = links.get(event.route) ?? (start?.override ? { same: false, pool: start.pool } : undefined)
    if (link && link.same === false) {
      if (link.pool) out.push({ pool: link.pool, reserved: event.reserved, t: event.t, level: event.level, route: event.route })
      continue
    }
    out.push({ pool: event.pool, reserved: event.reserved, t: event.t, level: event.level, route: event.route })
  }
  return out
}

/**
 * Runs launched or tagged in the last `maxAgeMs`, by terminal, with the latest run per terminal.
 * The worker uses it after a restart, so a worker still running when Arkrouter reloads is still
 * scored when it finishes.
 */
export function openRunsByTerminal(events, now, maxAgeMs) {
  const runs = new Map()
  for (const event of events) {
    if (!event.run || now - event.t > maxAgeMs) continue
    if (event.type === 'launch' || event.type === 'tag') {
      const entry = runs.get(event.run) ?? { run: event.run, terminal: null, agent: null, arm: null, tagged: false, dispatch: null, t: event.t }
      if (event.terminal) entry.terminal = event.terminal
      if (event.type === 'launch') {
        entry.agent = event.agent ?? entry.agent
        entry.arm = event.arm ?? entry.arm
        entry.t = event.t
      } else {
        entry.tagged = true
        entry.taggedAt = event.t
        entry.dispatch = event.dispatch ?? entry.dispatch
      }
      runs.set(event.run, entry)
    } else if (event.type === 'alias') {
      const entry = runs.get(event.run)
      if (entry && event.terminal) entry.terminal = event.terminal
    } else if (event.type === 'outcome') {
      const entry = runs.get(event.run)
      if (entry) entry.lastOutcome = event.outcome
    } else if (event.type === 'link') {
      const entry = runs.get(event.run)
      if (entry && event.arm) entry.arm = event.arm
    }
  }
  const byTerminal = new Map()
  for (const entry of [...runs.values()].sort((a, b) => a.t - b.t)) if (entry.terminal) byTerminal.set(entry.terminal, entry)
  return byTerminal
}

/** Derive links in launch order. Existing links claim both sides before any inference. */
export function launchLinks(events, dispatches, config, since = 0) {
  const launches = new Map()
  const routesById = new Map()
  const linkedRoutes = new Set()
  const details = new Map()
  const linkedRuns = new Set()
  const linkedDispatches = new Set()
  const started = new Map()
  const benchmarks = benchmarkDispatchIds(events)
  const windowMs = config.quota.linkMinutes * MINUTE
  for (const event of events) {
    if (event.type === 'route' && event.route && event.arm && event.t >= since - windowMs) routesById.set(event.route, event)
    if (event.type === 'launch' && event.run) launches.set(event.run, event)
    if (event.type === 'start' && event.route && event.dispatch) started.set(event.dispatch, event.route)
    if (event.type === 'alias' || event.type === 'tag') {
      details.set(event.run, { ...details.get(event.run), ...event })
    }
    if (event.type === 'link') {
      if (event.route && !benchmarks.has(event.dispatch)) linkedRoutes.add(event.route)
      linkedRuns.add(event.run)
      if (event.dispatch) linkedDispatches.add(event.dispatch)
    }
  }
  const byDispatch = new Map(dispatches.map((row) => [row.dispatch, row]))
  const bySession = new Map()
  for (const row of dispatches) {
    const sessions = new Set([row.session, ...(row.sessionAliases ?? [])].map(bareSession))
    sessions.delete(null)
    for (const session of sessions) {
      const list = bySession.get(session) ?? []
      list.push(row)
      bySession.set(session, list)
    }
  }
  const routesByChat = new Map()
  for (const route of [...routesById.values()].sort((a, b) => a.t - b.t)) {
    const chat = bareSession(route.chat)
    if (!chat) continue
    const routes = routesByChat.get(chat) ?? []
    routes.push(route)
    routesByChat.set(chat, routes)
  }
  const links = []
  for (const launch of [...launches.values()].sort((a, b) => a.t - b.t)) {
    if (launch.t < since || linkedRuns.has(launch.run)) continue
    const detail = details.get(launch.run)
    const explicitDispatch = detail?.dispatch ?? launch.dispatch
    const candidates = (bySession.get(bareSession(detail?.session ?? launch.session)) ?? [])
      .filter((row) => Math.abs(row.started - launch.t) <= windowMs)
      .sort((a, b) => Math.abs(a.started - launch.t) - Math.abs(b.started - launch.t))
    const [first, second] = candidates
    const nearest = first && (!second || Math.abs(first.started - launch.t) < Math.abs(second.started - launch.t)) ? first : null
    const row = explicitDispatch ? byDispatch.get(explicitDispatch) : nearest
    const dispatch = explicitDispatch ?? row?.dispatch
    if (row?.benchmark || benchmarks.has(dispatch) || linkedDispatches.has(dispatch)) continue
    const parentChat = row?.parentChat
    const routeId = detail?.route ?? row?.route ?? started.get(dispatch)
    if (!parentChat && !routeId) continue
    const role = detail?.labelSource === 'spec' ? detail.role : row?.role
    const observed = { agent: launch.agent ?? row?.agent, model: launch.model ?? row?.model, effort: launch.effort ?? row?.effort }
    const arm = launch.arm ?? (isId(observed.agent) && isId(observed.model) && EFFORTS.includes(observed.effort) ? armId(observed) : undefined)
    const named = routesById.get(routeId)
    const candidatesForRoute = routeId ? (named ? [named] : []) : routesByChat.get(bareSession(parentChat)) ?? []
    const available = (event) => !linkedRoutes.has(event.route) && event.t <= launch.t && launch.t - event.t <= windowMs
    const match = matchRoute(candidatesForRoute, { arm, parentChat, role, routeId }, available)
    if (!match) continue
    const poolOfArm = arm ? knownArms(config).find((candidate) => candidate.id === arm)?.pool ?? poolOf(parseArmId(arm) ?? {}) : undefined
    links.push(linkEvent({ match, run: launch.run, dispatch, arm, poolOfArm, now: launch.t }))
    linkedRoutes.add(match.route.route)
    if (dispatch) linkedDispatches.add(dispatch)
  }
  return links
}
