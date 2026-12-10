// node lib/prs.test.mjs — Open PRs collection, filtering, worktree matching and prompt builder
import assert from 'node:assert/strict'
import { checkoutMatchesPr, pickCheckoutForRepo, collectOpenPrs, filterOpenPrs, buildPrReviewPrompt } from './prs-model.js'

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

test('checkoutMatchesPr matches headRef, pr-<N>, and suffixed pr-<N>-2 worktrees', () => {
	const pr = { number: 42, headRef: 'feat/auth-flow' }
	assert.equal(checkoutMatchesPr({ branch: 'feat/auth-flow', path: '/a/repo' }, pr), true)
	assert.equal(checkoutMatchesPr({ branch: 'pr-42', path: '/a/repo-wt/pr-42' }, pr), true)
	assert.equal(checkoutMatchesPr({ branch: 'pr-42-2', path: '/a/repo-wt/pr-42-2' }, pr), true)
	assert.equal(checkoutMatchesPr({ branch: 'pr-420', path: '/a/repo-wt/pr-420' }, pr), false)
	assert.equal(checkoutMatchesPr({ branch: 'main', path: '/a/repo' }, pr), false)
})

test('pickCheckoutForRepo prefers preferred online writable machine and primary checkout', () => {
	const machines = {
		m1: { id: 'm1', online: true, readOnly: false },
		m2: { id: 'm2', online: true, readOnly: false },
		m3: { id: 'm3', online: false, readOnly: false },
	}
	const repo = {
		checkouts: [
			{ machineId: 'm1', path: '/repo-wt/pr-1', worktreeOf: '/repo' },
			{ machineId: 'm1', path: '/repo', worktreeOf: null },
			{ machineId: 'm2', path: '/mac/repo', worktreeOf: null },
			{ machineId: 'm3', path: '/off/repo', worktreeOf: null },
		],
	}
	assert.equal(pickCheckoutForRepo(repo, machines, 'm1').path, '/repo')
	assert.equal(pickCheckoutForRepo(repo, machines, 'm2').path, '/mac/repo')
	assert.equal(pickCheckoutForRepo(repo, machines, 'm3').machineId, 'm1')
})

test('collectOpenPrs enriches PRs with worktrees, sessions, reviewers, and ClickUp links', () => {
	const state = {
		machines: { m1: { id: 'm1', label: 'devbox', online: true, readOnly: false } },
		repos: {
			m1: {
				items: [
					{ path: '/work/app', branch: 'main', github: { owner: 'Acme', name: 'app' } },
					{ path: '/work/app-wt/pr-7', branch: 'pr-7', worktreeOf: '/work/app', github: { owner: 'Acme', name: 'app' } },
				],
			},
		},
		github: {
			accounts: [{ login: 'octocat' }],
			repos: {
				'Acme/app': {
					defaultBranch: 'main',
					pulls: [
						{ number: 7, title: 'PROJ-12 fix billing', draft: false, author: 'alice', headRef: 'fix/billing', baseRef: 'main', updatedAt: '2026-12-08T10:00:00Z', requestedReviewers: ['octocat'], labels: [{ name: 'bug', color: 'ff0000' }], htmlUrl: 'https://github.com/Acme/app/pull/7' },
						{ number: 8, title: 'WIP draft', draft: true, author: 'octocat', headRef: 'wip/test', baseRef: 'main', updatedAt: '2026-12-08T12:00:00Z', requestedReviewers: [], labels: [] },
					],
				},
			},
		},
		clickup: {
			taskPrefixes: ['PROJ'],
			tasks: { 'proj-12': { found: true, ref: 'PROJ-12', name: 'Billing', status: { name: 'In review', type: 'custom' } } },
		},
		sessions: {
			'm1|s1': { machineId: 'm1', sessionId: 's1', cwd: '/work/app-wt/pr-7', running: true, updatedAt: '2026-12-08T11:00:00Z' },
			'm1|s2': { machineId: 'm1', sessionId: 's2', cwd: '/work/app', running: false, updatedAt: '2026-12-08T09:00:00Z' },
		},
	}
	const list = collectOpenPrs(state)
	assert.equal(list.length, 2)
	assert.equal(list[0].pr.number, 8) // newer updatedAt first
	assert.equal(list[0].authoredByMe, true)
	const pr7 = list.find((x) => x.pr.number === 7)
	assert.equal(pr7.reviewRequestedFromMe, true)
	assert.equal(pr7.worktrees.length, 1)
	assert.equal(pr7.sessions.length, 1)
	assert.equal(pr7.clickupTasks.length, 1)
	assert.equal(filterOpenPrs(list, { tab: 'review' }).length, 1)
	assert.equal(filterOpenPrs(list, { tab: 'mine' }).length, 1)
	assert.equal(filterOpenPrs(list, { tab: 'active' }).length, 1)
	assert.equal(filterOpenPrs(list, { q: 'proj-12' }).length, 1)
	assert.equal(filterOpenPrs(list, { q: 'bug' }).length, 1)
})

test('buildPrReviewPrompt includes PR metadata, ClickUp links, template and extra notes', () => {
	const p = buildPrReviewPrompt(
		{ repoTitle: 'Acme/app', pr: { number: 7, title: 'Fix billing', headRef: 'fix/bill', baseRef: 'main', author: 'alice', htmlUrl: 'https://gh/7' }, clickupTasks: [{ ref: 'PROJ-12', name: 'Billing', status: { name: 'In review' } }] },
		{ templateText: 'Review thoroughly.', extraNotes: 'Check Stripe webhook idempotency.' }
	)
	assert.ok(p.includes('PR #7: Fix billing'))
	assert.ok(p.includes('Branch: fix/bill -> main'))
	assert.ok(p.includes('ClickUp: PROJ-12 — Billing (In review)'))
	assert.ok(p.includes('Review thoroughly.'))
	assert.ok(p.includes('## Additional Review Notes\nCheck Stripe webhook idempotency.'))
})

console.log(n + ' passed')
