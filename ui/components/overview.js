// Fleet overview + machine detail page.
import { html, useEffect, useMemo, useState } from '../lib/html.js'
import { useStore, patch } from '../lib/store.js'
import { href } from '../lib/router.js'
import { machineList, isChild, groupSessions } from '../lib/model.js'
import { loadCursorStatus, loadCursorChats, cursorIde, updateAgent, grokDoc, grokMarkRead } from '../lib/actions.js'
import { errorText } from '../lib/api.js'
import { toast } from '../lib/store.js'
import { Icon, PlatformIcon, MachineDot, Spinner, Badge, Button, AsyncButton, Empty, Pill, Tag, Section, useNow, Loading, ErrorBox } from './ui.js'
import { BulkAccess, AccessMark } from './access.js'
import { openNewSession } from './newsession.js'
import { usePricing } from './usage.js'
import { sessionCost, fmtUsd, compactTokens, totalTokens } from '../lib/usage.js'
import { sessionStatus, markAllSeen } from '../lib/seen.js'
import { cx, timeAgo, fmtDuration, fmtBytes, sessionTitle, lastResponse, truncate, oneLine, platformLabel, machineColor, shortPath, modelLabel, modelOf, toMs } from '../lib/util.js'
import { GrokBotCard, pinsOf, agentColor, plainPreview } from './grok.js'
import { liveOf, clientOf, activityLabel } from '../lib/grok-chat.js'
import { TodoPreview } from './todos.js'
import { activeTodosOf } from '../lib/todos.js'
import { sidechatSet } from '../lib/prefs.js'
import { skey } from '../lib/util.js'

