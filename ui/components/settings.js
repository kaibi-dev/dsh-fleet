// Settings: machines (enrollment), MCP tokens, hub settings, Cursor key, audit log, appearance.
import { html, useState, useEffect } from '../lib/html.js'
import { useStore, setTheme, confirmAsk, toast } from '../lib/store.js'
import * as A from '../lib/actions.js'
import { href } from '../lib/router.js'
import { notifyPermission, requestNotify, notifySupported } from '../lib/notify.js'
import { Icon, Tag, Button, AsyncButton, Empty, Field, Toggle, Section, CodeBlock, MachineDot, Loading, ErrorBox, PlatformIcon, Pill, useNow } from './ui.js'
import { cx, timeAgo, fmtTime, COLOR_CHOICES, machineColor, platformLabel, truncate } from '../lib/util.js'
import { meName } from './shell.js'
import { PricingSettings } from './pricing-settings.js'
import { SpotifySettings } from './spotify.js'
import { YouTubeSettings } from './youtube.js'
import { TwitterSettings } from './twitter.js'
import { ProvidersSettings } from './providers-settings.js'
import { McpSettings } from './mcp-settings.js'
import { linkGithubToken, importGhAccounts, unlinkGithubAccount, setGithubOwners, setGithubOrder, refreshRepos } from '../lib/repos.js'
import { linkClickup, saveClickup, unlinkClickup, refreshClickup, statusTone } from '../lib/clickup.js'

const TABS = [
	['machines', 'Machines', 'server'],
	['providers', 'Providers', 'sparkle'],
	['github', 'GitHub', 'git'],
	['clickup', 'ClickUp', 'checkAll'],
	['mcp', 'MCP', 'key'],
	['hub', 'Hub', 'sliders'],
	['pricing', 'Pricing', 'coins'],
	['cursor', 'Cursor', 'pointer'],
	['grok', 'Grok Bot', 'bot'],
	['spotify', 'Spotify', 'music'],
	['youtube', 'YouTube', 'youtube'],
	['twitter', 'X (Twitter)', 'xLogo'],
	['audit', 'Audit log', 'list'],
	['appearance', 'You & appearance', 'user'],
]

export function SettingsPage({ tab }) {
	const t = TABS.some((x) => x[0] === tab) ? tab : 'machines'
	return html`<div class="page">
		<div class="page-h"><h1>Settings</h1></div>
		<div class="tabs">${TABS.map(([id, label, icon]) => html`<a key=${id} class=${cx('tab', t === id && 'on')} href=${href.settings(id)}><${Icon} name=${icon} size=${14} />${label}</a>`)}</div>
		<div class="tab-body">
			${t === 'machines' && html`<${Machines} />`}
			${t === 'providers' && html`<${ProvidersSettings} />`}
			${t === 'github' && html`<${GithubAccounts} />`}
			${t === 'clickup' && html`<${ClickupSettings} />`}
			${t === 'mcp' && html`<${McpSettings} />`}
			${t === 'hub' && html`<${HubSettings} />`}
			${t === 'pricing' && html`<${PricingSettings} />`}
			${t === 'cursor' && html`<${CursorSettings} />`}
			${t === 'grok' && html`<${GrokSettings} />`}
			${t === 'spotify' && html`<${SpotifySettings} />`}
			${t === 'youtube' && html`<${YouTubeSettings} />`}
			${t === 'twitter' && html`<${TwitterSettings} />`}
			${t === 'audit' && html`<${Audit} />`}
			${t === 'appearance' && html`<${Appearance} />`}
		</div>
	</div>`
}

// ------------------------------------------------------------- machines

function Machines() {
	const live = useStore((s) => s.machines)
	const [list, setList] = useState(null)
	const [err, setErr] = useState(null)
	const [adding, setAdding] = useState(false)
	const [enroll, setEnroll] = useState(null) // { machine, enroll }
	useNow(30000)
	const load = () => A.listMachines().then((l) => { setList(l); setErr(null) }, setErr)
	useEffect(() => { load() }, [])
	// merge registry with live state so online/stats are fresh
	const rows = (list || []).map((m) => ({ ...m, ...(live[m.id] || {}) }))
	for (const m of Object.values(live)) if (!rows.some((r) => r.id === m.id)) rows.push(m)
	return html`<div>
		<div class="row"><p class="muted">Every DSH host runs the fleet agent, which dials out to this hub. Add a machine to get a one-line installer.</p><span class="grow"></span>
			<${Button} kind="primary" size="sm" icon="plus" onClick=${() => { setAdding(true); setEnroll(null) }}>Add machine</${Button}></div>
		${adding && html`<${AddMachine} onDone=${(r) => { setAdding(false); if (r) { setEnroll(r); load() } }} />`}
		${enroll && html`<${EnrollInfo} data=${enroll} onClose=${() => setEnroll(null)} />`}
		${err && html`<${ErrorBox} error=${err} onRetry=${load} />`}
		${!list && !err && html`<${Loading} />`}
		${list && !rows.length && html`<${Empty} icon="server" title="No machines yet">Add the Linux box, the MacBook and the Windows PC to get started.</${Empty}>`}
		<div class="stack">${rows.map((m) => html`<${MachineRow} key=${m.id} m=${m} onChanged=${load} onEnroll=${(r) => setEnroll(r)} />`)}</div>
	</div>`
}

