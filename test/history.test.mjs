// History import: field names in either language, arms from model ids, scorecards, and the
// source file left untouched.
import { strict as assert } from 'node:assert'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { agentForModel, historyEvents, importHistory, parseHistory } from '../src/core/history.mjs'
import { observations } from '../src/core/rewards.mjs'
import { createStore } from '../src/core/store.mjs'
import { DAY } from '../src/core/util.mjs'
import { NOW, tempDir, testConfig } from './helpers.mjs'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'history.jsonl')

describe('history', () => {
  test('model ids to agents', () => {
    const agents = testConfig().history.agents
    assert.equal(agentForModel('gpt-test-1', agents), 'codex')
    assert.equal(agentForModel('claude-test-1', agents), 'claude')
    assert.equal(agentForModel('anthropic/claude-test-2', agents), 'pi')
    assert.equal(agentForModel('unknown', agents), null)
  })
  test('rows become import events with rewards', () => {
    const { rows, bad } = parseHistory(readFileSync(FIXTURE, 'utf8'))
    assert.equal(rows.length, 9)
    assert.equal(bad, 1)
    const { events, skipped } = historyEvents(rows, testConfig(), NOW)
    const byDispatch = Object.fromEntries(events.map((event) => [event.key.split('|')[0], event]))
    assert.equal(byDispatch.ctx_000000000001.reward, 1)
    assert.equal(byDispatch.ctx_000000000001.arm, 'codex/gpt-test-1/high')
    assert.equal(byDispatch.ctx_000000000001.role, 'writer')
    assert.equal(byDispatch.ctx_000000000002.reward, 0)
    assert.equal(byDispatch.ctx_000000000003.reward, (3 + 1) / (3 + 1 + 0 + 1))
    assert.equal(byDispatch.ctx_000000000003.role, 'reviewer')
    assert.equal(byDispatch.ctx_000000000003.at, Date.parse('2026-12-08T12:00:00Z'))
    assert.equal(byDispatch.ctx_000000000004.reward, 1 / (0 + 2 + 2 + 1))
    assert.equal(byDispatch.ctx_000000000004.role, 'verifier')
    assert.equal(byDispatch.ctx_000000000005.role, null)
    assert.equal(byDispatch.ctx_000000000008.arm, 'gemini/gemini-test-1/low')
    // 6 and 7 have no model; 9 has a model no arm uses.
    assert.equal(skipped.noModel, 3)
    assert.equal(skipped.noArm, 0)
    assert.ok(!events.some((event) => JSON.stringify(event).includes('Example')))
  })
  test('without an effort a row is shared among the arms of that model', () => {
    const config = testConfig({ arms: [{ agent: 'claude', model: 'claude-test-1', effort: 'medium' }, { agent: 'claude', model: 'claude-test-1', effort: 'high' }] })
    const { events } = historyEvents([{ dispatch: 'ctx_x', modello: 'claude-test-1', stato: 'completed', ruolo: 'autore' }], config, NOW)
    assert.equal(events.length, 2)
    assert.deepEqual(events.map((event) => event.part), [0.5, 0.5])
  })
  test('import adds each row once and never changes the history file', async () => {
    const before = createHash('sha256').update(readFileSync(FIXTURE)).digest('hex')
    const mtime = statSync(FIXTURE).mtimeMs
    const tmp = tempDir()
    try {
      const store = createStore(tmp.dir)
      const config = testConfig({ history: { path: FIXTURE } })
      const first = await importHistory({ config, store, now: NOW })
      assert.equal(first.imported, 6)
      const second = await importHistory({ config, store, now: NOW + 1000 })
      assert.equal(second.imported, 0)
      const { observations: list, jobs } = observations(store.readSync(), NOW, config)
      assert.equal(jobs.size, 6)
      assert.equal(list.length, 3)
      assert.ok(list.every((obs) => obs.imported))
    } finally {
      tmp.cleanup()
    }
    assert.equal(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex'), before)
    assert.equal(statSync(FIXTURE).mtimeMs, mtime)
  })
  test('a missing history path imports nothing and says why', async () => {
    const result = await importHistory({ config: testConfig(), store: null })
    assert.equal(result.imported, 0)
    assert.match(result.reason, /history.path/)
  })
})

test('old benchmark dispatch, titled row and Orca-only title cannot become imported rewards', async () => {
  const temp = tempDir()
  try {
    const store = createStore(temp.dir)
    const file = path.join(temp.dir, 'history.jsonl')
    const model = 'gpt-test-1'
    const liveAge = NOW - 20 * DAY
    const benchmarkAge = NOW - 50 * DAY
    const old = 'ctx_oldbench'
    const titled = 'ctx_titledbench'
    const orcaOnly = 'ctx_orcabench'
    const normal = 'ctx_live'
    store.appendSync({ type: 'benchmark', t: benchmarkAge, status: 'scored', dispatch: old, score: 0 })
    store.appendSync({ type: 'import', t: liveAge, key: `${old}|run|codex/${model}/high`, arm: `codex/${model}/high`, reward: 1 })
    temp.write('history.jsonl', [old, titled, orcaOnly, normal].map((dispatch) => JSON.stringify({
      dispatch, modello: model, stato: 'completed', ...(dispatch === titled ? { titolo: 'Arkrouter benchmark writer-ranges' } : {})
    })).join('\n'))
    const config = testConfig({ history: { path: file, orcaDb: '/tmp/test.db' } })
    const run = async (_db, sql) => sql.includes('task_title') ? JSON.stringify([{ id: orcaOnly, title: 'Arkrouter benchmark reviewer-total' }]) : '[]'
    const result = await importHistory({ config, store, now: NOW, run })
    assert.equal(result.imported, 1)
    assert.equal(result.skipped.benchmark, 3)
    const events = store.readSync(NOW - 38 * DAY)
    assert.deepEqual([...observations(events, NOW).jobs.keys()], [normal])
    assert.equal(events.filter((event) => event.status === 'excluded').length, 2)
  } finally {
    temp.cleanup()
  }
})

test('stored counts recover meaningful registry cards while perfect legacy scalars remain ambiguous', async () => {
  const temp = tempDir()
  try {
    const store = createStore(temp.dir)
    const file = path.join(temp.dir, 'history.jsonl')
    const config = testConfig({ history: { path: file, orcaDb: 'off' } })
    const arm = 'claude/claude-test-1/medium'
    const t = NOW - DAY
    for (const [dispatch, reward] of [['ctx_full', 1], ['ctx_empty', 1], ['ctx_partial', 0.6]]) {
      store.appendSync({ type: 'import', t, at: t, key: `${dispatch}|scorecard|${arm}`, arm, role: 'reviewer', reward })
    }
    const before = observations(store.readSync(), NOW, config)
    assert.equal(before.jobs.get('ctx_full').objective, null)
    assert.deepEqual(before.observations.map((observation) => [observation.r, observation.w]), [[0.6, 0.25]])

    const row = (dispatch, veri) => JSON.stringify({
      dispatch, modello: 'claude-test-1', ruolo: 'revisore', sforzo: 'medio',
      stato: 'completed', pagella: { veri, falsi: 0, mancati: 0 }
    })
    temp.write('history.jsonl', [row('ctx_full', 4), row('ctx_empty', 0)].join('\n'))
    assert.equal((await importHistory({ config, store, now: NOW })).imported, 2)
    assert.equal((await importHistory({ config, store, now: NOW })).imported, 0)
    // Scoring now works from the event log alone, without the registry.
    const after = observations(store.readSync(), NOW, config)
    assert.equal(after.jobs.get('ctx_full').objective, 1)
    assert.equal(after.jobs.get('ctx_empty').objective, null)
    assert.equal(after.jobs.get('ctx_partial').objective, 0.6)
    assert.equal(after.observations.length, 2)
  } finally {
    temp.cleanup()
  }
})
