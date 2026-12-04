// Pure reducers for Cursor run output (no DOM; importable from node).
//
// Local CLI runs: frames are cursor-agent "stream-json" NDJSON objects plus the hub's
// {"type":"spawned"} and {"type":"exit"} frames. Run with --stream-partial-output, so only
// assistant events that carry timestamp_ms and NO model_call_id are text deltas; the
// others are buffered duplicates and are ignored.
//
// Cloud agent runs: SSE events status | assistant | thinking | tool_call | result | error | done.

/** "shellToolCall" -> "shell", {function:{name}} -> name */
export function cursorToolName(toolCall) {
	if (!toolCall || typeof toolCall !== 'object') return { name: 'tool', body: {} }
	const key = Object.keys(toolCall)[0]
	if (!key) return { name: 'tool', body: {} }
	const body = toolCall[key] && typeof toolCall[key] === 'object' ? toolCall[key] : {}
	if (key === 'function') return { name: body.name || 'function', body: { args: parseLoose(body.arguments), result: body.result } }
	return { name: key.replace(/ToolCall$/, '') || key, body }
}

function parseLoose(v) {
	if (typeof v !== 'string') return v
	try { return JSON.parse(v) } catch { return v }
}

export function cursorToolSummary(name, args) {
	if (!args || typeof args !== 'object') return typeof args === 'string' ? args.split('\n')[0].slice(0, 160) : ''
	const v = args.command ?? args.description ?? args.path ?? args.filePath ?? args.file_path ?? args.pattern ?? args.query ?? args.globPattern ?? args.url ?? args.target_file
	if (typeof v === 'string') return v.split('\n')[0].slice(0, 160)
	if (Array.isArray(args.paths)) return args.paths.join(', ').slice(0, 160)
	return ''
}

function resultInfo(result) {
	if (result == null) return { text: '', isError: false }
	if (typeof result === 'string') return { text: result, isError: false }
	if (result.error || result.failure || result.rejected) {
		const e = result.error ?? result.failure ?? result.rejected
		return { text: typeof e === 'string' ? e : (e && (e.message || e.error)) || JSON.stringify(e, null, 2), isError: true }
	}
	const ok = result.success ?? result
	if (ok && typeof ok === 'object') {
		const t = ok.content ?? ok.output ?? ok.stdout ?? ok.text ?? ok.interleavedOutput
		if (typeof t === 'string') {
			const extra = typeof ok.stderr === 'string' && ok.stderr ? '\n[stderr]\n' + ok.stderr : ''
			return { text: t + extra, isError: Number.isFinite(ok.exitCode) && ok.exitCode !== 0 }
		}
	}
	return { text: JSON.stringify(ok, null, 2), isError: false }
}

export function emptyRunView() {
	return { items: [], init: null, result: null, exit: null, spawned: null, sessionId: null, errors: [] }
}

/** Fold one local cursor-agent frame into a run view. Returns a new view. */
export function applyRunFrame(view, f) {
	if (!f || typeof f !== 'object') return view
	const v = { ...view }
	const items = (v.items = view.items.slice())
	const last = items[items.length - 1]
	switch (f.type) {
		case 'spawned': v.spawned = f; break
		case 'system':
			if (f.subtype === 'init' || !v.init) { v.init = f; if (f.session_id) v.sessionId = f.session_id }
			break
		case 'user': {
			const text = textOf(f.message)
			if (text) items.push({ kind: 'user', key: 'u' + items.length, text })
			break
		}
		case 'thinking': {
			const text = typeof f.text === 'string' ? f.text : textOf(f.message)
			if (!text) break
			if (last && last.kind === 'reasoning' && !last.closed) items[items.length - 1] = { ...last, text: last.text + text }
			else items.push({ kind: 'reasoning', key: 'r' + items.length, text })
			break
		}
		case 'assistant': {
			if (f.model_call_id != null || f.timestamp_ms == null) break // buffered duplicate (see header)
			const text = textOf(f.message)
			if (!text) break
			if (last && last.kind === 'assistant') items[items.length - 1] = { ...last, text: last.text + text }
			else items.push({ kind: 'assistant', key: 'a' + items.length, text })
			break
		}
		case 'tool_call': {
			const id = f.call_id ?? f.callId ?? 'tc' + items.length
			const { name, body } = cursorToolName(f.tool_call)
			const idx = items.findIndex((i) => i.kind === 'tool' && i.id === id)
			const prev = idx >= 0 ? items[idx] : { kind: 'tool', key: 't:' + id, id, name, args: undefined, result: null, done: false }
			const args = body.args !== undefined ? body.args : prev.args
			const next = { ...prev, name: prev.name === 'tool' ? name : prev.name || name, args, summary: cursorToolSummary(name, args) }
			if (f.subtype === 'completed' || body.result !== undefined) { next.done = true; next.result = resultInfo(body.result) }
			if (idx >= 0) items[idx] = next
			else items.push(next)
			break
		}
		case 'result':
			v.result = f
			if (f.session_id) v.sessionId = f.session_id
			if (!items.some((i) => i.kind === 'assistant') && typeof f.result === 'string' && f.result.trim()) items.push({ kind: 'assistant', key: 'a-final', text: f.result })
			if (f.is_error) v.errors = [...v.errors, typeof f.result === 'string' ? f.result : 'Run failed']
			break
		case 'exit':
			v.exit = f
			if (f.code && f.code !== 0 && f.stderr) v.errors = [...v.errors, String(f.stderr).slice(-4000)]
			break
		case 'error':
			v.errors = [...v.errors, f.message || f.error || JSON.stringify(f)]
			break
		default:
			break
	}
	return v
}

