import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { evidenceFromRows, readJobEvidence } from '../src/core/jobs.mjs'
import { posterior } from '../src/core/bandit.mjs'
import { reading } from '../src/core/quota.mjs'
import { buildReport } from '../src/core/report.mjs'
import { route, snapshot } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE } from '../src/core/util.mjs'
import { NOW, runEvents, testConfig } from './helpers.mjs'

const writer = 'codex/gpt-test-1/high'
const checker = 'claude/claude-test-1/medium'
const alt = 'gemini/gemini-test-1/low'
const head = 'abcde12345'
const base = 'fedcb98765'
const stamp = (hours) => new Date(NOW - hours * HOUR).toISOString()
const job = (dispatch, more = {}) => ({
  dispatch, task: `task_${dispatch}`, workspace: 'repo::workspace', status: 'completed',
  started: stamp(18), completed: stamp(17), agent: 'codex', model: 'gpt-test-1',
  spec: 'Ruolo: writer. Sforzo: high.', ...more
})
const check = (dispatch, more) => job(dispatch, {
  agent: 'claude', model: 'claude-test-1', spec: `Ruolo: revisore. Sforzo: medium.\nReview ${base}..${head}.`,
  started: stamp(14), completed: stamp(13), ...more
})
const card = (veri, falsi = 0, mancati = 0) => ({ pagella: { veri, falsi, mancati } })
const input = (rows, registry = new Map(), sessions = new Map()) => evidenceFromRows(rows, registry, sessions)
const cutoff = NOW - 2 * DAY
const routes = (config, events, evidence, quota) => snapshot({ config, events, evidence, quota, now: NOW })

test('Orca-only finishes remain visible, and one dispatch merges legacy, live and registry evidence', async () => {
  const config = testConfig({ history: { orcaDb: '/tmp/test.db' } })
  const raw = [
    job('ctx_writer', { spec: 'Ruolo: writer.', model: null, session: 'session_writer', body: 'Tests: 8 passed.' }),
    job('ctx_unknown', { spec: 'Ruolo: writer.', model: 'gpt-test-1' }),
    check('ctx_card', { deps: '["task_ctx_writer"]' }),
    check('ctx_bench', { title: 'Arkrouter benchmark reviewer-total' })
  ]
  const live = runEvents({ run: 'run_writer', dispatch: 'ctx_writer', arm: writer, t: NOW - DAY })
  const events = [...live,
    { type: 'import', t: NOW - DAY, key: `ctx_writer|run|${writer}`, arm: writer, role: 'writer', reward: 1 },
    { type: 'import', t: NOW - DAY, key: `ctx_card|scorecard|${checker}`, arm: checker, role: 'reviewer', reward: 1 },
    { type: 'record', kind: 'scorecard', t: NOW, target: 'ctx_card', via: 'mcp', found: 5, falseAlarms: 0, missed: 0 }]
  const fetched = await readJobEvidence(config, cutoff, {
    sessions: new Map([['session_writer', { model: 'gpt-test-1', effort: 'high' }]]),
    run: async (db, sql) => {
      assert.equal(db, '/tmp/test.db')
      assert.match(sql, /left join worker_dock_facts/)
      assert.match(sql, /left join messages/)
      return JSON.stringify(raw)
    }
  })
  const evidence = { ...fetched, rows: fetched.rows.map((row) => row.dispatch === 'ctx_card' ?
    { ...row, card: { found: 2, falseAlarms: 1, missed: 1 } } : row) }
  const snap = routes(config, events, evidence)
  assert.equal(snap.jobs.size, 3)
  assert.equal(snap.jobs.get('ctx_writer').arm, writer)
  assert.equal(snap.jobs.get('ctx_writer').level, 'L')
  assert.equal(snap.jobs.get('ctx_writer').objective, 0.8)
  assert.equal(snap.jobs.get('ctx_card').objective, 0.5)
  assert.equal(snap.jobs.get('ctx_unknown').arm, null)
  assert.equal(snap.jobs.get('ctx_unknown').objective, null)
  assert.equal(snap.observationCount, 2)
  const report = buildReport(snap)
  assert.equal(report.outcomes.success, 3)
  assert.deepEqual(report.quality.find((row) => row.arm === 'codex/gpt-test-1/?'), {
    arm: 'codex/gpt-test-1/?', role: 'writer', objective: 0, finishedOnly: 1, other: 0
  })
})

