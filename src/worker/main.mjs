// The plugin worker: hooks, the agent status event, the status bar, the panel's requests and the
// MCP server, over the same core as the CLI.
//
// Fail open, always. Hooks decide from what is already in memory, never wait on a file, a
// command or the network, and return nothing (the launch goes on unchanged) on any doubt or error.
// No hook ever denies a launch; an exhausted pool only adds a warning.
import { orcaCommand } from '../core/paths.mjs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { armId, EFFORTS, normalizeEffort, poolOf } from '../core/arms.mjs'
import { applyBotAttribution, attributeCaller, isLabel, lookupBots, readCaller } from '../core/caller.mjs'
import { dataDir, loadConfig, logDays, normalizeConfig, QUOTA_CACHE_FILE } from '../core/config.mjs'
import { readJobEvidence } from '../core/jobs.mjs'
import { LIMIT_CAP_MS, checkAuthority } from '../core/authority.mjs'
import { CI_CACHE_FILE } from '../core/ci-cache.mjs'
import { importHistory } from '../core/history.mjs'
import { BENCHMARK_PROMPT_MARKER, isBenchmarkWorkspace, launchLinks, openRunsByTerminal, routeIdIn } from '../core/link.mjs'
import { lookupModels } from '../core/model-availability.mjs'
import { ASTRA, SOL } from '../core/model-policy.mjs'
import { knownArms, upgradeConfig } from '../core/model-versions.mjs'
import { readDispatchParents } from '../core/dispatch-parents.mjs'
import { MAX_COMMAND, readLaunch, readPromptLabels, rewriteLaunch } from '../core/launch.mjs'
import { ownerFromWorktrees } from '../core/owner.mjs'
import { carryForward, loadQuotaCache, readQuota, saveQuotaCache } from '../core/quota.mjs'
import { loadUsageHistory, recordUsage } from '../core/usage-history.mjs'
import { activePauses, formatUntil } from '../core/limits.mjs'
import { creditAlerts } from '../core/quota.mjs'
import { bestArmFor, formatRoute, formatStatus, recordEvent, retryEvent, routeEvent, routeWithShadow, snapshot, status } from '../core/router.mjs'
import { pinFor } from '../core/rules.mjs'
import { sessionArmIndex } from '../core/session-arm.mjs'
import { cleanEvent, createStore, keepEvent, newId } from '../core/store.mjs'
import { describeExtraUsage, describeReset } from '../core/subscriptions.mjs'
import { DAY, isId, MINUTE } from '../core/util.mjs'
import { startMcpServer } from './mcp.mjs'

const HOOK_BUDGET_MS = 400
const STATUS_ID = 'router'
const PENDING_LAUNCH_MS = 5 * MINUTE
const MAX_TERMINALS = 512
const WARNING_SHOWN_MS = 15 * MINUTE
const HISTORY_POLL_MS = 5 * MINUTE
const RESTORE_RUNS_MS = DAY

export const TEXT = {
  en: {
    setup: 'Arkrouter: set up',
    allOk: (n) => `Arkrouter: ${n} ${n === 1 ? 'pool' : 'pools'} ok`,
    someUnknown: (ok, unknown) => `Arkrouter: ${ok} ok, ${unknown} unknown`,
    usedUp: (names) => `${names.join(', ')} used up`,
    credits: (provider) => `${provider} API credits`,
    estimate: 'estimate',
    noReading: 'Arkrouter: no quota yet',
    tooltipTitle: 'Arkrouter quota',
    more: (n) => `+${n} more`,
    launchWarning: (pool, estimated) => `Launched on ${pool}, which is used up${estimated ? ' by estimate' : ''}.`,
    // Groups of pools that end at the same time, earliest first: "Codex paused until 13:30, Claude until 14:00".
    pausedUntil: (groups) => groups.map((group, i) => `${group.names.join(', ')}${i === 0 ? ' paused' : ''} until ${group.time}`).join(', '),
    pausedTooltip: (time) => `paused by a usage limit until ${time}`,
    creditsAt: (name, used) => (used >= 100 ? `${name}: budget reached (estimate)` : `${name} at ${used}% (estimate)`),
    state: { ok: 'ok', ahead: 'ahead of pace', behind: 'behind pace', paused: 'paused, ahead of month pace', blocked: 'used up', unusable: 'cannot be used now', unknown: 'unknown' }
  },
  it: {
    setup: 'Arkrouter: da configurare',
    allOk: (n) => `Arkrouter: ${n} ${n === 1 ? 'quota' : 'quote'} ok`,
    someUnknown: (ok, unknown) => `Arkrouter: ${ok} ok, ${unknown} sconosciute`,
    // Credits are plural in Italian ("crediti ... esauriti"), and so are two or more pools.
    usedUp: (names, plural) => `${names.join(', ')} ${plural ? 'esauriti' : 'esaurito'}`,
    credits: (provider) => `Crediti API ${provider}`,
    estimate: 'stima',
    noReading: 'Arkrouter: consumi non ancora letti',
    tooltipTitle: 'Consumi di Arkrouter',
    more: (n) => `+${n} altre righe`,
    launchWarning: (pool, estimated) => `Avviato su ${pool}: quota esaurita${estimated ? ' secondo la stima' : ''}.`,
    pausedUntil: (groups) => groups.map((group, i) => `${group.names.join(', ')}${i === 0 ? ' in pausa' : ''} ${untilIt(group.time)}`).join(', '),
    pausedTooltip: (time) => `in pausa per un limite di utilizzo ${untilIt(time)}`,
    creditsAt: (name, used) => (used >= 100 ? `${name}: budget raggiunto (stima)` : `${name} ${percentArticle(used)}${used}% (stima)`),
    state: { ok: 'ok', ahead: 'in anticipo', behind: 'in ritardo', paused: 'in pausa, sopra il ritmo del mese', blocked: 'esaurito', unusable: 'non utilizzabile ora', unknown: 'sconosciuto' }
  }
}

/** "fino alle 15:30", or "fino al 2026-12-11 alle 15:30" for a time on another day. */
function untilIt(time) {
  const [date, clock] = time.includes(' ') ? time.split(' ') : [null, time]
  return date ? `fino al ${date} alle ${clock}` : `fino alle ${clock}`
}

/** "all'85%" but "al 90%": the Italian article before a percentage read aloud. */
export function percentArticle(value) {
  const text = String(value)
  return text.startsWith('8') || text === '1' || text === '11' ? "all'" : 'al '
}

