// A small YAML 1.2 subset: block maps, block sequences, scalars and block scalars.
// Flow collections, anchors, aliases, tags and merge keys are rejected.

const MAX_CHARS = 256 * 1024
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

export class YamlError extends Error {
  constructor(message, line) {
    super(line ? `${message} (line ${line})` : message)
    this.name = 'YamlError'
    this.line = line
  }
}

/** Parses one YAML document. Returns a plain value. Throws YamlError. */
export function parseYaml(text) {
  if (typeof text !== 'string') throw new YamlError('YAML must be text')
  if (text.length > MAX_CHARS) throw new YamlError('YAML is larger than 256KB')
  if (text.includes('\0')) throw new YamlError('YAML contains a null byte')
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const parser = new Parser(lines)
  const value = parser.parseBlock(0)
  parser.skipNoise()
  if (parser.i < parser.lines.length) throw new YamlError('extra content after the document', parser.lineNo())
  return value
}

class Parser {
  constructor(lines) {
    this.lines = lines
    this.i = 0
  }

  lineNo() {
    return this.i + 1
  }

  skipNoise() {
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i]
      if (raw.trim() === '' || /^\s*#/.test(raw)) this.i++
      else return
    }
  }

  current() {
    this.skipNoise()
    if (this.i >= this.lines.length) return null
    const raw = this.lines[this.i]
    if (raw.trim() === '---' || raw.trim() === '...') throw new YamlError('document markers are not supported', this.lineNo())
    return { indent: indentOf(raw, this.lineNo()), text: raw.slice(indentOf(raw, this.lineNo())) }
  }

  parseBlock(minIndent) {
    const cur = this.current()
    if (!cur || cur.indent < minIndent) return null
    if (cur.text === '-' || cur.text.startsWith('- ')) return this.parseSeq(cur.indent)
    if (splitKey(cur.text, this.lineNo())) return this.parseMap(cur.indent)
    this.i++
    return parseScalar(cur.text, this.lineNo())
  }

  parseMap(indent) {
    const obj = {}
    const seen = new Set()
    while (true) {
      const cur = this.current()
      if (!cur || cur.indent < indent) break
      if (cur.indent > indent) throw new YamlError('line is indented too far', this.lineNo())
      if (cur.text === '-' || cur.text.startsWith('- ')) break
      const key = splitKey(cur.text, this.lineNo())
      if (!key) throw new YamlError('expected a key', this.lineNo())
      if (seen.has(key.name)) throw new YamlError(`duplicate key "${key.name}"`, this.lineNo())
      seen.add(key.name)
      this.i++
      obj[key.name] = this.parseRest(key.rest, indent)
    }
    return obj
  }

  parseSeq(indent) {
    const arr = []
    while (true) {
      const cur = this.current()
      if (!cur || cur.indent !== indent) break
      if (cur.text !== '-' && !cur.text.startsWith('- ')) break
      const rest = cur.text === '-' ? '' : cur.text.slice(2)
      this.i++
      if (splitKey(rest, this.lineNo())) arr.push(this.parseInlineMap(rest, indent + 2))
      else if (rest === '') {
        const next = this.current()
        arr.push(next && next.indent > indent ? this.parseBlock(indent + 1) : null)
      } else arr.push(this.parseRest(rest, indent))
    }
    return arr
  }

  parseInlineMap(firstLine, keyIndent) {
    const obj = {}
    const seen = new Set()
    const put = (key, at) => {
      if (seen.has(key.name)) throw new YamlError(`duplicate key "${key.name}"`, at)
      seen.add(key.name)
      obj[key.name] = this.parseRest(key.rest, keyIndent)
    }
    put(splitKey(firstLine, this.lineNo()), this.lineNo())
    while (true) {
      const cur = this.current()
      if (!cur || cur.indent !== keyIndent) break
      if (cur.text === '-' || cur.text.startsWith('- ')) break
      const key = splitKey(cur.text, this.lineNo())
      if (!key) break
      this.i++
      put(key, this.lineNo())
    }
    return obj
  }

  parseRest(rest, parentIndent) {
    const header = blockHeader(rest)
    if (header) return this.parseBlockScalar(parentIndent, header)
    if (rest === '') {
      const next = this.current()
      if (!next || next.indent <= parentIndent) return null
      return this.parseBlock(parentIndent + 1)
    }
    return parseScalar(rest, this.lineNo())
  }

  parseBlockScalar(parentIndent, header) {
    const lines = []
    let contentIndent = null
    while (this.i < this.lines.length) {
      const raw = this.lines[this.i]
      if (raw.trim() === '') {
        lines.push('')
        this.i++
        continue
      }
      const ind = indentOf(raw, this.lineNo())
      if (contentIndent === null) {
        if (ind <= parentIndent) break
        contentIndent = ind
      }
      if (ind < contentIndent) {
        if (ind <= parentIndent) break
        throw new YamlError('line is less indented than the block scalar', this.lineNo())
      }
      lines.push(raw.slice(contentIndent))
      this.i++
    }
    const text = header.style === '|' ? literal(lines) : folded(lines)
    return chomp(text, header.chomp)
  }
}

