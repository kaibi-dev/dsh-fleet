// DSH Fleet UI entry: routing, modals, toasts, keyboard shortcuts, boot.
import { html, render, useEffect, useState } from './lib/html.js'
import { useStore, setUi, closeModal, dismissToast, getState, subscribe, setTheme } from './lib/store.js'
import { connect, setInteractionListener, seedFromRest } from './lib/live.js'
import { useRoute, href, navigate } from './lib/router.js'
import { notifyInteraction, startTitleSync } from './lib/notify.js'
import { loadCloudAgents, selectModel, loadCursorStatus } from './lib/actions.js'
import { Icon, Button } from './components/ui.js'
import { Sidebar, Topbar, ConnBanner } from './components/shell.js'
import { Overview, MachinePage } from './components/overview.js'
import { SessionView, ModelPicker } from './components/session.js'
import { InboxView } from './components/interactions.js'
import { NewSessionDialog, openNewSession } from './components/newsession.js'
import { GrokPage, GrokDispatch } from './components/grok.js'
import { SettingsPage } from './components/settings.js'
import { ReposPage, RepoPage } from './components/repos.js'
import { PrsPage } from './components/prs.js'
import { ClickupPage, ClickupTaskModal } from './components/clickup.js'
import { CursorChatPage, CursorRunPage, CloudPage, CloudAgentPage } from './components/cursor.js'
import { cx, skey, sessionTitle } from './lib/util.js'
import { MachineTerminalPage } from './components/terminal-page.js'
import { UsagePage } from './components/usage-page.js'
import { SpotifyPage } from './components/spotify.js'
import { YouTubePage, YouTubeDock } from './components/youtube.js'
import { TwitterPage, TwitterDock } from './components/twitter.js'
import { HarnessThreadView, HarnessModelPicker, HandoffDialog, DelegateDialog } from './components/harness.js'
import { SchedulesPage } from './components/schedules.js'
import { initSeen } from './lib/seen.js'
import { handleKey, trackRecent } from './lib/keys.js'
import { QuickSwitcher, ShortcutsSheet } from './components/keys.js'
import { isMac } from './lib/util.js'

function titleFor(route, st) {
	const p = route.params
	switch (route.name) {
		case 'overview': return 'Overview'
		case 'inbox': return 'Inbox'
		case 'usage': return 'Usage'
		case 'schedules': return 'Automations'
		case 'spotify': return 'Spotify'
		case 'youtube': return p.mode === 'shorts' ? 'YouTube · Shorts' : 'YouTube'
		case 'twitter': return 'X (Twitter)'
		case 'grok': { const a = (st.grokChat.doc && st.grokChat.doc.agents || []).find((x) => x.agentId === p.agentId); return a ? 'Grok · ' + a.name : 'Grok Bot' }
		case 'repos': return 'Repositories'
		case 'repo': return p.repoKey || 'Repository'
		case 'prs': return 'Pull requests'
		case 'clickup': return 'ClickUp'
		case 'settings': return 'Settings'
		case 'cloud': case 'cloud-agent': return 'Cursor cloud'
		case 'machine': return (st.machines[p.machineId] && st.machines[p.machineId].label) || 'Machine'
		case 'terminal': return 'Terminal · ' + ((st.machines[p.machineId] && st.machines[p.machineId].label) || '')
		case 'session': return (st.machines[p.machineId] && st.machines[p.machineId].label) || 'Session'
		case 'harness-thread': return (st.machines[p.machineId] && st.machines[p.machineId].label) || 'Thread'
		case 'cursor-chat': case 'cursor-run': return 'Cursor · ' + ((st.machines[p.machineId] && st.machines[p.machineId].label) || '')
		default: return ''
	}
}

