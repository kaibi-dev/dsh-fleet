// Global keyboard shortcuts, modelled on Discord's (Ctrl on Windows/Linux, Cmd on macOS):
//
//   Mod+K            quick switcher          Mod+/            this list
//   Alt+Up/Down      previous/next session   Alt+Shift+Up/Down  previous/next unread
//   Mod+Shift+Alt+Up/Down  previous/next waiting on you
//   Mod+Alt+Up/Down  previous/next machine   Alt+Left/Right   back/forward
//   Mod+I inbox      Mod+, settings          Mod+Shift+N  new session
//   Mod+Shift+F search all sessions          Esc  mark read / close / leave the composer
//   Shift+Esc  mark everything read          Mod+Shift+E  mark the next unread read
//   Mod+B sidebar    Mod+Shift+O workbench   any printable key  focus the composer
// The older single-key shortcuts (g-chords, /, n, c) still work when not typing.
import { getState, setUi, closeModal, openModal, toast } from './store.js'
import { href, navigate, parseRoute } from './router.js'
import { sidebarOrder, step, unreadList, keyOf, pushMru } from './nav.js'
import { markSeen, markAllSeen, isReady } from './seen.js'
import { machineList } from './model.js'
import { skey } from './util.js'

export const SHORTCUTS = [
	{ title: 'Navigation', items: [
		[['Mod+K'], 'Quick switcher (jump to a session, machine or page)'],
		[['Alt+Up', 'Alt+Down'], 'Previous / next session'],
		[['Alt+Shift+Up', 'Alt+Shift+Down'], 'Previous / next unread session'],
		[['Mod+Shift+Alt+Up', 'Mod+Shift+Alt+Down'], 'Previous / next session waiting on you'],
		[['Mod+Alt+Up', 'Mod+Alt+Down'], 'Previous / next machine'],
		[['Alt+Left', 'Alt+Right'], 'Back / forward'],
		[['Mod+I'], 'Inbox'],
		[['Mod+,'], 'Settings'],
	] },
	{ title: 'Sessions', items: [
		[['Mod+Shift+N'], 'New session'],
		[['Mod+Shift+F'], 'Search all sessions'],
		[['Esc'], 'Mark this session read; leave the composer; close a dialog'],
		[['Shift+Esc'], 'Mark every session read'],
		[['Mod+Shift+E'], 'Mark the next unread session read'],
		[['Mod+Shift+O'], 'Toggle the workbench (files, changes, terminal)'],
		[['Enter'], 'Send (in the composer); Shift+Enter for a new line'],
	] },
	{ title: 'App', items: [
		[['Mod+/'], 'Keyboard shortcuts'],
		[['Mod+B'], 'Toggle the sidebar'],
		[['Mod+Shift+Y'], 'Toggle the YouTube & Shorts side panel'],
		[['Mod+Shift+X'], 'Toggle the X (Twitter) side panel'],
		[['Alt+]', 'Alt+['], 'Skip to next / previous YouTube Short or video (works anywhere)'],
		[['Alt+P'], 'Play / pause YouTube (works anywhere)'],
		[['Type anywhere'], 'Start typing in the composer'],
	] },
	{ title: 'Single keys (when not typing)', items: [
		[['/'], 'Search'],
		[['N'], 'New session'],
		[['C'], 'Focus the composer'],
		[['G O', 'G I', 'G U', 'G R', 'G P', 'G B', 'G G', 'G M', 'G Y', 'G X', 'G C', 'G S'], 'Go to overview, inbox, usage, repos, PRs, ClickUp board, Grok, Spotify, YouTube, X, cloud, settings'],
	] },
]

export function isTyping(e) {
	const t = e.target
	if (!t || !t.tagName) return false
	return t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)
}
const inComposer = (e) => !!(e.target && e.target.closest && e.target.closest('.composer, .grok-composer'))

function currentSessionKey() {
	const r = parseRoute(location.hash)
	return r.name === 'session' ? skey(r.params.machineId, r.params.sessionId) : null
}
function currentMachineId() {
	const r = parseRoute(location.hash)
	return r.params && r.params.machineId ? r.params.machineId : null
}
const openSession = (s) => { if (s) navigate(href.session(s.machineId, s.sessionId)) }

function stepSession(dir, filter) {
	const st = getState()
	const list = filter === 'all' ? sidebarOrder(st) : unreadList(st, { pendingOnly: filter === 'pending' })
	if (!list.length) { toast(filter === 'pending' ? 'Nothing is waiting on you' : filter === 'unread' ? 'No unread sessions' : 'No sessions', 'info', 1800); return }
	const cur = currentSessionKey()
	// from a session that is not in the filtered list, start relative to its sidebar position
	if (filter !== 'all' && cur && !list.some((s) => keyOf(s) === cur)) {
		const all = sidebarOrder(st)
		const i = all.findIndex((s) => keyOf(s) === cur)
		const keys = new Set(list.map(keyOf))
		for (let k = 1; k <= all.length; k++) {
			const s = all[(i + dir * k + all.length * k) % all.length]
			if (keys.has(keyOf(s))) return openSession(s)
		}
	}
	openSession(step(list, cur, dir))
}

