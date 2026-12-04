// Run: node ui/lib/readbytes.test.mjs
import './test-importmap.mjs'
import assert from 'node:assert/strict'
const { readBytesArgs } = await import('./workbench.js')

assert.deepEqual(readBytesArgs(false, 's1', 'a.png', 0, 10), { workspaceFileScopeId: 's1', path: 'a.png', range: { offset: 0, length: 10 } }, 'DSH 0.1.x: top-level range')
assert.deepEqual(readBytesArgs(true, 's1', 'a.png', 0, 10), { workspaceFileScopeId: 's1', path: 'a.png', options: { range: { offset: 0, length: 10 } } }, 'DSH 0.2: WorkspaceByteReadOptions')
console.log('readBytes args ok')
