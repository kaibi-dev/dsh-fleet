// ClickUp Board: browse ClickUp spaces, folders and lists as a Kanban board or list,
// update task statuses, and spawn DSH or external harness sessions in fresh git worktrees
// with optional extra instructions from you.
import { html, useEffect, useMemo, useRef, useState } from '../lib/html.js'
import { useStore, openModal, toast } from '../lib/store.js'
import { href, navigate } from '../lib/router.js'
import { machineList } from '../lib/model.js'
import * as A from '../lib/actions.js'
import * as H from '../lib/harness.js'
import { post } from '../lib/api.js'
import { buildRepos, checkoutFor, worktreePathFor } from '../lib/repos.js'
import {
	getClickupHierarchy,
	getClickupTasks,
	getClickupTask,
	updateClickupTaskStatus,
	scopeStatusesOf,
	statusesForTask,
	findInProgressStatus,
	groupTasksByStatus,
	filterBoardTasks,
	taskBranchName,
	linkedPrsForTask,
	linkedSessionsForTask,
	buildClickupTaskPrompt,
	statusTone,
} from '../lib/clickup.js'
import { accessOptions } from '../lib/access.js'
import { AccessSelect } from './access.js'
import {
	Icon,
	ProviderIcon,
	AsyncButton,
	Button,
	Tag,
	Pill,
	Empty,
	Loading,
	ErrorBox,
	Spinner,
	MachineDot,
	Markdown,
	Field,
	Collapsible,
	useNow,
} from './ui.js'
import { cx, enc, timeAgo, sessionTitle, shortPath, basename } from '../lib/util.js'

const ext = { target: '_blank', rel: 'noopener noreferrer' }
const BOARD_PREFS_KEY = 'fleet.clickup.board.v1'

const APPROACH_PRESETS = [
	{ id: 'implement', label: 'Implement', text: '' },
	{ id: 'plan', label: 'Plan first', text: 'Before making any edits, inspect the relevant files, explain how the current system works, and propose a crisp step-by-step plan.' },
	{ id: 'bugfix', label: 'Investigate & fix', text: 'Investigate the root cause, reproduce if possible, and apply a minimal, well-tested fix.' },
]

function readBoardPrefs() {
	try {
		const v = JSON.parse(localStorage.getItem(BOARD_PREFS_KEY) || '{}')
		return {
			spaceId: typeof v.spaceId === 'string' ? v.spaceId : '',
			folderId: typeof v.folderId === 'string' ? v.folderId : '',
			listId: typeof v.listId === 'string' ? v.listId : '',
			mineOnly: !!v.mineOnly,
			showClosed: !!v.showClosed,
			viewMode: v.viewMode === 'list' ? 'list' : 'board',
			targetMachineId: typeof v.targetMachineId === 'string' ? v.targetMachineId : '',
			targetCwd: typeof v.targetCwd === 'string' ? v.targetCwd : '',
			targetHarness: typeof v.targetHarness === 'string' && v.targetHarness ? v.targetHarness : 'dsh',
			targetAccess: typeof v.targetAccess === 'string' ? v.targetAccess : '',
			useWorktree: v.useWorktree !== false,
			moveInProgress: v.moveInProgress !== false,
		}
	} catch {
		return { spaceId: '', folderId: '', listId: '', mineOnly: false, showClosed: false, viewMode: 'board', targetMachineId: '', targetCwd: '', targetHarness: 'dsh', targetAccess: '', useWorktree: true, moveInProgress: true }
	}
}

function saveBoardPrefs(next) {
	try { localStorage.setItem(BOARD_PREFS_KEY, JSON.stringify(next)) } catch {}
}

function fmtDue(ms) {
	if (!ms) return null
	const d = new Date(Number(ms))
	if (!Number.isFinite(d.getTime())) return null
	const overdue = d.getTime() < Date.now()
	const label = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
	return { label, overdue }
}

function PriorityBadge({ priority }) {
	if (!priority || !priority.level) return null
	const lv = String(priority.level).toLowerCase()
	const tone = lv === 'urgent' ? 'err' : lv === 'high' ? 'warn' : lv === 'normal' ? 'info' : 'muted'
	return html`<span class=${cx('cu-prio', 'tone-' + tone)} style=${priority.color ? { '--p-col': priority.color } : null} title=${'Priority: ' + priority.level}>
		<span class="cu-prio-dot"></span>${priority.level}
	</span>`
}

function AssigneesRow({ assignees }) {
	if (!assignees || !assignees.length) return null
	return html`<span class="cu-assignees">
		${assignees.slice(0, 3).map((a, i) => html`<span key=${a.id || a.username || i} class="cu-av" style=${a.color ? { background: a.color } : null} title=${a.username || ''}>${a.initials || String(a.username || '?').slice(0, 2).toUpperCase()}</span>`)}
		${assignees.length > 3 && html`<span class="muted sm">+${assignees.length - 3}</span>`}
	</span>`
}

