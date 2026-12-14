// Pure transcript model for DSH SessionFollowFrame streams.
// No DOM access: importable from node (see transcript.test.mjs).
//
//   let tr = emptyTranscript()
//   tr = applyFrame(tr, frame)        // snapshot | event | assistant-stream
//   tr = prependRecords(tr, records, hasMore)   // "load earlier" pages
//   const items = buildItems(tr)      // render items
//
// Every function returns new objects and never mutates its inputs, so callers can use
// reference equality for change detection.

import { imageRefsOf } from './images.js'

export function emptyTranscript() {
	return { loaded: false, header: null, cursor: null, hasMore: false, projections: null, inbox: null, inboxSeq: -1, events: [], streams: {} }
}

function normalizeInbox(v) {
	if (!v || typeof v !== 'object') return null
	if (!Array.isArray(v['next-turn']) && !Array.isArray(v['next-step'])) return null
	return {
		'next-turn': Array.isArray(v['next-turn']) ? v['next-turn'].slice() : [],
		'next-step': Array.isArray(v['next-step']) ? v['next-step'].slice() : [],
	}
}

export function applyInboxSplice(inbox, data) {
	if (!data || typeof data !== 'object') return inbox
	const target = data.target
	if (target !== 'next-turn' && target !== 'next-step') return inbox
	const base = inbox || { 'next-turn': [], 'next-step': [] }
	const cur = base[target]
	const start = Number.isSafeInteger(data.start) ? data.start : -1
	const removedCount = data.removedCount == null ? 0 : data.removedCount
	const inserted = Array.isArray(data.inserted) ? data.inserted : []
	if (start < 0 || start > cur.length || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > cur.length) return base
	const next = cur.slice()
	next.splice(start, removedCount, ...inserted)
	return target === 'next-turn'
		? { 'next-turn': next, 'next-step': base['next-step'] }
		: { 'next-turn': base['next-turn'], 'next-step': next }
}

/** Map a DSH 0.2.x `inbox` projection into user-visible queued/steering items. */
export function queueItemsFromInbox(inbox) {
	if (!inbox || typeof inbox !== 'object') return []
	const out = []
	for (const msg of Array.isArray(inbox['next-turn']) ? inbox['next-turn'] : []) {
		if (!msg || typeof msg !== 'object' || !msg.id) continue
		if (msg.source && msg.source.kind === 'plugin') continue
		out.push({ id: msg.id, placement: 'queued', content: msg.content || [], ...(msg.source && msg.source.rpcId ? { rpcId: msg.source.rpcId } : {}) })
	}
	for (const msg of Array.isArray(inbox['next-step']) ? inbox['next-step'] : []) {
		if (!msg || typeof msg !== 'object' || !msg.id) continue
		if (!msg.source || msg.source.kind !== 'user') continue
		out.push({ id: msg.id, placement: 'steering', content: msg.content || [], ...(msg.source.rpcId ? { rpcId: msg.source.rpcId } : {}) })
	}
	return out
}

/**
 * Pending queue/steering items for a followed session.
 * Prefers the follow stream's own folded DSH 0.2 `inbox` state when present,
 * falling back to the hub's `control.queue` (DSH 0.1.x or before snapshot loads).
 */
export function effectiveQueue(fol, tr) {
	if (tr && tr.inbox != null) return queueItemsFromInbox(tr.inbox)
	if (fol && fol.control && Array.isArray(fol.control.queue)) return fol.control.queue
	return []
}

const isReplace = (op) => !!op && typeof op === 'object' && op.op === 'replace' && Number.isFinite(op.startSeq) && Number.isFinite(op.endSeq)

function insertSorted(arr, ev) {
	const n = arr.length
	if (n === 0 || arr[n - 1].seq < ev.seq) { arr.push(ev); return }
	let lo = 0, hi = n
	while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid].seq < ev.seq) lo = mid + 1; else hi = mid }
	if (lo < n && arr[lo].seq === ev.seq) arr[lo] = ev
	else arr.splice(lo, 0, ev)
}

/** Apply events (in order) to a seq-sorted list; returns a new list. Dedupes by seq. */
export function addEvents(list, evs) {
	let arr = list.slice()
	for (const ev of evs) {
		if (!ev || typeof ev !== 'object' || typeof ev.seq !== 'number') continue
		if (isReplace(ev.surfaceOp)) {
			const { startSeq, endSeq } = ev.surfaceOp
			arr = arr.filter((e) => e.seq < startSeq || e.seq > endSeq)
		}
		insertSorted(arr, ev)
	}
	return arr
}

