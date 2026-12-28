// Scoring: links that need no writer prose, rework chains charged
// once, infrastructure that is not the model's failure, and records only the right author may make.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { evidenceFromRows, failedBeforeAcceptance, infrastructureFailure, markDeliveredFailures, selfReportedFailure } from '../src/core/jobs.mjs'
import { snapshot } from '../src/core/router.mjs'
import { HOUR } from '../src/core/util.mjs'
import { NOW, testConfig } from './helpers.mjs'

const stamp = (hours) => new Date(NOW - hours * HOUR).toISOString()
const job = (dispatch, more = {}) => ({
  dispatch, task: `task_${dispatch}`, workspace: 'repo::writer', status: 'completed',
  started: stamp(30), completed: stamp(29), agent: 'codex', model: 'gpt-test-1',
  spec: 'Ruolo: writer. Sforzo: high.', ...more
})
const check = (dispatch, more) => job(dispatch, {
  agent: 'claude', model: 'claude-test-1', spec: 'Ruolo: revisore. Sforzo: medium.',
  started: stamp(26), completed: stamp(25), ...more
})
const card = (veri, more = {}) => ({ pagella: { veri, falsi: 0, mancati: 0 }, ...more })
const jobsOf = (rows, registry = new Map(), events = []) =>
  snapshot({ config: testConfig(), events, evidence: evidenceFromRows(rows, registry, new Map()), quota: { readings: [] }, now: NOW }).jobs

describe('reviews link without the writer naming a commit', () => {
  test('the registry resume link ties a review in another worktree to its writer', () => {
    const rows = [job('ctx_w', { body: 'Done.' }), check('ctx_r', { workspace: 'repo::review' })]
    const jobs = jobsOf(rows, new Map([['ctx_r', card(3, { ripresa_di: 'ctx_w' })]]))
    assert.equal(jobs.get('ctx_r').reviewOf, 'ctx_w')
    assert.equal(jobs.get('ctx_r').linkedBy, 'registry')
    assert.equal(jobs.get('ctx_w').objective, 0.7)
  })
  test('same worktree: the contributor that finished just before the review', () => {
    const rows = [job('ctx_old', { started: stamp(40), completed: stamp(39) }), job('ctx_w'), check('ctx_r')]
    const jobs = jobsOf(rows, new Map([['ctx_r', card(2)]]))
    assert.equal(jobs.get('ctx_r').reviewOf, 'ctx_w')
    assert.equal(jobs.get('ctx_r').linkedBy, 'worktree')
    assert.equal(jobs.get('ctx_old').reviewed, undefined)
  })
  test('adjacency never links a same-family reviewer, a review older than the work, or a stale writer', () => {
    const same = jobsOf([job('ctx_w'), check('ctx_r', { agent: 'codex', model: 'gpt-test-0' })], new Map([['ctx_r', card(2)]]))
    assert.equal(same.get('ctx_r').reviewOf, undefined)
    const early = jobsOf([job('ctx_w'), check('ctx_r', { started: stamp(31), completed: stamp(30) })], new Map([['ctx_r', card(2)]]))
    assert.equal(early.get('ctx_r').reviewOf, undefined)
    const stale = jobsOf([job('ctx_w', { started: stamp(60), completed: stamp(59) }), check('ctx_r')], new Map([['ctx_r', card(2)]]))
    assert.equal(stale.get('ctx_r').reviewOf, undefined)
  })
})

