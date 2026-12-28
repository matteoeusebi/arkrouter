// Open Factory Spec scorers and benchmark suites: parse, validate, and prove route is unchanged.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main } from '../bin/arkrouter.mjs'
import { historyEvents, parseHistory } from '../src/core/history.mjs'
import { formatBenchmarks, formatScorers, listBenchmarks, loadScorerFile, outcomeScore, outcomeScorer, parseOfs } from '../src/core/ofs.mjs'
import { buildRuns, rewardOf } from '../src/core/rewards.mjs'
import { formatRoute, route, snapshot } from '../src/core/router.mjs'
import { parseYaml, YamlError } from '../src/core/yaml.mjs'
import { seededRandom } from '../src/core/util.mjs'
import { NOW, OWNER_DEPS, runEvents, tempDir, testConfig } from './helpers.mjs'

// The owner's terminal: an Orca worker session running these tests must not leak into them.
const ownerEnv = () => {
  const { ORCA_AGENT_SESSION_ID, ORCA_SESSION_ID, ...rest } = process.env
  return rest
}



const SCORER = `---
name: Implementation review
description: Judges whether an implementation change is complete.
stages:
  - implement
output: classification
labels:
  - value: approve
    score: 1
    description: Change meets the rubric.
  - value: insufficient_evidence
    score: 0.5
    description: The diff does not show enough.
  - value: block
    score: 0
    description: Change misses the rubric.
passingScore: 0.8
samplingRate: 100
---

Approve only when tests cover the new behavior.
`

function capture() {
  const out = []
  const err = []
  return { out, err, io: { out: (line) => out.push(line), err: (line) => err.push(line) } }
}

describe('yaml subset', () => {
  test('reads maps, lists, numbers and a folded block', () => {
    const value = parseYaml('name: bench\ncount: 2\nok: true\nprompt: >-\n  Fix the webhook\n  handler.\n')
    assert.equal(value.name, 'bench')
    assert.equal(value.count, 2)
    assert.equal(value.ok, true)
    assert.equal(value.prompt, 'Fix the webhook handler.')
  })

  test('rejects a duplicate key, flow style and an anchor', () => {
    assert.throws(() => parseYaml('name: a\nname: b\n'), YamlError)
    assert.throws(() => parseYaml('name: {a: 1}\n'), YamlError)
    assert.throws(() => parseYaml('name: &id bench\n'), YamlError)
  })
})

describe('OFS yaml', () => {
  test('reads quoted keys, a quote inside a plain scalar, and flow lists', async () => {
    assert.equal((await parseOfs('"name": Demo\n')).name, 'Demo')
    assert.deepEqual(await parseOfs('- "worker": implementer\n'), [{ worker: 'implementer' }])
    assert.equal((await parseOfs("name: O'Brien # comment\n")).name, "O'Brien")
    assert.deepEqual(await parseOfs('workers: [implementer,]\n'), { workers: ['implementer'] })
    assert.deepEqual(await parseOfs('workers: [\n  implementer,\n]\n'), { workers: ['implementer'] })
    assert.throws(() => parseYaml('workers: [implementer,]\n'), YamlError)
  })
})

