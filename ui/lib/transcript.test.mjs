// Run: node ui/lib/transcript.test.mjs
// Replays the captured session/follow frames from docs/dsh-wire-fixtures.jsonl through the
// pure transcript reducer and checks the rendered items.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { emptyTranscript, applyFrame, buildItems, prependRecords, addEvents, isHiddenUserMessage, queueItemsFromInbox, effectiveQueue } from './transcript.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixtures = join(here, '..', '..', 'docs', 'dsh-wire-fixtures.jsonl')
const rows = readFileSync(fixtures, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
// "session/follow" is the live capture; "session/follow#2" is a later re-follow snapshot of the same session.
const follow = rows.filter((r) => r.kind === 'session/follow').map((r) => r.data)
const refollow = rows.filter((r) => r.kind === 'session/follow#2').map((r) => r.data)
assert.ok(follow.length > 50, 'fixture has session/follow frames')

let passed = 0
function test(name, fn) {
	try { fn(); passed++; console.log('ok  -', name) } catch (e) { console.error('FAIL -', name); throw e }
}

function replay(frames) {
	let tr = emptyTranscript()
	for (const f of frames) tr = applyFrame(tr, f)
	return tr
}

function checkFinal(items, label) {
	const users = items.filter((i) => i.kind === 'user')
	assert.equal(users.length, 1, label + ': exactly one visible user message (runtime context hidden)')
	assert.match(users[0].text, /^Do three things in order\./)
	const toolItems = items.filter((i) => i.kind === 'tool')
	assert.equal(toolItems.length, 2, label + ': two tool calls')
	for (const t of toolItems) {
		assert.equal(t.name, 'run_code')
		assert.ok(t.result, label + ': tool ' + t.callId + ' paired with its result')
		assert.equal(t.result.isError, false)
		assert.ok(t.code && t.code.includes('tools.'), 'run_code exposes code')
	}
	const [q, b] = toolItems
	assert.equal(q.summary, 'Ask user to pick a color')
	assert.match(q.result.text, /"selected"/)
	assert.match(q.result.text, /Red/)
	assert.equal(q.subcalls.length, 1)
	assert.equal(q.subcalls[0].name, 'ask_user_question')
	assert.equal(q.subcalls[0].done, true)
	assert.equal(b.summary, 'Run the fleet probe shell command')
	assert.match(b.result.text, /fleet-42/)
	const assistant = items.filter((i) => i.kind === 'assistant')
	assert.equal(assistant.length, 1)
	assert.ok(assistant[0].text.startsWith('You picked **Red**'), 'final assistant text')
	assert.ok(items.some((i) => i.kind === 'reasoning'), 'reasoning item present')
	assert.ok(items.some((i) => i.kind === 'turn'), 'turn boundary')
	assert.ok(items.some((i) => i.kind === 'turn-end' && i.reason === 'completed'))
	assert.equal(items.filter((i) => i.kind === 'stream').length, 0, label + ': no provisional bubble left')
	// order: user < tool1 < tool2 < assistant
	const idx = (it) => items.indexOf(it)
	assert.ok(idx(users[0]) < idx(q) && idx(q) < idx(b) && idx(b) < idx(assistant[0]))
}

test('live replay of first follow (snapshot + events + assistant streams)', () => {
	const first = []
	for (const f of follow) { if (f.type === 'snapshot' && first.length) break; first.push(f) }
	const tr = replay(first)
	assert.equal(tr.events[tr.events.length - 1].seq, 30)
	checkFinal(buildItems(tr), 'live')
})

test('hidden noise is filtered', () => {
	const tr = replay(follow.filter((f) => f.type !== 'snapshot' || f.records.length <= 3))
	const items = buildItems(tr)
	const blob = JSON.stringify(items)
	assert.ok(!blob.includes('Current runtime context'))
	assert.ok(!blob.includes('Create a concise title'))
	assert.ok(!blob.includes('You are an AI agent powered by DeepSeek Harness'))
})

test('second follow snapshot alone yields the same transcript', () => {
	const snaps = refollow.filter((f) => f.type === 'snapshot')
	assert.equal(snaps.length, 1)
	checkFinal(buildItems(replay([snaps[0]])), 'snapshot')
})

test('dedupe by seq: replaying the frames twice changes nothing', () => {
	const first = []
	for (const f of follow) { if (f.type === 'snapshot' && first.length) break; first.push(f) }
	const once = buildItems(replay(first))
	const twice = buildItems(replay([...first, ...first.filter((f) => f.type === 'event')]))
	assert.deepEqual(twice.map((i) => i.key), once.map((i) => i.key))
})

test('provisional streaming bubble assembles deltas then disappears', () => {
	const first = []
	for (const f of follow) { if (f.type === 'snapshot' && first.length) break; first.push(f) }
	// stop right after the last text-delta of the final attempt
	const lastDelta = first.map((f, i) => (f.type === 'assistant-stream' && f.frame.chunk && f.frame.chunk.type === 'text-delta' ? i : -1)).filter((i) => i >= 0).pop()
	const items = buildItems(replay(first.slice(0, lastDelta + 1)))
	const s = items.filter((i) => i.kind === 'stream')
	assert.equal(s.length, 1)
	const text = s[0].blocks.find((b) => b.type === 'text')
	const reasoning = s[0].blocks.find((b) => b.type === 'reasoning')
	assert.ok(text.text.startsWith('You picked **Red**'))
	assert.ok(reasoning.text.startsWith('The exit code'))
	// tool-call deltas assemble as well
	const firstToolEnd = first.findIndex((f) => f.type === 'assistant-stream' && f.frame.chunk && f.frame.chunk.type === 'tool-call-delta')
	const it2 = buildItems(replay(first.slice(0, firstToolEnd + 5))).find((i) => i.kind === 'stream')
	assert.equal(it2.blocks[0].type, 'tool-call')
	assert.equal(it2.blocks[0].name, 'run_code')
})

test('surfaceOp replace drops the range then appends', () => {
	let list = addEvents([], [{ seq: 1, type: 'a' }, { seq: 2, type: 'b' }, { seq: 3, type: 'c' }, { seq: 5, type: 'e' }])
	list = addEvents(list, [{ seq: 6, type: 'compact', surfaceOp: { op: 'replace', startSeq: 2, endSeq: 5 } }])
	assert.deepEqual(list.map((e) => e.seq), [1, 6])
})

test('prependRecords merges older page', () => {
	const snap = refollow.find((f) => f.type === 'snapshot')
	const all = snap.records
	const tail = { ...snap, records: all.slice(20), hasMore: true }
	let tr = replay([tail])
	assert.equal(tr.hasMore, true)
	tr = prependRecords(tr, all.slice(0, 20), false)
	assert.equal(tr.hasMore, false)
	checkFinal(buildItems(tr), 'paged')
})

test('runtime-context detection', () => {
	assert.equal(isHiddenUserMessage({ content: [{ type: 'text', text: 'Current runtime context. x' }], source: { kind: 'user' } }), true)
	assert.equal(isHiddenUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'plugin' } }), true)
	assert.equal(isHiddenUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }), false)
})

