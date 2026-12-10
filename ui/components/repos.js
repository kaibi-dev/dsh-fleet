// Repositories: every git checkout on every machine, linked to GitHub through the
// hub's linked accounts. Shows what changed upstream (new commits on GitHub the
// machine has not fetched, open PRs, CI status) beside local state (branch,
// ahead/behind, uncommitted changes), and offers a one-click fetch per checkout.
import { html, useEffect, useMemo, useState } from '../lib/html.js'
import { useStore, openModal, confirmAsk, toast } from '../lib/store.js'
import { href } from '../lib/router.js'
import { buildRepos, refreshRepos, gitFetch, repoKey, checkoutFor, removeWorktree, staleWorktreesOf } from '../lib/repos.js'
import { DEFAULT_TEMPLATES } from '../lib/prefs.js'
import { pullTasks, branchTasks, tasksFor, branchRefs, pullRefs, statusTone, taskSummary } from '../lib/clickup.js'
import { Icon, AsyncButton, Button, Tag, Pill, Chip, Section, Empty, Loading, MachineDot, useNow } from './ui.js'

/** New session in this checkout (optionally a worktree preset) without importing the dialog. */
const newSession = (props) => openModal('new-session', props)
import { cx, timeAgo, truncate, shortPath } from '../lib/util.js'

const shortSha = (s) => String(s || '').slice(0, 7)
const ext = { target: '_blank', rel: 'noopener noreferrer' }

function useRepos() {
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	return useMemo(() => buildRepos({ repos, github }), [repos, github])
}

/** What needs attention for one checkout, most urgent first. */
function checkoutTags(st, compact) {
	const out = []
	if (st.conflicts) out.push(html`<${Tag} tone="err" icon="alert" title="Merge conflicts">${st.conflicts} conflict${st.conflicts > 1 ? 's' : ''}</${Tag}>`)
	if (st.incoming) out.push(html`<${Tag} tone="info" title="Commits on GitHub this machine has not fetched yet">↓${st.incoming}${st.incomingMore ? '+' : ''} new on GitHub</${Tag}>`)
	if (st.behind) out.push(html`<${Tag} tone="warn" title="Behind its upstream: fetched but not merged">↓${st.behind} behind</${Tag}>`)
	if (st.ahead) out.push(html`<${Tag} tone="accent" title="Local commits not pushed">↑${st.ahead} unpushed</${Tag}>`)
	if (st.dirty) out.push(html`<${Tag} tone="muted" title="Uncommitted changes (staged, unstaged, untracked)">${st.dirty} changed</${Tag}>`)
	if (st.noUpstream && !compact) out.push(html`<${Tag} tone="muted" title="This branch has no upstream">no upstream</${Tag}>`)
	return out
}

function ChecksPill({ checks }) {
	if (!checks || checks.state === 'none') return null
	const tone = checks.state === 'success' ? 'ok' : checks.state === 'failure' ? 'err' : 'warn'
	const label = checks.state === 'success' ? 'checks passed' : checks.state === 'failure' ? checks.failed + ' failing' : checks.pending + ' running'
	const title = checks.passed + '/' + checks.total + ' passed' + (checks.failing && checks.failing.length ? ' · failing: ' + checks.failing.join(', ') : '')
	const pill = html`<${Pill} status=${checks.state === 'pending' ? 'running' : checks.state} tone=${tone} title=${title}>${label}</${Pill}>`
	return checks.url ? html`<a class="plain" href=${checks.url} ...${ext}>${pill}</a>` : pill
}

/** A linked ClickUp task beside its pull request or branch. */
function ClickupChip({ task, size = 'sm' }) {
	if (!task) return null
	const tone = statusTone(task)
	const bits = [task.ref, taskSummary(task), task.list && task.list.name].filter(Boolean)
	const ext = { target: '_blank', rel: 'noopener noreferrer' }
	return html`<a class=${cx('chip', size === 'sm' && 'sm', 'cu-chip', 'tone-' + tone)} href=${task.url || undefined} title=${bits.join(' · ')} onClick=${(e) => e.stopPropagation()} ...${task.url ? ext : {}}>
		<span class="cu-dot" style=${{ background: (task.status && task.status.color) || undefined }}></span>
		<span class="cu-ref">${task.ref}</span>
		${task.status && task.status.name && html`<span class="cu-status">${task.status.name}</span>`}
	</a>`
}

