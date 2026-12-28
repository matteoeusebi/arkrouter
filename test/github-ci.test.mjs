import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { readGithubCi } from '../src/core/github-ci.mjs'
import { readJobEvidence } from '../src/core/jobs.mjs'
import { snapshot } from '../src/core/router.mjs'
import { HOUR } from '../src/core/util.mjs'
import { NOW, testConfig } from './helpers.mjs'

const SHA = 'abc12345'.repeat(5)
const START = NOW - 2 * HOUR
const FINISH = NOW - HOUR
const WORKSPACE = 'repo_id::/work/tree'
const slug = 'repo-owner/project'
const checks = `repos/${slug}/commits/${SHA}/check-runs?filter=latest&per_page=100`
const gitCommit = `repos/${slug}/git/commits/${SHA}`
const iso = (time) => new Date(time).toISOString()
const job = (dispatch) => ({ dispatch, role: 'writer', outcome: 'success', workspace: WORKSPACE, started: START, completed: FINISH })
const row = (dispatch, body, title = '') => ({ dispatch, body, title })
const run = (conclusion, started = START, extra = {}) => ({
  head_sha: SHA, status: 'completed', conclusion, started_at: iso(started), ...extra
})
const projects = [{
  sourceRepoIds: ['repo_id'],
  providerIdentity: { provider: 'github', owner: 'repo-owner', repo: 'project' },
  gitRemoteIdentity: { remoteUrl: 'git@github.com:repo-owner/project.git' }
}]

function fakeGithub(responses, calls = []) {
  return async (bin, args) => {
    calls.push([bin, args])
    if (bin !== 'gh') return { stdout: JSON.stringify({ result: { projects } }) }
    if (args[0] === '--version') return { stdout: 'gh version 2.90.0' }
    assert.deepEqual(args.slice(0, 5), ['api', '--hostname', 'github.com', '--method', 'GET'])
    const endpoint = args.at(-1)
    if (endpoint === gitCommit && !responses.has(endpoint)) {
      return { stdout: JSON.stringify({ sha: SHA, committer: { date: iso(START) } }) }
    }
    if (!responses.has(endpoint)) throw new Error('HTTP 404')
    return { stdout: JSON.stringify(responses.get(endpoint)) }
  }
}

test('GitHub check runs score the same revision regardless of the report verdict or language', async () => {
  const responses = new Map([[checks, [{ check_runs: [run('success')] }, { check_runs: [run('skipped')] }]]])
  const calls = []
  const jobs = [job('ctx_codex'), job('ctx_claude'), job('ctx_grok')]
  const link = `https://github.com/${slug}/commit/${SHA}`
  const rows = [
    row('ctx_codex', `CI fallita, test rotti. ${link}`),
    row('ctx_claude', `All eight CI checks passed. ${link}`),
    row('ctx_grok', link)
  ]
  const results = await readGithubCi(jobs, rows, { run: fakeGithub(responses, calls) })
  assert.deepEqual(results, new Map(jobs.map(({ dispatch }) => [dispatch, 'passed'])))
  assert.equal(calls.filter(([, args]) => args.at(-1) === checks).length, 1)
  assert.ok(calls.find(([, args]) => args.at(-1) === checks)[1].includes('--paginate'))
})

test('PR CI resolves the GitHub remote without a host and skips invalid or unfinished checks', async () => {
  const endpoint = `repos/${slug}/pulls/7`
  const jobs = [job('ctx_pr')]
  const rows = [row('ctx_pr', 'Tests: passed.', 'PR #7: improve output')]
  const responses = new Map([[endpoint, { head: { sha: SHA } }]])
  for (const [runs, expected] of [
    [[run('failure')], 'failed'],
    [[run('success', FINISH + 1)], null],
    [[run('success'), run(null, START, { status: 'in_progress' })], null],
    [[run('success', START, { head_sha: '0'.repeat(40) })], null],
    [[run('cancelled')], null],
    [[run('skipped')], null]
  ]) {
    responses.set(checks, [{ check_runs: runs }])
    const result = await readGithubCi(jobs, rows, { run: fakeGithub(responses) })
    assert.equal(result.get('ctx_pr') ?? null, expected)
  }
})

