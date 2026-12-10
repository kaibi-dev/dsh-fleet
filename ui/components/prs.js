// Open Pull Requests view: every open PR across every linked GitHub repository, with
// 1-click worktree Deep PR Review spawning, inline customization, and live session tracking.
import { html, useEffect, useMemo, useState } from '../lib/html.js'
import { useStore, openModal, toast } from '../lib/store.js'
import { href } from '../lib/router.js'
import { machineList } from '../lib/model.js'
import { refreshRepos, worktreePathFor } from '../lib/repos.js'
import {
	collectOpenPrs,
	filterOpenPrs,
	pickCheckoutForRepo,
	buildPrReviewPrompt,
	readPrPrefs,
	savePrPrefs,
	spawnPrSession,
} from '../lib/prs.js'
import { DEFAULT_TEMPLATES } from '../lib/prefs.js'
import { statusTone, taskSummary } from '../lib/clickup.js'
import * as H from '../lib/harness.js'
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
	Spinner,
	MachineDot,
	Markdown,
	useNow,
} from './ui.js'
import { cx, timeAgo, sessionTitle, shortPath } from '../lib/util.js'

const ext = { target: '_blank', rel: 'noopener noreferrer' }
const openNewSession = (props) => openModal('new-session', props)

function ChecksBadge({ checks }) {
	if (!checks || checks.state === 'none') return null
	const tone = checks.state === 'success' ? 'ok' : checks.state === 'failure' ? 'err' : 'warn'
	const label = checks.state === 'success' ? 'CI passed' : checks.state === 'failure' ? checks.failed + ' failing' : checks.pending + ' running'
	const title = checks.passed + '/' + checks.total + ' passed' + (checks.failing && checks.failing.length ? ' · failing: ' + checks.failing.join(', ') : '')
	const pill = html`<${Pill} status=${checks.state === 'pending' ? 'running' : checks.state} tone=${tone} title=${title}>${label}</${Pill}>`
	return checks.url ? html`<a class="plain" href=${checks.url} ...${ext}>${pill}</a>` : pill
}

function ClickupMiniChip({ task }) {
	if (!task) return null
	const tone = statusTone(task)
	const bits = [task.ref, task.name, taskSummary(task), task.list && task.list.name].filter(Boolean)
	return html`<a class=${cx('chip sm cu-chip', 'tone-' + tone)} href=${task.url || undefined} title=${bits.join(' · ')} onClick=${(e) => e.stopPropagation()} ...${task.url ? ext : {}}>
		<span class="cu-dot" style=${{ background: (task.status && task.status.color) || undefined }}></span>
		<span class="cu-ref">${task.ref}</span>
		${task.status && task.status.name && html`<span class="cu-status">${task.status.name}</span>`}
	</a>`
}

function LabelPill({ label }) {
	if (!label || !label.name) return null
	const hex = label.color && /^[0-9a-fA-F]{6}$/.test(label.color) ? '#' + label.color : null
	return html`<span class="pr-label" style=${hex ? { '--lb': hex } : null}>
		${hex && html`<span class="pr-label-dot"></span>`}
		${label.name}
	</span>`
}