function linkedTasks(clickup, pulls, prefixes) {
	const seen = new Map()
	for (const p of pulls || []) for (const t of pullTasks(clickup, p, prefixes)) seen.set(t.ref.toLowerCase(), t)
	return [...seen.values()]
}

export function ReposPage() {
	const repos = useRepos()
	const machines = useStore((s) => s.machines)
	const github = useStore((s) => s.github)
	const loaded = useStore((s) => s.loaded)
	const scanned = useStore((s) => s.reposScannedAt)
	const [filter, setFilter] = useState('all')
	const [q, setQ] = useState('')
	useNow(30000)
	const clickup = useStore((s) => s.clickup)
	const accounts = github.accounts || []
	const prefixes = (clickup && clickup.taskPrefixes) || []
	const linked = new Set()
	for (const r of repos) for (const t of linkedTasks(clickup, r.gh && r.gh.pulls, prefixes)) linked.add(t.ref.toLowerCase())
	const needAccount = repos.filter((r) => r.gh && r.gh.needsAccount)
	const anyScan = Object.keys(scanned || {}).length > 0
	const oldAgents = Object.values(machines).filter((m) => m.online && !(m.capabilities && Array.isArray(m.capabilities.calls) && m.capabilities.calls.includes('git/status')))
	const dirtyOf = (r) => r.checkouts.some((c) => c.st.dirty || c.st.ahead)
	const shown = repos.filter((r) => {
		if (filter === 'attention' && !(r.attention > 0)) return false
		if (filter === 'dirty' && !dirtyOf(r)) return false
		if (q && !(r.title + ' ' + r.checkouts.map((c) => c.path + ' ' + (c.branch || '')).join(' ')).toLowerCase().includes(q.toLowerCase())) return false
		return true
	})
	const counts = {
		total: repos.length,
		attention: repos.filter((r) => r.attention > 0).length,
		prs: repos.reduce((n, r) => n + ((r.gh && r.gh.pulls && r.gh.pulls.length) || 0), 0),
		dirty: repos.filter(dirtyOf).length,
	}

	if (!loaded) return html`<div class="page"><${Loading} label="Connecting to hub…" /></div>`
	return html`<div class="page">
		<div class="page-h">
			<h1>Repositories</h1>
			<span class="page-sub">${github.checkedAt ? 'GitHub checked ' + timeAgo(github.checkedAt) : 'GitHub not checked yet'}${clickup.configured && linked.size ? ' · ' + linked.size + ' ClickUp task' + (linked.size === 1 ? '' : 's') + ' linked' : ''}</span>
			<span class="grow"></span>
			<a class="btn btn-ghost btn-sm" href=${href.settings('github')}><${Icon} name="key" size=${14} /><span>GitHub accounts${accounts.length ? ' · ' + accounts.length : ''}</span></a>
			<${AsyncButton} size="sm" icon="refresh" onClick=${() => refreshRepos()}>Rescan</${AsyncButton}>
		</div>
		${!accounts.length && html`<div class="notice info"><${Icon} name="key" size=${14} />
			<span>Link a GitHub account to see private repositories, pull requests and CI status. You can link several (work and personal, say); each repository uses the first account that can see it.</span>
			<span class="grow"></span><a class="btn btn-primary btn-sm" href=${href.settings('github')}>Link GitHub</a></div>`}
		${accounts.length > 0 && needAccount.length > 0 && html`<div class="notice warn"><${Icon} name="lock" size=${14} />
			<span>${needAccount.length} repositor${needAccount.length > 1 ? 'ies are' : 'y is'} not visible to any linked account: ${needAccount.slice(0, 4).map((r) => r.title).join(', ')}${needAccount.length > 4 ? '…' : ''}.</span>
			<span class="grow"></span><a class="btn btn-default btn-sm" href=${href.settings('github')}>Add account</a></div>`}
		${oldAgents.length > 0 && html`<div class="notice"><${Icon} name="alert" size=${14} /><span>${oldAgents.map((m) => m.label).join(', ')}: fleet agent without git support. Repositories there appear after the agent updates.</span></div>`}

		<div class="stats">
			<button class=${cx('stat', filter === 'all' && 'on')} onClick=${() => setFilter('all')}><span class="stat-v">${counts.total}</span><span class="stat-l">repositories</span></button>
			<button class=${cx('stat', counts.attention > 0 && 'warn', filter === 'attention' && 'on')} onClick=${() => setFilter(filter === 'attention' ? 'all' : 'attention')}><span class="stat-v">${counts.attention}</span><span class="stat-l">with updates</span></button>
			<button class=${cx('stat', filter === 'dirty' && 'on')} onClick=${() => setFilter(filter === 'dirty' ? 'all' : 'dirty')}><span class="stat-v">${counts.dirty}</span><span class="stat-l">uncommitted or unpushed</span></button>
			<a class="stat accent" href=${href.prs()} title="Open Pull Requests view"><span class="stat-v">${counts.prs}</span><span class="stat-l">open pull requests</span></a>
		</div>

		<div class="row"><input class="input sm" type="search" placeholder="Filter by repository, path or branch…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} /></div>
		${!repos.length ? html`<${Empty} icon="git" title=${anyScan ? 'No git repositories found' : 'Scanning machines…'}>
			Workspaces and recent session folders on every machine are checked for git repositories. Open a session in a repository and it appears here.</${Empty}>`
		: !shown.length ? html`<${Empty} icon="search" title="Nothing matches">Try another filter.</${Empty}>`
		: html`<div class="repo-list">${shown.map((r) => html`<${RepoCard} key=${r.key} r=${r} machines=${machines} />`)}</div>`}
	</div>`
}

