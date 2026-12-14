/**
 * Cursor CLI bridge for dsh-fleet-agent: lists and reads cursor-agent chats from the
 * local store and runs cursor-agent turns on behalf of the hub.
 *
 * Two chat stores exist, depending on the cursor-agent version:
 *  - current: ~/.cursor/projects/<workspace-slug>/agent-transcripts/<chatId>/<chatId>.jsonl
 *    (one {role, message:{content:[text|tool_use]}} per line, {type:'turn_ended'} markers;
 *    the slug is the workspace path with '/' and '.' replaced by '-').
 *  - legacy:  ~/.cursor/chats/<workspaceHash>/<chatId>/{meta.json,store.db}
 *    store.db: meta(key '0' = hex(JSON{agentId, latestRootBlobId, name, mode, createdAt})),
 *    blobs(id, data). The root blob is protobuf; its field-1 entries are 32-byte ids of
 *    the conversation's JSON message blobs, in order.
 * Both are merged; a chat present in both uses the newer one.
 */
import { spawn, execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, copyFileSync, rmSync, chmodSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, platform, arch } from 'node:os'
import { join, delimiter, dirname, basename } from 'node:path'

const HOME = homedir()
const CHATS = join(HOME, '.cursor', 'chats')
const PROJECTS = join(HOME, '.cursor', 'projects')

let sqliteMod
async function sqlite() {
	if (sqliteMod !== undefined) return sqliteMod
	try { sqliteMod = await import('node:sqlite') } catch { sqliteMod = null }
	return sqliteMod
}

/** Locate the cursor-agent executable. */
export function findCursorBinary() {
	const names = platform() === 'win32' ? ['cursor-agent.cmd', 'cursor-agent.exe', 'agent.cmd', 'agent.exe', 'cursor-agent.ps1'] : ['cursor-agent', 'agent']
	const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
	dirs.push(join(HOME, '.local', 'bin'))
	if (platform() === 'win32' && process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'cursor-agent'))
	if (platform() === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin')
	for (const name of names) for (const d of dirs) {
		const p = join(d, name)
		try { if (existsSync(p) && statSync(p).isFile()) {
			// "agent" is a generic name; accept it only if it lives beside a cursor-agent install.
			if (name.startsWith('agent') && !existsSync(join(d, platform() === 'win32' ? 'cursor-agent.cmd' : 'cursor-agent')) && !d.includes('cursor')) continue
			return p
		} } catch {}
	}
	return null
}

function runCapture(bin, args, timeoutMs = 15000) {
	return new Promise((resolve) => {
		execFile(bin, args, { timeout: timeoutMs, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(bin), env: { ...process.env, NO_COLOR: '1', NO_OPEN_BROWSER: '1' } },
			(err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
	})
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')

let statusCache = null
export async function cursorStatus() {
	if (statusCache && Date.now() - statusCache.at < 60_000) return statusCache.value
	const bin = findCursorBinary()
	const value = { installed: !!bin, binary: bin, version: null, loggedIn: false, account: null, chatsDir: existsSync(CHATS) ? CHATS : null, ideStateDb: ideDbPath() }
	if (bin) {
		const v = await runCapture(bin, ['--version'])
		value.version = stripAnsi(v.stdout).trim().split('\n')[0] || null
		const s = await runCapture(bin, ['status'])
		const out = stripAnsi(s.stdout + s.stderr)
		const m = out.match(/Logged in as\s+(\S+)/i)
		value.loggedIn = !!m
		value.account = m ? m[1] : null
	}
	statusCache = { at: Date.now(), value }
	return value
}

export async function cursorModels() {
	const bin = findCursorBinary()
	if (!bin) return { items: [] }
	const r = await runCapture(bin, ['--list-models'], 30000)
	const items = []
	for (const raw of stripAnsi(r.stdout).split('\n')) {
		const line = raw.trim()
		// Lines look like "id - Display Name" or "id  (current)"; skip headers.
		const m = line.match(/^([a-z0-9][\w.\-\[\]=,:]*)\s*(?:[-–—:]\s*(.+))?$/i)
		if (!m || /^(available|models?|loading|tip)\b/i.test(line)) continue
		items.push({ id: m[1], name: (m[2] ?? m[1]).replace(/\s*\((current|default)\)\s*$/i, '').trim() })
	}
	return { items }
}

/** Live runs started by this agent (chatId -> runId), so list() can flag them. */
const liveRuns = new Map()

function readMeta(dir) {
	try { return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) } catch { return null }
}

async function openStore(dir) {
	const mod = await sqlite()
	if (!mod) throw new Error('node:sqlite unavailable in this runtime; cannot read cursor chats')
	return new mod.DatabaseSync(join(dir, 'store.db'), { readOnly: true })
}

function storeMeta(db) {
	const row = db.prepare("SELECT value FROM meta WHERE key = '0'").get()
	if (!row) return null
	const text = /^[0-9a-f]+$/i.test(String(row.value)) ? Buffer.from(String(row.value), 'hex').toString('utf8') : String(row.value)
	const meta = JSON.parse(text)
	delete meta.blobEncryptionKey
	return meta
}

/** Decode protobuf field-1 32-byte entries (blob ids) from the root blob. */
function rootIds(buf) {
	const ids = []
	let i = 0
	const varint = () => { let x = 0, s = 0; for (;;) { if (i >= buf.length) throw new Error('eof'); const b = buf[i++]; x += (b & 0x7f) * 2 ** s; s += 7; if (!(b & 0x80)) return x } }
	try {
		while (i < buf.length) {
			const key = varint(); const f = Math.floor(key / 8); const w = key & 7
			if (w === 0) varint()
			else if (w === 2) { const l = varint(); if (f === 1 && l === 32) ids.push(Buffer.from(buf.subarray(i, i + l)).toString('hex')); i += l }
			else if (w === 1) i += 8
			else if (w === 5) i += 4
			else break
		}
	} catch {}
	return ids
}

function chatDirs() {
	const out = []
	let hashes = []
	try { hashes = readdirSync(CHATS) } catch { return out }
	for (const h of hashes) {
		let ids = []
		try { ids = readdirSync(join(CHATS, h)) } catch { continue }
		for (const id of ids) {
			const dir = join(CHATS, h, id)
			if (existsSync(join(dir, 'store.db'))) out.push({ id, dir })
		}
	}
	return out
}

/** Resolve a projects slug ("home-alice-code-myapp") back to a real directory. */
const slugCache = new Map()
function resolveSlug(slug) {
	if (slugCache.has(slug)) return slugCache.get(slug)
	const parts = slug.split('-').filter((x) => x !== '')
	const root = platform() === 'win32' ? '' : '/'
	let found = null
	let steps = 0
	// Depth-first: each '-' is either a path separator or a literal '-'/'.'/'_' inside a name.
	const walk = (dir, i) => {
		if (found || ++steps > 4000) return
		if (i === parts.length) { found = dir; return }
		for (let j = parts.length; j > i; j--) {
			const chunk = parts.slice(i, j)
			for (const sep of ['-', '.', '_', ' ']) {
				const name = chunk.join(sep)
				const next = dir === null ? (platform() === 'win32' ? name + '\\' : root + name) : join(dir, name)
				try { if (statSync(next).isDirectory()) { walk(next, j); if (found) return } } catch {}
				if (chunk.length === 1) break
			}
		}
	}
	if (platform() === 'win32' && /^[A-Za-z]$/.test(parts[0] ?? '')) walk(parts[0] + ':\\', 1)
	else walk(null, 0)
	slugCache.set(slug, found)
	return found
}

function transcriptDirs() {
	const out = []
	let slugs = []
	try { slugs = readdirSync(PROJECTS) } catch { return out }
	for (const slug of slugs) {
		const base = join(PROJECTS, slug, 'agent-transcripts')
		let ids = []
		try { ids = readdirSync(base) } catch { continue }
		for (const id of ids) {
			const file = join(base, id, id + '.jsonl')
			try {
				const st = statSync(file)
				if (st.isFile()) out.push({ id, slug, file, mtime: st.mtimeMs, birth: st.birthtimeMs || st.ctimeMs, size: st.size })
			} catch {}
		}
	}
	return out
}

/** First user query of a transcript, used as its name. */
function transcriptTitle(file) {
	try {
		const fd = readFileSync(file, { encoding: 'utf8', flag: 'r' }).slice(0, 64 * 1024)
		const nl = fd.indexOf('\n')
		const first = JSON.parse(nl < 0 ? fd : fd.slice(0, nl))
		const text = (first?.message?.content ?? []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
		const q = cleanUserText(text).replace(/\s+/g, ' ').trim()
		return q ? q.slice(0, 120) : null
	} catch { return null }
}

export async function cursorList({ limit = 100 } = {}) {
	const items = []
	for (const { id, dir } of chatDirs()) {
		const meta = readMeta(dir) ?? {}
		let name = null, mode = null
		let updatedAt = meta.updatedAtMs ?? null
		try { updatedAt = updatedAt ?? statSync(join(dir, 'store.db')).mtimeMs } catch {}
		items.push({ chatId: id, dir, name, mode, cwd: meta.cwd ?? null, createdAt: meta.createdAtMs ?? null, updatedAt, hasConversation: meta.hasConversation !== false, running: liveRuns.has(id) })
	}
	// Current-format transcripts win over a legacy entry with the same id.
	const byId = new Map(items.map((x) => [x.chatId, x]))
	for (const t of transcriptDirs()) {
		const prev = byId.get(t.id)
		if (prev && (prev.updatedAt ?? 0) > t.mtime) continue
		byId.set(t.id, { chatId: t.id, file: t.file, slug: t.slug, name: null, mode: null, cwd: null, createdAt: Math.round(t.birth), updatedAt: Math.round(t.mtime), hasConversation: t.size > 0, running: liveRuns.has(t.id), source: 'transcript' })
	}
	const all = [...byId.values()]
	all.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
	const top = all.filter((x) => x.hasConversation).slice(0, Math.min(Math.max(1, limit | 0), 500))
	// Names and cwds are resolved only for the returned slice.
	for (const it of top) {
		if (it.file) {
			it.name = transcriptTitle(it.file)
			it.cwd = resolveSlug(it.slug) ?? it.cwd
		} else {
			it.source = 'legacy'
			try { const db = await openStore(it.dir); try { const m = storeMeta(db); it.name = m?.name && m.name !== 'New Agent' ? m.name : (it.name ?? m?.name ?? null); it.mode = m?.mode ?? null } finally { db.close() } } catch {}
		}
		delete it.dir; delete it.hasConversation; delete it.file; delete it.slug
	}
	return { items: top }
}

function findChatDir(chatId) {
	if (!/^[A-Za-z0-9-]{8,80}$/.test(chatId)) throw new Error('invalid chatId')
	for (const d of chatDirs()) if (d.id === chatId) return d.dir
	return null
}

const CONTEXT_TAGS = /<(user_info|timestamp|system_reminder|system-reminder|attached_files|rules|project_layout|git_status|open_and_recently_viewed_files|terminal_files_information)>[\s\S]*?<\/\1>/g

function cleanUserText(text) {
	const q = text.match(/<user_query>([\s\S]*?)<\/user_query>/)
	if (q) return q[1].trim()
	return text.replace(CONTEXT_TAGS, '').trim()
}

function toolResultText(part) {
	const r = part.result ?? part.output ?? part.content
	if (typeof r === 'string') return r
	if (Array.isArray(r)) return r.map((x) => (typeof x === 'string' ? x : x?.text ?? JSON.stringify(x))).join('\n')
	return r === undefined ? '' : JSON.stringify(r)
}

function normalizeMessage(m) {
	if (!m || typeof m !== 'object' || m.role === 'system') return null
	const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : Array.isArray(m.content) ? m.content : []
	const content = []
	for (const p of parts) {
		if (!p || typeof p !== 'object') continue
		if (p.type === 'text' && typeof p.text === 'string') {
			const text = m.role === 'user' ? cleanUserText(p.text) : p.text
			if (text) content.push({ type: 'text', text })
		} else if (p.type === 'reasoning' && p.text) content.push({ type: 'reasoning', text: p.text })
		else if (p.type === 'tool-call') content.push({ type: 'tool-call', id: String(p.toolCallId ?? p.id ?? ''), name: p.toolName ?? p.name ?? 'tool', args: p.args ?? p.input ?? p.arguments ?? null })
		else if (p.type === 'tool-result') content.push({ type: 'tool-result', id: String(p.toolCallId ?? p.id ?? ''), name: p.toolName ?? p.name ?? 'tool', text: toolResultText(p).slice(0, 20000), isError: !!(p.isError ?? p.is_error) })
	}
	if (content.length === 0) return null
	const role = m.role === 'tool' ? 'tool' : m.role === 'assistant' ? 'assistant' : 'user'
	if (role === 'user' && content.every((c) => c.type === 'text' && !c.text)) return null
	return { role, content }
}

function normalizeTranscriptLine(x) {
	if (!x || typeof x !== 'object' || !x.role) return null
	const parts = Array.isArray(x.message?.content) ? x.message.content : typeof x.message?.content === 'string' ? [{ type: 'text', text: x.message.content }] : []
	const content = []
	for (const p of parts) {
		if (p?.type === 'text' && p.text) {
			const text = x.role === 'user' ? cleanUserText(p.text) : p.text
			if (text) content.push({ type: 'text', text })
		} else if (p?.type === 'tool_use') content.push({ type: 'tool-call', id: String(p.id ?? ''), name: p.name ?? 'tool', args: p.input ?? null })
		else if (p?.type === 'tool_result') content.push({ type: 'tool-result', id: String(p.tool_use_id ?? ''), name: 'tool', text: toolResultText(p).slice(0, 20000), isError: !!p.is_error })
		else if (p?.type === 'thinking' && p.thinking) content.push({ type: 'reasoning', text: p.thinking })
	}
	if (!content.length) return null
	return { role: x.role === 'assistant' ? 'assistant' : x.role === 'tool' ? 'tool' : 'user', content }
}

export async function cursorTranscript({ chatId, limit = 400 } = {}) {
	const id = String(chatId ?? '')
	if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) throw new Error('invalid chatId')
	const t = transcriptDirs().find((x) => x.id === id)
	const legacyDir = findChatDir(id)
	const legacyNewer = legacyDir && t && (() => { try { return statSync(join(legacyDir, 'store.db')).mtimeMs > t.mtime } catch { return false } })()
	if (t && !legacyNewer) {
		const lines = readFileSync(t.file, 'utf8').split('\n')
		const messages = []
		let turns = 0
		for (const line of lines) {
			if (!line.trim()) continue
			let x
			try { x = JSON.parse(line) } catch { continue }
			if (x.type === 'turn_ended') { turns++; continue }
			const n = normalizeTranscriptLine(x)
			if (n) messages.push(n)
		}
		const cap = Math.max(1, Math.min(limit | 0 || 400, 2000))
		return {
			chat: { chatId: id, name: transcriptTitle(t.file), mode: null, cwd: resolveSlug(t.slug), createdAt: Math.round(t.birth), updatedAt: Math.round(t.mtime), running: liveRuns.has(id), messageCount: messages.length, turns, source: 'transcript' },
			messages: messages.slice(-cap),
			truncated: messages.length > cap,
		}
	}
	const dir = legacyDir
	if (!dir) throw Object.assign(new Error('chat not found: ' + chatId), { code: 'cursor/not-found' })
	const fileMeta = readMeta(dir) ?? {}
	const db = await openStore(dir)
	try {
		const meta = storeMeta(db) ?? {}
		const get = db.prepare('SELECT data FROM blobs WHERE id = ?')
		const root = meta.latestRootBlobId ? get.get(meta.latestRootBlobId) : null
		const ids = root ? rootIds(Buffer.from(root.data)) : []
		const messages = []
		for (const id of ids) {
			const row = get.get(id)
			if (!row) continue
			const text = Buffer.from(row.data).toString('utf8')
			if (text[0] !== '{') continue
			let j
			try { j = JSON.parse(text) } catch { continue }
			const n = normalizeMessage(j)
			if (n) messages.push(n)
		}
		// Drop leading context-only user messages (the <user_info> preamble).
		const cap = Math.max(1, Math.min(limit | 0 || 400, 2000))
		return {
			chat: { chatId, name: meta.name ?? null, mode: meta.mode ?? null, cwd: fileMeta.cwd ?? null, createdAt: fileMeta.createdAtMs ?? meta.createdAt ?? null, updatedAt: fileMeta.updatedAtMs ?? null, running: liveRuns.has(chatId), messageCount: messages.length },
			messages: messages.slice(-cap),
			truncated: messages.length > cap,
		}
	} finally { db.close() }
}

function ideDbPath() {
	const p = platform()
	const base = p === 'darwin' ? join(HOME, 'Library', 'Application Support', 'Cursor')
		: p === 'win32' ? join(process.env.APPDATA ?? join(HOME, 'AppData', 'Roaming'), 'Cursor')
		: join(HOME, '.config', 'Cursor')
	const db = join(base, 'User', 'globalStorage', 'state.vscdb')
	return existsSync(db) ? db : null
}

/** Best-effort list of Cursor IDE composer chats (names and times only). */
export async function cursorIde({ limit = 50 } = {}) {
	const path = ideDbPath()
	if (!path) return { items: [] }
	const mod = await sqlite()
	if (!mod) return { items: [] }
	let db
	try { db = new mod.DatabaseSync(path, { readOnly: true }) } catch { return { items: [] } }
	try {
		const items = []
		const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'composer.composerData'").get()
		if (row) {
			try {
				const j = JSON.parse(Buffer.isBuffer(row.value) ? row.value.toString('utf8') : String(row.value))
				for (const c of j.allComposers ?? []) items.push({ composerId: c.composerId, name: c.name ?? null, createdAt: c.createdAt ?? null, updatedAt: c.lastUpdatedAt ?? c.createdAt ?? null, mode: c.unifiedMode ?? c.forceMode ?? null })
			} catch {}
		}
		if (items.length === 0) {
			try {
				for (const r of db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 2000").all()) {
					try { const c = JSON.parse(Buffer.isBuffer(r.value) ? r.value.toString('utf8') : String(r.value)); items.push({ composerId: c.composerId ?? r.key.slice(13), name: c.name ?? null, createdAt: c.createdAt ?? null, updatedAt: c.lastUpdatedAt ?? c.createdAt ?? null, mode: c.unifiedMode ?? null }) } catch {}
				}
			} catch {}
		}
		items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
		return { items: items.slice(0, Math.max(1, Math.min(limit | 0 || 50, 500))) }
	} finally { db.close() }
}

const procs = new Map()

/**
 * Run one cursor-agent turn, yielding each NDJSON event plus spawned/exit frames.
 * @param {{runId:string, chatId?:string, cwd:string, prompt:string, model?:string, mode?:string, force?:boolean}} args
 * @param {AbortSignal} signal
 */
export async function* cursorRun(args, signal) {
	const bin = findCursorBinary()
	if (!bin) throw Object.assign(new Error('cursor-agent is not installed on this machine'), { code: 'cursor/not-installed' })
	const { runId, chatId, cwd, prompt, model, mode, force } = args ?? {}
	if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt is required')
	if (typeof cwd !== 'string' || !cwd || !existsSync(cwd)) throw new Error('cwd does not exist: ' + cwd)
	const argv = ['-p', '--output-format', 'stream-json', '--stream-partial-output', '--trust', '--workspace', cwd]
	if (chatId) { if (!/^[A-Za-z0-9-]{8,80}$/.test(chatId)) throw new Error('invalid chatId'); argv.push('--resume', chatId) }
	if (model) argv.push('--model', String(model))
	if (mode === 'plan' || mode === 'ask') argv.push('--mode', mode)
	if (force) argv.push('--force')
	argv.push(prompt)
	const child = spawn(bin, argv, { cwd, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(bin), env: { ...process.env, NO_COLOR: '1', NO_OPEN_BROWSER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
	procs.set(runId, child)
	if (chatId) liveRuns.set(chatId, runId)
	const queue = []
	let wake = null
	let done = false
	let stderr = ''
	let buf = ''
	const push = (x) => { queue.push(x); wake?.(); wake = null }
	child.stdout.setEncoding('utf8')
	child.stdout.on('data', (d) => {
		buf += d
		let nl
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
			if (!line) continue
			try {
				const ev = JSON.parse(line)
				if (ev?.type === 'system' && ev.session_id) liveRuns.set(ev.session_id, runId)
				push(ev)
			} catch { push({ type: 'raw', text: line.slice(0, 4000) }) }
		}
	})
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })
	child.on('error', (e) => { stderr += String(e?.message ?? e); })
	child.on('close', (code, sig) => { push({ type: 'exit', code, signal: sig, stderr: stripAnsi(stderr).slice(-4000) }); done = true; wake?.() })
	const onAbort = () => { try { child.kill(platform() === 'win32' ? undefined : 'SIGTERM') } catch {} }
	signal?.addEventListener('abort', onAbort, { once: true })
	try {
		yield { type: 'spawned', pid: child.pid, runId, argv: argv.slice(0, -1).concat(['<prompt>']) }
		for (;;) {
			while (queue.length) { const x = queue.shift(); yield x; if (x.type === 'exit') return }
			if (done) return
			await new Promise((r) => { wake = r })
		}
	} finally {
		signal?.removeEventListener('abort', onAbort)
		procs.delete(runId)
		for (const [k, v] of liveRuns) if (v === runId) liveRuns.delete(k)
		if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGTERM') } catch {} }
	}
}

export function cursorCancel({ runId } = {}) {
	const p = procs.get(runId)
	if (!p) return { cancelled: false }
	try { p.kill(platform() === 'win32' ? undefined : 'SIGINT') } catch {}
	setTimeout(() => { try { if (p.exitCode === null) p.kill('SIGKILL') } catch {} }, 5000)
	return { cancelled: true }
}

export const CURSOR_CALLS = {
	'cursor/status': () => cursorStatus(),
	'cursor/list': (a) => cursorList(a),
	'cursor/transcript': (a) => cursorTranscript(a),
	'cursor/models': () => cursorModels(),
	'cursor/ide': (a) => cursorIde(a),
	'cursor/cancel': (a) => cursorCancel(a),
}
export const CURSOR_WRITE_CALLS = new Set(['cursor/cancel'])
export const CURSOR_STREAMS = { 'cursor/run': cursorRun }
// ============================================================================ MULTI-HARNESS ENGINE
// Supports Antigravity CLI (user + official managed install), Codex CLI (CODEX_HOME + shadowHome),
// Claude Code (CLAUDE_CONFIG_DIR), Cursor CLI, and generic ACP stdio agents.
// Provider instance configs & secrets stay strictly host-local in $DSH_HOME/fleet/providers.json (0600).

const HREG = (globalThis.__dshFleetHarnesses ??= {
	procs: new Map(),      // runId -> { child, driver, instanceId, threadId, answer?, cancel? }
	auths: new Map(),      // authId -> { child, url, deviceCode?, mode?, status, output, instanceId, createdAt }
	modelsCache: new Map(),// instanceId -> { at, items }
	quotaState: new Map(), // instanceId -> { limited, resetAt, reason, updatedAt, windowPct, weeklyPct }
})
HREG.wslCache ??= new Map()       // key -> { at, info }
HREG.wslDistrosCache ??= null     // { at, items }

const fleetDir = () => join(process.env.DSH_HOME || join(HOME, '.dsh'), 'fleet')
const providersPath = () => join(fleetDir(), 'providers.json')
const managedAgyRoot = () => join(fleetDir(), 'managed', 'antigravity')
const managedCodexRoot = () => join(fleetDir(), 'managed', 'codex')

const CODEX_NPM_REGISTRY = 'https://registry.npmjs.org/@openai/codex'
const CODEX_TARGET_TRIPLES = {
	'linux-x64': 'x86_64-unknown-linux-musl',
	'linux-arm64': 'aarch64-unknown-linux-musl',
	'darwin-x64': 'x86_64-apple-darwin',
	'darwin-arm64': 'aarch64-apple-darwin',
	'win32-x64': 'x86_64-pc-windows-msvc',
	'win32-arm64': 'aarch64-pc-windows-msvc',
}

export function codexNpmTarget(p = platform(), a = arch()) {
	const tag = p + '-' + a
	const triple = CODEX_TARGET_TRIPLES[tag]
	if (!triple) return null
	return { tag, triple, execName: p === 'win32' ? 'codex.exe' : 'codex' }
}

export function parseCodexDeviceCode(text) {
	const s = stripAnsi(String(text || ''))
	const after = /one-time code[^\n]*\n\s*([A-Z0-9]{4,6}-[A-Z0-9]{4,6})/i.exec(s)
	if (after) return after[1].toUpperCase()
	const m = /\b([A-Z0-9]{4,5}-[A-Z0-9]{4,5})\b/.exec(s)
	return m ? m[1].toUpperCase() : null
}

export function normalizeCodexCwd(p) {
	if (!p || typeof p !== 'string') return null
	let s = p.trim()
	if (!s) return null
	if (s.startsWith('\\\\?\\UNC\\')) s = '\\\\' + s.slice(8)
	else if (s.startsWith('\\\\?\\')) s = s.slice(4)
	return s
}

export function winToWslPath(p) {
	const s = normalizeCodexCwd(p) || ''
	if (!s) return ''
	if (s.startsWith('/')) return s
	// \\wsl.localhost\<distro>\home\user\... or \\wsl$\<distro>\...
	const unc = /^\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+(.*)$/i.exec(s)
	if (unc) return (unc[1] || '/').replace(/\\/g, '/') || '/'
	// Drive letter path C:\foo\bar -> /mnt/c/foo/bar
	const drv = /^([A-Za-z]):[\\/]?(.*)$/.exec(s)
	if (drv) {
		const rest = drv[2].replace(/\\/g, '/').replace(/^\/+/, '')
		return '/mnt/' + drv[1].toLowerCase() + (rest ? '/' + rest : '')
	}
	return s.replace(/\\/g, '/')
}

export function buildCodexExecArgs({ threadId, model, effort, permissionMode } = {}) {
	const perm = permissionMode || 'workspace-write'
	const isResume = !!threadId
	const argv = isResume
		? ['exec', 'resume', '--json', '--skip-git-repo-check']
		: ['exec', '--json', '--skip-git-repo-check']
	if (model) argv.push('--model', String(model))
	if (effort) argv.push('-c', 'model_reasoning_effort=' + JSON.stringify(String(effort)))
	if (perm === 'full-access') {
		argv.push('--dangerously-bypass-approvals-and-sandbox')
	} else if (perm === 'read-only') {
		if (isResume) argv.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"')
		else argv.push('--sandbox', 'read-only', '-c', 'approval_policy="never"')
	} else {
		if (isResume) argv.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"')
		else argv.push('--sandbox', 'workspace-write', '-c', 'approval_policy="never"')
	}
	if (isResume) argv.push(String(threadId), '-')
	else argv.push('-')
	return argv
}

function isWslCodex(inst) {
	return platform() === 'win32' && inst?.driver === 'codex' && typeof inst?.wslDistro === 'string' && inst.wslDistro.trim().length > 0
}

function wslDistroArgs(distro) {
	const d = String(distro || '').trim()
	if (!d || d === 'default' || d === '*') return []
	return ['-d', d]
}

function wslExe() {
	const sys = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe')
	return existsSync(sys) ? sys : 'wsl.exe'
}

async function listWslDistros(force = false) {
	if (platform() !== 'win32') return []
	if (!force && HREG.wslDistrosCache && Date.now() - HREG.wslDistrosCache.at < 60_000) return HREG.wslDistrosCache.items
	const r = await runCaptureEnv(wslExe(), ['-l', '-q'], { ...process.env, WSL_UTF8: '1' }, 5000)
	const items = []
	if (r.code === 0) {
		const cleaned = (r.stdout || '').replace(/\u0000/g, '')
		for (const raw of cleaned.split(/\r?\n/)) {
			const name = raw.replace(/^\*?\s*/, '').trim()
			if (!name || /^docker-desktop/i.test(name)) continue
			items.push(name)
		}
	}
	HREG.wslDistrosCache = { at: Date.now(), items }
	return items
}

async function probeWslCodex(inst, force = false) {
	if (!isWslCodex(inst)) return null
	const distro = inst.wslDistro.trim()
	const key = distro + '|' + (inst.binaryPath || '') + '|' + (inst.dataDir || '')
	const cached = HREG.wslCache.get(key)
	if (!force && cached && Date.now() - cached.at < 30_000) return cached.info
	const script = [
		'export PATH="$HOME/.dsh-fleet/managed/codex/current/bin:$HOME/.local/bin:$HOME/.codex/packages/standalone/current/bin:$HOME/.bun/bin:$HOME/.cargo/bin:/usr/local/bin:$PATH"',
		'BIN=""',
		'if [ -n "$FLEET_CUSTOM_BIN" ] && [ -x "$FLEET_CUSTOM_BIN" ]; then BIN="$FLEET_CUSTOM_BIN"; SRC="override"',
		'elif [ -x "$HOME/.dsh-fleet/managed/codex/current/bin/codex" ]; then BIN="$HOME/.dsh-fleet/managed/codex/current/bin/codex"; SRC="managed"',
		'else BIN="$(command -v codex 2>/dev/null || true)"; SRC="path"; fi',
		'VER=""',
		'if [ -n "$BIN" ]; then VER="$("$BIN" --version 2>&1 | head -n 1)"; fi',
		'CH="${FLEET_CODEX_HOME:-$HOME/.codex}"',
		'case "$CH" in "~/"*) CH="$HOME/${CH#~/}" ;; "~") CH="$HOME" ;; esac',
		'CHWIN="$(wslpath -w "$CH" 2>/dev/null || true)"',
		'printf "DISTRO=%s\\nHOME=%s\\nBIN=%s\\nSRC=%s\\nVER=%s\\nCH=%s\\nCHWIN=%s\\n" "$WSL_DISTRO_NAME" "$HOME" "$BIN" "$SRC" "$VER" "$CH" "$CHWIN"',
	].join('\n')
	const env = { ...process.env, WSL_UTF8: '1' }
	const passEnv = []
	if (inst.binaryPath) { env.FLEET_CUSTOM_BIN = inst.binaryPath; passEnv.push('FLEET_CUSTOM_BIN') }
	if (inst.dataDir) { env.FLEET_CODEX_HOME = inst.dataDir; passEnv.push('FLEET_CODEX_HOME') }
	if (passEnv.length) env.WSLENV = (env.WSLENV ? env.WSLENV + ':' : '') + passEnv.join(':')
	const r = await runCaptureEnv(wslExe(), [...wslDistroArgs(distro), '--', 'sh', '-c', script], env, 8000)
	const info = { ok: r.code === 0, distro: distro === 'default' ? '' : distro, home: '', bin: null, source: null, version: null, codexHome: '', codexHomeWin: '' }
	if (r.code === 0) {
		for (const line of stripAnsi(r.stdout).replace(/\u0000/g, '').split(/\r?\n/)) {
			const i = line.indexOf('=')
			if (i <= 0) continue
			const k = line.slice(0, i), v = line.slice(i + 1).trim()
			if (k === 'DISTRO' && v) info.distro = v
			else if (k === 'HOME') info.home = v
			else if (k === 'BIN' && v) info.bin = v
			else if (k === 'SRC' && v) info.source = v
			else if (k === 'VER' && v) info.version = v.slice(0, 60)
			else if (k === 'CH') info.codexHome = v
			else if (k === 'CHWIN') info.codexHomeWin = v
		}
	}
	HREG.wslCache.set(key, { at: Date.now(), info })
	return info
}

function cachedWslCodexInfo(inst) {
	if (!isWslCodex(inst)) return null
	const key = inst.wslDistro.trim() + '|' + (inst.binaryPath || '') + '|' + (inst.dataDir || '')
	return HREG.wslCache.get(key)?.info || null
}

function codexHomeDir(inst) {
	if (isWslCodex(inst)) {
		const w = cachedWslCodexInfo(inst)
		if (w?.codexHomeWin) return w.codexHomeWin
		return ''
	}
	return expandHome(inst?.dataDir) || join(HOME, '.codex')
}

const AGY_MANIFEST_BASE = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const AGY_STRIP_ENV = new Set([
	'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
	'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_QUOTA_PROJECT',
	'GOOGLE_GENAI_USE_VERTEXAI', 'GCLOUD_PROJECT', 'CLOUDSDK_CORE_PROJECT',
	'AGY_ACP_CCPA_PROJECT', 'AGY_ACP_ENABLE_OAUTH', 'GEMINI_HOME',
	'AGY_ACP_FORCE_FILE_STORAGE', 'AGY_CLI_DISABLE_AUTO_UPDATE',
	'ELECTRON_RUN_AS_NODE', 'CHROME_CRASHPAD_PIPE_NAME',
])

export function agyCliTarget(p = platform(), a = arch()) {
	if (!['darwin', 'linux', 'win32'].includes(p) || !['x64', 'arm64'].includes(a)) return null
	const os = p === 'win32' ? 'windows' : p
	return os + '_' + (a === 'x64' ? 'amd64' : a)
}

export function parseAgyRelease(manifest, p = platform(), a = arch()) {
	if (!manifest || typeof manifest !== 'object') return null
	if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ''))) return null
	if (!/^[a-fA-F0-9]{128}$/.test(String(manifest.sha512 || ''))) return null
	if (!agyCliTarget(p, a)) return null
	const os = p === 'darwin' ? 'mac' : p === 'win32' ? 'windows' : 'linux'
	const cpu = a === 'x64' ? 'x64' : 'arm64'
	const ext = p === 'win32' ? 'exe' : 'tar.gz'
	const folder = (p === 'win32' ? 'windows' : p) + '-' + (a === 'arm64' ? 'arm' : 'x64')
	const prefix = 'https://storage.googleapis.com/antigravity-public/antigravity-cli/' + manifest.version + '-'
	const url = String(manifest.url || '')
	if (!url.startsWith(prefix)) return null
	const rest = url.slice(prefix.length)
	if (!/^\d+\//.test(rest) || rest.replace(/^\d+\//, '') !== folder + '/cli_' + os + '_' + cpu + '.' + ext) return null
	return { version: manifest.version, url, sha512: manifest.sha512.toLowerCase(), execName: p === 'win32' ? 'agy.exe' : 'antigravity', format: p === 'win32' ? 'executable' : 'tar.gz' }
}

