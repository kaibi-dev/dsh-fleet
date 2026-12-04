// Synced per-login UI preferences (sidechat links, pinned sessions, saved prompt templates)
// stored in hub kv ('prefs:<login>') and broadcast across devices, plus local Prompt Stash.
import { api } from './api.js'
import { getState, setState } from './store.js'
import { skey } from './util.js'

export const DEFAULT_TEMPLATES = [
	{
		id: 'tpl-pr-review',
		name: 'Deep PR Review',
		text: 'Review this pull request thoroughly for correctness, edge cases, regressions, and alignment with main. Inspect the changed files and surrounding code, then summarize concrete findings with file/line references.',
	},
	{
		id: 'tpl-merge-ready',
		name: 'Merge-Readiness Audit',
		text: 'Run a final merge-readiness audit on this branch: verify tests/typecheck/build, check for leftover debug code, migrations, security or breaking API issues, and summarize any blockers.',
	},
	{
		id: 'tpl-ci-fix',
		name: 'Investigate CI Failure',
		text: 'Investigate the failing CI checks on this branch, reproduce locally if possible, identify the root cause, and propose or apply a minimal fix.',
	},
	{
		id: 'tpl-explain-plan',
		name: 'Explain & Plan',
		text: 'Before making any edits, inspect the relevant files, explain how the current system works, and propose a crisp step-by-step plan.',
	},
]

const LS_KEY = 'fleet.prefs.v1'
const STASH_KEY = 'fleet.stash.v1'

export function normalizePrefs(raw) {
	const p = raw && typeof raw === 'object' ? raw : {}
	const sidechats = {}
	if (p.sidechats && typeof p.sidechats === 'object') {
		for (const [k, list] of Object.entries(p.sidechats)) {
			if (!Array.isArray(list)) continue
			const clean = list.filter((x) => x && typeof x.sessionId === 'string').map((x) => ({
				sessionId: x.sessionId,
				title: typeof x.title === 'string' ? x.title : 'Side chat',
				createdAt: Number(x.createdAt) || 0,
				mode: x.mode === 'fork' ? 'fork' : 'new',
			}))
			if (clean.length) sidechats[k] = clean
		}
	}
	const pinned = Array.isArray(p.pinned) ? [...new Set(p.pinned.filter((x) => typeof x === 'string'))] : []
	const templates = Array.isArray(p.templates) && p.templates.length > 0
		? p.templates.filter((t) => t && typeof t.name === 'string' && typeof t.text === 'string').map((t) => ({ id: String(t.id || 'tpl-' + Math.random().toString(36).slice(2, 8)), name: t.name, text: t.text }))
		: DEFAULT_TEMPLATES
	return { sidechats, pinned, templates }
}

export function readLocalPrefs() {
	try { return normalizePrefs(JSON.parse(localStorage.getItem(LS_KEY) || '{}')) } catch { return normalizePrefs({}) }
}

function writeLocalPrefs(p) {
	try { localStorage.setItem(LS_KEY, JSON.stringify(p)) } catch {}
}

export function mergeHubPrefs(raw) {
	const norm = normalizePrefs(raw)
	writeLocalPrefs(norm)
	setState((s) => ({ ...s, prefs: norm }))
	return norm
}

async function savePrefs(next) {
	const norm = normalizePrefs(next)
	writeLocalPrefs(norm)
	setState((s) => ({ ...s, prefs: norm }))
	try { await api('PUT', '/api/v1/prefs', norm, { quiet: true }) } catch {}
	return norm
}

export function updatePrefs(fn) {
	const cur = normalizePrefs(getState().prefs)
	return savePrefs(fn(cur))
}

export function sidechatsFor(prefs, machineId, sessionId) {
	const k = skey(machineId, sessionId)
	return (prefs && prefs.sidechats && prefs.sidechats[k]) || []
}

export function sidechatSet(prefs) {
	const set = new Set()
	if (!prefs || !prefs.sidechats) return set
	for (const [parentKey, list] of Object.entries(prefs.sidechats)) {
		const m = parentKey.split('|')[0]
		for (const x of list || []) set.add(skey(m, x.sessionId))
	}
	return set
}

export function parentOfSidechat(prefs, machineId, sessionId) {
	if (!prefs || !prefs.sidechats) return null
	for (const [parentKey, list] of Object.entries(prefs.sidechats)) {
		const [m, sid] = parentKey.split('|')
		if (m !== machineId) continue
		if ((list || []).some((x) => x.sessionId === sessionId)) return { machineId: m, sessionId: sid }
	}
	return null
}

export function linkSidechat(machineId, parentSessionId, entry) {
	const k = skey(machineId, parentSessionId)
	return updatePrefs((p) => {
		const cur = (p.sidechats[k] || []).filter((x) => x.sessionId !== entry.sessionId)
		return { ...p, sidechats: { ...p.sidechats, [k]: [{ sessionId: entry.sessionId, title: entry.title || 'Side chat', createdAt: entry.createdAt || Date.now(), mode: entry.mode || 'new' }, ...cur] } }
	})
}

export function unlinkSidechat(machineId, parentSessionId, sideSessionId) {
	const k = skey(machineId, parentSessionId)
	return updatePrefs((p) => {
		const next = (p.sidechats[k] || []).filter((x) => x.sessionId !== sideSessionId)
		const sc = { ...p.sidechats }
		if (next.length) sc[k] = next
		else delete sc[k]
		return { ...p, sidechats: sc }
	})
}

export function renameSidechatEntry(machineId, parentSessionId, sideSessionId, title) {
	const k = skey(machineId, parentSessionId)
	return updatePrefs((p) => {
		const list = p.sidechats[k]
		if (!list) return p
		return { ...p, sidechats: { ...p.sidechats, [k]: list.map((x) => (x.sessionId === sideSessionId ? { ...x, title } : x)) } }
	})
}

export function isPinned(prefs, machineId, sessionId) {
	const k = skey(machineId, sessionId)
	return !!(prefs && Array.isArray(prefs.pinned) && prefs.pinned.includes(k))
}

export function togglePin(machineId, sessionId) {
	const k = skey(machineId, sessionId)
	return updatePrefs((p) => {
		const has = p.pinned.includes(k)
		return { ...p, pinned: has ? p.pinned.filter((x) => x !== k) : [k, ...p.pinned] }
	})
}

export function addTemplate(name, text) {
	const id = 'tpl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6)
	return updatePrefs((p) => ({ ...p, templates: [...p.templates, { id, name: name.trim(), text }] }))
}

export function deleteTemplate(id) {
	return updatePrefs((p) => ({ ...p, templates: p.templates.filter((t) => t.id !== id) }))
}

function readAllStash() {
	try { const v = JSON.parse(localStorage.getItem(STASH_KEY) || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} }
}
function writeAllStash(map) {
	try { localStorage.setItem(STASH_KEY, JSON.stringify(map)) } catch {}
}
export function listStash(key) {
	const all = readAllStash()
	return Array.isArray(all[key]) ? all[key] : []
}
export function pushStash(key, { text, chips = [] }) {
	const all = readAllStash()
	const item = { id: 'st-' + Date.now().toString(36), text: String(text || ''), chips: Array.isArray(chips) ? chips : [], at: Date.now() }
	const next = [item, ...(Array.isArray(all[key]) ? all[key] : [])].slice(0, 20)
	all[key] = next
	writeAllStash(all)
	return next
}
export function removeStash(key, id) {
	const all = readAllStash()
	const next = (Array.isArray(all[key]) ? all[key] : []).filter((x) => x.id !== id)
	if (next.length) all[key] = next
	else delete all[key]
	writeAllStash(all)
	return next
}