export function ClickupPage() {
	const clickup = useStore((s) => s.clickup)
	const loaded = useStore((s) => s.loaded)
	const github = useStore((s) => s.github)
	const repos = useStore((s) => s.repos)
	const sessions = useStore((s) => s.sessions)
	useNow(60000)

	const [prefs, setPrefs] = useState(readBoardPrefs)
	const updatePrefs = (patch) => setPrefs((prev) => {
		const next = { ...prev, ...patch }
		saveBoardPrefs(next)
		return next
	})

	const [hierarchy, setHierarchy] = useState(null)
	const [hLoading, setHLoading] = useState(false)
	const [hErr, setHErr] = useState(null)

	const [tasks, setTasks] = useState([])
	const [tLoading, setTLoading] = useState(false)
	const [tErr, setTErr] = useState(null)
	const [lastPage, setLastPage] = useState(true)
	const [page, setPage] = useState(0)
	const [fetchedAt, setFetchedAt] = useState(0)

	const [q, setQ] = useState('')
	const [assigneeId, setAssigneeId] = useState('')
	const reqSeq = useRef(0)

	const loadHierarchy = async (refresh = false) => {
		setHLoading(true); setHErr(null)
		try {
			const data = await getClickupHierarchy(refresh)
			setHierarchy(data)
		} catch (e) {
			setHErr(e)
		} finally { setHLoading(false) }
	}

	useEffect(() => {
		if (clickup && clickup.configured) loadHierarchy(false)
	}, [clickup && clickup.configured, clickup && clickup.teamId])

	const spaces = (hierarchy && hierarchy.spaces) || []
	const selectedSpace = spaces.find((s) => s.id === prefs.spaceId) || null
	const folders = (selectedSpace && selectedSpace.folders) || []
	const selectedFolder = folders.find((f) => f.id === prefs.folderId) || null
	const listsInScope = useMemo(() => {
		if (selectedFolder) return selectedFolder.lists || []
		if (selectedSpace) return selectedSpace.lists || []
		return []
	}, [selectedSpace, selectedFolder])
	const selectedList = listsInScope.find((l) => l.id === prefs.listId) || null

	// Clean up stale saved ids if workspace hierarchy changed.
	useEffect(() => {
		if (!hierarchy) return
		const patch = {}
		if (prefs.spaceId && !spaces.some((s) => s.id === prefs.spaceId)) { patch.spaceId = ''; patch.folderId = ''; patch.listId = '' }
		else if (prefs.folderId && selectedSpace && !(selectedSpace.folders || []).some((f) => f.id === prefs.folderId)) { patch.folderId = ''; patch.listId = '' }
		else if (prefs.listId && !listsInScope.some((l) => l.id === prefs.listId)) { patch.listId = '' }
		if (Object.keys(patch).length) updatePrefs(patch)
	}, [hierarchy])

	const meId = hierarchy && hierarchy.me && hierarchy.me.id ? String(hierarchy.me.id) : ''

	const loadTasks = async (nextPage = 0, append = false) => {
		if (!clickup || !clickup.configured) return
		const seq = ++reqSeq.current
		setTLoading(true); setTErr(null)
		try {
			const data = await getClickupTasks({
				listId: selectedList ? selectedList.id : '',
				folderId: !selectedList && selectedFolder ? selectedFolder.id : '',
				spaceId: !selectedList && !selectedFolder && selectedSpace ? selectedSpace.id : '',
				assignee: prefs.mineOnly && meId ? meId : '',
				includeClosed: prefs.showClosed,
				subtasks: true,
				page: nextPage,
			})
			if (seq !== reqSeq.current) return
			const incoming = (data && data.tasks) || []
			setTasks((prev) => {
				if (!append) return incoming
				const seen = new Set(prev.map((t) => t.id))
				return [...prev, ...incoming.filter((t) => !seen.has(t.id))]
			})
			setLastPage(data ? !!data.lastPage : true)
			setPage(nextPage)
			setFetchedAt((data && data.fetchedAt) || Date.now())
		} catch (e) {
			if (seq === reqSeq.current) setTErr(e)
		} finally {
			if (seq === reqSeq.current) setTLoading(false)
		}
	}

	useEffect(() => {
		if (!clickup || !clickup.configured) return
		if (prefs.mineOnly && !hierarchy) return
		loadTasks(0, false)
	}, [clickup && clickup.configured, clickup && clickup.teamId, selectedSpace && selectedSpace.id, selectedFolder && selectedFolder.id, selectedList && selectedList.id, prefs.mineOnly, meId, prefs.showClosed])

	const assignees = useMemo(() => {
		const map = new Map()
		for (const t of tasks) for (const a of t.assignees || []) {
			if (a && a.id != null && !map.has(String(a.id))) map.set(String(a.id), a)
		}
		return [...map.values()].sort((a, b) => String(a.username || '').localeCompare(String(b.username || '')))
	}, [tasks])

	const filtered = useMemo(
		() => filterBoardTasks(tasks, { q, assigneeId: prefs.mineOnly ? '' : assigneeId, showClosed: prefs.showClosed }),
		[tasks, q, assigneeId, prefs.mineOnly, prefs.showClosed]
	)

	const scopeStatuses = useMemo(
		() => scopeStatusesOf(hierarchy, { spaceId: selectedSpace ? selectedSpace.id : '', folderId: selectedFolder ? selectedFolder.id : '', listId: selectedList ? selectedList.id : '' }),
		[hierarchy, selectedSpace, selectedFolder, selectedList]
	)

	const columns = useMemo(
		() => groupTasksByStatus(filtered, scopeStatuses, { includeEmpty: !!selectedList && !q.trim() && !assigneeId, showClosed: prefs.showClosed }),
		[filtered, scopeStatuses, selectedList, q, assigneeId, prefs.showClosed]
	)

	const onTaskStatusUpdated = (taskId, nextStatus) => {
		setTasks((prev) => prev.map((t) => (t.id === taskId ? { ...t, status: { ...(t.status || {}), ...nextStatus } } : t)))
	}

	const openTask = (task) => openModal('clickup-task', { task, hierarchy, onStatusUpdated: onTaskStatusUpdated })

	const stateForLinks = useMemo(() => ({ clickup, github, repos, sessions }), [clickup, github, repos, sessions])

	if (!loaded) return html`<div class="page"><${Loading} label="Connecting to hub…" /></div>`
	if (!clickup || !clickup.configured) {
		return html`<div class="page">
			<div class="page-h"><h1>ClickUp</h1></div>
			<${Empty} icon="kanban" title="ClickUp is not linked" action=${html`<a class="btn btn-primary" href=${href.settings('clickup')}>Link ClickUp in Settings</a>`}>
				Connect your ClickUp API token to browse boards, inspect tasks, and spawn worktree sessions directly from ClickUp cards.
			</${Empty}>
		</div>`
	}

	return html`<div class="page cu-board-page">
		<div class="page-h">
			<h1>ClickUp</h1>
			<span class="page-sub">
				${clickup.teamName || 'Workspace'}
				${hierarchy && hierarchy.me && hierarchy.me.username ? ' · ' + hierarchy.me.username : ''}
				${fetchedAt ? ' · ' + filtered.length + ' task' + (filtered.length === 1 ? '' : 's') + ' · updated ' + timeAgo(fetchedAt) : ''}
			</span>
			<span class="grow"></span>
			<a class="btn btn-ghost btn-sm" href=${href.settings('clickup')}><${Icon} name="sliders" size=${14} /><span>Settings</span></a>
			<${AsyncButton} size="sm" icon="refresh" onClick=${async () => { await loadHierarchy(true); await loadTasks(0, false) }}>Refresh</${AsyncButton}>
		</div>

		${hErr && html`<${ErrorBox} error=${hErr} onRetry=${() => loadHierarchy(true)} />`}

		<div class="cu-controls card">
			<div class="cu-scope-row">
				<div class="cu-scope-item">
					<span class="eyebrow">Space</span>
					<select class="input sm" value=${prefs.spaceId} disabled=${hLoading && !spaces.length} onChange=${(e) => updatePrefs({ spaceId: e.currentTarget.value, folderId: '', listId: '' })}>
						<option value="">All spaces</option>
						${spaces.map((s) => html`<option key=${s.id} value=${s.id}>${s.name}</option>`)}
					</select>
				</div>
				${folders.length > 0 && html`<div class="cu-scope-item">
					<span class="eyebrow">Folder</span>
					<select class="input sm" value=${prefs.folderId} onChange=${(e) => updatePrefs({ folderId: e.currentTarget.value, listId: '' })}>
						<option value="">All in ${selectedSpace.name}</option>
						${folders.map((f) => {
							const n = (f.lists || []).reduce((acc, l) => acc + (Number(l.taskCount) || 0), 0)
							return html`<option key=${f.id} value=${f.id}>${f.name}${n ? ' (' + n + ')' : ''}</option>`
						})}
					</select>
				</div>`}
				${listsInScope.length > 0 && html`<div class="cu-scope-item">
					<span class="eyebrow">List</span>
					<select class="input sm" value=${prefs.listId} onChange=${(e) => updatePrefs({ listId: e.currentTarget.value })}>
						<option value="">${selectedFolder ? 'All lists in ' + selectedFolder.name : 'All lists'}</option>
						${listsInScope.map((l) => html`<option key=${l.id} value=${l.id}>${l.name}${l.taskCount ? ' (' + l.taskCount + ')' : ''}</option>`)}
					</select>
				</div>`}
				<span class="grow"></span>
				<div class="cu-scope-toggles">
					${meId && html`<button type="button" class=${cx('chip-btn', prefs.mineOnly && 'on')} onClick=${() => updatePrefs({ mineOnly: !prefs.mineOnly })}><${Icon} name="user" size=${12} />Assigned to me</button>`}
					<button type="button" class=${cx('chip-btn', prefs.showClosed && 'on')} onClick=${() => updatePrefs({ showClosed: !prefs.showClosed })}><${Icon} name="checkAll" size=${12} />Closed</button>
					<div class="seg sm">
						<button type="button" class=${cx('seg-btn', prefs.viewMode === 'board' && 'on')} onClick=${() => updatePrefs({ viewMode: 'board' })} title="Kanban board"><${Icon} name="kanban" size=${12} />Board</button>
						<button type="button" class=${cx('seg-btn', prefs.viewMode === 'list' && 'on')} onClick=${() => updatePrefs({ viewMode: 'list' })} title="List view"><${Icon} name="list" size=${12} />List</button>
					</div>
				</div>
			</div>
			<div class="pr-search-row">
				<input class="input sm grow" type="search" placeholder="Filter tasks by ID, title, tag, list, folder, or assignee…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />
				${!prefs.mineOnly && assignees.length > 0 && html`<select class="input sm" value=${assigneeId} onChange=${(e) => setAssigneeId(e.currentTarget.value)} aria-label="Filter by assignee">
					<option value="">All assignees</option>
					${assignees.map((a) => html`<option key=${a.id} value=${String(a.id)}>${a.username}</option>`)}
				</select>`}
			</div>
		</div>

		${tErr && html`<${ErrorBox} error=${tErr} onRetry=${() => loadTasks(0, false)} />`}
		${tLoading && !tasks.length ? html`<${Loading} label="Loading ClickUp tasks…" />`
			: !filtered.length ? html`<${Empty} icon="kanban" title="No tasks in this view">Try switching Space/List, turning off Assigned to me, or enabling Closed tasks.</${Empty}>`
			: prefs.viewMode === 'board'
				? html`<div class="cu-kanban">
					${columns.map((col) => html`<section key=${col.key} class="cu-col">
						<header class="cu-col-h">
							<span class="cu-dot" style=${col.color ? { background: col.color } : null}></span>
							<span class="cu-col-title">${col.name}</span>
							<span class="cu-col-count">${col.tasks.length}</span>
						</header>
						<div class="cu-col-body">
							${col.tasks.map((t) => html`<${TaskCard} key=${t.id} task=${t} showList=${!selectedList} state=${stateForLinks} onOpen=${() => openTask(t)} />`)}
							${!col.tasks.length && html`<div class="muted sm cu-col-empty">No tasks</div>`}
						</div>
					</section>`)}
				</div>`
				: html`<div class="card flush cu-list-view">
					${filtered.map((t) => html`<${TaskListRow} key=${t.id} task=${t} showList=${!selectedList} state=${stateForLinks} onOpen=${() => openTask(t)} />`)}
				</div>`}

		${!lastPage && !tLoading && html`<div class="row center" style=${{ marginTop: '14px' }}>
			<${Button} size="sm" onClick=${() => loadTasks(page + 1, true)}>Load more tasks</${Button}>
		</div>`}
	</div>`
}

