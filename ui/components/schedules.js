// Automations (#/automations): hub-hosted one-time and recurring schedules launching
// DSH or any external harness/plan (Antigravity, Codex, Claude, Cursor) with optional worktree.
import { html, useState } from '../lib/html.js'
import { useStore, confirmAsk, toast } from '../lib/store.js'
import { machineList } from '../lib/model.js'
import { href } from '../lib/router.js'
import * as H from '../lib/harness.js'
import { Icon, ProviderIcon, Button, AsyncButton, Field, Tag, MachineDot, Empty, Section, useNow } from './ui.js'
import { cx, timeAgo, shortPath, truncate } from '../lib/util.js'

export function SchedulesPage() {
	const schedules = useStore((s) => s.schedules || [])
	const machines = useStore((s) => s.machines)
	const harness = useStore((s) => s.harness)
	const list = machineList(machines).filter((m) => !m.readOnly)
	const [adding, setAdding] = useState(false)
	const [name, setName] = useState('')
	const [kind, setKind] = useState('interval')
	const [spec, setSpec] = useState('60')
	const [mid, setMid] = useState(() => (list[0] && list[0].id) || '')
	const [target, setTarget] = useState('dsh')
	const [cwd, setCwd] = useState('')
	const [wtBase, setWtBase] = useState('')
	const [prompt, setPrompt] = useState('')
	useNow(30000)

	const activeMid = (mid && machines[mid]) ? mid : (list[0] && list[0].id) || ''
	const insts = H.instancesOn(harness, activeMid).filter((x) => x.enabled !== false && x.installed)

	const save = async () => {
		if (!name.trim() || !activeMid || !cwd.trim() || !prompt.trim()) return
		const picked = insts.find((x) => x.id === target)
		const driver = target === 'dsh' ? 'dsh' : target.endsWith(':any') ? target.slice(0, -4) : (picked ? picked.driver : 'dsh')
		const specVal = kind === 'once' ? String(Date.parse(spec) || (Date.now() + 60_000)) : spec.trim()
		await H.saveSchedule({ name: name.trim(), enabled: true, kind, spec: specVal, targetMachine: activeMid, targetDriver: driver, targetInstance: target === 'dsh' ? undefined : target, cwd: cwd.trim(), worktreeBase: wtBase.trim() || undefined, prompt: prompt.trim() })
		setAdding(false); setName(''); setPrompt('')
		toast('Schedule saved', 'ok')
	}
	const toggle = async (s) => {
		await H.saveSchedule({ ...s, enabled: !s.enabled })
		toast(s.enabled ? 'Schedule paused' : 'Schedule resumed', 'ok')
	}
	const remove = async (s) => {
		if (!(await confirmAsk('Delete automation "' + s.name + '"?', { confirm: 'Delete', danger: true }))) return
		await H.deleteSchedule(s.id)
		toast('Deleted schedule', 'ok')
	}

	return html`<div class="page">
		<div class="page-h">
			<h1>Automations</h1>
			<span class="page-sub hide-sm">scheduled runs across DSH and external harnesses</span>
			<span class="grow"></span>
			<${Button} kind="primary" size="sm" icon="plus" onClick=${() => setAdding(!adding)}>${adding ? 'Close' : 'New automation'}</${Button}>
		</div>

		${adding && html`<div class="card" style="margin-bottom:16px">
			<div class="grid-2">
				<${Field} label="Name"><input class="input" value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="e.g. Daily worktree GC check" /></${Field}>
				<${Field} label="Trigger">
					<div class="row">
						<select class="input" style="width:130px" value=${kind} onChange=${(e) => { setKind(e.currentTarget.value); setSpec(e.currentTarget.value === 'once' ? new Date(Date.now() + 3600_000).toISOString().slice(0, 16) : '60') }}>
							<option value="interval">Every N min</option>
							<option value="once">One-time</option>
						</select>
						<input class="input grow" type=${kind === 'once' ? 'datetime-local' : 'number'} min="1" value=${spec} onInput=${(e) => setSpec(e.currentTarget.value)} />
					</div>
				</${Field}>
				<${Field} label="Machine"><select class="input" value=${activeMid} onChange=${(e) => setMid(e.currentTarget.value)}>${list.map((m) => html`<option key=${m.id} value=${m.id}>${m.label}</option>`)}</select></${Field}>
				<${Field} label="Harness / Plan">
					<select class="input" value=${target} onChange=${(e) => setTarget(e.currentTarget.value)}>
						<option value="dsh">DSH (primary)</option>
						${insts.map((i) => html`<option key=${i.id} value=${i.id}>${H.driverLabel(i.driver)} · ${i.label}</option>`)}
					</select>
				</${Field}>
				<${Field} label="Working directory"><input class="input mono" value=${cwd} onInput=${(e) => setCwd(e.currentTarget.value)} placeholder="/home/user/project" /></${Field}>
				<${Field} label="Fresh worktree base (optional)"><input class="input mono" value=${wtBase} onInput=${(e) => setWtBase(e.currentTarget.value)} placeholder="e.g. main (blank = run in folder)" /></${Field}>
			</div>
			<${Field} label="Prompt"><textarea class="input" rows="3" value=${prompt} onInput=${(e) => setPrompt(e.currentTarget.value)} placeholder="Task instructions for each run…"></textarea></${Field}>
			<div class="row end"><${Button} size="sm" kind="ghost" onClick=${() => setAdding(false)}>Cancel</${Button}><${AsyncButton} size="sm" kind="primary" disabled=${!name.trim() || !cwd.trim() || !prompt.trim()} onClick=${save}>Create automation</${AsyncButton}></div>
		</div>`}

		<${Section} title="Scheduled tasks" count=${schedules.length}>
			${!schedules.length ? html`<${Empty} icon="calendar" title="No automations yet">Create recurring or one-time tasks that launch DSH, Antigravity, Codex, or Claude sessions automatically on any machine.</${Empty}>`
			: html`<div class="card flush">${schedules.map((s) => {
				const m = machines[s.targetMachine]
				return html`<div key=${s.id} class="prov-row">
					<${ProviderIcon} driver=${s.targetDriver || 'dsh'} size=${17} />
					<div class="prov-main">
						<div class="row wrap">
							<strong>${s.name}</strong>
							<${Tag} tone=${s.enabled ? 'ok' : 'muted'}>${s.enabled ? (s.kind === 'once' ? 'one-time' : 'every ' + s.spec + 'm') : 'paused'}</${Tag}>
							<span class="chip sm"><${MachineDot} machine=${m || { id: s.targetMachine }} />${(m && m.label) || s.targetMachine}</span>
							${s.lastStatus && html`<${Tag} tone=${s.lastStatus === 'started' ? 'accent' : 'err'}>${s.lastStatus}</${Tag}>`}
						</div>
						<div class="muted sm ellipsis">${shortPath(s.cwd, m && m.info && m.info.home)} · ${truncate(s.prompt, 100)}</div>
						<div class="muted xs">${s.lastRunAt ? 'Last run ' + timeAgo(s.lastRunAt) : 'Never run'}${s.nextRunAt ? ' · next ' + new Date(s.nextRunAt).toLocaleString() : ''}${s.lastSession ? html` · <a href=${s.targetDriver === 'dsh' ? href.session(s.targetMachine, s.lastSession) : href.harnessThread(s.targetMachine, s.targetInstance || s.targetDriver, s.lastSession)}>open last run</a>` : ''}</div>
					</div>
					<div class="row">
						<${AsyncButton} size="sm" kind="default" icon="play" onClick=${() => H.runScheduleNow(s.id).then(() => toast('Triggered ' + s.name, 'ok'))}>Run now</${AsyncButton}>
						<${AsyncButton} size="sm" kind="ghost" icon=${s.enabled ? 'pause' : 'play'} title=${s.enabled ? 'Pause' : 'Resume'} onClick=${() => toggle(s)} />
						<${AsyncButton} size="sm" kind="ghost" icon="trash" onClick=${() => remove(s)} />
					</div>
				</div>`
			})}</div>`}
		</${Section}>
	</div>`
}
