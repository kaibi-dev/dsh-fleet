// Browser notifications + document.title badge for pending interactions.
import { getState, subscribe } from './store.js'
import { sessionTitle, skey, lastResponse, truncate, oneLine } from './util.js'
import { isReady } from './seen.js'
import { isChild } from './model.js'
import { sidechatSet } from './prefs.js'

export const notifySupported = () => typeof Notification !== 'undefined'
export const notifyPermission = () => (notifySupported() ? Notification.permission : 'unsupported')
export async function requestNotify() {
	if (!notifySupported()) return 'unsupported'
	try { return await Notification.requestPermission() } catch { return Notification.permission }
}

export function notifyInteraction(i) {
	if (notifyPermission() !== 'granted') return
	const s = getState()
	const m = s.machines[i.machineId]
	const sess = s.sessions[skey(i.machineId, i.sessionId)]
	const title = (i.kind === 'question' ? 'Question' : 'Approval needed') + ' · ' + ((m && m.label) || i.machineId)
	let body = sessionTitle(sess)
	if (i.kind === 'approval') body += '\n' + ((i.request && i.request.toolName) || 'tool') + (i.request && i.request.reason ? ': ' + i.request.reason : '')
	else if (i.request && Array.isArray(i.request.questions) && i.request.questions[0]) body += '\n' + i.request.questions[0].question
	try {
		const n = new Notification(title, { body, tag: 'fleet-' + i.machineId + '-' + i.eventId })
		n.onclick = () => { window.focus(); location.hash = '#/m/' + encodeURIComponent(i.machineId) + '/s/' + encodeURIComponent(i.sessionId); n.close() }
	} catch {}
}

/** Keep document.title in sync: "(2) ✓3 DSH Fleet" = 2 waiting for you, 3 finished unread. */
export function startTitleSync(base = 'DSH Fleet') {
	let last = null
	const apply = (s) => {
		const n = Object.keys(s.interactions).length
		let r = 0
		const sideSet = sidechatSet(s.prefs)
		for (const x of Object.values(s.sessions)) if (!x.archived && !isChild(x) && !sideSet.has(skey(x.machineId, x.sessionId)) && isReady(x, s.seen)) r++
		const t = (n ? '(' + n + ') ' : '') + (r ? '✓' + r + ' ' : '') + base
		if (t !== last) { last = t; document.title = t }
	}
	apply(getState())
	return subscribe(apply)
}

/**
 * Desktop notification when a session finishes (running -> idle) and you are not
 * already looking at it. Fired from live session deltas.
 */
export function notifyFinished(prev, next) {
	if (!prev || !prev.running || next.running) return
	if (notifyPermission() !== 'granted') return
	if (isChild(next)) return
	const s = getState()
	if (sidechatSet(s.prefs).has(skey(next.machineId, next.sessionId))) return
	const here = location.hash.includes('/m/' + encodeURIComponent(next.machineId) + '/s/' + encodeURIComponent(next.sessionId))
	if (here && document.visibilityState === 'visible') return
	const m = s.machines[next.machineId]
	const resp = lastResponse(next)
	try {
		const n = new Notification('Finished · ' + ((m && m.label) || next.machineId), { body: sessionTitle(next) + (resp ? '\n' + truncate(oneLine(resp), 160) : ''), tag: 'fleet-done-' + next.machineId + '-' + next.sessionId })
		n.onclick = () => { window.focus(); location.hash = '#/m/' + encodeURIComponent(next.machineId) + '/s/' + encodeURIComponent(next.sessionId); n.close() }
	} catch {}
}