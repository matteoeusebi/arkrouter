// A balance read on the provider's page: recorded with `credits set`, and the start of the estimate.
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { creditReadings, describeAlert, loadQuotaCache, readQuota, saveQuotaCache } from '../src/core/quota.mjs'
import { formatRoute, formatStatus, route, snapshot, status } from '../src/core/router.mjs'
import { DAY, HOUR, seededRandom } from '../src/core/util.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

// NOW is 10 December 2026: a budget renewing on the 1st is in its window since 1 December.
const START = Date.UTC(2026, 11, 1)
const arms = [{ agent: 'pi', model: 'openai/gpt-test-1', effort: 'medium', cost: 1 }]
const budgets = { openai: { budget: 109, renewsOn: 1 } }
const config = testConfig({ arms, credits: budgets })
const paid = { at: NOW, items: { openai: [[START + DAY, 28], [NOW - HOUR, 2]] } }
const balance = (remaining, at, t = at) => ({ type: 'balance', t, provider: 'openai', remaining, at })
const snap = (events) => snapshot({ config, events, now: NOW, quota: { readings: creditReadings({ openai: 30 }, config.credits, NOW), paid } })
const credit = (s) => s.poolByName.get('credits:openai').windows[0].extra

describe('spent', () => {
  test('is the budget minus the last recorded balance, plus what pi logged after it', () => {
    assert.equal(credit(snap([balance(105.69, NOW - 2 * HOUR)])).spent, 5.31)
    // The last one recorded wins, also when it was read earlier.
    assert.equal(credit(snap([balance(50, NOW - 60000), balance(105.69, NOW - 2 * HOUR, NOW)])).spent, 5.31)
  })
  test('ignores a reading from before the renewal, and without one is what pi logged', () => {
    assert.equal(credit(snap([balance(1, START - HOUR, NOW - HOUR)])).spent, 30)
    assert.equal(credit(snap([])).spent, 30)
    assert.equal(credit(snap([])).balanceAt, undefined)
  })
  test('a shadow budget measures the same spend', () => {
    const shadowed = testConfig({ arms, credits: budgets, shadow: { config: { credits: { openai: 50 } } } })
    const s = snapshot({ config: shadowed, events: [balance(105.69, NOW - 2 * HOUR)], now: NOW, quota: { readings: [], paid } })
    assert.equal(s.quota.readings[0].extra.spent, 5.31)
    assert.equal(s.quota.paid, undefined)
  })
})

describe('the text', () => {
  const events = [balance(20, NOW - HOUR / 2)]
  test('status, routes and alerts say when the balance was read, in both languages', () => {
    for (const [locale, said, old] of [
      ['en', 'balance read on 2026-12-10, then estimated from local logs', /estimate from local logs/],
      ['it', 'saldo letto il 2026-12-10, poi stimato dai log locali', /stima dai log locali/]
    ]) {
      const s = snap(events)
      const view = status(s, { locale })
      const routed = route(s, { role: 'writer', level: 'M', dryRun: true, locale }, seededRandom(1))
      for (const text of [formatStatus(view, locale), formatRoute(routed, locale), describeAlert(view.alerts[0], locale)]) {
        assert.ok(text.includes(said), text)
        assert.doesNotMatch(text, old)
        assert.doesNotMatch(text, /·/)
      }
    }
  })
})

const run = async (dir, argv, deps = OWNER_DEPS) => {
  const out = []
  const err = []
  const code = await main(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, { ARKROUTER_HOME: dir }, deps)
  return { code, out: out.join('\n'), err: err.join('\n') }
}
const eventsIn = (dir) => {
  try { return readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse) } catch { return [] }
}
const fileConfig = (credits) => ({ arms, credits, sources: { ...NO_SOURCES, piLogs: true }, history: { orcaDb: 'off' } })

