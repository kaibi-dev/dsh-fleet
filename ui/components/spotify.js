// Spotify Connect remote: now playing in the top bar and the Spotify page
// (player, devices, queue, search). The hub owns the account and polls the player only
// while one of these is on screen (lib/spotify.js watchSpotify).
import { html, useState, useEffect, useRef } from '../lib/html.js'
import { useStore, setUi, toast } from '../lib/store.js'
import { href } from '../lib/router.js'
import { Icon, AsyncButton, Spinner, Empty, Loading, ErrorBox, Section, useNow } from './ui.js'
import { cx, timeAgo } from '../lib/util.js'
import * as SP from '../lib/spotify.js'

/** Heartbeat while mounted and the tab is visible. */
function useSpotifyWatch(page) {
	useEffect(() => SP.watchSpotify(page), [page])
}

/** Re-render every 250 ms while on (live progress). */
function useTicker(on) {
	const [, set] = useState(0)
	useEffect(() => {
		if (!on) return
		const t = setInterval(() => set((x) => x + 1), 250)
		return () => clearInterval(t)
	}, [on])
}

function Ext({ href: h, class: k, title, children }) {
	return html`<a class=${k} href=${h} target="_blank" rel="noopener noreferrer" title=${title}>${children}</a>`
}

function Cover({ item, size = 40, large }) {
	const src = item && (large ? item.imageLarge || item.image : item.image || item.imageLarge)
	return src
		? html`<img class="sp-cover" src=${src} width=${size} height=${size} alt="" loading="lazy" referrerpolicy="no-referrer" />`
		: html`<span class="sp-cover blank" style=${{ width: size + 'px', height: size + 'px' }}><${Icon} name="music" size=${Math.round(size / 2.4)} /></span>`
}

// ---------------------------------------------------------------- transport controls

function Controls({ player, compact }) {
	const p = player
	const dev = p && p.device && p.device.id
	const send = (cmd) => SP.control(dev ? { deviceId: dev, ...cmd } : cmd).catch(() => {})
	const playing = !!(p && p.isPlaying)
	const big = compact ? 15 : 18
	return html`<div class=${cx('sp-ctrls', compact && 'compact')}>
		${!compact && html`<button class=${cx('sp-ib', p && p.shuffle && 'on')} title=${p && p.shuffle ? 'Shuffle on' : 'Shuffle off'} disabled=${!p || !SP.allowed(p, 'shuffle')} onClick=${() => send({ action: 'shuffle', state: !p.shuffle })}><${Icon} name="shuffle" size=${16} /></button>`}
		<button class="sp-ib" title="Previous" disabled=${!p || !SP.allowed(p, 'previous')} onClick=${() => send({ action: 'previous' })}><${Icon} name="skipBack" size=${big} /></button>
		<button class="sp-ib sp-play" title=${playing ? 'Pause' : 'Play'} disabled=${!p || !SP.allowed(p, 'toggle')} onClick=${() => send({ action: playing ? 'pause' : 'play' })}><${Icon} name=${playing ? 'pause' : 'play'} size=${compact ? 15 : 20} /></button>
		<button class="sp-ib" title="Next" disabled=${!p || !SP.allowed(p, 'next')} onClick=${() => send({ action: 'next' })}><${Icon} name="skipFwd" size=${big} /></button>
		${!compact && html`<button class=${cx('sp-ib', p && p.repeat !== 'off' && 'on')} title=${'Repeat: ' + ((p && p.repeat) || 'off')} disabled=${!p || !SP.allowed(p, 'repeat')} onClick=${() => send({ action: 'repeat', state: SP.nextRepeat(p.repeat) })}><${Icon} name=${p && p.repeat === 'track' ? 'repeatOne' : 'repeat'} size=${16} /></button>`}
	</div>`
}

