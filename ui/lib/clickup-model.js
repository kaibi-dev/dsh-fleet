// ClickUp task links: reference extraction and view-model lookups.
//
// ClickUp's GitHub integration links a PR to a task when the PR title, body or branch
// name contains CU-<id>, #<id>, or a custom task id such as ENG-123. The hub extracts
// the same references and fetches the tasks; this module does the matching in the UI.
// Pure (no DOM, no store): unit-tested by lib/clickup.test.mjs.

const alnum = /[A-Za-z0-9]/

/** All task references in one text, canonicalised and de-duplicated (lowercase key order). */
export function extractRefs(text, prefixes = []) {
	const s = String(text || '')
	if (!s) return []
	const out = new Map()
	const add = (ref) => { if (ref && ref.length <= 40) out.set(ref.toLowerCase(), ref) }
	for (const m of s.matchAll(/\bCU-([A-Za-z0-9]{3,24})\b/gi)) add('CU-' + m[1])
	for (const m of s.matchAll(/#([A-Za-z0-9]{5,24})\b/g)) {
		const id = m[1]
		if (/[A-Za-z]/.test(id) && /\d/.test(id)) add(id)
	}
	for (const raw of prefixes) {
		const p = String(raw || '').trim()
		if (!/^[A-Za-z0-9_]{1,12}$/.test(p)) continue
		const re = new RegExp('(^|[^A-Za-z0-9])' + p + '-(\\d{1,12})(?![A-Za-z0-9])', 'gi')
		for (const m of s.matchAll(re)) add(p.toUpperCase() + '-' + m[2])
	}
	return [...out.values()]
}

/** References a pull request carries (title, body and head branch). */
export function pullRefs(p, prefixes = []) {
	if (!p) return []
	return extractRefs([p.title, p.body, p.headRef].filter(Boolean).join('\n'), prefixes)
}

/** References in a local branch name, so a PR-less worktree still shows its task. */
export function branchRefs(branch, prefixes = []) {
	return extractRefs(branch, prefixes)
}

export function taskFor(clickup, ref) {
	const tasks = (clickup && clickup.tasks) || {}
	return tasks[String(ref).toLowerCase()] || null
}

export function tasksFor(clickup, refs) {
	return (refs || []).map((r) => taskFor(clickup, r)).filter((t) => t && t.found)
}

export function pullTasks(clickup, p, prefixes = []) {
	return tasksFor(clickup, pullRefs(p, prefixes))
}

export function branchTasks(clickup, branch, prefixes = []) {
	return tasksFor(clickup, branchRefs(branch, prefixes))
}

/** Tone class for a task status: done is ok, blocked/failed is err, review is warn, else accent. */
export function statusTone(task) {
	if (!task || !task.found) return 'muted'
	const name = String((task.status && task.status.name) || '')
	const type = String((task.status && task.status.type) || '')
	if (type === 'closed' || /done|complete|closed|shipped|merged/i.test(name)) return 'ok'
	if (/block|hold|reject|fail|cancel|stuck/i.test(name)) return 'err'
	if (/review|qa|test|approval/i.test(name)) return 'warn'
	return 'accent'
}

export function taskLabel(task) {
	if (!task) return ''
	return task.name || task.customId || task.ref || ''
}

export function taskSummary(task) {
	if (!task) return ''
	if (!task.found) return task.error || 'not found'
	const st = (task.status && task.status.name) || ''
	const who = ((task.assignees || [])[0] || {}).username || ''
	return [st, who].filter(Boolean).join(' · ')
}

// Kept for callers that want the exact character class used above.
export const isAlnum = (ch) => alnum.test(ch)
