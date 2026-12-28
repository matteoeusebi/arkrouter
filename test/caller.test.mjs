import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { attributeCaller, createBotLookup } from '../src/core/caller.mjs'

test('bot chat reads run together and cache unambiguous identities', async () => {
  let now = 0
  let lists = 0
  const resolvers = new Map()
  const lookup = createBotLookup(async ([, cmd, , name]) => {
    if (cmd === 'list') {
      lists++
      return { bots: [{ name: 'First' }, { name: 'Second' }, { name: 'Failed' }] }
    }
    if (name === 'Failed') throw new Error('offline')
    return new Promise((resolve) => resolvers.set(name, resolve))
  }, () => now)
  const fetch = lookup()
  assert.equal(lookup(), fetch)
  await new Promise(setImmediate)
  assert.deepEqual([...resolvers.keys()], ['First', 'Second'])
  resolvers.get('First')({ chats: [{ id: 'only-first' }, { id: 'shared' }] })
  resolvers.get('Second')({ chats: [{ id: 'shared' }] })
  assert.deepEqual(await fetch, new Map([['only-first', 'First'], ['shared', null]]))
  assert.equal(lookup(), fetch)

  now += 60_000
  const refreshed = lookup()
  assert.notEqual(refreshed, fetch)
  await new Promise(setImmediate)
  resolvers.get('First')({ chats: [] })
  resolvers.get('Second')({ chats: [] })
  assert.deepEqual(await refreshed, new Map())
  assert.equal(lists, 2)
})

test('one deadline covers the bot list and all chat reads and aborts a hung read', async () => {
  const signals = []
  const lookup = createBotLookup(async ([, cmd], signal) => {
    signals.push(signal)
    if (cmd === 'list') return { bots: [{ name: 'Hung' }] }
    return new Promise(() => {})
  }, Date.now, 25)
  assert.deepEqual(await lookup(), new Map())
  assert.equal(signals.length, 2)
  assert.equal(signals[0], signals[1])
  assert.equal(signals[1].aborted, true)
})

test('a failed bot list is cached and a short caller deadline keeps the chat', async () => {
  const lookup = createBotLookup(async () => { throw new Error('offline') })
  const fetch = lookup()
  assert.deepEqual(await fetch, new Map())
  assert.equal(lookup(), fetch)
  const caller = { chat: 'asker' }
  assert.equal(await attributeCaller(caller, () => new Promise(() => {}), 25), caller)
})
