// Model and effort from Orca's session record, only when a session id matches.
// Orca 1.4.304 does not put model or effort on agents.list, agent.status.changed,
// worktree ps, or agent.launch. The session record does: options.model and
// options.effort. A status event's session id is the provider handle, not the
// journal id, so both ids are indexed. Disagreeing records are a conflict:
// nothing is returned, and the panel shows unknown instead of a guess.
import { DatabaseSync } from 'node:sqlite'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { orcaDir } from './paths.mjs'
import { EFFORTS } from './arms.mjs'

const EFFORT = new Set(EFFORTS)

export function orcaSessionDbPath() {
  if (process.env.ARKROUTER_SESSION_DB) return process.env.ARKROUTER_SESSION_DB
  return path.join(orcaDir(homedir()), 'agent-session-domain.db')
}

function effortOf(value) {
  return EFFORT.has(value) ? value : null
}

function modelOf(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !/[\s@]/.test(value) ? value : null
}

/** A provider name is an agent only when it is a single token. A missing name is not a conflict. */
function agentOf(value) {
  return typeof value === 'string' && /^[a-z0-9_-]{1,32}$/i.test(value) ? value.toLowerCase() : null
}

function recordIds(record) {
  const ids = []
  if (typeof record?.sessionId === 'string' && record.sessionId) ids.push(record.sessionId)
  const chain = record?.providerHandleChain
  if (Array.isArray(chain)) {
    for (const item of chain) {
      const handle = item?.handle
      // Claude uses sessionId. Codex uses threadId. Grok uses nativeId.
      // A status event carries whichever of those the provider calls a session.
      for (const key of ['sessionId', 'threadId', 'nativeId']) {
        const id = handle?.[key]
        if (typeof id === 'string' && id) ids.push(id)
      }
    }
  }
  return ids
}

/** One record's ids, each pointing at that record's model and effort. */
function pairs(record) {
  const model = modelOf(record?.options?.model)
  const effort = effortOf(record?.options?.effort)
  const agent = agentOf(record?.provider)
  return model || effort ? recordIds(record).map((id) => ({ id, model, effort, agent })) : []
}

/** Provider handles map to a journal session only when ownership is unambiguous. */
export function sessionIdsFromRecords(records) {
  const ids = new Map()
  for (const record of records) {
    if (typeof record?.sessionId !== 'string' || !record.sessionId) continue
    for (const id of recordIds(record)) {
      if (!ids.has(id)) ids.set(id, record.sessionId)
      else if (ids.get(id) !== record.sessionId) ids.set(id, null)
    }
  }
  return ids

}

/**
 * Map of session id to `{ model, effort, agent? }`. `null` means the id was seen on
 * records that do not agree, so it must not be used. Effort may be null when
 * every record agrees on the model and none stored an effort. `agent` is set
 * only when every present `provider` agrees. A missing provider leaves it off.
 */
export function armsFromRecords(records) {
  const grouped = new Map()
  for (const record of records) {
    for (const pair of pairs(record)) {
      if (!grouped.has(pair.id)) grouped.set(pair.id, [])
      grouped.get(pair.id).push(pair)
    }
  }
  const out = new Map()
  for (const [id, list] of grouped) {
    const models = new Set(list.map((item) => item.model).filter(Boolean))
    const efforts = new Set(list.map((item) => item.effort).filter(Boolean))
    const agents = new Set(list.map((item) => item.agent).filter(Boolean))
    if (models.size > 1 || efforts.size > 1) out.set(id, null)
    else if (models.size === 1) {
      const value = { model: [...models][0], effort: efforts.size === 1 ? [...efforts][0] : null }
      if (agents.size === 1) value.agent = [...agents][0]
      out.set(id, value)
    }
  }
  return out
}

/** Reads `agent_session_records` only. An empty list on any error, including a missing file. */
function readSessionRecords(dbPath) {
  if (!dbPath) return []
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 })
    const rows = db.prepare('SELECT record_json FROM agent_session_records').all()
    const records = []
    for (const row of rows) {
      try {
        records.push(JSON.parse(row.record_json))
      } catch {
        /* A torn row is not a source. */
      }
    }
    return records
  } catch {
    return []
  } finally {
    try {
      db?.close()
    } catch {
      /* Already closed, or never opened. */
    }
  }
}

export function readSessionArms(dbPath) {
  return armsFromRecords(readSessionRecords(dbPath))
}

const empty = { arms: new Map(), ids: new Map() }
let cache = { path: '', stamp: '', ...empty }

// data_version is per connection. A new connection starts over, so a WAL rewrite
// of the same size and mtime looks unchanged. This reader stays open for one path.
let versionDb = null
let versionPath = ''

function closeVersionDb() {
  try {
    versionDb?.close()
  } catch {
    /* Already closed, or never opened. */
  }
  versionDb = null
  versionPath = ''
}

function dataVersion(dbPath) {
  if (versionPath !== dbPath) closeVersionDb()
  try {
    if (!versionDb) {
      versionDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 })
      versionPath = dbPath
    }
    const row = versionDb.prepare('PRAGMA data_version').get()
    return Number(row?.data_version) || 0
  } catch {
    closeVersionDb()
    return null
  }
}

/** Main-file mtime misses a commit that only grew the WAL. The stamp includes both. */
function cacheStamp(dbPath) {
  let main = '0:0'
  let wal = '0:0'
  try {
    const st = statSync(dbPath)
    main = `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
  try {
    const st = statSync(`${dbPath}-wal`)
    wal = `${st.mtimeMs}:${st.size}`
  } catch {
    /* No WAL yet: the main file stamp is the whole database. */
  }
  const version = dataVersion(dbPath)
  if (version == null) return null
  return `${main}|${wal}|${version}`
}

function sessionIndexes() {
  if (process.env.ARKROUTER_SESSION_ARMS === 'off') return empty
  const dbPath = orcaSessionDbPath()
  if (!dbPath) return empty
  const stamp = cacheStamp(dbPath)
  if (!stamp) return empty
  if (cache.path === dbPath && cache.stamp === stamp) return cache
  const records = readSessionRecords(dbPath)
  cache = { path: dbPath, stamp, arms: armsFromRecords(records), ids: sessionIdsFromRecords(records) }
  return cache
}

/** Cached readings. `ARKROUTER_SESSION_ARMS=off` skips the file (tests). */
export function sessionArmIndex() {
  return sessionIndexes().arms
}

export function sessionIdentityIndex() {
  return sessionIndexes().ids
}
