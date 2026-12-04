// X (Twitter) browsing & interaction: For You, Following, Bookmarks, Search, @Profiles,
// full Threads/Replies, Likes, Reposts, Bookmarks, Compose/Reply, inline media/video, and Work Mode.
import { html, useState, useEffect, useRef, useMemo, useCallback } from '../lib/html.js'
import { useStore, setUi, toast } from '../lib/store.js'
import { href, navigate } from '../lib/router.js'
import * as TW from '../lib/twitter.js'
import * as YT from '../lib/youtube.js'
import { Icon, Button, AsyncButton, Empty, Loading, ErrorBox, Section, Field, Spinner } from './ui.js'
import { openNewSession } from './newsession.js'
import { cx, copyText } from '../lib/util.js'

const Ext = ({ href: h, children, ...rest }) => html`<a href=${h} target="_blank" rel="noopener noreferrer" ...${rest}>${children}</a>`

// ---------------------------------------------------------------- rich tweet text (safe Preact nodes)

function TweetText({ text, onUser, onSearch }) {
	const parts = useMemo(() => {
		const s = String(text || '')
		const re = /(https?:\/\/[^\s]+)|(@[A-Za-z0-9_]{1,32})|(#[A-Za-z0-9_]{1,64})/g
		const out = []
		let last = 0
		let m
		while ((m = re.exec(s)) !== null) {
			if (m.index > last) out.push(s.slice(last, m.index))
			if (m[1]) out.push({ kind: 'url', v: m[1] })
			else if (m[2]) out.push({ kind: 'mention', v: m[2] })
			else if (m[3]) out.push({ kind: 'tag', v: m[3] })
			last = re.lastIndex
		}
		if (last < s.length) out.push(s.slice(last))
		return out
	}, [text])
	return html`<div class="x-text">${parts.map((p, i) => {
		if (typeof p === 'string') return p
		if (p.kind === 'url') return html`<${Ext} key=${i} class="x-link" href=${p.v} onClick=${(e) => e.stopPropagation()}>${p.v.replace(/^https?:\/\//, '').slice(0, 42)}</${Ext}>`
		if (p.kind === 'mention') return html`<button key=${i} type="button" class="x-link-btn" onClick=${(e) => { e.stopPropagation(); onUser && onUser(p.v.slice(1)) }}>${p.v}</button>`
		return html`<button key=${i} type="button" class="x-link-btn" onClick=${(e) => { e.stopPropagation(); onSearch && onSearch(p.v) }}>${p.v}</button>`
	})}</div>`
}

// ---------------------------------------------------------------- TweetCard

function TweetVideo({ m, locked }) {
	const ref = useRef(null)
	useEffect(() => {
		if (locked && ref.current && !ref.current.paused) try { ref.current.pause() } catch {}
	}, [locked])
	return html`<video ref=${ref} class="x-video" src=${m.videoUrl} poster=${m.url || undefined} controls=${m.type !== 'gif'} loop=${m.type === 'gif'} muted=${m.type === 'gif'} autoPlay=${m.type === 'gif' && !locked} playsinline preload="metadata"
		onPlay=${(e) => { if (locked) { e.currentTarget.pause(); toast('Work Mode: start an agent to play videos', 'warn', 2000) } }}
		onClick=${(e) => e.stopPropagation()} />`
}

function TweetCard({ tweet, onOpenTweet, onOpenUser, onSearch, onPatch, onLightbox, locked, compact = false, tw, isFocal = false }) {
	const auth = tweet.author || {}
	const needAuth = (what) => {
		if (tw && tw.connected) return false
		toast('Connect your X account in Settings → X (Twitter) to ' + what, 'warn', 3000)
		return true
	}
	const doLike = async (e) => {
		e.stopPropagation()
		if (needAuth('like posts')) return
		const next = !tweet.liked
		onPatch && onPatch(tweet.id, { liked: next, likes: Math.max(0, (tweet.likes || 0) + (next ? 1 : -1)) })
		try { await TW.likeTweet(tweet.id, next) } catch (err) {
			onPatch && onPatch(tweet.id, { liked: !next, likes: tweet.likes || 0 })
			toast((err && err.message) || 'Could not update like', 'error')
		}
	}
	const doRetweet = async (e) => {
		e.stopPropagation()
		if (needAuth('repost')) return
		const next = !tweet.retweeted
		onPatch && onPatch(tweet.id, { retweeted: next, retweets: Math.max(0, (tweet.retweets || 0) + (next ? 1 : -1)) })
		try { await TW.retweetPost(tweet.id, next); if (next) toast('Reposted', 'ok', 1300) } catch (err) {
			onPatch && onPatch(tweet.id, { retweeted: !next, retweets: tweet.retweets || 0 })
			toast((err && err.message) || 'Could not repost', 'error')
		}
	}
	const doBookmark = async (e) => {
		e.stopPropagation()
		if (needAuth('bookmark posts')) return
		const next = !tweet.bookmarked
		onPatch && onPatch(tweet.id, { bookmarked: next })
		try { await TW.bookmarkTweet(tweet.id, next); toast(next ? 'Bookmarked' : 'Removed bookmark', 'ok', 1300) } catch (err) {
			onPatch && onPatch(tweet.id, { bookmarked: !next })
			toast((err && err.message) || 'Could not update bookmark', 'error')
		}
	}
	const media = Array.isArray(tweet.media) ? tweet.media : []
	return html`<article class=${cx('x-card', compact && 'compact', isFocal && 'focal')} onClick=${() => !isFocal && onOpenTweet && onOpenTweet(tweet.id)}>
		${tweet.retweetedBy && html`<div class="x-rt-bar muted xs"><${Icon} name="repost" size=${11} /><span>${tweet.retweetedBy.name || tweet.retweetedBy.screenName} reposted</span></div>`}
		<div class="x-card-row">
			<button type="button" class="x-av-btn" onClick=${(e) => { e.stopPropagation(); auth.screenName && onOpenUser && onOpenUser(auth.screenName) }}>
				${auth.avatar ? html`<img class="x-av" src=${auth.avatar} alt="" loading="lazy" referrerpolicy="no-referrer" />` : html`<span class="x-av blank"><${Icon} name="user" size=${14} /></span>`}
			</button>
			<div class="x-card-main">
				<div class="x-head">
					<button type="button" class="x-name-btn" onClick=${(e) => { e.stopPropagation(); auth.screenName && onOpenUser && onOpenUser(auth.screenName) }}>
						<span class="x-name">${auth.name || auth.screenName || 'User'}</span>
						${auth.verified && html`<span class="x-ver" title="Verified"><${Icon} name="check" size=${9} /></span>`}
						${auth.screenName && html`<span class="x-handle">@${auth.screenName}</span>`}
					</button>
					${tweet.createdAt && html`<span class="x-time">· ${TW.fmtTweetTime(tweet.createdAt)}</span>`}
				</div>
				${tweet.replyToHandle && html`<div class="x-replying muted xs">Replying to <button type="button" class="x-link-btn" onClick=${(e) => { e.stopPropagation(); onOpenUser && onOpenUser(tweet.replyToHandle) }}>@${tweet.replyToHandle}</button></div>`}
				<${TweetText} text=${tweet.text} onUser=${onOpenUser} onSearch=${onSearch} />
				${media.length > 0 && html`<div class=${cx('x-media', 'n' + Math.min(4, media.length))}>
					${media.map((m, i) => m.videoUrl
						? html`<div key=${i} class="x-media-item video"><${TweetVideo} m=${m} locked=${locked} /></div>`
						: html`<button key=${i} type="button" class="x-media-item photo" onClick=${(e) => { e.stopPropagation(); onLightbox && onLightbox(m.url) }}><img src=${m.url} alt="" loading="lazy" referrerpolicy="no-referrer" /></button>`)}
				</div>`}
				${tweet.quoted && html`<div class="x-quote" onClick=${(e) => { e.stopPropagation(); onOpenTweet && onOpenTweet(tweet.quoted.id) }}>
					<div class="x-q-head">
						${tweet.quoted.author && tweet.quoted.author.avatar && html`<img class="x-q-av" src=${tweet.quoted.author.avatar} alt="" referrerpolicy="no-referrer" />`}
						<b>${(tweet.quoted.author && (tweet.quoted.author.name || tweet.quoted.author.screenName)) || 'Post'}</b>
						${tweet.quoted.author && tweet.quoted.author.screenName && html`<span class="muted xs">@${tweet.quoted.author.screenName}</span>`}
					</div>
					<div class="x-q-text">${tweet.quoted.text}</div>
					${tweet.quoted.media && tweet.quoted.media[0] && tweet.quoted.media[0].url && html`<img class="x-q-img" src=${tweet.quoted.media[0].url} alt="" loading="lazy" referrerpolicy="no-referrer" />`}
				</div>`}
				<div class="x-acts">
					<button type="button" class="x-act" onClick=${(e) => { e.stopPropagation(); onOpenTweet && onOpenTweet(tweet.id) }} title="Replies">
						<${Icon} name="message" size=${13} /><span>${TW.fmtCount(tweet.replies)}</span>
					</button>
					<button type="button" class=${cx('x-act rt', tweet.retweeted && 'on')} onClick=${doRetweet} title="Repost">
						<${Icon} name="repost" size=${13} /><span>${TW.fmtCount(tweet.retweets)}</span>
					</button>
					<button type="button" class=${cx('x-act like', tweet.liked && 'on')} onClick=${doLike} title="Like">
						<${Icon} name="heart" size=${13} /><span>${TW.fmtCount(tweet.likes)}</span>
					</button>
					<button type="button" class=${cx('x-act bm', tweet.bookmarked && 'on')} onClick=${doBookmark} title="Bookmark">
						<${Icon} name="bookmark" size=${13} />
					</button>
					${tweet.views && html`<span class="x-views muted xs">${TW.fmtCount(tweet.views)}</span>`}
					<span class="grow"></span>
					<button type="button" class="x-act" onClick=${(e) => { e.stopPropagation(); copyText(TW.tweetUrl(tweet)).then((ok) => ok && toast('Copied X link', 'ok', 1300)) }} title="Copy link"><${Icon} name="copy" size=${12} /></button>
					<${Ext} class="x-act" href=${TW.tweetUrl(tweet)} onClick=${(e) => e.stopPropagation()} title="Open on X"><${Icon} name="external" size=${12} /></${Ext}>
				</div>
			</div>
		</div>
	</article>`
}

// ---------------------------------------------------------------- Shared X Browser (used by both Companion Side Panel & Full Page)

const X_TABS = [['for_you', 'For You'], ['following', 'Following'], ['bookmarks', 'Bookmarks']]

function XBrowser({ initialTweetId = null, initialUser = null, searchQuery = '', onClearSearch, locked = false, onDisableWorkMode, compact = false }) {
	const tw = useStore((s) => s.twitter)
	const [tab, setTab] = useState('for_you')
	const [view, setView] = useState(() => initialTweetId ? { kind: 'tweet', id: initialTweetId } : initialUser ? { kind: 'user', handle: initialUser } : { kind: 'feed' })
	const [items, setItems] = useState([])
	const [cursor, setCursor] = useState(null)
	const [userProfile, setUserProfile] = useState(null)
	const [focalTweet, setFocalTweet] = useState(null)
	const [requiresSignIn, setRequiresSignIn] = useState(false)
	const [loading, setLoading] = useState(false)
	const [loadingMore, setLoadingMore] = useState(false)
	const [err, setErr] = useState(null)
	const [draft, setDraft] = useState('')
	const [posting, setPosting] = useState(false)
	const [composeOpen, setComposeOpen] = useState(false)
	const [lightbox, setLightbox] = useState(null)
	const [product, setProduct] = useState('Top')

	useEffect(() => { if (!tw) TW.twitterDoc().catch(() => {}) }, [])
	useEffect(() => {
		if (initialTweetId) setView({ kind: 'tweet', id: initialTweetId })
		else if (initialUser) setView({ kind: 'user', handle: initialUser })
	}, [initialTweetId, initialUser])
	useEffect(() => {
		if (searchQuery) setView({ kind: 'search', q: searchQuery })
		else if (view.kind === 'search') setView({ kind: 'feed' })
	}, [searchQuery])

	const fetchNow = useCallback(async ({ append = false, cur = '' } = {}) => {
		if (append) setLoadingMore(true); else { setLoading(true); setErr(null); setRequiresSignIn(false) }
		try {
			if (view.kind === 'tweet') {
				const d = await TW.loadTweet(view.id, cur)
				if (!append) setFocalTweet(d.tweet || null)
				setCursor(d.cursor || null)
				setItems((prev) => append ? [...prev, ...(d.replies || []).filter((x) => !prev.some((p) => p.id === x.id))] : (d.replies || []))
			} else if (view.kind === 'user') {
				const d = await TW.loadUser(view.handle, cur)
				if (!append) setUserProfile(d.user || null)
				setRequiresSignIn(!!d.requiresSignIn && !(d.items && d.items.length))
				setCursor(d.cursor || null)
				setItems((prev) => append ? [...prev, ...(d.items || []).filter((x) => !prev.some((p) => p.id === x.id))] : (d.items || []))
			} else if (view.kind === 'search') {
				const d = await TW.searchX(view.q, { product, cursor: cur })
				setRequiresSignIn(!!d.requiresSignIn)
				setCursor(d.cursor || null)
				setItems((prev) => append ? [...prev, ...(d.items || []).filter((x) => !prev.some((p) => p.id === x.id))] : (d.items || []))
			} else {
				const d = await TW.loadFeed(tab, cur)
				setRequiresSignIn(!!d.requiresSignIn)
				setCursor(d.cursor || null)
				setItems((prev) => append ? [...prev, ...(d.items || []).filter((x) => !prev.some((p) => p.id === x.id))] : (d.items || []))
			}
		} catch (e) {
			if (!append) setErr(e)
		} finally {
			if (append) setLoadingMore(false); else setLoading(false)
		}
	}, [view, tab, product])

	useEffect(() => { fetchNow({ append: false }) }, [fetchNow, tw && tw.connected])

	const patchItem = useCallback((id, p) => {
		setFocalTweet((ft) => ft && ft.id === id ? { ...ft, ...p } : ft)
		setItems((list) => list.map((x) => x.id === id ? { ...x, ...p } : x))
	}, [])

	const submitPost = async (e) => {
		e && e.preventDefault()
		const text = draft.trim()
		if (!text || posting) return
		setPosting(true)
		try {
			const replyToId = view.kind === 'tweet' ? view.id : ''
			await TW.publishTweet({ text, replyToId })
			setDraft('')
			setComposeOpen(false)
			toast(replyToId ? 'Reply posted' : 'Posted to X', 'ok', 1800)
			setTimeout(() => fetchNow({ append: false }), 700)
		} catch (err2) {
			toast((err2 && err2.message) || 'Could not publish post', 'error')
		} finally { setPosting(false) }
	}

	const openTweet = (id) => { setFocalTweet(null); setItems([]); setView({ kind: 'tweet', id }) }
	const openUser = (handle) => { setUserProfile(null); setItems([]); setView({ kind: 'user', handle }) }
	const openSearch = (q) => setView({ kind: 'search', q })
	const goFeed = () => { onClearSearch && onClearSearch(); setView({ kind: 'feed' }) }

	return html`<div class=${cx('x-browser', compact && 'compact')}>
		<div class="x-subbar">
			${view.kind === 'feed'
				? html`${X_TABS.map(([id, label]) => html`<button type="button" key=${id} class=${cx('yt-pill', tab === id && 'on')} onClick=${() => setTab(id)}>${label}</button>`)}`
				: html`<button type="button" class="yt-pill" onClick=${goFeed}><${Icon} name="back" size=${11} />Back</button>
					<span class="x-subbar-lbl ellipsis">${view.kind === 'tweet' ? 'Post' : view.kind === 'user' ? '@' + view.handle : 'Search: ' + view.q}</span>
					${view.kind === 'search' && html`<div class="x-prod-pills">${['Top', 'Latest', 'Media'].map((p) => html`<button type="button" key=${p} class=${cx('yt-pill', product === p && 'on')} onClick=${() => setProduct(p)}>${p}</button>`)}</div>`}`}
			<span class="grow"></span>
			${tw && tw.connected && view.kind === 'feed' && html`<button type="button" class=${cx('yt-dock-ib', composeOpen && 'on')} onClick=${() => setComposeOpen((v) => !v)} title="Compose new post"><${Icon} name="pencil" size=${13} /></button>`}
			<button type="button" class="yt-dock-ib" onClick=${() => fetchNow({ append: false })} title="Refresh"><${Icon} name="refresh" size=${13} /></button>
		</div>

		${composeOpen && view.kind === 'feed' && html`<form class="x-compose" onSubmit=${submitPost}>
			<textarea class="input" rows="2" value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)} placeholder="What is happening?!" disabled=${posting}></textarea>
			<div class="row end" style=${{ margin: '6px 0 0' }}>
				<${Button} size="sm" kind="ghost" onClick=${() => setComposeOpen(false)}>Cancel</${Button}>
				<${Button} type="submit" size="sm" kind="primary" loading=${posting} disabled=${!draft.trim()}>Post</${Button}>
			</div>
		</form>`}

		<div class="x-scroll-wrap">
			<div class="x-feed-list">
				${err && html`<div class="yt-pad"><${ErrorBox} error=${err} onRetry=${() => fetchNow({ append: false })} /></div>`}
				${loading && !items.length && !focalTweet && !userProfile && html`<div class="yt-pad"><${Loading} label="Loading X…" /></div>`}

				${view.kind === 'user' && userProfile && html`<div class="x-profile">
					${userProfile.banner && html`<img class="x-banner" src=${userProfile.banner} alt="" referrerpolicy="no-referrer" />`}
					<div class="x-prof-body">
						<div class="x-prof-top">
							${userProfile.avatar && html`<img class="x-prof-av" src=${userProfile.avatar} alt="" referrerpolicy="no-referrer" />`}
							<div class="x-prof-names">
								<div class="x-name">${userProfile.name}</div>
								<div class="muted xs">@${userProfile.screenName}</div>
							</div>
							<span class="grow"></span>
							<${Ext} class="btn btn-ghost btn-sm" href=${'https://x.com/' + encodeURIComponent(userProfile.screenName)}><${Icon} name="external" size=${12} />X</${Ext}>
						</div>
						${userProfile.bio && html`<p class="x-prof-bio">${userProfile.bio}</p>`}
						<div class="x-prof-stats muted xs">
							<span><b>${TW.fmtCount(userProfile.following) || '0'}</b> Following</span>
							<span><b>${TW.fmtCount(userProfile.followers) || '0'}</b> Followers</span>
						</div>
					</div>
				</div>`}

				${view.kind === 'tweet' && focalTweet && html`<${TweetCard} tweet=${focalTweet} isFocal compact=${compact} locked=${locked} tw=${tw} onOpenUser=${openUser} onSearch=${openSearch} onPatch=${patchItem} onLightbox=${setLightbox} />`}
				${view.kind === 'tweet' && focalTweet && tw && tw.connected && html`<form class="x-reply-box" onSubmit=${submitPost}>
					<input class="input sm" value=${draft} onInput=${(e) => setDraft(e.currentTarget.value)} placeholder="Post your reply…" disabled=${posting} />
					<${Button} type="submit" size="sm" kind="primary" loading=${posting} disabled=${!draft.trim()}>Reply</${Button}>
				</form>`}

				${requiresSignIn && html`<div class="x-signin-card">
					<div class="x-signin-ic"><${Icon} name="xLogo" size=${22} /></div>
					<b>Sign in to browse your X timeline</b>
					<p class="muted sm">Connect your X session in Settings → X (Twitter) to load For You, Following, Bookmarks, Search, @profiles, and to like, repost, bookmark & reply. You can also paste any X post URL or @handle in the search bar right now without signing in.</p>
					<div class="row wrap" style=${{ justifyContent: 'center' }}>
						<a class="btn btn-primary btn-sm" href=${href.settings('twitter')}>Connect X account</a>
						<${Button} size="sm" kind="ghost" onClick=${() => openUser('OpenAI')}>Try @OpenAI</${Button}>
					</div>
				</div>`}

				${items.map((t) => html`<${TweetCard} key=${t.id} tweet=${t} compact=${compact} locked=${locked} tw=${tw} onOpenTweet=${openTweet} onOpenUser=${openUser} onSearch=${openSearch} onPatch=${patchItem} onLightbox=${setLightbox} />`)}

				${!loading && !requiresSignIn && !err && items.length === 0 && view.kind !== 'tweet' && html`<div class="yt-pad muted sm">No posts to show.</div>`}

				${cursor && html`<div class="yt-more"><${Button} size="sm" kind="default" loading=${loadingMore} onClick=${() => fetchNow({ append: true, cur: cursor })}>Load more</${Button}></div>`}
			</div>

			${locked && html`<div class="yt-lock-overlay compact" role="alert">
				<div class="yt-lock-card">
					<div class="yt-lock-icon"><${Icon} name="lock" size=${22} /></div>
					<div class="yt-lock-title">Work Mode Active</div>
					<p class="yt-lock-desc">X browsing is paused because no agents are running. Start an agent to unlock.</p>
					<div class="yt-lock-actions">
						<${Button} kind="primary" size="sm" icon="plus" onClick=${() => openNewSession()}>New session</${Button}>
						<${Button} kind="ghost" size="sm" onClick=${onDisableWorkMode}>Turn off Work mode</${Button}>
					</div>
				</div>
			</div>`}
		</div>

		${lightbox && html`<div class="x-lightbox" onClick=${() => setLightbox(null)}>
			<img src=${lightbox} alt="" referrerpolicy="no-referrer" />
			<button type="button" class="x-lb-x" onClick=${() => setLightbox(null)} aria-label="Close"><${Icon} name="x" size=${18} /></button>
		</div>`}
	</div>`
}

// ---------------------------------------------------------------- Dock export (for unified Companion Side Panel)

export function DockTwitter({ searchQuery, onClearSearch, locked, onDisableWorkMode, onTitle }) {
	const parsed = useMemo(() => TW.parseXInput(searchQuery), [searchQuery])
	useEffect(() => { onTitle && onTitle(searchQuery ? 'X · ' + searchQuery : 'X (Twitter)') }, [searchQuery])
	return html`<${XBrowser}
		initialTweetId=${parsed && parsed.kind === 'tweet' ? parsed.id : null}
		initialUser=${parsed && parsed.kind === 'user' ? parsed.handle : null}
		searchQuery=${parsed ? '' : searchQuery}
		onClearSearch=${onClearSearch}
		locked=${locked}
		onDisableWorkMode=${onDisableWorkMode}
		compact=${true}
	/>`
}

// ---------------------------------------------------------------- Full Page (#/x)

export function TwitterPage({ mode, target }) {
	const tw = useStore((s) => s.twitter)
	const sessions = useStore((s) => s.sessions)
	const harness = useStore((s) => s.harness)
	const cursor = useStore((s) => s.cursor)
	const grokChat = useStore((s) => s.grokChat)
	const prefs = useStore((s) => s.ui.yt) || YT.readYtPrefs()
	const running = useMemo(() => YT.runningAgentsSummary({ sessions, harness, cursor, grokChat }), [sessions, harness, cursor, grokChat])
	const locked = YT.isPlaybackBlocked(prefs.workMode, running.count)
	const [input, setInput] = useState('')
	const [searchQuery, setSearchQuery] = useState('')

	const setWorkMode = (v) => { YT.writeYtPref('workMode', v); setUi((u) => ({ yt: { ...(u.yt || YT.readYtPrefs()), workMode: v } })) }
	const submit = (e) => {
		e && e.preventDefault()
		const raw = input.trim()
		if (!raw) { setSearchQuery(''); return }
		const p = TW.parseXInput(raw)
		if (p && p.kind === 'tweet') { setInput(''); navigate(href.twitterStatus(p.id)); return }
		if (p && p.kind === 'user') { setInput(''); navigate(href.twitterUser(p.handle)); return }
		setSearchQuery(raw)
	}
	const acc = tw && tw.account
	return html`<div class="page x-page">
		<div class="yt-topbar">
			<div class="yt-topbar-left">
				<h1 class="yt-brand"><span class="x-logo-badge"><${Icon} name="xLogo" size=${16} /></span>X</h1>
				<button type="button" class="btn btn-ghost btn-sm" title="Keep X open in the side panel beside your chats (Mod+Shift+X)" onClick=${() => {
					TW.openXDock()
					if (history.length > 1) history.back(); else navigate(href.overview())
				}}><${Icon} name="panel" size=${14} /><span class="hide-sm">Dock beside chats</span></button>
			</div>
			<form class="yt-search-form" onSubmit=${submit}>
				<div class="search-field yt-search-field">
					<${Icon} name="search" size=${14} />
					<input type="search" value=${input} onInput=${(e) => setInput(e.currentTarget.value)} placeholder="Search X, @handle, or paste post URL…" autocomplete="off" spellcheck="false" />
					${(input || searchQuery) && html`<button type="button" class="yt-clear-btn" onClick=${() => { setInput(''); setSearchQuery('') }}><${Icon} name="x" size=${13} /></button>`}
				</div>
			</form>
			<div class="yt-topbar-right">
				<div class=${cx('yt-wm', prefs.workMode && (locked ? 'locked' : 'unlocked'))}>
					<button type="button" class="yt-wm-btn" onClick=${() => setWorkMode(!prefs.workMode)}><${Icon} name=${locked ? 'lock' : 'shield'} size=${14} /><span>Work mode</span><span class=${cx('yt-wm-state', prefs.workMode && 'on')}>${prefs.workMode ? 'ON' : 'OFF'}</span></button>
					<span class="yt-wm-agents">${running.count > 0 ? html`<${Spinner} size=${10} /><span>${running.count} running</span>` : html`<span class="yt-wm-dot"></span><span>0 running</span>`}</span>
				</div>
				${tw && tw.connected
					? html`<a class="chip yt-acc-chip" href=${href.settings('twitter')}>${acc && acc.avatar ? html`<img class="sp-avatar" src=${acc.avatar} alt="" referrerpolicy="no-referrer" />` : html`<${Icon} name="user" size=${12} />`}<span>@${(acc && acc.screenName) || 'signed in'}</span></a>`
					: html`<a class="btn btn-primary btn-sm" href=${href.settings('twitter')}><${Icon} name="user" size=${14} /><span>Sign in</span></a>`}
			</div>
		</div>
		<div class="card flush x-page-card">
			<${XBrowser} initialTweetId=${mode === 'status' ? target : null} initialUser=${mode === 'user' ? target : null} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} locked=${locked} onDisableWorkMode=${() => setWorkMode(false)} />
		</div>
	</div>`
}

// ---------------------------------------------------------------- Settings > X (Twitter)

export function TwitterSettings() {
	const tw = useStore((s) => s.twitter)
	const [raw, setRaw] = useState('')
	const [authToken, setAuthToken] = useState('')
	const [ct0, setCt0] = useState('')
	const [busy, setBusy] = useState(false)
	const [err, setErr] = useState(null)

	useEffect(() => { if (!tw) TW.twitterDoc().catch(() => {}) }, [])

	const connect = async () => {
		if (!raw.trim() && !authToken.trim()) return
		setBusy(true); setErr(null)
		try {
			const d = await TW.saveTwitterSession({ raw, authToken, ct0 })
			setRaw(''); setAuthToken(''); setCt0('')
			toast('Connected X account @' + ((d && d.account && d.account.screenName) || ''), 'ok')
		} catch (e) {
			const msg = (e && e.message) || 'Could not verify X session'
			setErr(msg)
			toast(msg, 'error')
		} finally { setBusy(false) }
	}

	const acc = tw && tw.account
	return html`<div class="settings-form">
		<${Section} title="X (Twitter) account">
			${tw && tw.connected
				? html`<div class="row wrap">
						${acc && acc.avatar && html`<img class="sp-avatar lg" src=${acc.avatar} alt="" referrerpolicy="no-referrer" />`}
						<div>
							<b>${(acc && acc.name) || 'Connected'}</b> ${acc && acc.screenName && html`<span class="muted sm">@${acc.screenName}</span>`}
							<div class="muted sm">For You, Following, Bookmarks, Search, @Profiles, Threads, Liking, Reposting & Replying are active. Credentials live only in <code>fleet.db</code>.</div>
						</div>
						<span class="grow"></span>
						<${Button} size="sm" kind="ghost" icon="panel" onClick=${() => TW.openXDock()}>Open X side panel</${Button}>
						<${AsyncButton} kind="danger-ghost" size="sm" onClick=${() => TW.clearTwitterSession().then(() => toast('X account disconnected', 'ok'))}>Disconnect</${AsyncButton}>
					</div>`
				: html`<p class="muted sm">Connect your X session so DSH Fleet can load your <b>For You</b>, <b>Following</b>, <b>Bookmarks</b>, <b>Search</b>, and let you like, repost, bookmark, and reply right beside your agent chats.</p>`}
			${err && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${err}</span></div>`}
			<ol class="steps">
				<li>Open <${Ext} href="https://x.com/home">x.com</${Ext}> signed in to your account and press <code>F12</code>.</li>
				<li><b>Easiest:</b> In <b>Network</b>, right-click any <code>x.com</code> request → <b>Copy as cURL</b> (Windows cmd or bash) and paste below — OR in <b>Application → Cookies → https://x.com</b>, copy <code>auth_token</code> and <code>ct0</code> directly.</li>
			</ol>
			<${Field} label="Option A: Paste Copy as cURL (cmd/bash), PowerShell, fetch, Request Headers, Cookie-Editor JSON, or cookies.txt">
				<textarea class="input mono" rows="3" value=${raw} onInput=${(e) => setRaw(e.currentTarget.value)} placeholder="curl &quot;https://x.com/i/api/...&quot; -b &quot;auth_token=...; ct0=...&quot;" spellcheck="false"></textarea>
			</${Field}>
			<div class="row wrap">
				<${Field} label="Option B: auth_token">
					<input class="input sp-cid mono" type="password" value=${authToken} onInput=${(e) => setAuthToken(e.currentTarget.value)} placeholder="auth_token cookie" autocomplete="off" />
				</${Field}>
				<${Field} label="ct0 (optional — auto-fetched if blank)">
					<input class="input sp-cid mono" type="password" value=${ct0} onInput=${(e) => setCt0(e.currentTarget.value)} placeholder="ct0 cookie" autocomplete="off" />
				</${Field}>
			</div>
			<div class="row wrap">
				<${Ext} class="btn btn-ghost btn-sm" href=${TW.X_SIGNIN_URL}><${Icon} name="external" size=${14} /><span>Open x.com</span></${Ext}>
				<span class="grow"></span>
				<${Button} kind="primary" size="sm" loading=${busy} disabled=${!raw.trim() && !authToken.trim()} onClick=${connect}>Connect X</${Button}>
			</div>
		</${Section}>
	</div>`
}

