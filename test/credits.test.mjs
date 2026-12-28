// API credits through pi: who can spend them, when they renew, and which rules follow the model.
import { strict as assert } from 'node:assert'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { main } from '../bin/arkrouter.mjs'
import { familyOf } from '../src/core/arms.mjs'
import { normalizeConfig } from '../src/core/config.mjs'
import { askModel, CHECK_DAYS, creditCode, creditReason, readPiAnswer } from '../src/core/credits.mjs'
import { creditReadings, creditWindow, describePool, rebudgetCredits } from '../src/core/quota.mjs'
import { bestArmFor, formatRoute, formatStatus, route, snapshot, status } from '../src/core/router.mjs'
import { DAY, HOUR, seededRandom } from '../src/core/util.mjs'
import { NO_SOURCES, NOW, OWNER_DEPS, tempDir, testConfig } from './helpers.mjs'

const NEON = 'google/gemini-4-neon'
const HYDROGEN = 'google/gemini-4-hydrogen'
const OPUS = 'anthropic/claude-opus-5-6'
const ASTRA = 'openai/gpt-6.3-astra'
const pi = (model, effort = 'medium') => ({ agent: 'pi', model, effort, cost: 3 })
const credits = { anthropic: 200, openai: 100, google: 40 }
const failed = (model, code, age = HOUR) => ({ type: 'credit', t: NOW - age, model, ok: false, code })
const passed = (model, age = HOUR) => ({ type: 'credit', t: NOW - age, model, ok: true, code: 'ok' })
const snap = (arms, events = [], extra = {}) => {
  const config = testConfig({ arms, credits, ...extra.config })
  return snapshot({ config, events, now: NOW, quota: { readings: creditReadings(extra.spent ?? {}, config.credits, NOW) }, modelAvailability: extra.models ? { models: { pi: extra.models.map((id) => ({ id, efforts: [] })) } } : {} })
}
const pick = (s, input = {}) => route(s, { role: 'writer', level: 'M', dryRun: true, ...input }, seededRandom(1))
const pool = (s, name) => s.poolByName.get(`credits:${name}`)

describe('a model its account cannot use', () => {
  test('is never offered, and the reason is shown', () => {
    const s = snap([pi(NEON), pi(OPUS)], [failed(NEON, 'free-tier')])
    const result = pick(s)
    assert.equal(result.model, OPUS)
    assert.match(formatRoute(result), /note: google\/gemini-4-neon left out: free-tier key, the credits cannot be spent/)
    assert.equal(status(s).arms.find((arm) => arm.model === NEON).status, 'unavailable')
    assert.equal(bestArmFor(snap([pi(NEON), pi(HYDROGEN)], [failed(NEON, 'no-model')]), 'pi').model, HYDROGEN)
  })
  test('"use first" shows only while some arm can spend the pool', () => {
    const open = snap([pi(NEON), pi(HYDROGEN)], [failed(NEON, 'no-model')])
    assert.match(describePool(pool(open, 'google'), NOW), /behind pace, use first/)
    // Hydrogen answers, but on the same free-tier key: it spends no credits.
    const closed = snap([pi(NEON), pi(HYDROGEN), pi(OPUS)], [failed(NEON, 'free-tier'), passed(HYDROGEN, 0)])
    assert.equal(pool(closed, 'google').state, 'unusable')
    assert.match(describePool(pool(closed, 'google'), NOW), /not usable, free-tier key/)
    assert.match(describePool(pool(closed, 'openai'), NOW), /not usable, no arm uses these credits/)
  })
  test('comes back after a check that passes, or when the result is too old', () => {
    assert.equal(pick(snap([pi(NEON)], [failed(NEON, 'free-tier', 2 * HOUR), passed(NEON)])).model, NEON)
    assert.equal(pick(snap([pi(NEON)], [failed(NEON, 'free-tier', (CHECK_DAYS + 1) * DAY)])).model, NEON)
    assert.throws(() => pick(snap([pi(NEON)], [failed(NEON, 'free-tier')])), /No arm passes/)
  })
  test('a billing, key or free-tier failure closes the whole provider; a missing model only itself', () => {
    const arms = [pi(NEON), pi(HYDROGEN), pi(OPUS)]
    assert.deepEqual([...snap(arms, [failed(NEON, 'billing')]).unavailable.keys()].length, 2)
    assert.deepEqual([...snap(arms, [failed(NEON, 'free-tier'), passed(HYDROGEN, 0)]).unavailable.keys()].length, 2)
    assert.deepEqual([...snap(arms, [failed(NEON, 'no-model')]).unavailable.keys()].length, 1)
    assert.deepEqual([...snap(arms, [failed(NEON, 'billing', 2 * HOUR), passed(HYDROGEN)]).unavailable.keys()], [`pi/${NEON}/medium`])
  })
  test('a model Orca no longer lists for pi is out; an empty list proves nothing', () => {
    assert.equal(pick(snap([pi(ASTRA), pi(OPUS)], [], { models: [OPUS] })).model, OPUS)
    assert.equal(snap([pi(ASTRA)], [], { models: [] }).unavailable.size, 0)
  })
  test('a spent budget stays stopped whatever the check says', () => {
    const s = snap([pi(OPUS), pi(HYDROGEN)], [passed(OPUS)], { spent: { anthropic: 220 } })
    assert.equal(pool(s, 'anthropic').state, 'blocked')
    assert.equal(pick(s).model, HYDROGEN)
  })
})