describe('rework is counted from resume links and charged once', () => {
  test('a resumed round after findings is counted but not charged twice', () => {
    const rows = [
      job('ctx_w'), check('ctx_r'),
      job('ctx_fix', { title: 'Next step', started: stamp(24), completed: stamp(23) })
    ]
    const registry = new Map([['ctx_r', card(3)], ['ctx_fix', { ripresa_di: 'ctx_w' }]])
    const jobs = jobsOf(rows, registry)
    assert.equal(jobs.get('ctx_fix').reworkRoot, 'ctx_w')
    assert.equal(jobs.get('ctx_w').reworkRounds, 1)
    assert.equal(jobs.get('ctx_w').chargedRework ?? 0, 0)
    assert.equal(jobs.get('ctx_w').objective, 0.7, '3 findings cost 0.3; the round that fixed them costs nothing more')
    assert.equal(jobs.get('ctx_fix').objective, null)
  })
  test('a correction round with no findings before it is charged as rework to the chain root', () => {
    const rows = [
      job('ctx_w'),
      job('ctx_fix', { title: 'Correzioni dopo verifica', followUp: 'ctx_w', started: stamp(24), completed: stamp(23) }),
      job('ctx_fix2', { title: 'Giro 3 di 3', started: stamp(22), completed: stamp(21) })
    ]
    const jobs = jobsOf(rows, new Map([['ctx_fix2', { ripresa_di: 'ctx_fix' }]]))
    assert.equal(jobs.get('ctx_fix2').reworkRoot, 'ctx_w')
    assert.equal(jobs.get('ctx_w').reworkRounds, 2)
    assert.equal(jobs.get('ctx_w').objective, 0.6)
  })
  test('a merge or a new task resumed from the work is not rework', () => {
    const rows = [job('ctx_w'), job('ctx_merge', { title: 'Merge into main', started: stamp(24), completed: stamp(23) })]
    const jobs = jobsOf(rows, new Map([['ctx_merge', { ripresa_di: 'ctx_w' }]]))
    assert.equal(jobs.get('ctx_w').reworkRounds, undefined)
    assert.equal(jobs.get('ctx_w').objective, null)
  })
})

describe('failures that are not the model', () => {
  for (const text of [
    'Credit balance is too low', 'Agent startup blocked: open somewhere Orca cannot reach',
    'session no longer live after orchestration recovery', 'screen_locked'
  ]) {
    test(`"${text}" is infrastructure`, () => {
      assert.equal(infrastructureFailure(text), true)
      const jobs = jobsOf([job('ctx_f', { status: 'failed', failure: text })])
      assert.equal(jobs.get('ctx_f').objective, null)
    })
  }
  test('a bare timeout stays a model failure', () => {
    assert.equal(infrastructureFailure('timeout'), false)
    assert.equal(jobsOf([job('ctx_f', { status: 'failed', failure: 'timeout' })]).get('ctx_f').objective, 0)
  })
  test('a start that failed before the agent accepted the task is neutral, for every arm', () => {
    const arms = [{ agent: 'codex', model: 'gpt-test-1' }, { agent: 'claude', model: 'claude-test-1' }, { agent: 'gemini', model: 'gemini-test-1' }]
    for (const workerStage of ['worktree_create', 'setup_start', 'terminal_create', 'agent_readiness', 'dispatch_input']) {
      for (const arm of arms) {
        for (const spec of ['Ruolo: writer. Sforzo: high.', 'Ruolo: revisore. Sforzo: high.']) {
          const failed = job('ctx_f', { ...arm, spec, status: 'failed', failure: 'fatal: invalid reference: feature^{commit}', workerState: 'failed', workerStage })
          const found = jobsOf([failed]).get('ctx_f')
          assert.equal(found.objective, null, `${workerStage} ${arm.agent}`)
          assert.equal(found.outcome, 'failure')
        }
      }
    }
    assert.equal(failedBeforeAcceptance('ready', 'agent_readiness'), false)
  })
  test('a failure after the agent accepted the task still scores 0', () => {
    for (const workerStage of ['input_accepted', 'process_exited', 'settled', 'a_new_stage']) {
      assert.equal(jobsOf([job('ctx_f', { status: 'failed', failure: 'broken', workerState: 'failed', workerStage })]).get('ctx_f').objective, 0, workerStage)
    }
  })
  test('the retry of a start that never ran is not rework', () => {
    const rows = [
      job('ctx_f', { status: 'failed', failure: 'invalid reference', workerState: 'failed', workerStage: 'worktree_create' }),
      job('ctx_again', { retry: 'ctx_f', started: stamp(28), completed: stamp(27) })
    ]
    const jobs = jobsOf(rows)
    assert.equal(jobs.get('ctx_f').reworkRounds, undefined)
    assert.equal(jobs.get('ctx_f').objective, null)
  })
  test('a worker that reports its own failure is neutral; a failed turn is not', () => {
    const own = '{"provenance":"worker_report","message":"could not finish"}'
    assert.equal(selfReportedFailure(own), true)
    assert.equal(jobsOf([job('ctx_f', { status: 'failed', failure: own })]).get('ctx_f').objective, null)
    const turn = '{"provenance":"turn_failure","message":"crashed"}'
    assert.equal(jobsOf([job('ctx_f', { status: 'failed', failure: turn })]).get('ctx_f').objective, 0)
  })
})