export function Overview() {
	const machines = useStore((s) => s.machines)
	const sessions = useStore((s) => s.sessions)
	const loaded = useStore((s) => s.loaded)
	const pending = useStore((s) => Object.keys(s.interactions).length)
	const runs = useStore((s) => s.cursor.runs)
	const cloud = useStore((s) => s.cursor.cloud.agents)
	const seen = useStore((s) => s.seen)
	const prefs = useStore((s) => s.prefs)
	const sideSet = useMemo(() => sidechatSet(prefs), [prefs])
	const grok = useStore((s) => s.grokChat.doc)
	useEffect(() => { if (!grok) grokDoc().then((d) => d && patch('grokChat', (g) => ({ ...g, doc: g.doc || d }))).catch(() => {}) }, [])
	useNow(30000)
	const bots = useMemo(() => ((grok && grok.agents) || []).filter((a) => a && a.agentId), [grok])
	const botStatus = (grok && grok.statuses) || {}
	const botUnreadOf = (a) => Number((clientOf(botStatus[a.agentId]) || {}).unreadCount || 0)
	const botAt = (a) => Number((clientOf(botStatus[a.agentId]) || {}).lastActivityAtMs || 0)
	const botWorkingOf = (a) => { const l = liveOf(botStatus[a.agentId]); return !!(l && (l.isRunning || l.isComposingMessage)) }
	const pinned = pinsOf(grok).map((id) => bots.find((a) => a.agentId === id)).filter(Boolean)
	const unreadBots = bots.filter((a) => botUnreadOf(a) > 0).sort((a, b) => botAt(b) - botAt(a))
	const botWorking = bots.filter(botWorkingOf).length
	const botUnread = bots.reduce((n, a) => n + botUnreadOf(a), 0)
	const cloudActive = cloud.filter((c) => c.status === 'ACTIVE').length
	const cloudLive = cloud.filter((c) => c.status !== 'ARCHIVED').length
	// Finished since you last looked: the "read these next" queue.
	const ready = useMemo(() => Object.values(sessions).filter((s) => !s.archived && !isChild(s) && !sideSet.has(skey(s.machineId, s.sessionId)) && sessionStatus(s, seen) === 'ready').sort((a, b) => (toMs(b.finishedAt) || 0) - (toMs(a.finishedAt) || 0)), [sessions, seen, sideSet])
	const list = machineList(machines)
	const online = list.filter((m) => m.online).length
	const sessionsRunning = Object.values(sessions).filter((s) => s.running).length
	const cursorRunning = Object.values(runs).filter((r) => r.status === 'running').length
	const running = sessionsRunning + cursorRunning + cloudActive + botWorking
	const runParts = [sessionsRunning + cursorRunning ? sessionsRunning + cursorRunning + ' local' : '', cloudActive ? cloudActive + ' cloud' : '', botWorking ? botWorking + ' Grok' : ''].filter(Boolean)
	const readyParts = [ready.length ? ready.length + ' session' + (ready.length === 1 ? '' : 's') : '', botUnread ? botUnread + ' Grok' : ''].filter(Boolean)
	const activity = useMemo(() => {
		const a = Object.values(sessions).filter((s) => !s.archived && !s.blank && (!sideSet.has(skey(s.machineId, s.sessionId)) || s.running)).map((s) => ({ kind: 'session', at: toMs(s.updatedAt) || 0, s }))
		for (const r of Object.values(runs)) a.push({ kind: 'cursor-run', at: toMs(r.endedAt || r.startedAt) || 0, r })
		for (const c of cloud) if (c.status === 'ACTIVE') a.push({ kind: 'cloud', at: toMs(c.updatedAt || c.createdAt) || 0, c })
		for (const b of bots) if (botAt(b) || botWorkingOf(b)) a.push({ kind: 'grok', at: botAt(b), b, working: botWorkingOf(b) })
		return a.sort((x, y) => (yRunning(y) - yRunning(x)) || y.at - x.at).slice(0, 30)
	}, [sessions, runs, cloud, grok, sideSet])

	if (!loaded) return html`<div class="page"><${Loading} label="Connecting to hub…" /></div>`
	const sub = [list.length + ' machine' + (list.length === 1 ? '' : 's'), Object.keys(sessions).length + ' sessions', cloud.length ? cloudLive + ' cloud agent' + (cloudLive === 1 ? '' : 's') : '', bots.length ? bots.length + ' Grok bot' + (bots.length === 1 ? '' : 's') : ''].filter(Boolean).join(' · ')
	const markAll = () => { markAllSeen(ready); for (const a of unreadBots) grokMarkRead(a.agentId).catch(() => {}) }
	return html`<div class="page wide">
		<div class="page-h"><h1>Fleet</h1><span class="page-sub hide-sm">${sub}</span></div>
		${list.length > 0 && html`<div class="stats compact">
			<a class="stat" href="#machines" onClick=${(e) => { e.preventDefault(); const el = document.getElementById('machines'); if (el) el.scrollIntoView({ block: 'start' }) }}>
				<span class="stat-v">${online}<small>/${list.length}</small></span><span class="stat-t"><span class="stat-l"><${Icon} name="server" size=${13} />Machines online</span></span>
			</a>
			<div class=${cx('stat', running > 0 && 'accent')}><span class="stat-v">${running}</span><span class="stat-t"><span class="stat-l"><${Icon} name="activity" size=${13} />Running now</span>${runParts.length > 1 && html`<span class="stat-s">${runParts.join(' · ')}</span>`}</span></div>
			<div class=${cx('stat', ready.length + botUnread > 0 && 'ok')}><span class="stat-v">${ready.length + botUnread}</span><span class="stat-t"><span class="stat-l"><${Icon} name="check" size=${13} />Ready to read</span>${readyParts.length > 1 && html`<span class="stat-s">${readyParts.join(' · ')}</span>`}</span></div>
			<a class=${cx('stat', pending > 0 && 'warn')} href=${href.inbox()}><span class="stat-v">${pending}</span><span class="stat-t"><span class="stat-l"><${Icon} name="inbox" size=${13} />Waiting for you</span></span></a>
		</div>`}
		${!list.length && html`<${Empty} icon="server" title="No machines enrolled" action=${html`<a class="btn btn-primary" href=${href.settings('machines')}>Add a machine</a>`}>Enroll your first DSH host from Settings → Machines. The agent dials out to this hub over the tailnet.</${Empty}>`}
		<div class="ov-grid">
			<div class="ov-main">
				${pinned.length > 0 && html`<${Section} title="Pinned bots" count=${pinned.length} actions=${html`<a class="btn btn-ghost btn-sm" href=${href.grok()}><${Icon} name="bot" size=${14} /><span>All bots</span></a>`}>
					<div class="ov-pins">${pinned.map((a) => html`<${GrokBotCard} key=${a.agentId} agent=${a} status=${botStatus[a.agentId]} />`)}</div>
				</${Section}>`}
				${ready.length + unreadBots.length > 0 && html`<${Section} title="Ready to read" count=${ready.length + unreadBots.length} actions=${html`<${Button} size="sm" kind="ghost" icon="checkAll" onClick=${markAll}>Mark all read</${Button}>`}>
					<div class="activity ready-list">
						${unreadBots.map((b) => html`<${GrokActivityRow} key=${'RB' + b.agentId} b=${b} status=${botStatus[b.agentId]} />`)}
						${ready.slice(0, 20).map((s) => html`<${ActivityRow} key=${'R' + s.machineId + s.sessionId} s=${s} m=${machines[s.machineId]} status="ready" />`)}
					</div>
				</${Section}>`}
				<${Section} title="Recent activity">
					${!activity.length ? html`<${Empty} icon="activity" title="No activity yet">Sessions, Cursor runs, cloud agents and Grok chats show up here, most recent first.</${Empty}>` : html`
					<div class="activity">${activity.map((a) => a.kind === 'session' ? html`<${ActivityRow} key=${'s' + a.s.machineId + a.s.sessionId} s=${a.s} m=${machines[a.s.machineId]} status=${sessionStatus(a.s, seen)} />`
						: a.kind === 'cursor-run' ? html`<${RunRow} key=${'r' + a.r.runId} r=${a.r} m=${machines[a.r.machineId]} />`
						: a.kind === 'grok' ? html`<${GrokActivityRow} key=${'g' + a.b.agentId} b=${a.b} status=${botStatus[a.b.agentId]} />`
						: html`<${CloudRow} key=${'c' + a.c.id} c=${a.c} />`)}</div>`}
				</${Section}>
			</div>
			${(list.length > 0 || cloud.length > 0) && html`<aside class="ov-aside">
				<${Section} title="Machines" count=${list.length} actions=${html`<a class="btn btn-ghost btn-sm" href=${href.settings('machines')}><${Icon} name="sliders" size=${14} /><span>Manage</span></a>`}>
					<div class="activity ov-machines" id="machines">
						${list.map((m) => html`<${MachineRow} key=${m.id} m=${m} />`)}
						${cloud.length > 0 && html`<${CloudMachineRow} agents=${cloud} />`}
					</div>
				</${Section}>
			</aside>`}
		</div>
	</div>`
}
const yRunning = (a) => (a.kind === 'session' ? (a.s.running ? 1 : 0) : a.kind === 'cursor-run' ? (a.r.status === 'running' ? 1 : 0) : a.kind === 'grok' ? (a.working ? 1 : 0) : 1)

