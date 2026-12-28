// What the launch and prompt hooks read and change.
//
// Launch: finds the model and effort in an agent command line and, when asked, adds a missing one
// or applies a pin. It edits only the flags right after the agent's own binary, only with plain
// ids, and gives up (changing nothing) on anything it cannot read for sure: an open quote, shell
// syntax (pipes, lists, substitutions, redirections), a repeated flag, or a line that is too long.
// Prompt: reads the task's labels ("Role: X. Effort: Y." or "Ruolo: X. Sforzo: Y.", with an
// optional "Level: S|M|L" / "Livello: S|M|L") and the dispatch id. The prompt is never stored.
// Every scan is linear and bounded, because both run inside Orca's hook deadline.
import path from 'node:path'
import { levelFromEffort, normalizeEffort, normalizeLevel, normalizeRole } from './arms.mjs'

export const MAX_COMMAND = 16 * 1024
// A plain id that cannot be read as an option: it never starts with "-".
const SAFE_VALUE = /^[\w.:@+][\w.:@+-]*(\/[\w.:@+-]+)*$/
// Outside single quotes these make the line more than one plain command.
const SHELL_CHARS = new Set([';', '&', '|', '<', '>', '(', ')', '`', '$', '\n', '\r'])

/**
 * Shell-like split with each token's offsets in the original text. Returns null on an open quote.
 * The array's `shell` property is true when the line uses shell syntax this module will not touch.
 */
export function tokenize(command) {
  if (typeof command !== 'string' || command.length > MAX_COMMAND) return null
  const tokens = []
  let shell = false
  let i = 0
  const n = command.length
  while (i < n) {
    while (i < n && (command[i] === ' ' || command[i] === '\t')) i++
    if (i >= n) break
    if (SHELL_CHARS.has(command[i])) {
      shell = true
      i++
      continue
    }
    const start = i
    let value = ''
    while (i < n && command[i] !== ' ' && command[i] !== '\t') {
      const ch = command[i]
      if (SHELL_CHARS.has(ch)) {
        shell = true
        break
      }
      if (ch === "'") {
        const end = command.indexOf("'", i + 1)
        if (end < 0) return null
        value += command.slice(i + 1, end)
        i = end + 1
      } else if (ch === '"') {
        i++
        let closed = false
        while (i < n) {
          const inner = command[i]
          if (inner === '$' || inner === '`') shell = true
          if (inner === '\\' && i + 1 < n) {
            value += command[i + 1]
            i += 2
          } else if (inner === '"') {
            closed = true
            i++
            break
          } else {
            value += inner
            i++
          }
        }
        if (!closed) return null
      } else if (ch === '\\' && i + 1 < n) {
        value += command[i + 1]
        i += 2
      } else {
        value += ch
        i++
      }
    }
    tokens.push({ value, start, end: i })
  }
  tokens.shell = shell
  return tokens
}

function binaryIndex(tokens, binary) {
  return tokens.findIndex((token) => {
    const base = path.basename(token.value).replace(/\.(exe|cmd)$/i, '')
    return base === binary
  })
}

/** Index of "--" (end of options) after `from`, or the token count. */
function optionsEnd(tokens, from) {
  for (let i = from; i < tokens.length; i++) if (tokens[i].value === '--') return i
  return tokens.length
}

/**
 * Every use of one flag before `end`: "--flag value" or "--flag=value". One set lookup per token,
 * so the cost does not grow with the number of flag names. A flag with no value after it counts
 * as a use with `value: null`, so the line is not edited.
 */
function findFlags(tokens, names, from, end) {
  const wanted = new Set(names)
  const hits = []
  for (let i = from; i < end; i++) {
    const value = tokens[i].value
    if (wanted.has(value)) {
      hits.push(i + 1 < end ? { valueToken: tokens[i + 1], value: tokens[i + 1].value } : { valueToken: null, value: null })
      continue
    }
    const eq = value.indexOf('=')
    if (eq > 0 && wanted.has(value.slice(0, eq))) hits.push({ valueToken: tokens[i], value: value.slice(eq + 1), inline: value.slice(0, eq) })
  }
  return hits
}

