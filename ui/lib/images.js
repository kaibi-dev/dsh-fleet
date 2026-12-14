// Prompt images: composer intake (paste, drop, pick) and durable image display.
// The host owns image bytes. A sent image is a reference ({ attachmentId, mediaType, ... })
// in the session log, read back through session/attachment, which checks that the session
// references it. Nothing here persists images.

/** Image types the host admits on session/prompt. */
export const PROMPT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
/** Host defaults: 20 images per message, 20 MB per image. The hub body limit is 64 MB. */
export const MAX_IMAGES = 20
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_TOTAL_BYTES = 40 * 1024 * 1024

const EXT_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' }

/**
 * The prompt media type of a browser File, or null. Safari and Firefox sometimes report an
 * empty type for pasted or dropped files; fall back to the extension.
 */
export function imageTypeOf(file) {
	if (!file) return null
	const t = String(file.type || '').toLowerCase()
	if (t === 'image/jpg') return 'image/jpeg'
	if (PROMPT_IMAGE_TYPES.includes(t)) return t
	if (t && t !== 'application/octet-stream') return null
	const m = /\.([a-z0-9]+)$/i.exec(String(file.name || ''))
	return (m && EXT_TYPES[m[1].toLowerCase()]) || null
}

/**
 * Files from a paste or drop DataTransfer. Reads both items and files: Chromium fills
 * both, while Safari and Firefox sometimes fill only one of them. Duplicates are dropped.
 */
export function filesFromTransfer(dt) {
	if (!dt) return []
	const out = []
	const seen = new Set()
	const add = (f) => {
		if (!f) return
		const k = f.name + '|' + f.size + '|' + f.type + '|' + (f.lastModified || 0)
		if (seen.has(k)) return
		seen.add(k)
		out.push(f)
	}
	try { for (const it of Array.from(dt.items || [])) if (it && it.kind === 'file') add(it.getAsFile()) } catch {}
	if (!out.length) try { for (const f of Array.from(dt.files || [])) add(f) } catch {}
	return out
}

/** Whether a DataTransfer (during dragover) carries files. */
export function transferHasFiles(dt) {
	if (!dt) return false
	try { if (Array.from(dt.types || []).includes('Files')) return true } catch {}
	try { return Array.from(dt.items || []).some((i) => i && i.kind === 'file') } catch { return false }
}

/**
 * Decide which picked files join the draft. Returns { accept: File[], errors: string[] }.
 * Pure, so it is unit tested; the composer turns errors into toasts.
 */
export function admitImages(files, current = [], limits = {}) {
	const maxN = limits.maxImages ?? MAX_IMAGES
	const maxOne = limits.maxImageBytes ?? MAX_IMAGE_BYTES
	const maxAll = limits.maxTotalBytes ?? MAX_TOTAL_BYTES
	const accept = []
	const errors = []
	let n = current.length
	let total = current.reduce((s, x) => s + (x.size || 0), 0)
	for (const f of files) {
		const type = imageTypeOf(f)
		if (!type) { errors.push((f.name || 'File') + ': only PNG, JPEG, WebP and GIF images can be attached'); continue }
		if (f.size > maxOne) { errors.push((f.name || 'Image') + ' is larger than ' + Math.round(maxOne / 1048576) + ' MB'); continue }
		if (n >= maxN) { errors.push('At most ' + maxN + ' images per message'); break }
		if (total + f.size > maxAll) { errors.push('Images in one message are limited to ' + Math.round(maxAll / 1048576) + ' MB in total'); break }
		accept.push(f)
		n++
		total += f.size
	}
	return { accept, errors: [...new Set(errors)] }
}

/** Base64 of a Blob, without the data: prefix. */
export function blobToBase64(blob) {
	return new Promise((resolve, reject) => {
		const r = new FileReader()
		r.onload = () => { const s = String(r.result || ''); resolve(s.slice(s.indexOf(',') + 1)) }
		r.onerror = () => reject(r.error || new Error('could not read the image'))
		r.readAsDataURL(blob)
	})
}