test('commit range and repo ID anchor reviews across sibling worktrees', () => {
  const config = testConfig()
  const rows = [
    job('ctx_writer', { body: `Commit ${head}. Tests: passed.` }),
    check('ctx_ready', { spec: `Ruolo: verifier. Sforzo: medium.\nVerify ${base}..${head}.`, body: 'Verdict: READY.' }),
    check('ctx_other_tree', { workspace: 'other-repo::review', agent: 'gemini', model: 'gemini-test-1',
      spec: `Ruolo: revisore. Sforzo: low.\nReview ${base}..${head}.`, started: stamp(10), completed: stamp(9) }),
    check('ctx_later', { workspace: 'repo::review', agent: 'gemini', model: 'gemini-test-1',
      spec: `Ruolo: revisore. Sforzo: low.\nReview ${base}..${head.slice(0, 7)}.`, started: stamp(8), completed: stamp(7) })
  ]
  const registry = new Map([['ctx_ready', card(0)], ['ctx_other_tree', card(20)], ['ctx_later', card(2)]])
  const snap = routes(config, [], input(rows, registry))
  assert.equal(snap.jobs.get('ctx_other_tree').reviewOf, undefined)
  assert.equal(snap.jobs.get('ctx_later').reviewOf, 'ctx_writer')
  assert.equal(snap.jobs.get('ctx_writer').objective, 0.8)
  assert.equal(snap.jobs.get('ctx_ready').extraMissed, 2)
  assert.equal(snap.jobs.get('ctx_ready').objective, 0.2)
})

test('a shared commit on two sibling writer worktrees needs an unambiguous review target', () => {
  const rows = [
    job('ctx_first', { workspace: 'repo::first', body: `Commit ${head}.` }),
    job('ctx_second', { workspace: 'repo::second', body: `Commit ${head}.` }),
    check('ctx_review', { workspace: 'repo::review' })
  ]
  const registry = new Map([['ctx_review', card(2)]])
  const ambiguous = routes(testConfig(), [], input(rows, registry))
  assert.equal(ambiguous.jobs.get('ctx_review').reviewOf, undefined)
  assert.equal(ambiguous.jobs.get('ctx_first').objective, null)
  rows[2].spec += '\nReview of: ctx_second'
  const linked = routes(testConfig(), [], input(rows, registry))
  assert.equal(linked.jobs.get('ctx_review').reviewOf, 'ctx_second')
  assert.equal(linked.jobs.get('ctx_second').objective, 0.8)
})

test('same-work rework and failed dispatches lower the original score once', () => {
  const rows = [
    job('ctx_first', { body: 'Tests: 5 passed.' }),
    job('ctx_fix', { title: 'Fix findings', task: 'task_ctx_first', followUp: 'ctx_first', started: stamp(14), completed: stamp(13) }),
    job('ctx_unrelated', { title: 'Next task', task: 'task_unrelated', followUp: 'ctx_fix' }),
    job('ctx_failed', { status: 'failed' }),
    job('ctx_retry', { retry: 'ctx_failed', title: 'Retry task' }),
    job('ctx_bad_ci', { body: 'CI: failed.' }),
    job('ctx_baseline', { body: 'CI was not run. Two tests already failed before this change.' })
  ]
  const snap = routes(testConfig(), [], input(rows))
  assert.equal(snap.jobs.get('ctx_first').objective, 0.8)
  assert.equal(snap.jobs.get('ctx_fix').objective, null)
  assert.equal(snap.jobs.get('ctx_failed').objective, 0)
  assert.equal(snap.jobs.get('ctx_bad_ci').objective, null)
  assert.equal(snap.jobs.get('ctx_baseline').objective, null)
})