function indentOf(raw, line) {
  let n = 0
  while (raw[n] === ' ') n++
  if (raw[n] === '\t') throw new YamlError('tabs are not allowed for indentation', line)
  return n
}

function splitKey(text, line) {
  if (text === '') return null
  rejectStructure(text, line)
  if (text.startsWith('"') || text.startsWith("'")) {
    const quoted = readQuoted(text, line)
    const after = text.slice(quoted.end).trim()
    if (!after.startsWith(':')) return null
    return { name: unquote(text.slice(0, quoted.end), line), rest: stripComment(after.slice(1).trim()) }
  }
  const idx = text.indexOf(':')
  if (idx <= 0) return null
  const after = text[idx + 1]
  if (after !== undefined && after !== ' ' && after !== '\t') return null
  const name = text.slice(0, idx).trim()
  if (!name) return null
  return { name, rest: stripComment(text.slice(idx + 1).trim()) }
}

function blockHeader(text) {
  const match = text.match(/^([|>])([+-]?)\d*\s*(?:#.*)?$/)
  if (!match) return null
  return { style: match[1], chomp: match[2] }
}

function rejectStructure(text, line) {
  const start = text.trimStart()
  if (start.startsWith('&') || start.startsWith('*') || start.startsWith('!') || start.startsWith('<<') || start.startsWith('?')) {
    throw new YamlError('anchors, aliases, tags and merge keys are not supported', line)
  }
}

function parseScalar(text, line) {
  const raw = stripComment(text.trim())
  if (raw === '' || raw === '~' || raw === 'null' || raw === 'Null' || raw === 'NULL') return null
  if (raw === 'true' || raw === 'True' || raw === 'TRUE') return true
  if (raw === 'false' || raw === 'False' || raw === 'FALSE') return false
  rejectStructure(raw, line)
  if (raw.startsWith('"') || raw.startsWith("'")) return unquote(raw, line)
  if (raw.startsWith('{') || raw.startsWith('[') || raw.startsWith('|') || raw.startsWith('>')) {
    throw new YamlError('flow style and nested block markers are not supported', line)
  }
  if (NUMBER.test(raw)) return Number(raw)
  return raw
}

function stripComment(text) {
  if (text.startsWith('"') || text.startsWith("'")) return text
  const at = text.search(/\s#/)
  return at === -1 ? text : text.slice(0, at).trim()
}

function readQuoted(text, line) {
  const quote = text[0]
  let i = 1
  while (i < text.length) {
    if (quote === '"' && text[i] === '\\') {
      i += 2
      continue
    }
    if (quote === "'" && text[i] === "'" && text[i + 1] === "'") {
      i += 2
      continue
    }
    if (text[i] === quote) return { end: i + 1 }
    i++
  }
  throw new YamlError('unclosed quote', line)
}

function unquote(text, line) {
  const quote = text[0]
  const body = text.slice(1, readQuoted(text, line).end - 1)
  if (quote === "'") return body.replace(/''/g, "'")
  return body.replace(/\\([ntr"\\])/g, (_, ch) => ({ n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' })[ch] ?? ch)
}

function literal(lines) {
  if (!lines.length) return ''
  return `${lines.join('\n')}\n`
}

function folded(lines) {
  let out = ''
  let i = 0
  while (i < lines.length) {
    if (lines[i] === '') {
      let blanks = 0
      while (i < lines.length && lines[i] === '') {
        blanks++
        i++
      }
      out += '\n'.repeat(blanks)
      continue
    }
    const paragraph = []
    while (i < lines.length && lines[i] !== '') paragraph.push(lines[i++])
    out += paragraph.join(' ')
    if (i >= lines.length) out += '\n'
  }
  return out
}

function chomp(text, kind) {
  if (kind === '-') return text.replace(/\n+$/, '')
  if (kind === '+') return text
  return text.endsWith('\n') ? text.replace(/\n+$/, '\n') : text
}
