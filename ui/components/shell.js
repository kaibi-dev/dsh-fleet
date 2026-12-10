// App chrome: sidebar (drawer on mobile), top bar, global search, connection status.
import { html, useState, useEffect, useRef, useMemo } from '../lib/html.js'
import { useStore, setUi, setTheme, getState, patch } from '../lib/store.js'
import { href, navigate } from '../lib/router.js'
import { reconnectNow } from '../lib/live.js'
import { search, loadCursorChats, cursorChatsStale, CURSOR_CHATS_TTL_MS } from '../lib/actions.js'
import { errorText } from '../lib/api.js'
import { machineList, groupSessions, pendingBySession } from '../lib/model.js'
import { Icon, ProviderIcon, Spinner, MachineDot, Badge, Button, useNow } from './ui.js'
import { mergedHarnessThreads } from '../lib/harness.js'
import { cx, skey, sessionTitle, timeAgo, truncate, oneLine, toMs } from '../lib/util.js'
import { sessionStatus } from '../lib/seen.js'
import { saveMachineOrder, moveWorkspace, startDrag, reorderIds, wsOrderMode, setWsOrderMode } from '../lib/order.js'
import { toast } from '../lib/store.js'
import { openNewSession } from './newsession.js'
import { WorkspaceRepoBadge } from './repos.js'
import { AccessMark } from './access.js'
import { buildRepos, checkoutByPath } from '../lib/repos.js'
import { NowPlaying } from './spotify.js'
import { YouTubeTopbarButton } from './youtube.js'
import { toggleYouTubeDock } from '../lib/youtube.js'
import { toggleXDock } from '../lib/twitter.js'
import { XTopbarButton } from './twitter.js'
import { sidechatSet } from '../lib/prefs.js'

// ---------------------------------------------------------------- sidebar

