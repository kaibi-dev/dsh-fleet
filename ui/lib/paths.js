// Pure path and file-kind helpers (no DOM, no view imports; see workbench.test.mjs).

// ------------------------------------------------------------- paths

export const isAbs = (p) => /^(\/|[A-Za-z]:[\\/]|\\\\)/.test(String(p || ''))
export const joinPath = (a, b) => (!a || a === '.' ? b : String(a).replace(/[\\/]+$/, '') + '/' + String(b).replace(/^[\\/]+/, ''))
export const baseName = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || String(p || '')
export const dirName = (p) => { const s = String(p || '').replace(/[\\/]+$/, ''); const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return i < 0 ? '' : i === 0 ? '/' : s.slice(0, i) }
export const extOf = (p) => { const b = baseName(p).toLowerCase(); const i = b.lastIndexOf('.'); return i <= 0 ? '' : b.slice(i + 1) }

/** Normalize a/./b/../c (POSIX-style; keeps a drive or leading slash). */
export function normPath(p) {
	const s = String(p || '').replace(/\\/g, '/')
	const lead = /^[A-Za-z]:\//.test(s) ? s.slice(0, 3) : s.startsWith('/') ? '/' : ''
	const out = []
	for (const part of s.slice(lead.length).split('/')) {
		if (!part || part === '.') continue
		if (part === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!lead) out.push('..') }
		else out.push(part)
	}
	return lead + out.join('/')
}

/** Display a path relative to root when inside it. */
export function relTo(root, p) {
	if (!root || !p) return p || ''
	const r = normPath(root).replace(/\/$/, '')
	const n = normPath(p)
	if (!isAbs(n)) return n || '.'
	const rCmp = /^[A-Za-z]:\//.test(r) ? r[0].toLowerCase() + r.slice(1) : r
	const nCmp = /^[A-Za-z]:\//.test(n) ? n[0].toLowerCase() + n.slice(1) : n
	if (nCmp === rCmp) return '.'
	return nCmp.startsWith(rCmp + '/') ? n.slice(r.length + 1) : n
}

/** Resolve a relative markdown link/image against the document's directory. */
export function resolveRelative(docPath, href) {
	const h = String(href || '').split('#')[0].split('?')[0]
	if (!h) return null
	try { return normPath(isAbs(h) ? h : joinPath(dirName(docPath), decodeURIComponent(h))) } catch { return normPath(joinPath(dirName(docPath), h)) }
}

function safeDecode(s) {
	try { return decodeURIComponent(s) } catch { return s }
}

/** Parse line spec like "L24", "L24-L30", "L24-30", "L24C5-L30C10", "24", "24-30", "24:5". */
export function parseLineSpec(spec, { allowBare = true } = {}) {
	const s = String(spec || '').trim()
	if (!s) return null
	// #L24, #L24-L30, #L24-30, #L24C5-L30C12, #L24–L30
	let m = /^L(\d+)(?:C\d+)?(?:\s*[-–]\s*L?(\d+)(?:C\d+)?)?$/i.exec(s)
	if (m) {
		const a = parseInt(m[1], 10)
		const b = m[2] ? parseInt(m[2], 10) : null
		if (a < 1) return null
		return b && b > a ? { line: a, endLine: b } : { line: a, endLine: null }
	}
	if (!allowBare) return null
	// 24, 24:10, 24-30, 24–30
	m = /^(\d+)(?::(\d+)|(?:\s*[-–]\s*(\d+)))?$/.exec(s)
	if (m) {
		const a = parseInt(m[1], 10)
		const b = m[3] ? parseInt(m[3], 10) : null
		if (a < 1) return null
		return b && b > a ? { line: a, endLine: b } : { line: a, endLine: null }
	}
	return null
}

/** Convert (line, endLine) into CodeView's highlight prop (number or capped array). */
export function highlightLines(line, endLine) {
	const a = Number(line)
	if (!Number.isInteger(a) || a < 1) return null
	const b = Number(endLine)
	if (!Number.isInteger(b) || b <= a) return a
	const end = Math.min(b, a + 500)
	const out = []
	for (let i = a; i <= end; i++) out.push(i)
	return out
}

const NON_FILE_SCHEMES = /^(?:mailto|tel|sms|callto|cid|xmpp|matrix|javascript|vbscript|data|blob|about):/i

/**
 * Classify and parse a markdown link href as a workspace/host file or directory link.
 * Returns null for web URLs, external URI schemes, protocol-relative URLs, and pure #anchors.
 */
