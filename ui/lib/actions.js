// Imperative actions: REST calls + store updates. Components call these; nothing here renders.
import { api, get, post, patchReq, del, rpc, errorText } from './api.js'
import { getState, setState, patch, toast } from './store.js'
import { enc, asList, ikey, skey } from './util.js'
import { attachmentRefOf } from './images.js'

const M = (m) => '/api/v1/machines/' + enc(m)

// ---------- sessions ----------
/** images: [{ mediaType, data (base64), name? }], sent before the text as the DSH composer does. */
export const sendPrompt = (m, s, text, mode = 'queue', images) => post(M(m) + '/sessions/' + enc(s) + '/prompt', images && images.length ? { text, mode, images } : { text, mode })
/** One durable image of a session as { attachment, data (base64) }. Supports DSH >= 0.2 ({sessionId, attachment}) and 0.1.x ({sessionId, attachmentId}). */
export async function readAttachment(m, s, refOrId) {
	const att = attachmentRefOf(refOrId)
	const id = typeof refOrId === 'string' ? refOrId : refOrId && refOrId.attachmentId
	if (att) {
		try {
			return await rpc(m, 'session/attachment', { request: { sessionId: s, attachment: att } }, { quiet: true })
		} catch (e) {
			if (!id || (e && e.code !== 'gateway/input-invalid')) throw e
		}
	}
	return rpc(m, 'session/attachment', { request: { sessionId: s, attachmentId: id } }, { quiet: true })
}
export const cancelSession = (m, s) => rpc(m, 'session/cancel', { request: { sessionId: s } })
/**
 * Fork a session at a completed turn, like DSH: atSeq picks the first turn/end at or after
 * it (omitted = the latest completed turn). The child inherits the source title with a
 * bumped fork number, "Title" -> "Title (1)" -> "Title (2)".
 */
export async function forkSession(m, s, atSeq, sourceTitle) {
	const request = { sessionId: s }
	if (Number.isFinite(atSeq)) request.atSeq = Math.max(0, Math.floor(atSeq))
	const r = await rpc(m, 'session/fork', { request })
	if (r && r.sessionId && sourceTitle) await renameSession(m, r.sessionId, forkTitle(sourceTitle)).catch(() => {})
	return r
}
export function forkTitle(title) {
	const a = /^(.*?)\((\d+)\)$/u.exec(title)
	if (a) return a[1] + '(' + (BigInt(a[2]) + 1n) + ')'
	const w = /^(.*?)（(\d+)）$/u.exec(title)
	if (w) return w[1] + '（' + (BigInt(w[2]) + 1n) + '）'
	return title + ' (1)'
}
export const archiveSession = (m, s) => rpc(m, 'workspace/archiveSession', { request: { sessionId: s } })
export async function renameSession(m, s, title) {
	const r = await rpc(m, 'session/rename', { request: { sessionId: s, title } })
	const accepted = (r && typeof r.title === 'string' && r.title) || title
	patch('sessions', (ss) => { const k = skey(m, s); return ss[k] ? { ...ss, [k]: { ...ss[k], title: accepted } } : ss })
	return r
}
export async function selectModel(m, s, sel) {
	const request = { sessionId: s, provider: sel.provider, model: sel.model }
	if (sel.reasoningEffort) request.reasoningEffort = sel.reasoningEffort
	await rpc(m, 'session/selectModel', { request })
	catalogs.delete(m) // DSH saves the pick as the machine default too
	patch('sessions', (ss) => { const k = skey(m, s); const cur = ss[k]; return cur ? { ...ss, [k]: { ...cur, model: { ...(cur.model || {}), next: { ...sel } } } } : ss })
}
export const updateQueue = (m, s, itemId, kind) => rpc(m, 'session/updateQueue', { request: { sessionId: s, itemId, action: { kind } } })
export const pageSession = (m, s, throughSeq, beforeSeq, maxMessages = 30) => rpc(m, 'session/page', { request: { address: { kind: 'session', sessionId: s }, throughSeq, beforeSeq, maxMessages } }, { quiet: false })
export const createSession = (body) => post('/api/v1/sessions', body)

