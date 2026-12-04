// YouTube video & Shorts player (full page + persistent app-wide side panel/PiP/mini bar):
// Likes, dislikes, comments (read + post), subscribe, Watch Later, recommended feed,
// smooth Shorts transitions, auto-scroll, global skip keybind, YouTube Premium sign-in, and Work Mode.
import { html, useState, useEffect, useRef, useMemo, useCallback } from '../lib/html.js'
import { useStore, setUi, toast } from '../lib/store.js'
import { href, navigate } from '../lib/router.js'
import * as YT from '../lib/youtube.js'
import { Icon, Button, AsyncButton, Empty, Loading, ErrorBox, Section, Field, Toggle, CopyButton, Spinner } from './ui.js'
import { openNewSession } from './newsession.js'
import { cx, copyText } from '../lib/util.js'

const Ext = ({ href: h, children, ...rest }) => html`<a href=${h} target="_blank" rel="noopener noreferrer" ...${rest}>${children}</a>`

// ---------------------------------------------------------------- shared hooks

function useRunningAgents() {
	const sessions = useStore((s) => s.sessions)
	const harness = useStore((s) => s.harness)
	const cursor = useStore((s) => s.cursor)
	const grokChat = useStore((s) => s.grokChat)
	return useMemo(() => YT.runningAgentsSummary({ sessions, harness, cursor, grokChat }), [sessions, harness, cursor, grokChat])
}

function useYtPrefs() {
	const prefs = useStore((s) => s.ui.yt)
	const setPref = useCallback((key, value) => {
		YT.writeYtPref(key, value)
		setUi((u) => ({ yt: { ...(u.yt || YT.readYtPrefs()), [key]: value } }))
	}, [])
	return [prefs || YT.readYtPrefs(), setPref]
}

/** Load rich metadata (channel, avatar, likes, likeStatus, subs, commentsToken, related) for any Video or Short. */
function useVideoMeta(videoId) {
	const [data, setData] = useState({ video: null, related: [], loading: false, error: null })
	useEffect(() => {
		if (!YT.validVideoId(videoId)) { setData({ video: null, related: [], loading: false, error: null }); return }
		const ac = new AbortController()
		setData((prev) => ({ video: prev.video && prev.video.id === videoId ? prev.video : null, related: prev.video && prev.video.id === videoId ? prev.related : [], loading: true, error: null }))
		YT.loadVideo(videoId, ac.signal).then((d) => {
			if (!ac.signal.aborted) setData({ video: d.video || null, related: d.related || [], loading: false, error: null })
		}, (e) => {
			if (!ac.signal.aborted && e.name !== 'AbortError') setData((p) => ({ ...p, loading: false, error: e }))
		})
		return () => ac.abort()
	}, [videoId])
	const patchVideo = useCallback((fn) => {
		setData((d) => d.video ? { ...d, video: { ...d.video, ...(typeof fn === 'function' ? fn(d.video) : fn) } } : d)
	}, [])
	return [data, patchVideo]
}

/** Optimistic like / dislike / subscribe / watch-later actions for any video or Short. */
function useVideoActions(videoId, video, patchVideo, yt) {
	const [saved, setSaved] = useState(false)
	useEffect(() => { setSaved(false) }, [videoId])
	const likeStatus = (video && video.likeStatus) || 'INDIFFERENT'
	const subscribed = !!(video && video.subscribed)
	const needAuth = (what) => {
		if (yt && yt.connected) return false
		toast('Sign in to YouTube (Settings → YouTube) to ' + what, 'warn', 3200)
		return true
	}
	const toggleLike = async () => {
		if (!videoId || needAuth('like videos')) return
		const next = likeStatus === 'LIKE' ? 'none' : 'like'
		const prev = likeStatus
		patchVideo({ likeStatus: next === 'like' ? 'LIKE' : 'INDIFFERENT' })
		try {
			await YT.rateVideo({ videoId, action: next })
			if (next === 'like') toast('Liked', 'ok', 1200)
		} catch (e) {
			patchVideo({ likeStatus: prev })
			toast((e && e.message) || 'Could not update like', 'error')
		}
	}
	const toggleDislike = async () => {
		if (!videoId || needAuth('dislike videos')) return
		const next = likeStatus === 'DISLIKE' ? 'none' : 'dislike'
		const prev = likeStatus
		patchVideo({ likeStatus: next === 'dislike' ? 'DISLIKE' : 'INDIFFERENT' })
		try {
			await YT.rateVideo({ videoId, action: next })
		} catch (e) {
			patchVideo({ likeStatus: prev })
			toast((e && e.message) || 'Could not update dislike', 'error')
		}
	}
	const toggleSubscribe = async () => {
		const cid = video && video.channelId
		if (!cid || needAuth('subscribe to channels')) return
		const next = !subscribed
		patchVideo({ subscribed: next })
		try {
			await YT.subscribeChannel({ channelId: cid, subscribe: next })
			toast(next ? 'Subscribed to ' + (video.channel || 'channel') : 'Unsubscribed', 'ok', 1600)
		} catch (e) {
			patchVideo({ subscribed: !next })
			toast((e && e.message) || 'Could not update subscription', 'error')
		}
	}
	const toggleWatchLater = async () => {
		if (!videoId || needAuth('save to Watch Later')) return
		const next = !saved
		setSaved(next)
		try {
			await YT.saveWatchLater({ videoId, add: next })
			toast(next ? 'Saved to Watch Later' : 'Removed from Watch Later', 'ok', 1500)
		} catch (e) {
			setSaved(!next)
			toast((e && e.message) || 'Could not update Watch Later', 'error')
		}
	}
	return { likeStatus, subscribed, saved, toggleLike, toggleDislike, toggleSubscribe, toggleWatchLater }
}

// ---------------------------------------------------------------- Comments panel (Videos & Shorts)

function CommentsPanel({ videoId, initialToken, initialParams, totalHint, yt, onClose, compact = false }) {
	const [items, setItems] = useState([])
	const [total, setTotal] = useState(totalHint || '')
	const [cont, setCont] = useState(null)
	const [params, setParams] = useState(initialParams || null)
	const [loading, setLoading] = useState(false)
	const [loadingMore, setLoadingMore] = useState(false)
	const [err, setErr] = useState(null)
	const [draft, setDraft] = useState('')
	const [posting, setPosting] = useState(false)

	useEffect(() => {
		if (!YT.validVideoId(videoId)) return
		const ac = new AbortController()
		setItems([])
		setCont(null)
		setErr(null)
		setLoading(true)
		const req = initialToken
			? YT.loadComments({ continuation: initialToken, signal: ac.signal })
			: YT.loadComments({ id: videoId, signal: ac.signal })
		req.then((d) => {
			if (ac.signal.aborted) return
			setItems(d.items || [])
			if (d.total) setTotal(d.total)
			setCont(d.continuation || null)
			if (d.createCommentParams) setParams(d.createCommentParams)
			setLoading(false)
		}, (e) => {
			if (ac.signal.aborted || e.name === 'AbortError') return
			setErr(e)
			setLoading(false)
		})
		return () => ac.abort()
	}, [videoId, initialToken])

	const loadMore = async () => {
		if (!cont || loadingMore) return
		setLoadingMore(true)
		try {
			const d = await YT.loadComments({ continuation: cont })
			setCont(d.continuation || null)
			setItems((prev) => { const seen = new Set(prev.map((x) => x.id)); return [...prev, ...(d.items || []).filter((x) => !seen.has(x.id))] })
		} catch {} finally { setLoadingMore(false) }
	}

	const submitComment = async (e) => {
		e && e.preventDefault()
		const text = draft.trim()
		if (!text || posting) return
		setPosting(true)
		try {
			await YT.postComment({ videoId, text, params })
			const me = yt && yt.account
			setItems((prev) => [{ id: 'local-' + Date.now(), author: (me && (me.handle || me.name)) || 'You', avatar: (me && me.image) || '', text, published: 'Just now', likes: '', replies: '' }, ...prev])
			setDraft('')
			toast('Comment posted', 'ok', 1800)
		} catch (err2) {
			toast((err2 && err2.message) || 'Could not post comment', 'error')
		} finally { setPosting(false) }
	}

	return html`<div class=${cx('yt-comments', compact && 'compact')} onWheel=${(e) => e.stopPropagation()} onTouchStart=${(e) => e.stopPropagation()} onTouchEnd=${(e) => e.stopPropagation()}>
		<div class="yt-comments-h">
			<b>Comments${total ? ' · ' + total : ''}</b>
			<span class="grow"></span>
			${onClose && html`<button type="button" class="yt-dock-ib" onClick=${onClose} title="Close comments"><${Icon} name="x" size=${14} /></button>`}
		</div>
		${yt && yt.cookieConnected
			? html`<form class="yt-comment-form" onSubmit=${submitComment}>
					<input class="input sm" value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)} placeholder="Add a comment…" disabled=${posting} />
					<${Button} type="submit" size="sm" kind="primary" loading=${posting} disabled=${!draft.trim()}>Post</${Button}>
				</form>`
			: html`<div class="yt-comment-signin muted xs">
					<a href=${href.settings('youtube')}>Sign in to YouTube</a> to post comments, like videos, and load your recommended feed.
				</div>`}
		<div class="yt-comments-list">
			${loading && html`<div class="yt-pad"><${Loading} label="Loading comments…" /></div>`}
			${err && html`<div class="yt-pad"><${ErrorBox} error=${err} /></div>`}
			${!loading && !err && items.length === 0 && html`<div class="yt-pad muted sm">No comments to display.</div>`}
			${items.map((c) => html`<div key=${c.id} class="yt-comment">
				${c.avatar ? html`<img class="yt-c-av" src=${c.avatar} alt="" loading="lazy" referrerpolicy="no-referrer" />` : html`<span class="yt-c-av blank"><${Icon} name="user" size=${12} /></span>`}
				<div class="yt-c-body">
					<div class="yt-c-head">
						<span class=${cx('yt-c-author', c.isCreator && 'creator')}>${c.author || 'User'}</span>
						<span class="muted xs">${c.published}</span>
					</div>
					<div class="yt-c-text">${c.text}</div>
					<div class="yt-c-foot muted xs">
						${c.likes && html`<span><${Icon} name="thumbsUp" size=${10} /> ${c.likes}</span>`}
						${c.hearted && html`<span class="yt-c-heart" title="Hearted by creator">❤</span>`}
						${c.replies && html`<span>${c.replies} ${c.replies === '1' ? 'reply' : 'replies'}</span>`}
					</div>
				</div>
			</div>`)}
			${cont && html`<div class="yt-pad"><${Button} size="sm" kind="ghost" loading=${loadingMore} onClick=${loadMore}>Load more comments</${Button}></div>`}
		</div>
	</div>`
}

// ---------------------------------------------------------------- Work Mode badge & overlay

function WorkModeControl({ running, workMode, onToggle }) {
	const locked = YT.isPlaybackBlocked(workMode, running.count)
	const title = workMode
		? (locked ? 'Work Mode is pausing YouTube until at least one agent is running' : 'Work Mode unlocked: ' + running.summary)
		: 'Turn on Work Mode: pauses YouTube and blocks playback unless at least one agent is running'
	return html`<div class=${cx('yt-wm', workMode && (locked ? 'locked' : 'unlocked'))} title=${title}>
		<button type="button" class="yt-wm-btn" onClick=${() => onToggle(!workMode)} aria-pressed=${workMode ? 'true' : 'false'}>
			<${Icon} name=${workMode ? (locked ? 'lock' : 'shield') : 'shield'} size=${14} />
			<span>Work mode</span>
			<span class=${cx('yt-wm-state', workMode && 'on')}>${workMode ? 'ON' : 'OFF'}</span>
		</button>
		<span class="yt-wm-agents">
			${running.count > 0 ? html`<${Spinner} size=${10} /><span>${running.count} running</span>` : html`<span class="yt-wm-dot"></span><span>0 running</span>`}
		</span>
	</div>`
}

function WorkModeOverlay({ onDisable, compact }) {
	return html`<div class=${cx('yt-lock-overlay', compact && 'compact')} role="alert" aria-live="polite" onClick=${(e) => e.stopPropagation()} onPointerDown=${(e) => e.stopPropagation()}>
		<div class="yt-lock-card">
			<div class="yt-lock-icon"><${Icon} name="lock" size=${compact ? 22 : 26} /></div>
			<div class="yt-lock-title">Work Mode Active</div>
			<p class="yt-lock-desc">Playback is paused and locked because no agents are running. Start at least one agent to resume watching.</p>
			<div class="yt-lock-actions">
				<${Button} kind="primary" size="sm" icon="plus" onClick=${() => openNewSession()}>New session</${Button}>
				<a class="btn btn-default btn-sm" href=${href.overview()}><${Icon} name="activity" size=${14} /><span>Overview</span></a>
				<${Button} kind="ghost" size="sm" onClick=${onDisable}>Turn off Work mode</${Button}>
			</div>
		</div>
	</div>`
}

// ---------------------------------------------------------------- YouTube IFrame Player

