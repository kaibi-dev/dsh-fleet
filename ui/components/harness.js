// Unified thread view for external harnesses (Antigravity, Codex, Claude Code, Cursor, ACP)
// sharing the exact same TranscriptView, Workbench, Inbox approvals, and Composer as DSH,
// plus Limited-state failover, Portable Handoff, and DSH-primary Delegate dialogs.
import { html, useState, useEffect, useMemo, useRef, useLayoutEffect } from '../lib/html.js'
import { useStore, openModal, toast } from '../lib/store.js'
import { watchHarnessRun, unwatchHarnessRun } from '../lib/live.js'
import { href, navigate } from '../lib/router.js'
import { machineList, interactionList } from '../lib/model.js'
import * as H from '../lib/harness.js'
import { Items } from './transcript-view.js'
import { InteractionCard } from './interactions.js'
import { Composer } from './session.js'
import { Workbench, WorkbenchToggles, useWorkbenchEvents } from './workbench.js'
import { SessionRepoChip } from './repos.js'
import { Icon, ProviderIcon, Button, AsyncButton, Spinner, MachineDot, Empty, Tag, Field, ErrorBox, useNow } from './ui.js'
import { cx, shortPath, timeAgo, truncate } from '../lib/util.js'

const HPREFS_KEY = 'dsh_fleet_harness_prefs_v1'
export function loadHarnessPrefs() {
	try { return JSON.parse(localStorage.getItem(HPREFS_KEY) || '{}') || {} } catch { return {} }
}
export function saveHarnessPrefs(patchFn) {
	try {
		const cur = loadHarnessPrefs()
		const next = typeof patchFn === 'function' ? patchFn(cur) : { ...cur, ...patchFn }
		localStorage.setItem(HPREFS_KEY, JSON.stringify(next))
	} catch {}
}

export const PERM_META = {
	'workspace-write': { label: 'Workspace write', hint: 'Edit files inside the workspace' },
	'read-only': { label: 'Read only', hint: 'Inspect files without modifying anything' },
	'full-access': { label: 'Full access', hint: 'Unrestricted commands & file access (no sandbox)' },
	'auto': { label: 'Auto', hint: 'Automatic approvals for routine actions' },
	'accept-edits': { label: 'Accept edits', hint: 'Auto-approve file edits, ask for shell' },
	'plan': { label: 'Plan', hint: 'Read-only planning before making changes' },
	'default': { label: 'Default', hint: 'CLI default permission policy' },
	'ask': { label: 'Ask', hint: 'Ask before running tools' },
}
export const permLabel = (p) => (PERM_META[p] && PERM_META[p].label) || p || 'Default'
export const permHint = (p) => (PERM_META[p] && PERM_META[p].hint) || ''

export function defaultPermFor(inst) {
	const opts = (inst && inst.capabilities && inst.capabilities.permissions) || ['auto', 'full-access']
	if (inst && inst.permissionMode && opts.includes(inst.permissionMode)) return inst.permissionMode
	if (inst && inst.driver === 'codex' && opts.includes('workspace-write')) return 'workspace-write'
	return opts[0] || 'auto'
}

export function modelFamilyOf(m) {
	const id = String((m && m.id) || '').toLowerCase()
	if (id === 'auto') return 'Auto'
	if (id.startsWith('gpt-6.3')) return 'GPT-6.3'
	if (id.startsWith('gpt-6.2')) return 'GPT-6.2'
	if (id.startsWith('gpt-6.1')) return 'GPT-6.1'
	if (id.startsWith('gpt-6')) return 'GPT-6'
	if (id.startsWith('gpt-5')) return 'GPT-5'
	if (id.startsWith('gemini-4-neon')) return 'Gemini 4 Neon'
	if (id.startsWith('gemini-4-carbon')) return 'Gemini 4 Carbon'
	if (id.startsWith('gemini-4-hydrogen')) return 'Gemini 4 Hydrogen'
	if (id.startsWith('gemini-pro-orchestrator')) return 'Gemini Orchestrator'
	if (id.startsWith('gemini-')) return 'Gemini'
	if (id.startsWith('claude-opus')) return 'Claude Opus'
	if (id.startsWith('claude-sonnet')) return 'Claude Sonnet'
	if (id.startsWith('claude-haiku')) return 'Claude Haiku'
	if (id.startsWith('claude-fable')) return 'Claude Fable'
	if (id.startsWith('claude-')) return 'Claude'
	if (id.includes('grok')) return 'Grok'
	if (id.startsWith('muse-')) return 'Muse'
	if (id.startsWith('composer')) return 'Composer'
	if (id.startsWith('deepseek')) return 'DeepSeek'
	if (id.startsWith('kimi')) return 'Kimi'
	if (id.startsWith('glm')) return 'GLM'
	return 'Models'
}

