// Grok Bot chat model: transcript pages and live rows merged into one ordered list.
// Live rows arrive per agent from the hub's WatchGrokBotTranscripts mirror; pages
// come from ListGrokBotTranscriptEntries through the hub, so the two must merge by
// entryId (an entry can be updated in place while it streams).

export const emptyChat = () => ({ items: [], ids: {}, loaded: false, loading: false, hasMore: true, beforeSeq: null, error: null, at: 0 })

export const seqOf = (e) => {
	const n = Number(e && e.seq)
	return Number.isFinite(n) ? n : 0
}

export const tsOf = (e) => {
	const t = e && e.body && e.body.timestampMs
	const n = Number(t)
	return Number.isFinite(n) ? n : 0
}

/** Merge entries (pages or live rows) into a chat, keyed by entryId, ordered by seq. */
export function mergeEntries(chat, incoming, { reset = false, loaded = true } = {}) {
	const base = chat || emptyChat()
	const ids = reset ? {} : { ...base.ids }
	let items = reset ? [] : base.items.slice()
	for (const e of incoming || []) {
		if (!e) continue
		const key = e.entryId || 'seq:' + e.seq
		const prev = ids[key]
		ids[key] = e
		if (prev) {
			const i = items.indexOf(prev)
			if (i >= 0) { items[i] = e; continue }
		}
		items.push(e)
	}
	items.sort((a, b) => seqOf(a) - seqOf(b))
	const oldest = items.length ? seqOf(items[0]) : null
	return { ...base, ids, items, loaded: loaded || base.loaded, loading: false, error: null, at: Date.now(), beforeSeq: oldest }
}

/** Apply rows.deletes from a live frame. */
export function deleteEntries(chat, deletes) {
	const base = chat || emptyChat()
	if (!deletes || !deletes.length) return base
	const ids = { ...base.ids }
	const drop = new Set()
	for (const d of deletes) {
		if (!d) continue
		if (d.entryId && ids[d.entryId]) drop.add(ids[d.entryId])
		for (const k of Object.keys(ids)) if (String(ids[k].seq) === String(d.seq)) drop.add(ids[k])
	}
	if (!drop.size) return base
	for (const k of Object.keys(ids)) if (drop.has(ids[k])) delete ids[k]
	return { ...base, ids, items: base.items.filter((x) => !drop.has(x)) }
}

/** Text of one entry, for previews and notifications. */
export function entryText(e) {
	const b = (e && e.body) || {}
	if (b.kind === 'message') return b.content || ''
	if (b.kind === 'send-message') {
		const m = b.message || {}
		if (m.type === 'text') return m.content || ''
		if (m.type === 'cursor-agent') return 'Cloud agent: ' + (m.title || m.bcId || '')
		if (m.type === 'widget') return m.widget && m.widget.prompt ? m.widget.prompt : 'Question'
		if (m.type === 'attachment') return 'Attachment: ' + (m.file_name || '')
		if (m.type === 'secret-request') return 'Secret requested: ' + (m.secretRequest && m.secretRequest.label ? m.secretRequest.label : '')
		if (m.type === 'auto-review-approval') return 'Approval: ' + ((m.approval && m.approval.summary) || '')
		if (m.type === 'connector') return 'Connector: ' + (m.connector || m.serverId || '')
		if (m.type === 'connectors') return 'Connectors: ' + (Array.isArray(m.connectors) ? m.connectors.join(', ') : '')
		return '[' + (m.type || 'message') + ']'
	}
	if (b.kind === 'mcp-app') return (b.pluginDisplayName || b.serverName || 'App') + ': ' + (b.toolName || 'card')
	if (b.kind === 'user-attachment') return 'Attachment: ' + (b.file_name || '')
	if (b.kind === 'event') return 'Event: ' + (b.event && b.event.type ? b.event.type : '')
	if (b.kind === 'tool-call') return 'Tool: ' + (b.name || '')
	if (b.kind === 'notice') return b.text || ''
	return ''
}

/** Whether an entry is a chat bubble we render as a message (used for grouping). */
export function isBubble(e) {
	const b = (e && e.body) || {}
	if (b.kind === 'message') return true
	return b.kind === 'send-message' && b.message && b.message.type === 'text'
}

/** group consecutive bubbles from the same side for tighter spacing */
export function bubbleSide(e) {
	const b = (e && e.body) || {}
	if (b.kind === 'message' && b.role === 'user') return 'user'
	return 'assistant'
}

export const liveOf = (status) => (status && status.live) || null
export const clientOf = (status) => (status && status.client) || null

/** Short human label for what the bot is doing right now. */
export function activityLabel(live) {
	if (!live) return null
	if (live.awaiting && live.awaiting.reason) return 'Waiting for you'
	if (!live.isRunning && !live.isComposingMessage) return null
	if (live.isComposingMessage) return 'Typing'
	const act = live.activity || {}
	const kind = act.kind || ''
	if (kind === 'thinking') return 'Thinking'
	const tool = act.tool || ''
	const detail = (act.detail || '').trim()
	const map = {
		WebSearch: 'Searching the web', PlacesSearch: 'Searching the web', WeatherForecast: 'Checking the weather',
		RestaurantSearch: 'Searching places', FlightSearch: 'Searching flights', FlightDetails: 'Checking flights',
		WebFetch: 'Reading the web', BoxRead: 'Reading a file', Skill: 'Reading a file',
		BoxEdit: 'Drafting the file', BoxWrite: 'Drafting the file',
		BoxShell: 'Running commands', Bash: 'Running commands', BoxBash: 'Running commands',
	}
	if (map[tool]) return detail ? map[tool] + ' · ' + detail : map[tool]
	if (tool) return 'Working · ' + tool
	if (live.isRetrying) return 'Retrying'
	return 'Working'
}
