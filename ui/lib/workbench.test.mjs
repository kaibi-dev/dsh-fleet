import assert from 'node:assert/strict'
const {
	normPath, relTo, resolveRelative, baseName, dirName, joinPath, isMarkdown, imageMime,
	parseLineSpec, highlightLines, parseFileHref, expandHome, resolveWorkspaceTarget, ancestorDirs, fallbackReadPaths,
} = await import('./paths.js')

// basic paths
assert.equal(normPath('/a/./b/../c'), '/a/c')
assert.equal(normPath('a/../../b'), '../b')
assert.equal(normPath('C:\\x\\y\\..\\z'), 'C:/x/z')
assert.equal(relTo('/home/r/p', '/home/r/p/ui/app.js'), 'ui/app.js')
assert.equal(relTo('/home/r/p', '/etc/hosts'), '/etc/hosts')
assert.equal(relTo('/home/r/p/', '/home/r/p'), '.')
assert.equal(relTo('/home/r/p', './ui/app.js'), 'ui/app.js')
assert.equal(relTo('C:\\Users\\r\\p', 'c:/Users/r/p/ui/app.js'), 'ui/app.js')
assert.equal(resolveRelative('/r/docs/README.md', './img/a%20b.png'), '/r/docs/img/a b.png')
assert.equal(resolveRelative('docs/x.md', '../logo.svg#x'), 'logo.svg')
assert.equal(baseName('/a/b/'), 'b')
assert.equal(dirName('/a/b'), '/a')
assert.equal(dirName('/a'), '/')
assert.equal(dirName('a'), '')
assert.equal(joinPath('.', 'x'), 'x')
assert.equal(joinPath('a/', '/x'), 'a/x')
assert.ok(isMarkdown('X.MD'))
assert.equal(imageMime('a.SVG'), 'image/svg+xml')

// line specs & highlight ranges
assert.deepEqual(parseLineSpec('L24'), { line: 24, endLine: null })
assert.deepEqual(parseLineSpec('L24-L30'), { line: 24, endLine: 30 })
assert.deepEqual(parseLineSpec('L24-30'), { line: 24, endLine: 30 })
assert.deepEqual(parseLineSpec('L24C5-L30C12'), { line: 24, endLine: 30 })
assert.deepEqual(parseLineSpec('24:10'), { line: 24, endLine: null })
assert.deepEqual(parseLineSpec('24-28'), { line: 24, endLine: 28 })
assert.equal(parseLineSpec('getting-started'), null)
assert.equal(highlightLines(null, null), null)
assert.equal(highlightLines(24, null), 24)
assert.equal(highlightLines(24, 24), 24)
assert.deepEqual(highlightLines(24, 27), [24, 25, 26, 27])
assert.equal(highlightLines(1, 5000).length, 501)

// parseFileHref: rejects web URLs, non-file schemes, anchors
assert.equal(parseFileHref(''), null)
assert.equal(parseFileHref('#section'), null)
assert.equal(parseFileHref('#/m/hub-box/s/123'), null)
assert.equal(parseFileHref('//cdn.example.com/a.js'), null)
assert.equal(parseFileHref('https://github.com/foo/bar/blob/main/a.js#L10'), null)
assert.equal(parseFileHref('http://localhost:3000/foo'), null)
assert.equal(parseFileHref('mailto:a@b.com'), null)
assert.equal(parseFileHref('javascript:alert(1)'), null)
assert.equal(parseFileHref('vscode://file/a/b'), null)
assert.equal(parseFileHref('tel:+15551234'), null)

