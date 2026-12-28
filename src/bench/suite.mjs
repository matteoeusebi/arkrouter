import { execFile, fork } from 'node:child_process'
import { randomInt, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const writer = (id, name, prompt, cases) => ({
  id, role: 'writer', output: 'solution.mjs',
  files: { 'solution.mjs': `export function ${name}() { throw new Error('Implement this function') }\n` },
  prompt, name, cases
})

const reviewBefore = `export function total(items, discount, shipping) {
  const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0)
  const savings = Math.min(subtotal, discount)
  return subtotal - savings + shipping
}
`
const reviewAfter = `export function total(items, discount, shipping) {
  const subtotal = items.reduce((sum, item) => sum + item.price + item.quantity, 0)
  const cappedDiscount = Math.min(subtotal, discount)
  const discountedSubtotal = subtotal - cappedDiscount
  return discountedSubtotal - shipping
}
`

export const SUITE = 'objective-v1'
export const TASKS = [
  writer('writer-ranges', 'mergeRanges',
    'Implement mergeRanges(ranges) in solution.mjs. Accept an array of closed integer pairs [start, end] with start <= end. Return sorted pairs merging overlapping or directly adjacent ranges. Do not mutate the input.',
    [
      [[], []],
      [[[7, 9], [1, 2], [3, 5]], [[1, 5], [7, 9]]],
      [[[2, 8], [2, 3], [4, 10]], [[2, 10]]],
      [[[-5, -2], [-3, 1], [1, 1]], [[-5, 1]]],
      [[[4, 4], [1, 1], [4, 4]], [[1, 1], [4, 4]]]
    ]),
  writer('writer-stock', 'stockTotals',
    'Implement stockTotals(entries) in solution.mjs. Each entry is [sku, integer delta]. Return pairs [sku, net] for strictly positive totals, sorted by SKU using JavaScript string ordering. Do not mutate the input.',
    [
      [[], []],
      [[['b', 2], ['a', 1], ['b', -1]], [['a', 1], ['b', 1]]],
      [[['a', 2], ['a', -2], ['c', -1]], []],
      [[['constructor', 4], ['__proto__', 2], ['toString', 1]], [['__proto__', 2], ['constructor', 4], ['toString', 1]]],
      [[['é', 3], ['Z', 2], ['A', -1], ['A', 3]], [['A', 2], ['Z', 2], ['é', 3]]]
    ]),
  {
    id: 'reviewer-total', role: 'reviewer', output: 'answer.json',
    files: { 'total.mjs': reviewBefore }, patch: { 'total.mjs': reviewAfter },
    prompt: [
      'Review the uncommitted diff (git diff) for behavioral regressions. Prices and quantities are nonnegative, discounts capped at subtotal, shipping added to the total.',
      'Probe "quantity": one item with price 5 and quantity 2, discount 0, shipping 0. Probe "delivery": no items, discount 0, shipping 3.',
      'Write answer.json as an array of findings. For each distinct bug include file, line (exact new-file line), probe (the probe that isolates the regression), expected (correct numeric total), and actual (numeric total in the diff).'
    ].join(' '),
    findings: [
      ['total.mjs', 2, 'quantity', 10, 7],
      ['total.mjs', 5, 'delivery', 3, -3]
    ]
  },
  {
    id: 'translator-ui', role: 'translator', output: 'answer.json',
    files: {
      'strings.json': JSON.stringify({
        saved: 'Draft saved in {workspace}',
        sent: '{count} messages sent',
        reset: 'Reset your password by {date}',
        limits: '{used} of {total} credits used'
      }, null, 2)
    },
    prompt: 'Translate strings.json into Italian. Write answer.json as an object with the same keys. Keep placeholders exactly, including their braces. Glossary: draft = bozza, workspace = area di lavoro, messages = messaggi, password = password, credits = crediti. Character limits: saved 48, sent 30, reset 40, limits 44.',
    translations: {
      saved: [['{workspace}'], ['bozza', 'area di lavoro'], 48],
      sent: [['{count}'], ['messaggi'], 30],
      reset: [['{date}'], ['password'], 40],
      limits: [['{used}', '{total}'], ['crediti'], 44]
    }
  },
  {
    id: 'researcher-inventory', role: 'researcher', output: 'answer.json',
    files: {
      'inventory.csv': 'sku,warehouse,status\nM-42,Rome,ready\nM-42,Milan,hold\nA-18,Milan,ready\nA-18,Turin,ready\n',
      'dispatch.txt': 'Ticket 402: Milan to Turin, A-18, ST-13\nTicket 403: Rome to Milan, M-42, ST-19\n'
    },
    prompt: 'Use the local inventory.csv and dispatch.txt. Write answer.json mapping the following keys to exact strings from the files. hold: warehouse holding M-42. rome: SKU ready in Rome. ticket: transfer code for ticket 402. destination: destination of ticket 403.',
    answers: { hold: 'Milan', rome: 'M-42', ticket: 'ST-13', destination: 'Milan' }
  },
  {
    id: 'researcher-release', role: 'researcher', output: 'answer.json',
    files: {
      'releases.txt': 'Atlas 3.1 RC | ALG-41 | 2026-03-20\nAtlas 3.0 Stable | ALG-37 | 2026-03-12\nNadir 2.2 Stable | NDR-17 | 2026-03-20\n',
      'owners.txt': 'ALG-41 | Trevi\nALG-37 | Navigli\nNDR-17 | Brera\n'
    },
    prompt: 'Use releases.txt and owners.txt. Write answer.json mapping these keys to exact strings: stableAtlas (version of the stable Atlas release), owner (team owning that release), nadir (issue for Nadir 2.2), atlasDate (date of the Atlas RC).',
    answers: { stableAtlas: '3.0', owner: 'Navigli', nadir: 'NDR-17', atlasDate: '2026-03-20' }
  }
]

export function instantiateTask(task) {
  if (task.role === 'writer') {
    const offset = randomInt(-10_000, 10_000)
    const factor = randomInt(2, 1000)
    const transform = task.name === 'mergeRanges'
      ? ([first, last]) => [first + offset, last + offset]
      : ([sku, count]) => [sku, count * factor]
    return { ...task, cases: task.cases.map(([input, expected]) => [input.map(transform), expected.map(transform)]) }
  }
  if (task.role === 'reviewer') {
    const price = randomInt(5, 50)
    const quantity = randomInt(2, 20)
    const shipping = randomInt(2, 50)
    const prompt = task.prompt.replace('price 5 and quantity 2', `price ${price} and quantity ${quantity}`).replace('shipping 3.', `shipping ${shipping}.`)
    return { ...task, prompt, findings: [
      ['total.mjs', 2, 'quantity', price * quantity, price + quantity],
      ['total.mjs', 5, 'delivery', shipping, -shipping]
    ] }
  }
  if (task.role === 'researcher') {
    const range = randomInt(100_000, 900_000)
    const cities = ['Bari', 'Genoa', 'Parma']
    const labels = new Map([
      ...['Rome', 'Milan', 'Turin'].map((city, index) => [city, cities[(range + index) % cities.length]]),
      ['Navigli', `Team-${range}`], ['3.0', `3.${range}`], ['2026-03-20', `2027-03-${randomInt(10, 28)}`]
    ])
    const replaceValues = (text) => text.replace(/\b(?:[A-Z]+-\d+|Rome|Milan|Turin|Navigli|3\.0|2026-03-20)\b/g, (value) => {
      if (!labels.has(value)) labels.set(value, value.replace(/\d+$/, String(range + labels.size)))
      return labels.get(value)
    })
    return {
      ...task,
      files: Object.fromEntries(Object.entries(task.files).map(([file, text]) => [file, replaceValues(text)])),
      prompt: replaceValues(task.prompt),
      answers: Object.fromEntries(Object.entries(task.answers).map(([key, value]) => [key, replaceValues(value)]))
    }
  }
  return task
}

export async function prepareTask(task, dir) {
  for (const [file, contents] of Object.entries(task.files)) await writeFile(path.join(dir, file), contents)
  await exec('git', ['init', '-q'], { cwd: dir })
  await exec('git', ['add', '--all'], { cwd: dir })
  await exec('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Arkrouter', '-c', 'user.email=bench@localhost',
    'commit', '-qm', 'Benchmark fixture'
  ], { cwd: dir })
  for (const [file, contents] of Object.entries(task.patch ?? {})) await writeFile(path.join(dir, file), contents)
}

