// Who asked for a route or a launch. Only a short bot name and ids are kept.
// The bot name may contain spaces ("Reviewer 4"). Emails, paths and prompt text cannot.
import { orcaCommand } from './paths.mjs'
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { isId } from './util.mjs'

const LABEL = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/

export function isLabel(value) {
  return typeof value === 'string' && LABEL.test(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function labelOf(value) {
  const trimmed = text(value)
  return isLabel(trimmed) ? trimmed : undefined
}

function idOf(value) {
  const trimmed = text(value)
  return isId(trimmed) ? trimmed : undefined
}

/**
 * Who asked. `explicit` is a bot name, or `{ bot, chat, dispatch }`.
 * `env` fills only the parts the explicit caller left out.
 * Known env names: ORCA_BOT_NAME, ORCA_BOT, ORCA_AGENT_SESSION_ID, ORCA_SESSION_ID, ORCA_DISPATCH_ID.
 */
export function readCaller(explicit, env = {}) {
  const given = explicit && typeof explicit === 'object' ? explicit : {}
  const bot = labelOf(typeof explicit === 'string' ? explicit : given.bot) ?? labelOf(env.ORCA_BOT_NAME) ?? labelOf(env.ORCA_BOT)
  const chat = idOf(given.chat) ?? idOf(env.ORCA_AGENT_SESSION_ID) ?? idOf(env.ORCA_SESSION_ID)
  const dispatch = idOf(given.dispatch) ?? idOf(env.ORCA_DISPATCH_ID)
  return callerFields({ bot, chat, dispatch })
}

/** First defined bot, chat and dispatch wins. Empty parts are left out. */
export function callerFields(...parts) {
  const out = {}
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    if (!out.bot && part.bot) out.bot = part.bot
    if (!out.chat && part.chat) out.chat = part.chat
    if (!out.dispatch && part.dispatch) out.dispatch = part.dispatch
  }
  return out
}

function header(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const wanted = name.toLowerCase()
  const key = Object.keys(headers).find((item) => item.toLowerCase() === wanted)
  const value = key ? headers[key] : undefined
  return typeof value === 'string' ? value : Array.isArray(value) ? String(value[0] ?? '') : ''
}

/**
 * Caller of an MCP `route` call. The tool argument wins over these headers:
 * `x-orca-bot`, `x-orca-session` (or `x-orca-agent-session-id`), `x-orca-dispatch`.
 * The plugin process environment is not a caller: this server runs inside the plugin.
 */
export function routeCaller(args, headers) {
  const fromArg = readCaller(args?.caller, {})
  const fromHeaders = readCaller(
    {
      bot: header(headers, 'x-orca-bot'),
      chat: header(headers, 'x-orca-session') || header(headers, 'x-orca-agent-session-id'),
      dispatch: header(headers, 'x-orca-dispatch')
    },
    {}
  )
  return callerFields(fromArg, fromHeaders)
}

function withDeadline(ms, fallback, task) {
  const controller = new AbortController()
  let timer
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      resolve(fallback)
      controller.abort()
    }, ms)
  })
  return Promise.race([deadline, Promise.resolve().then(() => task(controller.signal))])
    .finally(() => clearTimeout(timer))
}

async function readOrca(args, signal) {
  const { stdout } = await promisify(execFile)(orcaCommand(), [...args, '--environment', 'local', '--json'], {
    signal, maxBuffer: 8 * 1024 * 1024, windowsHide: true
  })
  return JSON.parse(stdout).result
}

/** Cache identities only. Orca chat titles and messages never enter the event log. */
export function createBotLookup(read = readOrca, clock = Date.now, timeoutMs = 2000) {
  let expires = 0
  let cached
  return () => {
    const now = clock()
    if (cached && now < expires) return cached
    expires = now + 60_000
    cached = withDeadline(timeoutMs, new Map(), async (signal) => {
      const readList = async (args) => {
        try {
          return await read(args, signal)
        } catch {
          return null
        }
      }
      const bots = await readList(['bot', 'list'])
      const names = (Array.isArray(bots?.bots) ? bots.bots : []).map((bot) => bot?.name).filter(isLabel)
      if (signal.aborted) return new Map()
      const results = await Promise.all(names.map((name) => readList(['bot', 'chats', '--bot', name, '--all'])))
      const byChat = new Map()
      for (const [index, result] of results.entries()) {
        const name = names[index]
        for (const chat of Array.isArray(result?.chats) ? result.chats : []) {
          if (!isId(chat?.id)) continue
          const existing = byChat.get(chat.id)
          byChat.set(chat.id, existing === undefined || existing === name ? name : null)
        }
      }
      return byChat
    })
    return cached
  }
}

export const lookupBots = createBotLookup()

export async function attributeCaller(caller, lookup = lookupBots, timeoutMs) {
  if (caller.bot || !caller.chat) return caller
  const byChat = timeoutMs === undefined ? await lookup() : await withDeadline(timeoutMs, null, lookup)
  const bot = byChat?.get(caller.chat)
  return bot ? { ...caller, bot } : caller
}

export async function attributeRoutes(events, lookup = lookupBots) {
  if (!events.some((event) => event.type === 'route' && !event.bot && event.chat)) return events
  return applyBotAttribution(events, await lookup())
}

export function applyBotAttribution(events, byChat) {
  if (!byChat.size) return events
  return events.map((event) => {
    const bot = event.type === 'route' && !event.bot && byChat.get(event.chat)
    return bot ? { ...event, bot } : event
  })
}
