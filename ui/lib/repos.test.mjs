// node lib/repos.test.mjs — repository linking view model
import assert from 'node:assert/strict'
import { buildRepos, remoteNew, checkoutByPath, githubFor, checkoutFor, branchSlug, worktreePathFor } from './repo-model.js'

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

const commits = ['c3', 'c2', 'c1', 'c0'].map((sha) => ({ sha, message: 'm ' + sha, date: '2026-10-28T10:00:00Z' }))
const gh = { 'Acme/App': { owner: 'Acme', name: 'App', defaultBranch: 'main', pulls: [{ number: 7, headRef: 'feat', title: 'Feat' }], branches: { main: { commits, checks: { state: 'failure', failed: 1, total: 2, passed: 1, pending: 0, failing: ['ci'] } } } } }
const co = (over) => ({ path: '/w/app', branch: 'main', upstream: 'origin/main', upstreamBranch: 'main', upstreamOid: 'c1', ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0, github: { owner: 'acme', name: 'app', remote: 'origin' }, head: { sha: 'c1', subject: 's', date: '2026-10-27T00:00:00Z' }, inputs: ['/w/app', '/w/app/sub'], ...over })

test('github lookup is case-insensitive', () => {
	assert.equal(githubFor(gh, { owner: 'ACME', name: 'app' }), gh['Acme/App'])
})
test('incoming = commits on GitHub after the fetched upstream', () => {
	const r = remoteNew(co(), gh['Acme/App'])
	assert.equal(r.count, 2)
	assert.deepEqual(r.commits.map((c) => c.sha), ['c3', 'c2'])
	assert.equal(r.more, false)
})
test('incoming is 0 when the machine has fetched the tip', () => {
	assert.equal(remoteNew(co({ upstreamOid: 'c3' }), gh['Acme/App']).count, 0)
})
test('upstream older than the window reports "more"', () => {
	const r = remoteNew(co({ upstreamOid: 'zzz' }), gh['Acme/App'])
	assert.equal(r.count, 4)
	assert.equal(r.more, true)
})
test('a snapshot older than the local push is not reported as behind', () => {
	const pushed = co({ upstreamOid: 'new', head: { sha: 'new', subject: 's', date: '2026-10-28T11:00:00Z' } })
	assert.equal(remoteNew(pushed, gh['Acme/App']), null)
	const old = co({ upstreamOid: 'gone', head: { sha: 'gone', subject: 's', date: '2026-10-01T00:00:00Z' } })
	assert.equal(remoteNew(old, gh['Acme/App']).more, true)
})
test('checkouts of one GitHub repo group across machines; local repos stay separate', () => {
	const state = { github: { repos: gh }, repos: {
		m1: { items: [co()] },
		m2: { items: [co({ path: '/x/app', upstreamOid: 'c3', branch: 'feat', upstreamBranch: 'feat' }), { path: '/x/local', branch: 'main', inputs: ['/x/local'], github: null }] },
	} }
	const repos = buildRepos(state)
	assert.equal(repos.length, 2)
	const app = repos.find((r) => r.github)
	assert.equal(app.checkouts.length, 2)
	assert.ok(app.attention > 0, 'incoming commits + failing checks need attention')
	const feat = app.checkouts.find((c) => c.branch === 'feat')
	assert.equal(feat.st.pull.number, 7)
	assert.equal(repos[0], app, 'attention sorts first')
})
test('workspace paths map to their checkout (including subfolders that were scanned)', () => {
	const m = checkoutByPath({ github: { repos: gh }, repos: { m1: { items: [co()] } } }).m1
	assert.equal(m['/w/app/sub'].path, '/w/app')
	assert.equal(m['/w/app'].st.incoming, 2)
})
test('a session in a subfolder of an unscanned path still finds its repository', () => {
	const st = { github: { repos: gh }, repos: { m1: { items: [co({ path: '/w/app', inputs: ['/w/app'] }), co({ path: '/w/app/vendor/lib', inputs: ['/w/app/vendor/lib'], github: null })] } } }
	assert.equal(checkoutFor(st, 'm1', '/w/app/src/deep').path, '/w/app')
	assert.equal(checkoutFor(st, 'm1', '/w/app/vendor/lib/x').path, '/w/app/vendor/lib', 'deepest root wins')
	assert.equal(checkoutFor(st, 'm1', '/w/application'), null, 'prefix must end at a separator')
	assert.equal(checkoutFor(st, 'm2', '/w/app'), null)
	const win = { github: {}, repos: { w: { items: [{ path: 'C:\\code\\a2', inputs: [], github: null }] } } }
	assert.equal(checkoutFor(win, 'w', 'C:\\code\\a2\\src').path, 'C:\\code\\a2', 'windows paths')
})
test('worktree folders are siblings named after the repo and branch', () => {
	assert.equal(branchSlug('feature/Payments flow'), 'feature-payments-flow')
	assert.equal(worktreePathFor('/home/me/myapp', 'feature/pay'), '/home/me/myapp-wt/feature-pay')
	assert.equal(worktreePathFor('C:\\code\\myapp', 'fix/ci'), 'C:\\code\\myapp-wt\\fix-ci')
	assert.equal(worktreePathFor('/home/me/myapp/', 'pr-42'), '/home/me/myapp-wt/pr-42')
	assert.equal(branchSlug(''), 'worktree')
})
console.log(n + ' passed')