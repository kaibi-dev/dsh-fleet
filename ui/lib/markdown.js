// Markdown → sanitized HTML. Every rendered string goes through DOMPurify.
//
// Two modes:
//   renderMarkdown(src)                chat messages: no images (a link instead).
//   renderMarkdown(src, { doc: true }) file previews (README.md, docs): headings carry
//                                      data-anchor, relative images become
//                                      <img data-fleet-src> placeholders that the viewer
//                                      resolves through the host (remote images stay links).
// Fenced code carries data-lang so components can highlight it (lib/highlight.js), and
// GFM task items render as check marks.
import { Marked } from 'marked'
import DOMPurify from 'dompurify'
import { parseFileHref } from './paths.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export const slug = (s) => String(s || '').toLowerCase().replace(/<[^>]+>/g, '').replace(/&[a-z#0-9]+;/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s+/g, '-').slice(0, 80)

function fileAnchor(rawHref, innerHtml, title) {
	const parsed = parseFileHref(rawHref)
	if (!parsed) return null
	const tip = title || (parsed.path + (parsed.line ? ':' + parsed.line + (parsed.endLine ? '-' + parsed.endLine : '') : '') + (parsed.anchor ? '#' + parsed.anchor : ''))
	return '<a data-fleet-file="' + esc(rawHref) + '" role="button" tabindex="0" title="' + esc(tip) + '">' + innerHtml + '</a>'
}

function makeMarked(doc) {
	const md = new Marked({ gfm: true, breaks: !doc })
	md.use({
		renderer: {
			link(token) {
				const href = token && token.href
				const inner = token && token.tokens ? this.parser.parseInline(token.tokens) : esc(token && token.text)
				const title = (token && token.title) || ''
				if (!href) return inner
				const fa = fileAnchor(href, inner, title)
				if (fa) return fa
				return '<a href="' + esc(href) + '"' + (title ? ' title="' + esc(title) + '"' : '') + '>' + inner + '</a>'
			},
			image(token) {
				const href = token && token.href
				const text = (token && (token.text || token.title)) || 'image'
				if (!href) return esc(text)
				// Never auto-load remote images (tailnet-only, and a tracking vector).
				if (!doc) {
					const fa = fileAnchor(href, '[image: ' + esc(text) + ']', token && token.title)
					if (fa) return fa
					return '<a href="' + esc(href) + '">[image: ' + esc(text) + ']</a>'
				}
				if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return '<a href="' + esc(href) + '">[image: ' + esc(text) + ']</a>'
				return '<img data-fleet-src="' + esc(href) + '" alt="' + esc(text) + '">'
			},
			code(token) {
				const lang = String((token && token.lang) || '').trim().split(/\s/)[0]
				return '<pre><code' + (lang ? ' data-lang="' + esc(lang) + '"' : '') + '>' + esc(token.text) + '\n</code></pre>\n'
			},
			checkbox(token) {
				return '<span data-check="' + (token && token.checked ? 'on' : 'off') + '"></span> '
			},
			...(doc ? {
				heading(token) {
					const inner = this.parser.parseInline(token.tokens)
					return '<h' + token.depth + ' data-anchor="' + esc(slug(inner)) + '">' + inner + '</h' + token.depth + '>\n'
				},
			} : {}),
		},
	})
	return md
}
const mdChat = makeMarked(false)
const mdDoc = makeMarked(true)

let hooked = false
function hook() {
	if (hooked) return
	hooked = true
	DOMPurify.addHook('afterSanitizeAttributes', (node) => {
		if (node.tagName === 'A') {
			if (node.hasAttribute('data-fleet-file')) return // workspace/file links are handled in-app
			const h = node.getAttribute('href') || ''
			if (h.startsWith('#')) return // in-document anchors are handled by the viewer
			node.setAttribute('target', '_blank')
			node.setAttribute('rel', 'noopener noreferrer nofollow')
		}
	})
}

const FORBID_TAGS = ['style', 'form', 'input', 'button', 'textarea', 'select', 'video', 'audio', 'iframe', 'object', 'embed', 'svg', 'math', 'script', 'link', 'meta', 'base']
const PURIFY_CHAT = { USE_PROFILES: { html: true }, FORBID_TAGS: [...FORBID_TAGS, 'img'], FORBID_ATTR: ['style', 'class', 'id'] }
// Document mode allows <img> but never a src: the viewer sets src to a blob URL it fetched itself.
const PURIFY_DOC = { USE_PROFILES: { html: true }, FORBID_TAGS, FORBID_ATTR: ['style', 'class', 'id', 'src', 'srcset'] }

const caches = { chat: new Map(), doc: new Map() }
export function renderMarkdown(src, { doc = false } = {}) {
	const text = String(src ?? '')
	const cache = doc ? caches.doc : caches.chat
	const hit = cache.get(text)
	if (hit !== undefined) return hit
	hook()
	let out
	try { out = DOMPurify.sanitize((doc ? mdDoc : mdChat).parse(text), doc ? PURIFY_DOC : PURIFY_CHAT) } catch { out = '<pre>' + esc(text) + '</pre>' }
	if (cache.size > (doc ? 40 : 400)) cache.delete(cache.keys().next().value)
	cache.set(text, out)
	return out
}

/** Split leading YAML front matter off a markdown document. */
export function frontMatter(src) {
	const s = String(src || '')
	const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(s)
	if (!m) return { meta: null, body: s }
	const meta = []
	for (const line of m[1].split(/\r?\n/)) {
		const kv = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
		if (kv) meta.push([kv[1], kv[2].replace(/^["']|["']$/g, '')])
	}
	return { meta: meta.length ? meta : null, body: s.slice(m[0].length) }
}
