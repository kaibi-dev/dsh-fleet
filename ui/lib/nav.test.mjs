// node lib/nav.test.mjs — Discord-style navigation
import assert from 'node:assert/strict'
import './test-importmap.mjs'
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
globalThis.addEventListener = () => {}
localStorage.setItem('fleet.firstRun', '1')
const { sidebarOrder, step, unreadList, switcherItems, score, keyLabel, pushMru, readMru, keyOf } = await import('./nav.js')
let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }
const now = Date.now()
const st = {
	machines: { m1: { id: 'm1', label: 'hub-box', online: true, sort: 0 }, m2: { id: 'm2', label: 'MacBook', online: true, sort: 1 } },
	sessions: {
		'm1|a': { machineId: 'm1', sessionId: 'a', title: 'Fix forking', cwd: '/w/fleet', updatedAt: now - 1000, finishedAt: now - 1000 },
		'm1|b': { machineId: 'm1', sessionId: 'b', title: 'Spotify remote', cwd: '/w/fleet', updatedAt: now - 5000 },
		'm1|c': { machineId: 'm1', sessionId: 'c', title: 'Old thing', cwd: '/w/other', updatedAt: now - 9e6, archived: true },
		'm1|k': { machineId: 'm1', sessionId: 'k', parentSessionId: 'a', origin: 'subagent', title: 'child', cwd: '/w/fleet', updatedAt: now },
		'm2|d': { machineId: 'm2', sessionId: 'd', title: 'Docs cleanup', cwd: '/u/docs', updatedAt: now - 2000, running: true },
	},
	workspaces: {}, interactions: { 'm2|e1': { machineId: 'm2', sessionId: 'd', eventId: 'e1' } },
	seen: { 'm1|b': now }, ui: { showArchived: false }, grokChat: { doc: { agents: [{ agentId: 'g1', name: 'Research bot' }] } },
}
test('sidebar order: machine order, groups, running first, no subagents or archived', () => {
	assert.deepEqual(sidebarOrder(st).map((s) => s.sessionId), ['a', 'b', 'd'])
})
test('step wraps both ways and starts at an end from nowhere', () => {
	const l = sidebarOrder(st)
	assert.equal(step(l, 'm1|a', 1).sessionId, 'b')
	assert.equal(step(l, 'm2|d', 1).sessionId, 'a')
	assert.equal(step(l, 'm1|a', -1).sessionId, 'd')
	assert.equal(step(l, null, 1).sessionId, 'a')
	assert.equal(step(l, null, -1).sessionId, 'd')
	assert.equal(step([], 'x', 1), null)
})
test('unread: finished-unread and waiting-on-you; pendingOnly narrows to waiting', () => {
	assert.deepEqual(unreadList(st).map((s) => s.sessionId), ['a', 'd'])
	assert.deepEqual(unreadList(st, { pendingOnly: true }).map((s) => s.sessionId), ['d'])
})
test('scoring needs every word and prefers title and word starts', () => {
	assert.equal(score('spot', 'Spotify remote'), score('spot', 'Spotify remote'))
	assert.ok(score('spot', 'Spotify remote') > score('spot', 'a hotspot thing'))
	assert.equal(score('spot zzz', 'Spotify remote'), -1)
	assert.ok(score('fleet', 'x', '/w/fleet') > 0)
})
test('switcher: empty query puts attention first; prefixes filter kinds', () => {
	const empty = switcherItems(st, '', [])
	assert.equal(empty[0].kind, 'session')
	assert.equal(empty[0].attention, 'pending')
	assert.ok(empty.every((x) => x.kind === 'session'))
	assert.ok(!empty.some((x) => x.title === 'Old thing'), 'archived hidden without a query')
	assert.ok(switcherItems(st, 'old', []).some((x) => x.title === 'Old thing'), 'archived found by name')
	assert.deepEqual(switcherItems(st, '@', []).map((x) => x.title), ['hub-box', 'MacBook'])
	assert.deepEqual(switcherItems(st, '>spot', []).map((x) => x.title), ['Spotify'])
	assert.deepEqual(switcherItems(st, '*', []).map((x) => x.title), ['Research bot'])
	const q = switcherItems(st, 'spotify', [])
	assert.equal(q[0].title, 'Spotify remote')
	assert.ok(q.some((x) => x.kind === 'page' && x.title === 'Spotify'))
})
test('recently opened sessions rank above other idle ones', () => {
	const r = switcherItems(st, '', ['m1|b']).filter((x) => !x.attention)
	assert.equal(r[0].title, 'Spotify remote')
	pushMru('m1|b'); pushMru('m1|a'); pushMru('m1|b')
	assert.deepEqual(readMru(), ['m1|b', 'm1|a'])
})
test('key labels per platform', () => {
	assert.deepEqual(keyLabel('Mod+K', true), ['⌘', 'K'])
	assert.deepEqual(keyLabel('Alt+Shift+Up', false), ['Alt', 'Shift', '↑'])
})
console.log(n + ' passed')

