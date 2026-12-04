// YouTube video & Shorts playback helpers (tested by youtube.test.mjs):
// URL/ID parsing, Work Mode agent-running gate, Shorts auto-scroll state machine,
// YouTube IFrame Player API loader, preferences, and hub REST actions.
import { get, post, api, del } from './api.js'
import { patch, setUi } from './store.js'
import { liveOf } from './grok-chat.js'

const Y = '/api/v1/youtube'

export const YOUTUBE_SIGNIN_URL = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F'
export const YT_STATE = { UNSTARTED: -1, ENDED: 0, PLAYING: 1, PAUSED: 2, BUFFERING: 3, CUED: 5 }

export function validVideoId(s) {
	return typeof s === 'string' && /^[A-Za-z0-9_-]{11}$/.test(s)
}

/**
 * Parse a pasted YouTube URL or raw 11-char video ID.
 * Returns { videoId, isShort, listId } or null when input is a normal search query.
 */
export function parseYouTubeInput(raw) {
	const s = String(raw || '').trim()
	if (!s) return null
	if (validVideoId(s)) return { videoId: s, isShort: false, listId: null }
	// Accept bare domain without scheme (e.g. youtu.be/abc12345678 or youtube.com/shorts/...)
	const candidate = /^(https?:)?\/\//i.test(s)
		? (s.startsWith('//') ? 'https:' + s : s)
		: /^(www\.|m\.|music\.)?(youtube\.com|youtu\.be)\//i.test(s) ? 'https://' + s : null
	if (!candidate) return null
	let u
	try { u = new URL(candidate) } catch { return null }
	const host = u.hostname.toLowerCase().replace(/^(www\.|m\.|music\.)/, '')
	const listId = u.searchParams.get('list') || null
	const segs = u.pathname.split('/').filter(Boolean)
	if (host === 'youtu.be') {
		const id = segs[0] || ''
		return validVideoId(id) ? { videoId: id, isShort: false, listId } : null
	}
	if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
		const v = u.searchParams.get('v')
		if (v && validVideoId(v)) return { videoId: v, isShort: false, listId }
		if (segs[0] === 'shorts' && validVideoId(segs[1])) return { videoId: segs[1], isShort: true, listId }
		if ((segs[0] === 'embed' || segs[0] === 'live' || segs[0] === 'v') && validVideoId(segs[1])) {
			return { videoId: segs[1], isShort: false, listId }
		}
	}
	return null
}

/**
 * Build the official www.youtube.com/embed URL (never youtube-nocookie.com so the
 * browser's YouTube Premium session cookies apply for ad-free playback).
 */
export function embedUrl(videoId, { autoplay = false, mute = false, controls = true, origin = '', start = 0 } = {}) {
	if (!validVideoId(videoId)) return ''
	const p = new URLSearchParams({
		enablejsapi: '1',
		playsinline: '1',
		rel: '0',
		modestbranding: '1',
		autoplay: autoplay ? '1' : '0',
		mute: mute ? '1' : '0',
		controls: controls ? '1' : '0',
	})
	const st = Math.max(0, Math.floor(Number(start) || 0))
	if (st > 0) p.set('start', String(st))
	if (origin) p.set('origin', origin)
	return 'https://www.youtube.com/embed/' + encodeURIComponent(videoId) + '?' + p.toString()
}

// ---------------------------------------------------------------- Work Mode

/**
 * Count every currently running agent across the fleet:
 * DSH sessions, multi-harness runs/threads (Claude/Codex/Antigravity/ACP),
 * Cursor CLI runs, Cursor Cloud ACTIVE agents, and Grok Bot active/composing bots.
 */
