import { orcaCommand } from '../core/paths.mjs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { familyOf } from '../core/arms.mjs'
import { BENCHMARK_PROMPT_MARKER, BENCHMARK_TITLE } from '../core/link.mjs'
import { RouteError } from '../core/router.mjs'
import { isAstra, isFable, SOL } from '../core/model-policy.mjs'
import { pinFor } from '../core/rules.mjs'
import { dispatchOfReceipt, rejectedBeforeStart } from '../core/start.mjs'
import { instantiateTask, prepareTask, scoreTask, SUITE, TASKS } from './suite.mjs'
import { activeClaudeHome, workerUsage } from './usage.mjs'

const exec = promisify(execFile)
const timeoutMs = 10 * 60_000
const settled = new Set(['completed', 'failed', 'stopped', 'abandoned', 'cancelled', 'superseded'])

async function orca(args, timeout = 30_000) {
  const bin = orcaCommand()
  const options = { timeout, maxBuffer: 8 * 1024 * 1024 }
  const command = [...args, '--environment', 'local', '--json']
  const result = await exec(bin, command, options).catch((error) => error)
  try {
    return JSON.parse(result.stdout)
  } catch {
    throw new Error(`Orca gave no JSON for ${args.slice(0, 2).join(' ')} (${result.code ?? 'unknown error'})`)
  }
}

function requireResult(payload, command) {
  if (!payload?.ok || !payload.result) throw new Error(`Orca ${command}: ${payload?.error?.code ?? 'no result'}`)
  return payload.result
}

function spec(task) {
  return [
    BENCHMARK_PROMPT_MARKER,
    task.prompt,
    'Work only in this temporary workspace. Use its local files. Do not fetch anything or launch other workers.',
    `Write the requested result to ${task.output}. Do not edit other files.`,
    'When finished, send worker_done with outcome succeeded using the task and dispatch IDs in your Orca instructions.'
  ].join('\n\n')
}

export function benchmarkPlan(config, args) {
  if (args.suite !== SUITE) throw new RouteError('bad_suite', `Use --suite ${SUITE}.`)
  if (Object.hasOwn(args, 'arms') && !args.arms) throw new RouteError('bad_arms', 'Pass comma-separated arm IDs after --arms.')
  const ids = args.arms === undefined ? config.arms.filter((arm) => !isAstra(arm) && !isFable(arm)).map((arm) => arm.id) : [...new Set(args.arms.split(','))]
  if (!ids.length) throw new RouteError('bad_arms', 'Add at least one arm to config.json.')
  const arms = ids.map((id) => {
    const arm = config.arms.find((candidate) => candidate.id === id)
    if (!arm) throw new RouteError('bad_arms', `Unknown benchmark arm: ${id}.`)
    if (isFable(arm)) throw new RouteError('bad_arms', 'Fable requires a hard job. This benchmark uses level S.')
    return arm
  })
  const tasks = Object.hasOwn(args, 'only-task') ? TASKS.filter((task) => task.id === args['only-task']) : TASKS
  if (!tasks.length) throw new RouteError('bad_task', `Select --only-task from: ${TASKS.map((task) => task.id).join(', ')}.`)
  return { arms, tasks: tasks.map(instantiateTask) }
}

export function skipReason(config, arm, pool, modelAvailability = {}) {
  if (isAstra(arm) && modelAvailability.codex !== true) return 'model-unavailable'
  if (arm.agent === 'pi' && (
    familyOf(arm) === 'anthropic' || familyOf({ model: arm.model }) === 'anthropic' || arm.pool === 'credits:anthropic'
  )) return 'pi-anthropic'
  const pinned = pinFor(arm.agent, config.rules)
  if (pinned && pinned !== arm.model && !(isAstra(arm) && pinned === SOL)) return 'model-pin'
  if (pool?.state === 'paused') return 'paused'
  if (pool?.state === 'blocked' || pool?.windows?.some((window) => window.current && window.rawUsed >= 95)) return 'exhausted'
  if (!['ok', 'ahead', 'behind'].includes(pool?.state)) return 'quota-unknown'
  return null
}

async function workerResult(dispatch, control) {
  const until = performance.now() + timeoutMs
  while (!control.stopped && performance.now() < until) {
    const payload = await control.call(['orchestration', 'worker-show', '--dispatch', dispatch, '--full'])
    const state = requireResult(payload, 'worker-show')
    if (settled.has(state.dispatch?.status) || state.dispatch?.completedAt) return state
    if (state.observation?.agentWait) throw new Error('Worker is waiting for human input')
    await control.pause(2000)
  }
  throw new Error(control.stopped ? 'Benchmark interrupted' : 'Worker timed out')
}

