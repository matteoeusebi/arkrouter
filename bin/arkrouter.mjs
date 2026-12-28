#!/usr/bin/env node
// Arkrouter command line: route, record, status, import, where. Same core and data as the plugin.
import { orcaCommand } from '../src/core/paths.mjs'
import { setupText } from '../src/core/discovery.mjs'
import os from 'node:os'
import path from 'node:path'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArmId } from '../src/core/arms.mjs'
import { dataDir, loadConfig, logDays, QUOTA_CACHE_FILE } from '../src/core/config.mjs'
import { lookupModels } from '../src/core/model-availability.mjs'
import { upgradeConfig } from '../src/core/model-versions.mjs'
import { readDispatchParents } from '../src/core/dispatch-parents.mjs'
import { launchLinks, startOf } from '../src/core/link.mjs'
import { readJobEvidence } from '../src/core/jobs.mjs'
import { AuthorityError, LIMIT_CAP_MS, callerIdentity, checkAuthority, coordinatorsOf } from '../src/core/authority.mjs'
import { CI_CACHE_FILE } from '../src/core/ci-cache.mjs'
import { importHistory } from '../src/core/history.mjs'
import { checkCredits, creditChecks, creditCode, creditEvent, creditReason, formatCredits, isLasting, withFreeKeys } from '../src/core/credits.mjs'
import { activePauses } from '../src/core/limits.mjs'
import { budgetOf, carryForward, creditWindow, loadQuotaCache, readQuota, saveQuotaCache } from '../src/core/quota.mjs'
import { loadUsageHistory, recordUsage } from '../src/core/usage-history.mjs'
import { formatBenchmarks, formatScorers, outcomeScore, outcomeScorer } from '../src/core/ofs.mjs'
import { OUTCOMES } from '../src/core/rewards.mjs'
import { buildReport, formatReport, formatShadow } from '../src/core/report.mjs'
import { attributeCaller, attributeRoutes, readCaller } from '../src/core/caller.mjs'
import { armOfJob, buildRuns, formatRoute, formatStatus, recordEvent, retryEvent, routeEvent, RouteError, routeWithShadow, snapshot, status } from '../src/core/router.mjs'
import { createStore, newId } from '../src/core/store.mjs'
import { currentReportedReset, describeResetPause, knownSubscriptionPools, manualResets, resetExpiry } from '../src/core/subscriptions.mjs'
import { chooseArm, overrideWarnings, parseStartArgs, printable, readStart, runOrca, shortReason, startCommand, startEvent, startText, waitFor } from '../src/core/start.mjs'
import { DAY, MINUTE } from '../src/core/util.mjs'
import { benchmarkPlan, runBenchmarks } from '../src/bench/run.mjs'
import { formatBenchReport } from '../src/bench/report.mjs'