function TaskCard({ task, showList, state, onOpen }) {
	const due = fmtDue(task.dueDate)
	const prs = useMemo(() => linkedPrsForTask(task, state), [task, state])
	const sessions = useMemo(() => linkedSessionsForTask(task, state), [task, state])
	const crumb = showList ? [task.folder && !task.folder.hidden ? task.folder.name : '', task.list && task.list.name].filter(Boolean).join(' / ') : ''

	return html`<article class="cu-card" onClick=${onOpen}>
		<div class="cu-card-top">
			<span class="mono cu-card-ref">${task.customId || ('#' + task.id)}</span>
			<${PriorityBadge} priority=${task.priority} />
			${due && html`<span class=${cx('cu-due', due.overdue && 'overdue')} title="Due date"><${Icon} name="calendar" size=${10} />${due.label}</span>`}
			<span class="grow"></span>
			${task.url && html`<a class="btn btn-ghost btn-sm btn-icon cu-card-ext" href=${task.url} ...${ext} onClick=${(e) => e.stopPropagation()} title="Open in ClickUp"><${Icon} name="external" size=${12} /></a>`}
		</div>
		<div class="cu-card-title">${task.name}</div>
		${crumb && html`<div class="cu-card-crumb ellipsis" title=${crumb}>${crumb}</div>`}
		${((task.tags && task.tags.length > 0) || task.checklistTotal > 0) && html`<div class="cu-card-tags">
			${(task.tags || []).slice(0, 3).map((tg) => html`<span key=${tg.name} class="cu-tag" style=${tg.bg ? { '--tg-bg': tg.bg, '--tg-fg': tg.fg || undefined } : null}>${tg.name}</span>`)}
			${task.checklistTotal > 0 && html`<span class="muted sm cu-chk"><${Icon} name="checkAll" size=${11} />${task.checklistResolved}/${task.checklistTotal}</span>`}
		</div>`}
		${(prs.length > 0 || sessions.length > 0) && html`<div class="cu-card-links" onClick=${(e) => e.stopPropagation()}>
			${prs.slice(0, 2).map((x) => html`<a key=${x.repo + '#' + x.pr.number} class="chip sm" href=${x.pr.htmlUrl} ...${ext} title=${x.repo + ' #' + x.pr.number + ': ' + x.pr.title}><${Icon} name="fork" size=${10} />#${x.pr.number}</a>`)}
			${sessions.slice(0, 2).map((s) => html`<a key=${s.machineId + '|' + s.sessionId} class=${cx('chip sm clickable', s.running ? 'tone-accent' : 'tone-ok')} href=${href.session(s.machineId, s.sessionId)} title=${sessionTitle(s)}>${s.running ? html`<${Spinner} size=${9} />` : html`<${Icon} name="message" size=${10} />`}<span class="ellipsis" style=${{ maxWidth: '120px' }}>${sessionTitle(s)}</span></a>`)}
		</div>`}
		<div class="cu-card-foot">
			<${AssigneesRow} assignees=${task.assignees} />
			<span class="grow"></span>
			<button type="button" class="btn btn-primary btn-sm cu-start-btn" onClick=${(e) => { e.stopPropagation(); onOpen() }}><${Icon} name="play" size=${11} />Start</button>
		</div>
	</article>`
}