function RepoCard({ r, machines }) {
	const gh = r.gh
	const [open, setOpen] = useState(false)
	const clickup = useStore((s) => s.clickup)
	const prefixes = (clickup && clickup.taskPrefixes) || []
	const def = gh && gh.defaultBranch && gh.branches && gh.branches[gh.defaultBranch]
	const latest = def && def.commits && def.commits[0]
	const pulls = (gh && gh.pulls) || []
	const cuTasks = linkedTasks(clickup, pulls, prefixes)
	const isLive = (c) => machines[c.machineId] && machines[c.machineId].online && !machines[c.machineId].readOnly
	const wt = r.checkouts.find((c) => isLive(c) && !c.worktreeOf) || r.checkouts.find(isLive)
	const startWorktree = wt ? (p) => newSession({ machineId: wt.machineId, cwd: wt.path, worktree: { pr: p.number, branch: 'pr-' + p.number, base: p.baseRef } }) : null
	const reviewPrompt = useStore((s) => ((s.prefs && s.prefs.templates && s.prefs.templates.find((t) => /pr review/i.test(t.name))) || DEFAULT_TEMPLATES[0]).text)
	const startReview = wt ? (p) => newSession({ machineId: wt.machineId, cwd: wt.path, worktree: { pr: p.number, branch: 'pr-' + p.number, base: p.baseRef }, prompt: 'PR #' + p.number + ' (' + p.title + ')\n\n' + reviewPrompt }) : null
	const staleWts = useMemo(() => staleWorktreesOf(r.checkouts, gh).filter(isLive), [r.checkouts, gh, machines])
	const cleanStale = async () => {
		const clean = staleWts.filter((c) => !c.st || !c.st.dirty)
		const dirty = staleWts.filter((c) => c.st && c.st.dirty)
		const msg = 'Remove ' + clean.length + ' clean merged/closed PR worktree' + (clean.length === 1 ? '' : 's') + (dirty.length ? ' (' + dirty.length + ' dirty skipped — remove individually to force)' : '') + '?'
		if (!clean.length) { toast('All stale PR worktrees have uncommitted changes — remove them individually to force.', 'info'); return }
		if (!(await confirmAsk(msg, { confirm: 'Remove ' + clean.length, danger: true }))) return
		let ok = 0
		for (const c of clean) { try { await removeWorktree(c.machineId, c.path, { deleteBranch: true }); ok++ } catch {} }
		toast('Removed ' + ok + ' stale worktree' + (ok === 1 ? '' : 's'), 'ok')
	}
	return html`<section class=${cx('card flush repo', r.attention > 0 && 'attention')}>
		<div class="card-h">
			<span class="repo-icon"><${Icon} name=${r.github ? 'git' : 'folder'} size=${15} /></span>
			${r.github ? html`<a class="repo-title" href=${href.repo(repoKey(r.github))}>${r.title}</a>` : html`<span class="repo-title">${r.title}</span>`}
			${gh && gh.private && html`<${Tag} icon="lock">private</${Tag}>`}
			${gh && gh.archived && html`<${Tag} tone="warn">archived</${Tag}>`}
			${!r.github && html`<${Tag}>local only</${Tag}>`}
			${gh && gh.account && html`<span class="muted sm" title="Linked GitHub account used for this repository">via ${gh.account}</span>`}
			${gh && gh.error && html`<span class="err-text sm" title=${gh.error}>${truncate(gh.error, 70)}</span>`}
			<span class="grow"></span>
			<${ChecksPill} checks=${def && def.checks} />
			${pulls.length > 0 && html`<${Chip} size="sm" icon="fork" href=${gh.htmlUrl ? gh.htmlUrl + '/pulls' : undefined} title="Open pull requests">${pulls.length} PR${pulls.length > 1 ? 's' : ''}</${Chip}>`}
			${cuTasks.length > 0 && html`<span class="chip sm cu-chip" title=${cuTasks.map((t) => t.ref + ' · ' + taskSummary(t)).join('\n')}><${Icon} name="checkAll" size=${11} />${cuTasks.length} ClickUp</span>`}
			${gh && gh.htmlUrl && html`<a class="btn btn-ghost btn-sm btn-icon" href=${gh.htmlUrl} ...${ext} title="Open on GitHub"><${Icon} name="external" size=${14} /></a>`}
		</div>
		${latest && html`<div class="repo-latest">
			<span class="eyebrow">${gh.defaultBranch}</span>
			<a class="mono sha" href=${latest.htmlUrl} ...${ext}>${shortSha(latest.sha)}</a>
			<span class="ellipsis">${latest.message}</span>
			<span class="muted sm nowrap">${latest.author || ''} · ${timeAgo(latest.date)}</span>
		</div>`}
		${staleWts.length > 0 && html`<div class="wt-gc-bar"><${Icon} name="trash" size=${13} /><span><strong>${staleWts.length}</strong> stale PR worktree${staleWts.length === 1 ? '' : 's'} (PR closed/merged)</span><span class="grow"></span><${AsyncButton} size="sm" kind="danger-ghost" icon="trash" onClick=${cleanStale}>Clean clean stale</${AsyncButton}></div>`}
		<div class="checkouts">${r.checkouts.map((c) => html`<${CheckoutRow} key=${c.machineId + c.path} c=${c} m=${machines[c.machineId]} gh=${gh} stale=${staleWts.some((x) => x.machineId === c.machineId && x.path === c.path)} />`)}</div>
		${pulls.length > 0 && html`<button class="repo-more" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<${Icon} name=${open ? 'chevD' : 'chevR'} size=${13} />${open ? 'Hide' : 'Show'} ${pulls.length} open pull request${pulls.length > 1 ? 's' : ''}</button>`}
		${open && html`<div class="pulls">${pulls.slice(0, 12).map((p) => html`<${PullRow} key=${p.number} p=${p} onWorktree=${startWorktree} onReview=${startReview} />`)}</div>`}
	</section>`
}

