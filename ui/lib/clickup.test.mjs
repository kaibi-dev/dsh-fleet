// node lib/clickup.test.mjs — ClickUp reference extraction and task matching
import assert from 'node:assert/strict'
import { extractRefs, pullRefs, branchRefs, pullTasks, branchTasks, statusTone } from './clickup-model.js'
import { scopeStatusesOf, findInProgressStatus, groupTasksByStatus, filterBoardTasks, taskBranchName, buildClickupTaskPrompt, linkedPrsForTask } from './clickup-board.js'

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

test('CU-, #id and configured custom prefixes are found', () => {
	const refs = extractRefs('Fix CU-1abc2de for PROJ-42 (#86cxy1) and eng-9, not HTTP-2, not #12345678', ['PROJ', 'ENG'])
	assert.deepEqual(refs.sort(), ['86cxy1', 'CU-1abc2de', 'ENG-9', 'PROJ-42'].sort())
})

test('references are de-duplicated case-insensitively', () => {
	assert.deepEqual(extractRefs('cu-1abc2de CU-1abc2de', []), ['CU-1abc2de'])
})

test('pull references come from title, body and head branch', () => {
	const p = { number: 3, title: 'CU-1abc2de add login', body: 'See PROJ-42', headRef: 'feature/eng-9-login' }
	assert.deepEqual(pullRefs(p, ['PROJ', 'ENG']).sort(), ['CU-1abc2de', 'ENG-9', 'PROJ-42'].sort())
})

test('a branch ref finds a linked task; a missing task is dropped', () => {
	const clickup = { tasks: {
		'cu-1abc2de': { found: true, ref: 'CU-1abc2de', name: 'Login', status: { name: 'In progress', type: 'custom' } },
		'eng-9': { found: false, ref: 'ENG-9', error: 'not found' },
	} }
	assert.equal(branchTasks(clickup, 'feature/CU-1abc2de-login', []).length, 1)
	assert.equal(branchTasks(clickup, 'feature/eng-9-login', ['ENG']).length, 0)
	assert.equal(pullTasks(clickup, { title: 'CU-1abc2de', headRef: 'x' }, []).length, 1)
})

test('status tone maps done/blocked/review sensibly', () => {
	assert.equal(statusTone({ found: true, status: { name: 'Done', type: 'closed' } }), 'ok')
	assert.equal(statusTone({ found: true, status: { name: 'Blocked', type: 'custom' } }), 'err')
	assert.equal(statusTone({ found: true, status: { name: 'In review', type: 'custom' } }), 'warn')
	assert.equal(statusTone({ found: true, status: { name: 'In progress', type: 'custom' } }), 'accent')
})
test('groupTasksByStatus orders columns by scope statuses and sorts urgent first', () => {
	const scope = [
		{ status: 'to do', type: 'open', color: '#888', orderindex: 0 },
		{ status: 'in progress', type: 'custom', color: '#55f', orderindex: 1 },
		{ status: 'complete', type: 'closed', color: '#0a0', orderindex: 2 },
	]
	const tasks = [
		{ id: '1', name: 'Low', status: { name: 'to do', type: 'open' }, priority: { level: 'low' }, updatedAt: 200 },
		{ id: '2', name: 'Urgent', status: { name: 'to do', type: 'open' }, priority: { level: 'urgent' }, updatedAt: 100 },
		{ id: '3', name: 'Active', status: { name: 'in progress', type: 'custom' }, priority: null, updatedAt: 150 },
	]
	const cols = groupTasksByStatus(tasks, scope, { includeEmpty: true, showClosed: false })
	assert.deepEqual(cols.map((c) => c.name), ['to do', 'in progress'])
	assert.deepEqual(cols[0].tasks.map((t) => t.id), ['2', '1'])
	assert.equal(findInProgressStatus(scope), 'in progress')
})

test('taskBranchName embeds customId or CU-id for GitHub auto-linking', () => {
	assert.equal(taskBranchName({ id: '868k36f01', customId: 'PROJ-42', name: 'Agency Health Score!' }), 'proj-42-agency-health-score')
	assert.equal(taskBranchName({ id: '868k36f01', customId: null, name: 'Fix Lead Form' }), 'cu-868k36f01-fix-lead-form')
})

test('filterBoardTasks filters by search words, assignee, and closed status', () => {
	const tasks = [
		{ id: 'a1', ref: 'PROJ-1', name: 'Lead form fix', status: { name: 'to do', type: 'open' }, assignees: [{ id: 10, username: 'alice' }], tags: [{ name: 'frontend' }] },
		{ id: 'a2', ref: 'PROJ-2', name: 'Done thing', status: { name: 'complete', type: 'closed' }, assignees: [{ id: 10, username: 'alice' }] },
	]
	assert.equal(filterBoardTasks(tasks, { q: 'frontend lead', assigneeId: 10 }).length, 1)
	assert.equal(filterBoardTasks(tasks, { showClosed: false }).length, 1)
	assert.equal(filterBoardTasks(tasks, { showClosed: true }).length, 2)
})

test('buildClickupTaskPrompt renders description, checklists, comments, and extra instructions', () => {
	const prompt = buildClickupTaskPrompt(
		{
			id: '868abc', customId: 'PROJ-9', name: 'Add webhooks', url: 'https://app.clickup.com/t/868abc',
			status: { name: 'to do' }, list: { name: 'Sprint 8' }, priority: { level: 'high' },
			markdownDescription: 'Implement retry queue.',
			checklists: [{ name: 'QA', items: [{ name: 'Unit tests', resolved: false }] }],
		},
		{
			comments: [{ user: 'alice', text: 'Use exponential backoff' }],
			extraInstructions: 'Keep the schema backwards-compatible.',
		}
	)
	assert.ok(prompt.includes('ClickUp Task: [PROJ-9] Add webhooks'))
	assert.ok(prompt.includes('## Task Description\nImplement retry queue.'))
	assert.ok(prompt.includes('- [ ] Unit tests'))
	assert.ok(prompt.includes('Use exponential backoff'))
	assert.ok(prompt.includes('## Additional Instructions\nKeep the schema backwards-compatible.'))
})

test('linkedPrsForTask matches open PRs referencing a task id or customId', () => {
	const st = {
		clickup: { taskPrefixes: ['PROJ'] },
		github: { repos: { 'Sola-Insurance/sola-v2': { pulls: [{ number: 99, title: 'PROJ-42 health score', headRef: 'proj-42' }] } } },
	}
	assert.equal(linkedPrsForTask({ id: '868x', customId: 'PROJ-42' }, st).length, 1)
	assert.equal(scopeStatusesOf({ spaces: [{ id: 's1', statuses: [{ status: 'open', type: 'open' }], folders: [], lists: [] }] }, { spaceId: 's1' }).length, 1)
})

console.log(n + ' passed')