describe('rules that follow the model through pi', () => {
  test('families: pi arms count as Claude, GPT and Gemini', () => {
    assert.deepEqual([OPUS, ASTRA, NEON].map((model) => familyOf(pi(model))), ['anthropic', 'openai', 'google'])
    for (const [writer, banned] of [['claude/claude-opus-5-6/high', OPUS], ['codex/gpt-6.2-sol/high', ASTRA], ['antigravity/gemini-4-neon/medium', NEON]]) {
      const result = pick(snap([pi(OPUS), pi(ASTRA), pi(NEON)]), { role: 'reviewer', writer })
      assert.ok(result.candidates.length === 2 && result.candidates.every((arm) => !arm.arm.includes(banned)), writer)
    }
  })
  test('security work never goes to Astra through pi, and other roles keep the Astra rule', () => {
    const s = snap([pi(ASTRA), pi(HYDROGEN)])
    assert.deepEqual(pick(s, { role: 'reviewer', security: true }).candidates.map((arm) => arm.arm), [`pi/${HYDROGEN}/medium`])
    assert.equal(pick(s, { role: 'architect' }).model, HYDROGEN)
  })
  test('newer versions move pi arms too', () => {
    const s = snap([pi('anthropic/claude-opus-5-5')], [], { models: ['anthropic/claude-opus-5-5', OPUS] })
    assert.equal(pick(s).model, OPUS)
  })
})

describe('renewal day', () => {
  const day = (text) => Date.parse(`${text}T00:00:00Z`)
  const bounds = (renewsOn, now) => Object.values(creditWindow({ budget: 1, renewsOn }, day(now))).map((t) => new Date(t).toISOString().slice(0, 10))
  test('counts from the last renewal, also in short months and over the new year', () => {
    assert.deepEqual(bounds(15, '2026-12-23'), ['2026-12-15', '2027-01-15'])
    assert.deepEqual(bounds(15, '2026-12-14'), ['2026-11-15', '2026-12-15'])
    assert.deepEqual(bounds(28, '2027-01-05'), ['2026-12-28', '2027-01-28'])
    assert.deepEqual(bounds(31, '2027-02-27'), ['2027-01-31', '2027-02-28'])
    assert.deepEqual(bounds(31, '2027-02-28'), ['2027-02-28', '2027-03-31'])
    assert.deepEqual(bounds(30, '2028-02-29'), ['2028-02-29', '2028-03-30'])
    assert.deepEqual(bounds(undefined, '2026-12-23'), ['2026-12-01', '2027-01-01'])
  })
  test('a plain number still means the 1st, and a bad day is reported', () => {
    const { config, errors } = normalizeConfig({ credits: { a: 200, b: { budget: 100, renewsOn: 15 }, c: { budget: 40 }, d: { budget: 5, renewsOn: 32 }, e: { renewsOn: 3 } } }, '/home/test')
    assert.deepEqual(config.credits, { a: 200, b: { budget: 100, renewsOn: 15 }, c: 40, d: 5 })
    assert.equal(errors.length, 2)
    assert.deepEqual(normalizeConfig({ credits: config.credits }, '/home/test').config.credits, config.credits)
  })
  test('pace, pause and the shown date follow it', () => {
    const at = (plan) => {
      const s = snap([pi(OPUS)], [], { config: { credits: { anthropic: plan } }, spent: { anthropic: 80 } })
      return [pool(s, 'anthropic').state, describePool(pool(s, 'anthropic'), NOW), status(s).pools[0].windows[0].renewsAt]
    }
    const [first, line] = at(200)
    assert.equal(first, 'paused')
    assert.match(line, /\(80 of 200, estimate from local logs, renewal day not set, 1st assumed\)/)
    const [later, text, renewsAt] = at({ budget: 200, renewsOn: 15 })
    assert.equal(later, 'behind')
    assert.match(text, /\(80 of 200, estimate from local logs, renews 2026-12-15\)/)
    assert.equal(renewsAt, day('2026-12-15'))
    const readings = creditReadings({ a: 50 }, { a: { budget: 100, renewsOn: 15 } }, NOW)
    assert.equal(rebudgetCredits(readings, { a: { budget: 100, renewsOn: 15 } }, { a: 200 })[0].used, 25)
  })
})