/** Seek bar: drag to scrub (commits on release), live progress otherwise. */
function Seek({ player, thin }) {
	const p = player
	const dur = (p && p.item && p.item.durationMs) || 0
	const [drag, setDrag] = useState(null)
	useTicker(!!(p && p.isPlaying) && drag == null)
	const pos = drag != null ? drag : SP.progressAt(p)
	const pct = (dur ? (pos / dur) * 100 : 0) + '%'
	const can = !!p && dur > 0 && SP.allowed(p, 'seek')
	const commit = (ms) => { setDrag(null); const dev = p.device && p.device.id; SP.control({ action: 'seek', positionMs: Math.round(ms), ...(dev ? { deviceId: dev } : {}) }).catch(() => {}) }
	if (thin) return html`<div class="sp-thin"><div class="sp-thin-fill" style=${{ width: pct }}></div></div>`
	return html`<div class="sp-seek">
		<span class="sp-time">${SP.fmtMs(pos)}</span>
		<input type="range" class="sp-range" min="0" max=${dur || 1} step="1000" value=${pos} disabled=${!can} style=${{ '--pct': pct }}
			onInput=${(e) => setDrag(Number(e.currentTarget.value))} onChange=${(e) => commit(Number(e.currentTarget.value))} aria-label="Seek" />
		<span class="sp-time">${SP.fmtMs(dur)}</span>
	</div>`
}

/** Volume: debounced while dragging so one drag is a handful of requests, not hundreds. */
function Volume({ device }) {
	const [v, setV] = useState(null)
	const t = useRef(null)
	useEffect(() => { setV(null) }, [device && device.id, device && device.volume])
	if (!device || device.supportsVolume === false || device.volume == null) return null
	const val = v != null ? v : device.volume
	const push = (n, now) => {
		clearTimeout(t.current)
		const go = () => SP.control({ action: 'volume', percent: n, deviceId: device.id }).catch(() => {})
		if (now) go(); else t.current = setTimeout(go, 350)
	}
	return html`<div class="sp-vol" title=${'Volume ' + val + '%'}>
		<button class="sp-ib" onClick=${() => { const n = val > 0 ? 0 : 50; setV(n); push(n, true) }} aria-label=${val > 0 ? 'Mute' : 'Unmute'}><${Icon} name=${val === 0 ? 'volumeX' : val < 50 ? 'volume1' : 'volume2'} size=${16} /></button>
		<input type="range" class="sp-range" min="0" max="100" step="1" value=${val} style=${{ '--pct': val + '%' }}
			onInput=${(e) => { const n = Number(e.currentTarget.value); setV(n); push(n) }} onChange=${(e) => push(Number(e.currentTarget.value), true)} aria-label="Volume" />
	</div>`
}

// ---------------------------------------------------------------- now playing (top bar)

/** Now playing, inside the top bar, while the toggle is on and Spotify is connected. */
export function NowPlaying({ route }) {
	const sp = useStore((s) => s.spotify)
	const on = useStore((s) => s.ui.spotifyBar)
	if (!on || !sp || !sp.connected || route.name === 'spotify') return null
	return html`<${NowPlayingChip} sp=${sp} />`
}

function NowPlayingChip({ sp }) {
	useSpotifyWatch(false)
	const p = sp.player
	const item = p && p.item
	if (!item) return null
	const dev = p.device
	const title = item.name + ' · ' + SP.artistLine(item) + (dev ? ' · on ' + dev.name : '')
	return html`<div class=${cx('sp-np-chip', p.isPlaying && 'playing')}>
		<a class="sp-chip-track" href="#/spotify" title=${title + ' (open the Spotify remote)'}>
			<${Cover} item=${item} size=${26} />
			<span class="sp-chip-text">
				<span class="sp-chip-name">${item.name}</span>
				<span class="sp-chip-sub">${SP.artistLine(item)}${dev && html`<span class="sp-chip-dev"> · <${Icon} name=${SP.deviceIcon(dev.type)} size=${10} /> ${dev.name}</span>`}</span>
			</span>
		</a>
		<${Controls} player=${p} compact />
		<button class="sp-ib sp-chip-x" title="Hide now playing (turn it back on from the Spotify page or Settings)" onClick=${() => { SP.writeBarPref(false); setUi({ spotifyBar: false }) }}><${Icon} name="x" size=${12} /></button>
		<${Seek} player=${p} thin />
	</div>`
}

// ---------------------------------------------------------------- page

export function SpotifyPage({ sub }) {
	const sp = useStore((s) => s.spotify)
	useEffect(() => { if (sub === 'connected') { toast('Spotify connected', 'ok'); history.replaceState(null, '', '#/spotify') } }, [sub])
	if (!sp) return html`<div class="page"><${Loading} /></div>`
	if (!sp.connected) return html`<div class="page sp-page"><div class="page-h"><h1>Spotify</h1></div><${Setup} sp=${sp} /></div>`
	return html`<${Remote} sp=${sp} />`
}

