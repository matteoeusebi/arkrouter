// Shared test data: a small catalog with made-up model ids, and a temporary data folder.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { localHost } from '../src/core/model-availability.mjs'
import { normalizeConfig } from '../src/core/config.mjs'

// Do not make the test catalog depend on software installed on the developer's host.
mock.method(localHost, 'installedAgents', async () => ['claude', 'codex', 'pi', 'gemini', 'grok', 'antigravity'])
mock.method(localHost, 'configuredModels', async () => ({}))
mock.method(localHost, 'listModels', async () => ({ models: [] }))

export const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)

export const ARMS = [
  { agent: 'codex', model: 'gpt-test-1', effort: 'high', cost: 2 },
  { agent: 'codex', model: 'gpt-test-0', effort: 'high', cost: 1 },
  { agent: 'claude', model: 'claude-test-1', effort: 'medium', cost: 3 },
  { agent: 'pi', model: 'anthropic/claude-test-2', effort: 'medium', cost: 1 },
  { agent: 'gemini', model: 'gemini-test-1', effort: 'low', cost: 1 }
]

export const NO_SOURCES = { orca: false, agyUsage: false, claudeCache: false, codexLogs: false, piLogs: false }

export function testConfig(overrides = {}) {
  // Tests give single windows unless they test the expected-window rule, so nothing is expected here.
  const quota = { expect: { claude: [], codex: [] }, ...(overrides.quota ?? {}) }
  // Never read Orca's real database from a test.
  const history = { orcaDb: 'off', ...(overrides.history ?? {}) }
  const { config, errors } = normalizeConfig({ arms: ARMS, sources: NO_SOURCES, ...overrides, quota, history }, '/home/test')
  if (errors.length) throw new Error(errors.join('; '))
  return config
}

export function tempDir(prefix = 'arkrouter-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }), write: (name, value) => writeFileSync(path.join(dir, name), typeof value === 'string' ? value : JSON.stringify(value)) }
}

/** A launch, a tag and an outcome for one run, as the plugin writes them. */
export function runEvents({ run, arm, role = 'writer', level = 'M', outcome = 'success', t = NOW - 3 * 86400000, dispatch }) {
  const [agent] = arm.split('/')
  return [
    { type: 'launch', t, run, agent, arm },
    { type: 'tag', t: t + 1000, run, role, level, dispatch: dispatch ?? `ctx_${run}` },
    ...(outcome ? [{ type: 'outcome', t: t + 60000, run, outcome }] : [])
  ]
}

/** The command line as the owner at a terminal, without reading the real process list. */
export const OWNER_DEPS = Object.freeze({ identity: async () => ({ kind: 'owner' }) })
