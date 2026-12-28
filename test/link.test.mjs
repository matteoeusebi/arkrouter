// Pool mapping, the route-to-worker link, outcomes for linked and restored runs, the command line
// outcome, and the incremental history import.
import { strict as assert } from 'node:assert'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { readDispatchParents } from '../src/core/dispatch-parents.mjs'
import { poolOf } from '../src/core/arms.mjs'
import { normalizeConfig } from '../src/core/config.mjs'
import { fillFromOrca, importHistory, orcaDbPath } from '../src/core/history.mjs'
import { activeReservations, launchLinks, linkEvent, matchRoute, openRoutes, openRunsByTerminal, routeIdIn } from '../src/core/link.mjs'
import { carryForward, readQuota, reading, unusedOrcaPools } from '../src/core/quota.mjs'
import { observations } from '../src/core/rewards.mjs'
import { formatStatus, route, snapshot, status } from '../src/core/router.mjs'
import { cleanEvent, createStore } from '../src/core/store.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

const weekly = (pool, used, elapsedShare = 0.3) =>
  reading({ pool, window: 'weekly', used, resetsAt: NOW + 7 * DAY * (1 - elapsedShare), windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const snap = (config, readings, events = []) => snapshot({ config, events, quota: { readings }, now: NOW })

/** The catalog the owner runs, with no `pool` written by hand. */
const OWNER_ARMS = [
  { agent: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
  { agent: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  { agent: 'pi', model: 'openai/gpt-6.2-sol', effort: 'high' },
  { agent: 'grok', model: 'grok-4.7', effort: 'medium' },
  { agent: 'antigravity', model: 'gemini-4-neon', effort: 'medium' }
]

describe('pool mapping', () => {
  test('every arm draws from the pool named after what it runs on', () => {
    const { config } = normalizeConfig({ arms: OWNER_ARMS, sources: NO_SOURCES }, '/home/test')
    const pools = Object.fromEntries(config.arms.map((arm) => [arm.agent, arm.pool]))
    assert.deepEqual(pools, { codex: 'codex', claude: 'claude', pi: 'credits:openai', grok: 'grok', antigravity: 'antigravity:gemini' })
    assert.equal(poolOf({ agent: 'grok', model: 'grok-4.7' }), 'grok')
  })

  test('writer S and M can pick grok when its quota is behind pace and the others are not', () => {
    const config = testConfig({ arms: OWNER_ARMS.filter((arm) => ['grok', 'claude'].includes(arm.agent)) })
    const s = snap(config, [weekly('grok', 12, 0.29), weekly('claude', 80, 0.5)])
    for (const level of ['S', 'M']) {
      const picks = new Set()
      for (let seed = 1; seed <= 40; seed++) picks.add(route(s, { role: 'writer', level }, seededRandom(seed)).agent)
      assert.ok(picks.has('grok'), `grok never picked for writer ${level}`)
    }
    const result = route(s, { role: 'writer', level: 'M' }, seededRandom(3))
    assert.equal(result.tier, 'main')
  })

  test('status warns when a hand-written pool hides the pool that has data', () => {
    const wrong = testConfig({ arms: [{ agent: 'grok', model: 'grok-4.7', effort: 'medium', pool: 'cursor' }] })
    const view = status(snap(wrong, [weekly('grok', 12, 0.29)]))
    assert.equal(view.arms[0].pool, 'cursor')
    assert.equal(view.warnings.length, 1)
    assert.match(view.warnings[0], /grok\/grok-4\.7\/medium uses pool "cursor".*pool "grok" does/)
    assert.match(formatStatus(view), /\nwarning: grok\/grok-4\.7\/medium uses pool "cursor"/)
    const right = testConfig({ arms: [{ agent: 'grok', model: 'grok-4.7', effort: 'medium' }] })
    const fixed = status(snap(right, [weekly('grok', 12, 0.29)]))
    assert.deepEqual(fixed.warnings, [])
    assert.equal(fixed.arms[0].pool, 'grok')
    assert.notEqual(fixed.arms[0].status, 'quota unknown')
  })
})

const routeEv = (id, arm, extra = {}) => ({ type: 'route', t: NOW - 5 * MINUTE, route: id, arm, pool: poolOf({ agent: arm.split('/')[0], model: arm.split('/')[1] }), role: 'writer', level: 'M', reserved: 1.5, ...extra })

describe('link', () => {
  test('the route id is read from the task text', () => {
    assert.equal(routeIdIn('Role: writer. Route: route_0123456789ab. --dispatch-id ctx_1'), 'route_0123456789ab')
    assert.equal(routeIdIn('no id here, route_short'), null)
  })

  test('prefers the latest exact arm before the latest eligible route from the parent chat', () => {
    const a = routeEv('route_aaaaaaaaaaaa', 'codex/gpt-test-1/high', { chat: 'parent' })
    const b = routeEv('route_bbbbbbbbbbbb', 'claude/claude-test-1/medium', { chat: 'parent', t: NOW - 4 * MINUTE })
    const other = routeEv('route_cccccccccccc', b.arm, { chat: 'other', t: NOW - MINUTE })
    const review = routeEv('route_dddddddddddd', b.arm, { chat: 'parent', role: 'reviewer', t: NOW - MINUTE })
    const open = openRoutes([a, b, other, review], 15, NOW)
    assert.deepEqual(matchRoute(open, { routeId: a.route, arm: a.arm }), { route: a, same: true })
    assert.deepEqual(matchRoute(open, { parentChat: 'orca_session_id:parent', role: 'writer', arm: a.arm }), { route: a, same: true })
    assert.deepEqual(matchRoute(open, { parentChat: 'parent', role: 'writer', arm: 'codex/gpt-test-1/low' }), { route: b, same: false })
    assert.equal(matchRoute(open, { parentChat: 'missing', arm: b.arm }), null)
  })

  test('status launches resolve provider handles, claim a route once and record the actual arm', async () => {
    const config = testConfig({ quota: { linkMinutes: 10 }, history: { orcaDb: 'fixture.db' } })
    const route = routeEv('route_aaaaaaaaaaaa', 'codex/gpt-test-1/high', { chat: 'parent' })
    const stale = routeEv('route_bbbbbbbbbbbb', route.arm, { chat: 'parent', t: NOW - 11 * MINUTE })
    const future = routeEv('route_cccccccccccc', route.arm, { chat: 'parent', t: NOW + 2 * MINUTE })
    const start = { type: 'launch', via: 'status', run: 'run_1', session: 'worker1', t: NOW, agent: 'claude', model: 'claude-test-1', effort: 'medium' }
    const next = { ...start, run: 'run_2', session: 'worker2', t: NOW + MINUTE }
    const rows = await readDispatchParents(config, NOW - DAY, {
      run: async () => JSON.stringify([
        { dispatch: 'ctx_1', session: 'journal1', parentChat: 'parent', spec: 'Role: writer.', started: new Date(NOW).toISOString() },
        { dispatch: 'ctx_2', session: 'journal2', parentChat: 'parent', spec: 'Role: writer.', started: new Date(NOW + MINUTE).toISOString() }
      ]),
      sessionIds: new Map([['worker1', 'journal1'], ['worker2', 'journal2']])
    })
    const events = [stale, route, start, next, future]
    const links = launchLinks(events, rows, config)
    assert.equal(links.length, 1)
    assert.deepEqual(links[0], {
      type: 'link', t: NOW, route: route.route, run: start.run, dispatch: 'ctx_1', arm: 'claude/claude-test-1/medium',
      proposed: route.arm, pool: 'claude', reserved: 1.5, role: 'writer', level: 'M', same: false
    })
    assert.deepEqual(launchLinks([...events, ...links], rows, config), [])
  })

  test('a linked or old route is no longer open', () => {
    const a = routeEv('route_aaaaaaaaaaaa', 'codex/gpt-test-1/high')
    const old = routeEv('route_dddddddddddd', 'codex/gpt-test-1/high', { t: NOW - HOUR })
    assert.deepEqual(openRoutes([a, old], 30, NOW).map((event) => event.route), ['route_aaaaaaaaaaaa'])
    const link = linkEvent({ match: { route: a, same: true }, run: 'run_1', dispatch: 'ctx_1', arm: a.arm, now: NOW })
    assert.deepEqual(openRoutes([a, link], 30, NOW), [])
  })

  test('a different arm moves the reserved quota to the pool it really uses', () => {
    const a = routeEv('route_aaaaaaaaaaaa', 'claude/claude-test-1/medium', { reserved: 3.5 })
    assert.deepEqual(activeReservations([a], 30, NOW), [{ pool: 'claude', reserved: 3.5, t: a.t, level: 'M', route: a.route }])
    const same = linkEvent({ match: { route: a, same: true }, run: 'run_1', arm: a.arm, now: NOW })
    assert.deepEqual(activeReservations([a, same], 30, NOW), [{ pool: 'claude', reserved: 3.5, t: a.t, level: 'M', route: a.route }])
    const moved = linkEvent({ match: { route: a, same: false }, run: 'run_1', arm: 'codex/gpt-test-1/high', poolOfArm: 'codex', now: NOW })
    assert.equal(moved.same, false)
    assert.deepEqual(activeReservations([a, moved], 30, NOW), [{ pool: 'codex', reserved: 3.5, t: a.t, level: 'M', route: a.route }])
    // In the snapshot the claude pool is free again and the codex pool carries the reservation.
    // (A reservation counts only when it is newer than the pool's last reading.)
    const fresh = { ...a, t: NOW - 20_000 }
    const movedFresh = { ...moved, t: NOW - 10_000 }
    const before = snap(testConfig(), [weekly('claude', 40), weekly('codex', 40)], [fresh])
    assert.equal(before.poolByName.get('claude').reserved, 3.5)
    const after = snap(testConfig(), [weekly('claude', 40), weekly('codex', 40)], [fresh, movedFresh])
    assert.equal(after.poolByName.get('claude').reserved, 0)
    assert.equal(after.poolByName.get('codex').reserved, 3.5)
  })

  test('the link event is kept by the log', () => {
    const a = routeEv('route_aaaaaaaaaaaa', 'codex/gpt-test-1/high')
    const link = linkEvent({ match: { route: a, same: false }, run: 'run_1', dispatch: 'ctx_1', arm: 'codex/gpt-test-0/high', poolOfArm: 'codex', now: NOW })
    const kept = cleanEvent(link)
    for (const field of ['route', 'run', 'dispatch', 'arm', 'proposed', 'pool', 'reserved', 'role', 'level', 'same']) assert.equal(kept[field], link[field], field)
  })
})

describe('outcomes of linked runs', () => {
  const config = testConfig()
  const base = (arm, labelSource = 'default') => [
    { type: 'route', t: NOW - 10 * MINUTE, route: 'route_aaaaaaaaaaaa', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'architect', level: 'L', reserved: 2 },
    { type: 'launch', t: NOW - 9 * MINUTE, run: 'run_1', agent: 'codex', arm, terminal: 't1' },
    { type: 'tag', t: NOW - 9 * MINUTE + 1000, run: 'run_1', terminal: 't1', role: 'writer', level: 'M', dispatch: 'ctx_work1', labelSource }
  ]
  const link = (arm) => ({ type: 'link', t: NOW - 9 * MINUTE + 2000, route: 'route_aaaaaaaaaaaa', run: 'run_1', dispatch: 'ctx_work1', arm, proposed: 'codex/gpt-test-1/high', pool: 'codex', reserved: 2, role: 'architect', level: 'L', same: arm === 'codex/gpt-test-1/high' })

  test('a launch with no arm is counted on the proposed arm, with the role and level of the route', () => {
    const events = [...base(undefined), link('codex/gpt-test-1/high'), { type: 'outcome', t: NOW - 2 * MINUTE, run: 'run_1', outcome: 'success' }]
    const { observations: obs, jobs } = observations(events, NOW, config.arms)
    assert.equal(obs.length, 0)
    const job = jobs.get('ctx_work1')
    assert.equal(job.arm, 'codex/gpt-test-1/high')
    assert.equal(job.role, 'architect')
    assert.equal(job.level, 'L')
  })

  test('the arm that really ran gets the score, and a role line in the task wins over the route', () => {
    const events = [...base('codex/gpt-test-0/high', 'spec'), link('codex/gpt-test-0/high'), { type: 'outcome', t: NOW - 2 * MINUTE, run: 'run_1', outcome: 'failure' }]
    const { observations: obs } = observations(events, NOW, config.arms)
    assert.equal(obs[0].arm, 'codex/gpt-test-0/high')
    assert.equal(obs[0].r, 0)
    assert.equal(obs[0].role, 'writer')
  })

  test('a run restored after a restart still gets its outcome', () => {
    const events = [...base('codex/gpt-test-1/high'), link('codex/gpt-test-1/high')]
    const open = openRunsByTerminal(events, NOW, DAY)
    assert.equal(open.get('t1').run, 'run_1')
    assert.equal(open.get('t1').tagged, true)
    assert.equal(open.get('t1').dispatch, 'ctx_work1')
    const done = openRunsByTerminal([...events, { type: 'outcome', t: NOW, run: 'run_1', outcome: 'success' }], NOW, DAY)
    assert.equal(done.get('t1').lastOutcome, 'success')
    assert.equal(openRunsByTerminal(events, NOW + 2 * DAY, DAY).size, 0)
    const aliased = openRunsByTerminal(
      [
        { type: 'launch', t: NOW, run: 'run_2', agent: 'codex' },
        { type: 'alias', t: NOW + 1, run: 'run_2', terminal: 't2' }
      ],
      NOW + 2,
      DAY
    )
    assert.equal(aliased.get('t2').run, 'run_2')
  })
})

async function run(dir, ...argv) {
  const out = []
  const err = []
  const code = await main(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, { ARKROUTER_HOME: dir }, OWNER_DEPS)
  return { code, out: out.join('\n'), err: err.join('\n') }
}
const logOf = (dir) => readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const ARMS = [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }, { agent: 'claude', model: 'claude-test-1', effort: 'medium' }]

describe('command line', () => {
  test('route prints its id, and record --outcome counts a route nothing was linked to', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
      const routed = await run(tmp.dir, 'route', '--caller', 'Tester', '--role', 'writer', '--level', 'M', '--no-live')
      assert.match(routed.out, /\nroute id: route_[0-9a-f]{12}/)
      const id = /route id: (route_[0-9a-f]{12})/.exec(routed.out)[1]
      const done = await run(tmp.dir, 'record', id, '--outcome', 'success')
      assert.equal(done.code, 0, done.err)
      const view = JSON.parse((await run(tmp.dir, 'status', '--json', '--no-live')).out)
      assert.equal(view.runs, 1)
      assert.equal(view.finished, 1)
      assert.equal(view.objective, 0)
      assert.equal((await run(tmp.dir, 'record', 'ctx_unknown', '--outcome', 'success')).code, 2)
      assert.equal((await run(tmp.dir, 'record', id, '--outcome', 'great')).code, 2)
    } finally {
      tmp.cleanup()
    }
  })

  test('record --outcome on a known dispatch adds the outcome to its run', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
      const t = Date.now() - 5 * MINUTE
      const lines = [
        { v: 1, type: 'launch', t, run: 'run_9', agent: 'codex', arm: 'codex/gpt-test-1/high' },
        { v: 1, type: 'tag', t: t + 1, run: 'run_9', role: 'writer', level: 'M', dispatch: 'ctx_nine' }
      ]
      writeFileSync(path.join(tmp.dir, 'events.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
      assert.equal((await run(tmp.dir, 'record', 'ctx_nine', '--outcome', 'failure')).code, 0)
      const outcome = logOf(tmp.dir).find((event) => event.type === 'outcome')
      assert.equal(outcome.run, 'run_9')
      assert.equal(outcome.outcome, 'failure')
    } finally {
      tmp.cleanup()
    }
  })
})

describe('history import keeps up with the file', () => {
  const row = (dispatch, extra = {}) => JSON.stringify({ dispatch, modello: 'gpt-test-1', ruolo: 'sviluppatore', sforzo: 'alto', stato: 'completed', ...extra }) + '\n'
  test('rows added later are imported once, with no duplicates', async () => {
    const tmp = tempDir()
    try {
      const history = path.join(tmp.dir, 'history.jsonl')
      writeFileSync(history, row('ctx_old1') + row('ctx_old2'))
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { path: history, orcaDb: 'off' } })
      const imports = () => logOf(tmp.dir).filter((event) => event.type === 'import')
      await run(tmp.dir, 'status', '--no-live')
      assert.equal(imports().length, 2)
      await run(tmp.dir, 'status', '--no-live')
      assert.equal(imports().length, 2, 'unchanged file adds nothing')
      appendFileSync(history, row('ctx_new3') + row('ctx_old1'))
      await run(tmp.dir, 'route', '--dry-run', '--no-live')
      assert.deepEqual(imports().map((event) => event.key.split('|')[0]).sort(), ['ctx_new3', 'ctx_old1', 'ctx_old2'])
      // A scorecard written later for a dispatch already imported as a plain run is a new entry.
      appendFileSync(history, row('ctx_old2', { ruolo: 'revisore', pagella: { veri: 2, falsi: 0, mancati: 0, data: '2026-12-10' } }))
      await run(tmp.dir, 'status', '--no-live')
      assert.equal(imports().length, 4)
    } finally {
      tmp.cleanup()
    }
  })
})

