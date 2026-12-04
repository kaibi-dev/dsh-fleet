// node lib/spotify.test.mjs — Spotify remote helpers
import assert from 'node:assert/strict'
import './test-importmap.mjs'
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
const { progressAt, fmtMs, deviceIcon, nextRepeat, allowed, sortDevices, optimistic, artistLine, readBarPref, writeBarPref } = await import('./spotify.js')
let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

const item = { name: 'Song', durationMs: 200_000, artists: ['A', 'B'] }
test('progress advances while playing and clamps to the item', () => {
	const p = { isPlaying: true, progressMs: 10_000, at: 1_000, item }
	assert.equal(progressAt(p, 6_000), 15_000)
	assert.equal(progressAt(p, 10_000_000), 200_000)
	assert.equal(progressAt({ ...p, isPlaying: false }, 6_000), 10_000)
	assert.equal(progressAt(null), 0)
	assert.equal(progressAt({ isPlaying: true, progressMs: 5, at: 0 }), 0)
})
test('time formatting', () => {
	assert.equal(fmtMs(0), '0:00')
	assert.equal(fmtMs(61_500), '1:01')
	assert.equal(fmtMs(3_725_000), '1:02:05')
	assert.equal(fmtMs(-5), '0:00')
})
test('device icons and ordering', () => {
	assert.equal(deviceIcon('Smartphone'), 'phone')
	assert.equal(deviceIcon('Computer'), 'laptop')
	assert.equal(deviceIcon('weird'), 'speaker')
	const s = sortDevices([{ name: 'b', isActive: false, isRestricted: true }, { name: 'z', isActive: true, isRestricted: false }, { name: 'a', isActive: false, isRestricted: false }])
	assert.deepEqual(s.map((d) => d.name), ['z', 'a', 'b'])
})
test('repeat cycle and allowed controls', () => {
	assert.equal(nextRepeat('off'), 'context')
	assert.equal(nextRepeat('context'), 'track')
	assert.equal(nextRepeat('track'), 'off')
	const p = { isPlaying: true, disallows: { pausing: true, skipping_prev: true } }
	assert.equal(allowed(p, 'toggle'), false)
	assert.equal(allowed({ ...p, isPlaying: false }, 'toggle'), true)
	assert.equal(allowed(p, 'previous'), false)
	assert.equal(allowed(p, 'next'), true)
})
test('optimistic updates keep the live position', () => {
	const p = { isPlaying: true, progressMs: 10_000, at: 1_000, item, shuffle: false, device: { volume: 40 } }
	const paused = optimistic(p, { action: 'pause' }, 3_000)
	assert.equal(paused.isPlaying, false)
	assert.equal(paused.progressMs, 12_000)
	assert.equal(optimistic(p, { action: 'seek', positionMs: 50_000 }, 0).progressMs, 50_000)
	assert.equal(optimistic(p, { action: 'volume', percent: 70 }, 0).device.volume, 70)
	assert.equal(optimistic(p, { action: 'shuffle', state: true }, 0).shuffle, true)
	assert.equal(optimistic(null, { action: 'pause' }), null)
	assert.equal(artistLine(item), 'A, B')
})
test('the now-playing bar is on by default and remembers the choice', () => {
	assert.equal(readBarPref(), true)
	writeBarPref(false)
	assert.equal(readBarPref(), false)
	writeBarPref(true)
	assert.equal(readBarPref(), true)
})
console.log(n + ' passed')
