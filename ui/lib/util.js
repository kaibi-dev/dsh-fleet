// Small pure helpers shared by the UI. No DOM access except copyText.

export const skey = (machineId, sessionId) => machineId + '|' + sessionId
export const ikey = (machineId, eventId) => machineId + '|' + eventId
export const cx = (...a) => a.filter(Boolean).join(' ')
export const enc = encodeURIComponent

/** Accept epoch ms, epoch seconds or ISO strings. */
export function toMs(t) {
	if (t == null || t === '') return null
	if (typeof t === 'number') return t < 1e11 ? t * 1000 : t
	const n = Number(t)
	if (Number.isFinite(n)) return toMs(n)
	const d = Date.parse(t)
	return Number.isFinite(d) ? d : null
}

export function timeAgo(t, now = Date.now()) {
	const ms = toMs(t)
	if (ms == null) return '—'
	let s = Math.round((now - ms) / 1000)
	const future = s < 0
	s = Math.abs(s)
	let out
	if (s < 45) out = future ? 'in a moment' : 'just now'
	else if (s < 3600) out = Math.round(s / 60) + 'm'
	else if (s < 86400) out = Math.round(s / 3600) + 'h'
	else if (s < 86400 * 30) out = Math.round(s / 86400) + 'd'
	else return new Date(ms).toLocaleDateString()
	if (out === 'just now' || out === 'in a moment') return out
	return future ? 'in ' + out : out + ' ago'
}

export function fmtTime(t) {
	const ms = toMs(t)
	if (ms == null) return '—'
	const d = new Date(ms)
	const today = new Date()
	const sameDay = d.toDateString() === today.toDateString()
	return sameDay ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function fmtDuration(sec) {
	if (!Number.isFinite(sec) || sec < 0) return '—'
	const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60)
	if (d) return d + 'd ' + h + 'h'
	if (h) return h + 'h ' + m + 'm'
	if (m) return m + 'm'
	return Math.floor(sec) + 's'
}

export function fmtMs(ms) {
	if (!Number.isFinite(ms)) return '—'
	if (ms < 1000) return Math.round(ms) + 'ms'
	return fmtDuration(ms / 1000).replace(/^0s$/, (ms / 1000).toFixed(1) + 's')
}

export function fmtBytes(n) {
	if (!Number.isFinite(n)) return '—'
	const u = ['B', 'KB', 'MB', 'GB', 'TB']
	let i = 0
	while (n >= 1024 && i < u.length - 1) { n /= 1024; i++ }
	return (n >= 10 || i === 0 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i]
}

export function fmtTokens(n) {
	if (!Number.isFinite(n)) return '—'
	if (n < 1000) return String(n)
	if (n < 1e6) return (n / 1000).toFixed(n < 10000 ? 1 : 0) + 'k'
	return (n / 1e6).toFixed(n < 1e7 ? 2 : 1) + 'M'
}

export const truncate = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s }
export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

export function basename(p) {
	if (!p) return ''
	const parts = String(p).split(/[\\/]/).filter(Boolean)
	return parts.length ? parts[parts.length - 1] : p
}

export function shortPath(p, home) {
	if (!p) return ''
	if (home && p === home) return '~'
	if (home && p.startsWith(home + '/')) return '~' + p.slice(home.length)
	return p
}

const PALETTE = ['#7c8cff', '#3ecf8e', '#f5a524', '#f87171', '#38bdf8', '#c084fc', '#f472b6', '#a3e635']
export function machineColor(m) {
	if (m && m.color) return m.color
	const id = (m && m.id) || ''
	let h = 0
	for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
	return PALETTE[Math.abs(h) % PALETTE.length]
}
export const COLOR_CHOICES = PALETTE

export function sessionTitle(s) {
	if (!s) return 'Session'
	if (s.title) return s.title
	const o = Array.isArray(s.outline) ? s.outline.find((x) => x && x.prompt) : null
	if (o) return truncate(oneLine(o.prompt), 80)
	return s.blank ? 'New session' : 'Untitled session'
}

export function lastResponse(s) {
	const o = Array.isArray(s && s.outline) ? s.outline : []
	for (let i = o.length - 1; i >= 0; i--) if (o[i] && o[i].response) return o[i].response
	return ''
}

export function modelOf(s) {
	const m = s && s.model
	return (m && (m.next || m.lastUsed)) || null
}

export function modelLabel(sel) {
	if (!sel || !sel.model) return 'Default model'
	const short = String(sel.model).replace(/^@preset\//, '').split('/').pop()
	return short + (sel.reasoningEffort ? ' · ' + sel.reasoningEffort : '')
}

export function platformLabel(p) {
	return { linux: 'Linux', darwin: 'macOS', win32: 'Windows' }[p] || p || 'unknown'
}

export function asList(v, ...keys) {
	if (Array.isArray(v)) return v
	if (v && typeof v === 'object') for (const k of [...keys, 'items']) if (Array.isArray(v[k])) return v[k]
	return []
}

export function parseMaybeJson(v) {
	if (typeof v !== 'string') return v
	try { return JSON.parse(v) } catch { return v }
}

export function prettyJson(v) {
	if (typeof v === 'string') {
		try { return JSON.stringify(JSON.parse(v), null, 2) } catch { return v }
	}
	try { return JSON.stringify(v, null, 2) } catch { return String(v) }
}

export async function copyText(text) {
	try {
		if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true }
	} catch {}
	const ta = document.createElement('textarea')
	ta.value = text
	ta.setAttribute('readonly', '')
	ta.style.position = 'fixed'
	ta.style.opacity = '0'
	document.body.appendChild(ta)
	ta.select()
	let ok = false
	try { ok = document.execCommand('copy') } catch {}
	ta.remove()
	return ok
}

let idc = 0
export const uid = (p = 'id') => p + '-' + Date.now().toString(36) + '-' + (++idc).toString(36) + Math.random().toString(36).slice(2, 6)

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '')