describe('a pool Orca stopped reporting', () => {
  // What `orca account list --json` says for a provider with no subscription and no data.
  const payload = {
    result: {
      rateLimits: {
        grok: { provider: 'grok', status: 'ok', weekly: { usedPercent: 12, windowMinutes: 10080, resetsAt: NOW + 5 * DAY }, updatedAt: NOW - MINUTE, error: null },
        cursor: { provider: 'cursor', session: null, weekly: null, updatedAt: 0, error: null, status: 'unavailable' },
        copilot: { provider: 'copilot', status: 'unavailable', updatedAt: NOW, error: 'No sign-in found' }
      }
    }
  }
  test('only a provider with no usage and no error is unused', () => {
    assert.deepEqual(unusedOrcaPools(payload), ['cursor'])
    assert.deepEqual(unusedOrcaPools({}), [])
  })

  test('its old reading is not carried forward, other old readings still are', () => {
    const old = (pool) => ({ pool, window: 'monthly', used: 11, resetsAt: NOW + 20 * DAY, windowMs: 30 * DAY, updatedAt: NOW - 6 * HOUR, source: 'orca' })
    const kept = carryForward([old('cursor'), old('copilot')], [], NOW, ['cursor'])
    assert.deepEqual(kept.map((r) => r.pool), ['copilot'])
    assert.equal(carryForward([old('cursor')], [], NOW).length, 1, 'without the list, an old reading is remembered as before')
  })

  test('readQuota names the unused pools, and a pool another source read is not one', async () => {
    const config = testConfig({ sources: { orca: true, claudeCache: false, codexLogs: false, piLogs: false } })
    const result = await readQuota(config, { now: NOW, run: async () => JSON.stringify(payload) })
    assert.deepEqual(result.gone, ['cursor'])
    assert.ok(result.readings.some((r) => r.pool === 'grok'))
  })
})