export function PrsPage() {
	const machines = useStore((s) => s.machines)
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	const clickup = useStore((s) => s.clickup)
	const sessions = useStore((s) => s.sessions)
	const harnessState = useStore((s) => s.harness)
	const loaded = useStore((s) => s.loaded)
	const templates = useStore((s) => (s.prefs && s.prefs.templates && s.prefs.templates.length ? s.prefs.templates : DEFAULT_TEMPLATES))
	useNow(30000)

	const [prefs, setPrefs] = useState(readPrPrefs)
	const updatePrefs = (patch) => setPrefs((prev) => {
		const next = { ...prev, ...patch }
		savePrPrefs(next)
		return next
	})

	const [tab, setTab] = useState('all')
	const [repoFilter, setRepoFilter] = useState('all')
	const [q, setQ] = useState('')
	const [sort, setSort] = useState('updated')
	const [expandedKey, setExpandedKey] = useState(null)

	const usableMachines = useMemo(() => machineList(machines).filter((m) => m.online && !m.readOnly), [machines])
	const prefMachine = usableMachines.some((m) => m.id === prefs.machineId)
		? prefs.machineId
		: ((usableMachines[0] && usableMachines[0].id) || '')

	const hInstances = useMemo(
		() => (prefMachine ? H.instancesOn(harnessState, prefMachine).filter((x) => x.enabled !== false && x.installed) : []),
		[harnessState, prefMachine]
	)
	const activeHarness = prefs.harnessPick === 'dsh' || hInstances.some((i) => i.id === prefs.harnessPick) ? prefs.harnessPick : 'dsh'
	const activeHInst = hInstances.find((i) => i.id === activeHarness) || null

	const activeTemplate = useMemo(
		() => templates.find((t) => t.id === prefs.templateId) || templates.find((t) => /pr review/i.test(t.name)) || templates[0] || DEFAULT_TEMPLATES[0],
		[templates, prefs.templateId]
	)
	const accessOpts = useMemo(
		() => accessOptions(null, Object.values(sessions).filter((x) => x.machineId === prefMachine && x.permissions && x.permissions.options).slice(0, 1)),
		[sessions, prefMachine]
	)

	const allPrs = useMemo(
		() => collectOpenPrs({ repos, github, clickup, machines, sessions }),
		[repos, github, clickup, machines, sessions]
	)

	const repoChips = useMemo(() => {
		const map = new Map()
		for (const it of allPrs) {
			if (!map.has(it.repoKey)) map.set(it.repoKey, { key: it.repoKey, title: it.repoTitle, count: 0 })
			map.get(it.repoKey).count++
		}
		return [...map.values()].sort((a, b) => b.count - a.count || a.title.localeCompare(b.title))
	}, [allPrs])

	useEffect(() => {
		if (repoFilter !== 'all' && !repoChips.some((r) => r.key === repoFilter)) setRepoFilter('all')
	}, [repoFilter, repoChips])

	const counts = useMemo(() => ({
		all: allPrs.length,
		ready: allPrs.filter((x) => !x.pr.draft).length,
		draft: allPrs.filter((x) => x.pr.draft).length,
		review: allPrs.filter((x) => x.reviewRequestedFromMe).length,
		mine: allPrs.filter((x) => x.authoredByMe).length,
		active: allPrs.filter((x) => x.worktrees.length > 0 || x.sessions.length > 0).length,
	}), [allPrs])

	const shown = useMemo(
		() => filterOpenPrs(allPrs, { repo: repoFilter, tab, q, sort }),
		[allPrs, repoFilter, tab, q, sort]
	)

	const accounts = (github && github.accounts) || []
	if (!loaded) return html`<div class="page"><${Loading} label="Connecting to hub…" /></div>`

	return html`<div class="page">
		<div class="page-h">
			<h1>Pull requests</h1>
			<span class="page-sub">
				${counts.all} open across ${repoChips.length} repositor${repoChips.length === 1 ? 'y' : 'ies'}
				${github && github.checkedAt ? ' · GitHub checked ' + timeAgo(github.checkedAt) : ''}
			</span>
			<span class="grow"></span>
			<a class="btn btn-ghost btn-sm" href=${href.repos()}><${Icon} name="git" size=${14} /><span>Repositories</span></a>
			<${AsyncButton} size="sm" icon="refresh" onClick=${() => refreshRepos().then(() => toast('Refreshing GitHub PRs…'))}>Refresh</${AsyncButton}>
		</div>

		${!accounts.length && html`<div class="notice info"><${Icon} name="key" size=${14} />
			<span>Link a GitHub account in Settings to list open pull requests from private repositories and spawn worktree reviews.</span>
			<span class="grow"></span><a class="btn btn-primary btn-sm" href=${href.settings('github')}>Link GitHub</a></div>`}

		<div class="stats">
			<button class=${cx('stat', tab === 'all' && 'on')} onClick=${() => setTab('all')}>
				<span class="stat-v">${counts.all}</span><span class="stat-l">open pull requests</span>
			</button>
			<button class=${cx('stat', tab === 'ready' && 'on')} onClick=${() => setTab(tab === 'ready' ? 'all' : 'ready')}>
				<span class="stat-v">${counts.ready}</span><span class="stat-l">ready for review</span>
			</button>
			<button class=${cx('stat', counts.review > 0 && 'warn', tab === 'review' && 'on')} onClick=${() => setTab(tab === 'review' ? 'all' : 'review')}>
				<span class="stat-v">${counts.review}</span><span class="stat-l">review requested</span>
			</button>
			<button class=${cx('stat', counts.active > 0 && 'accent', tab === 'active' && 'on')} onClick=${() => setTab(tab === 'active' ? 'all' : 'active')}>
				<span class="stat-v">${counts.active}</span><span class="stat-l">with worktree or session</span>
			</button>
		</div>

		${usableMachines.length > 0 && html`<div class="pr-defaults card">
			<div class="pr-def-item">
				<span class="eyebrow">Default machine</span>
				<select class="input sm" value=${prefMachine} onChange=${(e) => updatePrefs({ machineId: e.currentTarget.value })}>
					${usableMachines.map((m) => html`<option key=${m.id} value=${m.id}>${m.label}</option>`)}
				</select>
			</div>
			<div class="pr-def-item">
				<span class="eyebrow">Prompt template</span>
				<select class="input sm" value=${activeTemplate ? activeTemplate.id : ''} onChange=${(e) => updatePrefs({ templateId: e.currentTarget.value })}>
					${templates.map((t) => html`<option key=${t.id} value=${t.id}>${t.name}</option>`)}
				</select>
			</div>
			${hInstances.length > 0 && html`<div class="pr-def-item">
				<span class="eyebrow">Harness</span>
				<select class="input sm" value=${activeHarness} onChange=${(e) => updatePrefs({ harnessPick: e.currentTarget.value })}>
					<option value="dsh">DSH</option>
					${hInstances.map((i) => html`<option key=${i.id} value=${i.id}>${i.label}</option>`)}
				</select>
			</div>`}
			${activeHarness === 'dsh' && html`<div class="pr-def-item">
				<span class="eyebrow">Access</span>
				<${AccessSelect} value=${prefs.access} onChange=${(v) => updatePrefs({ access: v })} options=${accessOpts} />
			</div>`}
			<div class="pr-def-item">
				<span class="eyebrow">After spawn</span>
				<div class="seg sm">
					<button type="button" class=${cx('seg-btn', prefs.openAfter && 'on')} onClick=${() => updatePrefs({ openAfter: true })} title="Jump directly into the new review session">Open</button>
					<button type="button" class=${cx('seg-btn', !prefs.openAfter && 'on')} onClick=${() => updatePrefs({ openAfter: false })} title="Stay on the PR list so you can spawn several reviews in a row">Stay here</button>
				</div>
			</div>
		</div>`}

		<div class="pr-toolbar">
			<div class="pr-filter-chips">
				<button type="button" class=${cx('chip-btn', repoFilter === 'all' && 'on')} onClick=${() => setRepoFilter('all')}>All repos <span class="muted">${counts.all}</span></button>
				${repoChips.map((r) => html`<button type="button" key=${r.key} class=${cx('chip-btn', repoFilter === r.key && 'on')} onClick=${() => setRepoFilter(repoFilter === r.key ? 'all' : r.key)}>
					<${Icon} name="git" size=${12} />${r.title} <span class="muted">${r.count}</span>
				</button>`)}
				${counts.mine > 0 && html`<button type="button" class=${cx('chip-btn', tab === 'mine' && 'on')} onClick=${() => setTab(tab === 'mine' ? 'all' : 'mine')}><${Icon} name="user" size=${12} />Mine <span class="muted">${counts.mine}</span></button>`}
				${counts.draft > 0 && html`<button type="button" class=${cx('chip-btn', tab === 'draft' && 'on')} onClick=${() => setTab(tab === 'draft' ? 'all' : 'draft')}>Drafts <span class="muted">${counts.draft}</span></button>`}
			</div>
			<div class="pr-search-row">
				<input class="input sm grow" type="search" placeholder="Filter by #number, title, branch, author, label, or ClickUp task…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />
				<select class="input sm" value=${sort} onChange=${(e) => setSort(e.currentTarget.value)} aria-label="Sort pull requests">
					<option value="updated">Recently updated</option>
					<option value="newest">Newest</option>
					<option value="repo">Repository</option>
				</select>
			</div>
		</div>

		${!allPrs.length
			? html`<${Empty} icon="fork" title="No open pull requests">Open PRs from any repository checked out on your fleet machines appear here automatically.</${Empty}>`
			: !shown.length
			? html`<${Empty} icon="search" title="No pull requests match">Try clearing a filter or searching for another term.</${Empty}>`
			: html`<div class="pr-list">
				${shown.map((item) => html`<${PrCard}
					key=${item.key}
					item=${item}
					machines=${machines}
					prefMachine=${prefMachine}
					activeTemplate=${activeTemplate}
					templates=${templates}
					activeHarness=${activeHarness}
					activeHInst=${activeHInst}
					harnessState=${harnessState}
					access=${prefs.access}
					openAfter=${prefs.openAfter}
					expanded=${expandedKey === item.key}
					onToggle=${() => setExpandedKey(expandedKey === item.key ? null : item.key)}
				/>`)}
			</div>`}
	</div>`
}

