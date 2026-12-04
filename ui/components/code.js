// Code and diff rendering shared by the file viewer, the changes view and tool cards.
//   <CodeView text lang startLine highlight onAnnotate onAskSidechat />
//   <DiffHunks hunks lang mode='unified|split' onAnnotate onAskSidechat />
//   <EditDiff edit />
import { html, useState, useEffect, useMemo, useRef, useLayoutEffect } from '../lib/html.js'
import { linesHtml, langOf, ensureLanguage, languageReady, markRanges } from '../lib/highlight.js'
import { diffTexts, markIntraline, splitRows, splitLines } from '../lib/diff.js'
import { cx } from '../lib/util.js'

export function useHighlighter(lang) {
	const [, bump] = useState(0)
	const ready = languageReady(lang)
	useEffect(() => {
		if (ready) return
		let alive = true
		ensureLanguage(lang).then(() => { if (alive) bump((x) => x + 1) }, () => {})
		return () => { alive = false }
	}, [lang, ready])
	return ready
}

const RENDER_CAP = 4000

function InlineNoteRow({ colSpan, startLine, endLine, onSubmit, onSidechat, onClose }) {
	const [note, setNote] = useState('')
	const inp = useRef(null)
	useEffect(() => { inp.current && inp.current.focus() }, [])
	const range = endLine && endLine !== startLine ? 'L' + startLine + '–L' + endLine : 'L' + startLine
	const send = (target) => {
		if (target === 'sidechat' && onSidechat) onSidechat(note.trim())
		else if (onSubmit) onSubmit(note.trim())
		onClose()
	}
	return html`<tr class="anno-row"><td colSpan=${colSpan}><div class="anno-box">
		<span class="anno-range mono">${range}</span>
		<input ref=${inp} class="input xs grow" placeholder=${'Comment on ' + range + ' (Shift+click another line for range)…'} value=${note}
			onInput=${(e) => setNote(e.currentTarget.value)}
			onKeyDown=${(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send('main') } if (e.key === 'Escape') { e.stopPropagation(); onClose() } }} />
		<button class="btn btn-primary btn-sm" onClick=${() => send('main')}>Add to composer</button>
		${onSidechat && html`<button class="btn btn-default btn-sm" onClick=${() => send('sidechat')}>Side chat</button>`}
		<button class="btn btn-ghost btn-sm" onClick=${onClose}>Cancel</button>
	</div></td></tr>`
}

export function CodeView({ text, lang, startLine = 1, highlight, wrap, cap = RENDER_CAP, onAnnotate, onAskSidechat }) {
	const all = useMemo(() => splitLines(text), [text])
	const hlKey = highlight ? String(highlight) : ''
	const hl = highlight ? new Set(Array.isArray(highlight) ? highlight : [highlight]) : null
	const maxHl = hl && hl.size ? Math.max(...hl) : 0
	const minShown = maxHl >= startLine ? Math.max(cap, (maxHl - startLine) + 200) : cap
	const [shown, setShown] = useState(minShown)
	useEffect(() => { setShown((s) => (s < minShown ? minShown : s)) }, [minShown])
	const [selRange, setSelRange] = useState(null)
	const lines = useMemo(() => (all.length > shown ? all.slice(0, shown) : all), [all, shown])
	const ready = useHighlighter(lang)
	const htmlLines = useMemo(() => linesHtml(lines.join('\n'), ready ? lang : null), [lines, lang, ready])
	const ref = useRef(null)
	useLayoutEffect(() => {
		if (!hl || !ref.current) return
		const row = ref.current.querySelector('[data-ln="' + Math.min(...hl) + '"]')
		if (row) row.scrollIntoView({ block: 'center' })
	}, [hlKey, lines.length > 0])
	const canAnno = !!(onAnnotate || onAskSidechat)
	const clickLine = (n, e) => {
		if (!canAnno) return
		if (e.shiftKey && selRange) setSelRange({ start: Math.min(selRange.start, n), end: Math.max(selRange.start, n) })
		else if (selRange && selRange.start === n && selRange.end === n) setSelRange(null)
		else setSelRange({ start: n, end: n })
	}
	const snippetFor = (r) => all.slice(Math.max(0, r.start - startLine), Math.min(all.length, r.end - startLine + 1)).join('\n')
	return html`<div class=${cx('code', wrap && 'wrap', canAnno && 'annotatable')} ref=${ref}>
		<table class="code-t"><tbody>${lines.map((_, i) => {
			const n = startLine + i
			const inSel = selRange && n >= selRange.start && n <= selRange.end
			const endOfSel = selRange && n === selRange.end
			return [
				html`<tr key=${n} data-ln=${n} class=${cx(hl && hl.has(n) && 'hl', inSel && 'anno-sel')}>
					<td class=${cx('ln', canAnno && 'ln-click')} title=${canAnno ? 'Click to annotate line (Shift+click for range)' : undefined} onClick=${canAnno ? (e) => clickLine(n, e) : undefined}>${n}</td>
					<td class="lc" dangerouslySetInnerHTML=${{ __html: htmlLines[i] || ' ' }}></td>
				</tr>`,
				endOfSel && html`<${InlineNoteRow} key=${'a' + n} colSpan=${2} startLine=${selRange.start} endLine=${selRange.end}
					onSubmit=${onAnnotate ? (note) => onAnnotate({ startLine: selRange.start, endLine: selRange.end, code: snippetFor(selRange), note, lang }) : null}
					onSidechat=${onAskSidechat ? (note) => onAskSidechat({ startLine: selRange.start, endLine: selRange.end, code: snippetFor(selRange), note, lang }) : null}
					onClose=${() => setSelRange(null)} />`,
			]
		})}</tbody></table>
		${all.length > shown && html`<button class="code-more" onClick=${() => setShown(shown + RENDER_CAP * 2)}>Show ${Math.min(RENDER_CAP * 2, all.length - shown).toLocaleString()} more lines (${(all.length - shown).toLocaleString()} hidden)</button>`}
	</div>`
}