describe('scorecards the registry wrote before it knew the model', () => {
  const rows = [{ dispatch: 'ctx_pagella1', pagella: { veri: 4, falsi: 0, mancati: 0, data: '2026-12-10' } }, { dispatch: 'ctx_known', modello: 'gpt-test-1', stato: 'completed' }]
  const answer = JSON.stringify([{ id: 'ctx_pagella1', model: 'gpt-test-1', spec: 'Ruolo: revisore, sola lettura. Sforzo: alto.\n\nRileggi.' }])

  test('the model, role and effort come from Orca database, read only', async () => {
    const asked = []
    const filled = await fillFromOrca(rows, '/db', async (db, sql) => (asked.push([db, sql]), answer))
    assert.deepEqual(filled[0], { ...rows[0], modello: 'gpt-test-1', ruolo: 'revisore', sforzo: 'alto' })
    assert.deepEqual(filled[1], rows[1])
    assert.equal(asked.length, 1)
    assert.match(asked[0][1], /where d\.id in \('ctx_pagella1'\)/)
    assert.doesNotMatch(asked[0][1], /ctx_known/)
  })

  test('an error, no database or an unsafe id leaves the rows alone', async () => {
    assert.deepEqual(await fillFromOrca(rows, '/db', async () => { throw new Error('no sqlite3') }), rows)
    assert.deepEqual(await fillFromOrca(rows, null, async () => answer), rows)
    const unsafe = [{ dispatch: "x'; drop table tasks; --", pagella: {} }]
    let called = false
    await fillFromOrca(unsafe, '/db', async () => ((called = true), '[]'))
    assert.equal(called, false)
    assert.equal(orcaDbPath({ orcaDb: 'off' }, '/h', 'darwin'), null)
    assert.equal(orcaDbPath({}, '/h', 'darwin'), '/h/Library/Application Support/orca/orchestration.db')
    assert.equal(orcaDbPath({}, '/h', 'linux'), path.join(process.env.XDG_CONFIG_HOME || '/h/.config', 'orca', 'orchestration.db'))
  })

  test('the scorecard is imported once it has a model, and only once', async () => {
    const tmp = tempDir()
    try {
      const file = path.join(tmp.dir, 'history.jsonl')
      writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
      const config = testConfig({ history: { path: file, orcaDb: '/db' } })
      const store = createStore(tmp.dir)
      const first = await importHistory({ config, store, run: async () => answer })
      assert.equal(first.imported, 2)
      assert.equal((await importHistory({ config, store, run: async () => answer })).imported, 0)
      const card = (await store.read(0)).find((event) => event.key?.startsWith('ctx_pagella1|scorecard'))
      assert.equal(card.role, 'reviewer')
      assert.equal(card.reward, 1)
    } finally {
      tmp.cleanup()
    }
  })
})
