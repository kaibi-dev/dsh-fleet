// node lib/keys.test.mjs — combo parsing
import assert from 'node:assert/strict'
import './test-importmap.mjs'
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
globalThis.addEventListener = () => {}
const { comboOf, SHORTCUTS } = await import('./keys.js')
let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }
const ev = (key, m = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...m })
test('Mod is Cmd on macOS and Ctrl elsewhere', () => {
	assert.equal(comboOf(ev('k', { metaKey: true }), true), 'Mod+K')
	assert.equal(comboOf(ev('k', { ctrlKey: true }), false), 'Mod+K')
	assert.equal(comboOf(ev('k', { ctrlKey: true }), true), 'K')
})
test('modifier order and arrow names', () => {
	assert.equal(comboOf(ev('ArrowUp', { altKey: true, shiftKey: true }), false), 'Shift+Alt+Up'.replace('Shift+Alt', 'Shift+Alt'))
	assert.equal(comboOf(ev('ArrowDown', { ctrlKey: true, shiftKey: true, altKey: true }), false), 'Mod+Shift+Alt+Down')
	assert.equal(comboOf(ev('Escape', { shiftKey: true }), false), 'Shift+Esc')
	assert.equal(comboOf(ev('/', { ctrlKey: true }), false), 'Mod+/')
	assert.equal(comboOf(ev(',', { metaKey: true }), true), 'Mod+,')
})
test('every listed shortcut has a label', () => {
	for (const s of SHORTCUTS) for (const [combos, label] of s.items) { assert.ok(combos.length && label) }
})
test('macOS Option/Alt dead & Unicode keys normalize from e.code (Firefox/Safari/Chrome)', () => {
	assert.equal(comboOf(ev('‘', { altKey: true, code: 'BracketRight' }), true), 'Alt+]')
	assert.equal(comboOf(ev('“', { altKey: true, code: 'BracketLeft' }), true), 'Alt+[')
	assert.equal(comboOf(ev('π', { altKey: true, code: 'KeyP' }), true), 'Alt+P')
	assert.equal(comboOf(ev('ArrowDown', { shiftKey: true, code: 'ArrowDown' }), true), 'Shift+Down')
})
console.log(n + ' passed')