function PrCard({
	item,
	machines,
	prefMachine,
	activeTemplate,
	templates,
	activeHarness,
	activeHInst,
	harnessState,
	access,
	openAfter,
	expanded,
	onToggle,
}) {
	const { pr, repo, checks, clickupTasks, worktrees, sessions, reviewRequestedFromMe } = item
	const [spawning, setSpawning] = useState(false)

	const defaultCo = useMemo(() => pickCheckoutForRepo(repo, machines, prefMachine), [repo, machines, prefMachine])
	const defaultMachine = defaultCo && machines[defaultCo.machineId]

	const quickReview = async (e) => {
		if (e) e.stopPropagation()
		if (!defaultCo || spawning) return
		const openNow = e && (e.shiftKey || e.metaKey || e.ctrlKey) ? false : openAfter
		setSpawning(true)
		try {
			const prompt = buildPrReviewPrompt(item, { templateText: activeTemplate ? activeTemplate.text : '', clickupTasks })
			const harnessOnTarget = defaultCo.machineId === prefMachine ? activeHarness : 'dsh'
			await spawnPrSession({
				item,
				machineId: defaultCo.machineId,
				repoPath: defaultCo.path,
				mode: 'new-worktree',
				branch: 'pr-' + pr.number,
				base: pr.baseRef,
				harnessPick: harnessOnTarget,
				hInst: harnessOnTarget === activeHarness ? activeHInst : null,
				access,
				prompt,
				openAfter: openNow,
				allowSuffix: true,
			})
		} catch {} finally { setSpawning(false) }
	}

	const openModalForPr = (e) => {
		if (e) e.stopPropagation()
		if (!defaultCo) return
		const prompt = buildPrReviewPrompt(item, { templateText: activeTemplate ? activeTemplate.text : '', clickupTasks })
		openNewSession({
			machineId: defaultCo.machineId,
			cwd: defaultCo.path,
			worktree: { pr: pr.number, branch: 'pr-' + pr.number, base: pr.baseRef },
			prompt,
		})
	}

	const reviewLabel = activeTemplate && !/deep pr review/i.test(activeTemplate.name) ? activeTemplate.name : 'Deep Review'

	return html`<article class=${cx('card flush pr-card', expanded && 'expanded', reviewRequestedFromMe && 'review-req')}>
		<div class="pr-card-main" onClick=${onToggle}>
			<div class="pr-card-top">
				<${Pill} status=${pr.draft ? 'draft' : 'open'}>${pr.draft ? 'draft' : 'open'}</${Pill}>
				<a class="mono muted pr-num" href=${pr.htmlUrl} ...${ext} onClick=${(e) => e.stopPropagation()}>#${pr.number}</a>
				<a class="pr-repo-chip" href=${href.repo(item.repoKey)} onClick=${(e) => e.stopPropagation()}>${item.repoTitle}</a>
				<span class="pr-card-title">${pr.title}</span>
				<div class="pr-card-actions" onClick=${(e) => e.stopPropagation()}>
					${defaultCo
						? html`<${Button}
							size="sm"
							kind="primary"
							icon="sparkle"
							loading=${spawning}
							title=${'Checkout PR #' + pr.number + ' in a fresh worktree on ' + ((defaultMachine && defaultMachine.label) || defaultCo.machineId) + ' and run ' + reviewLabel + ' (Shift-click to spawn in background)'}
							onClick=${quickReview}
						>${reviewLabel}</${Button}>`
						: html`<span class="muted sm" title="No online writable machine has a checkout of this repo">Offline</span>`}
					<button type="button" class=${cx('btn btn-ghost btn-sm', expanded && 'on')} title="Read description, add extra review instructions, or customize worktree" onClick=${onToggle}>
						<${Icon} name=${expanded ? 'chevD' : 'sliders'} size=${13} />
						<span class="hide-sm">Customize</span>
					</button>
					${defaultCo && html`<button type="button" class="btn btn-ghost btn-sm btn-icon" title=${'Open full New Session dialog for PR #' + pr.number} onClick=${openModalForPr}><${Icon} name="gitBranch" size=${13} /></button>`}
					<a class="btn btn-ghost btn-sm btn-icon" href=${pr.htmlUrl} ...${ext} title="Open on GitHub"><${Icon} name="external" size=${13} /></a>
				</div>
			</div>

			<div class="pr-card-meta">
				<span class="tag mono pr-branch" title="Branch">${pr.headRef} → ${pr.baseRef}</span>
				<span class="muted sm nowrap">${pr.author ? '@' + pr.author : ''} · updated ${timeAgo(pr.updatedAt)}</span>
				${reviewRequestedFromMe && html`<${Tag} tone="warn" icon="eye">review requested</${Tag}>`}
				<${ChecksBadge} checks=${checks} />
				${(pr.labels || []).slice(0, 4).map((lb) => html`<${LabelPill} key=${lb.name} label=${lb} />`)}
				${clickupTasks.map((t) => html`<${ClickupMiniChip} key=${t.ref} task=${t} />`)}
				${defaultMachine && html`<span class="pr-target-hint muted sm hide-sm" title=${'Default spawn target: ' + defaultMachine.label + ':' + defaultCo.path}><${MachineDot} machine=${defaultMachine} size=${6} />${defaultMachine.label}</span>`}
			</div>

			${(worktrees.length > 0 || sessions.length > 0) && html`<div class="pr-card-linked" onClick=${(e) => e.stopPropagation()}>
				${worktrees.map((w) => {
					const wm = machines[w.machineId]
					return html`<span key=${w.machineId + w.path} class="chip sm" title=${((wm && wm.label) || w.machineId) + ':' + w.path}>
						<${Icon} name="gitBranch" size=${11} />
						<span>${(wm && wm.label) || w.machineId}: <span class="mono">${w.branch || shortPath(w.path)}</span></span>
					</span>`
				})}
				${sessions.slice(0, 4).map((s) => html`<a key=${s.machineId + '|' + s.sessionId} class=${cx('chip sm clickable', s.running ? 'tone-accent' : 'tone-ok')} href=${href.session(s.machineId, s.sessionId)} title=${'Open session: ' + sessionTitle(s)}>
					${s.running ? html`<${Spinner} size=${10} />` : html`<${Icon} name="message" size=${11} />`}
					<span class="ellipsis" style=${{ maxWidth: '220px' }}>${sessionTitle(s)}</span>
				</a>`)}
			</div>`}
		</div>

		${expanded && html`<${PrCustomizeDrawer}
			item=${item}
			machines=${machines}
			defaultCo=${defaultCo}
			activeTemplate=${activeTemplate}
			templates=${templates}
			defaultHarness=${activeHarness}
			harnessState=${harnessState}
			defaultAccess=${access}
			openAfter=${openAfter}
			onClose=${onToggle}
		/>`}
	</article>`
}

