// API credits through pi: whether a model can spend its provider's credits. `arkrouter credits check`
// asks each model for one word and logs the result; a route only reads the log, it never calls a
// provider. Error texts are turned into a code here and are never printed or stored: they can
// carry account details.
import { spawn } from 'node:child_process'
import os from 'node:os'
import { DAY, MINUTE } from './util.mjs'

/** How long a result counts. After that the model is offered again until the next check. */
export const CHECK_DAYS = 30

/** Failures that stay until someone changes the account. The others (busy, error, timeout) prove nothing. */
const LASTING = new Set(['free-tier', 'billing', 'key', 'no-model'])
/** Failures of the whole account, not of one model. */
const ACCOUNT_WIDE = new Set(['billing', 'key'])

/** What a provider's error message means. */
export function creditCode(message) {
  const text = String(message ?? '')
  if (/free[ _-]?tier/i.test(text)) return 'free-tier'
  if (/insufficient[ _](?:quota|credits?|funds|balance)|credit balance (?:is )?too low|billing[ _](?:hard[ _])?limit|payment required|purchase credits|\b402\b/i.test(text)) return 'billing'
  if (/\b(?:401|403)\b|(?:invalid|incorrect|missing|no) api key|api key not|authentication|permission[ _]denied|unauthorized/i.test(text)) return 'key'
  if (/\b404\b|model[ _]not[ _]found|(?:does not|doesn't) exist|not (?:found|supported) for/i.test(text)) return 'no-model'
  if (/\b(?:429|500|502|503|504|529)\b|overloaded|high demand|rate[ _-]?limit|too many requests|unavailable/i.test(text)) return 'busy'
  return 'error'
}

export const isLasting = (code) => LASTING.has(code)

const providerOf = (model) => String(model).split('/')[0]

/** The newest result per model, from the log. */
export function creditChecks(events, now) {
  const out = new Map()
  for (const event of events) {
    if (event.type !== 'credit' || !event.model || typeof event.ok !== 'boolean' || event.t > now || now - event.t > CHECK_DAYS * DAY) continue
    const known = out.get(event.model)
    if (!known || event.t >= known.t) out.set(event.model, { ok: event.ok, code: event.code ?? null, t: event.t })
  }
  return out
}

/**
 * Providers whose key is on the free tier: Map provider -> check. One such answer says it of the key,
 * so a sibling model that still answers runs for free, within small limits, and spends no credits.
 */
function freeKeys(checks) {
  const out = new Map()
  for (const [model, check] of checks) if (check.code === 'free-tier') out.set(providerOf(model), check)
  return out
}

/**
 * The pi arms that cannot run now: Map arm id -> { code, t }. A model failed its check, its
 * provider's key is on the free tier, its provider's account failed after the model last answered,
 * or Orca's list no longer has it.
 */
export function unavailableArms(arms, events, now, listed) {
  const out = new Map()
  const pi = arms.filter((arm) => arm.agent === 'pi')
  if (!pi.length) return out
  const checks = creditChecks(events, now)
  const free = freeKeys(checks)
  const accounts = new Map()
  for (const [model, check] of checks) {
    if (!check.ok && !ACCOUNT_WIDE.has(check.code)) continue
    const known = accounts.get(providerOf(model))
    if (!known || check.t > known.t) accounts.set(providerOf(model), check)
  }
  const ids = listed?.length ? new Set(listed.map((model) => model.id)) : null
  for (const arm of pi) {
    const own = checks.get(arm.model)
    const account = accounts.get(providerOf(arm.model))
    if (own && !own.ok) out.set(arm.id, own)
    else if (free.has(providerOf(arm.model))) out.set(arm.id, free.get(providerOf(arm.model)))
    else if (account && !account.ok && !(own && own.t >= account.t)) out.set(arm.id, account)
    else if (ids && !ids.has(arm.model)) out.set(arm.id, { code: 'not-listed', t: null })
  }
  return out
}

/**
 * Credit pools no arm can spend become "unusable", so nobody is told to use them first. A pool that
 * is used up or paused by a limit keeps that state: it says more.
 */
export function markUnusable(states, arms, unavailable) {
  return states.map((state) => {
    if (!state.credits || state.pausedUntil || !['behind', 'paused', 'unknown'].includes(state.state)) return state
    const own = arms.filter((arm) => arm.pool === state.pool)
    if (own.some((arm) => !unavailable.has(arm.id))) return state
    return { ...state, state: 'unusable', reason: own.length ? unavailable.get(own[0].id).code : 'no-arm' }
  })
}

const REASONS = {
  en: {
    ok: 'answers', 'ok-free': 'answers, but on a free-tier key: left out', 'free-tier': 'free-tier key, the credits cannot be spent', billing: 'the provider refused for billing', key: 'the key was refused',
    'no-model': 'the provider does not offer it', 'not-listed': 'not in Orca\'s list for pi', 'no-arm': 'no arm uses these credits',
    busy: 'busy or rate limited, try later', error: 'the call failed', timeout: 'no answer in time', 'budget-spent': 'not checked: budget reached by estimate',
    unchecked: 'not checked yet', dry: 'would be checked'
  },
  it: {
    ok: 'risponde', 'ok-free': 'risponde, ma con una chiave del piano gratuito: escluso', 'free-tier': 'chiave del piano gratuito, i crediti non si possono spendere', billing: 'rifiutato dal fornitore per la fatturazione', key: 'chiave rifiutata',
    'no-model': 'il fornitore non lo offre', 'not-listed': 'assente dalla lista di Orca per pi', 'no-arm': 'nessuna combinazione usa questi crediti',
    busy: 'occupato o al limite di richieste, riprovare più tardi', error: 'chiamata fallita', timeout: 'nessuna risposta in tempo', 'budget-spent': 'non controllato: budget raggiunto secondo la stima',
    unchecked: 'non ancora controllato', dry: 'verrebbe controllato'
  }
}

export function creditReason(code, locale = 'en') {
  const texts = REASONS[locale] ?? REASONS.en
  return texts[code] ?? texts.error
}

/** The result of one `pi --mode json` run: a code, never the text. */
export function readPiAnswer(stdout) {
  let last = null
  for (const line of String(stdout).split('\n')) {
    if (!line.includes('"message_end"')) continue
    try {
      const event = JSON.parse(line)
      if (event.type === 'message_end' && event.message?.role === 'assistant') last = event.message
    } catch { /* A torn line. */ }
  }
  if (!last) return 'error'
  if (last.stopReason === 'error' || last.errorMessage) return creditCode(last.errorMessage)
  return 'ok'
}

/** Asks one model for one word: no tools, no project files. The call is in pi's own log, so its cost counts. */
export function askModel(model, { bin = process.env.PI_CLI_COMMAND || 'pi', timeoutMs = MINUTE } = {}) {
  return new Promise((resolve) => {
    const child = spawn(bin, ['-p', '--mode', 'json', '--model', model, '--thinking', 'low', '--no-tools', '--no-extensions', '--no-mcp',
      '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--system-prompt', 'Reply with OK.', 'OK?'],
    { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], shell: false, windowsHide: true })
    let stdout = ''
    let late = false
    child.stdout.setEncoding('utf8').on('data', (text) => { stdout += text })
    const timer = setTimeout(() => { late = true; child.kill() }, timeoutMs)
    child.on('error', () => { clearTimeout(timer); resolve('error') })
    child.on('close', () => { clearTimeout(timer); resolve(late ? 'timeout' : readPiAnswer(stdout)) })
  })
}

/** Checks the models three at a time. Models of a stopped pool are left alone: they would spend past the budget. */
export async function checkCredits({ arms, stateOf, provider, dryRun, ask = askModel }) {
  const models = new Map()
  for (const arm of arms) if (arm.agent === 'pi' && (!provider || providerOf(arm.model) === provider)) models.set(arm.model, arm)
  const rows = [...models].map(([model, arm]) => ({ model, code: stateOf(arm.pool)?.state === 'blocked' ? 'budget-spent' : null }))
  const queue = rows.filter((row) => !row.code)
  await Promise.all([0, 1, 2].map(async () => {
    for (let row = queue.shift(); row; row = queue.shift()) row.code = dryRun ? 'dry' : await ask(row.model)
  }))
  return rows
}

/** The log line of a result, or null when it proves nothing. */
export function creditEvent({ model, code }, now) {
  return code === 'ok' || isLasting(code) ? { type: 'credit', t: now, model, ok: code === 'ok', code } : null
}

/** Rows for display: a model that answers on a free-tier key says so. */
export function withFreeKeys(rows) {
  const free = freeKeys(new Map(rows.map((row) => [row.model, row])))
  return rows.map((row) => row.code === 'ok' && free.has(providerOf(row.model)) ? { ...row, code: 'ok-free' } : row)
}

export function formatCredits(rows, locale = 'en') {
  if (!rows.length) return locale === 'it' ? 'nessuna combinazione usa pi' : 'no arm runs through pi'
  const width = Math.max(...rows.map((row) => row.model.length))
  return rows.map((row) => {
    const day = row.t ? ` (${new Date(row.t).toISOString().slice(0, 10)})` : ''
    return `${row.model.padEnd(width)}  ${creditReason(row.code, locale)}${day}`
  }).join('\n')
}