function findManagedAgy() {
	try {
		const active = JSON.parse(readFileSync(join(managedAgyRoot(), 'active.json'), 'utf8'))
		if (active && active.bin && existsSync(active.bin)) return { bin: active.bin, version: active.version || null, source: 'managed' }
	} catch {}
	return null
}

function findManagedCodex() {
	try {
		const active = JSON.parse(readFileSync(join(managedCodexRoot(), 'active.json'), 'utf8'))
		if (active && active.bin && existsSync(active.bin)) {
			return { bin: active.bin, version: active.version || null, vendorPathDir: active.vendorPathDir || null, source: 'managed' }
		}
	} catch {}
	return null
}

function findBinaryOnPath(names, extraDirs = []) {
	const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean), join(HOME, '.local', 'bin'), join(HOME, '.local', 'nodejs', 'bin'), ...extraDirs]
	if (platform() === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin')
	if (platform() === 'win32') {
		if (process.env.LOCALAPPDATA) dirs.push(join(process.env.LOCALAPPDATA, 'Programs', 'antigravity'), join(process.env.LOCALAPPDATA, 'npm'), join(process.env.LOCALAPPDATA, 'pnpm'))
		if (process.env.APPDATA) dirs.push(join(process.env.APPDATA, 'npm'))
		dirs.push(join(HOME, '.local', 'bin'), join(HOME, 'scoop', 'shims'))
	}
	// Also include current node binary's directory (e.g. ~/.local/nodejs/node-v24.../bin where claude lives)
	try { dirs.push(dirname(process.execPath)) } catch {}
	for (const name of names) for (const d of dirs) {
		const p = join(d, name)
		try { if (existsSync(p) && statSync(p).isFile()) return p } catch {}
	}
	return null
}

/** Locate Codex CLI across standalone packages, Codex Desktop bundles, package managers, and PATH. */
function findCodexBinary() {
	const win = platform() === 'win32'
	const names = win ? ['codex.exe', 'codex.cmd', 'codex.ps1'] : ['codex']
	const extra = [
		join(HOME, '.codex', 'packages', 'standalone', 'current', 'bin'),
		join(HOME, '.bun', 'bin'),
		join(HOME, '.cargo', 'bin'),
		join(HOME, '.npm-global', 'bin'),
	]
	if (platform() === 'darwin') {
		extra.push('/Applications/Codex.app/Contents/Resources', join(HOME, 'Applications', 'Codex.app', 'Contents', 'Resources'))
	}
	if (win) {
		const la = process.env.LOCALAPPDATA || ''
		if (la) {
			extra.push(
				join(la, 'Programs', 'OpenAI', 'Codex', 'bin'),
				join(la, 'Programs', 'OpenAI', 'Codex', 'resources'),
				join(la, 'Programs', 'OpenAI', 'Codex'),
				join(la, 'Programs', 'Codex', 'resources'),
			)
		}
		// Prefer official standalone / PATH / user installs first.
		const direct = findBinaryOnPath(names, extra)
		if (direct) return direct
		// Check Codex Desktop MSIX packages under Program Files\WindowsApps (newest first).
		const pf = process.env.ProgramFiles || 'C:\\Program Files'
		try {
			const wa = join(pf, 'WindowsApps')
			if (existsSync(wa)) {
				const pkgs = readdirSync(wa).filter((n) => /^OpenAI\.Codex_/i.test(n)).sort().reverse()
				for (const pkg of pkgs) {
					for (const rel of [
						join('app', 'resources', 'codex.exe'),
						join('app', 'resources', 'native', 'codex.exe'),
						join('app', 'resources', 'app.asar.unpacked', 'codex.exe'),
					]) {
						const p = join(wa, pkg, rel)
						try { if (existsSync(p) && statSync(p).isFile()) return p } catch {}
					}
				}
			}
		} catch {}
		// Finally check MSIX App Execution Alias (reparse point where statSync.isFile may throw).
		if (la) {
			const alias = join(la, 'Microsoft', 'WindowsApps', 'codex.exe')
			try { if (existsSync(alias)) return alias } catch {}
		}
		return null
	}
	return findBinaryOnPath(names, extra)
}

export function resolveHarnessBinary(driver, customPath) {
	if (customPath && typeof customPath === 'string') {
		const exp = customPath.startsWith('~/') ? join(HOME, customPath.slice(2)) : customPath
		if (existsSync(exp)) return { bin: exp, source: 'override' }
	}
	const win = platform() === 'win32'
	if (driver === 'antigravity') {
		const sys = findBinaryOnPath(win ? ['agy.exe', 'agy.cmd', 'antigravity.exe'] : ['agy', 'antigravity'])
		if (sys) return { bin: sys, source: 'path' }
		const mg = findManagedAgy()
		if (mg) return mg
		return null
	}
	if (driver === 'codex') {
		const mg = findManagedCodex()
		if (mg) return mg
		const b = findCodexBinary()
		return b ? { bin: b, source: 'path' } : null
	}
	if (driver === 'claude') {
		const b = findBinaryOnPath(win ? ['claude.exe', 'claude.cmd'] : ['claude'])
		return b ? { bin: b, source: 'path' } : null
	}
	if (driver === 'cursor') {
		const b = findCursorBinary()
		return b ? { bin: b, source: 'path' } : null
	}
	return null
}

function expandHome(p) {
	if (!p || typeof p !== 'string') return ''
	return p.startsWith('~/') ? join(HOME, p.slice(2)) : p
}

function readProvidersFile() {
	try {
		const j = JSON.parse(readFileSync(providersPath(), 'utf8'))
		if (j && Array.isArray(j.instances)) return j.instances
	} catch {}
	return null
}

function writeProvidersFile(instances) {
	const dir = fleetDir()
	mkdirSync(dir, { recursive: true })
	const tmp = join(dir, '.providers-' + process.pid + '-' + Date.now() + '.json')
	writeFileSync(tmp, JSON.stringify({ version: 1, instances }, null, 2) + '\n', { mode: 0o600 })
	renameSync(tmp, providersPath())
}