const recordEvents = (records) => (Array.isArray(records) ? records : [])
	.map((r) => (r && r.type === 'event' ? r.event : r && r.event ? r.event : null))
	.filter(Boolean)

export function applyFrame(tr, frame) {
	if (!frame || typeof frame !== 'object') return tr
	switch (frame.type) {
		case 'snapshot': {
			const events = addEvents([], recordEvents(frame.records))
			let inbox = normalizeInbox(frame.projections && frame.projections.values && frame.projections.values.inbox)
			let inboxSeq = (frame.projections && typeof frame.projections.asOfSeq === 'number')
				? frame.projections.asOfSeq
				: (typeof frame.cursor === 'number' ? frame.cursor : -1)
			for (const ev of events) {
				if (ev.type === 'agent/inbox/spliced' && ev.seq > inboxSeq) {
					inbox = applyInboxSplice(inbox, ev.data)
					inboxSeq = ev.seq
				}
			}
			return {
				...tr,
				loaded: true,
				header: frame.header ?? null,
				cursor: frame.cursor ?? null,
				hasMore: !!frame.hasMore,
				projections: frame.projections ?? null,
				inbox,
				inboxSeq,
				events,
				streams: hydrateStreams(frame.assistantStream),
			}
		}
		case 'event': {
			if (!frame.event || typeof frame.event.seq !== 'number') return tr
			const events = addEvents(tr.events, [frame.event])
			if (frame.event.type === 'agent/inbox/spliced' && frame.event.seq > (tr.inboxSeq ?? -1)) {
				return { ...tr, events, inbox: applyInboxSplice(tr.inbox, frame.event.data), inboxSeq: frame.event.seq }
			}
			return { ...tr, events }
		}
		case 'assistant-stream':
			return applyStream(tr, frame.frame)
		default:
			return tr
	}
}

/** Merge an older page (session/page value.records) in front of what is loaded. */
export function prependRecords(tr, records, hasMore) {
	return { ...tr, hasMore: !!hasMore, events: addEvents(tr.events, recordEvents(records)) }
}

export const oldestSeq = (tr) => (tr.events.length ? tr.events[0].seq : null)

// ---------- assistant stream (provisional bubble) ----------

function applyStreamRecord(s, rec) {
	if (!rec || typeof rec !== 'object') return s
	switch (rec.type) {
		case 'chunk':
			return rec.chunk ? applyChunk(s, rec.chunk) : s
		case 'text-chunks':
			return applyChunk(s, { type: 'text-delta', index: rec.index, text: Array.isArray(rec.texts) ? rec.texts.join('') : '' })
		case 'reasoning-chunks':
			return applyChunk(s, { type: 'reasoning-delta', index: rec.index, text: Array.isArray(rec.texts) ? rec.texts.join('') : '' })
		case 'tool-call-chunks':
			return applyChunk(s, { type: 'tool-call-delta', index: rec.index, id: rec.id, name: rec.name, argumentsDelta: Array.isArray(rec.args) ? rec.args.join('') : '' })
		default:
			return s
	}
}

function hydrateStreams(baseline) {
	const att = baseline && baseline.activeAttempt
	if (!att || typeof att !== 'object') return {}
	const id = att.attemptId ?? '_'
	let s = {
		attemptId: id,
		startedAfterSeq: att.startedAfterSeq ?? null,
		turn: att.turn ?? null,
		step: att.step ?? null,
		nextIndex: Number.isInteger(att.nextIndex) ? att.nextIndex : 0,
		blocks: [],
		usage: null,
		finished: false,
	}
	for (const rec of Array.isArray(att.stream) ? att.stream : []) s = applyStreamRecord(s, rec)
	return { [id]: s }
}