export function Sidebar({ route }) {
	const machines = useStore((s) => s.machines)
	const sessions = useStore((s) => s.sessions)
	const workspaces = useStore((s) => s.workspaces)
	const interactions = useStore((s) => s.interactions)
	const ui = useStore((s) => s.ui)
	const me = useStore((s) => s.me)
	const loaded = useStore((s) => s.loaded)
	const cloud = useStore((s) => s.cursor.cloud)
	const cursorStatus = useStore((s) => s.cursor.status)
	const grokActive = useStore((s) => Object.values(s.grok.tasks).filter((t) => t.status === 'pending' || t.status === 'dispatched').length)
	const spotifyPlaying = useStore((s) => !!(s.spotify && s.spotify.connected && s.spotify.player && s.spotify.player.isPlaying))
	const grokUnread = useStore((s) => Object.values((s.grokChat.doc && s.grokChat.doc.statuses) || {}).reduce((n, st) => n + Number((st.client && st.client.unreadCount) || 0), 0))
	useNow(60000)
	const pendingCount = Object.keys(interactions).length
	const pend = useMemo(() => pendingBySession(interactions), [interactions])
	const list = machineList(machines)
	const activeCloud = cloud.agents.filter((a) => a.status === 'ACTIVE').length
	const n = route.name
	const cur = route.params || {}
	const seen = useStore((s) => s.seen)
	const prefs = useStore((s) => s.prefs)
	const pinnedRows = useMemo(() => (prefs && Array.isArray(prefs.pinned) ? prefs.pinned.map((k) => sessions[k]).filter((s) => s && !s.archived) : []), [prefs, sessions])
	const sideSet = useMemo(() => sidechatSet(prefs), [prefs])
	const mlistRef = useRef(null)
	const repoState = useStore((s) => s.repos)
	const ghState = useStore((s) => s.github)
	const builtRepos = useMemo(() => buildRepos({ repos: repoState, github: ghState }), [repoState, ghState])
	const repoAttention = useMemo(() => builtRepos.filter((r) => r.attention > 0).length, [builtRepos])
	const openPrCount = useMemo(() => builtRepos.reduce((n, r) => n + ((r.gh && r.gh.pulls && r.gh.pulls.length) || 0), 0), [builtRepos])
	const byPath = useMemo(() => checkoutByPath({ repos: repoState, github: ghState }), [repoState, ghState])

	return html`<nav class="sidebar" aria-label="Fleet">
		<div class="sb-head">
			<a class="brand" href="#/">
				<span class="brand-mark"><${Icon} name="grid" size=${15} /></span>
				<span class="brand-name">DSH Fleet</span>
			</a>
			<${ConnPill} />
			<button class="sb-close only-mobile" onClick=${() => setUi({ sidebarOpen: false })} aria-label="Close menu"><${Icon} name="x" /></button>
		</div>
		<div class="sb-scroll">
			<div class="sb-nav">
				<${NavItem} icon="activity" label="Overview" href=${href.overview()} active=${n === 'overview'} />
				<${NavItem} icon="inbox" label="Inbox" href=${href.inbox()} active=${n === 'inbox'} badge=${pendingCount || null} badgeTone="warn" />
				<${NavItem} icon="git" label="Repositories" href=${href.repos()} active=${n === 'repos' || n === 'repo'} badge=${repoAttention || null} badgeTone="info" />
				<${NavItem} icon="fork" label="Pull requests" href=${href.prs()} active=${n === 'prs'} badge=${openPrCount || null} badgeTone="accent" />
				<${NavItem} icon="kanban" label="ClickUp" href=${href.clickup()} active=${n === 'clickup'} />
				<${NavItem} icon="bot" label="Grok Bot" href=${href.grok()} active=${n === 'grok'} badge=${grokUnread || grokActive || null} />
				<${NavItem} icon="cloud" label="Cursor cloud" href=${href.cloud()} active=${n === 'cloud' || n === 'cloud-agent'} badge=${activeCloud || null} spin=${activeCloud > 0} />
			</div>
			<div class="sb-tools" aria-label="Tools and media">
				<a class=${cx('sb-tool', n === 'usage' && 'active')} href=${href.usage()} title="Usage & cost (g u)"><${Icon} name="coins" size=${13} /><span>Usage</span></a>
				<a class=${cx('sb-tool', n === 'schedules' && 'active')} href=${href.schedules()} title="Automations"><${Icon} name="calendar" size=${13} /><span>Schedules</span></a>
				<a class=${cx('sb-tool', n === 'spotify' && 'active')} href=${href.spotify()} title="Spotify remote (g m)"><${Icon} name="music" size=${13} /><span>Spotify</span>${spotifyPlaying && html`<span class="sb-tool-dot ok"></span>`}</a>
				<button type="button" class=${cx('sb-tool', (n === 'youtube' || (ui.ytDock && ui.ytDock.open)) && 'active')} onClick=${() => { setUi({ sidebarOpen: false }); if (n === 'youtube') navigate(href.overview()); toggleYouTubeDock() }} title="YouTube & Shorts panel (Mod+Shift+Y)"><${Icon} name="youtube" size=${13} /><span>YouTube</span>${ui.ytDock && ui.ytDock.open && ui.ytDock.playing ? html`<span class="sb-tool-dot yt"></span>` : ui.yt && ui.yt.workMode ? html`<span class="sb-tool-dot warn"></span>` : null}</button>
				<button type="button" class=${cx('sb-tool', (n === 'twitter' || (ui.xDock && ui.xDock.open)) && 'active')} onClick=${() => { setUi({ sidebarOpen: false }); if (n === 'twitter') navigate(href.overview()); toggleXDock() }} title="X (Twitter) panel (Mod+Shift+X)"><${Icon} name="xLogo" size=${12} /><span>X / Twitter</span></button>
			</div>
			${pinnedRows.length > 0 && html`<div class="sb-pinned">
				<div class="sb-section"><span><${Icon} name="pin" size=${11} /> Pinned</span><span class="wsg-count">${pinnedRows.length}</span></div>
				<div class="sb-pinned-list">${pinnedRows.map((s) => html`<${SessionRow} key=${'pin:' + s.machineId + ':' + s.sessionId} s=${s} status=${sessionStatus({ ...s, pending: Math.max(s.pending || 0, pend.get(skey(s.machineId, s.sessionId)) || 0) }, seen)} active=${cur.machineId === s.machineId && cur.sessionId === s.sessionId} pending=${Math.max(s.pending || 0, pend.get(skey(s.machineId, s.sessionId)) || 0)} />`)}</div>
			</div>`}
			<div class="sb-section">
				<span>Machines</span>
				<div class="sb-section-actions">
					<button class=${cx('sb-mini', ui.showArchived && 'on')} title=${ui.showArchived ? 'Hide archived sessions' : 'Show archived sessions'} onClick=${() => { const v = !ui.showArchived; try { localStorage.setItem('fleet.showArchived', v ? '1' : '0') } catch {} setUi({ showArchived: v }) }}><${Icon} name="archive" size=${13} /></button>
					<button class="sb-mini" title="New session (n)" onClick=${() => openNewSession()}><${Icon} name="plus" size=${14} /></button>
				</div>
			</div>
			${!loaded && html`<div class="sb-empty"><${Spinner} size=${12} /> Connecting to hub…</div>`}
			${loaded && !list.length && html`<div class="sb-empty">No machines yet. <a href=${href.settings('machines')}>Add one</a></div>`}
			<div class="mlist" ref=${mlistRef}>
				${list.map((m) => html`<${MachineNode} key=${m.id} machine=${m} repoPaths=${byPath[m.id]} sessions=${sessions} sideSet=${sideSet} ws=${workspaces[m.id]} pend=${pend} ui=${ui} cur=${cur} routeName=${n} cursor=${cursorStatus[m.id]} seen=${seen} onDragHandle=${(ev) => startDrag(ev, { container: mlistRef.current, id: m.id, onDrop: (id, before) => saveMachineOrder(reorderIds(list.map((x) => x.id), id, before)).catch((e) => toast('Could not save machine order: ' + e.message, 'error')) })} />`)}
			</div>
		</div>
		<div class="sb-foot">
			<div class="me" title=${me ? JSON.stringify(me) : ''}>
				<span class="avatar">${initials(me)}</span>
				<span class="me-name">${meName(me)}</span>
			</div>
			<a class=${cx('sb-mini', n === 'settings' && 'on')} href=${href.settings()} title="Settings (Mod+,)" aria-label="Settings"><${Icon} name="sliders" size=${14} /></a>
			<button class="sb-mini" title="Toggle theme" onClick=${() => setTheme(ui.theme === 'dark' ? 'light' : 'dark')}><${Icon} name=${ui.theme === 'dark' ? 'sun' : 'moon'} size=${14} /></button>
		</div>
	</nav>`
}