function stepMachine(dir) {
	const ms = machineList(getState().machines)
	if (!ms.length) return
	const cur = currentMachineId()
	const i = cur ? ms.findIndex((m) => m.id === cur) : -1
	const next = i < 0 ? (dir > 0 ? ms[0] : ms[ms.length - 1]) : ms[(i + dir + ms.length) % ms.length]
	navigate(href.machine(next.id))
}

function markCurrentRead() {
	const k = currentSessionKey()
	if (!k) return false
	const s = getState().sessions[k]
	if (!s || !isReady(s)) return false
	markSeen(s.machineId, s.sessionId)
	return true
}

function markEverythingRead() {
	const st = getState()
	const list = Object.values(st.sessions).filter((s) => isReady(s, st.seen))
	if (!list.length) { toast('Nothing unread', 'info', 1500); return }
	markAllSeen(list)
	toast('Marked ' + list.length + ' session' + (list.length === 1 ? '' : 's') + ' read', 'ok', 2000)
}

function markNextRead() {
	const st = getState()
	const s = sidebarOrder(st).find((x) => isReady(x, st.seen))
	if (!s) { toast('Nothing unread', 'info', 1500); return }
	markSeen(s.machineId, s.sessionId)
	toast('Marked read: ' + (s.title || s.sessionId), 'ok', 2000)
}

const toggleModal = (kind) => { const m = getState().modal; if (m && m.kind === kind) closeModal(); else { if (kind === 'switcher') typeAhead = ''; openModal(kind) } }

// Keys typed between Mod+K and the switcher's input mounting (renders are batched per
// frame) would be lost; buffer them and hand them over when the input appears.
let typeAhead = null
/** Hand the buffered keys to the switcher input; stops buffering (the input has focus now). */
export function takeTypeAhead() { const v = typeAhead || ''; typeAhead = null; return v }
export const peekTypeAhead = () => typeAhead || ''

const CODE_KEYS = { BracketRight: ']', BracketLeft: '[', Period: '.', Comma: ',', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=', Space: 'Space' }
function keyFromEvent(e) {
	const mapped = { ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Escape: 'Esc' }[e.key]
	if (mapped) return mapped
	// On macOS (especially Firefox), holding Option/Alt replaces e.key with Dead/Unicode chars (‘, “, π);
	// normalize physical key from e.code so Option+], Option+[, Option+P work reliably.
	if (e.altKey && e.code) {
		if (CODE_KEYS[e.code]) return CODE_KEYS[e.code]
		if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3)
		if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5)
	}
	return e.key && e.key.length === 1 ? e.key.toUpperCase() : e.key
}

/** Combo name for a keydown: "Mod+Shift+Alt+Up" (Mod = Cmd on macOS, Ctrl elsewhere). */
export function comboOf(e, mac) {
	const mod = mac ? e.metaKey : e.ctrlKey
	const k = keyFromEvent(e)
	return [mod && 'Mod', e.shiftKey && 'Shift', e.altKey && 'Alt', k].filter(Boolean).join('+')
}

