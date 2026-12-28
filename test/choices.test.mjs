// Who asked, and which launches the panel still shows. Scratch objects only: no registry file.
import { strict as assert } from 'node:assert'
import { describe, test } from 'node:test'
import { readCaller, routeCaller } from '../src/core/caller.mjs'
import { choiceBots, recentChoices, route, routeEvent, snapshot } from '../src/core/router.mjs'
import { cleanEvent } from '../src/core/store.mjs'
import { seededRandom } from '../src/core/util.mjs'
import { withRouteCaller } from '../src/worker/mcp.mjs'
import { NOW, testConfig } from './helpers.mjs'

const CHAT = '00000000-0000-4000-8000-000000000003'
const DISPATCH = 'ctx_000000000102'

describe('who asked', () => {
  test('a bot name may contain spaces; an email or a path is dropped', () => {
    const caller = readCaller('Reviewer 4', {
      ORCA_AGENT_SESSION_ID: CHAT,
      ORCA_DISPATCH_ID: DISPATCH,
      ORCA_BOT_NAME: 'Team 6'
    })
    assert.deepEqual(caller, { bot: 'Reviewer 4', chat: CHAT, dispatch: DISPATCH })
    const fromEnv = readCaller(undefined, { ORCA_BOT: 'Builder 5', ORCA_SESSION_ID: CHAT })
    assert.deepEqual(fromEnv, { bot: 'Builder 5', chat: CHAT })
    assert.deepEqual(readCaller({ bot: 'owner@example.com', chat: '/home/x/project', dispatch: 'not an id' }), {})
    const stored = cleanEvent({
      type: 'route',
      t: NOW,
      route: 'route_0000000000aa',
      arm: 'codex/gpt-test-1/high',
      bot: 'Reviewer 4',
      chat: 'owner@example.com',
      dispatch: '/tmp/arkrouter'
    })
    assert.equal(stored.bot, 'Reviewer 4')
    assert.equal(stored.chat, undefined)
    assert.equal(stored.dispatch, undefined)
    const launch = cleanEvent({ type: 'launch', t: NOW, run: 'run_0000000000aa', via: 'status', bot: 'Builder 5', owner: 'Team 6', follow: true, session: CHAT })
    assert.equal(launch.via, 'status')
    assert.equal(launch.bot, 'Builder 5')
    assert.equal(launch.owner, 'Team 6')
    assert.equal(launch.follow, true)
    assert.equal(cleanEvent({ type: 'launch', t: NOW, run: 'run_0000000000ac', owner: 'a@b.c', follow: 'yes' }).owner, undefined)
    assert.equal(cleanEvent({ type: 'launch', t: NOW, run: 'run_0000000000ab', via: 'not a via' }).via, undefined)
  })

  test('the route event keeps the caller and the same arm', () => {
    const config = testConfig()
    const result = route(snapshot({ config, events: [], quota: { readings: [] }, now: NOW }), { role: 'writer', level: 'M' }, seededRandom(1))
    const event = routeEvent(result, {}, NOW, 'route_0000000000bb', { bot: 'Team 6', chat: CHAT, dispatch: DISPATCH })
    assert.equal(event.arm, result.arm)
    assert.equal(event.code, result.code)
    assert.equal(event.bot, 'Team 6')
    assert.equal(event.chat, CHAT)
    assert.equal(event.dispatch, DISPATCH)
    assert.equal(routeEvent(result, {}, NOW, 'route_0000000000bc').bot, undefined)
  })

  test('an MCP route argument wins over the headers', () => {
    const headers = { 'x-orca-bot': 'Team 6', 'x-orca-session': CHAT, 'X-Orca-Dispatch': DISPATCH }
    const called = withRouteCaller({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'route', arguments: { role: 'writer', caller: 'Builder 5' } } }, headers)
    assert.deepEqual(called.params.arguments.caller, { bot: 'Builder 5', chat: CHAT, dispatch: DISPATCH })
    assert.equal(called.params.arguments.role, 'writer')
    assert.deepEqual(routeCaller({}, { 'x-orca-bot': 'a@b.c', 'x-orca-agent-session-id': CHAT }), { chat: CHAT })
    const other = withRouteCaller({ method: 'tools/call', params: { name: 'status', arguments: {} } }, headers)
    assert.equal(other.params.arguments.caller, undefined)
  })
})

