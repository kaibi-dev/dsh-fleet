// Pure ClickUp board helpers: hierarchy lookup, Kanban column grouping, branch naming,
// cross-linking with GitHub PRs and DSH sessions, and agent prompt generation.
// Zero DOM / store dependencies: unit-tested by ui/lib/clickup.test.mjs.
import { branchSlug, buildRepos, repoKey } from './repo-model.js'
import { pullRefs, branchRefs } from './clickup-model.js'
import { isChild } from './model.js'
import { toMs } from './util.js'

const lc = (s) => String(s || '').toLowerCase()

const TYPE_ORDER = { open: 0, custom: 1, done: 2, closed: 3 }

/** Resolve the canonical status list for the selected space / folder / list scope. */
export function scopeStatusesOf(hierarchy, { spaceId = '', folderId = '', listId = '' } = {}) {
	const spaces = (hierarchy && hierarchy.spaces) || []
	if (!spaces.length) return []
	if (listId) {
		for (const sp of spaces) {
			for (const l of sp.lists || []) if (l.id === listId) return (l.statuses && l.statuses.length) ? l.statuses : (sp.statuses || [])
			for (const f of sp.folders || []) {
				for (const l of f.lists || []) if (l.id === listId) return (l.statuses && l.statuses.length) ? l.statuses : (sp.statuses || [])
			}
		}
	}
	if (folderId) {
		for (const sp of spaces) {
			for (const f of sp.folders || []) {
				if (f.id !== folderId) continue
				const firstList = (f.lists || []).find((l) => l.statuses && l.statuses.length)
				return firstList ? firstList.statuses : (sp.statuses || [])
			}
		}
	}
	if (spaceId) {
		const sp = spaces.find((s) => s.id === spaceId)
		if (sp) return sp.statuses || []
	}
	// Merge unique statuses across spaces in order of type then orderindex
	const seen = new Map()
	for (const sp of spaces) {
		for (const st of sp.statuses || []) {
			const k = lc(st.status)
			if (k && !seen.has(k)) seen.set(k, st)
		}
	}
	return [...seen.values()].sort((a, b) => (TYPE_ORDER[lc(a.type)] ?? 1) - (TYPE_ORDER[lc(b.type)] ?? 1) || (Number(a.orderindex) || 0) - (Number(b.orderindex) || 0))
}

/** Find the space object containing a given folderId or listId (for breadcrumbs & status lookup). */
export function spaceForTask(hierarchy, task) {
	const spaces = (hierarchy && hierarchy.spaces) || []
	if (!task) return null
	if (task.space && task.space.id) {
		const sp = spaces.find((s) => s.id === task.space.id)
		if (sp) return sp
	}
	const lid = task.list && task.list.id
	if (lid) {
		for (const sp of spaces) {
			if ((sp.lists || []).some((l) => l.id === lid)) return sp
			for (const f of sp.folders || []) if ((f.lists || []).some((l) => l.id === lid)) return sp
		}
	}
	return null
}

/** Allowed statuses for a specific task (preferring its list's statuses, else its space's). */
export function statusesForTask(hierarchy, task) {
	if (!hierarchy || !task) return []
	const lid = task.list && task.list.id
	const fid = task.folder && task.folder.id
	const sid = task.space && task.space.id
	return scopeStatusesOf(hierarchy, { spaceId: sid || '', folderId: fid || '', listId: lid || '' })
}

/** Find the best "in progress" status name in a list/space status array, or null. */
export function findInProgressStatus(statuses) {
	if (!Array.isArray(statuses) || !statuses.length) return null
	const nonClosed = statuses.filter((s) => s && lc(s.type) !== 'closed')
	const hit = nonClosed.find((s) => /in\s*progress|in\s*dev|doing|working|active/i.test(String(s.status || '')))
	return hit ? hit.status : null
}

/** Filter ClickUp board tasks client-side by search query, assignee, and closed toggle. */
export function filterBoardTasks(tasks, { q = '', assigneeId = '', showClosed = false } = {}) {
	const words = lc(q).trim().split(/\s+/).filter(Boolean)
	const wantAssignee = assigneeId ? String(assigneeId) : ''
	return (tasks || []).filter((t) => {
		if (!t) return false
		if (!showClosed && t.status && lc(t.status.type) === 'closed') return false
		if (wantAssignee) {
			const ok = (t.assignees || []).some((a) => String(a && a.id) === wantAssignee)
			if (!ok) return false
		}
		if (words.length) {
			const hay = lc([
				t.id,
				t.customId,
				t.ref,
				t.name,
				t.description,
				t.list && t.list.name,
				t.folder && !t.folder.hidden && t.folder.name,
				...(t.tags || []).map((x) => x && x.name),
				...(t.assignees || []).map((a) => a && a.username),
				t.status && t.status.name,
			].filter(Boolean).join(' '))
			for (const w of words) if (!hay.includes(w)) return false
		}
		return true
	})
}