describe('credit amounts are an estimate', () => {
  const both = (plan, spent) => {
    const s = snap([pi(OPUS), pi(HYDROGEN)], [], { config: { credits: { anthropic: plan, google: 40 } }, spent: { anthropic: spent } })
    return ['en', 'it'].map((locale) => ({
      status: formatStatus(status(s, { locale }), locale), route: formatRoute(pick(s, { locale }), locale), state: pool(s, 'anthropic').state
    }))
  }
  test('with no renewal day, neither status nor a route states a spent budget as a fact, and the pool stays stopped', () => {
    const [en, it] = both(200, 220)
    assert.equal(en.state, 'blocked')
    for (const text of [en.status, en.route]) {
      assert.match(text, /alert: anthropic API credits: monthly budget reached by estimate, 110% \(220 of 200, estimate from local logs, renewal day not set, 1st assumed\)/)
      assert.doesNotMatch(text, /budget is spent|exhausted/)
    }
    for (const text of [it.status, it.route]) assert.match(text, /crediti API anthropic: budget del mese raggiunto secondo la stima, 110% \(220 su 200, stima dai log locali, giorno di rinnovo non impostato, si assume il 1°\)/)
    assert.match(en.status, /credits:anthropic .*\): stopped by this estimate/)
    assert.match(it.status, /credits:anthropic .*\(220 su 200, stima dai log locali, .*\): fermato da questa stima/)
    assert.match(en.status, /claude-opus-5-6\/medium .*stopped by estimate/)
    assert.match(it.status, /claude-opus-5-6\/medium .*fermo per la stima/)
    assert.match(en.route, /quota: credits:google .*0 of 40, estimate from local logs/)
    assert.match(it.route, /quota: credits:google .*0 su 40, stima dai log locali/)
  })
  test('with a renewal day it is still an estimate, and nothing is assumed', () => {
    const [en, it] = both({ budget: 200, renewsOn: 9 }, 220)
    assert.match(en.status, /reached by estimate, 110% \(220 of 200, estimate from local logs\)/)
    assert.match(it.status, /220 su 200, stima dai log locali, rinnovo 2027-01-09/)
  })
})

