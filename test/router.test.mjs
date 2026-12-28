// route, record and status over a small catalog with synthetic quota readings.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { familyOf, parseArmId } from '../src/core/arms.mjs'
import { reading } from '../src/core/quota.mjs'
import { formatRoute, formatStatus, recordEvent, route, routeEvent, RouteError, snapshot, status } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { NOW, runEvents, testConfig } from './helpers.mjs'

const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const snap = (config, readings, events = []) => snapshot({ config, events, quota: { readings }, now: NOW })

describe('route', () => {
  const config = testConfig({ rules: { lastResort: ['gemini'] } })
  test('two reason lines: fuel and score', () => {
    const result = route(snap(config, [weekly('codex', 40), weekly('claude', 40)]), { role: 'writer', level: 'M' }, seededRandom(1))
    assert.match(result.flags, /^--agent \S+ --model \S+ --effort \S+$/)
    const lines = formatRoute(result).split('\n')
    assert.ok(lines[1].startsWith('quota: '))
    assert.ok(lines[2].startsWith('score: writer M '))
  })
  test('pools with known quota come before unknown ones', () => {
    const s = snap(config, [weekly('codex', 40), weekly('claude', 40)])
    for (let seed = 1; seed <= 40; seed++) {
      const result = route(s, { role: 'writer', level: 'M' }, seededRandom(seed))
      assert.ok(['codex', 'claude'].includes(result.pool), result.arm)
      assert.equal(result.tier, 'main')
    }
  })
  test('an exhausted pool is skipped while another has room', () => {
    const s = snap(config, [weekly('codex', 98), weekly('claude', 40)])
    for (let seed = 1; seed <= 20; seed++) assert.equal(route(s, { role: 'writer', level: 'M' }, seededRandom(seed)).pool, 'claude')
  })
  test('stops at 95% even if the configured threshold is higher', () => {
    const only = testConfig({ arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }], quota: { stopAt: 100 } })
    assert.throws(() => route(snap(only, [weekly('codex', 95)]), { role: 'writer', level: 'M' }, seededRandom(2)),
      { code: 'quota_stopped' })
  })

  test('defers a pool by its tightest window and keeps it when no other known pool fits', () => {
    const config = testConfig({
      arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }, { agent: 'claude', model: 'claude-test-1', effort: 'high' }],
      order: ['codex/gpt-test-1/high', 'claude/claude-test-1/high'],
      learning: { pacePenalty: 0 }
    })
    const session = reading({ pool: 'codex', window: 'session', used: 38, resetsAt: NOW + 4 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW, source: 'orca' })
    const input = { role: 'writer', level: 'M' }
    const result = route(snap(config, [session, weekly('codex', 40), weekly('claude', 50)]), input, seededRandom(2))
    assert.equal(result.pool, 'claude')
    assert.match(formatRoute(result), /pace rule changed the pick from codex/)
    const fallback = route(snap(config, [session, weekly('codex', 40), weekly('claude', 95)]), input, seededRandom(2))
    assert.equal(fallback.pool, 'codex')
    assert.match(formatRoute(fallback), /ahead of pace, use sparingly/)
    assert.equal(routeEvent(result, input, NOW, 'route_000000000001').policy, 2)
  })
  test('defers main pools ahead of pace within +15 so under-pace Gemini goes first', () => {
    const paceConfig = testConfig({
      arms: [
        { agent: 'claude', model: 'claude-test-1', effort: 'high' },
        { agent: 'codex', model: 'gpt-test-1', effort: 'high' },
        { agent: 'grok', model: 'grok-test-1', effort: 'medium' },
        { agent: 'gemini', model: 'gemini-test-1', effort: 'medium' }
      ],
      rules: { lastResort: ['gemini'] },
      order: ['grok/grok-test-1/medium', 'codex/gpt-test-1/high', 'claude/claude-test-1/high', 'gemini/gemini-test-1/medium'],
      learning: { pacePenalty: 0 }
    })
    // Weekly elapsed is 4/7 (57.14%): claude 100%, codex +2 (59%), grok +11 (68%), gemini -14 (43%) and 5h -15 (5%/20%).
    const geminiSession = reading({ pool: 'gemini', window: 'session', used: 5, resetsAt: NOW + 4 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW - MINUTE, source: 'orca' })
    const s = snap(paceConfig, [weekly('claude', 100), weekly('codex', 59), weekly('grok', 68), weekly('gemini', 43), geminiSession])
    for (const role of ['writer', 'verifier']) {
      const result = route(s, { role, level: 'M' }, seededRandom(2))
      assert.equal(result.agent, 'gemini')
      assert.equal(result.pool, 'gemini')
      assert.deepEqual([...result.paceDeferred].sort(), ['codex', 'grok'])
      assert.deepEqual(result.paceStopped, ['claude'])
      assert.match(formatRoute(result), /pace rule: deferred codex, grok \(ahead of pace\)/)
      assert.match(formatRoute(result), /pace rule changed the pick from grok\/grok-test-1\/medium to gemini\/gemini-test-1\/medium/)
    }
  })
  test('keeps Gemini as last resort on pace parity', () => {
    const paceConfig = testConfig({
      arms: [
        { agent: 'claude', model: 'claude-test-1', effort: 'high' },
        { agent: 'codex', model: 'gpt-test-1', effort: 'high' },
        { agent: 'grok', model: 'grok-test-1', effort: 'medium' },
        { agent: 'gemini', model: 'gemini-test-1', effort: 'medium' }
      ],
      rules: { lastResort: ['gemini'] },
      order: ['grok/grok-test-1/medium', 'codex/gpt-test-1/high', 'claude/claude-test-1/high', 'gemini/gemini-test-1/medium'],
      learning: { pacePenalty: 0 }
    })
    const geminiUnder5h = reading({ pool: 'gemini', window: 'session', used: 5, resetsAt: NOW + 4 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW - MINUTE, source: 'orca' })
    // Parity when main pools and Gemini are all at or under pace.
    const underParity = snap(paceConfig, [weekly('claude', 100), weekly('codex', 43), weekly('grok', 43), weekly('gemini', 43), geminiUnder5h])
    // Parity when main pools and Gemini are all ahead of pace within +15.
    const aheadParity = snap(paceConfig, [weekly('claude', 100), weekly('codex', 59), weekly('grok', 68), weekly('gemini', 62)])
    for (const s of [underParity, aheadParity]) {
      for (const role of ['writer', 'verifier']) {
        const result = route(s, { role, level: 'M' }, seededRandom(2))
        assert.notEqual(result.agent, 'gemini')
        assert.equal(result.tier, 'main')
        assert.deepEqual(result.paceDeferred, [])
      }
    }
  })
  test('last resort only when the main pools are exhausted', () => {
    const result = route(snap(config, [weekly('codex', 99), weekly('claude', 99), weekly('credits:anthropic', 5)].filter(Boolean)), { role: 'writer', level: 'M' }, seededRandom(3))
    assert.notEqual(result.agent, 'gemini')
    const all = route(snap(testConfig({ arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }, { agent: 'gemini', model: 'gemini-test-1', effort: 'low' }], rules: { lastResort: ['gemini'] } }), [weekly('codex', 99)]), { role: 'writer', level: 'M' }, seededRandom(4))
    assert.equal(all.agent, 'gemini')
    assert.equal(all.tier, 'last-resort-unknown')
  })
  test('a reviewer never shares the writer’s family', () => {
    const events = runEvents({ run: 'r1', arm: 'claude/claude-test-1/medium', dispatch: 'ctx_writer1' })
    const s = snap(config, [weekly('codex', 40), weekly('claude', 10)], events)
    for (let seed = 1; seed <= 20; seed++) {
      const result = route(s, { role: 'reviewer', level: 'M', after: 'ctx_writer1' }, seededRandom(seed))
      assert.notEqual(familyOf(parseArmId(result.arm)), 'anthropic')
      assert.equal(result.secondCheck, true)
    }
  })
  test('a dry run reserves nothing; a real one reserves by level', () => {
    const s = snap(config, [weekly('codex', 40), weekly('claude', 40)])
    const result = route(s, { role: 'writer', level: 'L' }, seededRandom(5))
    assert.equal(routeEvent(result, { dryRun: true }, NOW, 'x'), null)
    const event = routeEvent(result, {}, NOW, 'rt_1')
    assert.equal(event.reserved, config.quota.reserve.L)
    const after = snap(config, [weekly('codex', 40), weekly('claude', 40)], [event])
    assert.equal(after.poolByName.get(result.pool).reserved, config.quota.reserve.L)
  })
  test('no arms is a clear error', () => {
    assert.throws(() => route(snap(testConfig({ arms: [] }), []), {}, seededRandom(1)), (error) => error instanceof RouteError && error.code === 'no_arms')
  })
})