test('DSH 0.2 tool/result (message-level toolCallId, meta on the event) pairs with its call', () => {
	let tr = applyFrame(emptyTranscript(), { type: 'snapshot', header: {}, records: [] })
	tr = applyFrame(tr, { type: 'event', event: { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'Get-Date', description: 'date' }) } } })
	tr = applyFrame(tr, { type: 'event', event: { type: 'tool/result', seq: 2, data: { message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'Thursday\r\n[exit code: 1]' }], isError: false }, meta: { cwd: 'C:\\code' } } } })
	const items = buildItems(tr).filter((i) => i.kind === 'tool')
	assert.equal(items.length, 1)
	assert.equal(items[0].name, 'pwsh')
	assert.ok(items[0].result && items[0].result.text.startsWith('Thursday'))
	assert.equal(items[0].result.meta.cwd, 'C:\\code')
	assert.equal(items[0].orphan, undefined)
})

test('DSH 0.2 inbox projection and agent/inbox/spliced track queued and steering items', () => {
	const m1 = { id: 'm1', role: 'user', content: [{ type: 'text', text: 'queued follow-up' }], source: { kind: 'user', rpcId: 'r1' } }
	const ctx = { id: 'ctx1', role: 'user', content: [{ type: 'text', text: 'plugin ctx' }], source: { kind: 'plugin', plugin: 'inst' } }
	const s1 = { id: 's1', role: 'user', content: [{ type: 'text', text: 'steer now' }], source: { kind: 'user', rpcId: 'r2' } }
	let tr = applyFrame(emptyTranscript(), {
		type: 'snapshot',
		header: {},
		cursor: 10,
		projections: { asOfSeq: 10, values: { inbox: { 'next-turn': [m1], 'next-step': [ctx] } } },
		records: [],
	})
	assert.deepEqual(queueItemsFromInbox(tr.inbox).map((q) => [q.id, q.placement]), [['m1', 'queued']])
	// Duplicate splice at seq <= asOfSeq is ignored
	tr = applyFrame(tr, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 10, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } } })
	assert.equal(queueItemsFromInbox(tr.inbox).length, 1)
	// Live steer arrives at seq 11
	tr = applyFrame(tr, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 11, data: { target: 'next-step', start: 1, removedCount: 0, inserted: [s1] } } })
	assert.deepEqual(queueItemsFromInbox(tr.inbox).map((q) => [q.id, q.placement]), [['m1', 'queued'], ['s1', 'steering']])
	// effectiveQueue prefers tr.inbox over empty fol.control.queue
	assert.equal(effectiveQueue({ control: { queue: [] } }, tr).length, 2)
	// Claiming s1 removes it from next-step and marks the admitted user/message as steered
	tr = applyFrame(tr, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 12, data: { target: 'next-step', start: 0, removedCount: 2, inserted: [] } } })
	tr = applyFrame(tr, { type: 'event', event: { type: 'user/message', seq: 13, data: s1 } })
	assert.deepEqual(queueItemsFromInbox(tr.inbox).map((q) => [q.id, q.placement]), [['m1', 'queued']])
	const users = buildItems(tr).filter((i) => i.kind === 'user')
	assert.equal(users.length, 1)
	assert.equal(users[0].steered, true)
	// Removing m1 empties the queue
	tr = applyFrame(tr, { type: 'event', event: { type: 'agent/inbox/spliced', seq: 14, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } } })
	assert.deepEqual(effectiveQueue({ control: { queue: [{ id: 'stale' }] } }, tr), [])
	// Legacy DSH 0.1 host (no inbox projection) falls back to fol.control.queue
	const legacyTr = applyFrame(emptyTranscript(), { type: 'snapshot', header: {}, cursor: 1, projections: { asOfSeq: 1, values: {} }, records: [] })
	assert.deepEqual(effectiveQueue({ control: { queue: [{ id: 'q1', placement: 'queue' }] } }, legacyTr), [{ id: 'q1', placement: 'queue' }])
})

