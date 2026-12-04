// The agent's task list (DSH todo_write): the session's live "todos" projection, shown
// docked above the composer like DSH's own panel. The hub forwards the projection on the
// session row and the follow snapshot carries it too, so either source works.
import { html, useState } from '../lib/html.js'
import { Icon } from './ui.js'
import { cx } from '../lib/util.js'
import { todoCounts, todoSummary, currentTodo, previewTodos } from '../lib/todos.js'

const GLYPH = { completed: 'check', in_progress: 'dot', pending: 'circle' }

export function TodoDock({ todos }) {
	const [open, setOpen] = useState(false)
	if (!Array.isArray(todos) || !todos.length) return null
	const c = todoCounts(todos)
	const cur = currentTodo(todos)
	const pct = Math.round((c.completed / todos.length) * 100)
	return html`<section class=${cx('todo-dock', open && 'open')} aria-label="Task list">
		<button class="todo-h" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<${Icon} name="checkAll" size=${13} />
			<span class="todo-title">Tasks</span>
			<span class="todo-sum">${todoSummary(c)}</span>
			${!open && cur && html`<span class="todo-cur" title=${cur.content}>${cur.content}</span>`}
			<span class="grow"></span>
			<span class="todo-bar" title=${pct + '% done'}><span style=${{ width: pct + '%' }}></span></span>
			<${Icon} name=${open ? 'chevD' : 'chevUp'} size=${13} />
		</button>
		${open && html`<ul class="todo-list">
			${todos.map((t) => html`<li key=${t.content} class=${cx('todo-item', 'st-' + t.status)}>
				<span class="todo-glyph"><${Icon} name=${GLYPH[t.status] || 'circle'} size=${12} /></span>
				<span class="todo-text">${t.content}</span>
			</li>`)}
		</ul>`}
	</section>`
}

/** Compact non-interactive task progress for Overview / Machine session rows while running. */
export function TodoPreview({ todos, max = 3 }) {
	if (!Array.isArray(todos) || !todos.length) return null
	const c = todoCounts(todos)
	const pct = Math.round((c.completed / todos.length) * 100)
	const shown = previewTodos(todos, max)
	const remaining = c.in_progress + c.pending - shown.length
	return html`<div class="act-todos" aria-label="Task progress">
		<div class="act-todos-h">
			<${Icon} name="checkAll" size=${12} />
			<span class="act-todos-title">Tasks</span>
			<span class="act-todos-sum">${todoSummary(c)}</span>
			<span class="grow"></span>
			<span class="todo-bar" title=${pct + '% done'}><span style=${{ width: pct + '%' }}></span></span>
		</div>
		${shown.length > 0 && html`<ul class="act-todos-list">
			${shown.map((t) => html`<li key=${t.content} class=${cx('act-todo', 'st-' + t.status)}>
				<span class="todo-glyph"><${Icon} name=${GLYPH[t.status] || 'circle'} size=${11} /></span>
				<span class="act-todo-text">${t.content}</span>
			</li>`)}
			${remaining > 0 && html`<li class="act-todo more">+${remaining} more</li>`}
		</ul>`}
	</div>`
}

