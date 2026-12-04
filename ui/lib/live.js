// Live WebSocket client. One socket for the whole app; every message lands in the store.
//
// - hello/snapshot replace fleet state (the server resends a full snapshot on reconnect)
// - deltas upsert/remove machines, sessions, workspaces, interactions, grok, cursor
// - session follows are tracked client-side by "sub" and re-sent after every reconnect
// - reconnect uses exponential backoff with jitter (0.5s → 30s)
import { getState, setState, patch, toast } from './store.js'
import { emptyTranscript, applyFrame, prependRecords } from './transcript.js'
import { emptyChat, mergeEntries, deleteEntries, entryText } from './grok-chat.js'
import { skey, ikey, uid, asList, parseMaybeJson } from './util.js'

let ws = null
let attempt = 0
let timer = null
let wantOpen = true
const follows = new Map() // sub -> follow message
const replays = new Set() // cursor runIds to replay after (re)connect
const harnessReplays = new Set() // harness runIds to replay after (re)connect
let onInteraction = null

export const setInteractionListener = (fn) => { onInteraction = fn }

const url = () => (location.protocol === 'https:' ? 'wss' : 'ws') + '://' + location.host + '/api/v1/live'

export function connect() {
	wantOpen = true
	clearTimeout(timer)
	if (ws && (ws.readyState === 0 || ws.readyState === 1)) return
	setConn({ status: attempt ? 'reconnecting' : 'connecting', retryAt: null })
	let sock
	try { sock = new WebSocket(url()) } catch (e) { scheduleReconnect(String(e)); return }
	ws = sock
	sock.onopen = () => {
		if (ws !== sock) return
		import('./seen.js').then((x) => x.flush()).catch(() => {})
		attempt = 0
		setConn({ status: 'open', everConnected: true, lastError: null, retryAt: null })
		for (const msg of follows.values()) { const { _tried, ...wire } = msg; sendRaw(wire) }
		for (const runId of replays) sendRaw({ t: 'cursor-run-replay', runId })
		for (const runId of harnessReplays) sendRaw({ t: 'harness-run-replay', runId })
		// terminals re-attach; the agent replays its buffer so the view resets and redraws
		for (const t of terms.values()) sendRaw(t.msg)
	}
	sock.onmessage = (e) => {
		if (ws !== sock) return
		let m
		try { m = JSON.parse(e.data) } catch { return }
		try { handle(m) } catch (err) { console.error('live message failed', m && m.t, err) }
	}
	sock.onerror = () => {}
	sock.onclose = (e) => {
		if (ws !== sock) return
		ws = null
		if (!wantOpen) return
		scheduleReconnect(e.code === 1008 || e.code === 4403 ? 'Not authorized' : e.reason || null)
	}
}

function scheduleReconnect(reason) {
	attempt++
	const delay = Math.min(30000, 500 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() * 0.5)
	setConn({ status: 'reconnecting', attempt, retryAt: Date.now() + delay, lastError: reason })
	clearTimeout(timer)
	timer = setTimeout(connect, delay)
}