export function runningAgentsSummary(st) {
	if (!st || typeof st !== 'object') {
		return { count: 0, hasRunning: false, dsh: 0, harness: 0, cursor: 0, cloud: 0, grok: 0, parts: [], summary: 'No agents running' }
	}
	const dsh = Object.values(st.sessions || {}).filter((s) => s && s.running).length
	const cursor = Object.values((st.cursor && st.cursor.runs) || {}).filter((r) => r && r.status === 'running').length
	const cloud = ((st.cursor && st.cursor.cloud && st.cursor.cloud.agents) || []).filter((a) => a && a.status === 'ACTIVE').length

	// Multi-harness: deduplicate running runs & native running threads by machine|instance|thread
	const hSeen = new Set()
	let harness = 0
	for (const r of Object.values((st.harness && st.harness.runs) || {})) {
		if (!r || r.status !== 'running') continue
		const k = (r.machineId || '') + '|' + (r.instanceId || '') + '|' + (r.threadId || r.runId || '')
		if (!hSeen.has(k)) { hSeen.add(k); harness++ }
	}
	for (const [mid, doc] of Object.entries((st.harness && st.harness.threads) || {})) {
		for (const t of (doc && doc.items) || []) {
			if (!t || !t.running) continue
			const k = mid + '|' + (t.instanceId || '') + '|' + (t.threadId || '')
			if (!hSeen.has(k)) { hSeen.add(k); harness++ }
		}
	}

	const gdoc = st.grokChat && st.grokChat.doc
	const gBots = (gdoc && gdoc.agents) || []
	const gStatus = (gdoc && gdoc.statuses) || {}
	const grok = gBots.filter((b) => {
		if (!b || !b.agentId) return false
		const l = liveOf(gStatus[b.agentId])
		return !!(l && (l.isRunning || l.isComposingMessage))
	}).length

	const count = dsh + harness + cursor + cloud + grok
	const parts = []
	if (dsh) parts.push(dsh + ' DSH')
	if (harness) parts.push(harness + ' harness')
	if (cursor) parts.push(cursor + ' Cursor')
	if (cloud) parts.push(cloud + ' cloud')
	if (grok) parts.push(grok + ' Grok')
	const summary = count > 0 ? count + ' running (' + parts.join(' · ') + ')' : 'No agents running'
	return { count, hasRunning: count > 0, dsh, harness, cursor, cloud, grok, parts, summary }
}

/** True when Work Mode must pause playback and refuse starting. */
export function isPlaybackBlocked(workMode, runningCount) {
	return Boolean(workMode && Number(runningCount || 0) <= 0)
}

/**
 * Pure Work Mode transition helper.
 * - When locked and playing -> pause & remember pausedByWorkMode = true.
 * - When unlocked after being locked -> resume ONLY if pausedByWorkMode && autoResume.
 */
export function resolveWorkModeTransition({ wasLocked, locked, isPlaying, pausedByWorkMode, autoResume = true }) {
	if (locked) {
		if (isPlaying) return { action: 'pause', pausedByWorkMode: true }
		return { action: 'none', pausedByWorkMode: !!pausedByWorkMode }
	}
	if (wasLocked && pausedByWorkMode && autoResume) {
		return { action: 'resume', pausedByWorkMode: false }
	}
	if (wasLocked) {
		return { action: 'none', pausedByWorkMode: false }
	}
	return { action: 'none', pausedByWorkMode: !!pausedByWorkMode }
}

// ---------------------------------------------------------------- Shorts Auto-Scroll

/** Decide what happens when the current Short finishes playing. */
export function nextShortAfterEnd({ index, total, autoScroll, locked }) {
	if (locked) return { action: 'pause', nextIndex: index }
	if (autoScroll) {
		if (index + 1 < total) return { action: 'advance', nextIndex: index + 1 }
		return { action: 'loadMore', nextIndex: index }
	}
	return { action: 'loop', nextIndex: index }
}

/** Prefetch next Shorts continuation when near the end of the loaded list. */
export function needsShortsPrefetch(index, total, hasContinuation) {
	return Boolean(hasContinuation && total > 0 && (total - 1 - index) <= 4)
}

// ---------------------------------------------------------------- preferences

