// The single application store. Live socket messages, REST results and UI actions all
// write here through setState(updater); components read with useStore(selector).
// Notifications are coalesced to one per animation frame so token-level streaming
// does not re-render the tree per WebSocket message.
import { useEffect, useRef, useReducer } from './html.js'

const readTheme = () => { try { return localStorage.getItem('fleet.theme') || 'dark' } catch { return 'dark' } }
const readCollapsed = () => { try { const v = JSON.parse(localStorage.getItem('fleet.collapsed') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } }
const readBool = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v === '1' } catch { return d } }

const readWb = () => {
	try { const v = JSON.parse(localStorage.getItem('fleet.wb') || '{}'); return { wbOpen: !!v.open && innerWidth >= 900, wbTab: v.tab || 'files', wbWidth: v.width || 0 } } catch { return { wbOpen: false, wbTab: 'files', wbWidth: 0 } }
}
const readYtDockInit = () => {
	const def = { open: false, layout: 'dock', miniStyle: 'video', width: 390, tab: 'shorts', videoId: null, shortSeed: null, playing: false }
	try {
		const v = JSON.parse(localStorage.getItem('fleet.youtube.dock.v1') || '{}')
		if (!v || typeof v !== 'object') return def
		return {
			open: !!v.open,
			layout: v.layout === 'float' || v.layout === 'mini' ? v.layout : 'dock',
			miniStyle: v.miniStyle === 'bar' ? 'bar' : 'video',
			width: Math.min(680, Math.max(310, Number(v.width) || 390)),
			tab: v.tab === 'videos' ? 'videos' : 'shorts',
			videoId: typeof v.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.videoId) ? v.videoId : null,
			shortSeed: typeof v.shortSeed === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.shortSeed) ? v.shortSeed : null,
			playing: false,
		}
	} catch { return def }
}
const readXDockInit = () => {
	const def = { open: false, layout: 'dock', width: 390 }
	try {
		const v = JSON.parse(localStorage.getItem('fleet.twitter.dock.v1') || '{}')
		if (!v || typeof v !== 'object') return def
		return {
			open: !!v.open,
			layout: v.layout === 'float' || v.layout === 'mini' ? v.layout : 'dock',
			width: Math.min(680, Math.max(310, Number(v.width) || 390)),
		}
	} catch { return def }
}
const readYtPlayInit = () => {
	const def = { videoId: null, videoTime: 0, shorts: { items: [], index: 0, continuation: null, catId: 'for_you', query: '', seedId: null, time: 0 }, queue: [] }
	try {
		const v = JSON.parse(localStorage.getItem('fleet.youtube.play.v1') || '{}')
		if (!v || typeof v !== 'object') return def
		const sh = v.shorts && typeof v.shorts === 'object' ? v.shorts : {}
		return {
			videoId: typeof v.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(v.videoId) ? v.videoId : null,
			videoTime: Math.max(0, Number(v.videoTime) || 0),
			shorts: {
				items: Array.isArray(sh.items) ? sh.items.slice(0, 40) : [],
				index: Math.max(0, Math.min(Array.isArray(sh.items) ? Math.max(0, sh.items.length - 1) : 0, Number(sh.index) || 0)),
				continuation: typeof sh.continuation === 'string' ? sh.continuation : null,
				catId: typeof sh.catId === 'string' && sh.catId ? sh.catId : 'for_you',
				query: typeof sh.query === 'string' ? sh.query : '',
				seedId: typeof sh.seedId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(sh.seedId) ? sh.seedId : null,
				time: Math.max(0, Number(sh.time) || 0),
			},
			queue: Array.isArray(v.queue) ? v.queue.slice(0, 30) : [],
		}
	} catch { return def }
}

export const initialState = () => ({
	conn: { status: 'connecting', attempt: 0, retryAt: null, everConnected: false, lastError: null },
	me: null,
	hub: null,
	loaded: false,
	machines: {}, // id -> Machine
	sessions: {}, // "m|s" -> Session
	workspaces: {}, // machineId -> Workspaces
	interactions: {}, // "m|eventId" -> Interaction
	grok: { bots: [], tasks: {} },
	// Grok Bot chats (hub mirror of the desktop backend): doc = roster/statuses/box,
	// chats = per-agent transcript pages merged with live rows (lib/grok-chat.js).
	grokChat: { doc: null, chats: {}, drafts: {} },
	repos: {}, // machineId -> { items: [checkout], git } from that machine's git (lib/repos.js)
	reposScannedAt: {}, // machineId -> ms
	github: { repos: {}, checkedAt: 0, accounts: [], loaded: false }, // hub GitHub poll + linked accounts (no tokens)
	clickup: { configured: false, teamId: null, teamName: null, teams: [], taskPrefixes: [], tasks: {}, checkedAt: 0, error: null }, // linked tasks (no token)
	follows: {}, // sub -> { machineId, sessionId, tr, control, ended, error }
	cursor: {
		status: {}, // machineId -> cursor/status value | { error }
		chats: {}, // machineId -> { items, loading, error, at }
		runs: {}, // runId -> run
		frames: {}, // runId -> [frame]
		cloud: { agents: [], error: null, loaded: false },
	},
	seen: {}, // "m|s" -> ms last viewed by this login on any device (hub-backed, see lib/seen.js)
	toasts: [],
	modal: null, // { kind, props }
	ui: { theme: readTheme(), sidebarOpen: false, showArchived: readBool('fleet.showArchived', false), spotifyBar: readBool('fleet.spotify.bar', true), sidebarHidden: readBool('fleet.sidebarHidden', false), collapsed: readCollapsed(), wsOrder: {}, ...readWb(), yt: { workMode: readBool('fleet.youtube.workMode', false), autoResume: readBool('fleet.youtube.autoResume', true), autoScroll: readBool('fleet.youtube.autoScroll', true), autoplayNext: readBool('fleet.youtube.autoplayNext', true), muted: readBool('fleet.youtube.muted', false) }, ytDock: readYtDockInit(), xDock: readXDockInit() },
	pricing: null, // GET /api/v1/pricing (lib/pricing.js): { models, aliases, custom, fetchedAt, error }
	wb: { file: {}, diff: {}, preview: {}, sidechat: {} }, // session workbench: "m|s" -> open file / focused diff / preview / active sidechat
	prefs: { sidechats: {}, pinned: [], templates: [] }, // synced per-login prefs (lib/prefs.js)
	harness: { instances: {}, threads: {}, runs: {}, frames: {}, meta: [] }, // multi-harness mirror (lib/harness.js)
	delegations: [], // cross-harness & cross-machine delegations
	schedules: [], // hub automations / schedules
	spotify: null, // hub Spotify doc (lib/spotify.js): { configured, connected, account, player, devices, error, ... }
	youtube: null, // hub YouTube doc (lib/youtube.js): { connected, cookieConnected, oauthConnected, hasPremium, account, ... }
	ytPlay: readYtPlayInit(), // shared persistent playback state across Side Panel <-> Main Viewer & close/reopen
	twitter: null, // hub X/Twitter doc (lib/twitter.js): { connected, account, opsCount, error }
})

