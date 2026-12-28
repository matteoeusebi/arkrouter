// Read Orca's local model catalogue. Arkrouter never launches a paid probe.
import { orcaCommand } from './paths.mjs'
import { discover, installedAgents } from './discovery.mjs'
import { execFile } from 'node:child_process'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { ASTRA, FABLE, isAstra, isFable } from './model-policy.mjs'
import { upgradable } from './model-versions.mjs'
import { DAY, HOUR, MINUTE } from './util.mjs'

const models = { codex: ASTRA, claude: FABLE }
const exec = promisify(execFile)

async function listModels(agent) {
  const { stdout } = await exec(orcaCommand(),
    ['agent', 'models', '--agent', agent, '--environment', 'local', '--json'],
    { timeout: 2500, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
  const result = JSON.parse(stdout)?.result
  return { models: result?.models, fetchedAt: result?.fetchedAt }
}

/** Model rows as `{ id, efforts }`. A bare id has no known efforts. Null when there is no list. */
function modelRows(models) {
  if (!Array.isArray(models)) return null
  return models.map((model) => typeof model === 'string' ? { id: model, efforts: [] } : {
    id: model?.id,
    efforts: Array.isArray(model?.efforts) ? model.efforts.map((effort) => effort?.value).filter((value) => typeof value === 'string') : []
  }).filter((model) => typeof model.id === 'string')
}

/** The rows of a cached list, or null when the file does not hold a readable one. */
function cachedRows(models) {
  if (!Array.isArray(models)) return null
  const rows = models.filter((model) => typeof model?.id === 'string')
    .map(({ id, efforts }) => ({ id, efforts: Array.isArray(efforts) ? efforts.filter((effort) => typeof effort === 'string') : [] }))
  return rows.length || !models.length ? rows : null
}

/** When Orca fetched its list, in ms. A missing or unreadable time counts as now. */
function fetchTime(value, now) {
  const time = typeof value === 'string' ? Date.parse(value) : value
  return Number.isFinite(time) ? time : now
}

async function cacheResult(agent, read, directory, now) {
  const file = directory && path.join(directory, `model-list-${agent}.json`)
  if (file) {
    try {
      const row = JSON.parse(await readFile(file, 'utf8'))
      const cached = cachedRows(row.models)
      if (row.at <= now && now - row.at < HOUR && cached) return { ...row, models: cached }
    } catch { /* Missing or stale cache. */ }
  }
  let list
  try { list = await read(agent) } catch { /* No catalogue from this provider. */ }
  const { models: raw, fetchedAt } = Array.isArray(list) ? { models: list } : list ?? {}
  const rows = modelRows(raw)
  const usable = Boolean(rows?.length)
  const row = {
    at: now,
    listed: usable && Object.hasOwn(models, agent) ? rows.some((model) => model.id === models[agent]) : null,
    // Orca can answer from its own cache. A list older than a day upgrades nothing.
    models: usable ? (now - fetchTime(fetchedAt, now) < DAY ? rows : []) : null
  }
  if (file && row.models) {
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temp = `${file}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify(row), { mode: 0o600 })
      await rename(temp, file)
    } catch { /* The in-memory result is still usable. */ }
  }
  return row
}

/**
 * Reads the list of each agent a rule depends on. `codex` and `claude` say whether the rollout
 * model is offered; `models` holds the lists that can move an arm to a newer version.
 */
export function createModelLookup({ read = listModels, directory, clock = Date.now } = {}) {
  const cache = new Map()
  return async (config) => {
    const catalogs = [config, config.shadow?.config].filter(Boolean)
    const rollout = Object.keys(models).filter((agent) => catalogs.some(({ arms }) => arms.some(agent === 'codex' ? isAstra : isFable)))
    const moving = catalogs.flatMap(({ arms, rules }) => arms.filter((arm) => upgradable(arm, rules)).map((arm) => arm.agent))
    const agents = [...new Set([...rollout, ...moving])]
    const result = await Promise.all(agents.map(async (agent) => {
      const now = clock()
      let entry = cache.get(agent)
      if (!entry || now >= entry.expires) {
        entry = { expires: Infinity, pending: null }
        entry.pending = cacheResult(agent, read, directory, now).then((row) => {
          entry.expires = row.at + (row.models ? HOUR : MINUTE)
          return row
        })
        cache.set(agent, entry)
      }
      return [agent, await entry.pending]
    }))
    const rows = Object.fromEntries(result)
    return {
      ...Object.fromEntries(rollout.map((agent) => [agent, rows[agent].listed ?? agent === 'claude'])),
      models: Object.fromEntries(result.filter(([agent, row]) => moving.includes(agent) && row.models).map(([agent, row]) => [agent, row.models]))
    }
  }
}

const cacheHome = process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Caches')
  : process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache')
const configuredModels = createModelLookup({ directory: path.join(cacheHome, 'arkrouter') })

export const localHost = { installedAgents, listModels, configuredModels }

export async function lookupModels(config) {
  // Turning off a quota source must not bring uninstalled agents back into the catalog.
  // null is an unavailable host, not a successful reply listing no agents.
  const installed = await localHost.installedAgents().catch(() => null)
  if (config.automatic) return { installed, automatic: await discover(installed ?? [], localHost.listModels) }
  return { ...await localHost.configuredModels(config), installed }
}
