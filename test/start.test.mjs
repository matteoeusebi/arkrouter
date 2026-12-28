// `arkrouter start` against a fake orca binary. No real worker is started.
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { activeReservations, launchLinks } from '../src/core/link.mjs'
import { buildReport, formatReport } from '../src/core/report.mjs'
import { limitPool, snapshot } from '../src/core/router.mjs'
import { parseStartArgs, printable, readStart, shortReason, waitFor } from '../src/core/start.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { MINUTE } from '../src/core/util.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

const ARMS = [
  { agent: 'codex', model: 'gpt-test-1', effort: 'high' },
  { agent: 'claude', model: 'claude-test-1', effort: 'medium' },
  { agent: 'claude', model: 'claude-test-1', effort: 'high' }
]
const READY = { ok: true, result: { state: 'ready', dispatchId: 'ctx_new' } }

/** A data folder and an `orca` that writes down its arguments and prints `answer`. */
function setup(answer = READY, exit = 0) {
  const tmp = tempDir()
  tmp.write('config.json', { arms: ARMS, order: ['codex/gpt-test-1/high'], history: { orcaDb: 'off' }, sources: NO_SOURCES })
  const bin = path.join(tmp.dir, 'orca')
  const calls = path.join(tmp.dir, 'calls.jsonl')
  writeFileSync(bin, `#!${process.execPath}\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n')\nprocess.stdout.write(${JSON.stringify(typeof answer === 'string' ? answer : JSON.stringify(answer))})\nprocess.exitCode = ${exit}\n`)
  chmodSync(bin, 0o755)
  const run = async (...argv) => {
    const out = []
    const err = []
    const code = await main(['start', ...argv], { out: (text) => out.push(text), err: (text) => err.push(text) },
      { ARKROUTER_HOME: tmp.dir, ORCA_CLI_COMMAND: bin, LANG: 'en_US' }, { ...OWNER_DEPS, lookupModels: async () => ({}) })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const lines = (file) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []
  return { ...tmp, run, calls: () => lines(calls), events: () => lines(path.join(tmp.dir, 'events.jsonl')).filter((event) => event.type !== 'import') }
}
const BASE = ['--role', 'writer', '--level', 'M', '--caller', 'Bot', '--no-live']

describe('arkrouter start', () => {
  test('launches the pick once, passes the other flags on in order, and ties route and dispatch', async () => {
    const t = setup()
    try {
      const spec = "Fix it's \"$HOME\" `now`; rm -rf x\nline two"
      const { code, out } = await t.run(...BASE, '--spec', spec, '--item', '5', '--worktree', 'new-child', '--repo', 'name:a b', '--base-branch', 'main', '--task-title', 'A title', '--for', 'msg_1', '--on', 'mini')
      assert.equal(code, 0)
      assert.deepEqual(t.calls(), [['orchestration', 'worker-start', '--agent', 'codex', '--model', 'gpt-test-1', '--effort', 'high',
        '--spec', spec, '--item', '5', '--worktree', 'new-child', '--repo', 'name:a b', '--base-branch', 'main', '--task-title', 'A title', '--for', 'msg_1', '--on', 'mini', '--json']])
      const [route, start] = t.events()
      assert.deepEqual([start.type, start.route, start.dispatch, start.status, start.override], ['start', route.route, 'ctx_new', 'started', false])
      assert.match(out, /started: ctx_new/)
      assert.doesNotMatch(JSON.stringify(t.events()), /line two/, 'the spec is never stored')
    } finally { t.cleanup() }
  })
  test('an agent, model or effort the caller names wins and is logged with a short reason', async () => {
    const t = setup()
    try {
      const { code, out } = await t.run(...BASE, '--task', 'task_1', '--agent', 'claude', '--effort', 'high', '--reason', 'owner asked, see /home/x a@b.c')
      assert.equal(code, 0)
      assert.deepEqual(t.calls()[0].slice(2, 8), ['--agent', 'claude', '--model', 'claude-test-1', '--effort', 'high'])
      const start = t.events().at(-1)
      assert.deepEqual([start.override, start.proposed, start.arm, start.pool], [true, 'codex/gpt-test-1/high', 'claude/claude-test-1/high', 'claude'])
      assert.equal(start.reason, 'owner asked see home x a b.c')
      assert.match(out, /override: claude\/claude-test-1\/high instead of codex\/gpt-test-1\/high/)
    } finally { t.cleanup() }
  })
  test('a complete choice starts even when no arm can be recommended, and naming the pick is no override', async () => {
    const t = setup()
    try {
      const reviewer = ['--role', 'reviewer', '--level', 'M', '--caller', 'Bot', '--no-live', '--after', 'ctx_unknown', '--task', 'task_1']
      assert.equal((await t.run(...reviewer)).code, 2)
      assert.equal(t.calls().length, 0)
      assert.equal((await t.run(...reviewer, '--agent', 'grok', '--model', 'grok-9', '--effort', 'high')).code, 0)
      assert.deepEqual([t.events().at(-1).arm, t.events().at(-1).route], ['grok/grok-9/high', undefined])
      await t.run(...BASE, '--task', 'task_1', '--agent', 'codex')
      assert.equal(t.events().at(-1).override, false)
    } finally { t.cleanup() }
  })
  test('warns when the choice breaks the reviewer rule', async () => {
    const t = setup()
    try {
      const { out } = await t.run('--role', 'reviewer', '--level', 'M', '--caller', 'Bot', '--no-live', '--writer', 'claude/claude-test-1/high', '--task', 'task_1', '--agent', 'claude')
      assert.match(out, /same model family as the writer/)
    } finally { t.cleanup() }
  })
  for (const [name, answer, exit, code, status, said] of [
    ['no JSON', 'Killed', 1, 3, 'unclear', /may be running.*worker-list/],
    ['an unknown outcome', { ok: false, error: { code: 'outcome_unknown', data: { dispatchId: 'ctx_x' } } }, 1, 3, 'unclear', /worker-show --dispatch ctx_x/],
    ['ok without a dispatch', { ok: true, result: { state: 'ready' } }, 0, 3, 'unclear', /may be running/],
    ['a timeout with a request id', { ok: false, error: { code: 'timeout', data: { orchestrationRequestId: 'req_1' } } }, 1, 3, 'unclear', /request-show --request req_1/],
    ['a failed start', { ok: true, result: { state: 'failed', failedStage: 'agent_starting', dispatchId: 'ctx_x' } }, 1, 1, 'failed', /not retried.*--retry-of ctx_x/],
    ['a refusal', { ok: false, error: { code: 'unsupported_model' } }, 1, 1, 'refused', /Nothing was started/]
  ]) test(`${name}: reported, called once`, async () => {
    const t = setup(answer, exit)
    try {
      const result = await t.run(...BASE, '--task', 'task_1')
      assert.equal(result.code, code)
      assert.match(result.out, said)
      assert.equal(t.calls().length, 1)
      const events = t.events()
      assert.equal(events.at(-1).status, status)
      assert.equal(activeReservations(events, 30, Date.now()).length, status === 'unclear' ? 1 : 0)
    } finally { t.cleanup() }
  })
  for (const [name, answer, counted] of [
    ['started', READY, 1], ['unclear', 'no json', 1], ['refused', { ok: false, error: { code: 'worktree_not_found' } }, 0],
    ['failed', { ok: true, result: { state: 'failed', dispatchId: 'ctx_x' } }, 0]
  ]) test(`a retry that is ${name} ${counted ? 'marks' : 'does not mark'} the earlier job as retried`, async () => {
    const t = setup(answer)
    try {
      await t.run(...BASE, '--spec', 'retry it', '--retry-of', 'ctx_prev1')
      assert.equal(t.events().filter((event) => event.kind === 'retried' && event.target === 'ctx_prev1').length, counted)
    } finally { t.cleanup() }
  })
  test('--help is help as an option and text as a value', async () => {
    const t = setup()
    try {
      assert.match((await t.run(...BASE, '--dry-run', '--spec', '--help')).out, /--spec --help .*\ndry run/)
      assert.match((await t.run('--help')).out, /^arkrouter: picks/)
      assert.match((await t.run('--role', 'writer', '--help')).out, /^arkrouter: picks/)
      assert.equal(t.calls().length, 0)
    } finally { t.cleanup() }
  })
  test('a missing orca is a refusal, not a doubt', async () => {
    const t = setup()
    try {
      assert.deepEqual(readStart({ neverRan: true }).status, 'refused')
      const result = await main(['start', ...BASE, '--task', 'task_1'], { out: () => {}, err: () => {} }, { ARKROUTER_HOME: t.dir, ORCA_CLI_COMMAND: path.join(t.dir, 'nowhere') }, { ...OWNER_DEPS, lookupModels: async () => ({}) })
      assert.equal(result, 1)
    } finally { t.cleanup() }
  })
  test('--dry-run prints the exact command and records nothing', async () => {
    const t = setup()
    try {
      const { code, out } = await t.run(...BASE, '--spec', "it's here", '--worktree', 'current', '--dry-run', '--lang', 'it')
      assert.equal(code, 0)
      assert.match(out, /comando: \S+orca orchestration worker-start --agent codex --model gpt-test-1 --effort high --spec 'it'\\''s here' --worktree current --json/)
      assert.deepEqual([t.calls().length, t.events().length], [0, 0])
      const view = JSON.parse((await t.run(...BASE, '--spec', 'x', '--dry-run', '--json')).out)
      assert.deepEqual([view.status, view.route, view.command.at(-2)], ['dry-run', null, 'x'])
    } finally { t.cleanup() }
  })
  test('refuses what it cannot pass on, before anything starts', async () => {
    const t = setup()
    try {
      for (const bad of [['--terminal', 'h1'], ['--pairing-code', 'x'], ['--itme', '5'], ['stray'], ['--item']]) {
        const result = await t.run(...BASE, '--task', 'task_1', ...bad)
        assert.equal(result.code, 2, bad.join(' '))
      }
      assert.equal((await t.run('--task', 'task_1', '--caller', 'Bot')).code, 2)
      assert.equal((await t.run(...BASE)).code, 2)
      assert.equal(t.calls().length, 0)
    } finally { t.cleanup() }
  })
})

test('a value that looks like an option stays a value, and --name=value is kept as written', () => {
  const { own, pass } = parseStartArgs(['--role', 'writer', '--level', 'M', '--spec', '--json', '--item=5', '--retry-of', 'ctx_1', '--keep-open'])
  assert.deepEqual(pass, ['--spec', '--json', '--item=5', '--retry-of', 'ctx_1', '--keep-open'])
  assert.deepEqual([own.json, own['retry-of']], [undefined, 'ctx_1'])
  assert.equal(waitFor(['--timeout-ms=1200000']), 21 * MINUTE)
  assert.equal(waitFor(['--spec', 'x']), 10 * MINUTE)
  assert.equal(shortReason('  //  '), null)
  assert.equal(printable('orca', ['a b', '']), "orca 'a b' ''")
})

describe('the start line in the log', () => {
  const route = { type: 'route', t: NOW - 2 * MINUTE, route: 'route_aaaaaaaaaaaa', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', reserved: 1.5 }
  const start = { type: 'start', t: NOW - MINUTE, route: route.route, dispatch: 'ctx_1', status: 'started', arm: 'claude/claude-test-1/medium', proposed: route.arm, pool: 'claude', override: true, reason: 'owner asked' }
  test('moves the reservation, names the pool, and links the launch the plugin sees later', () => {
    assert.deepEqual(cleanEvent({ ...start, reason: 'a/b', spec: 'secret' }).reason, undefined)
    assert.equal(activeReservations([route, start], 30, NOW)[0].pool, 'claude')
    assert.equal(limitPool('ctx_1', null, { config: testConfig(), events: [route, start] }), 'claude')
    const launch = { type: 'launch', t: NOW - MINUTE, run: 'run_1', agent: 'claude', arm: start.arm, session: 's1' }
    const [link] = launchLinks([route, start, launch], [{ dispatch: 'ctx_1', session: 's1', started: NOW - MINUTE }], testConfig())
    assert.deepEqual([link.route, link.run, link.dispatch, link.same, link.pool], [route.route, 'run_1', 'ctx_1', false, 'claude'])
  })
  test('the report counts the override once, with its reason', () => {
    const events = [route, start]
    const report = (list) => buildReport(snapshot({ config: testConfig(), events: list, now: NOW }), { days: 7 })
    assert.equal(report(events).overrides.length, 1)
    const link = { type: 'link', t: NOW, route: route.route, run: 'run_1', dispatch: 'ctx_1', arm: start.arm, proposed: route.arm, same: false }
    assert.deepEqual(report([...events, link]).overrides, [{ proposed: route.arm, used: start.arm, reason: 'owner asked' }])
    assert.match(formatReport(report(events), 'it'), /Motivo: owner asked\./)
  })
})
