// Image UI: durable prompt/tool images (thumbnails + zoomable viewer) and composer drafts.
import { html, useState, useEffect, useRef, createContext, useContext } from '../lib/html.js'
import { Icon, Spinner } from './ui.js'
import { cx, fmtBytes } from '../lib/util.js'
import { loadImage, thumbBox } from '../lib/images.js'
import * as A from '../lib/actions.js'

/** The session whose images a transcript shows: { machineId, sessionId } or null (no loader). */
export const ImageScope = createContext(null)

function useImageUrl(scope, ref) {
	const [st, setSt] = useState(() => (ref.inline ? { url: ref.inline } : { loading: true }))
	const [n, setN] = useState(0)
	useEffect(() => {
		if (ref.inline) { setSt({ url: ref.inline }); return }
		if (!scope) { setSt({ error: 'unavailable' }); return }
		let alive = true
		setSt({ loading: true })
		loadImage(A.readAttachment, scope.machineId, scope.sessionId, ref).then(
			(url) => { if (alive) setSt({ url }) },
			(e) => { if (alive) setSt({ error: (e && e.message) || 'could not load' }) },
		)
		return () => { alive = false }
	}, [scope && scope.machineId, scope && scope.sessionId, ref.attachmentId, ref.inline, n])
	return [st, () => setN((x) => x + 1)]
}

function Thumb({ scope, img, max, onOpen }) {
	const [st, retry] = useImageUrl(scope, img)
	const box = thumbBox(img.width, img.height, max)
	const label = img.name || 'image'
	const meta = [img.width && img.height ? img.width + '×' + img.height : null, img.bytes ? fmtBytes(img.bytes) : null].filter(Boolean).join(' · ')
	if (st.error) return html`<button type="button" class="img-thumb err" style=${{ width: box.width + 'px', height: Math.max(56, box.height) + 'px' }} onClick=${(e) => { e.stopPropagation(); retry() }} title=${'Image failed to load (' + st.error + '). Click to retry.'}>
		<${Icon} name="image" size=${16} /><span>Retry</span>
	</button>`
	return html`<button type="button" class=${cx('img-thumb', st.loading && 'loading')} style=${{ width: box.width + 'px', height: box.height + 'px' }} disabled=${!st.url}
		onClick=${(e) => { e.stopPropagation(); st.url && onOpen(st.url) }} title=${label + (meta ? ' · ' + meta : '') + ' — click to view'} aria-label=${label + ', click to view full size'}>
		${st.url ? html`<img src=${st.url} alt=${label} draggable="false" />` : html`<${Spinner} size=${14} />`}
	</button>`
}

/** A row of image thumbnails; click one to open the viewer. */
export function ImageGallery({ images, align = 'start', max = 240, class: k }) {
	const scope = useContext(ImageScope)
	const [view, setView] = useState(null)
	if (!images || !images.length) return null
	const m = images.length > 1 ? Math.min(max, 160) : max
	return html`<div class=${cx('img-gallery', 'align-' + align, k)}>
		${images.map((img, i) => html`<${Thumb} key=${img.attachmentId || i} scope=${scope} img=${img} max=${m} onOpen=${(url) => setView({ i, url })} />`)}
		${view && html`<${ImageViewer} scope=${scope} images=${images} index=${view.i} first=${view.url} onClose=${() => setView(null)} />`}
	</div>`
}