function AddMachine({ onDone }) {
	const [label, setLabel] = useState('')
	const [readOnly, setReadOnly] = useState(false)
	const [color, setColor] = useState(COLOR_CHOICES[0])
	const [busy, setBusy] = useState(false)
	const submit = async () => {
		setBusy(true)
		try { const r = await A.addMachine({ label: label.trim(), readOnly, color }); onDone(r) } catch {} finally { setBusy(false) }
	}
	return html`<div class="card form">
		<div class="card-h"><b>Add machine</b></div>
		<${Field} label="Label"><input class="input" autoFocus value=${label} onInput=${(e) => setLabel(e.currentTarget.value)} placeholder="MacBook" onKeyDown=${(e) => e.key === 'Enter' && label.trim() && submit()} /></${Field}>
		<${Field} label="Color"><${ColorPick} value=${color} onChange=${setColor} /></${Field}>
		<${Toggle} checked=${readOnly} onChange=${setReadOnly} label="Read-only (observe only: no prompts, approvals or model changes)" />
		<div class="row end"><${Button} kind="ghost" onClick=${() => onDone(null)}>Cancel</${Button}><${Button} kind="primary" loading=${busy} disabled=${!label.trim()} onClick=${submit}>Create & get installer</${Button}></div>
	</div>`
}

function ColorPick({ value, onChange }) {
	return html`<div class="colors">${COLOR_CHOICES.map((c) => html`<button key=${c} class=${cx('swatch', value === c && 'on')} style=${{ background: c }} onClick=${() => onChange(c)} aria-label=${c}></button>`)}</div>`
}

