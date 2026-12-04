// Human-readable failure reasons for turns and tool calls. Pure (see errors.test.mjs).
//
// DSH turn/end failures: data.reason = { kind: 'error', error: { message, code } } where the
// message is often a provider envelope, e.g.
//   400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\"message\":\"prompt is too long: …\"}","provider_name":"Amazon Bedrock"}}
// Tool failures are text results, usually "Error: <reason>".

const tryJson = (s) => { try { return JSON.parse(s) } catch { return null } }

/** Dig the most specific human message out of a provider error string/object. */
export function innermostMessage(input) {
	let msg = typeof input === 'string' ? input : input && typeof input === 'object' ? input.message || JSON.stringify(input) : String(input ?? '')
	let provider = null, status = null
	for (let depth = 0; depth < 5; depth++) {
		const m = /^\s*(\d{3}):?\s*([\s\S]*)$/.exec(msg)
		if (m && status == null) { status = +m[1]; msg = m[2] }
		const first = msg.trim().split('\n')[0].trim()
		const j = first.startsWith('{') ? tryJson(first) : null
		if (!j || typeof j !== 'object') break
		if (j.metadata && j.metadata.provider_name) provider = j.metadata.provider_name
		if (status == null && typeof j.code === 'number') status = j.code
		const raw = j.metadata && j.metadata.raw
		if (typeof raw === 'string' && raw.trim()) {
			const rj = tryJson(raw)
			msg = rj && typeof rj === 'object' ? (rj.message || (rj.error && (rj.error.message || rj.error)) || raw) : raw
			if (typeof msg !== 'string') msg = JSON.stringify(msg)
			continue
		}
		const e = j.error && typeof j.error === 'object' ? j.error : null
		const next = (e && e.message) || j.message || (typeof j.error === 'string' ? j.error : null)
		if (!next || next === first) break
		msg = String(next)
	}
	return { message: msg.trim(), provider, status }
}

const HINTS = [
	[/CONTEXT_WINDOW_EXCEEDED|prompt is too long|context length|maximum context|too many tokens/i, 'The conversation no longer fits the model’s context window. Run /compact, or fork from an earlier turn.'],
	[/content_filter|safety|blocked by|moderation/i, 'The provider’s content filter stopped the reply. Rephrase, or switch model.'],
	[/\b(TIMEOUT|timed out)\b/i, 'The model request timed out. Retry; long prompts on slow routes can need a faster model.'],
	[/TRANSPORT|Connection error|ECONNRESET|socket hang up|fetch failed|network/i, 'The connection to the provider dropped. Retry; check the machine’s network if it repeats.'],
	[/\b401\b|unauthori[sz]ed|invalid api key|authentication|API key is invalid/i, 'The provider rejected the credentials. Check the API key on that machine.'],
	[/\b402\b|insufficient (credits|balance|quota)|payment required/i, 'The provider account is out of credit.'],
	[/\b429\b|rate.?limit|too many requests|overloaded/i, 'The provider is rate-limiting or overloaded. Wait a moment and retry.'],
	[/\b5\d\d\b|internal server error|bad gateway|service unavailable/i, 'The provider had a server error. Retry, or switch route.'],
	[/max.?turns|max.?steps|step limit/i, 'The turn hit its step limit. Send “continue” to keep going.'],
]
export function hintFor(text) {
	for (const [re, h] of HINTS) if (re.test(text)) return h
	return null
}

const TITLES = { TIMEOUT: 'Request timed out', TRANSPORT: 'Connection error', CONTEXT_WINDOW_EXCEEDED: 'Context window exceeded', PI_AI_ERROR: 'Provider error', AUTH: 'Authentication failed', RATE_LIMIT: 'Rate limited' }

/**
 * @param reason - turn/end data.reason ({ kind, error?, message?, ... })
 * @returns {{ kind, title, message, code, provider, status, hint, raw } | null} null for normal completion
 */
export function turnEndInfo(reason) {
	if (!reason) return null
	const kind = typeof reason === 'string' ? reason : reason.kind || 'ended'
	if (kind === 'completed') return null
	const err = typeof reason === 'object' ? reason.error || null : null
	const rawMsg = err ? (typeof err === 'string' ? err : err.message || '') : (typeof reason === 'object' && reason.message) || ''
	const code = err && typeof err === 'object' ? err.code || null : (typeof reason === 'object' && reason.code) || null
	const { message, provider, status } = innermostMessage(rawMsg)
	let title
	if (kind === 'error') {
		if (/content_filter/i.test(message)) title = 'Blocked by content filter'
		else title = (code && TITLES[code]) || (status ? 'Provider error ' + status : 'Turn failed')
	} else if (kind === 'cancelled' || kind === 'aborted' || kind === 'interrupted') title = 'Stopped'
	else title = 'Turn ended: ' + kind.replace(/[-_]/g, ' ')
	const cleanMsg = message && message !== title && !(code && message === code) ? message.replace(/^Provider finish_reason: /, 'finish reason: ') : ''
	return {
		kind, title, message: cleanMsg, code, provider, status,
		hint: kind === 'error' ? hintFor([code, message, rawMsg].filter(Boolean).join(' ')) : null,
		raw: rawMsg && rawMsg !== message ? rawMsg : null,
		quiet: kind === 'cancelled' || kind === 'aborted' || kind === 'interrupted',
	}
}

/** One-line reason from a failed tool result's text. */
export function toolErrorLine(text) {
	const s = String(text ?? '').replace(/\r\n/g, '\n').trim()
	if (!s) return 'failed'
	const first = s.split('\n').find((l) => l.trim()) || s
	return first.replace(/^Error:\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 300)
}
