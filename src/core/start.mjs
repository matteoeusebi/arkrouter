// `arkrouter start`: one route, then one `orca orchestration worker-start`. The command is an argument
// array, never a shell string, and it is sent once: an unclear answer is reported, not retried.
import { spawn } from 'node:child_process'
import { armId, CHECK_ROLES, EFFORTS, familyOf, parseArmId, poolOf } from './arms.mjs'
import { knownArms } from './model-versions.mjs'
import { isAstraModel } from './model-policy.mjs'
import { cellTable, RouteError } from './router.mjs'
import { MINUTE } from './util.mjs'

/** What `route` takes. `retry-of` goes to both sides: a retry is one step stronger and names the dispatch. */
const ROUTE_FLAGS = new Set(['role', 'level', 'size', 'after', 'writer', 'reviewer', 'author', 'automation', 'rework-of', 'caller', 'chat', 'dispatch', 'lang', 'reason'])
const OWN_SWITCHES = new Set(['security', 'dry-run', 'json', 'no-live'])
const LAUNCH_FLAGS = new Set(['agent', 'model', 'effort'])
/** What `worker-start` takes, passed on as written and in the same order. */
const PASSED_FLAGS = new Set(['task', 'spec', 'spec-file', 'task-title', 'deps', 'parent', 'on', 'worktree', 'name', 'repo', 'base-branch',
  'display-name', 'comment', 'setup', 'retry-of', 'timeout-ms', 'run', 'from', 'retry-request', 'item', 'for', 'environment'])
const PASSED_SWITCHES = new Set(['keep-open', 'full'])

const usage = (message) => new RouteError('bad_start', message)

/** Splits the command line into the route question, the caller's own launch choice, and the rest for Orca. */
export function parseStartArgs(argv) {
  const own = {}
  const given = {}
  const pass = []
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) throw usage(`Unexpected argument "${token}". Quote a text with spaces.`)
    const cut = token.indexOf('=')
    const name = token.slice(2, cut < 0 ? undefined : cut)
    if (token === '--help') return { own: { help: true }, given, pass }
    if (OWN_SWITCHES.has(name) && cut < 0) {
      own[name] = true
      continue
    }
    if (PASSED_SWITCHES.has(name)) {
      pass.push(token)
      continue
    }
    if (name === 'terminal') throw usage('--terminal reuses a running agent, so there is nothing to choose. Use orca orchestration worker-start.')
    if (!ROUTE_FLAGS.has(name) && !LAUNCH_FLAGS.has(name) && !PASSED_FLAGS.has(name)) throw usage(`Unknown option --${name}. Nothing was started.`)
    if (cut < 0 && i + 1 >= argv.length) throw usage(`--${name} needs a value. Nothing was started.`)
    const value = cut < 0 ? argv[++i] : token.slice(cut + 1)
    if (PASSED_FLAGS.has(name)) pass.push(...(cut < 0 ? [token, value] : [token]))
    if (LAUNCH_FLAGS.has(name)) given[name] = value
    else if (ROUTE_FLAGS.has(name) || name === 'retry-of') own[name] = value
  }
  if (!own.role || !(own.level ?? own.size)) throw usage('Give --role and --level. Nothing was started.')
  const has = (name) => pass.some((token) => token === `--${name}` || token.startsWith(`--${name}=`))
  if (!has('task') && !has('spec') && !has('spec-file')) throw usage('Give the work: --task, --spec or --spec-file. Nothing was started.')
  if (given.effort !== undefined && !EFFORTS.includes(given.effort)) throw usage(`--effort must be one of ${EFFORTS.join(', ')}. Nothing was started.`)
  return { own, given, pass }
}

