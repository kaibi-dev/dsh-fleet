// Syntax highlighting (highlight.js, lazy-loaded) shared by the file viewer, diffs and
// markdown code blocks. Output is hljs HTML (escaped text + <span class="hljs-*">), split
// per line so line-numbered views and diffs can render it row by row.
// Pure module (no view imports) so node tests can load it; the React-style hook lives in components/code.js.

let hljsP = null
let hljs = null
const extraLoaded = new Map()

// Languages not in the vendored common bundle, loaded on first use.
const EXTRA = new Set(['dockerfile', 'powershell', 'protobuf', 'nix', 'elixir', 'haskell', 'scala', 'dart', 'nginx', 'cmake', 'latex', 'clojure', 'erlang', 'ocaml', 'julia', 'groovy', 'vim', 'dos', 'apache', 'properties'])

const EXT = {
	js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
	json: 'json', jsonc: 'json', json5: 'json', jsonl: 'json', ndjson: 'json', webmanifest: 'json', har: 'json',
	py: 'python', pyi: 'python', rb: 'ruby', rs: 'rust', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin', swift: 'swift', m: 'objectivec', mm: 'objectivec',
	c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', cs: 'csharp', php: 'php', pl: 'perl', pm: 'perl', lua: 'lua', r: 'r',
	sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash', ksh: 'bash', envrc: 'bash', ps1: 'powershell', psm1: 'powershell', bat: 'dos', cmd: 'dos',
	html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', plist: 'xml', vue: 'xml', svelte: 'xml', xhtml: 'xml',
	css: 'css', scss: 'scss', less: 'less', md: 'markdown', markdown: 'markdown', mdx: 'markdown',
	yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'properties', env: 'bash',
	sql: 'sql', graphql: 'graphql', gql: 'graphql', diff: 'diff', patch: 'diff', mk: 'makefile', mak: 'makefile',
	vb: 'vbnet', wat: 'wasm', proto: 'protobuf', nix: 'nix', ex: 'elixir', exs: 'elixir', hs: 'haskell', scala: 'scala', sc: 'scala', dart: 'dart',
	cmake: 'cmake', tex: 'latex', clj: 'clojure', cljs: 'clojure', edn: 'clojure', erl: 'erlang', ml: 'ocaml', mli: 'ocaml', jl: 'julia', groovy: 'groovy', gradle: 'groovy', vim: 'vim',
	zig: 'rust', zon: 'rust', txt: 'plaintext', log: 'plaintext', csv: 'plaintext', tsv: 'plaintext', lock: 'plaintext',
}
const NAMES = {
	dockerfile: 'dockerfile', containerfile: 'dockerfile', makefile: 'makefile', gnumakefile: 'makefile', 'cmakelists.txt': 'cmake', gemfile: 'ruby', rakefile: 'ruby',
	'.bashrc': 'bash', '.zshrc': 'bash', '.profile': 'bash', '.bash_profile': 'bash', '.gitconfig': 'ini', '.editorconfig': 'ini', '.npmrc': 'ini', 'nginx.conf': 'nginx',
	'.gitignore': 'bash', '.dockerignore': 'bash', '.env': 'bash', 'go.mod': 'go', 'go.sum': 'plaintext', 'package-lock.json': 'json', 'bun.lock': 'json',
}
const ALIAS = { js: 'javascript', ts: 'typescript', py: 'python', rb: 'ruby', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', yml: 'yaml', html: 'xml', md: 'markdown', rs: 'rust', golang: 'go', 'c++': 'cpp', 'c#': 'csharp', cs: 'csharp', jsonc: 'json', json5: 'json', ps: 'powershell', pwsh: 'powershell', docker: 'dockerfile', tf: 'ini', hcl: 'ini', zig: 'rust', text: 'plaintext', txt: 'plaintext', plain: 'plaintext', jsx: 'javascript', tsx: 'typescript', kt: 'kotlin', toml: 'ini', proto: 'protobuf' }

/** highlight.js language id for a file path, or null. */
export function langOf(path) {
	const base = String(path || '').split(/[\\/]/).pop().toLowerCase()
	if (NAMES[base]) return NAMES[base]
	if (base.startsWith('dockerfile')) return 'dockerfile'
	if (base.startsWith('.env')) return 'bash'
	const dot = base.lastIndexOf('.')
	if (dot < 0) return null
	return EXT[base.slice(dot + 1)] || null
}

/** Normalize a fenced-code info string to a highlight.js id. */
export function normLang(lang) {
	const l = String(lang || '').trim().split(/[\s{]/)[0].toLowerCase()
	if (!l) return null
	return ALIAS[l] || l
}

export function loadHljs() {
	if (!hljsP) hljsP = import('../vendor/highlight.mjs').then((m) => { hljs = m.default; return hljs })
	return hljsP
}
export const hljsReady = () => hljs

async function ensureLang(lang) {
	const h = await loadHljs()
	if (!lang || h.getLanguage(lang)) return h
	if (EXTRA.has(lang)) {
		if (!extraLoaded.has(lang)) extraLoaded.set(lang, import('../vendor/hljs-lang/' + lang + '.mjs').then((m) => { h.registerLanguage(lang, m.default) }).catch(() => {}))
		await extraLoaded.get(lang)
	}
	return h
}

export const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

const MAX_HL = 400_000

/** Highlight text synchronously once hljs (and the language) are loaded; null otherwise. */
export function highlightSync(text, lang) {
	if (!hljs || !lang || lang === 'plaintext' || text.length > MAX_HL || !hljs.getLanguage(lang)) return null
	try { return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value } catch { return null }
}

/** Split highlighted HTML into per-line HTML strings, closing and reopening spans at newlines. */
export function splitHtmlLines(htmlText) {
	const out = []
	const stack = []
	let cur = ''
	const re = /(<span[^>]*>)|(<\/span>)|(\n)|([^<\n]+)/g
	let m
	while ((m = re.exec(htmlText))) {
		if (m[1]) { stack.push(m[1]); cur += m[1] }
		else if (m[2]) { stack.pop(); cur += m[2] }
		else if (m[3]) { cur += '</span>'.repeat(stack.length); out.push(cur); cur = stack.join('') }
		else cur += m[4]
	}
	out.push(cur)
	return out
}

/** Per-line HTML for a text: highlighted when possible, escaped otherwise. */
export function linesHtml(text, lang) {
	const h = highlightSync(text, lang)
	if (h != null) return splitHtmlLines(h)
	return String(text).split('\n').map(escapeHtml)
}

/**
 * Wrap character ranges of a line's HTML in <mark class="dx">, across span boundaries.
 * ranges are [start, end) offsets into the line's plain text.
 */
export function markRanges(lineHtml, ranges, cls = 'dx') {
	if (!ranges || !ranges.length) return lineHtml
	let out = ''
	let pos = 0
	let ri = 0
	let open = false
	const re = /(<[^>]+>)|(&[a-z#0-9]+;)|([^<&])/gi
	let m
	const openM = '<mark class="' + cls + '">'
	while ((m = re.exec(lineHtml))) {
		if (m[1]) { if (open) out += '</mark>' + m[1] + openM; else out += m[1]; continue }
		while (ri < ranges.length && pos >= ranges[ri][1]) { if (open) { out += '</mark>'; open = false } ri++ }
		if (!open && ri < ranges.length && pos >= ranges[ri][0]) { out += openM; open = true }
		out += m[2] || m[3]
		pos++
	}
	if (open) out += '</mark>'
	return out.replace(/<mark class="[^"]*"><\/mark>/g, '')
}

/** Load hljs and a language. */
export const ensureLanguage = (lang) => ensureLang(lang)
/** True when hljs and the language are ready for highlightSync. */
export const languageReady = (lang) => !!(hljs && (!lang || hljs.getLanguage(lang)))

/** Highlight every <pre><code data-lang> under a root element (markdown output). */
export async function highlightCodeIn(root) {
	if (!root) return
	const blocks = root.querySelectorAll('pre > code')
	if (!blocks.length) return
	for (const el of blocks) {
		if (el.dataset.hl === '1') continue
		const lang = normLang(el.dataset.lang)
		if (!lang) continue
		const h = await ensureLang(lang)
		if (!el.isConnected || !h.getLanguage(lang)) continue
		const text = el.textContent || ''
		if (text.length > MAX_HL) continue
		try { el.innerHTML = h.highlight(text, { language: lang, ignoreIllegals: true }).value; el.dataset.hl = '1'; el.classList.add('hljs') } catch {}
	}
}