describe('scorers', () => {
  test('the bundled outcome scorer matches today\'s 0 and 1 labels', async () => {
    const home = tempDir()
    const scorer = await outcomeScorer(home.dir)
    assert.equal(outcomeScore('success', scorer), 1)
    assert.equal(outcomeScore('failure', scorer), 0)
    assert.equal(outcomeScore('cancellation', scorer), 0)
    assert.equal(outcomeScore('interruption', scorer), 0)
    assert.equal(outcomeScore('superseded', scorer), undefined)
    assert.equal(outcomeScore(0.42, scorer), 0.42)
    assert.equal(outcomeScore(0, scorer), 0)
    for (let i = 0; i < 20; i++) assert.equal(outcomeScore('success', scorer), 1)
    const listed = await formatScorers(home.dir, 'en')
    assert.equal(listed.ok, true)
    assert.match(listed.body, /valid/)
    assert.match((await formatScorers(home.dir, 'it')).body, /Valutatori/)
    home.cleanup()
  })

  test('a data-folder scorer changes the label score and not the counted reward', async () => {
    const home = tempDir()
    const dir = path.join(home.dir, 'scorers', 'outcome')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'scorer.md'), `---
name: Custom outcome
scopeMode: task
labels:
  - value: success
    score: 0.5
    description: Half.
  - value: failure
    score: 0
    description: None.
passingScore: 0.5
x-arkrouter:
  kind: outcome
---

Custom rubric.
`)
    assert.equal(outcomeScore('success', await outcomeScorer(home.dir)), 0.5)
    const events = runEvents({ run: 'w1', arm: 'codex/gpt-test-1/high', outcome: 'success' })
    const index = buildRuns(events)
    assert.equal(rewardOf(index.runs.get('w1'), index, NOW), null)
    home.cleanup()
  })

  test('an invalid data-folder file is reported and the bundled score is kept', async () => {
    const home = tempDir()
    const dir = path.join(home.dir, 'scorers', 'outcome')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'scorer.md'), '---\nname: Broken\nextra: 1\n---\n\nBody.\n')
    assert.equal(outcomeScore('success', await outcomeScorer(home.dir)), 1)
    const listed = await formatScorers(home.dir, 'it')
    assert.equal(listed.ok, false)
    assert.match(listed.body, /non valido/)
    home.cleanup()
  })

  test('accepts the scorer example and rejects an unknown key', async () => {
    const home = tempDir()
    const file = path.join(home.dir, 'scorer.md')
    writeFileSync(file, SCORER)
    const loaded = await loadScorerFile(file)
    assert.deepEqual(loaded.errors, [])
    writeFileSync(file, SCORER.replace('samplingRate: 100\n', 'samplingRate: 100\nowner: ark\n'))
    const unknown = await loadScorerFile(file)
    assert.equal(unknown.ok, false)
    assert.match(unknown.errors.join('\n'), /unknown property/)
    writeFileSync(file, SCORER.replace('samplingRate: 100\n', 'samplingRate: 100\nx-arkrouter:\n  kind: review\n'))
    assert.equal((await loadScorerFile(file)).ok, true)
    home.cleanup()
  })

  test('scorer names and suite names are unique', async () => {
    const home = tempDir()
    for (const slug of ['one', 'two']) {
      const dir = path.join(home.dir, 'scorers', slug)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'scorer.md'), SCORER.replace('name: Implementation review', 'name: Same scorer'))
    }
    const scorers = await formatScorers(home.dir, 'en')
    assert.equal(scorers.ok, false)
    assert.equal(scorers.body.split('scorer name "Same scorer" is repeated').length - 1, 2)

    for (const slug of ['alpha', 'beta']) {
      mkdirSync(path.join(home.dir, 'benchmarks', slug), { recursive: true })
      writeFileSync(path.join(home.dir, 'benchmarks', slug, 'suite.yaml'), 'name: Same suite\n')
    }
    const suites = await listBenchmarks(home.dir)
    assert.equal(suites.suites.length, 2)
    for (const suite of suites.suites) {
      assert.equal(suite.ok, false)
      assert.match(suite.errors.join('\n'), /suite name "Same suite" is repeated/)
    }
    home.cleanup()
  })

  test('refuses a symlink and a file over 256KB before reading it', async () => {
    const home = tempDir()
    const real = path.join(home.dir, 'real.md')
    writeFileSync(real, SCORER)
    const linked = path.join(home.dir, 'scorers', 'linked')
    mkdirSync(linked, { recursive: true })
    symlinkSync(real, path.join(linked, 'scorer.md'))
    const viaLink = await loadScorerFile(path.join(linked, 'scorer.md'))
    assert.equal(viaLink.ok, false)
    assert.equal(viaLink.data, null)
    assert.match(viaLink.errors.join('\n'), /refusing to follow a symlink/)

    const big = path.join(home.dir, 'scorers', 'big')
    mkdirSync(big, { recursive: true })
    writeFileSync(path.join(big, 'scorer.md'), 'x'.repeat(256 * 1024 + 1))
    assert.match((await loadScorerFile(path.join(big, 'scorer.md'))).errors.join('\n'), /larger than 256KB/)

    const ok = path.join(home.dir, 'scorers', 'ok')
    mkdirSync(ok, { recursive: true })
    writeFileSync(path.join(ok, 'scorer.md'), SCORER)
    assert.equal((await loadScorerFile(path.join(ok, 'scorer.md'))).ok, true)

    const suite = path.join(home.dir, 'benchmarks', 'linked')
    mkdirSync(suite, { recursive: true })
    const realSuite = path.join(home.dir, 'real-suite.yaml')
    writeFileSync(realSuite, 'name: Linked\n')
    symlinkSync(realSuite, path.join(suite, 'suite.yaml'))
    symlinkSync(suite, path.join(home.dir, 'benchmarks', 'alias'))
    const listed = await listBenchmarks(home.dir)
    assert.equal(listed.suites.length, 1)
    assert.equal(listed.suites[0].data, null)
    assert.match(listed.suites[0].errors.join('\n'), /refusing to follow a symlink/)
    home.cleanup()
  })

  test('does not follow a symlinked scorers root or a symlinked tasks directory', async () => {
    const home = tempDir()
    const realRoot = path.join(home.dir, 'real-scorers')
    const outcome = path.join(realRoot, 'outcome')
    mkdirSync(outcome, { recursive: true })
    writeFileSync(path.join(outcome, 'scorer.md'), `---
name: Custom outcome
scopeMode: task
labels:
  - value: success
    score: 0.5
    description: Half.
  - value: failure
    score: 0
    description: None.
passingScore: 0.5
x-arkrouter:
  kind: outcome
---

Custom rubric.
`)
    symlinkSync(realRoot, path.join(home.dir, 'scorers'))
    assert.equal(outcomeScore('success', await outcomeScorer(home.dir)), 1)
    assert.doesNotMatch((await formatScorers(home.dir, 'en')).body, /Custom outcome/)

    const suite = path.join(home.dir, 'benchmarks', 'implementation-bench')
    const realTasks = path.join(home.dir, 'real-tasks')
    mkdirSync(realTasks, { recursive: true })
    mkdirSync(suite, { recursive: true })
    writeFileSync(path.join(suite, 'suite.yaml'), `name: Implementation bench
description: Compares two harnesses on one pinned task.
stage: implement
configurations:
  - name: opus-claude-code
    workers:
      - worker: implementer
        harness:
          type: claude-code
          model: claude-opus-4-6
          auth:
            source: environment
tasks:
  - fix-webhook-idempotency
`)
    writeFileSync(path.join(realTasks, 'fix-webhook-idempotency.yaml'), `title: Fix webhook idempotency
prompt: >-
  Fix the webhook so a retried
  delivery does not double-charge.
successCriteria: >-
  A replay of the same event id is a no-op.
startingRepoRefs:
  - github.com:acme-eng/payments-api@4b825dc642cb6eb9a060e54bf8d69288fbee4904
`)
    symlinkSync(realTasks, path.join(suite, 'tasks'))
    const linkedTasks = await listBenchmarks(home.dir)
    assert.equal(linkedTasks.suites.length, 1)
    assert.equal(linkedTasks.suites[0].ok, false)
    assert.equal(linkedTasks.suites[0].data, null)
    assert.match(linkedTasks.suites[0].errors.join('\n'), /refusing to follow a symlink/)
    home.cleanup()
  })

  test('does not follow a symlinked benchmarks root', async () => {
    const home = tempDir()
    const real = path.join(home.dir, 'real-benchmarks', 'implementation-bench')
    mkdirSync(path.join(real, 'tasks'), { recursive: true })
    writeFileSync(path.join(real, 'suite.yaml'), `name: Implementation bench
description: Compares two harnesses on one pinned task.
stage: implement
configurations:
  - name: opus-claude-code
    workers:
      - worker: implementer
        harness:
          type: claude-code
          model: claude-opus-4-6
          auth:
            source: environment
tasks:
  - fix-webhook-idempotency
`)
    writeFileSync(path.join(real, 'tasks', 'fix-webhook-idempotency.yaml'), `title: Fix webhook idempotency
prompt: >-
  Fix the webhook so a retried
  delivery does not double-charge.
successCriteria: >-
  A replay of the same event id is a no-op.
startingRepoRefs:
  - github.com:acme-eng/payments-api@4b825dc642cb6eb9a060e54bf8d69288fbee4904
`)
    symlinkSync(path.join(home.dir, 'real-benchmarks'), path.join(home.dir, 'benchmarks'))
    const listed = await listBenchmarks(home.dir)
    assert.equal(listed.suites.length, 1)
    assert.equal(listed.suites[0].ok, false)
    assert.equal(listed.suites[0].data, null)
    assert.doesNotMatch(listed.suites[0].slug, /implementation-bench/)
    assert.match(listed.suites[0].errors.join('\n'), /refusing to follow a symlink/)
    home.cleanup()
  })

  test('a missing suite.yaml is reported in Italian', async () => {
    const home = tempDir()
    mkdirSync(path.join(home.dir, 'benchmarks', 'empty'), { recursive: true })
    const text = await formatBenchmarks(home.dir, 'it')
    assert.match(text.body, /manca suite.yaml/)
    assert.doesNotMatch(text.body, /ENOENT/)
    home.cleanup()
  })
})

