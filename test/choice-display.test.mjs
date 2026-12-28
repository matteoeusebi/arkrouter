// Model and effort only from an id, and the panel reason beside a paused-skip code.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { reading } from '../src/core/quota.mjs'
import { observations } from '../src/core/rewards.mjs'
import { formatRoute, recentChoices, route, routeEvent, snapshot, verdictOf } from '../src/core/router.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { DAY, MINUTE, seededRandom } from '../src/core/util.mjs'
import { NOW, testConfig } from './helpers.mjs'

const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const SESSION = '00000000-0000-4000-8000-000000000005'
const OTHER = '00000000-0000-4000-8000-000000000006'
const DISPATCH = 'ctx_000000000102'

describe('score verdict on the route event', () => {
  test('drawn, best and trying come from the score line, not from a rule note', () => {
    assert.equal(verdictOf('score: writer M 0.50 (0 runs, 30 d): drawn.'), 'drawn')
    assert.equal(verdictOf('score: writer M 0.80 (4 runs, 30 d): best. Rule: codex pinned to gpt-6.2-sol.'), 'best')
    assert.equal(verdictOf('score: writer M 0.40 (1 runs, 30 d): trying: 1 runs so far.'), 'trying')
    assert.equal(verdictOf('score: writer M 0.40 (1 runs, 30 d): escalated after a retry: one step up.'), undefined)
  })

  test('paused-skip stays the stored code, and the verdict is stored beside it', () => {
    const config = testConfig()
    const readings = [weekly('codex', 10), weekly('claude', 99), weekly('gemini', 10), weekly('credits:anthropic', 1)]
    const snap = snapshot({ config, events: [], quota: { readings }, now: NOW })
    const seen = new Set()
    for (let seed = 1; seed <= 30; seed++) {
      const result = route(snap, { role: 'writer', level: 'M' }, seededRandom(seed))
      const text = formatRoute(result)
      assert.match(text, /code: /)
      const event = cleanEvent(routeEvent(result, {}, NOW, `route_seed_${seed}`))
      if (result.code === 'paused-skip') {
        assert.match(text, /code: paused-skip/)
        assert.equal(event.code, 'paused-skip')
        assert.ok(event.verdict === 'best' || event.verdict === 'drawn', event.verdict)
        assert.equal(event.skipped, true)
        seen.add(event.verdict)
      } else {
        assert.equal(event.code, result.code)
        assert.doesNotMatch(text, /verdict/)
      }
    }
    assert.ok(seen.size >= 1)
  })
})

