// X (Twitter) client helpers (tested by twitter.test.mjs) + hub REST actions.
import { get, post, del } from './api.js'
import { patch, setUi } from './store.js'

const X = '/api/v1/twitter'

export const X_SIGNIN_URL = 'https://x.com/i/flow/login'

export const validTweetId = (s) => typeof s === 'string' && /^\d{1,24}$/.test(s)
export const validHandle = (s) => typeof s === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(s)

/**
 * Parse a pasted X/Twitter URL, @handle, or raw tweet ID.
 * Returns { kind: 'tweet', id } | { kind: 'user', handle } | null (plain search query).
 */
export function parseXInput(raw) {
	const s = String(raw || '').trim()
	if (!s) return null
	if (s.startsWith('@') && validHandle(s.slice(1))) return { kind: 'user', handle: s.slice(1) }
	if (/^\d{8,24}$/.test(s)) return { kind: 'tweet', id: s }
	const candidate = /^(https?:)?\/\//i.test(s)
		? (s.startsWith('//') ? 'https:' + s : s)
		: /^(www\.|mobile\.)?(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\//i.test(s) ? 'https://' + s : null
	if (!candidate) return null
	let u
	try { u = new URL(candidate) } catch { return null }
	const host = u.hostname.toLowerCase().replace(/^(www\.|mobile\.)/, '')
	if (!['x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com'].includes(host)) return null
	const segs = u.pathname.split('/').filter(Boolean)
	const statusIdx = segs.indexOf('status')
	if (statusIdx >= 0 && validTweetId(segs[statusIdx + 1])) {
		return { kind: 'tweet', id: segs[statusIdx + 1] }
	}
	if (segs.length === 1 && validHandle(segs[0]) && !['home', 'explore', 'search', 'notifications', 'messages', 'i', 'settings', 'compose'].includes(segs[0].toLowerCase())) {
		return { kind: 'user', handle: segs[0] }
	}
	return null
}

export function fmtCount(n) {
	const v = Number(n || 0)
	if (!Number.isFinite(v) || v <= 0) return ''
	if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1).replace(/\.0$/, '') + 'M'
	if (v >= 1_000) return (v / 1_000).toFixed(v >= 10_000 ? 0 : 1).replace(/\.0$/, '') + 'K'
	return String(v)
}

export function fmtTweetTime(raw, now = Date.now()) {
	if (!raw) return ''
	const ms = Date.parse(raw)
	if (!Number.isFinite(ms)) return String(raw)
	const diff = Math.max(0, Math.floor((now - ms) / 1000))
	if (diff < 60) return diff + 's'
	if (diff < 3600) return Math.floor(diff / 60) + 'm'
	if (diff < 86400) return Math.floor(diff / 3600) + 'h'
	if (diff < 86400 * 7) return Math.floor(diff / 86400) + 'd'
	const d = new Date(ms)
	return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export const tweetUrl = (t) => 'https://x.com/' + encodeURIComponent((t && t.author && t.author.screenName) || 'i') + '/status/' + encodeURIComponent((t && t.id) || '')

// ---------------------------------------------------------------- REST actions

export const twitterDoc = () => get(X, { quiet: true }).then((d) => { patch('twitter', () => d); return d })

export async function saveTwitterSession({ raw = '', authToken = '', ct0 = '' }) {
	const d = await post(X + '/session', { raw, authToken, ct0 })
	patch('twitter', () => d)
	return d
}

export async function clearTwitterSession() {
	const d = await del(X + '/session')
	patch('twitter', () => d)
	return d
}

export const loadFeed = (tab = 'for_you', cursor = '', signal) => {
	const p = new URLSearchParams({ tab })
	if (cursor) p.set('cursor', cursor)
	return get(X + '/feed?' + p.toString(), { quiet: true, signal })
}

export const searchX = (q, { product = 'Top', cursor = '', signal } = {}) => {
	const p = new URLSearchParams({ q, product })
	if (cursor) p.set('cursor', cursor)
	return get(X + '/search?' + p.toString(), { quiet: true, signal })
}

export const loadUser = (handle, cursor = '', signal) => {
	const p = new URLSearchParams({ handle })
	if (cursor) p.set('cursor', cursor)
	return get(X + '/user?' + p.toString(), { quiet: true, signal })
}

export const loadTweet = (id, cursor = '', signal) => {
	const p = new URLSearchParams({ id })
	if (cursor) p.set('cursor', cursor)
	return get(X + '/tweet?' + p.toString(), { quiet: true, signal })
}

export const likeTweet = (id, like = true) => post(X + '/like', { id, like })
export const retweetPost = (id, retweet = true) => post(X + '/retweet', { id, retweet })
export const bookmarkTweet = (id, bookmark = true) => post(X + '/bookmark', { id, bookmark })
export const publishTweet = ({ text, replyToId = '' }) => post(X + '/post', { text, ...(replyToId ? { replyToId } : {}) })

// ---------------------------------------------------------------- independent X side panel / PiP dock

const XDOCK_KEY = 'fleet.twitter.dock.v1'
export function readXDock() {
	const def = { open: false, layout: 'dock', width: 390 }
	try {
		const v = JSON.parse(localStorage.getItem(XDOCK_KEY) || '{}')
		if (!v || typeof v !== 'object') return def
		return {
			open: !!v.open,
			layout: v.layout === 'float' || v.layout === 'mini' ? v.layout : 'dock',
			width: Math.min(680, Math.max(310, Number(v.width) || 390)),
		}
	} catch { return def }
}

export function writeXDock(d) {
	if (!d || typeof d !== 'object') return
	try {
		localStorage.setItem(XDOCK_KEY, JSON.stringify({
			open: !!d.open,
			layout: d.layout === 'float' || d.layout === 'mini' ? d.layout : 'dock',
			width: Math.min(680, Math.max(310, Number(d.width) || 390)),
		}))
	} catch {}
}

export function setXDock(updater) {
	setUi((u) => {
		const cur = u.xDock || readXDock()
		const next = { ...cur, ...(typeof updater === 'function' ? updater(cur) : updater) }
		writeXDock(next)
		// If X is docking into the right side panel while YouTube is also docked on the right,
		// smoothly pop YouTube out to Bottom-Right Mini Video instead of closing it!
		if (next.open && next.layout === 'dock' && u.ytDock && u.ytDock.open && u.ytDock.layout === 'dock') {
			const ytNext = { ...u.ytDock, layout: 'mini', miniStyle: 'video' }
			try { localStorage.setItem('fleet.youtube.dock.v1', JSON.stringify({ open: true, layout: 'mini', miniStyle: 'video', width: ytNext.width, tab: ytNext.tab, videoId: ytNext.videoId, shortSeed: ytNext.shortSeed })) } catch {}
			return { xDock: next, ytDock: ytNext }
		}
		return { xDock: next }
	})
}

export const toggleXDock = () => setXDock((d) => ({ open: !d.open, layout: !d.open && d.layout === 'mini' ? 'dock' : d.layout }))
export const openXDock = (opts = {}) => setXDock((d) => ({ ...d, ...opts, open: true, layout: opts.layout || (d.layout === 'mini' ? 'dock' : d.layout) }))
export const closeXDock = () => setXDock({ open: false })
