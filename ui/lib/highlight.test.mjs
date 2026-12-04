import assert from 'node:assert/strict'
import { splitHtmlLines, markRanges, langOf, normLang, escapeHtml } from './highlight.js'
assert.deepEqual(splitHtmlLines('<span class="a">x\ny</span>z'), ['<span class="a">x</span>', '<span class="a">y</span>z'])
assert.deepEqual(splitHtmlLines('a\n\nb'), ['a', '', 'b'])
assert.equal(markRanges('<span class="k">let</span> a = 1', [[8, 9]]), '<span class="k">let</span> a = <mark class="dx">1</mark>')
assert.equal(markRanges('a&lt;b', [[1, 2]]), 'a<mark class="dx">&lt;</mark>b')
assert.equal(markRanges('<span>ab</span>cd', [[1, 3]]), '<span>a<mark class="dx">b</mark></span><mark class="dx">c</mark>d')
assert.equal(langOf('/x/Dockerfile'), 'dockerfile'); assert.equal(langOf('a/b.tsx'), 'typescript'); assert.equal(langOf('README'), null); assert.equal(langOf('build.zig'), 'rust')
assert.equal(normLang('ts {1,3}'), 'typescript'); assert.equal(escapeHtml('<a&"'), '&lt;a&amp;&quot;')
console.log('highlight tests ok')