describe('model and effort from an id', () => {
  const launch = { type: 'launch', t: NOW, run: 'run_status_1', agent: 'grok', session: SESSION, via: 'status' }

  test('a session record fills the row when that session id agrees', () => {
    const arms = new Map([[SESSION, { model: 'grok-4.7', effort: 'medium' }]])
    const [row] = recentChoices([launch], 50, null, arms)
    assert.equal(row.arm, 'grok/grok-4.7/medium')
    assert.equal(row.model, 'grok-4.7')
    assert.equal(row.effort, 'medium')
    assert.equal(row.unrouted, true)
  })

  test('no session record leaves the agent, and the row stays', () => {
    const [row] = recentChoices([launch])
    assert.equal(row.arm, 'grok')
    assert.equal(row.model, null)
    assert.equal(row.effort, null)
  })

  test('another launch with the same agent is not a source', () => {
    const other = { type: 'launch', t: NOW - 1000, run: 'run_other', agent: 'grok', session: OTHER, arm: 'grok/grok-4.7/high', model: 'grok-4.7', effort: 'high' }
    const [row] = recentChoices([other, launch])
    assert.equal(row.arm, 'grok')
  })

  test('a route chat or dispatch is who asked, not a source', () => {
    const asked = { type: 'route', t: NOW - 1000, route: 'route_1', arm: 'grok/grok-4.7/medium', code: 'paused-skip', dispatch: DISPATCH, chat: SESSION }
    const sameCaller = { ...launch, dispatch: DISPATCH, chat: SESSION }
    assert.equal(recentChoices([asked, sameCaller])[0].arm, 'grok')
    const clash = { type: 'route', t: NOW - 2000, route: 'route_2', arm: 'codex/gpt-6.2-sol/high', code: 'best', dispatch: DISPATCH, chat: SESSION }
    assert.equal(recentChoices([asked, clash, sameCaller])[0].arm, 'grok')
  })

  test('an alias session on the same run fills the row', () => {
    const alias = { type: 'alias', t: NOW - 500, run: launch.run, session: OTHER }
    const arms = new Map([[OTHER, { model: 'grok-4.7', effort: 'medium' }]])
    const [row] = recentChoices([launch, alias], 50, null, arms)
    assert.equal(row.arm, 'grok/grok-4.7/medium')
    assert.equal(row.model, 'grok-4.7')
    assert.equal(row.effort, 'medium')
  })

  test('a display model and effort do not change the pick at a fixed seed', () => {
    const config = testConfig({
      arms: [
        { agent: 'codex', model: 'gpt-test-1', effort: 'high', cost: 2 },
        { agent: 'codex', model: 'gpt-test-0', effort: 'high', cost: 1 }
      ]
    })
    const readings = [weekly('codex', 10)]
    const ask = { role: 'writer', level: 'M' }
    const pick = (events) => route(snapshot({ config, events, quota: { readings }, now: NOW }), ask, seededRandom(23)).arm
    const baseline = pick([])
    assert.equal(baseline, 'codex/gpt-test-0/high')
    const display = [
      { type: 'launch', t: NOW - 3 * DAY, run: 'run_display', agent: 'codex', model: 'gpt-test-1', effort: 'high', via: 'status' },
      { type: 'tag', t: NOW - 3 * DAY + 1000, run: 'run_display', role: 'writer', level: 'M' },
      { type: 'outcome', t: NOW - 3 * DAY + 60000, run: 'run_display', outcome: 'failure' }
    ]
    assert.equal(pick(display), baseline)
    assert.equal(observations(display, NOW, config.arms).observations.length, 0)
    const armed = display.map((event, index) => (index === 0 ? { ...event, arm: 'codex/gpt-test-1/high' } : event))
    assert.equal(observations(armed, NOW, config.arms).observations.length, 1)
    assert.equal(pick(armed), baseline)
  })

  test('an empty agent takes the session provider, and a model still shows without one', () => {
    const bare = { type: 'launch', t: NOW, run: 'run_000000000123', session: SESSION, via: 'status' }
    const named = recentChoices([bare], 50, null, new Map([[SESSION, { model: 'grok-4.7', effort: 'medium', agent: 'grok' }]]))[0]
    assert.equal(named.arm, 'grok/grok-4.7/medium')
    assert.equal(named.model, 'grok-4.7')
    assert.equal(named.effort, 'medium')
    const unnamed = recentChoices([bare], 50, null, new Map([[SESSION, { model: 'grok-4.7', effort: 'medium' }]]))[0]
    assert.equal(unnamed.arm, '')
    assert.equal(unnamed.model, 'grok-4.7')
    assert.equal(unnamed.effort, 'medium')
  })

  test('a session record that disagrees with itself is unknown', () => {
    const arms = new Map([[SESSION, null]])
    assert.equal(recentChoices([launch], 50, null, arms)[0].arm, 'grok')
  })

  test('a stored arm is kept, and a different agent on the same chat is not borrowed', () => {
    const stored = { ...launch, arm: 'grok/grok-4.7/low', model: 'grok-4.7', effort: 'low' }
    assert.equal(recentChoices([stored])[0].arm, 'grok/grok-4.7/low')
    const chat = '00000000-0000-4000-8000-000000000001'
    const foreign = { type: 'route', t: NOW - 1000, route: 'route_c', arm: 'codex/gpt-6.2-sol/high', code: 'best', chat }
    const mine = { ...launch, chat }
    assert.equal(recentChoices([foreign, mine])[0].arm, 'grok')
  })

  test('an old paused-skip event has no verdict and still renders as a route row', () => {
    const old = { type: 'route', t: NOW, route: 'route_old', arm: 'grok/grok-4.7/medium', role: 'writer', level: 'M', code: 'paused-skip' }
    const [row] = recentChoices([old])
    assert.equal(row.code, 'paused-skip')
    assert.equal(row.verdict, null)
    assert.equal(row.skipped, false)
    assert.equal(cleanEvent({ type: 'route', t: NOW, route: 'route_old', arm: 'grok/grok-4.7/medium', verdict: 'drawn', code: 'paused-skip' }).verdict, 'drawn')
    assert.equal(cleanEvent({ type: 'route', t: NOW, route: 'route_old', arm: 'a/b/c', verdict: 'guessed' }).verdict, undefined)
  })
})