describe('benchmarks', () => {
  test('validates a pinned suite and rejects a bad SHA, a repeated name and a task mismatch', async () => {
    const home = tempDir()
    const suite = path.join(home.dir, 'benchmarks', 'implementation-bench')
    mkdirSync(path.join(suite, 'tasks'), { recursive: true })
    writeFileSync(path.join(suite, 'suite.yaml'), `name: Implementation bench
description: Compares two harnesses on one pinned task.
stage: implement
configurations:
  - name: opus-claude-code
    workers:
      - worker: implementer
        harness:
          type: claude-code
          model: claude-opus-4-6
          auth:
            source: environment
  - name: sonnet-default-harness
    workers:
      - worker: implementer
        model: claude-sonnet-4-6
tasks:
  - fix-webhook-idempotency
`)
    writeFileSync(path.join(suite, 'tasks', 'fix-webhook-idempotency.yaml'), `title: Fix webhook idempotency
prompt: >-
  Fix the webhook so a retried
  delivery does not double-charge.
successCriteria: >-
  A replay of the same event id is a no-op.
startingRepoRefs:
  - github.com:acme-eng/payments-api@4b825dc642cb6eb9a060e54bf8d69288fbee4904
`)
    const listed = await listBenchmarks(home.dir)
    assert.equal(listed.suites[0].ok, true)
    const text = await formatBenchmarks(home.dir, 'it')
    assert.match(text.body, /valido/)
    assert.match(text.body, /non esegue i benchmark/)

    const task = path.join(suite, 'tasks', 'fix-webhook-idempotency.yaml')
    const good = readFileSync(task, 'utf8')
    writeFileSync(task, good.replace(/@[0-9a-f]{40}/, '@abcd'))
    assert.equal((await listBenchmarks(home.dir)).suites[0].ok, false)
    writeFileSync(task, good)
    const suiteFile = path.join(suite, 'suite.yaml')
    const suiteText = readFileSync(suiteFile, 'utf8')
    writeFileSync(suiteFile, suiteText.replace('sonnet-default-harness', 'opus-claude-code'))
    assert.match((await listBenchmarks(home.dir)).suites[0].errors.join('\n'), /repeated/)
    writeFileSync(suiteFile, suiteText.replace('  - fix-webhook-idempotency\n', '  - missing-task\n'))
    assert.match((await listBenchmarks(home.dir)).suites[0].errors.join('\n'), /no file/)
    assert.match((await listBenchmarks(home.dir)).suites[0].errors.join('\n'), /not listed/)
    writeFileSync(suiteFile, suiteText.replace('model: claude-sonnet-4-6', 'model: claude-sonnet-4-6\n        harness:\n          type: claude-code\n          model: claude-sonnet-4-6'))
    assert.equal((await listBenchmarks(home.dir)).suites[0].ok, false)
    home.cleanup()
  })
})

