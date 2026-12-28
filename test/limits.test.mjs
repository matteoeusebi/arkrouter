// Idea 3: a usage limit pauses its pool until the reset (or for a default), and status says until when.
import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { activePauses, formatUntil, parseLimitMessage, parseLimitUntil } from '../src/core/limits.mjs'
import { reading } from '../src/core/quota.mjs'
import { formatStatus, recordEvent, route, RouteError, snapshot, status } from '../src/core/router.mjs'
import { buildRuns } from '../src/core/rewards.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { statusBarFor } from '../src/worker/main.mjs'
import { ARMS, NO_SOURCES, NOW, OWNER_DEPS, runEvents, tempDir, testConfig } from './helpers.mjs'

const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const readings = [weekly('codex', 30), weekly('claude', 30)]
const config = testConfig({ learning: { explore: 0 } })
const limit = (pool, until, t = NOW - MINUTE) => ({ type: 'record', t, target: pool, kind: 'limit', pool, until, via: 'cli', source: 'auto' })

describe('reading a usage-limit message', () => {
  test('"try again in" and "resets in" durations', () => {
    assert.equal(parseLimitMessage('Rate limit reached. Try again in 2 hours 30 minutes.', NOW, 60).until, NOW + 2.5 * HOUR)
    assert.equal(parseLimitMessage('usage limit: resets in 45m', NOW, 60).until, NOW + 45 * MINUTE)
    assert.equal(parseLimitMessage('Limite di utilizzo raggiunto, riprova tra 20 minuti', NOW, 60).until, NOW + 20 * MINUTE)
  })
  test('"resets at" a clock time is the next such time, on the clock of the zone it names', () => {
    const parsed = parseLimitMessage("You've hit your usage limit. Resets at 3pm (Europe/Rome).", NOW, 60)
    assert.equal(parsed.parsed, true)
    // 15:00 in Rome is 14:00 UTC in December, whatever this computer's zone.
    assert.equal(parsed.until, Date.UTC(2026, 11, 10, 14, 0))
    assert.equal(new Date(parseLimitMessage('usage limit, resets at 9:30 AM', NOW, 60).until).getHours(), 9)
  })
  test('an ISO reset time', () => {
    assert.equal(parseLimitMessage('rate limit exceeded; resets at 2026-12-10T15:30:00Z', NOW, 60).until, Date.parse('2026-12-10T15:30:00Z'))
  })
  test('a limit with no readable time uses the default; other text is not a limit', () => {
    assert.deepEqual(parseLimitMessage('Usage limit reached for this plan.', NOW, 60), { until: NOW + HOUR, parsed: false })
    assert.equal(parseLimitMessage('All tests passed in 3 minutes.', NOW, 60), null)
  })
  test('--limit-until: minutes, an ISO time, 0 or now ends a pause, nonsense is refused', () => {
    assert.equal(parseLimitUntil('90', NOW), NOW + 90 * MINUTE)
    assert.equal(parseLimitUntil(15, NOW), NOW + 15 * MINUTE)
    assert.equal(parseLimitUntil('2026-12-10T18:00:00Z', NOW), Date.parse('2026-12-10T18:00:00Z'))
    assert.equal(parseLimitUntil('0', NOW), NOW)
    assert.equal(parseLimitUntil('now', NOW), NOW)
    assert.equal(parseLimitUntil('soon', NOW), null)
    assert.equal(parseLimitUntil('99999', NOW), null)
  })
})