// machineId -> { p: Promise, at }. Short-lived: the host's default model can change in its
// own settings at any time, and the new-session dialog must show the current one.
const catalogs = new Map()
const CATALOG_TTL_MS = 60_000
export function modelCatalog(m, force) {
	const c = catalogs.get(m)
	if (force || !c || Date.now() - c.at > CATALOG_TTL_MS) {
		const p = rpc(m, 'session/modelCatalog', {}).catch((e) => { catalogs.delete(m); throw e })
		catalogs.set(m, { p, at: Date.now() })
		return p
	}
	return c.p
}
export const listDir = (m, path) => rpc(m, 'directoryPicker/list', path ? { path } : {})

// ---------- v1.1: slash commands, goals, subagents, presets ----------
const cmdCache = new Map() // "m|s" -> Promise<[CommandDescriptor]>
export function listCommands(m, s) {
	const k = m + '|' + s
	if (!cmdCache.has(k)) cmdCache.set(k, rpc(m, 'commands/list', { agentId: s }).then((v) => asList(v, 'commands')).catch((e) => { cmdCache.delete(k); throw e }))
	return cmdCache.get(k)
}
export const executeCommand = (m, s, line) => rpc(m, 'commands/execute', { agentId: s, line, submittedAttachments: [] })
export const getGoal = (m, s) => rpc(m, 'goals/get', { agentId: s })
export const createGoal = (m, s, objective) => rpc(m, 'goals/create', { agentId: s, request: { objective } })
export const goalAction = (m, s, action, ref) => rpc(m, 'goals/' + action, { agentId: s, ref: { id: ref.id, revision: ref.revision } })
export const listSubagents = (m, parentSessionId) => rpc(m, 'subagents/list', { parentSessionId })
export const interruptSubagent = (m, parentSessionId, childSessionId, mode) => rpc(m, 'subagents/interruptByParent', { childSessionId, parentSessionId, mode })
const presetCache = new Map()
export function listPresets(m) {
	if (!presetCache.has(m)) presetCache.set(m, rpc(m, 'agentPresets/list', {}).then((v) => asList(v, 'presets')).catch((e) => { presetCache.delete(m); throw e }))
	return presetCache.get(m)
}

/** Normalize the "goal" projection ({goal:GoalSnapshot,roundsStarted,…}) or a GoalView into one flat shape. */
export function normGoal(g) {
	if (!g || typeof g !== 'object') return null
	const snap = g.goal && typeof g.goal === 'object' ? { ...g.goal, roundsStarted: g.roundsStarted, createdAt: g.createdAt, updatedAt: g.updatedAt } : g
	if (!snap.id || !snap.objective) return null
	return snap
}

// ---------- interactions ----------
export async function answerInteraction(i, body) {
	if (String(i.eventId || '').startsWith('acp_')) await post(M(i.machineId) + '/harness/answer', { eventId: i.eventId, outcome: body })
	else await post(M(i.machineId) + '/interactions/' + enc(i.eventId), body)
	patch('interactions', (is) => { const k = ikey(i.machineId, i.eventId); if (!(k in is)) return is; const n = { ...is }; delete n[k]; return n })
}

// ---------- search ----------
export const search = (q, signal) => get('/api/v1/search?q=' + enc(q), { signal })
export const searchSession = (m, s, q, signal) => rpc(m, 'session/search', { request: { sessionId: s, query: q, limit: 40 } }, { quiet: true, signal })