export const meName = (me) => (me && (me.displayName || me.name || me.login)) || (typeof me === 'string' ? me : 'Signed in')
function initials(me) {
	const n = meName(me)
	return n.split(/[\s@._-]+/).filter(Boolean).slice(0, 2).map((x) => x[0].toUpperCase()).join('') || '?'
}

function NavItem({ icon, label, href: h, active, badge, badgeTone = 'accent', spin, extra }) {
	return html`<a class=${cx('nav-item', active && 'active')} href=${h}>
		<${Icon} name=${icon} size=${15} />
		<span class="nav-label">${label}</span>
		${spin && html`<${Spinner} size=${10} />`}
		${extra}
		${badge != null && html`<${Badge} tone=${badgeTone}>${badge}</${Badge}>`}
	</a>`
}

function MachineNode({ machine: m, sessions, sideSet, ws, pend, ui, cur, routeName, cursor, seen, onDragHandle, repoPaths }) {
	const key = 'm:' + m.id
	const collapsed = !!ui.collapsed[key]
	const order = (ui.wsOrder && ui.wsOrder[m.id]) || wsOrderMode(m.id)
	const visibleSessions = useMemo(() => {
		if (!sideSet || !sideSet.size) return sessions
		const out = {}
		for (const [k, v] of Object.entries(sessions)) {
			if (sideSet.has(k) && !(cur.machineId === v.machineId && cur.sessionId === v.sessionId)) continue
			out[k] = v
		}
		return out
	}, [sessions, sideSet, cur.machineId, cur.sessionId])
	const harness = useStore((s) => s.harness)
	const hThreads = useMemo(() => mergedHarnessThreads(harness, m.id).filter((t) => t.driver !== 'cursor'), [harness, m.id])
	const groups = useMemo(() => {
		const base = groupSessions(m.id, visibleSessions, ws, ui.showArchived, order).map((g) => ({ ...g, sessions: [...g.sessions] }))
		const normPath = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase()
		for (const ht of hThreads) {
			const row = { _harness: true, machineId: m.id, sessionId: ht.instanceId + ':' + ht.threadId, instanceId: ht.instanceId, threadId: ht.threadId, driver: ht.driver, title: ht.title, cwd: ht.cwd, running: !!ht.running, status: ht.status, updatedAt: ht.updatedAt, pending: 0 }
			const np = normPath(ht.cwd)
			let target = np ? base.find((g) => normPath(g.path) === np) : null
			if (!target && np) {
				target = { id: 'h:' + np, path: ht.cwd, title: ht.cwd.split(/[\\/]/).filter(Boolean).pop() || ht.cwd, sessions: [], running: 0, pending: 0 }
				base.push(target)
			}
			if (!target) {
				target = base.find((g) => g.id === 'h:other')
				if (!target) { target = { id: 'h:other', path: '', title: 'Other threads', sessions: [], running: 0, pending: 0 }; base.push(target) }
			}
			target.sessions.push(row)
			if (row.running) target.running = (target.running || 0) + 1
		}
		for (const g of base) g.sessions.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0))
		return base
	}, [m.id, visibleSessions, ws, ui.showArchived, order, hThreads])
	const dsh = m.info && m.info.dsh
	const active = cur.machineId === m.id
	const toggle = () => setUi((u) => ({ collapsed: { ...u.collapsed, [key]: !collapsed } }))
	const wsRef = useRef(null)
	// Roll-up for a folded machine: how many sessions are ready to read.
	const readyCount = useMemo(() => groups.reduce((n, g) => n + g.sessions.filter((x) => sessionStatus(x, seen) === 'ready').length, 0), [groups, seen])
	const onWsDrop = (wid, beforeId) => {
		if (order !== 'manual') setWsOrderMode(m.id, 'manual')
		const hostedIds = groups.filter((g) => g.workspaceId).map((g) => g.workspaceId)
		// Only host workspaces can move; dropping before a loose folder means "to the end".
		const before = beforeId && hostedIds.includes(beforeId) ? beforeId : null
		moveWorkspace(m.id, wid, before).catch(() => {})
	}
	return html`<div class=${cx('mnode', !m.online && 'offline')} data-drag-id=${m.id}>
		<div class=${cx('mnode-h', active && routeName === 'machine' && 'active')}>
			<span class="drag-h" title="Drag to reorder machines" onPointerDown=${onDragHandle}><${Icon} name="grip" size=${12} /></span>
			<button class="twisty" onClick=${toggle} aria-label=${collapsed ? 'Expand' : 'Collapse'}><${Icon} name=${collapsed ? 'chevR' : 'chevD'} size=${13} /></button>
			<a class="mnode-link" href=${href.machine(m.id)}>
				<${MachineDot} machine=${m} />
				<span class="mnode-label">${m.label}</span>
				<span class="mnode-meta">${m.online ? (dsh ? dsh.surface + (dsh.version ? ' ' + shortVer(dsh.version) : '') : '') : 'offline'}</span>
			</a>
			${m.runningCount > 0 && html`<${Spinner} size=${10} />`}
			${readyCount > 0 && html`<span class="ready-pill" title=${readyCount + ' finished, not yet read'}>${readyCount}</span>`}
			${m.pendingCount > 0 && html`<${Badge} tone="warn">${m.pendingCount}</${Badge}>`}
			<button class=${cx('sb-mini', 'ws-order')} title=${order === 'manual' ? 'Workspaces: your order (drag folders). Click for most recent first' : 'Workspaces: most recent first. Click for your order'} onClick=${() => setWsOrderMode(m.id, order === 'manual' ? 'recent' : 'manual')}><${Icon} name=${order === 'manual' ? 'list' : 'clock'} size=${12} /></button>
		</div>
		${!collapsed && html`<div class="mnode-b">
			${!groups.length && html`<div class="sb-empty sm">No sessions</div>`}
			<div class="wslist" ref=${wsRef}>
				${groups.map((g) => html`<${WsGroup} key=${g.id} g=${g} m=${m} repo=${repoPaths && g.path ? repoPaths[g.path] : null} pend=${pend} ui=${ui} cur=${cur} seen=${seen} draggable=${!!g.workspaceId && m.online && !m.readOnly} onDragHandle=${(ev) => startDrag(ev, { container: wsRef.current, id: g.workspaceId, onDrop: onWsDrop })} />`)}
			</div>
			${cursor && cursor.installed && html`<${CursorChatsNode} m=${m} ui=${ui} cur=${cur} routeName=${routeName} />`}
		</div>`}
	</div>`
}
const shortVer = (v) => String(v).replace(/^v/, '').slice(0, 14)

