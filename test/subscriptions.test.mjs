import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { normalizeConfig } from '../src/core/config.mjs'
import { learnCosts } from '../src/core/consumption.mjs'
import { carryForward, creditReadings, loadQuotaCache, readQuota, saveQuotaCache } from '../src/core/quota.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { buildReport, formatReport } from '../src/core/report.mjs'
import { formatStatus, route, snapshot, status } from '../src/core/router.mjs'
import { createStore } from '../src/core/store.mjs'
import { DAY, HOUR, MINUTE, WEEK } from '../src/core/util.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

const EXTRA = { enabled: true, unlimited: false, unit: 'credits', balance: 42457.21 }
const POLICY = { codex: { enabled: true, minBalance: 100 } }
const END = NOW + 2 * DAY
const week = (usedPercent) => ({ windowMinutes: WEEK / MINUTE, usedPercent, resetsAt: END })
const limits = (codex = {}, claude = {}) => ({ result: { rateLimits: {
  codex: { updatedAt: NOW, weekly: week(96), extraUsage: EXTRA, ...codex },
  claude: { updatedAt: NOW, weekly: week(50), ...claude }
} } })
const sources = { ...NO_SOURCES, orca: true }
const config = (extraUsage = POLICY, quota = {}) => testConfig({ sources, credits: { anthropic: 100 }, quota: { extraUsage, ...quota } })
const poll = (cfg, payload = limits()) => readQuota(cfg, { now: NOW, run: async () => JSON.stringify(payload) })
const pick = (snap) => route(snap, { role: 'writer', level: 'M', dryRun: true }, () => 0.5)
const state = (snap) => snap.poolByName.get('codex').state
const viewOf = (config, quota, now = NOW, events = []) => snapshot({ config, quota, now, events })

test('Codex only passes the cutoff with opted-in, current and valid extra credits from Orca', async () => {
  const quota = await poll(config())
  assert.equal(state(viewOf(config({}), quota)), 'blocked')
  assert.equal(state(viewOf(config({ codex: { enabled: false, minBalance: 0 } }), quota)), 'blocked')
  assert.equal(state(viewOf(config(), quota)), 'extra')
  assert.match(formatStatus(status(viewOf(config(), quota))), /plan at routing cutoff, extra credits \(42457 left\)/)
  assert.match(formatReport(buildReport(viewOf(config(), quota)), 'it'), /crediti extra \(42457 rimasti\)/)
  assert.equal(state(viewOf(config(POLICY, { expect: { codex: ['session', 'weekly'] } }), quota)), 'blocked')
  assert.equal(state(viewOf(config(), quota, NOW + 31 * MINUTE)), 'blocked')
  for (const extraUsage of [null, { ...EXTRA, enabled: false }, { ...EXTRA, balance: 0 }, { ...EXTRA, balance: 99 }, { ...EXTRA, balance: '42457' }, { ...EXTRA, unit: 'usd' }]) {
    assert.equal(state(viewOf(config(), await poll(config(), limits({ extraUsage })))), 'blocked')
  }
  const below = await poll(config(), limits({ weekly: week(80) }))
  assert.notEqual(state(viewOf(config(), below)), 'extra')
  assert.equal(state(viewOf(config(), await poll(config(), limits({ extraUsage: { ...EXTRA, balance: 100 } })))), 'extra')
  const invalid = normalizeConfig({ quota: { extraUsage: { codex: { enabled: true, minBalance: -1 } } } })
  assert.deepEqual(invalid.config.quota.extraUsage, {})
  assert.match(invalid.errors.join(' '), /quota.extraUsage.codex/)
})

