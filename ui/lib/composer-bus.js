// Structured context chips for the main session composer and side chat composer:
//   reply       quoted passage or full message from the transcript
//   annotation  inline line/range comment from Files or Changes workbench
//   sidechat    pulled message or summary from a side chat -> main thread
//   main        pulled message or recent context from main thread -> side chat
//   session     @attached context from another session (any machine)
import { buildItems } from './transcript.js'

const FENCE = String.fromCharCode(96, 96, 96)
const TICK = String.fromCharCode(96)
const listeners = new Map()
const pendingChips = new Map()
let chipSeq = 0
export const makeChipId = () => 'ctx_' + (++chipSeq) + '_' + Date.now().toString(36)

export function subscribeComposerContext(key, fn) {
	if (!listeners.has(key)) listeners.set(key, new Set())
	listeners.get(key).add(fn)
	const q = pendingChips.get(key)
	if (q && q.length) {
		pendingChips.delete(key)
		for (const chip of q) fn(chip)
	}
	return () => {
		const s = listeners.get(key)
		if (s) { s.delete(fn); if (!s.size) listeners.delete(key) }
	}
}

export function pushComposerContext(key, chip) {
	const item = { ...chip, id: chip.id || makeChipId() }
	const subs = listeners.get(key)
	if (subs && subs.size) {
		for (const fn of subs) fn(item)
	} else {
		const q = pendingChips.get(key) || []
		q.push(item)
		pendingChips.set(key, q.slice(-12))
	}
	return item
}

export function oneLineSnippet(text, max = 90) {
	const s = String(text || '').replace(/\s+/g, ' ').trim()
	return s.length > max ? s.slice(0, max - 1) + '…' : s
}

export function composeWithContext(text, chips) {
	const body = String(text || '').trim()
	if (!Array.isArray(chips) || !chips.length) return body
	const blocks = []
	for (const c of chips) {
		if (!c) continue
		if (c.kind === 'reply') {
			const who = c.role === 'user' ? 'earlier user message' : 'assistant response'
			const quoted = String(c.text || '').trim().split('\n').map((l) => '> ' + l).join('\n')
			blocks.push('[Replying to ' + who + ']\n' + quoted)
		} else if (c.kind === 'annotation') {
			const range = c.endLine && c.endLine !== c.startLine ? 'L' + c.startLine + '-L' + c.endLine : 'L' + c.startLine
			const tag = c.isDiff ? 'diff' : 'file'
			let b = '[' + tag + ' annotation: ' + TICK + c.path + ':' + range + TICK + ']'
			if (c.code) b += '\n' + FENCE + (c.lang || '') + '\n' + c.code + '\n' + FENCE
			if (c.note) b += '\nComment: ' + c.note
			blocks.push(b)
		} else if (c.kind === 'sidechat') {
			blocks.push('<sidechat_context title="' + String(c.title || 'Side chat').replace(/"/g, "'") + '">\n' + String(c.text || '').trim() + '\n</sidechat_context>')
		} else if (c.kind === 'main') {
			blocks.push('<main_thread_context title="' + String(c.title || 'Main thread').replace(/"/g, "'") + '">\n' + String(c.text || '').trim() + '\n</main_thread_context>')
		} else if (c.kind === 'session') {
			const loc = c.machineLabel ? ' (' + c.machineLabel + ')' : ''
			blocks.push('<referenced_session title="' + String(c.title || 'Session').replace(/"/g, "'") + loc + '">\n' + String(c.text || '').trim() + '\n</referenced_session>')
		}
	}
	if (!blocks.length) return body
	return blocks.join('\n\n') + (body ? '\n\n' + body : '')
}

export function extractTranscriptExcerpt(trOrRecords, { maxMessages = 8, maxChars = 6000, maxPerMessage = 1400 } = {}) {
	if (!trOrRecords) return ''
	const msgs = []
	if (Array.isArray(trOrRecords)) {
		for (const rec of trOrRecords) {
			if (!rec || !rec.type) continue
			if (rec.type === 'user/message' || rec.type === 'message/user') {
				const t = extractTextFromContent(rec.payload?.content ?? rec.payload?.message?.content ?? rec.content)
				if (t) msgs.push({ role: 'User', text: t })
			} else if (rec.type === 'assistant/message' || rec.type === 'message/assistant' || rec.type === 'step/end') {
				const t = extractTextFromContent(rec.payload?.content ?? rec.payload?.message?.content ?? rec.content)
				if (t) msgs.push({ role: 'Assistant', text: t })
			}
		}
	} else {
		const items = buildItems(trOrRecords)
		for (const it of items) {
			if (it.kind === 'user' && it.text) msgs.push({ role: 'User', text: it.text })
			else if (it.kind === 'assistant' && it.text) msgs.push({ role: 'Assistant', text: it.text })
		}
	}
	if (!msgs.length) return ''
	const tail = msgs.slice(-maxMessages)
	const parts = []
	let total = 0
	for (let i = tail.length - 1; i >= 0; i--) {
		const m = tail[i]
		const clipped = m.text.length > maxPerMessage ? m.text.slice(0, maxPerMessage).trimEnd() + '…' : m.text.trim()
		const chunk = '**' + m.role + ':**\n' + clipped
		if (total + chunk.length > maxChars && parts.length > 0) break
		parts.unshift(chunk)
		total += chunk.length + 2
	}
	return parts.join('\n\n')
}

function extractTextFromContent(c) {
	if (!c) return ''
	if (typeof c === 'string') return c.trim()
	if (Array.isArray(c)) return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
	return ''
}
