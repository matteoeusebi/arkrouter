// Regression coverage for missing windows, credit pace, history import.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { normalizeConfig } from '../src/core/config.mjs'
import { armsFor, historyEvents } from '../src/core/history.mjs'
import { carryForward, describePool, poolStates, reading } from '../src/core/quota.mjs'
import { cellTable, formatStatus, route, snapshot, status } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { ARMS, NO_SOURCES, NOW, testConfig } from './helpers.mjs'

const weekly = (pool, used, extra = {}) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca', ...extra })
const session = (pool, used, extra = {}) => reading({ pool, window: 'session', used, resetsAt: NOW + 2 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW - MINUTE, source: 'orca', ...extra })
const monthly = (pool, used, budget = 100) =>
  reading({ pool, window: 'monthly', used, resetsAt: Date.UTC(2027, 0, 1), windowMs: 31 * DAY, updatedAt: NOW - MINUTE, source: 'pi logs', extra: { spent: used * budget / 100, budget } })

/** The shipped defaults, without the test helper's opt-out of expected windows. */
function defaultConfig(overrides = {}) {
  const { config, errors } = normalizeConfig({ arms: ARMS, sources: NO_SOURCES, ...overrides }, '/home/test')
  if (errors.length) throw new Error(errors.join('; '))
  return config
}

describe('a window the source does not report is not required', () => {
  test('claude and codex with only a weekly reading are known, by default', () => {
    const config = defaultConfig()
    assert.deepEqual(config.quota.expect, {})
    const states = poolStates([weekly('claude', 65), weekly('codex', 40)], [], config.quota, NOW)
    for (const state of states) assert.notEqual(state.state, 'unknown', describePool(state))
  })
  test('a window reported before and missing now is carried forward, then unknown once stale', () => {
    const config = defaultConfig()
    const before = [session('claude', 30, { updatedAt: NOW - 2 * HOUR }), weekly('claude', 60, { updatedAt: NOW - 2 * HOUR })]
    const merged = carryForward(before, [weekly('claude', 65)], NOW)
    assert.equal(merged.length, 2)
    assert.equal(merged.find((r) => r.window === 'weekly').used, 65)
    const [state] = poolStates(merged, [], config.quota, NOW)
    assert.equal(state.state, 'unknown')
    assert.match(state.reason, /2.0 h old/)
  })
  test('a carried reading still fresh keeps counting', () => {
    const before = [session('claude', 99, { updatedAt: NOW - 2 * MINUTE })]
    const [state] = poolStates(carryForward(before, [weekly('claude', 10)], NOW), [], defaultConfig().quota, NOW)
    assert.equal(state.state, 'blocked')
  })
  test('readings older than eight days are let go', () => {
    const old = session('claude', 10, { updatedAt: NOW - 9 * DAY, resetsAt: NOW - 9 * DAY + HOUR })
    assert.deepEqual(carryForward([old], [weekly('claude', 10)], NOW).map((r) => r.window), ['weekly'])
  })
  test('stale and future readings stay unknown', () => {
    const quota = defaultConfig().quota
    const [stale] = poolStates([weekly('claude', 10, { updatedAt: NOW - 2 * DAY })], [], quota, NOW)
    assert.equal(stale.state, 'unknown')
    const [future] = poolStates([weekly('claude', 10, { updatedAt: NOW + HOUR })], [], quota, NOW)
    assert.equal(future.state, 'unknown')
  })
  test('an explicit expect still makes a missing window unknown', () => {
    const config = defaultConfig({ quota: { expect: { claude: ['session', 'weekly'] } } })
    const [state] = poolStates([weekly('claude', 10)], [], config.quota, NOW)
    assert.equal(state.state, 'unknown')
  })
})

describe('credits ahead of the month pace are paused, not exhausted', () => {
  // NOW is the 10th of a 31-day month: about 30 % elapsed.
  const credits = (used) => poolStates([monthly('credits:openai', used)], [], testConfig().quota, NOW)[0]
  test('36 % used at 30 % elapsed is paused', () => {
    const state = credits(36)
    assert.equal(state.state, 'paused')
    assert.match(describePool(state), /ahead of month pace, paused/)
    assert.doesNotMatch(describePool(state), /exhausted/)
  })
  test('at or above stopAt is stopped, by an estimate', () => {
    const state = credits(96)
    assert.equal(state.state, 'blocked')
    assert.match(describePool(state), /stopped by this estimate/)
  })
  test('a paused pool keeps the exhausted routing tier, and the table says paused', () => {
    const config = testConfig({ arms: [{ agent: 'pi', model: 'openai/gpt-test-1', effort: 'high' }], credits: { openai: 100 } })
    const snap = snapshot({ config, events: [], quota: { readings: [monthly('credits:openai', 36)] }, now: NOW })
    const result = route(snap, { role: 'writer', level: 'M' }, seededRandom(1))
    assert.equal(result.tier, 'exhausted')
    assert.match(result.warnings.join(' '), /exhausted or paused/)
    assert.equal(cellTable(snap, 'writer', 'M')[0].status, 'paused')
  })
  test('a paused pool goes after a pool with room', () => {
    const config = testConfig({
      arms: [{ agent: 'pi', model: 'openai/gpt-test-1', effort: 'high' }, { agent: 'codex', model: 'gpt-test-0', effort: 'high' }],
      credits: { openai: 100 }
    })
    const snap = snapshot({ config, events: [], quota: { readings: [monthly('credits:openai', 36), weekly('codex', 20)] }, now: NOW })
    assert.equal(route(snap, { role: 'writer', level: 'M' }, seededRandom(1)).agent, 'codex')
  })
})

