// Run: node ui/lib/cursor.test.mjs — Cursor run/chat/SSE reducers.
import assert from 'node:assert/strict'
import { buildRunView, buildChatItems, sseParser, emptyCloudView, applyCloudEvent } from './cursor.js'

const t0 = 1793200000000
const run = buildRunView([
	{ type: 'spawned', pid: 1, runId: 'r', argv: [] },
	{ type: 'system', subtype: 'init', session_id: 'chat-9', model: 'gpt-5' },
	{ type: 'user', message: { content: [{ type: 'text', text: 'hi' }] } },
	{ type: 'assistant', message: { content: [{ type: 'text', text: 'Hel' }] }, timestamp_ms: t0 },
	{ type: 'assistant', message: { content: [{ type: 'text', text: 'lo' }] }, timestamp_ms: t0 + 1 },
	{ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] }, timestamp_ms: t0 + 2, model_call_id: 'm' }, // buffered dup
	{ type: 'assistant', message: { content: [{ type: 'text', text: 'Hello' }] } }, // no timestamp: dup
	{ type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { shellToolCall: { args: { command: 'ls' } } } },
	{ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { shellToolCall: { args: { command: 'ls' }, result: { success: { stdout: 'a\nb', exitCode: 0 } } } } },
	{ type: 'result', subtype: 'success', result: 'Hello', session_id: 'chat-9', duration_ms: 1200 },
	{ type: 'exit', code: 0, signal: null, stderr: '' },
])
assert.equal(run.sessionId, 'chat-9')
assert.deepEqual(run.items.map((i) => i.kind), ['user', 'assistant', 'tool'])
assert.equal(run.items[1].text, 'Hello')
assert.equal(run.items[2].name, 'shell')
assert.equal(run.items[2].summary, 'ls')
assert.equal(run.items[2].result.text, 'a\nb')
assert.equal(run.errors.length, 0)

const failed = buildRunView([{ type: 'exit', code: 1, stderr: 'not logged in' }])
assert.deepEqual(failed.errors, ['not logged in'])

const chat = buildChatItems([
	{ role: 'user', content: [{ type: 'text', text: 'q' }] },
	{ role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'tool-call', id: 't', name: 'read_file', args: { path: 'x' } }] },
	{ role: 'tool', content: [{ type: 'tool-result', id: 't', name: 'read_file', text: 'body', isError: false }] },
	{ role: 'assistant', content: [{ type: 'text', text: 'done' }] },
])
assert.deepEqual(chat.map((i) => i.kind), ['user', 'reasoning', 'tool', 'assistant'])
assert.equal(chat[2].result.text, 'body')

const feed = sseParser()
const evs = [...feed('event: status\ndata: {"status":"RUNNING"}\n\nid: 1\nevent: assistant\ndata: {"text":"Hi '), ...feed('there"}\n\n: keepalive\n\nevent: tool_call\ndata: {"callId":"c","name":"read_file","status":"running","args":{"path":"a"}}\n\nevent: tool_call\ndata: {"callId":"c","name":"read_file","status":"completed","result":"ok"}\n\nevent: done\ndata: {}\n\n')]
assert.deepEqual(evs.map((e) => e.event), ['status', 'assistant', 'tool_call', 'tool_call', 'done'])
const cv = evs.reduce(applyCloudEvent, emptyCloudView())
assert.equal(cv.status, 'RUNNING')
assert.equal(cv.items[0].text, 'Hi there')
assert.equal(cv.items[1].result.text, 'ok')
assert.equal(cv.items[1].summary, 'a')
assert.equal(cv.done, true)
console.log('cursor reducers: all assertions passed')