async function recoverDispatch(control, dir, request) {
  // A read-only recovery can find the exact start even if the CLI was killed before printing its
  // request ID. Never submit a second start against the same workspace to find out what happened.
  for (let attempt = 0; attempt < 3; attempt++) {
    if (request) {
      const payload = await control.call(['orchestration', 'request-show', '--request', request, '--full']).catch(() => null)
      const receipt = payload?.result?.receipt
      const dispatch = receipt?.dispatchId ?? receipt?.accepted?.dispatchId
      if (dispatch) return dispatch
    }
    let cursor
    do {
      const payload = await control.call(['orchestration', 'worker-list', '--full', '--limit', '100', ...(cursor ? ['--cursor', cursor] : [])]).catch(() => null)
      const { workers, page } = payload?.result ?? {}
      const found = workers?.find((row) => row.projection?.workspace?.id?.endsWith(`::${dir}`))
      if (found?.dispatchId) return found.dispatchId
      cursor = page?.nextCursor
    } while (cursor)
    if (attempt < 2) await control.pause(2000)
  }
  return null
}

async function releaseWorker(control, dispatch, known) {
  const show = ['orchestration', 'worker-show', '--dispatch', dispatch, '--full']
  const info = known ?? requireResult(await control.call(show), 'worker-show')
  const done = settled.has(info.dispatch?.status) || info.dispatch?.completedAt
  if (!done) {
    const stopped = requireResult(await control.call(['orchestration', 'worker-stop', '--dispatch', dispatch, '--full']), 'worker-stop')
    if (stopped.helperStopError || stopped.helpers?.some((helper) => !['stopped', 'already_finished'].includes(helper.outcome))) {
      throw new Error('Orca did not confirm stop for every helper')
    }
    if (stopped.state === 'stopped' || stopped.state === 'already_stopped') return
    const observed = requireResult(await control.call(show), 'worker-show')
    if (observed.observation?.status === 'exited') return
    throw new Error(`Orca stop state: ${stopped.state ?? 'unknown'}`)
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const released = requireResult(await control.call(['orchestration', 'worker-release', '--dispatch', dispatch, '--full']), 'worker-release')
    if (['released', 'already_released'].includes(released.state)) return
    const observed = requireResult(await control.call(show), 'worker-show')
    if (observed.terminalResource?.releaseState === 'released' ||
      (released.state === 'retained' && observed.observation?.status === 'exited')) return
    if (released.state !== 'release_pending') throw new Error(`Orca release state: ${released.state ?? 'unknown'}`)
    if (attempt < 4) await control.pause(2000)
  }
  throw new Error('Orca release is still pending')
}

