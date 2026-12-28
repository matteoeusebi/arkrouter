// The status bar speaks the owner's language and names pools as people say them.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { poolName, statusBarFor, systemLocale } from '../src/worker/main.mjs'

const pool = (name, state) => ({ pool: name, state, pace: null })

describe('status bar', () => {
  test('pool ids read as names', () => {
    assert.equal(poolName('credits:anthropic', 'en'), 'Anthropic API credits')
    assert.equal(poolName('credits:openai', 'it'), 'Crediti API OpenAI')
    assert.equal(poolName('antigravity:gemini'), 'Antigravity Gemini')
    assert.equal(poolName('claude'), 'Claude')
  })
  test('used up, in English and Italian', () => {
    const credits = [pool('credits:anthropic', 'blocked'), pool('claude', 'ok')]
    assert.equal(statusBarFor({ pools: credits, armsConfigured: true, locale: 'en' }).text, 'Anthropic API credits (estimate) used up')
    assert.equal(statusBarFor({ pools: credits, armsConfigured: true, locale: 'it' }).text, 'Crediti API Anthropic (stima) esauriti')
    assert.equal(statusBarFor({ pools: [pool('codex', 'blocked')], armsConfigured: true, locale: 'it' }).text, 'Codex esaurito')
    assert.match(statusBarFor({ pools: credits, armsConfigured: true, locale: 'it' }).tooltip, /Crediti API Anthropic: esaurito \(stima\)/)
  })
  test('the system language is used until the panel says otherwise', () => {
    assert.equal(systemLocale({ LANG: 'it_IT.UTF-8' }), 'it')
    assert.equal(systemLocale({ LC_ALL: 'en_US.UTF-8', LANG: 'it_IT.UTF-8' }), 'en')
  })
})