test('reviewed exploration is role-local, quota-gated and honors last resort', () => {
  const config = testConfig({
    arms: [
      { agent: 'codex', model: 'gpt-test-1', effort: 'high' },
      { agent: 'claude', model: 'claude-test-1', effort: 'medium' },
      { agent: 'gemini', model: 'gemini-test-1', effort: 'low' }
    ],
    rules: { lastResort: { writer: ['gemini'] } },
    learning: { explore: 1 }
  })
  const cases = [job('ctx_measured'),
    check('ctx_review', { spec: 'Ruolo: revisore. Sforzo: medium.' }),
    ...Array.from({ length: 3 }, (_, i) => check(`ctx_gemini_${i}`, {
      agent: 'gemini', model: 'gemini-test-1', spec: 'Ruolo: revisore. Sforzo: low.'
    }))]
  const evidence = input(cases, new Map([['ctx_review', card(0, 10, 5)], ...Array.from({ length: 3 }, (_, i) => [`ctx_gemini_${i}`, card(1)])]))
  const measured = [{ type: 'record', kind: 'approve', target: 'ctx_measured', t: NOW }]
  const quota = { readings: ['codex', 'claude', 'gemini'].map((pool) =>
    reading({ pool, window: 'weekly', used: 20, resetsAt: NOW + DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'test' })) }
  const snap = routes(config, measured, evidence, quota)
  const args = { role: 'writer', level: 'L' }
  assert.equal(route(snap, args, () => 0).explored, false)
  assert.equal(route(snap, { ...args, reviewer: checker }, () => 0).explored, false)
  const picked = route(snap, { ...args, reviewer: alt }, () => 0)
  assert.equal(picked.code, 'exploring')
  assert.equal(picked.arm, checker)
  assert.equal(picked.plannedReviewer, alt)
  assert.match(picked.score, /Follow-up reviewer/)
  for (const role of ['reviewer', 'verifier', 'researcher']) {
    assert.equal(route(snap, { ...args, role, reviewer: alt }, () => 0).explored, false)
  }
  const poor = { ...evidence, rows: evidence.rows.map((row) => row.dispatch === 'ctx_gemini_2'
    ? { ...row, card: { found: 0, falseAlarms: 10, missed: 5 } } : row) }
  assert.equal(route(routes(config, measured, poor, quota), { ...args, reviewer: alt }, () => 0).explored, false)
  const blocked = { readings: quota.readings.map((item) => item.pool === 'gemini' ? { ...item, used: 99 } : item) }
  assert.equal(route(routes(config, measured, evidence, blocked), { ...args, reviewer: alt }, () => 0).explored, false)
})

test('writer check prose leaves the score unchanged across languages and arms', async () => {
  const fixtures = JSON.parse(await readFile(new URL('./fixtures/check-reports.json', import.meta.url), 'utf8'))
  assert.equal(fixtures.length, 10)
  const bodies = [...fixtures.map(({ body }) => body), 'All tests failed.', 'Tutti e tre i test di esempio sono riusciti.']
  for (const [agent, model] of [['codex', 'gpt-test-1'], ['claude', 'claude-test-1'], ['gemini', 'gemini-test-1']]) {
    const rows = bodies.map((body, index) => job(`ctx_prose_${index}`, { body, agent, model }))
    const results = routes(testConfig(), [], input(rows))
    for (const { dispatch } of rows) assert.equal(results.jobs.get(dispatch).objective, null)
  }
})

test('the linked reviewer needs findings, and report checks alone supply no evidence', () => {
  const original = job('ctx_writer', { body: 'Sistemato in `a111111`. Tests: passed.' })
  const review = check('ctx_review', {
    spec: 'Ruolo: reviewer. Sforzo: medium. Review commit a111111.',
    body: 'Tests: failed.'
  })
  const unconfirmed = routes(testConfig(), [], input([original, review]))
  assert.equal(unconfirmed.jobs.get('ctx_review').reviewOf, 'ctx_writer')
  assert.equal(unconfirmed.jobs.get('ctx_writer').objective, null)
  const confirmed = routes(testConfig(), [], input([original, review], new Map([['ctx_review', card(1)]])))
  assert.equal(confirmed.jobs.get('ctx_writer').objective, 0.9)
  const same = { ...review, agent: 'codex', model: 'gpt-test-1' }
  const sameFamily = routes(testConfig({ rules: { differentFamily: false } }), [],
    input([original, same], new Map([['ctx_review', card(1)]])))
  assert.equal(sameFamily.jobs.get('ctx_writer').objective, null)
})

test('real review fixes charge a matching writer and operational follow-ups do not', () => {
  const fix = job('ctx_fix', {
    spec: `Fix all findings of the review of ${head}.`, title: `PR 3: fix 4 review findings on ${head}`,
    followUp: 'ctx_writer', started: stamp(16), completed: stamp(15),
    body: 'Tests passed. The commit is beade12345.'
  })
  const writerJob = job('ctx_writer', { title: 'PR 3: build reports', body: `The commit is ${head}. Tests passed.` })
  const rows = [writerJob, fix,
    job('ctx_merge', { title: 'Merge PR 3 into main', followUp: 'ctx_fix', spec: 'Route: route_123456789abc. Merge after checking review fixes.' }),
    job('ctx_rebase', { title: 'PR 3: allinea a main', followUp: 'ctx_fix', spec: 'Rebase with the prior review fixes.' }),
    job('ctx_new_pr', { title: 'PR 12: fix review findings', followUp: 'ctx_fix', spec: 'Fix findings for PR 12.' }),
    job('ctx_context', { title: 'Add a dashboard before the review', spec: 'Work in this repository.' })]
  const events = [{ type: 'route', route: 'route_123456789abc', reworkOf: 'ctx_fix', t: NOW - DAY }]
  const snap = routes(testConfig(), events, input(rows))
  assert.equal(snap.jobs.get('ctx_fix').role, 'writer')
  assert.equal(snap.jobs.get('ctx_fix').reviewOf, undefined)
  assert.equal(snap.jobs.get('ctx_context').role, null)
  assert.equal(snap.jobs.get('ctx_writer').reworkRounds, 1)
  assert.equal(snap.jobs.get('ctx_writer').objective, 0.8)
  assert.equal(snap.jobs.get('ctx_fix').reworkRounds, undefined)
})

