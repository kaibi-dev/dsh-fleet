import test from 'node:test'
import assert from 'node:assert/strict'
import { composeWithContext, extractTranscriptExcerpt, pushComposerContext, subscribeComposerContext } from './composer-bus.js'

test('composeWithContext formats reply, annotation, sidechat, main, and session chips', () => {
	const out = composeWithContext('Please check this', [
		{ kind: 'reply', role: 'assistant', text: 'Line one\nLine two' },
		{ kind: 'annotation', path: 'src/app.js', startLine: 10, endLine: 12, lang: 'js', code: 'const x = 1', note: 'rename x', isDiff: true },
		{ kind: 'sidechat', title: 'Side: Auth', text: 'Use PKCE' },
		{ kind: 'main', title: 'Main PR', text: 'Check middleware' },
		{ kind: 'session', title: 'OOM fix', machineLabel: 'MacBook', text: 'Run wt-gc' },
	])
	assert.match(out, /\[Replying to assistant response\]\n> Line one\n> Line two/)
	assert.match(out, /\[diff annotation: `src\/app\.js:L10-L12`\]/)
	assert.match(out, /Comment: rename x/)
	assert.match(out, /<sidechat_context title="Side: Auth">\nUse PKCE\n<\/sidechat_context>/)
	assert.match(out, /<main_thread_context title="Main PR">\nCheck middleware\n<\/main_thread_context>/)
	assert.match(out, /<referenced_session title="OOM fix \(MacBook\)">\nRun wt-gc\n<\/referenced_session>/)
	assert.ok(out.endsWith('Please check this'))
})

test('pushComposerContext queues before subscribe and delivers live after subscribe', () => {
	const seen = []
	pushComposerContext('m1|s1', { kind: 'main', text: 'queued' })
	const unsub = subscribeComposerContext('m1|s1', (c) => seen.push(c.text))
	pushComposerContext('m1|s1', { kind: 'sidechat', text: 'live' })
	unsub()
	pushComposerContext('m1|s1', { kind: 'reply', text: 'after' })
	assert.deepEqual(seen, ['queued', 'live'])
})

test('extractTranscriptExcerpt bounds raw records cleanly', () => {
	const recs = [
		{ type: 'user/message', payload: { content: 'First question' } },
		{ type: 'assistant/message', payload: { content: [{ type: 'text', text: 'First answer' }] } },
	]
	const ex = extractTranscriptExcerpt(recs)
	assert.match(ex, /\*\*User:\*\*\nFirst question/)
	assert.match(ex, /\*\*Assistant:\*\*\nFirst answer/)
})