/** Full-screen viewer: fit / 1:1 zoom (click, wheel, pinch), pan, arrows between images, Esc closes. */
export function ImageViewer({ scope, images, index: start, first, onClose }) {
	const [index, setIndex] = useState(start)
	const img = images[index]
	const [st] = useImageUrl(scope, index === start && first ? { ...img, inline: first } : img)
	const [zoom, setZoom] = useState(null) // null = fit
	const [pan, setPan] = useState({ x: 0, y: 0 })
	const drag = useRef(null)
	const stage = useRef(null)
	const pointers = useRef(new Map())
	const pinch = useRef(null)
	useEffect(() => { setZoom(null); setPan({ x: 0, y: 0 }) }, [index])
	useEffect(() => {
		const onKey = (e) => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
			else if (e.key === 'ArrowRight' && images.length > 1) setIndex((i) => (i + 1) % images.length)
			else if (e.key === 'ArrowLeft' && images.length > 1) setIndex((i) => (i - 1 + images.length) % images.length)
			else if (e.key === '0') { setZoom(null); setPan({ x: 0, y: 0 }) }
			else if (e.key === '1') setZoom(1)
		}
		window.addEventListener('keydown', onKey, true)
		const prev = document.body.style.overflow
		document.body.style.overflow = 'hidden'
		return () => { window.removeEventListener('keydown', onKey, true); document.body.style.overflow = prev }
	}, [images.length])
	const fitScale = () => {
		const el = stage.current
		if (!el || !(img.width > 0) || !(img.height > 0)) return 1
		return Math.min(1, (el.clientWidth - 32) / img.width, (el.clientHeight - 32) / img.height)
	}
	const scale = zoom ?? null
	const setScale = (z, cx0, cy0) => {
		const base = zoom ?? fitScale()
		const nz = Math.min(8, Math.max(0.05, z))
		if (cx0 !== undefined && stage.current) {
			const r = stage.current.getBoundingClientRect()
			const ox = cx0 - r.left - r.width / 2
			const oy = cy0 - r.top - r.height / 2
			setPan((p) => ({ x: ox - ((ox - p.x) * nz) / base, y: oy - ((oy - p.y) * nz) / base }))
		}
		setZoom(nz)
	}
	const onWheel = (e) => {
		e.preventDefault()
		const base = zoom ?? fitScale()
		setScale(base * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), e.clientX, e.clientY)
	}
	const onDown = (e) => {
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()]
			pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), z: zoom ?? fitScale() }
			drag.current = null
		} else drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y, moved: false, onImage: e.target instanceof HTMLImageElement }
		try { e.currentTarget.setPointerCapture(e.pointerId) } catch {}
	}
	const onMove = (e) => {
		if (!pointers.current.has(e.pointerId)) return
		pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
		if (pinch.current && pointers.current.size === 2) {
			const [a, b] = [...pointers.current.values()]
			const d = Math.hypot(a.x - b.x, a.y - b.y)
			setScale((pinch.current.z * d) / pinch.current.d, (a.x + b.x) / 2, (a.y + b.y) / 2)
			return
		}
		const d = drag.current
		if (!d) return
		const dx = e.clientX - d.x
		const dy = e.clientY - d.y
		if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true
		if (zoom != null) setPan({ x: d.px + dx, y: d.py + dy })
	}
	const onUp = (e) => {
		pointers.current.delete(e.pointerId)
		if (pointers.current.size < 2) pinch.current = null
		const d = drag.current
		drag.current = null
		if (!d || d.moved || (e.pointerType === 'touch' && pointers.current.size)) return
		// pointer capture retargets pointerup to the stage, so use the pointerdown target
		if (!d.onImage) { onClose(); return }
		// click on the image toggles fit <-> actual size at the click point
		if (zoom == null) setScale(1, e.clientX, e.clientY)
		else { setZoom(null); setPan({ x: 0, y: 0 }) }
	}
	const pct = Math.round((zoom ?? fitScale()) * 100)
	const download = () => { if (!st.url) return; const a = document.createElement('a'); a.href = st.url; a.download = img.name || 'image'; document.body.appendChild(a); a.click(); a.remove() }
	const style = zoom == null
		? { maxWidth: 'calc(100% - 32px)', maxHeight: 'calc(100% - 32px)' }
		: { width: (img.width ? img.width * zoom : undefined) + 'px', maxWidth: 'none', maxHeight: 'none', transform: 'translate(' + pan.x + 'px,' + pan.y + 'px)' }
	if (zoom != null && !img.width) { style.width = undefined; style.transform += ' scale(' + zoom + ')' }
	return html`<div class="img-viewer" role="dialog" aria-modal="true" aria-label=${img.name || 'Image'}>
		<div class="img-viewer-bar" onPointerDown=${(e) => e.stopPropagation()}>
			<span class="img-viewer-title">${img.name || 'Image'}${img.width && img.height ? html`<span class="muted"> · ${img.width}×${img.height}</span>` : ''}${images.length > 1 ? html`<span class="muted"> · ${index + 1}/${images.length}</span>` : ''}</span>
			<span class="grow"></span>
			<button type="button" class="img-vbtn" title="Zoom out" onClick=${() => setScale((zoom ?? fitScale()) / 1.5)}>−</button>
			<button type="button" class="img-vbtn pct" title="Fit (0) / actual size (1)" onClick=${() => (zoom == null ? setZoom(1) : (setZoom(null), setPan({ x: 0, y: 0 })))}>${zoom == null ? 'Fit ' + pct + '%' : pct + '%'}</button>
			<button type="button" class="img-vbtn" title="Zoom in" onClick=${() => setScale((zoom ?? fitScale()) * 1.5)}>+</button>
			<button type="button" class="img-vbtn" title="Download" onClick=${download} disabled=${!st.url}><${Icon} name="download" size=${15} /></button>
			<button type="button" class="img-vbtn" title="Close (Esc)" onClick=${onClose}><${Icon} name="x" size=${16} /></button>
		</div>
		<div ref=${stage} class=${cx('img-viewer-stage', zoom != null && 'zoomed')} onWheel=${onWheel} onPointerDown=${onDown} onPointerMove=${onMove} onPointerUp=${onUp} onPointerCancel=${onUp}>
			${st.url ? html`<img src=${st.url} alt=${img.name || 'image'} style=${style} draggable="false" />` : st.error ? html`<div class="img-viewer-msg">Image failed to load: ${st.error}</div>` : html`<${Spinner} />`}
			${images.length > 1 && html`<button type="button" class="img-nav prev" title="Previous (←)" onPointerDown=${(e) => e.stopPropagation()} onClick=${() => setIndex((i) => (i - 1 + images.length) % images.length)}><${Icon} name="chevR" size=${20} /></button>
				<button type="button" class="img-nav next" title="Next (→)" onPointerDown=${(e) => e.stopPropagation()} onClick=${() => setIndex((i) => (i + 1) % images.length)}><${Icon} name="chevR" size=${20} /></button>`}
		</div>
	</div>`
}

/** Composer draft thumbnails with remove buttons; click a thumbnail to preview it. */
export function DraftImages({ drafts, onRemove, disabled }) {
	const [view, setView] = useState(null)
	if (!drafts.length) return null
	const imgs = drafts.map((d) => ({ attachmentId: null, inline: d.url, name: d.name, width: d.width, height: d.height, bytes: d.size }))
	return html`<div class="draft-images">
		${drafts.map((d, i) => html`<div key=${d.id} class="draft-img" title=${(d.name || 'image') + ' · ' + fmtBytes(d.size)}>
			<button type="button" class="draft-img-open" onClick=${() => setView(i)} aria-label=${'Preview ' + (d.name || 'image')}><img src=${d.url} alt=${d.name || 'image'} draggable="false" /></button>
			<button type="button" class="draft-img-x" disabled=${disabled} onClick=${() => onRemove(d.id)} aria-label=${'Remove ' + (d.name || 'image')} title="Remove"><${Icon} name="x" size=${11} /></button>
		</div>`)}
		${view != null && html`<${ImageViewer} scope=${null} images=${imgs} index=${view} first=${imgs[view].inline} onClose=${() => setView(null)} />`}
	</div>`
}