function defaultInstances() {
	const out = []
	if (resolveHarnessBinary('antigravity')) out.push({ id: 'agy-default', driver: 'antigravity', label: 'Antigravity', authMethod: 'google', permissionMode: 'auto', enabled: true, autoDetected: true })
	if (resolveHarnessBinary('codex')) out.push({ id: 'codex-default', driver: 'codex', label: 'Codex', permissionMode: 'workspace-write', enabled: true, autoDetected: true })
	if (resolveHarnessBinary('claude')) out.push({ id: 'claude-default', driver: 'claude', label: 'Claude Code', permissionMode: 'default', enabled: true, autoDetected: true })
	if (resolveHarnessBinary('cursor')) out.push({ id: 'cursor-default', driver: 'cursor', label: 'Cursor CLI', permissionMode: 'default', enabled: true, autoDetected: true })
	return out
}

function loadInstances() {
	const saved = readProvidersFile()
	if (saved) return saved
	return defaultInstances()
}

function sanitizeInstance(inst) {
	const { apiKey, secretEnv, ...pub } = inst
	return { ...pub, hasApiKey: !!(apiKey && String(apiKey).trim()) }
}

function capabilitiesFor(driver) {
	if (driver === 'antigravity') return { steer: false, fork: false, compact: true, planMode: true, approvals: true, questions: true, subagents: true, quotaProbe: true, managedInstall: true, permissions: ['plan', 'auto', 'accept-edits', 'full-access'] }
	if (driver === 'codex') return { steer: false, fork: true, compact: false, planMode: false, approvals: false, questions: false, subagents: true, quotaProbe: true, managedInstall: true, permissions: ['read-only', 'workspace-write', 'full-access'] }
	if (driver === 'claude') return { steer: false, fork: false, compact: true, planMode: true, approvals: false, questions: false, subagents: true, quotaProbe: true, managedInstall: false, permissions: ['plan', 'default', 'accept-edits', 'full-access'] }
	if (driver === 'cursor') return { steer: false, fork: false, compact: false, planMode: true, approvals: false, questions: false, subagents: false, quotaProbe: false, managedInstall: false, permissions: ['ask', 'plan', 'default', 'full-access'] }
	return { steer: false, fork: false, compact: false, planMode: false, approvals: true, questions: false, subagents: false, quotaProbe: false, managedInstall: false, permissions: ['default', 'full-access'] }
}

/** Build isolated environment for a provider instance (stripping ambient creds). */
function agyHomeOf(inst) {
	if (inst.dataDir && String(inst.dataDir).trim()) return expandHome(inst.dataDir)
	if (inst.id && inst.id !== 'agy-default') {
		const d = join(fleetDir(), 'providers', 'antigravity', inst.id)
		try { mkdirSync(d, { recursive: true }) } catch {}
		return d
	}
	return join(HOME, '.gemini')
}

function agyTokenPathOf(dir) {
	const p1 = join(dir, 'antigravity-cli', 'antigravity-oauth-token')
	if (existsSync(p1)) return p1
	const p2 = join(dir, 'antigravity-oauth-token')
	if (existsSync(p2)) return p2
	return null
}

function buildInstanceEnv(inst) {
	const env = {}
	for (const [k, v] of Object.entries(process.env)) {
		if (inst.driver === 'antigravity' && AGY_STRIP_ENV.has(k.toUpperCase())) continue
		env[k] = v
	}
	env.NO_COLOR = '1'
	env.NO_OPEN_BROWSER = '1'
	if (inst.driver === 'antigravity') {
		env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true'
		env.PYTHONUNBUFFERED = '1'
		const gHome = agyHomeOf(inst)
		const hasFileTok = !!agyTokenPathOf(gHome)
		// Only force file-backed OAuth when a file token actually exists for this instance;
		// leaving both flags unset lets native OS Keychain / Credential Manager login work
		// (e.g. macOS agy-default or Windows native login).
		if ((!inst.authMethod || inst.authMethod === 'google' || inst.authMethod === 'enterprise') && hasFileTok) {
			env.AGY_ACP_FORCE_FILE_STORAGE = '1'
			env.SSH_CONNECTION = process.env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0'
		}
		env.GEMINI_HOME = gHome
		if (inst.authMethod === 'api_key' && inst.apiKey) env.GEMINI_API_KEY = inst.apiKey
		if (inst.authMethod === 'vertex') {
			env.GOOGLE_GENAI_USE_VERTEXAI = 'true'
			if (inst.apiKey) env.GOOGLE_API_KEY = inst.apiKey
			if (inst.gcpProject) env.GOOGLE_CLOUD_PROJECT = inst.gcpProject
			if (inst.gcpLocation) env.GOOGLE_CLOUD_LOCATION = inst.gcpLocation
		}
		if (inst.authMethod === 'enterprise') {
			if (inst.gcpProject) env.GOOGLE_CLOUD_PROJECT = inst.gcpProject
			if (inst.gcpLocation) env.GOOGLE_CLOUD_LOCATION = inst.gcpLocation
		}
	} else if (inst.driver === 'codex') {
		if (!isWslCodex(inst)) {
			if (inst.dataDir) env.CODEX_HOME = expandHome(inst.dataDir)
			const mg = !inst.binaryPath ? findManagedCodex() : null
			if (mg?.vendorPathDir && existsSync(mg.vendorPathDir)) {
				env.PATH = mg.vendorPathDir + delimiter + (env.PATH || '')
			}
		}
		if (inst.apiKey) env.OPENAI_API_KEY = inst.apiKey
	} else if (inst.driver === 'claude') {
		// Isolate with CLAUDE_CONFIG_DIR only — never override HOME so OS keychains stay intact.
		if (inst.dataDir) env.CLAUDE_CONFIG_DIR = expandHome(inst.dataDir)
		if (inst.apiKey) env.ANTHROPIC_API_KEY = inst.apiKey
	}
	if (inst.env && typeof inst.env === 'object') {
		for (const [k, v] of Object.entries(inst.env)) if (typeof k === 'string' && typeof v === 'string') env[k] = v
	}
	return env
}

/** Parse rate-limit / quota exhaustion messages and approximate resetAt timestamp. */
export function parseLimitError(text) {
	const s = String(text || '')
	if (!/(rate.?limit|usage.?limit|quota|too many requests|429|capacity exhausted|limit reached|hit your limit)/i.test(s)) return null
	let resetAt = null
	const rel = /(?:try again|resets?|available)\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i.exec(s)
	if (rel && (rel[1] || rel[2] || rel[3] || rel[4])) {
		const ms = ((Number(rel[1] || 0) * 86400) + (Number(rel[2] || 0) * 3600) + (Number(rel[3] || 0) * 60) + Number(rel[4] || 0)) * 1000
		if (ms > 0 && ms < 30 * 86400_000) resetAt = Date.now() + ms
	}
	if (!resetAt) {
		const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(s)
		if (iso) { const t = Date.parse(iso[1]); if (Number.isFinite(t) && t > Date.now()) resetAt = t }
	}
	return { limited: true, resetAt, reason: stripAnsi(s).trim().slice(0, 320) }
}

function runCaptureEnv(bin, args, env, timeoutMs = 12000) {
	return new Promise((resolve) => {
		execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 << 20, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(bin), env },
			(err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }))
	})
}

export function parseCodexModelsCache(raw) {
	try {
		const j = typeof raw === 'string' ? JSON.parse(raw) : raw
		const arr = Array.isArray(j) ? j : (Array.isArray(j?.models) ? j.models : (Array.isArray(j?.data) ? j.data : []))
		const out = []
		const seen = new Set()
		for (const m of arr) {
			if (!m || typeof m !== 'object') continue
			if (m.hidden === true || m.visibility === 'hide' || m.supported_in_api === false) continue
			const id = String(m.slug || m.id || m.model || '').trim()
			if (!id || seen.has(id)) continue
			seen.add(id)
			const rawEff = Array.isArray(m.supportedReasoningEfforts)
				? m.supportedReasoningEfforts
				: (Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : [])
			const efforts = rawEff
				.map((e) => (typeof e === 'string' ? e : (e?.reasoningEffort || e?.effort || '')))
				.filter(Boolean)
			const defaultEffort = String(m.defaultReasoningEffort || m.default_reasoning_level || '').trim()
			const description = typeof m.description === 'string' ? m.description.trim() : ''
			const item = { id, name: String(m.displayName || m.display_name || m.name || id).trim() }
			if (description) item.description = description
			if (efforts.length) item.efforts = efforts
			if (defaultEffort) item.defaultEffort = defaultEffort
			if (m.isDefault === true) item.isDefault = true
			out.push(item)
		}
		return out
	} catch { return [] }
}

/** Query live account models (with reasoning efforts & descriptions) via `codex app-server` JSON-RPC. */
function probeCodexAppServerModels(inst, bin, env, timeoutMs = 10_000) {
	return new Promise((resolve) => {
		let spawnBin = bin
		let spawnArgs = ['app-server']
		const spawnEnv = { ...env }
		if (isWslCodex(inst)) {
			const wslEnv = ['NO_COLOR=1', 'NO_OPEN_BROWSER=1']
			if (inst.dataDir) wslEnv.push('CODEX_HOME=' + inst.dataDir)
			if (inst.apiKey) wslEnv.push('OPENAI_API_KEY=' + inst.apiKey)
			spawnBin = wslExe()
			spawnArgs = [...wslDistroArgs(inst.wslDistro), '--', 'env', ...wslEnv, bin, 'app-server']
			spawnEnv.WSL_UTF8 = '1'
		}
		let settled = false
		const finish = (items) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			try { child.kill(platform() === 'win32' ? undefined : 'SIGTERM') } catch {}
			resolve(items)
		}
		let child
		try {
			child = spawn(spawnBin, spawnArgs, { env: spawnEnv, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(spawnBin), stdio: ['pipe', 'pipe', 'ignore'] })
		} catch { return resolve([]) }
		const timer = setTimeout(() => finish([]), timeoutMs)
		let buf = ''
		child.stdout.setEncoding('utf8')
		child.stdout.on('data', (d) => {
			buf += d
			let nl
			while ((nl = buf.indexOf('\n')) >= 0) {
				const line = buf.slice(0, nl).trim()
				buf = buf.slice(nl + 1)
				if (!line) continue
				let msg
				try { msg = JSON.parse(line) } catch { continue }
				if (msg.id === 1 && !msg.error) {
					try {
						child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n')
						child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: { limit: 100, includeHidden: false } }) + '\n')
					} catch { finish([]) }
				} else if (msg.id === 2) {
					const items = msg.result ? parseCodexModelsCache(msg.result) : []
					finish(items)
					return
				}
			}
		})
		child.on('error', () => finish([]))
		child.on('close', () => finish([]))
		try {
			child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'dsh-fleet', version: '0.9.11' } } }) + '\n')
		} catch { finish([]) }
	})
}

export function parseCodexAuthHint(raw) {
	try {
		const j = typeof raw === 'string' ? JSON.parse(raw) : raw
		if (!j || typeof j !== 'object') return { loggedIn: false, accountHint: null }
		if (typeof j.OPENAI_API_KEY === 'string' && j.OPENAI_API_KEY.trim()) return { loggedIn: true, accountHint: 'API key' }
		let email = j?.tokens?.id_token_claims?.email || j?.email || null
		let plan = null
		const idTok = j?.tokens?.id_token
		if (typeof idTok === 'string' && idTok.includes('.')) {
			try {
				const b64 = idTok.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
				const claims = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))
				if (!email && typeof claims?.email === 'string') email = claims.email
				const authObj = claims?.['https://api.openai.com/auth']
				if (typeof authObj?.chatgpt_plan_type === 'string' && authObj.chatgpt_plan_type) plan = authObj.chatgpt_plan_type
			} catch {}
		}
		if (email) return { loggedIn: true, accountHint: plan ? `${email} (${plan})` : email }
		if (j?.tokens?.access_token || j?.tokens?.refresh_token || j?.auth_mode) return { loggedIn: true, accountHint: plan ? `ChatGPT (${plan})` : 'ChatGPT login' }
		return { loggedIn: false, accountHint: null }
	} catch { return { loggedIn: false, accountHint: null } }
}