const checks = (passed, total) => ({ score: passed / total, passed, checks: total })
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// Verbs and other content words paired with each source string. This is a fixed rubric for
// these four strings, not a general language detector. Loanwords such as password are allowed.
const ITALIAN_WORDS = {
  saved: new Set(['salvata', 'salvato', 'salvataggio', 'memorizzata', 'registrata', 'archiviata', 'conservata']),
  sent: new Set(['inviati', 'trasmessi', 'spediti', 'inoltrati']),
  reset: new Set(['reimposta', 'reimpostare', 'reimpostazione', 'ripristina', 'ripristinare', 'ripristino', 'azzera', 'cambia', 'modifica']),
  limits: new Set(['usati', 'utilizzati', 'consumati', 'spesi', 'impiegati', 'esauriti'])
}
const ENGLISH_WORDS = new Set(['draft', 'saved', 'workspace', 'messages', 'sent', 'reset', 'your', 'by', 'credits', 'used', 'of', 'the'])


async function scoreWriter(task, file) {
  const source = await readFile(file, 'utf8')
  const nonce = randomUUID()
  const childPath = fileURLToPath(new URL('./writer-child.mjs', import.meta.url))
  const child = fork(childPath, [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: {},
    execArgv: ['--permission', `--allow-fs-read=${childPath}`, '--experimental-vm-modules']
  })
  const passed = new Set()
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    child.on('message', (message) => {
      const pair = task.cases[message?.index]
      if (message?.nonce !== nonce || !pair || typeof message.value !== 'string') return
      try {
        const [actual, after] = JSON.parse(message.value)
        const [input, expected] = pair
        if (isDeepStrictEqual(actual, expected) && isDeepStrictEqual(after, input)) passed.add(message.index)
      } catch {
        // Invalid values do not count as passing cases.
      }
    })
    child.once('error', () => child.kill())
    child.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
    child.send({ nonce, source, name: task.name, inputs: task.cases.map(([input]) => input) }, (error) => {
      if (error) child.kill()
    })
  })
  return checks(passed.size, task.cases.length)
}

