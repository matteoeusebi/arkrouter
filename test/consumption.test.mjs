// Learned cost per job, use still to come, old readings, and the pace rule with every pool ahead.
import { strict as assert } from 'node:assert'
import { appendFileSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { burnRates, jobSpans, learnCosts, pendingUse, poolOfJob } from '../src/core/consumption.mjs'
import { readJobEvidence } from '../src/core/jobs.mjs'
import { poolStates, reading, describePool } from '../src/core/quota.mjs'
import { formatStatus, jobCost, route, routeEvent, snapshot, status } from '../src/core/router.mjs'
import { loadUsageHistory, mergeHistory, parseOrcaSeries, recordUsage, USAGE_HISTORY_FILE } from '../src/core/usage-history.mjs'
import { DAY, HOUR, MINUTE, seededRandom, WEEK } from '../src/core/util.mjs'
import { NOW, tempDir, testConfig } from './helpers.mjs'

const reserve = { S: 0.5, M: 1.5, L: 3.5 }
const RESET = NOW + 3 * DAY
const point = (t, used, extra = {}) => ({ pool: 'grok', window: 'weekly', t, used, resetsAt: RESET, windowMs: WEEK, ...extra })
const job = (start, end, extra = {}) => ({ dispatch: `ctx_${start}`, pool: 'grok', level: 'M', start, end, ...extra })
const learn = (history, jobs, cap = 15) => learnCosts({ history, jobs, reserve, cap, now: NOW }).get('grok|weekly')
const weekly = (pool, used, extra = {}) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: WEEK, updatedAt: NOW - MINUTE, source: 'test', ...extra })

/** `count` one-hour jobs, one after the other, each raising the reading by `cost`. */
function steady(count, cost, level = 'M') {
  const start = NOW - (count + 1) * HOUR
  const history = [point(start, 0)]
  const jobs = []
  for (let i = 0; i < count; i++) {
    jobs.push(job(start + i * HOUR, start + (i + 1) * HOUR, { level }))
    history.push(point(start + (i + 1) * HOUR, (i + 1) * cost))
  }
  return [history, jobs]
}

describe('learned cost per job', () => {
  test('many jobs of 7 points move the estimate from the default to about 7', () => {
    const cost = learn(...steady(13, 7))
    assert.equal(cost.jobs, 13)
    assert.ok(cost.M > 5.5 && cost.M < 8, String(cost.M))
    assert.ok(cost.L > cost.M, 'a level with no jobs follows its pool')
  })
  test('one costly job moves it only part of the way, and no readings leave no estimate', () => {
    const one = learn(...steady(1, 7))
    assert.ok(one.M > 1.5 && one.M < 5, String(one.M))
    assert.equal(learn([], [job(NOW - HOUR, NOW)]), undefined)
  })
  test('the cap holds', () => {
    assert.equal(learn(...steady(4, 24), 10).M, 10)
  })
  test('parallel jobs share the rise; time with no job is charged to nobody', () => {
    const history = [point(NOW - 4 * HOUR, 0), point(NOW - 2 * HOUR, 10), point(NOW, 40)]
    const jobs = Array.from({ length: 40 }, (_, i) => job(NOW - 4 * HOUR, NOW - 2 * HOUR, { dispatch: `ctx_${i}` }))
    assert.ok(learn(history, jobs).M < 0.6, 'ten points over forty jobs')
  })
  test('a reset or a drop gives no credit and no sample', () => {
    const after = { resetsAt: RESET + WEEK }
    const history = [point(NOW - 3 * HOUR, 80), point(NOW - 2 * HOUR, 2, after), point(NOW - HOUR, 1, after)]
    const cost = learn(history, [job(NOW - 3 * HOUR, NOW - HOUR)])
    assert.deepEqual(cost, { jobs: 0, S: 0.5, M: 1.5, L: 3.5 })
  })
  test('a running job can raise the estimate and never lower it', () => {
    const history = [point(NOW - 2 * HOUR, 0), point(NOW, 12)]
    assert.ok(learn(history, [job(NOW - 2 * HOUR, null, { running: true })]).M > 1.5)
    assert.equal(learn([point(NOW - 2 * HOUR, 0), point(NOW, 0)], [job(NOW - 2 * HOUR, null, { running: true })]).M, 1.5)
  })
  test('burn rate covers the last six hours and skips a reset', () => {
    const history = [point(NOW - 20 * HOUR, 0), point(NOW - 6 * HOUR, 50), point(NOW, 80)]
    assert.equal(burnRates(history).get('grok|weekly'), 5)
    assert.equal(burnRates([point(NOW - HOUR, 80), point(NOW, 1)]).size, 0)
  })
})

