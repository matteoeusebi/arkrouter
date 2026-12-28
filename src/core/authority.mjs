// Who may change a score. Trust is positive: the caller must be shown to be the owner at a
// terminal, or the Orca session that dispatched the work the record is about. Not being found
// among the workers is not enough, and nothing a caller sets itself (an environment variable,
// an HTTP header) is believed on its own.
//
// This raises the bar; it is not authentication. A process of the same user can still write the
// event log directly or run a patched copy of this tool.
import { execFile } from 'node:child_process'
import { orcaDbPath } from './history.mjs'
import { HOUR } from './util.mjs'

const SESSION = /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/
const DISPATCH = /^[A-Za-z0-9][A-Za-z0-9_-]{3,79}$/
const SESSION_IN_ENV = /(?:^|\s)ORCA_AGENT_SESSION_ID=(\S*)/g
// System tools by absolute path: a caller chooses its own PATH, so a bare name could run its stand-in.
const PS = '/bin/ps'
const LSOF = '/usr/sbin/lsof'
const SQLITE = '/usr/bin/sqlite3'
/** Agent programs, and the launcher Orca starts them through. */
const AGENT = /(?:^|\/)(?:claude|codex|grok|gemini|agy|antigravity|pi|cursor-agent|opencode|aider|goose|amp|orca-provider-exec)$/i
/**
 * Terminal apps a person types into, by the file the kernel ran (not argv[0], which a process
 * picks itself). Only apps under System Integrity Protection: /Applications is writable by the
 * user, so a look-alike bundle could be put there. Orca's own terminal host is not one of them:
 * a worker can open a plain shell in it.
 */
const TERMINAL_APPS = new Set(['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'])
/** A remote login: the system sshd, which runs as root, so no user process can stand in for it. */
const REMOTE_LOGIN = /(?:^|\/)sshd(?:-session)?(?::.*)?$/
/** A pause anyone but the owner or the work's coordinator records lasts at most this long. */
export const LIMIT_CAP_MS = 5 * HOUR

/** The Orca session a command-line caller claims, from its own environment. */
export function cliSession(env = {}) {
  const value = String(env.ORCA_AGENT_SESSION_ID ?? env.ORCA_SESSION_ID ?? '').trim()
  return value || null
}

function runFile(bin, args) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(Object.assign(error, { stdout }))
      else resolve(stdout)
    })
  })
}

const sqliteFile = (db, sql) => runFile(SQLITE, ['-readonly', '-json', db, sql])

/**
 * The processes above this one, nearest first: `{ pid, uid, command, exe, sessions }`.
 * `command` is what `ps` shows, argv[0], which a process chooses. `exe` is the file the kernel
 * ran, from `lsof` (null when it cannot be read, as for another user's process). `sessions` are
 * the Orca session ids in each one's environment, read by `ps -E` (macOS, same user). A child
 * cannot change a parent's environment, so the agent Orca started still shows its own session
 * even when the caller unsets or fakes the variable in its shell.
 */
export async function processChain(pid = process.pid, run = runFile) {
  const table = new Map()
  for (const line of String(await run(PS, ['-A', '-o', 'pid=,ppid=,uid=,comm='])).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line)
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), uid: Number(match[3]), command: match[4] })
  }
  const chain = []
  let next = table.get(pid)?.ppid
  while (next > 1 && table.has(next) && chain.length < 40 && !chain.some((item) => item.pid === next)) {
    const { uid, command } = table.get(next)
    chain.push({ pid: next, uid, command, exe: null, sessions: [] })
    next = table.get(next).ppid
  }
  if (!chain.length) return chain
  const pids = chain.map((item) => item.pid).join(',')
  // lsof exits 1 when it cannot see one of the processes (root's), but still lists the rest.
  const files = String(await run(LSOF, ['-w', '-n', '-P', '-a', '-p', pids, '-d', 'txt', '-Fpn']).catch((error) => error?.stdout ?? ''))
  let current = null
  for (const line of files.split('\n')) {
    if (line.startsWith('p')) current = chain.find((entry) => entry.pid === Number(line.slice(1))) ?? null
    else if (line.startsWith('n') && current && current.exe === null) current.exe = line.slice(1)
  }
  const text = String(await run(PS, ['-E', '-ww', '-o', 'pid=,command=', '-p', pids]))
  for (const line of text.split('\n')) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line)
    const item = match && chain.find((entry) => entry.pid === Number(match[1]))
    if (!item) continue
    // The environment follows the arguments, so the last value is the environment's.
    const values = [...match[2].matchAll(SESSION_IN_ENV)].map((hit) => hit[1])
    if (values.length) item.sessions.push(values.at(-1))
  }
  return chain
}

