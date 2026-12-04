// Ordering: machines (hub-persisted, shared across your devices) and workspaces
// (host-persisted via workspace/insertBefore, so DSH's own sidebar matches).
import { getState, patch } from './store.js'
import { api, rpc } from './api.js'

export async function saveMachineOrder(ids) {
	// optimistic
	patch('machines', (ms) => {
		const next = { ...ms }
		ids.forEach((id, i) => { if (next[id]) next[id] = { ...next[id], sort: i } })
		return next
	})
	await api('PUT', '/api/v1/machines/order', { ids })
}

/** Move workspace wid before beforeWid (null = to the end) on a machine. */
export async function moveWorkspace(machineId, wid, beforeWid) {
	patch('workspaces', (all) => {
		const w = all[machineId]
		if (!w || !Array.isArray(w.items)) return all
		const items = w.items.slice()
		const from = items.findIndex((x) => x.workspaceId === wid)
		if (from < 0) return all
		const [it] = items.splice(from, 1)
		const to = beforeWid ? items.findIndex((x) => x.workspaceId === beforeWid) : -1
		items.splice(to < 0 ? items.length : to, 0, it)
		return { ...all, [machineId]: { ...w, items } }
	})
	const request = beforeWid ? { workspaceId: wid, beforeWorkspaceId: beforeWid } : { workspaceId: wid }
	await rpc(machineId, 'workspace/insertBefore', { request }, { quiet: false })
}

/** Workspace order mode per machine: 'manual' (host order) or 'recent'. */
export function wsOrderMode(machineId) {
	try { return localStorage.getItem('fleet.wsOrder.' + machineId) || 'manual' } catch { return 'manual' }
}
export function setWsOrderMode(machineId, mode) {
	try { localStorage.setItem('fleet.wsOrder.' + machineId, mode) } catch {}
	patch('ui', (u) => ({ ...u, wsOrder: { ...(u.wsOrder || {}), [machineId]: mode } }))
}

/**
 * Minimal pointer-based drag reordering (mouse, touch and pen) for a vertical list.
 * Items carry data-drag-id; a handle element starts the drag. Calls onDrop(id, beforeId|null).
 */
export function startDrag(ev, { container, id, onDrop }) {
	if (ev.button != null && ev.button !== 0) return
	ev.preventDefault()
	ev.stopPropagation()
	const items = () => Array.from(container.querySelectorAll(':scope > [data-drag-id]'))
	const src = items().find((el) => el.dataset.dragId === id)
	if (!src) return
	const startY = ev.clientY
	let moved = false
	let before = undefined
	const marker = document.createElement('div')
	marker.className = 'drop-marker'
	const onMove = (e) => {
		if (!moved && Math.abs(e.clientY - startY) < 4) return
		moved = true
		src.classList.add('dragging')
		const list = items().filter((el) => el !== src)
		let target = null
		for (const el of list) { const r = el.getBoundingClientRect(); if (e.clientY < r.top + r.height / 2) { target = el; break } }
		before = target ? target.dataset.dragId : null
		if (target) container.insertBefore(marker, target)
		else container.appendChild(marker)
		e.preventDefault()
	}
	const onUp = () => {
		window.removeEventListener('pointermove', onMove)
		window.removeEventListener('pointerup', onUp)
		window.removeEventListener('pointercancel', onUp)
		marker.remove()
		src.classList.remove('dragging')
		if (!moved || before === undefined) return
		// dropping right after itself is a no-op
		const ids = items().map((el) => el.dataset.dragId)
		const idx = ids.indexOf(id)
		if (before === (ids[idx + 1] ?? null)) return
		if (before === id) return
		onDrop(id, before)
	}
	window.addEventListener('pointermove', onMove, { passive: false })
	window.addEventListener('pointerup', onUp)
	window.addEventListener('pointercancel', onUp)
}

/** Reorder helper for arrays of ids. */
export function reorderIds(ids, id, beforeId) {
	const out = ids.filter((x) => x !== id)
	const at = beforeId ? out.indexOf(beforeId) : -1
	out.splice(at < 0 ? out.length : at, 0, id)
	return out
}