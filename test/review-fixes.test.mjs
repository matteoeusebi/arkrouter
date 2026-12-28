// Regression tests for routing and worker integration.
import { strict as assert } from 'node:assert'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { parseLimitMessage } from '../src/core/limits.mjs'
import { creditAlerts, creditReadings, reading } from '../src/core/quota.mjs'
import { buildReport, formatReport, shadowSummary } from '../src/core/report.mjs'
import { buildRuns, rewardOf } from '../src/core/rewards.mjs'
import { retryEvent, route, routeEvent, routeWithShadow, snapshot } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { main } from '../bin/arkrouter.mjs'
import { createWorker, statusBarFor } from '../src/worker/main.mjs'
import { ARMS, NO_SOURCES, NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const LADDER = [
  { agent: 'codex', model: 'gpt-e', effort: 'medium', cost: 1 },
  { agent: 'codex', model: 'gpt-e', effort: 'high', cost: 2 },
  { agent: 'codex', model: 'gpt-e', effort: 'xhigh', cost: 3 },
  { agent: 'claude', model: 'claude-e', effort: 'medium', cost: 2 }
]
const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const READINGS = [weekly('codex', 30), weekly('claude', 30)]
const ladder = testConfig({ arms: LADDER, learning: { explore: 0 } })
const snapOf = (events, config = ladder, readings = READINGS) => snapshot({ config, events, quota: { readings }, now: NOW })
/** The route event and the link a routed worker leaves in the log. */
function routed(snap, input, id, run, dispatch, t) {
  const result = route(snap, input, seededRandom(1))
  const event = { ...routeEvent(result, input, t, id) }
  return { result, events: [event, { type: 'link', t: t + 1000, route: id, run, dispatch, arm: result.arm, pool: event.pool, same: true }] }
}

const SOURCES_OFF = { orca: false, claudeCache: false, codexLogs: false, piLogs: false }
test('a failed worker refresh preserves the last confirmed installed list', async (t) => {
  const tmp = tempDir()
  t.after(() => tmp.cleanup())
  tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
  let installed = ['claude']
  const worker = createWorker(fakeOrca(), { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' },
    { lookupModels: async () => ({ installed }) })
  try {
    await worker.ready
    installed = null
    const route = () => worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
    assert.equal((await route()).data.agent, 'claude')
    installed = []
    await assert.rejects(route, (error) => error.code === 'no_arms')
  } finally { await worker.stop() }
})

const fakeOrca = () => ({ hooks: { on() {} }, events: { on() {} }, panels: { handle() {} }, host: { call: async () => ({}) }, storage: { get: async () => null, set: async () => {} }, log() {} })

describe('finding 1: the plugin sees a pause written by the command line at once', () => {
  test('a pause and its end, both written to the log by another process, change the next MCP route', async () => {
    const tmp = tempDir()
    tmp.write('config.json', {
      arms: [
        { agent: 'codex', model: 'gpt-r', effort: 'high', cost: 1 },
        { agent: 'claude', model: 'claude-r', effort: 'medium', cost: 1 }
      ],
      rules: { lastResort: ['claude'] },
      sources: SOURCES_OFF,
      learning: { explore: 0 },
      history: { orcaDb: 'off' }
    })
    const worker = createWorker(fakeOrca(), { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' })
    const cli = (event) => appendFileSync(path.join(tmp.dir, 'events.jsonl'), JSON.stringify({ v: 1, ...event }) + '\n')
    try {
      await worker.ready
      const before = await worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
      assert.match(before.data.arm, /^codex\//)
      const now = Date.now()
      cli({ type: 'record', t: now, target: 'codex', kind: 'limit', pool: 'codex', until: now + 30 * 60000, parsed: true, source: 'cli' })
      const paused = await worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
      assert.match(paused.data.arm, /^claude\//)
      const status = await worker.tools.status({})
      assert.ok(status.data.pools.some((pool) => pool.pool === 'codex' && pool.state === 'paused'))
      cli({ type: 'record', t: now + 1, target: 'codex', kind: 'limit', pool: 'codex', until: now + 1, parsed: true, source: 'cli' })
      const open = await worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
      assert.match(open.data.arm, /^codex\//)
    } finally {
      await worker.stop()
      tmp.cleanup()
    }
  })
})

describe('finding 2: one job climbs at most one step', () => {
  test('a retry of the escalated retry stays one step above the first run', () => {
    const t0 = NOW - 2 * DAY
    const base = runEvents({ run: 'run_job1', arm: 'codex/gpt-e/medium', dispatch: 'ctx_job1', outcome: 'failure', t: t0 })
    const first = routed(snapOf(base), { role: 'writer', level: 'M', retryOf: 'ctx_job1' }, 'route_r1', 'run_r1', 'ctx_r1', t0 + DAY)
    assert.equal(first.result.arm, 'codex/gpt-e/high')
    const events = [...base, ...first.events, ...runEvents({ run: 'run_r1', arm: 'codex/gpt-e/high', dispatch: 'ctx_r1', outcome: 'failure', t: t0 + DAY + 2000 })]
    for (const id of ['ctx_r1', 'run_r1', 'route_r1']) {
      const again = route(snapOf(events), { role: 'writer', level: 'M', retryOf: id }, seededRandom(2))
      assert.equal(again.arm, 'codex/gpt-e/high', `retry of ${id}`)
      assert.equal(again.escalatedFrom, 'codex/gpt-e/medium')
    }
  })
})

describe('finding 3: rework rounds count by job, not by id spelling', () => {
  test('a second round named by the run id escalates after a first named by the dispatch id', () => {
    const t0 = NOW - 2 * DAY
    const base = runEvents({ run: 'run_original', arm: 'codex/gpt-e/medium', dispatch: 'ctx_original', outcome: 'success', t: t0 })
    const first = routed(snapOf(base), { role: 'writer', level: 'M', reworkOf: 'ctx_original' }, 'route_w1', 'run_w1', 'ctx_w1', t0 + DAY)
    assert.notEqual(first.result.code, 'escalated')
    const second = route(snapOf([...base, ...first.events]), { role: 'writer', level: 'M', reworkOf: 'run_original' }, seededRandom(3))
    assert.equal(second.code, 'escalated')
    assert.equal(second.escalatedFrom, 'codex/gpt-e/medium')
  })
})

describe('finding 4: a retry named by route id records the run it started', () => {
  test('the linked run gets a retry annotation without an automatic penalty', () => {
    const t0 = NOW - 3 * DAY
    const run = runEvents({ run: 'run_x', arm: 'codex/gpt-e/medium', dispatch: 'ctx_x', outcome: 'success', t: t0 + 2000 })
    const link = { type: 'link', t: t0 + 1000, route: 'route_x', run: 'run_x', dispatch: 'ctx_x', arm: 'codex/gpt-e/medium', same: true }
    const retried = retryEvent({ retryOf: 'route_x' }, { retryOf: 'route_x' }, t0 + DAY, 'cli')
    const index = buildRuns([link, ...run, retried])
    const reward = rewardOf(index.runs.get('run_x'), index, NOW, ladder.arms)
    assert.equal(reward, null)
  })
})

describe('finding 8: an outcome recorded on a route id is one run, linked or not', () => {
  const t0 = NOW - 2 * DAY
  const config = testConfig({ arms: LADDER, learning: { explore: 0 }, shadow: { config: { learning: { explore: 0.5 } } } })
  const routeEv = { type: 'route', t: t0, route: 'route_m', arm: 'codex/gpt-e/medium', pool: 'codex', role: 'writer', level: 'M', tier: 'main', code: 'best', shadowArm: 'claude/claude-e/medium', shadowCode: 'best' }
  const manual = { type: 'record', t: t0 + HOUR, target: 'route_m', kind: 'run', arm: 'codex/gpt-e/medium', role: 'writer', level: 'M', outcome: 'success', source: 'cli' }
  test('without a link, the shadow summary sees the outcome', () => {
    const summary = shadowSummary(snapOf([routeEv, manual], config), NOW - 7 * DAY)
    assert.equal(summary.outcomes.different.success, 1)
    assert.equal(summary.outcomes.different.open, 0)
  })
  test('with a link and an automatic outcome later, the report counts one finish without scoring it', () => {
    const later = [{ type: 'link', t: t0 + 2 * HOUR, route: 'route_m', run: 'run_m', dispatch: 'ctx_m', arm: 'codex/gpt-e/medium', same: true }, ...runEvents({ run: 'run_m', arm: 'codex/gpt-e/medium', dispatch: 'ctx_m', outcome: 'success', t: t0 + 2 * HOUR })]
    const snap = snapOf([routeEv, manual, ...later], config)
    const report = buildReport(snap, { days: 7 })
    assert.equal(report.outcomes.success, 1)
    assert.equal(snap.observationCount, 0)
  })
})

describe('finding 5: the shadow judges credits against its own budget', () => {
  test('60 dollars spent is paused against 100 but ok against 1000', () => {
    const arms = [
      { agent: 'claude', model: 'claude-c', effort: 'medium', cost: 1 },
      { agent: 'pi', model: 'openai/gpt-c', effort: 'medium', cost: 1 }
    ]
    const config = testConfig({ arms, credits: { openai: 100 }, learning: { explore: 0 }, shadow: { config: { credits: { openai: 1000 } } } })
    const readings = [weekly('claude', 100), ...creditReadings({ openai: 60 }, config.credits, NOW - MINUTE)]
    const result = routeWithShadow(snapOf([], config, readings), { role: 'writer', level: 'M', dryRun: true }, seededRandom(5))
    assert.equal(result.code, 'exhausted-fallback')
    assert.equal(result.shadow.arm, 'pi/openai/gpt-c/medium')
    assert.equal(result.shadow.code, 'paused-skip')
  })
})

describe('finding 6: the log is read far enough back for the shadow window', () => {
  test('codex wins in the shadow on runs 45 days old, from the command line and the plugin', async () => {
    const tmp = tempDir()
    tmp.write('config.json', {
      arms: [
        { agent: 'claude', model: 'claude-w', effort: 'medium', cost: 1 },
        { agent: 'codex', model: 'gpt-w', effort: 'high', cost: 1 }
      ],
      sources: SOURCES_OFF,
      learning: { explore: 0, cutoffDays: 30 },
      history: { orcaDb: 'off' },
      shadow: { config: { learning: { cutoffDays: 90, halfLifeDays: 365 } } }
    })
    const old = Date.now() - 45 * DAY
    const lines = []
    for (let i = 0; i < 30; i++) {
      lines.push(...runEvents({ run: `run_c${i}`, arm: 'codex/gpt-w/high', dispatch: `ctx_c${i}`, t: old + i * MINUTE }))
      lines.push(...runEvents({ run: `run_l${i}`, arm: 'claude/claude-w/medium', dispatch: `ctx_l${i}`, outcome: 'failure', t: old + i * MINUTE }))
    }
    tmp.write('events.jsonl', lines.map((event) => JSON.stringify({ v: 1, ...event })).join('\n') + '\n')
    const env = { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' }
    const io = { out() {}, err() {} }
    const worker = createWorker(fakeOrca(), env)
    try {
      for (let i = 0; i < 6; i++) assert.equal(await main(['route', '--caller', 'Tester', '--no-live', '--role', 'writer', '--level', 'M'], io, env), 0)
      const logged = readFileSync(path.join(tmp.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line)).filter((event) => event.type === 'route')
      assert.deepEqual(logged.map((event) => event.shadowArm), Array(6).fill('codex/gpt-w/high'))
      await worker.ready
      for (let i = 0; i < 6; i++) {
        const result = await worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
        assert.equal(result.data.shadow.arm, 'codex/gpt-w/high')
      }
    } finally {
      await worker.stop()
      tmp.cleanup()
    }
  })
})

describe('finding 7: a reset clock time honours its time zone and the change to summer time', () => {
  const inRome = (fn) => {
    const before = process.env.TZ
    process.env.TZ = 'Europe/Rome'
    try {
      fn()
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  }
  test('"3pm UTC" is 15:00 UTC, not 15:00 in Rome', () =>
    inRome(() => {
      const now = Date.UTC(2026, 11, 10, 10, 0)
      assert.equal(parseLimitMessage('Usage limit reached, resets at 3pm UTC', now, 60).until, Date.UTC(2026, 11, 10, 15, 0))
      assert.equal(parseLimitMessage('Rate limit: try again at 15:30 GMT', now, 60).until, Date.UTC(2026, 11, 10, 15, 30))
    }))
  test('a named zone in brackets is read in that zone', () =>
    inRome(() => {
      const now = Date.UTC(2026, 11, 10, 10, 0)
      // New York is UTC-5 in December.
      assert.equal(parseLimitMessage('Claude usage limit reached. Your limit will reset at 3pm (America/New_York).', now, 60).until, Date.UTC(2026, 11, 10, 20, 0))
    }))
  test('"3pm" after 15:00 on 28 March is 15:00 of 29 March, summer time', () =>
    inRome(() => {
      // 15:30 in Rome on 28 March 2026 (UTC+1); the clocks go forward that night.
      const now = Date.UTC(2026, 2, 28, 14, 30)
      assert.equal(parseLimitMessage('Usage limit reached, resets at 3pm', now, 60).until, Date.UTC(2026, 2, 29, 13, 0))
    }))
  test('a plain clock time is still local', () =>
    inRome(() => {
      const now = Date.UTC(2026, 11, 10, 10, 0)
      assert.equal(parseLimitMessage('Usage limit reached, resets at 3pm', now, 60).until, Date.UTC(2026, 11, 10, 14, 0))
    }))
})

describe('finding 9: the report counts skips and fallbacks whatever code won', () => {
  const arms = [
    { agent: 'codex', model: 'gpt-s', effort: 'high', cost: 1 },
    { agent: 'claude', model: 'claude-s', effort: 'medium', cost: 1 }
  ]
  test('a last-resort pick after a used-up pool counts as a skip', () => {
    const config = testConfig({ arms, rules: { lastResort: ['claude'] }, learning: { explore: 0 } })
    const snap = snapOf([], config, [weekly('codex', 100), weekly('claude', 30)])
    const result = route(snap, { role: 'writer', level: 'M' }, seededRandom(1))
    assert.equal(result.code, 'last-resort')
    const report = buildReport(snapOf([routeEvent(result, {}, NOW - HOUR, 'route_s1')], config), { days: 7 })
    assert.equal(report.skipped, 1)
  })
  test('a route launched on a used-up pool counts as a fallback even when another code won', () => {
    const config = testConfig({ arms, learning: { explore: 0 } })
    const event = { type: 'route', t: NOW - HOUR, route: 'route_s2', arm: 'codex/gpt-s/high', pool: 'codex', role: 'writer', level: 'M', tier: 'exhausted', code: 'pinned' }
    assert.equal(buildReport(snapOf([event], config), { days: 7 }).fellBack, 1)
  })
})

describe('finding 10: the report tells a pause from its end', () => {
  test('an unlock reads as a pause ended, in English and Italian', () => {
    const config = testConfig({ arms: LADDER })
    const t = NOW - 2 * HOUR
    const events = [
      { type: 'record', t, target: 'codex', kind: 'limit', pool: 'codex', until: t + 3 * HOUR, parsed: true, source: 'cli' },
      { type: 'record', t: t + HOUR, target: 'codex', kind: 'limit', pool: 'codex', until: t + HOUR, parsed: true, source: 'cli' }
    ]
    const report = buildReport(snapOf(events, config), { days: 7 })
    assert.deepEqual(report.limits.map((item) => item.ended), [false, true])
    const en = formatReport(report, 'en')
    const it = formatReport(report, 'it')
    assert.equal((en.match(/paused until/g) ?? []).length, 1)
    assert.match(en, /codex: pause ended 20/)
    assert.equal((it.match(/in pausa fino a/g) ?? []).length, 1)
    assert.match(it, /codex: pausa tolta il 20/)
  })
})

describe('finding 11: 99.6% of a budget is not shown as spent', () => {
  test('the alert says 99%, below the spent level, in the bar too', () => {
    const arms = [{ agent: 'pi', model: 'openai/gpt-c', effort: 'medium', cost: 1 }]
    const config = testConfig({ arms, credits: { openai: 100 } })
    const snap = snapOf([], config, creditReadings({ openai: 99.6 }, config.credits, NOW - MINUTE))
    const [alert] = creditAlerts(snap.states, 80)
    assert.equal(alert.level, 80)
    assert.equal(alert.used, 99)
    const bar = statusBarFor({ pools: [], armsConfigured: true, locale: 'en', alerts: [alert] })
    assert.equal(bar.text, 'OpenAI API credits at 99% (estimate)')
  })
})

describe('finding 13: the bar gives each paused pool its own end', () => {
  test('two pools with different ends are not both shown at the earlier time', () => {
    const at = (h, m) => new Date(2026, 11, 10, h, m).getTime()
    const now = at(12, 0)
    const pools = [
      { pool: 'codex', state: 'paused', pace: null, pausedUntil: at(13, 30) },
      { pool: 'claude', state: 'paused', pace: null, pausedUntil: at(14, 0) }
    ]
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'en', now }).text, 'Codex paused until 13:30, Claude until 14:00')
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'it', now }).text, 'Codex in pausa fino alle 13:30, Claude fino alle 14:00')
    const same = pools.map((pool) => ({ ...pool, pausedUntil: at(13, 30) }))
    assert.equal(statusBarFor({ pools: same, armsConfigured: true, locale: 'en', now }).text, 'Codex, Claude paused until 13:30')
    const tomorrow = [{ ...pools[0], pausedUntil: at(13, 30) + 86400000 }]
    assert.equal(statusBarFor({ pools: tomorrow, armsConfigured: true, locale: 'it', now }).text, 'Codex in pausa fino al 2026-12-11 alle 13:30')
  })
})

describe('found while checking: the status bar fits the host limit of 256 characters', () => {
  test('many pools and alerts give a tooltip of at most 256 characters that says more are hidden', () => {
    const pools = ['codex', 'claude', 'gemini', 'grok', 'credits:anthropic', 'credits:openai', 'credits:google', 'credits:xai'].map((pool) => ({ pool, state: 'ahead', pace: 12 }))
    const alerts = ['anthropic', 'openai', 'google'].map((provider) => ({ pool: `credits:${provider}`, provider, used: 110, level: 100 }))
    for (const locale of ['en', 'it']) {
      const bar = statusBarFor({ pools, armsConfigured: true, locale, alerts, warning: 'Launched on Codex, which is used up.' })
      assert.ok(bar.tooltip.length <= 256, `${locale}: ${bar.tooltip.length}`)
      assert.ok(bar.text.length <= 256)
      assert.match(bar.tooltip, /\n\+\d+ (more|altre righe)$/)
    }
  })
})