const PROPER = { openai: 'OpenAI', xai: 'xAI', deepseek: 'DeepSeek' }
const proper = (word) => PROPER[word] ?? `${word.charAt(0).toUpperCase()}${word.slice(1)}`

/** A pool id as people say it: "credits:anthropic" -> "Anthropic API credits", "antigravity:gemini" -> "Antigravity Gemini". */
export function poolName(pool, locale = 'en') {
  const t = TEXT[locale] ?? TEXT.en
  if (typeof pool !== 'string' || !pool) return ''
  if (pool.startsWith('credits:')) return t.credits(proper(pool.slice('credits:'.length)))
  return pool.split(':').map(proper).join(' ')
}

/**
 * The language for the status bar when the panel has not said yet: the system's. The worker has no
 * way to read Orca's own language; the panel shares it whenever it opens.
 */
export function systemLocale(env = process.env) {
  const tag = env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || ''
  return String(tag).toLowerCase().startsWith('it') ? 'it' : 'en'
}

/**
 * Status bar text, tone and tooltip from the pool states; pure, for tests. Order: used-up pools,
 * pools paused by a usage limit, monthly credits past the warning share, then the usual counts.
 */
export function statusBarFor(input) {
  const bar = statusBarLines(input)
  const t = TEXT[input.locale] ?? TEXT.en
  return { ...bar, text: bar.text.slice(0, STATUS_MAX), tooltip: fitLines(bar.tooltip.split('\n'), t.more) }
}

/** The host refuses a status bar text or tooltip longer than this. */
const STATUS_MAX = 256

/** As many whole lines as fit in STATUS_MAX, then "+N more" for the rest. */
function fitLines(lines, more) {
  if (lines.join('\n').length <= STATUS_MAX) return lines.join('\n')
  const kept = [...lines]
  let out
  do {
    kept.pop()
    out = [...kept, more(lines.length - kept.length)].join('\n')
  } while (kept.length > 1 && out.length > STATUS_MAX)
  return out.slice(0, STATUS_MAX)
}

function statusBarLines({ pools, armsConfigured, warning, locale, alerts = [], now = Date.now() }) {
  const t = TEXT[locale] ?? TEXT.en
  const stateText = (pool) => {
    if (pool.pausedUntil) return t.pausedTooltip(formatUntil(pool.pausedUntil, now))
    if (pool.state === 'extra') return describeExtraUsage(pool.extraBalance, locale)
    return `${t.state[pool.state] ?? pool.state}${pool.pace === null ? '' : ` (${pool.pace > 0 ? '+' : ''}${Math.round(pool.pace)})`}`
  }
  // Credits are counted from local logs, so a used-up budget is an estimate.
  const guess = (pool) => (pool.state === 'blocked' && pool.pool.startsWith('credits:') ? ` (${t.estimate})` : '')
  const tooltip = [t.tooltipTitle, ...pools.map((pool) => `${poolName(pool.pool, locale)}: ${stateText(pool)}${guess(pool)}`)]
  for (const pool of pools) if (pool.reset) tooltip.push(`${poolName(pool.pool, locale)}: ${describeReset(pool.reset, locale, pool.pausedUntil ? pool.pool : null)}`)
  for (const alert of alerts) tooltip.push(t.creditsAt(poolName(alert.pool, locale), alert.used))
  if (warning) tooltip.push(warning)
  if (!armsConfigured) return { text: t.setup, tone: 'neutral', tooltip: tooltip.join('\n') }
  const blocked = pools.filter((pool) => pool.state === 'blocked')
  const unknown = pools.filter((pool) => pool.state === 'unknown')
  const ok = pools.filter((pool) => !['blocked', 'unknown', 'unusable'].includes(pool.state)).length
  if (blocked.length) {
    const plural = blocked.length > 1 || blocked[0].pool.startsWith('credits:')
    return { text: t.usedUp(blocked.map((pool) => `${poolName(pool.pool, locale)}${guess(pool)}`), plural), tone: 'warning', tooltip: tooltip.join('\n') }
  }
  const limited = pools.filter((pool) => pool.pausedUntil).sort((a, b) => a.pausedUntil - b.pausedUntil)
  if (limited.length) {
    // Each end time once, with the pools that end then; the tooltip lists every pool too.
    const groups = []
    for (const pool of limited) {
      const time = formatUntil(pool.pausedUntil, now)
      const group = groups.find((item) => item.time === time)
      if (group) group.names.push(poolName(pool.pool, locale))
      else groups.push({ time, names: [poolName(pool.pool, locale)] })
    }
    return { text: t.pausedUntil(groups), tone: 'warning', tooltip: tooltip.join('\n') }
  }
  if (alerts.length) {
    const top = [...alerts].sort((a, b) => b.used - a.used)[0]
    return { text: t.creditsAt(poolName(top.pool, locale), top.used), tone: 'warning', tooltip: tooltip.join('\n') }
  }
  if (!pools.length) return { text: t.noReading, tone: 'neutral', tooltip: tooltip.join('\n') }
  if (unknown.length) return { text: t.someUnknown(ok, unknown.length), tone: warning ? 'warning' : 'neutral', tooltip: tooltip.join('\n') }
  return { text: t.allOk(ok), tone: warning ? 'warning' : 'neutral', tooltip: tooltip.join('\n') }
}

let current = null

export default function activate(orca) {
  orca.commands.register('openPanel', async (_args, { signal }) => {
    // Orca's worker API can exchange messages with open panels. The CLI can reveal one.
    // The publisher prefix belongs to the installation source, not to the manifest.
    const run = promisify(execFile)
    const options = { signal, timeout: 5000, windowsHide: true }
    const { stdout } = await run(orcaCommand(), ['plugin', 'list', '--environment', 'local', '--json'], options)
    const keys = JSON.parse(stdout).result.plugins.map((p) => p.pluginKey).filter((key) => key.endsWith('.arkrouter'))
    if (keys.length !== 1) throw new Error('Open Arkrouter from the sidebar.')
    await run(orcaCommand(), ['plugin', 'open', keys[0], '--panel', STATUS_ID, '--environment', 'local'], options)
  })
  current = createWorker(orca)
}

export async function deactivate() {
  const worker = current
  current = null
  await worker?.stop()
}