export function parseFileHref(rawHref) {
	let raw = String(rawHref ?? '').trim()
	if (!raw || raw.startsWith('#') || raw.startsWith('//')) return null
	if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim()
	if (!raw) return null

	let fromFileUrl = false
	if (/^file:\/\//i.test(raw)) {
		fromFileUrl = true
		raw = raw.slice(7)
		if (/^localhost\//i.test(raw)) raw = raw.slice(9)
	} else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || NON_FILE_SCHEMES.test(raw)) {
		return null
	}

	let hash = ''
	const hi = raw.indexOf('#')
	if (hi >= 0) { hash = raw.slice(hi + 1); raw = raw.slice(0, hi) }
	const qi = raw.indexOf('?')
	if (qi >= 0) raw = raw.slice(0, qi)

	let p = safeDecode(raw).trim()
	if (!p) return null

	// file:///C:/Users/... or file:///C|/Users/...
	if (fromFileUrl && /^\/[A-Za-z][:|\x7c][\\/]/.test(p)) {
		p = p[1] + ':' + p.slice(3)
	}

	const winDrive = /^[A-Za-z]:[\\/]/.test(p)
	if (!fromFileUrl && !winDrive) {
		// Reject unknown URI schemes (scheme:...) unless it's a bare filename with :line suffix (foo.js:45)
		const colonIdx = p.indexOf(':')
		const slashIdx = p.search(/[\\/]/)
		if (colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx)) {
			if (!/^[^/\\]+:\d+(?::\d+|[-–]\d+)?$/.test(p)) {
				if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return null
			}
		}
	}

	let line = null
	let endLine = null
	let anchor = null

	// Extract trailing :line, :line:col, :line-endLine from path (never touching Windows drive C:)
	const lineStart = winDrive ? 2 : 0
	const tailMatch = /:(\d+(?::\d+|[-–]\d+)?)$/.exec(p.slice(lineStart))
	if (tailMatch) {
		const spec = parseLineSpec(tailMatch[1], { allowBare: true })
		if (spec) {
			line = spec.line
			endLine = spec.endLine
			p = p.slice(0, p.length - tailMatch[0].length)
		}
	}

	if (hash) {
		const decHash = safeDecode(hash)
		const spec = parseLineSpec(decHash, { allowBare: true })
		if (spec) {
			line = spec.line
			endLine = spec.endLine
		} else {
			anchor = decHash
		}
	}

	const isRoot = p === '/' || /^[A-Za-z]:[\\/]?$/.test(p)
	const isDir = !isRoot && /[\\/]$/.test(p)
	const norm = normPath(p)
	if (!norm) return null
	return { path: norm, line, endLine, anchor, isDir }
}

/** Expand a leading ~/ using home when available. */
export function expandHome(p, home) {
	const s = String(p || '')
	if (!home) return s
	if (s === '~') return normPath(home)
	if (s.startsWith('~/') || s.startsWith('~\\')) return normPath(joinPath(home, s.slice(2)))
	return s
}

/**
 * Scope a file/directory target against the session workspace cwd (and optional home dir).
 * Returns { path, readPath, workspacePath, inWorkspace, line, endLine, anchor, isDir }.
 */
export function resolveWorkspaceTarget(cwd, rawTarget, home) {
	if (!rawTarget) return null
	const t = typeof rawTarget === 'string' ? { path: rawTarget } : rawTarget
	const rawPath = expandHome(t.path, home)
	if (!rawPath) return null
	const norm = normPath(rawPath)
	const root = cwd ? normPath(cwd).replace(/\/$/, '') : ''
	let inWorkspace = false
	let workspacePath = null
	let readPath = norm

	if (root) {
		const full = isAbs(norm) ? norm : normPath(joinPath(root, norm))
		const rel = relTo(root, full)
		if (rel === '.' || (!isAbs(rel) && rel !== '..' && !rel.startsWith('../'))) {
			inWorkspace = true
			workspacePath = rel
			readPath = rel
		} else {
			inWorkspace = false
			workspacePath = null
			readPath = full
		}
	} else {
		inWorkspace = !isAbs(norm) && norm !== '..' && !norm.startsWith('../')
		workspacePath = inWorkspace ? norm : null
		readPath = norm
	}

	return {
		path: norm,
		readPath,
		workspacePath,
		inWorkspace,
		line: t.line || null,
		endLine: t.endLine || null,
		anchor: t.anchor || null,
		isDir: !!t.isDir || workspacePath === '.',
	}
}

/** Ancestor workspace directory keys for a workspace-relative path (e.g. "ui/components/files.js" -> ["ui", "ui/components"]). */
export function ancestorDirs(relPath, includeSelf = false) {
	if (!relPath || relPath === '.' || isAbs(relPath)) return []
	const parts = normPath(relPath).split('/').filter((s) => s && s !== '.')
	if (!parts.length || parts[0] === '..') return []
	const limit = includeSelf ? parts.length : parts.length - 1
	const out = []
	for (let i = 0; i < limit; i++) out.push(parts.slice(0, i + 1).join('/'))
	return out
}

/** Candidate workspace-relative fallback paths when an initial read returns workspace-file/not-found. */
export function fallbackReadPaths(cwd, path) {
	const out = []
	const norm = normPath(path)
	if (!norm) return out
	// Mistaken leading slash on a workspace-relative path: "/ui/components/files.js" -> "ui/components/files.js"
	if (norm.startsWith('/') && (!cwd || !norm.startsWith(normPath(cwd).replace(/\/$/, '') + '/'))) {
		const stripped = norm.replace(/^\/+/, '')
		if (stripped) out.push(stripped)
	}
	// Workspace folder name duplicated as prefix: "dsh-fleet/ui/components/files.js" -> "ui/components/files.js"
	if (cwd && !isAbs(norm)) {
		const base = baseName(cwd)
		if (base && norm.startsWith(base + '/')) {
			const stripped = norm.slice(base.length + 1)
			if (stripped) out.push(stripped)
		}
	}
	return out
}

// ------------------------------------------------------------- kinds

const IMAGE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' }
const BINARY = new Set(['pdf', 'zip', 'gz', 'tgz', 'zst', 'xz', 'bz2', '7z', 'rar', 'tar', 'jar', 'wasm', 'so', 'dylib', 'dll', 'exe', 'bin', 'o', 'a', 'class', 'pyc', 'node', 'sqlite', 'db', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'mp3', 'mp4', 'mov', 'webm', 'wav', 'ogg', 'flac', 'psd', 'heic', 'dmg', 'iso'])
export const imageMime = (p) => IMAGE[extOf(p)] || null
export const isMarkdown = (p) => /^(md|markdown|mdx|mdown|mkd)$/.test(extOf(p))
export const isBinaryName = (p) => BINARY.has(extOf(p))