describe('recent choices', () => {
  const routeAt = (i, bot) => ({
    type: 'route',
    t: NOW + i,
    route: `route_${i.toString(16).padStart(12, '0')}`,
    arm: 'codex/gpt-test-1/high',
    role: 'writer',
    level: 'M',
    code: 'best',
    ...(bot ? { bot } : {})
  })

  test('unrouted launches stay, linked ones do not, and older rows have no who', () => {
    const linked = { type: 'launch', t: NOW + 80, run: 'run_linked00001', agent: 'codex', bot: 'Builder 5', via: 'hook' }
    // A different agent, so the still-open codex route is not this run's route.
    const open = { type: 'launch', t: NOW + 90, run: 'run_unrouted001', agent: 'gemini', arm: 'gemini/model-c/low', bot: 'Builder 5', chat: CHAT, dispatch: DISPATCH, via: 'status' }
    const old = routeAt(1)
    const events = [old, routeAt(2, 'Reviewer 4'), linked, { type: 'link', t: NOW + 81, run: 'run_linked00001', route: old.route }, open]
    const rows = recentChoices(events, 50)
    assert.deepEqual(rows.map((row) => row.route), [open.run, routeAt(2).route, old.route])
    assert.equal(rows[0].unrouted, true)
    assert.equal(rows[0].kind, 'launch')
    assert.equal(rows[0].bot, 'Builder 5')
    assert.equal(rows[2].bot, null)
    assert.equal(rows[2].unrouted, false)
    assert.deepEqual(recentChoices(events, 50, 'Builder 5').map((row) => row.route), [open.run])
    assert.deepEqual(recentChoices(events, 50, 'all').map((row) => row.kind), ['launch', 'route', 'route'])
  })

  test('only a link hides a launch; a later route of the same agent does not', () => {
    const route = routeAt(2, 'Reviewer 4')
    const sameArm = { type: 'launch', t: NOW + 90, run: 'run_samearm0001', agent: 'codex', arm: route.arm, via: 'status', bot: 'Builder 5' }
    const laterRoute = { ...route, t: NOW + 95, route: 'route_000000000095', dispatch: DISPATCH }
    const sameDispatch = { type: 'launch', t: NOW + 91, run: 'run_samedisp001', agent: 'gemini', arm: 'gemini/model-c/low', dispatch: DISPATCH, via: 'status', bot: 'Builder 5' }
    const rows = recentChoices([route, sameArm, laterRoute, sameDispatch])
    assert.ok(rows.some((row) => row.run === sameArm.run))
    assert.ok(rows.some((row) => row.run === sameDispatch.run))
    assert.equal(rows.find((row) => row.run === sameArm.run).unrouted, true)
    assert.equal(rows.find((row) => row.run === sameArm.run).via, 'status')
    const linked = recentChoices([route, sameArm, { type: 'link', t: NOW + 96, run: sameArm.run, route: route.route }])
    assert.ok(!linked.some((row) => row.run === sameArm.run))
    const otherBot = routeAt(1, 'Team 6')
    const mine = { type: 'launch', t: NOW + 3, run: 'run_bota0000001', agent: 'codex', arm: otherBot.arm, bot: 'Builder 5', via: 'hook' }
    assert.deepEqual(recentChoices([otherBot, mine], 50, 'Builder 5').map((row) => row.run), [mine.run])
  })

  test('the workspace owner filters a launch, and a follow-up run stays off the panel', () => {
    const owned = { type: 'launch', t: NOW + 1, run: 'run_owner000001', agent: 'codex', owner: 'Team 6', via: 'status' }
    const follow = { type: 'launch', t: NOW + 2, run: 'run_follow00001', agent: 'codex', follow: true, via: 'prompt' }
    assert.equal(recentChoices([owned, follow], 50, 'Team 6')[0].run, owned.run)
    assert.equal(recentChoices([owned, follow], 50, 'Builder 5').length, 0)
    assert.deepEqual(recentChoices([owned, follow]).map((row) => row.run), [owned.run])
    assert.ok(choiceBots([owned]).includes('Team 6'))
  })

  test('fifty choices are kept, newest first', () => {
    const events = Array.from({ length: 51 }, (_, i) => routeAt(i + 1, 'Team 6'))
    const rows = recentChoices(events, 50)
    assert.equal(rows.length, 50)
    assert.equal(rows[0].route, events[50].route)
    assert.equal(rows.at(-1).route, events[1].route)
  })
})