describe('recorded penalties need an independent, trusted author', () => {
  const rec = (kind, extra) => ({ type: 'record', t: NOW - HOUR, target: 'ctx_w', kind, ...extra })
  const score = (events) => jobsOf([job('ctx_w'), check('ctx_r')], new Map(), events).get('ctx_w').objective
  test('owner and coordinator rework from the command line counts; over MCP it does not', () => {
    assert.equal(score([rec('rework', { rounds: 1, via: 'cli', author: 'owner' })]), 0.8)
    assert.equal(score([rec('rework', { rounds: 1, via: 'cli', author: 'coordinator' })]), 0.8)
    assert.equal(score([rec('rework', { rounds: 1, via: 'mcp', author: 'coordinator' })]), null)
  })
  test('rework from a worker, an unverified MCP caller, the job itself or its own family is ignored', () => {
    assert.equal(score([rec('rework', { rounds: 2, via: 'mcp' })]), null)
    assert.equal(score([rec('rework', { rounds: 2, via: 'cli', author: 'worker' })]), null)
    assert.equal(score([rec('rework', { rounds: 2, via: 'cli', by: 'ctx_w' })]), null)
    assert.equal(score([rec('rework', { rounds: 2, via: 'cli', by: 'codex/gpt-test-0/high' })]), null)
  })
  test('findings count only from a reviewer of another family', () => {
    assert.equal(score([rec('findings', { count: 2, reviewer: 'ctx_r', via: 'cli' })]), 0.8)
    assert.equal(score([rec('findings', { count: 2, reviewer: 'codex/gpt-test-0/high', via: 'cli' })]), null)
    assert.equal(score([rec('findings', { count: 2, reviewer: 'ctx_w', via: 'cli' })]), null)
  })
})

// Additional scoring regressions.
describe('a re-review links only to the state it names', () => {
  const head1 = 'aaaa111aaaa111'
  const head2 = 'bbbb222bbbb222'
  const head3 = 'cccc333cccc333'
  // ctx_w (head1) reviewed by ctx_r1; ctx_fix (head2) resumes ctx_w after findings; ctx_r2 resumes ctx_r1.
  const rows = (r2) => [
    job('ctx_w', { body: `Committed in ${head1}.` }),
    check('ctx_r1', { workspace: 'repo::review', spec: `Ruolo: revisore. Sforzo: medium.\nReview at ${head1}.` }),
    job('ctx_fix', { body: `Committed in ${head2}.`, started: stamp(24), completed: stamp(23) }),
    check('ctx_r2', { workspace: 'repo::review', started: stamp(20), completed: stamp(19), ...r2 })
  ]
  const registry = new Map([
    ['ctx_r1', card(3)], ['ctx_fix', { ripresa_di: 'ctx_w' }], ['ctx_r2', card(20, { ripresa_di: 'ctx_r1' })]
  ])
  test('a commit of the latest round links to that round', () => {
    const jobs = jobsOf(rows({ spec: `Ruolo: revisore. Sforzo: medium.\nRe-review at ${head2}.` }), registry)
    assert.equal(jobs.get('ctx_r2').reviewOf, 'ctx_fix')
  })
  test('a round that finished before the re-review is in the chain, also when the base commit is named too', () => {
    // Both commits match a writer in the same worktree, so only the chain can tell; the round
    // started after the first review and must be known before the re-review is linked.
    const jobs = jobsOf(rows({ spec: `Ruolo: revisore. Sforzo: medium.\nRe-review at ${head2}.\nThe first review was at ${head1}.` }), registry)
    assert.equal(jobs.get('ctx_r2').reviewOf, 'ctx_fix')
    assert.equal(jobs.get('ctx_r2').linkedBy, 'registry')
  })
  test('a commit no round made is not charged to the chain', () => {
    const jobs = jobsOf(rows({ spec: `Ruolo: revisore. Sforzo: medium.\nRe-review at ${head3}.` }), registry)
    assert.equal(jobs.get('ctx_r2').reviewOf, undefined)
    assert.equal(jobs.get('ctx_w').objective, 0.7, 'only the first review\'s 3 findings')
  })
  test('the first commit, when a later round exists, is not the state the re-review saw', () => {
    const jobs = jobsOf(rows({ spec: `Ruolo: revisore. Sforzo: medium.\nReview at ${head1}.` }), registry)
    assert.notEqual(jobs.get('ctx_r2').linkedBy, 'registry', 'the chain does not pick the latest round for it')
    assert.notEqual(jobs.get('ctx_r2').reviewOf, 'ctx_fix')
  })
  test('a re-review that names no commit is not linked through the chain', () => {
    const jobs = jobsOf(rows({ spec: 'Ruolo: revisore. Sforzo: medium.\nRe-review the fixes.' }), registry)
    assert.equal(jobs.get('ctx_r2').reviewOf, undefined)
  })
})

