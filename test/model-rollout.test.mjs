import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { main, parseArgs } from '../bin/arkrouter.mjs'
import { createModelLookup } from '../src/core/model-availability.mjs'
import { ASTRA, FABLE, SOL } from '../src/core/model-policy.mjs'
import { reading } from '../src/core/quota.mjs'
import { bestArmFor, formatRoute, route, snapshot } from '../src/core/router.mjs'
import { DAY, HOUR, MINUTE, seededRandom } from '../src/core/util.mjs'
import { createWorker } from '../src/worker/main.mjs'
import { TOOLS } from '../src/worker/mcp.mjs'
import { NOW, runEvents, tempDir, testConfig } from './helpers.mjs'

const OPUS = 'claude-opus-5-5'
const sol = { agent: 'codex', model: SOL, effort: 'medium' }
const opus = { agent: 'claude', model: OPUS, effort: 'high' }
const rules = { pins: { codex: { model: SOL } } }
const plan = (config, modelAvailability, input, events = []) =>
  route(snapshot({ config, events, now: NOW, modelAvailability }), input, seededRandom(1))

test('model lists use exact ids, cache across instances and refresh after an hour', async () => {
  const config = testConfig({ arms: [sol, opus] })
  const tmp = tempDir()
  let now = NOW
  const calls = []
  const models = { claude: [{ id: FABLE, efforts: [] }] }
  let codex = ['gpt-6.2-astra', 'gpt-6-astra']
  const read = async (agent) => {
    calls.push(agent)
    return agent === 'codex' ? codex : [FABLE]
  }
  try {
    const options = { read, clock: () => now, directory: tmp.dir }
    const lookup = createModelLookup(options)
    assert.deepEqual(await Promise.all([lookup(config), lookup(config)]), [
      { codex: false, claude: true, models }, { codex: false, claude: true, models }
    ])
    assert.equal(calls.length, 2)
    assert.deepEqual(await createModelLookup(options)(config), { codex: false, claude: true, models })
    assert.equal(calls.length, 2)
    now += HOUR
    codex = [ASTRA]
    assert.deepEqual(await lookup(config), { codex: true, claude: true, models })
    assert.equal(calls.length, 4)
  } finally {
    tmp.cleanup()
  }
})

test('an unavailable Codex catalogue keeps Sol and an absent Claude catalogue permits Fable', async () => {
  const config = testConfig({ arms: [sol, opus] })
  const lookup = createModelLookup({ read: async (agent) => {
    if (agent === 'codex') throw new Error('offline')
    return []
  } })
  assert.deepEqual(await lookup(config), { codex: false, claude: true, models: {} })
})