function YouTubeEmbed({ videoId, startSeconds = 0, onTimeUpdate, poster, locked, autoResume, autoPlay = true, muted = false, onEnded, onPlayState, onEmbedError, onDisableWorkMode, controlsRef, compactLock = false }) {
	const hostRef = useRef(null)
	const playerRef = useRef(null)
	const readyRef = useRef(false)
	const currentIdRef = useRef(null)
	const lockedRef = useRef(locked)
	const autoPlayRef = useRef(autoPlay)
	const mutedRef = useRef(muted)
	const isPlayingRef = useRef(false)
	const pausedByWorkModeRef = useRef(false)
	const wasLockedRef = useRef(locked)
	const onEndedRef = useRef(onEnded)
	const onPlayStateRef = useRef(onPlayState)
	const onEmbedErrorRef = useRef(onEmbedError)
	const onTimeUpdateRef = useRef(onTimeUpdate)
	const startSecondsRef = useRef(startSeconds)
	const [embedErr, setEmbedErr] = useState(null)
	const [apiErr, setApiErr] = useState(null)
	const [buffering, setBuffering] = useState(true)

	lockedRef.current = locked
	autoPlayRef.current = autoPlay
	mutedRef.current = muted
	onEndedRef.current = onEnded
	onPlayStateRef.current = onPlayState
	onEmbedErrorRef.current = onEmbedError
	onTimeUpdateRef.current = onTimeUpdate
	startSecondsRef.current = startSeconds

	const snapshotTime = useCallback(() => {
		const p = playerRef.current
		const id = currentIdRef.current
		if (!p || !readyRef.current || !id) return
		try {
			const t = typeof p.getCurrentTime === 'function' ? Number(p.getCurrentTime()) : NaN
			if (Number.isFinite(t) && t >= 0) {
				YT.rememberPlaybackTime(id, t)
				onTimeUpdateRef.current && onTimeUpdateRef.current(t, id)
			}
		} catch {}
	}, [])

	useEffect(() => {
		let cancelled = false
		const host = hostRef.current
		if (!host || !YT.validVideoId(videoId)) return
		setApiErr(null)
		setEmbedErr(null)
		setBuffering(true)

		const mount = async () => {
			try {
				const api = await YT.loadYouTubeIframeApi()
				if (cancelled || !hostRef.current) return
				const iframe = document.createElement('iframe')
				iframe.className = 'yt-iframe'
				iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin')
				iframe.referrerPolicy = 'strict-origin-when-cross-origin'
				iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen'
				iframe.allowFullscreen = true
				iframe.title = 'YouTube player'
				const origin = typeof location !== 'undefined' ? location.origin : ''
				const initStart = YT.getPlaybackTime(videoId, startSecondsRef.current)
				iframe.src = YT.embedUrl(videoId, { autoplay: !lockedRef.current && autoPlayRef.current, mute: mutedRef.current, origin, start: initStart })
				hostRef.current.innerHTML = ''
				hostRef.current.appendChild(iframe)
				currentIdRef.current = videoId

				const player = new api.Player(iframe, {
					events: {
						onReady: (ev) => {
							if (cancelled) return
							readyRef.current = true
							const p = ev.target
							try {
								if (mutedRef.current) p.mute(); else p.unMute()
								if (lockedRef.current) { p.pauseVideo(); setBuffering(false) }
								else if (autoPlayRef.current) p.playVideo()
								else setBuffering(false)
							} catch {}
						},
						onStateChange: (ev) => {
							if (cancelled) return
							const state = ev.data
							const p = ev.target
							if ((state === YT.YT_STATE.PLAYING || state === YT.YT_STATE.BUFFERING) && lockedRef.current) {
								try { p.pauseVideo() } catch {}
								isPlayingRef.current = false
								pausedByWorkModeRef.current = true
								setBuffering(false)
								onPlayStateRef.current && onPlayStateRef.current(false)
								return
							}
							if (state === YT.YT_STATE.PLAYING) {
								setEmbedErr(null)
								setBuffering(false)
								isPlayingRef.current = true
								pausedByWorkModeRef.current = false
								onPlayStateRef.current && onPlayStateRef.current(true)
							} else if (state === YT.YT_STATE.PAUSED) {
								setBuffering(false)
								isPlayingRef.current = false
								onPlayStateRef.current && onPlayStateRef.current(false)
							} else if (state === YT.YT_STATE.CUED) {
								setBuffering(false)
							} else if (state === YT.YT_STATE.ENDED) {
								isPlayingRef.current = false
								onPlayStateRef.current && onPlayStateRef.current(false)
								onEndedRef.current && onEndedRef.current()
							}
						},
						onError: (ev) => {
							if (cancelled) return
							setBuffering(false)
							const code = ev && ev.data
							const msg = (code === 101 || code === 150)
								? 'The uploader disabled embedded playback for this video.'
								: code === 100 ? 'Video unavailable or private.'
								: 'YouTube playback error (' + code + ').'
							setEmbedErr({ code, message: msg })
							onEmbedErrorRef.current && onEmbedErrorRef.current({ code, message: msg })
						},
					},
				})
				playerRef.current = player
			} catch (e) {
				if (!cancelled) { setBuffering(false); setApiErr((e && e.message) || 'Could not load YouTube player') }
			}
		}
		mount()
		const tick = setInterval(() => { if (isPlayingRef.current) snapshotTime() }, 1800)
		const onUnload = () => snapshotTime()
		window.addEventListener('beforeunload', onUnload)
		return () => {
			clearInterval(tick)
			window.removeEventListener('beforeunload', onUnload)
			snapshotTime()
			cancelled = true
			readyRef.current = false
			currentIdRef.current = null
			try { if (playerRef.current && typeof playerRef.current.destroy === 'function') playerRef.current.destroy() } catch {}
			playerRef.current = null
			if (host) host.innerHTML = ''
		}
	}, [])

	useEffect(() => {
		const p = playerRef.current
		if (!p || !readyRef.current || !YT.validVideoId(videoId)) return
		if (currentIdRef.current === videoId) return
		snapshotTime()
		currentIdRef.current = videoId
		setEmbedErr(null)
		setBuffering(!lockedRef.current)
		const resumeAt = YT.getPlaybackTime(videoId, startSecondsRef.current)
		try {
			if (lockedRef.current || !autoPlayRef.current) {
				p.cueVideoById({ videoId, startSeconds: resumeAt })
				p.pauseVideo()
				if (lockedRef.current) pausedByWorkModeRef.current = true
			} else {
				p.loadVideoById({ videoId, startSeconds: resumeAt })
			}
		} catch {}
	}, [videoId])

	useEffect(() => {
		const p = playerRef.current
		if (!p || !readyRef.current) return
		try { if (muted) p.mute(); else p.unMute() } catch {}
	}, [muted])

	// Reclaim parent window focus after clicks inside the cross-origin YouTube iframe
	// (fixes Firefox/macOS trapping keyboard hotkeys inside youtube.com after clicking Play/Mute).
	useEffect(() => {
		let t = null
		const onBlur = () => {
			clearTimeout(t)
			t = setTimeout(() => {
				const ae = document.activeElement
				if (ae && ae.tagName === 'IFRAME' && ae.classList && ae.classList.contains('yt-iframe')) {
					try { ae.blur(); window.focus() } catch {}
				}
			}, 180)
		}
		window.addEventListener('blur', onBlur)
		return () => { clearTimeout(t); window.removeEventListener('blur', onBlur) }
	}, [])

	useEffect(() => {
		const tr = YT.resolveWorkModeTransition({
			wasLocked: wasLockedRef.current,
			locked,
			isPlaying: isPlayingRef.current,
			pausedByWorkMode: pausedByWorkModeRef.current,
			autoResume,
		})
		wasLockedRef.current = locked
		pausedByWorkModeRef.current = tr.pausedByWorkMode
		const p = playerRef.current
		if (!p || !readyRef.current) return
		try {
			if (locked) {
				p.pauseVideo()
				if (tr.action === 'pause') {
					isPlayingRef.current = false
					onPlayStateRef.current && onPlayStateRef.current(false)
				}
			} else if (tr.action === 'resume') {
				p.playVideo()
			}
		} catch {}
	}, [locked, autoResume])

	useEffect(() => {
		if (!controlsRef) return
		controlsRef.current = {
			play: () => { if (lockedRef.current) { toast('Work Mode: start an agent to play', 'warn', 2200); return } try { playerRef.current && readyRef.current && playerRef.current.playVideo() } catch {} },
			pause: () => { try { playerRef.current && readyRef.current && playerRef.current.pauseVideo() } catch {} },
			toggle: () => {
				if (lockedRef.current) { toast('Work Mode: start an agent to play', 'warn', 2200); return }
				const p = playerRef.current
				if (!p || !readyRef.current) return
				try { if (isPlayingRef.current) p.pauseVideo(); else p.playVideo() } catch {}
			},
			replay: () => {
				if (lockedRef.current) return
				const p = playerRef.current
				if (!p || !readyRef.current) return
				try { p.seekTo(0, true); p.playVideo() } catch {}
			},
		}
		return () => { if (controlsRef) controlsRef.current = null }
	}, [controlsRef])

	return html`<div class="yt-embed-wrap">
		${poster && html`<img class=${cx('yt-poster', !buffering && 'done')} src=${poster} alt="" referrerpolicy="no-referrer" />`}
		<div class="yt-embed-host" ref=${hostRef}></div>
		${apiErr && html`<div class="yt-embed-msg">
			<${Icon} name="alert" size=${18} />
			<div><b>Player could not load</b><div class="muted sm">${apiErr}</div></div>
			<${Ext} class="btn btn-default btn-sm" href=${'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId)}>Open on YouTube</${Ext}>
		</div>`}
		${embedErr && !locked && html`<div class="yt-embed-banner">
			<${Icon} name="alert" size=${14} />
			<span>${embedErr.message}</span>
			<span class="grow"></span>
			<${Ext} class="btn btn-ghost btn-sm" href=${'https://www.youtube.com/watch?v=' + encodeURIComponent(videoId)}><${Icon} name="external" size=${13} /><span>YouTube</span></${Ext}>
		</div>`}
		${locked && html`<${WorkModeOverlay} onDisable=${onDisableWorkMode} compact=${compactLock} />`}
	</div>`
}

// ---------------------------------------------------------------- Main Page (#/youtube)

export function YouTubePage({ mode, videoId }) {
	const yt = useStore((s) => s.youtube)
	const running = useRunningAgents()
	const [prefs, setPref] = useYtPrefs()
	const [input, setInput] = useState('')
	const [searchQuery, setSearchQuery] = useState('')

	const isShorts = mode === 'shorts'
	const ytPlay = useStore((s) => s.ytPlay)
	const watchId = mode === 'watch' && YT.validVideoId(videoId) ? videoId : (mode === 'videos' && ytPlay && YT.validVideoId(ytPlay.videoId) ? ytPlay.videoId : null)
	const shortSeed = mode === 'shorts' && YT.validVideoId(videoId) ? videoId : null
	const locked = YT.isPlaybackBlocked(prefs.workMode, running.count)

	useEffect(() => {
		if (mode === 'connected') {
			toast('YouTube Google account connected', 'ok')
			history.replaceState(null, '', '#/youtube')
		}
		if (!yt) YT.youtubeDoc().catch(() => {})
	}, [mode])

	const submitInput = (e) => {
		e && e.preventDefault()
		const raw = input.trim()
		if (!raw) { setSearchQuery(''); return }
		const parsed = YT.parseYouTubeInput(raw)
		if (parsed) {
			setInput('')
			if (parsed.isShort) navigate(href.youtubeShorts(parsed.videoId))
			else navigate(href.youtubeWatch(parsed.videoId))
			return
		}
		setSearchQuery(raw)
		if (watchId) navigate(href.youtube())
	}

	const acc = yt && yt.account
	return html`<div class=${cx('page yt-page', isShorts && 'yt-shorts-mode')}>
		<div class="yt-topbar">
			<div class="yt-topbar-left">
				<h1 class="yt-brand"><span class="yt-logo"><${Icon} name="youtube" size=${18} /></span>YouTube</h1>
				<div class="seg sm yt-mode-seg">
					<a class=${cx('seg-btn', !isShorts && 'on')} href=${href.youtube()}><${Icon} name="play" size=${13} />Videos</a>
					<a class=${cx('seg-btn', isShorts && 'on')} href=${href.youtubeShorts()}><${Icon} name="film" size=${13} />Shorts</a>
				</div>
				<button type="button" class="btn btn-ghost btn-sm" title="Keep watching in the side panel beside your chats (Mod+Shift+Y)" onClick=${() => {
					YT.openYouTubeDock({ tab: isShorts ? 'shorts' : 'videos', ...(watchId ? { videoId: watchId } : {}), ...(shortSeed ? { shortSeed } : {}) })
					if (history.length > 1) history.back(); else navigate(href.overview())
				}}><${Icon} name="panel" size=${14} /><span class="hide-sm">Dock beside chats</span></button>
			</div>
			<form class="yt-search-form" onSubmit=${submitInput}>
				<div class="search-field yt-search-field">
					<${Icon} name="search" size=${14} />
					<input type="search" value=${input} onInput=${(e) => setInput(e.currentTarget.value)}
						placeholder=${isShorts ? 'Search Shorts or paste a Shorts URL…' : 'Search YouTube or paste any video / Shorts URL…'}
						aria-label="Search YouTube or paste URL" autocomplete="off" spellcheck="false" />
					${(input || searchQuery) && html`<button type="button" class="yt-clear-btn" title="Clear" onClick=${() => { setInput(''); setSearchQuery('') }}><${Icon} name="x" size=${13} /></button>`}
				</div>
			</form>
			<div class="yt-topbar-right">
				<${WorkModeControl} running=${running} workMode=${prefs.workMode} onToggle=${(v) => {
					setPref('workMode', v)
					toast(v ? (running.count > 0 ? 'Work Mode ON (' + running.count + ' running)' : 'Work Mode ON — paused until an agent runs') : 'Work Mode OFF', v && running.count === 0 ? 'warn' : 'info', 2400)
				}} />
				${yt && yt.connected
					? html`<a class="chip yt-acc-chip" href=${href.settings('youtube')} title="YouTube account & Premium settings">
							${acc && acc.image ? html`<img class="sp-avatar" src=${acc.image} alt="" referrerpolicy="no-referrer" />` : html`<${Icon} name="user" size=${12} />`}
							<span class="yt-acc-name">${(acc && (acc.name || acc.handle)) || 'Signed in'}</span>
							${yt.hasPremium && html`<span class="yt-prem-badge">Premium</span>`}
						</a>`
					: html`<a class="btn btn-primary btn-sm" href=${href.settings('youtube')} title="Sign in for YouTube Premium (no ads), recommended feed, likes & comments"><${Icon} name="user" size=${14} /><span>Sign in</span></a>`}
			</div>
		</div>

		${isShorts
			? html`<${ShortsView} seedId=${shortSeed} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} prefs=${prefs} setPref=${setPref} locked=${locked} yt=${yt} />`
			: html`<${VideosView} watchId=${watchId} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} prefs=${prefs} setPref=${setPref} locked=${locked} yt=${yt} />`}
	</div>`
}

// ---------------------------------------------------------------- Videos view

const FEED_TABS = [
	['home', 'Recommended'],
	['subscriptions', 'Subscriptions'],
	['watch_later', 'Watch Later'],
	['liked', 'Liked'],
	['history', 'History'],
]