function WsGroup({ g, m, pend, ui, cur, seen, draggable, onDragHandle, repo }) {
	const key = 'g:' + m.id + ':' + g.id
	const collapsed = !!ui.collapsed[key]
	const [more, setMore] = useState(false)
	const LIMIT = 6
	const status = (s) => sessionStatus({ ...s, pending: Math.max(s.pending || 0, pend.get(skey(s.machineId, s.sessionId)) || 0) }, seen)
	// Keep anything that needs attention visible even past the "show more" fold.
	const attention = (s) => { const st = status(s); return st !== 'idle' || (cur.machineId === m.id && cur.sessionId === s.sessionId) }
	const shown = more ? g.sessions : g.sessions.filter((s, i) => i < LIMIT || attention(s))
	const ready = g.sessions.filter((s) => status(s) === 'ready').length
	return html`<div class="wsg" data-drag-id=${g.workspaceId || undefined}>
		<div class="wsg-hrow">
			${draggable ? html`<span class="drag-h" title="Drag to reorder workspaces (saved on the host)" onPointerDown=${onDragHandle}><${Icon} name="grip" size=${11} /></span>` : html`<span class="drag-h ghost"></span>`}
			<button class="wsg-h" title=${g.path || ''} onClick=${() => setUi((u) => ({ collapsed: { ...u.collapsed, [key]: !collapsed } }))}>
				<${Icon} name="folder" size=${12} />
				<span class="wsg-title">${g.title}</span>
				${collapsed && g.running && html`<${Spinner} size=${9} />`}
				${collapsed && ready > 0 && html`<span class="ready-pill sm">${ready}</span>`}
				${collapsed && g.pending > 0 && html`<${Badge} tone="warn">${g.pending}</${Badge}>`}
				<${WorkspaceRepoBadge} c=${repo} />
				<span class="wsg-count">${g.sessions.length}</span>
			</button>
		</div>
		${!collapsed && html`<div class="wsg-b">
			${shown.map((s) => html`<${SessionRow} key=${s.sessionId} s=${s} status=${s._harness ? (s.running ? 'running' : 'idle') : status(s)} active=${s._harness ? (cur.machineId === m.id && cur.instanceId === s.instanceId && cur.threadId === s.threadId) : (cur.machineId === m.id && cur.sessionId === s.sessionId)} pending=${s._harness ? 0 : Math.max(s.pending || 0, pend.get(skey(s.machineId, s.sessionId)) || 0)} />`)}
			${g.sessions.length > shown.length || more ? html`<button class="srow more" onClick=${() => setMore(!more)}>${more ? 'Show less' : 'Show ' + (g.sessions.length - shown.length) + ' more'}</button>` : null}
		</div>`}
	</div>`
}

