// The submission has no process, filesystem, imports or IPC handle in its context.
// This child returns values only. The parent owns the expected answers and the score.
import { compileFunction, createContext, SourceTextModule } from 'node:vm'

// Installed as source so functions, objects and errors all stay in the submission's realm.
// The fixtures use arrays and plain data. Map and Set also support common intermediate values.
function structuredClone(value) {
  const seen = new Map()
  function copy(item) {
    if (typeof item === 'function' || typeof item === 'symbol') throw new TypeError('Value cannot be cloned')
    if (item === null || typeof item !== 'object') return item
    if (seen.has(item)) return seen.get(item)
    if (item instanceof Map) {
      const result = new Map()
      seen.set(item, result)
      for (const [key, nested] of item) result.set(copy(key), copy(nested))
      return result
    }
    if (item instanceof Set) {
      const result = new Set()
      seen.set(item, result)
      for (const nested of item) result.add(copy(nested))
      return result
    }
    const array = Array.isArray(item)
    if (!array && Object.prototype.toString.call(item) !== '[object Object]') throw new TypeError('Unsupported benchmark data type')
    const result = array ? new Array(item.length) : {}
    seen.set(item, result)
    for (const [key, nested] of Object.entries(item)) {
      Object.defineProperty(result, key, {
        value: copy(nested), enumerable: true, writable: true, configurable: true
      })
    }
    return result
  }
  return copy(value)
}

const send = process.send.bind(process)
process.once('message', async ({ nonce, source, name, inputs }) => {
  const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } })
  const evaluate = compileFunction(`
    globalThis.structuredClone = ${structuredClone.toString()}
    const { parse, stringify } = JSON
    return async (solve, serialized) => {
      const input = parse(serialized)
      const actual = await solve(input)
      return stringify([actual, input])
    }
  `, [], { parsingContext: context })()
  try {
    const module = new SourceTextModule(source, { context })
    await module.link(() => { throw new Error('Imports are disabled for benchmark solutions') })
    await module.evaluate({ timeout: 500 })
    const solve = module.namespace[name]
    for (const [index, input] of inputs.entries()) {
      try {
        const value = await evaluate(solve, JSON.stringify(input))
        if (typeof value === 'string' && value.length <= 64 * 1024) send({ nonce, index, value })
      } catch {
        // This case did not return a usable result.
      }
    }
  } catch {
    // Invalid modules have no passing cases.
  } finally {
    process.disconnect()
  }
})