export function groupHarnessModels(models = []) {
	if (models.length <= 8) return models.length ? [{ name: 'Models', models }] : []
	const map = new Map()
	for (const m of models) {
		const fam = modelFamilyOf(m)
		if (!map.has(fam)) map.set(fam, [])
		map.get(fam).push(m)
	}
	return [...map.entries()].map(([name, list]) => ({ name, models: list }))
}

/** Searchable, grouped model & reasoning-effort picker for external harnesses (Codex, Antigravity, Claude, Cursor). */
export function HarnessModelPicker({ machineId, inst, model: initModel = '', effort: initEffort = '', onPick, onClose, allowDefault = true, title }) {
	const [models, setModels] = useState(() => (inst && Array.isArray(inst.models)) ? inst.models : [])
	const [loading, setLoading] = useState(false)
	const [err, setErr] = useState(null)
	const [q, setQ] = useState('')
	const [pick, setPick] = useState(initModel || '')
	const [effort, setEffort] = useState(initEffort || '')

	const refresh = async () => {
		if (!machineId || !inst || !inst.id) return
		setLoading(true); setErr(null)
		try {
			const r = await H.loadHarnessModels(machineId, inst.id)
			const items = (r && Array.isArray(r.items)) ? r.items : []
			setModels(items)
			H.refreshHarness(machineId).catch(() => {})
		} catch (e) { setErr(e) } finally { setLoading(false) }
	}
	useEffect(() => {
		if (inst && Array.isArray(inst.models) && inst.models.length) setModels(inst.models)
		else if (machineId && inst && inst.id) refresh()
	}, [machineId, inst && inst.id])

	const term = q.trim().toLowerCase()
	const filtered = useMemo(() => models.filter((m) => !term || (m.name || '').toLowerCase().includes(term) || (m.id || '').toLowerCase().includes(term) || (m.description || '').toLowerCase().includes(term)), [models, term])
	const groups = useMemo(() => groupHarnessModels(filtered), [filtered])
	const defaultModel = models.find((m) => m.isDefault) || models[0] || null
	const activeObj = models.find((m) => m.id === pick) || (!pick ? defaultModel : null)
	const efforts = (activeObj && Array.isArray(activeObj.efforts)) ? activeObj.efforts : []

	useEffect(() => {
		if (!efforts.length) { setEffort(''); return }
		if (effort && efforts.includes(effort)) return
		setEffort((activeObj && activeObj.defaultEffort) || (efforts.includes('high') ? 'high' : efforts[0]) || '')
	}, [pick, models.length])

	const apply = (nextModel = pick, nextEffort = effort) => {
		const targetObj = models.find((m) => m.id === nextModel) || (!nextModel ? defaultModel : null)
		const targetEffs = (targetObj && Array.isArray(targetObj.efforts)) ? targetObj.efforts : []
		const eff = targetEffs.length ? (targetEffs.includes(nextEffort) ? nextEffort : (targetObj.defaultEffort || targetEffs[0] || '')) : ''
		onPick({ model: nextModel, effort: eff })
		onClose()
	}

	const LIMIT = 200
	let budget = LIMIT
	return html`<div class="modal-body model-picker">
		<div class="modal-h">
			<h2 class="row" style="gap:8px"><${ProviderIcon} driver=${inst && inst.driver} size=${16} />${title || ((inst && inst.label) || 'Harness') + ' model'}</h2>
			<span class="grow"></span>
			<${Button} kind="ghost" size="sm" icon="refresh" loading=${loading} title="Fetch latest models from CLI" onClick=${refresh}>Refresh</${Button}>
			<${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" />
		</div>
		<div class="mp-search"><${Icon} name="search" size=${14} /><input class="input" autoFocus placeholder="Filter models…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} /></div>
		<div class="mp-list">
			${loading && !models.length && html`<div class="pad muted"><${Spinner} size=${12} /> Loading models…</div>`}
			${err && html`<${ErrorBox} error=${err} onRetry=${refresh} />`}
			${allowDefault && !term && html`<button class=${cx('mp-item', !pick && 'sel')} onClick=${() => setPick('')} onDblClick=${() => apply('', effort)}>
				<span class="mp-name">Default${defaultModel ? html`<span class="tag subtle" style="margin-left:6px">${defaultModel.name || defaultModel.id}</span>` : ''}</span>
				<span class="mp-id">${defaultModel ? defaultModel.id : 'Use CLI default'}</span>
			</button>`}
			${!loading && !filtered.length && html`<div class="muted pad">${term ? 'No models match “' + q + '”.' : 'No models reported yet — click Refresh above.'}</div>`}
			${groups.map((g) => {
				if (budget <= 0) return null
				const ms = g.models.slice(0, budget)
				budget -= ms.length
				return html`<div class="mp-group" key=${g.name}>
					${groups.length > 1 && html`<div class="mp-group-h">${g.name}<span>${g.models.length}</span></div>`}
					${ms.map((m) => {
						const on = pick === m.id
						return html`<button key=${m.id} class=${cx('mp-item', on && 'sel')} onClick=${() => setPick(m.id)} onDblClick=${() => apply(m.id, effort)}>
							<span class="mp-name">${m.name || m.id}${m.isDefault && html`<span class="tag" style="margin-left:6px">default</span>`}${m.efforts && m.efforts.length > 0 && html`<span class="tag subtle" style="margin-left:6px">reasoning</span>`}</span>
							<span class="mp-id">${m.id}${m.description ? ' · ' + m.description : ''}</span>
						</button>`
					})}
				</div>`
			})}
			${filtered.length > LIMIT && html`<div class="muted pad sm">Showing ${LIMIT} of ${filtered.length}. Refine the filter to see more.</div>`}
		</div>
		<div class="modal-f">
			${efforts.length > 0 && html`<label class="effort">Effort
				<select class="input sm" value=${effort} onChange=${(e) => setEffort(e.currentTarget.value)}>
					${efforts.map((e) => html`<option key=${e} value=${e}>${e}</option>`)}
				</select></label>`}
			<span class="grow"></span>
			<${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}>
			<${Button} kind="primary" onClick=${() => apply(pick, effort)}>Apply</${Button}>
		</div>
	</div>`
}

