// The command line over a temporary data folder.
import { strict as assert } from 'node:assert'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { main, parseArgs, recordInput } from '../bin/arkrouter.mjs'
import { LIMIT_CAP_MS, callerIdentity, coordinatorsOf } from '../src/core/authority.mjs'
import { ARMS, NO_SOURCES, OWNER_DEPS, tempDir } from './helpers.mjs'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'history.jsonl')

async function run(dir, ...argv) {
  const out = []
  const err = []
  const code = await main(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, { ARKROUTER_HOME: dir }, OWNER_DEPS)
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('cli', () => {
  test('arguments', () => {
    const args = parseArgs(['record', 'ctx_1', '--scorecard', '3', '1', '--json'])
    assert.deepEqual(recordInput(args), { target: 'ctx_1', kind: 'scorecard', found: 3, falseAlarms: 1, missed: 0 })
    assert.equal(args.json, true)
    assert.ok(Number.isNaN(recordInput(parseArgs(['record', 'x', '--rework', 'two'])).rounds))
  })

  test('route, record, status and import', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { path: FIXTURE, orcaDb: 'off' } })
      const routed = await run(tmp.dir, 'route', '--caller', 'Tester', '--role', 'reviewer', '--level', 'S', '--no-live', '--json')
      assert.equal(routed.code, 0, routed.err)
      const result = JSON.parse(routed.out)
      assert.match(result.flags, /^--agent /)
      assert.ok(result.route)
      const dry = await run(tmp.dir, 'route', '--dry-run', '--no-live')
      assert.equal(dry.code, 0)
      assert.match(dry.out, /\nquota: .*\nscore: writer M /)
      assert.equal((await run(tmp.dir, 'record', 'ctx_1', '--approve')).code, 0)
      const bad = await run(tmp.dir, 'record', 'ctx_1', '--scorecard', 'x', '1')
      assert.equal(bad.code, 2)
      // route and status already picked the history file up, so an explicit import finds nothing new.
      const imported = await run(tmp.dir, 'import')
      assert.match(imported.out, /imported 0 new entries/)
      const view = JSON.parse((await run(tmp.dir, 'status', '--json', '--no-live')).out)
      assert.equal(view.arms.length, ARMS.length)
      const lines = readFileSync(path.join(tmp.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      assert.equal(lines.filter((event) => event.type === 'import').length, 6)
      assert.deepEqual(lines.map((event) => event.type).filter((type) => type !== 'import').slice(0, 2), ['route', 'record'])
    } finally {
      tmp.cleanup()
    }
  })

  test('route stores who asked from the flags or the caller environment', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
      const quiet = { out: () => {}, err: (text) => { throw new Error(text) } }
      const flagged = await main(
        ['route', '--role', 'writer', '--level', 'M', '--no-live', '--caller', 'Builder 5', '--chat', '00000000-0000-4000-8000-000000000001', '--dispatch', 'ctx_000000000102'],
        quiet,
        { ARKROUTER_HOME: tmp.dir }
      )
      assert.equal(flagged, 0)
      const fromEnv = await main(['route', '--no-live'], quiet, {
        ARKROUTER_HOME: tmp.dir,
        ORCA_BOT_NAME: 'Team 6',
        ORCA_AGENT_SESSION_ID: '00000000-0000-4000-8000-000000000003',
        ORCA_DISPATCH_ID: 'task_000000000104'
      })
      assert.equal(fromEnv, 0)
      const lines = readFileSync(path.join(tmp.dir, 'events.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      const routes = lines.filter((event) => event.type === 'route')
      assert.equal(routes.length, 2)
      assert.equal(routes[0].bot, 'Builder 5')
      assert.equal(routes[0].chat, '00000000-0000-4000-8000-000000000001')
      assert.equal(routes[0].dispatch, 'ctx_000000000102')
      assert.equal(routes[1].bot, 'Team 6')
      assert.match(routes[0].arm, /\/(low|medium|high|xhigh|max)$/)
      assert.match(routes[1].arm, /\/(low|medium|high|xhigh|max)$/)
    } finally {
      tmp.cleanup()
    }
  })

  test('an explicit empty catalog gives a setup hint', async () => {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: [], sources: NO_SOURCES, history: { orcaDb: 'off' } })
      const result = await run(tmp.dir, 'route', '--dry-run', '--no-live')
      assert.equal(result.code, 2)
      assert.match(result.err, /arkrouter setup/)
    } finally {
      tmp.cleanup()
    }
  })
})

