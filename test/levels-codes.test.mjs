// Idea 4: forbidden picks per level. Idea 6: a fixed reason code on every route.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { normalizeConfig } from '../src/core/config.mjs'
import { reading } from '../src/core/quota.mjs'
import { cellTable, CODES, formatRoute, recentRoutes, route, routeEvent, snapshot, status } from '../src/core/router.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { DAY, MINUTE, seededRandom } from '../src/core/util.mjs'
import { ARMS, NOW, testConfig } from './helpers.mjs'

const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const known = [weekly('codex', 30), weekly('claude', 30), weekly('gemini', 30), weekly('credits:anthropic', 1)]
const snap = (config, readings = known, events = []) => snapshot({ config, events, quota: { readings }, now: NOW })

describe('forbidden picks per level', () => {
  const config = testConfig({ levels: { L: { minEffort: 'high' }, S: { deny: ['codex/gpt-test-0/high', 'codex/gpt-test-1/high'] } } })

  test('level L never gets an effort below high', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const result = route(snap(config), { role: 'writer', level: 'L' }, seededRandom(seed))
      assert.equal(result.effort, 'high', result.arm)
      assert.notEqual(result.code, 'forbidden-fallback')
    }
  })

  test('level S never gets a denied arm, other levels may', () => {
    const readings = [weekly('codex', 10), weekly('claude', 60), weekly('gemini', 60), weekly('credits:anthropic', 60)]
    assert.ok(!route(snap(config, readings), { role: 'writer', level: 'S' }, seededRandom(1)).arm.startsWith('codex/'))
    assert.equal(route(snap(config, readings), { role: 'writer', level: 'M' }, seededRandom(1)).agent, 'codex')
  })

  test('a forbidden arm beats nothing: used only when no other is left, and the reason says so', () => {
    const only = testConfig({ arms: [{ agent: 'claude', model: 'claude-test-1', effort: 'medium' }], levels: { L: { minEffort: 'high' } } })
    const result = route(snap(only), { role: 'writer', level: 'L' }, seededRandom(1))
    assert.equal(result.arm, 'claude/claude-test-1/medium')
    assert.equal(result.code, 'forbidden-fallback')
    const text = formatRoute(result)
    assert.match(text, /level L forbids every allowed arm \(level L needs effort high or more\): using one anyway/)
    assert.match(text, /warning: only arms that level L forbids are left: using one/)
  })

  test('a forbidden arm in a fresh pool loses to an allowed arm in a used-up pool', () => {
    const two = testConfig({ quota: { stopAt: 80 }, arms: [{ agent: 'claude', model: 'claude-test-1', effort: 'medium' }, { agent: 'codex', model: 'gpt-test-1', effort: 'high' }], levels: { L: { minEffort: 'high' } } })
    const result = route(snap(two, [weekly('codex', 90), weekly('claude', 10)]), { role: 'writer', level: 'L' }, seededRandom(2))
    assert.equal(result.arm, 'codex/gpt-test-1/high')
    assert.equal(result.code, 'exhausted-fallback')
  })

  test('the scores table marks forbidden arms', () => {
    const rows = cellTable(snap(config), 'writer', 'L')
    assert.equal(rows.find((row) => row.arm === 'claude/claude-test-1/medium').status, 'forbidden')
    assert.notEqual(rows.find((row) => row.arm === 'codex/gpt-test-1/high').status, 'forbidden')
  })

  test('config problems are reported and dropped', () => {
    const { config: checked, errors } = normalizeConfig({ arms: ARMS, levels: { XL: {}, L: { minEffort: 'huge', other: 1 }, S: { deny: ['nobody/model/high', 7] } } }, '/h')
    const text = errors.join(' | ')
    assert.match(text, /levels.XL: levels are S, M and L/)
    assert.match(text, /levels.L.minEffort must be one of/)
    assert.match(text, /levels.L.other is not a setting/)
    assert.match(text, /levels.S.deny: nobody\/model\/high is not in the catalog/)
    assert.deepEqual(checked.levels.L, {})
    assert.deepEqual(checked.levels.S.deny, ['nobody/model/high'])
    assert.deepEqual(normalizeConfig({ arms: ARMS }, '/h').config.levels, {})
  })
})

describe('reason codes', () => {
  const base = testConfig({ learning: { explore: 0 }, rules: { lastResort: ['gemini'], fixed: [{ automation: 'nightly', arm: 'claude/claude-test-1/medium' }] } })
  const one = (config, readings, input = {}, seed = 1) => route(snap(config, readings), { role: 'writer', level: 'M', ...input }, seededRandom(seed)).code

  test('every code is one of the fixed list', () => {
    for (const code of ['pinned', 'best', 'exploring', 'escalated', 'last-resort', 'quota-unknown', 'paused-skip', 'exhausted-fallback', 'forbidden-fallback']) assert.ok(CODES.includes(code))
  })
  test('best, pinned, last-resort, quota-unknown, paused-skip, exhausted-fallback', () => {
    assert.equal(one(base, known), 'best')
    assert.equal(one(base, known, { automation: 'nightly' }), 'pinned')
    assert.equal(one(base, [weekly('codex', 99), weekly('claude', 99), weekly('credits:anthropic', 99), weekly('gemini', 10)]), 'last-resort')
    assert.equal(one(base, []), 'quota-unknown')
    assert.equal(one(base, [weekly('codex', 99), weekly('claude', 20), weekly('gemini', 10), weekly('credits:anthropic', 1)]), 'paused-skip')
    assert.equal(one(testConfig({ quota: { stopAt: 80 } }), [weekly('codex', 90), weekly('claude', 90), weekly('gemini', 90), weekly('credits:anthropic', 90)]), 'exhausted-fallback')
  })
  test('an unmeasured arm is not tried without a follow-up reviewer', () => {
    const explore = testConfig({ learning: { explore: 1 } })
    assert.equal(one(explore, known), 'best')
  })

  test('the code is printed, logged, kept by the store and listed in status', () => {
    const result = route(snap(base), { role: 'writer', level: 'M' }, seededRandom(1))
    assert.match(formatRoute(result), /\ncode: best$/m)
    const event = routeEvent(result, {}, NOW, 'route_0000000000a1')
    assert.equal(cleanEvent(event).code, 'best')
    const view = status(snap(base, known, [event]))
    assert.equal(view.recent[0].code, 'best')
    assert.equal(recentRoutes([event, { ...event, t: NOW + 1, route: 'route_0000000000a2', code: 'escalated' }])[0].code, 'escalated')
  })
})
