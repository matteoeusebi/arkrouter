// Regression checks for input validation and worker state.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { describe, test } from 'node:test'
import { loadConfig, MAX_MODEL_FLAGS, normalizeConfig } from '../src/core/config.mjs'
import { historyEvents, importHistory, importKey } from '../src/core/history.mjs'
import { readLaunch, rewriteLaunch } from '../src/core/launch.mjs'
import { reading } from '../src/core/quota.mjs'
import { buildRuns, recordEvent, route, snapshot } from '../src/core/router.mjs'
import { cleanEvent, createStore } from '../src/core/store.mjs'
import { DAY, HOUR, isId, MINUTE, seededRandom } from '../src/core/util.mjs'
import { TOOLS } from '../src/worker/mcp.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { ARMS, NO_SOURCES, NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const FLAGS = testConfig().agentFlags

function fakeOrca() {
  const logs = []
  return {
    hooks: { on: () => {} },
    events: { on: () => {} },
    panels: { handle: () => {} },
    host: { call: async () => ({}) },
    storage: { get: async () => null, set: async () => {} },
    log: (message) => logs.push(message),
    logs
  }
}

describe('1. the launch hook stays fast whatever the config holds', () => {
  test('more than the cap of model flags is refused in config', () => {
    const model = Array.from({ length: MAX_MODEL_FLAGS + 1 }, (_, i) => `--m${i}`)
    const { config, errors } = normalizeConfig({ agentFlags: { claude: { binary: 'claude', model, effort: '--effort' } } }, '/h')
    assert.equal(config.agentFlags.claude, undefined)
    assert.match(errors.join(' '), /at most 8/)
  })
  test('the flag scan does not grow with the number of flag names', () => {
    const flags = { binary: 'claude', model: Array.from({ length: 50_000 }, (_, i) => `--m${i}`), effort: '--effort' }
    const command = 'claude ' + 'x '.repeat(8000)
    const started = performance.now()
    readLaunch(command, flags)
    assert.ok(performance.now() - started < 200, `took ${performance.now() - started} ms`)
  })
  test('a line already read is not parsed again', () => {
    const read = readLaunch('claude --effort high', FLAGS.claude)
    const result = rewriteLaunch('claude --effort high', FLAGS.claude, { fillModel: 'claude-test-1', read })
    assert.equal(result.command, 'claude --model claude-test-1 --effort high')
  })
})

describe('2. a dropped window is remembered across a restart', () => {
  test('the worker starts from the saved readings', async () => {
    const tmp = tempDir()
    const now = Date.now()
    const window = (name, used, ms, updatedAt) => reading({ pool: 'claude', window: name, used, resetsAt: now + ms / 2, windowMs: ms, updatedAt, source: 'orca' })
    tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES })
    tmp.write('quota.json', { at: now - 2 * HOUR, readings: [window('session', 30, 5 * HOUR, now - 2 * HOUR), window('weekly', 10, 7 * DAY, now - MINUTE)], errors: [] })
    const worker = createWorker(fakeOrca(), { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' })
    try {
      await worker.ready
      const { data } = await worker.tools.status({})
      const claude = data.pools.find((pool) => pool.pool === 'claude')
      assert.equal(claude.state, 'unknown')
    } finally {
      await worker.stop()
      tmp.cleanup()
    }
  })
})

describe('3. a file that parses but cannot be used is a failed load', () => {
  for (const [name, value] of [['null', null], ['arms: null', { arms: null }], ['rules.pins: null', { arms: ARMS, rules: { pins: null } }], ['a list', []]]) {
    test(name, () => {
      const tmp = tempDir()
      try {
        tmp.write('config.json', JSON.stringify(value))
        const loaded = loadConfig(tmp.dir, '/h')
        assert.equal(loaded.failed, true)
        assert.ok(loaded.errors.length)
      } finally {
        tmp.cleanup()
      }
    })
  }
  test('one bad arm is not a failed load', () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: [...ARMS, { agent: 'x' }] })
      const loaded = loadConfig(tmp.dir, '/h')
      assert.equal(loaded.failed, false)
      assert.equal(loaded.config.arms.length, ARMS.length)
    } finally {
      tmp.cleanup()
    }
  })
})

describe('4. the config is checked and read through one descriptor', () => {
  test('a pipe in place of the file does not block', { skip: process.platform === 'win32' }, () => {
    const tmp = tempDir()
    try {
      execFileSync('mkfifo', [path.join(tmp.dir, 'config.json')])
      const loaded = loadConfig(tmp.dir, '/h')
      assert.equal(loaded.failed, true)
      assert.match(loaded.errors[0], /regular file/)
    } finally {
      tmp.cleanup()
    }
  })
  test('a file over 1 MB is refused', () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', JSON.stringify({ arms: ARMS, pad: 'x'.repeat(1024 * 1024) }))
      assert.match(loadConfig(tmp.dir, '/h').errors[0], /1 MB/)
    } finally {
      tmp.cleanup()
    }
  })
})

describe('5. command-line edge cases', () => {
  test('a trailing flag with no value blocks the edit', () => {
    const read = readLaunch('claude --model', FLAGS.claude)
    assert.equal(read.editable, false)
    assert.equal(rewriteLaunch('claude --model', FLAGS.claude, { fillModel: 'claude-test-1', fillEffort: 'high' }).command, 'claude --model')
  })
  test('the last colon splits the effort suffix', () => {
    const read = readLaunch('pi --model openai/gpt-test-1:v2:high', FLAGS.pi)
    assert.equal(read.model, 'openai/gpt-test-1:v2')
    assert.equal(read.effort, 'high')
  })
  test('a value that reads as an option is never a pin or an inserted value', () => {
    const { config, errors } = normalizeConfig({ arms: ARMS, rules: { pins: { claude: { model: '--help' } } } }, '/h')
    assert.equal(config.rules.pins.claude, undefined)
    assert.match(errors.join(' '), /rules.pins.claude/)
    assert.equal(rewriteLaunch('claude --model claude-test-1', FLAGS.claude, { pinModel: '--help' }).command, 'claude --model claude-test-1')
    assert.equal(rewriteLaunch('claude', FLAGS.claude, { fillModel: '-x' }).command, 'claude')
  })
})