export function DiffHunks({ hunks, lang, mode = 'unified', wrap, cap = 3000, onAnnotate, onAskSidechat }) {
	const [expanded, setExpanded] = useState(false)
	const [selDiff, setSelDiff] = useState(null)
	const ready = useHighlighter(lang)
	const total = (hunks || []).reduce((n, h) => n + h.lines.length, 0)
	const rendered = useMemo(() => {
		let budget = expanded ? Infinity : cap
		const out = []
		for (const h of hunks || []) {
			if (budget <= 0) break
			const lines = h.lines.slice(0, budget).map((l) => ({ ...l }))
			budget -= lines.length
			markIntraline(lines)
			const oldL = [], newL = []
			for (const l of lines) { if (l.t !== '+') oldL.push(l.text); if (l.t !== '-') newL.push(l.text) }
			const oh = linesHtml(oldL.join('\n'), ready ? lang : null)
			const nh = linesHtml(newL.join('\n'), ready ? lang : null)
			let oi = 0, ni = 0
			for (const l of lines) {
				let x
				if (l.t === ' ') { x = nh[ni++] ?? ''; oi++ } else if (l.t === '-') x = oh[oi++] ?? ''; else x = nh[ni++] ?? ''
				l.html = l.hl && l.hl.length ? markRanges(x, l.hl) : x
			}
			out.push({ ...h, lines })
		}
		return out
	}, [hunks, expanded, cap, lang, ready])
	if (!hunks || !hunks.length) return html`<div class="diff-empty">No textual changes</div>`
	const sign = (t) => (t === '+' ? '+' : t === '-' ? '−' : ' ')
	const split = mode === 'split'
	const canAnno = !!(onAnnotate || onAskSidechat)
	const pickDiffLine = (hi, idx, e) => {
		if (!canAnno) return
		if (e.shiftKey && selDiff && selDiff.hi === hi) setSelDiff({ hi, startIdx: Math.min(selDiff.startIdx, idx), endIdx: Math.max(selDiff.startIdx, idx) })
		else if (selDiff && selDiff.hi === hi && selDiff.startIdx === idx && selDiff.endIdx === idx) setSelDiff(null)
		else setSelDiff({ hi, startIdx: idx, endIdx: idx })
	}
	const diffPayload = (h, s) => {
		const slice = h.lines.slice(s.startIdx, s.endIdx + 1)
		const nums = slice.map((l) => l.b ?? l.a).filter((x) => x != null)
		const startLine = nums.length ? Math.min(...nums) : h.newStart
		const endLine = nums.length ? Math.max(...nums) : startLine
		const code = slice.map((l) => (l.t === '+' ? '+' : l.t === '-' ? '-' : ' ') + l.text).join('\n')
		return { startLine, endLine, code, lang, isDiff: true }
	}
	return html`<div class=${cx('diff', 'diff-' + mode, wrap && 'wrap', canAnno && 'annotatable')}>
		<table class="diff-t"><tbody>${rendered.map((h, hi) => [
			(hi > 0 || h.oldStart > 1 || h.header) ? html`<tr class="hunk-h" key=${'h' + hi}><td colSpan=${split ? 4 : 3}><span class="hunk-at">@@ −${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@</span>${h.header ? html` <span class="hunk-fn">${h.header}</span>` : null}</td></tr>` : null,
			...(split
				? splitRows(h.lines).map((r, ri) => {
					const idx = r.right ? h.lines.indexOf(r.right) : r.left ? h.lines.indexOf(r.left) : -1
					const inSel = selDiff && selDiff.hi === hi && idx >= selDiff.startIdx && idx <= selDiff.endIdx
					const endOfSel = selDiff && selDiff.hi === hi && idx === selDiff.endIdx
					const p = endOfSel ? diffPayload(h, selDiff) : null
					return [
						html`<tr key=${hi + ':' + ri} class=${cx('drow', inSel && 'anno-sel')}>
							<td class=${cx('ln', r.left && r.left.t === '-' && 'del', canAnno && idx >= 0 && 'ln-click')} onClick=${canAnno && idx >= 0 ? (e) => pickDiffLine(hi, idx, e) : undefined}>${r.left ? r.left.a : ''}</td>
							<td class=${cx('lc', r.left ? (r.left.t === '-' ? 'del' : '') : 'empty')} dangerouslySetInnerHTML=${{ __html: r.left ? r.left.html || ' ' : '' }}></td>
							<td class=${cx('ln', r.right && r.right.t === '+' && 'add', canAnno && idx >= 0 && 'ln-click')} title=${canAnno ? 'Click to annotate line (Shift+click for range)' : undefined} onClick=${canAnno && idx >= 0 ? (e) => pickDiffLine(hi, idx, e) : undefined}>${r.right ? r.right.b : ''}</td>
							<td class=${cx('lc', r.right ? (r.right.t === '+' ? 'add' : '') : 'empty')} dangerouslySetInnerHTML=${{ __html: r.right ? r.right.html || ' ' : '' }}></td>
						</tr>`,
						p && html`<${InlineNoteRow} key=${'da' + hi + ':' + ri} colSpan=${4} startLine=${p.startLine} endLine=${p.endLine}
							onSubmit=${onAnnotate ? (note) => onAnnotate({ ...p, note }) : null}
							onSidechat=${onAskSidechat ? (note) => onAskSidechat({ ...p, note }) : null}
							onClose=${() => setSelDiff(null)} />`,
					]
				})
				: h.lines.map((l, li) => {
					const inSel = selDiff && selDiff.hi === hi && li >= selDiff.startIdx && li <= selDiff.endIdx
					const endOfSel = selDiff && selDiff.hi === hi && li === selDiff.endIdx
					const p = endOfSel ? diffPayload(h, selDiff) : null
					return [
						html`<tr key=${hi + ':' + li} class=${cx('drow', l.t === '+' ? 'add' : l.t === '-' ? 'del' : '', inSel && 'anno-sel')}>
							<td class=${cx('ln', canAnno && 'ln-click')} onClick=${canAnno ? (e) => pickDiffLine(hi, li, e) : undefined}>${l.a ?? ''}</td>
							<td class=${cx('ln', canAnno && 'ln-click')} title=${canAnno ? 'Click to annotate line (Shift+click for range)' : undefined} onClick=${canAnno ? (e) => pickDiffLine(hi, li, e) : undefined}>${l.b ?? ''}</td>
							<td class="lc"><span class="dp">${sign(l.t)}</span><span dangerouslySetInnerHTML=${{ __html: l.html || ' ' }}></span>${l.noEol ? html`<span class="noeol" title="No newline at end of file">no newline</span>` : null}</td>
						</tr>`,
						p && html`<${InlineNoteRow} key=${'da' + hi + ':' + li} colSpan=${3} startLine=${p.startLine} endLine=${p.endLine}
							onSubmit=${onAnnotate ? (note) => onAnnotate({ ...p, note }) : null}
							onSidechat=${onAskSidechat ? (note) => onAskSidechat({ ...p, note }) : null}
							onClose=${() => setSelDiff(null)} />`,
					]
				})),
		])}</tbody></table>
		${!expanded && total > cap && html`<button class="code-more" onClick=${() => setExpanded(true)}>Show all ${total.toLocaleString()} diff lines</button>`}
	</div>`
}

export const DiffStat = ({ additions = 0, deletions = 0, class: k }) => html`<span class=${cx('dstat', k)}>${additions > 0 ? html`<span class="dstat-a">+${additions}</span>` : null}${deletions > 0 ? html`<span class="dstat-d">−${deletions}</span>` : null}${!additions && !deletions ? html`<span class="muted">±0</span>` : null}</span>`

export function EditDiff({ edit, mode = 'unified', lineOffset = 0 }) {
	const lang = langOf(edit.path)
	const d = useMemo(() => edit.oldText == null
		? diffTexts('', edit.newText, { full: true, lineOffset })
		: diffTexts(edit.oldText, edit.newText, { context: 3, lineOffset }), [edit.oldText, edit.newText, lineOffset])
	return html`<${DiffHunks} hunks=${d.hunks} lang=${lang} mode=${mode} cap=${800} />`
}

export function PathLabel({ path, title }) {
	const s = String(path || '')
	const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'))
	return html`<span class="pathl" title=${title || s}>${i >= 0 ? html`<span class="pathl-d">${s.slice(0, i + 1)}</span>` : null}<span class="pathl-b">${i >= 0 ? s.slice(i + 1) : s}</span></span>`
}
