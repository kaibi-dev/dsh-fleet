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
	const managedCodex = doc && doc.managedCodex
	const wslDistros = (doc && Array.isArray(doc.wslDistros)) ? doc.wslDistros : []
	const winCodexLoggedIn = !!(doc && doc.winCodexLoggedIn)
	const isWin = (m && m.info && m.info.platform === 'win32') || (doc && doc.platform === 'win32')
	const nativeCodex = items.find((x) => x.driver === 'codex' && !x.wslDistro && x.installed) || null

	const [editing, setEditing] = useState(null) // null or draft object
	const [authFlow, setAuthFlow] = useState(null) // { instanceId, label, authId, mode, url, deviceCode, status, output, code }
	const [wslPick, setWslPick] = useState('')
	const activeWsl = (wslPick && wslDistros.includes(wslPick)) ? wslPick : (wslDistros[0] || 'default')

	const startAdd = (driver = 'antigravity') => setEditing({
		id: '', driver, label: H.driverLabel(driver) + ' (Plan ' + (items.filter((x) => x.driver === driver).length + 1) + ')',
		binaryPath: '', dataDir: '', shadowHome: '', wslDistro: '',
		authMethod: driver === 'antigravity' ? 'google' : '',
		gcpProject: '', gcpLocation: '', apiKey: '', defaultModel: '',
		permissionMode: driver === 'codex' ? 'workspace-write' : driver === 'antigravity' ? 'auto' : 'default',
		enabled: true,
	})
	const startEdit = (inst) => setEditing({ wslDistro: '', ...inst, apiKey: '' })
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
	const installCodex = async (wslDistro = '') => {
		const v = unwrap(await H.installHarness(activeMid, 'codex', wslDistro ? { wslDistro } : {}), 'Managed Codex install failed')
		toast('Installed Codex ' + (v.version || '') + (v.wslDistro ? ' in WSL (' + v.wslDistro + ')' : ''), 'ok')
	}
	const syncWinLogin = async (inst) => {
		unwrap(await H.authProvider(activeMid, { action: 'start', instanceId: inst.id, syncFromWindows: true }), 'Could not copy Windows Codex login')
		toast('Copied Windows Codex login into ' + inst.label, 'ok')
		H.refreshHarness(activeMid).catch(() => {})
	}
	const startAuth = async (inst) => {
		const v = unwrap(await H.authProvider(activeMid, { action: 'start', instanceId: inst.id }), 'Could not start sign-in')
		if (v.status === 'done') {
			toast('Signed in to ' + inst.label, 'ok')
			H.refreshHarness(activeMid).catch(() => {})
			return
		}
		setAuthFlow({ instanceId: inst.id, label: inst.label, authId: v.authId, mode: v.mode || 'code', url: v.url, deviceCode: v.deviceCode || null, status: v.status, output: v.output || '', code: '' })
	}
	const copyCode = async (code) => {
		try { await navigator.clipboard.writeText(code); toast('Copied device code ' + code, 'ok') } catch { toast('Copy failed — select code manually', 'error') }
	}
	// Poll authStatus: for device auth keep polling until completed; for code auth poll while waiting for URL
	useEffect(() => {
		if (!authFlow || !authFlow.authId || authFlow.status !== 'pending') return
		if (authFlow.mode !== 'device' && authFlow.url) return
		const t = setInterval(async () => {
			try {
				const r = await H.authProvider(activeMid, { action: 'status', authId: authFlow.authId })
				const v = (r && r.value) || r || {}
				if (v.status === 'done') {
					toast('Signed in to ' + authFlow.label, 'ok')
					setAuthFlow(null)
					H.refreshHarness(activeMid).catch(() => {})
					return
				}
				setAuthFlow((a) => (a && a.authId === authFlow.authId ? { ...a, url: v.url || a.url, deviceCode: v.deviceCode || a.deviceCode, status: v.status || a.status, output: v.output || a.output } : a))
				if (v.status === 'failed') toast('Sign-in failed — see output below', 'error')
			} catch {}
		}, 1800)
		return () => clearInterval(t)
	}, [authFlow && authFlow.authId, authFlow && authFlow.mode, authFlow && authFlow.url, authFlow && authFlow.status, activeMid])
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
				<${ProviderIcon} driver="codex" size=${18} />
				<div class="grow">
					<strong>Codex CLI (<code>@openai/codex</code>)</strong>
					<div class="muted sm">${managedCodex
						? 'Managed v' + managedCodex.version + ' (' + managedCodex.bin + ')'
						: nativeCodex
							? 'Detected ' + (nativeCodex.version || 'installed') + ' (' + nativeCodex.binary + ') — click to install or update managed @openai/codex (' + ((doc && doc.codexTarget) || 'auto') + ').'
							: 'One-click SHA-512 verified @openai/codex install (' + ((doc && doc.codexTarget) || 'auto') + ') into ~/.dsh/fleet/managed/codex — works on macOS, Linux, and Windows with no npm or Homebrew needed.'}</div>
				</div>
				<${AsyncButton} size="sm" kind=${(managedCodex || nativeCodex) ? 'default' : 'primary'} icon="download" disabled=${!online || ro} onClick=${() => installCodex('')}>${managedCodex ? 'Update managed Codex' : nativeCodex ? 'Install managed Codex' : 'Install Codex'}</${AsyncButton}>
			</div>
			${isWin && (wslDistros.length > 0 ? html`<div class="row wrap" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)">
				<span class="grow muted sm"><strong>WSL Codex:</strong> Install verified Linux Codex CLI inside WSL and add a WSL plan (${wslDistros.length} distro${wslDistros.length === 1 ? '' : 's'} detected).</span>
				<select class="input sm" style="width:auto" value=${activeWsl} onChange=${(e) => setWslPick(e.currentTarget.value)} aria-label="WSL distro">
					${wslDistros.map((d) => html`<option key=${d} value=${d}>${d}</option>`)}
				</select>
				<${AsyncButton} size="sm" kind="default" icon="download" disabled=${!online || ro} onClick=${() => installCodex(activeWsl)}>Install in WSL</${AsyncButton}>
			</div>` : html`<div class="muted sm" style="margin-top:10px;padding-top:10px;border-top:1px solid var(--border)"><strong>WSL Codex:</strong> No WSL distros detected yet. Run <code>wsl --install</code> on this PC, then click <strong>Rescan</strong> to install and run Codex inside WSL.</div>`)}
		</div>

		<div class="card" style="margin-bottom:14px">
			<div class="row wrap">
				<${ProviderIcon} driver="antigravity" size=${18} />
				<div class="grow">
					<strong>Managed Antigravity CLI (t3code official manifest)</strong>
					<div class="muted sm">${managedAgy ? 'Installed v' + managedAgy.version + ' (' + managedAgy.bin + ')' : 'Downloads SHA-512 verified Google Antigravity CLI (' + ((doc && doc.target) || 'auto') + ') into ~/.dsh/fleet/managed/antigravity — handy on Windows / Linux workstations.'}</div>
				</div>
				<${AsyncButton} size="sm" kind=${managedAgy ? 'default' : 'primary'} icon="download" disabled=${!online || ro} onClick=${installAgy}>${managedAgy ? 'Update managed agy' : 'Install managed agy'}</${AsyncButton}>
			</div>
		</div>

		${authFlow && html`<div class="card" style="margin-bottom:14px;border-color:var(--accent)">
			<div class="row" style="margin-bottom:8px"><strong>Sign in · ${authFlow.label}</strong><span class="grow"></span><${Tag}>${authFlow.status}</${Tag}><${Button} size="sm" kind="ghost" icon="x" onClick=${closeAuth} /></div>
			${authFlow.mode === 'device' ? html`
				${authFlow.url ? html`<div class="row wrap" style="margin-bottom:8px;gap:10px">
					<a class="btn btn-primary btn-sm" href=${authFlow.url} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size=${13} />Open OpenAI sign-in</a>
					${authFlow.deviceCode && html`<code style="font-size:15px;font-weight:700;letter-spacing:1.5px;padding:4px 10px;border-radius:6px;background:var(--surface-2);border:1px solid var(--border)">${authFlow.deviceCode}</code>
					<${Button} size="sm" kind="ghost" icon="copy" onClick=${() => copyCode(authFlow.deviceCode)}>Copy code</${Button}>`}
					<span class="muted sm">Enter the code in your browser — completes automatically.</span>
				</div>` : authFlow.status === 'pending' && html`<div class="muted sm" style="margin-bottom:8px">Starting Codex device sign-in…</div>`}
			` : html`
				${authFlow.url ? html`<div class="row wrap" style="margin-bottom:8px"><a class="btn btn-primary btn-sm" href=${authFlow.url} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size=${13} />Open sign-in</a><span class="muted sm mono ellipsis">${authFlow.url}</span></div>` : authFlow.status === 'pending' && html`<div class="muted sm" style="margin-bottom:8px">Starting sign-in (first launch on Windows can take ~20–40s to unpack)…</div>`}
				<div class="row wrap">
					<input class="input sm grow" placeholder="Paste temporary code or localhost redirect URL from browser…" value=${authFlow.code} onInput=${(e) => setAuthFlow((a) => ({ ...a, code: e.currentTarget.value }))} />
					<${AsyncButton} size="sm" kind="primary" disabled=${!authFlow.code.trim()} onClick=${submitAuth}>Complete sign-in</${AsyncButton}>
				</div>
			`}
			${authFlow.output && html`<pre class="pre sm" style="margin-top:8px;max-height:120px">${authFlow.output}</pre>`}
		</div>`}

		${editing && html`<div class="card" style="margin-bottom:14px">
			<h3 style="margin:0 0 10px">${editing.id ? 'Edit plan · ' + editing.label : 'Add provider plan'}</h3>
			<div class="grid-2">
				<${Field} label="Harness"><select class="input" value=${editing.driver} onChange=${(e) => {
					const drv = e.currentTarget.value
					setEditing({
						...editing,
						driver: drv,
						authMethod: drv === 'antigravity' ? (editing.authMethod || 'google') : '',
						wslDistro: drv === 'codex' ? (editing.wslDistro || '') : '',
						permissionMode: drv === 'codex' ? 'workspace-write' : drv === 'antigravity' ? 'auto' : 'default',
						label: editing.id ? editing.label : (H.driverLabel(drv) + ' (Plan ' + (items.filter((x) => x.driver === drv).length + 1) + ')'),
					})
				}}>${DRIVERS.map(([k, l]) => html`<option key=${k} value=${k}>${l}</option>`)}</select></${Field}>
				<${Field} label="Plan label"><input class="input" value=${editing.label} onInput=${(e) => setEditing({ ...editing, label: e.currentTarget.value })} placeholder="e.g. Codex Personal" /></${Field}>
				${editing.driver === 'codex' && isWin && html`<${Field} label="Runtime" hint="Run Codex natively on Windows or inside WSL"><select class="input" value=${editing.wslDistro || ''} onChange=${(e) => setEditing({ ...editing, wslDistro: e.currentTarget.value })}>
					<option value="">Native Windows (Codex Desktop / CLI)</option>
					<option value="default">WSL (default distro)</option>
					${wslDistros.map((d) => html`<option key=${d} value=${d}>WSL · ${d}</option>`)}
				</select></${Field}>`}
				<${Field} label="Data / config directory" hint=${editing.driver === 'antigravity' ? 'GEMINI_HOME (isolates Google account)' : editing.driver === 'codex' ? (editing.wslDistro ? 'WSL CODEX_HOME (default ~/.codex inside WSL)' : 'CODEX_HOME (share across plans for shadowHome)') : editing.driver === 'claude' ? 'CLAUDE_CONFIG_DIR (isolates Claude login)' : 'Optional profile dir'}><input class="input mono" value=${editing.dataDir || ''} onInput=${(e) => setEditing({ ...editing, dataDir: e.currentTarget.value })} placeholder=${editing.driver === 'claude' ? '~/.claude_work' : editing.driver === 'codex' ? '~/.codex' : '~/.dsh/fleet/providers/' + editing.driver + '-2'} /></${Field}>
				${editing.driver === 'codex' && !editing.wslDistro && html`<${Field} label="Shadow home (lossless mid-thread plan switch)" hint="Separate dir holding auth.json while sharing CODEX_HOME"><input class="input mono" value=${editing.shadowHome || ''} onInput=${(e) => setEditing({ ...editing, shadowHome: e.currentTarget.value })} placeholder="~/.codex_personal" /></${Field}>`}
				${editing.driver === 'antigravity' && html`<${Field} label="Sign-in method"><select class="input" value=${editing.authMethod || 'google'} onChange=${(e) => setEditing({ ...editing, authMethod: e.currentTarget.value })}><option value="google">Google account (OAuth)</option><option value="enterprise">Gemini Enterprise</option><option value="api_key">Gemini API key</option><option value="vertex">Vertex AI</option></select></${Field}>`}
				<${Field} label="Custom binary path" hint=${editing.wslDistro ? 'Optional Linux path inside WSL (leave blank to auto-detect)' : 'Leave blank to use PATH, Codex Desktop, or managed binary'}><input class="input mono" value=${editing.binaryPath || ''} onInput=${(e) => setEditing({ ...editing, binaryPath: e.currentTarget.value })} placeholder="Auto-detect" /></${Field}>
				<${Field} label="API key (host-only 0600)" hint=${editing.hasApiKey ? 'Stored on host — leave blank to keep' : 'Optional; stored strictly on this machine'}><input class="input mono" type="password" value=${editing.apiKey || ''} onInput=${(e) => setEditing({ ...editing, apiKey: e.currentTarget.value })} placeholder=${editing.hasApiKey ? '•••••••• (saved on host)' : 'Optional'} /></${Field}>
				<${Field} label="Default model"><input class="input mono" value=${editing.defaultModel || ''} onInput=${(e) => setEditing({ ...editing, defaultModel: e.currentTarget.value })} placeholder="Optional" /></${Field}>
			</div>
			<div class="row end" style="margin-top:10px">
				<${Button} size="sm" kind="ghost" onClick=${() => setEditing(null)}>Cancel</${Button}>
				<${AsyncButton} size="sm" kind="primary" disabled=${!editing.label.trim()} onClick=${saveDraft}>Save plan</${AsyncButton}>
			</div>
		</div>`}

		<${Section} title=${'Configured plans on ' + ((m && m.label) || activeMid)} count=${items.length}>
			${!items.length ? html`<${Empty} icon="sparkle" title="No external harness plans configured">DSH is always primary. Click "Install Codex", "Install managed agy", or "Add plan" above to configure external harnesses on this machine.</${Empty}>`
			: html`<div class="card flush">${items.map((inst) => html`<div key=${inst.id} class="prov-row">
				<${ProviderIcon} driver=${inst.driver} size=${18} />
				<div class="prov-main">
					<div class="row wrap">
						<strong>${inst.label}</strong>
						<${Tag}>${H.driverLabel(inst.driver)}</${Tag}>
						${inst.wslDistro && html`<${Tag} tone="accent">WSL · ${inst.wslResolvedDistro || inst.wslDistro}</${Tag}>`}
						${inst.installed ? html`<${Tag} tone="ok">${inst.version || 'installed'}${inst.binarySource === 'managed' ? ' · managed' : ''}</${Tag}>` : html`<${Tag} tone="err">not installed</${Tag}>`}
						${inst.loggedIn ? html`<${Tag} tone="accent">${inst.accountHint || 'signed in'}</${Tag}>` : html`<${Tag} tone="warn">sign in needed</${Tag}>`}
						${inst.quota && inst.quota.limited && html`<${Tag} tone="err">limited</${Tag}>`}
					</div>
					<div class="muted sm mono">id=${inst.id}${inst.binary ? ' · ' + inst.binary : ''}${inst.dataDir ? ' · dir=' + inst.dataDir : ''}${inst.shadowHome ? ' · shadow=' + inst.shadowHome : ''}${inst.models && inst.models.length ? ' · ' + inst.models.length + ' models' : ''}</div>
				</div>
				<div class="row">
					${inst.driver === 'codex' && inst.wslDistro && inst.installed && !inst.loggedIn && winCodexLoggedIn && html`<${AsyncButton} size="sm" kind="default" icon="copy" disabled=${!online || ro} onClick=${() => syncWinLogin(inst)}>Copy Windows login</${AsyncButton}>`}
					${['antigravity', 'codex', 'claude'].includes(inst.driver) && inst.installed && html`<${AsyncButton} size="sm" kind=${inst.loggedIn ? 'ghost' : 'primary'} icon="key" disabled=${!online || ro} onClick=${() => startAuth(inst)}>Sign in</${AsyncButton}>`}
					<${Button} size="sm" kind="ghost" icon="pencil" disabled=${!online || ro} onClick=${() => startEdit(inst)} />
					<${AsyncButton} size="sm" kind="ghost" icon="trash" disabled=${!online || ro} onClick=${() => removeInst(inst)} />
				</div>
			</div>`)}</div>`}
		</${Section}>
	</div>`
}