function applyStream(tr, f) {
	if (!f || typeof f !== 'object') return tr
	const id = f.attemptId ?? '_'
	if (f.type === 'start') {
		return { ...tr, streams: { ...tr.streams, [id]: { attemptId: id, startedAfterSeq: f.startedAfterSeq ?? null, turn: f.turn ?? null, step: f.step ?? null, nextIndex: 0, blocks: [], usage: null, finished: false } } }
	}
	if (f.type === 'end') {
		if (!(id in tr.streams)) return tr
		const streams = { ...tr.streams }
		delete streams[id]
		return { ...tr, streams }
	}
	if (f.type === 'chunk' && f.chunk) {
		const prev = tr.streams[id] || { attemptId: id, startedAfterSeq: null, turn: null, step: null, nextIndex: 0, blocks: [], usage: null, finished: false }
		if (Number.isInteger(f.index) && Number.isInteger(prev.nextIndex) && f.index < prev.nextIndex) return tr
		const next = applyChunk(prev, f.chunk)
		if (Number.isInteger(f.index)) next.nextIndex = f.index + 1
		return { ...tr, streams: { ...tr.streams, [id]: next } }
	}
	return tr
}

function applyChunk(s, c) {
	const idx = Number.isInteger(c.index) ? c.index : 0
	const blocks = s.blocks.slice()
	const cur = (type) => ({ type, text: '', args: '', id: null, name: null, done: false, ...(blocks[idx] || {}) })
	switch (c.type) {
		case 'block-start':
			blocks[idx] = { type: c.blockType || 'text', text: '', args: '', id: null, name: null, done: false }
			break
		case 'text-delta': { const b = cur('text'); b.text += c.text || ''; blocks[idx] = b; break }
		case 'reasoning-delta': { const b = cur('reasoning'); b.text += c.text || ''; blocks[idx] = b; break }
		case 'tool-call-delta': {
			const b = cur('tool-call')
			if (c.id) b.id = c.id
			if (c.name) b.name = c.name
			b.args += c.argumentsDelta || ''
			blocks[idx] = b
			break
		}
		case 'block-end': {
			const blk = c.block || {}
			const b = cur(blk.type || 'text')
			if (blk.type === 'tool-call') { b.id = blk.id ?? b.id; b.name = blk.name ?? b.name; b.args = typeof blk.arguments === 'string' ? blk.arguments : (blk.arguments ? JSON.stringify(blk.arguments) : b.args) }
			else if (typeof blk.text === 'string') b.text = blk.text
			b.done = true
			blocks[idx] = b
			break
		}
		case 'usage': return { ...s, usage: c.usage ?? null }
		case 'finish': return { ...s, finished: true, finishReason: c.reason ?? null }
		default: return s
	}
	return { ...s, blocks }
}

// ---------- render items ----------

export function parseArgs(raw) {
	if (raw && typeof raw === 'object') return raw
	if (typeof raw !== 'string' || !raw.trim()) return null
	try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null } catch { return null }
}

/** Short human summary of a tool call from its parsed arguments. */
export function toolSummary(name, args) {
	if (!args || typeof args !== 'object') return ''
	const pick = args.description ?? args.command ?? args.cmd ?? args.file_path ?? args.filePath ?? args.path ?? args.pattern ?? args.query ?? args.url ?? args.prompt ?? args.objective ?? args.title
	if (typeof pick === 'string') return pick.split('\n')[0].slice(0, 200)
	if (Array.isArray(args.queries)) return args.queries.join(' · ').slice(0, 200)
	if (Array.isArray(args.questions)) return args.questions.map((q) => q && q.question).filter(Boolean).join(' · ').slice(0, 200)
	return ''
}

/**
 * Flatten DSH content blocks into text, displayable images, and placeholders for the rest.
 * Images carry their durable reference ({ attachmentId, mediaType, width, height, ... }).
 */
export function contentParts(content) {
	if (typeof content === 'string') return { text: content, attachments: [], images: [] }
	const texts = []
	const attachments = []
	const list = Array.isArray(content) ? content : []
	const images = imageRefsOf(list)
	for (const b of list) {
		if (!b || typeof b !== 'object') continue
		if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text)
		else if (b.type === 'image' && images.length) continue
		else if (b.type) {
			const a = b.attachment && typeof b.attachment === 'object' ? b.attachment : b.file && typeof b.file === 'object' ? b.file : b
			attachments.push({ type: b.type, mediaType: a.mediaType ?? b.mediaType ?? b.mimeType ?? null, name: a.name ?? b.name ?? b.fileName ?? null })
		}
	}
	return { text: texts.join('\n\n'), attachments, images }
}