export function HarnessThreadView({ machineId, instanceId, threadId }) {
	const machine = useStore((s) => s.machines[machineId])
	const harness = useStore((s) => s.harness)
	const online = !!(machine && machine.online)
	const readOnly = !!(machine && machine.readOnly)
	const instances = useMemo(() => H.instancesOn(harness, machineId), [harness, machineId])
	const inst = instances.find((x) => x.id === instanceId) || { id: instanceId, driver: 'antigravity', label: instanceId }
	const threads = useMemo(() => H.mergedHarnessThreads(harness, machineId), [harness, machineId])
	const thread = threads.find((t) => t.instanceId === instanceId && (t.threadId === threadId || t.runId === threadId)) || { machineId, instanceId, driver: inst.driver, threadId, title: H.driverLabel(inst.driver) + ' thread' }
	const matchingRuns = useMemo(() => Object.values(harness.runs || {}).filter((r) => r.machineId === machineId && r.instanceId === instanceId && (r.threadId === threadId || r.runId === threadId)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)), [harness.runs, machineId, instanceId, threadId])
	const activeRun = matchingRuns.find((r) => r.status === 'running') || matchingRuns[matchingRuns.length - 1] || null
	const pending = useStore((s) => interactionList(s.interactions, (i) => i.machineId === machineId && (i.sessionId === threadId || (activeRun && i.sessionId === activeRun.runId))))
	const [histMsgs, setHistMsgs] = useState([])
	const [histFetchedAt, setHistFetchedAt] = useState(0)
	const [histErr, setHistErr] = useState(null)
	const [histSeq, setHistSeq] = useState(0)
	const [loadingHist, setLoadingHist] = useState(false)
	const savedPref = (loadHarnessPrefs().byInstance || {})[machineId + '|' + instanceId] || {}
	const [model, setModel] = useState(thread.model || inst.defaultModel || savedPref.model || '')
	const [effort, setEffort] = useState(savedPref.effort || '')
	const [perm, setPerm] = useState(() => savedPref.perm && ((inst.capabilities && inst.capabilities.permissions) || []).includes(savedPref.perm) ? savedPref.perm : defaultPermFor(inst))
	const wbOpen = useStore((s) => s.ui.wbOpen)
	useWorkbenchEvents(machineId, threadId)
	useNow(15000)

	const instModels = (inst && Array.isArray(inst.models)) ? inst.models : []
	const activeModelObj = instModels.find((m) => m.id === model) || (!model ? (instModels.find((m) => m.isDefault) || instModels[0] || null) : null)
	const activeEfforts = (activeModelObj && Array.isArray(activeModelObj.efforts)) ? activeModelObj.efforts : []
	useEffect(() => {
		if (!activeEfforts.length) { if (effort) setEffort(''); return }
		if (!effort || !activeEfforts.includes(effort)) setEffort((activeModelObj && activeModelObj.defaultEffort) || activeEfforts[0] || '')
	}, [model, instModels.length])

	const runIdsToWatch = useMemo(() => {
		const ids = new Set(matchingRuns.map((r) => r.runId))
		if (threadId && threadId.startsWith('hr_')) ids.add(threadId)
		return [...ids]
	}, [matchingRuns, threadId])
	useEffect(() => {
		for (const id of runIdsToWatch) watchHarnessRun(id)
		return () => { for (const id of runIdsToWatch) unwatchHarnessRun(id) }
	}, [runIdsToWatch.join(',')])

	const realTid = (!threadId.startsWith('hr_') ? threadId : (activeRun && activeRun.threadId) || null)
	useEffect(() => {
		if (threadId.startsWith('hr_') && activeRun && activeRun.threadId) {
			const target = href.harnessThread(machineId, instanceId, activeRun.threadId)
			if (location.hash !== target) navigate(target)
		}
	}, [machineId, instanceId, threadId, activeRun && activeRun.threadId])

	useEffect(() => {
		setHistMsgs([])
		setHistFetchedAt(0)
		setHistErr(null)
	}, [machineId, instanceId, realTid || threadId])

	useEffect(() => {
		if (thread.model || inst.defaultModel) setModel(thread.model || inst.defaultModel || '')
		setPerm(defaultPermFor(inst))
	}, [machineId, instanceId, threadId, thread.model, inst.defaultModel, inst.permissionMode])

	const lastEnded = activeRun && activeRun.endedAt
	useEffect(() => {
		if (!online || !realTid) { setLoadingHist(false); return }
		let alive = true
		let retryTimer = null
		const load = (allowRetry) => {
			setLoadingHist(true)
			setHistErr(null)
			H.loadHarnessTranscript(machineId, instanceId, realTid).then((v) => {
				if (!alive) return
				const msgs = (v && Array.isArray(v.messages)) ? v.messages : []
				setHistMsgs(msgs)
				setHistFetchedAt(msgs.length > 0 ? Date.now() : 0)
				setLoadingHist(false)
				// A just-finished Antigravity run may still be flushing its SQLite WAL; retry once shortly.
				if (allowRetry && lastEnded && msgs.length === 0) {
					retryTimer = setTimeout(() => { if (alive) load(false) }, 750)
				}
			}, (e) => {
				if (!alive) return
				setHistErr(e)
				setLoadingHist(false)
			})
		}
		load(true)
		return () => { alive = false; clearTimeout(retryTimer) }
	}, [machineId, instanceId, realTid, online, lastEnded, histSeq])

	const liveRunsToShow = useMemo(() => {
		if (!histMsgs.length) return matchingRuns
		return matchingRuns.filter((r) => r.status === 'running' || (r.exitCode && r.exitCode !== 0) || r.status === 'failed' || (r.endedAt && r.endedAt > histFetchedAt))
	}, [histMsgs.length, histFetchedAt, matchingRuns])
	const items = useMemo(() => H.harnessToItems(histMsgs, liveRunsToShow, harness.frames || {}), [histMsgs, liveRunsToShow, harness.frames])
	const scroller = useRef(null)
	const scrollSig = items.length + ':' + (items.length ? (items[items.length - 1].text || '').length : 0) + ':' + liveRunsToShow.reduce((n, r) => n + ((harness.frames && harness.frames[r.runId]) || []).length, 0)
	useLayoutEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [scrollSig])

	const running = !!(activeRun && activeRun.status === 'running')
	const isLimited = thread.status === 'limited' || (activeRun && activeRun.status === 'limited')
	const limitedUntil = thread.limitedUntil || (activeRun && activeRun.limitedUntil) || null
	const altPlans = instances.filter((x) => x.driver === inst.driver && x.id !== inst.id && x.enabled !== false && x.installed)
	const cwd = thread.cwd || (activeRun && activeRun.cwd) || (machine && machine.info && machine.info.home) || ''

	const sendPrompt = async (text) => {
		const r = await H.runHarness(machineId, {
			instanceId, driver: inst.driver, threadId: threadId.startsWith('hr_') ? (activeRun && activeRun.threadId) || undefined : threadId,
			cwd, prompt: text, model: model || undefined, effort: effort || undefined, permissionMode: perm || undefined,
		})
		if (r && r.runId) watchHarnessRun(r.runId)
	}
	const stopRun = async () => {
		if (!activeRun) return
		await H.cancelHarness(machineId, activeRun.runId)
		toast('Stop requested')
	}
	const buildExcerpt = () => items.filter((i) => (i.kind === 'user' || i.kind === 'assistant') && i.text).slice(-8).map((i) => '**' + (i.kind === 'user' ? 'User' : 'Assistant') + ':**\n' + i.text.slice(0, 1400)).join('\n\n')
	const switchPlan = async (targetInst) => {
		// Codex sharing CODEX_HOME with shadowHome can continue the exact same threadId losslessly!
		if (inst.driver === 'codex' && targetInst.shadowHome && (inst.dataDir || '') === (targetInst.dataDir || '')) {
			const r = await H.runHarness(machineId, { instanceId: targetInst.id, driver: 'codex', threadId, cwd, prompt: 'Continuing on alternate Codex plan — please proceed.', model: model || undefined, permissionMode: perm })
			if (r && r.runId) { watchHarnessRun(r.runId); navigate(href.harnessThread(machineId, targetInst.id, threadId)); toast('Switched seamlessly to ' + targetInst.label, 'ok') }
			return
		}
		const res = await H.handoffSession({ targetMachine: machineId, targetDriver: targetInst.driver, targetInstance: targetInst.id, cwd, sourceLabel: inst.label + ' · ' + thread.title, context: buildExcerpt(), note: 'Continue this task on the new plan.' })
		if (res && res.sessionId) { navigate(href.harnessThread(machineId, res.instanceId || targetInst.id, res.sessionId)); toast('Handed off to ' + targetInst.label, 'ok') }
	}
	const handoffToDsh = async () => {
		const res = await H.handoffSession({ targetMachine: machineId, targetDriver: 'dsh', cwd, sourceLabel: inst.label + ' · ' + thread.title, context: buildExcerpt(), note: 'Continue this task in DSH from the handoff context above.' })
		if (res && res.sessionId) { navigate(href.session(machineId, res.sessionId)); toast('Handed off to DSH', 'ok') }
	}
	const toggleAutoResume = async () => {
		await H.setAutoResume({ machineId, instanceId, threadId, enabled: !thread.autoResume })
		toast(thread.autoResume ? 'Auto-resume disabled' : 'Will auto-resume when quota resets', 'ok')
	}

	const pseudoSession = { machineId, sessionId: threadId, cwd, title: thread.title, running, finishedAt: activeRun && activeRun.endedAt }

	return html`<div class=${cx('session-split', wbOpen && 'wb-on')}>
		<div class="session">
			<div class="s-head">
				<div class="s-head-main">
					<div class="s-title-row">
						<${ProviderIcon} driver=${inst.driver} size=${16} />
						${running && html`<${Spinner} size=${14} />`}
						<h1 class="s-title">${thread.title || H.driverLabel(inst.driver)}</h1>
					</div>
					<div class="s-meta">
						<a class="chip" href=${href.machine(machineId)}><${MachineDot} machine=${machine || { id: machineId }} />${(machine && machine.label) || machineId}</a>
						<span class="chip">${inst.label}</span>
						${cwd && html`<${SessionRepoChip} machineId=${machineId} cwd=${cwd} machine=${machine} />`}
						${cwd && html`<span class="chip mono" title=${cwd}><${Icon} name="folder" size=${12} />${shortPath(cwd, machine && machine.info && machine.info.home)}</span>`}
						<button class="chip model-chip clickable" disabled=${!online || readOnly} title=${(activeModelObj && activeModelObj.id) || model || 'Choose model'} onClick=${() => openModal('harness-model-picker', {
							machineId, inst, model, effort,
							onPick: ({ model: nextM, effort: nextE }) => {
								setModel(nextM); setEffort(nextE)
								saveHarnessPrefs((cur) => ({ ...cur, byInstance: { ...(cur.byInstance || {}), [machineId + '|' + instanceId]: { ...(cur.byInstance && cur.byInstance[machineId + '|' + instanceId]), model: nextM, effort: nextE, perm } } }))
							},
						})}><${Icon} name="sparkle" size=${12} />${(activeModelObj && activeModelObj.name) || model || 'Default model'}${effort ? html`<span class="muted"> · ${effort}</span>` : ''}<${Icon} name="chevD" size=${11} /></button>
						${activeEfforts.length > 0 && html`<select class="chip-select" value=${effort} onChange=${(e) => {
							const v = e.currentTarget.value; setEffort(v)
							saveHarnessPrefs((cur) => ({ ...cur, byInstance: { ...(cur.byInstance || {}), [machineId + '|' + instanceId]: { ...(cur.byInstance && cur.byInstance[machineId + '|' + instanceId]), model, effort: v, perm } } }))
						}} aria-label="Reasoning effort" title="Reasoning effort">${activeEfforts.map((e) => html`<option key=${e} value=${e}>${e}</option>`)}</select>`}
						<select class="chip-select" value=${perm} onChange=${(e) => {
							const v = e.currentTarget.value; setPerm(v)
							saveHarnessPrefs((cur) => ({ ...cur, byInstance: { ...(cur.byInstance || {}), [machineId + '|' + instanceId]: { ...(cur.byInstance && cur.byInstance[machineId + '|' + instanceId]), model, effort, perm: v } } }))
						}} aria-label="Permission mode" title=${permHint(perm)}>${((inst.capabilities && inst.capabilities.permissions) || ['auto', 'full-access']).map((p) => html`<option key=${p} value=${p}>${permLabel(p)}</option>`)}</select>
					</div>
				</div>
				<div class="s-actions">
					<${WorkbenchToggles} compact=${wbOpen} machineId=${machineId} sessionId=${threadId} />
					${running && html`<${AsyncButton} kind="danger" size="sm" icon="stop" onClick=${stopRun}>Stop</${AsyncButton}>`}
					<${Button} size="sm" kind="ghost" icon="swap" title="Hand off this thread to DSH or another harness/plan" onClick=${() => openModal('handoff', { machineId, cwd, sourceLabel: inst.label + ' · ' + thread.title, context: buildExcerpt() })}>Hand off</${Button}>
				</div>
			</div>

			${isLimited && html`<div class="limit-banner">
				<${Icon} name="alert" size=${15} />
				<div class="grow">
					<strong>Plan limit reached (${inst.label})</strong>
					<div class="sm">${thread.limitedReason || 'Quota exhausted'}${limitedUntil ? ' · resets ' + timeAgo(limitedUntil) : ''}</div>
				</div>
				<div class="row wrap">
					${altPlans.slice(0, 2).map((ap) => html`<${AsyncButton} key=${ap.id} size="sm" kind="primary" onClick=${() => switchPlan(ap)}>Switch to ${ap.label}</${AsyncButton}>`)}
					<${AsyncButton} size="sm" kind="default" onClick=${handoffToDsh}>Hand off to DSH</${AsyncButton}>
					${limitedUntil && html`<${AsyncButton} size="sm" kind=${thread.autoResume ? 'primary' : 'ghost'} icon="clock" onClick=${toggleAutoResume}>${thread.autoResume ? 'Auto-resume ON' : 'Resume at reset'}</${AsyncButton}>`}
				</div>
			</div>`}

			<div class="transcript-wrap">
				<div class="transcript" ref=${scroller}><div class="transcript-inner">
					${histErr && !items.length ? html`<${ErrorBox} error=${histErr} onRetry=${() => setHistSeq((n) => n + 1)} />`
						: loadingHist && !items.length ? html`<div class="muted pad"><${Spinner} size=${12} /> Loading history…</div>`
						: !items.length ? html`<${Empty} icon="sparkle" title=${inst.label + ' ready'}>Send a prompt below. Full Workbench (Files, Changes, Terminal, Preview, Side chat) works alongside this thread.</${Empty}>`
						: html`<${Items} items=${items} running=${running} />`}
					${histErr && items.length > 0 && html`<${ErrorBox} error=${histErr} onRetry=${() => setHistSeq((n) => n + 1)} />`}
					${running && html`<div class="working"><${Spinner} size=${12} /><span class="shimmer">${H.driverLabel(inst.driver)} working…</span></div>`}
					${pending.length > 0 && html`<div class="inline-interactions">${pending.map((i) => html`<${InteractionCard} key=${i.eventId} i=${i} compact />`)}</div>`}
				</div></div>
			</div>

			<${Composer} machineId=${machineId} sessionId=${threadId} running=${running} disabled=${!online || readOnly} steerable=${false} images=${false} onSend=${sendPrompt} placeholder=${'Message ' + inst.label + '…'} />
		</div>
		${wbOpen && html`<${Workbench} machine=${machine} session=${pseudoSession} machineId=${machineId} sessionId=${threadId} />`}
	</div>`
}

