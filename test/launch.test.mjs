// Launch hook text work: read and change agent flags safely; read task labels from a prompt.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { readLaunch, readPromptLabels, rewriteLaunch, tokenize } from '../src/core/launch.mjs'
import { testConfig } from './helpers.mjs'

const FLAGS = testConfig().agentFlags

describe('tokenize', () => {
  test('quotes and escapes', () => {
    assert.deepEqual(tokenize(`a "b c" 'd e' f\\ g`).map((t) => t.value), ['a', 'b c', 'd e', 'f g'])
  })
  test('an open quote cannot be read', () => {
    assert.equal(tokenize('codex "open'), null)
  })
})

describe('readLaunch', () => {
  test('codex model and keyed effort', () => {
    const read = readLaunch('codex -m gpt-test-1 -c model_reasoning_effort=high exec', FLAGS.codex)
    assert.equal(read.model, 'gpt-test-1')
    assert.equal(read.effort, 'high')
  })
  test('pi model with a thinking suffix', () => {
    const read = readLaunch('pi --model anthropic/claude-test-2:medium', FLAGS.pi)
    assert.equal(read.model, 'anthropic/claude-test-2')
    assert.equal(read.effort, 'medium')
  })
  test('flags before the binary are not the agent’s', () => {
    const read = readLaunch('env --model x claude --effort high', FLAGS.claude)
    assert.equal(read.model, null)
    assert.equal(read.effort, 'high')
  })
})

describe('rewriteLaunch', () => {
  test('a pin replaces another model', () => {
    const out = rewriteLaunch('codex --model gpt-test-0 exec "do it"', FLAGS.codex, { pinModel: 'gpt-test-1' })
    assert.equal(out.command, 'codex --model gpt-test-1 exec "do it"')
    assert.deepEqual(out.changes, ['model_pinned'])
  })
  test('a pin replaces an inline model', () => {
    const out = rewriteLaunch('codex --model=gpt-test-0', FLAGS.codex, { pinModel: 'gpt-test-1' })
    assert.equal(out.command, 'codex --model=gpt-test-1')
  })
  test('missing model and effort are added right after the binary', () => {
    const out = rewriteLaunch('/usr/local/bin/codex exec "x y"', FLAGS.codex, { fillModel: 'gpt-test-1', fillEffort: 'high' })
    assert.equal(out.command, '/usr/local/bin/codex --model gpt-test-1 -c model_reasoning_effort=high exec "x y"')
    const claude = rewriteLaunch('claude -p hi', FLAGS.claude, { fillModel: 'claude-test-1', fillEffort: 'medium' })
    assert.equal(claude.command, 'claude --model claude-test-1 --effort medium -p hi')
  })
  test('names already given are kept', () => {
    const command = 'claude --model claude-test-1 --effort low'
    const out = rewriteLaunch(command, FLAGS.claude, { fillModel: 'other', fillEffort: 'high' })
    assert.equal(out.command, command)
    assert.deepEqual(out.changes, [])
  })
  test('nothing changes on a line it cannot read, without the binary, or with an unsafe value', () => {
    for (const command of ['codex "open', 'node script.js --model x', 'codex exec']) {
      const out = rewriteLaunch(command, FLAGS.codex, { fillModel: command === 'codex exec' ? 'bad; rm -rf' : 'gpt-test-1' })
      assert.equal(out.command, command)
    }
  })
})

describe('readPromptLabels', () => {
  test('Italian labels and the dispatch id', () => {
    const labels = readPromptLabels('Ruolo: revisore. Sforzo: alto.\n... --task-id task_abc123 --dispatch-id ctx_def456 ...')
    assert.deepEqual(labels, { role: 'reviewer', level: 'L', effort: 'high', dispatch: 'ctx_def456', task: 'task_abc123', labelSource: 'spec' })
  })
  test('English labels with an explicit level', () => {
    const labels = readPromptLabels('**Role:** researcher. Effort: high. Level: S.')
    assert.equal(labels.role, 'researcher')
    assert.equal(labels.level, 'S')
  })
  test('no labels: writer M by default', () => {
    const labels = readPromptLabels('fix the bug')
    assert.equal(labels.role, 'writer')
    assert.equal(labels.level, 'M')
    assert.equal(labels.labelSource, 'default')
    assert.equal(readPromptLabels(undefined).role, 'writer')
  })
})
