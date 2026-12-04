// Settings -> Providers: per-machine multi-plan provider management (Antigravity + managed
// installer, Codex + shadowHome, Claude Code + CLAUDE_CONFIG_DIR, Cursor, generic ACP).
import { html, useState, useEffect } from '../lib/html.js'
import { useStore, confirmAsk, toast } from '../lib/store.js'
import { machineList } from '../lib/model.js'
import * as H from '../lib/harness.js'
import { href } from '../lib/router.js'
import { Icon, ProviderIcon, Button, AsyncButton, Field, Tag, MachineDot, Empty, Section } from './ui.js'
import { cx } from '../lib/util.js'

const DRIVERS = [
	['antigravity', 'Antigravity (agy)'],
	['codex', 'Codex CLI'],
	['claude', 'Claude Code'],
	['cursor', 'Cursor CLI'],
	['acp', 'Custom ACP'],
]

export function ProvidersSettings() {
	const machines = useStore((s) => s.machines)
	const harness = useStore((s) => s.harness)
	const list = machineList(machines)
	const [mid, setMid] = useState(() => (list[0] && list[0].id) || '')
	const activeMid = (mid && machines[mid]) ? mid : (list[0] && list[0].id) || ''
	const m = machines[activeMid]
	const online = !!(m && m.online)
	const ro = !!(m && m.readOnly)
	const doc = (harness.instances && harness.instances[activeMid]) || null
	const items = (doc && doc.items) || []
	const managedAgy = doc && doc.managedAntigravity

	const [editing, setEditing] = useState(null) // null or draft object
	const [authFlow, setAuthFlow] = useState(null) // { instanceId, authId, url, status, output, code }

	const startAdd = (driver = 'antigravity') => setEditing({
		id: '', driver, label: H.driverLabel(driver) + ' (Plan ' + (items.filter((x) => x.driver === driver).length + 1) + ')',
		binaryPath: '', dataDir: '', shadowHome: '', authMethod: driver === 'antigravity' ? 'google' : '',
		gcpProject: '', gcpLocation: '', apiKey: '', defaultModel: '', permissionMode: 'auto', enabled: true,
	})
	const startEdit = (inst) => setEditing({ ...inst, apiKey: '' })
	const saveDraft = async () => {
		if (!editing || !activeMid) return
		await H.saveProviderInstance(activeMid, editing)
		toast('Saved provider plan ' + editing.label, 'ok')
		setEditing(null)
	}
	const removeInst = async (inst) => {
		if (!(await confirmAsk('Delete provider plan "' + inst.label + '" from ' + (m && m.label) + '? Local CLI files on disk are kept.', { confirm: 'Delete', danger: true }))) return
		await H.deleteProviderInstance(activeMid, inst.id)
		toast('Removed ' + inst.label, 'ok')
	}
	const unwrap = (r, fallback) => {
		if (r && r.ok === false) { const msg = (r.error && r.error.message) || fallback; toast(msg, 'error'); throw new Error(msg) }
		return (r && r.value) || r || {}
	}
	const installAgy = async () => {
		const v = unwrap(await H.installHarness(activeMid, 'antigravity'), 'Managed Antigravity install failed')
		toast('Installed managed Antigravity ' + (v.version || ''), 'ok')
	}
	const startAuth = async (inst) => {
		const v = unwrap(await H.authProvider(activeMid, { action: 'start', instanceId: inst.id }), 'Could not start sign-in')
		setAuthFlow({ instanceId: inst.id, label: inst.label, authId: v.authId, url: v.url, status: v.status, output: v.output || '', code: '' })
	}
	// Poll for the Google OAuth URL if the CLI is still unpacking (e.g. Windows cold start)
	useEffect(() => {
		if (!authFlow || !authFlow.authId || authFlow.url || authFlow.status !== 'pending') return
		const t = setInterval(async () => {
			try {
				const r = await H.authProvider(activeMid, { action: 'status', authId: authFlow.authId })
				const v = (r && r.value) || r || {}
				setAuthFlow((a) => (a && a.authId === authFlow.authId ? { ...a, url: v.url || a.url, status: v.status || a.status, output: v.output || a.output } : a))
			} catch {}
		}, 1500)
		return () => clearInterval(t)
	}, [authFlow && authFlow.authId, authFlow && authFlow.url, authFlow && authFlow.status, activeMid])
	const submitAuth = async () => {
		if (!authFlow || !authFlow.authId) return
		const v = unwrap(await H.authProvider(activeMid, { action: 'submit', authId: authFlow.authId, code: authFlow.code }), 'Sign-in submission failed')
		if (v.status === 'done') {
			toast('Signed in to ' + authFlow.label, 'ok')
			setAuthFlow(null)
			H.refreshHarness(activeMid).catch(() => {})
		} else {
			setAuthFlow((a) => (a ? { ...a, status: v.status, output: v.output || a.output, code: '' } : null))
			if (v.status === 'failed') toast('Sign-in failed — see output below', 'error')
		}
	}
	const closeAuth = async () => {
		if (authFlow && authFlow.authId) await H.authProvider(activeMid, { action: 'cancel', authId: authFlow.authId }).catch(() => {})
		setAuthFlow(null)
	}

	if (!list.length) return html`<${Empty} icon="server" title="No machines enrolled">Enroll a machine first.</${Empty}>`

	return html`<div class="providers-settings">
		<div class="row wrap" style="margin-bottom:14px">
			<div class="seg wrap">${list.map((x) => html`<button key=${x.id} class=${cx('seg-btn', x.id === activeMid && 'on')} onClick=${() => { setMid(x.id); setEditing(null); setAuthFlow(null) }}><${MachineDot} machine=${x} />${x.label}</button>`)}</div>
			<span class="grow"></span>
			<a class="btn btn-ghost btn-sm" href=${href.settings('mcp')}><${Icon} name="key" size=${13} />MCP servers</a>
			<${AsyncButton} size="sm" kind="ghost" icon="refresh" disabled=${!online} onClick=${() => H.refreshHarness(activeMid)}>Rescan</${AsyncButton}>
			<${Button} size="sm" kind="primary" icon="plus" disabled=${!online || ro} onClick=${() => startAdd('antigravity')}>Add plan</${Button}>
		</div>

		<div class="card" style="margin-bottom:14px">
			<div class="row wrap">
				<${ProviderIcon} driver="antigravity" size=${18} />
				<div class="grow">
					<strong>Managed Antigravity CLI (t3code official manifest)</strong>
					<div class="muted sm">${managedAgy ? 'Installed v' + managedAgy.version + ' (' + managedAgy.bin + ')' : 'Downloads SHA-512 verified Google Antigravity CLI (' + ((doc && doc.target) || 'auto') + ') into ~/.dsh-fleet/managed/antigravity — handy on Windows / Linux workstations.'}</div>
				</div>
				<${AsyncButton} size="sm" kind=${managedAgy ? 'default' : 'primary'} icon="download" disabled=${!online || ro} onClick=${installAgy}>${managedAgy ? 'Update managed agy' : 'Install managed agy'}</${AsyncButton}>
			</div>
		</div>

		${authFlow && html`<div class="card" style="margin-bottom:14px;border-color:var(--accent)">
			<div class="row" style="margin-bottom:8px"><strong>Sign in · ${authFlow.label}</strong><span class="grow"></span><${Tag}>${authFlow.status}</${Tag}><${Button} size="sm" kind="ghost" icon="x" onClick=${closeAuth} /></div>
			${authFlow.url ? html`<div class="row wrap" style="margin-bottom:8px"><a class="btn btn-primary btn-sm" href=${authFlow.url} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size=${13} />Open Google sign-in</a><span class="muted sm mono ellipsis">${authFlow.url}</span></div>` : authFlow.status === 'pending' && html`<div class="muted sm" style="margin-bottom:8px">Starting Antigravity sign-in (first launch on Windows can take ~20–40s to unpack)…</div>`}
			<div class="row wrap">
				<input class="input sm grow" placeholder="Paste temporary code or localhost redirect URL from browser…" value=${authFlow.code} onInput=${(e) => setAuthFlow((a) => ({ ...a, code: e.currentTarget.value }))} />
				<${AsyncButton} size="sm" kind="primary" disabled=${!authFlow.code.trim()} onClick=${submitAuth}>Complete sign-in</${AsyncButton}>
			</div>
			${authFlow.output && html`<pre class="pre sm" style="margin-top:8px;max-height:120px">${authFlow.output}</pre>`}
		</div>`}

		${editing && html`<div class="card" style="margin-bottom:14px">
			<h3 style="margin:0 0 10px">${editing.id ? 'Edit plan · ' + editing.label : 'Add provider plan'}</h3>
			<div class="grid-2">
				<${Field} label="Harness"><select class="input" value=${editing.driver} onChange=${(e) => setEditing({ ...editing, driver: e.currentTarget.value })}>${DRIVERS.map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}</select></${Field}>
				<${Field} label="Plan label"><input class="input" value=${editing.label} onInput=${(e) => setEditing({ ...editing, label: e.currentTarget.value })} placeholder="e.g. Antigravity Work" /></${Field}>
				<${Field} label="Data / config directory" hint=${editing.driver === 'antigravity' ? 'GEMINI_HOME (isolates Google account)' : editing.driver === 'codex' ? 'CODEX_HOME (share across plans for shadowHome)' : editing.driver === 'claude' ? 'CLAUDE_CONFIG_DIR (isolates Claude login)' : 'Optional profile dir'}><input class="input mono" value=${editing.dataDir || ''} onInput=${(e) => setEditing({ ...editing, dataDir: e.currentTarget.value })} placeholder=${editing.driver === 'claude' ? '~/.claude_work' : editing.driver === 'codex' ? '~/.codex' : '~/.dsh-fleet/providers/' + editing.driver + '-2'} /></${Field}>
				${editing.driver === 'codex' && html`<${Field} label="Shadow home (lossless mid-thread plan switch)" hint="Separate dir holding auth.json while sharing CODEX_HOME"><input class="input mono" value=${editing.shadowHome || ''} onInput=${(e) => setEditing({ ...editing, shadowHome: e.currentTarget.value })} placeholder="~/.codex_personal" /></${Field}>`}
				${editing.driver === 'antigravity' && html`<${Field} label="Sign-in method"><select class="input" value=${editing.authMethod || 'google'} onChange=${(e) => setEditing({ ...editing, authMethod: e.currentTarget.value })}><option value="google">Google account (OAuth)</option><option value="enterprise">Gemini Enterprise</option><option value="api_key">Gemini API key</option><option value="vertex">Vertex AI</option></select></${Field}>`}
				<${Field} label="Custom binary path" hint="Leave blank to use PATH or managed binary"><input class="input mono" value=${editing.binaryPath || ''} onInput=${(e) => setEditing({ ...editing, binaryPath: e.currentTarget.value })} placeholder="Auto-detect" /></${Field}>
				<${Field} label="API key (host-only 0600)" hint=${editing.hasApiKey ? 'Stored on host — leave blank to keep' : 'Optional; stored strictly on this machine'}><input class="input mono" type="password" value=${editing.apiKey || ''} onInput=${(e) => setEditing({ ...editing, apiKey: e.currentTarget.value })} placeholder=${editing.hasApiKey ? '•••••••• (saved on host)' : 'Optional'} /></${Field}>
				<${Field} label="Default model"><input class="input mono" value=${editing.defaultModel || ''} onInput=${(e) => setEditing({ ...editing, defaultModel: e.currentTarget.value })} placeholder="Optional" /></${Field}>
			</div>
			<div class="row end" style="margin-top:10px">
				<${Button} size="sm" kind="ghost" onClick=${() => setEditing(null)}>Cancel</${Button}>
				<${AsyncButton} size="sm" kind="primary" disabled=${!editing.label.trim()} onClick=${saveDraft}>Save plan</${AsyncButton}>
			</div>
		</div>`}

		<${Section} title=${'Configured plans on ' + ((m && m.label) || activeMid)} count=${items.length}>
			${!items.length ? html`<${Empty} icon="sparkle" title="No external harness plans configured">DSH is always primary. Click "Add plan" or "Install managed agy" above to add Antigravity, Codex, Claude Code, or ACP plans on this machine.</${Empty}>`
			: html`<div class="card flush">${items.map((inst) => html`<div key=${inst.id} class="prov-row">
				<${ProviderIcon} driver=${inst.driver} size=${18} />
				<div class="prov-main">
					<div class="row wrap">
						<strong>${inst.label}</strong>
						<${Tag}>${H.driverLabel(inst.driver)}</${Tag}>
						${inst.installed ? html`<${Tag} tone="ok">${inst.version || 'installed'}${inst.binarySource === 'managed' ? ' · managed' : ''}</${Tag}>` : html`<${Tag} tone="err">not installed</${Tag}>`}
						${inst.loggedIn ? html`<${Tag} tone="accent">${inst.accountHint || 'signed in'}</${Tag}>` : html`<${Tag} tone="warn">sign in needed</${Tag}>`}
						${inst.quota && inst.quota.limited && html`<${Tag} tone="err">limited</${Tag}>`}
					</div>
					<div class="muted sm mono">id=${inst.id}${inst.dataDir ? ' · dir=' + inst.dataDir : ''}${inst.shadowHome ? ' · shadow=' + inst.shadowHome : ''}${inst.models && inst.models.length ? ' · ' + inst.models.length + ' models' : ''}</div>
				</div>
				<div class="row">
					${['antigravity', 'codex', 'claude'].includes(inst.driver) && inst.installed && html`<${AsyncButton} size="sm" kind=${inst.loggedIn ? 'ghost' : 'primary'} icon="key" disabled=${!online || ro} onClick=${() => startAuth(inst)}>Sign in</${AsyncButton}>`}
					<${Button} size="sm" kind="ghost" icon="pencil" disabled=${!online || ro} onClick=${() => startEdit(inst)} />
					<${AsyncButton} size="sm" kind="ghost" icon="trash" disabled=${!online || ro} onClick=${() => removeInst(inst)} />
				</div>
			</div>`)}</div>`}
		</${Section}>
	</div>`
}
