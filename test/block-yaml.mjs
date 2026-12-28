// Simulate an incomplete installation.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/vendor/yaml/index.mjs')) {
      const error = new Error(`Cannot find package 'yaml' imported from ${context.parentURL ?? 'unknown'}`)
      error.code = 'ERR_MODULE_NOT_FOUND'
      throw error
    }
    return nextResolve(specifier, context)
  }
})