async function trial({ task, arm, store, control }) {
  // Use the platform temporary directory, not the current workspace.
  const temp = await mkdtemp(path.join(tmpdir(), 'arkrouter-bench-'))
  const dir = await realpath(temp)
  const base = { type: 'benchmark', suite: SUITE, task: task.id, role: task.role, level: 'S', arm: arm.id, pool: arm.pool }
  let repo
  let dispatch
  let state
  let released = false
  let releaseError
  let startUncertain = false
  let terminal
  let started
  let event
  try {
    await prepareTask(task, dir)
    const registered = requireResult(await control.call(['repo', 'add', '--path', dir, '--kind', 'git']), 'repo add')
    repo = registered.repo.id
    if (control.stopped) throw new Error('Benchmark interrupted')
    started = Date.now()
    const session = process.env.ORCA_AGENT_SESSION_ID
    const caller = session ? (session.startsWith('orca_session_id:') ? session : `orca_session_id:${session}`) : process.env.ORCA_TERMINAL_HANDLE
    startUncertain = true
    const receipt = await control.call([
      'orchestration', 'worker-start', '--worktree', `path:${dir}`,
      '--agent', arm.agent, '--model', arm.model, '--effort', arm.effort,
      '--spec', spec(task), '--task-title', `${BENCHMARK_TITLE} ${task.id}`, '--full',
      '--timeout-ms', '60000', ...(caller ? ['--from', caller] : [])
    ], 150_000).catch(() => null)
    dispatch = dispatchOfReceipt(receipt)
    terminal = receipt?.result?.agentTerminalHandle ?? receipt?.result?.terminal ??
      receipt?.result?.effects?.find((effect) => effect.kind === 'terminal' && effect.role === 'agent')?.id
    const data = receipt?.error?.data ?? receipt?.error?.details
    if (rejectedBeforeStart(receipt)) {
      startUncertain = false
      throw new Error(`Orca rejected the start (${receipt.error.code})`)
    }
    if (!dispatch) dispatch = await recoverDispatch(control, dir, data?.orchestrationRequestId)
    if (!dispatch) throw new Error(`Worker start gave no dispatch ID (${receipt?.error?.code ?? 'unknown outcome'})`)
    store.appendSync({ ...base, t: started, dispatch, terminal, status: 'started' })
    if (!receipt?.ok || ['failed', 'outcome_unknown'].includes(receipt.result?.state)) throw new Error('Orca start did not confirm worker readiness')
    state = await workerResult(dispatch, control)
    const wallMs = Date.now() - started
    const effective = state.worker?.startOptions?.launch?.effective
    await releaseWorker(control, dispatch, state).catch((error) => {
      releaseError = error
      throw error
    })
    released = true
    // Obtain the exact provider profile without retaining account data.
    const accounts = arm.agent === 'claude' ? await control.call(['account', 'list']).catch(() => null) : null
    const usage = await workerUsage(arm.agent, dir, started, undefined, activeClaudeHome(accounts)).catch(() => ({}))
    if (effective?.agent !== arm.agent || effective.model !== arm.model || effective.effort !== arm.effort) {
      event = { ...base, dispatch, status: 'error', wallMs, ...usage, reason: 'effective-arm-mismatch' }
    } else if (state.dispatch.status === 'completed') {
      event = { ...base, dispatch, status: 'scored', wallMs, ...usage, ...await scoreTask(task, dir) }
    } else {
      event = { ...base, dispatch, status: 'error', wallMs, ...usage, reason: 'worker-failed' }
    }
  } catch (error) {
    event = { ...base, dispatch, status: 'error', reason: 'worker-error', wallMs: started ? Date.now() - started : undefined }
    control.err(`${arm.id} / ${task.id}: ${error.message}`)
  } finally {
    // When the start is ambiguous, keep the workspace for recovery and abort the whole run.
    // Never delete files from under a worker whose stop/release could not be established.
    try {
      if (releaseError) throw releaseError
      if (dispatch && !released) await releaseWorker(control, dispatch, state)
      if (!dispatch && startUncertain) throw new Error('Orca start outcome is unknown')
      if (repo) requireResult(await control.call(['project', 'setup-delete', '--setup', repo, '--force']), 'setup-delete')
      await rm(dir, { recursive: true, force: true })
    } catch (error) {
      control.stopped = true
      control.cleanupPending = true
      control.err(`Cleanup pending for ${dir}${dispatch ? ` (${dispatch})` : ''}: ${error.message}`)
    }
    store.appendSync({ ...event, terminal, t: Date.now() })
  }
  return event
}

export async function runBenchmarks({ config, plan, args, store, quota, io, modelAvailability, call = orca, pause = delay }) {
  let locked = false
  const lock = path.join(store.dir, 'bench.lock')
  const control = { stopped: false, cleanupPending: false, err: io.err, call, pause }
  const stop = () => { control.stopped = true }
  if (!args['dry-run']) {
    await mkdir(store.dir, { recursive: true })
    await mkdir(lock).catch((error) => {
      if (error.code === 'EEXIST') throw new RouteError('bench_busy', `A benchmark holds ${lock}.`)
      throw error
    })
    locked = true
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  }
  let errors = 0
  try {
    for (const arm of plan.arms) {
      if (control.stopped) break
      for (const task of plan.tasks) {
        if (control.stopped) break
        const pool = await quota(arm)
        const reason = skipReason(config, arm, pool, modelAvailability)
        if (reason) {
          io.out(`skip ${arm.id} (${arm.pool}): ${reason}`)
          if (!args['dry-run']) store.appendSync({ type: 'benchmark', suite: SUITE, arm: arm.id, pool: arm.pool, status: 'skipped', reason })
          break
        }
        if (args['dry-run']) {
          io.out(`plan ${arm.id} / ${task.id} (${arm.pool}: ${pool?.state ?? 'unknown'})`)
          continue
        }
        io.out(`run ${arm.id} / ${task.id} (${arm.pool}: ${pool?.state ?? 'unknown'})`)
        const result = await trial({ task, arm, store, control })
        if (result.status === 'error') errors++
        io.out(`${result.status} ${arm.id} / ${task.id}: ${result.score?.toFixed(3) ?? result.reason} (${Number.isFinite(result.wallMs) ? `${(result.wallMs / 1000).toFixed(1)} s` : '?'})`)
      }
    }
  } finally {
    if (locked) {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      if (!control.cleanupPending) await rm(lock, { recursive: true, force: true })
    }
  }
  return errors || control.stopped ? 1 : 0
}