const RUNTIME_CONTEXT_RE = /^\s*Current runtime context/

export function isHiddenUserMessage(data) {
	if (!data || typeof data !== 'object') return true
	const kind = data.source && data.source.kind
	if (kind === 'plugin') return true
	const { text } = contentParts(data.content)
	return RUNTIME_CONTEXT_RE.test(text)
}

function makeTool(callId, name, rawArgs, ev) {
	const args = parseArgs(rawArgs)
	return {
		kind: 'tool',
		key: 'c:' + (callId ?? ev.seq),
		seq: ev.seq,
		time: ev.time ?? null,
		callId: callId ?? null,
		name: name || 'tool',
		argsText: typeof rawArgs === 'string' ? rawArgs : rawArgs ? JSON.stringify(rawArgs) : '',
		args,
		summary: toolSummary(name, args),
		code: args && typeof args.code === 'string' ? args.code : null,
		result: null,
		subcalls: [],
	}
}

/**
 * The tool-result blocks of a tool/result event, across DSH log versions:
 *  - 0.1.x: message.content = [{ type: 'tool-result', toolCallId, toolName, content, isError }]
 *  - 0.2.x: message = { role: 'tool', toolCallId, content: [text | image ...], isError }, one result
 *    per event, with tool meta ({ cwd } for shells, { path, diffs } for edits) on the event.
 */
export function toolResultBlocks(d) {
	const msg = (d && d.message) || {}
	const content = Array.isArray(msg.content) ? msg.content : []
	const wrapped = content.filter((b) => b && b.type === 'tool-result')
	if (wrapped.length) return wrapped
	const id = msg.toolCallId ?? (msg.source && msg.source.callId) ?? d.callId
	if (!id) return []
	return [{ type: 'tool-result', toolCallId: id, toolName: msg.toolName ?? d.name ?? null, content, isError: !!msg.isError, meta: d.meta ?? null }]
}