describe('legacy history format and real-work routing', () => {
  test('legacy imports stay readable and only objective evidence feeds routing', () => {
    const historyPath = fileURLToPath(new URL('./fixtures/history.jsonl', import.meta.url))
    const config = testConfig({ history: { path: historyPath, orcaDb: 'off' } })
    const { events } = historyEvents(parseHistory(readFileSync(historyPath, 'utf8')).rows, config, NOW)
    assert.equal(events.length, 6)
    const by = (id) => events.find((event) => event.key.startsWith(`${id}|`))
    assert.equal(by('ctx_000000000001').reward, 1)
    assert.equal(by('ctx_000000000001').role, 'writer')
    assert.equal(by('ctx_000000000002').reward, 0)
    assert.equal(by('ctx_000000000003').reward, 0.8)
    assert.equal(by('ctx_000000000003').role, 'reviewer')
    assert.equal(by('ctx_000000000004').reward, 0.2)
    assert.equal(by('ctx_000000000004').role, 'verifier')
    assert.equal(by('ctx_000000000005').reward, 1)
    assert.equal(by('ctx_000000000008').reward, 1)
    assert.equal(by('ctx_000000000008').role, 'researcher')
    const snap = snapshot({ config, events, quota: { readings: [] }, now: NOW })
    assert.equal(snap.observationCount, 3)
    assert.match(formatRoute(route(snap, { role: 'writer', level: 'M' }, seededRandom(1))), /0 runs/)

  })
})