const CODEX_FALLBACK_MODELS = [
	{ id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
	{ id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
	{ id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
	{ id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium' },
]

async function probeModels(inst, bin, env, { force = false, version = null } = {}) {
	const cached = HREG.modelsCache.get(inst.id)
	if (!force && cached && Date.now() - cached.at < 10 * 60_000) return cached.items
	let items = []
	if (inst.driver === 'antigravity' && bin) {
		// Windows single-file agy.exe unpacks on first run; allow 45s.
		const restoreAgy = swapAgyAuth(inst)
		try {
			const r = await runCaptureEnv(bin, ['models'], env, platform() === 'win32' ? 45_000 : 18_000)
			for (const line of stripAnsi(r.stdout).split(/\r?\n/)) {
				const m = /^([a-z0-9][a-z0-9._-]+)\t+(.+)$/i.exec(line.trim())
				if (m) items.push({ id: m[1].trim(), name: m[2].trim() })
			}
		} finally { restoreAgy() }
	} else if (inst.driver === 'codex') {
		const cdir = codexHomeDir(inst)
		const cachePath = cdir ? join(cdir, 'models_cache.json') : ''
		let cacheRaw = null
		let cacheStale = true
		if (cachePath && existsSync(cachePath)) {
			try {
				cacheRaw = readFileSync(cachePath, 'utf8')
				const parsed = JSON.parse(cacheRaw)
				const st = statSync(cachePath)
				const ageMs = Date.now() - st.mtimeMs
				const binVer = version ? (/\d+\.\d+\.\d+/.exec(version)?.[0] || '') : ''
				const verMismatch = !!(binVer && parsed?.client_version && parsed.client_version !== binVer)
				cacheStale = ageMs > 6 * 3600_000 || verMismatch
			} catch {}
		}
		const auth = checkAuthPresence(inst)
		if (bin && auth.loggedIn && (force || !cacheRaw || cacheStale)) {
			const restoreCodex = swapCodexShadowAuth(inst)
			try {
				items = await probeCodexAppServerModels(inst, bin, env, 12_000)
			} finally { restoreCodex() }
		}
		if (!items.length && cacheRaw) {
			items = parseCodexModelsCache(cacheRaw)
		}
		if (!items.length) items = [...CODEX_FALLBACK_MODELS]
	} else if (inst.driver === 'claude') {
		items = [
			{ id: 'claude-opus-4-6', name: 'Claude Opus', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
			{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
			{ id: 'claude-haiku-4-5', name: 'Claude Haiku' },
		]
	} else if (inst.driver === 'cursor') {
		const cm = await cursorModels().catch(() => ({ items: [] }))
		items = cm.items || []
	}
	if (items.length) HREG.modelsCache.set(inst.id, { at: Date.now(), items })
	return items
}

function checkAuthPresence(inst) {
	if (inst.hasApiKey || (inst.apiKey && String(inst.apiKey).trim())) return { loggedIn: true, accountHint: 'API key' }
	if (inst.driver === 'antigravity') {
		const base = agyHomeOf(inst)
		const tok = existsSync(join(base, 'antigravity-cli', 'antigravity-oauth-token')) || existsSync(join(base, 'antigravity-oauth-token'))
		return { loggedIn: tok, accountHint: tok ? 'Google OAuth' : null }
	}
	if (inst.driver === 'codex') {
		const dir = isWslCodex(inst) ? codexHomeDir(inst) : (expandHome(inst.shadowHome || inst.dataDir) || join(HOME, '.codex'))
		if (!dir) return { loggedIn: false, accountHint: null }
		const authPath = join(dir, 'auth.json')
		if (existsSync(authPath)) {
			try { return parseCodexAuthHint(readFileSync(authPath, 'utf8')) } catch { return { loggedIn: true, accountHint: 'Codex auth' } }
		}
		return { loggedIn: false, accountHint: null }
	}
	if (inst.driver === 'claude') {
		const dir = expandHome(inst.dataDir) || join(HOME, '.claude')
		const ok = existsSync(join(dir, '.credentials.json')) || existsSync(join(dir, 'settings.json')) || existsSync(join(HOME, '.claude.json'))
		return { loggedIn: ok, accountHint: ok ? 'Claude login' : null }
	}
	if (inst.driver === 'cursor') return { loggedIn: !!findCursorBinary(), accountHint: 'Cursor CLI' }
	return { loggedIn: true, accountHint: null }
}

async function harnessInstances({ includeModels = false } = {}) {
	const list = loadInstances()
	const wslDistros = platform() === 'win32' ? await listWslDistros(includeModels) : []
	const out = []
	for (const inst of list) {
		const env = buildInstanceEnv(inst)
		let resolved = null
		let version = null
		let wslResolvedDistro = null
		if (isWslCodex(inst)) {
			const w = await probeWslCodex(inst, includeModels)
			if (w?.bin) {
				resolved = { bin: w.bin, source: w.source || 'path' }
				version = w.version || null
			}
			wslResolvedDistro = w?.distro || inst.wslDistro
		} else {
			resolved = resolveHarnessBinary(inst.driver, inst.binaryPath)
			if (resolved?.bin) {
				const vr = await runCaptureEnv(resolved.bin, ['--version'], env, 5000)
				if (vr.code === 0) version = stripAnsi(vr.stdout || vr.stderr).trim().split(/\r?\n/)[0]?.slice(0, 60) || null
			}
		}
		const auth = checkAuthPresence(inst)
		const quota = HREG.quotaState.get(inst.id) || null
		const activeQuota = quota && quota.resetAt && quota.resetAt <= Date.now() ? null : quota
		const models = includeModels && resolved?.bin ? await probeModels(inst, resolved.bin, env, { version }) : (HREG.modelsCache.get(inst.id)?.items || [])
		const loggedIn = auth.loggedIn || (inst.driver === 'antigravity' && models.length > 0)
		const accountHint = auth.accountHint || (inst.driver === 'antigravity' && models.length > 0 ? 'Signed in (OS keyring)' : null)
		out.push({
			...sanitizeInstance(inst),
			installed: !!resolved,
			binary: resolved?.bin || null,
			binarySource: resolved?.source || null,
			...(wslResolvedDistro ? { wslResolvedDistro } : {}),
			version,
			loggedIn,
			accountHint,
			capabilities: capabilitiesFor(inst.driver),
			models,
			quota: activeQuota,
		})
	}
	const managedAgy = findManagedAgy()
	const managedCodex = findManagedCodex()
	const winCodexLoggedIn = platform() === 'win32' && existsSync(join(HOME, '.codex', 'auth.json'))
	return {
		items: out,
		managedAntigravity: managedAgy,
		managedCodex,
		wslDistros,
		winCodexLoggedIn,
		platform: platform(),
		target: agyCliTarget(),
		codexTarget: codexNpmTarget()?.tag || null,
	}
}

function harnessSaveInstance(args) {
	const raw = args && typeof args === 'object' ? args : {}
	const driver = String(raw.driver || '').trim().toLowerCase()
	if (!['antigravity', 'codex', 'claude', 'cursor', 'acp'].includes(driver)) throw Object.assign(new Error('unsupported driver: ' + driver), { code: 'harness/bad-driver' })
	const id = typeof raw.id === 'string' && /^[a-zA-Z0-9._-]{2,64}$/.test(raw.id.trim()) ? raw.id.trim() : driver + '-' + Math.random().toString(36).slice(2, 8)
	const list = loadInstances()
	const prev = list.find((x) => x.id === id) || {}
	const defaultPerm = driver === 'codex' ? 'workspace-write' : driver === 'antigravity' ? 'auto' : 'default'
	const next = {
		id,
		driver,
		label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : (prev.label || driver),
		binaryPath: typeof raw.binaryPath === 'string' ? raw.binaryPath.trim() : (prev.binaryPath || ''),
		dataDir: typeof raw.dataDir === 'string' ? raw.dataDir.trim() : (prev.dataDir || ''),
		shadowHome: typeof raw.shadowHome === 'string' ? raw.shadowHome.trim() : (prev.shadowHome || ''),
		wslDistro: driver === 'codex' && typeof raw.wslDistro === 'string' ? raw.wslDistro.trim() : (driver === 'codex' ? (prev.wslDistro || '') : ''),
		authMethod: typeof raw.authMethod === 'string' ? raw.authMethod.trim() : (prev.authMethod || (driver === 'antigravity' ? 'google' : '')),
		gcpProject: typeof raw.gcpProject === 'string' ? raw.gcpProject.trim() : (prev.gcpProject || ''),
		gcpLocation: typeof raw.gcpLocation === 'string' ? raw.gcpLocation.trim() : (prev.gcpLocation || ''),
		defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : (prev.defaultModel || ''),
		permissionMode: typeof raw.permissionMode === 'string' && raw.permissionMode.trim() ? raw.permissionMode.trim() : (prev.permissionMode || defaultPerm),
		commandArgs: Array.isArray(raw.commandArgs) ? raw.commandArgs.map(String).slice(0, 32) : (prev.commandArgs || undefined),
		enabled: raw.enabled === undefined ? (prev.enabled !== false) : !!raw.enabled,
		// Keep existing secret unless explicitly replaced or cleared.
		apiKey: raw.clearApiKey ? '' : (typeof raw.apiKey === 'string' && raw.apiKey.trim() ? raw.apiKey.trim() : (prev.apiKey || '')),
		env: raw.env && typeof raw.env === 'object' ? raw.env : (prev.env || undefined),
	}
	if (!next.wslDistro) {
		if (next.dataDir) try { mkdirSync(expandHome(next.dataDir), { recursive: true }) } catch {}
		if (next.shadowHome) try { mkdirSync(expandHome(next.shadowHome), { recursive: true }) } catch {}
	}
	const updated = [...list.filter((x) => x.id !== id), next]
	writeProvidersFile(updated)
	HREG.modelsCache.delete(id)
	HREG.wslCache.clear()
	return { ok: true, instance: sanitizeInstance(next) }
}

function harnessDeleteInstance({ id } = {}) {
	if (!id || typeof id !== 'string') throw Object.assign(new Error('instance id required'), { code: 'harness/bad-id' })
	const list = loadInstances().filter((x) => x.id !== id)
	writeProvidersFile(list)
	HREG.modelsCache.delete(id)
	HREG.quotaState.delete(id)
	return { ok: true, deleted: id }
}

async function fetchCodexNpmAsset(p, a) {
	const tgt = codexNpmTarget(p, a)
	if (!tgt) throw Object.assign(new Error('unsupported platform/arch for managed Codex: ' + p + '/' + a), { code: 'harness/unsupported-platform' })
	const latRes = await fetch(CODEX_NPM_REGISTRY + '/latest', { headers: { 'user-agent': 'dsh-fleet-agent' } })
	if (!latRes.ok) throw Object.assign(new Error('failed to fetch @openai/codex latest metadata: HTTP ' + latRes.status), { code: 'harness/install-failed' })
	const lat = await latRes.json()
	const version = String(lat?.version || '').trim()
	if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw Object.assign(new Error('invalid @openai/codex version: ' + version), { code: 'harness/install-failed' })
	const pkgRes = await fetch(CODEX_NPM_REGISTRY + '/' + encodeURIComponent(version + '-' + tgt.tag), { headers: { 'user-agent': 'dsh-fleet-agent' } })
	if (!pkgRes.ok) throw Object.assign(new Error('failed to fetch @openai/codex ' + version + '-' + tgt.tag + ': HTTP ' + pkgRes.status), { code: 'harness/install-failed' })
	const pkg = await pkgRes.json()
	const url = String(pkg?.dist?.tarball || '')
	const integrity = String(pkg?.dist?.integrity || '')
	if (!url.startsWith(CODEX_NPM_REGISTRY + '/-/')) throw Object.assign(new Error('unexpected @openai/codex tarball URL'), { code: 'harness/install-failed' })
	if (!/^sha512-[A-Za-z0-9+/=]+$/.test(integrity)) throw Object.assign(new Error('missing SHA-512 integrity hash for @openai/codex'), { code: 'harness/install-failed' })
	const dRes = await fetch(url, { headers: { 'user-agent': 'dsh-fleet-agent' } })
	if (!dRes.ok) throw Object.assign(new Error('failed to download @openai/codex ' + version + ': HTTP ' + dRes.status), { code: 'harness/install-failed' })
	const bytes = Buffer.from(await dRes.arrayBuffer())
	const gotSri = 'sha512-' + createHash('sha512').update(bytes).digest('base64')
	if (gotSri !== integrity) throw Object.assign(new Error('SHA-512 integrity mismatch for @openai/codex ' + version), { code: 'harness/install-checksum' })
	return { version, tgt, bytes }
}

async function installManagedCodex({ wslDistro } = {}) {
	const distro = typeof wslDistro === 'string' ? wslDistro.trim() : ''
	if (distro) {
		if (platform() !== 'win32') throw Object.assign(new Error('WSL install is only supported on Windows'), { code: 'harness/unsupported' })
		const probe = await runCaptureEnv(wslExe(), [...wslDistroArgs(distro), '--', 'sh', '-c', 'printf "%s|%s" "$WSL_DISTRO_NAME" "$(uname -m)"'], { ...process.env, WSL_UTF8: '1' }, 10_000)
		if (probe.code !== 0) throw Object.assign(new Error('Could not reach WSL distro ' + distro + ': ' + (probe.stderr || probe.stdout).trim()), { code: 'harness/install-failed' })
		const [resolvedDistroRaw, unameM] = stripAnsi(probe.stdout).replace(/\u0000/g, '').trim().split('|')
		const resolvedDistro = resolvedDistroRaw || distro
		const wslArch = /aarch64|arm64/i.test(unameM || '') ? 'arm64' : 'x64'
		const { version, tgt, bytes } = await fetchCodexNpmAsset('linux', wslArch)
		const tmpDir = join(managedCodexRoot(), '.wsl-tmp-' + process.pid + '-' + Date.now())
		mkdirSync(tmpDir, { recursive: true })
		const tmpTgz = join(tmpDir, 'codex.tgz')
		try {
			writeFileSync(tmpTgz, bytes)
			const tgzWsl = winToWslPath(tmpTgz)
			const installScript = [
				'set -eu',
				'ROOT="$HOME/.dsh-fleet/managed/codex"',
				'VER="$1"',
				'TRIPLE="$2"',
				'TGZ="$3"',
				'TMP="$ROOT/.tmp-$$"',
				'rm -rf "$TMP" && mkdir -p "$TMP"',
				'tar -xzf "$TGZ" -C "$TMP"',
				'BIN="$TMP/package/vendor/$TRIPLE/bin/codex"',
				'if [ ! -f "$BIN" ]; then echo "codex binary missing in archive" >&2; exit 1; fi',
				'chmod +x "$TMP/package/vendor/$TRIPLE/bin"/* 2>/dev/null || true',
				'[ -d "$TMP/package/vendor/$TRIPLE/path" ] && chmod +x "$TMP/package/vendor/$TRIPLE/path"/* 2>/dev/null || true',
				'rm -rf "$ROOT/$VER" && mv "$TMP" "$ROOT/$VER"',
				'ln -sfn "$ROOT/$VER/package/vendor/$TRIPLE" "$ROOT/current"',
				'mkdir -p "$HOME/.local/bin"',
				'if [ ! -e "$HOME/.local/bin/codex" ] || [ -L "$HOME/.local/bin/codex" ]; then ln -sfn "$ROOT/current/bin/codex" "$HOME/.local/bin/codex"; fi',
				'printf "%s" "$ROOT/current/bin/codex"',
			].join('\n')
			const res = await runCaptureEnv(wslExe(), [...wslDistroArgs(resolvedDistro), '--', 'sh', '-c', installScript, '_', version, tgt.triple, tgzWsl], { ...process.env, WSL_UTF8: '1' }, 180_000)
			if (res.code !== 0) throw new Error((res.stderr || res.stdout || 'WSL extract failed').slice(0, 400))
			const wslBin = stripAnsi(res.stdout).replace(/\u0000/g, '').trim()
			const list = loadInstances()
			const hasWsl = list.some((x) => x.driver === 'codex' && (x.wslDistro === resolvedDistro || (distro === 'default' && x.wslDistro === 'default')))
			if (!hasWsl) {
				const slug = resolvedDistro.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'default'
				list.push({ id: 'codex-wsl-' + slug, driver: 'codex', label: 'Codex (WSL · ' + resolvedDistro + ')', wslDistro: resolvedDistro, permissionMode: 'workspace-write', enabled: true })
				writeProvidersFile(list)
			}
			HREG.wslCache.clear()
			HREG.modelsCache.clear()
			return { ok: true, version, bin: wslBin, wslDistro: resolvedDistro }
		} catch (e) {
			throw Object.assign(new Error('WSL Codex install failed: ' + (e?.message || e)), { code: 'harness/install-failed' })
		} finally {
			try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
		}
	}

	const { version, tgt, bytes } = await fetchCodexNpmAsset(platform(), arch())
	const root = managedCodexRoot()
	const verDir = join(root, version)
	const tmpDir = join(root, '.tmp-' + process.pid + '-' + Date.now())
	mkdirSync(tmpDir, { recursive: true })
	let binPath = ''
	let vendorPathDir = null
	try {
		const tgz = join(tmpDir, 'codex.tgz')
		writeFileSync(tgz, bytes)
		const untar = await runCaptureEnv('tar', ['-xzf', tgz, '-C', tmpDir], process.env, 180_000)
		if (untar.code !== 0) throw new Error('tar extract failed: ' + untar.stderr.slice(0, 300))
		rmSync(tgz, { force: true })
		const expectedRel = join('package', 'vendor', tgt.triple, 'bin', tgt.execName)
		let found = join(tmpDir, expectedRel)
		if (!existsSync(found)) found = findFileRecursive(tmpDir, [tgt.execName]) || ''
		if (!found || !existsSync(found)) throw new Error('extracted archive did not contain ' + tgt.execName)
		if (platform() !== 'win32') {
			try {
				for (const ent of readdirSync(dirname(found))) chmodSync(join(dirname(found), ent), 0o755)
			} catch { try { chmodSync(found, 0o755) } catch {} }
		}
		const vPathTmp = join(tmpDir, 'package', 'vendor', tgt.triple, 'path')
		if (existsSync(vPathTmp)) {
			if (platform() !== 'win32') {
				try { for (const ent of readdirSync(vPathTmp)) chmodSync(join(vPathTmp, ent), 0o755) } catch {}
			}
			vendorPathDir = join(verDir, 'package', 'vendor', tgt.triple, 'path')
		}
		binPath = join(verDir, found.slice(tmpDir.length + 1))
		rmSync(verDir, { recursive: true, force: true })
		renameSync(tmpDir, verDir)
		const activeTmp = join(root, '.active-' + process.pid + '.json')
		writeFileSync(activeTmp, JSON.stringify({ version, bin: binPath, vendorPathDir, installedAt: Date.now() }, null, 2) + '\n')
		renameSync(activeTmp, join(root, 'active.json'))
	} catch (e) {
		try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
		throw Object.assign(new Error('Codex install failed: ' + (e?.message || e)), { code: 'harness/install-failed' })
	}
	const list = loadInstances()
	if (!list.some((x) => x.driver === 'codex' && !x.wslDistro)) {
		list.push({ id: 'codex-default', driver: 'codex', label: 'Codex', permissionMode: 'workspace-write', enabled: true })
		writeProvidersFile(list)
	}
	for (const inst of list) if (inst.driver === 'codex') HREG.modelsCache.delete(inst.id)
	return { ok: true, version, bin: binPath }
}

/** Managed CLI installer for Antigravity (official Google manifest) and Codex (@openai/codex npm SHA-512 verified). */
async function harnessInstall({ driver = 'antigravity', wslDistro } = {}) {
	if (driver === 'codex') return installManagedCodex({ wslDistro })
	if (driver !== 'antigravity') throw Object.assign(new Error('managed install is supported for antigravity and codex'), { code: 'harness/unsupported' })
	const target = agyCliTarget()
	if (!target) throw Object.assign(new Error('unsupported platform/arch for managed Antigravity: ' + platform() + '/' + arch()), { code: 'harness/unsupported-platform' })
	const mRes = await fetch(AGY_MANIFEST_BASE + '/' + target + '.json', { headers: { 'user-agent': 'dsh-fleet-agent' } })
	if (!mRes.ok) throw Object.assign(new Error('failed to fetch Antigravity manifest: HTTP ' + mRes.status), { code: 'harness/install-failed' })
	const asset = parseAgyRelease(await mRes.json())
	if (!asset) throw Object.assign(new Error('Antigravity release manifest failed validation'), { code: 'harness/install-failed' })
	const dRes = await fetch(asset.url, { headers: { 'user-agent': 'dsh-fleet-agent' } })
	if (!dRes.ok) throw Object.assign(new Error('failed to download Antigravity ' + asset.version + ': HTTP ' + dRes.status), { code: 'harness/install-failed' })
	const bytes = Buffer.from(await dRes.arrayBuffer())
	const gotHash = createHash('sha512').update(bytes).digest('hex')
	if (gotHash !== asset.sha512) throw Object.assign(new Error('SHA-512 checksum mismatch for Antigravity ' + asset.version), { code: 'harness/install-checksum' })
	const root = managedAgyRoot()
	const verDir = join(root, asset.version)
	const tmpDir = join(root, '.tmp-' + process.pid + '-' + Date.now())
	mkdirSync(tmpDir, { recursive: true })
	let binPath = ''
	try {
		if (asset.format === 'executable') {
			binPath = join(verDir, asset.execName)
			writeFileSync(join(tmpDir, asset.execName), bytes)
		} else {
			const tgz = join(tmpDir, 'agy.tar.gz')
			writeFileSync(tgz, bytes)
			const untar = await runCaptureEnv('tar', ['-xzf', tgz, '-C', tmpDir], process.env, 120_000)
			if (untar.code !== 0) throw new Error('tar extract failed: ' + untar.stderr.slice(0, 300))
			rmSync(tgz, { force: true })
			const found = findFileRecursive(tmpDir, ['agy', 'antigravity'])
			if (!found) throw new Error('extracted archive did not contain agy/antigravity binary')
			chmodSync(found, 0o755)
			binPath = join(verDir, found.slice(tmpDir.length + 1))
		}
		rmSync(verDir, { recursive: true, force: true })
		renameSync(tmpDir, verDir)
		const activeTmp = join(root, '.active-' + process.pid + '.json')
		writeFileSync(activeTmp, JSON.stringify({ version: asset.version, bin: binPath, installedAt: Date.now() }, null, 2) + '\n')
		renameSync(activeTmp, join(root, 'active.json'))
	} catch (e) {
		try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
		throw Object.assign(new Error('Antigravity install failed: ' + (e?.message || e)), { code: 'harness/install-failed' })
	}
	// Ensure at least one antigravity instance exists
	const list = loadInstances()
	if (!list.some((x) => x.driver === 'antigravity')) {
		list.push({ id: 'agy-default', driver: 'antigravity', label: 'Antigravity', authMethod: 'google', permissionMode: 'auto', enabled: true })
		writeProvidersFile(list)
	}
	return { ok: true, version: asset.version, bin: binPath }
}

function findFileRecursive(dir, names, depth = 0) {
	if (depth > 5) return null
	for (const ent of readdirSync(dir, { withFileTypes: true })) {
		const p = join(dir, ent.name)
		if (ent.isFile() && names.includes(ent.name)) return p
		if (ent.isDirectory()) { const r = findFileRecursive(p, names, depth + 1); if (r) return r }
	}
	return null
}

/** Remote headless sign-in (starts CLI OAuth/device login and captures auth URL & code). */
async function harnessAuthStart({ instanceId, syncFromWindows } = {}) {
	const inst = loadInstances().find((x) => x.id === instanceId)
	if (!inst) throw Object.assign(new Error('unknown provider instance: ' + instanceId), { code: 'harness/not-found' })

	// Convenient one-click copy of Windows Codex auth.json into a WSL Codex instance.
	if (syncFromWindows && isWslCodex(inst)) {
		const srcAuth = join(HOME, '.codex', 'auth.json')
		if (!existsSync(srcAuth)) throw Object.assign(new Error('No Windows Codex login found at ' + srcAuth), { code: 'harness/not-found' })
		const w = await probeWslCodex(inst, true)
		if (!w?.ok || !w.codexHome) throw Object.assign(new Error('Could not resolve WSL CODEX_HOME for ' + inst.wslDistro), { code: 'harness/install-failed' })
		const srcWsl = winToWslPath(srcAuth)
		const cp = await runCaptureEnv(wslExe(), [...wslDistroArgs(inst.wslDistro), '--', 'sh', '-c', 'mkdir -p "$1" && cp "$2" "$1/auth.json" && chmod 600 "$1/auth.json"', '_', w.codexHome, srcWsl], { ...process.env, WSL_UTF8: '1' }, 10_000)
		if (cp.code !== 0) throw Object.assign(new Error('Failed to copy Windows login to WSL: ' + (cp.stderr || cp.stdout).trim()), { code: 'harness/auth-failed' })
		HREG.modelsCache.delete(inst.id)
		HREG.wslCache.clear()
		return { authId: null, status: 'done', mode: 'sync', synced: true, output: 'Copied Windows Codex login into WSL.' }
	}

	const env = buildInstanceEnv(inst)
	let spawnBin = null
	let spawnArgs = []
	let mode = 'code'
	if (isWslCodex(inst)) {
		const w = await probeWslCodex(inst, true)
		if (!w?.bin) throw Object.assign(new Error('codex is not installed inside WSL (' + inst.wslDistro + ')'), { code: 'harness/not-installed' })
		spawnBin = wslExe()
		const wslEnv = []
		const targetDir = inst.shadowHome || inst.dataDir
		if (targetDir) wslEnv.push('CODEX_HOME=' + targetDir)
		spawnArgs = [...wslDistroArgs(inst.wslDistro), '--', ...(wslEnv.length ? ['env', ...wslEnv] : []), w.bin, 'login', '--device-auth']
		env.WSL_UTF8 = '1'
		mode = 'device'
	} else {
		const resolved = resolveHarnessBinary(inst.driver, inst.binaryPath)
		if (!resolved) throw Object.assign(new Error(inst.driver + ' binary is not installed'), { code: 'harness/not-installed' })
		spawnBin = resolved.bin
		if (inst.driver === 'antigravity') {
			const gHome = agyHomeOf(inst)
			try { mkdirSync(gHome, { recursive: true }) } catch {}
			// Force headless SSH code/URL login flow during explicit Sign in.
			env.SSH_CONNECTION = env.SSH_CONNECTION || '127.0.0.1 0 127.0.0.1 0'
			spawnArgs = ['acp', '--login', '--gemini-dir', gHome]
		} else if (inst.driver === 'codex') {
			spawnArgs = ['login', '--device-auth']
			if (inst.shadowHome) env.CODEX_HOME = expandHome(inst.shadowHome)
			mode = 'device'
		} else if (inst.driver === 'claude') {
			spawnArgs = ['auth', 'login']
		} else {
			throw Object.assign(new Error('interactive login not needed for ' + inst.driver), { code: 'harness/unsupported' })
		}
	}
	const authId = 'auth_' + Math.random().toString(36).slice(2, 10)
	const child = spawn(spawnBin, spawnArgs, { env, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(spawnBin), stdio: ['pipe', 'pipe', 'pipe'] })
	const rec = { authId, instanceId, driver: inst.driver, mode, child, url: null, deviceCode: null, output: '', status: 'pending', createdAt: Date.now() }
	HREG.auths.set(authId, rec)
	const onChunk = (d) => {
		rec.output = (rec.output + stripAnsi(String(d)).replace(/\u0000/g, '')).slice(-8000)
		if (!rec.url) {
			const m = /https?:\/\/[^\s"'<>]+/i.exec(rec.output)
			if (m) rec.url = m[0]
		}
		if (rec.mode === 'device' && !rec.deviceCode) {
			rec.deviceCode = parseCodexDeviceCode(rec.output)
		}
	}
	child.stdout.on('data', onChunk)
	child.stderr.on('data', onChunk)
	child.on('close', (code) => {
		rec.status = code === 0 ? 'done' : 'failed'
		rec.exitCode = code
		if (code === 0) {
			HREG.modelsCache.delete(instanceId)
			HREG.wslCache.clear()
		}
	})
	// Wait up to 25s for the auth URL (and device code for Codex)
	const deadline = Date.now() + 25_000
	while (rec.status === 'pending' && Date.now() < deadline) {
		if (rec.mode === 'device' ? (rec.url && rec.deviceCode) : !!rec.url) break
		await new Promise((r) => setTimeout(r, 200))
	}
	return { authId, status: rec.status, mode: rec.mode, url: rec.url, deviceCode: rec.deviceCode, output: rec.output.slice(-1500) }
}

function harnessAuthStatus({ authId } = {}) {
	const rec = HREG.auths.get(authId)
	if (!rec) throw Object.assign(new Error('unknown auth session'), { code: 'harness/not-found' })
	const out = { authId, status: rec.status, mode: rec.mode, url: rec.url, deviceCode: rec.deviceCode, output: rec.output.slice(-1500) }
	if (rec.status === 'done') {
		HREG.modelsCache.delete(rec.instanceId)
		HREG.auths.delete(authId)
	}
	return out
}

async function harnessAuthSubmit({ authId, code } = {}) {
	const rec = HREG.auths.get(authId)
	if (!rec) throw Object.assign(new Error('unknown auth session'), { code: 'harness/not-found' })
	if (rec.status === 'pending' && typeof code === 'string' && code.trim()) {
		const eol = platform() === 'win32' ? '\r\n' : '\n'
		try { rec.child.stdin.write(code.trim() + eol) } catch {}
		// Wait up to 20s for the CLI to exchange the code and write the token file
		const deadline = Date.now() + 20_000
		while (rec.status === 'pending' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200))
	}
	if (rec.status === 'done') {
		HREG.modelsCache.delete(rec.instanceId)
		HREG.auths.delete(authId)
	}
	return { authId, status: rec.status, mode: rec.mode, url: rec.url, deviceCode: rec.deviceCode, output: rec.output.slice(-1500) }
}

function harnessAuthCancel({ authId } = {}) {
	const rec = HREG.auths.get(authId)
	if (rec) { try { rec.child.kill('SIGTERM') } catch {}; HREG.auths.delete(authId) }
	return { ok: true }
}

// ---------------- native thread listing & transcripts across drivers ----------------

export function isCodexBoilerplate(text) {
	const t = String(text || '').trim()
	if (!t) return true
	return /^(?:<environment_context>|<permissions instructions>|<collaboration_mode>|<INSTRUCTIONS>|# AGENTS\.md instructions|<user_instructions>|<system-reminder>)/i.test(t)
}

export function parseCodexRolloutMeta(content, fallbackId = '') {
	let id = fallbackId, cwd = null, title = null, model = null
	const lines = String(content || '').split(/\r?\n/)
	for (let i = 0; i < lines.length && i < 80; i++) {
		const line = lines[i].trim()
		if (!line) continue
		let j
		try { j = JSON.parse(line) } catch { continue }
		if (j.type === 'session_meta' && j.payload) {
			id = j.payload.id || id
			cwd = normalizeCodexCwd(j.payload.cwd) || cwd
			model = j.payload.model || model
		}
		if (!model && j.type === 'turn_context' && j.payload?.model) model = j.payload.model
		if (!title && j.type === 'event_msg' && j.payload?.type === 'user_message' && typeof j.payload.message === 'string') {
			const clean = j.payload.message.trim()
			if (clean && !isCodexBoilerplate(clean)) title = clean.replace(/\s+/g, ' ').slice(0, 100)
		}
		if (!title && j.type === 'response_item' && j.payload?.type === 'message' && j.payload.role === 'user') {
			const c = j.payload.content
			const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join(' ') : ''
			const clean = txt.trim()
			if (clean && !isCodexBoilerplate(clean)) title = clean.replace(/\s+/g, ' ').slice(0, 100)
		}
		if (id && cwd && title && model) break
	}
	return { id, cwd, title, model }
}

export function parseCodexRolloutTranscript(content) {
	const messages = []
	const eventFallback = []
	let hasResponseItems = false
	for (const rawLine of String(content || '').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line) continue
		let j
		try { j = JSON.parse(line) } catch { continue }
		if (j.type === 'response_item' && j.payload) {
			const p = j.payload
			if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
				const raw = Array.isArray(p.content) ? p.content : (typeof p.content === 'string' ? [{ text: p.content }] : [])
				const txt = raw.map((c) => c?.text || '').filter(Boolean).join('\n').trim()
				if (!txt) continue
				if (p.role === 'user' && isCodexBoilerplate(txt)) continue
				hasResponseItems = true
				messages.push({ role: p.role, content: [{ type: 'text', text: txt }] })
			} else if (p.type === 'reasoning') {
				const parts = Array.isArray(p.summary) ? p.summary.map((s) => s?.text || '').filter(Boolean) : []
				const txt = parts.join('\n').trim()
				if (txt) {
					hasResponseItems = true
					messages.push({ role: 'assistant', content: [{ type: 'reasoning', text: txt }] })
				}
			} else if (p.type === 'function_call' || p.type === 'custom_tool_call') {
				hasResponseItems = true
				let args = p.arguments ?? p.input ?? null
				if (typeof args === 'string') { try { args = JSON.parse(args) } catch {} }
				messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: String(p.call_id || p.id || ''), name: p.name || 'tool', args }] })
			} else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
				hasResponseItems = true
				const out = typeof p.output === 'string'
					? p.output
					: Array.isArray(p.output)
						? p.output.map((x) => (typeof x === 'string' ? x : (x?.text ?? ''))).filter(Boolean).join('\n')
						: JSON.stringify(p.output ?? '')
				messages.push({ role: 'assistant', content: [{ type: 'tool-result', id: String(p.call_id || p.id || ''), name: p.name || 'tool', text: out.slice(0, 20000), isError: false }] })
			}
		} else if (j.type === 'event_msg' && j.payload) {
			if (j.payload.type === 'user_message' && typeof j.payload.message === 'string' && j.payload.message.trim()) {
				eventFallback.push({ role: 'user', content: [{ type: 'text', text: j.payload.message.trim() }] })
			} else if (j.payload.type === 'agent_message' && typeof j.payload.message === 'string' && j.payload.message.trim()) {
				eventFallback.push({ role: 'assistant', content: [{ type: 'text', text: j.payload.message.trim() }] })
			}
		}
	}
	return hasResponseItems ? messages : eventFallback
}

