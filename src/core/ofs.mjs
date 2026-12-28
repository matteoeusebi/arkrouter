// Reads Open Factory Spec scorers and benchmark suites. It does not score with a model and does not run benchmarks.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSchema, validateSchema } from './schema.mjs'
import { YamlError } from './yaml.mjs'

const MAX_CHARS = 256 * 1024
const YAML_PACKAGE_MISSING = 'YAML_PACKAGE_MISSING'

let yamlParse

function yamlPackageError() {
  const error = new Error('Missing YAML parser. Reinstall Arkrouter.')
  error.code = YAML_PACKAGE_MISSING
  return error
}

export function yamlPackageMessage(locale) {
  return locale === 'it'
    ? 'Lettore YAML mancante. Reinstalla Arkrouter.'
    : 'Missing YAML parser. Reinstall Arkrouter.'
}

/** Today's label scores, used when the yaml package is not installed. */
function todayOutcome() {
  return {
    labels: [
      { value: 'success', score: 1 },
      { value: 'failure', score: 0 },
      { value: 'cancellation', score: 0 },
      { value: 'interruption', score: 0 }
    ]
  }
}

function rethrowMissingPackage(error) {
  if (error?.code === YAML_PACKAGE_MISSING) throw error
}

async function loadYamlParse() {
  if (yamlParse) return yamlParse
  try {
    const mod = await import('../../vendor/yaml/index.mjs')
    yamlParse = mod.parse
    return yamlParse
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') throw yamlPackageError()
    throw error
  }
}

/** OFS frontmatter, suite files and task files. The hand reader stays unused here. */
export async function parseOfs(text) {
  const parse = await loadYamlParse()
  if (typeof text !== 'string') throw new YamlError('YAML must be text')
  if (text.length > MAX_CHARS) throw new YamlError('YAML is larger than 256KB')
  if (text.includes('\0')) throw new YamlError('YAML contains a null byte')
  try {
    return parse(text, { uniqueKeys: true })
  } catch (error) {
    throw new YamlError(error.message)
  }
}

export function bundledScorersDir() {
  return fileURLToPath(new URL('../../scorers', import.meta.url))
}

export function schemaDir() {
  return fileURLToPath(new URL('../../vendor/open-factory-spec/a2e08ab/schemas/', import.meta.url))
}

/** The data-folder scorers/ when it has any scorer.md, otherwise the bundled directory. */
export function scorerRoot(dir) {
  const user = path.join(dir, 'scorers')
  return listScorerFiles(user).length ? user : bundledScorersDir()
}

/**
 * The scorer used to turn an outcome label into a number.
 * A broken file in the data folder falls back to the bundled file, so the printed score stays on today's scale.
 */
export async function outcomeScorer(dir) {
  try {
    const root = scorerRoot(dir)
    const found = await findOutcome(root)
    if (found) return found
    if (path.resolve(root) !== path.resolve(bundledScorersDir())) {
      const fallback = await findOutcome(bundledScorersDir())
      if (fallback) return fallback
    }
    throw new Error('no valid outcome scorer')
  } catch (error) {
    if (error?.code === YAML_PACKAGE_MISSING) return todayOutcome()
    throw error
  }
}

/**
 * A finite number is already a reward and is returned unchanged.
 * A string that matches a label returns that label's score. Anything else is undefined.
 */
export function outcomeScore(outcome, scorer) {
  if (typeof outcome === 'number' && Number.isFinite(outcome)) return outcome
  if (typeof outcome !== 'string' || !scorer?.labels) return undefined
  const label = scorer.labels.find((item) => item.value === outcome)
  return label ? label.score : undefined
}

export async function listScorers(dir) {
  const root = scorerRoot(dir)
  const files = (await Promise.all(listScorerFiles(root).map((file) => loadScorerFile(file)))).filter(Boolean)
  markRepeatedNames(files, 'scorer')
  return {
    root,
    bundled: path.resolve(root) === path.resolve(bundledScorersDir()),
    files
  }
}

