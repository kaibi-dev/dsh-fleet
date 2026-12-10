// Pure view-model helpers for the Open Pull Requests view.
// Zero DOM / store dependencies: unit-tested by ui/lib/prs.test.mjs.
import { buildRepos, repoKey } from './repo-model.js'
import { pullTasks } from './clickup-model.js'
import { isChild } from './model.js'
import { toMs } from './util.js'

const lc = (s) => String(s || '').toLowerCase()
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** Does a git checkout correspond to this pull request (head branch or pr-<N> worktree)? */
export function checkoutMatchesPr(c, p) {
	if (!c || !p) return false
	const br = String(c.branch || '')
	if (p.headRef && br === p.headRef) return true
	const num = Number(p.number)
	if (!Number.isFinite(num)) return false
	const re = new RegExp('^pr-' + num + '(?:-|$)', 'i')
	if (re.test(br)) return true
	const base = String(c.path || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || ''
	return re.test(base)
}

/** Pick the best online writable checkout for a repository, preferring preferredMachineId and non-worktree roots. */
export function pickCheckoutForRepo(repo, machines, preferredMachineId) {
	if (!repo || !Array.isArray(repo.checkouts)) return null
	const live = repo.checkouts.filter((c) => {
		const m = machines && machines[c.machineId]
		return !!(m && m.online && !m.readOnly)
	})
	if (!live.length) return null
	if (preferredMachineId) {
		const onPref = live.filter((c) => c.machineId === preferredMachineId)
		if (onPref.length) return onPref.find((c) => !c.worktreeOf) || onPref[0]
	}
	return live.find((c) => !c.worktreeOf) || live[0]
}

/** Flatten every open pull request across all known GitHub repositories, enriched with worktrees, sessions, CI & ClickUp. */
export function collectOpenPrs(state) {
	const repos = buildRepos({ repos: (state && state.repos) || {}, github: (state && state.github) || {} })
	const machines = (state && state.machines) || {}
	const clickup = (state && state.clickup) || {}
	const prefixes = clickup.taskPrefixes || []
	const accounts = (state && state.github && state.github.accounts) || []
	const myLogins = new Set(accounts.map((a) => lc(a && a.login)).filter(Boolean))
	const sessions = Object.values((state && state.sessions) || {}).filter((s) => s && !s.archived && !isChild(s))

	const out = []
	for (const r of repos) {
		if (!r.github || !r.gh || !Array.isArray(r.gh.pulls) || !r.gh.pulls.length) continue
		const rk = repoKey(r.github)
		const liveCheckouts = r.checkouts.filter((c) => machines[c.machineId] && machines[c.machineId].online && !machines[c.machineId].readOnly)
		for (const p of r.gh.pulls) {
			const worktrees = r.checkouts.filter((c) => checkoutMatchesPr(c, p))
			const wtKeys = worktrees.map((c) => ({ machineId: c.machineId, root: normPath(c.path) }))
			const matchedSessions = sessions
				.filter((s) => {
					if (!s.cwd) return false
					const np = normPath(s.cwd)
					return wtKeys.some((w) => w.machineId === s.machineId && (np === w.root || np.startsWith(w.root + '/')))
				})
				.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (toMs(b.updatedAt) || 0) - (toMs(a.updatedAt) || 0))
			const checks = (r.gh.branches && p.headRef && r.gh.branches[p.headRef] && r.gh.branches[p.headRef].checks) || null
			const cuTasks = pullTasks(clickup, p, prefixes)
			const reviewRequestedFromMe = Array.isArray(p.requestedReviewers) && p.requestedReviewers.some((u) => myLogins.has(lc(u)))
			const authoredByMe = !!(p.author && myLogins.has(lc(p.author)))
			out.push({
				key: rk + '#' + p.number,
				repoKey: rk,
				repoTitle: r.title,
				repo: r,
				liveCheckouts,
				pr: p,
				checks,
				clickupTasks: cuTasks,
				worktrees,
				sessions: matchedSessions,
				reviewRequestedFromMe,
				authoredByMe,
				updatedMs: toMs(p.updatedAt) || 0,
				createdMs: toMs(p.createdAt) || 0,
			})
		}
	}
	return out.sort((a, b) => b.updatedMs - a.updatedMs || Number(b.pr.number) - Number(a.pr.number))
}

/** Filter and sort collected open PR items. */
export function filterOpenPrs(items, { repo = 'all', tab = 'all', q = '', sort = 'updated' } = {}) {
	const needle = lc(q).trim()
	const words = needle ? needle.split(/\s+/).filter(Boolean) : []
	const filtered = (items || []).filter((it) => {
		if (repo && repo !== 'all' && it.repoKey !== repo) return false
		if (tab === 'ready' && it.pr.draft) return false
		if (tab === 'draft' && !it.pr.draft) return false
		if (tab === 'review' && !it.reviewRequestedFromMe) return false
		if (tab === 'mine' && !it.authoredByMe) return false
		if (tab === 'active' && !it.worktrees.length && !it.sessions.length) return false
		if (words.length) {
			const hay = lc([
				'#' + it.pr.number,
				it.pr.title,
				it.pr.headRef,
				it.pr.baseRef,
				it.pr.author,
				it.repoTitle,
				...(it.pr.labels || []).map((l) => l && l.name),
				...(it.clickupTasks || []).map((t) => (t.ref || '') + ' ' + (t.name || '')),
			].filter(Boolean).join(' '))
			for (const w of words) if (!hay.includes(w)) return false
		}
		return true
	})
	if (sort === 'newest') return filtered.slice().sort((a, b) => b.createdMs - a.createdMs)
	if (sort === 'repo') return filtered.slice().sort((a, b) => a.repoTitle.localeCompare(b.repoTitle) || b.updatedMs - a.updatedMs)
	return filtered.slice().sort((a, b) => b.updatedMs - a.updatedMs || Number(b.pr.number) - Number(a.pr.number))
}

/** Build a clean, context-rich prompt for reviewing a PR in a worktree. */
export function buildPrReviewPrompt(item, { templateText = '', extraNotes = '', clickupTasks } = {}) {
	const p = item.pr || item
	const tasks = clickupTasks || item.clickupTasks || []
	const lines = [
		'PR #' + p.number + ': ' + (p.title || ''),
		[
			item.repoTitle ? 'Repo: ' + item.repoTitle : '',
			p.headRef ? 'Branch: ' + p.headRef + (p.baseRef ? ' -> ' + p.baseRef : '') : '',
			p.author ? 'Author: @' + p.author : '',
		].filter(Boolean).join(' · '),
		p.htmlUrl ? 'URL: ' + p.htmlUrl : '',
	].filter(Boolean)
	if (tasks.length) {
		lines.push('ClickUp: ' + tasks.map((t) => t.ref + (t.name ? ' — ' + t.name : '') + (t.status && t.status.name ? ' (' + t.status.name + ')' : '')).join('; '))
	}
	const sections = [lines.join('\n')]
	if (templateText && templateText.trim()) sections.push(templateText.trim())
	if (extraNotes && extraNotes.trim()) sections.push('## Additional Review Notes\n' + extraNotes.trim())
	return sections.join('\n\n')
}