async function listCodexThreads(inst, limit = 40) {
	if (isWslCodex(inst) && !cachedWslCodexInfo(inst)) await probeWslCodex(inst).catch(() => null)
	const base = codexHomeDir(inst)
	if (!base || !existsSync(base)) return []
	const wslInfo = cachedWslCodexInfo(inst)
	const byId = new Map()

	// 1. Fast authoritative index from state_5.sqlite (shared by Codex Desktop + Codex CLI)
	const dbPath = join(base, 'state_5.sqlite')
	if (existsSync(dbPath)) {
		const sq = await sqlite()
		if (sq?.DatabaseSync) {
			let db
			try {
				db = new sq.DatabaseSync(dbPath, { readOnly: true })
				const rows = db.prepare(
					'SELECT id, rollout_path, cwd, title, name, first_user_message, preview, model, updated_at, updated_at_ms FROM threads WHERE archived = 0 ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT ?'
				).all(Math.max(1, limit))
				for (const r of rows) {
					if (!r?.id) continue
					let file = r.rollout_path || null
					if (file && isWslCodex(inst) && wslInfo?.codexHome && wslInfo?.codexHomeWin && file.startsWith(wslInfo.codexHome)) {
						file = join(wslInfo.codexHomeWin, file.slice(wslInfo.codexHome.length).replace(/^\/+/, '').replace(/\//g, '\\'))
					}
					const rawTitle = (r.name || r.title || r.first_user_message || r.preview || '').trim()
					const title = rawTitle && !isCodexBoilerplate(rawTitle) ? rawTitle.replace(/\s+/g, ' ').slice(0, 100) : 'Codex thread'
					const updatedAt = Number(r.updated_at_ms || (r.updated_at ? r.updated_at * 1000 : 0)) || 0
					byId.set(r.id, { threadId: r.id, instanceId: inst.id, driver: 'codex', cwd: normalizeCodexCwd(r.cwd), title, model: r.model || null, updatedAt, file })
				}
			} catch {} finally { try { db?.close() } catch {} }
		}
	}

	// 2. Scan sessions/**/*.jsonl (catches threads not yet indexed in sqlite or older Codex versions)
	const root = join(base, 'sessions')
	if (existsSync(root)) {
		const files = []
		const walk = (d, depth = 0) => {
			if (depth > 4) return
			let ents; try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
			for (const e of ents) {
				const p = join(d, e.name)
				if (e.isDirectory()) walk(p, depth + 1)
				else if (e.isFile() && e.name.endsWith('.jsonl')) { try { const st = statSync(p); files.push({ p, mtime: st.mtimeMs }) } catch {} }
			}
		}
		walk(root)
		files.sort((a, b) => b.mtime - a.mtime)
		for (const f of files.slice(0, limit)) {
			try {
				// Read enough bytes to span large session_meta lines (base_instructions can be >32KB).
				const raw = readFileSync(f.p, 'utf8')
				const head = raw.length > 262_144 ? raw.slice(0, 262_144) : raw
				const meta = parseCodexRolloutMeta(head, basename(f.p, '.jsonl'))
				const prev = byId.get(meta.id)
				if (prev) {
					if (!prev.file || !existsSync(prev.file)) prev.file = f.p
					if (!prev.cwd && meta.cwd) prev.cwd = meta.cwd
					if ((!prev.title || prev.title === 'Codex thread') && meta.title) prev.title = meta.title
					if (!prev.model && meta.model) prev.model = meta.model
					prev.updatedAt = Math.max(prev.updatedAt || 0, f.mtime)
				} else {
					byId.set(meta.id, { threadId: meta.id, instanceId: inst.id, driver: 'codex', cwd: meta.cwd, title: meta.title || 'Codex thread', model: meta.model, updatedAt: f.mtime, file: f.p })
				}
			} catch {}
		}
	}

	return [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit)
}

function listClaudeThreads(inst, limit = 40) {
	const root = join(expandHome(inst.dataDir) || join(HOME, '.claude'), 'projects')
	if (!existsSync(root)) return []
	const files = []
	let dirs; try { dirs = readdirSync(root, { withFileTypes: true }) } catch { return [] }
	for (const d of dirs) {
		if (!d.isDirectory()) continue
		const dp = join(root, d.name)
		let ents; try { ents = readdirSync(dp, { withFileTypes: true }) } catch { continue }
		for (const e of ents) {
			if (!e.isFile() || !e.name.endsWith('.jsonl')) continue
			const p = join(dp, e.name)
			try { const st = statSync(p); if (st.size > 0) files.push({ p, id: basename(e.name, '.jsonl'), mtime: st.mtimeMs }) } catch {}
		}
	}
	files.sort((a, b) => b.mtime - a.mtime)
	const out = []
	for (const f of files.slice(0, limit)) {
		try {
			const lines = readFileSync(f.p, 'utf8').slice(0, 24_000).split(/\r?\n/).filter(Boolean)
			let cwd = null, title = null, model = null
			for (const line of lines.slice(0, 40)) {
				const j = JSON.parse(line)
				if (!cwd && j.cwd) cwd = j.cwd
				if (!model && j.message?.model) model = j.message.model
				if (!title && j.type === 'user' && j.message?.content) {
					const c = j.message.content
					const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : ''
					if (txt.trim() && !txt.startsWith('<command-')) title = txt.trim().replace(/\s+/g, ' ').slice(0, 100)
				}
			}
			out.push({ threadId: f.id, instanceId: inst.id, driver: 'claude', cwd, title: title || 'Claude thread', model, updatedAt: f.mtime, file: f.p })
		} catch {}
	}
	return out
}

/** Minimal protobuf wire reader (varint + length-delimited) for Antigravity conversation SQLite blobs. */
function pbFields(buf) {
	const fields = []
	if (!buf || !buf.length) return fields
	const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
	let i = 0, n = b.length
	const readVarint = () => { let v = 0, sh = 0; while (i < n) { const c = b[i++]; v += (c & 0x7f) * (2 ** sh); sh += 7; if (!(c & 0x80)) break } return v }
	while (i < n) {
		const tag = readVarint()
		const fn = Math.floor(tag / 8), wt = tag & 7
		if (fn <= 0) break
		if (wt === 0) fields.push({ fn, wt, val: readVarint() })
		else if (wt === 2) { const len = readVarint(); if (len < 0 || i + len > n) break; fields.push({ fn, wt, buf: b.subarray(i, i + len) }); i += len }
		else if (wt === 1) { i += 8 }
		else if (wt === 5) { i += 4 }
		else break
	}
	return fields
}
const pbStr = (f) => (f && f.buf ? f.buf.toString('utf8') : '')

function fileUriToPath(uri) {
	if (!uri || !uri.startsWith('file://')) return null
	let p = uri.slice(7)
	try { p = decodeURIComponent(p) } catch {}
	if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1).replace(/\//g, '\\')
	return p || null
}

function openAgyDb(sq, dbPath) {
	try { return new sq.DatabaseSync(dbPath, { open: true, readOnly: true }) }
	catch { return new sq.DatabaseSync(dbPath, { open: true }) }
}

function agyConvDirsOf(inst) {
	const dirs = []
	const primary = join(agyHomeOf(inst), 'antigravity-cli', 'conversations')
	const fallback = join(HOME, '.gemini', 'antigravity-cli', 'conversations')
	dirs.push(primary)
	if (fallback !== primary) dirs.push(fallback)
	return dirs
}

function findAgyDbPath(inst, threadId) {
	for (const d of agyConvDirsOf(inst)) {
		const p = join(d, threadId + '.db')
		if (existsSync(p)) return p
	}
	return null
}

async function readAgyDbMeta(dbPath) {
	const sq = await sqlite()
	if (!sq) return {}
	let db
	try {
		db = openAgyDb(sq, dbPath)
		let cwd = null, firstPrompt = null
		const mRow = db.prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ? LIMIT 1').get('main')
		if (mRow && mRow.data) {
			const mf = pbFields(mRow.data)
			const f7 = mf.find((x) => x.fn === 7 && x.buf)
			if (f7) cwd = fileUriToPath(pbStr(f7))
			if (!cwd) {
				const f1 = mf.find((x) => x.fn === 1 && x.buf)
				if (f1) { const s1 = pbFields(f1.buf).find((x) => x.fn === 1 && x.buf); if (s1) cwd = fileUriToPath(pbStr(s1)) }
			}
		}
		const sRow = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC LIMIT 1').get()
		if (sRow && sRow.step_payload) {
			const f19 = pbFields(sRow.step_payload).find((x) => x.fn === 19 && x.buf)
			if (f19) {
				const f2 = pbFields(f19.buf).find((x) => x.fn === 2 && x.buf)
				if (f2) firstPrompt = pbStr(f2).trim().replace(/\s+/g, ' ').slice(0, 100)
			}
		}
		return { cwd, firstPrompt }
	} catch { return {} } finally { try { db?.close() } catch {} }
}

async function readAgyDbTranscript(dbPath) {
	const sq = await sqlite()
	if (!sq || !dbPath || !existsSync(dbPath)) return []
	let db
	try {
		db = openAgyDb(sq, dbPath)
		const rows = db.prepare('SELECT idx, step_type, status, step_payload FROM steps ORDER BY idx ASC').all()
		const messages = []
		for (const row of rows) {
			if (!row.step_payload) continue
			const top = pbFields(row.step_payload)
			if (row.step_type === 14) {
				const f19 = top.find((x) => x.fn === 19 && x.buf)
				if (!f19) continue
				const sub = pbFields(f19.buf)
				const f2 = sub.find((x) => x.fn === 2 && x.buf)
				let txt = pbStr(f2).trim()
				if (!txt) { const f3 = sub.find((x) => x.fn === 3 && x.buf); if (f3) txt = pbStr(pbFields(f3.buf).find((x) => x.fn === 1 && x.buf)).trim() }
				if (txt) messages.push({ role: 'user', content: [{ type: 'text', text: txt }] })
			} else if (row.step_type === 15) {
				const f20 = top.find((x) => x.fn === 20 && x.buf)
				if (!f20) continue
				const sub = pbFields(f20.buf)
				const blocks = []
				const think = pbStr(sub.find((x) => x.fn === 3 && x.buf)).trim()
				if (think) blocks.push({ type: 'reasoning', text: think })
				const ans = (pbStr(sub.find((x) => x.fn === 1 && x.buf)) || pbStr(sub.find((x) => x.fn === 8 && x.buf))).trim()
				if (ans) blocks.push({ type: 'text', text: ans })
				for (const tc of sub.filter((x) => x.fn === 7 && x.buf)) {
					const tf = pbFields(tc.buf)
					const id = pbStr(tf.find((x) => x.fn === 1 && x.buf))
					const name = pbStr(tf.find((x) => x.fn === 2 && x.buf)) || 'tool'
					const rawArgs = pbStr(tf.find((x) => x.fn === 3 && x.buf))
					let args = rawArgs; try { args = JSON.parse(rawArgs) } catch {}
					blocks.push({ type: 'tool-call', id, name, args })
				}
				if (blocks.length) messages.push({ role: 'assistant', content: blocks })
			} else {
				// Tool execution step (e.g. step_type 132 = run_command)
				const f5 = top.find((x) => x.fn === 5 && x.buf)
				const f4 = f5 && pbFields(f5.buf).find((x) => x.fn === 4 && x.buf)
				if (f4) {
					const tf = pbFields(f4.buf)
					const id = pbStr(tf.find((x) => x.fn === 1 && x.buf))
					const name = pbStr(tf.find((x) => x.fn === 2 && x.buf)) || 'tool'
					const isErr = row.status === 6 || row.status === 5
					const statusMsg = row.status === 6 ? 'Tool call was blocked or cancelled (permission required)' : row.status === 5 ? 'Tool call failed' : 'Completed'
					messages.push({ role: 'assistant', content: [{ type: 'tool-result', id, name, text: statusMsg, isError: isErr }] })
				}
			}
		}
		return messages
	} catch { return [] } finally { try { db?.close() } catch {} }
}

async function listAgyThreads(inst, limit = 40) {
	const titlesById = new Map()
	const runningById = new Map()
	const resolved = resolveHarnessBinary('antigravity', inst.binaryPath)
	if (resolved) {
		const restoreAgy = swapAgyAuth(inst)
		try {
			const r = await runCaptureEnv(resolved.bin, ['conversations', 'list'], buildInstanceEnv(inst), 12_000)
			if (r.code === 0) {
				for (const line of stripAnsi(r.stdout).split(/\r?\n/)) {
					const m = /^([0-9a-f-]{8,64})\s+(.+)$/i.exec(line.trim())
					if (!m) continue
					const sm = /^\d+(?:\.\d+)?\s*[KMGB]+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(active|idle|running|done|failed)\s*(.*)$/i.exec(m[2].trim())
					const title = sm ? sm[3].trim() : m[2].trim()
					if (title && title !== '(untitled)') titlesById.set(m[1], title)
					if (sm && /^(active|running)$/i.test(sm[2])) runningById.set(m[1], true)
				}
			}
		} finally { restoreAgy() }
	}
	const out = []
	const seen = new Set()
	const filesById = new Map()
	for (const convDir of agyConvDirsOf(inst)) {
		if (!existsSync(convDir)) continue
		try {
			for (const e of readdirSync(convDir, { withFileTypes: true })) {
				if (!e.isFile() || !e.name.endsWith('.db')) continue
				const id = basename(e.name, '.db')
				const p = join(convDir, e.name)
				try {
					const mtime = statSync(p).mtimeMs
					const prev = filesById.get(id)
					if (!prev || mtime > prev.mtime) filesById.set(id, { id, p, mtime })
				} catch {}
			}
		} catch {}
	}
	const files = [...filesById.values()].sort((a, b) => b.mtime - a.mtime)
	for (const f of files.slice(0, limit)) {
		seen.add(f.id)
		const meta = await readAgyDbMeta(f.p)
		const title = titlesById.get(f.id) || meta.firstPrompt || ('Antigravity ' + f.id.slice(0, 8))
		out.push({ threadId: f.id, instanceId: inst.id, driver: 'antigravity', cwd: meta.cwd || null, title: title.slice(0, 100), updatedAt: f.mtime, running: !!runningById.get(f.id) })
	}
	// Include any conversations listed by CLI that didn't have a local .db in convDir
	for (const [id, title] of titlesById) {
		if (seen.has(id) || out.length >= limit) continue
		out.push({ threadId: id, instanceId: inst.id, driver: 'antigravity', cwd: null, title: title.slice(0, 100), updatedAt: 0, running: !!runningById.get(id) })
	}
	return out
}

async function harnessList({ instanceId, limit = 40 } = {}) {
	const list = loadInstances().filter((x) => x.enabled !== false && (!instanceId || x.id === instanceId))
	const items = []
	for (const inst of list) {
		if (inst.driver === 'codex') items.push(...(await listCodexThreads(inst, limit)))
		else if (inst.driver === 'claude') items.push(...listClaudeThreads(inst, limit))
		else if (inst.driver === 'antigravity') items.push(...(await listAgyThreads(inst, limit)))
		else if (inst.driver === 'cursor') {
			const cr = await cursorList({ limit }).catch(() => ({ items: [] }))
			for (const c of cr.items || []) items.push({ threadId: c.chatId, instanceId: inst.id, driver: 'cursor', cwd: c.cwd, title: c.name || 'Cursor chat', updatedAt: c.updatedAt || 0, running: !!c.running })
		}
	}
	items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
	return { items: items.slice(0, Math.min(200, Math.max(1, limit * 2))).map(({ file, ...rest }) => rest) }
}

async function harnessTranscript({ instanceId, threadId } = {}) {
	const inst = loadInstances().find((x) => x.id === instanceId)
	if (!inst) throw Object.assign(new Error('unknown instance: ' + instanceId), { code: 'harness/not-found' })
	if (inst.driver === 'cursor') return cursorTranscript({ chatId: threadId })
	if (inst.driver === 'antigravity') {
		const dbPath = findAgyDbPath(inst, threadId)
		const msgs = await readAgyDbTranscript(dbPath)
		return { threadId, instanceId, driver: 'antigravity', messages: msgs }
	}
	const messages = []
	if (inst.driver === 'claude') {
		const hit = listClaudeThreads(inst, 200).find((x) => x.threadId === threadId)
		if (hit?.file) {
			for (const line of readFileSync(hit.file, 'utf8').split(/\r?\n/).filter(Boolean)) {
				try {
					const j = JSON.parse(line)
					if (j.type !== 'user' && j.type !== 'assistant') continue
					const raw = j.message?.content
					const blocks = []
					if (typeof raw === 'string' && raw.trim()) blocks.push({ type: 'text', text: raw })
					else if (Array.isArray(raw)) for (const p of raw) {
						if (p?.type === 'text' && p.text) blocks.push({ type: 'text', text: p.text })
						else if (p?.type === 'thinking' && p.thinking) blocks.push({ type: 'reasoning', text: p.thinking })
						else if (p?.type === 'tool_use') blocks.push({ type: 'tool-call', id: String(p.id || ''), name: p.name || 'tool', args: p.input ?? null })
						else if (p?.type === 'tool_result') blocks.push({ type: 'tool-result', id: String(p.tool_use_id || ''), name: 'tool', text: typeof p.content === 'string' ? p.content.slice(0, 20000) : JSON.stringify(p.content ?? '').slice(0, 20000), isError: !!p.is_error })
					}
					if (blocks.length) messages.push({ role: j.type, content: blocks })
				} catch {}
			}
		}
	} else if (inst.driver === 'codex') {
		const hit = (await listCodexThreads(inst, 200)).find((x) => x.threadId === threadId)
		if (hit?.file && existsSync(hit.file)) {
			try { messages.push(...parseCodexRolloutTranscript(readFileSync(hit.file, 'utf8'))) } catch {}
		}
	}
	return { threadId, instanceId, driver: inst.driver, messages }
}

// ---------------- unified streaming runner (Antigravity / Codex / Claude / ACP / Cursor) ----------------

/**
 * `agy models`, `agy conversations`, and `agy --print` read `$HOME/.gemini/antigravity-cli/antigravity-oauth-token`
 * and ignore `GEMINI_HOME`. When an isolated Antigravity plan signed in with `agy acp --login --gemini-dir <gHome>`,
 * temporarily place its token at the default path for the duration of the command, then restore any prior file.
 */
function swapAgyAuth(inst) {
	if (inst.driver !== 'antigravity') return () => {}
	const gHome = agyHomeOf(inst)
	const defHome = join(HOME, '.gemini')
	if (gHome === defHome) return () => {}
	const src = agyTokenPathOf(gHome)
	if (!src) return () => {}
	const mainDir = join(defHome, 'antigravity-cli')
	const mainTok = join(mainDir, 'antigravity-oauth-token')
	const bak = join(mainDir, '.antigravity-oauth-token.fleet-bak-' + process.pid + '-' + Date.now())
	let hadMain = false
	try {
		mkdirSync(mainDir, { recursive: true })
		if (existsSync(mainTok)) { copyFileSync(mainTok, bak); hadMain = true }
		copyFileSync(src, mainTok)
	} catch { return () => {} }
	return () => {
		try {
			if (hadMain && existsSync(bak)) renameSync(bak, mainTok)
			else if (!hadMain) rmSync(mainTok, { force: true })
		} catch {}
	}
}

function swapCodexShadowAuth(inst) {
	if (inst.driver !== 'codex' || !inst.shadowHome || isWslCodex(inst)) return () => {}
	const mainDir = expandHome(inst.dataDir) || join(HOME, '.codex')
	const shadowAuth = join(expandHome(inst.shadowHome), 'auth.json')
	const mainAuth = join(mainDir, 'auth.json')
	if (!existsSync(shadowAuth)) return () => {}
	const bak = join(mainDir, '.auth.fleet-bak-' + process.pid + '.json')
	let hadMain = false
	try {
		mkdirSync(mainDir, { recursive: true })
		if (existsSync(mainAuth)) { copyFileSync(mainAuth, bak); hadMain = true }
		copyFileSync(shadowAuth, mainAuth)
	} catch { return () => {} }
	return () => {
		try {
			if (hadMain && existsSync(bak)) { renameSync(bak, mainAuth) }
		} catch {}
	}
}

/** Strict JSON-RPC 2.0 ACP stdio runner (supports Antigravity ACP & generic ACP agents). */
async function* runAcpTurn(inst, resolved, args, signal) {
	const { runId, threadId, cwd, prompt, permissionMode } = args
	const env = buildInstanceEnv(inst)
	const argv = inst.driver === 'antigravity'
		? ['acp', '--stdio', ...(inst.dataDir ? ['--gemini-dir', expandHome(inst.dataDir)] : []), ...(permissionMode === 'full-access' ? ['--dangerously-skip-permissions'] : [])]
		: (Array.isArray(inst.commandArgs) ? inst.commandArgs : [])
	const child = spawn(resolved.bin, argv, { cwd, env, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(resolved.bin), stdio: ['pipe', 'pipe', 'pipe'] })
	let rpcSeq = 0
	const pendingRpc = new Map()
	const pendingPerms = new Map() // eventId -> { rpcId, options }
	const queue = []
	let wake = null, done = false, stderr = '', buf = '', sessionId = threadId || null
	const push = (x) => { queue.push(x); wake?.(); wake = null }
	const writeRpc = (obj) => { try { child.stdin.write(JSON.stringify(obj) + '\n') } catch {} }
	const sendReq = (method, params) => new Promise((resolve, reject) => {
		const id = ++rpcSeq
		pendingRpc.set(id, { resolve, reject })
		writeRpc({ jsonrpc: '2.0', id, method, params })
	})
	HREG.procs.set(runId, {
		child, driver: inst.driver, instanceId: inst.id, threadId: sessionId,
		answer(eventId, outcome) {
			const p = pendingPerms.get(eventId)
			if (!p) return false
			pendingPerms.delete(eventId)
			const val = outcome?.value
			const allow = val === true || val === 'allow' || val?.approved === true || val?.decision === 'allow'
			const picked = (p.options || []).find((o) => allow ? /allow|approve|once|always/i.test(String(o.kind || o.optionId || o.name)) : /reject|deny|cancel/i.test(String(o.kind || o.optionId || o.name))) || (p.options || [])[0]
			writeRpc({ jsonrpc: '2.0', id: p.rpcId, result: picked ? { outcome: { outcome: 'selected', optionId: picked.optionId } } : { outcome: { outcome: 'cancelled' } } })
			return true
		},
		cancel() {
			if (sessionId) writeRpc({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
			try { child.kill('SIGTERM') } catch {}
		},
	})
	child.stdout.setEncoding('utf8')
	child.stdout.on('data', (d) => {
		buf += d
		let nl
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
			if (!line) continue
			let msg; try { msg = JSON.parse(line) } catch { continue }
			if (msg.id != null && !msg.method && pendingRpc.has(msg.id)) {
				const p = pendingRpc.get(msg.id); pendingRpc.delete(msg.id)
				if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)))
				else p.resolve(msg.result)
			} else if (msg.method === 'session/update' && msg.params?.update) {
				const u = msg.params.update
				if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) push({ type: 'delta', text: u.content.text })
				else if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.text) push({ type: 'reasoning', text: u.content.text })
				else if (u.sessionUpdate === 'tool_call') push({ type: 'tool-call', id: u.toolCallId, name: u.title || u.kind || 'tool', args: u.rawInput ?? null })
				else if (u.sessionUpdate === 'tool_call_update' && (u.status === 'completed' || u.status === 'failed')) push({ type: 'tool-result', id: u.toolCallId, name: u.title || 'tool', text: typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput ?? u.content ?? ''), isError: u.status === 'failed' })
				else if (u.sessionUpdate === 'plan' && Array.isArray(u.entries)) push({ type: 'todo', items: u.entries.map((e) => ({ content: e.content, status: e.status })) })
			} else if (msg.method === 'session/request_permission' && msg.id != null) {
				const eventId = 'acp_' + runId + '_' + msg.id
				pendingPerms.set(eventId, { rpcId: msg.id, options: msg.params?.options || [] })
				push({ type: 'interaction', eventId, kind: 'approval', request: { toolName: msg.params?.toolCall?.title || 'tool', reason: JSON.stringify(msg.params?.toolCall?.rawInput || '').slice(0, 400), options: msg.params?.options || [] } })
			}
		}
	})
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })
	child.on('close', (code, sig) => { if (!done) { push({ type: 'exit', code, signal: sig, threadId: sessionId, stderr: stripAnsi(stderr).slice(-4000) }); done = true } })
	const onAbort = () => { HREG.procs.get(runId)?.cancel() }
	signal?.addEventListener('abort', onAbort, { once: true })
	;(async () => {
		try {
			await sendReq('initialize', { protocolVersion: 1, clientCapabilities: {} })
			if (!sessionId) {
				const acpMcp = buildAcpMcpServers(inst)
				const ns = await sendReq('session/new', { cwd, mcpServers: acpMcp })
				sessionId = ns?.sessionId || ('acp-' + runId)
			}
			push({ type: 'system', sessionId, driver: inst.driver, instanceId: inst.id })
			const res = await sendReq('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
			push({ type: 'exit', code: 0, threadId: sessionId, stopReason: res?.stopReason || 'end_turn' })
			done = true
		} catch (e) {
			const msg = String(e?.message || e)
			const lim = parseLimitError(msg + '\n' + stderr)
			if (lim) { HREG.quotaState.set(inst.id, { ...lim, updatedAt: Date.now() }); push({ type: 'limit', ...lim }) }
			push({ type: 'exit', code: 1, threadId: sessionId, stderr: msg })
			done = true
		} finally {
			try { child.stdin.end() } catch {}
			try { child.kill('SIGTERM') } catch {}
		}
	})()
	try {
		yield { type: 'spawned', pid: child.pid, runId, driver: inst.driver, instanceId: inst.id }
		for (;;) {
			while (queue.length) { const x = queue.shift(); yield x; if (x.type === 'exit') return }
			if (done) return
			await new Promise((r) => { wake = r })
		}
	} finally {
		signal?.removeEventListener('abort', onAbort)
		HREG.procs.delete(runId)
	}
}