let state = initialState()
const subs = new Set()
let scheduled = false

export const getState = () => state

export function setState(updater) {
	const next = typeof updater === 'function' ? updater(state) : { ...state, ...updater }
	if (!next || next === state) return
	state = next
	schedule()
}

/** Shallow-merge helper for one top-level slice. */
export const patch = (key, fn) => setState((s) => { const v = fn(s[key], s); return v === s[key] ? s : { ...s, [key]: v } })

function flush() {
	scheduled = false
	for (const fn of Array.from(subs)) { try { fn(state) } catch (e) { console.error(e) } }
}
function schedule() {
	if (scheduled) return
	scheduled = true
	if (typeof requestAnimationFrame === 'function' && typeof document !== 'undefined' && !document.hidden) requestAnimationFrame(flush)
	else setTimeout(flush, 16)
}

export function subscribe(fn) { subs.add(fn); return () => subs.delete(fn) }

export function shallowEqual(a, b) {
	if (Object.is(a, b)) return true
	if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
	if (Array.isArray(a) !== Array.isArray(b)) return false
	if (Array.isArray(a)) {
		if (a.length !== b.length) return false
		for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
		return true
	}
	const ka = Object.keys(a), kb = Object.keys(b)
	if (ka.length !== kb.length) return false
	for (const k of ka) if (!Object.is(a[k], b[k])) return false
	return true
}

/** Subscribe a component to a derived value. Re-renders only when the selection changes. */
export function useStore(selector, eq = shallowEqual) {
	const [, force] = useReducer((x) => x + 1, 0)
	const sel = useRef(selector)
	sel.current = selector
	const value = selector(state)
	const last = useRef(value)
	last.current = value
	useEffect(() => {
		const fn = (s) => { let v; try { v = sel.current(s) } catch { v = undefined } if (!eq(v, last.current)) force() }
		subs.add(fn)
		fn(state)
		return () => subs.delete(fn)
	}, [])
	return value
}

// ---- UI helpers living on the store
let toastId = 0
export function toast(message, level = 'info', ms) {
	const id = ++toastId
	const t = { id, level, message: String(message ?? '') }
	patch('toasts', (ts) => [...ts.slice(-4), t])
	setTimeout(() => patch('toasts', (ts) => ts.filter((x) => x.id !== id)), ms ?? (level === 'error' ? 8000 : 4500))
}
export const dismissToast = (id) => patch('toasts', (ts) => ts.filter((x) => x.id !== id))

let modalSeq = 0
/** Each opening gets its own id, so a reopened dialog mounts fresh (focus, empty fields). */
export const openModal = (kind, props = {}) => setState((s) => ({ ...s, modal: { kind, props, id: ++modalSeq } }))
/** Closes the top dialog; a dialog that was under a confirm comes back as it was. */
export const closeModal = () => setState((s) => (s.modal ? { ...s, modal: s.modal.under || null } : s))

/**
 * Promise-based confirm dialog. It stacks over an open dialog instead of replacing it
 * (the new-session dialog asks before full access and must survive the answer).
 */
export function confirmAsk(message, opts = {}) {
	return new Promise((resolve) => setState((s) => ({ ...s, modal: { kind: 'confirm', props: { message, ...opts, resolve }, id: ++modalSeq, under: s.modal || null } })))
}

export function setUi(p) {
	patch('ui', (u) => {
		const next = { ...u, ...(typeof p === 'function' ? p(u) : p) }
		// Folding state survives reloads.
		if (next.collapsed !== u.collapsed) { try { localStorage.setItem('fleet.collapsed', JSON.stringify(next.collapsed)) } catch {} }
		if (next.wbOpen !== u.wbOpen || next.wbTab !== u.wbTab || next.wbWidth !== u.wbWidth) { try { localStorage.setItem('fleet.wb', JSON.stringify({ open: next.wbOpen, tab: next.wbTab, width: next.wbWidth })) } catch {} }
		return next
	})
}

export function setTheme(theme) {
	try { localStorage.setItem('fleet.theme', theme) } catch {}
	document.documentElement.dataset.theme = theme
	setUi({ theme })
}