describe('arkrouter credits set', () => {
  test('records the amount and when it was read', async () => {
    const { dir, write, cleanup } = tempDir()
    write('config.json', fileConfig(budgets))
    const before = Date.now()
    assert.equal((await run(dir, ['credits', 'set', 'openai', '105.69'])).code, 0)
    const at = new Date(before - HOUR).toISOString()
    const second = await run(dir, ['credits', 'set', 'openai', '0', '--at', at, '--lang', 'it'])
    assert.match(second.out, /restano 0 su 109/)
    const [first, last] = eventsIn(dir)
    assert.deepEqual([first.type, first.provider, first.remaining, first.author], ['balance', 'openai', 105.69, 'owner'])
    assert.ok(first.at >= before && first.at <= Date.now())
    assert.equal(last.at, Date.parse(at))
    cleanup()
  })
  test('refuses a bad amount, provider or time, and writes nothing', async () => {
    const { dir, write, cleanup } = tempDir()
    write('config.json', fileConfig(budgets))
    for (const [argv, why] of [
      [['openai', '-1'], /from 0 to the budget, 109/],
      [['openai', '109.01'], /from 0 to the budget/],
      [['openai', 'lots'], /from 0 to the budget/],
      [['openai'], /Use credits set/],
      [['grok', '1'], /Use credits set/],
      [['google', '1'], /No google budget/],
      [['openai', '1', '--at', new Date(Date.now() + HOUR).toISOString()], /future/],
      [['openai', '1', '--at', 'yesterday'], /--at must be/],
      [['openai', '1', '--at'], /--at must be/]
    ]) {
      const result = await run(dir, ['credits', 'set', ...argv])
      assert.equal(result.code, 2, argv.join(' '))
      assert.match(result.err, why)
    }
    assert.deepEqual(eventsIn(dir), [])
    cleanup()
  })
  test('follows the permission rule of record', async () => {
    const { dir, write, cleanup } = tempDir()
    write('config.json', fileConfig(budgets))
    for (const identity of [{ kind: 'session', session: 'worker-session-1' }, { kind: 'unverified', reason: 'test' }]) {
      const result = await run(dir, ['credits', 'set', 'openai', '1'], { identity: async () => identity, sqlite: async () => '[]' })
      assert.equal(result.code, 2)
      assert.match(result.err, /dispatched this work|cannot be verified/)
    }
    assert.deepEqual(eventsIn(dir), [])
    cleanup()
  })
})

describe('a changed budget or renewal day', () => {
  test('takes effect at once over a saved quota reading', async () => {
    const { dir, write, cleanup } = tempDir()
    const home = path.join(dir, 'home')
    const logs = path.join(home, '.pi', 'agent', 'sessions')
    mkdirSync(logs, { recursive: true })
    const now = Date.now()
    writeFileSync(path.join(logs, 'a.jsonl'), JSON.stringify({ timestamp: new Date(now - 1000).toISOString(), message: { provider: 'openai', usage: { cost: { total: 3 } } } }) + '\n')
    const old = testConfig({ arms, credits: { openai: 109 }, sources: { ...NO_SOURCES, piLogs: true } })
    const file = path.join(dir, 'quota.json')
    await saveQuotaCache(file, await readQuota(old, { home, now }))
    assert.ok((await loadQuotaCache(file, DAY)).paid)
    const day = new Date(now + 2 * DAY).getUTCDate()
    write('config.json', fileConfig({ openai: { budget: 200, renewsOn: Math.min(day, 28) } }))
    const result = await run(dir, ['status', '--no-live', '--json'])
    const window = JSON.parse(result.out).pools.find((pool) => pool.pool === 'credits:openai').windows[0]
    assert.equal(window.budget, 200)
    assert.equal(window.renewsOn, Math.min(day, 28))
    assert.equal(new Date(window.renewsAt).getUTCDate(), Math.min(day, 28))
    cleanup()
  })
  test('a saved reading without the paid messages does not show the old budget', () => {
    const changed = testConfig({ arms, credits: { openai: { budget: 109, renewsOn: 16 } } })
    const s = snapshot({ config: changed, events: [], now: NOW, quota: { readings: creditReadings({}, config.credits, NOW), paid: null } })
    assert.equal(s.poolByName.get('credits:openai').state, 'unknown')
  })
})

