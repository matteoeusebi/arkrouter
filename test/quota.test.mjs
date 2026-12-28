// The quota gate: sources, pace, the 95 % stop, stale readings as unknown, credits and reservations.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import {
  creditReadings,
  creditWindow,
  parsePiCost,
  spendSince,
  describePool,
  isCurrent,
  mergeReadings,
  parseClaudeCache,
  parseCodexLogLine,
  parseOrcaAccounts,
  poolStates,
  reading,
  readQuota
} from '../src/core/quota.mjs'
import { DAY, HOUR, MINUTE } from '../src/core/util.mjs'
import { NOW, testConfig } from './helpers.mjs'

const quotaCfg = testConfig().quota
const WEEK_MIN = 7 * 24 * 60

function weekly(pool, used, { resetIn = 3 * DAY, age = MINUTE, source = 'orca' } = {}) {
  return reading({ pool, window: 'weekly', used, resetsAt: NOW + resetIn, windowMs: 7 * DAY, updatedAt: NOW - age, source })
}
const state = (readings, reservations = []) => poolStates(readings, reservations, quotaCfg, NOW)

describe('sources', () => {
  test('orca account list: windows per provider, errors and other fields ignored', () => {
    const payload = {
      ok: true,
      result: {
        claude: { accounts: [{ email: 'someone@example.com' }] },
        rateLimits: {
          claude: { status: 'ok', updatedAt: NOW - MINUTE, session: null, weekly: { usedPercent: 41, windowMinutes: WEEK_MIN, resetsAt: NOW + 3 * DAY } },
          codex: { status: 'ok', updatedAt: NOW - MINUTE, weekly: { usedPercent: 10, windowMinutes: WEEK_MIN, resetsAt: NOW + DAY }, session: { usedPercent: 5, windowMinutes: 300, resetsAt: NOW + HOUR } },
          kimi: { status: 'error', error: 'not signed in', weekly: null },
          antigravity: { status: 'ok', updatedAt: NOW - MINUTE, buckets: [{ group: 'Gemini Models', windowMinutes: 300, usedPercent: 20, resetsAt: NOW + HOUR }, { group: 'Claude and GPT models', windowMinutes: WEEK_MIN, usedPercent: 70, resetsAt: NOW + 2 * DAY }] }
        }
      }
    }
    const readings = parseOrcaAccounts(payload)
    const keys = readings.map((r) => `${r.pool}|${r.window}|${r.used}`).sort()
    assert.deepEqual(keys, ['antigravity:gemini|session|20', 'antigravity:other|weekly|70', 'claude|weekly|41', 'codex|session|5', 'codex|weekly|10'])
    assert.ok(readings.every((r) => !JSON.stringify(r).includes('@')))
  })
  test('Claude Code cache and Codex logs', () => {
    const cache = parseClaudeCache({ cachedUsageUtilization: { fetchedAtMs: NOW - MINUTE, utilization: { seven_day: { utilization: 30, resets_at: new Date(NOW + DAY).toISOString() }, five_hour: { utilization: 50, resets_at: new Date(NOW + HOUR).toISOString() } } } })
    assert.deepEqual(cache.map((r) => `${r.window}:${r.used}`).sort(), ['session:50', 'weekly:30'])
    const line = JSON.stringify({ timestamp: new Date(NOW - MINUTE).toISOString(), payload: { type: 'token_count', rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: (NOW + HOUR) / 1000 }, secondary: { used_percent: 33, window_minutes: WEEK_MIN, resets_at: (NOW + DAY) / 1000 } } } })
    assert.deepEqual(parseCodexLogLine(line).map((r) => `${r.pool}|${r.window}|${r.used}`), ['codex|session|12', 'codex|weekly|33'])
    assert.deepEqual(parseCodexLogLine('{"no":"limits"}'), [])
  })
  test('newest reading per window wins', () => {
    const older = weekly('claude', 10, { age: 10 * MINUTE })
    const newer = weekly('claude', 20, { age: MINUTE, source: 'claude cache' })
    assert.equal(mergeReadings([older, newer])[0].used, 20)
  })
  test('readQuota never throws and reports an unreadable source', async () => {
    const config = testConfig({ sources: { orca: true, claudeCache: false, codexLogs: false, piLogs: false } })
    const result = await readQuota(config, { now: NOW, run: async () => 'not json' })
    assert.deepEqual(result.readings, [])
    assert.equal(result.errors.length, 1)
  })
})