/** A prompt image part for a draft entry: { mediaType, data, name? }. */
export async function toPromptImage(draft) {
	const data = await blobToBase64(draft.file)
	const out = { mediaType: draft.mediaType, data }
	if (draft.name) out.name = draft.name
	return out
}

/** Image references in DSH content blocks (both the attachment and the legacy flat form). */
export function imageRefsOf(content) {
	const out = []
	for (const b of Array.isArray(content) ? content : []) {
		if (!b || b.type !== 'image') continue
		const a = b.attachment && typeof b.attachment === 'object' ? b.attachment : b
		if (typeof a.attachmentId === 'string' && a.attachmentId) {
			out.push({
				attachmentId: a.attachmentId,
				mediaType: a.mediaType ?? b.mediaType ?? null,
				width: a.width ?? null,
				height: a.height ?? null,
				bytes: a.bytes ?? null,
				name: a.name ?? b.name ?? null,
				originalDimensions: a.originalDimensions ?? null,
			})
		} else if (typeof b.data === 'string' && b.data && typeof b.mediaType === 'string') {
			out.push({ attachmentId: null, inline: 'data:' + b.mediaType + ';base64,' + b.data, mediaType: b.mediaType, width: null, height: null, bytes: null, name: b.name ?? null })
		}
	}
	return out
}

/**
 * Thumbnail box for an image of w x h inside max x max, keeping its aspect ratio,
 * with a floor so a thin strip stays clickable.
 */
export function thumbBox(w, h, max = 240, min = 48) {
	if (!(w > 0) || !(h > 0)) return { width: max, height: Math.round(max * 0.62) }
	const s = Math.min(max / w, max / h, 1)
	return { width: Math.max(min, Math.round(w * s)), height: Math.max(min, Math.round(h * s)) }
}

// ---- durable image cache: machine|attachmentId -> object URL (shared by every view)
const cache = new Map()
const MAX_CACHED = 120

/** Build a DSH 0.2.x ImageAttachmentRef from a parsed image ref, or null if required fields are missing. */
export function attachmentRefOf(ref) {
	if (!ref || typeof ref !== 'object' || typeof ref.attachmentId !== 'string' || !ref.attachmentId) return null
	if (typeof ref.mediaType !== 'string' || !ref.mediaType) return null
	if (typeof ref.bytes !== 'number' || typeof ref.width !== 'number' || typeof ref.height !== 'number') return null
	const out = { attachmentId: ref.attachmentId, mediaType: ref.mediaType, bytes: ref.bytes, width: ref.width, height: ref.height }
	if (typeof ref.name === 'string' && ref.name) out.name = ref.name
	if (ref.originalDimensions && typeof ref.originalDimensions.width === 'number' && typeof ref.originalDimensions.height === 'number') {
		out.originalDimensions = { width: ref.originalDimensions.width, height: ref.originalDimensions.height }
	}
	return out
}

/** Object URL of one durable image, loaded once per tab. read(machineId, sessionId, ref) -> { attachment, data }. */
export function loadImage(read, machineId, sessionId, ref) {
	if (ref.inline) return Promise.resolve(ref.inline)
	const key = machineId + '|' + ref.attachmentId
	let e = cache.get(key)
	if (e) { cache.delete(key); cache.set(key, e); return e }
	e = read(machineId, sessionId, ref).then((v) => {
		if (!v || typeof v.data !== 'string') throw new Error('image unavailable')
		const mt = (v.attachment && v.attachment.mediaType) || ref.mediaType || 'image/png'
		const bin = atob(v.data)
		const bytes = new Uint8Array(bin.length)
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
		return URL.createObjectURL(new Blob([bytes], { type: mt }))
	})
	e.catch(() => { if (cache.get(key) === e) cache.delete(key) })
	cache.set(key, e)
	while (cache.size > MAX_CACHED) {
		const [k, old] = cache.entries().next().value
		cache.delete(k)
		old.then((u) => { if (typeof u === 'string' && u.startsWith('blob:')) URL.revokeObjectURL(u) }, () => {})
	}
	return e
}