/**
 * Who is calling the command line:
 * - `{ kind: 'session', session }`: every process above carries the same Orca session, and the
 *   caller's own environment does not claim another;
 * - `{ kind: 'owner' }`: no Orca session anywhere above, no agent program, and Terminal.app or the
 *   system sshd among the parents (a detached process has none);
 * - `{ kind: 'unverified', reason }` otherwise.
 */
export async function callerIdentity(env = {}, { pid = process.pid, ps } = {}) {
  // The macOS process proof does not transfer to other kernels. Never trust a claimed session alone.
  if (!ps && process.platform !== 'darwin') return { kind: 'unverified', reason: 'process verification unavailable on this platform' }
  let chain
  try {
    chain = await processChain(pid, ps)
  } catch {
    return { kind: 'unverified', reason: 'the process list cannot be read' }
  }
  const sessions = new Set(chain.flatMap((item) => item.sessions))
  const claimed = cliSession(env)
  if (sessions.size > 1) return { kind: 'unverified', reason: 'the parent processes carry different Orca sessions' }
  if (sessions.size === 1) {
    const [session] = sessions
    if (!SESSION.test(session)) return { kind: 'unverified', reason: 'malformed Orca session' }
    if (claimed && claimed !== session) return { kind: 'unverified', reason: 'the Orca session in the environment is not the one above it' }
    return { kind: 'session', session }
  }
  if (claimed) return { kind: 'unverified', reason: 'an Orca session that no parent process carries' }
  if (chain.some((item) => AGENT.test(item.command) || AGENT.test(item.exe ?? ''))) return { kind: 'unverified', reason: 'an agent with no Orca session' }
  const terminal = (item) => TERMINAL_APPS.has(item.exe) || (item.uid === 0 && REMOTE_LOGIN.test(item.command))
  if (!chain.some(terminal)) return { kind: 'unverified', reason: 'no terminal app or remote login above this process' }
  return { kind: 'owner' }
}

/**
 * The Orca sessions that dispatched this work: its creator, and the creators above it when a
 * worker dispatched it as a helper. Empty when Orca does not know the dispatch.
 */
export async function coordinatorsOf(dispatch, { config = {}, home, run = sqliteFile } = {}) {
  if (!dispatch || !DISPATCH.test(dispatch)) return []
  const db = orcaDbPath(config.history ?? {}, home)
  if (!db) return []
  const sql = `with recursive up(id, creator, session, n) as (
    select id, creator_dispatch_id, creator_orca_session_id, 0 from dispatch_contexts where id = '${dispatch}'
    union all select d.id, d.creator_dispatch_id, d.creator_orca_session_id, up.n + 1
      from dispatch_contexts d join up on d.id = up.creator where up.n < 8)
    select session from up where session is not null`
  try {
    const rows = JSON.parse((await run(db, sql)) || '[]')
    return [...new Set(rows.map((row) => row.session).filter((value) => typeof value === 'string' && SESSION.test(value)))]
  } catch {
    return []
  }
}

export class AuthorityError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * Checks one record before it is written and returns its author. `capLimit` asks the caller to
 * shorten a pause to LIMIT_CAP_MS.
 * - Command line: the owner at a terminal may record anything. A session may record about work
 *   it dispatched (author `coordinator`). Anyone else may only report a usage limit, capped.
 * - MCP: the caller cannot be identified, so only a capped usage limit is accepted.
 */
export function checkAuthority({ kind, via, identity, coordinators = [] }) {
  const capped = { author: 'worker', capLimit: true }
  if (via === 'mcp') {
    if (kind === 'limit') return capped
    throw new AuthorityError('cli_only', 'Over MCP the caller cannot be verified. Record from the command line, in the session that dispatched the work or at the owner terminal.')
  }
  if (identity?.kind === 'owner') return { author: 'owner', capLimit: false }
  if (identity?.kind === 'session' && coordinators.includes(identity.session)) return { author: 'coordinator', capLimit: false }
  if (kind === 'limit') return capped
  if (identity?.kind === 'session') {
    throw new AuthorityError('not_coordinator', 'Only the Orca session that dispatched this work, or the owner at a terminal, may record about it. A worker reports to its coordinator instead.')
  }
  throw new AuthorityError('unverified_caller', `The caller cannot be verified (${identity?.reason ?? 'unknown'}), so the record is refused.`)
}