/** A home with one pi message costing `cost`, and a data folder with `config.json`. */
function piHome(cost, config) {
  const tmp = tempDir()
  const home = path.join(tmp.dir, 'home')
  const logs = path.join(home, '.pi', 'agent', 'sessions')
  mkdirSync(logs, { recursive: true })
  writeFileSync(path.join(logs, 'a.jsonl'), JSON.stringify({ timestamp: new Date(Date.now() - 1000).toISOString(), message: { provider: 'openai', usage: { cost: { total: cost } } } }) + '\n')
  tmp.write('config.json', config)
  return { ...tmp, home, logs }
}
/** os.homedir() follows HOME, so a test never reads this machine's logs. */
async function atHome(home, work) {
  const before = process.env.HOME
  process.env.HOME = home
  try { return await work() } finally { process.env.HOME = before }
}
const oldCache = (dir, age = 0) => {
  const at = Date.now() - age
  const plan = { openai: { budget: 109, renewsOn: 1 } }
  writeFileSync(path.join(dir, 'quota.json'), JSON.stringify({ at, readings: creditReadings({ openai: 28.07 }, plan, at), errors: [] }))
}
const openai = (view) => view.pools.find((pool) => pool.pool === 'credits:openai')

describe('a reading that cannot hold the balance', () => {
  test('is unknown, not the old number', async () => {
    const { dir, write, cleanup } = tempDir()
    write('config.json', fileConfig(budgets))
    oldCache(dir)
    assert.equal((await run(dir, ['credits', 'set', 'openai', '105.69'])).code, 0)
    const pool = openai(JSON.parse((await run(dir, ['status', '--no-live', '--json'])).out))
    assert.equal(pool.state, 'unknown')
    assert.deepEqual(pool.windows, [])
    assert.doesNotMatch(pool.line, /28\.07|estimate from local logs/)
    cleanup()
  })
  test('also when pi logs were turned off after it was read', () => {
    const readings = creditReadings({ openai: 30 }, config.credits, NOW)
    const s = snapshot({ config, events: [balance(105.69, NOW - HOUR)], now: NOW, quota: { readings } })
    assert.equal(s.poolByName.get('credits:openai').state, 'unknown')
  })
})

describe('the last budget removed', () => {
  const codex = [{ agent: 'codex', model: 'gpt-test-1', effort: 'high', cost: 1 }]
  const none = { arms: codex, credits: {}, sources: { ...NO_SOURCES, piLogs: true }, history: { orcaDb: 'off' } }
  test('drops the pool at once on the command line', async () => {
    const { dir, home, cleanup } = piHome(1, none)
    oldCache(dir, HOUR)
    const result = await atHome(home, () => run(dir, ['status', '--json']))
    assert.equal(openai(JSON.parse(result.out)), undefined)
    cleanup()
  })
  test('drops the pool at once in the plugin', async () => {
    const { dir, home, cleanup } = piHome(1, none)
    oldCache(dir, HOUR)
    await atHome(home, () => withWorker(dir, async (worker) => assert.equal(openai(worker.view({})), undefined)))
    cleanup()
  })
})

test('a cache row that is not two numbers is not kept', async () => {
  const { dir, cleanup } = tempDir()
  const file = path.join(dir, 'quota.json')
  for (const items of [{ openai: [[1, 'bad']] }, { openai: [[1]] }, [[[1, 2]]]]) {
    writeFileSync(file, JSON.stringify({ at: Date.now(), readings: [], paid: { at: Date.now(), items } }))
    assert.equal((await loadQuotaCache(file, DAY)).paid, null, JSON.stringify(items))
  }
  cleanup()
})