/** Build render items from a transcript state. */
export function buildItems(tr) {
	const items = []
	const tools = new Map()
	const steerInbox = { 'next-turn': [], 'next-step': [] }
	const claimedSteer = new Set()
	let lastAssistantSeq = -1
	for (const ev of tr.events) {
		const d = ev.data && typeof ev.data === 'object' ? ev.data : {}
		switch (ev.type) {
			case 'agent/inbox/spliced': {
				const target = d.target
				if (target === 'next-turn' || target === 'next-step') {
					const start = Number.isSafeInteger(d.start) ? d.start : -1
					const removedCount = d.removedCount == null ? 0 : d.removedCount
					const inserted = Array.isArray(d.inserted) ? d.inserted : []
					const list = steerInbox[target]
					if (start >= 0 && Number.isSafeInteger(removedCount) && removedCount >= 0 && start + removedCount <= 1024) {
						// Partial history windows can start with pre-existing items already in the inbox.
						while (list.length < start + removedCount) list.unshift(null)
						const removed = list.splice(start, removedCount, ...inserted)
						for (const m of inserted) if (m && m.id) claimedSteer.delete(m.id)
						if (target === 'next-step' && d.outcome !== 'canceled') {
							for (const m of removed) if (m && m.id) claimedSteer.add(m.id)
						}
					}
				}
				break
			}
			case 'user/message': {
				if (isHiddenUserMessage(d)) break
				const { text, attachments, images } = contentParts(d.content)
				if (!text.trim() && !attachments.length && !images.length) break
				const steered = !!(d.id && claimedSteer.delete(d.id) && d.source && d.source.kind === 'user')
				items.push({ kind: 'user', key: 'u:' + ev.seq, seq: ev.seq, time: ev.time ?? null, text, attachments, images, source: (d.source && d.source.kind) || null, steered })
				break
			}
			case 'assistant/message': {
				lastAssistantSeq = ev.seq
				const msg = d.message || {}
				const blocks = Array.isArray(msg.content) ? msg.content : typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []
				blocks.forEach((b, i) => {
					if (!b || typeof b !== 'object') return
					if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) items.push({ kind: 'assistant', key: 'a:' + ev.seq + ':' + i, seq: ev.seq, time: ev.time ?? null, text: b.text })
					else if (b.type === 'reasoning' && typeof b.text === 'string' && b.text.trim()) items.push({ kind: 'reasoning', key: 'r:' + ev.seq + ':' + i, seq: ev.seq, text: b.text })
					else if (b.type === 'tool-call') {
						if (b.id && tools.has(b.id)) return
						const t = makeTool(b.id, b.name, b.arguments, ev)
						if (b.id) tools.set(b.id, t)
						items.push(t)
					}
				})
				break
			}
			case 'tool/call': {
				const id = d.callId
				if (id && tools.has(id)) break
				const t = makeTool(id, d.name, d.arguments, ev)
				if (id) tools.set(id, t)
				items.push(t)
				break
			}
			case 'tool/ptc-dispatch-start':
			case 'tool/ptc-dispatch': {
				const root = tools.get(d.parentCallId) || tools.get(d.rootCallId)
				if (!root) break
				const sid = d.subCallId ?? String(ev.seq)
				let sc = root.subcalls.find((x) => x.id === sid)
				if (!sc) {
					const args = d.arguments && typeof d.arguments === 'object' ? d.arguments : parseArgs(d.arguments)
					sc = { id: sid, name: d.name || 'tool', args, summary: toolSummary(d.name, args), done: false, isError: false, text: '' }
					root.subcalls.push(sc)
				}
				if (ev.type === 'tool/ptc-dispatch') {
					sc.done = true
					sc.isError = !!d.isError
					const parts = contentParts(d.content)
					sc.text = parts.text
					sc.images = parts.images
				}
				break
			}
			case 'tool/result': {
				for (const b of toolResultBlocks(d)) {
					let t = tools.get(b.toolCallId)
					if (!t) {
						// The call is in history not loaded yet (forked or compacted sessions start
						// mid-history). Label it instead of showing a nameless "tool" card; "load
						// earlier" pairs it properly once the call arrives.
						t = makeTool(b.toolCallId, b.toolName || 'earlier tool call', null, ev)
						t.orphan = true
						if (b.toolCallId) tools.set(b.toolCallId, t)
						items.push(t)
					}
					const { text, attachments, images } = contentParts(b.content)
					t.result = { text, attachments, images, isError: !!b.isError, seq: ev.seq, meta: b.meta ?? d.meta ?? null }
				}
				break
			}
			case 'turn/start':
				items.push({ kind: 'turn', key: 't:' + ev.seq, seq: ev.seq, time: ev.time ?? null, turn: d.turn ?? null })
				break
			case 'turn/end': {
				const reason = (d.reason && d.reason.kind) || null
				items.push({ kind: 'turn-end', key: 'te:' + ev.seq, seq: ev.seq, time: ev.time ?? null, turn: d.turn ?? null, reason, detail: d.reason ?? null })
				break
			}
			case 'approval/asked': {
				const name = d.toolName ?? (d.request && d.request.toolName) ?? d.name ?? 'a tool'
				items.push({ kind: 'notice', key: 'n:' + ev.seq, seq: ev.seq, level: 'warn', text: 'Approval requested for ' + name + (d.reason ? ': ' + d.reason : '') })
				break
			}
			case 'approval/decided': {
				const v = d.decision ?? d.outcome ?? d.value
				items.push({ kind: 'notice', key: 'n:' + ev.seq, seq: ev.seq, level: 'info', text: 'Approval ' + (typeof v === 'string' ? v : 'decided') })
				break
			}
			default:
				if (/(^|\/)(error|failed)$/.test(ev.type) || (ev.type.endsWith('/error'))) {
					const m = d.error ?? d.message ?? d
					const text = typeof m === 'string' ? m : (m && typeof m === 'object' && (m.message || (m.error && m.error.message))) || JSON.stringify(m)
					items.push({ kind: 'notice', key: 'n:' + ev.seq, seq: ev.seq, level: 'error', text: ev.type + ': ' + text, code: (m && typeof m === 'object' && m.code) || null })
				}
		}
	}
	for (const s of Object.values(tr.streams || {})) {
		// The committed assistant/message can land before the stream's end frame; hide the
		// provisional bubble as soon as a newer committed message exists.
		if (s.startedAfterSeq != null && lastAssistantSeq > s.startedAfterSeq) continue
		items.push({ kind: 'stream', key: 's:' + s.attemptId, attemptId: s.attemptId, blocks: s.blocks.filter(Boolean), finished: !!s.finished })
	}
	return items
}