describe('record', () => {
  test('owner verdicts only from the command line', () => {
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'approve' }, 'mcp', NOW), (error) => error.code === 'owner_only')
    assert.equal(recordEvent({ target: 'ctx_1', kind: 'approve' }, 'cli', NOW).source, 'owner')
  })
  test('scorecards need whole numbers', () => {
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'scorecard', found: -1, falseAlarms: 0 }, 'mcp', NOW), (error) => error.code === 'bad_numbers')
    const event = recordEvent({ target: 'ctx_1', kind: 'scorecard', found: 3, falseAlarms: 1 }, 'mcp', NOW)
    assert.deepEqual([event.found, event.falseAlarms, event.missed], [3, 1, 0])
  })
  test('unknown kinds and empty targets are refused', () => {
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'bonus' }, 'cli', NOW), (error) => error.code === 'bad_kind')
    assert.throws(() => recordEvent({ target: ' ', kind: 'rework', rounds: 1 }, 'cli', NOW), (error) => error.code === 'bad_target')
  })
})

describe('status', () => {
  test('pools, a score table and run counts', () => {
    const events = [...runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high' }), ...runEvents({ run: 'r2', arm: 'codex/gpt-test-1/high', outcome: null, t: NOW - HOUR })]
    const view = status(snap(testConfig(), [weekly('codex', 40)], events))
    assert.equal(view.arms.length, 5)
    assert.equal(view.runs, 2)
    assert.equal(view.finished, 1)
    assert.ok(view.pools.some((pool) => pool.pool === 'codex' && pool.state !== 'unknown'))
    assert.match(formatStatus(view), /jobs seen: 2, with an outcome: 1/)
  })
})
