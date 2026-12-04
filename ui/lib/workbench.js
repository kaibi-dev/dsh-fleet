// Workbench data layer: workspace files (host workspaceFiles/* Remote), git diffs and
// terminals (agent-native git/diff and term/*). All calls go through the hub's
// allowlisted passthrough, so they reach exactly what the host's own UI can.
import { rpc } from './api.js'
import { getState } from './store.js'

import { joinPath } from './paths.js'
export * from './paths.js'

// ------------------------------------------------------------- workspace files

const scope = (sessionId) => ({ workspaceFileScopeId: sessionId })

/** Direct children of a workspace directory ('.' is the root). */
export async function listDir(m, sessionId, path = '.') {
	const v = await rpc(m, 'workspaceFiles/list', { ...scope(sessionId), path: path || '.' })
	const entries = (v && Array.isArray(v.entries) ? v.entries : []).slice()
	entries.sort((a, b) => (a.type === 'directory') !== (b.type === 'directory') ? (a.type === 'directory' ? -1 : 1) : a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
	return { path: (v && v.path) || '', entries, truncated: !!(v && v.truncated) }
}

/** One page of a UTF-8 file. */
export const readText = (m, sessionId, path, offset = 1, limit = 5000) => rpc(m, 'workspaceFiles/read', { ...scope(sessionId), path, range: { offset, limit } })

export const statFile = (m, sessionId, path) => rpc(m, 'workspaceFiles/stat', { ...scope(sessionId), path })

export const MAX_BYTES = 2 * 1024 * 1024

/** Whether a machine runs DSH >= 0.2 (from the agent hello), or null when unknown. */
export function hostIsDsh02(m) {
	try {
		const v = getState().machines[m]?.info?.dsh?.version
		if (typeof v !== 'string') return null
		const [maj, min] = v.split(/[.-]/).map(Number)
		return maj > 0 || min >= 2
	} catch { return null }
}

/**
 * readBytes args for a host: DSH 0.1.x takes { range }, DSH >= 0.2 takes { options: { range } }
 * (WorkspaceByteReadOptions). Exported for tests.
 */
export function readBytesArgs(dsh02, sessionId, path, offset, length) {
	const range = { offset, length }
	return dsh02 ? { ...scope(sessionId), path, options: { range } } : { ...scope(sessionId), path, range }
}

const SHAPE_MISMATCH = /args fields do not match the descriptor/

/** Raw bytes (base64) of a file up to 2 MiB. */
export async function readBytes(m, sessionId, path, offset = 0, length = MAX_BYTES) {
	const first = hostIsDsh02(m) ?? false
	try {
		return await rpc(m, 'workspaceFiles/readBytes', readBytesArgs(first, sessionId, path, offset, length))
	} catch (e) {
		// unknown or mislabelled host version: the gateway names the mismatch, so try the other shape once
		if (!SHAPE_MISMATCH.test(String(e && e.message))) throw e
		return rpc(m, 'workspaceFiles/readBytes', readBytesArgs(!first, sessionId, path, offset, length))
	}
}

export function b64ToBytes(b64) {
	const bin = atob(b64 || '')
	const out = new Uint8Array(bin.length)
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
	return out
}

const blobCache = new Map() // key -> Promise<{url, bytes, mime}>
/** Object URL for a host file (images, downloads). Cached per machine/session/path/version. */
export function fileBlobUrl(m, sessionId, path, mime, version = '') {
	const k = m + '|' + sessionId + '|' + path + '|' + version
	if (!blobCache.has(k)) {
		const p = readBytes(m, sessionId, path).then((v) => {
			if (!v.eof) throw new Error('File is larger than ' + Math.round(MAX_BYTES / 1048576) + ' MB')
			const bytes = b64ToBytes(v.data)
			return { url: URL.createObjectURL(new Blob([bytes], { type: mime || 'application/octet-stream' })), bytes: bytes.length, mime, absolutePath: v.absolutePath }
		})
		p.catch(() => blobCache.delete(k))
		blobCache.set(k, p)
		if (blobCache.size > 60) { const [old, op] = blobCache.entries().next().value; blobCache.delete(old); op.then((x) => URL.revokeObjectURL(x.url), () => {}) }
	}
	return blobCache.get(k)
}

/** Human message for workspace-file failures. */
export function fileErrorText(e) {
	const c = e && e.code
	if (c === 'workspace-file/not-found') return 'File not found'
	if (c === 'workspace-file/not-text') return 'Binary file'
	if (c === 'workspace-file/too-large') return 'File too large to preview'
	if (c === 'workspace-file/not-regular-file') return 'Not a regular file'
	if (c === 'workspace-file/outside-workspace') return 'Outside the session workspace'
	if (c === 'fleet/forbidden') return 'This machine’s agent is too old for file browsing — it updates automatically on reconnect'
	return (e && e.message) || String(e)
}

// ------------------------------------------------------------- git

/** Working tree vs HEAD (or one local commit when commit is set) for the repository containing path. */
export const gitDiff = (m, path, file, contextLines = 3, commit) => rpc(m, 'git/diff', { path, ...(file ? { file } : {}), ...(commit ? { commit } : {}), contextLines })
export const gitLog = (m, path, limit = 25) => rpc(m, 'git/log', { path, limit })
export const gitStage = (m, path, opts = {}) => rpc(m, 'git/stage', { path, ...opts })
export const gitCommit = (m, path, message, opts = {}) => rpc(m, 'git/commit', { path, message, ...opts })
export const gitPush = (m, path, opts = {}) => rpc(m, 'git/push', { path, ...opts })
export const gitPull = (m, path, opts = {}) => rpc(m, 'git/pull', { path, ...opts })
export const gitWorktreeRemove = (m, path, opts = {}) => rpc(m, 'git/worktreeRemove', { path, ...opts })

// ------------------------------------------------------------- preview

export const previewPorts = (m) => rpc(m, 'preview/ports', {})

// ------------------------------------------------------------- terminals

export const listTerms = (m) => rpc(m, 'term/list', {})
export const createTerm = (m, { cwd, cols, rows } = {}) => rpc(m, 'term/create', { ...(cwd ? { cwd } : {}), ...(cols ? { cols, rows } : {}) }, { quiet: false })
export const closeTerm = (m, id) => rpc(m, 'term/close', { id })