function EnrollInfo({ data, onClose }) {
	const e = data.enroll || data
	const m = data.machine
	const [os, setOs] = useState('unix')
	return html`<div class="card enroll">
		<div class="card-h"><${Icon} name="terminal" size=${15} /><b>Enroll ${m ? m.label : 'machine'}</b><span class="grow"></span>
			${e.expiresAt && html`<span class="muted sm">code expires ${timeAgo(e.expiresAt)}</span>`}
			<${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" /></div>
		<div class="seg">
			<button class=${cx('seg-btn', os === 'unix' && 'on')} onClick=${() => setOs('unix')}><${PlatformIcon} platform="darwin" size=${13} />macOS / Linux</button>
			<button class=${cx('seg-btn', os === 'win' && 'on')} onClick=${() => setOs('win')}><${PlatformIcon} platform="win32" size=${13} />Windows</button>
			<button class=${cx('seg-btn', os === 'manual' && 'on')} onClick=${() => setOs('manual')}><${Icon} name="wrench" size=${13} />Manual</button>
		</div>
		${os === 'unix' && html`<ol class="steps">
			<li>Open <b>Terminal</b> on the Mac or Linux box (the user that runs DSH).</li>
			<li>Paste and run:<${CodeBlock} code=${e.sh || ''} wrap /></li>
			<li>The script installs the fleet agent into the DSH profile. Restart DSH Desktop (or let <code>dsh web</code> live-reload); the machine turns <b>online</b> here.</li>
		</ol>`}
		${os === 'win' && html`<ol class="steps">
			<li>Open <b>PowerShell</b> (not cmd.exe) as the user that runs DSH Desktop.</li>
			<li>Paste and run:<${CodeBlock} code=${e.ps1 || ''} wrap /></li>
			<li>Restart DSH Desktop. The machine turns <b>online</b> here.</li>
		</ol>`}
		${os === 'manual' && html`<div><p class="muted sm">For hosts that can't run the one-liner:</p><${CodeBlock} code=${e.manual || ''} wrap /></div>`}
		<p class="muted sm">The enroll code is single-use and short-lived. Use “Re-enroll” to issue a fresh one (this rotates the machine token).</p>
	</div>`
}

function MachineRow({ m, onChanged, onEnroll }) {
	const [edit, setEdit] = useState(false)
	const [label, setLabel] = useState(m.label)
	const [color, setColor] = useState(machineColor(m))
	const info = m.info || {}
	const save = async () => { await A.updateMachine(m.id, { label: label.trim(), color }); setEdit(false); onChanged() }
	return html`<div class=${cx('card mrow', !m.online && 'offline')}>
		<div class="card-h">
			<${MachineDot} machine=${m} />
			${edit ? html`<input class="input sm" value=${label} onInput=${(e) => setLabel(e.currentTarget.value)} />` : html`<b>${m.label}</b>`}
			<span class="muted sm">${info.hostname || ''}${info.platform ? ' · ' + platformLabel(info.platform) : ''}${info.dsh ? ' · ' + info.dsh.surface + ' ' + (info.dsh.version || '') : ''}</span>
			<span class="grow"></span>
			<${Pill} status=${m.online ? 'online' : 'offline'}>${m.online ? 'online' : m.lastSeenAt ? 'seen ' + timeAgo(m.lastSeenAt) : 'never connected'}</${Pill}>
		</div>
		${edit && html`<${ColorPick} value=${color} onChange=${setColor} />`}
		<div class="row wrap">
			<${Toggle} checked=${!!m.readOnly} onChange=${(v) => A.updateMachine(m.id, { readOnly: v }).then(onChanged, () => {})} label="Read-only" />
			<span class="muted sm mono">${m.id}</span>
			<span class="grow"></span>
			${edit ? html`<${Button} size="sm" kind="ghost" onClick=${() => setEdit(false)}>Cancel</${Button}><${AsyncButton} size="sm" kind="primary" disabled=${!label.trim()} onClick=${save}>Save</${AsyncButton}>`
				: html`<${Button} size="sm" kind="ghost" icon="pencil" onClick=${() => { setLabel(m.label); setColor(machineColor(m)); setEdit(true) }}>Edit</${Button}>`}
			<${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${async () => { if (!(await confirmAsk('Issue a new enroll code for ' + m.label + '? The current machine token is rotated; the agent must re-enroll.', { confirm: 'Re-enroll' }))) return; const r = await A.reenrollMachine(m.id); onEnroll({ machine: m, ...(r && r.enroll ? r : { enroll: r }) }) }}>Re-enroll</${AsyncButton}>
			<${AsyncButton} size="sm" kind="danger-ghost" icon="trash" onClick=${async () => { if (!(await confirmAsk('Delete ' + m.label + ' from the fleet? Its agent will be disconnected and must be re-enrolled. Nothing on the machine is deleted.', { confirm: 'Delete', danger: true }))) return; await A.deleteMachine(m.id); toast('Machine deleted', 'ok'); onChanged() }}>Delete</${AsyncButton}>
		</div>
	</div>`
}

// (MCP settings live in ./mcp-settings.js)

// ------------------------------------------------------------- hub settings

function useSettings() {
	const [s, setS] = useState(null)
	const [err, setErr] = useState(null)
	const load = () => A.getSettings().then((v) => { setS(v || {}); setErr(null) }, setErr)
	useEffect(() => { load() }, [])
	return [s, setS, err, load]
}

function HubSettings() {
	const [s, setS, err, load] = useSettings()
	const [form, setForm] = useState(null)
	const [newLogin, setNewLogin] = useState('')
	useEffect(() => { if (s) setForm({ allowedLogins: s.allowedLogins || [], ntfyUrl: s.ntfyUrl || '', grokCallbackBase: s.grokCallbackBase || '', notifyOn: { interaction: true, finished: false, offline: true, ...(s.notifyOn || {}) } }) }, [s])
	const hub = useStore((st) => st.hub)
	if (err) return html`<${ErrorBox} error=${err} onRetry=${load} />`
	if (!form) return html`<${Loading} />`
	const set = (p) => setForm({ ...form, ...p })
	const addLogin = () => { const v = newLogin.trim(); if (v && !form.allowedLogins.includes(v)) set({ allowedLogins: [...form.allowedLogins, v] }); setNewLogin('') }
	const save = async () => {
		if (!form.allowedLogins.length && !(await confirmAsk('No allowed logins means no browser can sign in (only bearer tokens). Save anyway?', { confirm: 'Save', danger: true }))) return
		const r = await A.saveSettings({ allowedLogins: form.allowedLogins, ntfyUrl: form.ntfyUrl.trim() || null, grokCallbackBase: form.grokCallbackBase.trim() || null, notifyOn: form.notifyOn })
		setS(r && typeof r === 'object' && !Array.isArray(r) ? { ...s, ...r } : { ...s, ...form })
		toast('Settings saved', 'ok')
	}
	return html`<div class="settings-form">
		${hub && html`<div class="kv-grid">${Object.entries(hub).filter(([, v]) => v == null || typeof v !== 'object').slice(0, 8).map(([k, v]) => html`<div key=${k}><span>${k}</span><code>${String(v)}</code></div>`)}</div>`}
		<${Section} title="Allowed tailnet logins">
			<p class="muted sm">Tailscale identities (e.g. <code>you@github</code>) allowed to use this UI.</p>
			<div class="chips">${form.allowedLogins.map((l) => html`<span class="chip" key=${l}>${l}<button class="chip-x" aria-label=${'Remove ' + l} onClick=${() => set({ allowedLogins: form.allowedLogins.filter((x) => x !== l) })}><${Icon} name="x" size=${11} /></button></span>`)}</div>
			<div class="row"><input class="input" placeholder="login@provider" value=${newLogin} onInput=${(e) => setNewLogin(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); addLogin() } }} /><${Button} size="sm" icon="plus" onClick=${addLogin} disabled=${!newLogin.trim()}>Add</${Button}></div>
		</${Section}>
		<${Section} title="Notifications">
			<${Field} label="ntfy URL" hint="Push notifications via ntfy (e.g. https://ntfy.sh/your-topic). Leave empty to disable."><input class="input mono" value=${form.ntfyUrl} onInput=${(e) => set({ ntfyUrl: e.currentTarget.value })} placeholder="https://ntfy.sh/…" /></${Field}>
			<div class="stack sm">
				<${Toggle} checked=${form.notifyOn.interaction} onChange=${(v) => set({ notifyOn: { ...form.notifyOn, interaction: v } })} label="Approval or question waiting" />
				<${Toggle} checked=${form.notifyOn.finished} onChange=${(v) => set({ notifyOn: { ...form.notifyOn, finished: v } })} label="Session finished a turn" />
				<${Toggle} checked=${form.notifyOn.offline} onChange=${(v) => set({ notifyOn: { ...form.notifyOn, offline: v } })} label="Machine went offline" />
			</div>
		</${Section}>
		<${Section} title="Grok callback">
			<${Field} label="Callback base URL" hint="Public base URL Grok Bot calls back to (/hooks/grok/{taskId}). Must be an explicitly funneled path; leave empty for manual completion only."><input class="input mono" value=${form.grokCallbackBase} onInput=${(e) => set({ grokCallbackBase: e.currentTarget.value })} placeholder="https://…" /></${Field}>
		</${Section}>
		<div class="row end sticky-save"><${Button} kind="ghost" onClick=${load}>Revert</${Button}><${AsyncButton} kind="primary" onClick=${save}>Save settings</${AsyncButton}></div>
	</div>`
}

function CursorSettings() {
	const [s, setS, err, load] = useSettings()
	const [key, setKey] = useState('')
	const cloud = useStore((st) => st.cursor.cloud)
	if (err) return html`<${ErrorBox} error=${err} onRetry=${load} />`
	if (!s) return html`<${Loading} />`
	const hint = s.cursorApiKeyHint
	return html`<div class="settings-form">
		<${Section} title="Cursor Cloud Agents API key">
			<p class="muted sm">Create a key in the <a href="https://cursor.com/dashboard/api" target="_blank" rel="noopener noreferrer">Cursor dashboard → API Keys <${Icon} name="external" size=${11} /></a>. The hub stores it write-only and uses it to list and drive cloud agents — including the ones Grok Bot spawns in the same account.</p>
			<div class="kv"><span>Current key</span><code>${hint || 'not set'}</code>${cloud.error && html`<span class="tag err">${truncate(cloud.error, 80)}</span>`}</div>
			<div class="row">
				<input class="input mono" type="password" autocomplete="off" placeholder=${hint ? 'Paste a new key to replace ' + hint : 'key_…'} value=${key} onInput=${(e) => setKey(e.currentTarget.value)} />
				<${AsyncButton} kind="primary" disabled=${!key.trim()} onClick=${async () => { const r = await A.saveSettings({ cursorApiKey: key.trim() }); setKey(''); setS({ ...s, ...(r || {}), cursorApiKeyHint: (r && r.cursorApiKeyHint) || '••••' + key.trim().slice(-4) }); toast('Cursor API key saved', 'ok'); setTimeout(A.loadCloudAgents, 1500) }}>Save key</${AsyncButton}>
				${hint && html`<${AsyncButton} kind="danger-ghost" onClick=${async () => { if (!(await confirmAsk('Remove the Cursor API key? Cloud agents will no longer be listed.', { confirm: 'Remove', danger: true }))) return; await A.saveSettings({ cursorApiKey: '' }); setS({ ...s, cursorApiKeyHint: null }) }}>Remove</${AsyncButton}>`}
			</div>
		</${Section}>
		<${Section} title="Local Cursor CLI">
			<p class="muted sm">Per-machine Cursor chats use each machine's own <code>cursor-agent</code> CLI and its login — no key needed here. Machines without the CLI simply don't show Cursor chats.</p>
		</${Section}>
	</div>`
}

// ------------------------------------------------------------- audit

function Audit() {
	const [list, setList] = useState(null)
	const [err, setErr] = useState(null)
	const [q, setQ] = useState('')
	const machines = useStore((s) => s.machines)
	const load = () => A.listAudit(200).then((l) => { setList(l); setErr(null) }, setErr)
	useEffect(() => { load() }, [])
	const term = q.trim().toLowerCase()
	const rows = (list || []).filter((r) => !term || JSON.stringify(r).toLowerCase().includes(term))
	return html`<div>
		<div class="row"><input class="input" placeholder="Filter…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} /><${Button} size="sm" kind="ghost" icon="refresh" onClick=${load}>Refresh</${Button}></div>
		${err && html`<${ErrorBox} error=${err} onRetry=${load} />`}
		${!list && !err && html`<${Loading} />`}
		${list && !rows.length && html`<${Empty} icon="list" title="No audit entries">Write actions (prompts, approvals, model changes, enrollments) are recorded here.</${Empty}>`}
		${rows.length > 0 && html`<div class="table-wrap"><table class="table audit">
			<thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Machine</th><th>Session</th><th>Detail</th></tr></thead>
			<tbody>${rows.map((r) => html`<tr key=${r.id}>
				<td class="nowrap muted" title=${new Date(r.at).toLocaleString()}>${fmtTime(r.at)}</td>
				<td class="nowrap">${r.actor}</td>
				<td class="nowrap"><code>${r.action}</code></td>
				<td class="nowrap">${r.machineId ? html`<span class="row-inline"><${MachineDot} machine=${machines[r.machineId] || { id: r.machineId }} />${(machines[r.machineId] && machines[r.machineId].label) || r.machineId}</span>` : ''}</td>
				<td class="nowrap">${r.sessionId && r.machineId ? html`<a href=${href.session(r.machineId, r.sessionId)} class="mono">${r.sessionId.slice(0, 16)}…</a>` : ''}</td>
				<td class="detail" title=${r.detail || ''}>${truncate(r.detail || '', 140)}</td>
			</tr>`)}</tbody>
		</table></div>`}
	</div>`
}

// ------------------------------------------------------------- appearance

function Appearance() {
	const me = useStore((s) => s.me)
	const theme = useStore((s) => s.ui.theme)
	const [perm, setPerm] = useState(notifyPermission())
	return html`<div class="settings-form">
		<${Section} title="Signed in as">
			<div class="kv"><span>Identity</span><b>${meName(me)}</b></div>
			${me && typeof me === 'object' && html`<div class="kv-grid">${Object.entries(me).filter(([, v]) => v == null || typeof v !== 'object').map(([k, v]) => html`<div key=${k}><span>${k}</span><code>${String(v)}</code></div>`)}</div>`}
		</${Section}>
		<${Section} title="Theme">
			<div class="seg">${['dark', 'light'].map((t) => html`<button class=${cx('seg-btn', theme === t && 'on')} onClick=${() => setTheme(t)}><${Icon} name=${t === 'dark' ? 'moon' : 'sun'} size=${13} />${t}</button>`)}</div>
		</${Section}>
		<${Section} title="Browser notifications">
			<p class="muted sm">Get a notification when an agent asks for approval or has a question.${!window.isSecureContext ? ' Requires HTTPS (use the tailnet URL).' : ''}</p>
			<div class="row">
				<span class=${cx('tag', perm === 'granted' ? 'ok' : perm === 'denied' ? 'err' : 'subtle')}>${perm}</span>
				${notifySupported() && perm !== 'granted' && html`<${AsyncButton} icon="bell" disabled=${perm === 'denied'} onClick=${async () => setPerm(await requestNotify())}>Enable notifications</${AsyncButton}>`}
				${perm === 'granted' && html`<${Button} size="sm" kind="ghost" onClick=${() => { try { new Notification('DSH Fleet', { body: 'Notifications are working.' }) } catch {} }}>Send test</${Button}>`}
				${perm === 'denied' && html`<span class="muted sm">Blocked — allow notifications for this site in your browser settings.</span>`}
			</div>
		</${Section}>
		<${Section} title="Keyboard shortcuts">
			<div class="shortcuts">
				${[['/', 'Focus search'], ['n', 'New session'], ['g i', 'Inbox'], ['g o', 'Overview'], ['g g', 'Grok Bots'], ['g c', 'Cursor cloud agents'], ['g s', 'Settings'], ['c', 'Focus composer'], ['Esc', 'Close dialog / menu'], ['Enter', 'Send (Shift+Enter: newline)'], ['⌘/Ctrl+Enter', 'Send from any field']].map(([k, d]) => html`<div key=${k}><kbd>${k}</kbd><span>${d}</span></div>`)}
			</div>
		</${Section}>
	</div>`
}

// ---------------------------------------------------------------- GitHub accounts

function GithubAccounts() {
	const github = useStore((s) => s.github)
	const accounts = github.accounts || []
	const ghRepos = github.repos || {}
	const [token, setToken] = useState('')
	const [busy, setBusy] = useState(false)
	useNow(30000)
	const link = async () => {
		if (!token.trim()) return
		setBusy(true)
		try { const r = await linkGithubToken(token.trim()); setToken(''); toast('Linked GitHub account ' + r.login, 'ok') } catch {} finally { setBusy(false) }
	}
	const move = (i, d) => { const ids = accounts.map((a) => a.id); const j = i + d; if (j < 0 || j >= ids.length) return; [ids[i], ids[j]] = [ids[j], ids[i]]; setGithubOrder(ids).catch(() => {}) }
	const missing = Object.entries(ghRepos).filter(([, v]) => v && v.needsAccount).map(([k]) => k)
	return html`<div>
		<p class="muted">The hub polls GitHub for every repository your machines have checked out: new commits on tracked branches, open pull requests and CI status. Link one account per GitHub identity (for example work and personal). Each repository uses the first account here that can see it; set <b>owners</b> to route an organisation to a specific account. Tokens stay in the hub's database and are never sent to the browser.</p>
		<div class="card form">
			<div class="card-h"><b>Link an account</b></div>
			<div class="card-b">
				<div class="row wrap">
					<${AsyncButton} kind="primary" size="sm" icon="download" onClick=${async () => { const r = await importGhAccounts(); toast(r.imported.length ? 'Linked ' + r.imported.join(', ') + ' from gh' : 'gh has no logged-in accounts', r.imported.length ? 'ok' : 'warn'); if (r.failed && r.failed.length) toast('Could not import ' + r.failed.join(', '), 'warn') }}>Import from gh CLI on the hub</${AsyncButton}>
					<span class="muted sm">uses every account <code>gh auth status</code> lists on the hub host</span>
				</div>
				<div class="row wrap">
					<input class="input sm mono" type="password" autocomplete="off" spellcheck="false" placeholder="or paste a token: github_pat_… / ghp_…" value=${token} onInput=${(e) => setToken(e.currentTarget.value)} onKeyDown=${(e) => e.key === 'Enter' && link()} />
					<${Button} size="sm" loading=${busy} disabled=${!token.trim()} onClick=${link}>Link token</${Button}>
				</div>
				<div class="field-hint">Fine-grained token: Contents, Metadata, Pull requests, Checks and Commit statuses (read-only), for the repositories you want. A classic token needs the <code>repo</code> scope for private repositories.</div>
			</div>
		</div>
		${missing.length > 0 && html`<div class="notice warn"><${Icon} name="lock" size=${14} /><span>Not visible to any linked account: ${missing.join(', ')}</span></div>`}
		${!accounts.length ? html`<${Empty} icon="git" title="No GitHub accounts linked">Public repositories are still checked every 10 minutes without an account.</${Empty}>` : html`<div class="stack">${accounts.map((a, i) => html`<${GithubAccountRow} key=${a.id} a=${a} first=${i === 0} last=${i === accounts.length - 1} onUp=${() => move(i, -1)} onDown=${() => move(i, 1)} />`)}</div>`}
		<div class="row"><span class="muted sm">${github.checkedAt ? 'Last GitHub check ' + timeAgo(github.checkedAt) : 'GitHub not checked yet'}</span><span class="grow"></span><${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${() => refreshRepos()}>Check now</${AsyncButton}></div>
	</div>`
}

function GithubAccountRow({ a, first, last, onUp, onDown }) {
	const [owners, setOwners] = useState((a.owners || []).join(', '))
	const dirty = owners.split(/[\s,]+/).filter(Boolean).join(',') !== (a.owners || []).join(',')
	const reset = a.rateReset ? new Date(a.rateReset * 1000) : null
	return html`<div class="card">
		<div class="gh-acct">
			<img class="gh-avatar" alt="" src=${'https://github.com/' + encodeURIComponent(a.login) + '.png?size=64'} referrerpolicy="no-referrer" loading="lazy" />
			<span class="gh-acct-main">
				<span class="gh-acct-login">${a.login} ${first && html`<${Tag} tone="accent">tried first</${Tag}>`}</span>
				<span class="muted sm">${a.repoCount} repositor${a.repoCount === 1 ? 'y' : 'ies'} · ${a.source === 'gh' ? 'from gh CLI' : 'token'} <span class="mono">${a.tokenHint}</span>${a.scopes ? ' · scopes: ' + a.scopes : ''}${a.rateRemaining != null ? ' · API ' + a.rateRemaining + '/' + a.rateLimit + (reset ? ' (resets ' + fmtTime(reset.getTime()) + ')' : '') : ''}</span>
				${a.lastError && html`<span class="err-text">${a.lastError}</span>`}
			</span>
			<${Button} size="sm" kind="ghost" icon="arrowUp" title="Try earlier" disabled=${first} onClick=${onUp} />
			<${Button} size="sm" kind="ghost" icon="chevD" title="Try later" disabled=${last} onClick=${onDown} />
			<${AsyncButton} size="sm" kind="danger-ghost" icon="trash" title="Unlink" onClick=${async () => { if (await confirmAsk('Unlink GitHub account ' + a.login + '? Its token is deleted from the hub.', { danger: true, confirm: 'Unlink' })) await unlinkGithubAccount(a.id) }} />
		</div>
		<div class="gh-owners">
			<span class="muted sm">Owners routed here</span>
			<input class="input xs" style=${{ maxWidth: '320px', width: '100%' }} placeholder="e.g. my-org, my-user (optional)" value=${owners} onInput=${(e) => setOwners(e.currentTarget.value)} />
			${dirty && html`<${AsyncButton} size="sm" onClick=${() => setGithubOwners(a.id, owners.split(/[\s,]+/).filter(Boolean))}>Save</${AsyncButton}>`}
		</div>
	</div>`
}

// ---------------------------------------------------------------- ClickUp

function ClickupSettings() {
	const cu = useStore((s) => s.clickup)
	const [token, setToken] = useState('')
	const [prefixes, setPrefixes] = useState((cu.taskPrefixes || []).join(', '))
	const [teamId, setTeamId] = useState(cu.teamId || '')
	const [busy, setBusy] = useState(false)
	useNow(30000)
	const prefixKey = (cu.taskPrefixes || []).join(',')
	useEffect(() => {
		setPrefixes((cu.taskPrefixes || []).join(', '))
		setTeamId(cu.teamId || '')
	}, [cu.teamId, prefixKey])
	const list = () => prefixes.split(/[\s,]+/).filter(Boolean)
	const link = async () => {
		if (!token.trim()) return
		setBusy(true)
		try { const r = await linkClickup(token.trim(), list()); toast('Linked ClickUp' + (r && r.team && r.team.name ? ' workspace ' + r.team.name : ''), 'ok'); setToken('') } catch {} finally { setBusy(false) }
	}
	const save = async () => {
		const t = (cu.teams || []).find((x) => x.id === teamId)
		try { await saveClickup({ teamId, teamName: t ? t.name : undefined, prefixes: list() }); toast('ClickUp settings saved', 'ok') } catch {}
	}
	const tasks = Object.values(cu.tasks || {}).filter((t) => t && t.found)
	return html`<div class="settings-form">
		<${Section} title="Linked ClickUp workspace">
			<p class="muted sm">Pull requests (and local branch names) that mention a ClickUp task ID show that task beside the repository. ClickUp's own GitHub integration accepts <code>${'CU-<id>'}</code>, <code>${'#<id>'}</code> and custom task IDs in the PR title, description or branch.</p>
			<div class="kv"><span>Status</span><span>${cu.configured ? html`<b>${cu.teamName || cu.teamId}</b> <span class="muted sm mono">${cu.tokenHint || ''}</span>` : html`<span class="muted">not linked</span>`}</span></div>
			${cu.error && html`<div class="notice warn"><${Icon} name="alert" size=${14} /><span>${cu.error}</span></div>`}
			<div class="row wrap">
				<input class="input sm mono" type="password" autocomplete="off" spellcheck="false" placeholder=${cu.configured ? 'Paste a new token to replace ' + (cu.tokenHint || '') : 'pk_…'} value=${token} onInput=${(e) => setToken(e.currentTarget.value)} onKeyDown=${(e) => e.key === 'Enter' && link()} />
				<${AsyncButton} kind="primary" size="sm" loading=${busy} disabled=${!token.trim()} onClick=${link}>${cu.configured ? 'Replace token' : 'Link ClickUp'}</${AsyncButton}>
				${cu.configured && html`<${AsyncButton} kind="danger-ghost" size="sm" icon="trash" onClick=${async () => { if (await confirmAsk('Unlink ClickUp? The token is deleted from the hub; linked task chips disappear.', { confirm: 'Unlink', danger: true })) { await unlinkClickup(); toast('ClickUp unlinked', 'ok') } }}>Unlink</${AsyncButton}>`}
			</div>
			<div class="field-hint">Create a token in ClickUp → Settings → Apps → API Token. The hub stores it write-only; the browser only sees the hint.</div>
		</${Section}>
		${cu.configured && html`<${Section} title="Workspace and task IDs">
			<${Field} label="Workspace">
				<select class="input" value=${teamId} onChange=${(e) => setTeamId(e.currentTarget.value)}>
					${!(cu.teams || []).some((x) => x.id === teamId) && html`<option value="">Choose a workspace…</option>`}
					${(cu.teams || []).map((x) => html`<option key=${x.id} value=${x.id}>${x.name} (#${x.id})</option>`)}
				</select>
			</${Field}>
			<${Field} label="Custom task ID prefixes" hint="Comma-separated prefixes (for example PROJ, ENG), 1–12 letters or digits. CU- and #-style IDs are always detected.">
				<input class="input mono" value=${prefixes} onInput=${(e) => setPrefixes(e.currentTarget.value)} placeholder="PROJ, ENG" />
			</${Field}>
			<div class="row end"><${AsyncButton} kind="primary" onClick=${save}>Save</${AsyncButton}></div>
		</${Section}>
		<${Section} title="Linked tasks" count=${tasks.length}>
			<div class="row"><span class="muted sm">${cu.checkedAt ? 'Checked ' + timeAgo(cu.checkedAt) : 'Not checked yet'}${tasks.length ? ' · ' + tasks.length + ' task' + (tasks.length === 1 ? '' : 's') + ' linked to open PRs and branches' : ''}</span><span class="grow"></span><${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${() => refreshClickup().then(() => toast('Checking ClickUp…'))}>Check now</${AsyncButton}></div>
			${tasks.length > 0 && html`<div class="cu-tasks">${tasks.slice(0, 12).map((t) => html`<a key=${t.ref} class=${cx('cu-task', 'tone-' + statusTone(t))} href=${t.url} target="_blank" rel="noopener noreferrer">
				<span class="cu-dot" style=${{ background: (t.status && t.status.color) || undefined }}></span>
				<span class="mono sm">${t.ref}</span>
				<span class="ellipsis">${t.name}</span>
				<span class="tag tone-${statusTone(t)}">${(t.status && t.status.name) || '—'}</span>
				<span class="muted sm ellipsis">${(t.list && t.list.name) || ''}</span>
			</a>`)}</div>`}
		</${Section}>`}
	</div>`
}

// ------------------------------------------------------------- grok bot

function GrokSettings() {
	const [doc, setDoc] = useState(null)
	const [err, setErr] = useState(null)
	const [json, setJson] = useState('')
	const [busy, setBusy] = useState(false)
	const [showPaste, setShowPaste] = useState(false)
	useNow(30000)
	const load = () => A.grokDoc().then((d) => { setDoc(d || {}); setErr(null) }, setErr)
	useEffect(() => { load(); const t = setInterval(load, 20000); return () => clearInterval(t) }, [])
	if (err) return html`<${ErrorBox} error=${err} onRetry=${load} />`
	if (!doc) return html`<${Loading} />`
	const acc = doc.account || {}
	const expires = Number(doc.tokenExpiresAt || 0)
	const soon = expires && expires - Date.now() < 7 * 86400000
	const set = async (fn) => { setBusy(true); try { const d = await fn(); if (d && d.configured !== undefined) setDoc(d) } finally { setBusy(false) } }
	return html`<div class="settings-form">
		<${Section} title="Grok Bot account">
			<p class="muted sm">The fleet talks to the <b>Grok Bot</b> desktop backend directly (the same Connect API the app uses) with the app's exported credentials, so every Bot becomes a chat here — transcripts stream live and widgets, approvals, files and reactions work. Credentials live in fleet.db and never reach the browser.</p>
			${!doc.configured && html`<div class="errorbox sm">Not connected. Export the credentials where Grok Bot runs: <code>node cli.mjs credentials --out /tmp/grokbot-creds.json</code>, copy them to <code>~/.grokbot/credentials.json</code> on this host (chmod 600) and press Import — or paste the JSON below.</div>`}
			${doc.configured && html`
			<div class="kv-grid">
				<div><span>Account</span><code>${acc.email || '—'}</code></div>
				<div><span>Team</span><code>${acc.teamName || (acc.teamId != null ? String(acc.teamId) : '—')}</code></div>
				<div><span>Bots</span><code>${(doc.agents || []).length}</code></div>
				<div><span>Live stream</span><code>${doc.connected ? 'connected' : 'reconnecting'}</code></div>
				<div><span>Source</span><code>${doc.source || 'settings'}</code></div>
				<div><span>Token expires</span><code style=${soon ? { color: 'var(--warn)' } : null}>${expires ? new Date(expires).toLocaleDateString() : '—'}</code></div>
			</div>`}
			${soon && html`<div class="errorbox sm">The access token expires soon. Re-export from the Grok Bot app (its own refresh would rotate the shared refresh token) and import again.</div>`}
			${doc.error && html`<div class="errorbox sm">${doc.error}</div>`}
			<div class="row wrap">
				<${AsyncButton} kind="primary" onClick=${async () => { await set(async () => { await A.grokImport(); toast('Imported ~/.grokbot/credentials.json', 'ok'); return A.grokDoc() }) }}>Import ~/.grokbot/credentials.json</${AsyncButton}>
				<${Button} kind="ghost" onClick=${() => setShowPaste((v) => !v)}>${showPaste ? 'Hide paste box' : 'Paste credentials'}</${Button}>
				<${Button} kind="ghost" icon="refresh" onClick=${() => set(() => A.grokRefresh().then(load))}>Reconnect</${Button}>
				${doc.configured && html`<${AsyncButton} kind="danger-ghost" onClick=${async () => { if (!(await confirmAsk('Disconnect Grok Bot? The hub forgets the credentials; the desktop app is untouched.', { confirm: 'Disconnect', danger: true }))) return; await set(async () => { await A.grokDisconnect(); toast('Disconnected', 'ok'); return A.grokDoc() }) }}>Disconnect</${AsyncButton}>`}
			</div>
			${showPaste && html`<div class="stack">
				<${Field} label="Credentials JSON" hint="The object node cli.mjs credentials prints: accessToken, machineId, teamId (refreshToken optional).">
					<textarea class="input mono" rows="5" placeholder='{"accessToken":"…","machineId":"…","teamId":"…"}' value=${json} onInput=${(e) => setJson(e.currentTarget.value)}></textarea>
				</${Field}>
				<div class="row end"><${Button} kind="ghost" onClick=${() => { setJson(''); setShowPaste(false) }}>Cancel</${Button}>
					<${AsyncButton} kind="primary" loading=${busy} disabled=${!json.trim()} onClick=${async () => {
						let parsed
						try { parsed = JSON.parse(json) } catch (e) { toast('Invalid JSON: ' + e.message, 'error'); return }
						try { await set(async () => { const d = await A.grokConnect(parsed); setJson(''); setShowPaste(false); toast('Grok Bot connected', 'ok'); return d }) } catch (e) { toast((e && e.message) || 'Could not connect', 'error') }
					}}>Connect</${AsyncButton}>
				</div>
			</div>`}
		</${Section}>
		<${Section} title="What the fleet can do with a chat">
			<p class="muted sm">Read transcripts (paged, live), send messages with files, stop a run, mark read, react, vote on answers, answer widgets, approve or deny auto-review approvals and submit secrets. It is the same surface the desktop app drives; the backend still owns the conversations.</p>
		</${Section}>
	</div>`
}