describe('pool state', () => {
  test('pace is used minus elapsed; the tightest window wins', () => {
    // Weekly resets in 3 days: 4 of 7 days elapsed, 57 %.
    const [s] = state([weekly('codex', 41)])
    assert.equal(Math.round(s.pace), 41 - 57)
    assert.equal(s.state, 'behind')
    const session = reading({ pool: 'codex', window: 'session', used: 90, resetsAt: NOW + 4 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW - MINUTE, source: 'orca' })
    const [both] = state([weekly('codex', 41), session])
    // 1 h of 5 elapsed is 20 %: pace +70 beats -16.
    assert.equal(Math.round(both.pace), 70)
    assert.equal(both.state, 'ahead')
  })
  test('elapsed is floored at 10 %', () => {
    const [s] = state([weekly('codex', 5, { resetIn: 7 * DAY - HOUR })])
    assert.equal(s.windows[0].elapsed, 10)
  })
  test('95 % used blocks the pool', () => {
    assert.equal(state([weekly('claude', 95)])[0].state, 'blocked')
    assert.equal(state([weekly('claude', 94)])[0].state, 'ahead')
  })
  test('a reading older than window/48 is unknown, never free', () => {
    const stale = weekly('claude', 1, { age: 4 * HOUR })
    assert.equal(isCurrent(stale, NOW), false)
    const [s] = state([stale])
    assert.equal(s.state, 'unknown')
    assert.match(s.reason, /old/)
    assert.equal(isCurrent(weekly('claude', 1, { age: 3 * HOUR }), NOW), true)
  })
  test('a reading whose reset has passed is unknown', () => {
    const [s] = state([weekly('claude', 1, { resetIn: -MINUTE })])
    assert.equal(s.state, 'unknown')
  })
  test('a pool with no reading at all is unknown', () => {
    const [s] = poolStates([], [], quotaCfg, NOW, ['grok'])
    assert.equal(s.state, 'unknown')
  })
  test('reservations add points until a newer reading or 30 minutes', () => {
    const r = weekly('claude', 93, { age: 10 * MINUTE })
    const booked = [{ pool: 'claude', reserved: 3.5, t: NOW - 5 * MINUTE }]
    assert.equal(state([r], booked)[0].state, 'blocked')
    assert.equal(state([weekly('claude', 93, { age: 2 * MINUTE })], booked)[0].state, 'ahead')
    assert.equal(state([r], [{ pool: 'claude', reserved: 3.5, t: NOW - 31 * MINUTE }])[0].reserved, 0)
  })
})

describe('monthly credits', () => {
  test('paced to the day of the month: behind goes first, ahead pauses', () => {
    const { start, end } = creditWindow(100, NOW)
    const fraction = (NOW - start) / (end - start)
    const behind = creditReadings({ alpha: 100 * fraction * 0.5 }, { alpha: 100 }, NOW)
    assert.equal(state(behind)[0].state, 'behind')
    const ahead = creditReadings({ alpha: 100 * fraction + 10 }, { alpha: 100 }, NOW)
    const s = state(ahead)[0]
    assert.equal(s.state, 'paused')
    assert.match(describePool(s), /of 100/)
  })
  test('pi log lines add cost per provider since the last renewal only', () => {
    const line = (timestamp, provider, total) => parsePiCost(JSON.stringify({ timestamp, message: { provider, usage: { cost: { total } } } }))
    const items = [line('2026-12-03T10:00:00Z', 'alpha', 1.5), line('2026-11-20T10:00:00Z', 'alpha', 9), line('2026-12-03T10:00:00Z', 'beta', 4)]
    assert.deepEqual(spendSince(items, { alpha: 100 }, NOW), { alpha: 1.5 })
    assert.deepEqual(spendSince(items, { alpha: { budget: 100, renewsOn: 15 } }, NOW), { alpha: 10.5 })
    assert.equal(parsePiCost('{"cost" torn'), null)
  })
})

describe('reason line', () => {
  test('names the windows, the pace and the verdict', () => {
    const session = reading({ pool: 'codex', window: 'session', used: 4, resetsAt: NOW + 4 * HOUR, windowMs: 5 * HOUR, updatedAt: NOW - MINUTE, source: 'orca' })
    const line = describePool(state([weekly('codex', 41), session])[0])
    assert.equal(line, 'codex 5h 4% used / 20% elapsed (−16), week −16: behind pace, use first')
    assert.match(describePool(state([weekly('claude', 1, { age: 4 * HOUR })])[0]), /^claude quota unknown \(reading 4\.0 h old\)$/)
  })
})

test('Antigravity refreshes stale Gemini windows without replacing current Orca windows', async () => {
  const config = testConfig({ arms: [{ agent: 'antigravity', model: 'gemini-test', effort: 'medium' }], sources: { orca: true } })
  const commands = []
  const reset = NOW + HOUR
  const result = await readQuota(config, {
    now: NOW,
    run: async (bin, args) => {
      commands.push(args)
      if (bin === 'agy') return [
        `Gemini Models\tWeekly Limit Remaining\t29%\t${new Date(reset).toISOString()}`,
        `Gemini Models\tFive Hour Limit Remaining\t100%\t${new Date(reset).toISOString()}`,
        'Claude and GPT models\tFive Hour Limit Remaining\t100%\t'
      ].join('\n')
      return JSON.stringify({ result: { rateLimits: { antigravity: {
        status: 'ok', updatedAt: NOW - 10 * MINUTE,
        session: { usedPercent: 4, windowMinutes: 300, resetsAt: reset },
        weekly: { usedPercent: 63, windowMinutes: WEEK_MIN, resetsAt: NOW + DAY }
      } } } })
    }
  })
  assert.deepEqual(commands, [['account', 'list', '--json'], ['usage']])
  assert.deepEqual(result.readings.map((item) => [item.window, item.used, item.source]), [
    ['session', 0, 'agy usage'], ['weekly', 63, 'orca']
  ])
  assert.notEqual(state(result.readings)[0].state, 'unknown')
})

test('agy works independently while the Orca source is disabled', async () => {
  const config = testConfig({
    arms: [{ agent: 'antigravity', model: 'gemini-test', effort: 'medium' }],
    sources: { orca: false, agyUsage: true }
  })
  const commands = []
  const result = await readQuota(config, {
    now: NOW, run: async (bin, args) => {
      commands.push([bin, ...args])
      return `Gemini Models\tFive Hour Limit Remaining\t95%\t${new Date(NOW + HOUR).toISOString()}`
    }
  })
  assert.deepEqual(commands, [['agy', 'usage']])
  assert.equal(result.readings[0].used, 5)
})
