// Multi-harness & Orchestrator V2 client layer (Antigravity, Codex, Claude Code, Cursor, ACP).
import { get, post, del, rpc } from './api.js'
import { enc, skey } from './util.js'

const M = (m) => '/api/v1/machines/' + enc(m)

export const refreshHarness = (m) => post(M(m) + '/harness/refresh', {})
export const runHarness = (m, body) => post(M(m) + '/harness/run', body)
export const cancelHarness = (m, runId) => post(M(m) + '/harness/cancel', { runId })
export const answerHarness = (m, body) => post(M(m) + '/harness/answer', body)
export const installHarness = (m, driver = 'antigravity', extra = {}) => post(M(m) + '/harness/install', { driver, ...extra })
export const saveProviderInstance = (m, body) => post(M(m) + '/harness/instances', body)
export const deleteProviderInstance = (m, id) => del(M(m) + '/harness/instances/' + enc(id))
export const authProvider = (m, body) => post(M(m) + '/harness/auth', body)
export const loadHarnessTranscript = (m, instanceId, threadId) => rpc(m, 'harness/transcript', { instanceId, threadId }, { quiet: true })
export const loadHarnessModels = (m, instanceId) => rpc(m, 'harness/models', { instanceId }, { quiet: true })
export const handoffSession = (body) => post('/api/v1/harness/handoff', body)
export const setAutoResume = (body) => post('/api/v1/harness/auto-resume', body)
export const createDelegation = (body) => post('/api/v1/delegations', body)
export const cancelDelegation = (id) => post('/api/v1/delegations/' + enc(id) + '/cancel', {})
export const saveSchedule = (body) => post('/api/v1/schedules', body)
export const deleteSchedule = (id) => del('/api/v1/schedules/' + enc(id))
export const runScheduleNow = (id) => post('/api/v1/schedules/' + enc(id) + '/run', {})
export const pollEvents = (since = 0, limit = 50) => get('/api/v1/events?since=' + since + '&limit=' + limit)

export const DRIVER_META = {
	dsh: { label: 'DSH', icon: 'providerDsh', color: '#4f8ff7' },
	antigravity: { label: 'Antigravity', icon: 'providerAntigravity', color: '#8b5cf6' },
	codex: { label: 'Codex', icon: 'providerCodex', color: '#10b981' },
	claude: { label: 'Claude', icon: 'providerClaude', color: '#f59e0b' },
	cursor: { label: 'Cursor', icon: 'providerCursor', color: '#06b6d4' },
	acp: { label: 'ACP', icon: 'providerAcp', color: '#ec4899' },
}
export const driverLabel = (d) => (DRIVER_META[d] && DRIVER_META[d].label) || d || 'Harness'
export const driverIcon = (d) => (DRIVER_META[d] && DRIVER_META[d].icon) || 'providerAcp'
export const driverColor = (d) => (DRIVER_META[d] && DRIVER_META[d].color) || 'var(--accent)'

/** All configured provider instances on one machine. */
export function instancesOn(harnessState, machineId) {
	const doc = harnessState && harnessState.instances && harnessState.instances[machineId]
	return (doc && Array.isArray(doc.items) ? doc.items : [])
}

/** Merge native threads, live runs, and hub metadata (limited/handoff) for one machine. */
export function mergedHarnessThreads(harnessState, machineId) {
	const map = new Map()
	const doc = harnessState && harnessState.threads && harnessState.threads[machineId]
	for (const t of (doc && doc.items) || []) {
		if (!t || !t.threadId) continue
		const k = (t.instanceId || '') + '|' + t.threadId
		map.set(k, { ...t, machineId, status: t.running ? 'running' : 'idle' })
	}
	for (const m of (harnessState && harnessState.meta) || []) {
		if (!m || m.machineId !== machineId) continue
		const k = (m.instanceId || '') + '|' + m.threadId
		const prev = map.get(k) || {}
		map.set(k, { ...prev, ...m, title: prev.title || m.title || (driverLabel(m.driver) + ' thread') })
	}
	for (const r of Object.values((harnessState && harnessState.runs) || {})) {
		if (!r || r.machineId !== machineId) continue
		const tid = r.threadId || r.runId
		const k = (r.instanceId || '') + '|' + tid
		const prev = map.get(k) || {}
		map.set(k, {
			...prev,
			machineId,
			instanceId: r.instanceId,
			driver: r.driver,
			threadId: tid,
			runId: r.runId,
			cwd: prev.cwd || r.cwd,
			title: prev.title || (r.prompt || '').slice(0, 90) || driverLabel(r.driver),
			model: r.model || prev.model,
			status: r.status,
			running: r.status === 'running',
			limitedUntil: r.limitedUntil ?? prev.limitedUntil ?? null,
			limitedReason: r.limitedReason ?? prev.limitedReason ?? null,
			updatedAt: Math.max(prev.updatedAt || 0, r.endedAt || r.startedAt || 0),
		})
	}
	return [...map.values()].sort((a, b) => (b.running ? 1 : 0) - (a.running ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0))
}