test('--at refuses a day the month does not have', async () => {
  const { dir, write, cleanup } = tempDir()
  write('config.json', fileConfig(budgets))
  for (const at of ['2026-02-30T10:00:00Z', '2026-04-31T10:00:00+02:00', '2026-02-29T10:00:00Z']) {
    const result = await run(dir, ['credits', 'set', 'openai', '50', '--at', at])
    assert.equal(result.code, 2, at)
    assert.match(result.err, /--at must be/)
  }
  assert.deepEqual(eventsIn(dir), [])
  cleanup()
})

/** The plugin worker in a stand-in Orca, with a way to press the panel's refresh. */
async function withWorker(dir, work) {
  const handlers = {}
  const orca = { hooks: { on() {} }, events: { on() {} }, panels: { handle: (name, fn) => { handlers[name] = fn } }, host: { call: async () => ({}) }, storage: { get: async () => null, set: async () => {} }, log() {} }
  const worker = createWorker(orca, { ARKROUTER_HOME: dir, ARKROUTER_MCP: 'off', ARKROUTER_SESSION_ARMS: 'off', ARKROUTER_WORKTREE_PS: 'off' })
  try {
    await worker.ready
    await work(worker, () => handlers['arkrouter.refresh']({}))
  } finally {
    await worker.stop()
  }
}
const spentOf = (worker) => openai(worker.view({}))?.windows[0]?.spent

describe('the plugin worker', () => {
  test('keeps the paid messages over a poll that could not read them', async () => {
    const { dir, home, logs, cleanup } = piHome(3, fileConfig(budgets))
    await atHome(home, () => withWorker(dir, async (worker, refresh) => {
      assert.equal(spentOf(worker), 3)
      rmSync(logs, { recursive: true })
      // A balance recorded now still applies, on the messages kept from the last good poll.
      writeFileSync(path.join(dir, 'events.jsonl'), JSON.stringify({ v: 1, type: 'balance', t: Date.now(), provider: 'openai', remaining: 99, at: Date.now() - HOUR }) + '\n', { flag: 'a' })
      await refresh()
      assert.equal(spentOf(worker), 13)
    }))
    cleanup()
  })
  test('reads again when a budget is added, also with a poll already running', async () => {
    const without = { ...fileConfig({}), sources: { ...NO_SOURCES, orca: true, piLogs: true } }
    const { dir, home, write, cleanup } = piHome(3, without)
    const slow = path.join(dir, 'orca')
    const started = path.join(dir, 'started')
    writeFileSync(slow, `#!/bin/sh\n: > '${started}'\nsleep 1\necho '{}'\n`)
    chmodSync(slow, 0o755)
    const before = process.env.ORCA_CLI_COMMAND
    process.env.ORCA_CLI_COMMAND = slow
    try {
      await atHome(home, () => withWorker(dir, async (worker, refresh) => {
        rmSync(started)
        const running = refresh()
        while (!existsSync(started)) await new Promise((resolve) => setTimeout(resolve, 10))
        write('config.json', { ...without, credits: budgets })
        await worker.reloadConfig()
        assert.equal(spentOf(worker), 3)
        await running
      }))
    } finally {
      if (before === undefined) delete process.env.ORCA_CLI_COMMAND
      else process.env.ORCA_CLI_COMMAND = before
    }
    cleanup()
  })
})

test('the benchmark gate counts a recorded balance', async () => {
  const bench = [{ agent: 'pi', model: 'openai/gpt-test-1', effort: 'medium', cost: 1 }]
  const { dir, home, cleanup } = piHome(108, { ...fileConfig({ openai: 109 }), arms: bench })
  const argv = ['bench', 'run', '--suite', 'objective-v1', '--arms', 'pi/openai/gpt-test-1/medium', '--dry-run']
  const spent = await atHome(home, () => run(dir, argv))
  assert.match(spent.out, /^skip .*exhausted/)
  assert.equal((await run(dir, ['credits', 'set', 'openai', '109'])).code, 0)
  const read = await atHome(home, () => run(dir, argv))
  assert.match(read.out, /^plan .*behind/)
  cleanup()
})