test('quota cache keeps only validated subscription fields; the next unreadable poll turns off extra', async (t) => {
  const tmp = tempDir()
  t.after(tmp.cleanup)
  const file = path.join(tmp.dir, 'quota.json')
  const cfg = config()
  const quota = await poll(cfg, limits({ extraUsage: { ...EXTRA, unrelated: 'not quota' } }))
  await saveQuotaCache(file, quota)
  const cached = await loadQuotaCache(file, 2 * MINUTE, NOW)
  assert.deepEqual(cached.benefits.codex.extraUsage, { balance: EXTRA.balance, updatedAt: NOW, windows: ['weekly'] })
  assert.equal(state(viewOf(cfg, cached)), 'extra')
  const next = await readQuota(cfg, { now: NOW + MINUTE, run: async () => '' })
  const carried = { ...next, readings: carryForward(cached.readings, next.readings, next.at) }
  assert.equal(state(viewOf(cfg, carried, next.at)), 'blocked')
})

test('monthly API credits behind pace, then a plan on pace, then extra credits, then a plan ahead', async () => {
  const cfg = config()
  const quota = await poll(cfg)
  const month = creditReadings({ anthropic: 2 }, cfg.credits, NOW)
  assert.equal(pick(viewOf(cfg, { ...quota, readings: [...quota.readings, ...month] })).pool, 'credits:anthropic')
  assert.equal(pick(viewOf(cfg, quota)).pool, 'claude')
  const ahead = await poll(cfg, limits({}, { weekly: week(83) }))
  assert.equal(pick(viewOf(cfg, ahead)).pool, 'codex')
  assert.equal(pick(viewOf(config({}), ahead)).pool, 'claude')
  const limit = { type: 'record', kind: 'limit', pool: 'codex', until: NOW + HOUR, t: NOW, author: 'owner' }
  const paused = viewOf(cfg, ahead, NOW, [limit])
  assert.equal(state(paused), 'paused')
  assert.equal(pick(paused).pool, 'claude')
  assert.match(status(paused).pools.find((pool) => pool.pool === 'codex').line, /paused by a usage limit/)
})

test('status and report show reset counts, expiry, and advice; a known zero beats a manual note', async () => {
  const cfg = config()
  const expiry = NOW + DAY
  const quota = await poll(cfg, limits({ rateLimitResetCredits: { availableCount: 0, nextExpiresAt: null } }, {
    rateLimitResetCredits: { availableCount: 2, nextExpiresAt: new Date(expiry).toISOString() }
  }))
  const noted = { type: 'reset', provider: 'codex', expiresAt: expiry, author: 'owner', t: NOW }
  const snap = viewOf(cfg, quota, NOW, [noted])
  assert.deepEqual(status(snap).pools.find((pool) => pool.pool === 'codex').reset, { availableCount: 0, nextExpiresAt: null, source: 'orca' })
  assert.match(formatStatus(status(snap)), /2 free resets available, next expires 2026-12-11 12:00 UTC\. Expires soon/)
  assert.match(formatReport(buildReport(snap), 'it'), /2 reset gratuiti disponibili, prossima scadenza 2026-12-11 12:00 UTC\. Scade a breve/)
  const noReports = await poll(cfg)
  const long = { ...noted, expiresAt: NOW + 7 * DAY }
  assert.match(formatStatus(status(viewOf(cfg, noReports, NOW, [long]))), /noted by hand\. Worth considering now: weekly use is high/)
  assert.equal(viewOf(cfg, noReports, expiry, [noted]).poolByName.get('codex').reset, undefined)
})