const PREF_KEYS = {
	workMode: ['fleet.youtube.workMode', false],
	autoResume: ['fleet.youtube.autoResume', true],
	autoScroll: ['fleet.youtube.autoScroll', true],
	autoplayNext: ['fleet.youtube.autoplayNext', true],
	muted: ['fleet.youtube.muted', false],
}

export function readYtPrefs() {
	const out = {}
	for (const [k, [lsKey, def]] of Object.entries(PREF_KEYS)) {
		try {
			const v = localStorage.getItem(lsKey)
			out[k] = v == null ? def : v === '1'
		} catch {
			out[k] = def
		}
	}
	return out
}

export function writeYtPref(key, value) {
	const entry = PREF_KEYS[key]
	if (!entry) return
	try { localStorage.setItem(entry[0], value ? '1' : '0') } catch {}
}

// ---------------------------------------------------------------- persistent app-wide dock

const DOCK_KEY = 'fleet.youtube.dock.v1'
export function readYtDock() {
	const def = { open: false, layout: 'dock', miniStyle: 'video', width: 390, tab: 'shorts', videoId: null, shortSeed: null, playing: false }
	try {
		const raw = JSON.parse(localStorage.getItem(DOCK_KEY) || '{}')
		if (!raw || typeof raw !== 'object') return def
		return {
			open: !!raw.open,
			layout: raw.layout === 'float' || raw.layout === 'mini' ? raw.layout : 'dock',
			miniStyle: raw.miniStyle === 'bar' ? 'bar' : 'video',
			width: Math.min(680, Math.max(310, Number(raw.width) || 390)),
			tab: raw.tab === 'videos' ? 'videos' : 'shorts',
			videoId: validVideoId(raw.videoId) ? raw.videoId : null,
			shortSeed: validVideoId(raw.shortSeed) ? raw.shortSeed : null,
			playing: false,
		}
	} catch {
		return def
	}
}

export function writeYtDock(d) {
	if (!d || typeof d !== 'object') return
	try {
		localStorage.setItem(DOCK_KEY, JSON.stringify({
			open: !!d.open,
			layout: d.layout === 'float' || d.layout === 'mini' ? d.layout : 'dock',
			miniStyle: d.miniStyle === 'bar' ? 'bar' : 'video',
			width: Math.min(680, Math.max(310, Number(d.width) || 390)),
			tab: d.tab === 'videos' ? 'videos' : 'shorts',
			videoId: validVideoId(d.videoId) ? d.videoId : null,
			shortSeed: validVideoId(d.shortSeed) ? d.shortSeed : null,
		}))
	} catch {}
}

// ---------------------------------------------------------------- shared persistent playback state

const PLAY_KEY = 'fleet.youtube.play.v1'
const timeCache = new Map() // videoId -> seconds (synchronous across rapid mount/unmount)

export function rememberPlaybackTime(videoId, seconds) {
	if (!validVideoId(videoId)) return
	const s = Math.max(0, Number(seconds) || 0)
	timeCache.set(videoId, s)
}

export function getPlaybackTime(videoId, fallback = 0) {
	if (!validVideoId(videoId)) return 0
	if (timeCache.has(videoId)) return timeCache.get(videoId)
	return Math.max(0, Number(fallback) || 0)
}

export function writeYtPlay(p) {
	if (!p || typeof p !== 'object') return
	try {
		const sh = p.shorts || {}
		localStorage.setItem(PLAY_KEY, JSON.stringify({
			videoId: validVideoId(p.videoId) ? p.videoId : null,
			videoTime: Math.max(0, Math.floor(Number(p.videoTime) || 0)),
			shorts: {
				items: Array.isArray(sh.items) ? sh.items.slice(0, 40) : [],
				index: Math.max(0, Number(sh.index) || 0),
				continuation: sh.continuation || null,
				catId: sh.catId || 'for_you',
				query: sh.query || '',
				seedId: validVideoId(sh.seedId) ? sh.seedId : null,
				time: Math.max(0, Math.floor(Number(sh.time) || 0)),
			},
			queue: Array.isArray(p.queue) ? p.queue.slice(0, 30) : [],
		}))
	} catch {}
}

