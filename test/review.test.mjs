// One test per finding of the first code review: each describes the failure it guards against.
import { strict as assert } from 'node:assert'
import { LIMIT_CAP_MS } from '../src/core/authority.mjs'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import path from 'node:path'
import { describe, test } from 'node:test'
import { poolOf } from '../src/core/arms.mjs'
import { aggregate } from '../src/core/bandit.mjs'
import { loadConfig, normalizeConfig } from '../src/core/config.mjs'
import { historyEvents, importHistory } from '../src/core/history.mjs'
import { readPromptLabels, rewriteLaunch, tokenize } from '../src/core/launch.mjs'
import { poolStates, reading, readQuota } from '../src/core/quota.mjs'
import { observations, rewardOf, buildRuns } from '../src/core/rewards.mjs'
import { cellTable, recordEvent, retryEvent, route, routeEvent, snapshot } from '../src/core/router.mjs'
import { applyRules } from '../src/core/rules.mjs'
import { cleanEvent, createStore } from '../src/core/store.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { startMcpServer } from '../src/worker/mcp.mjs'
import { ARMS, NO_SOURCES, NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const FLAGS = testConfig().agentFlags
const weekly = (pool, used, extra = {}) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca', ...extra })
const snap = (config, readings, events = []) => snapshot({ config, events, quota: { readings }, now: NOW })

/** A stand-in for the `orca` object with the hook, event and panel registries the worker uses. */
function fakeOrca() {
  const hooks = {}
  const events = {}
  const logs = []
  return {
    hooks: { on: (name, fn) => (hooks[name] = fn) },
    events: { on: (name, fn) => (events[name] = fn) },
    panels: { handle: () => {} },
    host: { call: async () => ({}) },
    storage: { get: async () => null, set: async () => {} },
    log: (message) => logs.push(message),
    fire: (name, event) => hooks[name](event, (next) => next),
    emit: (name, payload) => events[name](payload),
    logs
  }
}

async function withWorker(config, fn, deps = {}) {
  const tmp = tempDir()
  tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' }, quota: { expect: { claude: [], codex: [] } }, ...config })
  const orca = fakeOrca()
  const worker = createWorker(orca, { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' }, deps)
  try {
    await worker.ready
    await fn({ orca, worker, store: createStore(tmp.dir), dir: tmp.dir })
  } finally {
    await worker.stop()
    tmp.cleanup()
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe('BLOCKER: hook input is bounded', () => {
  test('a 64 KB prompt of newlines, stars or one long line is read in well under 50 ms', () => {
    for (const prompt of ['\n'.repeat(65536), '*'.repeat(65536), ('*'.repeat(30) + '\n').repeat(2100), 'Role: ' + 'a'.repeat(65536)]) {
      const started = performance.now()
      readPromptLabels(prompt)
      assert.ok(performance.now() - started < 50)
    }
  })
  test('a command longer than 16 KB is not tokenized and not changed', () => {
    const command = 'codex ' + 'x '.repeat(9000)
    assert.equal(tokenize(command), null)
    assert.equal(rewriteLaunch(command, FLAGS.codex, { pinModel: 'gpt-test-1' }).command, command)
  })
})

describe('BLOCKER: a bad config never stops the worker', () => {
  test('sections set to null or the wrong type fall back to the defaults', () => {
    const { config, errors } = normalizeConfig({ quota: null, history: null, learning: { explore: 7 }, rules: 'x', arms: {} }, '/h')
    assert.equal(config.quota.stopAt, 95)
    assert.equal(config.history.path, null)
    assert.equal(config.learning.explore, 0.05)
    assert.deepEqual(config.rules.pins, {})
    assert.ok(errors.length >= 4)
  })
  test('a pipe named config.json is not read (reading it would block)', () => {
    const tmp = tempDir()
    try {
      execFileSync('mkfifo', [path.join(tmp.dir, 'config.json')])
      const started = Date.now()
      const loaded = loadConfig(tmp.dir, '/h')
      assert.ok(Date.now() - started < 500)
      assert.equal(loaded.failed, true)
      assert.match(loaded.errors[0], /not a regular file/)
    } finally {
      tmp.cleanup()
    }
  })
  test('the worker starts and registers its hooks with a config of the wrong shape', async () => {
    await withWorker({ quota: null, history: null }, async ({ orca }) => {
      const result = orca.fire('agent.launch.before', { agent: 'codex', command: 'codex exec', env: {}, terminalId: 't1' })
      assert.match(result.command, /^codex --model gpt-test-\d -c model_reasoning_effort=high exec$/)
    })
  })
})

describe('BLOCKER: command rewriting never adds shell syntax or edits the wrong argument', () => {
  test('flag specs from config must be plain option names', () => {
    const { config, errors } = normalizeConfig({ agentFlags: { codex: { binary: 'codex', model: ['--model'], effort: '-c x="$(id)"{effort}' } } }, '/h')
    assert.equal(config.agentFlags.codex, undefined)
    assert.match(errors[0], /agentFlags.codex/)
  })
  test('lists, pipes, substitutions, "--" and repeated flags are left alone', () => {
    for (const command of ['codex --model a && echo --model b', 'codex --model a | tee log', 'codex "$(cat f)"', 'codex -m a --model b']) {
      assert.equal(rewriteLaunch(command, FLAGS.codex, { pinModel: 'gpt-test-1', fillEffort: 'high' }).command, command)
    }
    const out = rewriteLaunch('codex exec -- --model user-text', FLAGS.codex, { pinModel: 'gpt-test-1' })
    assert.equal(out.command, 'codex --model gpt-test-1 exec -- --model user-text')
  })
})

describe('BLOCKER: only validated ids and numbers are stored', () => {
  test('emails, paths, prompt text and nested objects are dropped', () => {
    const event = cleanEvent({
      type: 'launch',
      run: 'run_1',
      model: 'someone@example.com',
      effort: '/home/name/secret',
      arm: 'fix the login bug please',
      workspace: { nested: 'x' },
      changes: ['model_pinned', 'model a -> b'],
      warnings: [{ a: 1 }]
    })
    assert.deepEqual(event, { v: 1, type: 'launch', t: event.t, run: 'run_1', changes: ['model_pinned'], warnings: [] })
    assert.equal(cleanEvent({ type: 'note', text: 'hello' }), null)
  })
  test('a record target or a route argument that is not an id is refused', () => {
    assert.throws(() => recordEvent({ target: 'a@b.com', kind: 'rework', rounds: 1 }, 'cli', NOW), (error) => error.code === 'bad_target')
    assert.throws(() => route(snap(testConfig(), []), { after: '/home/x' }, seededRandom(1)), (error) => error.code === 'bad_input')
  })
  test('history rows with a dispatch that is not an id are skipped', () => {
    const { events, skipped } = historyEvents([{ dispatch: 'a@b.com', modello: 'gpt-test-1', stato: 'completed' }], testConfig(), NOW)
    assert.equal(events.length, 0)
    assert.equal(skipped.badRow, 1)
  })
  test('the launch hook logs codes, never the command values', async () => {
    await withWorker({ rules: { pins: { codex: { model: 'gpt-test-1' } } } }, async ({ orca }) => {
      orca.fire('agent.launch.before', { agent: 'codex', command: 'codex --model private-name', env: {}, terminalId: 't1' })
      assert.ok(orca.logs.some((line) => line.includes('model_pinned')))
      assert.ok(!orca.logs.some((line) => line.includes('private-name')))
    })
  })
})

describe('IMPORTANT: agents cannot invent learning signals over MCP', () => {
  test('run records and owner verdicts are command line only', () => {
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'run', arm: 'codex/gpt-test-1/high', outcome: 'success' }, 'mcp', NOW), (error) => error.code === 'cli_only')
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'approve' }, 'mcp', NOW), (error) => error.code === 'owner_only')
  })
  test('a run cannot record about itself', () => {
    assert.throws(() => recordEvent({ target: 'ctx_1', kind: 'scorecard', found: 9, falseAlarms: 0, by: 'ctx_1' }, 'mcp', NOW), (error) => error.code === 'self_record')
  })
  test('the latest command-line card wins; cards over MCP never count', () => {
    const base = runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high', role: 'reviewer', dispatch: 'ctx_rev' })
    const card = (found, falseAlarms, via, t, author) => ({ type: 'record', t, target: 'ctx_rev', kind: 'scorecard', found, falseAlarms, missed: 0, via, source: 'review', ...(author ? { author } : {}) })
    const score = (events) => {
      const index = buildRuns(events)
      return rewardOf(index.runs.get('r1'), index, NOW)?.reward ?? null
    }
    assert.equal(score([...base, card(0, 4, 'cli', NOW - 2 * DAY, 'coordinator'), card(3, 0, 'cli', NOW - DAY, 'owner')]), 1)
    assert.equal(score([...base, card(0, 4, 'cli', NOW - 2 * DAY, 'coordinator'), card(9, 0, 'mcp', NOW - DAY, 'coordinator')]), 1 / 5)
  })
  test('cards a worker wrote, or sent over MCP, are ignored', () => {
    const base = runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high', role: 'reviewer', dispatch: 'ctx_rev' })
    const card = (extra) => ({ type: 'record', t: NOW - DAY, target: 'ctx_rev', kind: 'scorecard', found: 9, falseAlarms: 0, missed: 0, source: 'review', ...extra })
    const score = (events) => {
      const index = buildRuns(events)
      return rewardOf(index.runs.get('r1'), index, NOW)?.reward ?? null
    }
    assert.equal(score([...base, card({ via: 'mcp' })]), null)
    assert.equal(score([...base, card({ via: 'mcp', author: 'coordinator' })]), null)
    assert.equal(score([...base, card({ via: 'cli', author: 'worker' })]), null)
    assert.equal(score([...base, card({ via: 'cli' })]), 1)
  })
  test('a run record sent over MCP before this fix is ignored', () => {
    const index = buildRuns([{ type: 'record', t: NOW, target: 'ctx_x', kind: 'run', arm: 'codex/gpt-test-1/high', outcome: 'success', via: 'mcp' }])
    assert.equal(index.runs.size, 0)
  })
})