export async function loadScorerFile(file) {
  const slug = path.basename(path.dirname(file))
  try {
    const slugDir = path.dirname(file)
    const chainKind = walkDirectories(path.dirname(slugDir), slugDir)
    if (chainKind !== 'dir' && chainKind !== 'missing') throw new YamlError('refusing to follow a symlink')
    const text = readText(file)
    const { yaml, body } = splitFrontmatter(text)
    const data = await parseOfs(yaml)
    const errors = [
      ...validateSchema(data, readSchema(schemaDir(), 'scorer.schema.json'), schemaDir()),
      ...scorerSpec(data, body)
    ]
    return { file, slug, ok: errors.length === 0, errors, data, body }
  } catch (error) {
    rethrowMissingPackage(error)
    if (error?.code === 'ENOENT') return null
    return { file, slug, ok: false, errors: [error.message], data: null, body: '' }
  }
}

export async function listBenchmarks(dir) {
  const root = path.join(dir, 'benchmarks')
  const rootKind = directoryKind(root)
  if (rootKind === 'missing') return { root, suites: [] }
  if (rootKind === 'symlink') return { root, suites: [failedSuite(root, 'refusing to follow a symlink')] }
  let names = []
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  const suites = await Promise.all(names.map((name) => loadSuite(path.join(root, name))))
  markRepeatedNames(suites, 'suite')
  return { root, suites }
}

export async function loadSuite(dir) {
  const slug = path.basename(dir)
  const file = path.join(dir, 'suite.yaml')
  try {
    const parentKind = walkDirectories(path.dirname(dir), dir)
    if (parentKind !== 'dir') throw new YamlError('not a regular file')
    const data = await parseOfs(readText(file))
    const errors = [
      ...validateSchema(data, readSchema(schemaDir(), 'benchmark-suite.schema.json'), schemaDir()),
      ...suiteSpec(data, dir)
    ]
    const tasks = await Promise.all(taskFiles(dir).map((taskFile) => loadTaskFile(taskFile, path.dirname(dir))))
    for (const task of tasks) if (!task.ok) errors.push(...task.errors.map((error) => `${path.basename(task.file)}: ${error}`))
    return { dir, slug, ok: errors.length === 0 && tasks.every((task) => task.ok), errors, data, tasks }
  } catch (error) {
    rethrowMissingPackage(error)
    const missing = error?.code === 'ENOENT' && path.basename(error.path ?? '') === 'suite.yaml'
    return { dir, slug, ok: false, errors: [missing ? 'suite.yaml is missing' : error.message], data: null, tasks: [] }
  }
}

export async function formatScorers(dir, locale = 'en') {
  let list
  try {
    await loadYamlParse()
    list = await listScorers(dir)
  } catch (error) {
    if (error?.code === YAML_PACKAGE_MISSING) return { ok: false, body: yamlPackageMessage(locale) }
    throw error
  }
  const text = TEXT[locale] ?? TEXT.en
  const where = list.bundled ? text.bundled : text.data
  const lines = [`${text.scorers} (${where}): ${list.root}`]
  if (!list.files.length) lines.push(text.noScorers)
  for (const file of list.files) {
    const name = display(file.data, locale, 'name') || file.slug
    lines.push(`- ${file.slug}: ${name} — ${file.ok ? text.valid : text.invalid}`)
    if (file.ok) {
      const labels = file.data.labels.map((label) => `${label.value} ${label.score}`).join(', ')
      lines.push(`  ${text.threshold} ${file.data.passingScore}, ${text.sampling} ${file.data.samplingRate ?? 100}, ${text.labels}: ${labels}`)
    }
    for (const error of file.errors) lines.push(`  ${translateDiagnostic(error, locale)}`)
  }
  return { ok: list.files.every((file) => file.ok), body: lines.join('\n') }
}