function PrCustomizeDrawer({
	item,
	machines,
	defaultCo,
	activeTemplate,
	templates,
	defaultHarness,
	harnessState,
	defaultAccess,
	openAfter,
	onClose,
}) {
	const { pr, repo, worktrees, clickupTasks } = item
	const liveCheckouts = useMemo(
		() => repo.checkouts.filter((c) => machines[c.machineId] && machines[c.machineId].online && !machines[c.machineId].readOnly),
		[repo, machines]
	)
	const repoTargets = useMemo(() => {
		const byM = new Map()
		for (const c of liveCheckouts) {
			if (!byM.has(c.machineId) || !c.worktreeOf) byM.set(c.machineId, c)
		}
		return [...byM.values()]
	}, [liveCheckouts])

	const [targetMid, setTargetMid] = useState((defaultCo && defaultCo.machineId) || (repoTargets[0] && repoTargets[0].machineId) || '')
	const primaryCo = repoTargets.find((c) => c.machineId === targetMid) || repoTargets[0] || null
	const existingOnTarget = useMemo(
		() => worktrees.filter((w) => w.machineId === targetMid && machines[w.machineId] && machines[w.machineId].online),
		[worktrees, targetMid, machines]
	)

	const [mode, setMode] = useState('new-worktree')
	const [existingPath, setExistingPath] = useState((existingOnTarget[0] && existingOnTarget[0].path) || '')
	const [branch, setBranch] = useState('pr-' + pr.number)
	const [tplId, setTplId] = useState((activeTemplate && activeTemplate.id) || '')
	const [extraNotes, setExtraNotes] = useState('')
	const [harnessPick, setHarnessPick] = useState(defaultHarness || 'dsh')
	const [access, setAccess] = useState(defaultAccess || '')
	const [busy, setBusy] = useState(false)

	useEffect(() => {
		if (existingOnTarget.length && !existingOnTarget.some((w) => w.path === existingPath)) setExistingPath(existingOnTarget[0].path)
		if (!existingOnTarget.length && mode === 'existing-worktree') setMode('new-worktree')
	}, [targetMid, existingOnTarget.length])

	const hInstances = useMemo(
		() => (targetMid ? H.instancesOn(harnessState, targetMid).filter((x) => x.enabled !== false && x.installed) : []),
		[harnessState, targetMid]
	)
	const hInst = hInstances.find((i) => i.id === harnessPick) || null
	const effectiveHarness = harnessPick === 'dsh' || hInst ? harnessPick : 'dsh'
	const tpl = templates.find((t) => t.id === tplId) || activeTemplate || DEFAULT_TEMPLATES[0]
	const sessions = useStore((s) => s.sessions)
	const accessOpts = useMemo(
		() => accessOptions(null, Object.values(sessions).filter((x) => x.machineId === targetMid && x.permissions && x.permissions.options).slice(0, 1)),
		[sessions, targetMid]
	)

	const submit = async (openNow = openAfter) => {
		if (!primaryCo || busy) return
		setBusy(true)
		try {
			const prompt = buildPrReviewPrompt(item, { templateText: tpl ? tpl.text : '', extraNotes, clickupTasks })
			await spawnPrSession({
				item,
				machineId: primaryCo.machineId,
				repoPath: primaryCo.path,
				existingPath: mode === 'existing-worktree' ? existingPath : primaryCo.path,
				mode,
				branch: branch.trim() || ('pr-' + pr.number),
				base: pr.baseRef,
				harnessPick: effectiveHarness,
				hInst,
				access,
				prompt,
				openAfter: openNow,
				allowSuffix: branch.trim() === 'pr-' + pr.number,
			})
			if (!openNow) onClose()
		} catch {} finally { setBusy(false) }
	}

	const previewDir = primaryCo && mode === 'new-worktree' ? worktreePathFor(primaryCo.path, branch.trim() || ('pr-' + pr.number)) : (mode === 'existing-worktree' ? existingPath : (primaryCo && primaryCo.path))

	return html`<div class="pr-drawer">
		${pr.body && pr.body.trim() && html`<div class="pr-desc-box">
			<div class="eyebrow">Pull request description</div>
			<div class="pr-desc-md"><${Markdown} text=${pr.body} /></div>
		</div>`}
		<div class="pr-spawn-form">
			<div class="pr-form-grid">
				<div>
					<div class="eyebrow">Machine</div>
					<div class="seg sm wrap">
						${repoTargets.map((c) => {
							const m = machines[c.machineId]
							return html`<button type="button" key=${c.machineId} class=${cx('seg-btn', c.machineId === targetMid && 'on')} onClick=${() => setTargetMid(c.machineId)}><${MachineDot} machine=${m} />${(m && m.label) || c.machineId}</button>`
						})}
					</div>
				</div>
				<div>
					<div class="eyebrow">Checkout mode</div>
					<div class="seg sm wrap">
						<button type="button" class=${cx('seg-btn', mode === 'new-worktree' && 'on')} onClick=${() => setMode('new-worktree')}><${Icon} name="gitBranch" size=${11} />New worktree</button>
						${existingOnTarget.length > 0 && html`<button type="button" class=${cx('seg-btn', mode === 'existing-worktree' && 'on')} onClick=${() => setMode('existing-worktree')}>Reuse worktree (${existingOnTarget.length})</button>`}
						<button type="button" class=${cx('seg-btn', mode === 'checkout' && 'on')} onClick=${() => setMode('checkout')}>Main checkout</button>
					</div>
				</div>
			</div>

			<div class="pr-form-grid">
				${mode === 'new-worktree' && html`<div>
					<div class="eyebrow">Local worktree branch</div>
					<input class="input sm mono" value=${branch} onInput=${(e) => setBranch(e.currentTarget.value)} placeholder=${'pr-' + pr.number} />
				</div>`}
				${mode === 'existing-worktree' && html`<div>
					<div class="eyebrow">Existing worktree</div>
					<select class="input sm mono" value=${existingPath} onChange=${(e) => setExistingPath(e.currentTarget.value)}>
						${existingOnTarget.map((w) => html`<option key=${w.path} value=${w.path}>${w.branch || shortPath(w.path)} — ${w.path}</option>`)}
					</select>
				</div>`}
				${hInstances.length > 0 && html`<div>
					<div class="eyebrow">Harness</div>
					<div class="seg sm wrap">
						<button type="button" class=${cx('seg-btn', effectiveHarness === 'dsh' && 'on')} onClick=${() => setHarnessPick('dsh')}><${ProviderIcon} driver="dsh" size=${12} />DSH</button>
						${hInstances.map((i) => html`<button type="button" key=${i.id} class=${cx('seg-btn', effectiveHarness === i.id && 'on')} onClick=${() => setHarnessPick(i.id)}><${ProviderIcon} driver=${i.driver} size=${12} />${i.label}</button>`)}
					</div>
				</div>`}
				${effectiveHarness === 'dsh' && html`<div>
					<div class="eyebrow">Access</div>
					<${AccessSelect} value=${access} onChange=${setAccess} options=${accessOpts} />
				</div>`}
			</div>

			<div>
				<div class="eyebrow">Review template</div>
				<div class="quick">
					${templates.map((t) => html`<button type="button" key=${t.id} class=${cx('qchip', tpl && tpl.id === t.id && 'on')} title=${t.text} onClick=${() => setTplId(t.id)}><${Icon} name="template" size=${11} />${t.name}</button>`)}
				</div>
			</div>

			<div>
				<div class="eyebrow">Extra review focus / notes (optional)</div>
				<textarea
					class="input"
					rows="2"
					placeholder="e.g. Pay special attention to DB migrations, auth checks, or edge cases… (Cmd/Ctrl+Enter to spawn)"
					value=${extraNotes}
					onInput=${(e) => setExtraNotes(e.currentTarget.value)}
					onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() } }}
				></textarea>
			</div>

			<div class="row wrap">
				<span class="muted sm mono ellipsis">${previewDir || ''}</span>
				<span class="grow"></span>
				<${Button} size="sm" kind="ghost" onClick=${() => openNewSession({
					machineId: primaryCo && primaryCo.machineId,
					cwd: primaryCo && primaryCo.path,
					worktree: mode === 'new-worktree' ? { pr: pr.number, branch: branch.trim() || ('pr-' + pr.number), base: pr.baseRef } : undefined,
					prompt: buildPrReviewPrompt(item, { templateText: tpl ? tpl.text : '', extraNotes, clickupTasks }),
				})}>Full dialog…</${Button}>
				<${Button} size="sm" kind="default" icon="sparkle" loading=${busy} disabled=${!primaryCo} onClick=${() => submit(false)} title="Spawn in background and stay on this list">Spawn in background</${Button}>
				<${Button} size="sm" kind="primary" icon="sparkle" loading=${busy} disabled=${!primaryCo} onClick=${() => submit(true)}>Spawn & open</${Button}>
			</div>
		</div>
	</div>`
}