test('only the owner or the verified coordinator of the named dispatch can note or mark a reset used', async (t) => {
  const tmp = tempDir()
  t.after(tmp.cleanup)
  tmp.write('config.json', { arms: config().arms, sources: NO_SOURCES, history: { orcaDb: path.join(tmp.dir, 'fake.db') } })
  const store = createStore(tmp.dir)
  const env = { ARKROUTER_HOME: tmp.dir }
  let last, error
  const run = (args, deps) => main(['resets', ...args], { out: (s) => { last = s }, err: (s) => { error = s } }, env, deps)
  const expiry = new Date(Date.now() + DAY).toISOString()
  const note = ['note', 'claude', expiry]
  const named = ['--dispatch', 'ctx_testing']
  const as = (session) => ({ identity: async () => ({ kind: 'session', session }), sqlite: async (_db, sql) => {
    assert.match(sql, /where id = 'ctx_testing'/)
    return JSON.stringify([{ session: 'creator-123' }])
  } })
  assert.equal(await run([...note, ...named], as('worker-123')), 2)
  assert.match(error, /Only the Orca session that dispatched/)
  assert.equal(await run(note, as('creator-123')), 2)
  assert.equal(await run(['note', 'claude', '2099-02-30T08:59:00+01:00'], OWNER_DEPS), 2)
  assert.equal(await run(['note', 'claude', '2099-12-25T08:59:00'], OWNER_DEPS), 2)
  assert.deepEqual(store.readSync(), [])
  assert.equal(await run([...note, ...named, '--lang', 'it'], as('creator-123')), 0)
  assert.match(last, /Segnato un reset gratuito/)
  const cfg = config()
  const quota = await poll(cfg)
  const read = () => viewOf(cfg, quota, Date.now(), store.readSync(Date.now() + 1)).poolByName.get('claude').reset
  assert.equal(read().availableCount, 1)
  assert.equal(await run(['used', 'claude', ...named], as('worker-123')), 2)
  assert.equal(read().availableCount, 1)
  assert.equal(await run(['used', 'claude'], OWNER_DEPS), 0)
  assert.match(last, /No reset was sent/)
  assert.equal(read(), undefined)
  assert.deepEqual(store.readSync().map(({ author, used }) => [author, used]), [['coordinator', false], ['owner', true]])
})

test('a mid-window weekly drop reopens the pool on the next reading without teaching a low job cost', async () => {
  const cfg = config({})
  const before = await poll(cfg, limits({ updatedAt: NOW - MINUTE }))
  assert.equal(state(viewOf(cfg, before)), 'blocked')
  const quota = await poll(cfg, limits({ weekly: week(2) }))
  assert.equal(state(viewOf(cfg, quota)), 'behind')
  assert.equal(pick(viewOf(cfg, quota)).pool, 'codex')
  const start = NOW - HOUR
  const point = (t, used) => ({ t, used, resetsAt: END, pool: 'codex', window: 'weekly' })
  const history = [point(start, 95), point(NOW - MINUTE, 96), point(NOW, 2)]
  const job = { pool: 'codex', level: 'M', start, end: NOW }
  const input = { history, reserve: cfg.quota.reserve, cap: cfg.quota.reserveCap, now: NOW }
  // The drop was only a minute of a full hour, but the job still crossed it.
  assert.deepEqual(learnCosts({ ...input, jobs: [job] }).get('codex|weekly'), { ...cfg.quota.reserve, jobs: 0 })
  // The same pair before the drop is a usable sample for a job that finished earlier.
  assert.equal(learnCosts({ ...input, jobs: [{ ...job, end: NOW - MINUTE }] }).get('codex|weekly').jobs, 1)
})

const CLAUDE_HIGH = 'claude/claude-test-1/high'
const CLAUDE_MEDIUM = 'claude/claude-test-1/medium'
const PI = 'pi/openai/gpt-test-1/low'
async function priorityView(extraUsage, events = []) {
  const cfg = testConfig({ sources, arms: [
    { agent: 'claude', model: 'claude-test-1', effort: 'medium' },
    { agent: 'claude', model: 'claude-test-1', effort: 'high' },
    { agent: 'pi', model: 'openai/gpt-test-1', effort: 'low' },
    { agent: 'codex', model: 'gpt-test-1', effort: 'high' }
  ], order: [CLAUDE_HIGH, CLAUDE_MEDIUM, PI], credits: { openai: 100 }, quota: { extraUsage } })
  const quota = await poll(cfg, limits({ extraUsage: null }))
  return viewOf(cfg, { ...quota, readings: [...quota.readings, ...creditReadings({ openai: 2 }, cfg.credits, NOW)] }, NOW, events)
}

test('with no opt-in, an on-pace plan can still win on score over monthly API credits', async () => {
  for (const policy of [{}, { codex: { enabled: false, minBalance: 100 } }]) {
    const r = pick(await priorityView(policy))
    assert.equal(r.arm, CLAUDE_HIGH)
    assert.equal(r.quota, 'quota: claude week 50% used / 71% elapsed (−21): behind pace, use first.')
    assert.deepEqual(r.notes, ['pace rule: stopped codex (95% usage or more)'])
  }
})

