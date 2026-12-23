/**
 * Minimal Node 22.15+/24/26 resolve hook allowing extensionless relative `.ts` imports
 * inside `src/` when launched directly from `bin/*.mjs` without any build step.
 */
import fs from 'node:fs'
import module from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL &&
        context.parentURL.startsWith('file://') &&
        !/\.[a-z0-9]+$/i.test(specifier)
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL))
        const tsCandidate = path.resolve(parentDir, specifier + '.ts')
        if (fs.existsSync(tsCandidate)) {
          return { url: pathToFileURL(tsCandidate).href, shortCircuit: true }
        }
        const indexCandidate = path.resolve(parentDir, specifier, 'index.ts')
        if (fs.existsSync(indexCandidate)) {
          return { url: pathToFileURL(indexCandidate).href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    },
  })
}