/** A reason as it is stored: a short name, so no path, address or prompt text can enter the log. */
export function shortReason(text) {
  const clean = String(text ?? '').normalize('NFKD').replace(/[^A-Za-z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60).trim()
  return /^[A-Za-z0-9]/.test(clean) ? clean : null
}

const OPEN = new Set(['best', 'ok', 'trying', 'last resort'])

/**
 * The arm to launch. What the caller named wins over the pick; what it left out comes from the best
 * catalog arm that matches. `advice` is null when no arm could be recommended.
 */
export function chooseArm(snap, advice, given, role, level) {
  if (!given.agent && !given.model && !given.effort) return { arm: advice, override: false }
  const matches = (arm) => (!given.agent || arm.agent === given.agent) && (!given.model || arm.model === given.model) && (!given.effort || arm.effort === given.effort)
  if (advice && matches(advice)) return { arm: advice, override: false }
  const effortOnly = !given.agent && !given.model
  const rows = effortOnly ? [] : cellTable(snap, role, level).filter(matches)
  const best = rows.find((row) => OPEN.has(row.status)) ?? rows[0]
  const launch = {
    agent: given.agent ?? best?.agent ?? (effortOnly ? advice?.agent : undefined),
    model: given.model ?? best?.model ?? (effortOnly ? advice?.model : undefined),
    effort: given.effort ?? best?.effort ?? advice?.effort
  }
  if (!launch.agent || !launch.model || !launch.effort) {
    throw usage('No catalog arm matches. Give --agent, --model and --effort together. Nothing was started.')
  }
  if (snap.modelAvailability?.installed && !snap.modelAvailability.installed.includes(launch.agent)) {
    throw usage('This agent is not installed in Orca. Nothing was started.')
  }
  const id = armId(launch)
  if (!parseArmId(id)) throw usage(`"${id}" is not a valid agent, model and effort. Nothing was started.`)
  return { arm: { ...launch, arm: id, pool: knownArms(snap.config).find((arm) => arm.id === id)?.pool ?? poolOf(launch) }, override: true }
}

/** Rules an explicit choice breaks. It still wins; the caller is told. */
export function overrideWarnings(arm, { role, writer, security, config }) {
  if (!CHECK_ROLES.has(role)) return []
  const out = []
  const writerArm = knownArms(config).find((known) => known.id === writer) ?? parseArmId(writer)
  if (writerArm && config.rules.differentFamily && familyOf(writerArm) === familyOf(arm)) out.push('same-family')
  if (security && isAstraModel(arm)) out.push('astra-security')
  return out
}

export function startCommand(arm, pass) {
  return ['orchestration', 'worker-start', '--agent', arm.agent, '--model', arm.model, '--effort', arm.effort, ...pass, '--json']
}

/** The command as a person can paste it. Only for display: the launch uses the array. */
export function printable(bin, command) {
  return [bin, ...command].map((part) => /^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replaceAll("'", `'\\''`)}'`).join(' ')
}

/** Error codes Orca gives before it creates anything. */
const REJECTED = new Set([
  'invalid_argument', 'invalid_params', 'incompatible_runtime', 'unknown_agent', 'unsupported_agent',
  'agent_not_found', 'worktree_not_found', 'unsupported_model', 'unsupported_effort'
])

export function dispatchOfReceipt(receipt) {
  return receipt?.result?.dispatchId ?? receipt?.result?.dispatch?.id ??
    receipt?.error?.data?.dispatchId ?? receipt?.error?.data?.accepted?.dispatchId ?? receipt?.error?.details?.dispatchId
}

/** True when Orca refused the request and left nothing behind. */
export function rejectedBeforeStart(receipt) {
  const data = receipt?.error?.data ?? receipt?.error?.details
  return REJECTED.has(receipt?.error?.code) && !dispatchOfReceipt(receipt) && !data?.residualResources?.length && !data?.effects?.length
}

/**
 * What one call to worker-start came to: `started`, `failed` (Orca says so), `refused` (nothing was
 * created) or `unclear` (a worker may be running). Only the first is a success.
 */
export function readStart({ stdout, neverRan }) {
  if (neverRan) return { status: 'refused', code: 'orca_not_found' }
  let receipt
  try { receipt = JSON.parse(stdout) } catch { return { status: 'unclear', code: 'no_answer' } }
  const dispatch = dispatchOfReceipt(receipt)
  const data = receipt?.error?.data ?? receipt?.error?.details
  const info = {
    dispatch,
    code: receipt?.error?.code ?? receipt?.result?.failedStage ?? receipt?.result?.state,
    request: receipt?.result?.orchestrationRequestId ?? data?.orchestrationRequestId
  }
  if (rejectedBeforeStart(receipt)) return { ...info, status: 'refused' }
  if (receipt?.result?.state === 'failed') return { ...info, status: 'failed' }
  if (receipt?.ok && dispatch && receipt.result.state !== 'outcome_unknown') return { ...info, status: 'started' }
  return { ...info, status: 'unclear' }
}

/** How long to wait for Orca: 10 minutes, or a minute more than the --timeout-ms the caller gave it. */
export function waitFor(pass) {
  const at = pass.findIndex((token) => /^--timeout-ms(=|$)/.test(token))
  const own = Number(at < 0 ? 0 : pass[at].split('=')[1] ?? pass[at + 1])
  return Math.max(10 * MINUTE, own > 0 ? own + MINUTE : 0)
}

/** Runs the command once. Never rejects: whatever happened is for readStart to say. */
export function runOrca(bin, command, { timeoutMs = 10 * MINUTE } = {}) {
  return new Promise((resolve) => {
    // stdin goes through, for `--spec-file -`.
    const child = spawn(bin, command, { stdio: ['inherit', 'pipe', 'pipe'], shell: false, windowsHide: true })
    let stdout = ''
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
    child.stderr.resume()
    const timer = setTimeout(() => child.kill(), timeoutMs)
    let spawned = false
    child.on('spawn', () => { spawned = true })
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ stdout, neverRan: !spawned })
    })
    child.on('close', () => {
      clearTimeout(timer)
      resolve({ stdout, neverRan: false })
    })
  })
}

