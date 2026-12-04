import assert from 'node:assert/strict'
import { filterTree, nextDirsToCrawl, parseQuery, matchesQuery, dirKey } from './file-tree.js'

const dirs = {
	'': {
		entries: [
			{ name: '.git', type: 'directory' },
			{ name: 'agent', type: 'directory' },
			{ name: 'docs', type: 'directory' },
			{ name: 'hub', type: 'directory' },
			{ name: 'ui', type: 'directory' },
			{ name: 'README.md', type: 'file', size: 100 },
		],
	},
	agent: { entries: [{ name: 'runtime.mjs', type: 'file', size: 50 }] },
	docs: { entries: [{ name: 'PROTOCOL.md', type: 'file', size: 20 }] },
	// hub is intentionally NOT loaded yet
	ui: {
		entries: [
			{ name: 'components', type: 'directory' },
			{ name: 'lib', type: 'directory' },
			{ name: 'styles.css', type: 'file', size: 300 },
		],
	},
	'ui/components': {
		entries: [
			{ name: 'files.js', type: 'file', size: 80 },
			{ name: 'code.js', type: 'file', size: 60 },
		],
	},
	'ui/lib': {
		entries: [
			{ name: 'paths.js', type: 'file', size: 40 },
		],
	},
}

assert.equal(dirKey('.'), '')
assert.equal(dirKey('./ui/components/'), 'ui/components')
assert.deepEqual(parseQuery('  Comp   Files '), ['comp', 'files'])
assert.ok(matchesQuery('ui/components/files.js', ['comp', 'files']))
assert.ok(!matchesQuery('ui/components/code.js', ['comp', 'files']))

// 1. Empty query keeps normal non-hidden root entries
const normal = filterTree(dirs, '', false)
assert.deepEqual(normal.map((n) => n.name), ['agent', 'docs', 'hub', 'ui', 'README.md'])

// 2. Searching "files.js" removes ALL non-matching folders (agent, docs, hub, ui/lib)
const f1 = filterTree(dirs, 'files.js', false)
assert.deepEqual(f1.map((n) => n.name), ['ui'])
assert.equal(f1[0].autoOpen, true)
assert.deepEqual(f1[0].children.map((n) => n.name), ['components'])
assert.equal(f1[0].children[0].autoOpen, true)
assert.deepEqual(f1[0].children[0].children.map((n) => n.name), ['files.js'])

// 3. Searching "styles" removes agent, docs, hub, components, lib — keeps only ui -> styles.css
const f2 = filterTree(dirs, 'styles', false)
assert.deepEqual(f2.map((n) => n.name), ['ui'])
assert.deepEqual(f2[0].children.map((n) => n.name), ['styles.css'])

// 4. Multi-token path query ("ui paths") finds ui/lib/paths.js and removes everything else
const f3 = filterTree(dirs, 'ui paths', false)
assert.deepEqual(f3.map((n) => n.name), ['ui'])
assert.deepEqual(f3[0].children.map((n) => n.name), ['lib'])
assert.deepEqual(f3[0].children[0].children.map((n) => n.name), ['paths.js'])

// 5. Searching a folder name ("hub" even while unloaded) keeps only matching folder
const f4 = filterTree(dirs, 'hub', false)
assert.deepEqual(f4.map((n) => n.name), ['hub'])
assert.equal(f4[0].matched, true)

// 6. Searching a nonexistent term removes EVERY folder and file
const f5 = filterTree(dirs, 'doesnotexist', false)
assert.deepEqual(f5, [])

// 7. Hidden folder (.git) is excluded unless showHidden is true
assert.deepEqual(filterTree(dirs, '.git', false), [])
assert.deepEqual(filterTree(dirs, '.git', true).map((n) => n.name), ['.git'])

// 8. BFS crawl discovers only unloaded non-hidden dirs ('hub')
assert.deepEqual(nextDirsToCrawl(dirs, false), ['hub'])
assert.deepEqual(nextDirsToCrawl(dirs, true), ['.git', 'hub'])
assert.deepEqual(nextDirsToCrawl(dirs, false, new Set(['hub'])), [])

console.log('file-tree tests ok')