/** Seed fleet state over REST (used when the live socket is slow or blocked). The next snapshot replaces it. */
export async function seedFromRest() {
	if (getState().loaded) return
	try {
		const res = await fetch('/api/v1/state', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
		if (!res.ok) return
		const m = await res.json()
		if (!getState().loaded) setState((s) => applySnapshot(s, m))
		if (m.seen) import('./seen.js').then((x) => x.mergeSeen(m.seen, m.seenEpoch)).catch(() => {})
	} catch {}
}

export function reconnectNow() { attempt = Math.max(attempt, 1); if (ws) { try { ws.close() } catch {} ws = null } connect() }

function setConn(p) { patch('conn', (c) => ({ ...c, ...p })) }

function sendRaw(msg) {
	if (ws && ws.readyState === 1) { ws.send(JSON.stringify(msg)); return true }
	return false
}
export const send = sendRaw

// ---------------- session follows ----------------

export function follow(machineId, sessionId, extra = {}) {
	const sub = uid('f')
	const msg = { t: 'follow', sub, machineId, sessionId, ...extra }
	follows.set(sub, msg)
	patch('follows', (fs) => ({ ...fs, [sub]: { sub, machineId, sessionId, tr: emptyTranscript(), control: null, ended: false, error: null } }))
	sendRaw(msg)
	return sub
}

export function unfollow(sub) {
	if (!follows.has(sub)) return
	follows.delete(sub)
	sendRaw({ t: 'unfollow', sub })
	patch('follows', (fs) => { const n = { ...fs }; delete n[sub]; return n })
}

/** Re-open an ended follow under the same sub (e.g. machine came back online). */
export function refollow(sub) {
	const msg = follows.get(sub)
	if (!msg) return
	sendRaw({ t: 'unfollow', sub })
	updateFollow(sub, (f) => ({ ...f, ended: false, error: null }))
	sendRaw(msg)
}

export function updateFollow(sub, fn) {
	patch('follows', (fs) => (fs[sub] ? { ...fs, [sub]: fn(fs[sub]) } : fs))
}

export function prependPage(sub, records, hasMore) {
	updateFollow(sub, (f) => ({ ...f, tr: prependRecords(f.tr, records, hasMore) }))
}

// ---------------- terminals ----------------
// Terminal output is high-volume and only interesting to the one mounted view, so frames
// go straight to callbacks instead of through the store.
const terms = new Map() // sub -> { msg, onFrame, onEnd }

/** Attach to a machine terminal. Returns { sub, input(data), resize(cols, rows), detach() }. */
export function termAttach(machineId, termId, { onFrame, onEnd } = {}) {
	const sub = uid('t')
	const msg = { t: 'term-attach', sub, machineId, termId }
	terms.set(sub, { msg, onFrame, onEnd })
	sendRaw(msg)
	return {
		sub,
		input: (data) => sendRaw({ t: 'term-input', machineId, termId, data }),
		resize: (cols, rows) => sendRaw({ t: 'term-resize', machineId, termId, cols, rows }),
		detach: () => { if (terms.delete(sub)) sendRaw({ t: 'unfollow', sub }) },
		reattach: () => { if (terms.has(sub)) { sendRaw({ t: 'unfollow', sub }); sendRaw(msg) } },
	}
}
export const isLive = () => !!(ws && ws.readyState === 1)

// ---------------- cursor run replay ----------------

export function watchRun(runId) {
	if (!runId || replays.has(runId)) return
	replays.add(runId)
	patch('cursor', (c) => ({ ...c, frames: { ...c.frames, [runId]: [] } }))
	sendRaw({ t: 'cursor-run-replay', runId })
}
export function unwatchRun(runId) { replays.delete(runId) }
export function watchHarnessRun(runId) {
	if (!runId || harnessReplays.has(runId)) return
	harnessReplays.add(runId)
	patch('harness', (h) => ({ ...h, frames: { ...h.frames, [runId]: h.frames[runId] || [] } }))
	sendRaw({ t: 'harness-run-replay', runId })
}
export function unwatchHarnessRun(runId) { harnessReplays.delete(runId) }

// ---------------- message handling ----------------

const byKey = (arr, keyFn) => { const o = {}; for (const x of arr || []) if (x) o[keyFn(x)] = x; return o }

function normTask(t) {
	if (!t) return t
	const origin = parseMaybeJson(t.origin)
	return { ...t, origin: origin && typeof origin === 'object' ? origin : null }
}

function applySnapshot(s, m) {
	const interactions = byKey(m.interactions, (i) => ikey(i.machineId, i.eventId))
	const cur = m.cursor || {}
	const cloudSrc = m.cursorCloud || cur.cloud
	const runsSrc = m.cursorRuns || cur.runs
	let cursor = s.cursor
	if (runsSrc) cursor = { ...cursor, runs: { ...cursor.runs, ...byKey(asList(runsSrc, 'runs'), (r) => r.runId) } }
	if (cloudSrc) cursor = { ...cursor, cloud: { agents: asList(cloudSrc, 'agents'), error: cloudSrc.error || null, loaded: true } }
	const status = { ...cursor.status }
	for (const x of m.machines || []) if (x && 'cursor' in x) status[x.id] = x.cursor || { installed: false }
	cursor = { ...cursor, status }
	return {
		...s,
		loaded: true,
		me: m.me ?? s.me,
		hub: m.hub ?? s.hub,
		machines: byKey(m.machines, (x) => x.id),
		sessions: byKey(m.sessions, (x) => skey(x.machineId, x.sessionId)),
		workspaces: { ...(m.workspaces || {}) },
		interactions,
		grok: { bots: asList(m.grok && m.grok.bots, 'bots'), tasks: byKey(asList(m.grok && m.grok.tasks, 'tasks').map(normTask), (t) => t.id) },
		repos: m.repos ? { ...m.repos } : s.repos,
		reposScannedAt: m.reposScannedAt ? { ...m.reposScannedAt } : s.reposScannedAt,
		github: m.github ? { repos: m.github.repos || {}, checkedAt: m.github.checkedAt || 0, accounts: asList(m.github.accounts, 'accounts'), loaded: true } : s.github,
		clickup: m.clickup ? { ...m.clickup, teams: asList(m.clickup.teams), tasks: m.clickup.tasks || {}, loaded: true } : s.clickup,
		cursor,
		grokChat: m.grokChat ? { ...s.grokChat, doc: m.grokChat } : s.grokChat,
		spotify: m.spotify !== undefined ? m.spotify : s.spotify,
		youtube: m.youtube !== undefined ? m.youtube : s.youtube,
		twitter: m.twitter !== undefined ? m.twitter : s.twitter,
		prefs: m.prefs ? { ...s.prefs, ...m.prefs } : s.prefs,
		harness: {
			instances: m.harnessInstances ? { ...m.harnessInstances } : s.harness.instances,
			threads: m.harnessThreads ? { ...m.harnessThreads } : s.harness.threads,
			runs: m.harnessRuns ? { ...s.harness.runs, ...byKey(m.harnessRuns, (r) => r.runId) } : s.harness.runs,
			frames: s.harness.frames,
			meta: Array.isArray(m.harnessMeta) ? m.harnessMeta : s.harness.meta,
		},
		delegations: Array.isArray(m.delegations) ? m.delegations : s.delegations,
		schedules: Array.isArray(m.schedules) ? m.schedules : s.schedules,
	}
}

function handle(m) {
	switch (m.t) {
		case 'hello':
			setState((s) => ({ ...s, me: m.me ?? s.me, hub: m.hub ?? s.hub }))
			break
		case 'snapshot': {
			if (m.seen) import('./seen.js').then((x) => x.mergeSeen(m.seen, m.seenEpoch)).catch(() => {})
			if (m.prefs) import('./prefs.js').then((x) => x.mergeHubPrefs(m.prefs)).catch(() => {})
			const before = getState()
			const prevKeys = before.loaded ? new Set(Object.keys(before.interactions)) : null
			setState((s) => applySnapshot(s, m))
			if (prevKeys && onInteraction) for (const i of m.interactions || []) if (!prevKeys.has(ikey(i.machineId, i.eventId))) onInteraction(i)
			break
		}
		case 'prefs':
			if (m.prefs) import('./prefs.js').then((x) => x.mergeHubPrefs(m.prefs)).catch(() => {})
			break
		case 'harness-instances':
			if (m.machineId && m.doc) patch('harness', (h) => ({ ...h, instances: { ...h.instances, [m.machineId]: m.doc } }))
			break
		case 'harness-threads':
			if (m.machineId && m.doc) patch('harness', (h) => ({ ...h, threads: { ...h.threads, [m.machineId]: m.doc } }))
			break
		case 'harness-run':
			if (m.run && m.run.runId) patch('harness', (h) => ({ ...h, runs: { ...h.runs, [m.run.runId]: m.run } }))
			break
		case 'harness-run-frame':
			if (m.runId && m.frame) patch('harness', (h) => ({ ...h, frames: { ...h.frames, [m.runId]: [...(h.frames[m.runId] || []).slice(-3999), m.frame] } }))
			break
		case 'harness-meta':
			if (Array.isArray(m.items)) patch('harness', (h) => ({ ...h, meta: m.items }))
			break
		case 'delegations':
			if (Array.isArray(m.items)) setState((s) => ({ ...s, delegations: m.items }))
			break
		case 'schedules':
			if (Array.isArray(m.items)) setState((s) => ({ ...s, schedules: m.items }))
			break
		case 'machine':
			if (m.machine) {
				patch('machines', (ms) => ({ ...ms, [m.machine.id]: m.machine }))
				if ('cursor' in m.machine) patch('cursor', (c) => ({ ...c, status: { ...c.status, [m.machine.id]: m.machine.cursor || { installed: false } } }))
			}
			break
		case 'machine-remove':
			setState((s) => {
				const machines = { ...s.machines }; delete machines[m.machineId]
				const sessions = {}; for (const [k, v] of Object.entries(s.sessions)) if (v.machineId !== m.machineId) sessions[k] = v
				const interactions = {}; for (const [k, v] of Object.entries(s.interactions)) if (v.machineId !== m.machineId) interactions[k] = v
				const workspaces = { ...s.workspaces }; delete workspaces[m.machineId]
				const repos = { ...s.repos }; delete repos[m.machineId]
				return { ...s, machines, sessions, interactions, workspaces, repos }
			})
			break
		case 'session':
			if (m.session) {
				const k = skey(m.session.machineId, m.session.sessionId)
				const prev = getState().sessions[k]
				patch('sessions', (ss) => ({ ...ss, [k]: m.session }))
				if (prev && prev.running && !m.session.running) import('./notify.js').then((x) => x.notifyFinished(prev, m.session)).catch(() => {})
			}
			break
		case 'session-remove':
			patch('sessions', (ss) => { const k = skey(m.machineId, m.sessionId); if (!(k in ss)) return ss; const n = { ...ss }; delete n[k]; return n })
			break
		case 'workspaces':
			patch('workspaces', (w) => ({ ...w, [m.machineId]: m.workspaces }))
			break
		case 'interaction': {
			const i = m.interaction
			if (!i) break
			const k = ikey(i.machineId, i.eventId)
			const isNew = !getState().interactions[k]
			patch('interactions', (is) => ({ ...is, [k]: i }))
			if (isNew && onInteraction) onInteraction(i)
			break
		}
		case 'interaction-remove':
			patch('interactions', (is) => { const k = ikey(m.machineId, m.eventId); if (!(k in is)) return is; const n = { ...is }; delete n[k]; return n })
			break
		case 'grok-task':
			if (m.task) patch('grok', (g) => ({ ...g, tasks: { ...g.tasks, [m.task.id]: normTask(m.task) } }))
			break
		case 'grok-bots':
			patch('grok', (g) => ({ ...g, bots: asList(m.bots, 'bots') }))
			break
		case 'spotify':
			if (m.doc) setState((s) => ({ ...s, spotify: m.doc }))
			break
		case 'youtube':
			if (m.doc) setState((s) => ({ ...s, youtube: m.doc }))
			break
		case 'twitter':
			if (m.doc) setState((s) => ({ ...s, twitter: m.doc }))
			break
		case 'grok-status':
			patch('grokChat', (g) => ({ ...g, doc: m.doc || g.doc }))
			break
		case 'grok-rows': {
			const id = m.agentId
			if (!id) break
			const entries = asList(m.entries)
			if (!entries.length && !(m.deletes && m.deletes.length)) break
			patch('grokChat', (g) => {
				// Live rows alone must not mark a chat as fully loaded: opening it still pages history in.
				let chat = mergeEntries(g.chats[id], entries, { loaded: false })
				if (m.deletes && m.deletes.length) chat = deleteEntries(chat, m.deletes)
				return { ...g, chats: { ...g.chats, [id]: chat } }
			})
			// A bot posted while this tab is hidden: one toast, like a chat notification.
			if (typeof document !== 'undefined' && document.hidden) {
				const last = entries[entries.length - 1]
				const text = entryText(last)
				const agents = ((getState().grokChat.doc || {}).agents) || []
				const name = (agents.find((a) => a.agentId === id) || {}).name || 'Grok Bot'
				if (text) toast(name + ': ' + text.replace(/\s+/g, ' ').slice(0, 140), 'info')
			}
			break
		}
		case 'grok-reset':
			patch('grokChat', (g) => ({ ...g, chats: { ...g.chats, [m.agentId]: { ...emptyChat(), loaded: false } } }))
			break
		case 'grok-turn-failed':
			toast('Grok Bot turn failed: ' + (m.summary || ''), 'error')
			patch('grokChat', (g) => ({ ...g, errors: { ...(g.errors || {}), [m.agentId]: { summary: m.summary, code: m.code || null, at: Date.now() } } }))
			break
		case 'toast':
			toast(m.message, m.level || 'info')
			break
		case 'frame':
			if (terms.has(m.sub)) { const t = terms.get(m.sub); try { t.onFrame && t.onFrame(m.data) } catch (e) { console.error(e) } break }
			updateFollow(m.sub, (f) => ({ ...f, tr: applyFrame(f.tr, m.data) }))
			break
		case 'control':
			updateFollow(m.sub, (f) => ({ ...f, control: { queue: Array.isArray(m.queue) ? m.queue : [], jobs: Array.isArray(m.jobs) ? m.jobs : [] } }))
			break
		case 'end': {
			if (m.sub && terms.has(m.sub)) { const t = terms.get(m.sub); try { t.onEnd && t.onEnd(m.error || null) } catch (e) { console.error(e) } break }
			// Subagent address mode mismatch: DSH 0.1.x has no "unknown" mode, and a child
			// whose mode we guessed wrong is rejected. Retry once with the other modes.
			const msg = m.sub && follows.get(m.sub)
			const addr = msg && msg.address
			// Hosts differ: DSH 0.2 requires a subagent address ("unknown" mode fits any
			// child); 0.1.x has no "unknown" mode and also accepts a plain session address.
			if (addr && addr.kind === 'subagent' && /mode|address|belong|validation/i.test(String(m.error || ''))) {
				const tried = msg._tried || [addr.mode]
				const next = ['unknown', 'one-shot', 'continuable'].find((x) => !tried.includes(x))
				const retry = next
					? { ...msg, address: { ...addr, mode: next }, _tried: [...tried, next] }
					: !tried.includes('plain') ? (() => { const { address, ...rest } = msg; return { ...rest, _tried: [...tried, 'plain'] } })() : null
				if (retry) {
					follows.set(m.sub, retry)
					const { _tried, ...wire } = retry
					sendRaw(wire)
					break
				}
			}
			if (m.sub) updateFollow(m.sub, (f) => ({ ...f, ended: true, error: m.error || null }))
			break
		}
		case 'cursor-run':
			if (m.run && m.run.runId) {
				patch('cursor', (c) => ({ ...c, runs: { ...c.runs, [m.run.runId]: { ...(c.runs[m.run.runId] || {}), ...m.run } } }))
				// A finished run (or a new chat id) changes the machine's chat list.
				if (m.run.machineId && (m.run.status !== 'running' || m.run.chatId)) import('./actions.js').then((x) => x.loadCursorChats(m.run.machineId, { quiet: true })).catch(() => {})
			}
			break
		case 'cursor-run-frame':
			if (m.runId && m.frame) patch('cursor', (c) => {
				const prev = c.frames[m.runId] || []
				const next = prev.length >= 4000 ? prev.slice(-3999) : prev.slice()
				next.push(m.frame)
				return { ...c, frames: { ...c.frames, [m.runId]: next } }
			})
			break
		case 'repos':
			setState((s) => ({ ...s, repos: { ...s.repos, [m.machineId]: m.repos }, reposScannedAt: { ...s.reposScannedAt, [m.machineId]: m.scannedAt } }))
			break
		case 'github': {
			const before = getState().github
			setState((s) => ({ ...s, github: { repos: m.repos || {}, checkedAt: m.checkedAt || 0, accounts: asList(m.accounts, 'accounts'), loaded: true } }))
			if (before && before.loaded) import('./repos.js').then((x) => x.noticeGithubUpdates(before.repos, m.repos, getState())).catch(() => {})
			break
		}
		case 'clickup':
			setState((s) => ({ ...s, clickup: { ...m, teams: asList(m.teams), tasks: m.tasks || {}, loaded: true, t: undefined } }))
			break
		case 'seen':
			import('./seen.js').then((x) => x.mergeSeen(m.items, m.seenEpoch)).catch(() => {})
			break
		case 'cursor-cloud':
			patch('cursor', (c) => ({ ...c, cloud: { agents: asList(m.agents, 'agents'), error: m.error || null, loaded: true } }))
			break
		default:
			break
	}
}

// exported for tests / mock tooling
export const _handle = handle