test('a retry gets its stronger step before the opted-in extra-credit order', async () => {
  const s = await priorityView(POLICY, [{ type: 'route', route: 'route_1', t: NOW - DAY, arm: CLAUDE_MEDIUM, pool: 'claude', role: 'writer', level: 'M' }])
  const r = route(s, { role: 'writer', level: 'M', dryRun: true, retryOf: 'route_1' }, () => 0.5)
  assert.equal(r.arm, CLAUDE_HIGH)
  assert.equal(r.code, 'escalated')
  assert.doesNotMatch(r.notes.join(' '), /no stronger step|extra-credit order changed/)
})

test('a change due to credit order is explained separately from pace', async () => {
  const r = pick(await priorityView(POLICY))
  assert.equal(r.arm, PI)
  assert.match(r.notes.join(' '), /extra-credit order changed the pick from claude\/claude-test-1\/high to pi\/openai\/gpt-test-1\/low/)
  assert.doesNotMatch(r.notes.join(' '), /pace rule changed the pick/)
})

test('extra usage needs its own Orca window and matching account metadata', async () => {
  const cfg = config()
  const old = await poll(cfg)
  for (const updatedAt of [NOW, NOW + MINUTE]) {
    const missing = await poll(cfg, limits({ weekly: null, updatedAt }))
    const quota = { ...missing, readings: carryForward(old.readings, missing.readings, updatedAt) }
    assert.equal(state(viewOf(cfg, quota, updatedAt)), 'blocked')
  }
  const readings = old.readings.map((r) => r.pool === 'codex' ? { ...r, source: 'codex log' } : r)
  assert.equal(state(viewOf(cfg, { ...old, readings })), 'blocked')
  const account = (accountId) => ({ accountId })
  for (const codex of [
    { usageMetadata: { attemptedAccount: account('a'), readingAccount: account('b') } },
    { extraUsage: { ...EXTRA, disabledReason: 'out_of_credits' } }
  ]) assert.equal(state(viewOf(cfg, await poll(cfg, limits(codex)))), 'blocked')
  const same = { usageMetadata: { attemptedAccount: account('a'), readingAccount: account('a') } }
  assert.equal(state(viewOf(cfg, await poll(cfg, limits(same)))), 'extra')
})

test('CLI reset notes only name known subscriptions, and say when replaced or hidden by Orca', async (t) => {
  const tmp = tempDir()
  t.after(tmp.cleanup)
  const now = Date.now()
  const cfg = config()
  tmp.write('config.json', { arms: cfg.arms, sources, history: { orcaDb: 'off' } })
  const recent = (at) => ({ ...limits({ updatedAt: at, rateLimitResetCredits: { availableCount: 0, nextExpiresAt: null } }) })
  const file = path.join(tmp.dir, 'quota.json')
  await saveQuotaCache(file, await readQuota(cfg, { now, run: async () => JSON.stringify(recent(now)) }))
  const expiry = new Date(now + DAY).toISOString()
  const results = []
  const io = { out: (s) => results.push(s), err: (s) => results.push(s) }
  const run = (...args) => main(['resets', ...args], io, { ARKROUTER_HOME: tmp.dir }, OWNER_DEPS)
  for (const args of [['note', 'anthropic', expiry], ['used', 'anthropic']]) {
    assert.equal(await run(...args), 2)
    assert.match(results.at(-1), /known subscription pools: claude, codex, gemini/i)
  }
  assert.equal(await run('note', 'codex', expiry, '--lang', 'en'), 0)
  assert.match(results.at(-1), /hidden while Orca reports a reset count/)
  assert.equal(await run('note', 'codex', expiry, '--lang', 'it'), 0)
  assert.match(results.at(-1), /nota precedente è stata sostituita/)
  await saveQuotaCache(file, await readQuota(cfg, { now, run: async () => JSON.stringify(recent(now - 5 * DAY)) }))
  assert.equal(await run('note', 'codex', expiry, '--lang', 'en'), 0)
  assert.doesNotMatch(results.at(-1), /hidden/)
})