/** Never throws: a config that cannot be used gives the defaults, so the hooks still register. */
function safeLoad(dir, home) {
  try {
    return loadConfig(dir, home)
  } catch (error) {
    return { ...normalizeConfig(undefined, home), errors: [`config.json could not be read (${error?.code ?? 'error'})`], path: path.join(dir, 'config.json'), exists: true, mtimeMs: 0, failed: true }
  }
}

/** A path shown in the panel: the home folder as "~". */
function shown(file, home) {
  return typeof file === 'string' && home && file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file
}

export function createWorker(orca, env = process.env, deps = {}) {
  const dir = dataDir(env)
  const home = os.homedir()
  const store = (deps.createStore ?? createStore)(dir)
  const lookup = deps.lookupBots ?? lookupBots
  let callerBots = new Map()
  let modelAvailability = {}
  let loaded = safeLoad(dir, home)
  let events = []
  let quota = { at: 0, readings: [], errors: [] }
  let snap = null
  let locale = systemLocale(env)
  let lastWarning = null
  let lastFault = 0
  let rebuildTimer = null
  let historySummary = null
  let historyFile = null
  let evidence = {}
  let evidenceFlight = null
  let stopped = false
  const timers = []
  const terminals = new Map()
  // One key per real process, shared by the hook, the status event and the prompt.
  // `t:` terminal, `s:` session, `p:` agent plus workspace until a terminal or session is known.
  const started = new Set()
  // Keys reserved before a lookup finishes. A reread must not drop them.
  const inflight = new Set()
  // Launch identity keys from the whole log, not only the scoring window.
  let knownStarts = new Set()
  const runsByKey = new Map()
  const pending = []
  let ownerCache = { at: 0, rows: null, truncated: false }
  let ownerFlight = null
  // Status events that arrive before the log index is ready. Applied once, in order.
  let indexReady = false
  const statusQueue = []
  // Events appended in memory whose write to the log has not finished yet.
  const unsaved = new Map()
  // Size and time of the log file at the last full read, to notice lines other processes add.
  let seen = null

  const log = (message) => {
    try {
      orca.log(message)
    } catch {
      /* Logging must never break a hook. */
    }
  }
  // Logs a fixed place name and an error code only, never a message that could carry data.
  const fault = (where, error) => {
    if (Date.now() - lastFault > 30_000) {
      lastFault = Date.now()
      const code = typeof error?.code === 'string' && /^[A-Za-z_]{1,32}$/.test(error.code) ? error.code : error?.name ?? 'Error'
      log(`Arkrouter: ${where} failed (${code}); the action went on unchanged.`)
    }
  }
  const config = () => loaded.config
  /** The config with the versions Orca offers now: what a snapshot scores and routes. */
  const active = () => upgradeConfig(config(), modelAvailability)
  async function refreshModels() {
    const cfg = config()
    const available = await (deps.lookupModels ?? lookupModels)(cfg)
    if (config() !== cfg) return
    modelAvailability = !cfg.automatic && available.installed === null && !modelAvailability.automatic
      ? { ...available, installed: modelAvailability.installed ?? null }
      : available
  }

  function rebuild() {
    try {
      snap = snapshot({ config: config(), events, quota, now: Date.now(), evidence, modelAvailability })
    } catch (error) {
      fault('scoring', error)
    }
    void updateStatusBar()
  }
  function scheduleRebuild() {
    if (rebuildTimer) return
    rebuildTimer = setTimeout(() => {
      rebuildTimer = null
      rebuild()
    }, 500)
    rebuildTimer.unref?.()
  }

  /** Appends in the background; the hook never waits for the disk. */
  function noteStoredLaunch(event) {
    if (event?.type !== 'launch' && event?.type !== 'alias') return
    if (isId(event.terminal)) {
      started.add(`t:${event.terminal}`)
      knownStarts.add(`t:${event.terminal}`)
    }
    if (isId(event.session)) {
      started.add(`s:${event.session}`)
      knownStarts.add(`s:${event.session}`)
    }
  }

  function scanStarts() {
    started.clear()
    for (const key of knownStarts) started.add(key)
    for (const event of events) noteStoredLaunch(event)
    for (const key of inflight) started.add(key)
  }

  /** Rebuilds process keys from the whole log. Keys reserved before a lookup finishes stay. */
  function indexLog(all) {
    const reserved = new Map()
    for (const key of inflight) {
      const entry = runsByKey.get(key)
      if (entry) reserved.set(key, entry)
    }
    runsByKey.clear()
    knownStarts = new Set()
    const byRun = new Map()
    const addKey = (key, entry) => {
      if (!key || !entry?.run) return
      knownStarts.add(key)
      if (reserved.has(key)) return
      runsByKey.set(key, entry)
    }
    for (const event of [...all, ...unsaved.keys()]) {
      if (!event || !isId(event.run)) continue
      if (event.type === 'launch') {
        if (isId(event.terminal)) knownStarts.add(`t:${event.terminal}`)
        if (isId(event.session)) knownStarts.add(`s:${event.session}`)
        if (event.follow === true) continue
        let entry = byRun.get(event.run)
        if (!entry) {
          entry = {
            run: event.run,
            agent: isId(event.agent) ? event.agent : null,
            arm: event.arm ?? null,
            tagged: false,
            dispatch: event.dispatch ?? null,
            t: event.t,
            written: true,
            workspaceId: ''
          }
          byRun.set(event.run, entry)
        }
        if (isId(event.terminal)) addKey(`t:${event.terminal}`, entry)
        if (isId(event.session)) addKey(`s:${event.session}`, entry)
      } else if (event.type === 'alias') {
        const entry = byRun.get(event.run)
        if (!entry) continue
        if (isId(event.terminal)) addKey(`t:${event.terminal}`, entry)
        if (isId(event.session)) addKey(`s:${event.session}`, entry)
      }
    }
    for (const [key, entry] of reserved) {
      runsByKey.set(key, entry)
      knownStarts.add(key)
    }
  }

  function processKey(agent, workspaceId) {
    if (!isId(agent) || typeof workspaceId !== 'string' || workspaceId.length < 1 || workspaceId.length > 200) return null
    if (/[\n\r]/.test(workspaceId)) return null
    return `p:${agent}:${workspaceId}`
  }

  function bindKeys(keys, entry) {
    for (const key of keys) {
      if (!key) continue
      started.add(key)
      inflight.add(key)
      runsByKey.set(key, entry)
    }
  }

  function dropKey(key) {
    if (!key) return
    inflight.delete(key)
    started.delete(key)
    runsByKey.delete(key)
  }

  function append(event) {
    if (stopped) return
    const clean = cleanEvent(event)
    if (!clean) return
    noteStoredLaunch(clean)
    events.push(clean)
    const write = store.append(clean)
      .catch((error) => fault('writing the log', error))
      .finally(() => unsaved.delete(clean))
    unsaved.set(clean, write)
    scheduleRebuild()
    if (['launch', 'alias', 'tag'].includes(clean.type)) reconcileLinks()
  }

  const fileKey = async () => {
    const info = await stat(store.file).catch(() => null)
    return info ? `${info.size}:${info.mtimeMs}` : 'none'
  }

  let readingEvents = null
  function readEvents() {
    if (!readingEvents) readingEvents = loadEvents().finally(() => { readingEvents = null })
    return readingEvents
  }

  async function loadEvents() {
    const source = events
    const start = source.length
    const pendingWrites = [...unsaved.keys()]

    // Test-only: hold the read so a status during startup cannot race the log.
    const delay = Number(env.ARKROUTER_READ_DELAY_MS)
    if (Number.isFinite(delay) && delay > 0 && delay <= 2000) await new Promise((resolve) => setTimeout(resolve, delay))
    const key = await fileKey()
    const since = Date.now() - logDays(config()) * DAY
    const all = await store.read(0)
    const disk = all.filter((event) => keepEvent(event, since))
    // A write can finish after the disk read started and before it returned.
    const read = new Set(disk.map((event) => JSON.stringify(event)))
    const additions = new Set([...pendingWrites, ...source.slice(start)])
    events = [...disk, ...[...additions].filter((event) => !read.has(JSON.stringify(event)))]
    indexLog(all)
    scanStarts()
    seen = key
    indexReady = true
    while (statusQueue.length) await onStatus(statusQueue.shift())
    reconcileLinks()
    if (events.some((event) => event.type === 'route' && !event.bot && event.chat)) {
      // Only presentation uses this map. A lookup never holds a log refresh or its status queue.
      void lookup().then((bots) => { callerBots = bots }).catch((error) => fault('attributing route callers', error))
    }
  }

  /** One shared read of `orca worktree ps`. A failure is cached, and a truncated list is unknown. */
  function refreshOwners() {
    if (ownerFlight) return ownerFlight
    const now = Date.now()
    ownerFlight = (async () => {
      try {
        let text
        const ps = env.ARKROUTER_WORKTREE_PS
        if (typeof ps === 'string' && ps !== 'off') text = await readFile(ps, 'utf8')
        else {
          const { stdout } = await promisify(execFile)(orcaCommand(env), ['worktree', 'ps', '--json', '--limit', '200'], {
            timeout: 4000,
            windowsHide: true,
            maxBuffer: 8 * 1024 * 1024
          })
          text = stdout
        }
        const parsed = JSON.parse(text)
        const result = parsed && typeof parsed === 'object' && parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed
        ownerCache = {
          at: now,
          rows: Array.isArray(result?.worktrees) ? result.worktrees : [],
          truncated: result?.truncated === true
        }
      } catch {
        ownerCache = { at: now, rows: [], truncated: false }
      } finally {
        ownerFlight = null
      }
    })()
    return ownerFlight
  }

  /** Bot that owns this workspace, from `orca worktree ps --json`. Unknown when the match is not exact. */
  async function workspaceOwner(workspaceId) {
    if (typeof workspaceId !== 'string' || !workspaceId || workspaceId.length > 300 || /[\n\r]/.test(workspaceId)) return undefined
    if (env.ARKROUTER_WORKTREE_PS === 'off') return undefined
    if (ownerCache.rows == null || Date.now() - ownerCache.at > 30_000) await refreshOwners()
    if (ownerCache.truncated) return undefined
    return ownerFromWorktrees(ownerCache.rows, workspaceId, { truncated: ownerCache.truncated }) ?? undefined
  }

  /**
   * Re-reads the log when another process (the command line, a second Orca) has written to it
   * since the last read, so a pause or its end recorded there counts for the very next route.
   */
  async function syncEvents() {
    try {
      if ((await fileKey()) === seen) return
      await readEvents()
      rebuild()
    } catch (error) {
      fault('reading the log', error)
    }
  }

  async function refreshEvidence() {
    if (evidenceFlight) return evidenceFlight
    const settings = config()
    evidenceFlight = readJobEvidence(settings, Date.now() - logDays(settings) * DAY, { home, ciCacheFile: path.join(dir, CI_CACHE_FILE) })
      .then((next) => {
        if (settings === config()) evidence = next
      }).finally(() => { evidenceFlight = null })
    return evidenceFlight
  }

  async function importIfNeeded(force = false) {
    const file = config().history.path
    if (!force && file === historyFile) return
    historyFile = file
    // Keep the setup panel's import summary. Scoring reads the raw reports and scorecards.
    if (file) historySummary = await importHistory({ config: active(), store })
    await refreshEvidence()
    await readEvents()
  }

  /** Refresh results even on installations without an external history file. */
  async function importNew() {
    await refreshEvidence()
    await readEvents()
    rebuild()
  }

  let linking = null
  let linkAgain = false
  function reconcileLinks() {
    if (stopped) return
    if (linking) {
      linkAgain = true
      return
    }
    linking = (async () => {
      do {
        linkAgain = false
        const cfg = config()
        const since = Date.now() - 2 * cfg.quota.linkMinutes * MINUTE
        const disk = await store.read(since - cfg.quota.linkMinutes * MINUTE)
        const hasLaunch = [...disk, ...events].some((event) => event.type === 'launch' && event.t >= since)
        if (!hasLaunch || stopped) continue
        const parents = await readDispatchParents(cfg, since - cfg.quota.linkMinutes * MINUTE, { home })
        for (const link of launchLinks([...disk, ...events], parents, active(), since)) {
          append(link)
          if (link.same === false) log('Arkrouter: a worker started on another arm than its route proposed; the reserved quota moved to it.')
        }
      } while (linkAgain && !stopped)
    })().catch((error) => fault('linking a run to its route', error)).finally(() => { linking = null })
  }

  // One reading at a time; a caller during a reading waits for that one. New readings are used
  // before the cache file is written.
  let polling = null
  function pollQuota() {
    if (polling) return polling
    polling = (async () => {
      try {
        const next = await readQuota(config(), { home })
        quota = { ...next, readings: carryForward(quota.readings, next.readings, next.at, next.gone), history: quota.history, paid: next.paid === null ? quota.paid ?? null : next.paid }
        // The history first: the learned costs in the panel and the status bar come from it.
        await recordUsage(dir, next.readings).catch((error) => fault('writing the quota history', error))
        quota.history = await loadUsageHistory(dir, config(), { home })
        rebuild()
        await saveQuotaCache(path.join(dir, QUOTA_CACHE_FILE), quota).catch(() => {})
      } catch (error) {
        fault('reading quota', error)
        rebuild()
      } finally {
        polling = null
      }
    })()
    return polling
  }

  async function reloadConfig() {
    try {
      const info = await stat(loaded.path).catch(() => null)
      const mtime = info?.mtimeMs ?? 0
      if (mtime === loaded.mtimeMs) return
      const next = safeLoad(dir, home)
      for (const error of next.errors) log(`Arkrouter config: ${error}`)
      if (next.failed && loaded.exists && !loaded.failed) {
        // Keep the last good config; remember the mtime so the broken file is not re-read each time.
        loaded = { ...loaded, errors: next.errors, mtimeMs: next.mtimeMs }
        return
      }
      const credits = JSON.stringify(config().credits)
      loaded = next
      await refreshModels()
      await importIfNeeded(true)
      rebuild()
      // Budgets added since the last read have no paid messages yet. A poll already running
      // started with the old budgets, so wait for it and then read again.
      if (JSON.stringify(config().credits) !== credits) {
        await polling
        if (!quota.paid) await pollQuota()
      }
    } catch (error) {
      fault('reloading config', error)
    }
  }

  async function updateStatusBar() {
    if (stopped) return
    try {
      const pools = snap?.states ?? []
      const warning = lastWarning && Date.now() - lastWarning.t < WARNING_SHOWN_MS ? lastWarning.text[locale] ?? lastWarning.text.en : null
      const alerts = snap ? creditAlerts(snap.states, config().quota.creditWarnAt) : []
      const bar = statusBarFor({ pools, armsConfigured: active().arms.length > 0, warning, locale, alerts, now: Date.now() })
      await orca.host.call('statusBar.update', { id: STATUS_ID, text: bar.text, tone: bar.tone, tooltip: bar.tooltip, icon: 'gauge' })
    } catch {
      /* Status bar is desktop only; nothing to do elsewhere. */
    }
  }

  function remember(terminal, entry) {
    if (!terminal) {
      pending.push(entry)
      while (pending.length > 64) pending.shift()
      return
    }
    terminals.delete(terminal)
    terminals.set(terminal, entry)
    while (terminals.size > MAX_TERMINALS) terminals.delete(terminals.keys().next().value)
  }

  /**
   * The launch without a terminal id that this prompt belongs to. Only an unambiguous match
   * counts: with two waiting launches of the same agent, neither is guessed, and both drop out.
   */
  function takePending(agent) {
    const now = Date.now()
    for (let i = pending.length - 1; i >= 0; i--) if (now - pending[i].t > PENDING_LAUNCH_MS) pending.splice(i, 1)
    if (!agent) return null
    const matches = pending.filter((entry) => entry.agent === agent)
    if (matches.length !== 1) {
      if (matches.length > 1) for (const entry of matches) pending.splice(pending.indexOf(entry), 1)
      return null
    }
    pending.splice(pending.indexOf(matches[0]), 1)
    return matches[0]
  }

  // ------------------------------------------------------------------ hooks

  /** Pure decision for the launch hook, from memory only. */
  function decideLaunch(event) {
    const cfg = config()
    const flags = cfg.agentFlags[event.agent]
    const command = typeof event.command === 'string' ? event.command : ''
    if (command.length > MAX_COMMAND) return { command, changes: [], model: null, effort: null, arm: null, pool: null, warnings: ['command_too_long'], blocked: false }
    let model = null
    let effort = null
    let nextCommand = command
    let changes = []
    if (flags) {
      const read = readLaunch(command, flags)
      model = read.model
      effort = read.effort
      const configuredPin = cfg.launch.pins ? pinFor(event.agent, cfg.rules) : null
      // The launch hook has no task role yet. Preserve an eligible Astra route or an explicit Sol.
      const pin = event.agent === 'codex' && configuredPin === SOL && model === ASTRA && modelAvailability.codex === true
        ? ASTRA : configuredPin
      const wanted = cfg.launch.fill && snap ? bestArmFor(snap, event.agent, pin ?? model) : null
      const result = rewriteLaunch(command, flags, {
        pinModel: pin,
        fillModel: cfg.launch.fill ? wanted?.model : null,
        fillEffort: cfg.launch.fill && wanted && (!model || wanted.model === (pin ?? model)) ? wanted.effort : null,
        read
      })
      nextCommand = result.command
      changes = result.changes
      model = result.model
      effort = result.effort
    }
    // Only a known effort word is kept; anything else read from the command is dropped.
    effort = normalizeEffort(effort)
    const arm = model && effort ? armId({ agent: event.agent, model, effort }) : null
    const catalogArm = knownArms(snap?.config ?? cfg).find((item) => item.id === arm)
    const pool = catalogArm?.pool ?? (model ? poolOf({ agent: event.agent, model }) : poolOf({ agent: event.agent, model: '' }))
    const poolState = snap?.poolByName.get(pool)
    const warnings = []
    if (poolState?.state === 'blocked') warnings.push('pool_used_up')
    if (flags && !effort) warnings.push('effort_missing')
    if (flags && !model) warnings.push('model_missing')
    return { command: nextCommand, changes, model, effort, arm, catalogArm: catalogArm?.id ?? null, pool, warnings, blocked: poolState?.state === 'blocked' }
  }

  orca.hooks.on('agent.launch.before', (event, next) => {
    const startedAt = Date.now()
    try {
      if (!event || typeof event.agent !== 'string' || !isId(event.agent) || isBenchmarkWorkspace(event.workspaceId)) return
      const decision = decideLaunch(event)
      const slow = Date.now() - startedAt > HOOK_BUDGET_MS
      const terminal = isId(event.terminalId) ? event.terminalId : undefined
      const workspaceId = typeof event.workspaceId === 'string' ? event.workspaceId : ''
      // A status event may already have recorded this terminal. Still apply the flag rewrite.
      // Agent plus workspace is not a process id: two hooks with neither terminal nor session stay apart.
      if (terminal && (terminals.has(terminal) || started.has(`t:${terminal}`))) {
        if (slow) {
          log('Arkrouter: launch decision was slow; the launch went on unchanged.')
          return
        }
        const entry = terminals.get(terminal) || runsByKey.get(`t:${terminal}`) || null
        const env = { ...(event.env ?? {}), ...(entry?.run ? { ARKROUTER_RUN_ID: entry.run } : {}) }
        return next({ ...event, command: decision.command, env })
      }
      const run = newId('run')
      const caller = readCaller(event.caller, event.env ?? {})
      const same = pending.filter((item) => item.agent === event.agent && item.workspaceId === workspaceId && Date.now() - item.t <= PENDING_LAUNCH_MS)
      const pair = !terminal && same.length > 0 ? 'unknown' : undefined
      const entry = { run, agent: event.agent, arm: slow ? null : decision.arm, tagged: false, dispatch: caller.dispatch ?? null, t: startedAt, workspaceId }
      bindKeys([terminal ? `t:${terminal}` : null], entry)
      remember(terminal, entry)
      append({
        type: 'launch',
        t: startedAt,
        run,
        agent: event.agent,
        model: slow ? undefined : decision.model,
        effort: slow ? undefined : decision.effort,
        arm: slow ? undefined : decision.arm,
        terminal,
        changes: slow ? [] : decision.changes,
        warnings: slow ? ['decision_slow'] : decision.warnings,
        via: 'hook',
        pair,
        ...caller
      })
      if (slow) {
        log('Arkrouter: launch decision was slow; the launch went on unchanged.')
        return
      }
      if (decision.changes.length || decision.warnings.length) {
        // Codes and a catalog arm id only: never a value read from the command.
        log(`Arkrouter launch ${event.agent}: ${[...decision.changes, ...decision.warnings].join(', ')}${decision.catalogArm ? ` (${decision.catalogArm})` : ''}`)
      }
      if (decision.blocked) {
        lastWarning = { t: startedAt, text: { en: TEXT.en.launchWarning(poolName(decision.pool, 'en'), decision.pool.startsWith('credits:')), it: TEXT.it.launchWarning(poolName(decision.pool, 'it'), decision.pool.startsWith('credits:')) } }
        void updateStatusBar()
      }
      const env = { ...(event.env ?? {}), ARKROUTER_RUN_ID: run }
      return next({ ...event, command: decision.command, env })
    } catch (error) {
      fault('the launch hook', error)
      return
    }
  })

  orca.hooks.on('agent.prompt.before', (event) => {
    try {
      if (!event || (event.inputKind !== 'orchestration' && event.inputKind !== 'launch')) return
      if (isBenchmarkWorkspace(event.workspaceId) || event.prompt?.includes(BENCHMARK_PROMPT_MARKER)) return
      const labels = readPromptLabels(event.prompt)
      let entry = event.terminalId ? terminals.get(event.terminalId) : null
      if (!entry) {
        entry = takePending(event.agent)
        if (entry && event.terminalId) {
          const terminal = isId(event.terminalId) ? event.terminalId : undefined
          if (terminal) {
            remember(terminal, entry)
            bindKeys([`t:${terminal}`], entry)
            dropKey(processKey(entry.agent, entry.workspaceId))
          }
        }
      }
      if (!entry) {
        // A terminal we never saw launch (Orca restarted, or a restored session): one process launch.
        entry = { run: newId('run'), agent: event.agent, arm: null, tagged: false, dispatch: null, t: Date.now(), written: true }
        const terminal = isId(event.terminalId) ? event.terminalId : undefined
        bindKeys([terminal ? `t:${terminal}` : null, processKey(event.agent, typeof event.workspaceId === 'string' ? event.workspaceId : '')], entry)
        append({ type: 'launch', t: entry.t, run: entry.run, agent: event.agent ?? undefined, terminal, via: 'prompt', dispatch: labels.dispatch })
        if (terminal) remember(terminal, entry)
      } else if (entry.tagged) {
        if (!labels.dispatch || labels.dispatch === entry.dispatch) return
        // A new dispatch on the same agent is a new scored run, not a new process in the panel.
        const next = { run: newId('run'), agent: entry.agent, arm: entry.arm, tagged: false, dispatch: null, t: Date.now(), written: true, workspaceId: entry.workspaceId }
        const terminal = isId(event.terminalId) ? event.terminalId : undefined
        append({ type: 'launch', t: next.t, run: next.run, agent: entry.agent, arm: entry.arm, terminal, via: 'prompt', dispatch: labels.dispatch, follow: true })
        entry = next
        if (terminal) remember(terminal, entry)
      }
      if (event.agent && !entry.agent) entry.agent = event.agent
      entry.tagged = true
      entry.taggedAt = Date.now()
      entry.dispatch = labels.dispatch
      append({
        type: 'tag',
        run: entry.run,
        route: routeIdIn(event.prompt),
        terminal: event.terminalId,
        role: labels.role,
        level: labels.level,
        effort: labels.effort,
        dispatch: labels.dispatch,
        task: labels.task,
        labelSource: labels.labelSource,
        inputKind: event.inputKind
      })
    } catch (error) {
      fault('the prompt hook', error)
    }
  })

  function startSeen(terminal, session) {
    if (terminal && (terminals.has(terminal) || started.has(`t:${terminal}`))) return true
    return Boolean(session && started.has(`s:${session}`))
  }

  /** Writes a terminal or session learned after the launch line, so a restart still sees one process. */
  function noteAlias(terminal, session) {
    const entry = (terminal && (terminals.get(terminal) || runsByKey.get(`t:${terminal}`))) || (session && runsByKey.get(`s:${session}`)) || null
    if (!entry?.run) return
    const addTerminal = Boolean(terminal && !started.has(`t:${terminal}`))
    const addSession = Boolean(session && !started.has(`s:${session}`))
    if (!addTerminal && !addSession) return
    bindKeys([addTerminal ? `t:${terminal}` : null, addSession ? `s:${session}` : null], entry)
    if (addTerminal) remember(terminal, entry)
    append({ type: 'alias', t: Date.now(), run: entry.run, terminal: addTerminal ? terminal : undefined, session: addSession ? session : undefined })
    if (addTerminal) inflight.delete(`t:${terminal}`)
    if (addSession) inflight.delete(`s:${session}`)
  }

  function unpaired(agent, workspaceId) {
    if (!isId(agent)) return []
    const now = Date.now()
    return pending.filter((item) => item.agent === agent && item.workspaceId === workspaceId && now - item.t <= PENDING_LAUNCH_MS)
  }

  /**
   * One launch for an agent Orca started without agent.launch.before.
   * That hook runs only while a terminal PTY is created. Structured workers
   * (structworker_ handles) and native chats never enter it. Orca does send
   * agent.status.changed for a terminal pane; the first working, waiting or
   * blocked state is the start. The plugin's own environment is not the caller.
   */
  function releasePlaceholder(entry, keys, terminal) {
    if (terminal && terminals.get(terminal) === entry) terminals.delete(terminal)
    for (const key of keys) if (runsByKey.get(key) === entry) dropKey(key)
  }

  async function noteStart(payload) {
    if (!payload || typeof payload !== 'object' || isBenchmarkWorkspace(payload.workspaceId)) return
    if (payload.state !== 'working' && payload.state !== 'blocked' && payload.state !== 'waiting') return
    const terminal = isId(payload.terminalId) ? payload.terminalId : undefined
    const session = isId(payload.sessionId) ? payload.sessionId : undefined
    // A pane key alone is not a process. Ignore it.
    if (!terminal && !session) return
    if (startSeen(terminal, session)) {
      noteAlias(terminal, session)
      return
    }
    const keys = [terminal ? `t:${terminal}` : null, session ? `s:${session}` : null]
    const t = Number.isFinite(payload.mainAgent?.stateStartedAt) ? payload.mainAgent.stateStartedAt : Date.now()
    const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId : ''
    const entry = { run: newId('run'), agent: isId(payload.agent) ? payload.agent : null, arm: null, tagged: false, dispatch: null, t, written: false, workspaceId }
    // Reserve before any await, so a prompt or a reread sees this process.
    bindKeys(keys, entry)
    if (terminal) remember(terminal, entry)
    let agent = entry.agent
    if (!agent && orca.host?.call) {
      try {
        const listed = await orca.host.call('agents.list', payload.workspaceId ? { workspaceId: payload.workspaceId } : {})
        const agents = Array.isArray(listed?.agents) ? listed.agents : Array.isArray(listed) ? listed : []
        const match = agents.find((item) => (terminal && item?.terminalId === terminal) || (session && item?.sessionId === session))
        if (isId(match?.agent)) agent = match.agent
      } catch {
        /* No listed agent: this status is not a start. */
      }
    }
    if (!agent && entry.tagged && isId(entry.agent)) agent = entry.agent
    const waiting = unpaired(agent, workspaceId)
    // One hook with no terminal can take this status. Two cannot: pairing stays unknown.
    if (waiting.length === 1 && !entry.tagged) {
      const adopted = waiting[0]
      const at = pending.indexOf(adopted)
      if (at >= 0) pending.splice(at, 1)
      releasePlaceholder(entry, keys, terminal)
      if (terminal) remember(terminal, adopted)
      bindKeys(keys, adopted)
      append({ type: 'alias', t: Date.now(), run: adopted.run, terminal, session })
      for (const key of keys) inflight.delete(key)
      return
    }
    // No resolved agent: not a start. A prompt that already tagged this entry still counts.
    if (!agent && !entry.tagged) {
      releasePlaceholder(entry, keys, terminal)
      return
    }
    entry.agent = agent ?? entry.agent
    if (entry.written) {
      for (const key of keys) inflight.delete(key)
      return
    }
    let owner
    try {
      owner = await workspaceOwner(workspaceId)
    } catch {
      owner = undefined
    }
    if (entry.written) {
      for (const key of keys) inflight.delete(key)
      return
    }
    entry.written = true
    // Session id → options.model / options.effort, only when every record agrees. A miss stays blank.
    // model and effort are for the panel. `arm` is what rewards score, so this fill
    // must not set it: a tagged run with no link would become an observation.
    let model
    let effort
    try {
      const known = session ? sessionArmIndex().get(session) : undefined
      if (known && isId(known.model)) {
        model = known.model
        if (EFFORTS.includes(known.effort)) effort = known.effort
      }
    } catch {
      /* No session record: the row still shows, with model unknown. */
    }
    append({
      type: 'launch',
      t,
      run: entry.run,
      agent: entry.agent ?? undefined,
      model,
      effort,
      terminal,
      session,
      via: 'status',
      owner,
      pair: waiting.length > 1 ? 'unknown' : undefined
    })
    for (const key of keys) inflight.delete(key)
  }

  function queueStatus(payload) {
    if (!indexReady) {
      statusQueue.push(payload)
      return
    }
    void onStatus(payload)
  }

  async function onStatus(payload) {
    try {
      await noteStart(payload)
      const outcome = payload?.mainAgent?.outcome
      if (!payload?.terminalId || payload.state !== 'done' || !outcome) return
      const entry = terminals.get(payload.terminalId)
      if (!entry?.tagged || entry.lastOutcome === outcome) return
      // A "done" that began before this run's prompt belongs to the terminal's previous run.
      const startedAt = payload.mainAgent?.stateStartedAt
      if (Number.isFinite(startedAt) && Number.isFinite(entry.taggedAt) && startedAt < entry.taggedAt) return
      entry.lastOutcome = outcome
      append({ type: 'outcome', run: entry.run, terminal: payload.terminalId, session: payload.sessionId ?? undefined, outcome })
    } catch (error) {
      fault('the status event', error)
    }
  }

  // ------------------------------------------------------------------ tools

  const current = () => snap ?? snapshot({ config: config(), events, quota, now: Date.now(), evidence, modelAvailability })
  // Tools see quota, reservations and expiry as of the call, not as of the last rebuild.
  const fresh = () => snapshot({ config: config(), events, quota, now: Date.now(), evidence, modelAvailability })

  function view(input) {
    const base = current()
    const snapNow = { ...base, events: applyBotAttribution(base.events, callerBots) }
    const role = typeof input?.role === 'string' ? input.role : 'writer'
    const level = typeof input?.level === 'string' ? input.level : 'M'
    const asked = typeof input?.bot === 'string' ? input.bot : null
    const bot = asked && asked !== 'all' && isLabel(asked) ? asked : null
    return {
      ...status(snapNow, { role, level, bot, sessionArms: sessionArmIndex(), locale }),
      meta: {
        dataDir: shown(dir, home),
        configPath: shown(loaded.path, home),
        configExists: loaded.exists,
        configErrors: loaded.errors.slice(0, 10),
        armCount: active().arms.length,
        quotaAt: quota.at || null,
        quotaErrors: quota.errors.slice(0, 5),
        history: historySummary ? { imported: historySummary.imported, total: historySummary.total, reason: historySummary.reason } : null,
        warning: lastWarning && Date.now() - lastWarning.t < WARNING_SHOWN_MS ? lastWarning.text : null
      }
    }
  }

  orca.panels.handle('arkrouter.view', (input) => view(input))
  orca.panels.handle('arkrouter.refresh', async (input) => {
    await syncEvents()
    await refreshEvidence()
    rebuild()
    await pollQuota()
    return view(input)
  })
  orca.panels.handle('arkrouter.locale', async (input) => {
    const next = input?.locale === 'it' ? 'it' : 'en'
    if (next !== locale) {
      locale = next
      await orca.storage.set('locale', next).catch(() => {})
      void updateStatusBar()
    }
    return { locale }
  })

  const text = (value) => (typeof value === 'string' ? value : undefined)
  const int = (value) => (Number.isInteger(value) ? value : undefined)
  const tools = {
    async route(args) {
      // Only the fields the tool schema declares are read.
      const input = {
        role: text(args.role),
        level: text(args.level),
        after: text(args.after),
        writer: text(args.writer),
        reviewer: text(args.reviewer),
        automation: text(args.automation),
        retryOf: text(args.retryOf),
        reworkOf: text(args.reworkOf),
        security: args.security === true,
        author: text(args.author),
        dryRun: args.dryRun === true
      }
      // Caller comes from the tool argument or the MCP headers, never from this plugin's environment.
      const caller = readCaller(args.caller, {})
      const attributed = !input.dryRun && !caller.bot && caller.chat ? await attributeCaller(caller, lookup, 100) : caller
      await Promise.all([syncEvents(), refreshModels()])
      const now = Date.now()
      const result = routeWithShadow(fresh(), input, Math.random)
      const id = newId('route')
      // Appended to memory before the answer, so the next call already sees this reservation.
      const event = routeEvent(result, input, now, id, attributed)
      if (event) append(event)
      const retried = retryEvent(result, input, now, 'mcp')
      if (retried) append(retried)
      const routed = { ...result, route: event ? id : null }
      return { text: formatRoute(routed), data: routed }
    },
    async record(args, meta = {}) {
      const input = {
        target: text(args.target),
        kind: text(args.kind),
        found: int(args.found),
        falseAlarms: int(args.falseAlarms),
        missed: int(args.missed),
        rounds: int(args.rounds),
        count: int(args.count),
        reviewer: text(args.reviewer),
        by: text(args.by),
        until: text(args.until) ?? (Number.isFinite(args.until) ? args.until : undefined),
        message: text(args.message)
      }
      // Any local process reaches this port and a header proves nothing, so a score record is
      // refused here; a usage limit is accepted, capped (see authority.mjs).
      const { author, capLimit } = checkAuthority({ kind: input.kind, via: 'mcp' })
      // A route made from the command line may not be in memory yet; a limit may name it.
      await syncEvents()
      const now = Date.now()
      const event = recordEvent(input, 'mcp', now, fresh().index, { config: active(), events, author })
      if (event.kind === 'limit' && capLimit && event.until > now + LIMIT_CAP_MS) event.until = now + LIMIT_CAP_MS
      append(event)
      if (event.kind === 'limit') {
        // A capped record cannot end or shorten a pause: answer with what is in force.
        const until = activePauses(events, now).get(event.pool)?.until ?? event.until
        const answer = until !== event.until
          ? `${event.pool} stays paused until ${new Date(until).toISOString()}: only the owner or the work's coordinator may end or shorten a pause`
          : event.until > now ? `paused ${event.pool} until ${new Date(event.until).toISOString()}` : `pause of ${event.pool} ended`
        return { text: answer, data: { ok: true, pool: event.pool, until } }
      }
      return { text: `recorded ${event.kind} for ${event.target}`, data: { ok: true } }
    },
    async status(args) {
      await syncEvents()
      const value = status(fresh(), { role: text(args.role), level: text(args.level) })
      return { text: formatStatus(value), data: value }
    }
  }
  const mcp = env.ARKROUTER_MCP === 'off' ? null : startMcpServer(tools, log)

  // ------------------------------------------------------------------ start

  // Before the first await, so a status during the log read is queued instead of dropped.
  orca.events.on('agent.status.changed', queueStatus)

  const ready = (async () => {
    try {
      const stored = await orca.storage.get('locale').catch(() => null)
      if (stored === 'it' || stored === 'en') locale = stored
      for (const error of loaded.errors) log(`Arkrouter config: ${error}`)
      await readEvents()
      // A worker still running when Arkrouter reloads is scored when it finishes.
      for (const [terminal, run] of openRunsByTerminal(events, Date.now(), RESTORE_RUNS_MS)) {
        if (!terminals.has(terminal)) terminals.set(terminal, run)
      }
      // The last saved readings, so a window a source has dropped is still remembered after a restart.
      const cached = await loadQuotaCache(path.join(dir, QUOTA_CACHE_FILE), 8 * DAY)
      if (cached) quota = cached
      await refreshModels()
      await importIfNeeded(true)
      rebuild()
      await pollQuota()
    } catch (error) {
      fault('starting', error)
    }
  })()
  const every = (ms, task) => {
    const timer = setInterval(() => void task().catch((error) => fault('a background task', error)), ms)
    timer.unref?.()
    timers.push(timer)
  }
  every(config().quota.pollMinutes * MINUTE, pollQuota)
  every(30_000, reloadConfig)
  every(MINUTE, async () => {
    await refreshModels()
    rebuild()
  })
  every(HISTORY_POLL_MS, importNew)
  every(60_000, async () => {
    await readEvents()
    rebuild()
  })

  return {
    ready,
    view,
    tools,
    reloadConfig,
    async stop() {
      stopped = true
      for (const timer of timers) clearInterval(timer)
      if (rebuildTimer) clearTimeout(rebuildTimer)
      await mcp?.close()
      await Promise.all([ready, polling, linking, ...unsaved.values()])
    }
  }
}