export function buildRunView(frames) {
	let v = emptyRunView()
	for (const f of frames || []) v = applyRunFrame(v, f)
	return v
}

function textOf(message) {
	if (!message) return ''
	if (typeof message === 'string') return message
	const c = message.content
	if (typeof c === 'string') return c
	if (Array.isArray(c)) return c.map((b) => (b && b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('')
	if (typeof message.text === 'string') return message.text
	return ''
}

// ---------- CursorMsg transcript (rpc cursor/transcript) ----------

/** Turn [CursorMsg] into render items, pairing tool-call/tool-result by id. */
export function buildChatItems(messages) {
	const items = []
	const tools = new Map()
	;(messages || []).forEach((m, mi) => {
		if (!m) return
		const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : []
		blocks.forEach((b, bi) => {
			if (!b) return
			const key = mi + ':' + bi
			if (b.type === 'text' && b.text && b.text.trim()) items.push({ kind: m.role === 'user' ? 'user' : 'assistant', key: 'x' + key, text: b.text })
			else if (b.type === 'reasoning' && b.text && b.text.trim()) items.push({ kind: 'reasoning', key: 'r' + key, text: b.text })
			else if (b.type === 'tool-call') {
				const args = parseLoose(b.args)
				const t = { kind: 'tool', key: 't' + key, id: b.id, name: b.name || 'tool', args, summary: cursorToolSummary(b.name, args), result: null, done: false }
				if (b.id) tools.set(b.id, t)
				items.push(t)
			} else if (b.type === 'tool-result') {
				let t = b.id ? tools.get(b.id) : null
				if (!t) { t = { kind: 'tool', key: 't' + key, id: b.id, name: b.name || 'tool', args: undefined, summary: '', result: null }; items.push(t) }
				t.done = true
				t.result = { text: typeof b.text === 'string' ? b.text : JSON.stringify(b.text ?? '', null, 2), isError: !!b.isError }
			}
		})
	})
	return items
}

// ---------- Cloud agent SSE ----------

/** Incremental SSE parser: feed(chunk) returns [{event, data, id}] for complete events. */
export function sseParser() {
	let buf = ''
	return function feed(chunk, flush = false) {
		buf += chunk
		const out = []
		const parts = buf.split(/\r?\n\r?\n/)
		buf = flush ? '' : parts.pop()
		for (const p of parts) {
			if (!p.trim()) continue
			let event = 'message', id = null
			const data = []
			for (const line of p.split(/\r?\n/)) {
				if (!line || line.startsWith(':')) continue
				const i = line.indexOf(':')
				const field = i < 0 ? line : line.slice(0, i)
				const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '')
				if (field === 'event') event = value
				else if (field === 'data') data.push(value)
				else if (field === 'id') id = value
			}
			if (!data.length && event === 'message') continue // comment / keepalive-only block
			const raw = data.join('\n')
			let parsed = raw
			try { parsed = raw ? JSON.parse(raw) : {} } catch {}
			out.push({ event, data: parsed, id })
		}
		return out
	}
}

export function emptyCloudView() { return { items: [], status: null, result: null, error: null, done: false } }

export function applyCloudEvent(view, ev) {
	if (!ev) return view
	const v = { ...view, items: view.items.slice() }
	const items = v.items
	const last = items[items.length - 1]
	const d = ev.data && typeof ev.data === 'object' ? ev.data : { text: typeof ev.data === 'string' ? ev.data : '' }
	switch (ev.event) {
		case 'status': v.status = d.status ?? v.status; break
		case 'assistant':
			if (!d.text) break
			if (last && last.kind === 'assistant') items[items.length - 1] = { ...last, text: last.text + d.text }
			else items.push({ kind: 'assistant', key: 'a' + items.length, text: d.text })
			break
		case 'thinking':
			if (!d.text) break
			if (last && last.kind === 'reasoning') items[items.length - 1] = { ...last, text: last.text + d.text }
			else items.push({ kind: 'reasoning', key: 'r' + items.length, text: d.text })
			break
		case 'tool_call': {
			const id = d.callId ?? 'c' + items.length
			const idx = items.findIndex((i) => i.kind === 'tool' && i.id === id)
			const prev = idx >= 0 ? items[idx] : { kind: 'tool', key: 't:' + id, id, name: d.name || 'tool', args: undefined, result: null, done: false }
			const args = d.args !== undefined ? d.args : prev.args
			const done = d.status === 'completed' || d.status === 'error'
			const next = { ...prev, name: d.name || prev.name, args, summary: cursorToolSummary(d.name, args), done: prev.done || done, truncated: d.truncated || prev.truncated }
			if (done) next.result = { text: d.result === undefined ? (d.truncated && d.truncated.result ? '(result truncated)' : '') : typeof d.result === 'string' ? d.result : JSON.stringify(d.result, null, 2), isError: d.status === 'error' }
			if (idx >= 0) items[idx] = next
			else items.push(next)
			break
		}
		case 'result':
			v.result = d
			if (d.status) v.status = d.status
			if (!items.some((i) => i.kind === 'assistant') && d.text) items.push({ kind: 'assistant', key: 'a-final', text: d.text })
			break
		case 'error': v.error = d.message || d.code || 'Stream error'; break
		case 'done': v.done = true; break
		default: break
	}
	return v
}