// ---------- machines ----------
export const listMachines = async () => asList(await get('/api/v1/machines'), 'machines')
export const addMachine = (body) => post('/api/v1/machines', body)
export const reenrollMachine = (m) => post(M(m) + '/enroll', {})
export async function updateMachine(m, body) {
	const r = await patchReq(M(m), body)
	const machine = r && r.machine ? r.machine : r && r.id ? r : null
	patch('machines', (ms) => (ms[m] ? { ...ms, [m]: { ...ms[m], ...(machine || body) } } : ms))
	return r
}
export const deleteMachine = (m) => del(M(m))
export const updateAgent = (m) => post(M(m) + '/update', {})

// ---------- grok ----------
export const saveBot = (id, body) => (id ? patchReq('/api/v1/grok/bots/' + enc(id), body) : post('/api/v1/grok/bots', body))
export const deleteBot = (id) => del('/api/v1/grok/bots/' + enc(id))
export async function refreshBots() {
	const bots = asList(await get('/api/v1/grok/bots', { quiet: true }), 'bots')
	patch('grok', (g) => ({ ...g, bots }))
}
export async function refreshTasks() {
	const tasks = asList(await get('/api/v1/grok/tasks', { quiet: true }), 'tasks')
	patch('grok', (g) => { const t = { ...g.tasks }; for (const x of tasks) t[x.id] = { ...x, origin: typeof x.origin === 'string' ? safeJson(x.origin) : x.origin }; return { ...g, tasks: t } })
}
export async function dispatchGrok(body) {
	const task = await post('/api/v1/grok/tasks', body)
	if (task && task.id) patch('grok', (g) => ({ ...g, tasks: { ...g.tasks, [task.id]: task } }))
	return task
}
export async function completeGrok(id, body) {
	const task = await post('/api/v1/grok/tasks/' + enc(id), body)
	if (task && task.id) patch('grok', (g) => ({ ...g, tasks: { ...g.tasks, [task.id]: task } }))
	return task
}
const safeJson = (s) => { try { return JSON.parse(s) } catch { return null } }

// ---------- settings / tokens / audit ----------
export const getSettings = () => get('/api/v1/settings')
export const saveSettings = (body) => patchReq('/api/v1/settings', body)
export const mcpInfo = () => get('/api/v1/mcp/info')
export const mcpTest = (body) => post('/api/v1/mcp/test', body)
export const mcpConnectHarness = (body) => post('/api/v1/mcp/connect-harness', body)
export const listTokens = async () => asList(await get('/api/v1/mcp/tokens'), 'tokens')
export const createToken = (body) => post('/api/v1/mcp/tokens', body)
export const updateToken = (id, body) => patchReq('/api/v1/mcp/tokens/' + enc(id), body)
export const deleteToken = (id) => del('/api/v1/mcp/tokens/' + enc(id))
export const machineMcpList = (m) => rpc(m, 'mcp/list', {})
export const machineMcpSave = (m, body) => rpc(m, 'mcp/save', body)
export const machineMcpToggle = (m, body) => rpc(m, 'mcp/toggle', body)
export const machineMcpDelete = (m, body) => rpc(m, 'mcp/delete', body)
export const listAudit = async (limit = 200) => asList(await get('/api/v1/audit?limit=' + limit), 'audit', 'entries')

// ---------- cursor (local CLI via agent) ----------
function setCursor(fn) { patch('cursor', fn) }

const statusInflight = new Map()
export function loadCursorStatus(m, force = false) {
	const st = getState()
	const machine = st.machines[m]
	// The hub reports cursor/status on the Machine object ("cursor", null when absent): no call needed.
	if (machine && 'cursor' in machine) {
		const v = machine.cursor || { installed: false }
		setCursor((c) => (c.status[m] === v ? c : { ...c, status: { ...c.status, [m]: v } }))
		return Promise.resolve(v)
	}
	if (!force && st.cursor.status[m] && !st.cursor.status[m].error) return Promise.resolve(st.cursor.status[m])
	if (statusInflight.has(m)) return statusInflight.get(m)
	const p = rpc(m, 'cursor/status', {})
		.then((v) => { setCursor((c) => ({ ...c, status: { ...c.status, [m]: v || { installed: false } } })); return v })
		.catch((e) => { setCursor((c) => ({ ...c, status: { ...c.status, [m]: { installed: false, error: errorText(e), code: e.code } } })); return null })
		.finally(() => statusInflight.delete(m))
	statusInflight.set(m, p)
	return p
}

