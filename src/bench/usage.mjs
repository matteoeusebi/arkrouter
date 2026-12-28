import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const number = (value) => Number.isFinite(value) && value >= 0
const canonical = (cwd) => typeof cwd === 'string' ? cwd.replace(/^\/private\/tmp\//, '/tmp/') : null

export function activeClaudeHome(payload) {
  const account = payload?.result?.claude
  const active = account?.activeAccountIdsByRuntime?.host ?? account?.activeAccountId
  const home = account?.accounts?.find((item) => item.id === active)?.home
  return typeof home === 'string' && path.isAbsolute(home) ? home : undefined
}

async function logFiles(agent, dir, home, profile) {
  const roots = []
  if (agent === 'codex') roots.push(path.join(home, '.codex', 'sessions'))
  if (agent === 'pi') roots.push(path.join(home, '.pi', 'agent', 'sessions'))
  if (agent === 'claude') {
    const slug = dir.replace(/[^a-zA-Z0-9]/g, '-')
    roots.push(path.join(home, '.claude', 'projects', slug))
    if (profile) roots.push(path.join(profile, 'projects', slug), path.join(profile, '.claude', 'projects', slug))
  }
  const files = new Set()
  for (const root of roots) {
    const canonicalRoot = await realpath(root).catch(() => null)
    if (!canonicalRoot) continue
    const entries = await readdir(canonicalRoot, { recursive: agent !== 'claude' }).catch(() => [])
    for (const name of entries) if (name.endsWith('.jsonl')) files.add(path.join(canonicalRoot, name))
  }
  return files
}

/** Match a session by its unique benchmark cwd. Never infer usage from a pool-wide delta. */
export async function workerUsage(agent, dir, started, home = os.homedir(), profile) {
  const matches = []
  for (const file of await logFiles(agent, dir, home, profile)) {
    const info = await stat(file).catch(() => null)
    if (!info?.isFile() || info.mtimeMs < started || info.size > 32 * 1024 * 1024) continue
    const raw = await readFile(file, 'utf8').catch(() => '')
    const lines = raw.split('\n')
    if (agent !== 'claude') {
      let header
      try { header = JSON.parse(lines.shift()) } catch { continue }
      const cwd = agent === 'codex' && header.type === 'session_meta' ? header.payload?.cwd : header.cwd
      if (typeof cwd !== 'string' || canonical(cwd) !== canonical(dir)) continue
    }
    let inputTokens = 0
    let outputTokens = 0
    let costUsd = 0
    let hasTokens = false
    let hasCost = false
    const claudeMessages = new Map()
    for (const line of lines) {
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (agent === 'codex' && event.payload?.type === 'token_count') {
        const usage = event.payload.info?.total_token_usage
        if (!number(usage?.input_tokens) || !number(usage?.output_tokens)) continue
        inputTokens = usage.input_tokens
        outputTokens = usage.output_tokens
        hasTokens = true
      } else if (agent === 'pi' && event.type === 'message' && event.message?.role === 'assistant') {
        const usage = event.message.usage
        if (number(usage?.input) && number(usage?.output)) {
          inputTokens += usage.input + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
          outputTokens += usage.output
          hasTokens = true
        }
        if (number(usage?.cost?.total)) {
          costUsd += usage.cost.total
          hasCost = true
        }
      } else if (agent === 'claude' && event.type === 'assistant' && canonical(event.cwd) === canonical(dir)) {
        const { id, usage } = event.message ?? {}
        if (id && number(usage?.input_tokens) && number(usage?.output_tokens)) claudeMessages.set(id, usage)
      }
    }
    if (agent === 'claude') {
      if (!claudeMessages.size) continue
      for (const usage of claudeMessages.values()) {
        inputTokens += usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
        outputTokens += usage.output_tokens
      }
      hasTokens = true
    }
    matches.push({ ...(hasTokens ? { inputTokens, outputTokens } : {}), ...(hasCost ? { costUsd } : {}) })
  }
  return matches.length === 1 ? matches[0] : {}
}