/** Unified streaming turn runner for Antigravity, Codex, Claude Code, ACP, and Cursor. */
export async function* harnessRun(args, signal) {
	const { runId, instanceId, threadId, cwd, prompt, model, effort, permissionMode, useAcp } = args ?? {}
	if (typeof prompt !== 'string' || !prompt.trim()) throw Object.assign(new Error('prompt is required'), { code: 'harness/bad-prompt' })
	const inst = loadInstances().find((x) => x.id === instanceId)
	if (!inst) throw Object.assign(new Error('unknown provider instance: ' + instanceId), { code: 'harness/not-found' })
	const wslMode = isWslCodex(inst)
	if (typeof cwd !== 'string' || !cwd || (!wslMode && !existsSync(cwd))) throw Object.assign(new Error('cwd does not exist: ' + cwd), { code: 'harness/bad-cwd' })
	if (inst.driver === 'cursor') {
		for await (const ev of cursorRun({ runId, chatId: threadId, cwd, prompt, model: model || inst.defaultModel, mode: permissionMode === 'plan' || permissionMode === 'ask' ? permissionMode : undefined, force: permissionMode === 'full-access' }, signal)) yield ev
		return
	}
	let resolved = null
	if (wslMode) {
		const w = await probeWslCodex(inst, false)
		if (w?.bin) resolved = { bin: w.bin, source: w.source || 'path', wsl: w }
	} else {
		resolved = resolveHarnessBinary(inst.driver, inst.binaryPath)
	}
	if (!resolved) throw Object.assign(new Error(inst.driver + (wslMode ? ' (WSL ' + inst.wslDistro + ')' : '') + ' is not installed on this machine'), { code: 'harness/not-installed' })
	if (inst.driver === 'acp' || (inst.driver === 'antigravity' && useAcp)) {
		for await (const ev of runAcpTurn(inst, resolved, { runId, threadId, cwd, prompt, permissionMode: permissionMode || inst.permissionMode }, signal)) yield ev
		return
	}

	const restoreCodex = swapCodexShadowAuth(inst)
	const restoreAgy = swapAgyAuth(inst)
	const restoreShadow = () => { restoreAgy(); restoreCodex() }
	const env = buildInstanceEnv(inst)
	const perm = permissionMode || inst.permissionMode || (inst.driver === 'codex' ? 'workspace-write' : 'auto')
	const chosenModel = model || inst.defaultModel || ''
	let argv = []
	let stdinPayload = null
	if (inst.driver === 'antigravity') {
		argv = ['--output-format', 'stream-json']
		if (threadId) argv.push('--resume', String(threadId))
		if (chosenModel) argv.push('--model', chosenModel)
		if (effort) argv.push('--effort', String(effort))
		// In non-interactive --print mode, Linux AppArmor restricts userns so --mode auto falls back
		// to request-review and rejects every tool call; use --dangerously-skip-permissions when userns is blocked.
		let apparmorBlocked = false
		if (platform() === 'linux') { try { apparmorBlocked = readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1' } catch {} }
		if (perm === 'full-access' || (perm === 'auto' && apparmorBlocked)) argv.push('--dangerously-skip-permissions')
		else if (perm === 'plan' || perm === 'auto' || perm === 'accept-edits') argv.push('--mode', perm)
		argv.push('--print=' + prompt)
	} else if (inst.driver === 'codex') {
		argv = buildCodexExecArgs({ threadId, model: chosenModel, effort, permissionMode: perm })
		stdinPayload = prompt
	} else if (inst.driver === 'claude') {
		argv = ['-p', '--output-format', 'stream-json', '--verbose']
		if (threadId) argv.push('--resume', String(threadId))
		if (chosenModel) argv.push('--model', chosenModel)
		if (effort) argv.push('--effort', String(effort))
		if (perm === 'full-access') argv.push('--dangerously-skip-permissions')
		else if (perm === 'plan') argv.push('--permission-mode', 'plan')
		else if (perm === 'accept-edits') argv.push('--permission-mode', 'acceptEdits')
		argv.push(prompt)
	}

	let spawnBin = resolved.bin
	let spawnArgs = argv
	let spawnCwd = cwd
	if (wslMode) {
		const wslCwd = winToWslPath(cwd)
		const wslEnv = ['NO_COLOR=1', 'NO_OPEN_BROWSER=1']
		if (inst.dataDir) wslEnv.push('CODEX_HOME=' + inst.dataDir)
		if (inst.apiKey) wslEnv.push('OPENAI_API_KEY=' + inst.apiKey)
		if (inst.env && typeof inst.env === 'object') {
			for (const [k, v] of Object.entries(inst.env)) if (typeof k === 'string' && typeof v === 'string') wslEnv.push(k + '=' + v)
		}
		spawnBin = wslExe()
		spawnArgs = [...wslDistroArgs(inst.wslDistro), '--', 'sh', '-c', 'cd "$1" && shift && exec env "$@"', '_', wslCwd, ...wslEnv, resolved.bin, ...argv]
		spawnCwd = existsSync(cwd) ? cwd : HOME
		env.WSL_UTF8 = '1'
	}

	const child = spawn(spawnBin, spawnArgs, { cwd: spawnCwd, env, windowsHide: true, shell: platform() === 'win32' && /\.(cmd|ps1)$/i.test(spawnBin), stdio: [stdinPayload != null ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
	if (stdinPayload != null) { try { child.stdin.end(stdinPayload) } catch {} }
	HREG.procs.set(runId, { child, driver: inst.driver, instanceId: inst.id, threadId, cancel() { try { child.kill(platform() === 'win32' ? undefined : 'SIGTERM') } catch {} } })
	const queue = []
	let wake = null, done = false, stderr = '', buf = '', outThreadId = threadId || null, lastText = ''
	const push = (x) => { queue.push(x); wake?.(); wake = null }
	const seenAgyTools = new Set()
	const emitNormalized = (ev) => {
		if (!ev || typeof ev !== 'object') return
		// Capture session / thread id across all CLI schemas (incl. agy step_update / result)
		const sid = ev.session_id || ev.thread_id || ev.conversation_id || ev.sessionId || ev.step_update?.conversation_id || ev.result?.conversation_id
		if (sid && !outThreadId) { outThreadId = String(sid); push({ type: 'system', sessionId: outThreadId, driver: inst.driver, instanceId: inst.id }) }
		// Antigravity 1.5 stream-json events ({event: 'init' | 'step_update' | 'result'})
		if (inst.driver === 'antigravity' && ev.event) {
			if (ev.event === 'step_update' && ev.step_update) {
				const su = ev.step_update
				if (su.thinking_delta || su.thought_delta) push({ type: 'reasoning', text: String(su.thinking_delta || su.thought_delta) })
				if (su.text_delta) { lastText += String(su.text_delta); push({ type: 'delta', text: String(su.text_delta) }) }
				if (su.step_type && su.step_type !== 'agent_response' && su.step_type !== 'user_input' && su.step_type !== 'thought' && su.step_type !== 'thinking') {
					const tidKey = 'agy_' + (su.step_index ?? seenAgyTools.size)
					const tName = su.tool_name || su.step_type || 'tool'
					if (!seenAgyTools.has(tidKey)) {
						seenAgyTools.add(tidKey)
						push({ type: 'tool-call', id: tidKey, name: tName, args: su.tool_input ?? su.input ?? su.args ?? (su.command ? { command: su.command } : null) })
					}
					if (su.state === 'DONE' || su.state === 'ERROR' || su.state === 'FAILED') {
						const outTxt = su.output ?? su.result ?? su.error ?? su.text_delta ?? ''
						push({ type: 'tool-result', id: tidKey, name: tName, text: typeof outTxt === 'string' ? outTxt.slice(0, 20000) : JSON.stringify(outTxt).slice(0, 20000), isError: su.state === 'ERROR' || su.state === 'FAILED' })
					}
				}
				if (su.usage) push({ type: 'usage', usage: su.usage })
			} else if (ev.event === 'result' && ev.result) {
				const rr = ev.result
				if (rr.response && typeof rr.response === 'string' && !lastText) { lastText = rr.response; push({ type: 'assistant', text: rr.response }) }
				if (rr.usage) push({ type: 'usage', usage: rr.usage })
				if (rr.status && rr.status !== 'SUCCESS') {
					const msg = String(rr.error || rr.response || rr.status)
					const lim = parseLimitError(msg)
					if (lim) { HREG.quotaState.set(inst.id, { ...lim, updatedAt: Date.now() }); push({ type: 'limit', ...lim }) }
					push({ type: 'error', message: msg })
				}
			}
			return
		}
		// Codex exec --json events
		if (inst.driver === 'codex') {
			if (ev.type === 'item.completed' && ev.item) {
				const it = ev.item
				if (it.type === 'agent_message' && it.text) { lastText = it.text; push({ type: 'assistant', text: it.text }) }
				else if (it.type === 'reasoning' && it.text) push({ type: 'reasoning', text: it.text })
				else if (it.type === 'command_execution') {
					push({ type: 'tool-call', id: it.id, name: 'bash', args: { command: it.command } })
					push({ type: 'tool-result', id: it.id, name: 'bash', text: it.aggregated_output || '', isError: (it.exit_code ?? 0) !== 0 })
				} else if (it.type === 'file_change') {
					push({ type: 'tool-call', id: it.id, name: 'edit', args: { changes: it.changes } })
					push({ type: 'tool-result', id: it.id, name: 'edit', text: JSON.stringify(it.changes || ''), isError: it.status === 'failed' })
				} else if (it.type === 'mcp_tool_call') {
					const name = (it.server ? it.server + ':' : '') + (it.tool || 'mcp')
					push({ type: 'tool-call', id: it.id, name, args: it.arguments ?? null })
					const outTxt = it.error?.message || (typeof it.result === 'string' ? it.result : JSON.stringify(it.result ?? ''))
					push({ type: 'tool-result', id: it.id, name, text: String(outTxt).slice(0, 20000), isError: it.status === 'failed' || !!it.error })
				} else if (it.type === 'web_search') {
					push({ type: 'tool-call', id: it.id, name: 'web_search', args: { query: it.query } })
					push({ type: 'tool-result', id: it.id, name: 'web_search', text: it.query || '', isError: false })
				} else if (it.type === 'todo_list' && Array.isArray(it.items)) {
					push({ type: 'todo', items: it.items })
				}
			} else if (ev.type === 'turn.completed' && ev.usage) {
				push({ type: 'usage', usage: ev.usage })
			} else if (ev.type === 'error' || ev.type === 'turn.failed') {
				const msg = ev.message || ev.error?.message || JSON.stringify(ev)
				const lim = parseLimitError(msg)
				if (lim) { HREG.quotaState.set(inst.id, { ...lim, updatedAt: Date.now() }); push({ type: 'limit', ...lim }) }
				push({ type: 'error', message: msg })
			}
			return
		}
		// Claude Code & Antigravity stream-json events
		if (ev.type === 'assistant' && ev.message?.content) {
			for (const b of Array.isArray(ev.message.content) ? ev.message.content : []) {
				if (b?.type === 'text' && b.text) { lastText = b.text; push({ type: 'assistant', text: b.text }) }
				else if (b?.type === 'thinking' && b.thinking) push({ type: 'reasoning', text: b.thinking })
				else if (b?.type === 'tool_use') push({ type: 'tool-call', id: b.id, name: b.name || 'tool', args: b.input ?? null })
			}
			return
		}
		if (ev.type === 'user' && ev.message?.content) {
			for (const b of Array.isArray(ev.message.content) ? ev.message.content : []) {
				if (b?.type === 'tool_result') push({ type: 'tool-result', id: b.tool_use_id, name: 'tool', text: typeof b.content === 'string' ? b.content.slice(0, 20000) : JSON.stringify(b.content ?? '').slice(0, 20000), isError: !!b.is_error })
			}
			return
		}
		if (ev.type === 'content_block_delta' && ev.delta?.text) { push({ type: 'delta', text: ev.delta.text }); return }
		if (ev.type === 'result') {
			if (ev.result && typeof ev.result === 'string' && !lastText) { lastText = ev.result; push({ type: 'assistant', text: ev.result }) }
			if (ev.usage || ev.total_cost_usd != null) push({ type: 'usage', usage: ev.usage, costUsd: ev.total_cost_usd })
			if (ev.is_error) {
				const lim = parseLimitError(ev.result || ev.error || '')
				if (lim) { HREG.quotaState.set(inst.id, { ...lim, updatedAt: Date.now() }); push({ type: 'limit', ...lim }) }
			}
			return
		}
		push(ev)
	}
	child.stdout.setEncoding('utf8')
	child.stdout.on('data', (d) => {
		buf += d
		let nl
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1)
			if (!line) continue
			try { emitNormalized(JSON.parse(line)) } catch { push({ type: 'raw', text: line.slice(0, 4000) }) }
		}
	})
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-8000) })
	child.on('error', (e) => { stderr += String(e?.message ?? e) })
	child.on('close', (code, sig) => {
		if (code !== 0) {
			const lim = parseLimitError(stderr)
			if (lim) { HREG.quotaState.set(inst.id, { ...lim, updatedAt: Date.now() }); push({ type: 'limit', ...lim }) }
		}
		push({ type: 'exit', code, signal: sig, threadId: outThreadId, lastText: lastText.slice(0, 8000), stderr: stripAnsi(stderr).slice(-4000) })
		done = true
		wake?.()
	})
	const onAbort = () => { try { child.kill(platform() === 'win32' ? undefined : 'SIGTERM') } catch {} }
	signal?.addEventListener('abort', onAbort, { once: true })
	try {
		yield { type: 'spawned', pid: child.pid, runId, driver: inst.driver, instanceId: inst.id }
		for (;;) {
			while (queue.length) { const x = queue.shift(); yield x; if (x.type === 'exit') return }
			if (done) return
			await new Promise((r) => { wake = r })
		}
	} finally {
		signal?.removeEventListener('abort', onAbort)
		HREG.procs.delete(runId)
		restoreShadow()
		if (child.exitCode === null && child.signalCode === null) { try { child.kill('SIGTERM') } catch {} }
	}
}

