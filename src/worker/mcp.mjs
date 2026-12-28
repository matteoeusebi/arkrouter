// A small MCP server (Streamable HTTP, JSON answers only) on 127.0.0.1, so agents Orca launches
// reach route, record and status. Owner verdicts (approve, correct) are refused here: any local
// process can reach this port, and a worker's own claim must never raise a reward.
import { createServer } from 'node:http'
import { routeCaller } from '../core/caller.mjs'

/** Must match `contributes.mcpServers[0].url` in orca-plugin.json. */
export const MCP_PORT = 47632
export const MCP_PATH = '/mcp'
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MAX_BODY_BYTES = 64 * 1024

const ROLE = { type: 'string', description: 'writer, reviewer, researcher, architect, translator or verifier' }
const LEVEL = { type: 'string', description: 'S, M or L' }

export const TOOLS = [
  {
    name: 'route',
    description:
      'Choose the agent, model and effort for a task. Returns the flags for worker-start and two reason lines (quota, score). Rules always win over scores.',
    inputSchema: {
      type: 'object',
      properties: {
        role: ROLE,
        level: LEVEL,
        after: { type: 'string', description: 'For a reviewer or verifier: the dispatch id of the work it checks.' },
        writer: { type: 'string', description: 'For a reviewer or verifier: the arm of the writer (agent/model/effort), when Arkrouter did not see that run.' },
        reviewer: { type: 'string', description: 'Catalog arm of the confirmed follow-up reviewer. Required to explore and must have recent scorecards meeting the quality threshold.' },
        automation: { type: 'string', description: 'Name of an automation with a fixed arm.' },
        retryOf: { type: 'string', description: 'Dispatch, run or route id of the run this one retries; Arkrouter records the retry and goes one step stronger.' },
        reworkOf: { type: 'string', description: 'Dispatch, run or route id of the job this route reworks. From the second rework round of the same job on, it goes one step stronger.' },
        security: { type: 'boolean', description: 'True when a reviewer or verifier must look for weaknesses, try to bypass defenses, or change them. Excludes gpt-6.3-astra and prefers the newest Claude Opus unless that pool is at 95% or Claude is not in Orca. Pace does not defer it. Ignored for other roles. Do not infer this from the task text.' },
        author: { type: 'string', description: 'Who wrote the code: claude, grok or codex. On a security review, claude sends the check to Grok or Codex gpt-6.2-sol. Do not infer this from the task text.' },
        dryRun: { type: 'boolean', description: 'Explain only; reserve no quota.' },
        caller: {
          description: 'Who asked. A short bot name, or { bot, chat, dispatch }. Missing parts can come from x-orca-bot, x-orca-session and x-orca-dispatch.',
          oneOf: [
            { type: 'string' },
            {
              type: 'object',
              properties: {
                bot: { type: 'string', description: 'Short bot name, spaces allowed. Not an email or a path.' },
                chat: { type: 'string', description: 'Chat or agent session id.' },
                dispatch: { type: 'string', description: 'Dispatch id of the ask, when this route is not the reviewed work.' }
              }
            }
          ]
        }
      }
    }
  },
  {
    name: 'record',
    description:
      'Record how another run went: a reviewer scorecard (found, falseAlarms, missed), rework rounds, findings against a writer (with the reviewer), a retry, or a usage limit (kind "limit": pauses the pool of target, or the pool target names, until "until" or the reset time read from "message"). Over MCP only "limit" is accepted, and a pause lasts at most 5 hours: the caller cannot be verified here. Scores, rework, findings and retries are recorded with `arkrouter record` from the session that dispatched the work, or by the owner at a terminal.',
    inputSchema: {
      type: 'object',
      required: ['target', 'kind'],
      properties: {
        target: { type: 'string', description: 'Dispatch id or run id of the run being scored. For "limit", also a route id or a pool such as codex.' },
        kind: { type: 'string', enum: ['scorecard', 'rework', 'findings', 'retried', 'limit'] },
        found: { type: 'integer', minimum: 0 },
        falseAlarms: { type: 'integer', minimum: 0 },
        missed: { type: 'integer', minimum: 0 },
        rounds: { type: 'integer', minimum: 0 },
        count: { type: 'integer', minimum: 0 },
        reviewer: { type: 'string', description: 'Dispatch id or arm of the reviewer that found them.' },
        by: { type: 'string', description: 'Your own dispatch id or ARKROUTER_RUN_ID.' },
        until: { type: ['string', 'number'], description: 'For "limit": minutes from now, or an ISO date and time. 0 ends a pause.' },
        message: { type: 'string', description: 'For "limit": the usage-limit or rate-limit message; its reset time is read, the text is not kept.' }
      }
    }
  },
  {
    name: 'status',
    description: 'Quota of every pool and the scores of one role and level.',
    inputSchema: { type: 'object', properties: { role: ROLE, level: LEVEL } }
  }
]

