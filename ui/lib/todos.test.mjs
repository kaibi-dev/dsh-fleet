// node lib/todos.test.mjs — task list helpers
import assert from 'node:assert/strict'
import { todoCounts, todoSummary, currentTodo, todosOf, activeTodosOf, previewTodos } from './todos.js'
let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }
const list = [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }, { content: 'd', status: 'pending' }]
test('counts and summary', () => {
	const c = todoCounts(list)
	assert.deepEqual(c, { completed: 1, in_progress: 1, pending: 2 })
	assert.equal(todoSummary(c), '1 done · 1 active · 2 pending')
	assert.equal(todoSummary(todoCounts([{ content: 'x', status: 'completed' }])), '1 done')
	assert.deepEqual(todoCounts(null), { completed: 0, in_progress: 0, pending: 0 })
})
test('current task: in progress, else next pending, else none', () => {
	assert.equal(currentTodo(list).content, 'b')
	assert.equal(currentTodo(list.filter((t) => t.status !== 'in_progress')).content, 'c')
	assert.equal(currentTodo([{ content: 'x', status: 'completed' }]), null)
})
test('row wins over the follow snapshot; null means no list', () => {
	const tr = { projections: { values: { todos: [{ content: 'old', status: 'pending' }] } } }
	assert.equal(todosOf({ todos: list }, tr), list)
	assert.equal(todosOf({ todos: null }, tr)[0].content, 'old')
	assert.equal(todosOf({}, { projections: { values: { todos: null } } }), null)
	assert.equal(todosOf(null, null), null)
})
test('activeTodosOf returns todos only while running or waiting', () => {
	assert.equal(activeTodosOf({ running: true, todos: list }), list)
	assert.equal(activeTodosOf({ running: false, pending: 1, todos: list }), list)
	assert.equal(activeTodosOf({ running: false, todos: list }, 'pending'), list)
	assert.equal(activeTodosOf({ running: false, todos: list }, 'ready'), null)
	assert.equal(activeTodosOf({ running: false, todos: list }, 'idle'), null)
	assert.equal(activeTodosOf({ running: true, todos: [] }), null)
	assert.equal(activeTodosOf({ running: true, todos: null }), null)
})
test('previewTodos picks active first then pending, capped at max', () => {
	assert.deepEqual(previewTodos(list, 3).map((t) => t.content), ['b', 'c', 'd'])
	assert.deepEqual(previewTodos(list, 2).map((t) => t.content), ['b', 'c'])
	assert.deepEqual(previewTodos([{ content: 'a', status: 'completed' }], 3), [])
	assert.deepEqual(previewTodos([{ content: 'p1', status: 'pending' }, { content: 'a1', status: 'in_progress' }, { content: 'a2', status: 'in_progress' }], 2).map((t) => t.content), ['a1', 'a2'])
})
console.log(n + ' passed')

