// Run: node ui/lib/errors.test.mjs
import assert from 'node:assert/strict'
import { turnEndInfo, innermostMessage, toolErrorLine, hintFor } from './errors.js'
let passed = 0
const test = (n, f) => { try { f(); passed++; console.log('ok  -', n) } catch (e) { console.error('FAIL -', n); throw e } }

test('OpenRouter/Bedrock 400 envelope unwraps to the real reason', () => {
	const msg = '400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"message\\":\\"prompt is too long: 1000143 tokens > 1000000 maximum\\"}","provider_name":"Amazon Bedrock","is_byok":true}}\n{"message":"prompt is too long: 1000143 tokens > 1000000 maximum"}'
	const i = turnEndInfo({ kind: 'error', error: { message: msg, code: 'CONTEXT_WINDOW_EXCEEDED' } })
	assert.equal(i.title, 'Context window exceeded')
	assert.equal(i.message, 'prompt is too long: 1000143 tokens > 1000000 maximum')
	assert.equal(i.provider, 'Amazon Bedrock'); assert.equal(i.status, 400)
	assert.ok(/compact/.test(i.hint)); assert.ok(i.raw.startsWith('400:'))
})
test('codes and finish reasons', () => {
	const t = turnEndInfo({ kind: 'error', error: { message: 'Request timed out.', code: 'TIMEOUT' } })
	assert.equal(t.title, 'Request timed out'); assert.equal(t.message, 'Request timed out.'); assert.ok(/timed out/.test(t.hint))
	const c = turnEndInfo({ kind: 'error', error: { message: 'Provider finish_reason: content_filter', code: 'PI_AI_ERROR' } })
	assert.equal(c.title, 'Blocked by content filter'); assert.equal(c.message, 'finish reason: content_filter'); assert.ok(c.hint)
	assert.equal(turnEndInfo({ kind: 'error', error: { message: 'Connection error.', code: 'TRANSPORT' } }).title, 'Connection error')
	assert.equal(turnEndInfo({ kind: 'error', error: { message: '429 Too Many Requests' } }).title, 'Provider error 429')
	assert.equal(turnEndInfo({ kind: 'error', error: 'boom' }).message, 'boom')
})
test('normal endings', () => {
	assert.equal(turnEndInfo({ kind: 'completed' }), null); assert.equal(turnEndInfo(null), null)
	const s = turnEndInfo({ kind: 'cancelled' }); assert.equal(s.title, 'Stopped'); assert.ok(s.quiet)
	assert.equal(turnEndInfo({ kind: 'max-steps' }).title, 'Turn ended: max steps')
})
test('innermost message variants', () => {
	assert.equal(innermostMessage('{"error":{"message":"invalid x-api-key","type":"authentication_error"}}').message, 'invalid x-api-key')
	assert.equal(innermostMessage('plain words').message, 'plain words')
	assert.ok(/credentials/.test(hintFor('401 invalid api key')))
})
test('tool error line', () => {
	assert.equal(toolErrorLine('Error: cannot modify "/a/b.tsx": file has not been read — read the file, then retry'), 'cannot modify "/a/b.tsx": file has not been read — read the file, then retry')
	assert.equal(toolErrorLine('Error: grep pattern rejected by ripgrep: rg: regex parse error:\n    (?:x'), 'grep pattern rejected by ripgrep: rg: regex parse error:')
	assert.equal(toolErrorLine(''), 'failed')
})
console.log(passed + ' passed')
