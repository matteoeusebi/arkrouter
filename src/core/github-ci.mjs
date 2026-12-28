// GitHub supplies the result. Orca metadata and job references only identify the artifact.
import { orcaCommand } from './paths.mjs'
import { execFile } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { appendCiCache, ciCacheKey, readCiCache } from './ci-cache.mjs'
import { MINUTE, repositoryId, sameCommit } from './util.mjs'

const runFile = promisify(execFile)
const githubCircuit = { until: 0 }
const CI_BUDGET_MS = 15_000
const REQUEST_TIMEOUT_MS = 2500
const SLUG = /^[a-z\d][a-z\d._-]{0,99}$/i
const SHA = /^[a-f\d]{7,40}$/i
const FULL_SHA = /^[a-f\d]{40}$/i
const PR = /^[1-9]\d{0,8}$/
const GITHUB_LINK = /(?<![\w@./-])https:\/\/github\.com\/([a-z\d._-]+)\/([a-z\d._-]+)\/(pull|commit)\/([a-f\d]+)(?![\w%-])/gi
const BARE_SHA = /\b(?:[a-f\d]{40}|(?=[a-f\d]*[a-f])(?=[a-f\d]*\d)[a-f\d]{7,39})\b/gi

function githubRepository(project) {
  const identity = project?.providerIdentity
  if (identity?.host) {
    const { provider, host, owner, repo } = identity
    return provider === 'github' && host === 'github.com' && SLUG.test(owner ?? '') && SLUG.test(repo ?? '')
      ? `${owner.toLowerCase()}/${repo.toLowerCase()}` : null
  }
  const remote = project?.gitRemoteIdentity
  for (const address of [remote?.remoteUrl, remote?.canonicalKey]) {
    const match = /^(?:(?:https?|ssh):\/\/|git@)?(?:git@)?github\.com[/:]([^/]+)\/([^/]+?)\/?$/i.exec(address ?? '')
    if (!match) continue
    const [, owner, name] = match
    const repo = name.replace(/\.git$/i, '')
    if (SLUG.test(owner) && SLUG.test(repo)) return `${owner.toLowerCase()}/${repo.toLowerCase()}`
  }
  return null
}

function projectRepositories(projects) {
  const repos = new Map()
  for (const project of Array.isArray(projects) ? projects : []) {
    if (!Array.isArray(project?.sourceRepoIds)) continue
    const repository = githubRepository(project)
    for (const id of project.sourceRepoIds) if (repository) repos.set(id, repository)
  }
  return repos
}

function single(values) {
  const unique = new Set(values)
  return unique.size === 1 ? unique.values().next().value : null
}

function singleCommit(values) {
  const longest = [...values].sort((a, b) => b.length - a.length)[0]
  return longest && values.every((sha) => longest.startsWith(sha)) ? longest : null
}

function githubLinks(text) {
  return [...text.matchAll(GITHUB_LINK)].flatMap((match) => {
    const [url, owner, repo, kind, value] = match
    if (!SLUG.test(owner) || !SLUG.test(repo) || !(kind === 'pull' ? PR.test(value) : SHA.test(value))) return []
    return [{ repository: `${owner}/${repo}`.toLowerCase(), kind, value: value.toLowerCase(), end: match.index + url.length }]
  })
}