/** Portable Handoff Modal: hand off context between DSH <-> Antigravity <-> Codex <-> Claude <-> Cursor. */
export function HandoffDialog({ machineId: initMid, cwd, sourceLabel, context, onClose }) {
	const machines = useStore((s) => s.machines)
	const harness = useStore((s) => s.harness)
	const usable = machineList(machines).filter((m) => m.online && !m.readOnly)
	const [mid, setMid] = useState(initMid || (usable[0] && usable[0].id) || '')
	const [target, setTarget] = useState('dsh') // 'dsh' or instanceId or '<driver>:any'
	const [note, setNote] = useState('Continue this task from the handoff context above.')
	const [busy, setBusy] = useState(false)
	const insts = H.instancesOn(harness, mid).filter((x) => x.enabled !== false && x.installed)
	const submit = async () => {
		if (!mid || !cwd || busy) return
		setBusy(true)
		try {
			const picked = insts.find((x) => x.id === target)
			const targetDriver = target === 'dsh' ? 'dsh' : target.endsWith(':any') ? target.slice(0, -4) : (picked ? picked.driver : 'antigravity')
			const r = await H.handoffSession({ targetMachine: mid, targetDriver, targetInstance: target === 'dsh' ? undefined : target, cwd, sourceLabel, context, note })
			onClose()
			if (r && r.sessionId) {
				if (r.driver === 'dsh') navigate(href.session(mid, r.sessionId))
				else navigate(href.harnessThread(mid, r.instanceId || target, r.sessionId))
				toast('Handed off to ' + H.driverLabel(r.driver), 'ok')
			}
		} catch {} finally { setBusy(false) }
	}
	return html`<div class="modal-body">
		<div class="modal-h"><h2>Portable handoff</h2><${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} /></div>
		<div class="modal-scroll">
			<div class="muted sm" style="margin-bottom:10px">Transfers a budgeted summary of this thread to another harness or plan in the same workspace (<code>${cwd}</code>).</div>
			<${Field} label="Target machine"><div class="seg wrap">${usable.map((m) => html`<button key=${m.id} class=${cx('seg-btn', m.id === mid && 'on')} onClick=${() => { setMid(m.id); setTarget('dsh') }}><${MachineDot} machine=${m} />${m.label}</button>`)}</div></${Field}>
			<${Field} label="Target harness / plan">
				<div class="seg wrap">
					<button class=${cx('seg-btn', target === 'dsh' && 'on')} onClick=${() => setTarget('dsh')}><${ProviderIcon} driver="dsh" size=${13} />DSH (primary)</button>
					${insts.map((i) => html`<button key=${i.id} class=${cx('seg-btn', target === i.id && 'on')} onClick=${() => setTarget(i.id)}><${ProviderIcon} driver=${i.driver} size=${13} />${i.label}</button>`)}
				</div>
			</${Field}>
			<${Field} label="Handoff instruction"><textarea class="input" rows="3" value=${note} onInput=${(e) => setNote(e.currentTarget.value)}></textarea></${Field}>
		</div>
		<div class="modal-f"><span class="grow"></span><${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}><${Button} kind="primary" icon="swap" loading=${busy} onClick=${submit}>Hand off</${Button}></div>
	</div>`
}