export async function formatBenchmarks(dir, locale = 'en') {
  let list
  try {
    await loadYamlParse()
    list = await listBenchmarks(dir)
  } catch (error) {
    if (error?.code === YAML_PACKAGE_MISSING) return { ok: false, body: yamlPackageMessage(locale) }
    throw error
  }
  const text = TEXT[locale] ?? TEXT.en
  const lines = [text.benchmarks]
  if (!list.suites.length) lines.push(text.noBenchmarks)
  for (const suite of list.suites) {
    const name = suite.data?.name || suite.slug
    const count = Array.isArray(suite.data?.tasks) ? suite.data.tasks.length : 0
    const configs = Array.isArray(suite.data?.configurations) ? suite.data.configurations.length : 0
    lines.push(`- ${suite.slug}: ${name} — ${suite.ok ? text.valid : text.invalid} (${count} ${text.tasks}, ${configs} ${text.configurations})`)
    for (const error of suite.errors) lines.push(`  ${translateDiagnostic(error, locale)}`)
  }
  lines.push(text.notRun)
  return { ok: list.suites.every((suite) => suite.ok), body: lines.join('\n') }
}

const TEXT = {
  en: {
    scorers: 'Scorers',
    bundled: 'bundled file',
    data: 'data folder',
    noScorers: 'No scorer files.',
    valid: 'valid',
    invalid: 'invalid',
    threshold: 'passing score',
    sampling: 'sampling',
    labels: 'labels',
    benchmarks: 'Benchmark suites (list and validate only):',
    noBenchmarks: 'No benchmark suites in the data folder.',
    tasks: 'tasks',
    configurations: 'configurations',
    notRun: 'Named workers are not checked against a workers/ directory. Arkrouter does not run benchmarks.'
  },
  it: {
    scorers: 'Valutatori',
    bundled: 'file incluso',
    data: 'cartella dati',
    noScorers: 'Nessun file di valutatore.',
    valid: 'valido',
    invalid: 'non valido',
    threshold: 'soglia',
    sampling: 'campionamento',
    labels: 'etichette',
    benchmarks: 'Suite di benchmark (solo elenco e convalida):',
    noBenchmarks: 'Nessuna suite di benchmark nella cartella dati.',
    tasks: 'compiti',
    configurations: 'configurazioni',
    notRun: 'I worker nominati non sono confrontati con una cartella workers/. Arkrouter non esegue i benchmark.'
  }
}

async function findOutcome(root) {
  const files = (await Promise.all(listScorerFiles(root).map((file) => loadScorerFile(file)))).filter(Boolean)
  markRepeatedNames(files, 'scorer')
  for (const loaded of files) {
    if (loaded.ok && loaded.data?.['x-arkrouter']?.kind === 'outcome') return loaded.data
  }
  return null
}

function listScorerFiles(root) {
  const rootKind = directoryKind(root)
  if (rootKind === 'missing' || rootKind === 'symlink') return []
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const files = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue
    const dir = path.join(root, entry.name)
    if (directoryKind(dir) !== 'dir') continue
    let inner = []
    try {
      inner = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    const scorer = inner.find((item) => item.name === 'scorer.md')
    if (scorer && !scorer.isDirectory()) files.push(path.join(dir, 'scorer.md'))
  }
  return files.sort()
}