/** Group tasks into ordered Kanban columns by status name (case-insensitive). */
export function groupTasksByStatus(tasks, scopeStatuses = [], { includeEmpty = false, showClosed = false } = {}) {
	const cols = new Map()
	const ensure = (name, meta) => {
		const key = lc(name || 'no status')
		if (!cols.has(key)) {
			cols.set(key, {
				key,
				name: name || 'No status',
				color: (meta && meta.color) || null,
				type: (meta && meta.type) || 'custom',
				orderindex: meta && meta.orderindex != null ? Number(meta.orderindex) : 999,
				known: !!meta,
				tasks: [],
			})
		}
		return cols.get(key)
	}

	for (const st of scopeStatuses || []) {
		if (!st || !st.status) continue
		if (!showClosed && lc(st.type) === 'closed') continue
		ensure(st.status, st)
	}

	for (const t of tasks || []) {
		if (!t) continue
		const st = t.status || {}
		const col = ensure(st.name || 'No status', { color: st.color, type: st.type, orderindex: st.orderindex })
		if (!col.color && st.color) col.color = st.color
		col.tasks.push(t)
	}

	const arr = [...cols.values()].filter((c) => includeEmpty || c.tasks.length > 0)
	// Sort tasks inside each column: highest priority first (urgent=1..low=4), then most recently updated
	const prioRank = (p) => {
		const lv = lc(p && p.level)
		if (lv === 'urgent') return 1
		if (lv === 'high') return 2
		if (lv === 'normal') return 3
		if (lv === 'low') return 4
		return 5
	}
	for (const c of arr) {
		c.tasks.sort((a, b) => prioRank(a.priority) - prioRank(b.priority) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
	}

	const scopeOrder = new Map((scopeStatuses || []).map((s, i) => [lc(s.status), i]))
	return arr.sort((a, b) => {
		const sa = scopeOrder.has(a.key) ? scopeOrder.get(a.key) : 1000
		const sb = scopeOrder.has(b.key) ? scopeOrder.get(b.key) : 1000
		if (sa !== sb) return sa - sb
		const ta = TYPE_ORDER[lc(a.type)] ?? 1
		const tb = TYPE_ORDER[lc(b.type)] ?? 1
		if (ta !== tb) return ta - tb
		return a.orderindex - b.orderindex || a.name.localeCompare(b.name)
	})
}

/** Generate a git branch name carrying the ClickUp task ID so ClickUp auto-links the PR. */
export function taskBranchName(task) {
	if (!task) return 'clickup-task'
	const prefix = task.customId ? lc(task.customId) : ('cu-' + lc(task.id || 'task'))
	const slug = branchSlug(task.name || '').slice(0, 38).replace(/-+$/, '')
	return slug && slug !== 'worktree' ? prefix + '-' + slug : prefix
}

/** Canonical reference keys a ClickUp task can be matched by (lowercase). */
export function taskMatchKeys(task) {
	const set = new Set()
	if (!task) return set
	if (task.id) { set.add(lc(task.id)); set.add('cu-' + lc(task.id)) }
	if (task.customId) set.add(lc(task.customId))
	if (task.ref) set.add(lc(task.ref))
	return set
}

/** Open GitHub PRs in hub state that reference this ClickUp task. */
export function linkedPrsForTask(task, state) {
	const keys = taskMatchKeys(task)
	if (!keys.size || !state || !state.github || !state.github.repos) return []
	const prefixes = (state.clickup && state.clickup.taskPrefixes) || []
	const out = []
	for (const [fullName, gh] of Object.entries(state.github.repos || {})) {
		if (!gh || !Array.isArray(gh.pulls)) continue
		for (const p of gh.pulls) {
			const refs = pullRefs(p, prefixes)
			if (refs.some((r) => keys.has(lc(r)))) {
				out.push({ repo: fullName, pr: p })
			}
		}
	}
	return out
}

/** Active / non-archived DSH sessions whose cwd, branch, or title mentions this ClickUp task. */
export function linkedSessionsForTask(task, state) {
	const keys = taskMatchKeys(task)
	if (!keys.size || !state) return []
	const prefixes = (state.clickup && state.clickup.taskPrefixes) || []
	const sessions = Object.values(state.sessions || {}).filter((s) => s && !s.archived && !isChild(s))
	const repos = buildRepos({ repos: state.repos || {}, github: state.github || {} })
	const coByMachine = new Map()
	for (const r of repos) for (const c of r.checkouts) {
		if (!coByMachine.has(c.machineId)) coByMachine.set(c.machineId, [])
		coByMachine.get(c.machineId).push(c)
	}
	const out = []
	for (const s of sessions) {
		const hay = [s.title, s.cwd].filter(Boolean).join(' ')
		let hit = branchRefs(hay, prefixes).some((r) => keys.has(lc(r)))
		if (!hit && s.cwd) {
			const lowCwd = lc(s.cwd)
			for (const k of keys) if (k.length >= 4 && lowCwd.includes(k)) { hit = true; break }
		}
		if (!hit && s.cwd && coByMachine.has(s.machineId)) {
			const norm = (p) => lc(String(p || '').replace(/\\/g, '/').replace(/\/+$/, ''))
			const sc = norm(s.cwd)
			const co = coByMachine.get(s.machineId).find((c) => sc === norm(c.path) || sc.startsWith(norm(c.path) + '/'))
			if (co && co.branch && branchRefs(co.branch, prefixes).some((r) => keys.has(lc(r)))) hit = true
		}
		if (hit) out.push(s)
	}
	return out.sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (toMs(b.updatedAt) || 0) - (toMs(a.updatedAt) || 0))
}

