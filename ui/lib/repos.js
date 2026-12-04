// Repository linking: actions and live notices. The view model lives in repo-model.js.
import { get, post, patchReq, del, api, rpc } from './api.js'
import { toast } from './store.js'
import { enc } from './util.js'
import { repoKey } from './repo-model.js'
export * from './repo-model.js'

const lc = (s) => String(s || '').toLowerCase()

// ---------------- actions ----------------

export const refreshRepos = () => post('/api/v1/repos/refresh', {})
/** Create a fresh git worktree on the machine (new branch, or a PR head). Returns {path,branch,...}. */
export async function createWorktree(machineId, body) {
	const r = await post('/api/v1/machines/' + enc(machineId) + '/git/worktree', body, { quiet: true })
	if (r && r.ok === false) {
		const msg = (r.error && r.error.message) || 'could not create the worktree'
		toast(msg, 'error')
		throw new Error(msg)
	}
	return (r && r.value) || r || {}
}
export async function gitFetch(machineId, path) {
	const r = await post('/api/v1/machines/' + enc(machineId) + '/git/fetch', { path }, { quiet: true })
	if (r && r.ok === false) {
		const msg = (r.error && r.error.message) || 'git fetch failed'
		toast(msg, 'error')
		throw new Error(msg)
	}
	return r && r.value
}
export const listGithubAccounts = () => get('/api/v1/github/accounts')
export const linkGithubToken = (token) => post('/api/v1/github/accounts', { token })
export const importGhAccounts = () => post('/api/v1/github/accounts/import', {})
export const unlinkGithubAccount = (id) => del('/api/v1/github/accounts/' + enc(id))
export const setGithubOwners = (id, owners) => patchReq('/api/v1/github/accounts/' + enc(id), { owners })
export const setGithubOrder = (ids) => api('PUT', '/api/v1/github/accounts/order', { ids })
export const createPullRequest = (body) => post('/api/v1/github/pulls', body)
export const reviewPullRequest = (body) => post('/api/v1/github/pulls/review', body)
export const removeWorktree = (machineId, path, opts = {}) => rpc(machineId, 'git/worktreeRemove', { path, ...opts })

/** Linked worktrees whose pr-<N> branch or folder refers to a PR that is no longer open. */
export function staleWorktreesOf(checkouts, gh) {
	if (!gh || !Array.isArray(gh.pulls)) return []
	const openPrs = new Set(gh.pulls.map((p) => Number(p.number)))
	return (checkouts || []).filter((c) => {
		if (!c || !c.worktreeOf) return false
		const m = /\bpr-(\d+)\b/i.exec((c.branch || '') + ' ' + (c.path || ''))
		return !!(m && !openPrs.has(Number(m[1])))
	})
}

// ---------------- live updates ----------------

/** Toast when a watched branch gains commits on GitHub that a local checkout lacks. */
export function noticeGithubUpdates(prevRepos, nextRepos, state) {
	if (!prevRepos || !nextRepos) return
	const tracked = new Map() // repoKey -> Set(branch)
	for (const doc of Object.values(state.repos || {})) for (const c of (doc && doc.items) || []) {
		if (!c.github || !c.upstreamBranch) continue
		const k = repoKey(c.github)
		if (!tracked.has(k)) tracked.set(k, new Set())
		tracked.get(k).add(c.upstreamBranch)
	}
	for (const [name, next] of Object.entries(nextRepos)) {
		const prev = prevRepos[name]
		if (!prev || !next || !next.branches || !prev.branches) continue
		const branches = tracked.get(lc(name))
		if (!branches) continue
		for (const b of branches) {
			const a = prev.branches[b], z = next.branches[b]
			const before = a && a.commits && a.commits[0] && a.commits[0].sha
			const after = z && z.commits && z.commits[0]
			if (!before || !after || before === after.sha) continue
			const idx = z.commits.findIndex((c) => c.sha === before)
			const n = idx > 0 ? idx : null
			toast(name + ' · ' + b + ': ' + (n ? n + ' new commit' + (n > 1 ? 's' : '') : 'new commits') + ' — ' + after.message, 'info', 7000)
		}
	}
}