function TaskListRow({ task, showList, state, onOpen }) {
	const due = fmtDue(task.dueDate)
	const prs = useMemo(() => linkedPrsForTask(task, state), [task, state])
	const sessions = useMemo(() => linkedSessionsForTask(task, state), [task, state])
	const crumb = showList ? [task.folder && !task.folder.hidden ? task.folder.name : '', task.list && task.list.name].filter(Boolean).join(' / ') : ''
	return html`<div class="cu-lrow" onClick=${onOpen}>
		<span class="cu-dot" style=${task.status && task.status.color ? { background: task.status.color } : null} title=${(task.status && task.status.name) || ''}></span>
		<span class="mono muted sm cu-lrow-ref">${task.customId || ('#' + task.id)}</span>
		<span class="cu-lrow-title ellipsis">${task.name}</span>
		<span class=${cx('tag', 'tone-' + statusTone({ found: true, status: task.status }))}>${(task.status && task.status.name) || '—'}</span>
		<${PriorityBadge} priority=${task.priority} />
		${crumb && html`<span class="muted sm ellipsis hide-sm" style=${{ maxWidth: '180px' }} title=${crumb}>${crumb}</span>`}
		${due && html`<span class=${cx('cu-due', due.overdue && 'overdue')}>${due.label}</span>`}
		<${AssigneesRow} assignees=${task.assignees} />
		${prs.slice(0, 1).map((x) => html`<a key=${x.pr.number} class="chip sm" href=${x.pr.htmlUrl} ...${ext} onClick=${(e) => e.stopPropagation()}><${Icon} name="fork" size=${10} />#${x.pr.number}</a>`)}
		${sessions.slice(0, 1).map((s) => html`<a key=${s.sessionId} class="chip sm tone-accent" href=${href.session(s.machineId, s.sessionId)} onClick=${(e) => e.stopPropagation()}>${s.running ? html`<${Spinner} size=${9} />` : html`<${Icon} name="message" size=${10} />`}Session</a>`)}
		<button type="button" class="btn btn-primary btn-sm" onClick=${(e) => { e.stopPropagation(); onOpen() }}><${Icon} name="play" size=${11} />Start</button>
	</div>`
}

function createBranchWorktreeQuiet(machineId, body) {
	return post('/api/v1/machines/' + enc(machineId) + '/git/worktree', body, { quiet: true })
}

export function ClickupTaskModal({ task: initialTask, hierarchy, onStatusUpdated, onClose }) {
	const machines = useStore((s) => s.machines)
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	const workspaces = useStore((s) => s.workspaces)
	const sessions = useStore((s) => s.sessions)
	const harnessState = useStore((s) => s.harness)
	const clickup = useStore((s) => s.clickup)

	const [detail, setDetail] = useState(null)
	const [comments, setComments] = useState([])
	const [loadingDetail, setLoadingDetail] = useState(true)
	const [detailErr, setDetailErr] = useState(null)

	useEffect(() => {
		let alive = true
		setLoadingDetail(true); setDetailErr(null)
		getClickupTask(initialTask.id)
			.then((r) => { if (!alive) return; setDetail((r && r.task) || initialTask); setComments((r && r.comments) || []) })
			.catch((e) => { if (!alive) return; setDetailErr(e); setDetail(initialTask) })
			.finally(() => { if (alive) setLoadingDetail(false) })
		return () => { alive = false }
	}, [initialTask.id])

	const task = detail || initialTask
	const saved = useMemo(readBoardPrefs, [])
	const usableMachines = useMemo(() => machineList(machines).filter((m) => m.online && !m.readOnly), [machines])
	const [mid, setMid] = useState(() => (saved.targetMachineId && usableMachines.some((m) => m.id === saved.targetMachineId) ? saved.targetMachineId : ((usableMachines[0] && usableMachines[0].id) || '')))

	const allRepos = useMemo(() => buildRepos({ repos, github }), [repos, github])
	const machineRepos = useMemo(() => {
		const out = []
		const seen = new Set()
		for (const r of allRepos) {
			const co = r.checkouts.find((c) => c.machineId === mid && !c.worktreeOf) || r.checkouts.find((c) => c.machineId === mid)
			if (co && !seen.has(co.path)) { seen.add(co.path); out.push({ title: r.title, path: co.path, co, gh: r.gh }) }
		}
		return out
	}, [allRepos, mid])

	const [cwd, setCwd] = useState(() => saved.targetCwd || '')
	useEffect(() => {
		if (!mid) return
		const validOnMachine = machineRepos.some((r) => r.path === cwd) || ((workspaces[mid] && workspaces[mid].items) || []).some((w) => w.path === cwd)
		if (!cwd || !validOnMachine) {
			if (machineRepos.length) setCwd(machineRepos[0].path)
			else {
				const ws = (workspaces[mid] && workspaces[mid].items) || []
				if (ws.length) setCwd(ws[0].path)
			}
		}
	}, [mid, machineRepos.length])

	const repo = useMemo(() => (cwd.trim() ? checkoutFor({ repos, github }, mid, cwd.trim()) : null), [repos, github, mid, cwd])
	const gh = repo && repo.gh
	const baseOptions = useMemo(() => [gh && gh.defaultBranch, repo && repo.branch].filter((x, i, a) => !!x && a.indexOf(x) === i), [gh, repo])

	const [useWorktree, setUseWorktree] = useState(saved.useWorktree)
	const [branch, setBranch] = useState(() => taskBranchName(initialTask))
	const [base, setBase] = useState('')
	useEffect(() => { if (baseOptions.length && (!base || !baseOptions.includes(base))) setBase(baseOptions[0]) }, [baseOptions.join('|')])

	const hInstances = useMemo(() => (mid ? H.instancesOn(harnessState, mid).filter((x) => x.enabled !== false && x.installed) : []), [harnessState, mid])
	const [harnessPick, setHarnessPick] = useState(saved.targetHarness || 'dsh')
	const effectiveHarness = harnessPick === 'dsh' || hInstances.some((i) => i.id === harnessPick) ? harnessPick : 'dsh'
	const hInst = hInstances.find((i) => i.id === effectiveHarness) || null
	const [access, setAccess] = useState(saved.targetAccess || '')
	const accessOpts = useMemo(
		() => accessOptions(null, Object.values(sessions).filter((x) => x.machineId === mid && x.permissions && x.permissions.options).slice(0, 1)),
		[sessions, mid]
	)

	const [approach, setApproach] = useState('implement')
	const [extra, setExtra] = useState('')
	const [includeChecklists, setIncludeChecklists] = useState(true)
	const [includeComments, setIncludeComments] = useState(true)

	const allowedStatuses = useMemo(() => statusesForTask(hierarchy, task), [hierarchy, task])
	const inProgressName = useMemo(() => findInProgressStatus(allowedStatuses), [allowedStatuses])
	const currentStatusName = (task.status && task.status.name) || ''
	const canMoveInProgress = !!(inProgressName && inProgressName.toLowerCase() !== currentStatusName.toLowerCase())
	const [moveInProgress, setMoveInProgress] = useState(saved.moveInProgress)
	const [statusBusy, setStatusBusy] = useState(false)
	const [starting, setStarting] = useState(false)

	const changeStatus = async (nextName) => {
		if (!nextName || nextName.toLowerCase() === currentStatusName.toLowerCase()) return
		setStatusBusy(true)
		try {
			const r = await updateClickupTaskStatus(task.id, nextName)
			const nextSt = (r && r.status) || { name: nextName }
			setDetail((prev) => ({ ...(prev || task), status: { ...((prev || task).status || {}), ...nextSt } }))
			if (onStatusUpdated) onStatusUpdated(task.id, nextSt)
			toast('Moved task to ' + (nextSt.name || nextName), 'ok', 2500)
		} catch {} finally { setStatusBusy(false) }
	}

	const approachObj = APPROACH_PRESETS.find((x) => x.id === approach) || APPROACH_PRESETS[0]
	const fullPrompt = useMemo(() => buildClickupTaskPrompt(task, {
		comments,
		extraInstructions: extra,
		includeComments,
		includeChecklists,
		modePrompt: approachObj.text,
	}), [task, comments, extra, includeComments, includeChecklists, approachObj])

	const worktreeActive = useWorktree && !!repo
	const previewDir = worktreeActive && branch.trim() ? worktreePathFor(repo.path, branch.trim()) : cwd.trim()

	const stateForLinks = useMemo(() => ({ clickup, github, repos, sessions }), [clickup, github, repos, sessions])
	const linkedPrs = useMemo(() => linkedPrsForTask(task, stateForLinks), [task, stateForLinks])
	const linkedSessions = useMemo(() => linkedSessionsForTask(task, stateForLinks), [task, stateForLinks])

	const launch = async (openNow = true) => {
		if (!mid || !cwd.trim() || starting) return
		setStarting(true)
		saveBoardPrefs({
			...readBoardPrefs(),
			targetMachineId: mid,
			targetCwd: cwd.trim(),
			targetHarness: effectiveHarness,
			targetAccess: access,
			useWorktree,
			moveInProgress,
		})
		try {
			let targetPath = cwd.trim()
			if (worktreeActive) {
				const baseBr = branch.trim() || taskBranchName(task)
				const attempts = [baseBr, baseBr + '-2', baseBr + '-3']
				let created = null
				for (let i = 0; i < attempts.length; i++) {
					const r = await createBranchWorktreeQuiet(mid, { path: repo.path, branch: attempts[i], ...(base ? { base } : {}) })
					if (r && r.ok !== false) { created = (r && r.value) || r; break }
					const msg = (r && r.error && r.error.message) || 'could not create worktree'
					if (i === attempts.length - 1 || !/already exists/i.test(msg)) {
						toast(msg, 'error')
						throw new Error(msg)
					}
				}
				targetPath = (created && created.path) || ''
				if (!targetPath) throw new Error('machine did not report the new worktree path')
			}

			if (canMoveInProgress && moveInProgress) {
				updateClickupTaskStatus(task.id, inProgressName)
					.then((r) => { if (onStatusUpdated) onStatusUpdated(task.id, (r && r.status) || { name: inProgressName }) })
					.catch(() => {})
			}

			if (effectiveHarness !== 'dsh') {
				const drv = effectiveHarness.endsWith(':any') ? effectiveHarness.slice(0, -4) : (hInst ? hInst.driver : 'antigravity')
				const r = await H.runHarness(mid, { instanceId: effectiveHarness, driver: drv, cwd: targetPath, prompt: fullPrompt, model: (hInst && hInst.defaultModel) || undefined, permissionMode: (hInst && hInst.permissionMode) || 'auto' })
				onClose()
				if (openNow && r && r.runId) navigate(href.harnessThread(mid, r.instanceId || effectiveHarness, r.runId))
				else toast('Started task ' + (task.customId || task.name), 'ok', 4500)
				return
			}

			const body = { machineId: mid, cwd: targetPath, prompt: fullPrompt }
			if (access) body.permission = access
			const r = await A.createSession(body)
			onClose()
			if (openNow && r && r.sessionId) navigate(href.session(r.machineId || mid, r.sessionId))
			else toast('Started task ' + (task.customId || task.name), 'ok', 4500)
		} catch {} finally { setStarting(false) }
	}

	const due = fmtDue(task.dueDate)
	const descText = String(task.markdownDescription || task.description || '').trim()
	const m = machines[mid]
	const home = m && m.info && m.info.home

	return html`<div class="modal-body cu-modal">
		<div class="modal-h cu-modal-h">
			<div class="cu-modal-title-wrap">
				<span class="mono tag">${task.customId || ('CU-' + task.id)}</span>
				<h2 class="ellipsis" title=${task.name}>${task.name}</h2>
			</div>
			<div class="row">
				${allowedStatuses.length > 0 && html`<select class="input sm cu-status-sel" value=${currentStatusName} disabled=${statusBusy} onChange=${(e) => changeStatus(e.currentTarget.value)} aria-label="Task status">
					${!allowedStatuses.some((s) => s.status.toLowerCase() === currentStatusName.toLowerCase()) && currentStatusName && html`<option value=${currentStatusName}>${currentStatusName}</option>`}
					${allowedStatuses.map((s) => html`<option key=${s.status} value=${s.status}>${s.status}</option>`)}
				</select>`}
				${task.url && html`<a class="btn btn-ghost btn-sm btn-icon" href=${task.url} ...${ext} title="Open in ClickUp"><${Icon} name="external" size=${14} /></a>`}
				<${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" />
			</div>
		</div>

		<div class="modal-scroll cu-modal-grid">
			<div class="cu-modal-info">
				<div class="cu-meta-strip">
					<span class="chip sm"><span class="cu-dot" style=${task.status && task.status.color ? { background: task.status.color } : null}></span>${currentStatusName || '—'}</span>
					<${PriorityBadge} priority=${task.priority} />
					${due && html`<span class=${cx('cu-due', due.overdue && 'overdue')}><${Icon} name="calendar" size=${11} />Due ${due.label}</span>`}
					${task.list && task.list.name && html`<span class="muted sm">${task.folder && !task.folder.hidden ? task.folder.name + ' / ' : ''}${task.list.name}</span>`}
					<${AssigneesRow} assignees=${task.assignees} />
				</div>

				${(linkedPrs.length > 0 || linkedSessions.length > 0) && html`<div class="cu-linked-box">
					${linkedPrs.map((x) => html`<a key=${x.repo + '#' + x.pr.number} class="chip sm" href=${x.pr.htmlUrl} ...${ext}><${Icon} name="fork" size=${11} />${x.repo} #${x.pr.number}</a>`)}
					${linkedSessions.map((s) => html`<a key=${s.machineId + '|' + s.sessionId} class=${cx('chip sm clickable', s.running ? 'tone-accent' : 'tone-ok')} href=${href.session(s.machineId, s.sessionId)} onClick=${onClose}>${s.running ? html`<${Spinner} size=${10} />` : html`<${Icon} name="message" size=${11} />`}${sessionTitle(s)}</a>`)}
				</div>`}

				${loadingDetail && html`<div class="muted sm row"><${Spinner} size=${12} /> Loading full description & comments…</div>`}
				${detailErr && html`<div class="err-text sm">Could not load full task details: ${detailErr.message || String(detailErr)}</div>`}

				<div class="cu-detail-section">
					<div class="eyebrow">Description</div>
					${descText ? html`<div class="cu-desc-md"><${Markdown} text=${descText} /></div>` : html`<div class="muted sm">No description on this ClickUp task.</div>`}
				</div>

				${((task.checklists && task.checklists.length > 0) || (task.subtasks && task.subtasks.length > 0)) && html`<div class="cu-detail-section">
					<div class="row">
						<span class="eyebrow">Checklists & subtasks</span>
						<span class="grow"></span>
						<label class="chk sm"><input type="checkbox" checked=${includeChecklists} onChange=${(e) => setIncludeChecklists(e.currentTarget.checked)} /> Include in prompt</label>
					</div>
					${(task.checklists || []).map((cl) => html`<div key=${cl.id || cl.name} class="cu-cl">
						${cl.name && html`<div class="cu-cl-name">${cl.name}</div>`}
						${(cl.items || []).map((it) => html`<div key=${it.id || it.name} class=${cx('cu-cl-item', it.resolved && 'done')}>
							<${Icon} name=${it.resolved ? 'check' : 'circle'} size=${11} /><span>${it.name}</span>
						</div>`)}
					</div>`)}
					${(task.subtasks || []).map((st) => html`<div key=${st.id} class="cu-cl-item">
						<span class="cu-dot" style=${st.status && st.status.color ? { background: st.status.color } : null}></span>
						<span class="mono sm muted">${st.customId || st.id}</span>
						<span>${st.name}</span>
					</div>`)}
				</div>`}

				${comments.length > 0 && html`<div class="cu-detail-section">
					<div class="row">
						<span class="eyebrow">Recent comments (${comments.length})</span>
						<span class="grow"></span>
						<label class="chk sm"><input type="checkbox" checked=${includeComments} onChange=${(e) => setIncludeComments(e.currentTarget.checked)} /> Include in prompt</label>
					</div>
					<div class="cu-comments">
						${comments.slice(0, 8).map((c) => html`<div key=${c.id} class="cu-comment">
							<div class="cu-comment-h"><strong>${c.user || 'User'}</strong>${c.date && html`<span class="muted sm">${timeAgo(c.date)}</span>`}</div>
							<div class="cu-comment-b">${c.text}</div>
						</div>`)}
					</div>
				</div>`}
			</div>

			<div class="cu-modal-launch">
				<div class="eyebrow">Start agent on this task</div>
				${!usableMachines.length ? html`<${ErrorBox} error="No online, writable machine is available." />` : html`
					<${Field} label="Extra instructions from you" hint="Optional guidance, constraints, files to focus on, or edge cases. Cmd/Ctrl+Enter to start.">
						<div class="quick">
							${APPROACH_PRESETS.map((p) => html`<button type="button" key=${p.id} class=${cx('qchip', approach === p.id && 'on')} onClick=${() => setApproach(p.id)}>${p.label}</button>`)}
						</div>
						<textarea
							class="input"
							rows="4"
							autoFocus
							placeholder="Add extra context, implementation notes, or scope boundaries…"
							value=${extra}
							onInput=${(e) => setExtra(e.currentTarget.value)}
							onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); launch(true) } }}
						></textarea>
					</${Field}>

					<${Field} label="Machine">
						<div class="seg sm wrap">
							${usableMachines.map((x) => html`<button type="button" key=${x.id} class=${cx('seg-btn', x.id === mid && 'on')} onClick=${() => setMid(x.id)}><${MachineDot} machine=${x} />${x.label}</button>`)}
						</div>
					</${Field}>

					<${Field} label="Repository / folder">
						${machineRepos.length > 0 && html`<div class="quick">
							${machineRepos.map((r) => html`<button type="button" key=${r.path} class=${cx('qchip', cwd === r.path && 'on')} title=${r.path} onClick=${() => setCwd(r.path)}><${Icon} name="git" size=${11} />${r.title}</button>`)}
						</div>`}
						<input class="input sm mono" value=${cwd} onInput=${(e) => setCwd(e.currentTarget.value)} placeholder=${home || '/path/to/repo'} />
					</${Field}>

					${repo && html`<${Field} label="Worktree">
						<div class="seg sm">
							<button type="button" class=${cx('seg-btn', useWorktree && 'on')} onClick=${() => setUseWorktree(true)}><${Icon} name="gitBranch" size=${11} />New worktree</button>
							<button type="button" class=${cx('seg-btn', !useWorktree && 'on')} onClick=${() => setUseWorktree(false)}>This checkout</button>
						</div>
						${useWorktree && html`<div class="wt-box">
							<div class="row">
								<input class="input sm mono grow" value=${branch} onInput=${(e) => setBranch(e.currentTarget.value)} placeholder="branch name" aria-label="Branch name" />
								${baseOptions.length > 1 && html`<select class="input sm" value=${base} onChange=${(e) => setBase(e.currentTarget.value)} aria-label="Base branch">
									${baseOptions.map((b) => html`<option key=${b} value=${b}>from ${b}</option>`)}
								</select>`}
							</div>
							<span class="field-hint">Branch carries task ID for ClickUp PR auto-linking · ${shortPath(previewDir, home)}</span>
						</div>`}
					</${Field}>`}

					${hInstances.length > 0 && html`<${Field} label="Harness & plan">
						<div class="seg sm wrap">
							<button type="button" class=${cx('seg-btn', effectiveHarness === 'dsh' && 'on')} onClick=${() => setHarnessPick('dsh')}><${ProviderIcon} driver="dsh" size=${12} />DSH</button>
							${hInstances.map((i) => html`<button type="button" key=${i.id} class=${cx('seg-btn', effectiveHarness === i.id && 'on')} onClick=${() => setHarnessPick(i.id)}><${ProviderIcon} driver=${i.driver} size=${12} />${i.label}</button>`)}
						</div>
					</${Field}>`}

					${effectiveHarness === 'dsh' && html`<${Field} label="Access">
						<${AccessSelect} value=${access} onChange=${setAccess} options=${accessOpts} />
					</${Field}>`}

					${canMoveInProgress && html`<label class="chk">
						<input type="checkbox" checked=${moveInProgress} onChange=${(e) => setMoveInProgress(e.currentTarget.checked)} />
						<span>Move ClickUp task to <strong>${inProgressName}</strong></span>
					</label>`}

					<${Collapsible} summary="Preview prompt sent to agent" class="cu-prompt-prev">
						<pre class="cu-prompt-pre">${fullPrompt}</pre>
					</${Collapsible}>
				`}
			</div>
		</div>

		<div class="modal-f">
			<span class="muted sm mono ellipsis">${m ? m.label + ':' + (shortPath(previewDir, home) || basename(cwd) || '…') : ''}</span>
			<span class="grow"></span>
			<${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}>
			<${Button} kind="default" icon="play" loading=${starting} disabled=${!mid || !cwd.trim()} onClick=${() => launch(false)} title="Spawn session and stay on the ClickUp board">Start in background</${Button}>
			<${Button} kind="primary" icon=${worktreeActive ? 'gitBranch' : 'play'} loading=${starting} disabled=${!mid || !cwd.trim()} onClick=${() => launch(true)}>${worktreeActive ? 'Start in worktree' : 'Start task'}</${Button}>
		</div>
	</div>`
}