const HELP = `arkrouter: picks an agent, model and effort for a task, and learns from how runs went.

Usage:
  arkrouter setup  [--lang en|it]
  arkrouter route  [--role R] [--level S|M|L] [--after DISPATCH] [--writer ARM]
                   (--size is the same as --level)
                   [--automation NAME] [--reviewer ARM] [--retry-of ID] [--rework-of ID]
                   [--security] [--author claude|grok|codex] [--dry-run] [--json]
                   [--caller BOT] [--chat SESSION] [--dispatch ID]
                   [--lang en|it]
                   (who asked: flags, or ORCA_BOT_NAME, ORCA_AGENT_SESSION_ID, ORCA_DISPATCH_ID)
                   (--retry-of and a second --rework-of of the same job go one step stronger)
  arkrouter start  --role R --level S|M|L (--task ID | --spec TEXT | --spec-file PATH)
                   [route options] [worker-start options] [--dry-run] [--json]
                   [--agent A] [--model M] [--effort E] [--reason TEXT]
                   picks the arm, starts one worker with it and ties the two together. It never
                   starts twice. An agent, model or effort you name wins and is logged with the reason.
                   Exit code: 0 started, 1 failed or refused, 3 unclear (check before starting again).
  arkrouter record TARGET --scorecard TRUE FALSE [MISSED]
  arkrouter record TARGET --rework ROUNDS
  arkrouter record TARGET --findings COUNT [--reviewer DISPATCH|ARM]
  arkrouter record TARGET --retried
  arkrouter record TARGET --approve | --correct
  arkrouter record TARGET --outcome success|failure|cancellation|interruption
                   (TARGET is a dispatch id, run id or route id: for a worker the plugin did not see finish)
  arkrouter record TARGET --run AGENT/MODEL/EFFORT [--role R] [--level L] [--outcome success|failure]
  arkrouter record TARGET --limit-until MINUTES|ISO-TIME
  arkrouter record TARGET --limit "usage limit message"
                   (a usage or rate limit: pauses the pool of TARGET, or the pool TARGET names,
                    until that time; a message with no readable time pauses for quota.limitPauseMinutes;
                    --limit-until 0 ends a pause)
  arkrouter resets note PROVIDER ISO-TIME [--dispatch ID] [--lang en|it]
  arkrouter resets used PROVIDER [--dispatch ID] [--lang en|it]
                   note a free reset or say you used it yourself. Coordinators must name a dispatch.
  arkrouter status [--role R] [--level L] [--lang en|it] [--json]
  arkrouter report [--days 7] [--lang en|it] [--json]
                   Markdown: routes, reason codes, pauses, overrides, retries, outcomes, credits
  arkrouter shadow [--days 7] [--lang en|it] [--json]
                   how often the shadow settings would have picked another arm
  arkrouter scorers [--lang en|it]
                   list outcome scorers and say whether each file is valid
  arkrouter benchmarks [validate] [--lang en|it]
                   list benchmark suites in the data folder, or validate them.
                   Does not run them.
  arkrouter bench run --suite objective-v1 [--arms ID,ID] [--only-task ID] [--dry-run]
  arkrouter bench report [--lang en|it]
  arkrouter credits [--json]  what the last check found for each model pi runs (no call)
  arkrouter credits set <anthropic|openai|google> REMAINING [--at ISO-TIME] [--lang en|it]
                   the dollars left, as read on the provider's page (--at: when, default now).
                   Spent is then the budget minus this, plus pi's logs after it, until the renewal.
                   Who may run it: as for record.
  arkrouter credits check [--provider P] [--dry-run] [--json]
                   asks each of those models for one word, and leaves out of the routes a model
                   its account cannot use (free tier, billing, key). A spent budget is not touched.
  arkrouter import            add new rows of the history file named in config.json
  arkrouter where             print the data folder and the config file

TARGET is a dispatch id or a run id. --no-live uses only the plugin's saved quota reading.
Roles: writer, reviewer, researcher, architect, translator, verifier. Levels: S, M, L.`

const VALUES = {
  scorecard: 3,
  rework: 1,
  findings: 1,
  reviewer: 1,
  run: 1,
  role: 1,
  level: 1,
  size: 1,
  after: 1,
  writer: 1,
  author: 1,
  automation: 1,
  outcome: 1,
  'retry-of': 1,
  'rework-of': 1,
  caller: 1,
  chat: 1,
  dispatch: 1,
  'limit-until': 1,
  limit: 1,
  days: 1,
  provider: 1,
  suite: 1,
  arms: 1,
  'only-task': 1,
  lang: 1,
  at: 1
}

export function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      out._.push(arg)
      continue
    }
    const name = arg.slice(2)
    const count = VALUES[name]
    if (!count) {
      out[name] = true
      continue
    }
    const values = []
    while (values.length < count && i + 1 < argv.length && !argv[i + 1].startsWith('--')) values.push(argv[++i])
    out[name] = count === 1 ? values[0] : values
  }
  return out
}

const int = (value) => (value === undefined ? undefined : /^\d+$/.test(value) ? Number(value) : NaN)

export function recordInput(args) {
  const target = args._[1]
  if (args.scorecard) {
    const [found, falseAlarms, missed] = args.scorecard
    return { target, kind: 'scorecard', found: int(found), falseAlarms: int(falseAlarms), missed: int(missed ?? '0') }
  }
  if (args.rework !== undefined) return { target, kind: 'rework', rounds: int(args.rework) }
  if (args.findings !== undefined) return { target, kind: 'findings', count: int(args.findings), reviewer: args.reviewer }
  if (args.retried) return { target, kind: 'retried' }
  if (args.approve) return { target, kind: 'approve' }
  if (args.correct) return { target, kind: 'correct' }
  if (args.run) return { target, kind: 'run', arm: args.run, role: args.role, level: args.level, outcome: args.outcome }
  if (args['limit-until'] !== undefined) return { target, kind: 'limit', until: typeof args['limit-until'] === 'string' ? args['limit-until'] : '' }
  if (args.limit !== undefined) return { target, kind: 'limit', message: typeof args.limit === 'string' ? args.limit : '' }
  return { target, kind: null }
}