test('snapshot.assistantStream hydrates in-flight tool calls and deduplicates overlapping chunks', () => {
	let tr = applyFrame(emptyTranscript(), {
		type: 'snapshot',
		header: {},
		cursor: 14,
		projections: { asOfSeq: 14, values: {} },
		records: [],
		assistantStream: {
			revision: 4,
			activeAttempt: {
				attemptId: 's1:1',
				startedAfterSeq: 14,
				turn: 1,
				step: 1,
				nextIndex: 3,
				stream: [
					{ type: 'chunk', time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
					{ type: 'reasoning-chunks', index: 0, texts: ['Check ', 'file'] },
					{ type: 'chunk', time: 2, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } },
					{ type: 'tool-call-chunks', index: 1, id: 'c1', name: 'edit', args: ['{"file_path":"a.js"'] },
				],
			},
		},
	})
	let streamItem = buildItems(tr).find((i) => i.kind === 'stream')
	assert.ok(streamItem, 'in-flight stream hydrated from snapshot')
	assert.equal(streamItem.blocks[0].text, 'Check file')
	assert.equal(streamItem.blocks[1].type, 'tool-call')
	assert.equal(streamItem.blocks[1].name, 'edit')
	assert.equal(streamItem.blocks[1].args, '{"file_path":"a.js"')
	// Overlapping chunk with index < nextIndex is ignored
	tr = applyFrame(tr, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 's1:1', index: 2, chunk: { type: 'tool-call-delta', index: 1, id: 'c1', name: 'edit', argumentsDelta: 'DUP' } } })
	// Next chunk with index === nextIndex appends cleanly
	tr = applyFrame(tr, { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 's1:1', index: 3, chunk: { type: 'tool-call-delta', index: 1, id: 'c1', name: 'edit', argumentsDelta: ',"old_string":"x"}' } } })
	streamItem = buildItems(tr).find((i) => i.kind === 'stream')
	assert.equal(streamItem.blocks[1].args, '{"file_path":"a.js","old_string":"x"}')
})

console.log(`\n${passed} tests passed`)