// parseFileHref: parses relative, absolute, file://, Windows, line suffixes, dirs, anchors
assert.deepEqual(parseFileHref('ui/components/files.js'), { path: 'ui/components/files.js', line: null, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('ui/components/files.js#L45'), { path: 'ui/components/files.js', line: 45, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('ui/components/files.js#L45-L60'), { path: 'ui/components/files.js', line: 45, endLine: 60, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('ui/components/files.js:45'), { path: 'ui/components/files.js', line: 45, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('ui/components/files.js:45:12'), { path: 'ui/components/files.js', line: 45, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('files.js:45-60'), { path: 'files.js', line: 45, endLine: 60, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('/home/alice/dsh-fleet/ui/components/files.js#L45-L50'), { path: '/home/alice/dsh-fleet/ui/components/files.js', line: 45, endLine: 50, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('file:///home/alice/dsh-fleet/ui/components/files.js#L45'), { path: '/home/alice/dsh-fleet/ui/components/files.js', line: 45, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('file:///C:/Users/alice/app.ts#L12'), { path: 'C:/Users/alice/app.ts', line: 12, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('C:%5CUsers%5Calice%5Capp.ts#L12'), { path: 'C:/Users/alice/app.ts', line: 12, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('C:/Users/alice/app.ts:12:4'), { path: 'C:/Users/alice/app.ts', line: 12, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('path%20with%20spaces/foo.js#L10'), { path: 'path with spaces/foo.js', line: 10, endLine: null, anchor: null, isDir: false })
assert.deepEqual(parseFileHref('README.md#operating-it'), { path: 'README.md', line: null, endLine: null, anchor: 'operating-it', isDir: false })
assert.deepEqual(parseFileHref('ui/components/'), { path: 'ui/components', line: null, endLine: null, anchor: null, isDir: true })
assert.deepEqual(parseFileHref('~/dsh-fleet/README.md'), { path: '~/dsh-fleet/README.md', line: null, endLine: null, anchor: null, isDir: false })

// expandHome & resolveWorkspaceTarget
assert.equal(expandHome('~/dsh-fleet/README.md', '/home/alice'), '/home/alice/dsh-fleet/README.md')
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet', { path: 'ui/components/files.js', line: 45, endLine: 60 }, '/home/alice'), {
	path: 'ui/components/files.js', readPath: 'ui/components/files.js', workspacePath: 'ui/components/files.js',
	inWorkspace: true, line: 45, endLine: 60, anchor: null, isDir: false,
})
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet', { path: '/home/alice/dsh-fleet/ui/components/files.js', line: 45 }, '/home/alice'), {
	path: '/home/alice/dsh-fleet/ui/components/files.js', readPath: 'ui/components/files.js', workspacePath: 'ui/components/files.js',
	inWorkspace: true, line: 45, endLine: null, anchor: null, isDir: false,
})
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet', { path: '~/dsh-fleet/README.md' }, '/home/alice'), {
	path: '/home/alice/dsh-fleet/README.md', readPath: 'README.md', workspacePath: 'README.md',
	inWorkspace: true, line: null, endLine: null, anchor: null, isDir: false,
})
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet/ui', { path: '../README.md' }, '/home/alice'), {
	path: '../README.md', readPath: '/home/alice/dsh-fleet/README.md', workspacePath: null,
	inWorkspace: false, line: null, endLine: null, anchor: null, isDir: false,
})
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet', { path: '/etc/hosts' }, '/home/alice'), {
	path: '/etc/hosts', readPath: '/etc/hosts', workspacePath: null,
	inWorkspace: false, line: null, endLine: null, anchor: null, isDir: false,
})
assert.deepEqual(resolveWorkspaceTarget('/home/alice/dsh-fleet', { path: 'ui/components', isDir: true }, '/home/alice'), {
	path: 'ui/components', readPath: 'ui/components', workspacePath: 'ui/components',
	inWorkspace: true, line: null, endLine: null, anchor: null, isDir: true,
})

// ancestorDirs & fallbackReadPaths
assert.deepEqual(ancestorDirs('ui/components/files.js'), ['ui', 'ui/components'])
assert.deepEqual(ancestorDirs('ui/components', true), ['ui', 'ui/components'])
assert.deepEqual(ancestorDirs('README.md'), [])
assert.deepEqual(ancestorDirs('.'), [])
assert.deepEqual(ancestorDirs('/etc/hosts'), [])
assert.deepEqual(fallbackReadPaths('/home/alice/dsh-fleet', '/ui/components/files.js'), ['ui/components/files.js'])
assert.deepEqual(fallbackReadPaths('/home/alice/dsh-fleet', 'dsh-fleet/ui/components/files.js'), ['ui/components/files.js'])
assert.deepEqual(fallbackReadPaths('/home/alice/dsh-fleet', '/home/alice/dsh-fleet/ui/components/files.js'), [])

console.log('workbench tests ok')