describe('IMPORTANT: over MCP the caller cannot be verified, so only a capped limit is accepted', () => {
  for (const [kind, extra] of [['scorecard', { found: 1, falseAlarms: 0, missed: 0 }], ['findings', { count: 3, reviewer: 'ctx_r' }], ['rework', { rounds: 2 }], ['retried', {}], ['run', { arm: 'codex/gpt-test-1/high' }]]) {
    test(`MCP refuses ${kind}, whatever session header it carries`, async () => {
      await withWorker({}, async ({ worker, store }) => {
        await assert.rejects(() => worker.tools.record({ target: 'ctx_1', kind, ...extra }, { session: 'coord-session-1' }), (error) => error.code === 'cli_only')
        await assert.rejects(() => worker.tools.record({ target: 'ctx_1', kind, ...extra }), (error) => error.code === 'cli_only')
        await settle()
        assert.equal(store.readSync().filter((event) => event.type === 'record').length, 0)
      })
    })
  }
  test('a usage limit over MCP pauses the pool for at most five hours', async () => {
    await withWorker({}, async ({ worker, store }) => {
      const before = Date.now()
      const answer = await worker.tools.record({ target: 'codex', kind: 'limit', until: new Date(before + 7 * DAY).toISOString() })
      assert.equal(answer.data.ok, true)
      assert.ok(answer.data.until <= Date.now() + LIMIT_CAP_MS)
      await settle()
      const [saved] = store.readSync().filter((event) => event.kind === 'limit')
      assert.equal(saved.author, 'worker')
      assert.ok(saved.until <= Date.now() + LIMIT_CAP_MS)
    })
  })
})