let gPending = 0
/** The global keydown handler (capture phase). onLegacy handles the old single-key set. */
export function handleKey(e, { mac, openNewSession }) {
	const st = getState()
	// Alt+Shift+letters produce other characters on macOS; e.code keeps the arrow keys stable.
	const combo = comboOf(e, mac)
	const modal = st.modal
	const typing = isTyping(e)

	// ---- always available, even inside inputs and dialogs (like Discord)
	switch (combo) {
		case 'Mod+K': e.preventDefault(); toggleModal('switcher'); return
		case 'Mod+/': e.preventDefault(); toggleModal('shortcuts'); return
	}
	if (typeAhead !== null && !(e.target && e.target.closest && e.target.closest('.qs'))) {
		if (e.key && e.key.length === 1 && !e.ctrlKey && !e.metaKey) { e.preventDefault(); typeAhead += e.key; return }
		if (e.key === 'Backspace') { e.preventDefault(); typeAhead = typeAhead.slice(0, -1); return }
		if (e.key === 'Escape') { e.preventDefault(); typeAhead = null; closeModal(); return }
	}
	if (modal) {
		if (combo === 'Esc' && modal.kind !== 'switcher') { e.preventDefault(); if (modal.kind === 'confirm' && modal.props.resolve) modal.props.resolve(false); closeModal() }
		return
	}
	switch (combo) {
		case 'Alt+Up': case 'Alt+Down':
			if (typing && !inComposer(e)) return
			e.preventDefault(); stepSession(combo.endsWith('Up') ? -1 : 1, 'all'); return
		case 'Alt+Shift+Up': case 'Alt+Shift+Down':
			e.preventDefault(); stepSession(combo.endsWith('Up') ? -1 : 1, 'unread'); return
		case 'Mod+Shift+Alt+Up': case 'Mod+Shift+Alt+Down':
			e.preventDefault(); stepSession(combo.endsWith('Up') ? -1 : 1, 'pending'); return
		case 'Mod+Alt+Up': case 'Mod+Alt+Down':
			e.preventDefault(); stepMachine(combo.endsWith('Up') ? -1 : 1); return
		case 'Alt+Left': case 'Alt+Right':
			if (typing) return // word-jump in text fields
			e.preventDefault(); if (combo === 'Alt+Left') history.back(); else history.forward(); return
		case 'Mod+I': e.preventDefault(); navigate(href.inbox()); return
		case 'Mod+,': e.preventDefault(); navigate(href.settings()); return
		case 'Mod+Shift+N': e.preventDefault(); openNewSession(); return
		case 'Mod+Shift+F': e.preventDefault(); document.dispatchEvent(new CustomEvent('fleet:focus-search')); return
		case 'Mod+Shift+E': e.preventDefault(); markNextRead(); return
		case 'Mod+Shift+O': e.preventDefault(); setUi((u) => ({ wbOpen: !u.wbOpen })); return
		case 'Mod+Shift+Y': e.preventDefault(); import('./youtube.js').then((y) => y.toggleYouTubeDock()).catch(() => {}); return
		case 'Mod+Shift+X': e.preventDefault(); import('./twitter.js').then((x) => x.toggleXDock()).catch(() => {}); return
		case 'Alt+]': e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('skip')).catch(() => {}); return
		case 'Alt+[': e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('prev')).catch(() => {}); return
		case 'Alt+P': e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('toggle')).catch(() => {}); return
		case 'Shift+Down':
			if (typing) return
			if ((st.ui.ytDock && st.ui.ytDock.open) || /^#\/youtube\b/.test(location.hash)) {
				e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('skip')).catch(() => {}); return
			}
			return
		case 'Shift+Up':
			if (typing) return
			if ((st.ui.ytDock && st.ui.ytDock.open) || /^#\/youtube\b/.test(location.hash)) {
				e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('prev')).catch(() => {}); return
			}
			return
		case 'Mod+B':
			if (typing) return
			e.preventDefault()
			// phones: the drawer; desktop: hide/show the fixed sidebar (remembered)
			if (window.matchMedia && matchMedia('(max-width: 899px)').matches) setUi((u) => ({ sidebarOpen: !u.sidebarOpen }))
			else setUi((u) => { const v = !u.sidebarHidden; try { localStorage.setItem('fleet.sidebarHidden', v ? '1' : '0') } catch {} return { sidebarHidden: v } })
			return
		case 'Shift+Esc': e.preventDefault(); markEverythingRead(); return
		case 'Esc':
			if (st.ui.sidebarOpen) { setUi({ sidebarOpen: false }); return }
			if (typing) { if (inComposer(e) && e.target.blur) e.target.blur(); markCurrentRead(); return }
			if (markCurrentRead()) toast('Marked read', 'ok', 1200)
			return
	}
	if (e.metaKey || e.ctrlKey || e.altKey || typing) return

	// ---- the original single-key shortcuts
	const now = Date.now()
	if (gPending && now - gPending < 1200) {
		gPending = 0
		const dest = { m: href.spotify(), y: href.youtube(), x: href.twitter(), u: href.usage(), r: href.repos(), p: href.prs(), b: href.clickup(), i: href.inbox(), o: href.overview(), h: href.overview(), g: href.grok(), s: href.settings(), c: href.cloud() }[e.key]
		if (dest) { e.preventDefault(); navigate(dest) }
		return
	}
	if (e.key === 'g') { gPending = now; return }
	if (e.key === '/') { e.preventDefault(); document.dispatchEvent(new CustomEvent('fleet:focus-search')); return }
	if (e.key === 'n') { e.preventDefault(); openNewSession(); return }
	if (e.key === 'c') { e.preventDefault(); document.dispatchEvent(new CustomEvent('fleet:focus-composer')); return }
	// Single-key YouTube skip/prev when not typing and YouTube dock or page is open
	if ((st.ui.ytDock && st.ui.ytDock.open) || /^#\/youtube\b/.test(location.hash)) {
		const sk = (() => { try { return localStorage.getItem('fleet.youtube.skipKey') || ']' } catch { return ']' } })()
		if (e.key === sk || (sk === ']' && (e.key === ']' || e.code === 'BracketRight'))) { e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('skip')).catch(() => {}); return }
		if (e.key === '[' || e.code === 'BracketLeft') { e.preventDefault(); import('./youtube.js').then((y) => y.dispatchYouTubeCommand('prev')).catch(() => {}); return }
	}
	// Discord: typing anywhere goes to the message box. Only on a session or chat page, and
	// only for printable characters, so arrows/space keep scrolling.
	if (e.key && e.key.length === 1 && e.key !== ' ' && /^#\/(m\/[^/]+\/s\/|grok\/)/.test(location.hash)) {
		const ta = document.querySelector('.composer textarea:not([disabled]), .grok-composer textarea:not([disabled])')
		if (ta) ta.focus() // the keystroke lands in it (focus happens before the default action)
	}
}

/** Remember sessions as they are opened (the quick switcher ranks recent ones first). */
export function trackRecent() {
	const on = () => { const k = currentSessionKey(); if (k) pushMru(k) }
	on()
	addEventListener('hashchange', on)
}

