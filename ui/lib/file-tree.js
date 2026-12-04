// Pure file-tree filtering and BFS crawl helpers for <FilesPane> (no DOM deps).
import { normPath } from './paths.js'

export const HIDDEN = new Set([
	'.git', 'node_modules', '.zig-cache', 'zig-out', '__pycache__',
	'.venv', '.next', '.turbo', '.cache', '.DS_Store',
])

export const MAX_CRAWL_DIRS = 200

/** Normalize a workspace-relative directory key ('' for workspace root). */
export function dirKey(p) {
	const s = normPath(String(p || '')).replace(/^\/+|\/+$/g, '')
	return s === '.' ? '' : s
}

/** Join a directory key and direct child name into a workspace-relative path. */
export const childPath = (dir, name) => (dir ? dir + '/' + name : name)

/** Parse a search query into lowercase whitespace-separated tokens. */
export function parseQuery(q) {
	return String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
}

/** Whether a workspace-relative path matches all query tokens. */
export function matchesQuery(relPath, tokens) {
	if (!tokens || !tokens.length) return true
	const hay = String(relPath || '').toLowerCase()
	for (const tok of tokens) {
		if (!hay.includes(tok)) return false
	}
	return true
}

/**
 * Build the filtered tree rooted at `dir` from loaded `dirs` listings.
 * Non-matching folders with no matching descendants are completely omitted.
 * Ancestor folders of matches are marked `autoOpen: true`.
 */
export function filterTree(dirs, query, showHidden = false, dir = '') {
	const tokens = Array.isArray(query) ? query : parseQuery(query)
	const st = dirs && dirs[dir]
	const raw = (st && Array.isArray(st.entries)) ? st.entries : []
	const out = []

	for (const e of raw) {
		if (!showHidden && HIDDEN.has(e.name)) continue
		const p = childPath(dir, e.name)
		if (e.type === 'directory') {
			if (!tokens.length) {
				out.push({ ...e, path: p, children: null, autoOpen: false, matched: false })
				continue
			}
			const sub = filterTree(dirs, tokens, showHidden, p)
			const selfMatch = matchesQuery(p, tokens)
			if (sub.length > 0) {
				out.push({ ...e, path: p, children: sub, autoOpen: true, matched: selfMatch })
			} else if (selfMatch) {
				out.push({ ...e, path: p, children: [], autoOpen: false, matched: true })
			}
			// Otherwise omit folder completely
		} else {
			if (!tokens.length || matchesQuery(p, tokens)) {
				out.push({ ...e, path: p, matched: tokens.length > 0 })
			}
		}
	}
	return out
}

/**
 * Return up to `limit` unloaded workspace directory paths discovered in BFS order from `dirs`,
 * skipping HIDDEN directories unless `showHidden` is true, and skipping any path in `skip`.
 */
export function nextDirsToCrawl(dirs, showHidden = false, skip = new Set(), limit = 6) {
	const out = []
	const queue = ['']
	const seen = new Set([''])

	while (queue.length && out.length < limit) {
		const cur = queue.shift()
		const st = dirs && dirs[cur]
		if (!st || !Array.isArray(st.entries)) continue
		for (const e of st.entries) {
			if (e.type !== 'directory') continue
			if (!showHidden && HIDDEN.has(e.name)) continue
			const p = childPath(cur, e.name)
			if (seen.has(p)) continue
			seen.add(p)
			const childSt = dirs[p]
			if (!childSt || (!childSt.entries && !childSt.loading && !childSt.error)) {
				if (!skip.has(p)) {
					out.push(p)
					if (out.length >= limit) break
				}
			} else if (childSt.entries) {
				queue.push(p)
			}
		}
	}
	return out
}