describe('IMPORTANT: each route sees the reservations made before it', () => {
  test('two MCP routes in a row: the second sees the first one’s reservation', async () => {
    await withWorker({ arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }] }, async ({ worker }) => {
      await worker.tools.route({ role: 'writer', level: 'L' })
      const second = await worker.tools.route({ role: 'writer', level: 'L' })
      assert.equal(second.data.pool, 'codex')
      const view = await worker.tools.status({})
      assert.equal(view.data.pools.find((pool) => pool.pool === 'codex').reserved, 7)
    })
  })

  test('a reservation survives when its append completes during a stale log read', async () => {
    const appendAllowed = Promise.withResolvers()
    const appendFinished = Promise.withResolvers()
    const readCaptured = Promise.withResolvers()
    const readAllowed = Promise.withResolvers()
    let holdRead = false
    const deps = {
      createStore(dir) {
        const store = createStore(dir)
        return {
          ...store,
          async append(event) {
            if (event.type === 'route') await appendAllowed.promise
            await store.append(event)
            if (event.type === 'route') appendFinished.resolve()
          },
          async read(since = 0) {
            const disk = await store.read(since)
            if (holdRead && since === 0) {
              holdRead = false
              readCaptured.resolve()
              await readAllowed.promise
            }
            return disk
          }
        }
      }
    }
    await withWorker({ arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }] }, async ({ worker, store }) => {
      try {
        await worker.tools.route({ role: 'writer', level: 'L' })
        store.appendSync({ type: 'tag' })
        holdRead = true
        const status = worker.tools.status({})
        await readCaptured.promise
        appendAllowed.resolve()
        await appendFinished.promise
        await new Promise(setImmediate)
        readAllowed.resolve()
        const view = await status
        assert.equal(view.data.pools.find((pool) => pool.pool === 'codex').reserved, 3.5)
      } finally {
        appendAllowed.resolve()
        readAllowed.resolve()
      }
    }, deps)
  })
})