function markRepeatedNames(items, kind) {
  const counts = new Map()
  for (const item of items) {
    const name = item.data?.name
    if (typeof name !== 'string' || name === '') continue
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const label = kind === 'scorer' ? 'scorer name' : 'suite name'
  for (const item of items) {
    const name = item.data?.name
    if (typeof name !== 'string' || (counts.get(name) ?? 0) < 2) continue
    item.ok = false
    item.errors.push(`spec: ${label} "${name}" is repeated`)
  }
}

function scorerSpec(data, body) {
  if (!data || typeof data !== 'object') return ['spec: scorer frontmatter must be a map']
  const errors = []
  if (!String(body ?? '').trim()) errors.push('spec: rubric body is empty')
  const labels = Array.isArray(data.labels) ? data.labels : []
  const values = labels.map((label) => label?.value)
  if (new Set(values).size !== values.length) errors.push('spec: label values must be unique')
  const scores = labels.map((label) => label?.score).filter((score) => typeof score === 'number')
  if (typeof data.passingScore === 'number' && scores.length) {
    if (!scores.some((score) => score >= data.passingScore)) errors.push('spec: no label scores at or above passingScore')
    if (!scores.some((score) => score < data.passingScore)) errors.push('spec: no label scores below passingScore')
  }
  return errors
}

function suiteSpec(data, dir) {
  if (!data || typeof data !== 'object') return ['spec: suite must be a map']
  const errors = []
  const names = (data.configurations ?? []).map((item) => item?.name).filter((name) => typeof name === 'string')
  const seen = new Set()
  for (const name of names) {
    if (seen.has(name)) errors.push(`spec: configuration name "${name}" is repeated`)
    seen.add(name)
  }
  const listed = Array.isArray(data.tasks) ? data.tasks : []
  const files = new Set(taskFiles(dir).map((file) => path.basename(file, '.yaml')))
  for (const slug of listed) if (!files.has(slug)) errors.push(`spec: task "${slug}" has no file`)
  for (const slug of files) if (!listed.includes(slug)) errors.push(`spec: task file "${slug}" is not listed`)
  return errors
}

async function loadTaskFile(file, root) {
  try {
    const parentKind = walkDirectories(root, path.dirname(file))
    if (parentKind === 'symlink') throw new YamlError('refusing to follow a symlink')
    const data = await parseOfs(readText(file))
    const errors = validateSchema(data, readSchema(schemaDir(), 'benchmark-task.schema.json'), schemaDir())
    return { file, ok: errors.length === 0, errors, data }
  } catch (error) {
    rethrowMissingPackage(error)
    return { file, ok: false, errors: [error.message], data: null }
  }
}

function taskFiles(dir) {
  const tasks = path.join(dir, 'tasks')
  const kind = walkDirectories(path.dirname(dir), tasks)
  if (kind === 'missing' || kind === 'other') return []
  if (kind !== 'dir') throw new YamlError('refusing to follow a symlink')
  try {
    return readdirSync(tasks, { withFileTypes: true })
      .filter((entry) => entry.name.endsWith('.yaml') && !entry.name.startsWith('.') && !entry.isDirectory())
      .map((entry) => path.join(tasks, entry.name))
      .sort()
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
}

function splitFrontmatter(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) throw new YamlError('scorer file must start with ---')
  const rest = text.slice(text.indexOf('\n') + 1)
  const end = rest.search(/^---\s*$/m)
  if (end < 0) throw new YamlError('scorer file is missing the closing ---')
  const yaml = rest.slice(0, end)
  const after = rest.slice(end)
  const lineEnd = after.indexOf('\n')
  return { yaml, body: lineEnd < 0 ? '' : after.slice(lineEnd + 1) }
}

function display(data, locale, field) {
  if (!data) return ''
  if (locale === 'it' && data['x-arkrouter']?.it?.[field]) return data['x-arkrouter'].it[field]
  return data[field] ?? ''
}

function failedSuite(dir, message) {
  return { dir, slug: path.basename(dir), ok: false, errors: [message], data: null, tasks: [] }
}

/** lstat of root and every directory down to leaf. A symlink stops the walk. */
function walkDirectories(root, leaf) {
  const base = path.resolve(root)
  const target = path.resolve(leaf)
  const rel = path.relative(base, target)
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new YamlError('refusing to follow a symlink')
  let current = base
  let kind = directoryKind(current)
  if (kind === 'symlink') throw new YamlError('refusing to follow a symlink')
  if (rel === '') return kind
  for (const part of rel.split(path.sep)) {
    if (kind !== 'dir') return kind
    current = path.join(current, part)
    kind = directoryKind(current)
    if (kind === 'symlink') throw new YamlError('refusing to follow a symlink')
  }
  return kind
}

function directoryKind(file) {
  let stat
  try {
    stat = lstatSync(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing'
    throw error
  }
  if (stat.isSymbolicLink()) return 'symlink'
  if (stat.isDirectory()) return 'dir'
  return 'other'
}

function readText(file) {
  // Windows lacks O_NOFOLLOW. Check the path on both sides of open and compare file identities.
  const before = constants.O_NOFOLLOW ? null : lstatSync(file, { bigint: true })
  if (before?.isSymbolicLink()) throw new YamlError('refusing to follow a symlink')
  let fd
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  } catch (error) {
    if (error?.code === 'ELOOP') throw new YamlError('refusing to follow a symlink')
    throw error
  }
  try {
    if (before) {
      const opened = fstatSync(fd, { bigint: true })
      const after = lstatSync(file, { bigint: true })
      if (!opened.ino || [before, after].some((s) => s.isSymbolicLink() || s.dev !== opened.dev || s.ino !== opened.ino)) {
        throw new YamlError('refusing to follow a symlink')
      }
    }
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new YamlError('not a regular file')
    if (stat.size > MAX_CHARS) throw new YamlError('file is larger than 256KB')
    const buf = Buffer.alloc(stat.size)
    let off = 0
    while (off < stat.size) {
      const n = readSync(fd, buf, off, stat.size - off, null)
      if (n === 0) break
      off += n
    }
    return buf.toString('utf8', 0, off)
  } finally {
    closeSync(fd)
  }
}

/** Printed diagnostics. Stored errors stay English so checks can match one string. */
export function translateDiagnostic(message, locale) {
  if (locale !== 'it' || typeof message !== 'string') return message
  const line = message.match(/ \(line (\d+)\)$/)
  const body = line ? message.slice(0, -line[0].length) : message
  const translated = translateBody(body)
  return line ? `${translated} (riga ${line[1]})` : translated
}

function translateBody(message) {
  const task = message.match(/^(.+\.yaml): (.+)$/)
  if (task) return `${task[1]}: ${translateBody(task[2])}`
  if (message.startsWith('spec: ')) return `spec: ${translatePhrase(message.slice(6), SPEC_PHRASES)}`
  if (message.startsWith('$.') || message.startsWith('$:')) {
    const cut = message.indexOf(': ')
    if (cut !== -1) return `${message.slice(0, cut)}: ${translatePhrase(message.slice(cut + 2), SCHEMA_PHRASES)}`
  }
  return translatePhrase(message, YAML_PHRASES)
}

function translatePhrase(detail, phrases) {
  for (const [pattern, replacement] of phrases) {
    if (pattern.test(detail)) return detail.replace(pattern, replacement)
  }
  return detail
}

const SPEC_PHRASES = [
  [/^scorer frontmatter must be a map$/, 'il frontmatter del valutatore deve essere una mappa'],
  [/^rubric body is empty$/, 'il testo della rubrica è vuoto'],
  [/^label values must be unique$/, 'i valori delle etichette devono essere univoci'],
  [/^no label scores at or above passingScore$/, 'nessuna etichetta raggiunge la soglia'],
  [/^no label scores below passingScore$/, 'nessuna etichetta è sotto la soglia'],
  [/^suite must be a map$/, 'la suite deve essere una mappa'],
  [/^configuration name "(.+)" is repeated$/, 'nome della configurazione "$1" ripetuto'],
  [/^task "(.+)" has no file$/, 'il compito "$1" non ha un file'],
  [/^task file "(.+)" is not listed$/, 'il file del compito "$1" non è nell\'elenco'],
  [/^scorer name "(.+)" is repeated$/, 'nome del valutatore "$1" ripetuto'],
  [/^suite name "(.+)" is repeated$/, 'nome della suite "$1" ripetuto']
]

const SCHEMA_PHRASES = [
  [/^not allowed$/, 'non consentito'],
  [/^schema is not an object$/, 'lo schema non è un oggetto'],
  [/^matches no alternative$/, 'non corrisponde a nessuna alternativa'],
  [/^expected one alternative, matched (\d+)$/, 'attesa una sola alternativa, trovate $1'],
  [/^should not match$/, 'non deve corrispondere'],
  [/^shorter than (\d+)$/, 'più corto di $1'],
  [/^longer than (\d+)$/, 'più lungo di $1'],
  [/^does not match (.+)$/, 'non corrisponde a $1'],
  [/^below (.+)$/, 'sotto $1'],
  [/^above (.+)$/, 'sopra $1'],
  [/^fewer than (\d+) items$/, 'meno di $1 elementi'],
  [/^items are not unique$/, 'elementi non univoci'],
  [/^value is not in the enum$/, 'valore fuori dall\'elenco'],
  [/^missing (.+)$/, 'manca $1'],
  [/^unknown property$/, 'proprietà sconosciuta'],
  [/^expected (.+)$/, 'atteso $1']
]

const YAML_PHRASES = [
  [/^YAML must be text$/, 'lo YAML deve essere testo'],
  [/^YAML is larger than 256KB$/, 'lo YAML è più grande di 256KB'],
  [/^YAML contains a null byte$/, 'lo YAML contiene un byte nullo'],
  [/^extra content after the document$/, 'contenuto extra dopo il documento'],
  [/^document markers are not supported$/, 'i marcatori di documento non sono supportati'],
  [/^line is indented too far$/, 'la riga è indentata troppo'],
  [/^expected a key$/, 'attesa una chiave'],
  [/^duplicate key "(.+)"$/, 'chiave duplicata "$1"'],
  [/^line is less indented than the block scalar$/, 'la riga è meno indentata dello scalare a blocco'],
  [/^tabs are not allowed for indentation$/, 'i tab non sono ammessi per l\'indentazione'],
  [/^anchors, aliases, tags and merge keys are not supported$/, 'ancore, alias, tag e chiavi di unione non sono supportati'],
  [/^unclosed quote$/, 'virgolette non chiuse'],
  [/^trailing content after a quoted value$/, 'contenuto dopo un valore tra virgolette'],
  [/^trailing content after a flow value$/, 'contenuto dopo un valore flow'],
  [/^nested block markers are not supported$/, 'i marcatori di blocco annidati non sono supportati'],
  [/^trailing comma in a flow sequence$/, 'virgola finale in una sequenza flow'],
  [/^trailing comma in a flow map$/, 'virgola finale in una mappa flow'],
  [/^malformed flow sequence$/, 'sequenza flow malformata'],
  [/^malformed flow map$/, 'mappa flow malformata'],
  [/^malformed flow value$/, 'valore flow malformato'],
  [/^unclosed flow sequence$/, 'sequenza flow non chiusa'],
  [/^unclosed flow map$/, 'mappa flow non chiusa'],
  [/^unclosed flow value$/, 'valore flow non chiuso'],
  [/^expected : in a flow map$/, 'atteso : in una mappa flow'],
  [/^expected a flow value$/, 'atteso un valore flow'],
  [/^refusing to follow a symlink$/, 'rifiuto di seguire un collegamento simbolico'],
  [/^not a regular file$/, 'non è un file regolare'],
  [/^file is larger than 256KB$/, 'file più grande di 256KB'],
  [/^scorer file must start with ---$/, 'il file del valutatore deve iniziare con ---'],
  [/^scorer file is missing the closing ---$/, 'al file del valutatore manca la chiusura ---'],
  [/^this platform cannot refuse symlinks$/, 'questa piattaforma non può rifiutare i collegamenti simbolici'],
  [/^suite\.yaml is missing$/, 'manca suite.yaml']
]
