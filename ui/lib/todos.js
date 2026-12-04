// Pure helpers for DSH task lists (todo_write snapshots): see todos.test.mjs.

export function todoCounts(todos) {
	const c = { completed: 0, in_progress: 0, pending: 0 }
	for (const t of Array.isArray(todos) ? todos : []) if (t && c[t.status] !== undefined) c[t.status]++
	return c
}

/** "2 done · 1 active · 3 pending", zero segments omitted (DSH's own header wording). */
export function todoSummary(c) {
	return [c.completed && c.completed + ' done', c.in_progress && c.in_progress + ' active', c.pending && c.pending + ' pending'].filter(Boolean).join(' · ')
}

/** The task being worked on now, else the next pending one. */
export function currentTodo(todos) {
	const list = Array.isArray(todos) ? todos : []
	return list.find((t) => t.status === 'in_progress') || list.find((t) => t.status === 'pending') || null
}

/** The session's task list: the live row first, then the follow snapshot. */
export function todosOf(session, tr) {
	const row = session && session.todos
	if (Array.isArray(row)) return row
	const proj = tr && tr.projections && tr.projections.values && tr.projections.values.todos
	return Array.isArray(proj) ? proj : null
}

/** Task list for an overview/machine row: shown only while the session is in progress. */
export function activeTodosOf(session, status) {
	if (!session || !Array.isArray(session.todos) || !session.todos.length) return null
	const inProgress = !!(session.running || session.pending > 0 || status === 'running' || status === 'pending')
	return inProgress ? session.todos : null
}

/** Compact window for cards: active tasks first, then upcoming pending tasks, up to max. */
export function previewTodos(todos, max = 3) {
	const list = Array.isArray(todos) ? todos : []
	const active = list.filter((t) => t && t.status === 'in_progress')
	const pending = list.filter((t) => t && t.status === 'pending')
	return [...active, ...pending].slice(0, max)
}