export function patchYtPlay(updater) {
	patch('ytPlay', (cur) => {
		const base = cur || { videoId: null, videoTime: 0, shorts: { items: [], index: 0, continuation: null, catId: 'for_you', query: '', seedId: null, time: 0 }, queue: [] }
		const next = { ...base, ...(typeof updater === 'function' ? updater(base) : updater) }
		writeYtPlay(next)
		return next
	})
}

export function patchYtShorts(updater) {
	patchYtPlay((p) => {
		const curSh = p.shorts || { items: [], index: 0, continuation: null, catId: 'for_you', query: '', seedId: null, time: 0 }
		return { shorts: { ...curSh, ...(typeof updater === 'function' ? updater(curSh) : updater) } }
	})
}

export function setYouTubeDock(updater) {
	setUi((u) => {
		const cur = u.ytDock || readYtDock()
		const next = { ...cur, ...(typeof updater === 'function' ? updater(cur) : updater) }
		writeYtDock(next)
		// If YouTube docks into the right side panel while X is also docked on the right,
		// smoothly shift X to floating PiP instead of closing X!
		if (next.open && next.layout === 'dock' && u.xDock && u.xDock.open && u.xDock.layout === 'dock') {
			const xNext = { ...u.xDock, layout: 'float' }
			try { localStorage.setItem('fleet.twitter.dock.v1', JSON.stringify(xNext)) } catch {}
			return { ytDock: next, xDock: xNext }
		}
		return { ytDock: next }
	})
}

export const toggleYouTubeDock = () => setYouTubeDock((d) => ({ open: !d.open, layout: !d.open && d.layout === 'mini' ? 'dock' : d.layout }))
export const openYouTubeDock = (opts = {}) => setYouTubeDock((d) => ({ ...d, ...opts, open: true, layout: opts.layout || (d.layout === 'mini' ? 'dock' : d.layout) }))
export const closeYouTubeDock = () => setYouTubeDock({ open: false, playing: false })

// ---------------------------------------------------------------- YouTube IFrame API loader

let apiPromise = null
export function loadYouTubeIframeApi() {
	if (typeof window === 'undefined' || typeof document === 'undefined') {
		return Promise.reject(new Error('Browser environment required'))
	}
	if (window.YT && typeof window.YT.Player === 'function') return Promise.resolve(window.YT)
	if (apiPromise) return apiPromise
	apiPromise = new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			apiPromise = null
			reject(new Error('YouTube IFrame API timed out'))
		}, 15_000)
		const done = () => {
			clearTimeout(timer)
			if (window.YT && typeof window.YT.Player === 'function') resolve(window.YT)
			else { apiPromise = null; reject(new Error('YouTube IFrame API unavailable')) }
		}
		const prev = window.onYouTubeIframeAPIReady
		window.onYouTubeIframeAPIReady = () => {
			try { if (typeof prev === 'function') prev() } catch {}
			done()
		}
		if (!document.querySelector('script[data-yt-iframe-api]')) {
			const s = document.createElement('script')
			s.src = 'https://www.youtube.com/iframe_api'
			s.async = true
			s.dataset.ytIframeApi = '1'
			s.onerror = () => {
				clearTimeout(timer)
				apiPromise = null
				reject(new Error('Could not load YouTube IFrame API script'))
			}
			document.head.appendChild(s)
		}
	})
	return apiPromise
}

// ---------------------------------------------------------------- hub REST actions

export const youtubeDoc = () => get(Y, { quiet: true }).then((d) => { patch('youtube', () => d); return d })

export async function saveOauthConfig({ clientId, clientSecret }) {
	const payload = { clientId }
	if (clientSecret !== undefined) payload.clientSecret = clientSecret
	const d = await api('PUT', Y + '/config', payload)
	patch('youtube', () => d)
	return d
}