function effortSpec(template) {
  const parts = String(template ?? '').split(' ').filter(Boolean)
  if (!parts.length) return null
  const last = parts.at(-1)
  if (last.includes('{effort}')) return { kind: 'keyed', prefix: last.slice(0, last.indexOf('{effort}')), parts }
  return { kind: 'flag', flag: last, parts }
}

function findEfforts(tokens, spec, from, end) {
  if (!spec) return []
  if (spec.kind === 'flag') return findFlags(tokens, [spec.flag], from, end)
  const hits = []
  for (let i = from; i < end; i++) {
    if (tokens[i].value.startsWith(spec.prefix)) hits.push({ valueToken: tokens[i], value: tokens[i].value.slice(spec.prefix.length), keyed: true })
  }
  return hits
}

/** A model value may carry a thinking suffix ("provider/model:high"). */
function splitModel(value) {
  // The last colon splits, so "provider/model:v2:high" is model "provider/model:v2", effort high.
  const match = /^(.+):([a-z-]+)$/.exec(value ?? '')
  if (match && normalizeEffort(match[2])) return { model: match[1], effort: normalizeEffort(match[2]) }
  return { model: value ?? null, effort: null }
}

/**
 * Model and effort the command already names. `parsed` is false when the line could not be read;
 * `editable` is false when it was read but must not be changed (shell syntax, repeated flags).
 */
export function readLaunch(command, flags) {
  const none = { parsed: false, editable: false, model: null, effort: null }
  if (!flags || typeof command !== 'string') return none
  const tokens = tokenize(command)
  if (!tokens) return none
  const at = binaryIndex(tokens, flags.binary)
  const from = at < 0 ? 0 : at + 1
  const end = optionsEnd(tokens, from)
  const models = findFlags(tokens, flags.model, from, end)
  const efforts = findEfforts(tokens, effortSpec(flags.effort), from, end)
  const model = models.length === 1 && models[0].value !== null ? models[0] : null
  const effort = efforts.length === 1 && efforts[0].value !== null ? efforts[0] : null
  const split = splitModel(model?.value)
  const dangling = [...models, ...efforts].some((hit) => hit.value === null)
  return {
    parsed: true,
    editable: !tokens.shell && !dangling && models.length <= 1 && efforts.length <= 1,
    hasBinary: at >= 0,
    model: split.model,
    effort: normalizeEffort(effort?.value) ?? effort?.value ?? split.effort,
    binaryEnd: at >= 0 ? tokens[at].end : null,
    modelHit: model,
    effortHit: effort
  }
}

const quote = (value) => (typeof value === 'string' && SAFE_VALUE.test(value) ? value : null)

/**
 * Applies a pin and fills in what is missing. Returns the new command and the list of change
 * codes (model_pinned, model_added, effort_added), or the same command and no changes when it is
 * not safe to touch it.
 */
export function rewriteLaunch(command, flags, { pinModel = null, fillModel = null, fillEffort = null, read: given = null } = {}) {
  // A caller that already read the line passes it, so the command is parsed once per launch.
  const read = given ?? readLaunch(command, flags)
  const result = { command, changes: [], model: read.model, effort: read.effort }
  if (!read.parsed || !read.editable || !read.hasBinary) return result
  const edits = []
  const inserts = []
  let model = read.model
  if (pinModel && model && model !== pinModel && read.modelHit && quote(pinModel)) {
    const hit = read.modelHit
    const replacement = hit.inline ? `${hit.inline}=${pinModel}` : pinModel
    edits.push({ start: hit.valueToken.start, end: hit.valueToken.end, text: replacement })
    result.changes.push('model_pinned')
    model = pinModel
  } else if (!model) {
    const wanted = quote(pinModel ?? fillModel)
    if (wanted) {
      inserts.push(`${flags.model[0]} ${wanted}`)
      result.changes.push(pinModel ? 'model_pinned' : 'model_added')
      model = wanted
    }
  }
  let effort = read.effort
  if (!effort && quote(fillEffort)) {
    const spec = effortSpec(flags.effort)
    if (spec) {
      const text = spec.kind === 'flag' ? `${spec.parts.join(' ')} ${fillEffort}` : spec.parts.join(' ').replace('{effort}', fillEffort)
      inserts.push(text)
      result.changes.push('effort_added')
      effort = fillEffort
    }
  }
  if (!edits.length && !inserts.length) return result
  let next = command
  for (const edit of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, edit.start) + edit.text + next.slice(edit.end)
  if (inserts.length) {
    // Edits all sit after the binary, so its end offset is still right.
    next = next.slice(0, read.binaryEnd) + ' ' + inserts.join(' ') + next.slice(read.binaryEnd)
  }
  return { command: next, changes: result.changes, model, effort }
}

