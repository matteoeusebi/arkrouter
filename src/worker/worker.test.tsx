// The worker inside a stand-in Orca: hooks must change only what they should and never refuse.
// Runs under `orca plugin test` (it needs orca/testing). Data goes to a temporary folder.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, beforeEach, describe, mountWorker, test } from 'orca/testing'
import { BENCHMARK_PROMPT_MARKER } from '../core/link.mjs'
import { DAY } from '../core/util.mjs'
import * as workerModule from '../worker/main.mjs'
import { ARMS, NO_SOURCES, tempDir } from '../../test/helpers.mjs'

let tmp
let worker

async function start(config = {}, seed = [], fixture = tempDir()) {
  tmp = fixture
  if (seed.length) writeFileSync(path.join(tmp.dir, 'events.jsonl'), seed.map((event) => JSON.stringify({ v: 1, ...event })).join('\n') + '\n')
  writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' }, rules: { pins: { codex: { model: 'gpt-test-1' } } }, ...config }))
  process.env.ARKROUTER_HOME = tmp.dir
  process.env.ARKROUTER_MCP = 'off'
  if (process.env.ARKROUTER_WORKTREE_PS == null) process.env.ARKROUTER_WORKTREE_PS = 'off'
  worker = await mountWorker(workerModule)
  // Ready once the first scores are built: the status bar is updated then.
  for (let i = 0; i < 100 && !worker.host.callsOf('statusBar.update').length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
}

async function events() {
  await new Promise((resolve) => setTimeout(resolve, 50))
  try {
    return readFileSync(path.join(tmp.dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

const launch = (command, extra = {}) => ({ agent: 'codex', workspaceId: 'w1', workspaceKind: 'worktree', terminalId: 't1', command, env: {}, ...extra })

/** One row of `agents.list`. `title` is required by the host schema and is never stored. */
function listed(terminalId, sessionId, agent = 'codex') {
  return {
    agents: [{ terminalId, title: null, agent, state: 'working', stateStartedAt: Date.now(), sessionId }]
  }
}

function working(terminalId, sessionId, extra = {}) {
  return {
    workspaceId: 'w1',
    paneKey: 'pane-1',
    terminalId,
    sessionId,
    state: 'working',
    receivedAt: Date.now(),
    mainAgent: { state: 'working', stateStartedAt: Date.now() },
    ...extra
  }
}

describe('worker', () => {
  beforeEach(() => {
    tmp = null
    worker = null
    process.env.ARKROUTER_SESSION_ARMS = 'off'
  })
  afterEach(async () => {
    await worker?.deactivate()
    tmp?.cleanup()
    delete process.env.ARKROUTER_HOME
    delete process.env.ARKROUTER_MCP
    delete process.env.ARKROUTER_WORKTREE_PS
    delete process.env.ARKROUTER_READ_DELAY_MS
    delete process.env.ARKROUTER_SESSION_ARMS
    delete process.env.ARKROUTER_SESSION_DB
    delete process.env.ORCA_CLI_COMMAND
  })

  test('the launch hook applies a pin, fills the effort and tags the run', async () => {
    await start()
    const decision = await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-0 exec'))
    assert.equal(decision.kind, 'continue')
    assert.equal(decision.event.command, 'codex -c model_reasoning_effort=high --model gpt-test-1 exec')
    assert.match(decision.event.env.ARKROUTER_RUN_ID, /^run_/)
    let logged
    for (let i = 0; !logged && i < 40; i++) logged = (await events()).find((event) => event.type === 'launch')
    assert.equal(logged.arm, 'codex/gpt-test-1/high')
    assert.equal(worker.refusals.length, 0)
  })

  test('an unknown agent or a garbled event passes unchanged', async () => {
    await start()
    const other = await worker.hooks.fire('agent.launch.before', launch('opencode run', { agent: 'opencode' }))
    assert.equal(other.kind, 'continue')
    assert.equal(other.event.command, 'opencode run')
    const open = await worker.hooks.fire('agent.launch.before', launch('codex "open'))
    assert.equal(open.kind, 'continue')
    assert.equal(open.event.command, 'codex "open')
  })

  test('a broken config still lets every launch go', async () => {
    tmp = tempDir()
    writeFileSync(path.join(tmp.dir, 'config.json'), '{ not json')
    process.env.ARKROUTER_HOME = tmp.dir
    process.env.ARKROUTER_MCP = 'off'
    worker = await mountWorker(workerModule)
    const decision = await worker.hooks.fire('agent.launch.before', launch('codex exec'))
    assert.equal(decision.kind, 'continue')
  })

  test('the prompt hook tags the run; the status event records the outcome', async () => {
    await start()
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=high'))
    const prompt = await worker.hooks.fire('agent.prompt.before', { agent: 'codex', terminalId: 't1', prompt: 'Ruolo: revisore. Sforzo: medio. --dispatch-id ctx_abcdef', inputKind: 'orchestration' })
    assert.equal(prompt.kind, 'continue')
    assert.equal(prompt.event.prompt, 'Ruolo: revisore. Sforzo: medio. --dispatch-id ctx_abcdef')
    await worker.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'p1', terminalId: 't1', state: 'done', receivedAt: Date.now(), mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() } })
    const list = await events()
    const tag = list.find((event) => event.type === 'tag')
    assert.equal(tag.role, 'reviewer')
    assert.equal(tag.level, 'M')
    assert.equal(tag.dispatch, 'ctx_abcdef')
    assert.ok(!JSON.stringify(list).includes('Ruolo'), 'the prompt text is never stored')
    assert.equal(list.find((event) => event.type === 'outcome')?.outcome, 'success')
  })

  test('a worker is linked to the route from the command line, with its dispatch id', async () => {
    await start()
    const t = Date.now()
    // A route made by the command line is in the file, not in the worker's memory.
    appendFileSync(path.join(tmp.dir, 'events.jsonl'), JSON.stringify({ v: 1, type: 'route', t, route: 'route_0123456789ab', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'reviewer', level: 'L', reserved: 2 }) + '\n')
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=low', { terminalId: 't7' }))
    await worker.hooks.fire('agent.prompt.before', { agent: 'codex', terminalId: 't7', prompt: 'Role: reviewer. Route: route_0123456789ab. --dispatch-id ctx_linked1', inputKind: 'orchestration' })
    // Linking reads the log and writes back asynchronously, independently of the hook reply.
    let link
    for (let i = 0; !link && i < 40; i++) link = (await events()).find((event) => event.type === 'link')
    assert.ok(link)
    assert.equal(link.route, 'route_0123456789ab')
    assert.equal(link.dispatch, 'ctx_linked1')
    assert.equal(link.proposed, 'codex/gpt-test-1/high')
    assert.equal(link.arm, 'codex/gpt-test-1/low', 'the arm that really ran')
    assert.equal(link.same, false)
    assert.equal(link.pool, 'codex')
    assert.equal(link.role, 'reviewer')
  })

  test('a status launch links through the Orca dispatch and provider session databases', async () => {
    tmp = tempDir()
    const orcaDb = path.join(tmp.dir, 'orchestration.db')
    const sessions = path.join(tmp.dir, 'sessions.db')
    const now = Date.now()
    const dispatchDb = new DatabaseSync(orcaDb)
    try {
      dispatchDb.exec(`create table dispatch_contexts (id, task_id, assignee_orca_session_id, creator_orca_session_id, dispatched_at);
        create table tasks (id, spec, task_title);
        create table worker_dock_facts (dispatch_id, source, model);
        create table worker_dispatches (dispatch_id, start_options);
        insert into tasks values ('task_fixture', 'Role: writer.', 'Fixture');`)
      dispatchDb.prepare('insert into dispatch_contexts values (?, ?, ?, ?, ?)')
        .run('ctx_fixture', 'task_fixture', 'journal-fixture', 'parent-fixture', new Date(now).toISOString())
    } finally {
      dispatchDb.close()
    }
    const sessionDb = new DatabaseSync(sessions)
    try {
      sessionDb.exec('create table agent_session_records (record_json)')
      sessionDb.prepare('insert into agent_session_records values (?)').run(JSON.stringify({
        sessionId: 'journal-fixture', provider: 'codex',
        providerHandleChain: [{ handle: { threadId: 'provider-fixture' } }],
        options: { model: 'gpt-test-1', effort: 'high' }
      }))
    } finally {
      sessionDb.close()
    }
    delete process.env.ARKROUTER_SESSION_ARMS
    process.env.ARKROUTER_SESSION_DB = sessions
    await start({ history: { orcaDb } }, [
      { type: 'route', t: now - 200, chat: 'parent-fixture', route: 'route_0123456789ab', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', reserved: 2 },
      { type: 'route', t: now - 100, chat: 'parent-fixture', route: 'route_abcdef012345', arm: 'codex/gpt-test-1/low', pool: 'codex', role: 'writer', level: 'M', reserved: 2 }
    ], tmp)
    worker.host.respond('agents.list', listed('term-fixture', 'provider-fixture'))
    await worker.emit('agent.status.changed', working('term-fixture', 'provider-fixture'))
    let link
    let rows
    for (let i = 0; i < 20 && !link; i++) {
      rows = await events()
      link = rows.find((event) => event.type === 'link')
    }
    assert.ok(rows.some((event) => event.type === 'launch' && event.session === 'provider-fixture'))
    assert.equal(link?.route, 'route_0123456789ab')
    assert.equal(link?.dispatch, 'ctx_fixture')
    assert.equal(link?.same, true)
  })

  test('a benchmark prompt leaves live route reservations open', async () => {
    await start({}, [
      { type: 'route', t: Date.now(), route: 'route_0123456789ab', arm: 'codex/gpt-test-1/high', pool: 'codex', role: 'writer', level: 'M', reserved: 2 }
    ])
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=high'))
    for (const inputKind of ['orchestration', 'launch']) {
      await worker.hooks.fire('agent.prompt.before', {
        agent: 'codex', terminalId: 't1', prompt: `${BENCHMARK_PROMPT_MARKER}\nDo it. --dispatch-id ctx_benchmark`, inputKind
      })
    }
    assert.ok(!(await events()).some((event) => ['tag', 'link'].includes(event.type)))
  })

  test('launch and status hooks omit the isolated benchmark workspace', async () => {
    await start()
    const workspaceId = 'repo::/private/tmp/arkrouter-bench.ab12XY'
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=high', { workspaceId }))
    await worker.emit('agent.status.changed', { ...working('t1', 'benchmark_session'), workspaceId, agent: 'codex' })
    assert.ok(!(await events()).some((event) => event.type === 'launch'))
  })

  test('a worker that was running when Arkrouter reloaded still gets its outcome', async () => {
    const t = Date.now() - 60_000
    await start({}, [
      { type: 'launch', t, run: 'run_restore', agent: 'codex', arm: 'codex/gpt-test-1/high', terminal: 't9' },
      { type: 'tag', t: t + 100, run: 'run_restore', terminal: 't9', role: 'writer', level: 'M', dispatch: 'ctx_restore1' }
    ])
    await worker.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'p9', terminalId: 't9', state: 'done', receivedAt: Date.now(), mainAgent: { state: 'done', outcome: 'failure', stateStartedAt: Date.now() } })
    const outcome = (await events()).find((event) => event.type === 'outcome')
    assert.equal(outcome.run, 'run_restore')
    assert.equal(outcome.outcome, 'failure')
  })

  test('a driving prompt is not tagged', async () => {
    await start()
    await worker.hooks.fire('agent.prompt.before', { agent: 'codex', terminalId: 't9', prompt: 'Role: writer.', inputKind: 'driving' })
    assert.ok(!(await events()).some((event) => event.type === 'tag'))
  })

  test('a working pane with no launch hook is one launch, and a second report is not', async () => {
    await start()
    const terminalId = 'structworker_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    const payload = {
      workspaceId: 'w1',
      paneKey: 'pane-1',
      terminalId,
      sessionId,
      state: 'working',
      receivedAt: Date.now(),
      mainAgent: { state: 'working', stateStartedAt: Date.now() }
    }
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', payload)
    await worker.emit('agent.status.changed', payload)
    await worker.emit('agent.status.changed', { ...payload, state: 'done', mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() } })
    const launches = (await events()).filter((event) => event.type === 'launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].via, 'status')
    assert.equal(launches[0].terminal, terminalId)
    assert.equal(launches[0].session, sessionId)
    assert.equal(launches[0].bot, undefined)
    assert.ok(!(await events()).some((event) => event.type === 'outcome'), 'an untagged start has no score')
  })

  test('a launch hook and a later working state are still one launch', async () => {
    await start()
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=high'))
    await worker.emit('agent.status.changed', {
      workspaceId: 'w1',
      paneKey: 'p1',
      terminalId: 't1',
      state: 'working',
      receivedAt: Date.now(),
      mainAgent: { state: 'working', stateStartedAt: Date.now() }
    })
    const launches = (await events()).filter((event) => event.type === 'launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].via, 'hook')
    assert.equal(launches[0].bot, undefined, 'the launch hook env cannot carry ORCA_* and arrives empty')
  })

  test('a status during the first read does not duplicate a process already in the log', async () => {
    process.env.ARKROUTER_READ_DELAY_MS = '700'
    process.env.ARKROUTER_WORKTREE_PS = 'off'
    const terminalId = 'term_old_0001'
    const sessionId = '00000000-0000-4000-8000-000000000003'
    tmp = tempDir()
    const old = Date.now() - 400 * 86400000
    writeFileSync(
      path.join(tmp.dir, 'events.jsonl'),
      JSON.stringify({ v: 1, type: 'launch', t: old, run: 'run_old_0000001', agent: 'codex', terminal: terminalId, session: sessionId, via: 'status' }) + '\n'
    )
    writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ arms: ARMS, sources: NO_SOURCES }))
    process.env.ARKROUTER_HOME = tmp.dir
    process.env.ARKROUTER_MCP = 'off'
    worker = await mountWorker(workerModule)
    const payload = working(terminalId, sessionId)
    await worker.emit('agent.status.changed', payload)
    for (let i = 0; i < 80 && !worker.host.callsOf('statusBar.update').length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    await worker.emit('agent.status.changed', payload)
    const launches = (await events()).filter((event) => event.type === 'launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].run, 'run_old_0000001')
  })

  test('a prompt during agents.list shares the reserved run, and the outcome stays on it', async () => {
    await start()
    const terminalId = 'structworker_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    let hook
    worker.host.respond('agents.list', () => {
      // Runs while the status handler is inside this call, after it reserved the terminal.
      // Do not await: the hook runner waits for this call to finish.
      hook = worker.hooks.fire('agent.prompt.before', {
        agent: 'codex',
        terminalId,
        prompt: 'Ruolo: writer. Sforzo: medio. --dispatch-id ctx_shared1',
        inputKind: 'orchestration'
      })
      return listed(terminalId, sessionId)
    })
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    await hook
    await worker.emit('agent.status.changed', {
      workspaceId: 'w1',
      paneKey: 'pane-1',
      terminalId,
      sessionId,
      state: 'done',
      receivedAt: Date.now(),
      mainAgent: { state: 'done', outcome: 'success', stateStartedAt: Date.now() }
    })
    const list = await events()
    const launches = list.filter((event) => event.type === 'launch')
    const tag = list.find((event) => event.type === 'tag')
    assert.equal(launches.length, 1)
    assert.equal(tag.run, launches[0].run)
    assert.equal(list.find((event) => event.type === 'outcome')?.run, launches[0].run)
  })

  test('a hook with no terminal and a later status are one launch', async () => {
    await start()
    const event = launch('codex --model gpt-test-1 -c model_reasoning_effort=high')
    delete event.terminalId
    await worker.hooks.fire('agent.launch.before', event)
    const terminalId = 't1'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    await worker.hooks.fire('agent.prompt.before', {
      agent: 'codex',
      terminalId,
      prompt: 'Ruolo: writer. Sforzo: medio. --dispatch-id ctx_hookst1',
      inputKind: 'orchestration'
    })
    const list = await events()
    const launches = list.filter((event) => event.type === 'launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].via, 'hook')
    assert.equal(list.find((item) => item.type === 'tag')?.run, launches[0].run)
    const alias = list.find((item) => item.type === 'alias')
    assert.equal(alias.run, launches[0].run)
    assert.equal(alias.terminal, terminalId)
    assert.equal(alias.session, sessionId)
  })

  test('a new dispatch on the same agent is a scored run and not a second process', async () => {
    await start()
    await worker.hooks.fire('agent.launch.before', launch('codex --model gpt-test-1 -c model_reasoning_effort=high'))
    await worker.hooks.fire('agent.prompt.before', {
      agent: 'codex',
      terminalId: 't1',
      prompt: 'Ruolo: writer. Sforzo: medio. --dispatch-id ctx_first01',
      inputKind: 'orchestration'
    })
    await worker.hooks.fire('agent.prompt.before', {
      agent: 'codex',
      terminalId: 't1',
      prompt: 'Ruolo: reviewer. Sforzo: alto. --dispatch-id ctx_second1',
      inputKind: 'orchestration'
    })
    const list = await events()
    const launches = list.filter((event) => event.type === 'launch')
    const tags = list.filter((event) => event.type === 'tag')
    assert.equal(launches.length, 2)
    assert.equal(launches.filter((event) => event.follow).length, 1)
    assert.equal(tags.length, 2)
    assert.notEqual(tags[0].run, tags[1].run)
    const view = await worker.request('arkrouter.view', { role: 'writer', level: 'M' })
    assert.equal(view.recent.filter((row) => row.kind === 'launch').length, 1)
  })

  test('a status with no resolved agent, or only a pane key, writes nothing', async () => {
    await start()
    const terminalId = 'structworker_bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000003'
    worker.host.respond('agents.list', { agents: [] })
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    await worker.emit('agent.status.changed', { workspaceId: 'w1', paneKey: 'pane-only', state: 'working', receivedAt: Date.now() })
    assert.equal((await events()).filter((event) => event.type === 'launch').length, 0)
  })

  test('a reread while agents.list is in flight keeps the reservation', async () => {
    await start()
    const terminalId = 'structworker_cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    let release
    worker.host.respond('agents.list', () => new Promise((resolve) => {
      release = () => resolve(listed(terminalId, sessionId))
    }))
    const pending = worker.emit('agent.status.changed', working(terminalId, sessionId))
    appendFileSync(path.join(tmp.dir, 'events.jsonl'), '\n')
    const refresh = worker.request('arkrouter.refresh', {})
    await new Promise((resolve) => setTimeout(resolve, 80))
    const again = worker.emit('agent.status.changed', working(terminalId, sessionId, { paneKey: 'pane-2' }))
    release()
    await pending
    await again
    await refresh
    assert.equal((await events()).filter((event) => event.type === 'launch').length, 1)
  })

  test('the workspace owner comes from the public worktree list, or stays unknown', async () => {
    const ps = tempDir()
    const file = path.join(ps.dir, 'ps.json')
    writeFileSync(file, JSON.stringify({ result: { worktrees: [{ worktreeId: 'w1', bot: 'Builder 5', botHome: true }] } }))
    process.env.ARKROUTER_WORKTREE_PS = file
    await start()
    const terminalId = 'structworker_dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    let launchRow = (await events()).find((event) => event.type === 'launch')
    assert.equal(launchRow.owner, 'Builder 5')
    assert.equal(launchRow.bot, undefined)
    await worker.deactivate()
    tmp.cleanup()
    ps.cleanup()
    const sharedDir = tempDir()
    const shared = path.join(sharedDir.dir, 'ps.json')
    writeFileSync(shared, JSON.stringify({ result: { worktrees: [{ worktreeId: 'w1', bot: 'Builder 5' }, { worktreeId: 'w1', bot: 'Team 6' }] } }))
    process.env.ARKROUTER_WORKTREE_PS = shared
    await start()
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    launchRow = (await events()).find((event) => event.type === 'launch')
    assert.equal(launchRow.owner, undefined)
    assert.equal(launchRow.bot, undefined)
    sharedDir.cleanup()
  })

  test('a status for a new process during the first read is kept', async () => {
    process.env.ARKROUTER_READ_DELAY_MS = '700'
    process.env.ARKROUTER_WORKTREE_PS = 'off'
    const terminalId = 'term_old_0002'
    const sessionId = '00000000-0000-4000-8000-000000000003'
    tmp = tempDir()
    const old = Date.now() - 400 * 86400000
    writeFileSync(
      path.join(tmp.dir, 'events.jsonl'),
      JSON.stringify({ v: 1, type: 'launch', t: old, run: 'run_old_0000002', agent: 'codex', terminal: terminalId, session: sessionId, via: 'status' }) + '\n'
    )
    writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ arms: ARMS, sources: NO_SOURCES }))
    process.env.ARKROUTER_HOME = tmp.dir
    process.env.ARKROUTER_MCP = 'off'
    worker = await mountWorker(workerModule)
    const freshId = 'term_new_0001'
    const freshSession = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(freshId, freshSession))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(freshId, freshSession))
    for (let i = 0; i < 80 && !worker.host.callsOf('statusBar.update').length; i++) await new Promise((resolve) => setTimeout(resolve, 20))
    const launches = (await events()).filter((event) => event.type === 'launch')
    assert.equal(launches.length, 2)
    assert.ok(launches.some((event) => event.run === 'run_old_0000002'))
    assert.ok(launches.some((event) => event.terminal === freshId))
  })

  test('a verified terminal survives a restart', async () => {
    await start()
    const event = launch('codex --model gpt-test-1 -c model_reasoning_effort=high')
    delete event.terminalId
    await worker.hooks.fire('agent.launch.before', event)
    const terminalId = 'term_alias_0001'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    assert.equal((await events()).filter((item) => item.type === 'launch').length, 1)
    await worker.deactivate()
    worker = await mountWorker(workerModule)
    for (let i = 0; i < 100 && !worker.host.callsOf('statusBar.update').length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    const list = await events()
    assert.equal(list.filter((item) => item.type === 'launch').length, 1)
    assert.equal(list.filter((item) => item.type === 'alias').length, 1)
  })

  test('a later status records a session the launch did not have', async () => {
    await start()
    const terminalId = 'term_extra_0001'
    const sessionId = '00000000-0000-4000-8000-000000000003'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    const first = working(terminalId, undefined)
    delete first.sessionId
    await worker.emit('agent.status.changed', first)
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    const only = working(undefined, sessionId)
    delete only.terminalId
    await worker.emit('agent.status.changed', only)
    const list = await events()
    const launches = list.filter((item) => item.type === 'launch')
    assert.equal(launches.length, 1)
    assert.equal(launches[0].terminal, terminalId)
    assert.equal(launches[0].session, undefined)
    const alias = list.find((item) => item.type === 'alias')
    assert.equal(alias.run, launches[0].run)
    assert.equal(alias.session, sessionId)
    assert.equal(alias.terminal, undefined)
  })

  test('two hooks with no unique id each get a launch, and a status does not join them', async () => {
    await start()
    const event = launch('codex --model gpt-test-1 -c model_reasoning_effort=high')
    delete event.terminalId
    await worker.hooks.fire('agent.launch.before', event)
    await worker.hooks.fire('agent.launch.before', event)
    const terminalId = 'term_pair_00001'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    const list = await events()
    const launches = list.filter((item) => item.type === 'launch')
    const hooks = launches.filter((item) => item.via === 'hook')
    const started = launches.filter((item) => item.via === 'status')
    assert.equal(launches.length, 3)
    assert.equal(hooks.length, 2)
    assert.equal(started.length, 1)
    assert.notEqual(hooks[0].run, hooks[1].run)
    assert.equal(hooks.filter((item) => item.pair === 'unknown').length, 1)
    assert.equal(started[0].pair, 'unknown')
    assert.equal(list.some((item) => item.type === 'alias'), false)
  })

  test('worktree lookup is one shared read, and a failure stays cached', async () => {
    tmp = tempDir()
    const command = path.join(tmp.dir, 'orca')
    const count = path.join(tmp.dir, 'calls')
    writeFileSync(command, `#!/bin/sh
[ "$1 $2" = "worktree ps" ] || exit 2
echo called >> "${count}"
sleep 0.2
exit 1
`, { mode: 0o700 })
    const calls = () => existsSync(count) ? readFileSync(count, 'utf8').trim().split('\n').length : 0
    tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
    let instance
    worker = await mountWorker({
      default(orca) {
        instance = workerModule.createWorker(orca, { ARKROUTER_HOME: tmp.dir, ARKROUTER_MCP: 'off', ORCA_CLI_COMMAND: command })
      },
      deactivate: () => instance.stop()
    })
    await instance.ready
    const ids = Array.from({ length: 6 }, (_, i) => ({
      terminalId: `structworker_eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeee${i}`,
      sessionId: `00000000-0000-4000-8000-00000000001${i}`
    }))
    worker.host.respond('agents.list', {
      agents: ids.map((item) => ({ terminalId: item.terminalId, sessionId: item.sessionId, title: null, agent: 'codex', state: 'working', stateStartedAt: Date.now() }))
    })
    await Promise.all(ids.slice(0, 5).map((item) => worker.emit('agent.status.changed', working(item.terminalId, item.sessionId))))
    // The status handler finishes the lookup after emit returns. One shared read, then the cache holds the failure.
    for (let i = 0; i < 80 && !calls(); i++) await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(calls(), 1)
    await new Promise((resolve) => setTimeout(resolve, 250))
    await worker.emit('agent.status.changed', working(ids[5].terminalId, ids[5].sessionId))
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(calls(), 1)
    assert.ok((await events()).filter((item) => item.type === 'launch').every((item) => item.owner === undefined))

  })

  test('a truncated worktree list leaves the owner unknown', async () => {
    const ps = tempDir()
    const file = path.join(ps.dir, 'ps.json')
    writeFileSync(file, JSON.stringify({ result: { truncated: true, worktrees: [{ worktreeId: 'w1', bot: 'Builder 5', botHome: true }] } }))
    process.env.ARKROUTER_WORKTREE_PS = file
    await start()
    const terminalId = 'structworker_ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee'
    const sessionId = '00000000-0000-4000-8000-000000000001'
    worker.host.respond('agents.list', listed(terminalId, sessionId))
    await worker.emit('agent.status.changed', working(terminalId, sessionId))
    assert.equal((await events()).find((item) => item.type === 'launch').owner, undefined)
    ps.cleanup()
  })

  test('the panel keeps expired benchmark IDs for import exclusion', async () => {
    const now = Date.now()
    const arm = 'codex/gpt-test-1/high'
    const dispatch = 'ctx_oldbench'
    await start({}, [
      { type: 'benchmark', t: now - 50 * DAY, dispatch, status: 'scored', arm, role: 'writer', score: 0 },
      { type: 'import', t: now - 20 * DAY, key: `${dispatch}|run|${arm}`, arm, role: 'writer', reward: 1 },
      { type: 'import', t: now - 20 * DAY, key: `ctx_live|run|${arm}`, arm, role: 'writer', reward: 1 }
    ])
    const view = await worker.request('arkrouter.view', { role: 'writer', level: 'M' })
    assert.equal(view.observations, 0)
    assert.equal(view.finished, 1)
    assert.equal(view.imported, 0)
    assert.equal(view.arms.find((row) => row.arm === arm).benchmarks, 0)
  })

  test('the first quota poll already counts the usage history', async () => {
    const now = Date.now()
    const HOUR = 3600000
    const fixture = tempDir()
    const reading = { pool: 'codex', window: 'weekly', used: 40, resetsAt: now + 3 * DAY, windowMs: 7 * DAY, updatedAt: now - 2 * HOUR, source: 'test' }
    fixture.write('quota.json', { at: now, readings: [reading], errors: [] })
    // 5 points an hour before that reading, so 2 hours later 10 more are assumed used.
    fixture.write('quota-history.jsonl', [6, 4, 2].map((ago) => JSON.stringify({ ...reading, t: now - ago * HOUR, used: 50 - 5 * ago })).join('\n') + '\n')
    await start({ quota: { expect: { codex: [] } } }, [], fixture)
    await events()
    const view = await worker.request('arkrouter.view', { role: 'writer', level: 'M' })
    assert.match(view.pools.find((pool) => pool.pool === 'codex').line, /\+10 assumed/)
  })

  test('the panel view answers', async () => {
    await start()
    const view = await worker.request('arkrouter.view', { role: 'writer', level: 'M' })
    assert.equal(view.arms.length, ARMS.length)
    assert.equal(view.meta.configExists, true)
    const locale = await worker.request('arkrouter.locale', { locale: 'it' })
    assert.equal(locale.locale, 'it')
  })
})
