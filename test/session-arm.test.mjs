// Session records: a provider handle is an id tie only when model and effort agree.
import { strict as assert } from 'node:assert'
import { statSync, utimesSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { armsFromRecords, readSessionArms, sessionArmIndex, sessionIdsFromRecords } from '../src/core/session-arm.mjs'
import { tempDir } from './helpers.mjs'

const HANDLE = '00000000-0000-4000-8000-000000000017'
const JOURNAL = '00000000-0000-4000-8000-000000000006'

function record(model, effort, handle = HANDLE) {
  return {
    sessionId: JOURNAL,
    options: { model, effort },
    providerHandleChain: [{ handle: { sessionId: handle } }]
  }
}

describe('session arms', () => {
  test('a provider handle and the journal id share one agreeing model and effort', () => {
    const arms = armsFromRecords([record('claude-opus-5-5', 'high'), record('claude-opus-5-5', 'high', HANDLE)])
    assert.deepEqual(arms.get(HANDLE), { model: 'claude-opus-5-5', effort: 'high' })
    assert.deepEqual(arms.get(JOURNAL), { model: 'claude-opus-5-5', effort: 'high' })
  })

  test('a Codex thread id and a Grok native id are handles', () => {
    const thread = '00000000-0000-4000-8000-000000000018'
    const native = '00000000-0000-4000-8000-000000000019'
    const arms = armsFromRecords([
      { sessionId: JOURNAL, options: { model: 'gpt-6.2-sol', effort: 'high' }, providerHandleChain: [{ handle: { threadId: thread } }] },
      { sessionId: native, options: { model: 'grok-4.7', effort: 'medium' }, providerHandleChain: [{ handle: { nativeId: HANDLE } }] }
    ])
    assert.deepEqual(arms.get(thread), { model: 'gpt-6.2-sol', effort: 'high' })
    assert.deepEqual(arms.get(HANDLE), { model: 'grok-4.7', effort: 'medium' })
    const clash = armsFromRecords([
      { options: { model: 'gpt-6.2-sol', effort: 'high' }, providerHandleChain: [{ handle: { threadId: thread } }] },
      { options: { model: 'gpt-6.2-sol', effort: 'xhigh' }, providerHandleChain: [{ handle: { threadId: thread } }] }
    ])
    assert.equal(clash.get(thread), null)
  })

  test('one agreeing provider is the agent, and two providers leave the model', () => {
    const named = armsFromRecords([{ ...record('grok-4.7', 'medium'), provider: 'grok' }])
    assert.deepEqual(named.get(HANDLE), { model: 'grok-4.7', effort: 'medium', agent: 'grok' })
    const split = armsFromRecords([
      { ...record('grok-4.7', 'medium'), provider: 'grok' },
      { ...record('grok-4.7', 'medium'), provider: 'codex' }
    ])
    assert.deepEqual(split.get(HANDLE), { model: 'grok-4.7', effort: 'medium' })
  })

  test('two models on one handle are a conflict, and a missing effort stays null', () => {
    const clash = armsFromRecords([record('claude-opus-5-5', 'high'), record('claude-fable-5-1', 'max')])
    assert.equal(clash.get(HANDLE), null)
    const modelOnly = armsFromRecords([record('grok-4.7', undefined)])
    assert.deepEqual(modelOnly.get(HANDLE), { model: 'grok-4.7', effort: null })
  })

  test('the records table is read, and a prompt in the row is not returned', () => {
    const tmp = tempDir()
    try {
      const db = new DatabaseSync(tmp.dir + '/sessions.db')
      db.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT)')
      const row = { ...record('claude-opus-5-5', 'high'), prompt: 'do not keep this' }
      db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(JOURNAL, JSON.stringify(row))
      db.close()
      const arms = readSessionArms(tmp.dir + '/sessions.db')
      assert.deepEqual(arms.get(HANDLE), { model: 'claude-opus-5-5', effort: 'high' })
      assert.equal(JSON.stringify([...arms.values()]).includes('do not keep'), false)
    } finally {
      tmp.cleanup()
    }
  })

  test('a commit that only grows the WAL is not served from the cache', () => {
    const tmp = tempDir()
    const dbPath = tmp.dir + '/sessions.db'
    const prevDb = process.env.ARKROUTER_SESSION_DB
    const prevOff = process.env.ARKROUTER_SESSION_ARMS
    try {
      const db = new DatabaseSync(dbPath)
      db.exec('PRAGMA journal_mode=WAL')
      db.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT)')
      db.close()
      delete process.env.ARKROUTER_SESSION_ARMS
      process.env.ARKROUTER_SESSION_DB = dbPath
      assert.equal(sessionArmIndex().size, 0)
      const writer = new DatabaseSync(dbPath)
      writer.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(JOURNAL, JSON.stringify(record('grok-4.7', 'medium')))
      writer.close()
      assert.deepEqual(sessionArmIndex().get(HANDLE), { model: 'grok-4.7', effort: 'medium' })
    } finally {
      if (prevDb === undefined) delete process.env.ARKROUTER_SESSION_DB
      else process.env.ARKROUTER_SESSION_DB = prevDb
      if (prevOff === undefined) delete process.env.ARKROUTER_SESSION_ARMS
      else process.env.ARKROUTER_SESSION_ARMS = prevOff
      tmp.cleanup()
    }
  })

  test('a same-size WAL rewrite is seen while the writer stays open', () => {
    const tmp = tempDir()
    const dbPath = tmp.dir + '/sessions.db'
    const prevDb = process.env.ARKROUTER_SESSION_DB
    const prevOff = process.env.ARKROUTER_SESSION_ARMS
    const writer = new DatabaseSync(dbPath)
    const fixed = new Date('2020-01-01T00:00:01Z')
    try {
      writer.exec('PRAGMA journal_mode=WAL')
      writer.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT)')
      const high = JSON.stringify(record('grok-4.7', 'high'))
      const xhigh = JSON.stringify(record('grok-4.7', 'xhigh'))
      writer.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)').run(JOURNAL, high)
      writer.exec('PRAGMA wal_checkpoint(RESTART)')
      utimesSync(dbPath, fixed, fixed)
      utimesSync(`${dbPath}-wal`, fixed, fixed)
      delete process.env.ARKROUTER_SESSION_ARMS
      process.env.ARKROUTER_SESSION_DB = dbPath
      assert.deepEqual(sessionArmIndex().get(HANDLE), { model: 'grok-4.7', effort: 'high' })
      const mainBefore = statSync(dbPath)
      const walBefore = statSync(`${dbPath}-wal`)
      writer.prepare('UPDATE agent_session_records SET record_json = ?').run(xhigh)
      utimesSync(dbPath, fixed, fixed)
      utimesSync(`${dbPath}-wal`, fixed, fixed)
      const mainAfter = statSync(dbPath)
      const walAfter = statSync(`${dbPath}-wal`)
      assert.equal(mainAfter.size, mainBefore.size)
      assert.equal(walAfter.size, walBefore.size)
      assert.equal(mainAfter.mtimeMs, mainBefore.mtimeMs)
      assert.equal(walAfter.mtimeMs, walBefore.mtimeMs)
      assert.equal(writer.prepare('SELECT record_json FROM agent_session_records').get().record_json, xhigh)
      assert.equal(writer.isOpen, true)
      assert.deepEqual(sessionArmIndex().get(HANDLE), { model: 'grok-4.7', effort: 'xhigh' })
    } finally {
      try {
        writer.close()
      } catch {
        /* Already closed. */
      }
      if (prevDb === undefined) delete process.env.ARKROUTER_SESSION_DB
      else process.env.ARKROUTER_SESSION_DB = prevDb
      if (prevOff === undefined) delete process.env.ARKROUTER_SESSION_ARMS
      else process.env.ARKROUTER_SESSION_ARMS = prevOff
      tmp.cleanup()
    }
  })
})

test('provider handles resolve to one journal session even without arm metadata', () => {
  const handle = (threadId) => ({ handle: { threadId } })
  const ids = sessionIdsFromRecords([
    { sessionId: 'journal-a', providerHandleChain: [handle('unique'), handle('shared')] },
    { sessionId: 'journal-b', providerHandleChain: [handle('shared')] }
  ])
  assert.equal(ids.get('unique'), 'journal-a')
  assert.equal(ids.get('shared'), null)
})
