// MCP Apps (SEP-1865 / @modelcontextprotocol/ext-apps 2026-01-26) host helpers
// and Grok Bot OAuth connector resolution. Pure functions; tested by mcp-app-host.test.mjs.

export const MCP_APP_PROTOCOL_VERSION = '2026-01-26'
export const MCP_APP_MAX_HEIGHT = 800
export const MCP_APP_MIN_HEIGHT = 48
export const ACTIVATION_WINDOW_MS = 10000

const SAFE_ORIGIN_RE = /^https:\/\/(\*\.)?[a-z0-9.-]+(?::\d+)?(?:\/[^\s;'"]*)?$/i

export function parseJsonSafe(raw) {
	if (typeof raw !== 'string' || !raw.trim()) return null
	try { return JSON.parse(raw) } catch { return null }
}

export function isRecord(v) {
	return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Extract a concise human summary for an mcp-app transcript entry. */
export function mcpAppSummary(body) {
	if (!isRecord(body)) return ''
	const res = parseJsonSafe(body.toolResultJson)
	const args = parseJsonSafe(body.toolArgumentsJson)
	const sc = isRecord(res && res.structuredContent) ? res.structuredContent : null
	const meta = isRecord(res && res._meta) ? res._meta : null
	const taskCard = isRecord(meta && meta['clickup/taskCard']) ? meta['clickup/taskCard'] : null

	// ClickUp task card or task-shaped structured result
	const id = (sc && (sc.custom_id || sc.key)) || (args && args.task_id) || ''
	const name = (taskCard && taskCard.name) || (sc && (sc.name || sc.title)) || ''
	if (name) return id && !String(name).includes(String(id)) ? id + ' · ' + name : String(name)

	// Search-results-shaped structured result
	if (sc && typeof sc.overview === 'string' && sc.overview.trim()) {
		const q = args && (args.keywords || args.query)
		return q ? sc.overview.trim() + ' · “' + q + '”' : sc.overview.trim()
	}

	// Generic text content fallback
	if (res && Array.isArray(res.content)) {
		const textPart = res.content.find((c) => c && c.type === 'text' && typeof c.text === 'string')
		if (textPart && textPart.text.trim() && !textPart.text.trim().startsWith('{')) {
			return textPart.text.trim().slice(0, 120)
		}
	}
	if (args && (args.keywords || args.query || args.task_id || args.id)) {
		return String(args.keywords || args.query || args.task_id || args.id)
	}
	return ''
}

/** Build the MCP Apps hostContext matching DSH Fleet's dark/light palette. */
export function buildHostContext(theme) {
	const light = theme === 'light'
	const variables = light ? {
		'--color-background-primary': '#ffffff',
		'--color-background-secondary': '#f2f2f5',
		'--color-background-tertiary': '#e3e4eb',
		'--color-background-inverse': '#15161b',
		'--color-background-ghost': 'transparent',
		'--color-background-info': 'rgba(20, 130, 200, .10)',
		'--color-background-danger': 'rgba(214, 60, 60, .09)',
		'--color-background-success': 'rgba(16, 154, 94, .10)',
		'--color-background-warning': 'rgba(220, 140, 0, .12)',
		'--color-background-disabled': '#eeeef2',
		'--color-text-primary': '#15161b',
		'--color-text-secondary': '#5f626d',
		'--color-text-tertiary': '#7d808c',
		'--color-text-inverse': '#ffffff',
		'--color-text-ghost': '#5f626d',
		'--color-text-info': '#0f6fae',
		'--color-text-danger': '#c42f2f',
		'--color-text-success': '#087a49',
		'--color-text-warning': '#965700',
		'--color-text-disabled': '#7d808c',
		'--color-border-primary': '#d3d4dc',
		'--color-border-secondary': '#e3e4ea',
		'--color-border-tertiary': '#ebebf0',
		'--color-ring-primary': '#4251e6',
		'--font-sans': 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
		'--font-mono': 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
	} : {
		'--color-background-primary': '#16171d',
		'--color-background-secondary': '#1f2029',
		'--color-background-tertiary': '#2a2b36',
		'--color-background-inverse': '#e8e9ef',
		'--color-background-ghost': 'transparent',
		'--color-background-info': 'rgba(92, 184, 245, .12)',
		'--color-background-danger': 'rgba(248, 113, 113, .12)',
		'--color-background-success': 'rgba(62, 207, 142, .12)',
		'--color-background-warning': 'rgba(245, 165, 36, .13)',
		'--color-background-disabled': '#1f2028',
		'--color-text-primary': '#e8e9ef',
		'--color-text-secondary': '#9fa2af',
		'--color-text-tertiary': '#7c8090',
		'--color-text-inverse': '#15161b',
		'--color-text-ghost': '#9fa2af',
		'--color-text-info': '#5cb8f5',
		'--color-text-danger': '#f87878',
		'--color-text-success': '#45d195',
		'--color-text-warning': '#f5a524',
		'--color-text-disabled': '#6d707d',
		'--color-border-primary': '#343542',
		'--color-border-secondary': '#272833',
		'--color-border-tertiary': '#1f202a',
		'--color-ring-primary': '#8d9aff',
		'--font-sans': 'ui-sans-serif, -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif',
		'--font-mono': 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace',
	}
	return {
		theme: light ? 'light' : 'dark',
		displayMode: 'inline',
		availableDisplayModes: ['inline'],
		styles: { variables },
	}
}

function sanitizeDomains(list) {
	if (!Array.isArray(list)) return []
	const out = []
	for (const item of list) {
		if (typeof item !== 'string') continue
		const s = item.trim()
		if (SAFE_ORIGIN_RE.test(s)) out.push(s)
	}
	return [...new Set(out)]
}

/** Build a strict Content-Security-Policy string from an MCP App's metaJson. */
export function buildSandboxCsp(metaJson) {
	const meta = typeof metaJson === 'string' ? parseJsonSafe(metaJson) : metaJson
	const csp = isRecord(meta && meta.ui && meta.ui.csp) ? meta.ui.csp : {}
	const res = sanitizeDomains(csp.resourceDomains)
	const conn = sanitizeDomains(csp.connectDomains)
	const frames = sanitizeDomains(csp.frameDomains)
	const base = sanitizeDomains(csp.baseUriDomains)
	const join = (arr, prefix = []) => {
		const parts = [...prefix, ...arr]
		return parts.length ? parts.join(' ') : "'none'"
	}
	return [
		"default-src 'none'",
		'script-src ' + join(res, ["'unsafe-inline'", "'wasm-unsafe-eval'"]),
		'style-src ' + join(res, ["'unsafe-inline'"]),
		'img-src ' + join(res, ['data:', 'blob:']),
		'font-src ' + join(res, ['data:']),
		'media-src ' + join(res, ['data:', 'blob:']),
		'connect-src ' + join(conn),
		'frame-src ' + join(frames),
		'base-uri ' + join(base),
		"form-action 'none'",
	].join('; ')
}

const ACTIVATION_BRIDGE = '<script>(function(){var send=function(){try{window.parent.postMessage({jsonrpc:"2.0",method:"ui/notifications/sandbox-activation",params:{activatedAtMs:Date.now()}},"*")}catch(e){}};window.addEventListener("pointerdown",function(e){if(e.isTrusted)send()},true);window.addEventListener("keydown",function(e){if(e.isTrusted)send()},true);})();</' + 'script>'

/** Inject CSP meta tag, color-scheme hint, and user-activation notifier into an MCP App document. */
export function prepareSandboxSrcdoc(html, metaJson, theme) {
	const raw = String(html || '')
	const csp = buildSandboxCsp(metaJson).replace(/"/g, '&quot;')
	const scheme = theme === 'light' ? 'light' : 'dark'
	const inject = '<meta http-equiv="Content-Security-Policy" content="' + csp + '"><style>html{color-scheme:' + scheme + ';background:transparent}</style>' + ACTIVATION_BRIDGE
	const headMatch = raw.match(/<head\b[^>]*>/i)
	if (headMatch && headMatch.index != null) {
		const at = headMatch.index + headMatch[0].length
		return raw.slice(0, at) + inject + raw.slice(at)
	}
	return '<!doctype html><html><head>' + inject + '</head><body>' + raw + '</body></html>'
}

export function isSafeHttpUrl(raw) {
	if (typeof raw !== 'string') return false
	try {
		const u = new URL(raw)
		return u.protocol === 'https:' || u.protocol === 'http:'
	} catch {
		return false
	}
}

export function parseRpcMessage(data) {
	if (!isRecord(data) || data.jsonrpc !== '2.0' || typeof data.method !== 'string') return null
	const { id, method, params } = data
	if (typeof id === 'string' || typeof id === 'number') return { jsonrpc: '2.0', id, method, params }
	return { jsonrpc: '2.0', method, params }
}

/**
 * Pure JSON-RPC 2.0 dispatcher for messages sent from a sandboxed MCP App iframe.
 * Returns an array of actions for the host component to perform.
 */
export function handleMcpAppRpc(msg, ctx) {
	if (!msg) return []
	if (msg.method === 'ui/notifications/size-changed') {
		const h = isRecord(msg.params) && typeof msg.params.height === 'number' && Number.isFinite(msg.params.height) ? msg.params.height : null
		if (h == null || h <= 0) return []
		return [{ kind: 'resize', heightPx: Math.max(MCP_APP_MIN_HEIGHT, Math.min(Math.ceil(h), MCP_APP_MAX_HEIGHT)) }]
	}
	if (msg.method === 'ui/notifications/sandbox-activation') {
		const at = isRecord(msg.params) && typeof msg.params.activatedAtMs === 'number' && Number.isFinite(msg.params.activatedAtMs) ? msg.params.activatedAtMs : Date.now()
		return [{ kind: 'activation', activatedAtMs: at }]
	}
	if (msg.method === 'ui/notifications/initialized') {
		const actions = []
		const args = parseJsonSafe(ctx.toolArgumentsJson)
		if (isRecord(args)) actions.push({ kind: 'notify', method: 'ui/notifications/tool-input', params: { arguments: args } })
		const result = parseJsonSafe(ctx.toolResultJson)
		if (isRecord(result)) actions.push({ kind: 'notify', method: 'ui/notifications/tool-result', params: result })
		return actions
	}
	if (!('id' in msg)) return []
	const { id } = msg
	switch (msg.method) {
		case 'ui/initialize':
			return [{
				kind: 'respond',
				id,
				result: {
					protocolVersion: MCP_APP_PROTOCOL_VERSION,
					hostCapabilities: { openLinks: {}, serverTools: {} },
					hostInfo: { name: 'DSH Fleet', version: '1.0.0' },
					hostContext: ctx.hostContext,
				},
			}]
		case 'ping':
			return [{ kind: 'respond', id, result: {} }]
		case 'ui/request-display-mode':
			return [{ kind: 'respond', id, result: { displayMode: 'inline' } }]
		case 'ui/open-link': {
			const url = isRecord(msg.params) && typeof msg.params.url === 'string' ? msg.params.url : null
			if (!url || !isSafeHttpUrl(url)) return [{ kind: 'reject', id, code: -32000, message: 'Invalid URL' }]
			if (!ctx.isActivated) return [{ kind: 'reject', id, code: -32000, message: 'Opening a link requires clicking in the app' }]
			return [{ kind: 'open-link', id, url }]
		}
		case 'tools/call': {
			const name = isRecord(msg.params) && typeof msg.params.name === 'string' ? msg.params.name : ''
			const args = isRecord(msg.params) ? (msg.params.arguments == null ? {} : msg.params.arguments) : null
			if (!name || !isRecord(args)) return [{ kind: 'reject', id, code: -32602, message: 'Invalid tool call' }]
			return [{ kind: 'call-tool', id, name, arguments: args }]
		}
		default:
			return [{ kind: 'reject', id, code: -32601, message: 'Unsupported method: ' + msg.method }]
	}
}

/** Convert a CallGrokBotMcpAppTool response into a JSON-RPC 2.0 reply for the iframe. */
export function formatToolCallResponse(id, resp) {
	if (isRecord(resp) && typeof resp.resultJson === 'string') {
		const parsed = parseJsonSafe(resp.resultJson)
		if (isRecord(parsed)) return { jsonrpc: '2.0', id, result: parsed }
	}
	const errMsg = (isRecord(resp && resp.failure) && resp.failure.error) || (isRecord(resp) && resp.error) || "The app's tool call returned no result"
	return { jsonrpc: '2.0', id, error: { code: -32000, message: String(errMsg) } }
}

/** Match a connector card's fields to a live entry from GetAvailableMcpServers. */
export function resolveConnectorServer(servers, { serverId, connector, serverIdentifier } = {}) {
	if (!Array.isArray(servers) || !servers.length) return null
	const rawId = serverId != null ? String(serverId).trim() : ''
	if (/^\d+$/.test(rawId)) {
		const n = Number(rawId)
		const hit = servers.find((s) => Number(s.id) === n)
		if (hit) return hit
	}
	const ident = String(serverIdentifier || rawId || '').trim().toLowerCase()
	if (ident) {
		const hit = servers.find((s) => String(s.serverIdentifier || '').toLowerCase() === ident)
		if (hit) return hit
	}
	const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
	const want = norm(connector)
	if (want) {
		const exact = servers.find((s) => norm(s.name) === want || norm(s.pluginDisplayName) === want)
		if (exact) return exact
		const suffix = rawId.includes('-') ? norm(rawId.split('-').pop()) : ''
		if (suffix) {
			const hit = servers.find((s) => norm(s.name) === suffix || norm(s.pluginDisplayName) === suffix)
			if (hit) return hit
		}
	}
	return null
}

/** Normalize CheckHttpMcpStatus / GetAvailableMcpServers status into a UI state. */
export function connectorStateOf(status, server) {
	const cs = isRecord(status && status.connectorStatus) ? status.connectorStatus : null
	const state = cs && cs.state ? String(cs.state) : ''
	if (state === 'STATE_CONNECTED' || (status && (status.hasValidToken || (status.isAvailable && !status.requiresAuth)))) {
		return { kind: 'connected', label: 'Connected', tone: 'ok' }
	}
	if (state === 'STATE_SIGN_IN_ENDED' || (status && status.signOut && status.signOut.reason)) {
		const reason = String((cs && cs.reason) || (status && status.signOut && status.signOut.reason) || '').toLowerCase()
		const expired = reason.includes('expired')
		return { kind: 'expired', label: expired ? 'Expired' : 'Signed out', tone: 'warn', authUrl: (status && status.authUrl) || null }
	}
	if (state === 'STATE_NEEDS_SIGN_IN' || (status && status.requiresAuth)) {
		return { kind: 'needs-auth', label: 'Sign in required', tone: 'warn', authUrl: (status && status.authUrl) || null }
	}
	if (status && status.error) {
		return { kind: 'error', label: 'Unavailable', tone: 'err', error: String(status.error) }
	}
	if (server) {
		return server.userHasAccessToken
			? { kind: 'connected', label: 'Connected', tone: 'ok' }
			: { kind: 'needs-auth', label: 'Not connected', tone: 'warn', authUrl: null }
	}
	return { kind: 'unknown', label: 'Unknown', tone: 'muted' }
}