describe('use still to come', () => {
  const none = { dispatchOf: () => undefined, jobs: new Map(), running: [], poolOfJob: poolOfJob([]), now: NOW }
  const quotaCfg = testConfig().quota
  test('a route keeps its reservation after a newer reading, until its job ends', () => {
    const routes = [{ pool: 'grok', reserved: 2, t: NOW - 10 * MINUTE, level: 'M', route: 'route_a' }]
    const [open] = poolStates([weekly('grok', 20)], pendingUse({ ...none, routes }), quotaCfg, NOW)
    assert.equal(open.reserved, 2)
    const done = pendingUse({ ...none, routes, dispatchOf: () => 'ctx_1', jobs: new Map([['ctx_1', { completed: NOW - 2 * MINUTE }]]) })
    assert.equal(poolStates([weekly('grok', 20)], done, quotaCfg, NOW)[0].reserved, 0)
  })
  test('a running job counts once, however old, up to a day', () => {
    const running = [{ dispatch: 'ctx_1', agent: 'grok', model: 'grok-4.7', level: 'L', started: NOW - 10 * HOUR }, { dispatch: 'ctx_2', agent: 'grok', level: 'L', started: NOW - 3 * DAY }]
    const routes = [{ pool: 'grok', reserved: 3.5, t: NOW - MINUTE, level: 'L', route: 'route_a' }]
    const pending = pendingUse({ ...none, routes, running, dispatchOf: () => 'ctx_1' })
    assert.equal(pending.length, 1)
    const costs = new Map([['grok|weekly', { S: 1, M: 2, L: 4 }]])
    assert.equal(poolStates([weekly('grok', 20)], pending, quotaCfg, NOW, [], { costs })[0].reserved, 4)
  })
  test('an agent whose pool depends on its model gives no pool without one', () => {
    assert.equal(poolOfJob([])({ agent: 'antigravity' }), null)
    assert.equal(poolOfJob([])({ agent: 'grok' }), 'grok')
    assert.equal(jobSpans([{ agent: 'pi', started: 1, completed: 2 }], [], poolOfJob([])).length, 0)
  })
  test('Orca dispatches still open come back as running, not as finished jobs', async () => {
    const row = { dispatch: 'ctx_open', status: 'dispatched', started: '2026-12-10 10:00:00', agent: 'grok', model: 'grok-4.7', effort: 'high', spec: 'Role: writer. Effort: high.' }
    const evidence = await readJobEvidence(testConfig({ history: { orcaDb: '/x.db' } }), NOW - DAY, {
      run: async () => JSON.stringify([row, { ...row, dispatch: 'ctx_done', status: 'completed', completed: '2026-12-10 11:00:00' }]), sessions: new Map(), readCi: async () => new Map()
    })
    assert.deepEqual(evidence.rows.map((item) => item.dispatch), ['ctx_done'])
    assert.deepEqual(evidence.running.map((item) => [item.dispatch, item.level, item.started]), [['ctx_open', 'L', Date.UTC(2026, 11, 10, 10)]])
  })
})

describe('an old reading', () => {
  const quotaCfg = testConfig().quota
  test('is assumed to have moved at the recent rate, and says so', () => {
    const old = weekly('grok', 40, { updatedAt: NOW - 2 * HOUR })
    const [state] = poolStates([old], [], quotaCfg, NOW, [], { rates: new Map([['grok|weekly', 5]]) })
    assert.equal(state.windows[0].used, 50)
    assert.equal(state.windows[0].rawUsed, 40)
    assert.match(describePool(state, NOW), /reading 2\.0 h old, \+10 assumed/)
  })
  test('without a rate moves at the even pace, and a fresh one does not move', () => {
    const [even] = poolStates([weekly('grok', 40, { updatedAt: NOW - 3 * HOUR })], [], quotaCfg, NOW)
    assert.ok(Math.abs(even.windows[0].drift - 300 / 168) < 0.01)
    assert.equal(poolStates([weekly('grok', 40)], [], quotaCfg, NOW)[0].windows[0].drift, 0)
  })
})