describe('6. history rows are credited once', () => {
  const split = [
    { agent: 'codex', model: 'gpt-test-1', effort: 'low' },
    { agent: 'codex', model: 'gpt-test-1', effort: 'high' }
  ]
  const row = { dispatch: 'ctx_split', modello: 'gpt-test-1', sforzo: 'medio', stato: 'completed', ruolo: 'autore' }
  test('adding the exact arm later does not credit a split row again', async () => {
    const tmp = tempDir()
    try {
      const file = path.join(tmp.dir, 'history.jsonl')
      tmp.write('history.jsonl', JSON.stringify(row) + '\n')
      const store = createStore(tmp.dir)
      const first = await importHistory({ config: testConfig({ arms: split, history: { path: file } }), store })
      assert.equal(first.imported, 2)
      const config = testConfig({ arms: [...split, { agent: 'codex', model: 'gpt-test-1', effort: 'medium' }], history: { path: file } })
      const second = await importHistory({ config, store })
      assert.equal(second.imported, 0)
    } finally {
      tmp.cleanup()
    }
  })
  test('a long dispatch and arm still give a stored, deduped key', () => {
    const model = `gpt-${'m'.repeat(100)}`
    const dispatch = `ctx_${'d'.repeat(60)}`
    const config = testConfig({ arms: [{ agent: 'codex', model, effort: 'high' }] })
    const { events } = historyEvents([{ ...row, dispatch, modello: model, sforzo: 'alto' }], config, NOW)
    assert.equal(events.length, 1)
    assert.ok(isId(events[0].key))
    assert.equal(cleanEvent(events[0]).key, events[0].key)
    assert.equal(events[0].key, importKey(dispatch, 'run', `codex/${model}/high`))
  })
  test('a dispatch longer than 64 characters is a bad row', () => {
    const { skipped } = historyEvents([{ ...row, dispatch: `ctx_${'d'.repeat(70)}` }], testConfig({ arms: split }), NOW)
    assert.equal(skipped.badRow, 1)
  })
})

describe('7. launch events keep no free text', () => {
  test('no workspace, and an effort only as a known word', () => {
    const clean = cleanEvent({ type: 'launch', run: 'run_1', agent: 'claude', model: 'claude-test-1', effort: 'token-abc', workspace: 'repo::/home/x/project' })
    assert.equal(clean.workspace, undefined)
    assert.equal(clean.effort, undefined)
    assert.equal(cleanEvent({ type: 'launch', run: 'run_1', effort: 'high' }).effort, 'high')
  })
})

describe('8. a run cannot score itself under another of its ids', () => {
  const events = runEvents({ run: 'run_r1', arm: 'claude/claude-test-1/medium', role: 'reviewer', dispatch: 'ctx_r1' })
  const index = buildRuns(events)
  const card = { kind: 'scorecard', found: 3, falseAlarms: 0, missed: 0 }
  test('target by dispatch, by by run id, and the reverse', () => {
    for (const [target, by] of [['ctx_r1', 'run_r1'], ['run_r1', 'ctx_r1'], ['ctx_r1', 'ctx_r1']]) {
      assert.throws(() => recordEvent({ ...card, target, by }, 'mcp', NOW, index), (error) => error.code === 'self_record')
    }
    assert.throws(() => recordEvent({ kind: 'findings', count: 1, target: 'ctx_r1', reviewer: 'run_r1' }, 'mcp', NOW, index), (error) => error.code === 'self_record')
  })
  test('another run may score it', () => {
    assert.equal(recordEvent({ ...card, target: 'ctx_r1', by: 'ctx_other' }, 'mcp', NOW, index).target, 'ctx_r1')
  })
})

describe('9. an unknown writer', () => {
  const arms = [
    { agent: 'claude', model: 'claude-test-1', effort: 'medium' },
    { agent: 'codex', model: 'gpt-test-1', effort: 'high' }
  ]
  const snap = (config) => snapshot({ config, events: [], quota: { readings: [] }, now: NOW })
  test('is refused with the family rule on, and the message names both ways to give it', () => {
    assert.throws(
      () => route(snap(testConfig({ arms })), { role: 'reviewer', after: 'ctx_unknown' }, seededRandom(1)),
      (error) => error.code === 'unknown_writer' && /"writer" over MCP/.test(error.message)
    )
  })
  test('is no reason to refuse with the family rule off', () => {
    const result = route(snap(testConfig({ arms, rules: { differentFamily: false } })), { role: 'reviewer', after: 'ctx_unknown' }, seededRandom(1))
    assert.ok(result.arm)
  })
  test('MCP route takes writer', async () => {
    assert.ok(TOOLS.find((tool) => tool.name === 'route').inputSchema.properties.writer)
    const tmp = tempDir()
    tmp.write('config.json', { arms, sources: NO_SOURCES })
    const worker = createWorker(fakeOrca(), { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' })
    try {
      await worker.ready
      const { data } = await worker.tools.route({ role: 'reviewer', after: 'ctx_unknown', writer: 'claude/claude-test-1/medium', dryRun: true })
      assert.equal(data.agent, 'codex')
    } finally {
      await worker.stop()
      tmp.cleanup()
    }
  })
})