/** Build the structured prompt sent to a coding agent when starting work on a ClickUp task. */
export function buildClickupTaskPrompt(task, {
	comments = [],
	extraInstructions = '',
	includeComments = true,
	includeChecklists = true,
	modePrompt = '',
} = {}) {
	if (!task) return extraInstructions.trim()
	const ref = task.customId || (task.id ? 'CU-' + task.id : task.ref || '')
	const meta = [
		task.status && task.status.name ? 'Status: ' + task.status.name : '',
		task.list && task.list.name ? 'List: ' + task.list.name : '',
		task.folder && !task.folder.hidden && task.folder.name ? 'Folder: ' + task.folder.name : '',
		task.priority && task.priority.level ? 'Priority: ' + task.priority.level : '',
		(task.assignees || []).length ? 'Assignees: ' + task.assignees.map((a) => a.username).filter(Boolean).join(', ') : '',
	].filter(Boolean)

	const header = [
		'ClickUp Task: [' + ref + '] ' + (task.name || ''),
		task.url ? 'URL: ' + task.url : '',
		meta.join(' · '),
	].filter(Boolean).join('\n')

	const sections = [header]

	const desc = String(task.markdownDescription || task.description || '').trim()
	if (desc) sections.push('## Task Description\n' + desc)

	if (includeChecklists && Array.isArray(task.checklists) && task.checklists.length) {
		const clLines = []
		for (const cl of task.checklists) {
			if (cl.name) clLines.push('### ' + cl.name)
			for (const it of cl.items || []) clLines.push('- [' + (it.resolved ? 'x' : ' ') + '] ' + (it.name || ''))
		}
		if (clLines.length) sections.push('## Checklists\n' + clLines.join('\n'))
	}

	if (includeChecklists && Array.isArray(task.subtasks) && task.subtasks.length) {
		const stLines = task.subtasks.map((s) => '- ' + (s.customId || s.id || '') + ': ' + (s.name || '') + (s.status && s.status.name ? ' (' + s.status.name + ')' : ''))
		sections.push('## Subtasks\n' + stLines.join('\n'))
	}

	if (includeComments && Array.isArray(comments) && comments.length) {
		const cmLines = comments.slice(0, 10).map((c) => '- **' + (c.user || 'Comment') + '**: ' + String(c.text || '').trim().replace(/\n+/g, ' '))
		if (cmLines.length) sections.push('## Recent Comments\n' + cmLines.join('\n'))
	}

	if (modePrompt && modePrompt.trim()) {
		sections.push('## Approach\n' + modePrompt.trim())
	}

	if (extraInstructions && extraInstructions.trim()) {
		sections.push('## Additional Instructions\n' + extraInstructions.trim())
	} else if (!modePrompt || !modePrompt.trim()) {
		sections.push('Inspect the relevant code in this repository, formulate a clean implementation plan, and implement this task.')
	}

	return sections.join('\n\n')
}