function CheckoutRow({ c, m, gh, stale }) {
	const doRemoveWt = async () => {
		const dirty = !!(c.st && c.st.dirty)
		const ok = await confirmAsk('Remove worktree ' + c.path + (dirty ? ' (HAS ' + c.st.dirty + ' UNCOMMITTED CHANGES — will force remove!)' : '') + ' and delete its local branch if merged?', { confirm: dirty ? 'Force remove' : 'Remove worktree', danger: true })
		if (!ok) return
		await removeWorktree(c.machineId, c.path, { force: dirty, deleteBranch: true })
		toast('Removed worktree ' + shortPath(c.path), 'ok')
	}
	const st = c.st
	const clickup = useStore((s) => s.clickup)
	const prefixes = (clickup && clickup.taskPrefixes) || []
	const cuSeen = new Map()
	for (const t of [...branchTasks(clickup, c.branch, prefixes), ...(st.pull ? pullTasks(clickup, st.pull, prefixes) : [])]) cuSeen.set(t.ref.toLowerCase(), t)
	const cuTasks = [...cuSeen.values()]
	const online = m && m.online
	const branch = c.detached ? 'detached @ ' + shortSha(c.oid) : c.branch || '—'
	const clean = !st.conflicts && !st.incoming && !st.behind && !st.ahead && !st.dirty && !st.noUpstream
	return html`<div class="checkout">
		<span class="co-machine"><${MachineDot} machine=${m || { id: c.machineId }} /><span class="ellipsis">${(m && m.label) || c.machineId}</span></span>
		<span class="co-main">
			<span class="co-line">
				<${Tag} tone=${c.branch && gh && c.branch === gh.defaultBranch ? 'muted' : 'accent'} icon="git" class="flush">${branch}</${Tag}>
				<span class="co-path mono" title=${c.path}>${shortPath(c.path, m && m.info && m.info.home)}</span>
				${c.worktreeOf && html`<${Tag} title=${'Worktree of ' + c.worktreeOf}>worktree</${Tag}>`}
				${stale && html`<${Tag} tone="warn" title="This PR is no longer open">PR closed</${Tag}>`}
			</span>
			<span class="co-line">
				${checkoutTags(st)}
				${clean && html`<span class="ok-text sm"><${Icon} name="check" size=${12} /> up to date</span>`}
				${st.pull && html`<a class="chip sm" href=${st.pull.htmlUrl} ...${ext} title=${st.pull.title}><${Icon} name="fork" size=${11} />#${st.pull.number}${st.pull.draft ? ' draft' : ''}</a>`}
				${cuTasks.map((t) => html`<${ClickupChip} key=${t.ref} task=${t} />`)}
				${st.checks && c.upstreamBranch !== (gh && gh.defaultBranch) && html`<${ChecksPill} checks=${st.checks} />`}
			</span>
			${c.head && html`<span class="co-head"><span class="mono sha">${shortSha(c.head.sha)}</span><span class="ellipsis">${c.head.subject}</span><span class="muted nowrap">${timeAgo(c.head.date)}</span></span>`}
			${st.incoming > 0 && st.incomingCommits.length > 0 && html`<span class="co-incoming">${st.incomingCommits.slice(0, 3).map((x) => html`<a key=${x.sha} href=${x.htmlUrl} ...${ext}><span class="mono sha">${shortSha(x.sha)}</span><span class="ellipsis">${x.message}</span><span class="muted nowrap">${x.author || ''} · ${timeAgo(x.date)}</span></a>`)}</span>`}
		</span>
		<span class="co-actions">
			<span class="muted sm nowrap" title="Last git fetch on this machine">${c.lastFetchAt ? 'fetched ' + timeAgo(c.lastFetchAt) : 'never fetched'}</span>
			<${AsyncButton} size="sm" kind=${st.incoming ? 'primary' : 'ghost'} icon="refresh" disabled=${!online || (m && m.readOnly)} title=${online ? 'git fetch on ' + ((m && m.label) || 'this machine') + ' (leaves the working tree alone)' : 'Machine offline'} onClick=${() => gitFetch(c.machineId, c.path)}>Fetch</${AsyncButton}>
			${c.worktreeOf && html`<${AsyncButton} size="sm" kind=${stale ? 'danger-ghost' : 'ghost'} icon="trash" disabled=${!online || (m && m.readOnly)} title="Remove this linked worktree" onClick=${doRemoveWt} />`}
		</span>
	</div>`
}

function PullRow({ p, onWorktree, onReview }) {
	const clickup = useStore((s) => s.clickup)
	const prefixes = (clickup && clickup.taskPrefixes) || []
	const tasks = pullTasks(clickup, p, prefixes)
	return html`<div class="pull">
		<${Pill} status=${p.draft ? 'draft' : 'open'}>${p.draft ? 'draft' : 'open'}</${Pill}>
		<a class="mono muted pull-n" href=${p.htmlUrl} ...${ext}>#${p.number}</a>
		<a class="ellipsis pull-title" href=${p.htmlUrl} ...${ext}>${p.title}</a>
		${tasks.map((t) => html`<${ClickupChip} key=${t.ref} task=${t} />`)}
		<span class="muted sm nowrap hide-sm mono">${p.headRef} → ${p.baseRef}</span>
		<span class="muted sm nowrap">${p.author || ''} · ${timeAgo(p.updatedAt)}</span>
		${onReview && html`<button class="btn btn-ghost btn-sm pull-rev" title=${'Checkout PR #' + p.number + ' in a worktree and run Deep PR Review'} onClick=${() => onReview(p)}><${Icon} name="sparkle" size=${12} />Review</button>`}
		${onWorktree && html`<button class="btn btn-ghost btn-sm btn-icon pull-wt" title=${'New session in a worktree for PR #' + p.number} onClick=${() => onWorktree(p)}><${Icon} name="gitBranch" size=${13} /></button>`}
	</div>`
}

/** One repository: every checkout, every watched branch, every open PR. */
export function RepoPage({ repoKey: key }) {
	const repos = useRepos()
	const machines = useStore((s) => s.machines)
	const loaded = useStore((s) => s.loaded)
	useNow(30000)
	const r = repos.find((x) => x.github && repoKey(x.github) === String(key).toLowerCase())
	if (!r) return html`<div class="page">${loaded ? html`<${Empty} icon="git" title="Repository not found"><a href=${href.repos()}>All repositories</a></${Empty}>` : html`<${Loading} />`}</div>`
	const gh = r.gh || {}
	const branches = Object.entries(gh.branches || {})
	const mlabel = (id) => (machines[id] && machines[id].label) || id
	const isLive = (c) => machines[c.machineId] && machines[c.machineId].online && !machines[c.machineId].readOnly
	const wt = r.checkouts.find((c) => isLive(c) && !c.worktreeOf) || r.checkouts.find(isLive)
	const startWorktree = wt ? (p) => newSession({ machineId: wt.machineId, cwd: wt.path, worktree: { pr: p.number, branch: 'pr-' + p.number, base: p.baseRef } }) : null
	const reviewPrompt = useStore((s) => ((s.prefs && s.prefs.templates && s.prefs.templates.find((t) => /pr review/i.test(t.name))) || DEFAULT_TEMPLATES[0]).text)
	const startReview = wt ? (p) => newSession({ machineId: wt.machineId, cwd: wt.path, worktree: { pr: p.number, branch: 'pr-' + p.number, base: p.baseRef }, prompt: 'PR #' + p.number + ' (' + p.title + ')\n\n' + reviewPrompt }) : null
	const staleWts = staleWorktreesOf(r.checkouts, r.gh).filter(isLive)
	return html`<div class="page">
		<div class="page-h">
			<a class="btn btn-ghost btn-sm btn-icon" href=${href.repos()} title="All repositories"><${Icon} name="back" size=${14} /></a>
			<h1>${r.title}</h1>
			${gh.private && html`<${Tag} icon="lock">private</${Tag}>`}
			${gh.account && html`<span class="page-sub">via ${gh.account}${gh.permission ? ' · ' + gh.permission : ''}</span>`}
			<span class="grow"></span>
			${wt && html`<${Button} size="sm" kind="ghost" icon="gitBranch" onClick=${() => newSession({ machineId: wt.machineId, cwd: wt.path, worktree: {} })}>New worktree</${Button}>`}
			${gh.htmlUrl && html`<a class="btn btn-default btn-sm" href=${gh.htmlUrl} ...${ext}><${Icon} name="external" size=${14} /><span>GitHub</span></a>`}
		</div>
		${gh.description && html`<p class="muted">${gh.description}</p>`}
		${gh.error && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${gh.error}</span></div>`}
		<${Section} title="Checkouts" count=${r.checkouts.length}>
			<div class="card flush"><div class="checkouts">${r.checkouts.map((c) => html`<${CheckoutRow} key=${c.machineId + c.path} c=${c} m=${machines[c.machineId]} gh=${r.gh} stale=${staleWts.some((x) => x.machineId === c.machineId && x.path === c.path)} />`)}</div></div>
		</${Section}>
		${(gh.pulls || []).length > 0 && html`<${Section} title="Open pull requests" count=${gh.pulls.length}>
			<div class="card flush pulls">${gh.pulls.map((p) => html`<${PullRow} key=${p.number} p=${p} onWorktree=${startWorktree} onReview=${startReview} />`)}</div>
		</${Section}>`}
		${branches.map(([name, b]) => html`<${Section} key=${name} title=${'Commits · ' + name} actions=${html`<${ChecksPill} checks=${b && b.checks} />`}>
			${!b || b.error ? html`<div class="muted sm">${(b && b.error) || 'unavailable'}</div>` : html`<div class="card flush commits">${(b.commits || []).map((x) => html`<a key=${x.sha} class="commit" href=${x.htmlUrl} ...${ext}>
				<span class="mono sha">${shortSha(x.sha)}</span>
				<span class="ellipsis">${x.message}</span>
				${r.checkouts.filter((c) => c.upstreamBranch === name && c.upstreamOid === x.sha).map((c) => html`<span class="chip sm" title=${'Last fetched commit on ' + mlabel(c.machineId)}><${MachineDot} machine=${machines[c.machineId] || { id: c.machineId }} />${mlabel(c.machineId)}</span>`)}
				<span class="muted sm nowrap">${x.author || ''} · ${timeAgo(x.date)}</span>
			</a>`)}</div>`}
		</${Section}>`)}
	</div>`
}

/** Compact repository marker for a workspace row in the sidebar. */
export function WorkspaceRepoBadge({ c }) {
	if (!c) return null
	const st = c.st
	const n = st.incoming + st.behind
	const title = [c.branch && 'git: ' + c.branch, st.incoming && st.incoming + ' new on GitHub', st.behind && st.behind + ' behind', st.ahead && st.ahead + ' unpushed', st.dirty && st.dirty + ' changed', st.conflicts && st.conflicts + ' conflicts'].filter(Boolean).join(' · ')
	const body = st.conflicts > 0 ? '!' : n > 0 ? '↓' + n + (st.incomingMore ? '+' : '') : st.ahead > 0 ? '↑' + st.ahead : null
	if (!body && !st.dirty) return null
	return html`<span class=${cx('ws-git', n > 0 && 'incoming', st.conflicts > 0 && 'conflict', !body && 'dot')} title=${title}>${body}</span>`
}

/** Session header chip: the repository this chat works in, with live state and a details popover. */
export function SessionRepoChip({ machineId, cwd, machine }) {
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	const c = useMemo(() => checkoutFor({ repos, github }, machineId, cwd), [repos, github, machineId, cwd])
	const clickup = useStore((s) => s.clickup)
	const [open, setOpen] = useState(false)
	useEffect(() => {
		if (!open) return
		const close = (e) => { if (!e.target.closest || !e.target.closest('.repo-pop, .repo-chip')) setOpen(false) }
		const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
		document.addEventListener('pointerdown', close)
		document.addEventListener('keydown', key, true)
		return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key, true) }
	}, [open])
	if (!c) return null
	const st = c.st
	const gh = c.gh
	const prefixes = (clickup && clickup.taskPrefixes) || []
	const cuTasks = tasksFor(clickup, [...branchRefs(c.branch, prefixes), ...(st.pull ? pullRefs(st.pull, prefixes) : [])])
	const name = c.github ? c.github.name : c.path.split(/[\\/]/).filter(Boolean).pop()
	const owner = c.github ? c.github.owner : null
	const branch = c.detached ? 'detached ' + shortSha(c.oid) : c.branch || '—'
	const tone = st.conflicts ? 'err' : st.incoming || st.behind ? 'info' : null
	const home = machine && machine.info && machine.info.home
	const sub = cwd && c.path && cwd !== c.path ? cwd.slice(c.path.length).replace(/^[\\/]+/, '') : ''
	const checks = st.checks
	const online = machine && machine.online
	return html`<span class="repo-wrap">
		<button class=${cx('chip repo-chip clickable', tone && 'tone-' + tone)} aria-haspopup="dialog" aria-expanded=${open} title=${(c.github ? owner + '/' + name : c.path) + ' · ' + branch} onClick=${() => setOpen(!open)}>
			<${Icon} name="git" size=${13} />
			<span class="repo-chip-name">${owner && html`<span class="repo-chip-owner">${owner}/</span>`}${name}</span>
			<span class="repo-chip-branch">${branch}</span>
			${st.conflicts > 0 && html`<span class="repo-chip-n err" title="Merge conflicts">!${st.conflicts}</span>`}
			${st.incoming + st.behind > 0 && html`<span class="repo-chip-n in" title=${(st.incoming ? st.incoming + ' new on GitHub' : '') + (st.incoming && st.behind ? ', ' : '') + (st.behind ? st.behind + ' behind' : '')}>↓${st.incoming + st.behind}${st.incomingMore ? '+' : ''}</span>`}
			${st.ahead > 0 && html`<span class="repo-chip-n out" title="Unpushed commits">↑${st.ahead}</span>`}
			${st.dirty > 0 && html`<span class="repo-chip-n dirty" title=${st.dirty + ' uncommitted changes'}>±${st.dirty}</span>`}
			${st.pull && html`<span class="repo-chip-n pr" title=${'PR #' + st.pull.number + ': ' + st.pull.title}>#${st.pull.number}</span>`}
			${cuTasks.length > 0 && html`<span class=${cx('repo-chip-cu', 'tone-' + statusTone(cuTasks[0]))} title=${'ClickUp: ' + cuTasks.map((t) => t.ref + ' · ' + taskSummary(t)).join(', ')}>CU</span>`}
			${checks && checks.state !== 'none' && html`<span class=${cx('repo-chip-ci', checks.state)} title=${'CI ' + checks.state + ' · ' + checks.passed + '/' + checks.total}></span>`}
		</button>
		${open && html`<div class="repo-pop popover" role="dialog" aria-label="Repository">
			<div class="repo-pop-h">
				<${Icon} name="git" size=${15} />
				<span class="repo-pop-title">${c.github ? owner + '/' + name : name}</span>
				${gh && gh.private && html`<${Tag} icon="lock">private</${Tag}>`}
				<span class="grow"></span>
				${gh && gh.htmlUrl && html`<a class="btn btn-ghost btn-sm btn-icon" href=${gh.htmlUrl + (c.branch ? '/tree/' + encodeURIComponent(c.branch).replace(/%2F/g, '/') : '')} ...${ext} title="Open branch on GitHub"><${Icon} name="external" size=${14} /></a>`}
			</div>
			<div class="kv repo-pop-kv">
				<span>Branch</span><span><${Tag} tone="accent" icon="git" class="flush">${branch}</${Tag}>${c.upstream ? html`<span class="muted sm"> → ${c.upstream}</span>` : html`<span class="muted sm"> no upstream</span>`}</span>
				<span>Folder</span><span class="mono sm ellipsis" title=${c.path}>${shortPath(c.path, home)}${sub && html`<span class="muted">/${sub}</span>`}${c.worktreeOf ? html` <${Tag}>worktree</${Tag}>` : null}</span>
				${c.head && html`<span>HEAD</span><span class="repo-pop-commit"><span class="mono sha">${shortSha(c.head.sha)}</span><span class="ellipsis">${c.head.subject}</span><span class="muted sm nowrap">${timeAgo(c.head.date)}</span></span>`}
				${st.pull && html`<span>Pull request</span><span><a href=${st.pull.htmlUrl} ...${ext} class="ellipsis">#${st.pull.number} ${st.pull.title}</a>${st.pull.draft ? html` <${Tag}>draft</${Tag}>` : null}</span>`}
				${cuTasks.length > 0 && html`<span>ClickUp</span><span class="repo-pop-cu">${cuTasks.map((t) => html`<${ClickupChip} key=${t.ref} task=${t} />`)}</span>`}
				${checks && checks.state !== 'none' && html`<span>Checks</span><span><${ChecksPill} checks=${checks} /></span>`}
			</div>
			<div class="co-line repo-pop-tags">${checkoutTags(st)}${!st.conflicts && !st.incoming && !st.behind && !st.ahead && !st.dirty && !st.noUpstream && html`<span class="ok-text sm"><${Icon} name="check" size=${12} /> up to date with ${c.upstream}</span>`}</div>
			${st.incoming > 0 && st.incomingCommits.length > 0 && html`<div class="co-incoming">${st.incomingCommits.slice(0, 5).map((x) => html`<a key=${x.sha} href=${x.htmlUrl} ...${ext}><span class="mono sha">${shortSha(x.sha)}</span><span class="ellipsis">${x.message}</span><span class="muted nowrap">${x.author || ''} · ${timeAgo(x.date)}</span></a>`)}</div>`}
			${gh && gh.error && html`<div class="muted sm">${gh.error}</div>`}
			<div class="repo-pop-f">
				<span class="muted sm">${c.lastFetchAt ? 'fetched ' + timeAgo(c.lastFetchAt) : 'never fetched'}</span>
				<span class="grow"></span>
				${c.github && html`<a class="btn btn-ghost btn-sm" href=${href.repo(repoKey(c.github))}>Repository</a>`}
				<${AsyncButton} size="sm" kind=${st.incoming ? 'primary' : 'default'} icon="refresh" disabled=${!online || (machine && machine.readOnly)} onClick=${() => gitFetch(machineId, c.path)}>Fetch</${AsyncButton}>
			</div>
		</div>`}
	</span>`
}
