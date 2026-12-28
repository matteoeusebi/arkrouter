import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'

export const CI_CACHE_FILE = 'github-ci.jsonl'

// A changed dispatch, assignment or delivery must establish its own immutable commit again.
export function ciCacheKey(job, record) {
  return createHash('sha256').update(JSON.stringify([
    'final-head-v2', job.dispatch, job.workspace, job.started, job.completed, record.title, record.spec, record.body
  ])).digest('hex')
}

export async function readCiCache(file) {
  const cached = new Map()
  if (!file) return cached
  const text = await readFile(file, 'utf8').catch(() => '')
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const { key, sha, status } = JSON.parse(line)
      if (/^[a-f\d]{64}$/.test(key) && /^[a-f\d]{40}$/.test(sha) &&
          ['passed', 'failed'].includes(status) && !cached.has(key)) cached.set(key, status)
    } catch { /* Skip a torn line or a malformed entry. */ }
  }
  return cached
}

export async function appendCiCache(file, entries) {
  if (!file || !entries.length) return
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await appendFile(file, '\n' + entries.map((entry) => JSON.stringify(entry) + '\n').join(''), { mode: 0o600 })
}