test('an abbreviated delivered commit can receive final CI after settlement, and missing gh is neutral', async () => {
  const short = SHA.slice(0, 7)
  const jobs = [job('ctx_sha')]
  const rows = [row('ctx_sha', `Committed as ${short}. Suite passed.`)]
  const responses = new Map([[checks.replace(SHA, short), [{ check_runs: [run('success', NOW)] }]]])
  assert.equal((await readGithubCi(jobs, rows, { run: fakeGithub(responses) })).get('ctx_sha'), 'passed')
  assert.equal((await readGithubCi(jobs, rows, { run: async () => { throw Object.assign(new Error('missing gh'), { code: 'ENOENT' }) } })).size, 0)
  assert.equal((await readGithubCi(jobs, rows, { run: fakeGithub(new Map()) })).size, 0)
})

test('the delivery URL overrides the checkout remote and the assignment SHA cannot be scored', async () => {
  const mirror = 'repo-owner/mirror'
  const pr = `https://github.com/${mirror}/pull/7`
  const base = 'a4d5e6f8' + '9'.repeat(32)
  const jobs = [job('ctx_pr'), job('ctx_none'), job('ctx_base'), job('ctx_commit'), job('ctx_pin'), job('ctx_named')]
  const rows = [
    { ...row('ctx_pr', `Opened ${pr}. Compared the result with b8d9e207.`), spec: `Start at ${base}.` },
    { ...row('ctx_none', 'No commit made.'), spec: `Start at https://github.com/${slug}/commit/${base}` },
    { ...row('ctx_base', `Looked at commit ${base}.`), spec: `Base ${base.slice(0, 8)}` },
    { ...row('ctx_commit', `Committed at https://github.com/${mirror}/commit/${SHA}`), spec: `Start at ${base}.` },
    row('ctx_pin', `Opened https://github.com/${mirror}/pull/3 at ${SHA}.`),
    row('ctx_named', `Final head SHA: ${SHA}. Tests-first commit: https://github.com/${mirror}/commit/${base}`)
  ]
  const responses = new Map([
    [`repos/${mirror}/pulls/7`, { head: { sha: SHA } }],
    [checks.replace(slug, mirror), [{ check_runs: [run('success')] }]],
    [gitCommit.replace(slug, mirror), { sha: SHA, committer: { date: iso(START) } }]
  ])
  const calls = []
  assert.deepEqual(await readGithubCi(jobs, rows, { run: fakeGithub(responses, calls) }), new Map([
    ['ctx_commit', 'passed'], ['ctx_pin', 'passed'], ['ctx_named', 'passed'], ['ctx_pr', 'passed']
  ]))
  assert.ok(calls.filter(([, args]) => args[0] === 'api').every(([, args]) => args.at(-1).startsWith(`repos/${mirror}/`)))
})

test('a CI rerun on an old commit or an assignment PR head gives no writer credit', async () => {
  const responses = new Map([
    [`repos/${slug}/pulls/7`, { head: { sha: SHA } }],
    [checks, [{ check_runs: [run('success')] }]],
    [gitCommit, { sha: SHA, committer: { date: iso(START - HOUR) } }]
  ])
  const calls = []
  const rows = [
    row('ctx_old', `Reran CI at https://github.com/${slug}/commit/${SHA}`),
    { ...row('ctx_base', 'PR #7 checked.'), spec: `Base ${SHA.slice(0, 8)}` }
  ]
  assert.equal((await readGithubCi([job('ctx_old'), job('ctx_base')], rows, { run: fakeGithub(responses, calls) })).size, 0)
  assert.ok(calls.some(([, args]) => args.at(-1) === gitCommit))
})

