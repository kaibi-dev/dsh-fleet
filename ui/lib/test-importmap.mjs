// Resolve the browser importmap (preact, htm, ...) to ui/vendor for node tests.
import { registerHooks } from 'node:module'
const map = { preact: 'preact.mjs', 'preact/hooks': 'preact-hooks.mjs', htm: 'htm.mjs', marked: 'marked.mjs', dompurify: 'purify.mjs' }
const base = new URL('../vendor/', import.meta.url)
registerHooks({ resolve(spec, ctx, next) { return map[spec] ? { url: new URL(map[spec], base).href, shortCircuit: true } : next(spec, ctx) } })