/** Delegate Task Modal (DSH parent -> DSH on any machine, Antigravity, Codex, Claude, Cursor). */
export function DelegateDialog({ parentMachine, parentSession, cwd: initCwd, onClose }) {
	const machines = useStore((s) => s.machines)
	const harness = useStore((s) => s.harness)
	const usable = machineList(machines).filter((m) => m.online && !m.readOnly)
	const [mid, setMid] = useState(parentMachine || (usable[0] && usable[0].id) || '')
	const [target, setTarget] = useState('antigravity:any')
	const [cwd, setCwd] = useState(initCwd || '')
	const [wtBranch, setWtBranch] = useState('')
	const [prompt, setPrompt] = useState('')
	const [wake, setWake] = useState(true)
	const [busy, setBusy] = useState(false)
	const insts = H.instancesOn(harness, mid).filter((x) => x.enabled !== false && x.installed)
	const drivers = [...new Set(insts.map((x) => x.driver))]
	const submit = async () => {
		if (!mid || !cwd.trim() || !prompt.trim() || busy) return
		setBusy(true)
		try {
			const picked = insts.find((x) => x.id === target)
			const driver = target === 'dsh' ? 'dsh' : target.endsWith(':any') ? target.slice(0, -4) : (picked ? picked.driver : 'dsh')
			await H.createDelegation({ parentMachine, parentSession, targetMachine: mid, driver, instanceId: target === 'dsh' ? undefined : target, cwd: cwd.trim(), prompt: prompt.trim(), worktreeBranch: wtBranch.trim() || undefined, wakeParent: wake })
			toast('Delegated task started', 'ok')
			onClose()
		} catch {} finally { setBusy(false) }
	}
	return html`<div class="modal-body">
		<div class="modal-h"><h2>Delegate task</h2><${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} /></div>
		<div class="modal-scroll">
			<${Field} label="Machine"><div class="seg wrap">${usable.map((m) => html`<button key=${m.id} class=${cx('seg-btn', m.id === mid && 'on')} onClick=${() => setMid(m.id)}><${MachineDot} machine=${m} />${m.label}</button>`)}</div></${Field}>
			<${Field} label="Harness / Plan Pool">
				<div class="seg wrap">
					<button class=${cx('seg-btn', target === 'dsh' && 'on')} onClick=${() => setTarget('dsh')}><${ProviderIcon} driver="dsh" size=${13} />DSH</button>
					${drivers.map((d) => html`<button key=${d + ':any'} class=${cx('seg-btn', target === d + ':any' && 'on')} onClick=${() => setTarget(d + ':any')}><${ProviderIcon} driver=${d} size=${13} />${H.driverLabel(d)} (Auto pool)</button>`)}
					${insts.map((i) => html`<button key=${i.id} class=${cx('seg-btn', target === i.id && 'on')} onClick=${() => setTarget(i.id)}><${ProviderIcon} driver=${i.driver} size=${13} />${i.label}</button>`)}
				</div>
			</${Field}>
			<${Field} label="Working directory"><input class="input mono" value=${cwd} onInput=${(e) => setCwd(e.currentTarget.value)} /></${Field}>
			<${Field} label="Optional fresh worktree branch" hint="Leave empty to run in the working directory directly"><input class="input mono" value=${wtBranch} onInput=${(e) => setWtBranch(e.currentTarget.value)} placeholder="e.g. audit/pr-2557" /></${Field}>
			<${Field} label="Task prompt"><textarea class="input" rows="4" value=${prompt} onInput=${(e) => setPrompt(e.currentTarget.value)} placeholder="Give the child agent a complete, self-contained task…"></textarea></${Field}>
			<label class="chk"><input type="checkbox" checked=${wake} onChange=${(e) => setWake(e.currentTarget.checked)} /> Automatically wake this DSH session with the result when finished</label>
		</div>
		<div class="modal-f"><span class="grow"></span><${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}><${Button} kind="primary" icon="zap" loading=${busy} disabled=${!prompt.trim() || !cwd.trim()} onClick=${submit}>Delegate</${Button}></div>
	</div>`
}
