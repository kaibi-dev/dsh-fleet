// REST helpers. Every non-GET carries X-Fleet-Request: 1 (CSRF contract) and errors from
// non-GET requests are toasted automatically (pass { quiet: true } to suppress).
import { toast } from './store.js'
import { enc } from './util.js'

export class ApiError extends Error {
	constructor(message, { code = null, status = 0, details = null } = {}) {
		super(message)
		this.name = 'ApiError'
		this.code = code
		this.status = status
		this.details = details
	}
}

export async function api(method, path, body, { quiet, signal } = {}) {
	const headers = { Accept: 'application/json' }
	const opts = { method, credentials: 'same-origin', headers, signal }
	if (method !== 'GET') {
		headers['X-Fleet-Request'] = '1'
		if (body !== undefined) { headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body) }
	}
	const loud = quiet === undefined ? method !== 'GET' : !quiet
	let res
	try {
		res = await fetch(path, opts)
	} catch (e) {
		if (e && e.name === 'AbortError') throw e
		const err = new ApiError('Network error: hub unreachable', { code: 'network' })
		if (loud) toast(err.message, 'error')
		throw err
	}
	const text = await res.text()
	let data = null
	if (text) { try { data = JSON.parse(text) } catch { data = text } }
	if (!res.ok) {
		const e = data && typeof data === 'object' ? data.error : null
		const msg = (e && e.message) || (typeof data === 'string' && data.length < 200 ? data : '') || 'HTTP ' + res.status
		const err = new ApiError(msg, { code: e && e.code, status: res.status, details: e && e.details })
		if (loud) toast(errorText(err), 'error')
		throw err
	}
	return data
}

export const get = (p, o) => api('GET', p, undefined, o)
export const post = (p, b, o) => api('POST', p, b ?? {}, o)
export const patchReq = (p, b, o) => api('PATCH', p, b ?? {}, o)
export const del = (p, o) => api('DELETE', p, undefined, o)

/** Generic host passthrough: POST /api/v1/machines/{m}/rpc/{ns}/{method}. Returns value or throws. */
export async function rpc(machineId, method, args = {}, o = {}) {
	const r = await api('POST', '/api/v1/machines/' + enc(machineId) + '/rpc/' + method, args, { ...o, quiet: true })
		.catch((e) => { if (o.quiet === false || (o.quiet === undefined && isWrite(method))) toast(errorText(e), 'error'); throw e })
	if (r && typeof r === 'object' && r.ok === false) {
		const e = r.error || {}
		const err = new ApiError(e.message || 'Host call failed', { code: e.code, status: 200, details: e.details })
		if (o.quiet === false || (o.quiet === undefined && isWrite(method))) toast(method + ': ' + err.message, 'error')
		throw err
	}
	return r && typeof r === 'object' && 'value' in r ? r.value : r
}

const READS = new Set(['session/list', 'session/search', 'session/modelCatalog', 'session/page', 'session/attachment', 'skills/list', 'directoryPicker/list', 'cursor/list', 'cursor/transcript', 'cursor/models', 'cursor/status', 'cursor/ide', 'workspaceFiles/list', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat', 'git/diff', 'git/log', 'term/list', 'preview/ports'])
const isWrite = (m) => !READS.has(m)

export function errorText(e) {
	if (!e) return 'Unknown error'
	if (e.status === 502 || e.status === 504) return 'Machine unreachable: ' + e.message
	if (e.status === 403) return 'Forbidden: ' + e.message
	return e.message || String(e)
}