/** Chats change outside the fleet (the CLI, the IDE, Grok-spawned runs), so lists go stale. */
export const CURSOR_CHATS_TTL_MS = 30_000
export function cursorChatsStale(entry) {
	return !entry || (!entry.loading && (!entry.at || Date.now() - entry.at > CURSOR_CHATS_TTL_MS))
}
export async function loadCursorChats(m, { quiet = false } = {}) {
	setCursor((c) => ({ ...c, chats: { ...c.chats, [m]: { ...(c.chats[m] || { items: [] }), loading: !quiet || !(c.chats[m]?.items?.length), error: null } } }))
	try {
		const v = await rpc(m, 'cursor/list', { limit: 100 })
		setCursor((c) => ({ ...c, chats: { ...c.chats, [m]: { items: asList(v, 'chats'), loading: false, error: null, at: Date.now() } } }))
	} catch (e) {
		setCursor((c) => ({ ...c, chats: { ...c.chats, [m]: { ...(c.chats[m] || { items: [] }), loading: false, error: errorText(e) } } }))
	}
}
export const cursorTranscript = (m, chatId) => rpc(m, 'cursor/transcript', { chatId, limit: 400 })
const cursorModelsCache = new Map()
export function cursorModels(m) {
	if (!cursorModelsCache.has(m)) cursorModelsCache.set(m, rpc(m, 'cursor/models', {}).then((v) => asList(v, 'models')).catch((e) => { cursorModelsCache.delete(m); throw e }))
	return cursorModelsCache.get(m)
}
export const cursorIde = (m) => rpc(m, 'cursor/ide', { limit: 50 }).then((v) => asList(v))
export async function startCursorRun(m, body) {
	const r = await post(M(m) + '/cursor/runs', body)
	if (r && r.runId) setCursor((c) => ({ ...c, runs: { ...c.runs, [r.runId]: { runId: r.runId, machineId: m, chatId: body.chatId || null, cwd: body.cwd, prompt: body.prompt, status: 'running', startedAt: Date.now(), ...(c.runs[r.runId] || {}) } } }))
	return r
}
export const cancelCursorRun = (m, runId) => post(M(m) + '/cursor/runs/' + enc(runId) + '/cancel', {})

// ---------- cursor cloud agents ----------
const C = '/api/v1/cursor/cloud'
export async function loadCloudAgents() {
	try {
		const r = await get(C + '/agents', { quiet: true })
		const agents = asList(r, 'agents')
		setCursor((c) => ({ ...c, cloud: { agents, error: (r && r.error) || null, loaded: true } }))
	} catch (e) {
		setCursor((c) => ({ ...c, cloud: { ...c.cloud, loaded: true, error: c.cloud.agents.length ? c.cloud.error : errorText(e) } }))
	}
}
export const cloudAgent = (id) => get(C + '/agents/' + enc(id))
export const cloudConversation = (id) => get(C + '/agents/' + enc(id) + '/conversation')
export const cloudModels = async () => asList(await get(C + '/models', { quiet: true }), 'models')
export const createCloudAgent = (body) => post(C + '/agents', body)
export const cloudFollowup = (id, text, steer) => post(C + '/agents/' + enc(id) + '/runs', steer ? { prompt: { text }, delivery: 'steer' } : { prompt: { text } })
export const cloudCancelRun = (id, runId) => post(C + '/agents/' + enc(id) + '/runs/' + enc(runId) + '/cancel', {})
export const cloudArchive = (id) => post(C + '/agents/' + enc(id) + '/archive', {})
export const cloudStreamUrl = (id, runId) => C + '/agents/' + enc(id) + '/runs/' + enc(runId) + '/stream'