describe('pausing a pool', () => {
  test('a limit record names the pool of the run, route or pool given', () => {
    const events = runEvents({ run: 'run_a', arm: 'codex/gpt-test-1/high', dispatch: 'ctx_a' })
    const index = buildRuns(events)
    const context = { config, events }
    assert.equal(recordEvent({ target: 'ctx_a', kind: 'limit', until: '30' }, 'mcp', NOW, index, context).pool, 'codex')
    assert.equal(recordEvent({ target: 'claude', kind: 'limit', until: '30' }, 'cli', NOW, index, context).pool, 'claude')
    assert.equal(recordEvent({ target: 'credits:anthropic', kind: 'limit' }, 'cli', NOW, index, context).until, NOW + 60 * MINUTE)
    assert.throws(() => recordEvent({ target: 'ctx_nobody', kind: 'limit' }, 'cli', NOW, index, context), (error) => error instanceof RouteError && error.code === 'bad_target')
    assert.throws(() => recordEvent({ target: 'codex', kind: 'limit', until: 'later' }, 'cli', NOW, index, context), (error) => error.code === 'bad_until')
    assert.throws(() => recordEvent({ target: 'codex', kind: 'limit', message: 'all good' }, 'cli', NOW, index, context), (error) => error.code === 'not_a_limit')
  })
  test('the message text is never stored, only the pool and the end time', () => {
    const event = recordEvent({ target: 'codex', kind: 'limit', message: 'usage limit, try again in 10 minutes (account a@b.c)' }, 'cli', NOW, null, { config, events: [] })
    const kept = JSON.stringify(cleanEvent(event))
    assert.ok(!kept.includes('a@b.c') && !kept.includes('try again'), kept)
    assert.equal(cleanEvent(event).until, NOW + 10 * MINUTE)
  })
  test('a paused pool is skipped until the end time, then comes back', () => {
    const s = snapshot({ config, events: [limit('codex', NOW + 30 * MINUTE)], quota: { readings }, now: NOW })
    assert.equal(s.poolByName.get('codex').state, 'paused')
    for (let seed = 1; seed <= 20; seed++) assert.equal(route(s, { role: 'writer', level: 'M' }, seededRandom(seed)).pool, 'claude')
    const later = snapshot({ config, events: [limit('codex', NOW + 30 * MINUTE)], quota: { readings }, now: NOW + 31 * MINUTE })
    assert.notEqual(later.poolByName.get('codex').state, 'paused')
  })
  test('the latest record wins, so --limit-until 0 ends a pause', () => {
    assert.equal(activePauses([limit('codex', NOW + HOUR, NOW - 2 * MINUTE), limit('codex', NOW - MINUTE, NOW - MINUTE)], NOW).size, 0)
  })
  test('a capped limit (a worker, or anyone over MCP) cannot end or shorten a pause, only start or extend one', () => {
    const owner = { ...limit('codex', NOW + 4 * HOUR, NOW - HOUR), author: 'owner' }
    const ends = { ...limit('codex', NOW - MINUTE, NOW - MINUTE), author: 'worker' }
    const shortens = { ...limit('codex', NOW + MINUTE, NOW - MINUTE), author: 'worker' }
    const extends_ = { ...limit('codex', NOW + 5 * HOUR, NOW - MINUTE), author: 'worker' }
    assert.equal(activePauses([owner, ends], NOW).get('codex')?.until, NOW + 4 * HOUR)
    assert.equal(activePauses([owner, shortens], NOW).get('codex')?.until, NOW + 4 * HOUR)
    assert.equal(activePauses([owner, extends_], NOW).get('codex')?.until, NOW + 5 * HOUR)
    assert.equal(activePauses([{ ...limit('codex', NOW - MINUTE, NOW - MINUTE), author: 'worker' }], NOW).size, 0)
    assert.equal(activePauses([owner, { ...ends, author: 'coordinator' }], NOW).size, 0, 'the coordinator still ends it')
  })
  test('status shows paused pools and until when', () => {
    const view = status(snapshot({ config, events: [limit('codex', NOW + 30 * MINUTE)], quota: { readings }, now: NOW }))
    const codex = view.pools.find((pool) => pool.pool === 'codex')
    assert.equal(codex.pausedUntil, NOW + 30 * MINUTE)
    assert.match(formatStatus(view), new RegExp(`codex paused by a usage limit until ${formatUntil(NOW + 30 * MINUTE, NOW)}`))
  })
  test('the status bar names the paused pool and the time, in English and Italian', () => {
    const pools = [{ pool: 'codex', state: 'paused', pace: null, pausedUntil: NOW + 30 * MINUTE }, { pool: 'claude', state: 'ok', pace: 0 }]
    const time = formatUntil(NOW + 30 * MINUTE, NOW)
    const en = statusBarFor({ pools, armsConfigured: true, locale: 'en', now: NOW })
    assert.equal(en.text, `Codex paused until ${time}`)
    assert.equal(en.tone, 'warning')
    assert.equal(statusBarFor({ pools, armsConfigured: true, locale: 'it', now: NOW }).text, `Codex in pausa fino alle ${time}`)
  })
  test('from the command line: record --limit-until, then status', async () => {
    const tmp = tempDir()
    const run = async (...argv) => {
      const out = []
      const err = []
      const code = await main(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, { ARKROUTER_HOME: tmp.dir }, OWNER_DEPS)
      return { code, out: out.join('\n'), err: err.join('\n') }
    }
    try {
      // Hermetic: no live Orca database, and a pause that crosses midnight shows its date.
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
      const paused = await run('record', 'codex', '--limit-until', '45')
      assert.equal(paused.code, 0, paused.err)
      assert.match(paused.out, /^paused codex until /)
      const message = await run('record', 'claude', '--limit', 'Rate limit reached, try again in 20 minutes')
      assert.equal(message.code, 0, message.err)
      const shown = await run('status', '--no-live')
      assert.match(shown.out, /codex paused by a usage limit until (\d{4}-\d\d-\d\d )?\d\d:\d\d/)
      assert.match(shown.out, /claude paused by a usage limit until (\d{4}-\d\d-\d\d )?\d\d:\d\d/)
      const ended = await run('record', 'codex', '--limit-until', '0')
      assert.match(ended.out, /pause of codex ended/)
      assert.doesNotMatch((await run('status', '--no-live')).out, /codex paused/)
      const lines = readFileSync(path.join(tmp.dir, 'events.jsonl'), 'utf8')
      assert.ok(!lines.includes('try again'))
    } finally {
      tmp.cleanup()
    }
  })
})
