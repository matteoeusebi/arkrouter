// Rewards require objective evidence from a real dispatch.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { buildRuns, observations, rewardOf, scorecardReward, writerReward } from '../src/core/rewards.mjs'
import { DAY, HOUR } from '../src/core/util.mjs'
import { NOW, runEvents } from './helpers.mjs'

const WRITER = 'codex/gpt-test-1/high'
const REVIEWER_OTHER = 'claude/claude-test-1/medium'
const REVIEWER_SAME = 'codex/gpt-test-0/high'

function score(events, run = 'w1', now = NOW) {
  const index = buildRuns(events)
  return rewardOf(index.runs.get(run), index, now)
}
const rec = (target, kind, extra = {}, t = NOW - 2 * DAY) => ({ type: 'record', t, target, kind, via: 'cli', ...extra })

describe('formulas', () => {
  test('writer: 1 - 0.2 rework - 0.1 findings, floor 0, failure 0', () => {
    assert.equal(writerReward({ failed: false }), 1)
    assert.ok(Math.abs(writerReward({ failed: false, rework: 1, findings: 2 }) - 0.6) < 1e-9)
    assert.equal(writerReward({ failed: false, rework: 9 }), 0)
    assert.equal(writerReward({ failed: true, rework: 0 }), 0)
  })
  test('reviewer: (true + 1) / (true + false + 2 missed + 1)', () => {
    assert.equal(scorecardReward({ found: 0, falseAlarms: 0, missed: 0 }), null)
    assert.equal(scorecardReward({ found: 3, falseAlarms: 1, missed: 0 }), 0.8)
    assert.equal(scorecardReward({ found: 1, falseAlarms: 0, missed: 1 }), 0.5)
  })
})

describe('runs from events', () => {
  test('a finish or interruption alone is unscored and a failed dispatch scores zero', () => {
    assert.equal(score(runEvents({ run: 'w1', arm: WRITER })), null)
    assert.equal(score(runEvents({ run: 'w1', arm: WRITER, outcome: 'failure' })).reward, 0)
    assert.equal(score(runEvents({ run: 'w1', arm: WRITER, outcome: 'interruption' })), null)
  })
  test('an untagged run (no task prompt) is not scored', () => {
    const events = runEvents({ run: 'w1', arm: WRITER }).filter((event) => event.type !== 'tag')
    assert.equal(score(events), null)
  })
  test('a run with no outcome yet is not scored', () => {
    assert.equal(score(runEvents({ run: 'w1', arm: WRITER, outcome: null })), null)
  })
  test('rework and findings from another family lower the reward', () => {
    const events = [
      ...runEvents({ run: 'w1', arm: WRITER, dispatch: 'ctx_w' }),
      ...runEvents({ run: 'r1', arm: REVIEWER_OTHER, role: 'reviewer', dispatch: 'ctx_r' }),
      rec('ctx_w', 'rework', { rounds: 1 }),
      rec('ctx_w', 'findings', { count: 2, reviewer: 'ctx_r' })
    ]
    const result = score(events)
    assert.ok(Math.abs(result.reward - 0.6) < 1e-9)
    assert.deepEqual(result.parts.map((part) => part.source), ['review', 'review'])
  })
  test('findings from the same family do not count', () => {
    const events = [...runEvents({ run: 'w1', arm: WRITER, dispatch: 'ctx_w' }), rec('ctx_w', 'findings', { count: 3, reviewer: REVIEWER_SAME })]
    assert.equal(score(events), null)
  })
  test('a writer retry annotation alone does not establish a failed dispatch', () => {
    const events = [...runEvents({ run: 'w1', arm: WRITER, dispatch: 'ctx_w' }), rec('ctx_w', 'retried')]
    assert.equal(score(events), null)
  })
  test('a reviewer is scored by its scorecard only', () => {
    const base = runEvents({ run: 'w1', arm: REVIEWER_OTHER, role: 'reviewer', dispatch: 'ctx_r' })
    assert.equal(score(base), null)
    assert.equal(score([...base, rec('ctx_r', 'scorecard', { found: 3, falseAlarms: 1, missed: 0 })]).reward, 0.8)
    assert.equal(score(runEvents({ run: 'w1', arm: REVIEWER_OTHER, role: 'reviewer', outcome: 'failure' })).reward, 0)
  })
  test('owner verdicts apply at full weight', () => {
    const base = [...runEvents({ run: 'w1', arm: WRITER, dispatch: 'ctx_w' }), rec('ctx_w', 'rework', { rounds: 2 })]
    assert.equal(score([...base, rec('ctx_w', 'approve', {}, NOW - DAY)]).reward, 1)
    assert.equal(score([...base, rec('ctx_w', 'correct', {}, NOW - DAY)]).reward, 0.3)
  })
  test('late confirmed rework counts while the original job remains in the score window', () => {
    const t = NOW - 20 * DAY
    const events = [...runEvents({ run: 'w1', arm: WRITER, dispatch: 'ctx_w', t }), rec('ctx_w', 'rework', { rounds: 1 }, t + 8 * DAY)]
    assert.equal(score(events).reward, 0.8)
  })
  test('a recent confirmed failure is objective immediately', () => {
    const fresh = score(runEvents({ run: 'w1', arm: WRITER, outcome: 'failure', t: NOW - 2 * HOUR }))
    assert.equal(fresh.weight, 1)
  })
  test('the latest outcome wins', () => {
    const events = [...runEvents({ run: 'w1', arm: WRITER, outcome: 'success' }), { type: 'outcome', t: NOW - DAY, run: 'w1', outcome: 'failure' }]
    assert.equal(score(events).reward, 0)
  })
  test('a "run" record creates a run the plugin never saw', () => {
    const events = [{ type: 'record', t: NOW - DAY, target: 'ctx_cli', kind: 'run', arm: WRITER, role: 'writer', level: 'L', outcome: 'success' }]
    const { observations: list, jobs } = observations(events, NOW)
    assert.equal(list.length, 0)
    assert.equal(jobs.get('ctx_cli').level, 'L')
  })
})

describe('imported history', () => {
  test('legacy scalar imports preserve the outcome while raw scorecards supply the reward', () => {
    const events = [
      { type: 'import', t: NOW, key: `ctx_1|run|${REVIEWER_OTHER}`, arm: REVIEWER_OTHER, role: 'reviewer', reward: 1, at: NOW, part: 1 },
      { type: 'import', t: NOW, key: `ctx_1|scorecard|${REVIEWER_OTHER}`, arm: REVIEWER_OTHER, role: 'reviewer', reward: 0.5, at: NOW, part: 1 }
    ]
    assert.equal(observations(events, NOW).observations[0].w, 0.25)
    const evidence = { rows: [{ dispatch: 'ctx_1', role: 'reviewer', card: { found: 1, falseAlarms: 0, missed: 1 } }] }
    const { observations: list, jobs } = observations(events, NOW, {}, evidence)
    assert.equal(jobs.size, 1)
    assert.equal(list.length, 1)
    assert.equal(list[0].r, 0.5)
    assert.equal(list[0].imported, true)
  })
})