function VideosView({ watchId, searchQuery, onClearSearch, prefs, setPref, locked, yt }) {
	const ytPlay = useStore((s) => s.ytPlay)
	const queue = (ytPlay && ytPlay.queue) || []
	const setQueue = (fn) => YT.patchYtPlay((p) => ({ queue: typeof fn === 'function' ? fn(p.queue || []) : fn }))
	const [tab, setTab] = useState('home')
	const [activeChip, setActiveChip] = useState(null) // { label, token }
	const [feed, setFeed] = useState({ items: [], shorts: [], chips: [], continuation: null, requiresSignIn: false, sessionExpired: false, loading: false, error: null })
	const [watchMeta, patchWatchVideo] = useVideoMeta(watchId)
	useEffect(() => {
		if (watchId && (!ytPlay || ytPlay.videoId !== watchId)) {
			YT.patchYtPlay({ videoId: watchId })
			YT.setYouTubeDock({ videoId: watchId })
		}
	}, [watchId])
	const [railTab, setRailTab] = useState('upnext')
	const [theater, setTheater] = useState(false)
	const [descOpen, setDescOpen] = useState(false)
	const [commentsOpen, setCommentsOpen] = useState(true)
	const [playing, setPlaying] = useState(false)
	const playerCtrl = useRef(null)
	const actions = useVideoActions(watchId, watchMeta.video, patchWatchVideo, yt)

	useEffect(() => {
		const ac = new AbortController()
		setFeed((f) => ({ ...f, loading: true, error: null, requiresSignIn: false }))
		const req = searchQuery
			? YT.searchYouTube(searchQuery, { shorts: false, signal: ac.signal })
			: YT.loadFeed(tab, '', ac.signal, tab === 'home' && activeChip && activeChip.token ? activeChip.token : '')
		req.then((d) => {
			if (ac.signal.aborted) return
			setFeed((prev) => ({
				items: d.items || [],
				shorts: d.shorts || [],
				chips: (d.chips && d.chips.length) ? d.chips : (tab === 'home' && activeChip ? prev.chips : []),
				continuation: d.continuation || null,
				requiresSignIn: !!d.requiresSignIn,
				sessionExpired: !!d.sessionExpired,
				loading: false,
				error: null,
			}))
		}, (e) => {
			if (ac.signal.aborted || e.name === 'AbortError') return
			setFeed((f) => ({ ...f, loading: false, error: e }))
		})
		return () => ac.abort()
	}, [tab, activeChip && activeChip.token, searchQuery, yt && yt.cookieConnected, yt && yt.oauthConnected])

	useEffect(() => { setDescOpen(false) }, [watchId])

	const loadMore = async () => {
		if (!feed.continuation || feed.loading) return
		setFeed((f) => ({ ...f, loading: true }))
		try {
			const d = await YT.loadFeed(tab, feed.continuation)
			setFeed((f) => {
				const seen = new Set(f.items.map((x) => x.id))
				return { ...f, items: [...f.items, ...(d.items || []).filter((x) => !seen.has(x.id))], continuation: d.continuation || null, loading: false }
			})
		} catch (e) { setFeed((f) => ({ ...f, loading: false, error: e })) }
	}

	const addToQueue = (it) => { setQueue((q) => q.some((x) => x.id === it.id) ? q : [...q, it]); toast('Added to queue', 'ok', 1500) }

	const playNext = useCallback(() => {
		if (locked) return
		if (queue.length > 0) { const [next, ...rest] = queue; setQueue(rest); navigate(href.youtubeWatch(next.id)); return }
		const rel = (watchMeta.related || []).find((x) => x.id !== watchId && !x.isShort)
		if (rel) navigate(href.youtubeWatch(rel.id))
	}, [locked, queue, watchMeta.related, watchId])

	useEffect(() => {
		const onCmd = (e) => {
			const cmd = e.detail && e.detail.cmd
			if (cmd === 'skip') playNext()
			else if (cmd === 'toggle') playerCtrl.current && playerCtrl.current.toggle()
		}
		document.addEventListener('fleet:yt-cmd', onCmd)
		return () => document.removeEventListener('fleet:yt-cmd', onCmd)
	}, [playNext])

	const openItem = (it) => { if (it.isShort) navigate(href.youtubeShorts(it.id)); else navigate(href.youtubeWatch(it.id)) }
	const vid = watchMeta.video

	return html`<div class="yt-videos-view">
		${watchId && html`<div class=${cx('yt-watch', theater && 'theater')}>
			<div class="yt-watch-main">
				<div class="yt-stage-16x9">
					<${YouTubeEmbed}
						videoId=${watchId}
						startSeconds=${ytPlay && ytPlay.videoId === watchId ? ytPlay.videoTime : 0}
						onTimeUpdate=${(t, id) => { if (id === watchId) YT.patchYtPlay({ videoId: id, videoTime: Math.floor(t) }) }}
						poster=${vid && vid.thumbnail}
						locked=${locked}
						autoResume=${prefs.autoResume}
						autoPlay=${true}
						muted=${prefs.muted}
						onEnded=${() => prefs.autoplayNext && playNext()}
						onPlayState=${setPlaying}
						onDisableWorkMode=${() => setPref('workMode', false)}
						controlsRef=${playerCtrl}
					/>
				</div>
				<div class="yt-watch-bar">
					<h2 class="yt-watch-title">${(vid && vid.title) || (watchMeta.loading ? 'Loading video…' : 'YouTube Video')}</h2>
					<div class="yt-watch-subrow">
						<div class="yt-ch-block">
							${vid && vid.channelAvatar && html`<img class="yt-ch-av" src=${vid.channelAvatar} alt="" referrerpolicy="no-referrer" />`}
							<div class="yt-ch-text">
								<div class="yt-ch-name">${(vid && vid.channel) || 'YouTube'}</div>
								<div class="muted xs">${[vid && vid.subscribers, vid && vid.views, vid && vid.published].filter(Boolean).join(' · ') || (playing ? 'Playing' : '')}</div>
							</div>
							${vid && vid.channelId && html`<button type="button" class=${cx('yt-sub-btn', actions.subscribed && 'subbed')} onClick=${actions.toggleSubscribe}>${actions.subscribed ? 'Subscribed' : 'Subscribe'}</button>`}
						</div>
						<div class="yt-watch-actions">
							<div class="yt-like-pill">
								<button type="button" class=${cx('yt-lp-btn', actions.likeStatus === 'LIKE' && 'on')} onClick=${actions.toggleLike} title="Like">
									<${Icon} name="thumbsUp" size=${14} /><span>${(vid && vid.likeCount) || 'Like'}</span>
								</button>
								<button type="button" class=${cx('yt-lp-btn', actions.likeStatus === 'DISLIKE' && 'on')} onClick=${actions.toggleDislike} title="Dislike">
									<${Icon} name="thumbsDown" size=${14} />
								</button>
							</div>
							<${Button} size="sm" kind=${actions.saved ? 'default' : 'ghost'} icon="bookmark" onClick=${actions.toggleWatchLater} title="Save to Watch Later">${actions.saved ? 'Saved' : 'Save'}</${Button}>
							<${Button} size="sm" kind=${commentsOpen ? 'default' : 'ghost'} icon="message" onClick=${() => setCommentsOpen((x) => !x)} title="Toggle comments">${(vid && vid.commentCount) || 'Comments'}</${Button}>
							<${Button} size="sm" kind="ghost" icon="skipFwd" onClick=${playNext} title=${'Skip to next (' + YT.readSkipKey() + ' or Alt+])'}>Skip</${Button}>
							<${Button} size="sm" kind="ghost" icon="monitor" onClick=${() => setTheater((x) => !x)} title="Toggle theater width" />
							<${Button} size="sm" kind="ghost" icon="copy" onClick=${() => copyText('https://www.youtube.com/watch?v=' + watchId).then((ok) => ok && toast('Copied YouTube URL', 'ok', 1500))} title="Copy link" />
							<${Ext} class="btn btn-ghost btn-sm btn-icon" href=${'https://www.youtube.com/watch?v=' + encodeURIComponent(watchId)} title="Open on YouTube"><${Icon} name="external" size=${14} /></${Ext}>
							<${Button} size="sm" kind="ghost" icon="x" onClick=${() => { YT.patchYtPlay({ videoId: null, videoTime: 0 }); YT.setYouTubeDock({ videoId: null }); navigate(href.youtube()) }} title="Close player" />
						</div>
					</div>
				</div>
				${vid && vid.description && html`<div class=${cx('yt-desc card', descOpen && 'open')} onClick=${() => setDescOpen((x) => !x)}>
					<div class="yt-desc-text">${vid.description}</div>
					<span class="yt-desc-more">${descOpen ? 'Show less' : 'Show more'}</span>
				</div>`}
				${commentsOpen && html`<div class="card flush yt-watch-comments">
					<${CommentsPanel} videoId=${watchId} initialToken=${vid && vid.commentsToken} initialParams=${vid && vid.createCommentParams} totalHint=${vid && vid.commentCount} yt=${yt} />
				</div>`}
			</div>

			<aside class="card flush yt-rail">
				<div class="yt-rail-h">
					<div class="row" style=${{ margin: 0 }}>
						<div class="seg sm">
							<button class=${cx('seg-btn', railTab === 'upnext' && 'on')} onClick=${() => setRailTab('upnext')}>Up next</button>
							<button class=${cx('seg-btn', railTab === 'queue' && 'on')} onClick=${() => setRailTab('queue')}>Queue${queue.length > 0 ? ' (' + queue.length + ')' : ''}</button>
						</div>
						<span class="grow"></span>
						<label class="toggle sm" title="Autoplay next video"><input type="checkbox" checked=${!!prefs.autoplayNext} onChange=${(e) => setPref('autoplayNext', e.currentTarget.checked)} /><span class="toggle-track"><span class="toggle-thumb"></span></span></label>
					</div>
				</div>
				<div class="yt-rail-list">
					${railTab === 'queue'
						? (queue.length === 0
							? html`<div class="muted sm yt-pad">Queue is empty. Click + on any video card to queue it.</div>`
							: queue.map((it) => html`<div key=${it.id} class="yt-rail-item">
									<button class="yt-rail-go" onClick=${() => { setQueue((q) => q.filter((x) => x.id !== it.id)); openItem(it) }}>
										<img class="yt-rthumb" src=${it.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
										<span class="yt-rmain"><span class="yt-rtitle">${it.title || it.id}</span><span class="yt-rsub">${it.channel}</span></span>
									</button>
									<button class="sp-ib" title="Remove" onClick=${() => setQueue((q) => q.filter((x) => x.id !== it.id))}><${Icon} name="x" size=${13} /></button>
								</div>`))
						: (watchMeta.loading && !watchMeta.related.length
							? html`<div class="yt-pad"><${Loading} label="Loading related…" /></div>`
							: (watchMeta.related || []).map((it) => html`<div key=${it.id} class="yt-rail-item">
									<button class="yt-rail-go" onClick=${() => openItem(it)}>
										<span class="yt-rthumb-wrap">
											<img class="yt-rthumb" src=${it.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
											${it.duration && html`<span class="yt-dur">${it.duration}</span>`}
										</span>
										<span class="yt-rmain">
											<span class="yt-rtitle">${it.title || it.id}</span>
											<span class="yt-rsub">${[it.channel, it.views].filter(Boolean).join(' · ')}</span>
										</span>
									</button>
									<button class="sp-ib" title="Add to queue" onClick=${() => addToQueue(it)}><${Icon} name="plus" size=${13} /></button>
								</div>`))}
				</div>
			</aside>
		</div>`}

		<div class="yt-feed-head">
			${searchQuery
				? html`<div class="row wrap">
						<span class="eyebrow">Search results for “${searchQuery}”</span>
						<${Button} size="sm" kind="ghost" icon="x" onClick=${onClearSearch}>Clear</${Button}>
						<${Button} size="sm" kind="ghost" icon="film" onClick=${() => navigate(href.youtubeShorts())}>Search Shorts</${Button}>
					</div>`
				: html`<div class="yt-tabs">
						${FEED_TABS.map(([id, label]) => html`<button key=${id} class=${cx('yt-tab', tab === id && 'on')} onClick=${() => { setTab(id); setActiveChip(null) }}>${label}</button>`)}
					</div>`}
		</div>

		${!searchQuery && tab === 'home' && feed.chips && feed.chips.length > 0 && html`<div class="yt-rec-chips">
			<button type="button" class=${cx('yt-pill', !activeChip && 'on')} onClick=${() => setActiveChip(null)}>All</button>
			${feed.chips.filter((c) => c.label.toLowerCase() !== 'all' && c.token).map((c) => html`<button type="button" key=${c.label} class=${cx('yt-pill', activeChip && activeChip.label === c.label && 'on')} onClick=${() => setActiveChip(c)}>${c.label}</button>`)}
		</div>`}
		${feed.sessionExpired && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>Your YouTube session cookies expired — recommendations are currently signed-out.</span><span class="grow"></span><a class="btn btn-ghost btn-sm" href=${href.settings('youtube')}>Reconnect</a></div>`}
		${feed.error && html`<${ErrorBox} error=${feed.error} />`} 
		${feed.requiresSignIn && html`<${Empty} icon="user" title=${'Sign in to view ' + ((FEED_TABS.find((x) => x[0] === tab) || [])[1] || 'this feed')} action=${html`<a class="btn btn-primary btn-sm" href=${href.settings('youtube')}>Sign in to YouTube</a>`}>
			Connect your YouTube session in Settings → YouTube to load your Recommended feed, Subscriptions, Watch Later, Liked videos, and History.
		</${Empty}>`}

		${!feed.requiresSignIn && feed.shorts.length > 0 && html`<section class="yt-shelf">
			<div class="row yt-shelf-h">
				<span class="eyebrow"><${Icon} name="film" size=${12} /> Shorts</span>
				<span class="grow"></span>
				<a class="btn btn-ghost btn-sm" href=${href.youtubeShorts()}>Open Shorts feed →</a>
			</div>
			<div class="yt-shorts-shelf">
				${feed.shorts.slice(0, 10).map((s) => html`<button key=${s.id} class="yt-short-card" onClick=${() => navigate(href.youtubeShorts(s.id))}>
					<div class="yt-short-thumb-wrap">
						<img class="yt-short-thumb" src=${s.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
						<span class="yt-short-badge"><${Icon} name="film" size=${11} /></span>
					</div>
					<div class="yt-short-ctitle">${s.title || 'Short'}</div>
					${s.views && html`<div class="yt-short-csub muted xs">${s.views}</div>`}
				</button>`)}
			</div>
		</section>`}

		${feed.loading && feed.items.length === 0 && !feed.requiresSignIn && html`<${Loading} label="Loading YouTube…" />`}
		${!feed.loading && !feed.requiresSignIn && !feed.error && feed.items.length === 0 && html`<${Empty} icon="youtube" title="No videos found">Try searching or pasting a YouTube URL above.</${Empty}>`}

		${feed.items.length > 0 && html`<div class="yt-grid">
			${feed.items.map((it) => html`<div key=${it.id} class=${cx('yt-card', watchId === it.id && 'active')}>
				<button class="yt-card-click" onClick=${() => openItem(it)}>
					<div class="yt-thumb-wrap">
						<img class="yt-thumb" src=${it.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
						${it.duration && html`<span class="yt-dur">${it.duration}</span>`}
					</div>
					<div class="yt-card-body">
						<div class="yt-card-title">${it.title || it.id}</div>
						${it.channel && html`<div class="yt-card-ch">${it.channel}</div>`}
						<div class="yt-card-meta">${[it.views, it.published].filter(Boolean).join(' · ')}</div>
					</div>
				</button>
				<button class="yt-q-btn" title="Add to queue" onClick=${(e) => { e.stopPropagation(); addToQueue(it) }}><${Icon} name="plus" size=${14} /></button>
			</div>`)}
		</div>`}

		${feed.continuation && !searchQuery && html`<div class="yt-more"><${Button} kind="default" size="sm" loading=${feed.loading} onClick=${loadMore}>Load more</${Button}></div>`}
	</div>`
}

// ---------------------------------------------------------------- Shorts view (Full Page)

const FALLBACK_TOPICS = [
	{ id: 'for_you', label: 'For You', kind: 'for_you' },
	{ id: 'coding', label: 'Coding', kind: 'topic' },
	{ id: 'tech', label: 'Tech', kind: 'topic' },
	{ id: 'gaming', label: 'Gaming', kind: 'topic' },
	{ id: 'music', label: 'Music', kind: 'topic' },
]

/** Load personalized YouTube recommendation categories (For You, Subscriptions, YT Home chips + user's custom topics). */
function useShortsCategories(yt) {
	const [serverCats, setServerCats] = useState(null)
	const [sessionExpired, setSessionExpired] = useState(false)
	const [customTopics, setCustomTopics] = useState(() => YT.readCustomTopics())

	useEffect(() => {
		const ac = new AbortController()
		YT.loadCategories(ac.signal).then((d) => {
			if (ac.signal.aborted) return
			setSessionExpired(!!d.sessionExpired)
			if (Array.isArray(d.categories) && d.categories.length > 0) setServerCats(d.categories)
		}, () => {})
		return () => ac.abort()
	}, [yt && yt.cookieConnected])

	const categories = useMemo(() => {
		const base = serverCats && serverCats.length > 1 ? serverCats : FALLBACK_TOPICS
		const seen = new Set(base.map((c) => c.label.toLowerCase()))
		const custom = customTopics
			.filter((t) => !seen.has(t.toLowerCase()))
			.map((t) => ({ id: 'custom:' + t, label: t, kind: 'custom' }))
		return [...base, ...custom]
	}, [serverCats, customTopics])

	const addTopic = useCallback((label) => {
		const v = String(label || '').trim()
		if (!v) return null
		setCustomTopics((prev) => YT.saveCustomTopics([...prev, v]))
		return 'custom:' + v
	}, [])

	const removeTopic = useCallback((label) => {
		setCustomTopics((prev) => YT.saveCustomTopics(prev.filter((x) => x.toLowerCase() !== String(label || '').toLowerCase())))
	}, [])

	return { categories, sessionExpired, addTopic, removeTopic }
}

function ShortsView({ seedId, searchQuery, onClearSearch, prefs, setPref, locked, yt }) {
	const { categories, sessionExpired, addTopic, removeTopic } = useShortsCategories(yt)
	const sh = useStore((s) => (s.ytPlay && s.ytPlay.shorts) || { items: [], index: 0, continuation: null, catId: 'for_you', query: '', seedId: null, time: 0 })
	const items = sh.items || []
	const index = Math.min(Math.max(0, sh.index || 0), Math.max(0, items.length - 1))
	const continuation = sh.continuation || null
	const catId = sh.catId || 'for_you'
	const setCatId = useCallback((id) => YT.patchYtShorts({ catId: id, time: 0 }), [])
	const setIndex = useCallback((v) => YT.patchYtShorts((s) => ({ index: typeof v === 'function' ? v(s.index || 0) : v, time: 0 })), [])
	const [loading, setLoading] = useState(false)
	const [loadingMore, setLoadingMore] = useState(false)
	const [err, setErr] = useState(null)
	const [trans, setTrans] = useState({ dir: '', seq: 0 })
	const [commentsOpen, setCommentsOpen] = useState(false)
	const [pendingAdvance, setPendingAdvance] = useState(false)
	const playerCtrl = useRef(null)
	const wheelAtRef = useRef(0)
	const touchYRef = useRef(null)
	const skipTimerRef = useRef(null)

	const activeCat = categories.find((c) => c.id === catId) || categories[0] || { id: 'for_you', label: 'For You', kind: 'for_you' }
	const activeQuery = searchQuery || (activeCat.kind === 'topic' || activeCat.kind === 'custom' || activeCat.kind === 'chip' ? activeCat.label : '')
	const activeToken = !searchQuery && activeCat.kind === 'chip' ? (activeCat.token || '') : ''
	const activeSource = !searchQuery && activeCat.kind === 'subscriptions' ? 'subscriptions' : ''
	const feedKey = (activeQuery || activeSource || 'for_you') + '|' + (seedId || '')

	const fetchBatch = useCallback(async ({ reset = false, cont = '', seed = '', q = '', token = '', source = '', key = '' } = {}) => {
		if (reset) { setLoading(true); setErr(null) } else setLoadingMore(true)
		try {
			const d = await YT.loadShorts({ continuation: cont, seed, q, token, source })
			const incoming = d.items || []
			if (reset) YT.patchYtShorts({ items: incoming, index: 0, continuation: d.continuation || null, query: key, seedId: seed || null, time: 0 })
			else YT.patchYtShorts((prev) => {
				const list = prev.items || []
				const seen = new Set(list.map((x) => x.id))
				return { items: [...list, ...incoming.filter((x) => !seen.has(x.id))], continuation: d.continuation || null }
			})
		} catch (e) { if (reset) setErr(e) } finally { if (reset) setLoading(false); else setLoadingMore(false) }
	}, [])

	// Reuse existing Shorts queue & exact index across Side Panel <-> Main Viewer and close/reopen!
	useEffect(() => {
		if (items.length > 0 && sh.query === feedKey) return
		if (seedId && items.length > 0) {
			const existingIdx = items.findIndex((x) => x.id === seedId)
			if (existingIdx >= 0) { YT.patchYtShorts({ index: existingIdx, query: feedKey }); return }
		}
		fetchBatch({ reset: true, seed: (activeQuery || activeSource) ? '' : (seedId || ''), q: activeQuery, token: activeToken, source: activeSource, key: feedKey })
	}, [feedKey, activeToken, activeSource, seedId, fetchBatch])
	useEffect(() => {
		if (loading || loadingMore) return
		if (YT.needsShortsPrefetch(index, items.length, !!continuation) && !activeQuery) fetchBatch({ reset: false, cont: continuation })
	}, [index, items.length, continuation, loading, loadingMore, activeQuery, fetchBatch])

	const stepTo = useCallback((nextIdx, dir) => {
		setTrans((t) => ({ dir, seq: t.seq + 1 }))
		setIndex(nextIdx)
		setCommentsOpen(false)
	}, [])

	useEffect(() => {
		if (!pendingAdvance) return
		if (index + 1 < items.length) { setPendingAdvance(false); if (!locked) stepTo(Math.min(items.length - 1, index + 1), 'up') }
	}, [pendingAdvance, items.length, index, locked, stepTo])

	const goNext = useCallback(() => {
		if (index + 1 < items.length) stepTo(Math.min(items.length - 1, index + 1), 'up')
		else if (continuation && !loadingMore && !activeQuery) { setPendingAdvance(true); fetchBatch({ reset: false, cont: continuation }) }
	}, [index, items.length, continuation, loadingMore, activeQuery, fetchBatch, stepTo])

	const goPrev = useCallback(() => { if (index > 0) stepTo(Math.max(0, index - 1), 'down') }, [index, stepTo])

	useEffect(() => {
		if (!trans.dir) return
		const t = setTimeout(() => setTrans((x) => ({ ...x, dir: '' })), 360)
		return () => clearTimeout(t)
	}, [trans.seq])

	const cur = items[index] || null
	const [shortMeta, patchShortVideo] = useVideoMeta(cur && cur.id)
	const actions = useVideoActions(cur && cur.id, shortMeta.video, patchShortVideo, yt)

	const onShortEnded = useCallback(() => {
		const d = YT.nextShortAfterEnd({ index, total: items.length, autoScroll: prefs.autoScroll, locked })
		if (d.action === 'pause') return
		if (d.action === 'advance') stepTo(d.nextIndex, 'up')
		else if (d.action === 'loadMore') {
			if (continuation && !activeQuery) { setPendingAdvance(true); fetchBatch({ reset: false, cont: continuation }) }
			else if (items.length > 1) stepTo(0, 'up')
			else playerCtrl.current && playerCtrl.current.replay()
		} else if (d.action === 'loop') playerCtrl.current && playerCtrl.current.replay()
	}, [index, items.length, prefs.autoScroll, locked, continuation, activeQuery, fetchBatch, stepTo])

	const onEmbedError = useCallback((e) => {
		clearTimeout(skipTimerRef.current)
		if (prefs.autoScroll && !locked && (e.code === 101 || e.code === 150) && index + 1 < items.length) {
			toast('Skipped Short (embedding disabled)', 'info', 1800)
			skipTimerRef.current = setTimeout(() => goNext(), 1200)
		}
	}, [prefs.autoScroll, locked, index, items.length, goNext])
	useEffect(() => () => clearTimeout(skipTimerRef.current), [])

	useEffect(() => {
		const onCmd = (e) => {
			const cmd = e.detail && e.detail.cmd
			if (cmd === 'skip') goNext()
			else if (cmd === 'prev') goPrev()
			else if (cmd === 'toggle') playerCtrl.current && playerCtrl.current.toggle()
		}
		document.addEventListener('fleet:yt-cmd', onCmd)
		return () => document.removeEventListener('fleet:yt-cmd', onCmd)
	}, [goNext, goPrev])

	useEffect(() => {
		const onKey = (e) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return
			const t = e.target
			if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return
			if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); goNext() }
			else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); goPrev() }
			else if (e.key === ' ') { e.preventDefault(); playerCtrl.current && playerCtrl.current.toggle() }
			else if (e.key === 'l') { e.preventDefault(); actions.toggleLike() }
			else if (e.key === 'c') { e.preventDefault(); setCommentsOpen((v) => !v) }
			else if (e.key === 'a') { e.preventDefault(); setPref('autoScroll', !prefs.autoScroll); toast('Shorts auto-scroll ' + (!prefs.autoScroll ? 'ON' : 'OFF'), 'info', 1500) }
			else if (e.key === 'w') { e.preventDefault(); setPref('workMode', !prefs.workMode); toast('Work Mode ' + (!prefs.workMode ? 'ON' : 'OFF'), 'info', 1500) }
			else if (e.key === 'm') { e.preventDefault(); setPref('muted', !prefs.muted) }
		}
		addEventListener('keydown', onKey)
		return () => removeEventListener('keydown', onKey)
	}, [goNext, goPrev, prefs.autoScroll, prefs.workMode, prefs.muted, setPref, actions.toggleLike])

	const onWheel = (e) => {
		if (Math.abs(e.deltaY) < 28) return
		const now = Date.now()
		if (now - wheelAtRef.current < 460) return
		wheelAtRef.current = now
		if (e.deltaY > 0) goNext(); else goPrev()
	}
	const onTouchStart = (e) => { touchYRef.current = e.touches && e.touches[0] ? e.touches[0].clientY : null }
	const onTouchEnd = (e) => {
		if (touchYRef.current == null) return
		const endY = e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : null
		const dy = endY == null ? 0 : touchYRef.current - endY
		touchYRef.current = null
		if (Math.abs(dy) < 46) return
		if (dy > 0) goNext(); else goPrev()
	}

	const sv = shortMeta.video
	const skipKey = YT.readSkipKey()

	return html`<div class="yt-shorts-wrap">
		<div class="yt-shorts-toolbar">
			<div class="yt-topics">
				${searchQuery
					? html`<span class="chip tone-accent"><${Icon} name="search" size=${11} />${searchQuery}<button class="yt-chip-x" onClick=${onClearSearch}><${Icon} name="x" size=${11} /></button></span>`
					: html`${categories.map((c) => html`<button key=${c.id} class=${cx('yt-tab', activeCat.id === c.id && 'on')} onClick=${() => setCatId(c.id)}>${c.label}${c.kind === 'custom' && html`<span class="yt-chip-x" title="Remove custom topic" onClick=${(e) => { e.stopPropagation(); removeTopic(c.label); if (activeCat.id === c.id) setCatId('for_you') }}>×</span>`}</button>`)}
						<button type="button" class="yt-tab" title="Pin a custom Shorts category" onClick=${() => { const t = prompt('Add a custom Shorts category (e.g. AI, osu, Rust, F1):'); if (t && t.trim()) { const id = addTopic(t); if (id) setCatId(id) } }}>+ Topic</button>`}
			</div>
			<span class="grow"></span>
			<label class="toggle sm" title="Automatically advance to the next Short when this one finishes (A)">
				<input type="checkbox" checked=${!!prefs.autoScroll} onChange=${(e) => setPref('autoScroll', e.currentTarget.checked)} />
				<span class="toggle-track"><span class="toggle-thumb"></span></span>
				<span class="toggle-label">Auto-scroll</span>
			</label>
			<${Button} size="sm" kind="ghost" icon="refresh" onClick=${() => fetchBatch({ reset: true, q: activeQuery })} title="Refresh Shorts feed" />
		</div>

		${sessionExpired && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>YouTube session cookies expired — reconnect to load your personalized recommendation categories.</span><span class="grow"></span><a class="btn btn-ghost btn-sm" href=${href.settings('youtube')}>Reconnect</a></div>`}
		${err && html`<${ErrorBox} error=${err} onRetry=${() => fetchBatch({ reset: true, q: activeQuery, token: activeToken, source: activeSource })} />`}
		${loading && !items.length && html`<${Loading} label="Loading Shorts…" />`}

		${cur && html`<div class="yt-shorts-layout">
			<div class="yt-shorts-center" onWheel=${onWheel} onTouchStart=${onTouchStart} onTouchEnd=${onTouchEnd}>
				<div class=${cx('yt-short-frame', trans.dir && 'enter-' + trans.dir)}>
					<${YouTubeEmbed}
						videoId=${cur.id}
						startSeconds=${sh.time || 0}
						onTimeUpdate=${(t) => YT.patchYtShorts({ time: Math.floor(t) })}
						poster=${cur.thumbnail}
						locked=${locked}
						autoResume=${prefs.autoResume}
						autoPlay=${true}
						muted=${prefs.muted}
						onEnded=${onShortEnded}
						onEmbedError=${onEmbedError}
						onDisableWorkMode=${() => setPref('workMode', false)}
						controlsRef=${playerCtrl}
						compactLock=${true}
					/>
					${trans.dir && html`<div class="yt-trans-hud">${trans.dir === 'up' ? 'Next ↓' : 'Prev ↑'}</div>`}
				</div>
				<div class="yt-short-controls">
					<button class=${cx('yt-sc-btn', actions.likeStatus === 'LIKE' && 'on')} onClick=${actions.toggleLike} title="Like (L)">
						<${Icon} name="thumbsUp" size=${18} />
						<span class="yt-sc-lbl">${(sv && sv.likeCount) || 'Like'}</span>
					</button>
					<button class=${cx('yt-sc-btn', actions.likeStatus === 'DISLIKE' && 'on')} onClick=${actions.toggleDislike} title="Dislike">
						<${Icon} name="thumbsDown" size=${18} />
					</button>
					<button class=${cx('yt-sc-btn', commentsOpen && 'on')} onClick=${() => setCommentsOpen((v) => !v)} title="Comments (C)">
						<${Icon} name="message" size=${18} />
						<span class="yt-sc-lbl">${(sv && sv.commentCount) || 'Chat'}</span>
					</button>
					<button class=${cx('yt-sc-btn', actions.saved && 'on')} onClick=${actions.toggleWatchLater} title="Save to Watch Later">
						<${Icon} name="bookmark" size=${17} />
						<span class="yt-sc-lbl">${actions.saved ? 'Saved' : 'Save'}</span>
					</button>
					<div class="yt-sc-sep"></div>
					<button class="yt-sc-btn" disabled=${index <= 0} onClick=${goPrev} title="Previous Short (↑ or [)"><${Icon} name="chevUp" size=${19} /></button>
					<div class="yt-sc-count mono">${index + 1}/${items.length}${continuation ? '+' : ''}</div>
					<button class="yt-sc-btn" disabled=${index + 1 >= items.length && !continuation} onClick=${goNext} title=${'Skip Short (↓, ' + skipKey + ', or Alt+])'}><${Icon} name="chevD" size=${19} /></button>
					<div class="yt-sc-sep"></div>
					<button class=${cx('yt-sc-btn', prefs.autoScroll && 'on')} onClick=${() => setPref('autoScroll', !prefs.autoScroll)} title="Auto-scroll (A)">
						<${Icon} name="skipFwd" size=${16} /><span class="yt-sc-lbl">${prefs.autoScroll ? 'Auto' : 'Loop'}</span>
					</button>
					<button class=${cx('yt-sc-btn', prefs.muted && 'on')} onClick=${() => setPref('muted', !prefs.muted)} title="Mute (M)">
						<${Icon} name=${prefs.muted ? 'volumeX' : 'volume2'} size=${16} />
					</button>
					<${Ext} class="yt-sc-btn" href=${'https://www.youtube.com/shorts/' + encodeURIComponent(cur.id)} title="Open on YouTube"><${Icon} name="external" size=${15} /></${Ext}>
				</div>
			</div>

			<aside class="card flush yt-shorts-rail">
				${commentsOpen
					? html`<${CommentsPanel} videoId=${cur.id} initialToken=${sv && sv.commentsToken} initialParams=${sv && sv.createCommentParams} totalHint=${sv && sv.commentCount} yt=${yt} onClose=${() => setCommentsOpen(false)} />`
					: html`<div class="yt-rail-h">
							<div class="yt-ch-block sm">
								${sv && sv.channelAvatar && html`<img class="yt-ch-av sm" src=${sv.channelAvatar} alt="" referrerpolicy="no-referrer" />`}
								<div class="yt-ch-text">
									<div class="yt-short-now-title">${(sv && sv.title) || cur.title || ('Short · ' + cur.id)}</div>
									<div class="muted xs">${[(sv && sv.channel) || cur.channel, (sv && sv.views) || cur.views].filter(Boolean).join(' · ')}</div>
								</div>
								${sv && sv.channelId && html`<button type="button" class=${cx('yt-sub-btn sm', actions.subscribed && 'subbed')} onClick=${actions.toggleSubscribe}>${actions.subscribed ? 'Subbed' : 'Sub'}</button>`}
							</div>
						</div>
						<div class="yt-rail-list">
							${items.map((it, i) => html`<button key=${it.id} class=${cx('yt-srail-item', i === index && 'active')} onClick=${() => stepTo(i, i > index ? 'up' : 'down')}>
								<span class="yt-srail-idx mono">${i + 1}</span>
								<img class="yt-srail-thumb" src=${it.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
								<span class="yt-rmain"><span class="yt-rtitle">${it.title || it.id}</span><span class="yt-rsub">${[it.channel, it.views].filter(Boolean).join(' · ') || 'Short'}</span></span>
							</button>`)}
							${continuation && !activeQuery && html`<div class="yt-pad"><${Button} size="sm" kind="ghost" loading=${loadingMore} onClick=${() => fetchBatch({ reset: false, cont: continuation })}>Load more Shorts</${Button}></div>`}
						</div>
						<div class="yt-shorts-keys muted xs">
							<kbd>${skipKey}</kbd>/<kbd>Alt+]</kbd> skip · <kbd>L</kbd> like · <kbd>C</kbd> comments · <kbd>A</kbd> auto · <kbd>W</kbd> work mode
						</div>`}
			</aside>
		</div>`}
	</div>`
}

// ---------------------------------------------------------------- Settings > YouTube

export function YouTubeSettings() {
	const yt = useStore((s) => s.youtube)
	const [prefs, setPref] = useYtPrefs()
	const [cookieInput, setCookieInput] = useState('')
	const [authUser, setAuthUser] = useState((yt && yt.authUser) || '')
	const [cid, setCid] = useState((yt && yt.clientId) || '')
	const [csec, setCsec] = useState('')
	const [skipKey, setSkipKey] = useState(() => YT.readSkipKey())
	const [busySession, setBusySession] = useState(false)
	const [sessionErr, setSessionErr] = useState(null)

	useEffect(() => { if (!yt) YT.youtubeDoc().catch(() => {}) }, [])
	useEffect(() => {
		if (yt && yt.clientId != null) setCid(yt.clientId || '')
		if (yt && yt.authUser != null && yt.cookieConnected) setAuthUser(yt.authUser || '0')
	}, [yt && yt.clientId, yt && yt.authUser, yt && yt.cookieConnected])

	const saveSession = async () => {
		if (!cookieInput.trim()) return
		setBusySession(true)
		setSessionErr(null)
		try {
			const d = await YT.saveYouTubeSession({ raw: cookieInput, ...(authUser.trim() ? { authUser: authUser.trim() } : {}) })
			setCookieInput('')
			toast('YouTube connected' + (d && d.hasPremium ? ' · YouTube Premium detected' : ''), 'ok')
		} catch (e) {
			const msg = (e && e.message) || 'Could not verify YouTube session'
			setSessionErr(msg)
			toast(msg, 'error')
		} finally {
			setBusySession(false)
		}
	}

	const dirtyOauth = cid.trim() !== ((yt && yt.clientId) || '') || csec.trim().length > 0

	return html`<div class="settings-form">
		<${Section} title="1. Connect your YouTube account (Recommended feed, Likes, Comments, Subscriptions & Watch Later)">
			${yt && yt.cookieConnected
				? html`<div class="row wrap">
						${yt.cookieAccount && yt.cookieAccount.image && html`<img class="sp-avatar lg" src=${yt.cookieAccount.image} alt="" referrerpolicy="no-referrer" />`}
						<div>
							<b>${(yt.cookieAccount && yt.cookieAccount.name) || 'Connected'}</b>
							${yt.cookieAccount && yt.cookieAccount.handle && html` <span class="muted sm">${yt.cookieAccount.handle}</span>`}
							${yt.hasPremium && html` <span class="yt-prem-badge">YouTube Premium</span>`}
							<div class="muted sm">Recommended Home, personalized Shorts, Subscriptions, Watch Later, Liked, History, Liking, Commenting & Subscribing are active (account slot <code>${yt.authUser || '0'}</code>). Cookies stay private in <code>fleet.db</code>.</div>
						</div>
						<span class="grow"></span>
						<${AsyncButton} kind="danger-ghost" size="sm" onClick=${() => YT.clearYouTubeSession().then(() => toast('YouTube session disconnected', 'ok'))}>Disconnect</${AsyncButton}>
					</div>`
				: html`<p class="muted sm">Connect your YouTube session in 15 seconds — no Google Cloud app needed. Works with <b>Windows Copy as cURL (cmd)</b>, <b>macOS/Linux Copy as cURL (bash)</b>, <b>PowerShell</b>, <b>Copy as fetch</b>, <b>DevTools Request Headers</b>, <b>Cookie-Editor JSON</b>, or <b>cookies.txt</b>.</p>`}
			${sessionErr && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${sessionErr}</span></div>`}
			<ol class="steps">
				<li>Open <${Ext} href="https://www.youtube.com">youtube.com</${Ext}> signed into your YouTube Premium account, then open DevTools (<code>F12</code>) → <b>Network</b> tab and refresh.</li>
				<li>Right-click any <code>youtube.com</code> request (for example <code>browse</code> or <code>www.youtube.com</code>) → <b>Copy</b> → <b>Copy as cURL</b> (cmd or bash — both work!) or export with Cookie-Editor.</li>
				<li>Paste below and click <b>Connect YouTube</b>. The hub auto-detects your account slot and verifies live.</li>
			</ol>
			<${Field} label="Paste Copy as cURL (cmd/bash), PowerShell, fetch, Request Headers, Cookie-Editor JSON, or cookies.txt">
				<textarea class="input mono" rows="3" value=${cookieInput} onInput=${(e) => setCookieInput(e.currentTarget.value)} placeholder="curl &quot;https://www.youtube.com/...&quot; -b &quot;SAPISID=...; SID=...&quot;" spellcheck="false"></textarea>
			</${Field}>
			<div class="row wrap">
				<${Field} label="Account slot (blank = auto-detect 0/1/2)">
					<input class="input sm" style=${{ width: '96px' }} value=${authUser} onInput=${(e) => setAuthUser(e.currentTarget.value)} placeholder="auto" />
				</${Field}>
				<span class="grow"></span>
				<${Button} kind="primary" size="sm" loading=${busySession} disabled=${!cookieInput.trim()} onClick=${saveSession}>Connect YouTube</${Button}>
			</div>
		</${Section}>

		<${Section} title="2. Ad-free YouTube Premium in the embedded player">
			<p class="muted sm">The player embeds YouTube’s official <code>www.youtube.com</code> player, which uses this browser’s own YouTube session for <b>ad-free Premium playback</b> and watch history sync.</p>
			<div class="row wrap">
				<${Ext} class="btn btn-default btn-sm" href=${YT.YOUTUBE_SIGNIN_URL}><${Icon} name="external" size=${14} /><span>Open YouTube Sign-In in this browser</span></${Ext}>
				<${Button} kind="ghost" size="sm" icon="panel" onClick=${() => YT.openYouTubeDock({ tab: 'shorts' })}>Open YouTube side panel</${Button}>
			</div>
			<p class="muted xs">Tip: If ads still appear while signed into YouTube Premium in this browser, allow third-party cookies / disable tracking shields for this site and <code>youtube.com</code> (required in Safari, Firefox, and Brave so the embedded player sees your Premium cookie).</p>
		</${Section}>

		<${Section} title="Playback, Work Mode & Skip Keybind">
			<div class="stack">
				<${Toggle} checked=${!!prefs.workMode} onChange=${(v) => setPref('workMode', v)} label="Work Mode — pause videos & Shorts and block starting unless at least one agent is running" />
				<${Toggle} checked=${!!prefs.autoResume} onChange=${(v) => setPref('autoResume', v)} label="Auto-resume playback when an agent starts (only if Work Mode paused it)" />
				<${Toggle} checked=${!!prefs.autoScroll} onChange=${(v) => setPref('autoScroll', v)} label="Shorts Auto-Scroll — automatically advance to the next Short when one finishes" />
				<${Toggle} checked=${!!prefs.autoplayNext} onChange=${(v) => setPref('autoplayNext', v)} label="Autoplay next video from Queue / Up Next" />
				<${Field} label="Skip keybind (works when not typing; Alt+] / Alt+[ / Alt+P always work globally even while typing in chat)">
					<div class="row">
						<input class="input sm mono" style=${{ width: '90px' }} value=${skipKey} onInput=${(e) => { const v = e.currentTarget.value.slice(-1); setSkipKey(v); YT.writeSkipKey(v) }} />
						<span class="muted xs">Default: <code>]</code> (Previous: <code>[</code>, Global skip: <code>Alt+]</code>, Global play/pause: <code>Alt+P</code>)</span>
					</div>
				</${Field}>
			</div>
		</${Section}>

		<details class="yt-adv card">
			<summary>Advanced: Google Cloud OAuth 2.0 (optional)</summary>
			<div class="yt-adv-body">
				${yt && yt.oauthConnected
					? html`<div class="row wrap">
							${yt.oauthAccount && yt.oauthAccount.image && html`<img class="sp-avatar lg" src=${yt.oauthAccount.image} alt="" referrerpolicy="no-referrer" />`}
							<div><b>${(yt.oauthAccount && yt.oauthAccount.name) || 'Google connected'}</b><div class="muted sm">Signed in via Google OAuth.</div></div>
							<span class="grow"></span>
							<${AsyncButton} kind="ghost" size="sm" icon="refresh" onClick=${YT.connectGoogle}>Sign in again</${AsyncButton}>
							<${AsyncButton} kind="danger-ghost" size="sm" onClick=${() => YT.disconnectYouTube(false).then(() => toast('Google OAuth disconnected', 'ok'))}>Disconnect</${AsyncButton}>
						</div>`
					: html`<p class="muted sm">Optional: if you have your own Google Cloud OAuth Web client, configure it below for OAuth-based Liked videos and video rating.</p>`}
				${yt && yt.error && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${yt.error}</span></div>`}
				${yt && yt.redirectUri && html`<${Field} label="Authorized redirect URI"><div class="row"><code class="mono sm">${yt.redirectUri}</code><${CopyButton} text=${yt.redirectUri} /></div></${Field}>`}
				<div class="row wrap">
					<${Field} label="Client ID"><input class="input sp-cid" value=${cid} onInput=${(e) => setCid(e.currentTarget.value)} placeholder="xxxx.apps.googleusercontent.com" spellcheck="false" /></${Field}>
					<${Field} label=${yt && yt.hasClientSecret ? 'Client Secret (saved)' : 'Client Secret'}><input class="input sp-cid" type="password" value=${csec} onInput=${(e) => setCsec(e.currentTarget.value)} placeholder="GOCSPX-…" autocomplete="off" /></${Field}>
				</div>
				<div class="row wrap">
					<${AsyncButton} kind="default" size="sm" disabled=${!dirtyOauth} onClick=${async () => { await YT.saveOauthConfig({ clientId: cid.trim(), clientSecret: csec.trim() ? csec.trim() : undefined }); setCsec(''); toast('Saved OAuth config', 'ok') }}>Save OAuth config</${AsyncButton}>
					${yt && yt.configured && html`<${AsyncButton} kind="primary" size="sm" onClick=${YT.connectGoogle}>Sign in with Google</${AsyncButton}>`}
				</div>
			</div>
		</details>
	</div>`
}

// ---------------------------------------------------------------- Topbar quick toggle

export function YouTubeTopbarButton({ route }) {
	const dock = useStore((s) => s.ui.ytDock)
	const prefs = useStore((s) => s.ui.yt)
	const running = useRunningAgents()
	const open = !!(dock && dock.open && route.name !== 'youtube')
	const playing = !!(dock && dock.playing && open)
	const locked = YT.isPlaybackBlocked(prefs && prefs.workMode, running.count)
	const onClick = () => {
		if (route.name === 'youtube') {
			YT.openYouTubeDock({ tab: route.params && route.params.mode === 'shorts' ? 'shorts' : 'videos' })
			if (history.length > 1) history.back(); else navigate(href.overview())
			return
		}
		YT.toggleYouTubeDock()
	}
	const title = open
		? (locked ? 'YouTube side panel open (Work Mode paused — 0 running)' : 'Hide YouTube side panel (Mod+Shift+Y)')
		: 'Open YouTube & Shorts side panel (Mod+Shift+Y)'
	return html`<button type="button" class=${cx('tb-btn', 'tb-yt', open && 'active', playing && 'playing', open && locked && 'locked')} onClick=${onClick} title=${title} aria-label="YouTube" aria-pressed=${open ? 'true' : 'false'}>
		<${Icon} name="youtube" size=${17} />
		${open && locked ? html`<span class="tb-yt-dot warn"></span>` : playing ? html`<span class="tb-yt-dot live"></span>` : null}
	</button>`
}

// ---------------------------------------------------------------- App-wide persistent YouTube Side Panel / PiP / Mini Bar

export function YouTubeDock({ route }) {
	const dock = useStore((s) => s.ui.ytDock)
	const wbOpen = useStore((s) => s.ui.wbOpen)
	const yt = useStore((s) => s.youtube)
	const running = useRunningAgents()
	const [prefs, setPref] = useYtPrefs()
	const [input, setInput] = useState('')
	const [searchQuery, setSearchQuery] = useState('')
	const [searchOpen, setSearchOpen] = useState(false)
	const [floatPos, setFloatPos] = useState(null)
	const [nowTitle, setNowTitle] = useState('')
	const dockRef = useRef(null)
	const searchInputRef = useRef(null)
	const activeCtrlRef = useRef(null)
	const activeNextRef = useRef(null)
	const activePrevRef = useRef(null)
	const prevLayoutRef = useRef('dock')
	const autoFloatedRef = useRef(false)

	const visible = !!(dock && dock.open && route.name !== 'youtube')
	const layout = (dock && dock.layout) || 'dock'
	const tab = (dock && dock.tab) || 'shorts'
	const width = (dock && dock.width) || 390
	const locked = YT.isPlaybackBlocked(prefs.workMode, running.count)
	const isSessionRoute = route.name === 'session' || route.name === 'harness-thread'

	useEffect(() => { if (visible && !yt) YT.youtubeDoc().catch(() => {}) }, [visible])
	useEffect(() => { if (layout !== 'mini') prevLayoutRef.current = layout }, [layout])

	useEffect(() => {
		if (!visible) return
		const narrow = typeof innerWidth !== 'undefined' && innerWidth < 1680
		if (isSessionRoute && wbOpen && layout === 'dock' && narrow) {
			autoFloatedRef.current = true
			YT.setYouTubeDock({ layout: 'float' })
		} else if ((!wbOpen || !isSessionRoute) && autoFloatedRef.current && layout === 'float') {
			autoFloatedRef.current = false
			YT.setYouTubeDock({ layout: 'dock' })
		}
	}, [visible, wbOpen, isSessionRoute, layout])

	useEffect(() => { if (searchOpen && searchInputRef.current) searchInputRef.current.focus() }, [searchOpen])

	// Global Skip / Prev / Play-Pause command bus listener (works from ANY page or session chat!)
	useEffect(() => {
		if (!visible) return
		const onCmd = (e) => {
			const cmd = e.detail && e.detail.cmd
			if (cmd === 'skip') activeNextRef.current && activeNextRef.current()
			else if (cmd === 'prev') activePrevRef.current && activePrevRef.current()
			else if (cmd === 'toggle') activeCtrlRef.current && activeCtrlRef.current.toggle()
		}
		document.addEventListener('fleet:yt-cmd', onCmd)
		return () => document.removeEventListener('fleet:yt-cmd', onCmd)
	}, [visible])

	if (!visible) return null

	const submitInput = (e) => {
		e && e.preventDefault()
		const raw = input.trim()
		if (!raw) { setSearchQuery(''); return }
		const parsed = YT.parseYouTubeInput(raw)
		if (parsed) {
			setInput('')
			setSearchQuery('')
			setSearchOpen(false)
			if (parsed.isShort) YT.setYouTubeDock({ tab: 'shorts', shortSeed: parsed.videoId })
			else YT.setYouTubeDock({ tab: 'videos', videoId: parsed.videoId })
			return
		}
		setSearchQuery(raw)
	}

	const startResize = (e) => {
		e.preventDefault()
		const startX = e.clientX
		const startW = dockRef.current ? dockRef.current.getBoundingClientRect().width : width
		document.body.classList.add('resizing')
		const onMove = (ev) => {
			const w = Math.max(310, Math.min(680, Math.round(startW + (startX - ev.clientX))))
			if (dockRef.current) dockRef.current.style.width = w + 'px'
		}
		const onUp = () => {
			document.body.classList.remove('resizing')
			removeEventListener('pointermove', onMove)
			removeEventListener('pointerup', onUp)
			if (dockRef.current) YT.setYouTubeDock({ width: Math.round(dockRef.current.getBoundingClientRect().width) })
		}
		addEventListener('pointermove', onMove)
		addEventListener('pointerup', onUp)
	}

	const startFloatDrag = (e) => {
		if ((layout !== 'float' && layout !== 'mini') || e.target.closest('button, a, input')) return
		e.preventDefault()
		const el = dockRef.current
		if (!el) return
		const r = el.getBoundingClientRect()
		const dx = e.clientX - r.left
		const dy = e.clientY - r.top
		document.body.classList.add('yt-dragging')
		const onMove = (ev) => {
			const maxL = Math.max(8, innerWidth - r.width - 8)
			const maxT = Math.max(8, innerHeight - r.height - 8)
			setFloatPos({ left: Math.max(8, Math.min(maxL, ev.clientX - dx)), top: Math.max(8, Math.min(maxT, ev.clientY - dy)) })
		}
		const onUp = () => { document.body.classList.remove('yt-dragging'); removeEventListener('pointermove', onMove); removeEventListener('pointerup', onUp) }
		addEventListener('pointermove', onMove)
		addEventListener('pointerup', onUp)
	}

	const ytPlay = useStore((s) => s.ytPlay)
	const activeVideoId = dock.videoId || (ytPlay && ytPlay.videoId) || null
	const miniStyle = (dock && dock.miniStyle) || 'video'
	const canMiniVideo = tab === 'shorts' || (tab === 'videos' && !!activeVideoId)
	const showMiniVideo = layout === 'mini' && miniStyle === 'video' && canMiniVideo

	const expandFull = () => {
		if (tab === 'shorts') navigate(href.youtubeShorts())
		else if (activeVideoId) navigate(href.youtubeWatch(activeVideoId))
		else navigate(href.youtube())
	}

	const isMini = layout === 'mini'
	const isFloat = layout === 'float'
	const style = (isFloat || isMini) && floatPos ? { left: floatPos.left + 'px', top: floatPos.top + 'px', right: 'auto', bottom: 'auto' } : (!isFloat && !isMini ? { width: width + 'px' } : undefined)

	return html`<aside ref=${dockRef} class=${cx('yt-dock', 'mode-' + layout, showMiniVideo && 'mini-video', 'tab-' + tab, locked && 'is-locked')} style=${style} aria-label="YouTube player">
		${layout === 'dock' && html`<div class="yt-dock-resize" onPointerDown=${startResize} title="Drag to resize"></div>`}

		<div class=${cx('yt-dock-shell', isMini && !showMiniVideo && 'is-mini-hidden')}>
			<div class="yt-dock-h" onPointerDown=${startFloatDrag}>
				<span class="yt-logo sm"><${Icon} name="youtube" size=${12} /></span>
				<div class="seg sm yt-dock-seg">
					<button type="button" class=${cx('seg-btn', tab === 'shorts' && 'on')} onClick=${() => YT.setYouTubeDock({ tab: 'shorts' })}>Shorts</button>
					<button type="button" class=${cx('seg-btn', tab === 'videos' && 'on')} onClick=${() => YT.setYouTubeDock({ tab: 'videos' })}>Videos</button>
				</div>
				<button type="button" class=${cx('yt-dock-wm', prefs.workMode && (locked ? 'locked' : 'unlocked'))} onClick=${() => {
					const next = !prefs.workMode
					setPref('workMode', next)
					toast(next ? (running.count > 0 ? 'Work Mode ON (' + running.count + ' running)' : 'Work Mode ON — paused until an agent runs') : 'Work Mode OFF', next && running.count === 0 ? 'warn' : 'info', 2200)
				}} title=${prefs.workMode ? (locked ? 'Work Mode locked (0 agents running)' : 'Work Mode active (' + running.summary + ')') : 'Enable Work Mode (pauses YouTube unless >=1 agent is running)'}>
					<${Icon} name=${locked ? 'lock' : 'shield'} size=${12} />
					<span>${running.count}</span>
				</button>
				<span class="grow"></span>
				<button type="button" class=${cx('yt-dock-ib', (searchOpen || searchQuery) && 'on')} onClick=${() => setSearchOpen((v) => !v)} title="Search YouTube or paste URL"><${Icon} name="search" size=${13} /></button>
				<a class=${cx('yt-dock-ib', !(yt && yt.connected) && 'yt-signin-pulse')} href=${href.settings('youtube')} title=${yt && yt.connected ? ((yt.account && yt.account.name) || 'Signed in') + (yt.hasPremium ? ' · Premium' : '') : 'Sign in to YouTube (Premium, Recommended feed, Likes & Comments)'}>
					${yt && yt.account && yt.account.image ? html`<img class="sp-avatar" src=${yt.account.image} alt="" referrerpolicy="no-referrer" />` : html`<${Icon} name="user" size=${13} />`}
				</a>
				<button type="button" class="yt-dock-ib hide-sm" onClick=${() => { autoFloatedRef.current = false; YT.setYouTubeDock({ layout: isFloat ? 'dock' : 'float' }) }} title=${isFloat ? 'Dock in right side panel' : 'Float as PiP window'}><${Icon} name=${isFloat ? 'panel' : 'copy'} size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${() => YT.setYouTubeDock({ layout: 'mini' })} title="Minimize to mini bar"><${Icon} name="chevD" size=${14} /></button>
				<button type="button" class="yt-dock-ib" onClick=${expandFull} title="Open full YouTube page"><${Icon} name="external" size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${YT.closeYouTubeDock} title="Close YouTube panel"><${Icon} name="x" size=${14} /></button>
			</div>

			${(searchOpen || searchQuery) && html`<form class="yt-dock-search" onSubmit=${submitInput}>
				<div class="search-field yt-search-field sm">
					<${Icon} name="search" size=${13} />
					<input ref=${searchInputRef} type="search" value=${input} onInput=${(e) => setInput(e.currentTarget.value)}
						onKeyDown=${(e) => { if (e.key === 'Escape') { e.stopPropagation(); if (!searchQuery) setSearchOpen(false) } }}
						placeholder=${tab === 'shorts' ? 'Search Shorts or paste URL…' : 'Search YouTube or paste URL…'}
						aria-label="Search YouTube in dock" autocomplete="off" spellcheck="false" />
					${(input || searchQuery) && html`<button type="button" class="yt-clear-btn" title="Clear" onClick=${() => { setInput(''); setSearchQuery(''); setSearchOpen(false) }}><${Icon} name="x" size=${12} /></button>`}
				</div>
			</form>`}

			<div class="yt-dock-body">
				${tab === 'shorts'
					? html`<${DockShorts} seedId=${dock.shortSeed} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} prefs=${prefs} setPref=${setPref} locked=${locked} yt=${yt} onPlaying=${(p) => YT.setYouTubeDock({ playing: p })} onTitle=${setNowTitle} ctrlRef=${activeCtrlRef} nextRef=${activeNextRef} prevRef=${activePrevRef} />`
					: html`<${DockVideos} videoId=${activeVideoId} onSelectVideo=${(id) => { YT.patchYtPlay({ videoId: id, ...(id ? {} : { videoTime: 0 }) }); YT.setYouTubeDock({ videoId: id }) }} onSelectShort=${(id) => YT.setYouTubeDock({ tab: 'shorts', shortSeed: id })} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} prefs=${prefs} setPref=${setPref} locked=${locked} yt=${yt} onPlaying=${(p) => YT.setYouTubeDock({ playing: p })} onTitle=${setNowTitle} ctrlRef=${activeCtrlRef} nextRef=${activeNextRef} prevRef=${activePrevRef} />`}
			</div>
		</div>

		${isMini && html`<div class="yt-mini-bar" onPointerDown=${startFloatDrag}>
			<span class=${cx('yt-mini-dot', locked ? 'warn' : dock.playing && 'live')}></span>
			<button type="button" class="yt-mini-title" onClick=${() => YT.setYouTubeDock({ layout: prevLayoutRef.current || 'dock' })} title="Expand YouTube player">
				<span class="ellipsis">${locked ? 'Work Mode · Paused' : (nowTitle || (tab === 'shorts' ? 'YouTube Shorts' : 'YouTube'))}</span>
			</button>
			<button type="button" class="sp-ib" disabled=${locked} onClick=${() => activeCtrlRef.current && activeCtrlRef.current.toggle()} title="Play / Pause (Alt+P)"><${Icon} name=${dock.playing ? 'pause' : 'play'} size=${14} /></button>
			<button type="button" class="sp-ib" onClick=${() => activeNextRef.current && activeNextRef.current()} title="Skip (Alt+])"><${Icon} name="skipFwd" size=${14} /></button>
			${canMiniVideo && html`<button type="button" class=${cx('sp-ib', showMiniVideo && 'on')} onClick=${() => YT.setYouTubeDock({ miniStyle: showMiniVideo ? 'bar' : 'video' })} title=${showMiniVideo ? 'Collapse to audio-only bar' : 'Show mini video in corner'}><${Icon} name="eye" size=${14} /></button>`}
			<button type="button" class=${cx('sp-ib', prefs.workMode && 'yt-wm-mini-on')} onClick=${() => setPref('workMode', !prefs.workMode)} title=${prefs.workMode ? 'Work Mode ON (' + running.count + ' running)' : 'Enable Work Mode'}><${Icon} name=${locked ? 'lock' : 'shield'} size=${14} /></button>
			<button type="button" class="sp-ib" onClick=${() => YT.setYouTubeDock({ layout: prevLayoutRef.current || 'dock' })} title="Expand"><${Icon} name="chevUp" size=${14} /></button>
			<button type="button" class="sp-ib" onClick=${YT.closeYouTubeDock} title="Close (remembers playback position)"><${Icon} name="x" size=${14} /></button>
		</div>`}
	</aside>`
}

