// Orca owns dispatch identity. Read its database without changing tasks or worker state.
import { orcaDbPath, sqliteRun } from './history.mjs'
import { readPromptLabels } from './launch.mjs'
import { BENCHMARK_PROMPT_MARKER, isBenchmarkTitle, routeIdIn } from './link.mjs'

export async function readDispatchParents(config, since, { home, run = sqliteRun, sessionIds } = {}) {
  const db = orcaDbPath(config.history, home)
  if (!db) return []
  try {
    const cutoff = new Date(since).toISOString()
    const raw = await run(db, `select d.id as dispatch, d.assignee_orca_session_id as session,
      coalesce(d.creator_orca_session_id, f.source) as parentChat,
      d.dispatched_at as started, substr(t.spec, 1, 10000) as spec, t.task_title as title,
      json_extract(w.start_options, '$.launch.effective.agent') as agent,
      coalesce(json_extract(w.start_options, '$.launch.effective.model'), f.model) as model,
      json_extract(w.start_options, '$.launch.effective.effort') as effort
      from dispatch_contexts d join tasks t on t.id=d.task_id
      left join worker_dock_facts f on f.dispatch_id=d.id
      left join worker_dispatches w on w.dispatch_id=d.id
      where julianday(d.dispatched_at) >= julianday('${cutoff}')`)
    const ids = sessionIds ?? await import('./session-arm.mjs').then(({ sessionIdentityIndex }) => sessionIdentityIndex()).catch(() => new Map())
    const aliases = new Map()
    for (const [providerId, sessionId] of ids) {
      if (!sessionId || providerId === sessionId) continue
      const list = aliases.get(sessionId) ?? []
      list.push(providerId)
      aliases.set(sessionId, list)
    }
    return JSON.parse(raw || '[]').map(({ started, spec, title, ...row }) => {
      const labels = readPromptLabels(spec)
      return {
        ...row,
        sessionAliases: aliases.get(row.session) ?? [],
        started: Date.parse(started.includes('T') ? started : started.replace(' ', 'T') + 'Z'),
        role: labels.labelSource === 'spec' ? labels.role : null,
        route: routeIdIn(spec),
        benchmark: isBenchmarkTitle(title) || Boolean(spec?.includes(BENCHMARK_PROMPT_MARKER))
      }
    })
  } catch {
    return []
  }
}
