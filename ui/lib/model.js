// Pure derived-data helpers over store state (no DOM).
import { skey, toMs } from './util.js'

/** Machines in your saved order (drag to reorder); unsorted ones follow by name. */
export function machineList(machines) {
	const big = Number.MAX_SAFE_INTEGER
	return Object.values(machines).sort((a, b) => ((a.sort ?? big) - (b.sort ?? big)) || String(a.label).localeCompare(String(b.label)))
}

/**
 * A subagent session: DSH stamps origin "subagent" on every delegated child (0.1.5+ and
 * 0.2), and its child also carries the "subagent" projection. A plain parentSessionId is
 * NOT enough: forks name their source session there too, and a fork is an ordinary,
 * interactive session.
 */
export const isChild = (s) => !!(s && (s.origin === 'subagent' || (s.subagent && typeof s.subagent === 'object')))
/** A fork: an ordinary session seeded from another session's completed-turn prefix. */
export const isFork = (s) => !!(s && s.parentSessionId && !isChild(s))

export function sessionsOf(sessions, machineId) {
	const out = []
	for (const s of Object.values(sessions)) if (s.machineId === machineId) out.push(s)
	return out
}

export function isArchived(s, ws) {
	if (s.archived) return true
	const a = ws && (ws.archived || ws.archivedSessionIds)
	return Array.isArray(a) && a.includes(s.sessionId)
}

/**
 * Group one machine's sessions by workspace. Sessions not listed in any workspace are
 * grouped by cwd. Subagent sessions are folded into their parent's childCount.
 */
/**
 * order: 'manual' keeps the host's workspace order (draggable, shared with DSH's own
 * sidebar) with loose folders after it; 'recent' sorts every group by last activity.
 */
export function groupSessions(machineId, sessions, ws, showArchived, order = 'manual') {
	const mine = sessionsOf(sessions, machineId)
	const children = new Map()
	for (const s of mine) if (isChild(s) && s.parentSessionId) children.set(s.parentSessionId, (children.get(s.parentSessionId) || 0) + 1)
	const visible = mine.filter((s) => !isChild(s) && (showArchived || !isArchived(s, ws)))
	const byId = new Map(visible.map((s) => [s.sessionId, s]))
	const used = new Set()
	const groups = []
	for (const w of (ws && Array.isArray(ws.items) ? ws.items : [])) {
		const list = []
		for (const id of w.sessionIds || []) { const s = byId.get(id); if (s && !used.has(id)) { list.push(s); used.add(id) } }
		groups.push({ id: 'w:' + w.workspaceId, title: w.title || w.path, path: w.path, sessions: list })
	}
	const loose = new Map()
	for (const s of visible) {
		if (used.has(s.sessionId)) continue
		const g = groups.find((x) => x.path && s.cwd && x.path === s.cwd)
		if (g) { g.sessions.push(s); continue }
		const k = s.cwd || '(no folder)'
		if (!loose.has(k)) loose.set(k, { id: 'p:' + k, title: k.split(/[\\/]/).filter(Boolean).pop() || k, path: s.cwd, sessions: [] })
		loose.get(k).sessions.push(s)
	}
	const all = [...groups, ...loose.values()]
	for (const g of all) {
		g.sessions.sort((a, b) => (b.running - a.running) || ((b.updatedAt || 0) - (a.updatedAt || 0)))
		g.sessions = g.sessions.map((s) => (children.get(s.sessionId) ? { ...s, childCount: children.get(s.sessionId) } : s))
		g.updatedAt = Math.max(0, ...g.sessions.map((s) => s.updatedAt || 0))
		g.running = g.sessions.some((s) => s.running)
		g.pending = g.sessions.reduce((n, s) => n + (s.pending || 0), 0)
	}
	const nonEmpty = all.filter((g) => g.sessions.length)
	if (order === 'recent') return nonEmpty.sort((a, b) => b.updatedAt - a.updatedAt)
	// manual: host workspaces in host order (already), then loose folders by recency
	const hosted = nonEmpty.filter((g) => g.id.startsWith('w:'))
	const loose2 = nonEmpty.filter((g) => !g.id.startsWith('w:')).sort((a, b) => b.updatedAt - a.updatedAt)
	for (const g of hosted) g.workspaceId = g.id.slice(2)
	return [...hosted, ...loose2]
}

export function pendingBySession(interactions) {
	const m = new Map()
	for (const i of Object.values(interactions)) { const k = skey(i.machineId, i.sessionId); m.set(k, (m.get(k) || 0) + 1) }
	return m
}

export function interactionList(interactions, filter) {
	return Object.values(interactions).filter((i) => !filter || filter(i)).sort((a, b) => (toMs(a.receivedAt) || 0) - (toMs(b.receivedAt) || 0))
}

export const cursorInstalled = (st) => !!(st && st.installed)