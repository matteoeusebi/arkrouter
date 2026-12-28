// Idea 2: shadow mode. Idea 5: the report and the monthly credit alerts.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { normalizeConfig } from '../src/core/config.mjs'
import { creditAlerts, reading } from '../src/core/quota.mjs'
import { buildReport, formatReport, formatShadow, shadowSummary } from '../src/core/report.mjs'
import { formatRoute, formatStatus, route, routeEvent, routeWithShadow, snapshot, status } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { statusBarFor } from '../src/worker/main.mjs'
import { ARMS, NO_SOURCES, NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const monthStart = Date.UTC(2026, 11, 1)
const monthEnd = Date.UTC(2027, 0, 1)
const credits = (provider, spent, budget) =>
  reading({ pool: `credits:${provider}`, window: 'monthly', used: (spent / budget) * 100, resetsAt: monthEnd, windowMs: monthEnd - monthStart, updatedAt: NOW, source: 'pi logs', extra: { spent, budget } })
const readings = [weekly('codex', 30), weekly('claude', 30), weekly('gemini', 30), credits('anthropic', 10, 200)]
const snap = (config, events = [], extra = []) => snapshot({ config, events, quota: { readings: [...readings, ...extra] }, now: NOW })

describe('shadow mode', () => {
  test('off by default: no shadow pick, nothing logged', () => {
    const config = testConfig()
    assert.equal(config.shadow, null)
    const result = routeWithShadow(snap(config), { role: 'writer', level: 'M' }, seededRandom(1))
    assert.equal(result.shadow, undefined)
    assert.equal(routeEvent(result, {}, NOW, 'route_000000000001').shadowArm, undefined)
  })
  test('the same settings as shadow always agree with the real pick', () => {
    const config = testConfig({ shadow: { config: {} } })
    for (let seed = 1; seed <= 30; seed++) {
      const result = routeWithShadow(snap(config), { role: 'writer', level: 'M' }, seededRandom(seed))
      assert.equal(result.shadow.arm, result.arm)
    }
  })
  test('other settings are computed and logged beside the real pick, never used', () => {
    const config = testConfig({ rules: { lastResort: ['gemini'] }, shadow: { config: { rules: { lastResort: ['codex', 'claude', 'pi'] } } } })
    for (let seed = 1; seed <= 20; seed++) {
      const result = routeWithShadow(snap(config), { role: 'writer', level: 'M' }, seededRandom(seed))
      assert.equal(result.shadow.arm, 'gemini/gemini-test-1/low')
      assert.notEqual(result.arm, 'gemini/gemini-test-1/low')
      assert.doesNotMatch(formatRoute(result), /shadow|gemini-test-1/)
      const event = routeEvent(result, {}, NOW, 'route_000000000002')
      assert.equal(event.shadowArm, 'gemini/gemini-test-1/low')
      assert.ok(['best', 'exploring'].includes(event.shadowCode), event.shadowCode)
    }
  })
  test('a shadow that cannot route is logged as such and the real route goes on', () => {
    const config = testConfig({ shadow: { config: { arms: [] } } })
    const result = routeWithShadow(snap(config), { role: 'writer', level: 'M' }, seededRandom(1))
    assert.ok(result.arm)
    assert.deepEqual(result.shadow, { arm: null, code: 'no_arms' })
    assert.equal(routeEvent(result, {}, NOW, 'route_000000000003').shadowArm, 'none')
  })
  test('bad shadow blocks are reported', () => {
    assert.match(normalizeConfig({ arms: ARMS, shadow: { config: 'x' } }, '/h').errors.join(' '), /shadow must be/)
    assert.match(normalizeConfig({ arms: ARMS, shadow: { config: { quota: { stopAt: 500 } } } }, '/h').errors.join(' '), /shadow: quota.stopAt/)
  })
  test('the summary counts differences and the outcomes of the real picks', () => {
    const config = testConfig()
    const events = [
      { type: 'route', t: NOW - DAY, route: 'route_00000000000a', arm: 'codex/gpt-test-1/high', pool: 'codex', shadowArm: 'codex/gpt-test-1/high', code: 'best' },
      { type: 'route', t: NOW - DAY, route: 'route_00000000000b', arm: 'codex/gpt-test-1/high', pool: 'codex', shadowArm: 'gemini/gemini-test-1/low', code: 'best' },
      { type: 'route', t: NOW - DAY, route: 'route_00000000000c', arm: 'claude/claude-test-1/medium', pool: 'claude', code: 'best' },
      ...runEvents({ run: 'run_b', arm: 'codex/gpt-test-1/high', dispatch: 'ctx_b', outcome: 'failure', t: NOW - DAY + MINUTE }),
      { type: 'link', t: NOW - DAY + 2000, route: 'route_00000000000b', run: 'run_b', arm: 'codex/gpt-test-1/high', proposed: 'codex/gpt-test-1/high', same: true }
    ]
    const summary = shadowSummary(snap(config, events), NOW - 7 * DAY)
    assert.equal(summary.compared, 2)
    assert.equal(summary.differ, 1)
    assert.deepEqual(summary.pairs, [{ real: 'codex/gpt-test-1/high', shadow: 'gemini/gemini-test-1/low', count: 1 }])
    assert.equal(summary.outcomes.different.failure, 1)
    assert.equal(summary.outcomes.same.open, 1)
    const text = formatShadow(buildReport(snap(config, events)), 'en')
    assert.match(text, /2 routes compared, 1 would have picked another arm \(50%\)/)
    assert.match(formatShadow(buildReport(snap(config, events)), 'it'), /2 scelte confrontate/)
  })
})

describe('monthly credit alerts', () => {
  test('80% warns, 100% is a level of its own', () => {
    const s = snap(testConfig(), [], [credits('openai', 85, 100), credits('google', 42, 40)])
    const alerts = creditAlerts(s.states, 80)
    assert.deepEqual(alerts.map((alert) => [alert.provider, alert.level, alert.used]), [['google', 100, 105], ['openai', 80, 85]])
    assert.equal(creditAlerts(snap(testConfig()).states, 80).length, 0)
  })
  test('shown in status, in route reasons and in the status bar', () => {
    const s = snap(testConfig(), [], [credits('openai', 85, 100)])
    assert.match(formatStatus(status(s)), /alert: openai API credits: about 85% of the monthly budget used \(85 of 100, estimate from local logs, month 31% gone, renewal day not set, 1st assumed\)/)
    assert.match(formatRoute(route(s, { role: 'writer', level: 'M' }, seededRandom(1))), /\nalert: openai API credits: about 85%/)
    const alerts = status(s).alerts
    const pools = [{ pool: 'codex', state: 'ok', pace: 0 }]
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'en', alerts }).text, 'OpenAI API credits at 85% (estimate)')
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'it', alerts }).text, "Crediti API OpenAI all'85% (stima)")
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'it', alerts: [{ ...alerts[0], used: 92 }] }).text, 'Crediti API OpenAI al 92% (stima)')
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'en', alerts }).tone, 'warning')
  })
  test('the warning share is a setting', () => {
    const s = snap(testConfig({ quota: { creditWarnAt: 90 } }), [], [credits('openai', 85, 100)])
    assert.equal(status(s).alerts.length, 0)
  })
})