test('worktree history uses the last commit in the dispatch and skips failing tests-first CI', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'arkrouter-ci-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const git = (args, time) => execFileSync('git', [
    '-C', directory, '-c', 'user.name=CI Test', '-c', 'user.email=ci@example.test', '-c', 'commit.gpgsign=false', ...args
  ], {
    encoding: 'utf8',
    env: { ...process.env, ...(time ? { GIT_AUTHOR_DATE: iso(time), GIT_COMMITTER_DATE: iso(time) } : {}) }
  }).trim()
  git(['init', '-q'])
  const makeCommit = (message, time) => {
    git(['commit', '-q', '--allow-empty', '-m', message], time)
    return git(['rev-parse', 'HEAD'])
  }
  const intermediate = makeCommit('tests-first', START + 10_000)
  const delivered = makeCommit('make the tests pass', START + 20_000)
  makeCommit('a later job', FINISH + 10_000)
  git(['checkout', '-q', '-b', 'reused-worktree', intermediate], FINISH + 20_000)
  const rows = [row('ctx_tdd', `Tests-first commit https://github.com/${slug}/commit/${intermediate}`)]
  const responses = new Map([
    [checks.replace(SHA, intermediate), [{ check_runs: [run('failure', START, { head_sha: intermediate })] }]],
    [checks.replace(SHA, delivered), [{ check_runs: [run('success', START, { head_sha: delivered })] }]],
    [gitCommit.replace(SHA, delivered), { sha: delivered, committer: { date: iso(START + 20_000) } }]
  ])
  const calls = []
  const fake = fakeGithub(responses, calls)
  const verdict = await readGithubCi([{ ...job('ctx_tdd'), workspace: `repo_id::${directory}` }], rows, {
    run: async (bin, args) => bin === 'git'
      ? { stdout: execFileSync(bin, args, { encoding: 'utf8' }) }
      : fake(bin, args)
  })
  assert.equal(verdict.get('ctx_tdd'), 'passed')
  assert.equal(calls.some(([, args]) => args.at(-1) === checks.replace(SHA, intermediate)), false)
})

test('route and offline refresh consume verified cache entries without subprocesses', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'arkrouter-ci-cache-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const cacheFile = path.join(directory, 'ci.jsonl')
  const jobs = [job('ctx_final'), job('ctx_pending')]
  const pendingSha = 'a'.repeat(40)
  const rows = [
    row('ctx_final', `https://github.com/${slug}/commit/${SHA}`),
    row('ctx_pending', `https://github.com/${slug}/commit/${pendingSha}`)
  ]
  const responses = new Map([
    [checks, [{ check_runs: [run('success')] }]],
    [checks.replace(SHA, pendingSha), [{ check_runs: [run(null, START, { head_sha: pendingSha, status: 'queued' })] }]]
  ])
  const expected = new Map([['ctx_final', 'passed']])
  assert.deepEqual(await readGithubCi(jobs, rows, { cacheFile, run: fakeGithub(responses) }), expected)
  let calls = 0
  const offline = async () => { calls++; throw new Error('offline') }
  assert.deepEqual(await readGithubCi(jobs, rows, { cacheFile, cacheOnly: true, run: offline }), expected)
  assert.equal(calls, 0)
  assert.deepEqual(await readGithubCi(jobs, rows, { cacheFile, run: offline, circuit: { until: Date.now() + HOUR } }), expected)
  assert.equal(calls, 0)
  assert.equal((await readGithubCi(jobs, [row('ctx_final', rows[0].body + ' Changed delivery.'), rows[1]], {
    cacheFile, cacheOnly: true, run: offline
  })).size, 0)
})