async function quotaFor(dir, config, live) {
  const quota = await quotaReadings(dir, config, live)
  return { ...quota, history: await loadUsageHistory(dir, config, { home: os.homedir() }) }
}

async function quotaReadings(dir, config, live) {
  const file = path.join(dir, QUOTA_CACHE_FILE)
  const cached = await loadQuotaCache(file, config.quota.pollMinutes * 2 * MINUTE)
  // A cache with no paid messages cannot follow a changed budget or a recorded balance: read again.
  const usable = cached && (cached.paid || !config.sources.piLogs || !Object.keys(config.credits).length)
  if (usable || !live) return cached ?? { at: Date.now(), readings: [], errors: ['no saved quota reading'] }
  const read = await readQuota(config, { home: os.homedir() })
  const previous = await loadQuotaCache(file, 8 * DAY)
  const fresh = { ...read, readings: carryForward(previous?.readings, read.readings, read.at, read.gone), paid: read.paid === null ? previous?.paid ?? null : read.paid }
  await saveQuotaCache(file, fresh).catch(() => {})
  await recordUsage(dir, read.readings).catch(() => {})
  return fresh
}

/**
 * `record TARGET --outcome X`: the outcome of a worker whose end the plugin did not see. The target
 * is a run or dispatch id, or the id a route printed. A route nothing was linked to yet becomes a
 * run of its proposed arm, so the result still reaches the scores.
 */
export function outcomeEvents(args, events, now) {
  const target = args._[1]
  const outcome = args.outcome
  if (!target || typeof outcome !== 'string' || !OUTCOMES.has(outcome) || outcome === 'superseded' || outcome === 'unconfirmed') {
    throw new RouteError('bad_outcome', 'Name the worker and one outcome: success, failure, cancellation or interruption.')
  }
  const index = buildRuns(events)
  const link = events.filter((event) => event.type === 'link' && event.route === target).at(-1)
  const run = index.runs.get(target) ?? index.byDispatch.get(target) ?? (link ? index.runs.get(link.run) : null)
  if (run) return [{ type: 'outcome', t: now, run: run.run, outcome }]
  const routed = events.filter((event) => event.type === 'route' && event.route === target).at(-1)
  if (!routed) throw new RouteError('bad_target', 'No run, dispatch or route with that id in the log.')
  return [recordEvent({ target, kind: 'run', arm: startOf(events, target)?.arm ?? routed.arm, role: routed.role, level: routed.level, outcome }, 'cli', now)]
}

/** The arm a dispatch, run or route id used, from the log alone. */
function armIn(events, target) {
  const index = buildRuns(events)
  return (index.runs.get(target) ?? index.byDispatch.get(target) ?? index.byRoute.get(target))?.arm ?? startOf(events, target)?.arm ??
    events.findLast((event) => event.type === 'route' && event.route === target)?.arm ?? null
}

const BALANCE_PROVIDERS = ['anthropic', 'openai', 'google']
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

