// "Ready" = the agent finished a turn after you last looked at the session.
//
// Read state is per user and shared by every device: the hub stores the last time your
// login viewed each session (POST /api/v1/seen) and pushes changes to your other open
// devices ({t:"seen"}), so reading on the laptop clears the green dot on the phone.
// finishedAt comes from the hub too (it watches every host's running -> idle edges).
// localStorage is only a cache for instant paint and an offline outbox.
import { getState, patch } from './store.js'
import { skey, toMs } from './util.js'
import { isChild } from './model.js'
import { sidechatSet } from './prefs.js'

/** Subagent sessions report to their parent agent, not to you: never "ready to read". */
const isSubagent = isChild // forks (parentSessionId only) are ordinary sessions

const KEY = 'fleet.seen.v1'
const OUTBOX = 'fleet.seen.outbox.v1'
const MIGRATED = 'fleet.seen.migrated.v1'
const MAX = 4000

const readJson = (k) => { try { const v = JSON.parse(localStorage.getItem(k) || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } }
const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch {} }

let cacheT = null
function cache(map) {
	clearTimeout(cacheT)
	cacheT = setTimeout(() => {
		let entries = Object.entries(map)
		if (entries.length > MAX) entries = entries.sort((a, b) => b[1] - a[1]).slice(0, MAX)
		writeJson(KEY, Object.fromEntries(entries))
	}, 250)
}

// ---------------- outbox: reads not yet confirmed by the hub ----------------
let outbox = readJson(OUTBOX) // "m|s" -> ms
let flushT = null
let flushing = false
function queue(k, at) {
	if ((outbox[k] || 0) >= at) return
	outbox[k] = at
	writeJson(OUTBOX, outbox)
	clearTimeout(flushT)
	flushT = setTimeout(flush, 600)
}

/** Send pending reads to the hub. Safe to call any time; whatever fails is retried later. */
export async function flush() {
	if (flushing) return
	const keys = Object.keys(outbox)
	if (!keys.length) return
	flushing = true
	const batch = keys.slice(0, 2000)
	const sent = {}
	for (const k of batch) sent[k] = outbox[k]
	const items = batch.map((k) => { const i = k.indexOf('|'); return { machineId: k.slice(0, i), sessionId: k.slice(i + 1), at: sent[k] } })
	try {
		const res = await fetch('/api/v1/seen', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'X-Fleet-Request': '1', Accept: 'application/json' }, body: JSON.stringify({ items, epoch: localEpoch() }) })
		if (res.ok) {
			const j = await res.json().catch(() => null)
			for (const k of batch) if (outbox[k] === sent[k]) delete outbox[k] // newer reads stay queued
			writeJson(OUTBOX, outbox)
			if (j && j.seenEpoch) setEpoch(j.seenEpoch)
			if (Object.keys(outbox).length) setTimeout(flush, 200)
		} else if (res.status === 404) {
			outbox = {} // an older hub without shared read state: stay browser-local
			writeJson(OUTBOX, outbox)
		}
	} catch {} finally { flushing = false }
}

// ---------------- epoch: finished before this = not "new" ----------------
// Shared across devices: the hub keeps the earliest epoch any of your devices reported,
// so a phone opened for the first time does not light up the whole history.
const localEpoch = () => { try { const v = localStorage.getItem('fleet.firstRun'); if (v) return +v; const n = Date.now(); localStorage.setItem('fleet.firstRun', String(n)); return n } catch { return Date.now() } }
let epoch = localEpoch()
// Adopt the shared epoch only when it is earlier than this device's: never move it later.
function setEpoch(e) { if (e && e < epoch) { epoch = e; try { localStorage.setItem('fleet.firstRun', String(e)) } catch {} patch('seen', (m) => ({ ...m })) } }

/** Seed from the local cache at boot (instant paint until the hub snapshot arrives). */
export function initSeen() {
	patch('seen', () => readJson(KEY))
	addEventListener('online', flush)
	addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
	setTimeout(flush, 1500)
}

/** Merge the hub's read state for this login (snapshot or a live {t:'seen'} delta). */
export function mergeSeen(items, hubEpoch) {
	if (hubEpoch) setEpoch(hubEpoch)
	if (!items || typeof items !== 'object') return
	patch('seen', (m) => {
		let next = m
		for (const [k, at] of Object.entries(items)) {
			if (typeof at === 'number' && (m[k] || 0) < at) { if (next === m) next = { ...m }; next[k] = at }
		}
		if (next !== m) cache(next)
		return next
	})
	migrateOnce(items)
}

/** First load against a hub with shared read state: upload this browser's history once. */
function migrateOnce(hubItems) {
	try { if (localStorage.getItem(MIGRATED)) return; localStorage.setItem(MIGRATED, String(Date.now())) } catch { return }
	const local = readJson(KEY)
	let n = 0
	for (const [k, at] of Object.entries(local)) if (typeof at === 'number' && (hubItems[k] || 0) < at) { outbox[k] = Math.max(outbox[k] || 0, at); n++ }
	if (n) { writeJson(OUTBOX, outbox); flush() }
}

/** Record that the user has seen a session now (call while it is open and visible). */
export function markSeen(machineId, sessionId, at = Date.now()) {
	const k = skey(machineId, sessionId)
	patch('seen', (m) => {
		if ((m[k] || 0) >= at) return m
		const next = { ...m, [k]: at }
		cache(next)
		return next
	})
	queue(k, at)
}

/** Mark many sessions seen at once (e.g. "Mark all read"). */
export function markAllSeen(list) {
	const at = Date.now()
	patch('seen', (m) => {
		const next = { ...m }
		for (const s of list) next[skey(s.machineId, s.sessionId)] = at
		cache(next)
		return next
	})
	for (const s of list) queue(skey(s.machineId, s.sessionId), at)
}

/**
 * True when a session finished after it was last seen. Subagents never are: their parent
 * consumes the result, and the parent itself turns ready when its turn ends. A session never opened on any
 * of your devices counts as unseen only if it finished in the last 24 h and after you
 * started using the fleet, so a first visit does not light up the whole history.
 */
export function isReady(s, seenMap) {
	if (!s || s.running || s.pending > 0 || isSubagent(s)) return false
	if (sidechatSet(getState().prefs).has(skey(s.machineId, s.sessionId))) return false
	const fin = toMs(s.finishedAt)
	if (!fin) return false
	const seen = (seenMap || getState().seen || {})[skey(s.machineId, s.sessionId)]
	if (seen) return fin > seen
	return Date.now() - fin < 24 * 3600 * 1000 && fin > epoch
}

/** One status for a session row: 'pending' | 'running' | 'ready' | 'idle'. */
export function sessionStatus(s, seenMap) {
	if (!s) return 'idle'
	if (s.pending > 0) return 'pending'
	if (s.running) return 'running'
	if (isReady(s, seenMap)) return 'ready'
	return 'idle'
}