/** A Grok bot chat as an activity row (last message, unread, or what it is doing). */
function GrokActivityRow({ b, status }) {
	const client = clientOf(status) || {}
	const live = liveOf(status)
	const working = !!(live && (live.isRunning || live.isComposingMessage))
	const unread = Number(client.unreadCount || 0)
	const at = Number(client.lastActivityAtMs || 0)
	return html`<a class=${cx('act', unread > 0 && 'is-ready')} href=${href.grokChat(b.agentId)}>
		<span class="act-state">${working ? html`<${Spinner} size=${12} />` : unread > 0 ? html`<span class="sdot ready" title="Unread"></span>` : html`<span class="mdot" style=${{ '--dot': agentColor(b) }}></span>`}</span>
		<span class="act-main">
			<span class="act-title">${b.name || 'Bot'}<${Tag}>grok</${Tag}></span>
			<span class="act-snip">${working ? (activityLabel(live) || 'Working') + '…' : truncate(plainPreview(client.lastMessagePreview || ''), 180)}</span>
		</span>
		<span class="act-meta"><span class="act-machine"><${Icon} name="bot" size=${12} />Grok Bot</span>${unread > 0 ? html`<${Badge}>${unread} new</${Badge}>` : html`<span class="muted">${at ? timeAgo(at) : ''}</span>`}</span>
	</a>`
}