describe('a miss counts only when the later review saw the same state', () => {
  const rows = (between) => [
    job('ctx_w'),
    check('ctx_e', { spec: 'Ruolo: revisore. Sforzo: medium.\nReview-of: ctx_w' }),
    ...between,
    check('ctx_l', { agent: 'gemini', model: 'gemini-test-1', spec: 'Ruolo: revisore. Sforzo: medium.\nReview-of: ctx_w',
      started: stamp(20), completed: stamp(19) })
  ]
  const registry = new Map([['ctx_e', card(1)], ['ctx_l', card(4)]])
  test('no new work in between: the earlier review missed what the later one found', () => {
    assert.equal(jobsOf(rows([]), registry).get('ctx_e').extraMissed, 3)
  })
  test('a fix round finished in between: the later findings may be in new code', () => {
    const fix = job('ctx_fix', { title: 'Fix round', started: stamp(24), completed: stamp(23) })
    assert.equal(jobsOf(rows([fix]), registry).get('ctx_e').extraMissed, undefined)
  })
})

describe('rework rounds belong to the same delivery', () => {
  test('a rebase and merge onto main is not a round', () => {
    const rows = [job('ctx_w'), check('ctx_r'), job('ctx_m', { title: 'Riservato: rebase onto main and merge', started: stamp(24), completed: stamp(23) })]
    const jobs = jobsOf(rows, new Map([['ctx_r', card(2)], ['ctx_m', { ripresa_di: 'ctx_w' }]]))
    assert.equal(jobs.get('ctx_w').reworkRounds, undefined)
  })
  test('a resumed session that starts another delivery is not a round of the first', () => {
    const rows = [
      job('ctx_w', { title: 'Step 1a: scopes and people' }), check('ctx_r'),
      job('ctx_next', { title: 'Delivery 1b: documents', started: stamp(24), completed: stamp(23) }),
      job('ctx_fix', { title: 'Delivery 1a: fixes after review', started: stamp(22), completed: stamp(21) })
    ]
    const registry = new Map([['ctx_r', card(2)], ['ctx_next', { ripresa_di: 'ctx_w' }], ['ctx_fix', { ripresa_di: 'ctx_w' }]])
    const jobs = jobsOf(rows, registry)
    assert.equal(jobs.get('ctx_next').reworkRoot, undefined)
    assert.equal(jobs.get('ctx_fix').reworkRoot, 'ctx_w')
    assert.equal(jobs.get('ctx_w').reworkRounds, 1)
  })
  test('a later round of the new delivery, resumed from the same session, continues that delivery', () => {
    // Live: "Delivery 1b: fixes after the review" resumed Step 1a's session, like Delivery 1b did.
    const head1 = 'dddd111dddd111'
    const head2 = 'eeee222eeee222'
    const rows = [
      job('ctx_w', { title: 'Step 1a: scopes and people' }),
      job('ctx_next', { title: 'Delivery 1b: documents', body: `Committed in ${head1}.`, started: stamp(28), completed: stamp(27) }),
      check('ctx_r1', { title: 'Review delivery 1b: documents', spec: `Ruolo: revisore. Sforzo: medium.\nReview at ${head1}.` }),
      job('ctx_fix', { title: 'Delivery 1b: fixes after the review', body: `Committed in ${head2}.`, started: stamp(24), completed: stamp(23) }),
      check('ctx_r2', { title: 'Re-review: delivery 1b fixes', started: stamp(22), completed: stamp(21),
        spec: `Ruolo: revisore. Sforzo: medium.\nRe-review at ${head2}.\nYou reviewed delivery 1b at ${head1}.` })
    ]
    const registry = new Map([
      ['ctx_next', { ripresa_di: 'ctx_w' }], ['ctx_fix', { ripresa_di: 'ctx_w' }],
      ['ctx_r1', card(3)], ['ctx_r2', card(7, { ripresa_di: 'ctx_r1' })]
    ])
    const jobs = jobsOf(rows, registry)
    assert.equal(jobs.get('ctx_next').reworkRoot, undefined, 'still not a round of step 1a')
    assert.equal(jobs.get('ctx_fix').reworkRoot, 'ctx_next')
    assert.equal(jobs.get('ctx_r2').reviewOf, 'ctx_fix')
  })
  test('rounds of a second pull request are not charged to the first one\'s chain', () => {
    const rows = [
      job('ctx_w', { title: 'Sviluppatore: difetto Home Chat dopo il rilascio' }),
      job('ctx_pr20', { title: 'PR 20: due correzioni dalla revisione', started: stamp(24), completed: stamp(23) }),
      job('ctx_pr21', { title: 'PR 21: correzioni da revisione', started: stamp(22), completed: stamp(21) })
    ]
    const registry = new Map([['ctx_pr20', { ripresa_di: 'ctx_w' }], ['ctx_pr21', { ripresa_di: 'ctx_w' }]])
    const jobs = jobsOf(rows, registry)
    assert.equal(jobs.get('ctx_pr20').reworkRoot, 'ctx_w')
    assert.equal(jobs.get('ctx_pr21').reworkRoot, undefined)
    assert.equal(jobs.get('ctx_w').objective, 0.8)
  })
  test('a pull request named only as context does not bind the chain', () => {
    const rows = [
      job('ctx_w', { title: 'Wiki dopo la PR 19' }),
      job('ctx_fix', { title: 'PR 21: review fixes, round 1 of 2', started: stamp(24), completed: stamp(23) })
    ]
    const jobs = jobsOf(rows, new Map([['ctx_fix', { ripresa_di: 'ctx_w' }]]))
    assert.equal(jobs.get('ctx_fix').reworkRoot, 'ctx_w')
  })
})