describe('command line', () => {
  test('lists scorers and refuses to run a benchmark', async () => {
    const home = tempDir()
    const env = { ...ownerEnv(), ARKROUTER_HOME: home.dir, LANG: 'en' }
    const scorers = capture()
    assert.equal(await main(['scorers'], scorers.io, env), 0)
    assert.match(scorers.out[0], /Scorers/)
    const benchmarks = capture()
    assert.equal(await main(['benchmarks'], benchmarks.io, env), 0)
    assert.match(benchmarks.out.join('\n'), /does not run benchmarks/)
    const run = capture()
    assert.equal(await main(['benchmarks', 'run'], run.io, env), 2)
    home.cleanup()
  })

  test('record --outcome keeps its first line and adds the label score', async () => {
    const home = tempDir()
    const events = [
      { type: 'launch', t: NOW, run: 'run_test_1', agent: 'codex', arm: 'codex/gpt-test-1/high' },
      { type: 'tag', t: NOW + 1, run: 'run_test_1', role: 'writer', level: 'M', dispatch: 'ctx_test_1' }
    ]
    mkdirSync(home.dir, { recursive: true })
    writeFileSync(path.join(home.dir, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n')
    const env = { ...ownerEnv(), ARKROUTER_HOME: home.dir, LANG: 'en' }
    const recorded = capture()
    assert.equal(await main(['record', 'ctx_test_1', '--outcome', 'success'], recorded.io, env, OWNER_DEPS), 0)
    assert.equal(recorded.out[0], 'recorded outcome success for ctx_test_1')
    assert.equal(recorded.out[1], 'label score: 1')
    const italian = capture()
    assert.equal(await main(['record', 'ctx_test_1', '--outcome', 'failure', '--lang', 'it'], italian.io, env, OWNER_DEPS), 0)
    assert.equal(italian.out[0], 'recorded outcome failure for ctx_test_1')
    assert.equal(italian.out[1], 'punteggio dell\'etichetta: 0')
    home.cleanup()
  })

  test('the scorer argument error and validation diagnostics are Italian', async () => {
    const home = tempDir()
    const hostile = {
      ...ownerEnv(),
      ARKROUTER_HOME: home.dir,
      LANG: 'en',
      LC_ALL: 'C.UTF-8',
      LC_MESSAGES: 'C.UTF-8'
    }
    const extra = capture()
    assert.equal(await main(['scorers', 'extra', '--lang', 'it'], extra.io, hostile), 2)
    assert.match(extra.err.join('\n'), /non prende altri argomenti/)
    const italianEnv = {
      ...ownerEnv(),
      ARKROUTER_HOME: home.dir,
      LANG: 'it_IT.UTF-8',
      LC_ALL: 'it_IT.UTF-8',
      LC_MESSAGES: 'it_IT.UTF-8'
    }
    const english = capture()
    assert.equal(await main(['scorers', 'extra', '--lang', 'en'], english.io, italianEnv), 2)
    assert.match(english.err.join('\n'), /takes no extra argument/)

    const dir = path.join(home.dir, 'scorers', 'bad')
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'scorer.md'), '---\nname: Broken\nextra: 1\n---\n\nBody.\n')
    const listed = await formatScorers(home.dir, 'it')
    assert.match(listed.body, /proprietà sconosciuta/)
    assert.doesNotMatch(listed.body, /unknown property/)
    home.cleanup()
  })

  test('route runs when yaml cannot be loaded, and OFS commands explain how to repair the installation', () => {
    const home = tempDir()
    home.write('config.json', {
      arms: [{ agent: 'codex', model: 'gpt-test-1', effort: 'high' }],
      sources: { orca: false, claudeCache: false, codexLogs: false, piLogs: false },
      history: { orcaDb: 'off' }
    })
    const blockYaml = fileURLToPath(new URL('./block-yaml.mjs', import.meta.url))
    const ownerTerminal = fileURLToPath(new URL('./owner-terminal.mjs', import.meta.url))
    const cli = fileURLToPath(new URL('../bin/arkrouter.mjs', import.meta.url))
    const run = (args, env = {}) => spawnSync(process.execPath, ['--import', blockYaml, '--import', ownerTerminal, cli, ...args], {
      env: { ...ownerEnv(), ARKROUTER_HOME: home.dir, LANG: 'en', LC_ALL: 'C.UTF-8', LC_MESSAGES: 'C', ...env },
      encoding: 'utf8'
    })
    const routed = run(['route', '--role', 'writer', '--level', 'M', '--dry-run', '--no-live'])
    const routeText = `${routed.stdout}\n${routed.stderr}`
    assert.equal(routed.status, 0, routeText)
    assert.doesNotMatch(routeText, /ERR_MODULE_NOT_FOUND/)
    assert.match(routed.stdout, /--agent codex/)

    const status = run(['status', '--no-live'])
    assert.equal(status.status, 0, `${status.stdout}\n${status.stderr}`)
    assert.doesNotMatch(`${status.stdout}\n${status.stderr}`, /ERR_MODULE_NOT_FOUND/)

    const scorers = run(['scorers', '--lang', 'en'])
    assert.equal(scorers.status, 2)
    assert.match(scorers.stdout, /Reinstall Arkrouter/)
    const italian = run(['scorers', '--lang', 'it'])
    assert.match(italian.stdout, /Reinstalla Arkrouter/)
    const benchmarks = run(['benchmarks', '--lang', 'it'])
    assert.match(benchmarks.stdout, /Reinstalla Arkrouter/)

    const events = [
      { type: 'launch', t: NOW, run: 'run_test_1', agent: 'codex', arm: 'codex/gpt-test-1/high' },
      { type: 'tag', t: NOW + 1, run: 'run_test_1', role: 'writer', level: 'M', dispatch: 'ctx_test_1' }
    ]
    writeFileSync(path.join(home.dir, 'events.jsonl'), events.map((event) => JSON.stringify(event)).join('\n') + '\n')
    const recorded = run(['record', 'ctx_test_1', '--outcome', 'success'])
    assert.equal(recorded.status, 0, recorded.stderr)
    assert.match(recorded.stdout, /recorded outcome success for ctx_test_1/)
    assert.match(recorded.stdout, /label score: 1/)
    assert.match(readFileSync(path.join(home.dir, 'events.jsonl'), 'utf8'), /"outcome":"success"/)
    home.cleanup()
  })
})
