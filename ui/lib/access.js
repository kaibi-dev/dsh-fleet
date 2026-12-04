// Session access (DSH permission presets: sandbox mode + approval policy).
// Reads the session's "permissions" projection; writes go through the hub, which
// runs the host's own /permission command, so the host UI and the log agree.
import { post } from './api.js'
import { patch, toast } from './store.js'
import { enc, skey } from './util.js'

/** Presets every DSH 0.1.5+ host ships; a host projection with options overrides this list. */
export const DEFAULT_PRESETS = [
	{ value: 'read-only', name: 'Read only', description: 'Reads anywhere; no file changes or network side effects without approval.' },
	{ value: 'workspace-write', name: 'Workspace', description: 'Writes inside the workspace and temp dirs; anything wider asks first.' },
	{ value: 'danger-full-access', name: 'Full access', description: 'Full file access, no approval prompts. Only for tasks you trust.' },
]
const LABELS = { 'read-only': 'Read only', 'workspace-write': 'Workspace', 'danger-full-access': 'Full access', custom: 'Custom' }
export const accessLabel = (v) => LABELS[v] || v || 'Default'
export const accessTone = (v) => (v === 'danger-full-access' ? 'err' : v === 'read-only' ? 'info' : v === 'custom' ? 'warn' : 'muted')
export const accessIcon = (v) => (v === 'danger-full-access' ? 'zap' : v === 'read-only' ? 'eye' : 'shield')
export const isFull = (v) => v === 'danger-full-access'

/** Current preset value for a session row (null when the host does not report it). */
export const accessOf = (s) => (s && s.permissions && s.permissions.currentValue) || null

/** Options to offer: the host's list when its projection carries one, else the defaults. */
export function accessOptions(sessionLike, machineSessions) {
	const own = sessionLike && sessionLike.permissions && Array.isArray(sessionLike.permissions.options) ? sessionLike.permissions.options : null
	let opts = own
	if (!opts && machineSessions) for (const s of machineSessions) if (s.permissions && Array.isArray(s.permissions.options)) { opts = s.permissions.options; break }
	opts = (opts || DEFAULT_PRESETS).filter((o) => o.value !== 'custom')
	return opts.map((o) => ({ ...o, name: LABELS[o.value] || o.name || o.value, description: o.description || (DEFAULT_PRESETS.find((d) => d.value === o.value) || {}).description }))
}

function optimistic(machineId, sessionId, preset) {
	patch('sessions', (ss) => {
		const k = skey(machineId, sessionId)
		const cur = ss[k]
		if (!cur) return ss
		return { ...ss, [k]: { ...cur, permissions: { ...(cur.permissions || {}), currentValue: preset } } }
	})
}

export async function setAccess(machineId, sessionId, preset) {
	await post('/api/v1/machines/' + enc(machineId) + '/sessions/' + enc(sessionId) + '/permission', { preset })
	optimistic(machineId, sessionId, preset)
}

/** Apply one preset to many sessions on a machine. Returns {changed, failed}. */
export async function setAccessMany(machineId, sessionIds, preset) {
	const r = await post('/api/v1/machines/' + enc(machineId) + '/permission', { preset, sessionIds })
	let failed = 0
	for (const x of (r && r.results) || []) { if (x.ok) optimistic(machineId, x.sessionId, preset); else failed++ }
	if (failed) toast(failed + ' session' + (failed > 1 ? 's' : '') + ' could not be changed', 'warn')
	return { changed: (r && r.changed) || 0, failed }
}