test('stale reset counts do not hide a manual note; a real pause gives separate instructions', async () => {
  const cfg = config()
  const quota = await poll(cfg, limits({ updatedAt: NOW - 5 * DAY, rateLimitResetCredits: { availableCount: 0, nextExpiresAt: null } }))
  const events = [
    { type: 'reset', provider: 'codex', expiresAt: NOW + DAY, author: 'owner', t: NOW },
    { type: 'record', kind: 'limit', pool: 'codex', until: NOW + HOUR, author: 'owner', t: NOW }
  ]
  const snap = viewOf(cfg, quota, NOW, events)
  assert.equal(snap.poolByName.get('codex').reset.source, 'manual')
  assert.match(formatStatus(status(snap)), /arkrouter record codex --limit-until 0/)
  assert.match(formatReport(buildReport(snap), 'it'), /arkrouter record codex --limit-until 0/)
})

test('small weekly drops keep the old cost sample', () => {
  const start = NOW - HOUR
  const point = (t, used) => ({ t, used, resetsAt: END, pool: 'codex', window: 'weekly' })
  const before = [point(start, 79), point(NOW - MINUTE, 80)]
  const input = { reserve: { S: 0.5, M: 1.5, L: 3.5 }, cap: 15, now: NOW }
  const job = { pool: 'codex', level: 'M', start, end: NOW }
  const sample = learnCosts({ ...input, history: before, jobs: [{ ...job, end: NOW - MINUTE }] }).get('codex|weekly')
  assert.equal(sample.jobs, 1)
  for (const dip of [1, 2, 3]) assert.deepEqual(learnCosts({ ...input, history: [...before, point(NOW, 80 - dip)], jobs: [job] }).get('codex|weekly'), sample)
})

test('MCP status and route keep English when the panel is Italian', async (t) => {
  const tmp = tempDir()
  t.after(tmp.cleanup)
  const now = Date.now()
  const credits = { openai: 100 }
  tmp.write('config.json', { arms: config().arms, credits, sources: NO_SOURCES, history: { orcaDb: 'off' } })
  await saveQuotaCache(path.join(tmp.dir, 'quota.json'), { at: now, readings: creditReadings({ openai: 85 }, credits, now), errors: [] })
  createStore(tmp.dir).appendSync({ type: 'reset', provider: 'claude', expiresAt: Date.now() + DAY, author: 'owner' })
  const noop = () => {}
  const orca = { hooks: { on: noop }, events: { on: noop }, panels: { handle: noop }, host: { call: async () => ({}) }, storage: { get: async () => 'it' }, log: noop }
  const worker = createWorker(orca, { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off', ARKROUTER_SESSION_ARMS: 'off', ARKROUTER_WORKTREE_PS: 'off' })
  try {
    await worker.ready
    assert.match((await worker.tools.status({})).text, /1 free reset available/)
    const result = await worker.tools.route({ role: 'writer', level: 'M', dryRun: true })
    assert.match(result.text, /openai API credits: about 85%/)
    assert.doesNotMatch(result.text, /crediti API openai/)
  } finally { await worker.stop() }
})

test('a malformed benefits cache cannot add fake pools or read a balance', async (t) => {
  const tmp = tempDir()
  t.after(tmp.cleanup)
  const file = path.join(tmp.dir, 'quota.json')
  for (const benefits of ['junk', [{ reset: { availableCount: 0 } }], { fake: null }, { fake: { extraUsage: 'x', reset: 'y' } }]) {
    tmp.write('quota.json', { at: NOW, readings: [], benefits })
    const quota = await loadQuotaCache(file, MINUTE, NOW)
    assert.deepEqual(quota.benefits, {})
    assert.ok(viewOf(config(), quota).states.every(({ pool }) => ['claude', 'codex', 'gemini', 'credits:anthropic'].includes(pool)))
  }
})