/** Convert native transcript messages + live harness frames into TranscriptView <Items>. */
export function harnessToItems(historyMessages = [], liveRuns = [], framesByRun = {}) {
	const items = []
	let seq = 0
	const tools = new Map()
	for (const m of historyMessages || []) {
		if (!m) continue
		const blocks = Array.isArray(m.content) ? m.content : (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : [])
		if (m.role === 'user') {
			const txt = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
			if (txt) items.push({ kind: 'user', key: 'h' + (++seq), text: txt })
		} else {
			for (const b of blocks) {
				if (b.type === 'reasoning' && b.text) items.push({ kind: 'reasoning', key: 'h' + (++seq), text: b.text })
				else if (b.type === 'text' && b.text) items.push({ kind: 'assistant', key: 'h' + (++seq), text: b.text })
				else if (b.type === 'tool-call') { const tc = { kind: 'tool', key: 'h' + (++seq), id: b.id, name: b.name || 'tool', args: b.args, result: null }; if (b.id) tools.set(b.id, tc); items.push(tc) }
				else if (b.type === 'tool-result') { const tc = b.id && tools.get(b.id); if (tc) tc.result = { text: b.text, isError: !!b.isError }; else items.push({ kind: 'tool', key: 'h' + (++seq), name: b.name || 'tool', orphan: true, result: { text: b.text, isError: !!b.isError } }) }
			}
		}
	}
	for (const run of liveRuns || []) {
		const frs = framesByRun[run.runId] || []
		if (run.prompt && !historyMessages.length) items.push({ kind: 'user', key: 'rp' + run.runId, text: run.prompt })
		let deltaText = ''
		let thoughtText = ''
		const flushDelta = () => { if (thoughtText) { items.push({ kind: 'reasoning', key: 'r' + (++seq), text: thoughtText }); thoughtText = '' }; if (deltaText) { items.push({ kind: 'assistant', key: 'a' + (++seq), text: deltaText }); deltaText = '' } }
		for (const f of frs) {
			if (!f || typeof f !== 'object') continue
			if (f.type === 'delta' && f.text) deltaText += f.text
			else if (f.type === 'reasoning' && f.text) thoughtText += f.text
			else if (f.type === 'assistant' && f.text) { flushDelta(); items.push({ kind: 'assistant', key: 'a' + (++seq), text: f.text }) }
			else if (f.type === 'tool-call') { flushDelta(); const tc = { kind: 'tool', key: 't' + (++seq), id: f.id, name: f.name || 'tool', args: f.args, result: null }; if (f.id) tools.set(f.id, tc); items.push(tc) }
			else if (f.type === 'tool-result') { const tc = f.id && tools.get(f.id); if (tc) tc.result = { text: f.text, isError: !!f.isError }; else items.push({ kind: 'tool', key: 't' + (++seq), name: f.name || 'tool', orphan: true, result: { text: f.text, isError: !!f.isError } }) }
			else if (f.type === 'limit') { flushDelta(); items.push({ kind: 'notice', key: 'l' + (++seq), level: 'warn', text: 'Usage limit reached: ' + (f.reason || 'rate limited') }) }
			else if (f.type === 'error' && f.message) { flushDelta(); items.push({ kind: 'notice', key: 'e' + (++seq), level: 'error', text: f.message }) }
			else if (f.type === 'exit' && f.code && f.code !== 0) { flushDelta(); items.push({ kind: 'notice', key: 'x' + (++seq), level: 'error', text: (f.stderr || ('Process exited with code ' + f.code)).trim() }) }
		}
		flushDelta()
	}
	return items
}

/** Delegations whose parent is (machineId, sessionId). */
export function delegationsOf(delegations, machineId, sessionId) {
	return (delegations || []).filter((d) => d && d.parentMachine === machineId && d.parentSession === sessionId)
}