function harnessCancel({ runId } = {}) {
	const p = HREG.procs.get(runId)
	if (!p) return cursorCancel({ runId })
	p.cancel()
	return { cancelled: true }
}

function harnessAnswer({ runId, eventId, outcome } = {}) {
	const p = runId ? HREG.procs.get(runId) : [...HREG.procs.values()].find((x) => typeof x.answer === 'function')
	if (!p || typeof p.answer !== 'function') throw Object.assign(new Error('no pending harness interaction'), { code: 'harness/no-interaction' })
	const ok = p.answer(eventId, outcome)
	if (!ok) throw Object.assign(new Error('interaction already answered or unknown'), { code: 'harness/not-found' })
	return { ok: true }
}

async function harnessModels({ instanceId } = {}) {
	const inst = loadInstances().find((x) => x.id === instanceId)
	if (!inst) throw Object.assign(new Error('unknown instance: ' + instanceId), { code: 'harness/not-found' })
	let bin = null
	if (isWslCodex(inst)) {
		const w = await probeWslCodex(inst, true)
		bin = w?.bin || null
	} else {
		bin = resolveHarnessBinary(inst.driver, inst.binaryPath)?.bin || null
	}
	if (!bin) return { items: [] }
	HREG.modelsCache.delete(inst.id)
	return { items: await probeModels(inst, bin, buildInstanceEnv(inst), { force: true }) }
}

function harnessQuota() {
	const out = {}
	const now = Date.now()
	for (const [id, q] of HREG.quotaState) {
		if (q.resetAt && q.resetAt <= now) { HREG.quotaState.delete(id); continue }
		out[id] = q
	}
	return { quotas: out }
}

// ---------------------------------------------------------------- MCP settings management across harnesses
// Unified read/write/toggle/delete/connectFleet for:
//   - dsh         ($DSH_HOME/fleet/dsh-mcp.json + managed block in $DSH_HOME/cordis.patch.yml)
//   - antigravity (<dataDir || ~/.gemini>/config/mcp_config.json)
//   - codex       (<dataDir || ~/.codex>/config.toml [mcp_servers.<name>])
//   - claude      (<dataDir>/.claude.json or ~/.claude.json mcpServers + fleet disabled stash)
//   - cursor      (~/.cursor/mcp.json mcpServers)
//   - acp         (stored on provider instance in $DSH_HOME/fleet/providers.json, passed to session/new)
//
// Secret hygiene: raw header/env values NEVER leave this host. mcp/list returns only key names
// and masked hints; mcp/save preserves existing secrets when incoming values are blank.

const MCP_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/
const DSH_MCP_START = '# >>> dsh-fleet-mcp:start'
const DSH_MCP_END = '# <<< dsh-fleet-mcp:end'

function dshHomeDir() {
	return process.env.DSH_HOME || join(HOME, '.dsh')
}

function maskSecret(v) {
	const s = String(v ?? '')
	if (!s) return ''
	if (s.length <= 6) return '••••'
	return '••••' + s.slice(-4)
}

function sanitizeKeyMap(obj) {
	const keys = []
	const hints = {}
	if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
		for (const [k, v] of Object.entries(obj)) {
			if (!k) continue
			keys.push(k)
			hints[k] = maskSecret(v)
		}
	}
	return { keys, hints }
}

function mergeSecretMap(existing = {}, incoming = {}, removeKeys = [], keepExisting = true) {
	const out = keepExisting && existing && typeof existing === 'object' ? { ...existing } : {}
	if (Array.isArray(removeKeys)) {
		for (const k of removeKeys) delete out[k]
	}
	if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
		for (const [k, v] of Object.entries(incoming)) {
			const key = String(k || '').trim()
			if (!key) continue
			if (v === null) { delete out[key]; continue }
			const sv = String(v ?? '')
			if (sv === '' && keepExisting && Object.hasOwn(out, key)) continue
			out[key] = sv
		}
	}
	return out
}

function readJsonSafe(p, fallback = {}) {
	try {
		if (!existsSync(p)) return fallback
		const v = JSON.parse(readFileSync(p, 'utf8'))
		return v && typeof v === 'object' ? v : fallback
	} catch { return fallback }
}

function writeJsonAtomic(p, obj, mode = 0o600) {
	mkdirSync(dirname(p), { recursive: true })
	const tmp = p + '.tmp-' + process.pid + '-' + Date.now()
	writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode })
	renameSync(tmp, p)
	try { chmodSync(p, mode) } catch {}
}

function normalizeServerOut(name, raw, meta) {
	const url = String(raw?.url || raw?.serverUrl || '')
	const command = String(raw?.command || '')
	const transport = (raw?.type === 'http' || raw?.type === 'streamable-http' || (url && !command)) ? 'http' : 'stdio'
	const args = Array.isArray(raw?.args) ? raw.args.map(String) : []
	const cwd = typeof raw?.cwd === 'string' ? raw.cwd : ''
	const bearerTokenEnvVar = typeof raw?.bearer_token_env_var === 'string' ? raw.bearer_token_env_var : (typeof raw?.bearerTokenEnvVar === 'string' ? raw.bearerTokenEnvVar : '')
	const enabled = raw?.disabled === true ? false : (raw?.enabled === false ? false : true)
	const h = sanitizeKeyMap(raw?.headers || raw?.http_headers)
	const e = sanitizeKeyMap(raw?.env)
	return {
		name,
		transport,
		enabled,
		url,
		command,
		args,
		cwd,
		bearerTokenEnvVar,
		headerKeys: h.keys,
		headerHints: h.hints,
		envKeys: e.keys,
		envHints: e.hints,
		...meta,
	}
}

// ---- DSH ($DSH_HOME/fleet/dsh-mcp.json + managed block in $DSH_HOME/cordis.patch.yml)

function dshMcpStorePath() { return join(dshHomeDir(), 'fleet', 'dsh-mcp.json') }
function dshGlobalPatchPath() { return join(dshHomeDir(), 'cordis.patch.yml') }

function yamlStr(s) { return JSON.stringify(String(s ?? '')) }

function dshServerSafeName(name) {
	return String(name).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'mcp'
}

function renderDshManagedBlock(servers) {
	const enabled = Object.entries(servers || {}).filter(([, s]) => s && s.enabled !== false)
	if (!enabled.length) return ''
	const lines = [DSH_MCP_START, '# Managed by DSH Fleet Settings -> MCP. Edit via Fleet UI.', '- insert:']
	for (const [name, s] of enabled) {
		const safe = dshServerSafeName(name)
		lines.push('    - id: ' + yamlStr('fleet-mcp-' + safe))
		lines.push("      name: '@deepseek-ai/dsh-mcp-client'")
		lines.push('      config:')
		lines.push('        serverName: ' + yamlStr(safe))
		if (s.transport === 'http') {
			lines.push('        transport: streamable-http')
			lines.push('        url: ' + yamlStr(s.url || ''))
			const hs = s.headers && typeof s.headers === 'object' ? Object.entries(s.headers).filter(([, v]) => v != null && v !== '') : []
			if (hs.length) {
				lines.push('        headers:')
				for (const [hk, hv] of hs) lines.push('          ' + yamlStr(hk) + ': ' + yamlStr(hv))
			}
		} else {
			lines.push('        transport: stdio')
			lines.push('        command: ' + yamlStr(s.command || ''))
			const args = Array.isArray(s.args) ? s.args : []
			lines.push('        args: [' + args.map(yamlStr).join(', ') + ']')
			if (s.cwd) lines.push('        cwd: ' + yamlStr(s.cwd))
			const ev = s.env && typeof s.env === 'object' ? Object.entries(s.env).filter(([, v]) => v != null && v !== '') : []
			if (ev.length) {
				lines.push('        env:')
				for (const [ek, evv] of ev) lines.push('          ' + yamlStr(ek) + ': ' + yamlStr(evv))
			}
		}
	}
	lines.push(DSH_MCP_END)
	return lines.join('\n') + '\n'
}

function syncDshCordisPatch(servers) {
	const patchPath = dshGlobalPatchPath()
	const block = renderDshManagedBlock(servers)
	let cur = ''
	try { if (existsSync(patchPath)) cur = readFileSync(patchPath, 'utf8') } catch {}
	const re = new RegExp(DSH_MCP_START.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '[\\s\\S]*?' + DSH_MCP_END.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '\\n?', 'm')
	let next = re.test(cur) ? cur.replace(re, block) : (block ? (cur.trimEnd() ? cur.trimEnd() + '\n\n' + block : block) : cur)
	if (!next.trim() && !existsSync(patchPath)) return
	mkdirSync(dirname(patchPath), { recursive: true })
	const tmp = patchPath + '.tmp-' + process.pid + '-' + Date.now()
	writeFileSync(tmp, next.trim() ? next : '# DSH user patch layer\n', { mode: 0o600 })
	renameSync(tmp, patchPath)
	try { chmodSync(patchPath, 0o600) } catch {}
}

function listDshMcp() {
	const store = readJsonSafe(dshMcpStorePath(), { servers: {} })
	const servers = store.servers && typeof store.servers === 'object' ? store.servers : {}
	const items = Object.entries(servers).map(([name, s]) => normalizeServerOut(name, s, {
		harness: 'dsh', instanceId: 'dsh', instanceLabel: 'DeepSeek Harness', sourceFile: dshGlobalPatchPath(), managed: true,
	}))
	// Also note if dsh-fleet-delegate or manual dsh-mcp-client entries exist in profile patches.
	const seen = new Set(items.map((x) => x.name))
	for (const prof of ['web', 'desktop']) {
		const pf = join(dshHomeDir(), 'profiles', prof, 'cordis.patch.yml')
		if (!existsSync(pf)) continue
		try {
			const txt = readFileSync(pf, 'utf8')
			const re = /name:\s*['"]?@deepseek-ai\/dsh-mcp-client['"]?[\s\S]{0,600}?serverName:\s*['"]?([A-Za-z0-9._-]+)['"]?/g
			let m
			while ((m = re.exec(txt)) !== null) {
				if (seen.has(m[1])) continue
				seen.add(m[1])
				items.push(normalizeServerOut(m[1], { transport: 'stdio' }, {
					harness: 'dsh', instanceId: 'dsh', instanceLabel: 'DeepSeek Harness (' + prof + ')', sourceFile: pf, managed: false,
				}))
			}
		} catch {}
	}
	return items
}

// ---- Antigravity (<dataDir || ~/.gemini>/config/mcp_config.json)

function agyMcpPath(inst) {
	const base = inst?.dataDir ? expandHome(inst.dataDir) : join(HOME, '.gemini')
	return join(base, 'config', 'mcp_config.json')
}

// ---- Claude (<dataDir>/.claude.json or ~/.claude.json + disabled stash)

function claudeMcpPath(inst) {
	return inst?.dataDir ? join(expandHome(inst.dataDir), '.claude.json') : join(HOME, '.claude.json')
}

function claudeDisabledPath(inst) {
	const key = (inst?.id || 'claude-default').replace(/[^A-Za-z0-9._-]/g, '_')
	return join(dshHomeDir(), 'fleet', 'mcp-disabled-claude-' + key + '.json')
}

// ---- Cursor (~/.cursor/mcp.json)

function cursorMcpPath() {
	return join(HOME, '.cursor', 'mcp.json')
}

// ---- Codex (<dataDir || ~/.codex>/config.toml [mcp_servers.<name>])

function codexConfigPath(inst) {
	const base = codexHomeDir(inst)
	return base ? join(base, 'config.toml') : join(HOME, '.codex', 'config.toml')
}

function unquoteToml(raw) {
	const s = String(raw || '').trim()
	if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
		if (s.startsWith("'")) return s.slice(1, -1)
		try { return JSON.parse(s) } catch { return s.slice(1, -1) }
	}
	return s
}

function parseTomlInlineMap(raw) {
	const s = String(raw || '').trim()
	if (!s.startsWith('{') || !s.endsWith('}')) return {}
	const inner = s.slice(1, -1).trim()
	const out = {}
	const re = /(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([A-Za-z0-9_.-]+))\s*=\s*(?:"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'|([^,}]+))/g
	let m
	while ((m = re.exec(inner)) !== null) {
		const k = m[1] ?? m[2] ?? m[3]
		const v = m[4] !== undefined ? unquoteToml('"' + m[4] + '"') : (m[5] ?? String(m[6] || '').trim())
		if (k) out[k] = v
	}
	return out
}

function parseTomlStringArray(raw) {
	const s = String(raw || '').trim()
	if (!s.startsWith('[')) return []
	try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(String) } catch {}
	const out = []
	const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^']*)'/g
	let m
	while ((m = re.exec(s)) !== null) out.push(m[1] !== undefined ? unquoteToml('"' + m[1] + '"') : m[2])
	return out
}