/** One machine as a compact row: state, surface, load and memory, session counts. */
function MachineRow({ m }) {
	const info = m.info || {}
	const dsh = info.dsh || {}
	const st = m.stats
	const mem = st && st.mem
	const memPct = mem && mem.total ? Math.round(((mem.total - mem.free) / mem.total) * 100) : null
	const surface = (dsh.surface === 'desktop' ? 'Desktop' : dsh.surface === 'web' ? 'web' : 'DSH') + (dsh.version ? ' ' + String(dsh.version).replace(/^v/, '').slice(0, 10) : '')
	const facts = m.online ? [surface, st && st.load && st.load.length ? 'load ' + Number(st.load[0]).toFixed(1) : '', memPct != null ? 'mem ' + memPct + '%' : ''] : ['offline · seen ' + timeAgo(m.lastSeenAt)]
	return html`<a class=${cx('act', !m.online && 'offline')} href=${href.machine(m.id)} title=${(info.hostname || m.label) + ' · ' + platformLabel(info.platform) + (m.lastError ? '\n' + m.lastError : '')}>
		<span class="act-state"><${MachineDot} machine=${m} /></span>
		<span class="act-main">
			<span class="act-title">${m.label}${m.readOnly && html`<${Tag} icon="lock">read-only</${Tag}>`}${m.lastError && html`<${Tag} tone="err">error</${Tag}>`}</span>
			<span class="act-snip">${facts.filter(Boolean).join(' · ')}</span>
		</span>
		<span class="act-meta">
			${m.pendingCount > 0 ? html`<${Badge} tone="warn">${m.pendingCount} waiting</${Badge}>` : m.runningCount > 0 ? html`<${Pill} status="running">${m.runningCount} running</${Pill}>` : null}
			<span class="muted">${m.sessionCount ?? 0} sessions</span>
		</span>
	</a>`
}

/** Cursor Cloud as one more row in the machine list. */
function CloudMachineRow({ agents }) {
	const live = agents.filter((a) => a.status !== 'ARCHIVED')
	const active = agents.filter((a) => a.status === 'ACTIVE').length
	const latest = live.slice().sort((a, b) => (toMs(b.updatedAt || b.createdAt) || 0) - (toMs(a.updatedAt || a.createdAt) || 0))[0]
	return html`<a class="act" href=${href.cloud()}>
		<span class="act-state"><${Icon} name="cloud" size=${13} /></span>
		<span class="act-main">
			<span class="act-title">Cursor Cloud</span>
			<span class="act-snip">${latest ? truncate(latest.name || latest.id, 60) + ' · ' + timeAgo(latest.updatedAt || latest.createdAt) : 'no recent agents'}</span>
		</span>
		<span class="act-meta">${active > 0 && html`<${Pill} status="running">${active} running</${Pill}>`}<span class="muted">${live.length} agents</span></span>
	</a>`
}

function ActivityRow({ s, m, status }) {
	const resp = lastResponse(s)
	const st = status || (s.pending > 0 ? 'pending' : s.running ? 'running' : 'idle')
	const todos = activeTodosOf(s, st)
	return html`<a class=${cx('act', st === 'ready' && 'is-ready', todos && 'has-todos')} href=${href.session(s.machineId, s.sessionId)}>
		<span class="act-state">${st === 'running' ? html`<${Spinner} size=${12} />` : st === 'ready' ? html`<span class="sdot ready" title="Finished, unread"></span>` : st === 'pending' ? html`<span class="sdot pending" title="Waiting for you"></span>` : html`<${Icon} name="message" size=${13} />`}</span>
		<span class="act-main">
			<span class="act-title">${sessionTitle(s)}<${AccessMark} s=${s} />${isChild(s) && html`<${Tag}>subagent</${Tag}>`}</span>
			<span class="act-snip">${resp ? truncate(oneLine(stripMd(resp)), 180) : s.cwd || ''}</span>
		</span>
		<span class="act-meta">
			<span class="act-machine"><${MachineDot} machine=${m || { id: s.machineId }} />${(m && m.label) || s.machineId}</span>
			<${RowCost} s=${s} />
			${s.queue > 0 && html`<${Badge} tone="muted" title=${s.queue + ' queued / steering'}>${s.queue} queued</${Badge}>`}
			${s.pending > 0 ? html`<${Badge} tone="warn">${s.pending} waiting</${Badge}>` : st === 'ready' ? html`<span class="ok-text">finished ${timeAgo(s.finishedAt)}</span>` : html`<span class="muted">${timeAgo(s.updatedAt)}</span>`}
		</span>
		${todos && html`<${TodoPreview} todos=${todos} />`}
	</a>`
}
/** Compact tokens or cost for a session row (cost when the model has a known price). */
function RowCost({ s }) {
	const pricing = usePricing()
	if (!s.tokens || !totalTokens(s.tokens)) return null
	const c = sessionCost(s, pricing)
	const usd = c && c.cost && c.cost.total
	return html`<span class="act-cost mono" title=${compactTokens(totalTokens(s.tokens)) + ' tokens' + (usd != null ? ' · about ' + fmtUsd(usd, { precise: true }) + ' at list price' : '')}>${usd != null ? fmtUsd(usd) : compactTokens(totalTokens(s.tokens)) + ' tok'}</span>`
}

