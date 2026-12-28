// Use the real CLI, without the unit tests' host mock or the developer's account.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { normalizeConfig } from '../src/core/config.mjs'
import { isBenchmarkWorkspace } from '../src/core/link.mjs'
import { knownArms, upgradeConfig } from '../src/core/model-versions.mjs'
import { bestArmFor, snapshot } from '../src/core/router.mjs'

const bin = fileURLToPath(new URL('../bin/', import.meta.url))
const arm = { agent: 'claude', model: 'claude-sonnet-4-5', effort: 'medium' }
const pi = { agent: 'pi', model: 'openai/example', effort: 'high' }
const config = { arms: [arm, pi], history: { orcaDb: 'off' }, sources: { orca: false } }
const route = ['route', '--role', 'writer', '--level', 'M', '--dry-run', '--no-live']
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'router-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const command = path.join(dir, 'orca')
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, XDG_CACHE_HOME: dir, LOCALAPPDATA: dir,
    ARKROUTER_HOME: dir, ORCA_CLI_COMMAND: command, ARKROUTER_SESSION_ARMS: 'off', LANG: 'en_US' }
  const run = (...args) => spawnSync(process.execPath, [path.join(bin, 'arkrouter.mjs'), ...args], { env, encoding: 'utf8' })
  const configure = () => writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config))
  const online = () => writeFileSync(command, `#!/bin/sh
case "$1 $2" in
  'agent installed') echo '{"result":{"agents":[{"id":"claude"}]}}' ;;
  'agent models') echo '{"result":{"models":[{"id":"claude-sonnet-4-6","efforts":[{"value":"medium"}]}]}}' ;;
  'account list') echo '{"result":{"rateLimits":{"claude":{"updatedAt":${Date.now()},"weekly":{"windowMinutes":10080,"usedPercent":10,"resetsAt":${Date.now() + 86400000}}}}}}' ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 })
  return { configure, online, run, dir }
}

test('real installed lookup failure leaves manual routing and explicit start available', (t) => {
  const { configure, run } = fixture(t)
  configure()
  const result = run(...route)
  assert.equal(result.status, 0, result.stderr)
  const start = run('start', ...route.slice(1), '--task', 'task_sample', '--agent', 'codex', '--model', 'gpt-example', '--effort', 'high')
  assert.equal(start.status, 0, start.stderr)
  assert.match(start.stdout, /gpt-example/)
})

test('no config and unreachable Orca offer nothing and explain how to recover', (t) => {
  const { run } = fixture(t)
  assert.equal(run(...route).status, 2)
  assert.match(run('setup', '--lang', 'en').stdout, /Orca is running/)
  assert.match(run('setup', '--lang', 'it').stdout, /Orca sia in esecuzione/)
})

test('no config routes from the installed agent and its model list', { skip: process.platform === 'win32' }, (t) => {
  const { online, run } = fixture(t)
  online()
  assert.match(run(...route).stdout, /--agent claude --model claude-sonnet-4-6 --effort medium/)
})

test('automatic benchmark dry run uses the actual subscription reading', { skip: process.platform === 'win32' }, (t) => {
  const { online, run } = fixture(t)
  online()
  const result = run('bench', 'run', '--suite', 'objective-v1', '--dry-run')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /plan claude\/claude-sonnet-4-6\/medium .+\(claude: behind\)/)
})

test('disabling Orca quota keeps configured model upgrades and read-only pi credits', { skip: process.platform === 'win32' }, (t) => {
  const { configure, online, run } = fixture(t)
  configure()
  online()
  assert.match(run(...route).stdout, /claude-sonnet-4-6/)
  assert.match(run('credits', '--provider', 'openai', '--no-live', '--json').stdout, /openai\/example/)
})

test('absent agents remain known to history but not launch suggestions', () => {
  const current = upgradeConfig(normalizeConfig(config).config, { installed: ['claude'] })
  assert.deepEqual(current.arms.map((a) => a.agent), ['claude'])
  assert.ok(knownArms(current).some((a) => a.agent === 'pi'))
  const snap = snapshot({ config: current, events: [], quota: { readings: [] }, now: Date.now() })
  assert.equal(bestArmFor(snap, 'pi', pi.model), null)
})

test('temporary benchmark workspaces remain isolated across platforms', () => {
  for (const dir of [path.join(tmpdir(), 'arkrouter-bench-abc123'), '/private/tmp/arkrouter-bench.abc123', 'C:\\Temp\\arkrouter-bench-abc123']) {
    assert.ok(isBenchmarkWorkspace('repo::' + dir))
    assert.ok(!isBenchmarkWorkspace(dir + '-other'))
  }
})

test('both CLI entry points run through a linked directory', (t) => {
  const link = path.join(fixture(t).dir, 'linked')
  symlinkSync(bin, link, 'junction')
  assert.match(spawnSync(process.execPath, [path.join(link, 'arkrouter.mjs'), '--help'], { encoding: 'utf8' }).stdout, /Usage:/)
  if (process.platform !== 'win32') assert.match(spawnSync(path.join(link, 'arkrouter'), ['--help'], { encoding: 'utf8' }).stdout, /Usage:/)
})