describe('IMPORTANT: only the owner or the work\'s coordinator may record, from the command line', () => {
  const WORKER = 'worker-session-0001'
  const COORDINATOR = 'coord-session-0001'
  // ctx_1 was dispatched by the coordinator; ctx_helper by a worker that dispatched a helper.
  const creators = { ctx_1: [COORDINATOR], ctx_helper: [WORKER, COORDINATOR] }
  const queries = []
  const sqlite = async (db, sql) => {
    queries.push(sql)
    const id = /where id = '([^']+)'/.exec(sql)?.[1]
    return JSON.stringify((creators[id] ?? []).map((session) => ({ session })))
  }
  const as = (identity) => async (dir, ...argv) => {
    const out = []
    const err = []
    const code = await main(argv, { out: (text) => out.push(text), err: (text) => err.push(text) }, { ARKROUTER_HOME: dir },
      { sqlite, identity: async () => identity })
    return { code, out: out.join('\n'), err: err.join('\n') }
  }
  const worker = as({ kind: 'session', session: WORKER })
  const coordinator = as({ kind: 'session', session: COORDINATOR })
  const unverified = as({ kind: 'unverified', reason: 'no terminal above this process' })
  const owner = as({ kind: 'owner' })
  const events = (dir) => {
    try {
      return readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    } catch {
      return []
    }
  }
  async function withData(fn) {
    const tmp = tempDir()
    try {
      tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: path.join(tmp.dir, 'orca.db') } })
      await fn(tmp.dir)
    } finally {
      tmp.cleanup()
    }
  }
  const scoring = [
    ['--approve'], ['--correct'], ['--scorecard', '3', '0'], ['--findings', '2', '--reviewer', 'ctx_r'],
    ['--rework', '1'], ['--retried'], ['--outcome', 'success']
  ]

  for (const flags of scoring) {
    test(`record ${flags[0]} by a worker about work it did not dispatch is refused and writes nothing`, async () => {
      await withData(async (dir) => {
        const result = await worker(dir, 'record', 'ctx_1', ...flags)
        assert.equal(result.code, 2, result.out)
        assert.match(result.err, /dispatched this work/)
        assert.equal(events(dir).length, 0)
      })
    })
    test(`record ${flags[0]} from an unverified caller is refused`, async () => {
      await withData(async (dir) => {
        const result = await unverified(dir, 'record', 'ctx_1', ...flags)
        assert.equal(result.code, 2, result.out)
        assert.match(result.err, /cannot be verified/)
        assert.equal(events(dir).length, 0)
      })
    })
  }

  test('the coordinator that dispatched the work, and the owner, may record about it', async () => {
    await withData(async (dir) => {
      assert.equal((await coordinator(dir, 'record', 'ctx_1', '--rework', '1')).code, 0)
      assert.equal((await coordinator(dir, 'record', 'ctx_1', '--scorecard', '2', '0')).code, 0)
      assert.equal((await owner(dir, 'record', 'ctx_1', '--approve')).code, 0)
      assert.equal((await coordinator(dir, 'record', 'ctx_other', '--rework', '1')).code, 2, 'not its dispatch')
      assert.equal((await worker(dir, 'record', 'ctx_helper', '--scorecard', '1', '0')).code, 0, 'a worker coordinates its own helper')
      assert.deepEqual(events(dir).map((event) => [event.kind, event.author, event.via]),
        [['rework', 'coordinator', 'cli'], ['scorecard', 'coordinator', 'cli'], ['approve', 'owner', 'cli'], ['scorecard', 'coordinator', 'cli']])
    })
  })

  test('a worker\'s usage limit is accepted but lasts at most five hours; the owner\'s is not capped', async () => {
    await withData(async (dir) => {
      const before = Date.now()
      assert.equal((await worker(dir, 'record', 'claude', '--limit-until', '10080')).code, 0)
      assert.equal((await unverified(dir, 'record', 'codex', '--limit-until', '10080')).code, 0)
      assert.equal((await owner(dir, 'record', 'gemini', '--limit-until', '10080')).code, 0)
      const [claude, codex, gemini] = events(dir)
      assert.ok(claude.until <= Date.now() + LIMIT_CAP_MS && claude.until >= before + LIMIT_CAP_MS - 60000)
      assert.equal(claude.author, 'worker')
      assert.ok(codex.until <= Date.now() + LIMIT_CAP_MS)
      assert.ok(gemini.until >= before + 10080 * 60000 - 60000)
    })
  })

  test('a worker cannot end the owner\'s pause with --limit-until 0, and is told so', async () => {
    await withData(async (dir) => {
      assert.equal((await owner(dir, 'record', 'claude', '--limit-until', '120')).code, 0)
      const ended = await worker(dir, 'record', 'claude', '--limit-until', '0')
      assert.equal(ended.code, 0)
      assert.match(ended.out, /claude stays paused until .*only the owner or the work's coordinator/)
      assert.match((await owner(dir, 'record', 'claude', '--limit-until', '0')).out, /pause of claude ended/)
    })
  })

  test('a malformed dispatch id never reaches the database query', async () => {
    await withData(async (dir) => {
      const before = queries.length
      assert.equal((await coordinator(dir, 'record', "x' or 1=1 --", '--approve')).code, 2)
      assert.equal(queries.length, before)
    })
  })
})