// ---------- grok bot chats (hub bridge to the desktop backend) ----------
const GB = '/api/v1/grokbot'
export const grokDoc = () => get(GB, { quiet: true })
export const grokConnect = (creds) => post(GB + '/account', creds)
export const grokImport = () => post(GB + '/account/import', {})
export const grokDisconnect = () => del(GB + '/account')
export const grokRefresh = () => post(GB + '/refresh', {})
export const grokEntries = (agentId, { beforeSeq, limit = 60, sessionId = '' } = {}) => {
	const q = new URLSearchParams({ limit: String(limit) })
	if (beforeSeq != null) q.set('beforeSeq', String(beforeSeq))
	if (sessionId) q.set('sessionId', sessionId)
	return get(GB + '/agents/' + enc(agentId) + '/entries?' + q.toString(), { quiet: true })
}
export const grokSend = (agentId, body) => post(GB + '/agents/' + enc(agentId) + '/messages', body, { quiet: true })
export const grokInterrupt = (agentId) => post(GB + '/agents/' + enc(agentId) + '/interrupt', {}, { quiet: true })
export const grokMarkRead = (agentId, markUnread = false) => post(GB + '/agents/' + enc(agentId) + '/read', markUnread ? { markUnread: true } : {}, { quiet: true })
export const grokReact = (agentId, entryId, emoji) => post(GB + '/agents/' + enc(agentId) + '/react', { entryId, emoji }, { quiet: true })
export const grokWidget = (agentId, entryId, value) => post(GB + '/agents/' + enc(agentId) + '/widgets/' + enc(entryId), { value }, { quiet: true })
export const grokWidgetDismiss = (agentId, entryId) => post(GB + '/agents/' + enc(agentId) + '/widgets/' + enc(entryId) + '/dismiss', {}, { quiet: true })
export const grokApproval = (agentId, requestId, resolution) => post(GB + '/agents/' + enc(agentId) + '/approvals/' + enc(requestId), { resolution }, { quiet: true })
export const grokSecret = (agentId, entryId, value) => post(GB + '/agents/' + enc(agentId) + '/secrets/' + enc(entryId), { value }, { quiet: true })
export const grokVote = (agentId, entryId, up) => post(GB + '/agents/' + enc(agentId) + '/feedback', { entryId, up }, { quiet: true })
export const grokInfo = (agentId, what) => get(GB + '/agents/' + enc(agentId) + '/' + what, { quiet: true })
export const grokUpload = (agentId, fileName, data) => post(GB + '/upload', { agentId, fileName, data }, { quiet: true })
export const grokSetPins = (agentIds) => post(GB + '/pins', { agentIds })
export const grokMcpAppDoc = (agentId, entryId, sessionId = '') => post(GB + '/agents/' + enc(agentId) + '/mcp-app/document', { entryId, sessionId }, { quiet: true })
export const grokMcpAppTool = (agentId, body) => post(GB + '/agents/' + enc(agentId) + '/mcp-app/tool', body, { quiet: true })
export const grokConnectors = () => get(GB + '/connectors', { quiet: true })
export const grokConnectorStatus = (body) => post(GB + '/connectors/status', body, { quiet: true })
export const grokMcpSettings = () => get(GB + '/mcp/settings', { quiet: true })
export const grokAgentPlugins = (agentId) => get(GB + '/agents/' + enc(agentId) + '/plugins', { quiet: true })
export const grokAgentMcpAttach = (agentId, body) => post(GB + '/agents/' + enc(agentId) + '/mcp/attach', body)
export const grokAgentMcpDetach = (agentId, body) => post(GB + '/agents/' + enc(agentId) + '/mcp/detach', body)
export const grokSearch = (q, agentId = '', signal) => {
	const p = new URLSearchParams({ q: String(q || ''), limit: '40' })
	if (agentId) p.set('agentId', agentId)
	return get(GB + '/search?' + p.toString(), { quiet: true, signal })
}