describe('report', () => {
  const config = testConfig()
  const t = NOW - 2 * DAY
  const events = [
    { type: 'route', t, route: 'route_0000000000r1', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', code: 'best' },
    { type: 'route', t: t + HOUR, route: 'route_0000000000r2', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', code: 'escalated', retryOf: 'ctx_w1', escalatedFrom: 'codex/gpt-test-0/high' },
    { type: 'route', t: t + 2 * HOUR, route: 'route_0000000000r3', arm: 'claude/claude-test-1/medium', pool: 'claude', role: 'reviewer', level: 'S', code: 'paused-skip', reworkOf: 'ctx_w1' },
    { type: 'route', t: NOW - 20 * DAY, route: 'route_0000000000r0', arm: 'claude/claude-test-1/medium', pool: 'claude', code: 'best' },
    ...runEvents({ run: 'run_w1', arm: 'codex/gpt-test-0/high', dispatch: 'ctx_w1', outcome: 'failure', t }),
    ...runEvents({ run: 'run_w2', arm: 'codex/gpt-test-1/high', dispatch: 'ctx_w2', outcome: 'success', t: t + HOUR }),
    { type: 'link', t: t + HOUR + 2000, route: 'route_0000000000r2', run: 'run_w2', arm: 'claude/claude-test-1/medium', proposed: 'codex/gpt-test-1/high', same: false },
    { type: 'record', t: t + 3 * HOUR, target: 'codex', kind: 'limit', pool: 'codex', until: t + 4 * HOUR },
    { type: 'record', t: t + 3 * HOUR, target: 'ctx_w2', kind: 'approve' }
  ]
  const report = buildReport(snap(config, events, [credits('openai', 85, 100)]), { days: 7 })

  test('the numbers', () => {
    assert.equal(report.routes, 3)
    assert.deepEqual(report.byArm[0], { pool: 'codex', arm: 'codex/gpt-test-1/high', count: 2 })
    assert.deepEqual(report.codes, { best: 1, escalated: 1, 'chosen-open': 1 })
    assert.equal(report.limits.length, 1)
    assert.deepEqual(report.overrides, [{ proposed: 'codex/gpt-test-1/high', used: 'claude/claude-test-1/medium' }])
    assert.deepEqual(report.verdicts, { approve: 1, correct: 0 })
    assert.equal(report.retries, 1)
    assert.equal(report.reworks, 1)
    assert.deepEqual(report.escalations, [{ from: 'codex/gpt-test-0/high', to: 'codex/gpt-test-1/high' }])
    assert.equal(report.outcomes.failure, 1)
    assert.equal(report.outcomes.success, 1)
    assert.equal(report.alerts[0].provider, 'openai')
  })
  test('Markdown in English and Italian, with no middle dots', () => {
    const en = formatReport(report, 'en')
    for (const heading of ['# Arkrouter report', '## Routes', '## Reason codes', '## Pools used up or paused', '## Overrides', '## Retries and escalations', '## Outcomes', '## Monthly API credits', '## Shadow mode']) assert.ok(en.includes(heading), heading)
    assert.match(en, /\| codex \| codex\/gpt-test-1\/high \| 2 \|/)
    assert.match(en, /Warning: openai API credits are at about 85% of the monthly budget, an estimate/)
    assert.match(en, /Escalated: codex\/gpt-test-0\/high to codex\/gpt-test-1\/high/)
    const it = formatReport(report, 'it')
    for (const heading of ['# Rapporto di Arkrouter', '## Scelte', '## Codici dei motivi', '## Esiti', '## Crediti API del mese', '## Modalità ombra']) assert.ok(it.includes(heading), heading)
    assert.ok(!en.includes('·') && !it.includes('·'))
  })
  test('from the command line, with --days and --lang', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES })
      const out = []
      const err = []
      const io = { out: (text) => out.push(text), err: (text) => err.push(text) }
      assert.equal(await main(['route', '--caller', 'Tester', '--no-live'], io, { ARKROUTER_HOME: tmp.dir }), 0)
      assert.equal(await main(['report', '--days', '3', '--lang', 'it', '--no-live'], io, { ARKROUTER_HOME: tmp.dir }), 0, err.join('\n'))
      assert.match(out.at(-1), /\(3 giorni\)/)
      assert.match(out.at(-1), /1 scelta/)
      assert.equal(await main(['report', '--days', 'x', '--no-live'], io, { ARKROUTER_HOME: tmp.dir }), 2)
      assert.equal(await main(['shadow', '--no-live', '--lang', 'en'], io, { ARKROUTER_HOME: tmp.dir }), 0)
      assert.match(out.at(-1), /Shadow mode/)
    } finally {
      tmp.cleanup()
    }
  })
})