function DockShorts({ seedId, searchQuery, onClearSearch, prefs, setPref, locked, yt, onPlaying, onTitle, ctrlRef, nextRef, prevRef }) {
	const { categories, sessionExpired, addTopic } = useShortsCategories(yt)
	const sh = useStore((s) => (s.ytPlay && s.ytPlay.shorts) || { items: [], index: 0, continuation: null, catId: 'for_you', query: '', seedId: null, time: 0 })
	const items = sh.items || []
	const index = Math.min(Math.max(0, sh.index || 0), Math.max(0, items.length - 1))
	const continuation = sh.continuation || null
	const catId = sh.catId || 'for_you'
	const setCatId = useCallback((id) => YT.patchYtShorts({ catId: id, time: 0 }), [])
	const setIndex = useCallback((v) => YT.patchYtShorts((s) => ({ index: typeof v === 'function' ? v(s.index || 0) : v, time: 0 })), [])
	const [loading, setLoading] = useState(false)
	const [loadingMore, setLoadingMore] = useState(false)
	const [err, setErr] = useState(null)
	const [trans, setTrans] = useState({ dir: '', seq: 0 })
	const [commentsOpen, setCommentsOpen] = useState(false)
	const [pendingAdvance, setPendingAdvance] = useState(false)
	const wheelAtRef = useRef(0)
	const touchYRef = useRef(null)
	const skipTimerRef = useRef(null)

	const activeCat = categories.find((c) => c.id === catId) || categories[0] || { id: 'for_you', label: 'For You', kind: 'for_you' }
	const activeQuery = searchQuery || (activeCat.kind === 'topic' || activeCat.kind === 'custom' || activeCat.kind === 'chip' ? activeCat.label : '')
	const activeToken = !searchQuery && activeCat.kind === 'chip' ? (activeCat.token || '') : ''
	const activeSource = !searchQuery && activeCat.kind === 'subscriptions' ? 'subscriptions' : ''
	const feedKey = (activeQuery || activeSource || 'for_you') + '|' + (seedId || '')

	const fetchBatch = useCallback(async ({ reset = false, cont = '', seed = '', q = '', token = '', source = '', key = '' } = {}) => {
		if (reset) { setLoading(true); setErr(null) } else setLoadingMore(true)
		try {
			const d = await YT.loadShorts({ continuation: cont, seed, q, token, source })
			const incoming = d.items || []
			if (reset) YT.patchYtShorts({ items: incoming, index: 0, continuation: d.continuation || null, query: key, seedId: seed || null, time: 0 })
			else YT.patchYtShorts((prev) => {
				const list = prev.items || []
				const seen = new Set(list.map((x) => x.id))
				return { items: [...list, ...incoming.filter((x) => !seen.has(x.id))], continuation: d.continuation || null }
			})
		} catch (e) { if (reset) setErr(e) } finally { if (reset) setLoading(false); else setLoadingMore(false) }
	}, [])

	useEffect(() => {
		if (items.length > 0 && sh.query === feedKey) return
		if (seedId && items.length > 0) {
			const existingIdx = items.findIndex((x) => x.id === seedId)
			if (existingIdx >= 0) { YT.patchYtShorts({ index: existingIdx, query: feedKey }); return }
		}
		fetchBatch({ reset: true, seed: (activeQuery || activeSource) ? '' : (seedId || ''), q: activeQuery, token: activeToken, source: activeSource, key: feedKey })
	}, [feedKey, activeToken, activeSource, seedId, fetchBatch])
	useEffect(() => {
		if (loading || loadingMore) return
		if (YT.needsShortsPrefetch(index, items.length, !!continuation) && !activeQuery) fetchBatch({ reset: false, cont: continuation })
	}, [index, items.length, continuation, loading, loadingMore, activeQuery, fetchBatch])

	const stepTo = useCallback((nextIdx, dir) => {
		setTrans((t) => ({ dir, seq: t.seq + 1 }))
		setIndex(nextIdx)
		setCommentsOpen(false)
	}, [])

	useEffect(() => {
		if (!pendingAdvance) return
		if (index + 1 < items.length) { setPendingAdvance(false); if (!locked) stepTo(Math.min(items.length - 1, index + 1), 'up') }
	}, [pendingAdvance, items.length, index, locked, stepTo])

	const goNext = useCallback(() => {
		if (index + 1 < items.length) stepTo(Math.min(items.length - 1, index + 1), 'up')
		else if (continuation && !loadingMore && !activeQuery) { setPendingAdvance(true); fetchBatch({ reset: false, cont: continuation }) }
	}, [index, items.length, continuation, loadingMore, activeQuery, fetchBatch, stepTo])
	const goPrev = useCallback(() => { if (index > 0) stepTo(Math.max(0, index - 1), 'down') }, [index, stepTo])

	useEffect(() => { nextRef.current = goNext; prevRef.current = goPrev; return () => { nextRef.current = null; prevRef.current = null } }, [goNext, goPrev, nextRef, prevRef])
	useEffect(() => { if (!trans.dir) return; const t = setTimeout(() => setTrans((x) => ({ ...x, dir: '' })), 360); return () => clearTimeout(t) }, [trans.seq])

	const cur = items[index] || null
	const [shortMeta, patchShortVideo] = useVideoMeta(cur && cur.id)
	const actions = useVideoActions(cur && cur.id, shortMeta.video, patchShortVideo, yt)
	const sv = shortMeta.video
	useEffect(() => { onTitle((sv && sv.title) || (cur && cur.title) || 'YouTube Shorts') }, [sv && sv.title, cur && cur.id, cur && cur.title])

	const onEnded = useCallback(() => {
		const d = YT.nextShortAfterEnd({ index, total: items.length, autoScroll: prefs.autoScroll, locked })
		if (d.action === 'pause') return
		if (d.action === 'advance') stepTo(d.nextIndex, 'up')
		else if (d.action === 'loadMore') {
			if (continuation && !activeQuery) { setPendingAdvance(true); fetchBatch({ reset: false, cont: continuation }) }
			else if (items.length > 1) stepTo(0, 'up')
			else ctrlRef.current && ctrlRef.current.replay()
		} else if (d.action === 'loop') ctrlRef.current && ctrlRef.current.replay()
	}, [index, items.length, prefs.autoScroll, locked, continuation, activeQuery, fetchBatch, ctrlRef, stepTo])

	const onEmbedError = useCallback((e) => {
		clearTimeout(skipTimerRef.current)
		if (prefs.autoScroll && !locked && (e.code === 101 || e.code === 150) && index + 1 < items.length) {
			skipTimerRef.current = setTimeout(() => goNext(), 1200)
		}
	}, [prefs.autoScroll, locked, index, items.length, goNext])
	useEffect(() => () => clearTimeout(skipTimerRef.current), [])

	const onWheel = (e) => {
		if (commentsOpen || Math.abs(e.deltaY) < 28) return
		const now = Date.now()
		if (now - wheelAtRef.current < 460) return
		wheelAtRef.current = now
		if (e.deltaY > 0) goNext(); else goPrev()
	}
	const onTouchStart = (e) => { if (!commentsOpen) touchYRef.current = e.touches && e.touches[0] ? e.touches[0].clientY : null }
	const onTouchEnd = (e) => {
		if (commentsOpen || touchYRef.current == null) return
		const endY = e.changedTouches && e.changedTouches[0] ? e.changedTouches[0].clientY : null
		const dy = endY == null ? 0 : touchYRef.current - endY
		touchYRef.current = null
		if (Math.abs(dy) < 44) return
		if (dy > 0) goNext(); else goPrev()
	}
	const skipKey = YT.readSkipKey()

	return html`<div class="yt-dock-shorts" onWheel=${onWheel} onTouchStart=${onTouchStart} onTouchEnd=${onTouchEnd}>
		${sessionExpired && html`<div class="yt-pad"><div class="notice warn"><${Icon} name="alert" size=${13} /><span>YouTube cookies expired.</span><span class="grow"></span><a class="btn btn-ghost btn-sm" href=${href.settings('youtube')}>Reconnect</a></div></div>`}
		${err && html`<div class="yt-pad"><${ErrorBox} error=${err} onRetry=${() => fetchBatch({ reset: true, q: activeQuery, token: activeToken, source: activeSource, key: feedKey })} /></div>`}
		${loading && !items.length && html`<div class="yt-pad"><${Loading} label="Loading Shorts…" /></div>`}
		${cur && html`<div class="yt-dock-stage-wrap">
			<div class=${cx('yt-dock-stage', trans.dir && 'enter-' + trans.dir)}>
				<${YouTubeEmbed}
					videoId=${cur.id}
					startSeconds=${sh.time || 0}
					onTimeUpdate=${(t) => YT.patchYtShorts({ time: Math.floor(t) })}
					poster=${cur.thumbnail}
					locked=${locked}
					autoResume=${prefs.autoResume}
					autoPlay=${true}
					muted=${prefs.muted}
					onEnded=${onEnded}
					onPlayState=${onPlaying}
					onEmbedError=${onEmbedError}
					onDisableWorkMode=${() => setPref('workMode', false)}
					controlsRef=${ctrlRef}
					compactLock=${true}
				/>
				${trans.dir && html`<div class="yt-trans-hud">${trans.dir === 'up' ? 'Next ↓' : 'Prev ↑'}</div>`}
			</div>
			${!locked && html`<div class="yt-dock-rail-acts">
				<button type="button" class=${cx('yt-float-act', actions.likeStatus === 'LIKE' && 'on')} onClick=${actions.toggleLike} title="Like">
					<${Icon} name="thumbsUp" size=${16} />
					${sv && sv.likeCount && html`<span>${sv.likeCount}</span>`}
				</button>
				<button type="button" class=${cx('yt-float-act', actions.likeStatus === 'DISLIKE' && 'on')} onClick=${actions.toggleDislike} title="Dislike">
					<${Icon} name="thumbsDown" size=${16} />
				</button>
				<button type="button" class=${cx('yt-float-act', commentsOpen && 'on')} onClick=${() => setCommentsOpen((v) => !v)} title="Comments">
					<${Icon} name="message" size=${16} />
					${sv && sv.commentCount && html`<span>${sv.commentCount}</span>`}
				</button>
				<button type="button" class=${cx('yt-float-act', actions.saved && 'on')} onClick=${actions.toggleWatchLater} title="Save to Watch Later">
					<${Icon} name="bookmark" size=${15} />
				</button>
				<button type="button" class="yt-float-act" onClick=${goNext} title=${'Skip (' + skipKey + ' or Alt+])'}>
					<${Icon} name="skipFwd" size=${16} />
				</button>
			</div>`}
			${commentsOpen && html`<div class="yt-dock-comments-drawer">
				<${CommentsPanel} videoId=${cur.id} initialToken=${sv && sv.commentsToken} initialParams=${sv && sv.createCommentParams} totalHint=${sv && sv.commentCount} yt=${yt} onClose=${() => setCommentsOpen(false)} compact />
			</div>`}
		</div>`}
		${cur && html`<div class="yt-dock-scaption">
			<div class="yt-ch-block xs">
				${sv && sv.channelAvatar && html`<img class="yt-ch-av xs" src=${sv.channelAvatar} alt="" referrerpolicy="no-referrer" />`}
				<div class="yt-ch-text">
					<div class="yt-dock-stitle" title=${(sv && sv.title) || cur.title || cur.id}>${(sv && sv.title) || cur.title || ('Short · ' + cur.id)}</div>
					<div class="muted xs ellipsis">${[(sv && sv.channel) || cur.channel, (sv && sv.views) || cur.views].filter(Boolean).join(' · ')}</div>
				</div>
				${sv && sv.channelId && html`<button type="button" class=${cx('yt-sub-btn xs', actions.subscribed && 'subbed')} onClick=${actions.toggleSubscribe}>${actions.subscribed ? 'Subbed' : 'Sub'}</button>`}
			</div>
		</div>`}
		<div class="yt-dock-sfoot">
			${searchQuery
				? html`<span class="chip sm tone-accent"><${Icon} name="search" size=${10} />${searchQuery}<button type="button" class="yt-chip-x" onClick=${onClearSearch}><${Icon} name="x" size=${10} /></button></span>`
				: html`<select class="yt-topic-sel" value=${activeCat.id} onChange=${(e) => {
						const v = e.currentTarget.value
						if (v === '__add__') { const t = prompt('Pin a custom Shorts category:'); if (t && t.trim()) { const id = addTopic(t); if (id) setCatId(id) } return }
						setCatId(v)
					}} aria-label="Shorts category">
						${categories.map((c) => html`<option key=${c.id} value=${c.id}>${c.label}</option>`)}
						<option value="__add__">+ Pin topic…</option>
					</select>`}
			<button type="button" class=${cx('yt-pill', prefs.autoScroll && 'accent')} onClick=${() => setPref('autoScroll', !prefs.autoScroll)} title="Toggle Shorts auto-scroll">
				<${Icon} name="skipFwd" size=${11} />${prefs.autoScroll ? 'Auto' : 'Loop'}
			</button>
			<span class="grow"></span>
			<div class="yt-dock-sacts">
				<button type="button" class="yt-dock-ib" disabled=${index <= 0} onClick=${goPrev} title="Previous Short ([ or Alt+[)"><${Icon} name="chevUp" size=${15} /></button>
				<span class="yt-sc-count mono">${index + 1}/${items.length}${continuation ? '+' : ''}</span>
				<button type="button" class="yt-dock-ib" disabled=${index + 1 >= items.length && !continuation} onClick=${goNext} title=${'Skip Short (' + skipKey + ' or Alt+])'}><${Icon} name="chevD" size=${15} /></button>
				<button type="button" class=${cx('yt-dock-ib', prefs.muted && 'on')} onClick=${() => setPref('muted', !prefs.muted)} title="Mute / Unmute"><${Icon} name=${prefs.muted ? 'volumeX' : 'volume2'} size=${14} /></button>
				<button type="button" class="yt-dock-ib" onClick=${() => fetchBatch({ reset: true, q: activeQuery })} title="Refresh feed"><${Icon} name="refresh" size=${13} /></button>
			</div>
		</div>
	</div>`
}