/** `credits set PROVIDER REMAINING [--at T]`: the balance event, checked against the budget. */
export function balanceEvent(args, credits, now) {
  const [, , provider, amount, ...rest] = args._
  const bad = (message) => new RouteError('bad_balance', message)
  if (!BALANCE_PROVIDERS.includes(provider) || amount === undefined || rest.length) {
    throw bad('Use credits set <anthropic|openai|google> <remaining> [--at ISO-TIME].')
  }
  if (!Object.hasOwn(credits, provider)) throw bad(`No ${provider} budget in config.json: set credits.${provider} first.`)
  const budget = budgetOf(credits[provider])
  const remaining = /^\d+(\.\d+)?$/.test(amount) ? Number(amount) : NaN
  if (!(remaining <= budget)) throw bad(`The remaining amount must be a number from 0 to the budget, ${budget}.`)
  let at = now
  if ('at' in args) {
    at = typeof args.at === 'string' && ISO_TIME.test(args.at) ? Date.parse(args.at) : NaN
    // Date.parse rolls 30 February over into March: the day must be one the month has.
    if (Number.isFinite(at) && new Date(`${args.at.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== args.at.slice(0, 10)) at = NaN
    if (!Number.isFinite(at)) throw bad('--at must be a date and time such as 2026-12-23T09:30:00Z.')
    if (at > now) throw bad('--at cannot be in the future.')
  }
  return { type: 'balance', t: now, provider, remaining, at }
}

const BALANCE_SAID = {
  en: {
    ok: (p, left, budget, time) => `recorded: ${left} of ${budget} left in ${p} API credits, read ${time}`,
    old: (day) => `this reading is from before the renewal of ${day}, so it is ignored`
  },
  it: {
    ok: (p, left, budget, time) => `registrato: restano ${left} su ${budget} di crediti API ${p}, letti ${time}`,
    old: (day) => `questa lettura precede il rinnovo del ${day}, quindi è ignorata`
  }
}

/** List or validate scorers and benchmark suites. Neither command reads the log or runs a suite. */
async function ofsCommand(command, args, dir, locale, io) {
  if (command === 'scorers' && args._.length > 1) {
    io.err(locale === 'it'
      ? 'arkrouter scorers non prende altri argomenti. Esegui arkrouter --help.'
      : 'arkrouter scorers takes no extra argument. Run arkrouter --help.')
    return 2
  }
  if (command === 'benchmarks') {
    const sub = args._[1]
    if (sub && sub !== 'validate') {
      io.err(locale === 'it'
        ? 'arkrouter benchmarks elenca o convalida. Non esegue le suite.'
        : 'arkrouter benchmarks lists or validates. It does not run suites.')
      return 2
    }
  }
  const report = command === 'scorers' ? await formatScorers(dir, locale) : await formatBenchmarks(dir, locale)
  io.out(report.body)
  return report.ok ? 0 : 2
}

/**
 * `arkrouter start`: route, launch once, tie the two. The route is written before the launch, so
 * its quota is reserved while the worker comes up.
 */
async function startWorker({ parsed, input, snap, store, caller, locale, io, env, deps }) {
  const { own, given, pass } = parsed
  const text = startText(locale)
  const now = Date.now()
  let advice = null
  let refusal = null
  try { advice = routeWithShadow(snap, input, Math.random) } catch (error) {
    // The caller's own complete choice needs no recommendation.
    if (!(error instanceof RouteError) || !given.agent || !given.model || !given.effort) throw error
    refusal = error.message
  }
  const { arm, override } = chooseArm(snap, advice, given, advice?.role ?? input.role, advice?.level ?? input.level)
  const reason = shortReason(own.reason)
  const warnings = override ? overrideWarnings(arm, { role: advice?.role ?? input.role, writer: input.writer ?? armOfJob(snap, input.after), security: input.security, config: snap.config }) : []
  const bin = orcaCommand(env)
  const command = startCommand(arm, pass)
  const id = advice && !input.dryRun ? newId('route') : null
  const lines = [
    ...(advice ? [formatRoute({ ...advice, route: id }, locale)] : [`route: ${refusal}`]),
    ...(override ? [text.override(arm.arm, advice?.arm, reason)] : []), ...warnings.map((code) => text[code])
  ]
  const result = { route: id, proposed: advice?.arm ?? null, arm: arm.arm, override, reason: override ? reason : null, notes: advice?.notes ?? [], warnings, command: [bin, ...command] }
  if (input.dryRun) {
    io.out(own.json ? JSON.stringify({ ...result, status: 'dry-run' }, null, 2) : [...lines, text.command + printable(bin, command), text.dry].join('\n'))
    return 0
  }
  const attributed = await attributeCaller(caller, deps.lookupBots)
  if (advice) {
    store.appendSync(routeEvent(advice, input, now, id, attributed))
  }
  const outcome = readStart(await runOrca(bin, command, { timeoutMs: waitFor(pass) }))
  let unsaved = null
  try {
    store.appendSync(startEvent({ route: id, dispatch: outcome.dispatch, status: outcome.status, arm, proposed: advice?.arm, override, reason, caller: attributed, now: Date.now() }))
    // The earlier job counts as retried only when the retry may be running.
    const retried = advice && ['started', 'unclear'].includes(outcome.status) ? retryEvent(advice, input, now, 'cli') : null
    if (retried) store.appendSync(retried)
  } catch (error) { unsaved = error.message }
  // The worker exists whatever the log says: report it, never fail as if it did not.
  if (unsaved) io.err(`arkrouter: the start was not logged (${unsaved})`)
  const said = text[outcome.status](outcome.dispatch, outcome.code, outcome.request)
  io.out(own.json ? JSON.stringify({ ...result, status: outcome.status, dispatch: outcome.dispatch ?? null, code: outcome.code ?? null, request: outcome.request ?? null, message: said }, null, 2) : [...lines, said].join('\n'))
  return { started: 0, failed: 1, refused: 1, unclear: 3 }[outcome.status]
}

/** The report's language when --lang is not given: the system's (Italian or English). */
export function reportLocale(env = process.env) {
  const tag = env.LC_ALL || env.LC_MESSAGES || env.LANG || ''
  return String(tag).toLowerCase().startsWith('it') ? 'it' : 'en'
}

/**
 * Checks who records before anything is written (see authority.mjs): the owner at a terminal,
 * or the Orca session that dispatched the work the record names.
 */
async function recordAuthority(kind, target, events, config, env, deps) {
  const index = buildRuns(events)
  const job = index.byDispatch.get(target) ?? index.runs.get(target) ?? index.byRoute?.get(target)
  const dispatch = job?.dispatch ?? target
  const identity = await (deps.identity ?? ((value) => callerIdentity(value, { ps: deps.ps })))(env)
  const coordinators = identity.kind === 'session'
    ? await coordinatorsOf(dispatch, { config, run: deps.sqlite })
    : []
  return checkAuthority({ kind, via: 'cli', identity, coordinators })
}

const RESET_SAID = {
  en: {
    usage: 'Use resets note PROVIDER ISO-TIME or resets used PROVIDER, with --dispatch ID if you are a coordinator.',
    expiry: 'Give a future expiration with a time zone, for example 2026-12-25T08:59:00+01:00.',
    missing: (provider) => `No active manual reset note for ${provider}.`,
    unknown: (pools) => `Name a known subscription pool. Known subscription pools: ${pools.join(', ') || 'none'}.`,
    replaced: 'The previous note was replaced.',
    hidden: 'This note is hidden while Orca reports a reset count.',
    noted: (provider, at) => `Noted one free reset for ${provider}, expires ${at}.`,
    used: (provider) => `Marked the manual reset for ${provider} as used. No reset was sent.`
  },
  it: {
    usage: 'Usa resets note PROVIDER ISO-TIME o resets used PROVIDER, con --dispatch ID se sei coordinatore.',
    expiry: 'Indica una scadenza futura con il fuso orario, per esempio 2026-12-25T08:59:00+01:00.',
    missing: (provider) => `Nessun reset attivo segnato a mano per ${provider}.`,
    unknown: (pools) => `Indica un abbonamento noto. Abbonamenti noti: ${pools.join(', ') || 'nessuno'}.`,
    replaced: 'La nota precedente è stata sostituita.',
    hidden: 'La nota non si vede finché Orca indica il numero di reset.',
    noted: (provider, at) => `Segnato un reset gratuito per ${provider}, scade ${at}.`,
    used: (provider) => `Reset segnato come usato per ${provider}. Nessun reset inviato.`
  }
}

async function recordReset(args, store, config, env, deps, locale) {
  const [, action, provider, expiry, ...rest] = args._
  const said = RESET_SAID[locale]
  const bad = (message) => new RouteError('bad_reset', message)
  if (!['note', 'used'].includes(action) || !provider || rest.length ||
      (action === 'used' && expiry !== undefined) || (Object.hasOwn(args, 'dispatch') && !args.dispatch)) throw bad(said.usage)
  const now = Date.now()
  const expiresAt = action === 'note' ? resetExpiry(expiry) : null
  if (action === 'note' && !(expiresAt > now)) throw bad(said.expiry)
  const events = store.readSync(now - logDays(config) * DAY)
  const { author } = await recordAuthority('reset', args.dispatch, events, config, env, deps)
  // Use the saved quota only. Recording advice must not trigger a live poll.
  const quota = await loadQuotaCache(path.join(store.dir, QUOTA_CACHE_FILE), 8 * DAY, now)
  const pools = knownSubscriptionPools(config.arms, quota)
  if (!pools.includes(provider)) throw bad(said.unknown(pools))
  const previous = manualResets(events, now).has(provider)
  const used = action === 'used'
  if (used && !previous) throw bad(said.missing(provider))
  store.appendSync({ type: 'reset', t: now, provider, expiresAt, used, author, dispatch: args.dispatch })
  if (used) return [said.used(provider), activePauses(events, now).has(provider) ? describeResetPause(provider, locale) : null].filter(Boolean).join(' ')
  const hidden = config.sources.orca && currentReportedReset(quota?.benefits?.[provider]?.reset, now)
  return [said.noted(provider, new Date(expiresAt).toISOString()), previous ? said.replaced : null, hidden ? said.hidden : null].filter(Boolean).join(' ')
}

export async function main(argv, io = { out: (text) => console.log(text), err: (text) => console.error(text) }, env = process.env, deps = {}) {
  let args = parseArgs(argv)
  const command = args._[0]
  let starting = null
  // Read by its own rules: "--help" can be the value of an option passed on to Orca.
  if (command === 'start') {
    try { starting = parseStartArgs(argv.toSpliced(argv.indexOf('start'), 1)) } catch (error) {
      if (!(error instanceof RouteError)) throw error
      io.err(`arkrouter: ${error.message}`)
      return 2
    }
    args = { _: ['start'], ...starting.own }
  }
  if (!command || args.help || command === 'help') {
    io.out(HELP)
    return 0
  }
  const dir = dataDir(env)
  const locale = args.lang === 'it' || args.lang === 'en' ? args.lang : reportLocale(env)
  if (command === 'scorers' || command === 'benchmarks') return await ofsCommand(command, args, dir, locale, io)
  const loaded = loadConfig(dir)
  const { config } = loaded
  for (const error of loaded.errors) io.err(`config: ${error}`)
  const store = createStore(dir)
  const readModels = () => (deps.lookupModels ?? lookupModels)(config)
  if (command === 'setup') {
    const active = upgradeConfig(config, await readModels())
    io.out(setupText(active, locale))
    return active.arms.length ? 0 : 1
  }
  if (command === 'where') {
    io.out(`data: ${dir}\nconfig: ${loaded.path}${loaded.exists ? '' : ' (not created yet)'}\nevents: ${store.file}`)
    return 0
  }
  if (command === 'import') {
    const result = await importHistory({ config: upgradeConfig(config, await readModels()), store })
    io.out(result.reason ? `nothing imported: ${result.reason}` : `imported ${result.imported} new entries from ${result.total} rows`)
    if (result.skipped) io.out(`skipped: ${JSON.stringify(result.skipped)}`)
    return result.reason ? 1 : 0
  }
  try {
    if (command === 'bench') {
      if (args._[1] === 'report') {
        io.out(formatBenchReport(store.readSync(), locale))
        return 0
      }
      if (args._[1] !== 'run') throw new RouteError('bad_bench_command', 'Use bench run or bench report.')
      const modelAvailability = await readModels()
      const plan = benchmarkPlan(upgradeConfig(config, modelAvailability), args)
      let dryQuota
      return await runBenchmarks({
        config, plan, args, store, io, modelAvailability,
        quota: async (arm) => {
          const previous = await loadQuotaCache(path.join(dir, QUOTA_CACHE_FILE), 8 * DAY)
          const read = args['dry-run'] ? (dryQuota ??= await readQuota(config, { home: os.homedir() })) :
            await readQuota(config, { home: os.homedir() })
          // A failed refresh cannot certify a cached window for a paid benchmark launch.
          const readings = carryForward(previous?.readings, read.readings, read.at, read.gone).map((window) =>
            read.readings.includes(window) ? window : { ...window, updatedAt: 0 })
          const now = Date.now()
          return snapshot({ config, events: store.readSync(now - DAY * logDays(config)), quota: { readings, paid: read.paid }, now }).poolByName.get(arm.pool)
        }
      })
    }
    if (command === 'credits' && args._[1] === 'set') {
      const now = Date.now()
      const event = balanceEvent(args, config.credits, now)
      const { author } = await recordAuthority('balance', undefined, store.readSync(now - logDays(config) * DAY), config, env, deps)
      store.appendSync({ ...event, author })
      const plan = config.credits[event.provider]
      const said = BALANCE_SAID[locale]
      io.out(said.ok(event.provider, event.remaining, budgetOf(plan), new Date(event.at).toISOString()))
      const { start } = creditWindow(plan, now)
      if (event.at < start) io.out(said.old(new Date(start).toISOString().slice(0, 10)))
      return 0
    }
    if (command === 'resets') {
      io.out(await recordReset(args, store, config, env, deps, locale))
      return 0
    }
    const recordEvents = command === 'record' ? store.readSync(Date.now() - logDays(config) * DAY) : null
    const authority = command === 'record'
      ? await recordAuthority(args.outcome !== undefined && !args.run ? 'outcome' : recordInput(args).kind, args._[1], recordEvents, config, env, deps)
      : null
    if (command === 'record' && args.outcome !== undefined && !args.run) {
      const now = Date.now()
      const events = recordEvents
      for (const event of outcomeEvents(args, events, now)) store.appendSync({ ...event, author: authority.author })
      io.out(`recorded outcome ${args.outcome} for ${args._[1]}`)
      try {
        const score = outcomeScore(args.outcome, await outcomeScorer(dir))
        if (score !== undefined) io.out(locale === 'it' ? `punteggio dell'etichetta: ${score}` : `label score: ${score}`)
      } catch {
        // The outcome is already stored. A bad scorer file must not hide that line.
      }
      return 0
    }
    if (command === 'record') {
      const now = Date.now()
      const events = store.readSync(now - logDays(config) * DAY)
      // A refused key, account or model name closes the pi model that hit it. It is not a usage
      // limit with an end, so no pool is paused.
      const code = args['limit-until'] === undefined && typeof args.limit === 'string' ? creditCode(args.limit) : null
      const ran = isLasting(code) ? parseArmId(armIn(events, args._[1])) : null
      if (ran?.agent === 'pi') {
        store.appendSync({ type: 'credit', t: now, model: ran.model, ok: false, code })
        io.out(`${ran.model} left out of the routes: ${creditReason(code)}. After fixing it: arkrouter credits check`)
        return 0
      }
      const event = recordEvent(recordInput(args), 'cli', now, buildRuns(events), { config: upgradeConfig(config, await readModels()), events, author: authority.author })
      // Only the owner or the work's coordinator may pause a pool for longer than a session.
      if (event.kind === 'limit' && authority.capLimit && event.until > now + LIMIT_CAP_MS) event.until = now + LIMIT_CAP_MS
      store.appendSync(event)
      if (event.kind === 'limit') {
        // A capped record cannot end or shorten a pause: say what is in force, not what was asked.
        const until = activePauses([...events, event], now).get(event.pool)?.until
        if (until && until !== event.until) io.out(`${event.pool} stays paused until ${new Date(until).toISOString()}: only the owner or the work's coordinator may end or shorten a pause`)
        else io.out(event.until > now ? `paused ${event.pool} until ${new Date(event.until).toISOString()}${event.parsed === false ? ' (no time in the message: default pause)' : ''}` : `pause of ${event.pool} ended`)
      } else io.out(`recorded ${event.kind} for ${event.target}`)
      return 0
    }
    if (!['route', 'start', 'status', 'report', 'shadow', 'credits'].includes(command)) {
      io.err(`arkrouter: unknown command "${command}". Run arkrouter --help.`)
      return 2
    }
    const caller = command === 'route' || command === 'start' ? readCaller({ bot: args.caller, chat: args.chat, dispatch: args.dispatch }, env) : null
    if (caller && !args['dry-run'] && !caller.bot && !caller.chat) {
      throw new RouteError('missing_caller', 'Pass --caller BOT to record a route outside an Orca chat, or use --dry-run.')
    }
    const modelAvailability = ['route', 'start', 'status', 'credits'].includes(command) ? await readModels() : {}
    await importHistory({ config: upgradeConfig(config, modelAvailability), store }).catch(() => {})
    const now = Date.now()
    const days = args.days === undefined ? 7 : Number(args.days)
    if ((command === 'report' || command === 'shadow') && !(Number.isInteger(days) && days >= 1 && days <= 365)) {
      throw new RouteError('bad_days', '--days must be a whole number from 1 to 365.')
    }
    const back = Math.max(logDays(config), command === 'report' || command === 'shadow' ? days + 8 : 0)
    const rawEvents = store.readSync(now - back * DAY)
    const [events, quota, evidence] = await Promise.all([
      command === 'report' || command === 'shadow' ? attributeRoutes(rawEvents, deps.lookupBots) : rawEvents,
      quotaFor(dir, config, !args['no-live']),
      readJobEvidence(config, now - back * DAY, {
        ciCacheOnly: command === 'route' || command === 'start',
        ciCacheFile: path.join(dir, CI_CACHE_FILE)
      })
    ])
    if (command === 'report' || command === 'status') {
      const since = now - (command === 'report' ? days : back) * DAY
      const parents = await readDispatchParents(config, since - config.quota.linkMinutes * MINUTE)
      events.push(...launchLinks(events, parents, upgradeConfig(config, modelAvailability), since))
    }
    const snap = snapshot({ config, events, quota, now, evidence, modelAvailability })
    if (command === 'credits') {
      const [, sub, ...rest] = args._
      if ((sub && sub !== 'check') || rest.length) throw new RouteError('bad_credits', 'Use credits, credits set or credits check.')
      const provider = args.provider
      // Historical credit results remain readable after uninstalling pi. Never probe absent agents.
      const creditArms = sub ? snap.config.arms : [...snap.config.arms, ...(snap.config.absentArms ?? [])]
      if ('provider' in args && !creditArms.some((arm) => arm.agent === 'pi' && arm.model.startsWith(`${provider}/`))) {
        throw new RouteError('bad_credits', 'No arm runs that provider through pi.')
      }
      const known = creditChecks(events, now)
      const rows = sub
        ? await checkCredits({ arms: snap.config.arms, stateOf: (pool) => snap.poolByName.get(pool), provider, dryRun: Boolean(args['dry-run']), ask: deps.askModel })
        : [...new Set(creditArms.filter((arm) => arm.agent === 'pi' && (!provider || arm.model.startsWith(`${provider}/`))).map((arm) => arm.model))]
            .map((model) => ({ model, code: known.get(model)?.code ?? 'unchecked', t: known.get(model)?.t }))
      if (sub) for (const event of rows.map((row) => creditEvent(row, Date.now()))) if (event) store.appendSync(event)
      io.out(args.json ? JSON.stringify(withFreeKeys(rows), null, 2) : formatCredits(withFreeKeys(rows), locale))
      return 0
    }
    if (command === 'report' || command === 'shadow') {
      const report = buildReport(snap, { days })
      if (args.json) io.out(JSON.stringify(command === 'report' ? report : report.shadow, null, 2))
      else io.out(command === 'report' ? formatReport(report, locale) : formatShadow(report, locale))
      return 0
    }
    if (command === 'route' || command === 'start') {
      const input = {
        role: args.role,
        level: args.level ?? (typeof args.size === 'string' ? args.size : undefined),
        after: args.after,
        writer: args.writer,
        reviewer: args.reviewer,
        automation: args.automation,
        retryOf: args['retry-of'],
        reworkOf: args['rework-of'],
        security: args.security === true,
        author: args.author,
        locale,
        dryRun: Boolean(args['dry-run'])
      }
      if (starting) return await startWorker({ parsed: starting, input, snap, store, caller, locale, io, env, deps })
      const result = routeWithShadow(snap, input, Math.random)
      const id = newId('route')
      const attributed = input.dryRun ? caller : await attributeCaller(caller, deps.lookupBots)
      const event = routeEvent(result, input, now, id, attributed)
      if (event) store.appendSync(event)
      const retried = retryEvent(result, input, now, 'cli')
      if (retried) store.appendSync(retried)
      const routed = { ...result, route: event ? id : null }
      io.out(args.json ? JSON.stringify(routed, null, 2) : formatRoute(routed, locale))
      return 0
    }
    const view = status(snap, { role: args.role, level: args.level, locale })
    io.out(args.json ? JSON.stringify(view, null, 2) : formatStatus(view, locale))
    return 0
  } catch (error) {
    if (error instanceof RouteError || error instanceof AuthorityError) {
      io.err(`arkrouter: ${error.message}`)
      return 2
    }
    throw error
  }
}

function isEntry(file) {
  if (!file) return false
  if (import.meta.url === pathToFileURL(file).href) return true
  try { return import.meta.url === pathToFileURL(realpathSync(file)).href } catch { return false }
}

if (isEntry(process.argv[1])) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error) => {
      console.error(`arkrouter: ${error?.message ?? error}`)
      process.exit(1)
    }
  )
}
