// Orca's database while it is locked: wait a little, try once more, then say what is missing.
import { strict as assert } from 'node:assert'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { sqliteRun } from '../src/core/history.mjs'
import { readJobEvidence } from '../src/core/jobs.mjs'
import { DAY } from '../src/core/util.mjs'
import { ARMS, NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

function lockable() {
  const tmp = tempDir()
  const file = path.join(tmp.dir, 'orchestration.db')
  const db = new DatabaseSync(file)
  db.exec('create table t (x); insert into t values (1)')
  return { ...tmp, file, lock: () => db.exec('begin exclusive'), unlock: () => db.exec('commit'), end: () => { db.close(); tmp.cleanup() } }
}
const read = (file, run) => readJobEvidence(testConfig({ history: { orcaDb: file } }), NOW - DAY, { run, sessions: new Map(), readCi: async () => new Map() })

describe('a locked database', () => {
  test('is waited for', async () => {
    const t = lockable()
    try {
      t.lock()
      setTimeout(t.unlock, 300)
      assert.equal(await sqliteRun(t.file, 'select x from t'), '[{"x":1}]\n')
    } finally { t.end() }
  })
  test('is tried twice, within a bound, and marked only when both fail', async () => {
    const t = lockable()
    try {
      const waits = []
      const failing = (times) => async (_db, _sql, timeoutMs) => {
        waits.push(timeoutMs)
        if (waits.length <= times) throw new Error('database is locked')
        return '[]'
      }
      assert.equal((await read(t.file, failing(1))).unread, undefined)
      assert.equal(waits.length, 2)
      waits.length = 0
      assert.equal((await read(t.file, failing(9))).unread, true)
      assert.ok(waits.length === 2 && waits[1] <= waits[0] && waits[0] <= 10_000)
      const start = Date.now()
      t.lock()
      assert.equal((await read(t.file, sqliteRun)).unread, true)
      t.unlock()
      assert.ok(Date.now() - start < 6000, 'a lock that stays costs about two seconds')
      assert.equal((await read(path.join(t.dir, 'none.db'), failing(9))).unread, undefined, 'no Orca database is not a failure')
    } finally { t.end() }
  })
  test('route, start and status say so, in English and Italian', async () => {
    const t = lockable()
    try {
      t.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: t.file } })
      // Not a database: sqlite3 fails at once, like a lock that outlasts both tries.
      writeFileSync(t.file, 'x'.repeat(4096))
      const run = async (...argv) => {
        const out = []
        await main([...argv, '--no-live'], { out: (text) => out.push(text), err: (text) => out.push(text) }, { ARKROUTER_HOME: t.dir }, { ...OWNER_DEPS, lookupModels: async () => ({}) })
        return out.join('\n')
      }
      const cell = ['--role', 'writer', '--level', 'M']
      for (const command of [['route', ...cell, '--dry-run'], ['start', ...cell, '--spec', 'x', '--dry-run'], ['status']]) {
        assert.match(await run(...command, '--lang', 'en'), /note: job history could not be read/, command[0])
        assert.match(await run(...command, '--lang', 'it'), /note: storico dei lavori non letto/, command[0])
      }
    } finally { t.cleanup() }
  })
})