function Main({ route }) {
	const p = route.params
	switch (route.name) {
		case 'overview': return html`<${Overview} />`
		case 'inbox': return html`<${InboxView} />`
		case 'usage': return html`<${UsagePage} />`
		case 'schedules': return html`<${SchedulesPage} />`
		case 'spotify': return html`<${SpotifyPage} sub=${p.sub} />`
		case 'youtube': return html`<${YouTubePage} mode=${p.mode} videoId=${p.videoId} />`
		case 'twitter': return html`<${TwitterPage} mode=${p.mode} target=${p.target} />`
		case 'grok': return html`<${GrokPage} key=${p.agentId || 'all'} agentId=${p.agentId} />`
		case 'repos': return html`<${ReposPage} />`
		case 'repo': return html`<${RepoPage} key=${p.repoKey} repoKey=${p.repoKey} />`
		case 'prs': return html`<${PrsPage} />`
		case 'clickup': return html`<${ClickupPage} />`
		case 'settings': return html`<${SettingsPage} tab=${p.tab} />`
		case 'terminal': return html`<${MachineTerminalPage} key=${p.machineId} machineId=${p.machineId} />`
		case 'machine': return html`<${MachinePage} key=${p.machineId} machineId=${p.machineId} />`
		case 'session': return html`<${SessionView} key=${p.machineId + '|' + p.sessionId + '|' + (p.parentSessionId || '')} machineId=${p.machineId} sessionId=${p.sessionId} parentSessionId=${p.parentSessionId} mode=${p.mode} />`
		case 'harness-thread': return html`<${HarnessThreadView} key=${p.machineId + '|' + p.instanceId + '|' + p.threadId} machineId=${p.machineId} instanceId=${p.instanceId} threadId=${p.threadId} />`
		case 'cursor-chat': return html`<${CursorChatPage} key=${p.machineId + '|' + p.chatId} machineId=${p.machineId} chatId=${p.chatId} />`
		case 'cursor-run': return html`<${CursorRunPage} key=${p.runId} machineId=${p.machineId} runId=${p.runId} />`
		case 'cloud': return html`<${CloudPage} />`
		case 'cloud-agent': return html`<${CloudAgentPage} key=${p.agentId} agentId=${p.agentId} />`
		default: return html`<div class="page"><div class="empty"><div class="empty-title">Not found</div><a href="#/">Go to overview</a></div></div>`
	}
}

/** The dialog stack: a confirm renders over the dialog that asked, which stays mounted. */
function Modal() {
	const modal = useStore((s) => s.modal)
	useEffect(() => {
		if (!modal) return
		const prev = document.activeElement
		return () => {
			// restore focus only if nothing else claimed it meanwhile (e.g. '/' focusing search)
			const a = document.activeElement
			if (prev && prev.focus && (!a || a === document.body || (a.closest && a.closest('.modal')))) try { prev.focus() } catch {}
		}
	}, [modal && modal.kind])
	if (!modal) return null
	const layers = []
	for (let m = modal; m; m = m.under) layers.unshift(m)
	return html`${layers.map((m, i) => html`<${ModalLayer} key=${m.id || i + ':' + m.kind} modal=${m} top=${i === layers.length - 1} />`)}`
}

function ModalLayer({ modal, top }) {
	const { kind, props } = modal
	const close = () => { if (kind === 'confirm' && props.resolve) props.resolve(false); closeModal() }
	let body = null
	let size = ''
	if (kind === 'new-session') body = html`<${NewSessionDialog} ...${props} onClose=${closeModal} />`
	else if (kind === 'switcher') { size = 'switcher'; body = html`<${QuickSwitcher} onClose=${closeModal} />` }
	else if (kind === 'shortcuts') { size = 'wide'; body = html`<${ShortcutsSheet} onClose=${closeModal} />` }
	else if (kind === 'grok-dispatch') body = html`<${GrokDispatch} ...${props} onClose=${closeModal} />`
	else if (kind === 'handoff') body = html`<${HandoffDialog} ...${props} onClose=${closeModal} />`
	else if (kind === 'delegate') body = html`<${DelegateDialog} ...${props} onClose=${closeModal} />`
	else if (kind === 'clickup-task') { size = 'wide'; body = html`<${ClickupTaskModal} ...${props} onClose=${closeModal} />` }
	else if (kind === 'model-picker') { size = 'tall'; body = html`<${ModelPicker} machineId=${props.machineId} sel=${props.sel} note=${props.note} onPick=${(sel) => selectModel(props.machineId, props.sessionId, sel)} onClose=${closeModal} />` }
	else if (kind === 'harness-model-picker') { size = 'tall'; body = html`<${HarnessModelPicker} ...${props} onClose=${closeModal} />` }
	else if (kind === 'confirm') {
		size = 'sm'
		body = html`<div class="modal-body">
			<div class="modal-h"><h2>${props.title || 'Are you sure?'}</h2></div>
			<div class="pad">${props.message}</div>
			<div class="modal-f"><span class="grow"></span>
				<${Button} kind="ghost" onClick=${close}>Cancel</${Button}>
				<${Button} kind=${props.danger ? 'danger' : 'primary'} autoFocus onClick=${() => { props.resolve(true); closeModal() }}>${props.confirm || 'Confirm'}</${Button}>
			</div>
		</div>`
	}
	return html`<div class=${cx('modal-backdrop', !top && 'under')} inert=${top ? undefined : true} onPointerDown=${(e) => { if (top && e.target === e.currentTarget) close() }}>
		<div class=${cx('modal', size)} role="dialog" aria-modal=${top ? 'true' : undefined}>${body}</div>
	</div>`
}