export function StatusDot({ status, size = 10 }) {
	if (status === 'running') return html`<${Spinner} size=${size} />`
	if (status === 'pending') return html`<span class="sdot pending" title="Waiting for you"></span>`
	if (status === 'ready') return html`<span class="sdot ready" title="Finished: ready to read or follow up"></span>`
	return html`<span class="srow-dot"></span>`
}

function SessionRow({ s, status, active, pending }) {
	if (s._harness) {
		const isLim = s.status === 'limited'
		return html`<a class=${cx('srow', active && 'active')} href=${href.harnessThread(s.machineId, s.instanceId, s.threadId)} title=${(s.title || s.driver) + (isLim ? ' (limited)' : '')}>
			<span class="srow-state">${s.running ? html`<${Spinner} size=${10} />` : isLim ? html`<span class="sdot limited" title="Usage limit reached"></span>` : html`<${ProviderIcon} driver=${s.driver} size=${12} />`}</span>
			<span class="srow-title">${s.title || s.driver}</span>
			${s.running && html`<${ProviderIcon} driver=${s.driver} size=${11} class="srow-picon" />`}
			<span class="srow-time">${compactAgo(s.updatedAt)}</span>
		</a>`
	}
	const st = status || (s.running ? 'running' : 'idle')
	return html`<a class=${cx('srow', active && 'active', s.archived && 'archived', st === 'ready' && 'is-ready')} href=${href.session(s.machineId, s.sessionId)} title=${sessionTitle(s) + (st === 'ready' ? ' (finished, unread)' : '')}>
		<span class="srow-state"><${StatusDot} status=${st} /></span>
		<span class="srow-title">${sessionTitle(s)}</span>
		<${AccessMark} s=${s} />
		${s.childCount > 0 && html`<span class="srow-kids" title=${s.childCount + ' subagent sessions'}>+${s.childCount}</span>`}
		${s.queue > 0 && html`<span class="srow-kids" title=${s.queue + ' queued / steering'}>Q${s.queue}</span>`}
		${pending > 0 ? html`<${Badge} tone="warn">${pending}</${Badge}>` : html`<span class="srow-time">${compactAgo(s.updatedAt)}</span>`}
	</a>`
}

export function compactAgo(t) {
	const ms = toMs(t)
	if (!ms) return ''
	const s = (Date.now() - ms) / 1000
	if (s < 60) return 'now'
	if (s < 3600) return Math.floor(s / 60) + 'm'
	if (s < 86400) return Math.floor(s / 3600) + 'h'
	if (s < 86400 * 7) return Math.floor(s / 86400) + 'd'
	return Math.floor(s / 86400 / 7) + 'w'
}

