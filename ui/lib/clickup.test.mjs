// node lib/clickup.test.mjs — ClickUp reference extraction and task matching
import assert from 'node:assert/strict'
import { extractRefs, pullRefs, branchRefs, pullTasks, branchTasks, statusTone } from './clickup-model.js'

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
console.log(n + ' passed')