function parseCodexMcpServers(text) {
	const servers = {}
	let curName = null
	let curSub = null // null | 'env' | 'http_headers'
	for (const rawLine of String(text || '').split(/\r?\n/)) {
		const line = rawLine.trim()
		if (!line || line.startsWith('#')) continue
		const hdr = line.match(/^\[\s*([^\]]+)\s*\]$/)
		if (hdr) {
			const sec = hdr[1].trim()
			const m = sec.match(/^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.(env|http_headers))?$/)
			if (m) {
				curName = m[1] || m[2] || m[3]
				curSub = m[4] || null
				if (!servers[curName]) servers[curName] = { args: [], env: {}, http_headers: {}, enabled: true }
			} else {
				curName = null
				curSub = null
			}
			continue
		}
		if (!curName) continue
		const eqIdx = line.indexOf('=')
		if (eqIdx <= 0) continue
		const key = unquoteToml(line.slice(0, eqIdx).trim())
		const val = line.slice(eqIdx + 1).trim()
		const target = servers[curName]
		if (curSub === 'env') { target.env[key] = unquoteToml(val); continue }
		if (curSub === 'http_headers') { target.http_headers[key] = unquoteToml(val); continue }
		if (key === 'url') target.url = unquoteToml(val)
		else if (key === 'command') target.command = unquoteToml(val)
		else if (key === 'cwd') target.cwd = unquoteToml(val)
		else if (key === 'bearer_token_env_var') target.bearer_token_env_var = unquoteToml(val)
		else if (key === 'enabled') target.enabled = val !== 'false'
		else if (key === 'args') target.args = parseTomlStringArray(val)
		else if (key === 'http_headers') target.http_headers = { ...target.http_headers, ...parseTomlInlineMap(val) }
		else if (key === 'env') target.env = { ...target.env, ...parseTomlInlineMap(val) }
	}
	return servers
}

function tomlKey(k) { return /^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k) }

function stripCodexMcpSection(text, name) {
	const lines = String(text || '').split(/\r?\n/)
	const out = []
	let skipping = false
	for (const line of lines) {
		const trimmed = line.trim()
		const hdr = trimmed.match(/^\[\s*([^\]]+)\s*\]$/)
		if (hdr) {
			const sec = hdr[1].trim()
			const m = sec.match(/^mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))(?:\.[A-Za-z0-9_-]+)?$/)
			const secName = m ? (m[1] || m[2] || m[3]) : null
			skipping = secName === name
		}
		if (!skipping) out.push(line)
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n')
}

function renderCodexMcpSection(name, s) {
	const k = tomlKey(name)
	const lines = ['[mcp_servers.' + k + ']']
	if (s.enabled === false) lines.push('enabled = false')
	if (s.transport === 'http') {
		lines.push('url = ' + JSON.stringify(s.url || ''))
		if (s.bearerTokenEnvVar) lines.push('bearer_token_env_var = ' + JSON.stringify(s.bearerTokenEnvVar))
		const hs = s.headers && typeof s.headers === 'object' ? Object.entries(s.headers).filter(([, v]) => v != null && v !== '') : []
		if (hs.length) {
			lines.push('')
			lines.push('[mcp_servers.' + k + '.http_headers]')
			for (const [hk, hv] of hs) lines.push(tomlKey(hk) + ' = ' + JSON.stringify(String(hv)))
		}
	} else {
		lines.push('command = ' + JSON.stringify(s.command || ''))
		const args = Array.isArray(s.args) ? s.args.map(String) : []
		if (args.length) lines.push('args = [' + args.map((a) => JSON.stringify(a)).join(', ') + ']')
		if (s.cwd) lines.push('cwd = ' + JSON.stringify(s.cwd))
		const ev = s.env && typeof s.env === 'object' ? Object.entries(s.env).filter(([, v]) => v != null && v !== '') : []
		if (ev.length) {
			lines.push('')
			lines.push('[mcp_servers.' + k + '.env]')
			for (const [ek, evv] of ev) lines.push(tomlKey(ek) + ' = ' + JSON.stringify(String(evv)))
		}
	}
	return lines.join('\n') + '\n'
}

function writeCodexMcpServer(inst, name, serverObj) {
	const p = codexConfigPath(inst)
	const cur = existsSync(p) ? readFileSync(p, 'utf8') : ''
	const stripped = stripCodexMcpSection(cur, name).trimEnd()
	const next = serverObj
		? (stripped ? stripped + '\n\n' : '') + renderCodexMcpSection(name, serverObj)
		: (stripped ? stripped + '\n' : '')
	mkdirSync(dirname(p), { recursive: true })
	const tmp = p + '.tmp-' + process.pid + '-' + Date.now()
	writeFileSync(tmp, next, { mode: 0o600 })
	renameSync(tmp, p)
	try { chmodSync(p, 0o600) } catch {}
}

// ---- ACP (stored on ProviderInstance.mcpServers in providers.json -> passed into session/new)

function buildAcpMcpServers(inst) {
	const raw = Array.isArray(inst?.mcpServers) ? inst.mcpServers : []
	return raw.filter((s) => s && s.name && s.enabled !== false).map((s) => {
		if (s.transport === 'http') {
			return {
				name: s.name,
				type: 'http',
				url: s.url || '',
				headers: Object.entries(s.headers || {}).map(([name, value]) => ({ name, value: String(value) })),
			}
		}
		return {
			name: s.name,
			command: s.command || '',
			args: Array.isArray(s.args) ? s.args.map(String) : [],
			env: Object.entries(s.env || {}).map(([name, value]) => ({ name, value: String(value) })),
		}
	})
}

function resolveMcpTarget(target = {}) {
	const harness = String(target.harness || '').trim().toLowerCase()
	const instanceId = String(target.instanceId || '').trim()
	if (harness === 'dsh') return { harness: 'dsh', instanceId: 'dsh', label: 'DeepSeek Harness', inst: null }
	const instances = loadInstances()
	let inst = instanceId ? instances.find((x) => x.id === instanceId) : instances.find((x) => x.driver === harness)
	if (!inst && ['antigravity', 'codex', 'claude', 'cursor'].includes(harness)) {
		inst = { id: harness + '-default', driver: harness, label: harness }
	}
	if (!inst) throw Object.assign(new Error('unknown MCP target: ' + harness + (instanceId ? '/' + instanceId : '')), { code: 'mcp/bad-target' })
	return { harness: inst.driver, instanceId: inst.id, label: inst.label || inst.driver, inst }
}

function listTargetRawMap(t) {
	if (t.harness === 'dsh') {
		const store = readJsonSafe(dshMcpStorePath(), { servers: {} })
		return store.servers && typeof store.servers === 'object' ? store.servers : {}
	}
	if (t.harness === 'antigravity') {
		const j = readJsonSafe(agyMcpPath(t.inst), {})
		return j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {}
	}
	if (t.harness === 'cursor') {
		const j = readJsonSafe(cursorMcpPath(), {})
		return j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {}
	}
	if (t.harness === 'claude') {
		const j = readJsonSafe(claudeMcpPath(t.inst), {})
		const active = j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {}
		const dis = readJsonSafe(claudeDisabledPath(t.inst), {})
		const out = {}
		for (const [k, v] of Object.entries(dis)) out[k] = { ...v, disabled: true }
		for (const [k, v] of Object.entries(active)) out[k] = { ...v, disabled: false }
		return out
	}
	if (t.harness === 'codex') {
		const p = codexConfigPath(t.inst)
		if (!existsSync(p)) return {}
		return parseCodexMcpServers(readFileSync(p, 'utf8'))
	}
	if (t.harness === 'acp') {
		const out = {}
		for (const s of (Array.isArray(t.inst.mcpServers) ? t.inst.mcpServers : [])) if (s?.name) out[s.name] = s
		return out
	}
	return {}
}

function listHarnessTargets() {
	const targets = [{ harness: 'dsh', instanceId: 'dsh', label: 'DeepSeek Harness', configPath: dshGlobalPatchPath(), installed: true }]
	const instances = loadInstances()
	const seenCursor = new Set()
	for (const inst of instances) {
		const resolved = resolveHarnessBinary(inst.driver, inst.binaryPath)
		if (inst.driver === 'cursor') {
			if (seenCursor.has('cursor')) continue
			seenCursor.add('cursor')
			targets.push({ harness: 'cursor', instanceId: inst.id, label: inst.label || 'Cursor CLI', configPath: cursorMcpPath(), installed: !!resolved || existsSync(cursorMcpPath()) })
		} else if (inst.driver === 'antigravity') {
			targets.push({ harness: 'antigravity', instanceId: inst.id, label: inst.label || 'Antigravity', configPath: agyMcpPath(inst), installed: !!resolved })
		} else if (inst.driver === 'codex') {
			const ok = isWslCodex(inst) ? !!cachedWslCodexInfo(inst)?.bin : !!resolved
			targets.push({ harness: 'codex', instanceId: inst.id, label: inst.label || 'Codex', configPath: codexConfigPath(inst), installed: ok })
		} else if (inst.driver === 'claude') {
			targets.push({ harness: 'claude', instanceId: inst.id, label: inst.label || 'Claude Code', configPath: claudeMcpPath(inst), installed: !!resolved })
		} else if (inst.driver === 'acp') {
			targets.push({ harness: 'acp', instanceId: inst.id, label: inst.label || 'ACP', configPath: providersPath(), installed: !!resolved })
		}
	}
	return targets
}

function mcpList() {
	const targets = listHarnessTargets()
	const servers = []
	for (const t of targets) {
		if (t.harness === 'dsh') {
			servers.push(...listDshMcp())
			continue
		}
		const rt = resolveMcpTarget(t)
		const rawMap = listTargetRawMap(rt)
		for (const [name, s] of Object.entries(rawMap)) {
			servers.push(normalizeServerOut(name, s, {
				harness: t.harness, instanceId: t.instanceId, instanceLabel: t.label, sourceFile: t.configPath, managed: true,
			}))
		}
	}
	return { targets, servers }
}

function saveServerToTarget(t, srv) {
	const name = String(srv?.name || '').trim()
	if (!MCP_NAME_RE.test(name)) throw Object.assign(new Error('invalid MCP server name (use 1-64 letters, digits, ., _, -)'), { code: 'mcp/bad-name' })
	const transport = srv.transport === 'http' ? 'http' : 'stdio'
	const enabled = srv.enabled !== false
	const keepExisting = srv.keepExistingSecrets !== false
	const existing = listTargetRawMap(t)[name] || {}
	const headers = mergeSecretMap(existing.headers || existing.http_headers || {}, srv.headers || {}, srv.removeHeaders || [], keepExisting)
	const env = mergeSecretMap(existing.env || {}, srv.env || {}, srv.removeEnv || [], keepExisting)
	const url = String(srv.url || existing.url || existing.serverUrl || '').trim()
	const command = String(srv.command || existing.command || '').trim()
	const args = Array.isArray(srv.args) ? srv.args.map(String) : (Array.isArray(existing.args) ? existing.args.map(String) : [])
	const cwd = typeof srv.cwd === 'string' ? srv.cwd.trim() : (typeof existing.cwd === 'string' ? existing.cwd : '')
	const bearerTokenEnvVar = typeof srv.bearerTokenEnvVar === 'string' ? srv.bearerTokenEnvVar.trim() : (existing.bearer_token_env_var || '')
	if (transport === 'http' && !url) throw Object.assign(new Error('HTTP MCP server requires url'), { code: 'mcp/bad-config' })
	if (transport === 'stdio' && !command) throw Object.assign(new Error('stdio MCP server requires command'), { code: 'mcp/bad-config' })

	if (t.harness === 'dsh') {
		const store = readJsonSafe(dshMcpStorePath(), { servers: {} })
		if (!store.servers || typeof store.servers !== 'object') store.servers = {}
		store.servers[name] = transport === 'http'
			? { transport: 'http', enabled, url, headers }
			: { transport: 'stdio', enabled, command, args, ...(cwd ? { cwd } : {}), env }
		writeJsonAtomic(dshMcpStorePath(), store, 0o600)
		syncDshCordisPatch(store.servers)
		return
	}
	if (t.harness === 'antigravity') {
		const p = agyMcpPath(t.inst)
		const j = readJsonSafe(p, {})
		if (!j.mcpServers || typeof j.mcpServers !== 'object') j.mcpServers = {}
		j.mcpServers[name] = transport === 'http'
			? { serverUrl: url, url, ...(Object.keys(headers).length ? { headers } : {}), disabled: !enabled }
			: { command, args, ...(Object.keys(env).length ? { env } : {}), disabled: !enabled }
		writeJsonAtomic(p, j, 0o600)
		return
	}
	if (t.harness === 'cursor') {
		const p = cursorMcpPath()
		const j = readJsonSafe(p, {})
		if (!j.mcpServers || typeof j.mcpServers !== 'object') j.mcpServers = {}
		j.mcpServers[name] = transport === 'http'
			? { url, ...(Object.keys(headers).length ? { headers } : {}), ...(enabled ? {} : { disabled: true }) }
			: { command, args, ...(Object.keys(env).length ? { env } : {}), ...(enabled ? {} : { disabled: true }) }
		writeJsonAtomic(p, j, 0o600)
		return
	}
	if (t.harness === 'claude') {
		const p = claudeMcpPath(t.inst)
		const dp = claudeDisabledPath(t.inst)
		const j = readJsonSafe(p, {})
		if (!j.mcpServers || typeof j.mcpServers !== 'object') j.mcpServers = {}
		const dis = readJsonSafe(dp, {})
		const entry = transport === 'http'
			? { type: 'http', url, ...(Object.keys(headers).length ? { headers } : {}) }
			: { type: 'stdio', command, args, ...(Object.keys(env).length ? { env } : {}) }
		if (enabled) {
			j.mcpServers[name] = entry
			delete dis[name]
		} else {
			delete j.mcpServers[name]
			dis[name] = entry
		}
		writeJsonAtomic(p, j, 0o600)
		writeJsonAtomic(dp, dis, 0o600)
		return
	}
	if (t.harness === 'codex') {
		writeCodexMcpServer(t.inst, name, { transport, enabled, url, headers, bearerTokenEnvVar, command, args, cwd, env })
		return
	}
	if (t.harness === 'acp') {
		const all = loadInstances()
		const idx = all.findIndex((x) => x.id === t.instanceId)
		if (idx < 0) throw Object.assign(new Error('unknown ACP instance'), { code: 'mcp/bad-target' })
		const list = Array.isArray(all[idx].mcpServers) ? all[idx].mcpServers.slice() : []
		const entry = transport === 'http'
			? { name, transport: 'http', enabled, url, headers }
			: { name, transport: 'stdio', enabled, command, args, ...(cwd ? { cwd } : {}), env }
		const ei = list.findIndex((x) => x.name === name)
		if (ei >= 0) list[ei] = entry
		else list.push(entry)
		all[idx] = { ...all[idx], mcpServers: list }
		writeProvidersFile(all)
	}
}

function deleteServerFromTarget(t, name) {
	if (!MCP_NAME_RE.test(String(name || ''))) throw Object.assign(new Error('invalid MCP server name'), { code: 'mcp/bad-name' })
	if (t.harness === 'dsh') {
		const store = readJsonSafe(dshMcpStorePath(), { servers: {} })
		if (store.servers) delete store.servers[name]
		writeJsonAtomic(dshMcpStorePath(), store, 0o600)
		syncDshCordisPatch(store.servers || {})
		return
	}
	if (t.harness === 'antigravity') {
		const p = agyMcpPath(t.inst)
		const j = readJsonSafe(p, {})
		if (j.mcpServers) delete j.mcpServers[name]
		writeJsonAtomic(p, j, 0o600)
		return
	}
	if (t.harness === 'cursor') {
		const p = cursorMcpPath()
		const j = readJsonSafe(p, {})
		if (j.mcpServers) delete j.mcpServers[name]
		writeJsonAtomic(p, j, 0o600)
		return
	}
	if (t.harness === 'claude') {
		const p = claudeMcpPath(t.inst)
		const dp = claudeDisabledPath(t.inst)
		const j = readJsonSafe(p, {})
		if (j.mcpServers) delete j.mcpServers[name]
		writeJsonAtomic(p, j, 0o600)
		if (existsSync(dp)) {
			const dis = readJsonSafe(dp, {})
			delete dis[name]
			writeJsonAtomic(dp, dis, 0o600)
		}
		return
	}
	if (t.harness === 'codex') {
		writeCodexMcpServer(t.inst, name, null)
		return
	}
	if (t.harness === 'acp') {
		const all = loadInstances()
		const idx = all.findIndex((x) => x.id === t.instanceId)
		if (idx < 0) return
		all[idx] = { ...all[idx], mcpServers: (all[idx].mcpServers || []).filter((x) => x.name !== name) }
		writeProvidersFile(all)
	}
}

function mcpSave(args = {}) {
	const targetsIn = Array.isArray(args.targets) ? args.targets : (args.target ? [args.target] : [])
	if (!targetsIn.length) throw Object.assign(new Error('at least one target harness is required'), { code: 'mcp/bad-target' })
	const results = []
	for (const rawT of targetsIn) {
		const t = resolveMcpTarget(rawT)
		try {
			saveServerToTarget(t, args.server || args)
			results.push({ harness: t.harness, instanceId: t.instanceId, ok: true })
		} catch (e) {
			results.push({ harness: t.harness, instanceId: t.instanceId, ok: false, error: String(e?.message || e) })
		}
	}
	return { ok: results.every((r) => r.ok), results, state: mcpList() }
}

function mcpToggle(args = {}) {
	const t = resolveMcpTarget(args.target || args)
	const name = String(args.name || '').trim()
	const existing = listTargetRawMap(t)[name]
	if (!existing) throw Object.assign(new Error('MCP server not found: ' + name), { code: 'mcp/not-found' })
	const url = String(existing.url || existing.serverUrl || '')
	const transport = (existing.type === 'http' || existing.type === 'streamable-http' || (url && !existing.command)) ? 'http' : 'stdio'
	saveServerToTarget(t, { name, transport, enabled: !!args.enabled, keepExistingSecrets: true })
	return { ok: true, state: mcpList() }
}

function mcpDelete(args = {}) {
	const t = resolveMcpTarget(args.target || args)
	deleteServerFromTarget(t, args.name)
	return { ok: true, state: mcpList() }
}

function mcpConnectFleet(args = {}) {
	const serverName = String(args.serverName || 'dsh-fleet').trim()
	const url = String(args.url || '').trim()
	const token = String(args.token || '').trim()
	const targetsIn = Array.isArray(args.targets) ? args.targets : []
	if (!url || !token) throw Object.assign(new Error('url and token are required'), { code: 'mcp/bad-config' })
	if (!targetsIn.length) throw Object.assign(new Error('targets are required'), { code: 'mcp/bad-target' })
	const results = []
	for (const rawT of targetsIn) {
		try {
			const t = resolveMcpTarget(rawT)
			saveServerToTarget(t, {
				name: serverName,
				transport: 'http',
				enabled: true,
				url,
				headers: { Authorization: 'Bearer ' + token },
				keepExistingSecrets: false,
			})
			results.push({ harness: t.harness, instanceId: t.instanceId, label: t.label, ok: true })
		} catch (e) {
			results.push({ harness: rawT?.harness || '?', instanceId: rawT?.instanceId || '', ok: false, error: String(e?.message || e) })
		}
	}
	return { ok: results.every((r) => r.ok), results, state: mcpList() }
}

export const HARNESS_CALLS = {
	'harness/instances': (a) => harnessInstances(a),
	'harness/saveInstance': (a) => harnessSaveInstance(a),
	'harness/deleteInstance': (a) => harnessDeleteInstance(a),
	'harness/install': (a) => harnessInstall(a),
	'harness/authStart': (a) => harnessAuthStart(a),
	'harness/authStatus': (a) => harnessAuthStatus(a),
	'harness/authSubmit': (a) => harnessAuthSubmit(a),
	'harness/authCancel': (a) => harnessAuthCancel(a),
	'harness/list': (a) => harnessList(a),
	'harness/transcript': (a) => harnessTranscript(a),
	'harness/models': (a) => harnessModels(a),
	'harness/quota': () => harnessQuota(),
	'harness/cancel': (a) => harnessCancel(a),
	'harness/answer': (a) => harnessAnswer(a),
	'mcp/list': () => mcpList(),
	'mcp/save': (a) => mcpSave(a),
	'mcp/delete': (a) => mcpDelete(a),
	'mcp/toggle': (a) => mcpToggle(a),
	'mcp/connectFleet': (a) => mcpConnectFleet(a),
}
export const HARNESS_WRITE_CALLS = new Set(['harness/saveInstance', 'harness/deleteInstance', 'harness/install', 'harness/authStart', 'harness/authSubmit', 'harness/authCancel', 'harness/cancel', 'harness/answer', 'mcp/save', 'mcp/delete', 'mcp/toggle', 'mcp/connectFleet'])
export const HARNESS_STREAMS = { 'harness/run': harnessRun }

