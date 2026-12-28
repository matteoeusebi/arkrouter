// Read Orca's dispatch and worker reports without storing their text or touching the database.
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { CHECK_ROLES, levelFromEffort, normalizeEffort, normalizeRole } from './arms.mjs'
import { readGithubCi } from './github-ci.mjs'
import { historyScorecard, orcaDbPath, parseHistory, sqliteRun } from './history.mjs'
import { readPromptLabels } from './launch.mjs'
import { isBenchmarkTitle, routeIdIn } from './link.mjs'
import { isId } from './util.mjs'

const dt = (value) => typeof value === 'string' ? Date.parse(/Z$|[+-]\d\d:\d\d$/.test(value) ? value : value.replace(' ', 'T') + 'Z') : NaN
const str = (value) => typeof value === 'string' ? value : ''
const hashes = (text, pattern) => [...new Set([...text.matchAll(pattern)].map((hit) => hit[1].toLowerCase()))]
const rangeHeads = (text) => hashes(text, /\b[\da-f]{7,40}\.{2,3}([\da-f]{7,40})\b/gi)
const reportHeads = (text) => [...new Set([
  ...hashes(text, /\b(?:commit(?:ted)?(?: (?:as|in|is))?|head(?: (?:at|is|sha))?|committato(?: in)?|against commit)\s*[:=]?\s*`?([\da-f]{7,40})\b/gi),
  ...hashes(text, /\b(?:committed|committato|corretto|fixed)(?:[ \t,]+(?![\da-f]{7,40}\b)[\p{L}.-]+){0,13}[ \t]+(?:in|as|at)[ \t]+`?([\da-f]{7,40})\b/giu)
])]
const reviewHeads = (text) => hashes(text, /\b(?:review\w*|verif\w*|revis\w*|ricontroll\w*)[^\n]{0,80}?\b(?:at|in|su|al|head|commit)\s*[:=]?\s*`?([\da-f]{7,40})\b/gi)
const workRefs = (text) => hashes(text, /\b(?:review(?:ed)? (?:findings? on|of)|findings? (?:on|against)|rilievi (?:su|del commit)|regressions? in|fix(?:es)? (?:for|on))\s*(?:commit\s+)?`?([\da-f]{7,40})\b/gi)
const dispatchRefs = (text) => [...new Set([...text.matchAll(
  /(?:^|[\n;])\s*(?:review(?:ed)?[- ]of|writer dispatch|dispatch (?:del writer|dell'autore)|lavoro verificato)\s*[:=]\s*`?(ctx_[a-z0-9]+)\b/gim
)].map((hit) => hit[1].toLowerCase()))]

function dependencyIds(value) {
  try {
    const list = JSON.parse(value ?? '[]')
    return Array.isArray(list) ? list.filter(isId) : []
  } catch {
    return []
  }
}

export function infrastructureFailure(value) {
  const reason = str(value).trim()
  return /^(?:stopped|cancelled|abandoned)$/i.test(reason) || /\b(?:rate[-_ ]?limit\w*|usage[-_ ]limit|quota[-_ ](?:exceeded|exhausted|limit)|(?:HTTP\s+)?429|(?:orca|transport|startup|connection|runtime|network|provider)[-_ ](?:timeout|disconnect\w*|unavailable|dropped|reset|failure)|ECONNRESET|ETIMEDOUT|socket hang up|stable_pane_required|(?:startup|network|connection|runtime|provider) timed out|invalid path[^\n]{0,150}no such file|model (?:is )?overloaded)\b/i.test(reason) ||
    // Billing, Orca's own recovery and startup gates, and a locked screen are not the model's work.
    /\b(?:credit balance (?:is )?too low|insufficient (?:credits?|balance|funds|quota)|billing (?:hard )?limit|purchase credits|no longer live after orchestration recovery|agent startup blocked|open somewhere Orca cannot reach|screen_locked)\b/i.test(reason)
}

// Orca keeps the stage at which a start failed. At these the agent had not accepted the task yet:
// `input_accepted` comes next. A stage not named here stays scored.
const BEFORE_ACCEPTANCE = new Set(['accepted', 'worktree_create', 'worktree_created', 'setup_start', 'setup_wait',
  'terminal_create', 'agent_readiness', 'dispatch_input', 'remote_attach'])

/** The start failed before the agent accepted the task, so no model did any work. */
export function failedBeforeAcceptance(state, stage) {
  return state === 'failed' && BEFORE_ACCEPTANCE.has(stage)
}

/** The worker itself closed the dispatch as failed: its own account, not a measured result. */
export function selfReportedFailure(value) {
  return /"provenance"\s*:\s*"worker_report"/.test(str(value))
}

function workTitle(title) {
  return title.trim().replace(/^(?:PR\s*#?\d+|phase \d+|fase \d+|S\d+)(?:\s+[\p{L}\d]+){0,2}\s*[:–-]\s*/iu, '')
}

function inferredRole(title, card) {
  const subject = workTitle(title)
  if (/^(?:fix|implement|implementa|correggi|correzioni|refactor|write|scrivi|review fixes)\b/i.test(subject)) return 'writer'
  if (/^(?:verifica(?:tore)?|verify|verifier|verification)\b/i.test(subject)) return 'verifier'
  if (card || /^(?:(?:\w+ )?(?:review|reviewer|re-review|revisione|revisore|rilettura|ricontrollo))\b/i.test(subject) &&
    !/\b(?:before|prima di|prima della) (?:the )?review\b/i.test(subject)) return 'reviewer'
  return null
}

// The coordinator's title, not the worker's report: a merge, a rebase or a new slice is not rework.
function unrelatedHandoff(title) {
  return /^(?:merge\w*|rebase\w*|allinea\w*|integra\w*|squash[- ]merge\w*|unisci\w*|new (?:PR|task|slice)|nuov[oa] (?:PR|task|fetta))\b/i.test(workTitle(title)) ||
    /\b(?:follow[- ]up(?: PR|: new PR)|separate PR|new PR|nuov[oa] PR|nuova fetta|squash-merge|merge into main|unita? in main)\b/i.test(title) ||
    /\b(?:rebase|merge|ribasa|unisci)\w*\s+(?:onto|on|into|in|su|sopra)\s+(?:main|master|origin\b)/i.test(title)
}

// A pull request named as the work's own, not as context ("after PR 19", "Seguito della PR 28").
const OWN_PR = /(?<!\b(?:dopo|after|seguito|following|nelle|nella|della|sulla|of|from|on|since|follow[- ]?up)\s(?:(?:la|the|di|del)\s)?)\bPR\s*#?(\d+)\b/gi

/**
 * What delivery a title names, from the coordinator's title only: its pull request, slice
 * (S06), step or delivery (1a), and phase. A resumed session that moves to another delivery is
 * new work, not a round of the first one.
 */
export function workKeys(title) {
  const text = str(title)
  return [...new Set([
    ...[...text.matchAll(OWN_PR)].map((hit) => `pr:${Number(hit[1])}`),
    ...[...text.matchAll(/\bS(\d{1,3})\b/g)].map((hit) => `slice:${Number(hit[1])}`),
    ...[...text.matchAll(/\b(?:step|passo|delivery|consegna|tappa)\s+(\d+[a-z]?)\b/gi)].map((hit) => `step:${hit[1].toLowerCase()}`),
    ...[...text.matchAll(/\b(?:phase|fase)\s+(\d+)\b/gi)].map((hit) => `phase:${Number(hit[1])}`)
  ])]
}

function correction(title) {
  const subject = workTitle(title)
  if (unrelatedHandoff(title)) return false
  return /^(?:(?:one|two|three|\d+) )?regressions? in `?[\da-f]{7,40}\b/i.test(subject) ||
    /\b(?:rework|review fixes|fix(?:es)? (?:round|\d+ (?:review )?findings?|(?:the |one |all )?(?:review )?findings?)|fixes after (?:the )?review|changes after (?:the )?review|correzion\w*|corregg\w*|riparazion\w*|modifiche dopo|address (?:the )?(?:findings|rilievi)|(?:fix|correction) round|round \d+ of \d+|giro \d+(?: di \d+)?|(?:primo|secondo|terzo|quarto|quinto|sesto|ultimo) giro)\b/i.test(subject)
}

function registryRows(text) {
  const rows = new Map()
  for (const row of parseHistory(text).rows) {
    const dispatch = row.dispatch ?? row.id
    if (isId(dispatch) && !dispatch.includes('|')) rows.set(dispatch, row)
  }
  return rows
}

export function evidenceFromRows(rows, history, sessions) {
  const result = []
  const excluded = new Set()
  for (const row of history.values()) {
    if (isBenchmarkTitle(row.title ?? row.titolo)) excluded.add(row.dispatch ?? row.id)
  }
  for (const row of rows) {
    if (isBenchmarkTitle(row.title) || /^Arkrouter benchmark task \(isolated scoring\)\./m.test(str(row.spec))) excluded.add(row.dispatch)
  }
  const database = new Set(rows.map((row) => row.dispatch))
  for (const row of [...rows, ...[...history.keys()].filter((id) => !database.has(id)).map((dispatch) => ({ dispatch }))]) {
    const { dispatch } = row
    if (!isId(dispatch) || excluded.has(dispatch)) continue
    const registry = history.get(dispatch) ?? {}
    const spec = str(row.spec)
    const body = str(row.body) || str(registry.esito)
    const labels = readPromptLabels(spec)
    const card = historyScorecard(registry)
    const title = str(row.title ?? registry.titolo ?? registry.title)
    const role = (labels.labelSource === 'spec' ? labels.role : null) ??
      normalizeRole(registry.role ?? registry.ruolo) ?? inferredRole(title, card)
    const session = sessions.get(row.session)
    const effort = normalizeEffort(row.effort) ?? labels.effort ??
      normalizeEffort(session?.effort) ?? normalizeEffort(registry.effort ?? registry.sforzo)
    const model = row.model || session?.model || registry.model || registry.modello || null
    const status = row.status ?? registry.status ?? registry.stato
    const outcome = status === 'completed' || status === 'success' ? 'success' :
      ['failed', 'failure', 'circuit_broken'].includes(status) ? 'failure' : null
    const resumeOf = registry.ripresa_di ?? registry.resumeOf ?? registry.resume_of
    result.push({
      dispatch, route: routeIdIn(spec), task: row.task, parentTask: row.parentTask, creator: row.creator, retry: row.retry,
      followUp: row.followUp, dependencies: dependencyIds(row.deps), session: row.session, terminal: row.terminal, workspace: row.workspace, role, agent: row.agent || session?.agent || null,
      model, effort, level: (labels.effort || /(?:^|\s)(?:Level|Livello):/im.test(spec)) ? labels.level : levelFromEffort(effort),
      started: dt(row.started ?? row.created), completed: dt(row.completed ?? row.created), outcome, card, database: database.has(dispatch),
      resumeOf: isId(resumeOf) && resumeOf !== dispatch ? resumeOf : null,
      refs: dispatchRefs(spec),
      heads: CHECK_ROLES.has(role)
        ? [...new Set([...rangeHeads(spec), ...reportHeads(spec), ...reviewHeads(spec), ...rangeHeads(body), ...reportHeads(body), ...reviewHeads(body), ...reviewHeads(title)])]
        : [...new Set([...rangeHeads(body), ...reportHeads(body)])],
      rework: correction(title), reworkExcluded: unrelatedHandoff(title),
      correctionHeads: workRefs(title + '\n' + spec),
      pullRequest: /^PR\s*#?(\d+)\b/i.exec(title)?.[1], workKeys: workKeys(title),
      infrastructure: failedBeforeAcceptance(row.workerState, row.workerStage) ||
        [row.termination, row.failure, row.launchError, row.settlementReason].some(infrastructureFailure),
      selfReported: outcome === 'failure' && selfReportedFailure(row.failure)
    })
  }
  inheritRoles(result)
  return { rows: result, excluded }
}

/** Dispatches still open: only what the quota gate needs to expect their use. */
function runningJobs(rows, sessions) {
  return rows.flatMap((row) => {
    const started = dt(row.started ?? row.created)
    if (!isId(row.dispatch) || !Number.isFinite(started) || isBenchmarkTitle(row.title)) return []
    const spec = str(row.spec)
    const labels = readPromptLabels(spec)
    const session = sessions.get(row.session)
    const effort = normalizeEffort(row.effort) ?? labels.effort ?? normalizeEffort(session?.effort)
    return [{
      dispatch: row.dispatch, route: routeIdIn(spec), agent: row.agent || session?.agent || null, model: row.model || session?.model || null,
      level: (labels.effort || /(?:^|\s)(?:Level|Livello):/im.test(spec)) ? labels.level : levelFromEffort(effort), started
    }]
  })
}

/**
 * A continuation (registry resume link, Orca follow-up or retry) without a role of its own takes
 * the role of the job it continues: "Seconde correzioni" after a writer is writer work.
 */
function inheritRoles(rows) {
  const byDispatch = new Map(rows.map((row) => [row.dispatch, row]))
  const ordered = [...rows].sort((a, b) => (a.started || 0) - (b.started || 0))
  for (const row of ordered) {
    if (row.role) continue
    const previous = [row.resumeOf, row.followUp, row.retry].map((id) => byDispatch.get(id)).find((item) => item?.role)
    if (previous) {
      row.role = previous.role
      row.roleInherited = true
    }
  }
}

/** For both tries together. A lock costs about 2 seconds; the query takes 0.1, or a few on a busy computer. */
const READ_MS = 10_000

/** The rows of one query, tried twice. Null when a database that exists could not be read. */
async function readRows(run, db, sql) {
  const end = Date.now() + READ_MS
  for (let i = 0; i < 2 && Date.now() < end; i++) {
    try { return JSON.parse((await run(db, sql, end - Date.now())) || '[]') } catch { /* Locked, slow or cut short. */ }
  }
  return (await stat(db).catch(() => null)) ? null : []
}

/** `unread` is set when Orca's database could not be read, so finished and running jobs are missing. */
export async function readJobEvidence(config, since, {
  run = sqliteRun, home, sessions, readCi = readGithubCi, ciBudgetMs, ciCacheFile, ciCacheOnly, reflog
} = {}) {
  const db = orcaDbPath(config.history, home)
  const cutoff = new Date(since).toISOString()
  const sql = `select d.id as dispatch, d.task_id as task, t.parent_id as parentTask,
    d.status, d.created_at as created, d.dispatched_at as started, d.completed_at as completed, d.assignee_orca_session_id as session,
    d.creator_dispatch_id as creator, d.termination_reason as termination, substr(d.last_failure, 1, 1200) as failure, d.retry_of_dispatch_id as retry, d.follow_up_of_dispatch_id as followUp,
    t.task_title as title, t.deps, coalesce(w.agent_terminal_handle, d.assignee_handle) as terminal,
    w.state as workerState, w.stage as workerStage, substr(w.last_error, 1, 1200) as launchError, substr(f.reason, 1, 1200) as settlementReason, substr(t.spec, 1, 10000) as spec,
    case when julianday(coalesce(d.completed_at,d.created_at)) >= julianday('${cutoff}')
      then m.body end as body,
    coalesce(w.worktree_id, json_extract(w.start_options, '$.resolvedWorktreeId')) as workspace,
    coalesce(json_extract(w.start_options, '$.launch.effective.agent'), json_extract(w.start_options, '$.agent')) as agent,
    coalesce(json_extract(w.start_options, '$.launch.effective.model'), f.model) as model,
    json_extract(w.start_options, '$.launch.effective.effort') as effort
    from dispatch_contexts d left join tasks t on t.id=d.task_id
    left join worker_dispatches w on w.dispatch_id=d.id left join worker_dock_facts f on f.dispatch_id=d.id
    left join messages m on m.id=f.report_id
    where d.status in ('completed','failed','circuit_broken')
      or (d.status='dispatched' and julianday(d.dispatched_at) >= julianday('now','-1 day'))`
  const [read, text] = await Promise.all([
    db ? readRows(run, db, sql) : [],
    config.history.path ? readFile(config.history.path, 'utf8').catch(() => '') : ''
  ])
  let rows = read ?? []
  const sessionArms = sessions ?? (rows.length
    ? await import('./session-arm.mjs').then(({ sessionArmIndex }) => sessionArmIndex()).catch(() => new Map())
    : new Map())
  const running = runningJobs(rows.filter((row) => row.status === 'dispatched'), sessionArms)
  rows = rows.filter((row) => row.status !== 'dispatched')
  const evidence = { ...evidenceFromRows(rows, registryRows(text), sessionArms), running, ...(read ? {} : { unread: true }) }
  await markDeliveredFailures(evidence.rows, reflog ? { reflog } : {})
  const ci = await readCi(evidence.rows.filter((job) => job.completed >= since), rows, {
    budgetMs: ciBudgetMs, cacheFile: ciCacheFile, cacheOnly: config.automatic || ciCacheOnly
  })
  for (const job of evidence.rows) {
    const result = ci.get(job.dispatch)
    if (result) job.ci = result
  }
  return evidence
}

function worktreeDirectory(workspace) {
  const at = typeof workspace === 'string' ? workspace.indexOf('::') : -1
  const directory = at >= 0 ? workspace.slice(at + 2) : ''
  return path.isAbsolute(directory) ? directory : null
}

/** The worktree's HEAD journal: `{ time, subject }`, newest first; empty when it is gone. */
async function worktreeReflog(directory) {
  if (!(await stat(path.join(directory, '.git')).catch(() => null))) return []
  const text = await new Promise((resolve) => {
    execFile('git', ['-C', directory, 'reflog', '--date=unix', '--format=%gD%x09%gs', 'HEAD'],
      { timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => resolve(error ? '' : stdout))
  })
  return text.split('\n').flatMap((line) => {
    const match = /^HEAD@\{(\d+)\}\t(.*)$/.exec(line)
    return match ? [{ time: Number(match[1]) * 1000, subject: match[2] }] : []
  })
}

/**
 * A worker that reported its own failure is neutral only when it delivered nothing. One that
 * committed in its worktree during the dispatch delivered work that failed, and is scored. The
 * evidence is git's journal, not the worker's words; a deleted worktree leaves it neutral.
 */
export async function markDeliveredFailures(rows, { reflog = worktreeReflog } = {}) {
  const journals = new Map()
  for (const row of rows) {
    if (!row.selfReported || !row.role || CHECK_ROLES.has(row.role)) continue
    const directory = worktreeDirectory(row.workspace)
    if (!directory || !Number.isFinite(row.started) || !Number.isFinite(row.completed)) continue
    if (!journals.has(directory)) journals.set(directory, reflog(directory).catch(() => []))
    const entries = await journals.get(directory)
    if (entries.some((entry) => /^commit\b/.test(entry.subject) && entry.time >= row.started && entry.time <= row.completed)) {
      row.selfReported = false
      row.deliveredCommit = true
    }
  }
}
