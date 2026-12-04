// Run: node ui/lib/diff.test.mjs
import assert from 'node:assert/strict'
import { diffLines, diffTexts, parsePatch, intraline, markIntraline, splitRows, editDiffOf, editStats, locateSnippet, splitLines } from './diff.js'

let passed = 0
function test(name, fn) { try { fn(); passed++; console.log('ok  -', name) } catch (e) { console.error('FAIL -', name); throw e } }

const apply = (ops) => ({ a: ops.filter((o) => o.t !== '+').map((o) => o.text), b: ops.filter((o) => o.t !== '-').map((o) => o.text) })

test('diffLines round-trips both sides', () => {
	const rnd = (n, seed) => { let s = seed; return Array.from({ length: n }, () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return 'l' + (s % 7) }) }
	for (let t = 0; t < 60; t++) {
		const a = rnd(t % 23, t + 1), b = rnd((t * 7) % 29, t + 99)
		const ops = diffLines(a, b)
		const r = apply(ops)
		assert.deepEqual(r.a, a); assert.deepEqual(r.b, b)
	}
})

test('diffLines is minimal on a simple edit', () => {
	const ops = diffLines(['a', 'b', 'c', 'd'], ['a', 'x', 'c', 'd'])
	assert.equal(ops.filter((o) => o.t !== ' ').length, 2)
	assert.deepEqual(ops.map((o) => o.t).join(''), ' -+  ')
})

test('diffTexts hunks, counts, line numbers and offset', () => {
	const old = Array.from({ length: 30 }, (_, i) => 'line ' + (i + 1)).join('\n')
	const nw = old.replace('line 5', 'LINE 5').replace('line 25', 'LINE 25')
	const d = diffTexts(old, nw)
	assert.equal(d.additions, 2); assert.equal(d.deletions, 2)
	assert.equal(d.hunks.length, 2)
	assert.equal(d.hunks[0].oldStart, 2); assert.equal(d.hunks[0].newStart, 2)
	const o = diffTexts('a\nb', 'a\nc', { lineOffset: 99 })
	assert.equal(o.hunks[0].lines.find((l) => l.t === '-').a, 101)
	assert.equal(diffTexts('same', 'same').hunks.length, 0)
	assert.equal(diffTexts('', 'x\ny').additions, 2)
})

test('parsePatch handles modify, add, delete, rename, binary, no-eol', () => {
	const p = [
		'diff --git a/src/a.js b/src/a.js', 'index 1..2 100644', '--- a/src/a.js', '+++ b/src/a.js',
		'@@ -1,3 +1,3 @@ function x() {', ' one', '-two', '+TWO', ' three',
		'diff --git a/new.txt b/new.txt', 'new file mode 100644', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+hello', '+world', '\\ No newline at end of file',
		'diff --git a/gone.txt b/gone.txt', 'deleted file mode 100644', '--- a/gone.txt', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
		'diff --git a/old name.md b/new name.md', 'similarity index 90%', 'rename from old name.md', 'rename to new name.md',
		'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ',
		'',
	].join('\n')
	const fs = parsePatch(p)
	assert.equal(fs.length, 5)
	assert.equal(fs[0].path, 'src/a.js'); assert.equal(fs[0].additions, 1); assert.equal(fs[0].deletions, 1)
	assert.equal(fs[0].hunks[0].header, 'function x() {')
	assert.deepEqual(fs[0].hunks[0].lines.map((l) => [l.t, l.a ?? null, l.b ?? null]), [[' ', 1, 1], ['-', 2, null], ['+', null, 2], [' ', 3, 3]])
	assert.equal(fs[1].status, 'A'); assert.equal(fs[1].path, 'new.txt'); assert.equal(fs[1].hunks[0].lines[1].noEol, true)
	assert.equal(fs[2].status, 'D'); assert.equal(fs[2].path, 'gone.txt')
	assert.equal(fs[3].status, 'R'); assert.equal(fs[3].oldPath, 'old name.md'); assert.equal(fs[3].path, 'new name.md')
	assert.equal(fs[4].binary, true)
})

test('parsePatch keeps lines starting with --- inside a hunk', () => {
	const p = ['--- a/x.md', '+++ b/x.md', '@@ -1,2 +1,2 @@', '--- old rule', '+--- new rule', ' tail'].join('\n')
	const fs = parsePatch(p)
	assert.equal(fs.length, 1)
	assert.deepEqual(fs[0].hunks[0].lines.map((l) => l.t + l.text), ['--- old rule', '+--- new rule', ' tail'])
})

test('intraline marks the changed word only', () => {
	const r = intraline('const total = price * qty', 'const total = price * quantity')
	assert.deepEqual(r.del, [[22, 25]]); assert.deepEqual(r.ins, [[22, 30]])
	assert.equal(intraline('abc def ghi', 'totally different text here'), null)
	const lines = [{ t: '-', text: 'let a = 1' }, { t: '+', text: 'let a = 2' }]
	markIntraline(lines)
	assert.deepEqual(lines[0].hl, [[8, 9]]); assert.deepEqual(lines[1].hl, [[8, 9]])
})

test('splitRows pairs deletions with additions', () => {
	const rows = splitRows([{ t: ' ', text: 'a' }, { t: '-', text: 'b' }, { t: '-', text: 'c' }, { t: '+', text: 'B' }, { t: ' ', text: 'd' }])
	assert.equal(rows.length, 4)
	assert.equal(rows[1].left.text, 'b'); assert.equal(rows[1].right.text, 'B')
	assert.equal(rows[2].left.text, 'c'); assert.equal(rows[2].right, null)
})

test('editDiffOf understands DSH, Cursor and Claude tools', () => {
	assert.deepEqual(editDiffOf('edit', { file_path: '/x', old_string: 'a', new_string: 'b' }), { path: '/x', kind: 'edit', oldText: 'a', newText: 'b', replaceAll: false })
	assert.equal(editDiffOf('write', { file_path: '/x', content: 'hi' }).kind, 'write')
	assert.equal(editDiffOf('str_replace_editor', { command: 'create', path: '/y', file_text: 'z' }).kind, 'create')
	assert.equal(editDiffOf('str_replace_editor', { command: 'view', path: '/y' }), null)
	assert.equal(editDiffOf('MultiEdit', { file_path: '/m', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] }).edits, 2)
	assert.equal(editDiffOf('bash', { command: 'ls' }), null)
	assert.equal(editDiffOf('edit', { old_string: 'a', new_string: 'b' }), null)
	assert.deepEqual(editStats({ oldText: null, newText: 'a\nb\n' }), { additions: 2, deletions: 0 })
})

test('locateSnippet and splitLines', () => {
	assert.equal(locateSnippet('a\nb\nc\nd', 'c\nd'), 3)
	assert.equal(locateSnippet('abc', 'zz'), 0)
	assert.deepEqual(splitLines('a\r\nb\n'), ['a', 'b'])
	assert.deepEqual(splitLines(''), [])
})

test('large rewrite stays fast', () => {
	const a = Array.from({ length: 5000 }, (_, i) => 'a' + i)
	const b = Array.from({ length: 5000 }, (_, i) => 'b' + i)
	const t = Date.now()
	const d = diffTexts(a.join('\n'), b.join('\n'))
	assert.ok(Date.now() - t < 1500, 'took ' + (Date.now() - t))
	assert.equal(d.additions, 5000); assert.equal(d.deletions, 5000)
})

console.log(passed + ' passed')