describe('a worker that committed and then reported failure is not neutral', () => {
  const failed = { status: 'failed', failure: '{"provenance":"worker_report","message":"tests red"}' }
  const reflog = (entries) => async () => entries
  test('commits in its worktree during the dispatch: the failure is scored', async () => {
    const rows = [job('ctx_f', { ...failed, workspace: 'abcdef01::/tmp/arkrouter-test-wt' })]
    const evidence = evidenceFromRows(rows, new Map(), new Map())
    await markDeliveredFailures(evidence.rows, { reflog: reflog([{ time: NOW - 29.5 * HOUR, subject: 'commit (merge): Merge fork' }]) })
    const jobs = snapshot({ config: testConfig(), events: [], evidence, quota: { readings: [] }, now: NOW }).jobs
    assert.equal(jobs.get('ctx_f').objective, 0)
  })
  test('no commit, a checkout only, or a commit outside the dispatch: still neutral', async () => {
    for (const entries of [[], [{ time: NOW - 29.5 * HOUR, subject: 'checkout: moving from a to b' }], [{ time: NOW - 40 * HOUR, subject: 'commit: earlier work' }]]) {
      const rows = [job('ctx_f', { ...failed, workspace: 'abcdef01::/tmp/arkrouter-test-wt' })]
      const evidence = evidenceFromRows(rows, new Map(), new Map())
      await markDeliveredFailures(evidence.rows, { reflog: reflog(entries) })
      const jobs = snapshot({ config: testConfig(), events: [], evidence, quota: { readings: [] }, now: NOW }).jobs
      assert.equal(jobs.get('ctx_f').objective, null)
    }
  })
})
