// Idea 1: a retry, or the second rework round of a job, goes one step stronger than the run before.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { reading } from '../src/core/quota.mjs'
import { formatRoute, route, routeEvent, snapshot } from '../src/core/router.mjs'
import { DAY, MINUTE, seededRandom } from '../src/core/util.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const LADDER = [
  { agent: 'codex', model: 'gpt-e', effort: 'medium', cost: 1 },
  { agent: 'codex', model: 'gpt-e', effort: 'high', cost: 2 },
  { agent: 'codex', model: 'gpt-e', effort: 'xhigh', cost: 3 },
  { agent: 'claude', model: 'claude-e', effort: 'medium', cost: 2 }
]
const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const fresh = [weekly('codex', 30), weekly('claude', 30)]
const snap = (config, events = [], readings = fresh) => snapshot({ config, events, quota: { readings }, now: NOW })
const config = testConfig({ arms: LADDER, learning: { explore: 0 } })
const job = (arm, dispatch = 'ctx_job1', outcome = 'failure') => runEvents({ run: `run_${dispatch}`, arm, dispatch, outcome })

/** Runs where `good` always succeeds and `bad` always fails. */
function history(good, bad) {
  const events = []
  for (let i = 0; i < 6; i++) {
    const done = NOW - (i + 3) * DAY
    events.push(...runEvents({ run: `run_g${i}`, arm: good, dispatch: `ctx_g${i}`, t: done }))
    events.push({ type: 'record', kind: 'findings', target: `ctx_g${i}`, reviewer: 'gemini/gemini-test-1/low', count: 1, t: done + DAY })
    events.push(...runEvents({ run: `run_b${i}`, arm: bad, dispatch: `ctx_b${i}`, outcome: 'failure', t: NOW - (i + 3) * DAY }))
  }
  return events
}

describe('escalation after a retry', () => {
  test('a retry of a medium run goes to the same model at high effort, not further', () => {
    const s = snap(config, job('codex/gpt-e/medium'))
    for (let seed = 1; seed <= 20; seed++) {
      const result = route(s, { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, seededRandom(seed))
      assert.equal(result.arm, 'codex/gpt-e/high')
      assert.equal(result.code, 'escalated')
      assert.equal(result.escalatedFrom, 'codex/gpt-e/medium')
      assert.match(result.score, /escalated after a retry: higher effort, one step up from codex\/gpt-e\/medium/)
    }
  })

  test('at the top effort, it moves to the best-scoring arm for the role and level', () => {
    const s = snap(config, [...history('claude/claude-e/medium', 'codex/gpt-e/xhigh'), ...job('codex/gpt-e/xhigh')])
    const result = route(s, { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, seededRandom(3))
    assert.equal(result.arm, 'claude/claude-e/medium')
    assert.equal(result.code, 'escalated')
    assert.match(result.score, /best score for writer M/)
  })

  test('never past the last step: the strongest arm is not escalated further', () => {
    const top = testConfig({ arms: [LADDER[2], LADDER[3]], learning: { explore: 0 } })
    const events = [...history('codex/gpt-e/xhigh', 'claude/claude-e/medium'), ...job('codex/gpt-e/xhigh')]
    const result = route(snap(top, events), { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, seededRandom(4))
    assert.notEqual(result.code, 'escalated')
    assert.ok(result.notes.some((note) => /no stronger step than codex\/gpt-e\/xhigh/.test(note)), result.notes.join('; '))
  })

  test('an exhausted or paused pool is still skipped', () => {
    const s = snap(config, job('codex/gpt-e/medium'), [weekly('codex', 99), weekly('claude', 30)])
    for (let seed = 1; seed <= 10; seed++) assert.equal(route(s, { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, seededRandom(seed)).pool, 'claude')
    const paused = [...job('codex/gpt-e/medium'), { type: 'record', t: NOW - MINUTE, target: 'codex', kind: 'limit', pool: 'codex', until: NOW + 30 * MINUTE }]
    assert.equal(route(snap(config, paused), { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, seededRandom(1)).pool, 'claude')
  })

  test('the first rework round is not escalated; the second is', () => {
    const base = job('codex/gpt-e/medium', 'ctx_job1', 'success')
    const first = route(snap(config, base), { role: 'writer', level: 'M', reworkOf: 'ctx_job1' }, seededRandom(2))
    assert.notEqual(first.code, 'escalated')
    assert.ok(first.notes.includes('first rework round: no escalation yet'))
    const logged = routeEvent(first, { reworkOf: 'ctx_job1' }, NOW - MINUTE, 'route_000000000aaa')
    assert.equal(logged.reworkOf, 'ctx_job1')
    const second = route(snap(config, [...base, logged]), { role: 'writer', level: 'M', reworkOf: 'ctx_job1' }, seededRandom(2))
    assert.equal(second.code, 'escalated')
    assert.equal(second.arm, 'codex/gpt-e/high')
  })

  test('a retry of an unknown job routes as usual, and says why', () => {
    const result = route(snap(config), { role: 'writer', level: 'M', retryOf: 'ctx_nobody' }, seededRandom(5))
    assert.notEqual(result.code, 'escalated')
    assert.match(formatRoute(result), /note: the arm of ctx_nobody is not known: no escalation/)
  })

  test('a route id works as the job, and the escalation is logged', () => {
    const routed = { type: 'route', t: NOW - 10 * MINUTE, route: 'route_00000000beef', arm: 'codex/gpt-e/medium', pool: 'codex', role: 'writer', level: 'M', reserved: 1.5 }
    const result = route(snap(config, [routed]), { role: 'writer', level: 'M', retryOf: 'route_00000000beef' }, seededRandom(6))
    assert.equal(result.arm, 'codex/gpt-e/high')
    const event = routeEvent(result, { retryOf: 'route_00000000beef' }, NOW, 'route_00000000cafe')
    assert.equal(event.code, 'escalated')
    assert.equal(event.escalatedFrom, 'codex/gpt-e/medium')
  })

  test('over MCP: reworkOf is read and escalates from the second round', async () => {
    const tmp = tempDir()
    const orca = { hooks: { on() {} }, events: { on() {} }, panels: { handle() {} }, host: { call: async () => ({}) }, storage: { get: async () => null, set: async () => {} }, log() {} }
    tmp.write('config.json', { arms: LADDER, sources: { orca: false, claudeCache: false, codexLogs: false, piLogs: false }, learning: { explore: 0 }, history: { orcaDb: 'off' } })
    const shift = Date.now() - NOW - DAY
    tmp.write('events.jsonl', job('codex/gpt-e/medium', 'ctx_job1', 'success').map((event) => JSON.stringify({ v: 1, ...event, t: event.t + shift })).join('\n') + '\n')
    const worker = createWorker(orca, { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' })
    try {
      await worker.ready
      const first = await worker.tools.route({ role: 'writer', level: 'M', reworkOf: 'ctx_job1' })
      assert.notEqual(first.data.code, 'escalated')
      const second = await worker.tools.route({ role: 'writer', level: 'M', reworkOf: 'ctx_job1' })
      assert.equal(second.data.code, 'escalated')
      assert.match(second.text, /\ncode: escalated\n/)
    } finally {
      await worker.stop()
      tmp.cleanup()
    }
  })
})