const SCAN_LIMIT = 64 * 1024
const MAX_LINES = 400
const MAX_LINE = 512
const ROLE_START = /^(role|ruolo)\s*:\s*/i
const EFFORT_PART = /(?:^|[\s.;,])(?:effort|sforzo)\s*:\s*([\w-]+)/i
const LEVEL_PART = /(?:^|[\s.;,])(?:level|livello)\s*:\s*([\w-]+)/i

/** One line without Markdown decoration (quotes, bullets, headings, bold markers). */
function plainLine(line) {
  let text = line.length > MAX_LINE ? line.slice(0, MAX_LINE) : line
  text = text.replaceAll('*', '').replaceAll('_', ' ')
  let i = 0
  while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === '>' || text[i] === '#' || text[i] === '-')) i++
  return text.slice(i).trimEnd()
}

/** An effort word ("alto", "high") or a level ("L") given as the effort. */
function effortOrLevel(text) {
  const effort = normalizeEffort(text)
  return { effort, level: effort ? levelFromEffort(effort) : normalizeLevel(text) }
}

/**
 * The labels of a task prompt: role, level (from "Level:"/"Livello:", or from the effort), effort,
 * dispatch and task ids. `labelSource` is "spec" when a role line was found, otherwise "default"
 * (writer, M). Only the first lines are read, each one at most 512 characters.
 */
export function readPromptLabels(prompt) {
  const text = typeof prompt === 'string' ? prompt.slice(0, SCAN_LIMIT) : ''
  let roleText = null
  let effortText = null
  let levelText = null
  let lineStart = 0
  for (let count = 0; count < MAX_LINES && lineStart <= text.length; count++) {
    let lineEnd = text.indexOf('\n', lineStart)
    if (lineEnd < 0) lineEnd = text.length
    const line = plainLine(text.slice(lineStart, Math.min(lineEnd, lineStart + MAX_LINE)))
    lineStart = lineEnd + 1
    if (!line) continue
    let rest = line
    if (roleText === null) {
      const match = ROLE_START.exec(line)
      if (match) {
        const after = line.slice(match[0].length)
        const stop = after.indexOf('.')
        roleText = (stop < 0 ? after : after.slice(0, stop)).trim()
        rest = stop < 0 ? '' : after.slice(stop + 1)
      }
    }
    if (effortText === null) effortText = EFFORT_PART.exec(rest)?.[1] ?? null
    if (levelText === null) levelText = LEVEL_PART.exec(rest)?.[1] ?? null
    if (roleText !== null && effortText !== null && levelText !== null) break
  }
  const given = effortOrLevel(effortText)
  const role = normalizeRole(roleText || null)
  const level = normalizeLevel(levelText) ?? given.level
  const dispatch = /--dispatch-id\s+([A-Za-z0-9_-]{4,64})/.exec(text)?.[1] ?? null
  const task = /--task-id\s+([A-Za-z0-9_-]{4,64})/.exec(text)?.[1] ?? null
  return {
    role: role ?? 'writer',
    level: level ?? 'M',
    effort: given.effort,
    dispatch,
    task,
    labelSource: role ? 'spec' : 'default'
  }
}
