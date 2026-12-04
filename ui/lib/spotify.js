// Spotify Connect remote: pure helpers (see spotify.test.mjs) plus actions and the
// "someone is watching" heartbeat that lets the hub poll the player at all.
//
// The hub mirrors GET /me/player into s.spotify.player (compact JSON) and pushes changes
// as {t:"spotify"}. It polls only while a browser heartbeats POST /watch, so the
// now-playing bar and the Spotify page call useSpotifyWatch(); hidden tabs stop beating.
import { get, post, api, del } from './api.js'
import { getState, patch, toast } from './store.js'

const S = '/api/v1/spotify'

/** Live progress: the hub's reading advanced by wall time while playing, clamped to the item. */
export function progressAt(player, now = Date.now()) {
	if (!player || !player.item) return 0
	const base = Number(player.progressMs || 0)
	const dur = Number(player.item.durationMs || 0)
	const at = Number(player.at || 0)
	const p = player.isPlaying && at ? base + Math.max(0, now - at) : base
	return dur ? Math.min(Math.max(0, p), dur) : Math.max(0, p)
}

export function fmtMs(ms) {
	const t = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
	const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60
	const ss = String(s).padStart(2, '0')
	return h ? h + ':' + String(m).padStart(2, '0') + ':' + ss : m + ':' + ss
}

const DEVICE_ICONS = { computer: 'laptop', smartphone: 'phone', tablet: 'phone', speaker: 'speaker', tv: 'monitor', castvideo: 'monitor', castaudio: 'speaker', avr: 'speaker', stb: 'monitor', audiodongle: 'speaker', gameconsole: 'monitor', automobile: 'car' }
export const deviceIcon = (type) => DEVICE_ICONS[String(type || '').toLowerCase()] || 'speaker'

export const artistLine = (item) => (item && Array.isArray(item.artists) ? item.artists.join(', ') : '')

/** Repeat cycles off -> context -> track -> off, like the Spotify apps. */
export const nextRepeat = (r) => (r === 'off' ? 'context' : r === 'context' ? 'track' : 'off')

/** Whether a control is available (Spotify's actions.disallows). */
export function allowed(player, what) {
	const d = (player && player.disallows) || {}
	switch (what) {
		case 'toggle': return player && player.isPlaying ? !d.pausing : !d.resuming
		case 'next': return !d.skipping_next
		case 'previous': return !d.skipping_prev
		case 'seek': return !d.seeking
		case 'shuffle': return !d.toggling_shuffle
		case 'repeat': return !(d.toggling_repeat_context && d.toggling_repeat_track)
		default: return true
	}
}

/** The device list with the active one first, restricted ones last. */
export function sortDevices(devices) {
	const list = Array.isArray(devices) ? devices.slice() : []
	return list.sort((a, b) => (b.isActive - a.isActive) || (a.isRestricted - b.isRestricted) || String(a.name || '').localeCompare(String(b.name || '')))
}

/** Apply a command's expected effect locally so the controls respond before the next poll. */
export function optimistic(player, cmd, now = Date.now()) {
	if (!player) return player
	const p = { ...player, progressMs: progressAt(player, now), at: now }
	switch (cmd.action) {
		case 'play': return { ...p, isPlaying: true }
		case 'pause': return { ...p, isPlaying: false }
		case 'seek': return { ...p, progressMs: Math.max(0, cmd.positionMs) }
		case 'shuffle': return { ...p, shuffle: !!cmd.state }
		case 'repeat': return { ...p, repeat: cmd.state }
		case 'volume': return p.device ? { ...p, device: { ...p.device, volume: cmd.percent } } : p
		default: return player
	}
}

// ---------------------------------------------------------------- actions

export const spotifyDoc = () => get(S, { quiet: true })
export async function saveClientId(clientId) {
	const d = await api('PUT', S + '/config', { clientId })
	patch('spotify', () => d)
	return d
}
/** Start sign-in: the hub returns Spotify's authorize URL; the browser goes there and comes back to #/spotify. */
export async function connectSpotify() {
	const r = await post(S + '/connect', {})
	if (r && r.url) location.href = r.url
}
export async function disconnectSpotify() {
	const d = await del(S + '/account')
	patch('spotify', () => d)
}
export const loadDevices = () => get(S + '/devices', { quiet: true }).then((d) => { patch('spotify', () => d); return d })
export const loadQueue = () => get(S + '/queue', { quiet: true })
export const searchSpotify = (q, signal) => get(S + '/search?q=' + encodeURIComponent(q), { quiet: true, signal })

/** POST /player {action,...}; optimistic local update, toasts Spotify's reason on failure. */
export async function control(cmd) {
	const before = getState().spotify
	if (before && before.player) patch('spotify', (sp) => ({ ...sp, player: optimistic(sp.player, cmd) }))
	try {
		await post(S + '/player', cmd, { quiet: true })
	} catch (e) {
		if (before) patch('spotify', (sp) => ({ ...sp, player: before.player }))
		toast((e && e.message) || 'Spotify command failed', 'error')
		throw e
	}
}

// ---------------------------------------------------------------- watch heartbeat

const watchers = new Map() // id -> { page }
let beatTimer = null
let wid = 0
function beat() {
	if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
	if (!watchers.size) return
	const page = [...watchers.values()].some((w) => w.page)
	post(S + '/watch', { page }, { quiet: true }).catch(() => {})
}
/** Register a watcher (the bar or the page); returns the unregister function. */
export function watchSpotify(page = false) {
	const id = ++wid
	watchers.set(id, { page })
	beat()
	if (!beatTimer) {
		beatTimer = setInterval(beat, 20_000)
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', beat)
	}
	return () => {
		watchers.delete(id)
		if (!watchers.size && beatTimer) {
			clearInterval(beatTimer)
			beatTimer = null
			if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', beat)
		}
	}
}

// ---------------------------------------------------------------- bar preference

const BAR_KEY = 'fleet.spotify.bar'
export function readBarPref() { try { return localStorage.getItem(BAR_KEY) !== '0' } catch { return true } }
export function writeBarPref(on) { try { localStorage.setItem(BAR_KEY, on ? '1' : '0') } catch {} }
