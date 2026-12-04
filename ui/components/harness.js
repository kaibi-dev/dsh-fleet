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
import { Icon, ProviderIcon, Button, AsyncButton, Spinner, MachineDot, Empty, Tag, Field, useNow } from './ui.js'
import { cx, shortPath, timeAgo, truncate } from '../lib/util.js'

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
	const [history, setHistory] = useState([])
	const [loadingHist, setLoadingHist] = useState(false)
	const [model, setModel] = useState(thread.model || inst.defaultModel || '')
	const [perm, setPerm] = useState(inst.permissionMode || 'auto')
	const wbOpen = useStore((s) => s.ui.wbOpen)
	useWorkbenchEvents(machineId, threadId)
	useNow(15000)

	useEffect(() => {
		for (const r of matchingRuns) watchHarnessRun(r.runId)
		return () => { for (const r of matchingRuns) unwatchHarnessRun(r.runId) }
	}, [matchingRuns.map((r) => r.runId).join(',')])

	const realTid = (!threadId.startsWith('hr_') ? threadId : (activeRun && activeRun.threadId) || null)
	useEffect(() => {
		if (threadId.startsWith('hr_') && activeRun && activeRun.threadId) {
			const target = href.harnessThread(machineId, instanceId, activeRun.threadId)
			if (location.hash !== target) history.replaceState ? window.history.replaceState(null, '', target) : navigate(target)
		}
	}, [machineId, instanceId, threadId, activeRun && activeRun.threadId])

	const lastEnded = activeRun && activeRun.endedAt
	useEffect(() => {
		if (!online || !realTid) return
		let alive = true
		setLoadingHist(true)
		H.loadHarnessTranscript(machineId, instanceId, realTid).then((v) => { if (alive) { setHistory((v && v.messages) || []); setLoadingHist(false) } }, () => { if (alive) setLoadingHist(false) })
		return () => { alive = false }
	}, [machineId, instanceId, realTid, online, lastEnded])

	const liveRunsToShow = useMemo(() => (history.length > 0 ? matchingRuns.filter((r) => r.status === 'running' || (r.exitCode && r.exitCode !== 0)) : matchingRuns), [history.length, matchingRuns])
	const items = useMemo(() => H.harnessToItems(history, liveRunsToShow, harness.frames || {}), [history, liveRunsToShow, harness.frames])
	const scroller = useRef(null)
	useLayoutEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [items.length])

	const running = !!(activeRun && activeRun.status === 'running')
	const isLimited = thread.status === 'limited' || (activeRun && activeRun.status === 'limited')
	const limitedUntil = thread.limitedUntil || (activeRun && activeRun.limitedUntil) || null
	const altPlans = instances.filter((x) => x.driver === inst.driver && x.id !== inst.id && x.enabled !== false && x.installed)
	const cwd = thread.cwd || (activeRun && activeRun.cwd) || (machine && machine.info && machine.info.home) || ''

	const sendPrompt = async (text) => {
		const r = await H.runHarness(machineId, {
			instanceId, driver: inst.driver, threadId: threadId.startsWith('hr_') ? (activeRun && activeRun.threadId) || undefined : threadId,
			cwd, prompt: text, model: model || undefined, permissionMode: perm || undefined,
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
						${inst.models && inst.models.length > 0 && html`<select class="chip-select" value=${model} onChange=${(e) => setModel(e.currentTarget.value)} aria-label="Model"><option value="">Default model</option>${inst.models.map((m) => html`<option key=${m.id} value=${m.id}>${m.name || m.id}</option>`)}</select>`}
						<select class="chip-select" value=${perm} onChange=${(e) => setPerm(e.currentTarget.value)} aria-label="Permission mode">${((inst.capabilities && inst.capabilities.permissions) || ['auto', 'full-access']).map((p) => html`<option key=${p} value=${p}>${p}</option>`)}</select>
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
					${loadingHist && !items.length ? html`<div class="muted pad"><${Spinner} size=${12} /> Loading history…</div>`
						: !items.length ? html`<${Empty} icon="sparkle" title=${inst.label + ' ready'}>Send a prompt below. Full Workbench (Files, Changes, Terminal, Preview, Side chat) works alongside this thread.</${Empty}>`
						: html`<${Items} items=${items} running=${running} />`}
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
