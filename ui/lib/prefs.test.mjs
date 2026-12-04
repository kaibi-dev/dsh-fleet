import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizePrefs, sidechatsFor, sidechatSet, parentOfSidechat, isPinned, DEFAULT_TEMPLATES } from './prefs.js'

test('normalizePrefs provides default templates and cleans sidechats/pinned', () => {
	const p = normalizePrefs({ sidechats: { 'm1|s1': [{ sessionId: 'sc1', title: 'Side A', mode: 'fork' }] }, pinned: ['m1|s1', 'm1|s1'] })
	assert.equal(p.templates.length, DEFAULT_TEMPLATES.length)
	assert.deepEqual(p.pinned, ['m1|s1'])
	assert.equal(sidechatsFor(p, 'm1', 's1').length, 1)
	assert.ok(sidechatSet(p).has('m1|sc1'))
	assert.deepEqual(parentOfSidechat(p, 'm1', 'sc1'), { machineId: 'm1', sessionId: 's1' })
	assert.equal(isPinned(p, 'm1', 's1'), true)
	assert.equal(isPinned(p, 'm1', 's2'), false)
})
