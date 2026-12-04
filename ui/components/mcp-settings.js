// Settings -> MCP:
//   1. Harnesses: discover, add, edit, toggle, delete, copy & one-click connect DSH Fleet MCP across
//      DSH, Antigravity (agy), Codex CLI, Claude Code, Cursor CLI, and ACP on every machine.
//   2. Fleet Server & Tokens: inbound /mcp endpoint status, live probe, scoped & tool-restricted
//      tokens, ready-to-paste client snippets, and searchable tool catalog.
//   3. Public Bridge: isolated :8464 MCP-only listener with Tailscale Funnel and BYO Cloudflare
//      Tunnel options + instant kill switch.
//   4. Grok Bot: inspect per-bot custom MCP plugins and one-click attach/detach DSH Fleet MCP so
//      Grok Bot can spawn and manage agents across the fleet.
import { html, useState, useEffect, useMemo } from '../lib/html.js'
import { useStore, confirmAsk, toast } from '../lib/store.js'
import { machineList } from '../lib/model.js'
import * as A from '../lib/actions.js'
import { Icon, ProviderIcon, Tag, Button, AsyncButton, Empty, Field, Toggle, Section, CodeBlock, MachineDot, Loading, ErrorBox, Pill, useNow } from './ui.js'
import { cx, timeAgo } from '../lib/util.js'

const HARNESS_LABELS = {
	dsh: 'DeepSeek Harness',
	antigravity: 'Antigravity (agy)',
	codex: 'Codex CLI',
	claude: 'Claude Code',
	cursor: 'Cursor CLI',
	acp: 'Custom ACP',
}

const GROK_SPAWN_PRESET_TOOLS = [
	'fleet_overview', 'list_providers', 'list_sessions', 'read_session', 'search_sessions',
	'start_session', 'send_prompt', 'cancel_turn',
	'delegate_task', 'list_delegations', 'cancel_delegation', 'read_harness_transcript',
	'poll_events', 'list_schedules', 'list_cursor_chats', 'run_cursor',
].join(',')

const SUBTABS = [
	['harnesses', 'Harnesses', 'sparkle'],
	['server', 'Fleet Server & Tokens', 'key'],
	['bridge', 'Public Bridge', 'globe'],
	['grokbot', 'Grok Bot', 'bot'],
]

export function McpSettings() {
	const [sub, setSub] = useState('harnesses')
	const [info, setInfo] = useState(null)
	const [tokens, setTokens] = useState(null)
	const [err, setErr] = useState(null)

	const loadInfo = () => A.mcpInfo().then((d) => { setInfo(d); setErr(null) }, setErr)
	const loadTokens = () => A.listTokens().then((l) => { setTokens(l); setErr(null) }, setErr)
	const reloadAll = () => Promise.all([loadInfo(), loadTokens()])

	useEffect(() => { reloadAll() }, [])

	return html`<div class="mcp-settings">
		<div class="row wrap" style="margin-bottom:14px">
			<div class="seg wrap">
				${SUBTABS.map(([id, label, icon]) => html`<button key=${id} class=${cx('seg-btn', sub === id && 'on')} onClick=${() => setSub(id)}><${Icon} name=${icon} size=${13} />${label}</button>`)}
			</div>
			<span class="grow"></span>
			${info && html`<${Pill} status=${info.publicMcpEnabled ? 'online' : 'idle'}>${info.publicMcpEnabled ? 'Public bridge ON' : 'Tailnet only'}</${Pill}>`}
		</div>
		${err && html`<${ErrorBox} error=${err} onRetry=${reloadAll} />`}
		${sub === 'harnesses' && html`<${HarnessMcpTab} info=${info} onTokensChanged=${loadTokens} />`}
		${sub === 'server' && html`<${ServerTokensTab} info=${info} tokens=${tokens} onReload=${reloadAll} />`}
		${sub === 'bridge' && html`<${PublicBridgeTab} info=${info} onReload=${loadInfo} />`}
		${sub === 'grokbot' && html`<${GrokBotMcpTab} info=${info} onReload=${reloadAll} onGoBridge=${() => setSub('bridge')} />`}
	</div>`
}

// ------------------------------------------------------------- 1. Harnesses tab