function Toasts() {
	const toasts = useStore((s) => s.toasts)
	return html`<div class="toasts" aria-live="polite">${toasts.map((t) => html`<div key=${t.id} class=${cx('toast', 'toast-' + t.level)} onClick=${() => dismissToast(t.id)}>
		<${Icon} name=${t.level === 'error' ? 'alert' : t.level === 'ok' || t.level === 'success' ? 'check' : t.level === 'warn' ? 'alert' : 'bell'} size=${14} />
		<span>${t.message}</span>
	</div>`)}</div>`
}

function App() {
	const route = useRoute()
	const sidebarOpen = useStore((s) => s.ui.sidebarOpen)
	const sidebarHidden = useStore((s) => s.ui.sidebarHidden)
	const title = useStore((s) => titleFor(route, s))
	const isFull = ['session', 'harness-thread', 'cursor-chat', 'cursor-run', 'cloud-agent', 'terminal'].includes(route.name) || (route.name === 'grok' && !!route.params.agentId)
	useEffect(() => { setUi({ sidebarOpen: false }) }, [route.name, JSON.stringify(route.params)])
	return html`<div class=${cx('app', sidebarOpen && 'sb-open', sidebarHidden && 'sb-hidden')}>
		<${Sidebar} route=${route} />
		<div class="sb-scrim" onClick=${() => setUi({ sidebarOpen: false })}></div>
		<div class="main">
			<${Topbar} title=${title} route=${route} />
			<${ConnBanner} />
			<main class=${cx('content', isFull && 'full')}><${Main} route=${route} /></main>
		</div>
		<${TwitterDock} route=${route} />
		<${YouTubeDock} route=${route} />
		<${Modal} />
		<${Toasts} />
	</div>`
}

// ---------------------------------------------------------------- keyboard

// Discord-style shortcuts (lib/keys.js); Ctrl/Cmd+/ lists them.
const onKey = (e) => handleKey(e, { mac: isMac, openNewSession })

// ---------------------------------------------------------------- boot

function boot() {
	document.documentElement.dataset.theme = getState().ui.theme
	initSeen()
	trackRecent()
	addEventListener('keydown', onKey, true) // capture: Esc closes dialogs even from inside inputs
	setInteractionListener((i) => notifyInteraction(i))
	startTitleSync()
	// refresh cursor status when machines come online
	let onlineIds = ''
	subscribe((s) => {
		const ids = Object.values(s.machines).filter((m) => m.online).map((m) => m.id).sort().join(',')
		if (ids !== onlineIds) { const before = new Set(onlineIds.split(',')); onlineIds = ids; for (const id of ids.split(',')) if (id && !before.has(id)) loadCursorStatus(id, true) }
	})
	render(html`<${App} />`, document.getElementById('app'))
	connect()
	// if the live socket has not delivered a snapshot quickly, show REST state meanwhile (marked stale by the banner)
	setTimeout(seedFromRest, 2500)
	// cloud agents are also pushed live; seed once for snapshots that do not carry them
	setTimeout(() => { if (!getState().cursor.cloud.loaded) loadCloudAgents() }, 1200)
}

boot()