describe('credits check', () => {
  const google = (extra) => JSON.stringify({ error: { message: `{"error":{"code":429,"message":"You exceeded your current quota, please check your plan and billing details. ${extra}"}}` } })
  test('reads the provider\'s message as a code', () => {
    for (const [text, code] of [
      [google('Quota exceeded for metric: generate_content_free_tier_requests, limit: 0'), 'free-tier'], [google('Please retry in 12s'), 'busy'],
      ['429 You exceeded your current quota. type: insufficient_quota', 'billing'], ['Your credit balance is too low to access the API', 'billing'],
      ['401 Incorrect API key provided: sk-abc', 'key'], ['404 model_not_found', 'no-model'], ['503 high demand', 'busy'], ['529 Overloaded', 'busy'], ['socket hang up', 'error'], [undefined, 'error']
    ]) assert.equal(creditCode(text), code, text)
    for (const code of ['free-tier', 'billing', 'key', 'no-arm']) assert.notEqual(creditReason(code), creditReason(code, 'it'))
    assert.equal(readPiAnswer(''), 'error')
  })

  const SECRET = 'sk-secret-123'
  function setup() {
    const tmp = tempDir()
    tmp.write('config.json', { arms: [pi(NEON), pi(HYDROGEN), pi(ASTRA), pi('openai/gpt-6.2-sol', 'high'), pi('openai/gpt-6.2-sol')], credits, history: { orcaDb: 'off' }, sources: NO_SOURCES })
    const bin = path.join(tmp.dir, 'pi')
    const calls = path.join(tmp.dir, 'calls')
    // Neon is on the free tier, Hydrogen is busy, Astra's key is refused with the key in the text.
    writeFileSync(bin, `#!${process.execPath}
const model = process.argv[process.argv.indexOf('--model') + 1]
require('fs').appendFileSync(${JSON.stringify(calls)}, model + '\\n')
const text = { '${NEON}': 'free_tier limit: 0', '${HYDROGEN}': '503', '${ASTRA}': '404 model_not_found for ${SECRET}' }[model]
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: text ? 'error' : 'stop', errorMessage: text } }))
`)
    chmodSync(bin, 0o755)
    const run = async (...argv) => {
      const out = []
      const code = await main(argv, { out: (text) => out.push(text), err: (text) => out.push(text) }, { ARKROUTER_HOME: tmp.dir },
        { ...OWNER_DEPS, lookupModels: async () => ({}), askModel: (model) => askModel(model, { bin }) })
      return { code, text: out.join('\n') }
    }
    const read = (file) => { try { return readFileSync(file, 'utf8') } catch { return '' } }
    return { ...tmp, run, calls: () => read(calls).trim().split('\n').filter(Boolean).sort(), log: () => read(path.join(tmp.dir, 'events.jsonl')) }
  }
  test('asks each model once, logs what is certain, and never shows the provider\'s text', async () => {
    const t = setup()
    try {
      const { code, text } = await t.run('credits', 'check', '--lang', 'en')
      assert.equal(code, 0)
      assert.deepEqual(t.calls(), [HYDROGEN, NEON, 'openai/gpt-6.2-sol', ASTRA])
      assert.match(text, /gemini-4-neon +free-tier key/)
      assert.match(text, /gemini-4-hydrogen +busy/)
      assert.match(text, /gpt-6\.2-sol +answers/)
      assert.ok(!text.includes(SECRET) && !t.log().includes(SECRET))
      assert.doesNotMatch(t.log(), /hydrogen/)
      assert.match((await t.run('credits', '--lang', 'it')).text, /gemini-4-neon +chiave del piano gratuito.*\(20\d\d-/)
      assert.equal(t.calls().length, 4, 'showing the results calls nobody')
      assert.match((await t.run('route', '--role', 'writer', '--level', 'M', '--dry-run', '--no-live')).text, /gemini-4-neon left out/)
      assert.equal(t.calls().length, 4, 'a route never calls a provider')
    } finally { t.cleanup() }
  })
  test('--dry-run and --provider, and a spent budget is not touched', async () => {
    const t = setup()
    try {
      await t.run('credits', 'check', '--dry-run')
      assert.deepEqual(t.calls(), [])
      t.write('quota.json', { at: Date.now(), readings: creditReadings({ openai: 110 }, credits, Date.now()) })
      assert.match((await t.run('credits', 'check', '--lang', 'en')).text, /gpt-6\.3-astra +not checked: budget reached by estimate/)
      assert.deepEqual(t.calls(), [HYDROGEN, NEON])
      assert.equal((await t.run('credits', 'check', '--provider', 'nobody')).code, 2)
      assert.equal((await t.run('credits', 'chek')).code, 2)
    } finally { t.cleanup() }
  })
  const started = (arm, pool) => JSON.stringify({ type: 'start', t: Date.now() - 1000, route: 'route_aaaaaaaaaaaa', dispatch: 'ctx_1', status: 'started', arm, pool }) + '\n'
  for (const [message, code] of [
    ['429 generate_content_free_tier_requests', 'free-tier'], ['Not available on free-tier', 'free-tier'], ['402 Payment Required: credit balance too low', 'billing'],
    ['401 Unauthorized: invalid api key', 'key'], ['403 permission denied', 'key'], ['404 model_not_found', 'no-model']
  ]) test(`record --limit "${message}" closes the pi model and pauses no pool`, async () => {
    const t = setup()
    try {
      t.write('events.jsonl', started(`pi/${NEON}/medium`, 'credits:google'))
      assert.match((await t.run('record', 'ctx_1', '--limit', message)).text, /gemini-4-neon left out of the routes/)
      const event = JSON.parse(t.log().trim().split('\n').at(-1))
      assert.deepEqual([event.type, event.model, event.code], ['credit', NEON, code])
      assert.doesNotMatch(t.log(), /"kind":"limit"/)
    } finally { t.cleanup() }
  })
  test('the same messages never pause a subscription, and a real limit still pauses the pi pool', async () => {
    const t = setup()
    try {
      t.write('events.jsonl', started('codex/gpt-test-1/high', 'codex'))
      for (const message of ['401 Unauthorized', 'free_tier', 'insufficient_quota', '404 model_not_found']) {
        const { code, text } = await t.run('record', 'ctx_1', '--limit', message)
        assert.equal(code, 2, message)
        assert.match(text, /does not read as a usage limit/)
      }
      assert.doesNotMatch(t.log(), /"type":"(?:credit|record)"/)
      t.write('events.jsonl', started(`pi/${NEON}/medium`, 'credits:google'))
      assert.match((await t.run('record', 'ctx_1', '--limit', 'rate limit, try again in 20 minutes')).text, /paused credits:google/)
      assert.match((await t.run('record', 'credits:openai', '--limit', '401 invalid api key')).text, /paused credits:openai/)
    } finally { t.cleanup() }
  })
})