function DockVideos({ videoId, onSelectVideo, onSelectShort, searchQuery, onClearSearch, prefs, setPref, locked, yt, onPlaying, onTitle, ctrlRef, nextRef, prevRef }) {
	const ytPlay = useStore((s) => s.ytPlay)
	const queue = (ytPlay && ytPlay.queue) || []
	const setQueue = (fn) => YT.patchYtPlay((p) => ({ queue: typeof fn === 'function' ? fn(p.queue || []) : fn }))
	const [listTab, setListTab] = useState(videoId ? 'upnext' : 'home')
	const [activeChip, setActiveChip] = useState(null)
	const [feed, setFeed] = useState({ items: [], shorts: [], chips: [], continuation: null, requiresSignIn: false, sessionExpired: false, loading: false, error: null })
	const [watchMeta, patchWatchVideo] = useVideoMeta(videoId)
	const [historyIds, setHistoryIds] = useState([])
	const actions = useVideoActions(videoId, watchMeta.video, patchWatchVideo, yt)

	useEffect(() => {
		if (listTab === 'upnext' || listTab === 'queue' || listTab === 'comments') return
		const ac = new AbortController()
		setFeed((f) => ({ ...f, loading: true, error: null, requiresSignIn: false }))
		const req = searchQuery
			? YT.searchYouTube(searchQuery, { shorts: false, signal: ac.signal })
			: YT.loadFeed(listTab, '', ac.signal, listTab === 'home' && activeChip && activeChip.token ? activeChip.token : '')
		req.then((d) => {
			if (!ac.signal.aborted) setFeed((prev) => ({
				items: d.items || [],
				shorts: d.shorts || [],
				chips: (d.chips && d.chips.length) ? d.chips : (listTab === 'home' && activeChip ? prev.chips : []),
				continuation: d.continuation || null,
				requiresSignIn: !!d.requiresSignIn,
				sessionExpired: !!d.sessionExpired,
				loading: false,
				error: null,
			}))
		}, (e) => {
			if (!ac.signal.aborted && e.name !== 'AbortError') setFeed((f) => ({ ...f, loading: false, error: e }))
		})
		return () => ac.abort()
	}, [listTab, activeChip && activeChip.token, searchQuery, yt && yt.cookieConnected, yt && yt.oauthConnected])

	useEffect(() => { if (searchQuery) setListTab('home') }, [searchQuery])
	useEffect(() => { onTitle((watchMeta.video && watchMeta.video.title) || (videoId ? 'YouTube Video' : 'YouTube')) }, [watchMeta.video && watchMeta.video.title, videoId])

	const selectWithHist = useCallback((id) => {
		if (videoId && id && id !== videoId) setHistoryIds((h) => [...h.slice(-20), videoId])
		onSelectVideo(id)
	}, [videoId, onSelectVideo])

	const playNext = useCallback(() => {
		if (locked) return
		if (queue.length > 0) { const [n, ...rest] = queue; setQueue(rest); selectWithHist(n.id); return }
		const rel = (watchMeta.related || []).find((x) => x.id !== videoId && !x.isShort)
		if (rel) selectWithHist(rel.id)
	}, [locked, queue, watchMeta.related, videoId, selectWithHist])

	const playPrev = useCallback(() => {
		if (!historyIds.length) return
		const prev = historyIds[historyIds.length - 1]
		setHistoryIds((h) => h.slice(0, -1))
		onSelectVideo(prev)
	}, [historyIds, onSelectVideo])

	useEffect(() => { nextRef.current = playNext; prevRef.current = playPrev; return () => { nextRef.current = null; prevRef.current = null } }, [playNext, playPrev, nextRef, prevRef])

	const onEnded = useCallback(() => { if (prefs.autoplayNext) playNext() }, [prefs.autoplayNext, playNext])
	const addQueue = (it) => { setQueue((q) => q.some((x) => x.id === it.id) ? q : [...q, it]); toast('Added to queue', 'ok', 1400) }
	const openIt = (it) => { if (it.isShort) onSelectShort(it.id); else { selectWithHist(it.id); if (!searchQuery) setListTab('upnext') } }

	const vid = watchMeta.video
	const tabs = [...(videoId ? [['upnext', 'Up next'], ['comments', (vid && vid.commentCount) ? 'Comments (' + vid.commentCount + ')' : 'Comments']] : []), ['home', 'Recommended'], ['subscriptions', 'Subs'], ['watch_later', 'Later'], ['liked', 'Liked'], ['history', 'History'], ['queue', queue.length ? 'Queue (' + queue.length + ')' : 'Queue']]
	const shown = listTab === 'upnext' ? watchMeta.related : listTab === 'queue' ? queue : feed.items

	return html`<div class="yt-dock-videos">
		${videoId && html`<div class="yt-dock-vplayer">
			<div class="yt-dock-16x9">
				<${YouTubeEmbed}
					videoId=${videoId}
					startSeconds=${ytPlay && ytPlay.videoId === videoId ? ytPlay.videoTime : 0}
					onTimeUpdate=${(t, id) => { if (id === videoId) YT.patchYtPlay({ videoId: id, videoTime: Math.floor(t) }) }}
					poster=${vid && vid.thumbnail}
					locked=${locked}
					autoResume=${prefs.autoResume}
					autoPlay=${true}
					muted=${prefs.muted}
					onEnded=${onEnded}
					onPlayState=${onPlaying}
					onDisableWorkMode=${() => setPref('workMode', false)}
					controlsRef=${ctrlRef}
					compactLock=${true}
				/>
			</div>
			<div class="yt-dock-vbar">
				<div class="yt-dock-vinfo">
					<div class="yt-dock-stitle" title=${(vid && vid.title) || videoId}>${(vid && vid.title) || 'Loading…'}</div>
					<div class="muted xs ellipsis">${[vid && vid.channel, vid && vid.views].filter(Boolean).join(' · ')}</div>
				</div>
				<button type="button" class=${cx('yt-dock-ib', actions.likeStatus === 'LIKE' && 'on')} onClick=${actions.toggleLike} title=${'Like' + (vid && vid.likeCount ? ' (' + vid.likeCount + ')' : '')}><${Icon} name="thumbsUp" size=${13} /></button>
				<button type="button" class=${cx('yt-dock-ib', actions.likeStatus === 'DISLIKE' && 'on')} onClick=${actions.toggleDislike} title="Dislike"><${Icon} name="thumbsDown" size=${13} /></button>
				<button type="button" class=${cx('yt-dock-ib', actions.saved && 'on')} onClick=${actions.toggleWatchLater} title="Save to Watch Later"><${Icon} name="bookmark" size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${playNext} title="Skip to next (Alt+])"><${Icon} name="skipFwd" size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${() => { onSelectVideo(null); onPlaying(false); if (listTab === 'upnext' || listTab === 'comments') setListTab('home') }} title="Close video"><${Icon} name="x" size=${13} /></button>
			</div>
		</div>`}

		<div class="yt-dock-pills">
			${searchQuery
				? html`<span class="chip sm tone-accent"><${Icon} name="search" size=${10} />${searchQuery}<button type="button" class="yt-chip-x" onClick=${onClearSearch}><${Icon} name="x" size=${10} /></button></span>`
				: tabs.map(([id, label]) => html`<button type="button" key=${id} class=${cx('yt-pill', listTab === id && 'on')} onClick=${() => setListTab(id)}>${label}</button>`)}
		</div>

		${listTab === 'comments' && videoId
			? html`<${CommentsPanel} videoId=${videoId} initialToken=${vid && vid.commentsToken} initialParams=${vid && vid.createCommentParams} totalHint=${vid && vid.commentCount} yt=${yt} compact />`
			: html`<div class="yt-dock-vlist">
				${feed.sessionExpired && listTab === 'home' && html`<div class="yt-pad"><div class="notice warn"><${Icon} name="alert" size=${13} /><span>YouTube cookies expired — reconnect for your personalized Home feed.</span><a class="btn btn-ghost btn-sm" href=${href.settings('youtube')}>Reconnect</a></div></div>`}
				${!searchQuery && listTab === 'home' && feed.chips && feed.chips.length > 0 && html`<div class="yt-dock-pills"><button type="button" class=${cx('yt-pill', !activeChip && 'on')} onClick=${() => setActiveChip(null)}>All</button>${feed.chips.filter((c) => c.label.toLowerCase() !== 'all' && c.token).map((c) => html`<button type="button" key=${c.label} class=${cx('yt-pill', activeChip && activeChip.label === c.label && 'on')} onClick=${() => setActiveChip(c)}>${c.label}</button>`)}</div>`}
				${feed.error && listTab !== 'upnext' && listTab !== 'queue' && html`<div class="yt-pad"><${ErrorBox} error=${feed.error} /></div>`}
				${feed.requiresSignIn && listTab !== 'upnext' && listTab !== 'queue' && html`<div class="yt-pad muted sm">Sign in under <a href=${href.settings('youtube')}>Settings → YouTube</a> to load this feed.</div>`}
				${(feed.loading || (listTab === 'upnext' && watchMeta.loading)) && !shown.length && html`<div class="yt-pad"><${Loading} label="Loading…" /></div>`}
				${listTab === 'queue' && !queue.length && html`<div class="yt-pad muted sm">Queue is empty. Click + on any video below.</div>`}
				${!searchQuery && listTab === 'home' && feed.shorts.length > 0 && html`<div class="yt-dock-srow">
					${feed.shorts.slice(0, 8).map((s) => html`<button type="button" key=${s.id} class="yt-dock-schip" onClick=${() => onSelectShort(s.id)} title=${s.title || 'Short'}>
						<img src=${s.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
						<span>${s.title || 'Short'}</span>
					</button>`)}
				</div>`}
				${shown.map((it) => html`<div key=${it.id} class=${cx('yt-rail-item', videoId === it.id && 'active')}>
					<button type="button" class="yt-rail-go" onClick=${() => openIt(it)}>
						<span class="yt-rthumb-wrap">
							<img class="yt-rthumb" src=${it.thumbnail} alt="" loading="lazy" referrerpolicy="no-referrer" />
							${it.duration && html`<span class="yt-dur">${it.duration}</span>`}
						</span>
						<span class="yt-rmain">
							<span class="yt-rtitle">${it.title || it.id}</span>
							<span class="yt-rsub">${[it.channel, it.views].filter(Boolean).join(' · ')}</span>
						</span>
					</button>
					${listTab === 'queue'
						? html`<button type="button" class="sp-ib" title="Remove" onClick=${() => setQueue((q) => q.filter((x) => x.id !== it.id))}><${Icon} name="x" size=${13} /></button>`
						: html`<button type="button" class="sp-ib" title="Add to queue" onClick=${() => addQueue(it)}><${Icon} name="plus" size=${13} /></button>`}
				</div>`)}
			</div>`}
	</div>`
}
