// Discord-style navigation over the fleet (see nav.test.mjs). Pure: takes store state.
//
//   sidebarOrder(state)       sessions in the order the sidebar shows them (machine order,
//                             then workspace groups, running first then recent)
//   step(list, cur, dir)      previous/next entry, wrapping
//   unreadList(state)         sessions that are ready to read or waiting on you, same order
//   switcherItems(state, q)   Ctrl/Cmd+K results: sessions, machines, pages, Grok bots
import { machineList, groupSessions, isChild } from './model.js'
import { sessionStatus } from './seen.js'
import { sessionTitle, skey, toMs } from './util.js'
import { href } from './router.js'

/** Every session the sidebar shows, top to bottom. Collapsed groups and machines still count. */
export function sidebarOrder(st) {
	const out = []
	for (const m of machineList(st.machines || {})) {
		const order = (st.ui && st.ui.wsOrder && st.ui.wsOrder[m.id]) || 'manual'
		const groups = groupSessions(m.id, st.sessions || {}, (st.workspaces || {})[m.id], !!(st.ui && st.ui.showArchived), order)
		for (const g of groups) for (const s of g.sessions) out.push(s)
	}
	return out
}

export const keyOf = (s) => skey(s.machineId, s.sessionId)

/** The entry dir (+1/-1) steps away from cur; from nowhere, the first (or last) one. */
export function step(list, curKey, dir) {
	if (!list.length) return null
	const i = curKey ? list.findIndex((s) => keyOf(s) === curKey) : -1
	if (i < 0) return dir > 0 ? list[0] : list[list.length - 1]
	return list[(i + dir + list.length) % list.length]
}

/** Sessions needing you: waiting on you ("pending") or finished and unread ("ready"). */
export function attention(st, s) {
	const pend = Object.values(st.interactions || {}).some((i) => i.machineId === s.machineId && i.sessionId === s.sessionId)
	const status = sessionStatus(pend ? { ...s, pending: Math.max(1, s.pending || 0) } : s, st.seen || {})
	return status === 'pending' ? 'pending' : status === 'ready' ? 'ready' : null
}

export function unreadList(st, { pendingOnly = false } = {}) {
	return sidebarOrder(st).filter((s) => { const a = attention(st, s); return pendingOnly ? a === 'pending' : !!a })
}

/** Recently opened sessions, most recent first (fed by the router; kept per browser). */
const MRU_KEY = 'fleet.mru.v1'
export function readMru() { try { const v = JSON.parse(localStorage.getItem(MRU_KEY) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] } }
export function pushMru(k) {
	if (!k) return
	const next = [k, ...readMru().filter((x) => x !== k)].slice(0, 30)
	try { localStorage.setItem(MRU_KEY, JSON.stringify(next)) } catch {}
	return next
}

const PAGES = [
	['Overview', 'activity', () => href.overview(), 'home dashboard'],
	['Inbox', 'inbox', () => href.inbox(), 'approvals questions pending'],
	['Usage', 'coins', () => href.usage(), 'tokens cost spend'],
	['Repositories', 'git', () => href.repos(), 'github pull requests branches'],
	['Pull requests', 'fork', () => href.prs(), 'github open prs review worktree'],
	['ClickUp board', 'kanban', () => href.clickup(), 'clickup tasks board kanban sprint'],
	['Cursor cloud agents', 'cloud', () => href.cloud(), 'cursor'],
	['Grok Bot', 'bot', () => href.grok(), 'grok chats'],
	['Spotify', 'music', () => href.spotify(), 'music player now playing'],
	['YouTube', 'youtube', () => href.youtube(), 'youtube videos watch player'],
	['YouTube Shorts', 'film', () => href.youtubeShorts(), 'youtube shorts reels auto scroll'],
	['X (Twitter)', 'xLogo', () => href.twitter(), 'twitter x timeline feed posts'],
	['Settings', 'sliders', () => href.settings(), 'preferences config'],
]

/**
 * Fuzzy-ish score: every query word must appear in the haystack; earlier, word-start and
 * title hits rank higher. Returns -1 for no match.
 */