function HarnessMcpTab({ info, onTokensChanged }) {
	const machines = useStore((s) => s.machines)
	const list = machineList(machines)
	const [mid, setMid] = useState(() => (list[0] && list[0].id) || '')
	const activeMid = (mid && machines[mid]) ? mid : (list[0] && list[0].id) || ''
	const m = machines[activeMid]
	const online = !!(m && m.online)
	const ro = !!(m && m.readOnly)

	const [doc, setDoc] = useState(null)
	const [loading, setLoading] = useState(false)
	const [err, setErr] = useState(null)
	const [filter, setFilter] = useState('all')
	const [editing, setEditing] = useState(null)
	const [connecting, setConnecting] = useState(false)

	const load = async (targetMid = activeMid) => {
		if (!targetMid || !(machines[targetMid] && machines[targetMid].online)) { setDoc(null); setErr(null); return }
		setLoading(true); setErr(null)
		try {
			const res = await A.machineMcpList(targetMid)
			setDoc(res || { targets: [], servers: [] })
		} catch (e) {
			setErr(e)
			setDoc(null)
		} finally {
			setLoading(false)
		}
	}

	useEffect(() => { load(activeMid) }, [activeMid, online])

	const targets = (doc && doc.targets) || []
	const servers = (doc && doc.servers) || []
	const visibleServers = useMemo(
		() => servers.filter((s) => filter === 'all' || s.harness === filter),
		[servers, filter],
	)

	const startAdd = (presetTarget = null) => {
		const defTargets = presetTarget ? [presetTarget] : (targets.length ? [{ harness: targets[0].harness, instanceId: targets[0].instanceId }] : [{ harness: 'dsh', instanceId: 'dsh' }])
		setEditing({
			isNew: true,
			name: '',
			transport: 'http',
			enabled: true,
			url: '',
			command: '',
			argsText: '',
			cwd: '',
			bearerTokenEnvVar: '',
			headers: [],
			env: [],
			removeHeaders: [],
			removeEnv: [],
			targets: defTargets,
		})
		setConnecting(false)
	}

	const startEdit = (s, cloneTo = false) => {
		setEditing({
			isNew: cloneTo,
			name: s.name,
			transport: s.transport || 'stdio',
			enabled: s.enabled !== false,
			url: s.url || '',
			command: s.command || '',
			argsText: (s.args || []).join(' '),
			cwd: s.cwd || '',
			bearerTokenEnvVar: s.bearerTokenEnvVar || '',
			headers: (s.headerKeys || []).map((k) => ({ k, v: '', hint: (s.headerHints && s.headerHints[k]) || '••••' })),
			env: (s.envKeys || []).map((k) => ({ k, v: '', hint: (s.envHints && s.envHints[k]) || '••••' })),
			removeHeaders: [],
			removeEnv: [],
			targets: cloneTo ? [] : [{ harness: s.harness, instanceId: s.instanceId }],
		})
		setConnecting(false)
	}

	const saveDraft = async () => {
		if (!editing || !activeMid) return
		if (!editing.targets.length) { toast('Pick at least one target harness', 'warn'); return }
		const headers = {}
		for (const row of editing.headers || []) {
			const k = (row.k || '').trim()
			if (!k) continue
			headers[k] = row.v
		}
		const env = {}
		for (const row of editing.env || []) {
			const k = (row.k || '').trim()
			if (!k) continue
			env[k] = row.v
		}
		let args = []
		const rawArgs = (editing.argsText || '').trim()
		if (rawArgs) {
			if (rawArgs.startsWith('[')) { try { args = JSON.parse(rawArgs) } catch { args = rawArgs.split(/\s+/) } }
			else args = (rawArgs.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map((x) => x.replace(/^['"]|['"]$/g, ''))
		}
		const r = await A.machineMcpSave(activeMid, {
			targets: editing.targets,
			server: {
				name: editing.name.trim(),
				transport: editing.transport,
				enabled: editing.enabled,
				url: editing.url.trim(),
				command: editing.command.trim(),
				args,
				cwd: editing.cwd.trim(),
				bearerTokenEnvVar: editing.bearerTokenEnvVar.trim(),
				headers,
				env,
				removeHeaders: editing.removeHeaders || [],
				removeEnv: editing.removeEnv || [],
				keepExistingSecrets: true,
			},
		})
		if (r && r.state) setDoc(r.state)
		else await load(activeMid)
		const failed = ((r && r.results) || []).filter((x) => !x.ok)
		if (failed.length) toast('Saved with errors: ' + failed.map((x) => x.harness + ': ' + x.error).join('; '), 'warn')
		else toast('Saved MCP server “' + editing.name.trim() + '”', 'ok')
		setEditing(null)
	}

	const toggleServer = async (s, next) => {
		const r = await A.machineMcpToggle(activeMid, { target: { harness: s.harness, instanceId: s.instanceId }, name: s.name, enabled: next })
		if (r && r.state) setDoc(r.state)
		else await load(activeMid)
		toast((next ? 'Enabled ' : 'Disabled ') + s.name + ' on ' + (HARNESS_LABELS[s.harness] || s.harness), 'ok')
	}

	const deleteServer = async (s) => {
		if (!(await confirmAsk('Remove MCP server “' + s.name + '” from ' + (HARNESS_LABELS[s.harness] || s.harness) + ' on ' + ((m && m.label) || activeMid) + '?', { confirm: 'Remove', danger: true }))) return
		const r = await A.machineMcpDelete(activeMid, { target: { harness: s.harness, instanceId: s.instanceId }, name: s.name })
		if (r && r.state) setDoc(r.state)
		else await load(activeMid)
		toast('Removed ' + s.name, 'ok')
	}

	if (!list.length) return html`<${Empty} icon="server" title="No machines enrolled">Enroll a machine first.</${Empty}>`

	const countsByHarness = {}
	for (const s of servers) countsByHarness[s.harness] = (countsByHarness[s.harness] || 0) + 1

	return html`<div>
		<div class="row wrap" style="margin-bottom:14px">
			<div class="seg wrap">${list.map((x) => html`<button key=${x.id} class=${cx('seg-btn', x.id === activeMid && 'on')} onClick=${() => { setMid(x.id); setEditing(null); setConnecting(false) }}><${MachineDot} machine=${x} />${x.label}</button>`)}</div>
			<span class="grow"></span>
			<${AsyncButton} size="sm" kind="ghost" icon="refresh" disabled=${!online} onClick=${() => load(activeMid)}>Rescan</${AsyncButton}>
			<${Button} size="sm" kind="default" icon="zap" disabled=${!online || ro} onClick=${() => { setConnecting((v) => !v); setEditing(null) }}>Connect DSH Fleet</${Button}>
			<${Button} size="sm" kind="primary" icon="plus" disabled=${!online || ro} onClick=${() => startAdd()}>Add MCP server</${Button}>
		</div>

		${!online && html`<div class="notice warn" style="margin-bottom:12px"><${Icon} name="alert" size=${14} /><span>${(m && m.label) || activeMid} is offline. Reconnect its fleet agent to inspect or edit MCP configs.</span></div>`}
		${err && html`<${ErrorBox} error=${err} onRetry=${() => load(activeMid)} />`}

		${connecting && online && html`<${ConnectFleetCard}
			machine=${m}
			targets=${targets}
			info=${info}
			onClose=${() => setConnecting(false)}
			onDone=${(nextState) => { if (nextState) setDoc(nextState); else load(activeMid); onTokensChanged(); setConnecting(false) }}
		/>`}

		${editing && online && html`<${McpServerEditor}
			draft=${editing}
			targets=${targets}
			onChange=${setEditing}
			onCancel=${() => setEditing(null)}
			onSave=${saveDraft}
		/>`}

		${online && targets.length > 0 && html`<div class="row wrap" style="margin-bottom:12px">
			<div class="seg sm wrap">
				<button class=${cx('seg-btn', filter === 'all' && 'on')} onClick=${() => setFilter('all')}>All (${servers.length})</button>
				${['dsh', 'antigravity', 'codex', 'claude', 'cursor', 'acp'].filter((h) => targets.some((t) => t.harness === h)).map((h) => html`
					<button key=${h} class=${cx('seg-btn', filter === h && 'on')} onClick=${() => setFilter(h)}>
						<${ProviderIcon} driver=${h} size=${12} />${HARNESS_LABELS[h] || h} (${countsByHarness[h] || 0})
					</button>
				`)}
			</div>
		</div>`}

		${loading && !doc && html`<${Loading} />`}

		${online && doc && !visibleServers.length && html`<${Empty} icon="key" title="No MCP servers configured">Click <b>Connect DSH Fleet</b> to give this machine's harnesses access to the Fleet MCP server, or <b>Add MCP server</b> to add a custom HTTP or stdio server.</${Empty}>`}

		${online && doc && visibleServers.length > 0 && html`<div class="card flush" style="margin-bottom:16px">
			${visibleServers.map((s) => html`<div key=${s.harness + ':' + s.instanceId + ':' + s.name} class=${cx('prov-row', !s.enabled && 'mcp-row-off')}>
				<${ProviderIcon} driver=${s.harness} size=${18} />
				<div class="prov-main">
					<div class="row wrap">
						<strong>${s.name}</strong>
						<${Tag}>${s.instanceLabel || HARNESS_LABELS[s.harness] || s.harness}</${Tag}>
						<${Tag} tone=${s.transport === 'http' ? 'accent' : 'subtle'}>${s.transport}</${Tag}>
						${!s.enabled && html`<${Tag} tone="warn">disabled</${Tag}>`}
						${!s.managed && html`<${Tag} tone="subtle">manual</${Tag}>`}
						${(s.headerKeys || []).map((k) => html`<span key=${'h:' + k} class="chip sm mono" title="Header stored on host">${k}: ${(s.headerHints && s.headerHints[k]) || '••••'}</span>`)}
						${(s.envKeys || []).map((k) => html`<span key=${'e:' + k} class="chip sm mono" title="Env var stored on host">${k}=${(s.envHints && s.envHints[k]) || '••••'}</span>`)}
					</div>
					<div class="muted sm mono ellipsis" title=${s.transport === 'http' ? s.url : [s.command, ...(s.args || [])].join(' ')}>
						${s.transport === 'http' ? (s.url || '—') : [s.command, ...(s.args || [])].filter(Boolean).join(' ')}
					</div>
					${s.sourceFile && html`<div class="muted xs mono ellipsis">${s.sourceFile}</div>`}
				</div>
				<div class="row">
					${s.managed && !ro && html`
						<${Toggle} checked=${!!s.enabled} onChange=${(v) => toggleServer(s, v)} label="" />
						<${Button} size="sm" kind="ghost" icon="copy" title="Copy to another harness on this machine" onClick=${() => startEdit(s, true)} />
						<${Button} size="sm" kind="ghost" icon="pencil" title="Edit" onClick=${() => startEdit(s, false)} />
						<${AsyncButton} size="sm" kind="danger-ghost" icon="trash" title="Remove" onClick=${() => deleteServer(s)} />
					`}
				</div>
			</div>`)}
		</div>`}

		${online && targets.length > 0 && html`<${Section} title=${'Harness config files on ' + ((m && m.label) || activeMid)}>
			<div class="card flush">
				${targets.map((t) => html`<div key=${t.harness + ':' + t.instanceId} class="prov-row">
					<${ProviderIcon} driver=${t.harness} size=${16} />
					<div class="prov-main">
						<div class="row wrap">
							<strong>${t.label}</strong>
							<${Tag}>${t.harness}</${Tag}>
							<${Tag} tone=${t.installed ? 'ok' : 'subtle'}>${t.installed ? 'detected' : 'not installed'}</${Tag}>
						</div>
						<div class="muted sm mono ellipsis">${t.configPath}</div>
					</div>
					${!ro && html`<${Button} size="sm" kind="ghost" icon="plus" onClick=${() => startAdd({ harness: t.harness, instanceId: t.instanceId })}>Add here</${Button}>`}
				</div>`)}
			</div>
		</${Section}>`}
	</div>`
}

function ConnectFleetCard({ machine, targets, info, onClose, onDone }) {
	const isHubHost = !!(machine && machine.info && info && info.tailnetName && String(machine.info.hostname || '').toLowerCase() === String(info.tailnetName).split('.')[0].toLowerCase())
	const [selected, setSelected] = useState(() => targets.filter((t) => t.installed).map((t) => t.harness + ':' + t.instanceId))
	const [scope, setScope] = useState('operate')
	const [useLocal, setUseLocal] = useState(isHubHost)
	const [serverName, setServerName] = useState('dsh-fleet')

	const toggleKey = (k) => setSelected((prev) => prev.includes(k) ? prev.filter((x) => x !== k) : [...prev, k])

	const submit = async () => {
		const chosen = targets.filter((t) => selected.includes(t.harness + ':' + t.instanceId)).map((t) => ({ harness: t.harness, instanceId: t.instanceId }))
		if (!chosen.length) { toast('Select at least one harness', 'warn'); return }
		const r = await A.mcpConnectHarness({
			machineId: machine.id,
			targets: chosen,
			scope,
			serverName: serverName.trim() || 'dsh-fleet',
			useLocalUrl: useLocal,
			tokenLabel: (machine.label || machine.id) + ' · harnesses',
		})
		const results = (r && r.result && r.result.results) || []
		const failed = results.filter((x) => !x.ok)
		if (failed.length) toast('Connected with errors: ' + failed.map((x) => x.harness + ': ' + x.error).join('; '), 'warn')
		else toast('Connected DSH Fleet MCP to ' + results.length + ' harness' + (results.length === 1 ? '' : 'es'), 'ok')
		onDone(r && r.result && r.result.state)
	}

	return html`<div class="card highlight" style="margin-bottom:14px">
		<div class="card-h">
			<${Icon} name="zap" size=${15} />
			<b>One-click connect DSH Fleet MCP on ${machine.label}</b>
			<span class="grow"></span>
			<${Button} size="sm" kind="ghost" icon="x" onClick=${onClose} />
		</div>
		<p class="muted sm" style="margin:6px 0 10px">Mints a dedicated MCP token on the hub and writes the <code>dsh-fleet</code> Streamable HTTP MCP server directly into the selected harnesses over the encrypted agent channel. The token never passes through the browser.</p>
		<div class="grid-2" style="margin-bottom:10px">
			<${Field} label="Server name"><input class="input mono" value=${serverName} onInput=${(e) => setServerName(e.currentTarget.value)} /></${Field}>
			<${Field} label="Token scope">
				<div class="seg">${['operate', 'read'].map((s) => html`<button key=${s} class=${cx('seg-btn', scope === s && 'on')} onClick=${() => setScope(s)}>${s}</button>`)}</div>
			</${Field}>
		</div>
		<div style="margin-bottom:10px">
			<${Toggle} checked=${useLocal} onChange=${setUseLocal} label=${useLocal ? 'Use local loopback URL (' + ((info && info.localUrl) || 'http://127.0.0.1:8460/mcp') + ') — fastest on hub host' : 'Use tailnet URL (' + ((info && info.tailnetUrl) || location.origin + '/mcp') + ') — works from any tailnet machine'} />
		</div>
		<${Field} label="Target harnesses">
			<div class="row wrap">
				${targets.map((t) => {
					const k = t.harness + ':' + t.instanceId
					const on = selected.includes(k)
					return html`<button key=${k} class=${cx('chip-btn', on && 'on')} onClick=${() => toggleKey(k)}>
						<${ProviderIcon} driver=${t.harness} size=${13} />
						<span>${t.label}</span>
						${on && html`<${Icon} name="check" size=${12} />`}
					</button>`
				})}
			</div>
		</${Field}>
		<div class="row end" style="margin-top:10px">
			<${Button} size="sm" kind="ghost" onClick=${onClose}>Cancel</${Button}>
			<${AsyncButton} size="sm" kind="primary" icon="zap" disabled=${!selected.length} onClick=${submit}>Connect selected</${AsyncButton}>
		</div>
	</div>`
}

function McpServerEditor({ draft, targets, onChange, onCancel, onSave }) {
	const set = (p) => onChange({ ...draft, ...p })
	const toggleTarget = (t) => {
		const exists = draft.targets.some((x) => x.harness === t.harness && x.instanceId === t.instanceId)
		set({ targets: exists ? draft.targets.filter((x) => !(x.harness === t.harness && x.instanceId === t.instanceId)) : [...draft.targets, { harness: t.harness, instanceId: t.instanceId }] })
	}
	const updateKv = (field, idx, patch) => {
		const next = (draft[field] || []).slice()
		next[idx] = { ...next[idx], ...patch }
		set({ [field]: next })
	}
	const removeKv = (field, removeField, idx) => {
		const row = (draft[field] || [])[idx]
		const next = (draft[field] || []).filter((_, i) => i !== idx)
		const rem = row && row.k ? [...(draft[removeField] || []), row.k] : (draft[removeField] || [])
		set({ [field]: next, [removeField]: rem })
	}

	return html`<div class="card form" style="margin-bottom:14px">
		<div class="card-h">
			<b>${draft.isNew ? (draft.name ? 'Copy / Add MCP server' : 'Add MCP server') : 'Edit MCP server · ' + draft.name}</b>
			<span class="grow"></span>
			<${Toggle} checked=${!!draft.enabled} onChange=${(v) => set({ enabled: v })} label="Enabled" />
		</div>
		<div class="grid-2" style="margin-top:10px">
			<${Field} label="Server name" hint="Letters, digits, ., _, -">
				<input class="input mono" value=${draft.name} disabled=${!draft.isNew} onInput=${(e) => set({ name: e.currentTarget.value })} placeholder="e.g. github, linear, dsh-fleet" />
			</${Field}>
			<${Field} label="Transport">
				<div class="seg">
					<button class=${cx('seg-btn', draft.transport === 'http' && 'on')} onClick=${() => set({ transport: 'http' })}>Streamable HTTP</button>
					<button class=${cx('seg-btn', draft.transport === 'stdio' && 'on')} onClick=${() => set({ transport: 'stdio' })}>Stdio command</button>
				</div>
			</${Field}>
		</div>

		${draft.transport === 'http' ? html`
			<div class="grid-2" style="margin-top:8px">
				<${Field} label="Endpoint URL"><input class="input mono" value=${draft.url} onInput=${(e) => set({ url: e.currentTarget.value })} placeholder="https://example.com/mcp" /></${Field}>
				<${Field} label="Bearer token env var (optional, Codex)"><input class="input mono" value=${draft.bearerTokenEnvVar || ''} onInput=${(e) => set({ bearerTokenEnvVar: e.currentTarget.value })} placeholder="e.g. MY_MCP_TOKEN" /></${Field}>
			</div>
			<div style="margin-top:8px">
				<div class="row" style="margin-bottom:4px"><span class="field-label">HTTP Headers</span><span class="muted xs">Leave blank on edit to preserve stored secret</span><span class="grow"></span><${Button} size="sm" kind="ghost" icon="plus" onClick=${() => set({ headers: [...(draft.headers || []), { k: 'Authorization', v: '', hint: '' }] })}>Add header</${Button}></div>
				${(draft.headers || []).map((row, i) => html`<div key=${i} class="row" style="margin-bottom:6px">
					<input class="input sm mono" style="max-width:200px" placeholder="Header name" value=${row.k} onInput=${(e) => updateKv('headers', i, { k: e.currentTarget.value })} />
					<input class="input sm mono grow" type="password" autocomplete="off" placeholder=${row.hint ? 'Stored (' + row.hint + ') — leave blank to keep' : 'Bearer …'} value=${row.v} onInput=${(e) => updateKv('headers', i, { v: e.currentTarget.value })} />
					<${Button} size="sm" kind="ghost" icon="x" onClick=${() => removeKv('headers', 'removeHeaders', i)} />
				</div>`)}
			</div>
		` : html`
			<div class="grid-2" style="margin-top:8px">
				<${Field} label="Command"><input class="input mono" value=${draft.command} onInput=${(e) => set({ command: e.currentTarget.value })} placeholder="npx / uvx / node" /></${Field}>
				<${Field} label="Arguments" hint="Space-separated or JSON array"><input class="input mono" value=${draft.argsText} onInput=${(e) => set({ argsText: e.currentTarget.value })} placeholder="-y @modelcontextprotocol/server-github" /></${Field}>
				<${Field} label="Working directory (optional)"><input class="input mono" value=${draft.cwd || ''} onInput=${(e) => set({ cwd: e.currentTarget.value })} placeholder="Default" /></${Field}>
			</div>
			<div style="margin-top:8px">
				<div class="row" style="margin-bottom:4px"><span class="field-label">Environment variables</span><span class="muted xs">Leave blank on edit to preserve stored secret</span><span class="grow"></span><${Button} size="sm" kind="ghost" icon="plus" onClick=${() => set({ env: [...(draft.env || []), { k: '', v: '', hint: '' }] })}>Add env var</${Button}></div>
				${(draft.env || []).map((row, i) => html`<div key=${i} class="row" style="margin-bottom:6px">
					<input class="input sm mono" style="max-width:200px" placeholder="ENV_KEY" value=${row.k} onInput=${(e) => updateKv('env', i, { k: e.currentTarget.value })} />
					<input class="input sm mono grow" type="password" autocomplete="off" placeholder=${row.hint ? 'Stored (' + row.hint + ') — leave blank to keep' : 'value'} value=${row.v} onInput=${(e) => updateKv('env', i, { v: e.currentTarget.value })} />
					<${Button} size="sm" kind="ghost" icon="x" onClick=${() => removeKv('env', 'removeEnv', i)} />
				</div>`)}
			</div>
		`}

		<${Field} label="Apply to harnesses" style="margin-top:10px">
			<div class="row wrap">
				${targets.map((t) => {
					const on = draft.targets.some((x) => x.harness === t.harness && x.instanceId === t.instanceId)
					return html`<button key=${t.harness + ':' + t.instanceId} class=${cx('chip-btn', on && 'on')} onClick=${() => toggleTarget(t)}>
						<${ProviderIcon} driver=${t.harness} size=${13} />
						<span>${t.label}</span>
						${on && html`<${Icon} name="check" size=${12} />`}
					</button>`
				})}
			</div>
		</${Field}>

		<div class="row end" style="margin-top:12px">
			<${Button} size="sm" kind="ghost" onClick=${onCancel}>Cancel</${Button}>
			<${AsyncButton} size="sm" kind="primary" disabled=${!draft.name.trim() || !draft.targets.length} onClick=${onSave}>Save MCP server</${AsyncButton}>
		</div>
	</div>`
}

// ------------------------------------------------------------- 2. Fleet Server & Tokens tab

function ServerTokensTab({ info, tokens, onReload }) {
	const [label, setLabel] = useState('')
	const [scope, setScope] = useState('operate')
	const [publicAllowed, setPublicAllowed] = useState(false)
	const [allowedTools, setAllowedTools] = useState('')
	const [created, setCreated] = useState(null)
	const [snippetClient, setSnippetClient] = useState('claude')
	const [probe, setProbe] = useState(null)
	const [toolCat, setToolCat] = useState('all')
	useNow(30000)

	const url = (info && info.tailnetUrl) || (location.origin + '/mcp')
	const localUrl = (info && info.localUrl) || 'http://127.0.0.1:8460/mcp'
	const tok = created ? created.token : '<token>'

	const snippets = {
		claude: { label: 'Claude Code CLI', code: 'claude mcp add -s user --transport http dsh-fleet ' + url + ' --header "Authorization: Bearer ' + tok + '"' },
		codex: { label: 'Codex CLI (~/.codex/config.toml)', code: '[mcp_servers.dsh-fleet]\nurl = "' + url + '"\n\n[mcp_servers.dsh-fleet.http_headers]\nAuthorization = "Bearer ' + tok + '"' },
		agy: { label: 'Antigravity CLI (agy)', code: 'agy mcp add --header "Authorization: Bearer ' + tok + '" dsh-fleet ' + url },
		dsh: { label: 'DSH (~/.dsh/cordis.patch.yml)', code: "- insert:\n    - id: fleet-mcp-dsh-fleet\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: dsh-fleet\n        transport: streamable-http\n        url: " + localUrl + '\n        headers:\n          Authorization: "Bearer ' + tok + '"' },
		cursor: { label: 'Cursor (~/.cursor/mcp.json)', code: JSON.stringify({ mcpServers: { 'dsh-fleet': { url, headers: { Authorization: 'Bearer ' + tok } } } }, null, 2) },
		json: { label: 'Generic Streamable HTTP JSON', code: JSON.stringify({ mcpServers: { 'dsh-fleet': { type: 'http', url, headers: { Authorization: 'Bearer ' + tok } } } }, null, 2) },
	}

	const runProbe = async () => {
		const r = await A.mcpTest({ target: 'local' })
		setProbe(r)
		toast(r && r.ok ? 'Local /mcp responded in ' + r.latencyMs + ' ms' : 'Probe failed', r && r.ok ? 'ok' : 'error')
	}

	const allTools = (info && info.tools) || []
	const categories = ['all', ...Array.from(new Set(allTools.map((t) => t.category)))]
	const filteredTools = allTools.filter((t) => toolCat === 'all' || t.category === toolCat)

	return html`<div>
		<div class="card" style="margin-bottom:14px">
			<div class="row wrap">
				<div class="grow">
					<div class="row wrap" style="margin-bottom:4px">
						<strong>DSH Fleet MCP Server</strong>
						<${Tag} tone="ok">Streamable HTTP</${Tag}>
						<${Tag}>${allTools.length} tools</${Tag}>
					</div>
					<div class="muted sm">Tailnet: <code>${url}</code> · Hub local: <code>${localUrl}</code>${info && info.publicMcpEnabled && info.publicMcpUrl ? html` · Public: <code>${info.publicMcpUrl}</code>` : ''}</div>
				</div>
				<${AsyncButton} size="sm" kind="default" icon="activity" onClick=${runProbe}>Test /mcp</${AsyncButton}>
			</div>
			${probe && html`<div class=${cx('notice', probe.ok ? 'ok' : 'warn')} style="margin-top:10px">
				<${Icon} name=${probe.ok ? 'check' : 'alert'} size=${14} />
				<span class="mono sm">${probe.ok ? 'HTTP ' + probe.status + ' · ' + probe.latencyMs + ' ms' : (probe.error || ('HTTP ' + probe.status))}</span>
			</div>`}
		</div>

		<${Section} title="Create MCP token">
			<div class="card form">
				<div class="grid-2">
					<${Field} label="Label"><input class="input" placeholder="e.g. claude-code, grok-bot, codex" value=${label} onInput=${(e) => setLabel(e.currentTarget.value)} /></${Field}>
					<${Field} label="Scope">
						<div class="seg">${['read', 'operate'].map((s) => html`<button key=${s} class=${cx('seg-btn', scope === s && 'on')} onClick=${() => setScope(s)}>${s}</button>`)}</div>
					</${Field}>
				</div>
				<div style="margin-top:10px">
					<${Toggle} checked=${publicAllowed} onChange=${setPublicAllowed} label="Allow on Public MCP bridge (:8464) — required for cloud agents like Grok Bot" />
				</div>
				<${Field} label="Tool allowlist (optional)" hint="Leave empty for all tools in scope, or restrict to specific comma-separated tool names.">
					<input class="input mono sm" value=${allowedTools} onInput=${(e) => setAllowedTools(e.currentTarget.value)} placeholder="Empty = all tools in scope" />
					<div class="row wrap" style="margin-top:6px">
						<${Button} size="sm" kind="ghost" onClick=${() => setAllowedTools('')}>All tools</${Button}>
						<${Button} size="sm" kind="ghost" onClick=${() => { setScope('operate'); setAllowedTools(GROK_SPAWN_PRESET_TOOLS) }}>Preset: Spawn & inspect agents (no approvals/access changes)</${Button}>
					</div>
				</${Field}>
				<div class="row end" style="margin-top:10px">
					<${AsyncButton} kind="primary" icon="plus" disabled=${!label.trim()} onClick=${async () => {
						const r = await A.createToken({ label: label.trim(), scope, publicAllowed, allowedTools: allowedTools.trim() || undefined })
						setCreated(r); setLabel(''); setAllowedTools(''); onReload()
					}}>Create token</${AsyncButton}>
				</div>
			</div>
			${created && html`<div class="card highlight">
				<div class="card-h"><${Icon} name="key" size=${15} /><b>New token — copy it now, it won't be shown again</b><span class="grow"></span><${Button} kind="ghost" size="sm" icon="x" onClick=${() => setCreated(null)} /></div>
				<${CodeBlock} code=${created.token} />
			</div>`}
		</${Section}>

		<${Section} title="Tokens" count=${(tokens || []).length}>
			${!tokens && html`<${Loading} />`}
			${tokens && !tokens.length && html`<${Empty} icon="key" title="No MCP tokens">Create one above or use One-click connect in Harnesses / Grok Bot.</${Empty}>`}
			${tokens && tokens.length > 0 && html`<div class="table-wrap"><table class="table">
				<thead><tr><th>Label</th><th>Scope</th><th>Public bridge</th><th>Tool filter</th><th>Created</th><th>Last used</th><th></th></tr></thead>
				<tbody>${tokens.map((t) => html`<tr key=${t.id}>
					<td>${t.label}</td>
					<td><span class=${cx('tag', t.scope === 'operate' ? 'warn' : 'subtle')}>${t.scope}</span></td>
					<td><${Toggle} checked=${!!t.publicAllowed} onChange=${async (v) => { await A.updateToken(t.id, { publicAllowed: v }); toast(v ? 'Enabled public bridge access for ' + t.label : 'Restricted ' + t.label + ' to tailnet only', 'ok'); onReload() }} label=${t.publicAllowed ? 'public' : 'tailnet'} /></td>
					<td class="muted sm mono">${t.allowedTools ? t.allowedTools.split(',').length + ' tools' : 'all in scope'}</td>
					<td class="muted">${timeAgo(t.createdAt)}</td>
					<td class="muted">${t.lastUsedAt ? timeAgo(t.lastUsedAt) : 'never'}</td>
					<td class="right"><${AsyncButton} size="sm" kind="danger-ghost" icon="trash" title="Revoke" onClick=${async () => { if (await confirmAsk('Revoke token “' + t.label + '”? Clients using it stop working immediately.', { confirm: 'Revoke', danger: true })) { await A.deleteToken(t.id); onReload() } }} /></td>
				</tr>`)}</tbody></table></div>`}
		</${Section}>

		<${Section} title="Manual connect snippets">
			<div class="seg sm wrap" style="margin-bottom:8px">
				${Object.entries(snippets).map(([k, s]) => html`<button key=${k} class=${cx('seg-btn', snippetClient === k && 'on')} onClick=${() => setSnippetClient(k)}>${s.label.split(' ')[0]}</button>`)}
			</div>
			<${CodeBlock} label=${snippets[snippetClient].label} code=${snippets[snippetClient].code} wrap />
		</${Section}>

		<${Section} title="Tool catalog" count=${filteredTools.length}>
			<div class="seg sm wrap" style="margin-bottom:10px">
				${categories.map((c) => html`<button key=${c} class=${cx('seg-btn', toolCat === c && 'on')} onClick=${() => setToolCat(c)}>${c}</button>`)}
			</div>
			<div class="card flush">
				${filteredTools.map((t) => html`<div key=${t.name} class="prov-row">
					<div class="prov-main">
						<div class="row wrap">
							<code class="mono"><b>${t.name}</b></code>
							<${Tag} tone=${t.write ? 'warn' : 'subtle'}>${t.write ? 'operate' : 'read'}</${Tag}>
							<${Tag}>${t.category}</${Tag}>
						</div>
						<div class="muted sm">${t.description}</div>
					</div>
				</div>`)}
			</div>
		</${Section}>
	</div>`
}

// ------------------------------------------------------------- 3. Public Bridge tab (Tailscale Funnel + BYO Cloudflare Tunnel)

function PublicBridgeTab({ info, onReload }) {
	const [enabled, setEnabled] = useState(false)
	const [mode, setMode] = useState('funnel')
	const [publicUrl, setPublicUrl] = useState('')
	const [path, setPath] = useState('/dsh-fleet-mcp')
	const [probe, setProbe] = useState(null)

	useEffect(() => {
		if (!info) return
		setEnabled(!!info.publicMcpEnabled)
		setMode(info.publicMcpMode || 'funnel')
		setPublicUrl(info.publicMcpUrl || info.funnelUrl || '')
		setPath(info.publicMcpPath || '/dsh-fleet-mcp')
	}, [info])

	if (!info) return html`<${Loading} />`

	const port = info.publicMcpPort || 8464
	const funnelDefault = info.funnelUrl || ('https://<your-node>.ts.net:10000' + (path || '/dsh-fleet-mcp'))
	const funnelCmd = 'tailscale funnel --bg --https=10000 --set-path ' + (path || '/dsh-fleet-mcp') + ' http://127.0.0.1:' + port
	const funnelOffCmd = 'tailscale funnel --https=10000 --set-path ' + (path || '/dsh-fleet-mcp') + ' off'
	const cloudflareSnippet = 'ingress:\n  - hostname: mcp.yourdomain.com\n    path: ' + (path || '/mcp') + '\n    service: http://127.0.0.1:' + port

	const save = async () => {
		const p = path.trim() || '/dsh-fleet-mcp'
		const normPath = p.startsWith('/') ? p : '/' + p
		await A.saveSettings({
			publicMcpEnabled: enabled,
			publicMcpMode: mode,
			publicMcpUrl: publicUrl.trim() || null,
			publicMcpPath: normPath,
		})
		toast('Public MCP bridge settings saved', 'ok')
		await onReload()
	}

	const testPublic = async (target = 'public') => {
		const r = await A.mcpTest({ target })
		setProbe(r)
		const reachable = r && (r.ok || r.status === 401 || r.status === 503)
		toast(reachable ? 'Reached ' + r.url + ' (HTTP ' + r.status + ' in ' + r.latencyMs + ' ms)' : 'Could not reach ' + ((r && r.url) || target), reachable ? 'ok' : 'error')
	}

	return html`<div class="settings-form">
		<div class="card" style="margin-bottom:14px">
			<div class="row wrap">
				<div class="grow">
					<strong>Isolated Public MCP Listener (<code>127.0.0.1:${port}</code>)</strong>
					<div class="muted sm">Serves <b>ONLY</b> <code>/mcp</code> (and the configured path prefix). Never exposes the UI, <code>/api</code>, <code>/agent</code>, or WebSockets. Rejects <code>admin.token</code> and requires an MCP token explicitly marked <b>public</b>. Every call is recorded in the Audit log.</div>
				</div>
				<${Toggle} checked=${enabled} onChange=${setEnabled} label=${enabled ? 'Enabled' : 'Disabled'} />
			</div>
		</div>

		<${Section} title="Exposure method">
			<div class="seg wrap" style="margin-bottom:12px">
				<button class=${cx('seg-btn', mode === 'funnel' && 'on')} onClick=${() => { setMode('funnel'); if (!publicUrl && info.funnelUrl) setPublicUrl(info.funnelUrl) }}>Tailscale Funnel</button>
				<button class=${cx('seg-btn', mode === 'cloudflare' && 'on')} onClick=${() => setMode('cloudflare')}>BYO Cloudflare Tunnel</button>
				<button class=${cx('seg-btn', mode === 'custom' && 'on')} onClick=${() => setMode('custom')}>Custom HTTPS Proxy</button>
			</div>

			<div class="grid-2">
				<${Field} label="Public MCP HTTPS URL" hint=${mode === 'funnel' ? 'Example: ' + funnelDefault : mode === 'cloudflare' ? 'Example: https://mcp.yourdomain.com/mcp' : 'Public HTTPS URL that forwards to 127.0.0.1:' + port}>
					<input class="input mono" value=${publicUrl} onInput=${(e) => setPublicUrl(e.currentTarget.value)} placeholder=${mode === 'funnel' ? funnelDefault : 'https://mcp.yourdomain.com/mcp'} />
				</${Field}>
				<${Field} label="Accepted path prefix" hint="The :8464 listener always accepts /, /mcp, /dsh-fleet-mcp, and this path.">
					<input class="input mono" value=${path} onInput=${(e) => setPath(e.currentTarget.value)} placeholder="/dsh-fleet-mcp" />
				</${Field}>
			</div>

			${mode === 'funnel' && html`<div style="margin-top:12px">
				<${CodeBlock} label="Publish ONLY this path on Tailscale Funnel (port 10000)" code=${funnelCmd} wrap />
				<${CodeBlock} label="Turn off this Funnel path" code=${funnelOffCmd} wrap />
				${info.funnelUrl && publicUrl !== info.funnelUrl && html`<div class="row" style="margin-top:6px"><${Button} size="sm" kind="ghost" onClick=${() => setPublicUrl(info.funnelUrl)}>Use default Funnel URL (${info.funnelUrl})</${Button}></div>`}
			</div>`}

			${mode === 'cloudflare' && html`<div style="margin-top:12px">
				<p class="muted sm">Route a hostname in your Cloudflare Zero Trust tunnel dashboard (or <code>config.yml</code>) directly to the isolated MCP-only port <code>http://127.0.0.1:${port}</code>:</p>
				<${CodeBlock} label="cloudflared ingress rule (example)" code=${cloudflareSnippet} />
				<p class="muted sm">You can also stack Cloudflare Access / IP rules or WAF rate limits in front of it, then paste your tunnel's HTTPS URL above.</p>
			</div>`}

			${mode === 'custom' && html`<div style="margin-top:12px">
				<p class="muted sm">Point Caddy, nginx, or any TLS reverse proxy at <code>http://127.0.0.1:${port}</code> and enter the public HTTPS URL above.</p>
			</div>`}

			<div class="row wrap" style="margin-top:12px">
				<${AsyncButton} size="sm" kind="default" icon="activity" onClick=${() => testPublic('public-local')}>Test 127.0.0.1:${port}</${AsyncButton}>
				<${AsyncButton} size="sm" kind="default" icon="globe" disabled=${!info.publicMcpUrl} onClick=${() => testPublic('public')}>Test public URL</${AsyncButton}>
				<span class="grow"></span>
				<${AsyncButton} kind="primary" onClick=${save}>Save bridge settings</${AsyncButton}>
			</div>

			${probe && html`<div class=${cx('notice', (probe.ok || probe.status === 401) ? 'ok' : 'warn')} style="margin-top:10px">
				<${Icon} name=${(probe.ok || probe.status === 401) ? 'check' : 'alert'} size=${14} />
				<span class="mono sm">${probe.url}: ${probe.error ? probe.error : ('HTTP ' + probe.status + ' (' + probe.latencyMs + ' ms)' + (probe.status === 401 ? ' — reachable & auth enforced!' : probe.status === 503 ? ' — reachable, bridge kill switch is OFF' : ''))}</span>
			</div>`}
		</${Section}>
	</div>`
}

// ------------------------------------------------------------- 4. Grok Bot MCP tab

function GrokBotMcpTab({ info, onReload, onGoBridge }) {
	const grok = useStore((s) => s.grok)
	const bots = grok.agents || []
	const [pluginsByBot, setPluginsByBot] = useState({})
	const [scope, setScope] = useState('operate')
	const [restrictTools, setRestrictTools] = useState(true)
	const [customUrl, setCustomUrl] = useState('')

	const effectiveUrl = customUrl.trim() || (info && info.publicMcpUrl) || ''

	const loadBotPlugins = async (agentId) => {
		setPluginsByBot((p) => ({ ...p, [agentId]: { ...(p[agentId] || {}), loading: true, error: null } }))
		try {
			const r = await A.grokAgentPlugins(agentId)
			setPluginsByBot((p) => ({ ...p, [agentId]: { loading: false, error: null, plugins: (r && r.plugins) || [] } }))
		} catch (e) {
			setPluginsByBot((p) => ({ ...p, [agentId]: { loading: false, error: String((e && e.message) || e), plugins: [] } }))
		}
	}

	const attach = async (bot) => {
		const aid = bot.agentId || bot.legacyAgentId || bot.id
		if (!effectiveUrl) { toast('Configure a Public MCP URL in the Public Bridge tab first', 'warn'); return }
		const r = await A.grokAgentMcpAttach(aid, {
			name: 'dsh-fleet',
			displayName: 'DSH Fleet',
			description: 'Control plane for DSH sessions and multi-harness agents across fleet machines.',
			url: effectiveUrl,
			scope,
			tokenLabel: 'grokbot:' + (bot.name || aid.slice(0, 8)),
			allowedTools: restrictTools ? GROK_SPAWN_PRESET_TOOLS : '',
		})
		const nextPlugins = (r && r.result && r.result.plugins) || []
		setPluginsByBot((p) => ({ ...p, [aid]: { loading: false, error: null, plugins: nextPlugins } }))
		toast('Attached DSH Fleet MCP to “' + (bot.name || aid) + '”', 'ok')
		onReload()
	}

	const detach = async (bot, plugin) => {
		const aid = bot.agentId || bot.legacyAgentId || bot.id
		if (!(await confirmAsk('Detach MCP plugin “' + (plugin.displayName || plugin.name) + '” from Grok Bot “' + (bot.name || aid) + '”?', { confirm: 'Detach', danger: true }))) return
		const r = await A.grokAgentMcpDetach(aid, { pluginId: String(plugin.pluginId), name: plugin.name })
		const nextPlugins = (r && r.result && r.result.plugins) || []
		setPluginsByBot((p) => ({ ...p, [aid]: { loading: false, error: null, plugins: nextPlugins } }))
		toast('Detached ' + (plugin.displayName || plugin.name), 'ok')
	}

	return html`<div>
		${(!info || !info.publicMcpEnabled || !effectiveUrl) && html`<div class="notice warn" style="margin-bottom:14px">
			<${Icon} name="alert" size=${14} />
			<span>Grok Bot runs in the cloud and needs the <b>Public Bridge</b> enabled with a public HTTPS URL (Tailscale Funnel or Cloudflare Tunnel) to reach DSH Fleet.</span>
			<span class="grow"></span>
			<${Button} size="sm" kind="default" onClick=${onGoBridge}>Configure Public Bridge</${Button}>
		</div>`}

		<div class="card form" style="margin-bottom:14px">
			<div class="card-h"><b>Attachment defaults for Grok Bot</b></div>
			<div class="grid-2" style="margin-top:8px">
				<${Field} label="Public MCP URL" hint="Defaults to your Public Bridge URL">
					<input class="input mono sm" value=${customUrl} onInput=${(e) => setCustomUrl(e.currentTarget.value)} placeholder=${(info && info.publicMcpUrl) || 'Configure in Public Bridge tab…'} />
				</${Field}>
				<${Field} label="Token scope">
					<div class="seg">${['operate', 'read'].map((s) => html`<button key=${s} class=${cx('seg-btn', scope === s && 'on')} onClick=${() => setScope(s)}>${s}</button>`)}</div>
				</${Field}>
			</div>
			<div style="margin-top:8px">
				<${Toggle} checked=${restrictTools} onChange=${setRestrictTools} label="Restrict Grok Bot token to agent spawning & inspection tools (excludes set_session_access and answer_interaction)" />
			</div>
		</div>

		${!bots.length ? html`<${Empty} icon="bot" title="No Grok Bots connected">Connect your Grok Bot account in Settings → Grok Bot first.</${Empty}>`
		: html`<div class="card flush">
			${bots.map((bot) => {
				const aid = bot.agentId || bot.legacyAgentId || bot.id
				const st = pluginsByBot[aid]
				const plugins = (st && st.plugins) || []
				const fleetPlugin = plugins.find((p) => p.name === 'dsh-fleet' || (p.servers || []).some((s) => s.name === 'dsh-fleet'))
				return html`<div key=${aid} class="prov-row">
					<${Icon} name="bot" size=${18} />
					<div class="prov-main">
						<div class="row wrap">
							<strong>${bot.name || aid}</strong>
							<span class="muted xs mono">${aid.slice(0, 8)}</span>
							${fleetPlugin && html`<${Tag} tone="ok">dsh-fleet attached</${Tag}>`}
							${st && !st.loading && !fleetPlugin && !st.error && html`<${Tag} tone="subtle">${plugins.length} plugin${plugins.length === 1 ? '' : 's'}</${Tag}>`}
						</div>
						${bot.description && html`<div class="muted sm ellipsis">${bot.description}</div>`}
						${st && st.error && html`<div class="err-text sm">${st.error}</div>`}
						${plugins.length > 0 && html`<div class="row wrap" style="margin-top:4px">
							${plugins.map((p) => html`<span key=${String(p.pluginId || p.name)} class="chip sm">
								<b>${p.displayName || p.name}</b>
								${(p.servers || []).map((sv) => sv.url ? ' · ' + sv.url : '').join('')}
								<button class="chip-x" title="Detach" onClick=${() => detach(bot, p)}><${Icon} name="x" size=${11} /></button>
							</span>`)}
						</div>`}
					</div>
					<div class="row">
						<${AsyncButton} size="sm" kind="ghost" icon="refresh" onClick=${() => loadBotPlugins(aid)}>${st ? 'Refresh' : 'Inspect'}</${AsyncButton}>
						<${AsyncButton} size="sm" kind=${fleetPlugin ? 'default' : 'primary'} icon="zap" disabled=${!effectiveUrl} onClick=${() => attach(bot)}>${fleetPlugin ? 'Update Fleet MCP' : 'Attach Fleet MCP'}</${AsyncButton}>
					</div>
				</div>`
			})}
		</div>`}
	</div>`
}