test('offline gh opens the circuit across refreshes and leaves later batches untouched', async () => {
  const rows = Array.from({ length: 14 }, (_, i) => row(`ctx_circuit${i}`, `Opened PR #${i + 1}.`))
  const jobs = rows.map(({ dispatch }) => job(dispatch))
  const circuit = { until: 0 }
  let requests = 0
  const metadata = fakeGithub(new Map())
  const offline = async (bin, args) => {
    if (args[0] !== 'api') return metadata(bin, args)
    requests++
    throw Object.assign(new Error('offline'), { code: 'ETIMEDOUT' })
  }
  const options = { run: offline, circuit }
  assert.equal((await readGithubCi(jobs, rows, options)).size, 0)
  assert.ok(requests > 0 && requests <= 6)
  assert.ok(circuit.until > Date.now())
  const previous = requests
  assert.equal((await readGithubCi(jobs, rows, options)).size, 0)
  assert.equal(requests, previous)

  circuit.until = 0
  const calls = []
  await readGithubCi(jobs, rows, { run: fakeGithub(new Map(), calls), circuit })
  assert.equal(calls.filter(([, args]) => args[0] === 'api').length, jobs.length)
  assert.equal(circuit.until, 0, 'a private or missing artifact does not trip the circuit')
})

test('CI lookup returns at its total budget and cancels outstanding requests', { timeout: 1000 }, async () => {
  let signal
  const metadata = fakeGithub(new Map())
  const blocked = async (bin, args, options) => {
    if (args[0] !== 'api') return metadata(bin, args)
    signal = options.signal
    return new Promise(() => {})
  }
  const rows = [row('ctx_budget', 'PR #12 opened.')]
  const out = await readGithubCi([job('ctx_budget')], rows, { run: blocked, budgetMs: 30 })
  assert.equal(out.size, 0)
  assert.equal(signal?.aborted, true)
})

test('read-only evidence attaches GitHub CI and the writer reward ignores the report result', async () => {
  const config = testConfig({ history: { orcaDb: '/tmp/test.db' } })
  const dispatch = 'ctx_ci'
  const raw = [{ dispatch, status: 'completed', spec: 'Ruolo: writer. Sforzo: high.',
    agent: 'codex', model: 'gpt-test-1', workspace: WORKSPACE, started: iso(START), completed: iso(FINISH),
    body: `https://github.com/${slug}/commit/${SHA}\nTests: passed.` }]
  const responses = new Map([[checks, [{ check_runs: [run('failure')] }]]])
  const evidence = await readJobEvidence(config, START - HOUR, {
    sessions: new Map(), run: async () => JSON.stringify(raw),
    readCi: (jobs, rows) => readGithubCi(jobs, rows, { run: fakeGithub(responses) })
  })
  assert.equal(evidence.rows[0].ci, 'failed')
  const snap = snapshot({ config, events: [], now: NOW, evidence })
  assert.equal(snap.jobs.get(dispatch).objective, 0)
  const approved = snapshot({ config, now: NOW, evidence,
    events: [{ type: 'record', kind: 'approve', target: dispatch, t: NOW, via: 'cli' }] })
  assert.equal(approved.jobs.get(dispatch).objective, 1)
  for (const forged of [{ via: 'mcp' }, { via: 'cli', author: 'worker' }, {}]) {
    const ignored = snapshot({ config, now: NOW, evidence,
      events: [{ type: 'record', kind: 'approve', target: dispatch, t: NOW, ...forged }] })
    assert.equal(ignored.jobs.get(dispatch).objective, 0, `an approval ${JSON.stringify(forged)} is not the owner's`)
  }
})

test('a check that timed out is a failed check', async () => {
  const config = testConfig({ history: { orcaDb: '/tmp/test.db' } })
  const raw = [{ dispatch: 'ctx_slow', status: 'completed', spec: 'Ruolo: writer. Sforzo: high.',
    agent: 'codex', model: 'gpt-test-1', workspace: WORKSPACE, started: iso(START), completed: iso(FINISH),
    body: `https://github.com/${slug}/commit/${SHA}` }]
  const responses = new Map([[checks, [{ check_runs: [run('success'), run('timed_out')] }]]])
  const evidence = await readJobEvidence(config, START - HOUR, {
    sessions: new Map(), run: async () => JSON.stringify(raw),
    readCi: (jobs, rows) => readGithubCi(jobs, rows, { run: fakeGithub(responses) })
  })
  assert.equal(evidence.rows[0].ci, 'failed')
})