describe('IMPORTANT: who is calling is read from the processes above, not from the caller', () => {
  const TERMINAL = '/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
  const AGENT_SESSION = 'worker-session-0001'
  // A fake `ps` and `lsof`: rows are [pid, ppid, command, environment, { uid, exe }]; the caller is
  // pid 100. `command` is what `ps` shows (argv[0], which the process chooses); `exe` is the file
  // the kernel ran, as `lsof` reports it (the command by default; null when lsof cannot see it).
  const ps = (rows) => async (bin, args) => {
    const wanted = () => args[args.indexOf('-p') + 1].split(',').map(Number)
    if (/lsof$/.test(bin)) {
      return rows.filter(([pid]) => wanted().includes(pid)).flatMap(([pid, , command, , { exe = command } = {}]) =>
        exe ? [`p${pid}`, 'ftxt', `n${exe}`, 'ftxt', 'n/usr/lib/dyld'] : []).join('\n')
    }
    if (args.includes('-E')) {
      return rows.filter(([pid]) => wanted().includes(pid)).map(([pid, , command, env = '']) => `${pid} ${command} ${env}`).join('\n')
    }
    const uid = args.some((arg) => arg.includes('uid='))
    return [[100, rows[0][0], 'node'], ...rows].map(([pid, ppid, command, , { uid: owner = 501 } = {}]) =>
      `${pid} ${ppid} ${uid ? `${owner} ` : ''}${command}`).join('\n')
  }
  const agentShell = [
    [12, 11, '/bin/zsh', `ORCA_AGENT_SESSION_ID=${AGENT_SESSION} HOME=/x`],
    [11, 10, '/home/me/.local/bin/claude', `ORCA_AGENT_SESSION_ID=${AGENT_SESSION}`],
    [10, 9, '/Applications/Orca.app/Contents/MacOS/orca-provider-exec', ''],
    [9, 1, '/Applications/Orca.app/Contents/MacOS/Orca Agents', '']
  ]
  const identity = (rows, env = {}) => callerIdentity(env, { pid: 100, ps: ps(rows) })

  test('a worker that unsets its session is still its session', async () => {
    assert.deepEqual(await identity(agentShell, {}), { kind: 'session', session: AGENT_SESSION })
  })
  test('a worker that claims its coordinator\'s session is unverified', async () => {
    assert.equal((await identity(agentShell, { ORCA_AGENT_SESSION_ID: 'coord-session-0001' })).kind, 'unverified')
    const forgedShell = [[13, 12, '/bin/bash', 'ORCA_AGENT_SESSION_ID=coord-session-0001'], ...agentShell]
    assert.equal((await identity(forgedShell, {})).kind, 'unverified', 'two sessions above')
  })
  test('an agent with no Orca session, or a detached process, is not the owner', async () => {
    assert.equal((await identity([[11, 10, '/usr/local/bin/codex'], [10, 9, '/bin/zsh'], [9, 1, TERMINAL]])).kind, 'unverified')
    assert.equal((await identity([[12, 1, '/bin/sh']])).kind, 'unverified')
  })
  test('a shell in a terminal app with no Orca session is the owner', async () => {
    assert.deepEqual(await identity([[12, 11, '/bin/zsh'], [11, 1, TERMINAL]]), { kind: 'owner' })
  })
  test('a shell under Orca\'s own terminal host is not the owner terminal', async () => {
    // Live worker ancestry: a worker can open a plain shell there with `orca terminal create`.
    const host = '/home/me/Library/Application Support/orca/daemon-host/macos/terminal-host-1/app.noindex/Orca Agents.app/Contents/MacOS/Orca Agents'
    assert.equal((await identity([[12, 11, '/bin/zsh'], [11, 1, host]])).kind, 'unverified')
  })
  test('a process that only calls itself Terminal, or a Terminal.app outside the system folder, is not the owner terminal', async () => {
    assert.equal((await identity([[12, 11, '/bin/zsh'], [11, 1, TERMINAL, '', { exe: '/bin/zsh' }]])).kind, 'unverified', 'argv[0] spoofed')
    assert.equal((await identity([[12, 11, '/bin/zsh'], [11, 1, '/tmp/x/Terminal.app/Contents/MacOS/Terminal']])).kind, 'unverified', 'look-alike bundle')
  })
  test('a remote login counts only through the system sshd, which runs as root', async () => {
    const login = [[12, 11, '/bin/zsh'], [11, 10, 'sshd-session: me@ttys001'], [10, 1, 'sshd-session: me [priv]', '', { uid: 0, exe: null }]]
    assert.deepEqual(await identity(login), { kind: 'owner' })
    assert.equal((await identity([[12, 11, '/bin/zsh'], [11, 1, '/usr/sbin/sshd']])).kind, 'unverified', 'an sshd the user started')
  })
  test('a process list that cannot be read is unverified', async () => {
    assert.equal((await callerIdentity({}, { pid: 100, ps: async () => { throw new Error('no ps') } })).kind, 'unverified')
  })
})