function CursorChatsNode({ m, ui, cur, routeName }) {
	const key = 'c:' + m.id
	const collapsed = ui.collapsed[key] !== false // collapsed by default
	const chats = useStore((s) => s.cursor.chats[m.id])
	const runs = useStore((s) => s.cursor.runs)
	const running = Object.values(runs).filter((r) => r.machineId === m.id && r.status === 'running')
	useEffect(() => {
		if (collapsed || !m.online) return
		if (cursorChatsStale(chats)) loadCursorChats(m.id, { quiet: !!chats })
		const t = setInterval(() => { if (document.visibilityState === 'visible') loadCursorChats(m.id, { quiet: true }) }, CURSOR_CHATS_TTL_MS)
		return () => clearInterval(t)
	}, [collapsed, m.online])
	const items = (chats && chats.items) || []
	return html`<div class="wsg cursor-node">
		<button class="wsg-h" onClick=${() => setUi((u) => ({ collapsed: { ...u.collapsed, [key]: !collapsed } }))}>
			<${Icon} name="pointer" size=${12} />
			<span class="wsg-title">Cursor chats</span>
			${running.length > 0 && html`<${Spinner} size=${9} />`}
			<span class="wsg-count">${chats ? items.length : ''}</span>
		</button>
		${!collapsed && html`<div class="wsg-b">
			${chats && chats.loading && !items.length && html`<div class="sb-empty sm"><${Spinner} size=${10} /> Loading…</div>`}
			${chats && chats.error && html`<div class="sb-empty sm err">${truncate(chats.error, 60)}</div>`}
			${chats && !chats.loading && !chats.error && !items.length && html`<div class="sb-empty sm">No Cursor chats</div>`}
			${running.filter((r) => !r.chatId).map((r) => html`<a key=${r.runId} class=${cx('srow', cur.runId === r.runId && 'active')} href=${href.cursorRun(m.id, r.runId)}>
				<span class="srow-state"><${Spinner} size=${10} /></span><span class="srow-title">${truncate(oneLine(r.prompt), 60) || 'New chat'}</span></a>`)}
			${items.slice(0, 8).map((c) => html`<a key=${c.chatId} class=${cx('srow', routeName === 'cursor-chat' && cur.chatId === c.chatId && 'active')} href=${href.cursorChat(m.id, c.chatId)} title=${c.name || ''}>
				<span class="srow-state">${c.running || running.some((r) => r.chatId === c.chatId) ? html`<${Spinner} size=${10} />` : html`<span class="srow-dot cursor"></span>`}</span>
				<span class="srow-title">${c.name || 'Untitled chat'}</span>
				<span class="srow-time">${compactAgo(c.updatedAt)}</span>
			</a>`)}
			${items.length > 8 && html`<a class="srow more" href=${href.machine(m.id)}>All ${items.length} chats →</a>`}
		</div>`}
	</div>`
}

// ---------------------------------------------------------------- connection

export function ConnPill() {
	const conn = useStore((s) => s.conn)
	useNow(1000)
	const label = conn.status === 'open' ? 'Live' : conn.status === 'connecting' ? 'Connecting' : conn.retryAt ? 'Retry ' + Math.max(0, Math.ceil((conn.retryAt - Date.now()) / 1000)) + 's' : 'Offline'
	return html`<button class=${cx('conn', 'conn-' + conn.status)} title=${conn.lastError || (conn.status === 'open' ? 'Live updates connected' : 'Click to reconnect now')} onClick=${() => conn.status !== 'open' && reconnectNow()}>
		<span class="conn-dot"></span><span class="conn-label">${label}</span>
	</button>`
}

export function ConnBanner() {
	const conn = useStore((s) => s.conn)
	if (conn.status === 'open' || !conn.everConnected) return null
	return html`<div class="banner warn">
		<${Icon} name="wifiOff" size=${14} />
		<span>Live connection lost — showing stale data. ${conn.lastError ? '(' + conn.lastError + ')' : ''}</span>
		<${Button} size="sm" kind="ghost" onClick=${reconnectNow}>Reconnect now</${Button}>
	</div>`
}

// ---------------------------------------------------------------- top bar

export function Topbar({ title, route }) {
	const pending = useStore((s) => Object.keys(s.interactions).length)
	return html`<header class="topbar">
		<button class="tb-btn only-mobile" aria-label="Menu" onClick=${() => setUi({ sidebarOpen: true })}>
			<${Icon} name="menu" size=${18} />
			${pending > 0 && html`<span class="tb-dot"></span>`}
		</button>
		<div class="tb-title">${title}</div>
		<${Search} />
		<${NowPlaying} route=${route} />
		<${YouTubeTopbarButton} route=${route} />
		<${XTopbarButton} route=${route} />
		<a class=${cx('tb-btn', 'tb-inbox', route.name === 'inbox' && 'active')} href=${href.inbox()} title="Inbox (g i)">
			<${Icon} name="inbox" size=${17} />
			${pending > 0 && html`<span class="tb-count">${pending}</span>`}
		</a>
		<${Button} kind="primary" size="sm" icon="plus" class="tb-new" title="New session (n)" onClick=${() => openNewSession()}><span class="hide-sm">New session</span></${Button}>
	</header>`
}

