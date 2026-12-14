// New session dialog + reusable directory browser.
import { html, useState, useEffect, useMemo } from '../lib/html.js'
import { useStore, openModal, getState, toast } from '../lib/store.js'
import * as A from '../lib/actions.js'
import { watchHarnessRun } from '../lib/live.js'
import { href, navigate } from '../lib/router.js'
import { machineList } from '../lib/model.js'
import { checkoutFor, worktreePathFor, createWorktree } from '../lib/repos.js'
import { Icon, ProviderIcon, Button, Spinner, MachineDot, ErrorBox, Field, Loading } from './ui.js'
import * as H from '../lib/harness.js'
import { cx, modelLabel, shortPath, basename } from '../lib/util.js'
import { ModelPicker } from './session.js'
import { HarnessModelPicker, permLabel, permHint, defaultPermFor, loadHarnessPrefs, saveHarnessPrefs } from './harness.js'
import { AccessSelect } from './access.js'
import { accessOptions } from '../lib/access.js'
import { DEFAULT_TEMPLATES } from '../lib/prefs.js'

export function openNewSession(props = {}) {
	if (!props.machineId) { const m = /^#\/m\/([^/]+)/.exec(location.hash); if (m) props = { ...props, machineId: decodeURIComponent(m[1]) } }
	openModal('new-session', props)
}

export function DirBrowser({ machineId, value, onChange, home: homeHint }) {
	const [data, setData] = useState(null)
	const [err, setErr] = useState(null)
	const [loading, setLoading] = useState(false)
	const [showHidden, setShowHidden] = useState(false)
	const [filter, setFilter] = useState('')
	const load = async (path) => {
		setLoading(true); setErr(null)
		try { const v = await A.listDir(machineId, path); setData(v); setFilter(''); if (v && v.path && v.path !== '__drives__') onChange(v.path) } catch (e) { setErr(e) } finally { setLoading(false) }
	}
	useEffect(() => { setData(null); load(value || homeHint || undefined) }, [machineId])
	const entries = ((data && data.entries) || []).filter((e) => (showHidden || !e.hidden) && (!filter || e.name.toLowerCase().includes(filter.toLowerCase())))
	return html`<div class="dirb">
		<div class="dirb-crumbs">
			${data && data.home && html`<button class="crumb home" title=${data.home} onClick=${() => load(data.home)}><${Icon} name="user" size=${12} /></button>`}
			${((data && data.crumbs) || []).map((c, i, a) => html`<button key=${c.path} class=${cx('crumb', i === a.length - 1 && 'cur')} onClick=${() => load(c.path)}>${c.name}</button>`)}
			${loading && html`<${Spinner} size=${11} />`}
		</div>
		<div class="dirb-tools">
			<input class="input sm" placeholder="Filter folders…" value=${filter} onInput=${(e) => setFilter(e.currentTarget.value)} />
			<label class="chk"><input type="checkbox" checked=${showHidden} onChange=${(e) => setShowHidden(e.currentTarget.checked)} /> hidden</label>
		</div>
		<div class="dirb-list">
			${err && html`<${ErrorBox} error=${err} onRetry=${() => load(data ? data.path : undefined)} />`}
			${!data && !err && html`<${Loading} />`}
			${data && !entries.length && html`<div class="muted pad sm">No subfolders</div>`}
			${entries.slice(0, 400).map((e) => html`<button key=${e.path} class=${cx('dirb-item', e.hidden && 'hidden')} onClick=${() => load(e.path)}><${Icon} name="folder" size=${13} />${e.name}</button>`)}
			${data && data.truncated && html`<div class="muted pad sm">Listing truncated by the host — use the filter or type a path.</div>`}
		</div>
	</div>`
}

export function NewSessionDialog({ onClose, machineId: initialMachine, cwd: initialCwd, worktree: initialWorktree, prompt: initialPrompt, harness: initialHarness }) {
	const machines = useStore((s) => s.machines)
	const workspaces = useStore((s) => s.workspaces)
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	const usable = machineList(machines).filter((m) => m.online && !m.readOnly)
	const [mid, setMid] = useState(() => (initialMachine && usable.some((m) => m.id === initialMachine) ? initialMachine : (usable[0] && usable[0].id) || ''))
	const [cwd, setCwd] = useState(initialCwd || '')
	const [model, setModel] = useState(null)
	const [picking, setPicking] = useState(false)
	const [pickingHModel, setPickingHModel] = useState(false)
	const [prompt, setPrompt] = useState(initialPrompt || '')
	const harnessState = useStore((s) => s.harness)
	const hInstances = useMemo(() => H.instancesOn(harnessState, mid).filter((x) => x.enabled !== false && x.installed), [harnessState, mid])
	const [harnessPick, setHarnessPick] = useState(() => {
		if (initialHarness) return initialHarness
		const saved = (loadHarnessPrefs().lastHarnessByMachine || {})[initialMachine || (usable[0] && usable[0].id) || '']
		return saved || 'dsh'
	})
	const [hModel, setHModel] = useState('')
	const [hEffort, setHEffort] = useState('')
	const [hPerm, setHPerm] = useState('auto')
	const templates = useStore((s) => (s.prefs && s.prefs.templates && s.prefs.templates.length ? s.prefs.templates : DEFAULT_TEMPLATES))
	const [presets, setPresets] = useState(null)
	const [preset, setPreset] = useState('')
	const [access, setAccessPick] = useState('')
	const [from, setFrom] = useState(initialWorktree ? 'worktree' : 'checkout')
	const [wtMode, setWtMode] = useState(initialWorktree && initialWorktree.pr ? 'pr' : 'branch')
	const [wtBranch, setWtBranch] = useState(initialWorktree ? initialWorktree.branch || (initialWorktree.pr ? 'pr-' + initialWorktree.pr : '') : '')
	const [wtBase, setWtBase] = useState((initialWorktree && initialWorktree.base) || '')
	const [wtPr, setWtPr] = useState(initialWorktree && initialWorktree.pr ? String(initialWorktree.pr) : '')
	const [wtDir, setWtDir] = useState('')
	const [dirTouched, setDirTouched] = useState(false)
	const sessions = useStore((s) => s.sessions)
	const accessOpts = useMemo(() => accessOptions(null, Object.values(sessions).filter((x) => x.machineId === mid && x.permissions && x.permissions.options).slice(0, 1)), [sessions, mid])
	useEffect(() => { setPresets(null); setPreset(''); if (mid) A.listPresets(mid).then(setPresets, () => setPresets([])) }, [mid])
	const [busy, setBusy] = useState(false)
	const m = machines[mid]
	const home = m && m.info && m.info.home
	const quick = useMemo(() => ((workspaces[mid] && workspaces[mid].items) || []).slice().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, 8), [workspaces, mid])
	// Keep the folder tree collapsed when recent workspace chips or an initial cwd exist so Model/Access/Prompt stay visible.
	const [browse, setBrowse] = useState(() => !initialCwd && !((workspaces[initialMachine || (usable[0] && usable[0].id) || '']?.items || []).length))

	const applyInstancePrefs = (targetMid, inst) => {
		if (!inst) return
		const pref = (loadHarnessPrefs().byInstance || {})[targetMid + '|' + inst.id] || {}
		const models = Array.isArray(inst.models) ? inst.models : []
		const pickedModel = pref.model !== undefined ? pref.model : (inst.defaultModel || '')
		const mObj = models.find((x) => x.id === pickedModel) || (!pickedModel ? (models.find((x) => x.isDefault) || models[0] || null) : null)
		const effs = (mObj && Array.isArray(mObj.efforts)) ? mObj.efforts : []
		const pickedEff = effs.length ? (pref.effort && effs.includes(pref.effort) ? pref.effort : (mObj.defaultEffort || effs[0] || '')) : ''
		const perms = (inst.capabilities && inst.capabilities.permissions) || ['auto', 'full-access']
		const pickedPerm = (pref.perm && perms.includes(pref.perm)) ? pref.perm : defaultPermFor(inst)
		setHModel(pickedModel)
		setHEffort(pickedEff)
		setHPerm(pickedPerm)
	}

	const selectHarness = (nextId) => {
		setHarnessPick(nextId)
		if (mid) saveHarnessPrefs((cur) => ({ ...cur, lastHarnessByMachine: { ...(cur.lastHarnessByMachine || {}), [mid]: nextId } }))
		if (nextId !== 'dsh') {
			const inst = hInstances.find((x) => x.id === nextId)
			if (inst) applyInstancePrefs(mid, inst)
		}
	}

	// Keep harness selection valid when switching machines (preserving driver when the new machine has it)
	useEffect(() => {
		if (!initialCwd) setCwd('')
		setModel(null)
		setPickingHModel(false)
		if (harnessPick === 'dsh') return
		const exact = hInstances.find((x) => x.id === harnessPick)
		if (exact) { applyInstancePrefs(mid, exact); return }
		const prevDriver = (harnessPick.split('-')[0] || '').toLowerCase()
		const byDriver = hInstances.find((x) => x.driver === prevDriver || (prevDriver === 'agy' && x.driver === 'antigravity'))
		if (byDriver) { setHarnessPick(byDriver.id); applyInstancePrefs(mid, byDriver) }
		else { setHarnessPick('dsh'); setHModel(''); setHEffort('') }
	}, [mid])

	// Hydrate initial external harness prefs once instances are present
	useEffect(() => {
		if (harnessPick === 'dsh') return
		const inst = hInstances.find((x) => x.id === harnessPick)
		if (inst) applyInstancePrefs(mid, inst)
		else if (hInstances.length) setHarnessPick('dsh')
	}, [harnessPick === 'dsh' ? 'dsh' : (hInstances.find((x) => x.id === harnessPick)?.id || '')])

	const hInst = hInstances.find((x) => x.id === harnessPick) || null
	const isExternal = harnessPick !== 'dsh' && !!hInst
	const hModels = (hInst && Array.isArray(hInst.models)) ? hInst.models : []
	const hDefaultModel = hModels.find((x) => x.isDefault) || hModels[0] || null
	const hActiveModelObj = hModels.find((x) => x.id === hModel) || (!hModel ? hDefaultModel : null)
	const hEfforts = (hActiveModelObj && Array.isArray(hActiveModelObj.efforts)) ? hActiveModelObj.efforts : []
	const hPerms = (hInst && hInst.capabilities && hInst.capabilities.permissions) || ['auto', 'full-access']

	useEffect(() => {
		if (!isExternal) return
		if (!hEfforts.length) { if (hEffort) setHEffort(''); return }
		if (!hEffort || !hEfforts.includes(hEffort)) setHEffort((hActiveModelObj && hActiveModelObj.defaultEffort) || hEfforts[0] || '')
	}, [isExternal, hModel, hModels.length])

	const persistCurrentHarnessPref = (nextM = hModel, nextE = hEffort, nextP = hPerm) => {
		if (!mid || !hInst) return
		saveHarnessPrefs((cur) => ({
			...cur,
			lastHarnessByMachine: { ...(cur.lastHarnessByMachine || {}), [mid]: hInst.id },
			byInstance: { ...(cur.byInstance || {}), [mid + '|' + hInst.id]: { model: nextM, effort: nextE, perm: nextP } },
		}))
	}

	// The machine's current default model, fetched fresh each time the dialog opens or the
	// machine changes, so the label never shows a stale default.
	const [hostDefault, setHostDefault] = useState(undefined)
	useEffect(() => {
		if (!mid) return
		let alive = true
		setHostDefault(undefined)
		A.modelCatalog(mid, true).then((c) => alive && setHostDefault((c && c.default) || null), () => alive && setHostDefault(null))
		return () => { alive = false }
	}, [mid])

	// The repository the folder belongs to. A worktree session starts from it.
	const repo = useMemo(() => (cwd.trim() ? checkoutFor({ repos, github }, mid, cwd.trim()) : null), [repos, github, mid, cwd])
	const gh = repo && repo.gh
	const pulls = (gh && gh.pulls) || []
	const baseOptions = useMemo(() => [gh && gh.defaultBranch, repo && repo.branch].filter((x, i, a) => !!x && a.indexOf(x) === i), [gh, repo])
	const autoDir = useMemo(() => (repo && wtBranch.trim() ? worktreePathFor(repo.path, wtBranch.trim()) : ''), [repo, wtBranch])
	const shownDir = dirTouched ? wtDir : autoDir
	const worktree = from === 'worktree' && repo
	useEffect(() => { if (!repo && from !== 'checkout') setFrom('checkout') }, [repo, from])
	useEffect(() => { if (from === 'worktree' && !wtBase && baseOptions.length) setWtBase(baseOptions[0]) }, [from, wtBase, baseOptions])
	useEffect(() => { setDirTouched(false); setWtDir('') }, [repo && repo.path])
	useEffect(() => {
		if (from !== 'worktree' || wtMode !== 'pr' || wtPr || pulls.length !== 1) return
		const p = pulls[0]
		setWtPr(String(p.number))
		setWtBranch('pr-' + p.number)
		setWtBase(p.baseRef || '')
	}, [from, wtMode, wtPr, pulls])

	const pickPr = (value) => {
		setWtPr(value)
		const p = pulls.find((x) => String(x.number) === String(value))
		if (p) { setWtBranch('pr-' + p.number); setWtBase(p.baseRef || ''); setDirTouched(false) }
	}
	const pickRepo = (p) => { setCwd(p); setBrowse(false); setDirTouched(false); setWtDir('') }

	const submit = async () => {
		if (!mid || !cwd.trim() || busy) return
		let target = cwd.trim()
		setBusy(true)
		try {
			if (worktree) {
				if (!wtBranch.trim() || (wtMode === 'pr' && !wtPr)) { toast('Choose a branch and a pull request for the worktree', 'error'); return }
				const wt = await createWorktree(mid, {
					path: repo.path,
					branch: wtBranch.trim(),
					...(wtMode === 'branch' && wtBase ? { base: wtBase } : {}),
					...(wtMode === 'pr' && wtPr ? { pr: Number(wtPr) } : {}),
					...(shownDir.trim() ? { dir: shownDir.trim() } : {}),
				})
				target = (wt && wt.path) || ''
				if (!target) throw new Error('the machine did not report the new worktree folder')
			}
			if (isExternal) {
				if (!prompt.trim()) { toast('Enter a first prompt to start this ' + H.driverLabel(hInst.driver) + ' session', 'error'); return }
				persistCurrentHarnessPref()
				const r = await H.runHarness(mid, {
					instanceId: hInst.id,
					driver: hInst.driver,
					cwd: target,
					prompt: prompt.trim(),
					model: hModel || undefined,
					effort: hEffort || undefined,
					permissionMode: hPerm || undefined,
				})
				onClose()
				if (r && r.runId) {
					watchHarnessRun(r.runId)
					navigate(href.harnessThread(mid, r.instanceId || hInst.id, r.runId))
				}
				return
			}
			saveHarnessPrefs((cur) => ({ ...cur, lastHarnessByMachine: { ...(cur.lastHarnessByMachine || {}), [mid]: 'dsh' } }))
			const body = { machineId: mid, cwd: target }
			if (prompt.trim()) body.prompt = prompt.trim()
			if (model) body.model = model
			if (preset) body.agentPreset = preset
			if (access) body.permission = access
			const r = await A.createSession(body)
			onClose()
			if (r && r.sessionId) navigate(href.session(r.machineId || mid, r.sessionId))
		} catch {} finally { setBusy(false) }
	}
	if (picking) return html`<${ModelPicker} machineId=${mid} sel=${model} allowDefault title="Model for the new session" note="Like DSH, choosing a model here also makes it this machine's default for new sessions." onPick=${async (sel) => setModel(sel && sel.model ? sel : null)} onClose=${() => setPicking(false)} />`
	if (pickingHModel && hInst) return html`<${HarnessModelPicker} machineId=${mid} inst=${hInst} model=${hModel} effort=${hEffort} allowDefault onPick=${({ model: nextM, effort: nextE }) => { setHModel(nextM); setHEffort(nextE); persistCurrentHarnessPref(nextM, nextE, hPerm) }} onClose=${() => setPickingHModel(false)} />`
	const canCreate = !!mid && !!cwd.trim() && !busy && (!isExternal || !!prompt.trim()) && (!worktree || (!!wtBranch.trim() && (wtMode !== 'pr' || !!wtPr)))
	return html`<div class="modal-body">
		<div class="modal-h"><h2>New session</h2><${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" /></div>
		${!usable.length ? html`<div class="pad"><${ErrorBox} error="No online, writable machine is available." /></div>` : html`
		<div class="modal-scroll">
			<${Field} label="Machine">
				<div class="seg wrap">${usable.map((x) => html`<button key=${x.id} class=${cx('seg-btn', x.id === mid && 'on')} onClick=${() => setMid(x.id)}><${MachineDot} machine=${x} />${x.label}</button>`)}</div>
			</${Field}>
			${hInstances.length > 0 && html`<${Field} label="Harness">
				<div class="seg wrap">
					<button class=${cx('seg-btn', harnessPick === 'dsh' && 'on')} onClick=${() => selectHarness('dsh')}><${ProviderIcon} driver="dsh" size=${13} />DSH</button>
					${hInstances.map((i) => html`<button key=${i.id} class=${cx('seg-btn', harnessPick === i.id && 'on')} title=${i.loggedIn === false ? i.label + ' (sign in needed)' : i.label} onClick=${() => selectHarness(i.id)}>
						<${ProviderIcon} driver=${i.driver} size=${13} />${i.label}${i.wslDistro ? html`<span class="muted sm"> · WSL</span>` : ''}${i.loggedIn === false ? html`<span style="color:var(--warn,#f59e0b);margin-left:3px" title="Sign in needed">●</span>` : ''}
					</button>`)}
				</div>
				${isExternal && hInst.loggedIn === false && html`<span class="field-hint" style="color:var(--warn,#f59e0b)">${hInst.label} is not signed in on ${(m && m.label) || mid}. <a href=${href.settings('providers')} onClick=${onClose}>Sign in in Settings → Providers</a>.</span>`}
			</${Field}>`}
			<${Field} label="Working directory">
				<div class="row">
					<input class="input mono" placeholder=${home || '/path/to/project'} value=${cwd} onInput=${(e) => setCwd(e.currentTarget.value)} />
					<${Button} kind=${browse ? 'default' : 'ghost'} size="sm" icon="folder" onClick=${() => setBrowse(!browse)}>Browse</${Button}>
				</div>
				${quick.length > 0 && html`<div class="quick">${quick.map((w) => html`<button key=${w.workspaceId} class=${cx('qchip', cwd === w.path && 'on')} title=${w.path} onClick=${() => pickRepo(w.path)}><${Icon} name="folder" size=${11} />${w.title || basename(w.path)}</button>`)}</div>`}
				${browse && mid && html`<${DirBrowser} key=${mid} machineId=${mid} value=${cwd} home=${home} onChange=${setCwd} />`}
			</${Field}>
			${repo && html`<${Field} label="Start from" hint=${worktree ? 'Runs git worktree add on ' + m.label + ' and opens the session there.' : 'Reuse the checkout, or put the work in a fresh worktree.'}>
				<div class="seg">
					<button class=${cx('seg-btn', !worktree && 'on')} onClick=${() => setFrom('checkout')}>This checkout</button>
					<button class=${cx('seg-btn', worktree && 'on')} disabled=${!repo} onClick=${() => { setFrom('worktree'); setBrowse(false) }}><${Icon} name="gitBranch" size=${12} />New worktree</button>
				</div>
				${worktree && html`<div class="wt-box">
					<div class="seg sm">
						<button class=${cx('seg-btn', wtMode === 'branch' && 'on')} onClick=${() => setWtMode('branch')}>New branch</button>
						<button class=${cx('seg-btn', wtMode === 'pr' && 'on')} disabled=${!pulls.length} onClick=${() => setWtMode('pr')}>Pull request${pulls.length ? ' · ' + pulls.length : ''}</button>
					</div>
					${wtMode === 'pr' ? html`<select class="input" value=${wtPr} onChange=${(e) => pickPr(e.currentTarget.value)}>
						<option value="">Choose a pull request…</option>
						${pulls.slice(0, 40).map((p) => html`<option key=${p.number} value=${p.number}>#${p.number} ${p.title}${p.draft ? ' (draft)' : ''}</option>`)}
					</select>
					<input class="input mono" placeholder="local branch, e.g. pr-${wtPr || '123'}" value=${wtBranch} onInput=${(e) => setWtBranch(e.currentTarget.value)} aria-label="Branch name" />` : html`
					<div class="row">
						<input class="input mono" placeholder="feature/my-change" value=${wtBranch} onInput=${(e) => setWtBranch(e.currentTarget.value)} aria-label="Branch name" />
						${baseOptions.length > 1 && html`<select class="input" value=${wtBase} onChange=${(e) => setWtBase(e.currentTarget.value)} aria-label="Base branch">
							${baseOptions.map((b) => html`<option key=${b} value=${b}>from ${b}</option>`)}
						</select>`}
					</div>`}
					<input class="input mono" value=${shownDir} placeholder="Worktree folder" onInput=${(e) => { setWtDir(e.currentTarget.value); setDirTouched(true) }} aria-label="Worktree folder" />
					<span class="field-hint">${repo.github ? repo.github.owner + '/' + repo.github.name : repo.path}${wtMode === 'pr' && wtPr ? ' · PR #' + wtPr : ''} · branch ${wtBranch || '…'} · git worktree add</span>
				</div>`}
			</${Field}>`}
			${isExternal ? html`
				<${Field} label="Model" hint=${hActiveModelObj && hActiveModelObj.description ? hActiveModelObj.description : (hModels.length ? hModels.length + ' models available — click to search or refresh' : 'Click to load models from ' + hInst.label)}>
					<button class="input as-btn" onClick=${() => setPickingHModel(true)} title=${(hActiveModelObj && hActiveModelObj.id) || hModel || 'Default model'}>
						<${ProviderIcon} driver=${hInst.driver} size=${13} />
						${hModel
							? html`${(hActiveModelObj && hActiveModelObj.name) || hModel}${hEffort ? html`<span class="muted sm"> · ${hEffort}</span>` : ''}`
							: hDefaultModel
								? html`${hDefaultModel.name || hDefaultModel.id}<span class="muted sm"> · default${hEffort ? ' · ' + hEffort : ''}</span>`
								: 'Default model'}
						<${Icon} name="chevD" size=${12} />
					</button>
				</${Field}>
				${hEfforts.length > 0 && html`<${Field} label="Reasoning effort">
					<div class="seg wrap">${hEfforts.map((e) => html`<button key=${e} class=${cx('seg-btn', hEffort === e && 'on')} onClick=${() => { setHEffort(e); persistCurrentHarnessPref(hModel, e, hPerm) }}>${e}</button>`)}</div>
				</${Field}>`}
				<${Field} label="Access" hint=${permHint(hPerm)}>
					<div class="seg wrap">${hPerms.map((p) => html`<button key=${p} class=${cx('seg-btn', hPerm === p && 'on')} onClick=${() => { setHPerm(p); persistCurrentHarnessPref(hModel, hEffort, p) }}>${permLabel(p)}</button>`)}</div>
				</${Field}>
			` : html`<${Field} label="Model">
				<button class="input as-btn" onClick=${() => setPicking(true)} title=${(model || hostDefault) ? (model || hostDefault).provider + ' / ' + (model || hostDefault).model : ''}><${Icon} name="sparkle" size=${13} />${model ? modelLabel(model) : hostDefault === undefined ? html`<span class="muted">Loading ${(m && m.label) || 'machine'} default…</span>` : hostDefault ? html`${modelLabel(hostDefault)}<span class="muted sm"> · ${(m && m.label) || 'machine'} default</span>` : 'Host default'}<${Icon} name="chevD" size=${12} /></button>
			</${Field}>`}
			${!isExternal && presets && presets.length > 0 && html`<${Field} label="Agent preset">
				<select class="input" value=${preset} onChange=${(e) => setPreset(e.currentTarget.value)}>
					<option value="">Host default (${(presets.find((p) => p.isDefault) || {}).name || (presets.find((p) => p.isDefault) || {}).id || 'default'})</option>
					${presets.map((p) => html`<option value=${p.id} title=${p.description || ''}>${p.name || p.id}${p.name && p.name !== p.id ? ' (' + p.id + ')' : ''}</option>`)}
				</select>
			</${Field}>`}
			${!isExternal && html`<${Field} label="Access" hint="Sandbox and approvals for this session. Change it any time from the session header.">
				<${AccessSelect} value=${access} onChange=${setAccessPick} options=${accessOpts} />
			</${Field}>`}
			<${Field} label="First prompt" hint=${isExternal ? 'Required to start a ' + H.driverLabel(hInst.driver) + ' thread. Cmd/Ctrl+Enter to start.' : 'Optional. Cmd/Ctrl+Enter to create.'}>
				${templates.length > 0 && html`<div class="quick">${templates.map((t) => html`<button key=${t.id} class="qchip" title=${t.text} onClick=${() => setPrompt(t.text)}><${Icon} name="template" size=${11} />${t.name}</button>`)}</div>`}
				<textarea class="input" rows="4" placeholder=${isExternal ? 'Message ' + hInst.label + '…' : 'What should the agent do?'} value=${prompt} onInput=${(e) => setPrompt(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() } }}></textarea>
			</${Field}>
		</div>
		<div class="modal-f">
			<span class="muted sm mono ellipsis">${m ? m.label + ':' + (shortPath(worktree ? shownDir : cwd, home) || '…') : ''}</span>
			<span class="grow"></span>
			<${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}>
			<${Button} kind="primary" icon=${worktree ? 'gitBranch' : 'plus'} loading=${busy} disabled=${!canCreate} onClick=${submit}>${worktree ? 'Create in worktree' : isExternal ? ('Start ' + H.driverLabel(hInst.driver)) : 'Create session'}</${Button}>
		</div>`}
	</div>`
}