function RunRow({ r, m }) {
	const h = r.chatId ? href.cursorChat(r.machineId, r.chatId) : href.cursorRun(r.machineId, r.runId)
	return html`<a class="act" href=${h}>
		<span class="act-state">${r.status === 'running' ? html`<${Spinner} size=${12} />` : html`<${Icon} name="pointer" size=${13} />`}</span>
		<span class="act-main"><span class="act-title">${truncate(oneLine(r.prompt), 90) || 'Cursor run'}<${Tag}>cursor</${Tag}></span><span class="act-snip mono">${r.cwd || ''}</span></span>
		<span class="act-meta"><span class="act-machine"><${MachineDot} machine=${m || { id: r.machineId }} />${(m && m.label) || r.machineId}</span><${Pill} status=${r.status} /></span>
	</a>`
}
function CloudRow({ c }) {
	return html`<a class="act" href=${href.cloudAgent(c.id)}>
		<span class="act-state"><${Spinner} size=${12} /></span>
		<span class="act-main"><span class="act-title">${c.name || c.id}<${Tag}>cursor cloud</${Tag}></span><span class="act-snip">${(c.env && c.env.type) || ''} · started ${timeAgo(c.createdAt)}</span></span>
		<span class="act-meta"><span class="act-machine"><${Icon} name="cloud" size=${12} />Cursor</span><${Pill} status=${c.status} /></span>
	</a>`
}
export const stripMd = (s) => String(s || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]+/g, '').replace(/(^|\s)(#{1,6}|>)\s+/g, '$1')

/** Tell the user when a machine runs an older agent than the hub ships. */
function AgentUpdateNotice({ m }) {
	const hub = useStore((s) => s.hub)
	const [err, setErr] = useState('')
	const have = m.info && m.info.agentVersion
	const want = hub && hub.agentVersion
	if (!m.online || !have || !want || want === 'unknown' || have === want) return null
	const hot = !!(m.capabilities && m.capabilities.update)
	const run = async () => {
		setErr('')
		try {
			await updateAgent(m.id)
			toast('Update sent to ' + m.label + '; the agent reconnects in a few seconds.', 'info')
		} catch (e) {
			const msg = errorText(e)
			setErr(msg)
			toast(msg, 'error')
		}
	}
	return html`<div class="notice warn"><${Icon} name="alert" size=${13} />
		<span>This machine runs fleet agent <code>${have}</code>; the hub ships <code>${want}</code>. ${hot
			? 'It supports hot updates: no DSH restart and no reinstall.'
			: html`This is a one-time install: open <a href=${href.settings('machines')}>Settings → Machines</a> → ${m.label} → Re-enroll, then run the new install command (quit DSH Desktop when it asks). After that, updates are automatic.`}</span>
		${hot && html`<span class="grow"></span><${AsyncButton} size="sm" kind="primary" icon="refresh" onClick=${run}>Update now</${AsyncButton}>`}
		${err && html`<span class="err-text" title=${err}>${truncate(err, 120)}</span>`}
	</div>`
}

export function MachineCard({ m }) {
	const info = m.info || {}
	const st = m.stats
	const dsh = info.dsh || {}
	const cursor = useStore((s) => s.cursor.status[m.id])
	useEffect(() => { if (m.online) loadCursorStatus(m.id) }, [m.online, m.id])
	const mem = st && st.mem
	const memPct = mem && mem.total ? Math.round(((mem.total - mem.free) / mem.total) * 100) : null
	return html`<a class=${cx('mcard', !m.online && 'offline')} href=${href.machine(m.id)} style=${{ '--mc': machineColor(m) }}>
		<div class="mcard-h">
			<span class="mcard-icon"><${PlatformIcon} platform=${info.platform} size=${18} /></span>
			<span class="mcard-t">
				<span class="mcard-label"><span class="ellipsis">${m.label}</span>${m.readOnly && html`<${Tag} icon="lock" title="Read-only">read-only</${Tag}>`}</span>
				<span class="mcard-host">${info.hostname || '—'} · ${platformLabel(info.platform)}${info.arch ? ' ' + info.arch : ''}</span>
			</span>
			<${Pill} status=${m.online ? 'online' : 'offline'} />
		</div>
		<div class="mcard-surface">
			<span class="chip sm">${dsh.surface === 'desktop' ? 'DSH Desktop' : dsh.surface === 'web' ? 'dsh web' : 'DSH'}${dsh.version ? ' ' + dsh.version : ''}</span>
			${cursor && cursor.installed && html`<span class="chip sm" title=${cursor.binary || ''}><${Icon} name="pointer" size=${11} />cursor ${cursor.version || ''}${cursor.loggedIn === false ? ' · logged out' : ''}</span>`}
		</div>
		<div class="mcard-counts">
			<div><b>${m.sessionCount ?? 0}</b><span>sessions</span></div>
			<div class=${cx(m.runningCount > 0 && 'accent')}><b>${m.runningCount ?? 0}</b><span>running</span></div>
			<div class=${cx(m.pendingCount > 0 && 'warn')}><b>${m.pendingCount ?? 0}</b><span>waiting</span></div>
		</div>
		<div class="mcard-stats">
			${m.online && st ? html`
				<span title="Load average (1/5/15)"><${Icon} name="activity" size=${11} />${(st.load || []).map((x) => Number(x).toFixed(2)).join(' ')}</span>
				<span title=${mem ? fmtBytes(mem.total - mem.free) + ' used of ' + fmtBytes(mem.total) : ''}><span class=${cx('membar', memPct > 90 && 'hot')}><span style=${{ width: (memPct || 0) + '%' }}></span></span>${memPct != null ? memPct + '%' : '—'}</span>
				<span title="System uptime"><${Icon} name="clock" size=${11} />${fmtDuration(st.uptime)}</span>`
				: html`<span class="muted">${m.online ? 'waiting for stats…' : 'last seen ' + timeAgo(m.lastSeenAt)}</span>`}
		</div>
		${m.lastError && html`<div class="mcard-err" title=${m.lastError}><${Icon} name="alert" size=${12} />${truncate(m.lastError, 120)}</div>`}
	</a>`
}

export function MachinePage({ machineId }) {
	const m = useStore((s) => s.machines[machineId])
	const sessions = useStore((s) => s.sessions)
	const ws = useStore((s) => s.workspaces[machineId])
	const showArchived = useStore((s) => s.ui.showArchived)
	const cursor = useStore((s) => s.cursor.status[machineId])
	const loaded = useStore((s) => s.loaded)
	useNow(30000)
	if (!m) return html`<div class="page">${loaded ? html`<${Empty} icon="server" title="Unknown machine"><a href="#/">Back to overview</a></${Empty}>` : html`<${Loading} />`}</div>`
	const order = useStore((s) => (s.ui.wsOrder && s.ui.wsOrder[machineId])) || 'manual'
	const groups = groupSessions(machineId, sessions, ws, showArchived, order)
	const msessions = Object.values(sessions).filter((x) => x.machineId === machineId && x.permissions && x.permissions.options).slice(0, 1)
	const info = m.info || {}
	return html`<div class="page">
		<div class="page-h">
			<${MachineDot} machine=${m} size=${10} />
			<h1>${m.label}</h1>
			<span class="page-sub">${info.hostname || ''}</span>
			<span class="grow"></span>
			${!m.readOnly && html`<a class=${cx('btn btn-ghost btn-sm', !m.online && 'disabled')} href=${href.terminal(machineId)} title="Shells on this machine"><${Icon} name="terminal" size=${14} /><span>Terminal</span></a>`}
			<${Button} kind="default" size="sm" icon="plus" disabled=${!m.online || m.readOnly} onClick=${() => openNewSession({ machineId })} title="New session on this machine">New session here</${Button}>
		</div>
		<div class="mgrid one"><${MachineCard} m=${m} /></div>
		<${AgentUpdateNotice} m=${m} />
		<div class="kv-grid">
			<div><span>DSH home</span><code>${info.dshHome || '—'}</code></div>
			<div><span>Host cwd</span><code>${info.cwd || '—'}</code></div>
			<div><span>Node</span><code>${info.node || '—'}</code></div>
			<div><span>Agent</span><code>${info.agentVersion || '—'}</code></div>
			<div><span>OS</span><code>${info.osRelease || '—'}</code></div>
			<div><span>Connected</span><code>${m.online ? timeAgo(m.connectedAt) : 'last seen ' + timeAgo(m.lastSeenAt)}</code></div>
		</div>
		<${Section} title="Sessions" count=${groups.reduce((n, g) => n + g.sessions.length, 0)}>
			${!groups.length ? html`<${Empty} icon="message" title="No sessions">Start one with “New session”.</${Empty}>` : groups.map((g) => html`<div class="ws-block" key=${g.id}>
				<div class="ws-block-h"><${Icon} name="folder" size=${13} /><span>${g.title}</span><code class="muted">${shortPath(g.path, info.home)}</code>
					<span class="grow"></span>
					<${BulkAccess} machineId=${machineId} sessions=${g.sessions} machineSessions=${msessions} disabled=${!m.online || m.readOnly} />
					<${Button} size="sm" kind="ghost" icon="plus" disabled=${!m.online || m.readOnly} onClick=${() => openNewSession({ machineId, cwd: g.path })} title="New session in this folder" />
				</div>
				<div class="activity">${g.sessions.map((s) => html`<${ActivityRow} key=${s.sessionId} s=${s} m=${m} />`)}</div>
			</div>`)}
		</${Section}>
		${cursor && cursor.installed && html`<${MachineCursor} m=${m} cursor=${cursor} />`}
	</div>`
}

function MachineCursor({ m, cursor }) {
	const chats = useStore((s) => s.cursor.chats[m.id])
	const [ide, setIde] = useState(null)
	const [ideErr, setIdeErr] = useState(null)
	useEffect(() => {
		if (!m.online) return
		loadCursorChats(m.id, { quiet: true })
		cursorIde(m.id).then(setIde, setIdeErr)
		const t = setInterval(() => { if (document.visibilityState === 'visible') loadCursorChats(m.id, { quiet: true }) }, 30_000)
		return () => clearInterval(t)
	}, [m.id, m.online])
	const items = (chats && chats.items) || []
	return html`<${Section} title="Cursor chats" actions=${html`
		<span class="muted sm">cursor-agent ${cursor.version || ''} · ${cursor.loggedIn ? 'logged in' + (cursor.account ? ' as ' + (cursor.account.email || cursor.account) : '') : 'not logged in'}</span>
		<${Button} size="sm" kind="ghost" icon="refresh" onClick=${() => loadCursorChats(m.id)} title="Refresh" />
		<a class="btn btn-default btn-sm" href=${href.cursorChat(m.id, 'new')}><${Icon} name="plus" size=${14} /><span>New chat</span></a>`}>
		${chats && chats.error && html`<${ErrorBox} error=${chats.error} onRetry=${() => loadCursorChats(m.id)} />`}
		${!chats || (chats.loading && !items.length) ? html`<${Loading} />` : !items.length ? html`<${Empty} icon="pointer" title="No CLI chats">Chats started with cursor-agent on this machine (or from here) appear here.</${Empty}>` : html`
		<div class="activity">${items.map((c) => html`<a key=${c.chatId} class="act" href=${href.cursorChat(m.id, c.chatId)}>
			<span class="act-state">${c.running ? html`<${Spinner} size=${12} />` : html`<${Icon} name="pointer" size=${13} />`}</span>
			<span class="act-main"><span class="act-title">${c.name || 'Untitled chat'}${c.mode && html`<span class="tag subtle">${c.mode}</span>`}</span><span class="act-snip mono">${shortPath(c.cwd, m.info && m.info.home)}${c.messageCount ? ' · ' + c.messageCount + ' messages' : ''}</span></span>
			<span class="act-meta"><span class="muted">${timeAgo(c.updatedAt)}</span></span>
		</a>`)}</div>`}
		${ide && ide.length > 0 && html`<div class="ide-list">
			<div class="sub-h">IDE chats <span class="muted sm">read-only · open in Cursor IDE</span></div>
			${ide.map((c) => html`<div class="ide-row" key=${c.composerId}><${Icon} name="monitor" size=${12} /><span class="ellipsis">${c.name || 'Untitled'}</span>${c.mode && html`<span class="tag subtle">${c.mode}</span>`}<span class="grow"></span><span class="muted sm">${timeAgo(c.updatedAt)}</span></div>`)}
		</div>`}
		${ideErr && html`<div class="muted sm">IDE chats unavailable: ${ideErr.message}</div>`}
	</${Section}>`
}