export function score(q, title, extra = '') {
	const words = q.toLowerCase().split(/\s+/).filter(Boolean)
	if (!words.length) return 0
	const t = String(title || '').toLowerCase()
	const hay = t + ' ' + String(extra || '').toLowerCase()
	let total = 0
	for (const w of words) {
		const i = hay.indexOf(w)
		if (i < 0) return -1
		const inTitle = i < t.length
		const wordStart = i === 0 || /[\s/._:-]/.test(hay[i - 1])
		total += (inTitle ? 10 : 2) + (wordStart ? 6 : 0) + (t.startsWith(w) ? 8 : 0) - Math.min(i, 40) / 10
	}
	return total
}

/**
 * Quick-switcher items. Prefixes like Discord: "@" machines, "#" sessions, ">" pages, "*" Grok bots.
 * Without a query: unread first, then recently opened, then the rest of the sidebar.
 */
export function switcherItems(st, query, mru = readMru()) {
	let q = String(query || '').trim()
	let only = null
	const pre = { '@': 'machine', '#': 'session', '>': 'page', '*': 'bot' }[q[0]]
	if (pre) { only = pre; q = q.slice(1).trim() }
	const machines = st.machines || {}
	const items = []
	if (!only || only === 'session') {
		const mruRank = new Map(mru.map((k, i) => [k, i]))
		const all = Object.values(st.sessions || {}).filter((s) => !isChild(s) && (!s.archived || q))
		for (const s of all) {
			const m = machines[s.machineId]
			const title = sessionTitle(s)
			const sc = score(q, title, [(m && m.label) || '', s.cwd || ''].join(' '))
			if (sc < 0) continue
			const att = attention(st, s)
			const r = mruRank.has(keyOf(s)) ? mruRank.get(keyOf(s)) : null
			const recency = toMs(s.updatedAt) || 0
			const boost = q ? sc + 4 + (att ? 2 : 0) : (att === 'pending' ? 3000 : att === 'ready' ? 2000 : 0) + (r != null ? 1000 - r : 0) + recency / 1e13
			items.push({ kind: 'session', key: 's:' + keyOf(s), title, sub: (m ? m.label : s.machineId) + (s.cwd ? ' · ' + s.cwd : ''), machine: m || { id: s.machineId }, attention: att, running: !!s.running, archived: !!s.archived, href: href.session(s.machineId, s.sessionId), rank: boost, at: recency })
		}
	}
	if (!only || only === 'machine') for (const m of machineList(machines)) {
		const sc = score(q, m.label, 'machine ' + ((m.info && m.info.hostname) || ''))
		if (sc < 0 || (!q && !only)) continue
		items.push({ kind: 'machine', key: 'm:' + m.id, title: m.label, sub: m.online ? 'machine · online' : 'machine · offline', machine: m, href: href.machine(m.id), rank: sc + 1 })
	}
	if (!only || only === 'page') for (const [title, icon, h, kw] of PAGES) {
		const sc = score(q, title, kw)
		if (sc < 0 || (!q && !only)) continue
		items.push({ kind: 'page', key: 'p:' + title, title, sub: 'page', icon, href: h(), rank: sc + 0.5 })
	}
	if (!only || only === 'bot') for (const a of ((st.grokChat && st.grokChat.doc && st.grokChat.doc.agents) || [])) {
		const name = a.name || a.agentId
		const sc = score(q, name, 'grok bot')
		if (sc < 0 || (!q && !only)) continue
		items.push({ kind: 'bot', key: 'b:' + a.agentId, title: name, sub: 'Grok Bot', icon: 'bot', href: href.grokChat(a.agentId), rank: sc })
	}
	items.sort((a, b) => b.rank - a.rank || (b.at || 0) - (a.at || 0))
	return items.slice(0, 60)
}

/** "Ctrl+K" or "⌘K" style labels for the help sheet and hints. */
export function keyLabel(combo, mac) {
	return combo.split('+').map((k) => {
		if (k === 'Mod') return mac ? '⌘' : 'Ctrl'
		if (k === 'Alt') return mac ? '⌥' : 'Alt'
		if (k === 'Shift') return mac ? '⇧' : 'Shift'
		return { Up: '↑', Down: '↓', Left: '←', Right: '→' }[k] || k
	})
}

