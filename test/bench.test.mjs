import { strict as assert } from 'node:assert'
import { mkdir, realpath, stat, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import path from 'node:path'
import { main } from '../bin/arkrouter.mjs'
import { formatBenchReport } from '../src/bench/report.mjs'
import { benchmarkPlan, runBenchmarks, skipReason } from '../src/bench/run.mjs'
import { scoreTask, SUITE, TASKS } from '../src/bench/suite.mjs'
import { workerUsage, activeClaudeHome } from '../src/bench/usage.mjs'
import { posterior } from '../src/core/bandit.mjs'
import { snapshot } from '../src/core/router.mjs'
import { createStore } from '../src/core/store.mjs'
import { NO_SOURCES, NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

test('benchmark plan runs identical fixtures for each selected arm', () => {
  const config = testConfig()
  const plan = benchmarkPlan(config, { suite: SUITE, arms: config.arms.slice(0, 2).map((arm) => arm.id).join(',') })
  assert.equal(plan.arms.length, 2)
  assert.equal(plan.tasks.length, 6)
  assert.deepEqual(new Set(plan.tasks.map((task) => task.role)), new Set(['writer', 'reviewer', 'translator', 'researcher']))
  assert.throws(() => benchmarkPlan(config, { suite: SUITE, arms: 'unknown' }), /Unknown benchmark arm/)
  assert.equal(skipReason(config, config.arms[3], { state: 'behind' }), 'pi-anthropic')
  assert.equal(skipReason(config, { ...config.arms[3], model: 'claude-test', pool: 'pi' }, { state: 'ok' }), 'pi-anthropic')
  assert.equal(skipReason(config, { ...config.arms[3], model: 'custom-alias', family: 'anthropic', pool: 'custom' }, { state: 'ok' }), 'pi-anthropic')
  assert.equal(skipReason(config, { ...config.arms[3], model: 'claude-test', family: 'custom', pool: 'pi' }, { state: 'ok' }), 'pi-anthropic')
  assert.equal(skipReason(config, config.arms[0], undefined), 'quota-unknown')
  assert.equal(skipReason(config, config.arms[0], { state: 'unknown', windows: [{ current: false, rawUsed: 97 }] }), 'quota-unknown')
  assert.equal(skipReason(config, config.arms[0], { state: 'paused' }), 'paused')
  assert.equal(skipReason(config, config.arms[0], { state: 'ahead', windows: [{ current: true, rawUsed: 95 }] }), 'exhausted')
})

test('graders count hidden writer cases, reviewer findings, translation checks and exact facts', async () => {
  const temp = tempDir()
  try {
    const dir = await realpath(temp.dir)
    temp.write('solution.mjs', 'export function mergeRanges(ranges) { return ranges.length ? null : [] }')
    assert.deepEqual(await scoreTask(TASKS[0], dir), { score: 0.2, passed: 1, checks: 5 })
    temp.write('answer.json', [{ file: 'total.mjs', line: 2, probe: 'quantity', expected: 10, actual: 7 }, { file: 'total.mjs', line: 5, probe: 'delivery', expected: 3, actual: 0 }])
    assert.deepEqual(await scoreTask(TASKS[2], dir), { score: 0.25, found: 1, falseAlarms: 1, missed: 1 })
    temp.write('answer.json', {
      saved: 'Bozza salvata in area di lavoro {workspace}',
      sent: '{count} messaggi inviati',
      reset: 'Reimposta la password entro il {date}',
      limits: 'Usati {used} crediti su {total}'
    })
    assert.deepEqual(await scoreTask(TASKS[3], dir), { score: 1, passed: 17, checks: 17 })
    temp.write('answer.json', { hold: 'Milan', rome: 'M-42', ticket: 'st-13', destination: 'Milan' })
    assert.deepEqual(await scoreTask(TASKS[4], dir), { score: 0.75, passed: 3, checks: 4 })
  } finally {
    temp.cleanup()
  }
})

test('benchmark results stay available for reporting and never enter real-work scores', () => {
  const config = testConfig()
  const arm = config.arms[0].id
  const dispatch = 'ctx_bench'
  const result = { type: 'benchmark', suite: SUITE, task: 'reviewer-total', dispatch, arm, role: 'reviewer', status: 'scored', score: 0.5, t: NOW, wallMs: 2000, inputTokens: 7, outputTokens: 3 }
  const events = [
    ...runEvents({ run: 'bench', arm, dispatch, role: 'reviewer' }),
    { type: 'record', kind: 'scorecard', target: dispatch, found: 2, missed: 0, t: NOW },
    { type: 'import', key: dispatch + '|scorecard', arm, role: 'reviewer', reward: 1, t: NOW },
    result, result
  ]
  const snap = snapshot({ config, events, now: NOW })
  assert.equal(snap.observationCount, 0)
  const score = posterior(snap.stats, arm, 'reviewer', 'M', config.learning, [])
  assert.deepEqual([score.alpha, score.beta, score.runs, score.benchmarks], [1, 1, 0, 0])
  assert.equal(posterior(snap.stats, arm, 'writer', 'M', config.learning, []).benchmarks, 0)
  assert.equal(snap.stats.size, 0)
  assert.match(formatBenchReport(events, 'it'), /\| 0,500 \| 1 \| 2,0 \| \? \| 7\/3 \|/)
})

test('CLI dry-run and report use the data directory without recording attempts', async () => {
  const temp = tempDir()
  try {
    const config = testConfig({ sources: NO_SOURCES })
    temp.write('config.json', { arms: config.arms, sources: NO_SOURCES })
    const output = []
    const io = { out: (s) => output.push(s), err: (s) => assert.fail(s) }
    const env = { ARKROUTER_HOME: temp.dir }
    assert.equal(await main(['bench', 'run', '--suite', SUITE, '--arms', config.arms[0].id, '--only-task', 'writer-ranges', '--dry-run'], io, env), 0)
    assert.equal(output.length, 1)
    assert.match(output[0], /skip .*quota-unknown/)
    assert.equal(await main(['bench', 'report', '--lang', 'it'], io, env), 0)
    assert.match(output[1], /Benchmark oggettivi/)
    assert.deepEqual(createStore(temp.dir).readSync(), [])
  } finally {
    temp.cleanup()
  }
})

test('writer grading accepts values over IPC and ignores submission logging', async () => {
  const temp = tempDir()
  try {
    temp.write('solution.mjs', "console.log('arkrouter-passed=5'); export function mergeRanges() { return null }")
    assert.equal((await scoreTask(TASKS[0], temp.dir)).passed, 0)
    temp.write('solution.mjs', "console.log('debug'); export function mergeRanges(input) { return input.length ? null : [] }")
    assert.equal((await scoreTask(TASKS[0], temp.dir)).passed, 1)
  } finally {
    temp.cleanup()
  }
})

test('writer grading supports structuredClone and same-realm data structures', async () => {
  const temp = tempDir()
  try {
    temp.write('solution.mjs', `
      export async function stockTotals(entries) {
        const copy = structuredClone(entries)
        if (!(copy instanceof Array) || (copy.length && !(copy[0] instanceof Array))) throw new Error('wrong realm')
        const totals = new Map()
        for (const [sku, delta] of copy.reverse()) totals.set(sku, (totals.get(sku) ?? 0) + delta)
        await Promise.resolve()
        return [...structuredClone(totals)].filter(([, total]) => total > 0).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      }
    `)
    assert.equal((await scoreTask(TASKS[1], temp.dir)).passed, TASKS[1].cases.length)
  } finally {
    temp.cleanup()
  }
})

test('translator rejects source English and glossary-only responses', async () => {
  const temp = tempDir()
  try {
    temp.write('answer.json', {
      saved: 'bozza area di lavoro {workspace}',
      sent: 'messaggi {count}',
      reset: 'Reset your password by {date}',
      limits: 'crediti {used} {total}'
    })
    assert.deepEqual(await scoreTask(TASKS[3], temp.dir), { score: 0, passed: 0, checks: 17 })
  } finally {
    temp.cleanup()
  }
})

test('Claude usage reads the active managed profile and deduplicates messages', async () => {
  const temp = tempDir()
  try {
    const dir = '/private/tmp/arkrouter-bench.test12'
    const profile = path.join(temp.dir, 'managed')
    const root = path.join(profile, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'))
    await mkdir(root, { recursive: true })
    const line = JSON.stringify({ type: 'assistant', cwd: dir, message: {
      id: 'm1', usage: { input_tokens: 3, cache_read_input_tokens: 10, output_tokens: 2 }
    } })
    await writeFile(path.join(root, 'session.jsonl'), `${line}\n${line}\n`)
    const selected = activeClaudeHome({ result: { claude: {
      activeAccountIdsByRuntime: { host: 'selected' },
      accounts: [{ id: 'selected', home: profile }]
    } } })
    assert.equal(selected, profile)
    assert.deepEqual(await workerUsage('claude', dir, 0, temp.dir, selected), { inputTokens: 13, outputTokens: 2 })
  } finally {
    temp.cleanup()
  }
})

test('mocked Orca cleanup handles a clean rejection, a lost receipt and pending release', async () => {
  const temp = tempDir()
  const workspaces = []
  try {
    const config = testConfig()
    const plan = benchmarkPlan(config, { suite: SUITE, arms: config.arms[0].id, 'only-task': 'researcher-inventory' })
    plan.tasks.push(plan.tasks[0], plan.tasks[0])
    let starts = 0
    let releases = 0
    let stops = 0
    let deletes = 0
    const reply = (result) => ({ ok: true, result })
    const call = async (args) => {
      const arg = (flag) => args[args.indexOf(flag) + 1]
      switch (args[1]) {
        case 'add': {
          const dir = arg('--path')
          workspaces.push(dir)
          return reply({ repo: { id: `test-${workspaces.length}` } })
        }
        case 'worker-start':
          starts++
          if (starts === 1) return { ok: false, error: { code: 'invalid_argument' } }
          if (starts === 2) throw new Error('test transport error')
          return reply({ dispatchId: 'ctx_completed', state: 'ready' })
        case 'worker-list':
          return reply({ workers: [
            { dispatchId: 'ctx_unrelated', projection: { workspace: { id: 'repo::/tmp/unrelated' } } },
            { dispatchId: 'ctx_recovered', projection: { workspace: { id: `repo::${workspaces.at(-1)}` } } }
          ] })
        case 'worker-show':
          if (arg('--dispatch') === 'ctx_recovered') return reply({ dispatch: { status: 'dispatched' } })
          return reply({ dispatch: { status: 'completed' }, observation: { status: 'live' },
            worker: { startOptions: { launch: { effective: plan.arms[0] } } } })
        case 'worker-stop':
          assert.equal(arg('--dispatch'), 'ctx_recovered')
          stops++
          return reply({ state: 'stopped' })
        case 'worker-release':
          releases++
          return reply({ state: releases === 1 ? 'release_pending' : 'released' })
        case 'setup-delete':
          deletes++
          return reply({})
        default:
          assert.fail(args.join(' '))
      }
    }
    const store = createStore(temp.dir)
    const result = await runBenchmarks({
      config, plan, args: {}, store, quota: async () => ({ state: 'ok' }),
      io: { out() {}, err() {} }, call, pause: async () => {}
    })
    assert.equal(result, 1)
    assert.deepEqual([starts, stops, releases, deletes], [3, 1, 2, 3])
    for (const dir of workspaces) await assert.rejects(stat(dir), { code: 'ENOENT' })
    assert.deepEqual(store.readSync().filter((event) => event.status !== 'started').map((event) => event.status), ['error', 'error', 'scored'])
  } finally {
    temp.cleanup()
  }
})
