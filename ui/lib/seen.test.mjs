// node lib/seen.test.mjs — ready-to-read rules
import assert from 'node:assert/strict'
import './test-importmap.mjs'
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
globalThis.addEventListener = () => {}
localStorage.setItem('fleet.firstRun', '1')
const { isReady, sessionStatus } = await import('./seen.js')
const { isChild, isFork } = await import('./model.js')
let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }
const now = Date.now()
const base = { machineId: 'm', sessionId: 's', running: false, pending: 0, finishedAt: now - 60_000 }

test('a finished top-level session nobody read is ready', () => {
	assert.equal(sessionStatus(base, {}), 'ready')
})
test('reading it clears ready; finishing again brings it back', () => {
	assert.equal(isReady(base, { 'm|s': now }), false)
	assert.equal(isReady({ ...base, finishedAt: now }, { 'm|s': now - 1000 }), true)
})
test('subagents never turn ready (origin or subagent projection)', () => {
	assert.equal(sessionStatus({ ...base, parentSessionId: 'p', origin: 'subagent' }, {}), 'idle')
	assert.equal(sessionStatus({ ...base, origin: 'subagent' }, {}), 'idle')
	assert.equal(sessionStatus({ ...base, subagent: { parent: 'p' } }, {}), 'idle')
})
test('a fork (parentSessionId without origin) is an ordinary session: it turns ready', () => {
	const fork = { ...base, parentSessionId: 'p', origin: null, subagent: null }
	assert.equal(sessionStatus(fork, {}), 'ready')
	assert.equal(isChild(fork), false)
	assert.equal(isFork(fork), true)
	assert.equal(isFork({ ...fork, origin: 'subagent' }), false)
	assert.equal(isChild({ ...base, subagent: { mode: 'one-shot' } }), true)
})
test('a subagent that waits on you still shows pending; running still shows running', () => {
	assert.equal(sessionStatus({ ...base, parentSessionId: 'p', origin: 'subagent', pending: 1 }, {}), 'pending')
	assert.equal(sessionStatus({ ...base, parentSessionId: 'p', origin: 'subagent', running: true }, {}), 'running')
})
test('old unseen sessions (over 24 h) are not ready', () => {
	assert.equal(isReady({ ...base, finishedAt: now - 25 * 3600_000 }, {}), false)
})
console.log(n + ' passed')