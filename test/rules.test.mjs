// Hard rules: fixed automations, pins, different families for writer and reviewer, last resort.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { familyOf, normalizeEffort, normalizeLevel, normalizeRole, parseArmId, poolOf } from '../src/core/arms.mjs'
import { applyRules, lastResortAgents, pinFor } from '../src/core/rules.mjs'
import { snapshot, status } from '../src/core/router.mjs'
import { NOW, testConfig } from './helpers.mjs'

const ids = (list) => list.map((arm) => arm.id)

describe('arms and labels', () => {
  test('arm ids keep a provider prefix in the model', () => {
    assert.deepEqual(parseArmId('pi/anthropic/claude-test-2/medium'), { agent: 'pi', model: 'anthropic/claude-test-2', effort: 'medium' })
    assert.equal(parseArmId('bad/id'), null)
  })
  test('families from model ids', () => {
    assert.equal(familyOf({ agent: 'codex', model: 'gpt-test-1' }), 'openai')
    assert.equal(familyOf({ agent: 'pi', model: 'anthropic/claude-test-2' }), 'anthropic')
    assert.equal(familyOf({ agent: 'pi', model: 'openai/gpt-test-1' }), 'openai')
    assert.equal(familyOf({ agent: 'antigravity', model: 'gemini-test-1' }), 'google')
    assert.equal(familyOf({ agent: 'x', model: 'y', family: 'custom' }), 'custom')
  })
  test('roles, efforts and levels in English and Italian', () => {
    assert.equal(normalizeRole('revisore della wiki'), 'reviewer')
    assert.equal(normalizeRole('revisore di un disegno di architettura'), 'reviewer')
    assert.equal(normalizeRole('verificatore dei controlli oggettivi'), 'verifier')
    assert.equal(normalizeRole('costruttore'), 'writer')
    assert.equal(normalizeRole('autore dei test'), 'writer')
    assert.equal(normalizeRole('ricercatore di nomi e marchi'), 'researcher')
    assert.equal(normalizeRole('?'), null)
    assert.equal(normalizeEffort('alto'), 'high')
    assert.equal(normalizeEffort('medio'), 'medium')
    assert.equal(normalizeLevel('grande'), 'L')
  })
  test('pools from agent and model', () => {
    assert.equal(poolOf({ agent: 'codex', model: 'gpt-test-1' }), 'codex')
    assert.equal(poolOf({ agent: 'pi', model: 'anthropic/claude-test-2' }), 'credits:anthropic')
    assert.equal(poolOf({ agent: 'antigravity', model: 'gemini-test-1' }), 'antigravity:gemini')
    assert.equal(poolOf({ agent: 'claude', model: 'x', pool: 'team' }), 'team')
  })
})

describe('applyRules', () => {
  const config = testConfig({ rules: { pins: { codex: { model: 'gpt-test-1' } }, lastResort: ['gemini'], fixed: [{ automation: 'nightly', arm: 'claude/claude-test-1/medium' }] } })
  test('a pin removes the agent’s other models', () => {
    const result = applyRules({ arms: config.arms, role: 'writer', rules: config.rules })
    assert.ok(!ids(result.main).includes('codex/gpt-test-0/high'))
    assert.ok(ids(result.main).includes('codex/gpt-test-1/high'))
    assert.ok(result.notes.some((note) => note.includes('codex pinned to gpt-test-1')))
    assert.equal(pinFor('codex', config.rules), 'gpt-test-1')
    assert.equal(pinFor('claude', config.rules), null)
  })
  test('a reviewer is never of the writer’s family', () => {
    const result = applyRules({ arms: config.arms, role: 'reviewer', writerArm: 'pi/anthropic/claude-test-2/medium', rules: config.rules })
    assert.deepEqual(ids(result.main), ['codex/gpt-test-1/high'])
    const writer = applyRules({ arms: config.arms, role: 'writer', writerArm: 'pi/anthropic/claude-test-2/medium', rules: config.rules })
    assert.ok(ids(writer.main).includes('claude/claude-test-1/medium'))
  })
  test('last resort agents are kept apart', () => {
    const result = applyRules({ arms: config.arms, role: 'writer', rules: config.rules })
    assert.deepEqual(ids(result.lastResort), ['gemini/gemini-test-1/low'])
    assert.ok(!ids(result.main).includes('gemini/gemini-test-1/low'))
  })
  test('a fixed automation keeps its arm', () => {
    const result = applyRules({ arms: config.arms, role: 'writer', automation: 'nightly', rules: config.rules })
    assert.equal(result.fixed, true)
    assert.deepEqual(ids(result.main), ['claude/claude-test-1/medium'])
  })
})

test('role lists move Antigravity only for the configured roles', () => {
  const config = testConfig({
    arms: [
      { agent: 'antigravity', model: 'gemini-test', effort: 'medium' },
      { agent: 'codex', model: 'gpt-test', effort: 'medium' }
    ],
    rules: { lastResort: { writer: ['antigravity'], architect: ['antigravity'], verifier: ['antigravity'] } }
  })
  for (const role of ['writer', 'architect', 'verifier', 'reviewer', 'researcher', 'translator']) {
    const { main, lastResort } = applyRules({ ...config, role })
    if (['writer', 'architect', 'verifier'].includes(role)) {
      assert.deepEqual(main.map((arm) => arm.agent), ['codex'], role)
      assert.deepEqual(lastResort.map((arm) => arm.agent), ['antigravity'], role)
    } else {
      assert.equal(lastResort.length, 0, role)
      assert.ok(main.some((arm) => arm.agent === 'antigravity'), role)
    }
  }
})

test('status resolves localized roles before reading last-resort rules', () => {
  const config = testConfig({ rules: { lastResort: { verifier: ['gemini'] } } })
  const snap = snapshot({ config, events: [], now: NOW })
  const view = status(snap, { role: 'verificatore' })
  assert.equal(view.role, 'verifier')
  assert.deepEqual(view.lastResort, ['gemini'])
  assert.deepEqual(lastResortAgents(config.rules, 'constructor'), [])
})