export async function connectGoogle() {
	const r = await post(Y + '/connect', {})
	if (r && r.url) location.href = r.url
}

export async function saveYouTubeSession({ raw, authUser }) {
	const d = await post(Y + '/session', { raw, authUser })
	patch('youtube', () => d)
	return d
}

export async function clearYouTubeSession() {
	const d = await del(Y + '/session')
	patch('youtube', () => d)
	return d
}

export async function disconnectYouTube(all = false) {
	const d = await del(Y + '/account' + (all ? '?all=1' : ''))
	patch('youtube', () => d)
	return d
}

export const loadCategories = (signal) => get(Y + '/categories', { quiet: true, signal })

export const loadFeed = (tab = 'home', continuation = '', signal, chip = '') => {
	const q = new URLSearchParams({ tab })
	if (continuation) q.set('continuation', continuation)
	if (chip) q.set('chip', chip)
	return get(Y + '/feed?' + q.toString(), { quiet: true, signal })
}

export const searchYouTube = (query, { shorts = false, signal } = {}) => {
	const q = new URLSearchParams({ q: query })
	if (shorts) q.set('shorts', '1')
	return get(Y + '/search?' + q.toString(), { quiet: true, signal })
}

export const loadShorts = ({ continuation = '', seed = '', q = '', token = '', source = '', signal } = {}) => {
	const p = new URLSearchParams()
	if (continuation) p.set('continuation', continuation)
	if (seed) p.set('seed', seed)
	if (q) p.set('q', q)
	if (token) p.set('token', token)
	if (source) p.set('source', source)
	const qs = p.toString()
	return get(Y + '/shorts' + (qs ? '?' + qs : ''), { quiet: true, signal })
}

const CUSTOM_TOPICS_LS = 'fleet.youtube.customTopics.v1'
export function readCustomTopics() {
	try {
		const v = JSON.parse(localStorage.getItem(CUSTOM_TOPICS_LS) || '[]')
		return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).slice(0, 12) : []
	} catch { return [] }
}
export function saveCustomTopics(list) {
	const clean = [...new Set((list || []).map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 12)
	try { localStorage.setItem(CUSTOM_TOPICS_LS, JSON.stringify(clean)) } catch {}
	return clean
}

export const loadVideo = (id, signal) => get(Y + '/video?id=' + encodeURIComponent(id), { quiet: true, signal })

export const loadComments = ({ id = '', continuation = '', signal } = {}) => {
	const p = new URLSearchParams()
	if (id) p.set('id', id)
	if (continuation) p.set('continuation', continuation)
	return get(Y + '/comments?' + p.toString(), { quiet: true, signal })
}

export const postComment = ({ videoId, text, params }) => post(Y + '/comment', { videoId, text, ...(params ? { params } : {}) })
export const rateVideo = ({ videoId, action }) => post(Y + '/rate', { videoId, action })
export const subscribeChannel = ({ channelId, subscribe = true }) => post(Y + '/subscribe', { channelId, subscribe })
export const saveWatchLater = ({ videoId, add = true }) => post(Y + '/watch-later', { videoId, add })

// ---------------------------------------------------------------- global command bus & skip keybind

const SKIP_KEY_LS = 'fleet.youtube.skipKey'
export const DEFAULT_SKIP_KEY = ']'

export function readSkipKey() {
	try {
		const v = (localStorage.getItem(SKIP_KEY_LS) || '').trim()
		return v || DEFAULT_SKIP_KEY
	} catch {
		return DEFAULT_SKIP_KEY
	}
}

export function writeSkipKey(key) {
	const v = String(key || '').trim() || DEFAULT_SKIP_KEY
	try { localStorage.setItem(SKIP_KEY_LS, v) } catch {}
	return v
}

export function dispatchYouTubeCommand(cmd) {
	if (typeof document !== 'undefined') {
		document.dispatchEvent(new CustomEvent('fleet:yt-cmd', { detail: { cmd } }))
	}
}