test('report counts a draw as the main reason and names the skipped pool separately', () => {
  const events = [{ type: 'route', t: NOW, arm: 'codex/gpt-test-1/high', pool: 'codex', code: 'paused-skip', skipped: true, skippedPools: ['claude'], verdict: 'drawn' }]
  const report = buildReport(snapshot({ config: testConfig(), events, quota: { readings: [] }, now: NOW }))
  assert.deepEqual(report.codes, { drawn: 1 })
  assert.deepEqual(report.skippedByPool, { claude: 1 })
  assert.match(formatReport(report, 'it'), /sorteggio/)
  assert.match(formatReport(report, 'it'), /claude \(1\)/)
})

test('report splits legacy and new policy routes and reports launch links', () => {
  const events = [
    { type: 'route', t: NOW, route: 'route_000000000001', arm: 'codex/gpt-test-1/high' },
    { type: 'route', t: NOW, route: 'route_000000000002', arm: 'claude/claude-test-1/medium', policy: 2 },
    { type: 'launch', t: NOW, run: 'run_1' },
    { type: 'launch', t: NOW, run: 'run_2' },
    { type: 'link', t: NOW, run: 'run_1', route: 'route_000000000001', proposed: 'codex/gpt-test-1/high', arm: 'claude/claude-test-1/medium', same: false }
  ]
  const report = buildReport(snap(testConfig(), events))
  assert.deepEqual(report.policies, { before: 1, after: 1 })
  assert.deepEqual(report.launches, { linked: 1, unlinked: 1 })
  assert.equal(report.overrides.length, 1)
  assert.match(formatReport(report, 'it'), /1 scelte precedenti, 1 con policy 2/)
})