test('Astra replaces the Sol pin for the permitted roles and reports the fallback', () => {
  const config = testConfig({
    arms: [sol, { ...sol, effort: 'high' }], rules,
    learning: { probationReviews: 0 },
    order: [`codex/${ASTRA}/medium`]
  })
  for (const role of ['writer', 'reviewer', 'verifier', 'researcher']) {
    const input = { role, level: 'M' }
    const fallback = plan(config, { codex: false }, input)
    assert.equal(fallback.model, SOL)
    assert.match(formatRoute(fallback), /gpt-6\.3-astra unavailable in Orca: Codex falls back to gpt-6\.2-sol/)
    const available = plan(config, { codex: true }, input)
    assert.equal(available.model, ASTRA)
    assert.deepEqual(available.candidates.map((candidate) => candidate.arm).sort(),
      [`codex/${ASTRA}/high`, `codex/${ASTRA}/medium`])
    assert.match(available.score, /0\.50 \(0 runs.*no data yet/)
    assert.equal(available.secondCheck, role === 'reviewer' || role === 'verifier')
  }
  for (const role of ['architect', 'translator']) {
    assert.equal(plan(config, { codex: true }, { role, level: 'L' }).model, SOL)
  }
})

test('an owner-fixed Sol automation remains fixed when Astra is listed', () => {
  const config = testConfig({
    arms: [sol],
    rules: { ...rules, fixed: [{ automation: 'owner-job', arm: `codex/${SOL}/medium` }] }
  })
  const result = plan(config, { codex: true }, { role: 'writer', level: 'M', automation: 'owner-job' })
  assert.equal(result.model, SOL)
  assert.equal(result.code, 'pinned')
})

test('Fable is eligible for level L or an escalation above Opus high', () => {
  const fable = { ...opus, model: FABLE }
  const onlyFable = testConfig({ arms: [fable], learning: { probationReviews: 0 } })
  const review = plan(onlyFable, { claude: true }, { role: 'reviewer', level: 'L' })
  assert.equal(review.model, FABLE)
  assert.equal(review.secondCheck, true)
  assert.throws(() => plan(onlyFable, { claude: false }, { role: 'writer', level: 'L' }), /unavailable in Orca/)
  assert.throws(() => plan(onlyFable, { claude: true }, { role: 'writer', level: 'M' }), { code: 'no_allowed_arm' })

  const config = testConfig({ arms: [opus] })
  const events = runEvents({ run: 'r-opus', dispatch: 'ctx_opus', arm: `claude/${OPUS}/high`, outcome: 'failure' })
  const rework = { role: 'writer', level: 'M', reworkOf: 'ctx_opus' }
  assert.equal(plan(config, { claude: true }, rework, events).model, OPUS)
  const retry = plan(config, { claude: true }, { role: 'writer', level: 'M', retryOf: 'ctx_opus' }, events)
  assert.equal(retry.model, FABLE)
  assert.equal(retry.code, 'escalated')
  assert.equal(plan(config, { claude: false }, { role: 'writer', level: 'M', retryOf: 'ctx_opus' }, events).model, OPUS)
  const later = [...events, { type: 'route', t: NOW - 1, route: 'route_prior_rework', reworkOf: 'ctx_opus' }]
  assert.equal(plan(config, { claude: true }, rework, later).model, FABLE)
  assert.equal(bestArmFor(snapshot({ config: onlyFable, events: [], now: NOW }), 'claude'), null)
})

const grok = { agent: 'grok', model: 'grok-4.7', effort: 'medium' }
const opusArm = { agent: 'claude', model: OPUS, effort: 'high' }
const weekly = (pool, used) => reading({ pool, window: 'weekly', used, resetsAt: NOW + 3 * DAY, windowMs: 7 * DAY, updatedAt: NOW - MINUTE, source: 'orca' })
const securityCatalog = () => testConfig({
  arms: [sol, { ...sol, effort: 'high' }, opusArm, { ...opusArm, effort: 'medium' }, grok],
  rules,
  learning: { probationReviews: 0 },
  order: [`codex/${ASTRA}/medium`]
})
const noAstra = (result) => {
  assert.notEqual(result.model, ASTRA)
  assert.ok(result.candidates.every((candidate) => !candidate.arm.includes(ASTRA)))
  assert.match(formatRoute(result), /gpt-6\.3-astra excluded: security work is not sent to Astra/)
  assert.doesNotMatch(formatRoute(result), /codex\/gpt-6\.3-astra/)
}

test('a security reviewer or verifier prefers Opus and never offers Astra', () => {
  const config = securityCatalog()
  const open = { codex: true, claude: true }
  for (const role of ['reviewer', 'verifier']) {
    const result = plan(config, open, { role, level: 'M', security: true })
    assert.equal(result.agent, 'claude')
    assert.equal(result.model, OPUS)
    noAstra(result)
    assert.ok(result.candidates.every((candidate) => candidate.arm.startsWith(`claude/${OPUS}/`)))
  }
  const ordinary = plan(config, open, { role: 'reviewer', level: 'M' })
  assert.ok(ordinary.candidates.some((candidate) => candidate.arm.includes(ASTRA)))
  assert.doesNotMatch(formatRoute(ordinary), /security work is not sent to Astra/)
  const writer = plan(config, open, { role: 'writer', level: 'M', security: true })
  assert.ok(writer.candidates.some((candidate) => candidate.arm.includes(ASTRA)))
  assert.doesNotMatch(formatRoute(writer), /security work is not sent to Astra/)
  assert.equal(parseArgs(['route', '--role', 'reviewer', '--security']).security, true)
  assert.equal(TOOLS.find((tool) => tool.name === 'route').inputSchema.properties.security.type, 'boolean')
})

test('security work keeps Claude when it is only ahead of pace, and leaves Astra out when Claude is stopped or unavailable', () => {
  const config = securityCatalog()
  const open = { codex: true, claude: true }
  const ask = { role: 'reviewer', level: 'M', security: true }
  const withQuota = (readings, input = ask) => route(
    snapshot({ config, events: [], quota: { readings }, now: NOW, modelAvailability: open }),
    input,
    seededRandom(1)
  )
  const stopped = withQuota([weekly('claude', 96), weekly('codex', 20), weekly('grok', 20)])
  assert.notEqual(stopped.agent, 'claude')
  assert.ok(['codex', 'grok'].includes(stopped.agent))
  noAstra(stopped)
  const ahead = withQuota([weekly('claude', 80), weekly('codex', 57), weekly('grok', 57)])
  assert.equal(ahead.agent, 'claude')
  assert.equal(ahead.model, OPUS)
  assert.ok(!ahead.paceDeferred.includes('claude'))
  noAstra(ahead)
  const ordinaryAhead = withQuota([weekly('claude', 80), weekly('codex', 57), weekly('grok', 57)], { role: 'reviewer', level: 'M' })
  assert.notEqual(ordinaryAhead.agent, 'claude')
  assert.ok(ordinaryAhead.paceDeferred.includes('claude'))
  const missing = plan(config, { codex: true, claude: false }, ask)
  assert.notEqual(missing.agent, 'claude')
  noAstra(missing)
  assert.match(formatRoute(missing), /Claude unavailable in Orca: security work uses another family/)
  const writtenByClaude = plan(config, open, { ...ask, role: 'verifier', writer: `claude/${OPUS}/high` })
  assert.notEqual(writtenByClaude.agent, 'claude')
  assert.ok(['codex', 'grok'].includes(writtenByClaude.agent))
  if (writtenByClaude.agent === 'codex') assert.equal(writtenByClaude.model, SOL)
  noAstra(writtenByClaude)
})

test('a security check names a Claude author and then uses Grok or Sol', () => {
  const config = securityCatalog()
  const open = { codex: true, claude: true }
  const result = plan(config, open, { role: 'verifier', level: 'M', security: true, author: 'claude' })
  assert.notEqual(result.agent, 'claude')
  assert.ok(['codex', 'grok'].includes(result.agent))
  if (result.agent === 'codex') assert.equal(result.model, SOL)
  noAstra(result)
  assert.match(formatRoute(result), /author is claude: not the anthropic family/)
  assert.throws(() => plan(config, open, { role: 'reviewer', level: 'M', security: true, author: 'astra' }), { code: 'bad_input' })
  assert.equal(parseArgs(['route', '--role', 'verifier', '--security', '--author', 'claude']).author, 'claude')
  assert.equal(parseArgs(['route', '--role', 'reviewer', '--size', 'M', '--security']).size, 'M')
  assert.equal(TOOLS.find((tool) => tool.name === 'route').inputSchema.properties.author.type, 'string')
  const ignored = plan(config, open, { role: 'writer', level: 'M', security: true, author: 'claude' })
  assert.ok(ignored.candidates.some((candidate) => candidate.arm.includes(ASTRA)))
})

test('CLI and MCP security flags reach the same exclusion', async () => {
  const tmp = tempDir()
  const arms = [sol, opusArm, grok]
  tmp.write('config.json', { arms, rules, sources: { orca: false, agyUsage: false, claudeCache: false, codexLogs: false, piLogs: false }, history: { orcaDb: 'off' }, learning: { probationReviews: 0 } })
  const worker = createWorker(
    { hooks: { on() {} }, events: { on() {} }, panels: { handle() {} }, host: { call: async () => ({}) }, storage: { get: async () => null, set: async () => {} }, log() {} },
    { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off' },
    { lookupModels: async () => ({ codex: true, claude: true }) }
  )
  try {
    await worker.ready
    const mcp = await worker.tools.route({ role: 'reviewer', level: 'M', security: true, dryRun: true })
    noAstra(mcp.data)
    assert.equal(mcp.data.model, OPUS)
    const out = []
    const code = await main(
      ['route', '--role', 'verifier', '--level', 'M', '--security', '--dry-run', '--no-live', '--json'],
      { out: (text) => out.push(text), err: (text) => { throw new Error(text) } },
      { ARKROUTER_HOME: tmp.dir },
      { lookupModels: async () => ({ codex: true, claude: true }) }
    )
    assert.equal(code, 0)
    const cli = JSON.parse(out.join('\n'))
    noAstra(cli)
    assert.equal(cli.model, OPUS)
    const authorOut = []
    const authorCode = await main(
      ['route', '--role', 'reviewer', '--level', 'M', '--security', '--author', 'claude', '--dry-run', '--no-live', '--json'],
      { out: (text) => authorOut.push(text), err: (text) => { throw new Error(text) } },
      { ARKROUTER_HOME: tmp.dir },
      { lookupModels: async () => ({ codex: true, claude: true }) }
    )
    assert.equal(authorCode, 0)
    const authored = JSON.parse(authorOut.join('\n'))
    noAstra(authored)
    assert.notEqual(authored.agent, 'claude')
    if (authored.agent === 'codex') assert.equal(authored.model, SOL)
    const mcpAuthor = await worker.tools.route({ role: 'verifier', level: 'M', security: true, author: 'claude', dryRun: true })
    noAstra(mcpAuthor.data)
    assert.notEqual(mcpAuthor.data.agent, 'claude')
  } finally {
    await worker.stop()
    tmp.cleanup()
  }
})
