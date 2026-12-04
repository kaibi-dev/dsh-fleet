// Document-mode markdown (README.md, docs, plans): highlighted code blocks, anchors,
// task checks, front matter, and relative images loaded through the host's workspace
// file API (never from the network).
import { html, useEffect, useMemo, useRef } from '../lib/html.js'
import { renderMarkdown, frontMatter } from '../lib/markdown.js'
import { highlightCodeIn } from '../lib/highlight.js'
import { fileBlobUrl, resolveRelative, parseFileHref, isAbs, imageMime, isMarkdown } from '../lib/workbench.js'
import { cx } from '../lib/util.js'

export function MarkdownDoc({ text, machineId, sessionId, path, anchor, onOpenPath, class: k }) {
	const { meta, body } = useMemo(() => frontMatter(text), [text])
	const out = useMemo(() => renderMarkdown(body, { doc: true }), [body])
	const ref = useRef(null)
	useEffect(() => {
		const root = ref.current
		if (!root) return
		highlightCodeIn(root)
		root.querySelectorAll('[data-check]').forEach((el) => el.classList.add('md-check'))
		for (const img of root.querySelectorAll('img[data-fleet-src]')) {
			const target = resolveRelative(path, img.getAttribute('data-fleet-src'))
			const mime = target && imageMime(target)
			if (!target || !mime || !machineId || !sessionId) { img.replaceWith(Object.assign(document.createElement('span'), { className: 'md-img-missing', textContent: '[image: ' + (img.alt || img.getAttribute('data-fleet-src')) + ']' })); continue }
			img.classList.add('md-img', 'loading')
			fileBlobUrl(machineId, sessionId, target, mime).then((b) => { if (img.isConnected) { img.src = b.url; img.classList.remove('loading') } }, () => { img.classList.remove('loading'); img.classList.add('broken'); img.title = 'Could not load ' + target })
		}
		for (const h of root.querySelectorAll('[data-anchor]')) h.id = 'md-' + h.getAttribute('data-anchor')
		if (anchor) {
			const el = root.querySelector('#md-' + CSS.escape(String(anchor).toLowerCase()))
			if (el) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
		}
	}, [out, machineId, sessionId, path, anchor])
	const activate = (el, e) => {
		const a = el && el.closest && el.closest('a')
		if (!a) return
		const fileHref = a.getAttribute('data-fleet-file')
		if (fileHref && onOpenPath) {
			e.preventDefault()
			const parsed = parseFileHref(fileHref)
			if (!parsed) return
			const target = (isAbs(parsed.path) || parsed.path.startsWith('~/') || parsed.path === '~')
				? parsed.path
				: resolveRelative(path, parsed.path)
			if (target) onOpenPath({ path: target, line: parsed.line, endLine: parsed.endLine, anchor: parsed.anchor, isDir: parsed.isDir })
			return
		}
		const href = a.getAttribute('href') || ''
		if (href.startsWith('#')) {
			e.preventDefault()
			const el2 = ref.current && ref.current.querySelector('#md-' + CSS.escape(href.slice(1).toLowerCase()))
			if (el2) el2.scrollIntoView({ block: 'start', behavior: 'smooth' })
			return
		}
		// relative links to other files open inside the viewer
		if (onOpenPath && href && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) {
			e.preventDefault()
			const parsed = parseFileHref(href)
			const target = resolveRelative(path, parsed ? parsed.path : href)
			if (target) onOpenPath({ path: target, line: parsed && parsed.line, endLine: parsed && parsed.endLine, anchor: parsed && parsed.anchor, isDir: !!(parsed && parsed.isDir) })
		}
	}
	const onClick = (e) => activate(e.target, e)
	const onKeyDown = (e) => { if (e.key === 'Enter' || e.key === ' ') activate(e.target, e) }
	return html`<div class=${cx('md md-doc', k)} ref=${ref} onClick=${onClick} onKeyDown=${onKeyDown}>
		${meta && html`<table class="md-front"><tbody>${meta.map(([k2, v]) => html`<tr key=${k2}><th>${k2}</th><td>${v}</td></tr>`)}</tbody></table>`}
		<div dangerouslySetInnerHTML=${{ __html: out }}></div>
	</div>`
}

export { isMarkdown }