function ciTarget(job, record, repos) {
  const body = record.body ?? ''
  const assignment = [record.title, record.spec].filter(Boolean).join('\n')
  const taskLinks = githubLinks(assignment)
  const baseCommits = [
    ...(assignment.match(BARE_SHA) ?? []).map((sha) => sha.toLowerCase()),
    ...taskLinks.filter(({ kind }) => kind === 'commit').map((link) => link.value)
  ]
  const fromAssignment = (sha) => baseCommits.some((base) => sameCommit(sha, base))
  const deliveryLinks = githubLinks(body)
  const links = deliveryLinks.length ? deliveryLinks : taskLinks.filter(({ kind }) => kind === 'pull')
  const repository = links.length ? single(links.map((link) => link.repository)) : repos.get(repositoryId(job.workspace))
  if (!repository) return null
  const commitLinks = deliveryLinks.filter(({ kind }) => kind === 'commit').map((link) => link.value)
  const pullLinks = links.filter(({ kind }) => kind === 'pull').map((link) => link.value)
  const barePulls = (text) => [...text.matchAll(/\bPR\s+#?([1-9]\d{0,8})\b/gi)].map((hit) => hit[1])
  const deliveredPulls = barePulls(body)
  const pull = single(pullLinks.length ? pullLinks : deliveredPulls.length ? deliveredPulls : barePulls(assignment))
  // The assignment may name a base revision. Only a completion report can name a delivered SHA.
  const pullHeads = deliveryLinks.filter(({ kind }) => kind === 'pull').flatMap(({ end }) => {
    const head = /^\s*(?:\(\s*head\s+|(?:at|in|unita in)\s+(?:head\s+)?|head\s+)`?([a-f\d]{7,40})\b/i.exec(body.slice(end))?.[1]
    return head ? [head.toLowerCase()] : []
  })
  // Without the worktree, use only a pinned delivery (or the independently dated PR head).
  const finalHeads = [...body.matchAll(/\b(?:(?:new |final )?head(?: (?:sha|is|at))?|(?:final|merge) commit|committed (?:at|as|in))\s*[:=]?\s*`?([a-f\d]{7,40})\b/gi)]
    .map((match) => match[1].toLowerCase())
  const pinned = [...finalHeads, ...pullHeads]
  if (!pinned.length) pinned.push(...commitLinks)
  const commit = singleCommit(pinned.filter((sha) => !fromAssignment(sha)))
  return { repository, commit, pull, fromAssignment }
}

function worktreePath(workspace) {
  if (!repositoryId(workspace)) return null
  const directory = workspace.slice(workspace.indexOf('::') + 2)
  return path.isAbsolute(directory) ? directory : null
}

async function worktreeJournal(directory, read) {
  // A deleted checkout or a directory inside another repo must not read its parent's HEAD.
  if (!(await stat(path.join(directory, '.git')).catch(() => null))) return []
  const text = await read('git', ['-C', directory, 'reflog', '--date=unix', '--format=%H %gD', 'HEAD']).catch(() => '')
  return text.split('\n').flatMap((line) => {
    const match = /^([a-f\d]{40}) HEAD@\{(\d+)\}$/.exec(line)
    return match ? [{ sha: match[1], time: Number(match[2]) * 1000 }] : []
  })
}

async function branchLog(directory, ref, window, read) {
  const text = await read('git', [
    '-C', directory, 'log', '--first-parent', '--format=%H %ct',
    `--since-as-filter=${new Date(window.start).toISOString()}`, `--until=${new Date(window.end).toISOString()}`, ref, '--'
  ]).catch(() => '')
  return text.split('\n').flatMap((line) => {
    const [sha, seconds] = line.trim().split(' ')
    return FULL_SHA.test(sha) && /^\d+$/.test(seconds) ? [{ sha, time: Number(seconds) * 1000 }] : []
  })
}

function checkVerdict(runs, job, ref, pullOnly) {
  if (!runs.length || runs.some((check) => !check || typeof check !== 'object')) return null
  const sha = single(runs.map((check) => check.head_sha))
  if (typeof sha !== 'string' || !FULL_SHA.test(sha) || !sha.toLowerCase().startsWith(ref.toLowerCase())) return null
  // At least one check must place the revision in the job's execution window. For an
  // explicitly named immutable SHA, its checks may start after the writer finishes.
  if (!runs.some((check) => {
    const started = Date.parse(check.started_at)
    return started >= job.started && (!pullOnly || started <= job.completed)
  })) return null
  if (runs.some((check) => check.status !== 'completed')) return null
  // A check that ran out of time failed; a cancelled one was usually replaced by a newer push.
  if (runs.some((check) => ['failure', 'timed_out'].includes(check.conclusion))) return { status: 'failed', sha }
  if (runs.every((check) => ['success', 'neutral', 'skipped'].includes(check.conclusion)) &&
    runs.some((check) => check.conclusion === 'success')) return { status: 'passed', sha }
  return null
}

function githubUnavailable(error) {
  const detail = `${error?.message ?? ''}\n${error?.stderr ?? ''}`
  return ['ENOENT', 'ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(error?.code) ||
    /error connecting to api\.github\.com|i\/o timeout|connection (?:refused|reset)|tls handshake timeout|no such host|network is unreachable|unexpected eof|context deadline exceeded|rate limit exceeded|HTTP (?:401|429|5\d\d)\b/i.test(detail)
}

export async function readGithubCi(jobs, rows, {
  run = runFile, budgetMs = CI_BUDGET_MS, requestTimeoutMs = REQUEST_TIMEOUT_MS, cacheFile, cacheOnly = false,
  circuit = run === runFile ? githubCircuit : { until: 0 }
} = {}) {
  const results = new Map()
  const byDispatch = new Map(rows.map((row) => [row.dispatch, row]))
  const cached = await readCiCache(cacheFile)
  const keys = new Map()
  const candidates = jobs.filter((job) => job.role === 'writer' && job.outcome === 'success' &&
    Number.isFinite(job.started) && Number.isFinite(job.completed) && byDispatch.has(job.dispatch))
    .filter((job) => {
      const key = ciCacheKey(job, byDispatch.get(job.dispatch))
      const status = cached.get(key)
      if (status) results.set(job.dispatch, status)
      else keys.set(job.dispatch, key)
      return !status
    })
    .sort((a, b) => b.completed - a.completed)
  if (!candidates.length || cacheOnly || Date.now() < circuit.until) return results
  const added = []
  const windows = new Map()
  for (const job of candidates) {
    const directory = worktreePath(job.workspace)
    if (!directory) continue
    const window = windows.get(directory) ?? { start: Infinity, end: -Infinity }
    window.start = Math.min(window.start, job.started)
    window.end = Math.max(window.end, job.completed)
    windows.set(directory, window)
  }

  const controller = new AbortController()
  const { signal } = controller
  const stopped = new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
  const timer = setTimeout(() => controller.abort(), budgetMs)
  const read = async (bin, args) => (await run(bin, args, {
    env: { ...process.env, GH_PROMPT_DISABLED: '1' }, signal,
    timeout: requestTimeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true
  })).stdout
  let timeouts = 0
  function failGithub(error) {
    if (!signal.aborted && (githubUnavailable(error) || (error?.killed && ++timeouts >= 2))) {
      circuit.until = Date.now() + MINUTE
      controller.abort()
    }
    return null
  }

  const requests = new Map()
  const get = (endpoint, paginate = false) => {
    if (signal.aborted) return null
    if (!requests.has(endpoint)) {
      const flags = paginate ? ['--paginate', '--slurp'] : []
      requests.set(endpoint, read('gh', [
        'api', '--hostname', 'github.com', '--method', 'GET', '--cache', '15m', ...flags, endpoint
      ]).then(JSON.parse).catch(failGithub))
    }
    return requests.get(endpoint)
  }

  const journals = new Map()
  const logs = new Map()
  async function check(job, repos) {
    const target = ciTarget(job, byDispatch.get(job.dispatch), repos)
    if (!target) return
    const base = `repos/${target.repository}`
    const directory = worktreePath(job.workspace)
    if (directory && !journals.has(directory)) journals.set(directory, worktreeJournal(directory, read))
    // Orca may reuse a worktree on a different branch after the dispatch completes.
    const head = (await journals.get(directory))?.find(({ time }) => time <= job.completed)
    const logKey = head && `${directory}\0${head.sha}`
    if (logKey && !logs.has(logKey)) logs.set(logKey, branchLog(directory, head.sha, windows.get(directory), read))
    const latest = (await logs.get(logKey))?.find(({ time }) => time >= job.started && time <= job.completed)
    const pinned = latest?.sha ?? target.commit
    const ref = pinned ?? (target.pull ? (await get(`${base}/pulls/${target.pull}`))?.head?.sha : null)
    if (typeof ref !== 'string' || !SHA.test(ref) || (!pinned && !FULL_SHA.test(ref)) ||
      target.fromAssignment(ref.toLowerCase())) return
    const pages = await get(`${base}/commits/${ref}/check-runs?filter=latest&per_page=100`, true)
    if (!Array.isArray(pages) || !pages.every((page) => Array.isArray(page?.check_runs))) return
    const verdict = checkVerdict(pages.flatMap((page) => page.check_runs), job, ref, !pinned)
    if (!verdict || target.fromAssignment(verdict.sha.toLowerCase())) return
    const commit = await get(`${base}/git/commits/${verdict.sha}`)
    const committed = Date.parse(commit?.committer?.date)
    if (!signal.aborted && commit?.sha === verdict.sha && committed >= job.started && committed <= job.completed) {
      results.set(job.dispatch, verdict.status)
      added.push({ key: keys.get(job.dispatch), ...verdict })
    }
  }

  async function scan() {
    try { await read('gh', ['--version']) } catch (error) { return failGithub(error) }
    if (signal.aborted) return
    const projects = await read(orcaCommand(), ['project', 'list', '--json', '--environment', 'local'])
      .then((text) => JSON.parse(text).result?.projects).catch(() => undefined)
    const repos = projectRepositories(projects)
    // Share requests across jobs and limit the number of simultaneous CLI processes.
    for (let at = 0; at < candidates.length && !signal.aborted; at += 6) {
      await Promise.all(candidates.slice(at, at + 6).map((job) => check(job, repos)))
    }
  }

  try {
    await Promise.race([scan(), stopped])
    await appendCiCache(cacheFile, added).catch(() => {})
    return results
  } finally {
    clearTimeout(timer)
  }
}