describe('the pace rule with every pool ahead', () => {
  const config = testConfig({ arms: [
    { agent: 'grok', model: 'grok-4.7', effort: 'high' }, { agent: 'claude', model: 'claude-test-1', effort: 'medium' }, { agent: 'gemini', model: 'gemini-test-1', effort: 'low' }
  ], order: ['grok/grok-4.7/high'], rules: { lastResort: ['gemini'] } })
  // 57% of the week has gone.
  const pick = (used) => route(snapshot({ config, events: [], quota: { readings: Object.entries(used).map(([pool, value]) => weekly(pool, value)) }, now: NOW }), { role: 'writer', level: 'M', dryRun: true }, seededRandom(1))
  test('defers the pool far ahead even though none is at pace', () => {
    const result = pick({ grok: 90, claude: 65, gemini: 60 })
    assert.equal(result.agent, 'claude')
    assert.deepEqual(result.paceDeferred, ['grok'])
    assert.match(result.notes.join(' '), /much further ahead of pace than the rest/)
  })
  test('pools ahead by about the same still compete on score', () => {
    assert.equal(pick({ grok: 70, claude: 65, gemini: 60 }).agent, 'grok')
  })
  test('a last-resort pool does not push the others out', () => {
    assert.equal(pick({ grok: 85, claude: 85, gemini: 58 }).agent, 'grok')
  })
})

describe('the learned cost reaches routes and status', () => {
  const config = testConfig({ arms: [{ agent: 'grok', model: 'grok-4.7', effort: 'medium' }] })
  const [history, spans] = steady(13, 4)
  const evidence = { rows: spans.map((span) => ({ dispatch: span.dispatch, agent: 'grok', model: 'grok-4.7', effort: 'medium', level: 'M', role: 'writer', started: span.start, completed: span.end, database: true })), excluded: new Set(), running: [] }
  const snap = snapshot({ config, events: [], quota: { readings: [weekly('grok', 30)], history }, now: NOW, evidence })
  test('a route reserves it, and an unread pool keeps the default', () => {
    const result = route(snap, { role: 'writer', level: 'M' }, seededRandom(1))
    assert.equal(result.reserved, jobCost(snap, 'grok', 'M'))
    assert.ok(result.reserved > 3)
    assert.equal(routeEvent(result, {}, NOW, 'route_x').reserved, result.reserved)
    assert.equal(jobCost(snap, 'codex', 'L'), 3.5)
  })
  test('status prints it in both languages', () => {
    assert.match(formatStatus(status(snap)), /one job uses about \(points, from 13 jobs\): S [\d.]+, M [\d.]+, L/)
    assert.match(formatStatus(status(snap), 'it'), /un lavoro consuma circa \(punti, da 13 lavori\)/)
  })
})

describe('reading history', () => {
  test('stores a line only when a number changes, and skips torn lines', async () => {
    const { dir, cleanup } = tempDir()
    try {
      assert.equal(await recordUsage(dir, [weekly('grok', 10)], NOW), 1)
      assert.equal(await recordUsage(dir, [weekly('grok', 10.2, { updatedAt: NOW })], NOW), 0)
      appendFileSync(path.join(dir, USAGE_HISTORY_FILE), '{"pool":"gro')
      appendFileSync(path.join(dir, USAGE_HISTORY_FILE), '\n')
      assert.equal(await recordUsage(dir, [weekly('grok', 12, { updatedAt: NOW })], NOW), 1)
      assert.deepEqual((await loadUsageHistory(dir, testConfig(), { now: NOW })).map((item) => item.used), [10, 12])
      assert.equal(readFileSync(path.join(dir, USAGE_HISTORY_FILE), 'utf8').includes('source'), false)
    } finally { cleanup() }
  })
  test('reads Orca\'s series and never mixes the two sources of one window', () => {
    const at = NOW / 1000
    const orca = parseOrcaSeries({ series: {
      'local|grok|default|weekly': { windowMinutes: 10080, points: [[at - 60, 95, at + 9], [at, 96, at + 9], ['bad'], null] },
      'local|claude|default|fableWeekly': { windowMinutes: 10080, points: [[at, 1, at + 9]] }, 'local|x': null
    } })
    assert.deepEqual(orca.map((item) => [item.pool, item.window, item.used, item.t]), [['grok', 'weekly', 95, NOW - 60_000], ['grok', 'weekly', 96, NOW]])
    const own = [point(NOW, 96.4), point(NOW, 3, { pool: 'credits:openai', window: 'monthly' })]
    assert.deepEqual(mergeHistory(own, orca).map((item) => item.used).sort((a, b) => a - b), [3, 95, 96])
    assert.deepEqual(mergeHistory([point(NOW + 2 * DAY, 50)], orca).map((item) => item.used), [50])
  })
})
