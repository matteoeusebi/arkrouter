// A draft 2020-12 subset, enough for the vendored Open Factory Spec schemas.
import { readFileSync } from 'node:fs'
import path from 'node:path'

const ANNOTATIONS = new Set(['description', 'title', 'examples', 'default', '$schema', '$defs', '$comment', '$id', '$anchor', '$vocabulary'])
const KNOWN = new Set([
  ...ANNOTATIONS,
  '$ref', 'type', 'const', 'enum', 'required', 'additionalProperties', 'patternProperties', 'properties',
  'propertyNames', 'items', 'minItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern', 'minimum',
  'maximum', 'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else'
])

/** Validates instance against a schema object. schemasDir holds the vendored JSON schemas. */
export function validateSchema(instance, schema, schemasDir) {
  const errors = []
  const ctx = { dir: schemasDir, docs: new Map(), base: schema }
  check(instance, schema, ctx, errors, '$', new Set())
  return errors
}

export function readSchema(schemasDir, name) {
  const file = path.join(schemasDir, name)
  return JSON.parse(readFileSync(file, 'utf8'))
}

function check(value, schema, ctx, errors, at, stack) {
  if (schema === true) return
  if (schema === false) {
    errors.push(`${at}: not allowed`)
    return
  }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    errors.push(`${at}: schema is not an object`)
    return
  }
  for (const key of Object.keys(schema)) {
    if (!KNOWN.has(key)) throw new Error(`unsupported schema keyword "${key}"`)
  }
  if (schema.$ref) {
    if (stack.has(schema.$ref)) throw new Error(`schema $ref cycle at ${schema.$ref}`)
    stack.add(schema.$ref)
    const target = resolveRef(schema.$ref, ctx)
    const next = target.doc === ctx.base ? ctx : { ...ctx, base: target.doc }
    check(value, target.schema, next, errors, at, stack)
    const siblings = {}
    for (const key of Object.keys(schema)) {
      if (key !== '$ref' && !ANNOTATIONS.has(key)) siblings[key] = schema[key]
    }
    if (Object.keys(siblings).length) check(value, siblings, ctx, errors, at, stack)
    stack.delete(schema.$ref)
    return
  }
  if (schema.allOf) for (const sub of schema.allOf) check(value, sub, ctx, errors, at, stack)
  if (schema.anyOf) {
    const hits = schema.anyOf.filter((sub) => !collect(value, sub, ctx, at, stack).length)
    if (!hits.length) errors.push(`${at}: matches no alternative`)
  }
  if (schema.oneOf) {
    const hits = schema.oneOf.filter((sub) => !collect(value, sub, ctx, at, stack).length)
    if (hits.length !== 1) errors.push(`${at}: expected one alternative, matched ${hits.length}`)
  }
  if (schema.not && !collect(value, schema.not, ctx, at, stack).length) errors.push(`${at}: should not match`)
  if (schema.if) {
    const passed = !collect(value, schema.if, ctx, at, stack).length
    if (passed && schema.then) check(value, schema.then, ctx, errors, at, stack)
    if (!passed && schema.else) check(value, schema.else, ctx, errors, at, stack)
  }
  if (Object.hasOwn(schema, 'const') && !same(value, schema.const)) errors.push(`${at}: expected ${JSON.stringify(schema.const)}`)
  if (schema.enum && !schema.enum.some((item) => same(value, item))) errors.push(`${at}: value is not in the enum`)
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    if (!types.some((type) => typeOk(value, type))) errors.push(`${at}: expected ${types.join(' or ')}`)
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${at}: shorter than ${schema.minLength}`)
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`)
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match ${schema.pattern}`)
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${at}: below ${schema.minimum}`)
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${at}: above ${schema.maximum}`)
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${at}: fewer than ${schema.minItems} items`)
    if (schema.uniqueItems && new Set(value.map(canon)).size !== value.length) errors.push(`${at}: items are not unique`)
    if (schema.items) value.forEach((item, i) => check(item, schema.items, ctx, errors, `${at}[${i}]`, stack))
  }
  if (isObject(value) && (schema.properties || schema.patternProperties || schema.additionalProperties !== undefined || schema.required || schema.propertyNames)) {
    if (schema.required) {
      for (const key of schema.required) if (!Object.hasOwn(value, key)) errors.push(`${at}: missing ${key}`)
    }
    if (schema.propertyNames) {
      for (const key of Object.keys(value)) check(key, schema.propertyNames, ctx, errors, `${at} key ${JSON.stringify(key)}`, stack)
    }
    const props = schema.properties ?? {}
    const patterns = Object.entries(schema.patternProperties ?? {}).map(([source, sub]) => [new RegExp(source), sub])
    for (const key of Object.keys(value)) {
      if (Object.hasOwn(props, key)) check(value[key], props[key], ctx, errors, join(at, key), stack)
      else {
        const matched = patterns.filter(([re]) => re.test(key))
        if (matched.length) for (const [, sub] of matched) check(value[key], sub, ctx, errors, join(at, key), stack)
        else if (schema.additionalProperties === false) errors.push(`${join(at, key)}: unknown property`)
        else if (isObject(schema.additionalProperties)) check(value[key], schema.additionalProperties, ctx, errors, join(at, key), stack)
      }
    }
  }
}

function collect(value, schema, ctx, at, stack) {
  const errors = []
  check(value, schema, ctx, errors, at, stack)
  return errors
}

function resolveRef(ref, ctx) {
  const hash = ref.indexOf('#')
  const file = hash <= 0 ? '' : ref.slice(0, hash)
  const fragment = hash === -1 ? '' : ref.slice(hash)
  const doc = file ? loadDoc(ctx, file) : ctx.base
  const schema = fragment === '' || fragment === '#' ? doc : pointer(doc, fragment)
  return { doc, schema }
}

function loadDoc(ctx, file) {
  const full = path.resolve(ctx.dir, file)
  if (!ctx.docs.has(full)) ctx.docs.set(full, JSON.parse(readFileSync(full, 'utf8')))
  return ctx.docs.get(full)
}

function pointer(doc, fragment) {
  if (!fragment.startsWith('#/')) throw new Error(`bad $ref ${fragment}`)
  let node = doc
  for (const part of fragment.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) throw new Error(`unresolved $ref ${fragment}`)
    node = node[key]
  }
  return node
}

function typeOk(value, type) {
  if (type === 'null') return value === null
  if (type === 'object') return isObject(value)
  if (type === 'array') return Array.isArray(value)
  if (type === 'string') return typeof value === 'string'
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'integer') return typeof value === 'number' && Number.isInteger(value)
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  return false
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function join(at, key) {
  return `${at}.${key}`
}

function same(a, b) {
  return canon(a) === canon(b)
}

function canon(value) {
  if (Array.isArray(value)) return `[${value.map(canon).join(',')}]`
  if (isObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canon(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}