test('commit prose links independent reviews, while incidental IDs and session reuse do not', () => {
  const writerJob = job('ctx_writer', { body: `Ho committato il modulo di esempio in ${head}. Tests passed.` })
  const rows = [
    writerJob,
    check('ctx_commit'),
    check('ctx_explicit', { spec: 'Ruolo: reviewer. Sforzo: medium.\nReview-of: ctx_writer\nReview the work.' }),
    check('ctx_same_family', { agent: 'codex', model: 'gpt-test-0' }),
    check('ctx_incidental', {
      spec: 'Ruolo: reviewer. Sforzo: medium.\nSee ctx_writer for style.', followUp: 'ctx_writer'
    }),
    job('ctx_second_writer', { body: 'Ho corretto il filtro in b222222.' }),
    check('ctx_verify', { spec: 'Ruolo: verifier. Sforzo: medium.\nVerify fixes in b222222.' })
  ]
  const registry = new Map([
    ['ctx_commit', card(2)], ['ctx_same_family', card(8)], ['ctx_incidental', card(8)], ['ctx_verify', card(3)]
  ])
  const snap = routes(testConfig(), [], input(rows, registry))
  assert.deepEqual(snap.jobs.get('ctx_writer').heads, [head])
  assert.equal(snap.jobs.get('ctx_commit').reviewOf, 'ctx_writer')
  assert.equal(snap.jobs.get('ctx_explicit').reviewOf, 'ctx_writer')
  assert.equal(snap.jobs.get('ctx_same_family').reviewOf, undefined)
  assert.equal(snap.jobs.get('ctx_incidental').reviewOf, undefined)
  assert.equal(snap.jobs.get('ctx_writer').confirmedFindings, 2)
  assert.equal(snap.jobs.get('ctx_verify').reviewOf, 'ctx_second_writer')
  assert.equal(snap.jobs.get('ctx_second_writer').objective, 0.7)
})

test('an empty card on the final state credits the writer, and later confirmed findings are misses', () => {
  const rows = [
    job('ctx_writer', { body: `Commit ${head}. Tests: passed.` }),
    check('ctx_clean', { body: 'Verdict: NOT READY, blockers remain.' })
  ]
  const registry = new Map([['ctx_clean', card(0)]])
  const first = routes(testConfig(), [], input(rows, registry))
  assert.equal(first.jobs.get('ctx_clean').objective, null, 'a clean card alone is neutral for the reviewer')
  assert.equal(first.jobs.get('ctx_clean').scorecard, false)
  assert.equal(first.jobs.get('ctx_writer').reviewed, true, 'the card decides, not the wording')
  assert.equal(first.jobs.get('ctx_writer').objective, 1)
  rows.push(check('ctx_confirmed', { agent: 'gemini', model: 'gemini-test-1',
    started: stamp(8), completed: stamp(7) }))
  registry.set('ctx_confirmed', card(2))
  const later = routes(testConfig(), [], input(rows, registry))
  assert.equal(later.jobs.get('ctx_clean').extraMissed, 2)
  assert.equal(later.jobs.get('ctx_clean').objective, 0.2)
  assert.equal(later.jobs.get('ctx_writer').objective, 0.8)
  assert.ok(later.stats.get(`${writer}|writer|L`).n > 0.9)
})