function BarToggle() {
	const on = useStore((s) => s.ui.spotifyBar)
	return html`<label class="toggle" title="Show what is playing in the top bar on every page">
		<input type="checkbox" checked=${!!on} onChange=${(e) => { const v = e.currentTarget.checked; SP.writeBarPref(v); setUi({ spotifyBar: v }) }} />
		<span class="toggle-track"><span class="toggle-thumb"></span></span>
		<span class="toggle-label">Now playing in header</span>
	</label>`
}

function Remote({ sp }) {
	useSpotifyWatch(true)
	const p = sp.player
	const item = p && p.item
	const [tab, setTab] = useState('devices')
	useNow(30000)
	useEffect(() => { SP.loadDevices().catch(() => {}) }, [])
	const tabs = [['devices', 'Devices', 'speaker'], ['queue', 'Up next', 'list'], ['search', 'Search', 'search']]
	return html`<div class="page sp-page">
		<div class="page-h">
			<h1>Spotify</h1>
			${sp.account && html`<${Ext} class="chip" href=${sp.account.url} title="Your Spotify profile">${sp.account.image ? html`<img class="sp-avatar" src=${sp.account.image} alt="" referrerpolicy="no-referrer" />` : html`<${Icon} name="user" size=${12} />`}${sp.account.name}</${Ext}>`}
			<span class="grow"></span>
			<${BarToggle} />
			<a class="btn btn-ghost btn-sm" href=${href.settings('spotify')}><${Icon} name="sliders" size=${14} /><span>Account</span></a>
		</div>
		${sp.error && html`<div class="notice warn sp-notice"><${Icon} name="alert" size=${14} /><span>${sp.error}</span></div>`}
		<div class="sp-grid">
			<div class="card sp-player">
				${item ? html`
					<div class="sp-np">
						<${Ext} href=${item.url} title="Open in Spotify"><${Cover} item=${item} size=${168} large /></${Ext}>
						<div class="sp-np-text">
							<div class="eyebrow">${p.isPlaying ? 'Now playing' : 'Paused'}${p.context && p.context.type ? ' · from ' + p.context.type : ''}</div>
							<${Ext} class="sp-np-name" href=${item.url}>${item.name}${item.explicit && html`<span class="sp-e" title="Explicit">E</span>`}</${Ext}>
							<div class="sp-np-artist">${SP.artistLine(item)}</div>
							${item.album && html`<div class="sp-np-album muted sm">${item.album}</div>`}
							${p.device && html`<div class="sp-np-dev"><${Icon} name=${SP.deviceIcon(p.device.type)} size=${13} /> Playing on <b>${p.device.name}</b>${p.device.isPrivate ? ' · private session' : ''}</div>`}
						</div>
					</div>
					<${Seek} player=${p} />
					<div class="sp-row">
						<span class="sp-side"></span>
						<${Controls} player=${p} />
						<span class="sp-side end"><${Volume} device=${p.device} /></span>
					</div>`
				: html`<${Empty} icon="music" title=${sp.playerAt ? 'Nothing playing' : 'Checking Spotify…'}>
						${sp.playerAt ? 'Start something from Search, or move playback to a device. Spotify lists devices where the app is open (or speakers that are on and signed in).' : html`<${Spinner} size=${12} />`}
					</${Empty}>`}
			</div>
			<div class="card flush sp-side-card">
				<div class="sp-tabs"><div class="seg sm">
					${tabs.map(([id, label, icon]) => html`<button key=${id} class=${cx('seg-btn', tab === id && 'on')} onClick=${() => setTab(id)}><${Icon} name=${icon} size=${13} />${label}</button>`)}
				</div></div>
				<div class="sp-side-b">
					${tab === 'devices' && html`<${Devices} sp=${sp} />`}
					${tab === 'queue' && html`<${Queue} key=${item ? item.uri : 'none'} />`}
					${tab === 'search' && html`<${Search} device=${p && p.device} />`}
				</div>
			</div>
		</div>
	</div>`
}

