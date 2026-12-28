import assert from 'node:assert/strict'
import { test } from 'node:test'
import { discover, setupText } from '../src/core/discovery.mjs'
import path from 'node:path'
import { orcaCommand, orcaDir } from '../src/core/paths.mjs'
import { dataDir, loadConfig, normalizeConfig } from '../src/core/config.mjs'
import { upgradeConfig } from '../src/core/model-versions.mjs'
import { snapshot, route } from '../src/core/router.mjs'
import { tempDir } from './helpers.mjs'

for (const installed of [[], ['claude'], ['codex'], ['claude', 'codex']]) {
  test('first use: ' + (installed.join(' and ') || 'no agents'), async () => {
    const tmp = tempDir()
    try {
      const { config } = loadConfig(tmp.dir)
      const seen = []
      const automatic = await discover([...installed, 'pi'], async (agent) => {
        seen.push(agent)
        const id = agent === 'claude' ? 'claude-fable-5-2' : 'gpt-6.3-astra'
        return { models: [{ id: 'old' }, { id, isDefault: true, efforts: [{ value: 'medium' }] }] }
      })
      assert.deepEqual(seen, installed)
      const snap = snapshot({ config, modelAvailability: { automatic }, events: [], quota: { readings: [] }, now: Date.now() })
      assert.deepEqual(snap.config.arms.map((a) => a.agent), installed)
      assert.deepEqual(snap.config.credits, {})
      assert.match(setupText(snap.config, 'it'), installed.length ? /Controlla/ : /Installa/)
      if (installed.length) assert.ok(installed.includes(route(snap, { role: 'writer', level: 'M' }).agent))
    } finally { tmp.cleanup() }
  })
}

test('host paths and command names follow the selected platform', () => {
  assert.equal(orcaCommand({}, 'linux'), 'orca-ide')
  assert.equal(orcaCommand({ ORCA_CLI_COMMAND: 'custom' }, 'linux'), 'custom')
  assert.equal(orcaDir('home', 'linux', { XDG_CONFIG_HOME: 'conf' }), path.join('conf', 'orca'))
  assert.equal(dataDir({ XDG_DATA_HOME: 'data' }, 'linux', 'home'), path.join('data', 'arkrouter'))
  assert.equal(dataDir({ APPDATA: 'roaming' }, 'win32', 'home'), path.join('roaming', 'arkrouter'))
  assert.equal(orcaDir('home', 'win32', {}), path.join('home', 'AppData', 'Roaming', 'orca'))
  assert.equal(dataDir({}, 'darwin', 'home'), path.join('home', 'Library', 'Application Support', 'arkrouter'))
})

test('an unavailable agent is excluded even from a manually configured catalog', () => {
  const { config } = normalizeConfig({ arms: [{ agent: 'pi', model: 'model', effort: 'high' }] })
  assert.deepEqual(upgradeConfig(config, { installed: ['claude'] }).arms, [])
})
