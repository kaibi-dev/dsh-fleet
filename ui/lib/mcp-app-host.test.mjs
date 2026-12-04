import test from 'node:test'
import assert from 'node:assert/strict'
import {
	mcpAppSummary,
	buildHostContext,
	buildSandboxCsp,
	prepareSandboxSrcdoc,
	handleMcpAppRpc,
	formatToolCallResponse,
	resolveConnectorServer,
	connectorStateOf,
} from './mcp-app-host.js'

test('mcpAppSummary extracts ClickUp task title and search overview', () => {
	const taskBody = {
		toolName: 'clickup_get_task',
		toolArgumentsJson: JSON.stringify({ task_id: 'TASK-123' }),
		toolResultJson: JSON.stringify({
			structuredContent: { custom_id: 'TASK-123', name: 'Bug: Receipt lookup' },
			_meta: { 'clickup/taskCard': { name: 'Bug: Receipt lookup' } },
		}),
	}
	assert.equal(mcpAppSummary(taskBody), 'TASK-123 · Bug: Receipt lookup')

	const searchBody = {
		toolName: 'clickup_search',
		toolArgumentsJson: JSON.stringify({ keywords: 'compliance review' }),
		toolResultJson: JSON.stringify({
			structuredContent: { overview: 'Found 0 results.', results: [] },
		}),
	}
	assert.equal(mcpAppSummary(searchBody), 'Found 0 results. · “compliance review”')
})

test('buildSandboxCsp allows valid https resourceDomains and strips unsafe entries', () => {
	const csp = buildSandboxCsp(JSON.stringify({
		ui: {
			csp: {
				resourceDomains: [
					'https://attachments.clickup.com',
					'https://*.googleusercontent.com',
					'javascript:alert(1)',
					"https://evil.com; script-src 'unsafe-eval'",
				],
				connectDomains: ['https://api.example.com'],
			},
		},
	}))
	assert.ok(csp.includes("default-src 'none'"))
	assert.ok(csp.includes('https://attachments.clickup.com'))
	assert.ok(csp.includes('https://*.googleusercontent.com'))
	assert.ok(!csp.includes('javascript:'))
	assert.ok(!csp.includes('evil.com'))
	assert.ok(csp.includes('connect-src https://api.example.com'))
	assert.ok(csp.includes("frame-src 'none'"))
})

test('prepareSandboxSrcdoc injects CSP and activation script inside <head>', () => {
	const out = prepareSandboxSrcdoc('<!doctype html><html><head><title>App</title></head><body>Hi</body></html>', null, 'dark')
	assert.ok(out.indexOf('<meta http-equiv="Content-Security-Policy"') > out.indexOf('<head>'))
	assert.ok(out.indexOf('sandbox-activation') < out.indexOf('<title>App</title>'))
	assert.ok(out.includes('color-scheme:dark'))
})

test('handleMcpAppRpc handles full MCP Apps lifecycle', () => {
	const ctx = {
		hostContext: buildHostContext('dark'),
		toolArgumentsJson: JSON.stringify({ task_id: 'TASK-123' }),
		toolResultJson: JSON.stringify({ content: [], isError: false }),
		isActivated: false,
	}

	const init = handleMcpAppRpc({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} }, ctx)
	assert.equal(init.length, 1)
	assert.equal(init[0].kind, 'respond')
	assert.equal(init[0].result.protocolVersion, '2026-01-26')
	assert.equal(init[0].result.hostContext.theme, 'dark')

	const ready = handleMcpAppRpc({ jsonrpc: '2.0', method: 'ui/notifications/initialized' }, ctx)
	assert.deepEqual(ready.map((a) => a.method), ['ui/notifications/tool-input', 'ui/notifications/tool-result'])

	const resize = handleMcpAppRpc({ jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { height: 1200 } }, ctx)
	assert.deepEqual(resize, [{ kind: 'resize', heightPx: 800 }])

	const blocked = handleMcpAppRpc({ jsonrpc: '2.0', id: 2, method: 'ui/open-link', params: { url: 'https://app.clickup.com/t/1' } }, ctx)
	assert.equal(blocked[0].kind, 'reject')

	const allowed = handleMcpAppRpc({ jsonrpc: '2.0', id: 3, method: 'ui/open-link', params: { url: 'https://app.clickup.com/t/1' } }, { ...ctx, isActivated: true })
	assert.deepEqual(allowed, [{ kind: 'open-link', id: 3, url: 'https://app.clickup.com/t/1' }])

	const jsUrl = handleMcpAppRpc({ jsonrpc: '2.0', id: 4, method: 'ui/open-link', params: { url: 'javascript:alert(1)' } }, { ...ctx, isActivated: true })
	assert.equal(jsUrl[0].kind, 'reject')

	const call = handleMcpAppRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'clickup_get_task', arguments: { task_id: '1' } } }, ctx)
	assert.deepEqual(call, [{ kind: 'call-tool', id: 5, name: 'clickup_get_task', arguments: { task_id: '1' } }])
})

test('formatToolCallResponse parses resultJson or surfaces failure', () => {
	const ok = formatToolCallResponse(7, { resultJson: JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }) })
	assert.equal(ok.id, 7)
	assert.deepEqual(ok.result, { content: [{ type: 'text', text: 'ok' }] })

	const fail = formatToolCallResponse(8, { failure: { error: 'Needs click', code: 'needs_activation' } })
	assert.equal(fail.id, 8)
	assert.equal(fail.error.message, 'Needs click')
})

test('resolveConnectorServer matches numeric id, identifier, and legacy team ids', () => {
	const servers = [
		{ id: 6719188, name: 'Stripe', pluginDisplayName: 'Stripe', serverIdentifier: 'user-Stripe', userHasAccessToken: false },
		{ id: 10871333, name: 'Slack', pluginDisplayName: 'Slack', serverIdentifier: 'user-Slack', userHasAccessToken: true },
		{ id: 17489334, name: 'Google-calendar', pluginDisplayName: 'Google Calendar', serverIdentifier: 'user-Google-calendar', userHasAccessToken: true },
	]
	assert.equal(resolveConnectorServer(servers, { serverId: '6719188', connector: 'Stripe' }).id, 6719188)
	assert.equal(resolveConnectorServer(servers, { serverId: 'dashboard-team-18346305-Slack', connector: 'Slack' }).id, 10871333)
	assert.equal(resolveConnectorServer(servers, { serverId: '999', connector: 'Google-calendar' }).id, 17489334)
})

test('connectorStateOf interprets connected, expired, and needs-auth states', () => {
	assert.equal(connectorStateOf({ connectorStatus: { state: 'STATE_CONNECTED' } }).kind, 'connected')
	assert.equal(connectorStateOf({
		connectorStatus: { state: 'STATE_SIGN_IN_ENDED', reason: 'REASON_SIGN_OUT_EXPIRED' },
		authUrl: 'https://access.stripe.com/oauth',
	}).kind, 'expired')
	assert.equal(connectorStateOf(null, { userHasAccessToken: true }).kind, 'connected')
	assert.equal(connectorStateOf(null, { userHasAccessToken: false }).kind, 'needs-auth')
})
