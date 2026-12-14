import test from 'node:test'
import assert from 'node:assert/strict'
import {
	codexNpmTarget, parseCodexDeviceCode, normalizeCodexCwd, winToWslPath, buildCodexExecArgs,
	parseCodexModelsCache, parseCodexAuthHint, parseCodexRolloutMeta, parseCodexRolloutTranscript,
} from './cursor.mjs'

test('codexNpmTarget maps all supported platforms and architectures', () => {
	assert.deepEqual(codexNpmTarget('linux', 'x64'), { tag: 'linux-x64', triple: 'x86_64-unknown-linux-musl', execName: 'codex' })
	assert.deepEqual(codexNpmTarget('darwin', 'arm64'), { tag: 'darwin-arm64', triple: 'aarch64-apple-darwin', execName: 'codex' })
	assert.deepEqual(codexNpmTarget('win32', 'x64'), { tag: 'win32-x64', triple: 'x86_64-pc-windows-msvc', execName: 'codex.exe' })
	assert.equal(codexNpmTarget('freebsd', 'x64'), null)
})

test('parseCodexDeviceCode extracts one-time device auth code from codex login output', () => {
	const sample = '1. Open this link\n   https://auth.openai.com/codex/device\n\n2. Enter this one-time code (expires in 15 minutes)\n   \x1b[94mX7DT-F24SM\x1b[0m\n'
	assert.equal(parseCodexDeviceCode(sample), 'X7DT-F24SM')
	assert.equal(parseCodexDeviceCode('Welcome to Codex [v0.159.0]'), null)
})

test('winToWslPath and normalizeCodexCwd strip Windows extended path prefixes and convert paths', () => {
	assert.equal(normalizeCodexCwd('\\\\?\\Y:\\code\\btd6-tool'), 'Y:\\code\\btd6-tool')
	assert.equal(normalizeCodexCwd('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\rishi'), '\\\\wsl.localhost\\Ubuntu\\home\\rishi')
	assert.equal(winToWslPath('\\\\?\\Y:\\code\\poolslop'), '/mnt/y/code/poolslop')
	assert.equal(winToWslPath('C:\\Users\\rishi'), '/mnt/c/Users/rishi')
	assert.equal(winToWslPath('\\\\wsl.localhost\\Ubuntu\\home\\rishi\\repo'), '/home/rishi/repo')
	assert.equal(winToWslPath('/home/rishi/dsh-fleet'), '/home/rishi/dsh-fleet')
})

test('buildCodexExecArgs builds valid modern codex exec and resume flags without --full-auto', () => {
	const fresh = buildCodexExecArgs({ model: 'gpt-5.4', effort: 'high', permissionMode: 'workspace-write' })
	assert.ok(!fresh.includes('--full-auto'))
	assert.deepEqual(fresh, ['exec', '--json', '--skip-git-repo-check', '--model', 'gpt-5.4', '-c', 'model_reasoning_effort="high"', '--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-'])
	const res = buildCodexExecArgs({ threadId: 'thr_123', permissionMode: 'read-only' })
	assert.ok(!res.includes('--sandbox'))
	assert.deepEqual(res, ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', 'thr_123', '-'])
	const full = buildCodexExecArgs({ threadId: 'thr_123', permissionMode: 'full-access' })
	assert.ok(full.includes('--dangerously-bypass-approvals-and-sandbox'))
})

test('parseCodexModelsCache and parseCodexAuthHint decode live Codex metadata safely', () => {
	const models = parseCodexModelsCache({
		models: [
			{ slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', description: 'Flagship model', visibility: 'list', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'xhigh' }] },
			{ slug: 'hidden-m', visibility: 'hide' },
		],
	})
	assert.deepEqual(models, [{ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', description: 'Flagship model', efforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }])
	const rpcModels = parseCodexModelsCache({
		data: [
			{ id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra', isDefault: true, hidden: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }] },
			{ id: 'gpt-reserve', hidden: true },
		],
	})
	assert.deepEqual(rpcModels, [{ id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'ultra'], defaultEffort: 'low', isDefault: true }])
	const payload = Buffer.from(JSON.stringify({ email: 'rishi@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'pro' } })).toString('base64url')
	const hint = parseCodexAuthHint({ tokens: { id_token: 'hdr.' + payload + '.sig' } })
	assert.deepEqual(hint, { loggedIn: true, accountHint: 'rishi@example.com (pro)' })
	assert.deepEqual(parseCodexAuthHint({ OPENAI_API_KEY: 'sk-test' }), { loggedIn: true, accountHint: 'API key' })
})

test('parseCodexRolloutMeta and parseCodexRolloutTranscript handle large session_meta, boilerplate, reasoning, and tools', () => {
	const bigPad = 'x'.repeat(24000)
	const lines = [
		JSON.stringify({ type: 'session_meta', payload: { id: 't-1', cwd: 'Y:\\code\\app', model: 'gpt-5.4', base_instructions: bigPad } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '<environment_context><cwd>Y:\\code\\app</cwd></environment_context>' }] } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: 'Fix the failing build' }] } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [{ text: 'Checking build logs' }] } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{"cmd":"zig build"}' } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'ok' }] } }),
		JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'Build fixed.' }] } }),
		'{"truncated_json":',
	].join('\n')
	const meta = parseCodexRolloutMeta(lines, 'fallback')
	assert.deepEqual(meta, { id: 't-1', cwd: 'Y:\\code\\app', title: 'Fix the failing build', model: 'gpt-5.4' })
	const msgs = parseCodexRolloutTranscript(lines)
	assert.equal(msgs.length, 5)
	assert.equal(msgs[0].role, 'user')
	assert.equal(msgs[0].content[0].text, 'Fix the failing build')
	assert.equal(msgs[1].content[0].type, 'reasoning')
	assert.equal(msgs[2].content[0].type, 'tool-call')
	assert.deepEqual(msgs[2].content[0].args, { cmd: 'zig build' })
	assert.equal(msgs[3].content[0].type, 'tool-result')
	assert.equal(msgs[4].content[0].text, 'Build fixed.')
})