// ---------------------------------------------------------------- Topbar quick toggle for X

export function XTopbarButton({ route }) {
	const dock = useStore((s) => s.ui.xDock)
	const open = !!(dock && dock.open && route.name !== 'twitter')
	const onClick = () => {
		if (route.name === 'twitter') {
			TW.openXDock()
			if (history.length > 1) history.back(); else navigate(href.overview())
			return
		}
		TW.toggleXDock()
	}
	return html`<button type="button" class=${cx('tb-btn', 'tb-x', open && 'active')} onClick=${onClick} title=${open ? 'Hide X (Twitter) panel (Mod+Shift+X)' : 'Open X (Twitter) beside chats & YouTube (Mod+Shift+X)'} aria-label="X (Twitter)" aria-pressed=${open ? 'true' : 'false'}>
		<${Icon} name="xLogo" size=${15} />
	</button>`
}

// ---------------------------------------------------------------- Independent persistent X (Twitter) Dock

export function TwitterDock({ route }) {
	const dock = useStore((s) => s.ui.xDock)
	const ytDock = useStore((s) => s.ui.ytDock)
	const wbOpen = useStore((s) => s.ui.wbOpen)
	const tw = useStore((s) => s.twitter)
	const sessions = useStore((s) => s.sessions)
	const harness = useStore((s) => s.harness)
	const cursor = useStore((s) => s.cursor)
	const grokChat = useStore((s) => s.grokChat)
	const prefs = useStore((s) => s.ui.yt) || YT.readYtPrefs()
	const running = useMemo(() => YT.runningAgentsSummary({ sessions, harness, cursor, grokChat }), [sessions, harness, cursor, grokChat])
	const locked = YT.isPlaybackBlocked(prefs.workMode, running.count)
	const [input, setInput] = useState('')
	const [searchQuery, setSearchQuery] = useState('')
	const [searchOpen, setSearchOpen] = useState(false)
	const [floatPos, setFloatPos] = useState(null)
	const [nowTitle, setNowTitle] = useState('X (Twitter)')
	const dockRef = useRef(null)
	const searchInputRef = useRef(null)
	const prevLayoutRef = useRef('dock')
	const autoFloatedRef = useRef(false)

	const visible = !!(dock && dock.open && route.name !== 'twitter')
	const layout = (dock && dock.layout) || 'dock'
	const width = (dock && dock.width) || 390
	const isSessionRoute = route.name === 'session' || route.name === 'harness-thread'

	useEffect(() => { if (visible && !tw) TW.twitterDoc().catch(() => {}) }, [visible])
	useEffect(() => { if (layout !== 'mini') prevLayoutRef.current = layout }, [layout])
	useEffect(() => { if (searchOpen && searchInputRef.current) searchInputRef.current.focus() }, [searchOpen])

	useEffect(() => {
		if (!visible) return
		const narrow = typeof innerWidth !== 'undefined' && innerWidth < 1680
		if (isSessionRoute && wbOpen && layout === 'dock' && narrow) {
			autoFloatedRef.current = true
			TW.setXDock({ layout: 'float' })
		} else if ((!wbOpen || !isSessionRoute) && autoFloatedRef.current && layout === 'float') {
			autoFloatedRef.current = false
			TW.setXDock({ layout: 'dock' })
		}
	}, [visible, wbOpen, isSessionRoute, layout])

	if (!visible) return null

	const setWorkMode = (v) => { YT.writeYtPref('workMode', v); setUi((u) => ({ yt: { ...(u.yt || YT.readYtPrefs()), workMode: v } })) }
	const submitInput = (e) => {
		e && e.preventDefault()
		const raw = input.trim()
		if (!raw) { setSearchQuery(''); return }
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
			if (dockRef.current) TW.setXDock({ width: Math.round(dockRef.current.getBoundingClientRect().width) })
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

	const isMini = layout === 'mini'
	const isFloat = layout === 'float'
	const ytCornerActive = !!(ytDock && ytDock.open && (ytDock.layout === 'mini' || ytDock.layout === 'float'))
	const style = (isFloat || isMini) && floatPos
		? { left: floatPos.left + 'px', top: floatPos.top + 'px', right: 'auto', bottom: 'auto' }
		: (!isFloat && !isMini ? { width: width + 'px' } : undefined)

	return html`<aside ref=${dockRef} class=${cx('yt-dock x-dock', 'mode-' + layout, ytCornerActive && (isFloat || isMini) && !floatPos && 'offset-for-yt', locked && 'is-locked')} style=${style} aria-label="X (Twitter) browser">
		${layout === 'dock' && html`<div class="yt-dock-resize" onPointerDown=${startResize} title="Drag to resize"></div>`}

		<div class=${cx('yt-dock-shell', isMini && 'is-mini-hidden')}>
			<div class="yt-dock-h" onPointerDown=${startFloatDrag}>
				<span class="yt-logo sm x-mode"><${Icon} name="xLogo" size=${12} /></span>
				<b class="x-dock-brand">X</b>
				<button type="button" class=${cx('yt-dock-wm', prefs.workMode && (locked ? 'locked' : 'unlocked'))} onClick=${() => {
					const next = !prefs.workMode
					setWorkMode(next)
					toast(next ? (running.count > 0 ? 'Work Mode ON (' + running.count + ' running)' : 'Work Mode ON — paused until an agent runs') : 'Work Mode OFF', next && running.count === 0 ? 'warn' : 'info', 2200)
				}} title=${prefs.workMode ? (locked ? 'Work Mode locked (0 agents running)' : 'Work Mode active (' + running.summary + ')') : 'Enable Work Mode'}>
					<${Icon} name=${locked ? 'lock' : 'shield'} size=${12} />
					<span>${running.count}</span>
				</button>
				<span class="grow"></span>
				<button type="button" class=${cx('yt-dock-ib', (searchOpen || searchQuery) && 'on')} onClick=${() => setSearchOpen((v) => !v)} title="Search X, @handle, or paste post URL"><${Icon} name="search" size=${13} /></button>
				<a class=${cx('yt-dock-ib', !(tw && tw.connected) && 'yt-signin-pulse')} href=${href.settings('twitter')} title=${tw && tw.connected ? '@' + ((tw.account && tw.account.screenName) || 'signed in') : 'Sign in to X (Twitter)'}>
					${tw && tw.account && tw.account.avatar ? html`<img class="sp-avatar" src=${tw.account.avatar} alt="" referrerpolicy="no-referrer" />` : html`<${Icon} name="user" size=${13} />`}
				</a>
				<button type="button" class="yt-dock-ib hide-sm" onClick=${() => { autoFloatedRef.current = false; TW.setXDock({ layout: isFloat ? 'dock' : 'float' }) }} title=${isFloat ? 'Dock in right side panel' : 'Float window'}><${Icon} name=${isFloat ? 'panel' : 'copy'} size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${() => TW.setXDock({ layout: 'mini' })} title="Minimize X"><${Icon} name="chevD" size=${14} /></button>
				<button type="button" class="yt-dock-ib" onClick=${() => navigate(href.twitter())} title="Open full X page"><${Icon} name="external" size=${13} /></button>
				<button type="button" class="yt-dock-ib" onClick=${TW.closeXDock} title="Close X panel"><${Icon} name="x" size=${14} /></button>
			</div>

			${(searchOpen || searchQuery) && html`<form class="yt-dock-search" onSubmit=${submitInput}>
				<div class="search-field yt-search-field sm">
					<${Icon} name="search" size=${13} />
					<input ref=${searchInputRef} type="search" value=${input} onInput=${(e) => setInput(e.currentTarget.value)}
						onKeyDown=${(e) => { if (e.key === 'Escape') { e.stopPropagation(); if (!searchQuery) setSearchOpen(false) } }}
						placeholder="Search X, @handle, or paste post URL…"
						aria-label="Search X in panel" autocomplete="off" spellcheck="false" />
					${(input || searchQuery) && html`<button type="button" class="yt-clear-btn" title="Clear" onClick=${() => { setInput(''); setSearchQuery(''); setSearchOpen(false) }}><${Icon} name="x" size=${12} /></button>`}
				</div>
			</form>`}

			<div class="yt-dock-body">
				<${DockTwitter} searchQuery=${searchQuery} onClearSearch=${() => { setInput(''); setSearchQuery('') }} locked=${locked} onDisableWorkMode=${() => setWorkMode(false)} onTitle=${setNowTitle} />
			</div>
		</div>

		${isMini && html`<div class="yt-mini-bar" onPointerDown=${startFloatDrag}>
			<span class="yt-logo sm x-mode"><${Icon} name="xLogo" size=${10} /></span>
			<button type="button" class="yt-mini-title" onClick=${() => TW.setXDock({ layout: prevLayoutRef.current || 'dock' })} title="Expand X (Twitter)">
				<span class="ellipsis">${locked ? 'X · Work Mode Paused' : nowTitle}</span>
			</button>
			<button type="button" class="sp-ib" onClick=${() => TW.setXDock({ layout: prevLayoutRef.current || 'dock' })} title="Expand"><${Icon} name="chevUp" size=${14} /></button>
			<button type="button" class="sp-ib" onClick=${TW.closeXDock} title="Close X"><${Icon} name="x" size=${14} /></button>
		</div>`}
	</aside>`
}

