// Repository linking: derive the Repositories view model from hub state.
//
// state.repos[machineId]  = { items: [checkout facts from that machine's git], git }
// state.github.repos      = { "owner/name": GitHub facts (via a linked account) | null }
// state.github.accounts   = public account list (no tokens)
//
// A "repo" groups every checkout of the same GitHub repository across machines
// (or one local-only repository). Each checkout carries what changed upstream.
// Pure (no DOM, no store): unit-tested by lib/repos.test.mjs.
import { toMs } from './util.js'

const lc = (s) => String(s || '').toLowerCase()
export const repoKey = (gh) => lc(gh.owner) + '/' + lc(gh.name)

/** A folder-safe form of a branch name (feature/x -> feature-x). */
export function branchSlug(branch) {
	const out = String(branch || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
	return (out.slice(0, 80).replace(/[-.]+$/, '') || 'worktree')
}

/**
 * Default folder for a new worktree: a sibling "<repo>-wt/<branch>" directory.
 * Creation itself happens on the machine (agent git/worktree).
 */
export function worktreePathFor(repoPath, branch) {
	const p = String(repoPath || '').replace(/[\\/]+$/, '')
	if (!p) return ''
	const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
	const sep = p.includes('\\') ? '\\' : '/'
	const parent = i > 0 ? p.slice(0, i) : i === 0 ? '' : '.'
	const name = i >= 0 ? p.slice(i + 1) : p
	return [parent, name + '-wt', branchSlug(branch)].filter(Boolean).join(sep)
}

/** GitHub facts for a checkout's remote (case-insensitive owner/name). */
export function githubFor(github, gh) {
	if (!gh || !github) return null
	const want = repoKey(gh)
	for (const [k, v] of Object.entries(github)) if (lc(k) === want) return v
	return null
}

/**
 * How far this checkout's upstream lags GitHub: commits on the GitHub branch that
 * the machine has not fetched yet. null when unknown.
 */
export function remoteNew(checkout, ghRepo) {
	if (!checkout || !ghRepo || !ghRepo.branches || !checkout.upstreamBranch) return null
	const br = ghRepo.branches[checkout.upstreamBranch]
	if (!br || !Array.isArray(br.commits) || !br.commits.length) return null
	const have = checkout.upstreamOid
	if (!have) return null
	const i = br.commits.findIndex((c) => c.sha === have)
	if (i === -1) {
		// The machine's upstream is not in the GitHub snapshot. If the local HEAD is newer than the
		// snapshot's tip, the snapshot is stale (e.g. we just pushed): unknown, not "behind".
		const tip = toMs(br.commits[0].date), local = toMs(checkout.head && checkout.head.date)
		if (tip && local && local >= tip) return null
		return { count: br.commits.length, more: true, commits: br.commits }
	}
	return { count: i, more: false, commits: br.commits.slice(0, i) }
}

export function pullForBranch(ghRepo, branch) {
	if (!ghRepo || !Array.isArray(ghRepo.pulls) || !branch) return null
	return ghRepo.pulls.find((p) => p.headRef === branch) || null
}

/** One-word state for a checkout, most urgent first. */
export function checkoutState(c, ghRepo) {
	const rn = remoteNew(c, ghRepo)
	const br = ghRepo && ghRepo.branches && c.upstreamBranch ? ghRepo.branches[c.upstreamBranch] : null
	return {
		conflicts: c.conflicts || 0,
		dirty: (c.staged || 0) + (c.unstaged || 0) + (c.untracked || 0),
		ahead: c.ahead || 0,
		behind: c.behind || 0,
		incoming: rn ? rn.count : 0,
		incomingMore: !!(rn && rn.more),
		incomingCommits: rn ? rn.commits : [],
		noUpstream: !c.upstream && !c.detached,
		checks: br && br.checks ? br.checks : null,
		pull: pullForBranch(ghRepo, c.branch),
	}
}

/** All repositories across machines, sorted by attention then recency. */
export function buildRepos(state) {
	const github = (state.github && state.github.repos) || {}
	const map = new Map()
	for (const [machineId, doc] of Object.entries(state.repos || {})) {
		for (const c of (doc && doc.items) || []) {
			const key = c.github ? 'gh:' + repoKey(c.github) : 'local:' + machineId + ':' + c.path
			if (!map.has(key)) {
				const gh = c.github ? githubFor(github, c.github) : null
				map.set(key, {
					key,
					github: c.github ? { owner: c.github.owner, name: c.github.name } : null,
					gh,
					title: c.github ? c.github.owner + '/' + c.github.name : c.path.split(/[\\/]/).filter(Boolean).pop() || c.path,
					checkouts: [],
				})
			}
			const r = map.get(key)
			r.checkouts.push({ ...c, machineId, st: checkoutState(c, r.gh) })
		}
	}
	const repos = [...map.values()]
	for (const r of repos) {
		r.checkouts.sort((a, b) => (toMs(b.head && b.head.date) || 0) - (toMs(a.head && a.head.date) || 0))
		r.attention = r.checkouts.reduce((n, c) => n + (c.st.incoming > 0 ? 2 : 0) + (c.st.behind > 0 ? 2 : 0) + (c.st.conflicts > 0 ? 3 : 0), 0)
			+ (r.gh && r.gh.branches && Object.values(r.gh.branches).some((b) => b && b.checks && b.checks.state === 'failure') ? 1 : 0)
		const pushed = r.gh && toMs(r.gh.pushedAt)
		const local = Math.max(0, ...r.checkouts.map((c) => toMs(c.head && c.head.date) || 0))
		r.activeAt = Math.max(pushed || 0, local)
	}
	return repos.sort((a, b) => (b.attention > 0) - (a.attention > 0) || b.activeAt - a.activeAt)
}

/** machineId -> path -> checkout summary, for the sidebar workspace rows. */
export function checkoutByPath(state) {
	const github = (state.github && state.github.repos) || {}
	const out = {}
	for (const [machineId, doc] of Object.entries(state.repos || {})) {
		const m = (out[machineId] = {})
		for (const c of (doc && doc.items) || []) {
			const gh = c.github ? githubFor(github, c.github) : null
			const s = { ...c, machineId, st: checkoutState(c, gh), gh }
			for (const p of c.inputs || [c.path]) m[p] = s
			m[c.path] = s
		}
	}
	return out
}

export function repoCounts(state) {
	let attention = 0, total = 0
	for (const r of buildRepos(state)) { total++; if (r.attention > 0) attention++ }
	return { total, attention }
}

/**
 * The checkout a session works in: an exact scanned path, else the deepest
 * repository root that contains cwd (sessions older than the scan window).
 */
export function checkoutFor(state, machineId, cwd) {
	if (!cwd || !state.repos || !state.repos[machineId]) return null
	const byPath = checkoutByPath(state)[machineId] || {}
	if (byPath[cwd]) return byPath[cwd]
	const norm = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
	const want = norm(cwd)
	let best = null
	for (const c of Object.values(byPath)) {
		const root = norm(c.path)
		if ((want === root || want.startsWith(root + '/')) && (!best || root.length > norm(best.path).length)) best = c
	}
	return best
}
