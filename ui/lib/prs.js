// Open PRs actions: sticky spawn preferences and 1-click worktree review launcher.
import { post } from './api.js'
import * as A from './actions.js'
import * as H from './harness.js'
import { href, navigate } from './router.js'
import { toast } from './store.js'
import { enc } from './util.js'
export * from './prs-model.js'

const PREFS_KEY = 'fleet.prs.prefs.v1'

export function readPrPrefs() {
	try {
		const v = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}')
		return {
			machineId: typeof v.machineId === 'string' ? v.machineId : '',
			harnessPick: typeof v.harnessPick === 'string' && v.harnessPick ? v.harnessPick : 'dsh',
			templateId: typeof v.templateId === 'string' ? v.templateId : 'tpl-pr-review',
			access: typeof v.access === 'string' ? v.access : '',
			openAfter: v.openAfter !== false,
		}
	} catch {
		return { machineId: '', harnessPick: 'dsh', templateId: 'tpl-pr-review', access: '', openAfter: true }
	}
}

export function savePrPrefs(next) {
	try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)) } catch {}
}

/**
 * Create a PR worktree (retrying with a numeric suffix if pr-<N> branch/dir already exists
 * when allowSuffix is enabled) and return the resulting { path, branch }.
 */
export async function createPrWorktree(machineId, { repoPath, prNumber, branch, base, allowSuffix = true }) {
	const baseBranch = (branch || ('pr-' + prNumber)).trim()
	const attempts = allowSuffix
		? [baseBranch, baseBranch + '-2', baseBranch + '-3', baseBranch + '-4', baseBranch + '-' + Date.now().toString(36).slice(-4)]
		: [baseBranch]
	let lastErr = null
	for (let i = 0; i < attempts.length; i++) {
		const br = attempts[i]
		try {
			// Use raw fetch-style via createWorktree only on final attempt? No: createWorktree toasts on error.
			// Call API quietly on retryable attempts so we don't spam error toasts before succeeding.
			const r = await createWorktreeQuiet(machineId, { path: repoPath, pr: Number(prNumber), branch: br, ...(base ? { base } : {}) })
			if (r && r.ok !== false) return (r && r.value) || r || {}
			const code = r && r.error && r.error.code
			const msg = (r && r.error && r.error.message) || 'could not create the worktree'
			lastErr = new Error(msg)
			const retryable = allowSuffix && (code === 'git/branch-exists' || code === 'git/worktree-exists' || /already exists/i.test(msg))
			if (!retryable || i === attempts.length - 1) {
				toast(msg, 'error')
				throw lastErr
			}
		} catch (e) {
			if (e === lastErr) throw e
			toast((e && e.message) || 'could not create the worktree', 'error')
			throw e
		}
	}
	throw lastErr || new Error('could not create the worktree')
}

function createWorktreeQuiet(machineId, body) {
	return post('/api/v1/machines/' + enc(machineId) + '/git/worktree', body, { quiet: true })
}

/**
 * Spawn a PR review session (DSH or external harness) in either a fresh PR worktree or an existing worktree/checkout.
 */
export async function spawnPrSession({
	item,
	machineId,
	repoPath,
	existingPath,
	mode = 'new-worktree',
	branch,
	base,
	harnessPick = 'dsh',
	hInst = null,
	hModel = '',
	hPerm = 'auto',
	access = '',
	model = null,
	prompt = '',
	openAfter = true,
	allowSuffix = true,
}) {
	const pr = item.pr
	let targetPath = existingPath || repoPath
	let createdBranch = branch || ('pr-' + pr.number)

	if (mode === 'new-worktree') {
		const wt = await createPrWorktree(machineId, {
			repoPath,
			prNumber: pr.number,
			branch: createdBranch,
			base: base || pr.baseRef,
			allowSuffix,
		})
		targetPath = wt && wt.path
		if (!targetPath) throw new Error('the machine did not report the new worktree folder')
		createdBranch = (wt && wt.branch) || createdBranch
	}

	if (harnessPick && harnessPick !== 'dsh') {
		const drv = harnessPick.endsWith(':any') ? harnessPick.slice(0, -4) : (hInst ? hInst.driver : 'antigravity')
		const r = await H.runHarness(machineId, {
			instanceId: harnessPick,
			driver: drv,
			cwd: targetPath,
			prompt: prompt.trim() || ('Review PR #' + pr.number + ': ' + pr.title),
			model: hModel || undefined,
			permissionMode: hPerm || undefined,
		})
		if (openAfter && r && r.runId) navigate(href.harnessThread(machineId, r.instanceId || harnessPick, r.runId))
		else toast('Started review for PR #' + pr.number + ' (' + createdBranch + ')', 'ok', 4500)
		return r
	}

	const body = { machineId, cwd: targetPath }
	if (prompt.trim()) body.prompt = prompt.trim()
	if (model) body.model = model
	if (access) body.permission = access
	const r = await A.createSession(body)
	if (openAfter && r && r.sessionId) navigate(href.session(r.machineId || machineId, r.sessionId))
	else toast('Started review for PR #' + pr.number + ' (' + createdBranch + ')', 'ok', 4500)
	return r
}