describe('IMPORTANT: missing or doubtful quota is unknown, and unknown comes last', () => {
  const cfg = testConfig().quota
  test('a pool missing an expected window is unknown', () => {
    const expecting = { ...cfg, expect: { codex: ['session', 'weekly'] } }
    const [state] = poolStates([weekly('codex', 10)], [], expecting, NOW)
    assert.equal(state.state, 'unknown')
    assert.equal(state.reason, 'no session reading')
  })
  test('a reading dated in the future is unknown', () => {
    const [state] = poolStates([weekly('codex', 10, { updatedAt: NOW + HOUR })], [], cfg, NOW)
    assert.equal(state.state, 'unknown')
    assert.equal(state.reason, 'reading dated in the future')
  })
  test('no pi log folder means no credit reading, not zero spend', async () => {
    const tmp = tempDir()
    try {
      const config = testConfig({ credits: { anthropic: 50 }, sources: { ...NO_SOURCES, piLogs: true } })
      const quota = await readQuota(config, { home: tmp.dir, now: NOW })
      assert.equal(quota.readings.length, 0)
      assert.deepEqual(quota.errors, ['pi session logs not found'])
      mkdirSync(path.join(tmp.dir, '.pi', 'agent', 'sessions'), { recursive: true })
      const measured = await readQuota(config, { home: tmp.dir, now: NOW })
      assert.equal(measured.readings[0].pool, 'credits:anthropic')
    } finally {
      tmp.cleanup()
    }
  })
  test('a known last-resort pool comes before a main pool with unknown quota', () => {
    const config = testConfig({
      arms: [{ agent: 'claude', model: 'claude-test-1', effort: 'medium' }, { agent: 'gemini', model: 'gemini-test-1', effort: 'low' }],
      rules: { lastResort: ['gemini'] }
    })
    const result = route(snap(config, [weekly('gemini', 10)]), { role: 'writer', level: 'M' }, seededRandom(1))
    assert.equal(result.agent, 'gemini')
    assert.equal(result.tier, 'last-resort')
  })
})

describe('IMPORTANT: monthly credits are paced to the day', () => {
  test('on the first day, spending 5 % of the budget is ahead of target; 2 % is not', () => {
    const now = Date.UTC(2026, 11, 1, 12)
    const r = reading({ pool: 'credits:openai', window: 'monthly', used: 5, resetsAt: Date.UTC(2027, 0, 1), windowMs: 31 * DAY, updatedAt: now, source: 'pi logs' })
    const [state] = poolStates([r], [], testConfig().quota, now)
    assert.equal(state.state, 'paused')
    const [small] = poolStates([{ ...r, used: 2 }], [], testConfig().quota, now)
    assert.equal(small.state, 'behind')
  })
})