describe('history rows are credited to the nearest arm', () => {
  const arms = testConfig({
    arms: [
      { agent: 'codex', model: 'gpt-test-1', effort: 'high' },
      { agent: 'codex', model: 'gpt-test-1', effort: 'medium' },
      { agent: 'claude', model: 'claude-test-1', effort: 'low' },
      { agent: 'claude', model: 'claude-test-1', effort: 'high' }
    ]
  }).arms
  const ids = (list) => list.map((arm) => arm.id).sort()
  test('the exact effort wins', () => {
    assert.deepEqual(ids(armsFor(arms, 'codex', 'gpt-test-1', 'high')), ['codex/gpt-test-1/high'])
  })
  test('no effort splits the row among every arm of that agent and model', () => {
    assert.deepEqual(ids(armsFor(arms, 'codex', 'gpt-test-1', null)), ['codex/gpt-test-1/high', 'codex/gpt-test-1/medium'])
  })
  test('an effort no arm has goes to the nearest one; a tie splits', () => {
    assert.deepEqual(ids(armsFor(arms, 'codex', 'gpt-test-1', 'low')), ['codex/gpt-test-1/medium'])
    assert.deepEqual(ids(armsFor(arms, 'codex', 'gpt-test-1', 'max')), ['codex/gpt-test-1/high'])
    assert.deepEqual(ids(armsFor(arms, 'claude', 'claude-test-1', 'medium')), ['claude/claude-test-1/high', 'claude/claude-test-1/low'])
  })
  test('a model not in the catalog is still skipped', () => {
    assert.deepEqual(armsFor(arms, 'codex', 'gpt-test-9', 'high'), [])
  })
  test('Italian and unknown efforts are imported with a level and a split weight', () => {
    const config = testConfig()
    const rows = [
      { dispatch: 'ctx_a', modello: 'gpt-test-1', sforzo: 'alto', stato: 'completed', ruolo: 'autore' },
      { dispatch: 'ctx_b', modello: 'gpt-test-1', sforzo: 'basso', stato: 'completed', ruolo: 'autore' },
      { dispatch: 'ctx_c', modello: 'claude-test-1', sforzo: '?', stato: 'failed', ruolo: 'autore' },
      { dispatch: 'ctx_d', modello: 'gpt-test-1', sforzo: 'massimo', stato: 'completed', ruolo: 'autore' }
    ]
    const { events, skipped } = historyEvents(rows, config, NOW)
    assert.equal(skipped.noArm, 0)
    const by = Object.fromEntries(events.map((event) => [event.key.split('|')[0], event]))
    assert.equal(by.ctx_a.arm, 'codex/gpt-test-1/high')
    assert.equal(by.ctx_a.level, 'L')
    assert.equal(by.ctx_b.arm, 'codex/gpt-test-1/high')
    assert.equal(by.ctx_b.level, 'S')
    assert.equal(by.ctx_c.arm, 'claude/claude-test-1/medium')
    assert.equal(by.ctx_c.level, undefined)
    assert.equal(by.ctx_d.arm, 'codex/gpt-test-1/high')
  })
})

describe('status shows the imported evidence', () => {
  test('rows and the summary count history entries', () => {
    const config = testConfig()
    const { events } = historyEvents(
      [
        { dispatch: 'ctx_a', modello: 'gpt-test-1', sforzo: 'alto', stato: 'completed', ruolo: 'autore' },
        { dispatch: 'ctx_b', modello: 'gpt-test-1', sforzo: 'alto', stato: 'failed', ruolo: 'autore' }
      ],
      config,
      NOW - DAY
    )
    const view = status(snapshot({ config, events, quota: { readings: [] }, now: NOW }), { role: 'writer', level: 'L' })
    const row = view.arms.find((r) => r.arm === 'codex/gpt-test-1/high')
    assert.equal(row.imported, 1)
    assert.equal(view.imported, 1)
    const text = formatStatus(view)
    assert.match(text, /1 of them without hook/)
    assert.match(text, /scored at a catalog arm without hook: 1/)
  })
})