function Search() {
	const [q, setQ] = useState('')
	const [open, setOpen] = useState(false)
	const [mobileOpen, setMobileOpen] = useState(false)
	const [res, setRes] = useState(null)
	const [loading, setLoading] = useState(false)
	const [sel, setSel] = useState(0)
	const input = useRef(null)
	const box = useRef(null)
	const sessions = useStore((s) => s.sessions)
	const machines = useStore((s) => s.machines)
	const grokDoc = useStore((s) => s.grokChat && s.grokChat.doc)
	const grokAgents = (grokDoc && grokDoc.agents) || []
	const grokById = useMemo(() => Object.fromEntries(grokAgents.map((a) => [a.agentId, a])), [grokAgents])

	useEffect(() => {
		// focus synchronously so keystrokes typed right after "/" land in the field
		const focus = () => { if (input.current) input.current.focus(); setMobileOpen(true); setOpen(true); setTimeout(() => input.current && input.current.focus(), 0) }
		document.addEventListener('fleet:focus-search', focus)
		const click = (e) => { if (box.current && !box.current.contains(e.target)) { setOpen(false); setMobileOpen(false) } }
		document.addEventListener('pointerdown', click)
		return () => { document.removeEventListener('fleet:focus-search', focus); document.removeEventListener('pointerdown', click) }
	}, [])

	useEffect(() => {
		const term = q.trim()
		if (term.length < 2) { setRes(null); setLoading(false); return }
		const ac = new AbortController()
		setLoading(true)
		const t = setTimeout(async () => {
			try { setRes(await search(term, ac.signal)) } catch (e) { if (e.name !== 'AbortError') setRes({ items: [], grokItems: [], errors: [{ machineId: null, message: errorText(e) }] }) } finally { if (!ac.signal.aborted) setLoading(false) }
		}, 220)
		return () => { clearTimeout(t); ac.abort() }
	}, [q])

	const term = q.trim().toLowerCase()
	const titleHits = useMemo(() => {
		if (!term) return []
		return Object.values(sessions).filter((s) => sessionTitle(s).toLowerCase().includes(term) || (s.cwd || '').toLowerCase().includes(term))
			.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 6)
	}, [term, sessions])
	const botHits = useMemo(() => {
		if (!term) return []
		return grokAgents.filter((a) => String(a.name || '').toLowerCase().includes(term)).slice(0, 4)
	}, [term, grokAgents])
	const contentHits = ((res && res.items) || []).slice(0, 20)
	const grokHits = ((res && res.grokItems) || []).slice(0, 15)
	const all = [
		...titleHits.map((s) => ({ kind: 'session', machineId: s.machineId, sessionId: s.sessionId, snippet: s.cwd || '' })),
		...botHits.map((a) => ({ kind: 'bot', agentId: a.agentId, name: a.name || a.agentId })),
		...contentHits.map((it) => ({ kind: 'msg', ...it })),
		...grokHits.map((it) => ({ kind: 'grok-msg', ...it })),
	]
	useEffect(() => setSel(0), [q])

	const go = (it) => {
		if (!it) return
		if (it.kind === 'bot' || it.kind === 'grok-msg') {
			if (it.entryId) patch('grokChat', (g) => ({ ...g, jumpTo: { agentId: it.agentId, entryId: it.entryId, seq: Number(it.seq) || 0, at: Date.now() } }))
			navigate(href.grokChat(it.agentId))
		} else {
			navigate(href.session(it.machineId, it.sessionId))
		}
		setOpen(false); setMobileOpen(false); setQ(''); input.current && input.current.blur()
	}
	const onKey = (e) => {
		if (e.key === 'ArrowDown') { e.preventDefault(); setSel((x) => Math.min(all.length - 1, x + 1)) }
		else if (e.key === 'ArrowUp') { e.preventDefault(); setSel((x) => Math.max(0, x - 1)) }
		else if (e.key === 'Enter') { e.preventDefault(); go(all[sel]) }
		else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); setMobileOpen(false); input.current && input.current.blur() }
	}
	const errText = (m) => (typeof m === 'string' ? m : (m && typeof m === 'object' && m.message) ? String(m.message) : String(m || 'Search failed'))
	const row = (it, i, kind) => {
		if (it.kind === 'bot' || it.kind === 'grok-msg') {
			const ag = grokById[it.agentId]
			return html`<button key=${kind + it.agentId + (it.entryId || '')} class=${cx('sr-item', i === sel && 'sel')} onMouseEnter=${() => setSel(i)} onClick=${() => go(it)}>
				<${Icon} name="bot" size=${13} />
				<span class="sr-main">
					<span class="sr-title">${(ag && ag.name) || it.name || it.agentId}</span>
					${it.snippet && html`<span class="sr-snip">${truncate(oneLine(it.snippet), 160)}</span>`}
				</span>
				<span class="sr-meta">Grok Bot${it.timestampMs ? ' · ' + timeAgo(it.timestampMs) : ''}</span>
			</button>`
		}
		const s = sessions[skey(it.machineId, it.sessionId)]
		const m = machines[it.machineId]
		const when = (s && s.updatedAt) || it.updatedAt
		return html`<button key=${kind + it.machineId + it.sessionId + i} class=${cx('sr-item', i === sel && 'sel')} onMouseEnter=${() => setSel(i)} onClick=${() => go(it)}>
			<${MachineDot} machine=${m || { id: it.machineId }} />
			<span class="sr-main">
				<span class="sr-title">${s ? sessionTitle(s) : (it.title || it.sessionId)}</span>
				${it.snippet && html`<span class="sr-snip">${truncate(oneLine(it.snippet), 160)}</span>`}
			</span>
			<span class="sr-meta">${(m && m.label) || it.machineId}${when ? ' · ' + timeAgo(when) : ''}</span>
		</button>`
	}
	let off = 0
	const oTitle = off; off += titleHits.length
	const oBot = off; off += botHits.length
	const oContent = off; off += contentHits.length
	const oGrok = off
	return html`<div class=${cx('search', mobileOpen && 'mobile-open')} ref=${box}>
		<button class="tb-btn only-mobile search-toggle" aria-label="Search" onClick=${() => { setMobileOpen(true); setOpen(true); setTimeout(() => input.current && input.current.focus(), 0) }}><${Icon} name="search" size=${17} /></button>
		<div class="search-field">
			<${Icon} name="search" size=${14} />
			<input ref=${input} type="search" placeholder="Search sessions & Grok Bot chats…" value=${q} onInput=${(e) => { setQ(e.currentTarget.value); setOpen(true) }} onFocus=${() => setOpen(true)} onKeyDown=${onKey} aria-label="Search sessions and chats" autocomplete="off" spellcheck="false" />
			${loading ? html`<${Spinner} size=${12} />` : html`<kbd class="hide-sm">/</kbd>`}
			<button class="only-mobile tb-btn sm" aria-label="Close search" onClick=${() => { setMobileOpen(false); setOpen(false) }}><${Icon} name="x" size=${15} /></button>
		</div>
		${open && term.length > 0 && html`<div class="search-pop">
			${titleHits.length > 0 && html`<div class="sr-group">Sessions</div>`}
			${titleHits.map((s, i) => row({ kind: 'session', machineId: s.machineId, sessionId: s.sessionId, snippet: s.cwd || '' }, oTitle + i, 't'))}
			${botHits.length > 0 && html`<div class="sr-group">Grok Bots</div>`}
			${botHits.map((a, i) => row({ kind: 'bot', agentId: a.agentId, name: a.name || a.agentId }, oBot + i, 'b'))}
			${contentHits.length > 0 && html`<div class="sr-group">DSH Messages</div>`}
			${contentHits.map((it, i) => row({ kind: 'msg', ...it }, oContent + i, 'c'))}
			${grokHits.length > 0 && html`<div class="sr-group">Grok Bot Messages</div>`}
			${grokHits.map((it, i) => row({ kind: 'grok-msg', ...it }, oGrok + i, 'g'))}
			${!all.length && !loading && html`<div class="sr-empty">${term.length < 2 ? 'Keep typing…' : res ? 'No matches across the fleet' : ''}</div>`}
			${!all.length && loading && html`<div class="sr-empty"><${Spinner} size=${12} /> Searching every machine…</div>`}
			${res && res.errors && res.errors.length > 0 && html`<div class="sr-errors">${res.errors.map((e) => html`<div><${Icon} name="alert" size=${12} /> ${(machines[e.machineId] && machines[e.machineId].label) || e.machineId || 'hub'}: ${errText(e.message)}</div>`)}</div>`}
		</div>`}
	</div>`
}