test('a clean review supplies the same writer evidence with or without CI, only on the final state', () => {
  const writers = ['local', 'github'].map((repo) => job(`ctx_${repo}`, {
    workspace: `${repo}::writer`, body: 'Done.'
  }))
  const reviews = ['local', 'github'].map((repo) => check(`ctx_ready_${repo}`, {
    workspace: `${repo}::writer`, spec: 'Ruolo: reviewer. Sforzo: medium. Review the work in this worktree.'
  }))
  const registry = new Map(reviews.map(({ dispatch }) => [dispatch, card(0)]))
  const score = (extra = []) => {
    const evidence = input([...writers, ...extra, ...reviews], registry)
    evidence.rows.find(({ dispatch }) => dispatch === 'ctx_github').ci = 'passed'
    return routes(testConfig(), [], evidence).jobs
  }
  const good = score()
  assert.equal(good.get('ctx_ready_local').reviewOf, 'ctx_local')
  assert.equal(good.get('ctx_ready_local').linkedBy, 'worktree')
  assert.equal(good.get('ctx_local').objective, 1)
  assert.equal(good.get('ctx_github').objective, 1)
  assert.equal(good.get('ctx_github').objectiveWeight, 1, 'a review lifts CI-only weight')
  assert.equal(good.get('ctx_ready_local').objective, null, 'the clean review is neutral for the reviewer')
  // A later different-family writer in the same worktree: the review now sees that one, not ctx_local.
  const fixer = job('ctx_fixer', { workspace: 'local::writer', agent: 'grok', model: 'grok-test-1',
    started: stamp(16), completed: stamp(15) })
  const moved = score([fixer])
  assert.equal(moved.get('ctx_ready_local').reviewOf, 'ctx_fixer')
  assert.equal(moved.get('ctx_local').reviewed, undefined)
})

test('model back-off stays capped and preserves the exact effort count', () => {
  const config = testConfig({
    arms: [
      { agent: 'claude', model: 'claude-opus-5-5', effort: 'medium' },
      { agent: 'codex', model: 'gpt-test-1', effort: 'medium' }
    ]
  })
  const rows = Array.from({ length: 8 }, (_, i) => check(`ctx_model_${i}`, {
    model: 'opus', spec: i % 2 ? 'Ruolo: revisore. Sforzo: high.' : 'Ruolo: revisore.'
  }))
  const registry = new Map(rows.map((row) => [row.dispatch, card(1)]))
  const sparse = routes(config, [], input(rows, registry))
  const arm = config.arms[0]
  assert.equal(sparse.jobs.get('ctx_model_0').model, 'claude-opus-5-5')
  assert.equal(sparse.jobs.get('ctx_model_0').arm, null)
  const modelOnly = posterior(sparse.stats, arm.id, 'reviewer', 'M', config.learning, [])
  assert.equal(modelOnly.runs, 0)
  assert.equal(modelOnly.roleRuns, 0)
  assert.equal(modelOnly.modelRuns, 8)
  assert.equal(modelOnly.modelWeight, config.learning.modelBorrowWeight)
  const exact = rows.slice(0, 5).map((row, i) => check(`ctx_exact_${i}`, { model: arm.model, effort: arm.effort }))
  for (const row of exact) registry.set(row.dispatch, card(0, 2))
  const measured = routes(config, [], input([...rows, ...exact], registry))
  const post = posterior(measured.stats, arm.id, 'reviewer', 'M', config.learning, [])
  assert.equal(post.runs, 5)
  assert.equal(post.modelWeight, 0)
})

test('dispatchless hooks enrich one matching DB job or stay outside scored coverage', () => {
  const raw = [job('ctx_db', { status: 'failed', terminal: 'term_match', session: 'session_match' })]
  const t = Date.parse(stamp(18))
  const events = [
    { type: 'launch', t, run: 'run_orphan', arm: writer, terminal: 'term_match' },
    { type: 'tag', t, run: 'run_orphan', role: 'writer', task: 'task_ctx_db' },
    { type: 'outcome', t: t + HOUR, run: 'run_orphan', outcome: 'failure' },
    ...runEvents({ run: 'run_without_identity', arm: writer, dispatch: null, t, outcome: 'failure' })
      .map((event) => ({ ...event, dispatch: undefined }))
  ]
  const snap = routes(testConfig(), events, input(raw))
  assert.equal(snap.jobs.size, 1)
  assert.equal(snap.jobs.get('ctx_db').run, 'run_orphan')
  assert.equal(snap.observationCount, 1)
  assert.equal(buildReport(snap).outcomes.failure, 1)
})

test('technical retry and failed infrastructure remain coverage without a quality penalty', () => {
  const rows = [
    job('ctx_infra', { status: 'failed', failure: 'Orca startup timeout' }),
    job('ctx_retry', { retry: 'ctx_infra', title: 'Retry after timeout' }),
    job('ctx_other', { status: 'completed' })
  ]
  const events = [{ type: 'record', kind: 'retried', target: 'ctx_other', source: 'auto', t: NOW }]
  const snap = routes(testConfig(), events, input(rows))
  assert.equal(snap.jobs.get('ctx_infra').objective, null)
  assert.equal(snap.jobs.get('ctx_infra').outcome, 'failure')
  assert.equal(snap.jobs.get('ctx_other').objective, null)
  assert.equal(buildReport(snap).outcomes.failure, 1)
})
