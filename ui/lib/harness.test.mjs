import test from 'node:test'
import assert from 'node:assert/strict'
import { mergedHarnessThreads, harnessToItems, delegationsOf } from './harness.js'

test('mergedHarnessThreads merges native threads, hub meta limits, and active runs', () => {
	const hs = {
		threads: { m1: { items: [{ instanceId: 'agy-1', driver: 'antigravity', threadId: 't1', cwd: '/repo', title: 'Audit', updatedAt: 100 }] } },
		meta: [{ machineId: 'm1', instanceId: 'agy-1', threadId: 't1', driver: 'antigravity', status: 'limited', limitedUntil: 999999, limitedReason: '429', updatedAt: 150 }],
		runs: { r1: { runId: 'r1', machineId: 'm1', instanceId: 'codex-1', driver: 'codex', threadId: 't2', cwd: '/repo', prompt: 'Fix tests', status: 'running', startedAt: 200 } },
	}
	const out = mergedHarnessThreads(hs, 'm1')
	assert.equal(out.length, 2)
	assert.equal(out[0].threadId, 't2') // running sorts first
	assert.equal(out[1].status, 'limited')
	assert.equal(out[1].limitedUntil, 999999)
})

test('harnessToItems merges deltas, tools, and limit notices cleanly', () => {
	const items = harnessToItems([], [{ runId: 'r1', prompt: 'Hello' }], {
		r1: [
			{ type: 'delta', text: 'Part 1 ' },
			{ type: 'delta', text: 'Part 2' },
			{ type: 'tool-call', id: 'c1', name: 'bash', args: { command: 'ls' } },
			{ type: 'tool-result', id: 'c1', text: 'ok', isError: false },
			{ type: 'limit', reason: 'Quota reached' },
		],
	})
	assert.equal(items[0].kind, 'user')
	assert.equal(items[1].kind, 'assistant')
	assert.equal(items[1].text, 'Part 1 Part 2')
	assert.equal(items[2].kind, 'tool')
	assert.equal(items[2].result.text, 'ok')
	assert.equal(items[3].kind, 'notice')
})

test('delegationsOf filters by parent machine and session', () => {
	const list = [{ id: 'd1', parentMachine: 'm1', parentSession: 's1' }, { id: 'd2', parentMachine: 'm1', parentSession: 's2' }]
	assert.equal(delegationsOf(list, 'm1', 's1').length, 1)
})