function Devices({ sp }) {
	const list = SP.sortDevices(sp.devices)
	const [busy, setBusy] = useState(null)
	const playing = !!(sp.player && sp.player.isPlaying)
	const transfer = async (d) => {
		setBusy(d.id)
		try { await SP.control({ action: 'transfer', deviceId: d.id, play: playing || !sp.player }) } catch {} finally { setBusy(null) }
	}
	return html`<div class="sp-devs">
		<div class="row sp-list-h"><span class="muted sm">${sp.devicesAt ? 'Updated ' + timeAgo(sp.devicesAt) : 'Loading devices…'}</span><span class="grow"></span>
			<${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${() => SP.loadDevices().catch(() => {})} title="Look for devices again" /></div>
		${list.length === 0 && sp.devicesAt > 0 && html`<div class="muted sm sp-pad">No devices found. Open Spotify on a phone, computer or speaker signed in to this account, then refresh.</div>`}
		${list.map((d) => html`<button key=${d.id || d.name} class=${cx('sp-dev', d.isActive && 'active')} disabled=${d.isRestricted || !d.id || !!busy} onClick=${() => !d.isActive && transfer(d)} title=${d.isRestricted ? 'This device cannot be controlled through the Web API' : d.isActive ? 'Playing here' : 'Move playback here'}>
			<span class="sp-dev-ic"><${Icon} name=${SP.deviceIcon(d.type)} size=${18} /></span>
			<span class="sp-dev-main">
				<span class="sp-dev-name">${d.name}</span>
				<span class="sp-dev-sub">${d.isActive ? (playing ? 'Playing' : 'Active') : d.type}${d.volume != null ? ' · ' + d.volume + '%' : ''}${d.isRestricted ? ' · restricted' : ''}</span>
			</span>
			${busy === d.id ? html`<${Spinner} size=${13} />` : d.isActive ? html`<span class=${cx('sp-eq', playing && 'on')}><i></i><i></i><i></i></span>` : html`<${Icon} name="steer" size=${14} />`}
		</button>`)}
	</div>`
}

function Queue() {
	const [q, setQ] = useState(null)
	const [err, setErr] = useState(null)
	const load = () => SP.loadQueue().then((v) => { setQ(v); setErr(null) }, setErr)
	useEffect(() => { load() }, [])
	if (err) return html`<div class="sp-pad"><${ErrorBox} error=${err} onRetry=${load} /></div>`
	if (!q) return html`<${Loading} />`
	const items = q.queue || []
	return html`<div class="sp-list">
		<div class="row sp-list-h"><span class="muted sm">${items.length ? items.length + ' up next' : 'The queue is empty'}</span><span class="grow"></span><${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${load} title="Reload the queue" /></div>
		${items.map((it, i) => html`<div key=${i + ':' + it.uri} class="sp-li">
			<${Cover} item=${it} size=${36} />
			<span class="sp-li-main"><span class="sp-li-name">${it.name}</span><span class="sp-li-sub">${SP.artistLine(it)}</span></span>
			<span class="sp-time muted">${SP.fmtMs(it.durationMs)}</span>
		</div>`)}
	</div>`
}

function Search({ device }) {
	const [q, setQ] = useState('')
	const [res, setRes] = useState(null)
	const [loading, setLoading] = useState(false)
	const [err, setErr] = useState(null)
	useEffect(() => {
		const term = q.trim()
		if (term.length < 2) { setRes(null); setErr(null); setLoading(false); return }
		const ac = new AbortController()
		setLoading(true)
		const t = setTimeout(() => SP.searchSpotify(term, ac.signal).then((v) => { setRes(v); setErr(null) }, (e) => { if (e.name !== 'AbortError') setErr(e) }).finally(() => { if (!ac.signal.aborted) setLoading(false) }), 350)
		return () => { clearTimeout(t); ac.abort() }
	}, [q])
	const dev = device && device.id ? { deviceId: device.id } : {}
	const play = (cmd) => SP.control({ action: 'play', ...dev, ...cmd }).catch(() => {})
	const queue = (uri) => SP.control({ action: 'queue', uri, ...dev }).then(() => toast('Added to the queue', 'ok')).catch(() => {})
	const row = (it, onPlay, extra) => html`<div key=${it.uri} class="sp-li">
		<${Cover} item=${it} size=${36} />
		<span class="sp-li-main"><span class="sp-li-name">${it.name}</span><span class="sp-li-sub">${it.type !== 'track' ? it.type + ' · ' : ''}${SP.artistLine(it)}</span></span>
		${extra}
		<button class="sp-ib" title="Play" onClick=${onPlay}><${Icon} name="play" size=${14} /></button>
	</div>`
	const none = res && !res.tracks.length && !res.albums.length && !res.playlists.length
	return html`<div class="sp-list">
		<div class="search-field sp-search"><${Icon} name="search" size=${14} /><input type="search" placeholder="Songs, albums, playlists…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} autocomplete="off" spellcheck="false" />${loading && html`<${Spinner} size=${12} />`}</div>
		${err && html`<div class="sp-pad"><${ErrorBox} error=${err} /></div>`}
		${res && res.tracks.length > 0 && html`<div class="eyebrow sp-eyebrow">Songs</div>`}
		${res && res.tracks.map((t) => row(t, () => play({ uris: [t.uri] }), html`<button class="sp-ib" title="Add to queue" onClick=${() => queue(t.uri)}><${Icon} name="plus" size=${14} /></button>`))}
		${res && res.albums.length > 0 && html`<div class="eyebrow sp-eyebrow">Albums</div>`}
		${res && res.albums.map((a) => row(a, () => play({ contextUri: a.uri })))}
		${res && res.playlists.length > 0 && html`<div class="eyebrow sp-eyebrow">Playlists</div>`}
		${res && res.playlists.map((a) => row(a, () => play({ contextUri: a.uri })))}
		${none && html`<div class="muted sm sp-pad">No matches.</div>`}
	</div>`
}