describe('IMPORTANT: hard rules hold', () => {
  test('a fixed arm that breaks a pin is refused in config', () => {
    const { config, errors } = normalizeConfig({ arms: ARMS, rules: { pins: { codex: { model: 'gpt-test-1' } }, fixed: [{ automation: 'n', arm: 'codex/gpt-test-0/high' }] } }, '/h')
    assert.deepEqual(config.rules.fixed, [])
    assert.match(errors[0], /breaks the pin/)
  })
  test('a fixed arm of the writer’s family is not used for its review', () => {
    const config = testConfig({ rules: { fixed: [{ automation: 'nightly', arm: 'claude/claude-test-1/medium' }] } })
    const result = applyRules({ arms: config.arms, role: 'reviewer', writerArm: 'pi/anthropic/claude-test-2/medium', automation: 'nightly', rules: config.rules })
    assert.equal(result.fixed, false)
    assert.ok(result.main.every((arm) => arm.agent !== 'claude'))
  })
  test('a reviewer for an unknown writer is refused, not routed blind', () => {
    assert.throws(() => route(snap(testConfig(), []), { role: 'reviewer', after: 'ctx_unknown' }, seededRandom(1)), (error) => error.code === 'unknown_writer')
  })
  test('a configured family is kept when an arm id comes back from the log', () => {
    const config = testConfig({
      arms: [
        { agent: 'local', model: 'model-a', effort: 'high', family: 'acme' },
        { agent: 'local', model: 'model-b', effort: 'high', family: 'acme' },
        { agent: 'codex', model: 'gpt-test-1', effort: 'high' }
      ]
    })
    const result = applyRules({ arms: config.arms, role: 'reviewer', writerArm: 'local/model-a/high', rules: config.rules })
    assert.deepEqual(result.main.map((arm) => arm.id), ['codex/gpt-test-1/high'])
  })
})

describe('IMPORTANT: runs are never attributed by guess', () => {
  test('two waiting launches of one agent: the prompt is attributed to neither', async () => {
    await withWorker({}, async ({ orca, store }) => {
      orca.fire('agent.launch.before', { agent: 'codex', command: 'codex --model gpt-test-1 -c model_reasoning_effort=high', env: {} })
      orca.fire('agent.launch.before', { agent: 'codex', command: 'codex --model gpt-test-0 -c model_reasoning_effort=high', env: {} })
      orca.fire('agent.prompt.before', { agent: 'codex', terminalId: 't7', prompt: 'Role: writer. --dispatch-id ctx_abcd', inputKind: 'orchestration' })
      await settle()
      const events = store.readSync()
      const tag = events.find((event) => event.type === 'tag')
      const launch = events.filter((event) => event.type === 'launch' && event.run === tag.run)
      assert.equal(launch.length, 1)
      assert.equal(launch[0].arm, undefined)
    })
  })
  test('a "done" that started before the current run’s prompt is not its outcome', async () => {
    await withWorker({}, async ({ orca, store }) => {
      orca.fire('agent.launch.before', { agent: 'codex', command: 'codex --model gpt-test-1 -c model_reasoning_effort=high', env: {}, terminalId: 't1' })
      orca.fire('agent.prompt.before', { agent: 'codex', terminalId: 't1', prompt: 'Role: writer. --dispatch-id ctx_one1', inputKind: 'orchestration' })
      const before = Date.now() - 1000
      orca.emit('agent.status.changed', { terminalId: 't1', paneKey: 'p', state: 'done', receivedAt: Date.now(), mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: before } })
      await settle()
      assert.ok(!store.readSync().some((event) => event.type === 'outcome'))
    })
  })
})

describe('IMPORTANT: history import is idempotent for good', () => {
  test('keys imported 60 days ago are still known', async () => {
    const tmp = tempDir()
    try {
      const fixture = path.join(tmp.dir, 'history.jsonl')
      writeFileSync(fixture, JSON.stringify({ dispatch: 'ctx_old1', modello: 'gpt-test-1', sforzo: 'alto', stato: 'completed' }) + '\n')
      const store = createStore(tmp.dir)
      const config = testConfig({ history: { path: fixture } })
      assert.equal((await importHistory({ config, store, now: NOW - 60 * DAY })).imported, 1)
      assert.equal((await importHistory({ config, store, now: NOW })).imported, 0)
    } finally {
      tmp.cleanup()
    }
  })
  test('a dispatch seen live is not counted again from the history', () => {
    const events = [
      ...runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high', dispatch: 'ctx_both' }),
      { type: 'import', t: NOW, key: 'ctx_both|run|codex/gpt-test-1/high', arm: 'codex/gpt-test-1/high', reward: 1, at: NOW, part: 1 }
    ]
    const merged = observations(events, NOW)
    assert.equal(merged.jobs.size, 1)
    assert.equal(merged.observations.length, 0)
  })
})

