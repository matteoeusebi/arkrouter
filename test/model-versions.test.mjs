// A newer listed version replaces the configured one, inside its own line only.
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { choose } from '../src/core/bandit.mjs'
import { createModelLookup } from '../src/core/model-availability.mjs'
import { FABLE, SOL } from '../src/core/model-policy.mjs'
import { upgradeConfig, versionOf } from '../src/core/model-versions.mjs'
import { buildReport } from '../src/core/report.mjs'
import { bestArmFor, formatRoute, formatStatus, route, routeEvent, snapshot, status } from '../src/core/router.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { DAY, HOUR, seededRandom } from '../src/core/util.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, runEvents, tempDir, testConfig } from './helpers.mjs'

const OLD = 'claude-opus-5-5'
const NEW = 'claude-opus-5-6'
const opus = { agent: 'claude', model: OLD, effort: 'high', cost: 4 }
const sonnet = { agent: 'claude', model: 'claude-sonnet-5-5', effort: 'medium', cost: 2 }
const grok = { agent: 'grok', model: 'grok-4.7', effort: 'medium' }
const neon = { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
const lists = (models) => ({ claude: true, models: Object.fromEntries(Object.entries(models).map(([agent, ids]) =>
  [agent, ids.map((id) => typeof id === 'string' ? { id, efforts: [] } : id)])) })
const both = lists({ claude: [NEW, OLD, FABLE] })
const plan = (config, modelAvailability, input = { role: 'writer', level: 'M' }, events = []) =>
  route(snapshot({ config, events, now: NOW, modelAvailability }), input, seededRandom(1))
const models = (config, available) => upgradeConfig(config, available).arms.map((arm) => arm.model)

test('only plain releases have a version', () => {
  assert.deepEqual(versionOf('claude-sonnet-5'), { line: 'claude-sonnet', major: 5, minor: 0 })
  assert.equal(versionOf('gemini-4-neon').line, 'gemini-neon')
  for (const id of ['opus', 'default', 'claude-haiku-4-5-20251001', `${NEW}[1m]`, 'gemini-3.1-pro-preview', 'gemini-4-preview',
    'gemini-flash-latest', 'gemini-pro-latest', 'gemini-helium', 'grok-4-0709', FABLE, SOL]) assert.equal(versionOf(id), null, id)
})

test('a newer version replaces the configured one and says so', () => {
  const config = testConfig({ arms: [opus] })
  const result = plan(config, both)
  assert.equal(result.arm, `claude/${NEW}/high`)
  assert.ok(result.candidates.every((item) => !item.arm.includes(OLD)))
  assert.match(formatRoute(result), /note: claude-opus-5-5 -> claude-opus-5-6 \(newer version available\)/)
  assert.match(formatRoute(result, 'it'), /claude-opus-5-5 -> claude-opus-5-6 \(versione più recente disponibile\)/)
  assert.equal(cleanEvent(routeEvent(result, {}, NOW, 'route_000000000001')).upgradedFrom, OLD)
  const view = status(snapshot({ config, events: [], now: NOW, modelAvailability: both }))
  assert.deepEqual(view.upgrades, [{ from: OLD, to: NEW }])
  assert.match(formatStatus(view, 'it'), /versione più recente/)
})

test('versions compare as numbers, and each line moves on its own', () => {
  const config = testConfig({ arms: [opus, sonnet, grok, neon] })
  assert.deepEqual(models(config, lists({
    claude: [NEW, 'claude-opus-5-10', 'claude-sonnet-5-6', FABLE],
    grok: ['grok-4.6', 'grok-5', 'claude-opus-5-6'],
    antigravity: ['gemini-5-neon', 'gemini-6-carbon', 'gemini-5-neon-preview']
  })), ['claude-opus-5-10', 'claude-sonnet-5-6', 'grok-5', 'gemini-5-neon', FABLE])
})

test('never jumps family, and never goes back', () => {
  const sol = { agent: 'codex', model: SOL, effort: 'high' }
  const config = testConfig({ arms: [opus, neon, sol] })
  const before = config.arms.map((arm) => arm.model)
  assert.deepEqual(models(config, lists({
    claude: ['claude-fable-6', 'claude-sonnet-6', 'claude-opus-5-4', 'claude-opus-6-20270101', 'opus'],
    antigravity: ['gemini-5-carbon', 'gemini-helium'],
    codex: ['gpt-6.3-astra', 'gpt-7-sol']
  })), before)
})

test('without a usable list the configured model stays', async () => {
  const config = testConfig({ arms: [opus] })
  for (const available of [undefined, {}, { claude: true, models: {} }, lists({ claude: [] })]) {
    const result = plan(config, available)
    assert.equal(result.model, OLD)
    assert.equal(result.upgrade, null)
  }
  for (const read of [
    async () => { throw new Error('offline') },
    async () => null,
    async () => ({ models: 'broken' }),
    async () => ({ models: [{ id: NEW }], fetchedAt: NOW - 2 * DAY })
  ]) assert.equal(plan(config, await createModelLookup({ read, clock: () => NOW })(config)).model, OLD)
})

test('the list is cached for an hour and an old cache file without models is read again', async () => {
  const config = testConfig({ arms: [opus, grok] })
  const tmp = tempDir()
  let now = NOW
  const calls = []
  let listed = [{ id: NEW, efforts: [{ value: 'high' }] }]
  const read = async (agent) => {
    calls.push(agent)
    return { models: agent === 'claude' ? listed : [{ id: 'grok-4.8' }], fetchedAt: now }
  }
  try {
    tmp.write('model-list-claude.json', { at: NOW, listed: true })
    const options = { read, clock: () => now, directory: tmp.dir }
    assert.deepEqual(models(config, await createModelLookup(options)(config)), [NEW, 'grok-4.8', FABLE])
    assert.deepEqual(models(config, await createModelLookup(options)(config)), [NEW, 'grok-4.8', FABLE])
    assert.deepEqual(calls.sort(), ['claude', 'grok'])
    now += HOUR
    listed = []
    assert.equal(models(config, await createModelLookup(options)(config))[0], OLD)
  } finally {
    tmp.cleanup()
  }
})

test('a version that lacks the effort is not proposed', () => {
  const config = testConfig({ arms: [{ ...opus, effort: 'xhigh' }] })
  const available = lists({ claude: [{ id: 'claude-opus-5-7', efforts: ['low', 'high'] }, { id: NEW, efforts: ['high', 'xhigh'] }] })
  assert.equal(plan(config, available).model, NEW)
})

test('a pin, a fixed automation and a denied arm are respected', async () => {
  const pinned = testConfig({ arms: [opus], rules: { pins: { claude: { model: OLD } } } })
  assert.equal(plan(pinned, both).model, OLD)
  const calls = []
  await createModelLookup({ read: async (agent) => { calls.push(agent); return [NEW] } })(testConfig({ arms: [sonnet], rules: { pins: { claude: { model: OLD } } } }))
  assert.deepEqual(calls, [])

  const fixed = testConfig({ arms: [opus], rules: { fixed: [{ automation: 'owner-job', arm: `claude/${OLD}/high` }] } })
  const kept = plan(fixed, both, { role: 'writer', level: 'M', automation: 'owner-job' })
  assert.equal(kept.model, OLD)
  assert.equal(kept.code, 'pinned')
  assert.equal(kept.upgrade, null)
  assert.equal(plan(fixed, both).model, NEW)

  const denied = testConfig({ arms: [opus, grok], levels: { M: { deny: [`claude/${OLD}/high`] } } })
  assert.equal(plan(denied, both).agent, 'grok')
})

test('the new version has no runs of its own and takes the old place in the list', () => {
  const config = testConfig({ arms: [opus, grok], order: [`claude/${OLD}/high`, 'grok/grok-4.7/medium'] })
  const card = (n, arm) => [
    ...runEvents({ run: `r${n}`, dispatch: `ctx_old${n}`, arm }),
    { type: 'record', t: NOW - 2 * DAY, target: `ctx_old${n}`, kind: 'approve', via: 'cli', source: 'owner', author: 'owner' }
  ]
  const events = [1, 2, 3, 4, 5, 6].flatMap((n) => card(n, `claude/${OLD}/high`))
  const row = (available, id, log = events) => status(snapshot({ config, events: log, now: NOW, modelAvailability: available })).arms.find((arm) => arm.arm === id)
  assert.equal(row({}, `claude/${OLD}/high`).runs, 6)
  const fresh = row(both, `claude/${NEW}/high`)
  assert.equal(fresh.runs, 0)
  assert.equal(fresh.modelRuns, 0)
  // List place Beta(3, 1) plus two borrowed runs at 1.
  assert.equal(fresh.score, 0.833)
  assert.equal(row(both, `claude/${OLD}/high`), undefined)
  assert.equal(plan(config, both, undefined, events).model, NEW)
  assert.equal(row(both, `claude/${NEW}/high`, [...events, ...card(7, `claude/${NEW}/high`)]).runs, 1)
  const report = buildReport(snapshot({ config, events: [...events, ...card(7, `claude/${NEW}/high`)], now: NOW }))
  assert.deepEqual(report.perArm.map((item) => [item.arm, item.success]), [[`claude/${OLD}/high`, 6], [`claude/${NEW}/high`, 1]])
})

test('a retry of a job on the old version steps up from the new one', () => {
  const config = testConfig({ arms: [opus, { ...opus, effort: 'medium' }] })
  const events = runEvents({ run: 'r1', dispatch: 'ctx_job', arm: `claude/${OLD}/medium`, outcome: 'failure' })
  const result = plan(config, both, { role: 'writer', level: 'M', retryOf: 'ctx_job' }, events)
  assert.equal(result.arm, `claude/${NEW}/high`)
  assert.equal(result.escalatedFrom, `claude/${OLD}/medium`)
  const hard = runEvents({ run: 'r2', dispatch: 'ctx_hard', arm: `claude/${OLD}/high`, outcome: 'failure' })
  assert.equal(plan(config, both, { role: 'writer', level: 'M', retryOf: 'ctx_hard' }, hard).model, FABLE)
})

test('security reviews go to the newest Opus, and Claude code still gets another family', () => {
  const config = testConfig({ arms: [opus, { ...opus, model: 'claude-opus-5-4' }, sonnet, grok] })
  const ask = { role: 'reviewer', level: 'M', security: true }
  assert.equal(plan(config, both, ask).model, NEW)
  assert.equal(plan(config, {}, ask).model, OLD)
  assert.equal(plan(config, both, { ...ask, author: 'claude' }).agent, 'grok')
  for (const writer of [`claude/${OLD}/high`, `claude/${NEW}/high`]) {
    assert.equal(plan(config, both, { role: 'reviewer', level: 'M', writer }).agent, 'grok')
  }
})

test('a launch that names the old version keeps it', () => {
  const snap = snapshot({ config: testConfig({ arms: [opus] }), events: [], now: NOW, modelAvailability: both })
  assert.equal(bestArmFor(snap, 'claude').model, NEW)
  assert.equal(bestArmFor(snap, 'claude', OLD).id, `claude/${OLD}/high`)
})

test('the command line prints the upgrade in Italian', async () => {
  const tmp = tempDir()
  tmp.write('config.json', { arms: [opus], history: { orcaDb: 'off' } })
  const out = []
  try {
    const code = await main(['route', '--role', 'writer', '--dry-run', '--no-live', '--lang', 'it'],
      { out: (text) => out.push(text), err: (text) => { throw new Error(text) } }, { ARKROUTER_HOME: tmp.dir }, { lookupModels: async () => both })
    assert.equal(code, 0)
    assert.match(out.join('\n'), /--model claude-opus-5-6 [\s\S]*versione più recente disponibile/)
  } finally {
    tmp.cleanup()
  }
})

const at = (id, reward, n, extra = {}) => Array.from({ length: n }, (_, i) => [
  ...runEvents({ run: `${id}-${i}`, dispatch: `ctx_${id}_${i}`, arm: id.replaceAll('+', '/'), t: NOW - DAY - i * 1000, ...extra }),
  { type: 'record', t: NOW - DAY + 1000, target: `ctx_${id}_${i}`, kind: reward ? 'approve' : 'correct', via: 'cli', source: 'owner', author: 'owner' }
]).flat()
const cell = (snap, id, role = 'writer', level = 'M') => status(snap, { role, level }).arms.find((arm) => arm.arm === id)
const view = (config, events, modelAvailability) => snapshot({ config, events, now: NOW, modelAvailability })
const ID = (model, effort = 'high') => `claude/${model}/${effort}`
const key = (model) => ID(model).replaceAll('/', '+')

test('a new version borrows a weak start from the one it replaced, for the same role and level', () => {
  const config = testConfig({ arms: [opus, sonnet] })
  const events = at(key(OLD), 1, 8)
  const snap = view(config, events, both)
  const row = cell(snap, ID(NEW))
  assert.equal(row.runs, 0)
  assert.equal(row.score, 0.75)
  assert.equal(row.borrowedStart.from, OLD)
  assert.equal(row.borrowedStart.runs, 8)
  assert.equal(row.borrowedStart.weight, 2)
  assert.equal(cell(snap, ID(NEW), 'writer', 'L').borrowedStart, null)
  assert.equal(cell(snap, ID(NEW), 'reviewer').borrowedStart, null)
  const result = plan(config, both, undefined, events)
  assert.equal(result.model, NEW)
  assert.match(result.score, /\(0 runs, 30 d, borrowed start\)/)
  assert.match(formatRoute(result), /note: starting score borrowed from claude-opus-5-5 \(8 runs, 2\.00 weight\)/)
  assert.match(formatRoute(result, 'it'), /voto iniziale preso in prestito da claude-opus-5-5 \(8 lavori, peso 2\.00\)/)
  assert.match(formatStatus(status(snap), 'en'), /starting score borrowed from claude-opus-5-5/)
  assert.match(formatStatus(status(snap), 'it'), /voto iniziale preso in prestito/)
  assert.equal(cleanEvent(routeEvent(result, {}, NOW, 'route_000000000002')).borrowedStart, true)
})

test('own results outweigh the borrowed start, which ends after a few runs', () => {
  const config = testConfig({ arms: [opus] })
  const old = at(key(OLD), 1, 20)
  const score = (n) => cell(view(config, [...old, ...at(key(NEW), 0, n)], both), ID(NEW))
  // An owner correction scores 0.3: three own runs pull 0.75 down past halfway.
  assert.equal(score(0).score, 0.75)
  assert.ok(score(3).score < 0.6, String(score(3).score))
  assert.equal(score(3).runs, 3)
  assert.equal(score(5).borrowedStart, null)
})

test('old runs stay under the old name and count once', () => {
  const config = testConfig({ arms: [opus] })
  const events = at(key(OLD), 1, 8)
  const before = view(config, events, {})
  const after = view(config, events, both)
  assert.equal(after.observationCount, before.observationCount)
  assert.deepEqual([...after.stats], [...before.stats])
  assert.ok([...after.stats.keys()].every((name) => !name.includes(NEW)))
  assert.deepEqual(buildReport(after).perArm.map((row) => row.arm), [ID(OLD)])
})

test('a chain of versions shares one capped borrow, newest first', () => {
  const next = 'claude-opus-5-7'
  const config = testConfig({ arms: [opus] })
  const available = lists({ claude: [next, NEW, OLD, FABLE] })
  const full = cell(view(config, [...at(key(OLD), 1, 8), ...at(key(NEW), 0, 8)], available), ID(next))
  assert.equal(full.borrowedStart.from, NEW)
  assert.equal(full.borrowedStart.weight, 2)
  assert.equal(full.score, 0.4)
  const thin = cell(view(config, [...at(key(OLD), 1, 8), ...at(key(NEW), 0, 1)], available), ID(next))
  assert.equal(thin.borrowedStart.from, `${NEW}, ${OLD}`)
  assert.ok(Math.abs(thin.borrowedStart.weight - 2) < 1e-9)
  // 5.6 has no runs, only its own borrowed start: 5.7 reads the runs of 5.5, not that start.
  assert.equal(cell(view(config, at(key(OLD), 1, 8), available), ID(next)).score, 0.75)
  const retry = plan(config, available, { role: 'writer', level: 'M', retryOf: 'ctx_job' },
    runEvents({ run: 'r1', dispatch: 'ctx_job', arm: ID(NEW), outcome: 'failure' }))
  assert.equal(retry.model, FABLE)
})

test('the other efforts of the new version and the old version share the cap', () => {
  const config = testConfig({ arms: [opus, { ...opus, effort: 'medium' }] })
  const row = cell(view(config, [...at(key(OLD), 1, 8), ...at(ID(NEW, 'medium').replaceAll('/', '+'), 0, 8)], both), ID(NEW))
  assert.equal(row.modelWeight, 2)
  assert.equal(row.borrowedStart, null)
  const lower = testConfig({ arms: [opus], learning: { modelBorrowWeight: 1 } })
  assert.equal(cell(view(lower, at(key(OLD), 1, 8), both), ID(NEW)).borrowedStart.weight, 1)
  const higher = testConfig({ arms: [opus], learning: { modelBorrowWeight: 10 } })
  assert.equal(cell(view(higher, at(key(OLD), 1, 8), both), ID(NEW)).borrowedStart.weight, 2)
})

test('a borrowed start does not end the first-reviews check', () => {
  const config = testConfig({ arms: [opus] })
  const reviews = (model) => [1, 2, 3, 4].flatMap((n) => [
    ...runEvents({ run: `${model}-${n}`, dispatch: `ctx_${model}_${n}`, arm: ID(model), role: 'reviewer' }),
    { type: 'record', t: NOW - 2 * DAY, target: `ctx_${model}_${n}`, kind: 'scorecard', found: 3, falseAlarms: 0, missed: 0, via: 'cli', source: 'review', author: 'owner' }
  ])
  const ask = { role: 'reviewer', level: 'M' }
  assert.equal(plan(config, {}, ask, reviews(OLD)).secondCheck, false)
  const first = plan(config, both, ask, reviews(OLD))
  assert.ok(first.borrowedStart)
  assert.match(formatRoute(first), /second check: new reviewer/)
  assert.equal(plan(config, both, ask, [...reviews(OLD), ...reviews(NEW)]).secondCheck, false)
})

test('a tie between new versions goes to the one whose replaced version scored higher, then to cost', () => {
  const newSonnet = 'claude-sonnet-5-6'
  const available = lists({ claude: [NEW, OLD, newSonnet, sonnet.model, FABLE] })
  // A small cap keeps both starts within the margin: 0.519 and 0.491.
  const config = testConfig({ arms: [opus, sonnet], learning: { modelBorrowWeight: 0.08 } })
  const sonnetKey = `claude+${sonnet.model}+medium`
  const strongOpus = [...at(key(OLD), 1, 8), ...at(sonnetKey, 0, 8)]
  assert.equal(plan(config, available, undefined, strongOpus).model, NEW, 'the dearer arm wins on the old score')
  assert.equal(plan(config, available, undefined, [...at(key(OLD), 0, 8), ...at(sonnetKey, 1, 8)]).model, newSonnet)
  // Equal old scores, or an old score on one side only, leave the tie to cost.
  assert.equal(plan(config, available, undefined, [...at(key(OLD), 1, 8), ...at(sonnetKey, 1, 8)]).model, newSonnet)
  assert.equal(plan(config, available, undefined, at(key(OLD), 1, 8)).model, newSonnet)
  // Outside the margin the score decides, whatever the old one was.
  const wide = testConfig({ arms: [opus, sonnet], learning: { modelBorrowWeight: 0.08, tieMargin: 0.001 } })
  assert.equal(plan(wide, available, undefined, [...at(key(OLD), 0, 8), ...at(sonnetKey, 1, 8)]).model, newSonnet)
})

test('the replaced version stops deciding ties after 5 own runs in the role', () => {
  const stats = new Map()
  const cellOf = (id, s, f, runs) => { for (const level of ['M', '*']) stats.set(`${id}|writer|${level}`, { s, f, n: s + f, runs, imported: 0 }) }
  cellOf('claude/old-a/high', 8, 0, 8)
  cellOf('claude/old-b/high', 0, 8, 8)
  const arms = [{ id: 'claude/new-a/high', cost: 4 }, { id: 'claude/new-b/high', cost: 2 }]
  const previous = new Map([['claude/new-a/high', ['claude/old-a/high']], ['claude/new-b/high', ['claude/old-b/high']]])
  const learning = { ...testConfig().learning, modelBorrowWeight: 0 }
  const pick = () => choose({ arms, role: 'writer', level: 'M', stats, learning, order: [], rand: () => 0.5, explore: false, sample: false, previous }).pick.arm.id
  assert.equal(pick(), 'claude/new-a/high')
  cellOf('claude/new-a/high', 2, 2, 4)
  assert.equal(pick(), 'claude/new-a/high')
  cellOf('claude/new-a/high', 2.5, 2.5, 5)
  assert.equal(pick(), 'claude/new-b/high')
})

test('an upgraded arm keeps the properties of the newest version it replaces', () => {
  const older = { ...opus, model: 'claude-opus-5-4', cost: 2, pool: 'old' }
  const newer = { ...opus, cost: 4, pool: 'new' }
  for (const arms of [[older, newer], [newer, older]]) {
    const [arm] = upgradeConfig(testConfig({ arms }), both).arms
    assert.deepEqual([arm.model, arm.cost, arm.pool], [NEW, 4, 'new'])
  }
})

test('a damaged cached list is skipped row by row, or read again', async () => {
  const tmp = tempDir()
  const config = testConfig({ arms: [opus] })
  const lookup = (models) => {
    tmp.write('model-list-claude.json', { at: NOW - 1000, listed: true, models })
    return createModelLookup({ directory: tmp.dir, clock: () => NOW, read: async () => ({ models: [{ id: 'claude-opus-5-7' }] }) })(config)
  }
  try {
    assert.equal(models(config, await lookup([null, { id: NEW, efforts: 'high' }, 7]))[0], NEW)
    assert.equal(models(config, await lookup([null]))[0], 'claude-opus-5-7')
  } finally { tmp.cleanup() }
})

test('a list with no fetch time, or an ISO one, still upgrades', async () => {
  const config = testConfig({ arms: [opus] })
  const read = (fetchedAt) => createModelLookup({ clock: () => NOW, read: async () => ({ models: [{ id: NEW }], fetchedAt }) })(config)
  for (const fetchedAt of [null, undefined, 'soon', new Date(NOW - HOUR).toISOString()]) assert.equal(models(config, await read(fetchedAt))[0], NEW)
  assert.equal(models(config, await read(new Date(NOW - 2 * DAY).toISOString()))[0], OLD)
})

test('record and status on the command line know the pool of an upgraded arm', async () => {
  const tmp = tempDir()
  tmp.write('config.json', { arms: [{ ...opus, pool: 'work' }], history: { orcaDb: 'off' }, sources: NO_SOURCES })
  const now = Date.now()
  tmp.write('events.jsonl', [
    { type: 'route', t: now - 60_000, route: 'route_aaaaaaaaaaaa', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', reserved: 1.5 },
    { type: 'launch', t: now - 30_000, run: 'run_1', agent: 'claude', arm: `claude/${NEW}/high` },
    { type: 'tag', t: now - 29_000, run: 'run_1', role: 'writer', level: 'M', dispatch: 'ctx_1', route: 'route_aaaaaaaaaaaa', labelSource: 'spec' }
  ].map((event) => JSON.stringify(event)).join('\n') + '\n')
  const run = async (...args) => {
    const out = []
    const code = await main(args, { out: (text) => out.push(text), err: (text) => out.push(text) }, { ARKROUTER_HOME: tmp.dir }, { ...OWNER_DEPS, lookupModels: async () => both })
    return { code, text: out.join('\n') }
  }
  try {
    const view = JSON.parse((await run('status', '--no-live', '--json')).text)
    assert.ok(view.pools.find((pool) => pool.pool === 'work').reserved > 0, JSON.stringify(view.pools))
    assert.match((await run('record', 'ctx_1', '--limit-until', '30')).text, /^paused work until/)
  } finally { tmp.cleanup() }
})