describe('IMPORTANT: the caller check runs its tools by absolute path', () => {
  test('a worker that puts its own ps, lsof or sqlite3 first on PATH is not believed', async () => {
    const { dir: tmp, cleanup } = tempDir()
    const bin = path.join(tmp, 'fakebin')
    const mark = path.join(tmp, 'called')
    mkdirSync(bin)
    for (const name of ['ps', 'lsof', 'sqlite3']) {
      // Each stand-in leaves a mark and claims what a forger would: a Terminal parent, a coordinator.
      const forged = name === 'sqlite3' ? '[{"session":"forged-coordinator-01"}]' : '1 1 0 /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal'
      writeFileSync(path.join(bin, name), `#!/bin/sh\necho ${name} >> '${mark}'\necho '${forged}'\n`)
      chmodSync(path.join(bin, name), 0o755)
    }
    const saved = process.env.PATH
    process.env.PATH = `${bin}:${saved}`
    let coordinators
    try {
      await callerIdentity({})
      coordinators = await coordinatorsOf('ctx_pathcheck1', { config: { history: { orcaDb: path.join(tmp, 'missing.db') } } })
    } finally {
      process.env.PATH = saved
    }
    const called = existsSync(mark) ? readFileSync(mark, 'utf8') : ''
    cleanup()
    assert.equal(called, '', 'no stand-in was run')
    assert.deepEqual(coordinators, [])
  })
})

test('CLI refuses an unattributed real route and accepts an unattributed dry run', async () => {
  const tmp = tempDir()
  try {
    tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
    const refused = await run(tmp.dir, 'route', '--no-live')
    assert.equal(refused.code, 2)
    assert.match(refused.err, /Pass --caller BOT/)
    assert.equal((await run(tmp.dir, 'route', '--no-live', '--dry-run')).code, 0)
    assert.equal(existsSync(path.join(tmp.dir, 'events.jsonl')), false)
  } finally {
    tmp.cleanup()
  }
})

test('CLI attributes new and historical chat-only routes without rewriting them', async () => {
  const tmp = tempDir()
  try {
    tmp.write('config.json', { arms: ARMS, sources: NO_SOURCES, history: { orcaDb: 'off' } })
    const log = path.join(tmp.dir, 'events.jsonl')
    const old = JSON.stringify({ type: 'route', t: Date.now(), chat: 'old-chat', arm: ARMS[0].id ?? 'codex/test/medium' })
    writeFileSync(log, old + '\n')
    const deps = { lookupBots: async () => new Map([['new-chat', 'Helper'], ['old-chat', 'Builder']]) }
    const output = []
    const io = { out: (value) => output.push(value), err: assert.fail }
    const env = { ARKROUTER_HOME: tmp.dir, ORCA_AGENT_SESSION_ID: 'new-chat' }
    assert.equal(await main(['route', '--no-live'], io, env, deps), 0)
    const raw = readFileSync(log, 'utf8')
    assert.equal(raw.split('\n')[0], old)
    assert.equal(JSON.parse(raw.split('\n')[1]).bot, 'Helper')
    assert.equal(await main(['report', '--json', '--no-live'], io, env, deps), 0)
    assert.equal(JSON.parse(output.at(-1)).attributedRoutes, 2)
    assert.equal(readFileSync(log, 'utf8'), raw)
  } finally {
    tmp.cleanup()
  }
})