describe('IMPORTANT: settling, finality and retries follow the design', () => {
  test('a late successful outcome alone leaves the score unknown', () => {
    const events = runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high', t: NOW - 4 * DAY, outcome: null })
    events.push({ type: 'outcome', t: NOW - HOUR, run: 'r1', outcome: 'success' })
    const index = buildRuns(events)
    assert.equal(rewardOf(index.runs.get('r1'), index, NOW), null)
  })
  test('an outcome more than 7 days after the launch is ignored', () => {
    const events = runEvents({ run: 'r1', arm: 'codex/gpt-test-1/high', t: NOW - 20 * DAY, outcome: null })
    events.push({ type: 'outcome', t: NOW - 10 * DAY, run: 'r1', outcome: 'success' })
    assert.equal(buildRuns(events).runs.get('r1').outcome, null)
  })
  test('routing a retry charges the original run', () => {
    const config = testConfig()
    const result = route(snap(config, [weekly('codex', 10), weekly('claude', 10)]), { role: 'writer', retryOf: 'ctx_first' }, seededRandom(1))
    assert.equal(routeEvent(result, {}, NOW, 'route_1').retryOf, 'ctx_first')
    assert.deepEqual(retryEvent(result, {}, NOW, 'cli'), { type: 'record', t: NOW, target: 'ctx_first', kind: 'retried', source: 'auto', via: 'cli' })
  })
})

describe('MINOR items', () => {
  test('expired imports do not dilute recent ones', () => {
    const learning = testConfig().learning
    const old = Array.from({ length: 100 }, () => ({ arm: 'a/b/high', role: 'writer', level: 'M', r: 0, t: NOW - 60 * DAY, w: 1, imported: true }))
    const recent = Array.from({ length: 4 }, () => ({ arm: 'a/b/high', role: 'writer', level: 'M', r: 1, t: NOW, w: 1, imported: true }))
    assert.equal(aggregate([...old, ...recent], learning, NOW).get('a/b/high|*|*').n, 4)
  })
  test('only pi draws on API credits', () => {
    assert.equal(poolOf({ agent: 'opencode', model: 'openai/gpt-test-1' }), 'opencode')
    assert.equal(poolOf({ agent: 'pi', model: 'openai/gpt-test-1' }), 'credits:openai')
  })
  test('an untried arm on an unknown pool shows as quota unknown', () => {
    const rows = cellTable(snap(testConfig(), [weekly('codex', 10)]), 'writer', 'M')
    assert.equal(rows.find((row) => row.arm === 'claude/claude-test-1/medium').status, 'quota unknown')
  })
  test('an occupied MCP port is logged and never throws', async () => {
    const blocker = createServer()
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve))
    const logs = []
    const server = startMcpServer({}, (line) => logs.push(line), blocker.address().port)
    await settle()
    assert.ok(logs.some((line) => line.includes('cannot listen')))
    await server.close()
    await new Promise((resolve) => blocker.close(resolve))
  })
})

describe('labels in specs', () => {
  test('"Ruolo: X. Sforzo: Y." with Italian effort words, and an optional level line', () => {
    assert.deepEqual(
      { ...readPromptLabels('Ruolo: costruttore. Sforzo: alto.') },
      { role: 'writer', level: 'L', effort: 'high', dispatch: null, task: null, labelSource: 'spec' }
    )
    assert.equal(readPromptLabels('Ruolo: revisore. Sforzo: medio.\nLivello: S').level, 'S')
    assert.equal(readPromptLabels('Role: reviewer. Effort: low.\nLevel: L').level, 'L')
    assert.equal(readPromptLabels('Ruolo: revisore. Sforzo: basso.').level, 'S')
    assert.equal(readPromptLabels('Role: reviewer. Effort: L.').level, 'L')
  })
})