/** Attaches the MCP caller onto a route call. Other messages pass through. */
export function withRouteCaller(message, headers) {
  if (message?.method !== 'tools/call' || message?.params?.name !== 'route') return message
  const params = message.params && typeof message.params === 'object' ? message.params : {}
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
  return { ...message, params: { ...params, arguments: { ...args, caller: routeCaller(args, headers) } } }
}

/** deps: { route(args), record(args), status(args) } each resolving to { text, data }. */
/** The Orca session an MCP request came from: the request headers only, never the arguments. */
export function headerSession(headers) {
  if (!headers || typeof headers !== 'object') return null
  for (const name of ['x-orca-session', 'x-orca-agent-session-id']) {
    const key = Object.keys(headers).find((item) => item.toLowerCase() === name)
    const value = key ? headers[key] : undefined
    const text = typeof value === 'string' ? value : Array.isArray(value) ? String(value[0] ?? '') : ''
    if (text.trim()) return text.trim()
  }
  return null
}

export async function handleMcpMessage(message, deps, headers = {}) {
  const id = message?.id ?? null
  const notification = message?.id === undefined
  const ok = (result) => ({ jsonrpc: '2.0', id, result })
  const fail = (code, text) => ({ jsonrpc: '2.0', id, error: { code, message: text } })
  const params = message?.params && typeof message.params === 'object' ? message.params : {}
  switch (message?.method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : ''
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[1],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'arkrouter', version: '0.1.0' },
        instructions:
          'Arkrouter: call route before starting a worker to get --agent, --model and --effort with the reason. After a review, the coordinator records the scorecard with `arkrouter record <dispatch> --scorecard T F [M]` from its own session.'
      })
    }
    case 'ping':
      return notification ? null : ok({})
    case 'tools/list':
      return ok({ tools: TOOLS })
    case 'tools/call': {
      const name = params.name
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {}
      if (!['route', 'record', 'status'].includes(name)) return fail(-32602, `unknown tool: ${String(name)}`)
      try {
        const result = await deps[name](args, { session: headerSession(headers) })
        return ok({ content: [{ type: 'text', text: result.text }], structuredContent: result.data })
      } catch (error) {
        return ok({ content: [{ type: 'text', text: `arkrouter: ${error?.message ?? 'failed'}` }], isError: true })
      }
    }
    default:
      return notification ? null : fail(-32601, `method not found: ${String(message?.method)}`)
  }
}

/** Only this machine, and never a page in a browser (any Origin header is refused). */
export function isAllowedRequest(headers, port) {
  const host = String(headers.host ?? '').toLowerCase()
  const hostOk = host === `127.0.0.1:${port}` || host === `localhost:${port}` || host === `[::1]:${port}`
  return hostOk && headers.origin === undefined
}

function send(response, status, body) {
  if (body === undefined) {
    response.writeHead(status).end()
    return
  }
  const text = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
  response.end(text)
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new Error('too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function startMcpServer(deps, log, port = MCP_PORT) {
  let server = null
  let stopped = false
  let retry = null
  const handler = async (request, response) => {
    try {
      if (!isAllowedRequest(request.headers, port)) return send(response, 403, { error: 'forbidden' })
      const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)
      if (url.pathname !== MCP_PATH) return send(response, 404, { error: 'not found' })
      if (request.method === 'DELETE') return send(response, 200)
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' }).end()
        return
      }
      let parsed
      try {
        parsed = JSON.parse(await readBody(request))
      } catch {
        return send(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      }
      const messages = (Array.isArray(parsed) ? parsed : [parsed]).map((message) => withRouteCaller(message, request.headers))
      const answers = (await Promise.all(messages.map((message) => handleMcpMessage(message, deps, request.headers)))).filter(Boolean)
      if (!answers.length) return send(response, 202)
      send(response, 200, Array.isArray(parsed) ? answers : answers[0])
    } catch (error) {
      log(`[mcp] request failed: ${String(error?.message ?? error)}`)
      if (!response.headersSent) send(response, 500, { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'internal error' } })
    }
  }
  const listen = () => {
    if (stopped) return
    const next = createServer((request, response) => void handler(request, response))
    next.on('error', (error) => {
      log(`[mcp] cannot listen on 127.0.0.1:${port} (${error.code ?? error.message}); retrying in 30 s`)
      next.close()
      if (server === next) server = null
      if (!stopped) {
        retry = setTimeout(listen, 30_000)
        retry.unref?.()
      }
    })
    next.listen(port, '127.0.0.1')
    server = next
  }
  listen()
  return {
    close: () =>
      new Promise((resolve) => {
        stopped = true
        if (retry) clearTimeout(retry)
        if (!server) return resolve()
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
  }
}