export async function scoreTask(task, dir) {
  const file = path.join(dir, task.output)
  const info = await lstat(file).catch(() => null)
  const readable = info?.isFile() && info.size <= 64 * 1024
  if (task.role === 'writer') return readable ? scoreWriter(task, file) : checks(0, task.cases.length)
  let answer
  try {
    if (readable) answer = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    // Invalid submissions have no correct answers.
  }
  if (task.role === 'reviewer') {
    const remaining = new Set(task.findings.map((item) => JSON.stringify(item)))
    let falseAlarms = 0
    for (const item of Array.isArray(answer) ? answer : []) {
      const key = JSON.stringify([item?.file, item?.line, item?.probe, item?.expected, item?.actual])
      if (!remaining.delete(key)) falseAlarms++
    }
    const missed = remaining.size
    const found = task.findings.length - missed
    return { score: found / (found + falseAlarms + 2 * missed), found, falseAlarms, missed }
  }
  if (task.role === 'researcher') {
    const items = Object.entries(task.answers)
    return checks(items.filter(([key, value]) => answer?.[key] === value).length, items.length)
  }
  let passed = 0
  let total = 0
  for (const [key, [placeholders, glossary, limit]] of Object.entries(task.translations)) {
    const value = typeof answer?.[key] === 'string' ? answer[key] : ''
    const words = value.replace(/\{[^{}]*\}/g, '').toLocaleLowerCase('it').match(/\p{L}+/gu) ?? []
    const italian = words.some((word) => ITALIAN_WORDS[key].has(word)) && !words.some((word) => ENGLISH_WORDS.has(word))
    total += glossary.length + 3
    if (!italian) continue
    passed++
    if (equal((value.match(/\{[^{}]*\}/g) ?? []).sort(), [...placeholders].sort())) passed++
    for (const term of glossary) if (` ${words.join(' ')} `.includes(` ${term} `)) passed++
    if (value.trim() && [...value].length <= limit) passed++
  }
  return checks(passed, total)
}