// ---------------------------------------------------------------- setup (also Settings > Spotify)

export function SpotifySettings() {
	const sp = useStore((s) => s.spotify)
	return html`<div>
		<${Setup} sp=${sp} />
		${sp && sp.connected && html`<${Section} title="Now playing in the header"><p class="muted sm">The top bar shows the track, device, progress and controls on every page. Hiding it also stops the hub from polling Spotify while you are elsewhere. Remembered per browser.</p><${BarToggle} /></${Section}>`}
	</div>`
}

export function Setup({ sp }) {
	const [cid, setCid] = useState((sp && sp.clientId) || '')
	useEffect(() => { setCid((sp && sp.clientId) || '') }, [sp && sp.clientId])
	if (!sp) return html`<${Loading} />`
	const dirty = cid.trim() !== (sp.clientId || '')
	return html`<div class="settings-form">
		<${Section} title="Spotify account">
			${sp.connected
				? html`<div class="row wrap">
						${sp.account && sp.account.image && html`<img class="sp-avatar lg" src=${sp.account.image} alt="" referrerpolicy="no-referrer" />`}
						<div><b>${(sp.account && sp.account.name) || 'Connected'}</b><div class="muted sm">Signed in through your own Spotify app. Tokens stay on the hub; browsers never see them.</div></div>
						<span class="grow"></span>
						<${AsyncButton} kind="ghost" icon="refresh" onClick=${SP.connectSpotify}>Sign in again</${AsyncButton}>
						<${AsyncButton} kind="danger-ghost" onClick=${SP.disconnectSpotify}>Disconnect</${AsyncButton}>
					</div>`
				: html`<p class="muted sm">Control playback on any of your Spotify devices from here, with what is playing shown in the top bar. Spotify requires a (free) developer app of your own; setting it up takes a minute.</p>`}
			${sp.error && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${sp.error}</span></div>`}
		</${Section}>
		<${Section} title=${sp.connected ? 'Spotify app' : 'Set up'}>
			<ol class="steps">
				<li>Open the <${Ext} href="https://developer.spotify.com/dashboard">Spotify developer dashboard</${Ext}> and <b>Create app</b> (any name and description). Under <b>Which API/SDKs</b> tick <b>Web API</b>.</li>
				<li>Add this <b>Redirect URI</b> exactly, then save:<div class="codeblock sp-uri"><pre class="wrap"><code>${sp.redirectUri}</code></pre></div></li>
				<li>Copy the app's <b>Client ID</b> here. No client secret is needed (sign-in uses PKCE).</li>
			</ol>
			<div class="row wrap">
				<input class="input mono sp-cid" placeholder="Client ID (32 characters)" value=${cid} onInput=${(e) => setCid(e.currentTarget.value)} spellcheck="false" autocomplete="off" />
				${dirty && html`<${AsyncButton} kind=${sp.clientId ? 'default' : 'primary'} onClick=${() => SP.saveClientId(cid.trim())}>Save</${AsyncButton}>`}
				${sp.clientId && !dirty && !sp.connected && html`<${AsyncButton} kind="primary" icon="external" onClick=${SP.connectSpotify}>Connect Spotify</${AsyncButton}>`}
			</div>
			<p class="field-hint">New apps run in Development mode: they work for accounts on the app's <b>User Management</b> list (your own account always works) and need Spotify Premium to control playback. Changing the client ID signs the current account out.</p>
		</${Section}>
	</div>`
}