/** The line that ties the route to the dispatch. The plugin adds the run when it sees the launch. */
export function startEvent({ route, dispatch, status, arm, proposed, override, reason, caller, now }) {
  return {
    type: 'start', t: now, route: route ?? undefined, dispatch: dispatch ?? undefined, status, arm: arm.arm, pool: arm.pool,
    proposed, override, reason: override ? reason : undefined, bot: caller?.bot, chat: caller?.chat
  }
}

const TEXT = {
  en: {
    override: (used, proposed, reason) => `override: ${used} instead of ${proposed ?? 'no recommendation'} (${reason ?? 'no reason given'})`,
    'same-family': 'warning: this reviewer is from the same model family as the writer',
    'astra-security': 'warning: security work is not sent to Astra by the rules',
    command: 'command: ',
    dry: 'dry run: nothing was started or recorded',
    started: (d) => `started: ${d}`,
    failed: (d, code) => `The start failed${code ? ` (${code})` : ''}. It was not retried.${d ? ` To try again: --task <task id> --retry-of ${d}` : ''}`,
    refused: (d, code) => `Orca refused the start (${code}). Nothing was started.`,
    unclear: (d, code, request) => `Unclear result (${code ?? 'no answer'}): a worker may be running. It was not retried. Check before starting again: orca orchestration ${d ? `worker-show --dispatch ${d}` : request ? `request-show --request ${request}` : 'worker-list'}`
  },
  it: {
    override: (used, proposed, reason) => `scelta manuale: ${used} al posto di ${proposed ?? 'nessun consiglio'} (${reason ?? 'nessun motivo indicato'})`,
    'same-family': 'attenzione: questo revisore è della stessa famiglia di modelli di chi ha scritto',
    'astra-security': 'attenzione: per regola il lavoro di sicurezza non va ad Astra',
    command: 'comando: ',
    dry: 'prova: niente è stato avviato o registrato',
    started: (d) => `avviato: ${d}`,
    failed: (d, code) => `L'avvio è fallito${code ? ` (${code})` : ''}. Non è stato ripetuto.${d ? ` Per riprovare: --task <id del task> --retry-of ${d}` : ''}`,
    refused: (d, code) => `Orca ha rifiutato l'avvio (${code}). Niente è stato avviato.`,
    unclear: (d, code, request) => `Esito incerto (${code ?? 'nessuna risposta'}): un worker potrebbe essere in corso. L'avvio non è stato ripetuto. Controlla prima di riavviare: orca orchestration ${d ? `worker-show --dispatch ${d}` : request ? `request-show --request ${request}` : 'worker-list'}`
  }
}

export const startText = (locale) => TEXT[locale] ?? TEXT.en
