// Cursor: per-machine CLI chats + live runs, and account-wide Cloud Agents.
import { html, useState, useEffect, useRef, useMemo, useLayoutEffect } from '../lib/html.js'
import { useStore, getState, toast, confirmAsk } from '../lib/store.js'
import { watchRun, unwatchRun } from '../lib/live.js'
import * as A from '../lib/actions.js'
import { errorText } from '../lib/api.js'
import { href, navigate } from '../lib/router.js'
import { buildChatItems, buildRunView, sseParser, emptyCloudView, applyCloudEvent } from '../lib/cursor.js'
import { Icon, Button, AsyncButton, Spinner, Empty, Loading, ErrorBox, Pill, MachineDot, Toggle, Field, Markdown, useNow } from './ui.js'
import { UserMsg, AssistantMsg, Reasoning } from './transcript-view.js'
import { DirBrowser } from './newsession.js'
import { cx, timeAgo, fmtTime, shortPath, truncate, oneLine, prettyJson, toMs } from '../lib/util.js'

// ------------------------------------------------------------- shared rendering

function CursorTool({ t, running }) {
	const [open, setOpen] = useState(false)
	const st = t.result ? (t.result.isError ? 'err' : 'ok') : running ? 'run' : 'wait'
	return html`<div class=${cx('tool', 'st-' + st, open && 'open')}>
		<button class="tool-h" onClick=${() => setOpen(!open)}>
			<span class="tool-st">${st === 'run' ? html`<${Spinner} size=${11} />` : html`<${Icon} name=${st === 'err' ? 'x' : st === 'ok' ? 'check' : 'clock'} size=${12} />`}</span>
			<span class="tool-name">${t.name}</span><span class="tool-sum">${t.summary || ''}</span>
			<${Icon} name="chevR" size=${13} class="chev" />
		</button>
		${open && html`<div class="tool-b">
			${t.args !== undefined && html`<div class="pane"><div class="pane-h"><span>arguments</span></div><pre class="pre">${prettyJson(t.args)}</pre></div>`}
			${t.result ? html`<div class=${cx('pane', t.result.isError && 'err')}><div class="pane-h"><span>${t.result.isError ? 'error' : 'result'}</span></div><pre class="pre">${t.result.text || '(empty)'}</pre></div>` : html`<div class="tool-wait">${running ? 'Running…' : 'No result'}</div>`}
		</div>`}
	</div>`
}

function CursorItems({ items, running }) {
	return items.map((it, i) => {
		if (it.kind === 'user') return html`<${UserMsg} key=${it.key} item=${it} />`
		if (it.kind === 'assistant') return html`<${AssistantMsg} key=${it.key} item=${it} streaming=${running && i === items.length - 1} />`
		if (it.kind === 'reasoning') return html`<${Reasoning} key=${it.key} text=${it.text} live=${running && i === items.length - 1} />`
		if (it.kind === 'tool') return html`<${CursorTool} key=${it.key} t=${it} running=${running && !it.done} />`
		return null
	})
}

function useStickyScroll(dep) {
	const ref = useRef(null)
	const stick = useRef(true)
	const onScroll = () => { const el = ref.current; if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }
	useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight }, [dep])
	return [ref, onScroll]
}

// ------------------------------------------------------------- local run view

function RunOutput({ runId }) {
	const frames = useStore((s) => s.cursor.frames[runId])
	const run = useStore((s) => s.cursor.runs[runId])
	const view = useMemo(() => buildRunView(frames || []), [frames])
	const running = !run || run.status === 'running'
	return html`<div class="run-out">
		<div class="run-h">
			<${Icon} name="terminal" size=${13} />
			<span>cursor-agent run</span>
			${run && html`<${Pill} status=${run.status} />`}
			${view.init && view.init.model && html`<span class="tag subtle">${view.init.model}</span>`}
			${view.result && view.result.duration_ms != null && html`<span class="muted sm">${(view.result.duration_ms / 1000).toFixed(1)}s</span>`}
			<span class="grow"></span>
			${run && run.status === 'running' && html`<${AsyncButton} size="sm" kind="danger" icon="stop" onClick=${() => A.cancelCursorRun(run.machineId, runId)}>Cancel</${AsyncButton}>`}
		</div>
		${!frames && html`<${Loading} label="Replaying run output…" />`}
		<${CursorItems} items=${view.items} running=${running} />
		${running && frames && html`<div class="working"><${Spinner} size=${12} /><span class="shimmer">${view.spawned ? 'Working…' : 'Starting cursor-agent…'}</span></div>`}
		${view.errors.map((e, i) => html`<div key=${i} class="errorbox"><${Icon} name="alert" size=${13} /><pre class="pre sm">${e}</pre></div>`)}
		${view.exit && view.exit.code !== 0 && !view.errors.length && html`<div class="notice error">cursor-agent exited with code ${view.exit.code}${view.exit.signal ? ' (' + view.exit.signal + ')' : ''}</div>`}
	</div>`
}

function CursorComposer({ machineId, onSubmit, disabled, placeholder }) {
	const [text, setText] = useState('')
	const [mode, setMode] = useState('agent')
	const [model, setModel] = useState('')
	const [force, setForce] = useState(false)
	const [models, setModels] = useState([])
	const [busy, setBusy] = useState(false)
	const ta = useRef(null)
	useEffect(() => { A.cursorModels(machineId).then(setModels, () => setModels([])) }, [machineId])
	useEffect(() => { const el = ta.current; if (el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, innerHeight * 0.4) + 'px' } }, [text])
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
	const submit = async () => {
		const v = text.trim()
		if (!v || busy || disabled) return
		setBusy(true)
		try { await onSubmit({ prompt: v, mode, ...(model ? { model } : {}), force }); setText('') } catch {} finally { setBusy(false) }
	}
	return html`<div class="composer">
		<textarea ref=${ta} rows="1" class="composer-ta" value=${text} disabled=${disabled} placeholder=${placeholder || (disabled ? 'Unavailable' : 'Message Cursor…')}
			onInput=${(e) => setText(e.currentTarget.value)}
			onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!e.shiftKey && !coarse && !e.isComposing))) { e.preventDefault(); submit() } }}></textarea>
		<div class="composer-bar">
			<select class="input xs" value=${mode} onChange=${(e) => setMode(e.currentTarget.value)} title="Mode">
				<option value="agent">Agent</option><option value="plan">Plan</option><option value="ask">Ask</option>
			</select>
			<select class="input xs" value=${model} onChange=${(e) => setModel(e.currentTarget.value)} title="Model">
				<option value="">Default model</option>
				${models.map((m) => html`<option value=${m.id}>${m.name || m.id}</option>`)}
			</select>
			<${Toggle} checked=${force} onChange=${setForce} label="Run everything" title="--force: run shell commands and edits without asking" />
			<span class="grow"></span>
			<${Button} kind="primary" size="sm" icon="send" loading=${busy} disabled=${disabled || !text.trim()} onClick=${submit}>Run</${Button}>
		</div>
		${force && html`<div class="composer-warn"><${Icon} name="alert" size=${12} />Run everything: Cursor will execute commands and edit files without confirmation.</div>`}
	</div>`
}

function useCursorAvailability(machineId) {
	const m = useStore((s) => s.machines[machineId])
	const st = useStore((s) => s.cursor.status[machineId])
	useEffect(() => { if (m && m.online) A.loadCursorStatus(machineId) }, [machineId, m && m.online])
	return [m, st]
}

// ------------------------------------------------------------- chat page

export function CursorChatPage({ machineId, chatId }) {
	return chatId === 'new' ? html`<${CursorNewChat} machineId=${machineId} />` : html`<${CursorChat} key=${machineId + chatId} machineId=${machineId} chatId=${chatId} />`
}

function CursorChat({ machineId, chatId }) {
	const [m, st] = useCursorAvailability(machineId)
	const [data, setData] = useState(null)
	const [err, setErr] = useState(null)
	const [runId, setRunId] = useState(null)
	const runs = useStore((s) => s.cursor.runs)
	const run = runId ? runs[runId] : null
	const online = !!(m && m.online)
	const load = () => A.cursorTranscript(machineId, chatId).then((v) => { setData(v); setErr(null) }, (e) => setErr(e))
	useEffect(() => { setData(null); setErr(null); setRunId(null); if (online) load() }, [machineId, chatId, online])
	// adopt a run already in flight for this chat (started elsewhere / before reload)
	useEffect(() => {
		if (runId) return
		const live = Object.values(runs).filter((r) => r.machineId === machineId && r.chatId === chatId && r.status === 'running').sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))[0]
		if (live) setRunId(live.runId)
	}, [runs, chatId])
	useEffect(() => { if (runId) { watchRun(runId); return () => unwatchRun(runId) } }, [runId])
	// after the run ends, the CLI store has the committed turn: refetch the transcript
	const status = run && run.status
	const [settled, setSettled] = useState(false)
	useEffect(() => { if (runId && status && status !== 'running') { const t = setTimeout(() => load().then(() => setSettled(true)), 400); return () => clearTimeout(t) } setSettled(false) }, [runId, status])
	const items = useMemo(() => buildChatItems(data && data.messages), [data])
	const chat = (data && data.chat) || {}
	const frameCount = useStore((s) => (runId ? (s.cursor.frames[runId] || []).length : 0))
	const [ref, onScroll] = useStickyScroll(items.length + ':' + frameCount)
	const start = async (opts) => {
		const r = await A.startCursorRun(machineId, { chatId, cwd: chat.cwd || (m && m.info && m.info.home) || '.', ...opts })
		if (r && r.runId) { setSettled(false); setRunId(r.runId) }
	}
	const showRun = runId && !(settled && run && run.status === 'done')
	return html`<div class="session">
		<div class="s-head">
			<div class="s-head-main">
				<div class="s-title-row">${status === 'running' && html`<${Spinner} size=${14} />`}<h1 class="s-title">${chat.name || 'Cursor chat'}</h1></div>
				<div class="s-meta">
					<a class="chip" href=${href.machine(machineId)}><${MachineDot} machine=${m || { id: machineId }} />${(m && m.label) || machineId}</a>
					<span class="chip"><${Icon} name="pointer" size=${12} />cursor-agent ${(st && st.version) || ''}</span>
					${chat.cwd && html`<span class="chip mono" title=${chat.cwd}><${Icon} name="folder" size=${12} />${shortPath(chat.cwd, m && m.info && m.info.home)}</span>`}
					${chat.mode && html`<span class="chip">${chat.mode}</span>`}
					${chat.updatedAt && html`<span class="chip muted">updated ${timeAgo(chat.updatedAt)}</span>`}
				</div>
			</div>
			<div class="s-actions"><${Button} size="sm" kind="ghost" icon="refresh" onClick=${load} title="Reload transcript" /></div>
		</div>
		<div class="transcript-wrap"><div class="transcript" ref=${ref} onScroll=${onScroll}><div class="transcript-inner">
			${!online && m && html`<div class="notice warn"><${Icon} name="wifiOff" size=${13} />Machine is offline.</div>`}
			${st && !st.installed && !st.error && html`<${Empty} icon="pointer" title="Cursor CLI not installed on this machine" />`}
			${err && html`<${ErrorBox} error=${errorText(err)} onRetry=${load} />`}
			${!data && !err && online && html`<${Loading} label="Loading Cursor transcript…" />`}
			${data && !items.length && !runId && html`<${Empty} icon="message" title="Empty chat" />`}
			<${CursorItems} items=${items} running=${false} />
			${showRun && html`<${RunOutput} runId=${runId} />`}
		</div></div></div>
		<${CursorComposer} machineId=${machineId} disabled=${!online || (m && m.readOnly) || status === 'running'} placeholder=${!online ? 'Machine offline' : m && m.readOnly ? 'Machine is read-only' : status === 'running' ? 'Waiting for the current run to finish…' : 'Continue this chat…'} onSubmit=${start} />
	</div>`
}

function CursorNewChat({ machineId }) {
	const [m] = useCursorAvailability(machineId)
	const [cwd, setCwd] = useState('')
	const home = m && m.info && m.info.home
	const start = async (opts) => {
		if (!cwd) { toast('Pick a working directory first', 'warn'); throw new Error('cwd') }
		const r = await A.startCursorRun(machineId, { cwd, ...opts })
		if (r && r.runId) navigate(href.cursorRun(machineId, r.runId))
	}
	return html`<div class="session">
		<div class="s-head"><div class="s-head-main"><div class="s-title-row"><h1 class="s-title">New Cursor chat</h1></div>
			<div class="s-meta"><a class="chip" href=${href.machine(machineId)}><${MachineDot} machine=${m || { id: machineId }} />${(m && m.label) || machineId}</a>${cwd && html`<span class="chip mono"><${Icon} name="folder" size=${12} />${shortPath(cwd, home)}</span>`}</div></div></div>
		<div class="transcript-wrap"><div class="transcript"><div class="transcript-inner">
			<${Field} label="Working directory">
				${m && m.online ? html`<${DirBrowser} machineId=${machineId} value=${cwd} home=${home} onChange=${setCwd} />` : html`<div class="notice warn">Machine is offline.</div>`}
			</${Field}>
		</div></div></div>
		<${CursorComposer} machineId=${machineId} disabled=${!m || !m.online || m.readOnly} placeholder="What should Cursor do?" onSubmit=${start} />
	</div>`
}

export function CursorRunPage({ machineId, runId }) {
	const run = useStore((s) => s.cursor.runs[runId])
	const m = useStore((s) => s.machines[machineId])
	const frames = useStore((s) => s.cursor.frames[runId])
	useEffect(() => { watchRun(runId); return () => unwatchRun(runId) }, [runId])
	const view = useMemo(() => buildRunView(frames || []), [frames])
	const chatId = (run && run.chatId) || view.sessionId
	// once the chat is committed, the chat page is the canonical view
	useEffect(() => { if (chatId && run && run.status !== 'running') { const t = setTimeout(() => navigate(href.cursorChat(machineId, chatId)), 600); return () => clearTimeout(t) } }, [chatId, run && run.status])
	const [ref, onScroll] = useStickyScroll((frames || []).length)
	return html`<div class="session">
		<div class="s-head"><div class="s-head-main">
			<div class="s-title-row">${(!run || run.status === 'running') && html`<${Spinner} size=${14} />`}<h1 class="s-title">${truncate(oneLine(run && run.prompt), 90) || 'Cursor run'}</h1></div>
			<div class="s-meta">
				<a class="chip" href=${href.machine(machineId)}><${MachineDot} machine=${m || { id: machineId }} />${(m && m.label) || machineId}</a>
				${run && run.cwd && html`<span class="chip mono"><${Icon} name="folder" size=${12} />${shortPath(run.cwd, m && m.info && m.info.home)}</span>`}
				${run && html`<span class="chip muted">started ${timeAgo(run.startedAt)}</span>`}
				${chatId && html`<a class="chip" href=${href.cursorChat(machineId, chatId)}><${Icon} name="message" size=${12} />open chat</a>`}
			</div>
		</div></div>
		<div class="transcript-wrap"><div class="transcript" ref=${ref} onScroll=${onScroll}><div class="transcript-inner">
			${run && run.prompt && html`<${UserMsg} item=${{ text: run.prompt, time: run.startedAt }} />`}
			<${RunOutput} runId=${runId} />
		</div></div></div>
	</div>`
}

// ------------------------------------------------------------- cloud agents

function useCursorKey() {
	const [hint, setHint] = useState(undefined)
	useEffect(() => { A.getSettings().then((s) => setHint((s && s.cursorApiKeyHint) || null), () => setHint(null)) }, [])
	return hint
}

const NoKey = () => html`<${Empty} icon="key" title="Connect your Cursor account" action=${html`<a class="btn btn-primary btn-sm" href=${href.settings('cursor')}>Add API key in Settings</a>`}>
	Add a Cursor API key (Cursor dashboard → API Keys) to list and drive cloud agents — including the ones Grok Bot spawns.
</${Empty}>`

export function CloudPage() {
	const cloud = useStore((s) => s.cursor.cloud)
	const hint = useCursorKey()
	const [creating, setCreating] = useState(false)
	const [filter, setFilter] = useState('active')
	useNow(30000)
	useEffect(() => { if (!cloud.loaded) A.loadCloudAgents() }, [])
	const agents = cloud.agents.slice().sort((a, b) => (toMs(b.updatedAt || b.createdAt) || 0) - (toMs(a.updatedAt || a.createdAt) || 0))
	const shown = agents.filter((a) => filter === 'all' || (filter === 'active' ? a.status !== 'ARCHIVED' : a.status === 'ARCHIVED'))
	const noKey = hint === null && !agents.length
	return html`<div class="page">
		<div class="page-h"><h1>Cursor cloud agents</h1><span class="grow"></span>
			<${Button} size="sm" kind="ghost" icon="refresh" onClick=${A.loadCloudAgents} title="Refresh" />
			<${Button} size="sm" kind="primary" icon="plus" disabled=${noKey} onClick=${() => setCreating(!creating)}>New cloud agent</${Button}>
		</div>
		${creating && html`<${NewCloudAgent} onDone=${(id) => { setCreating(false); if (id) navigate(href.cloudAgent(id)) }} />`}
		${hint === undefined && !cloud.loaded ? html`<${Loading} />` : noKey ? html`<${NoKey} />` : html`
			${cloud.error && html`<${ErrorBox} error=${cloud.error} onRetry=${A.loadCloudAgents} />`}
			<div class="row"><div class="seg sm">${['active', 'archived', 'all'].map((f) => html`<button class=${cx('seg-btn', filter === f && 'on')} onClick=${() => setFilter(f)}>${f}</button>`)}</div><span class="muted sm">${agents.length} agents · account-wide (includes agents spawned by Grok Bot)</span></div>
			${!shown.length ? html`<${Empty} icon="cloud" title="No cloud agents">${agents.length ? 'None match this filter.' : 'Launch one with “New cloud agent”.'}</${Empty}>` : html`
			<div class="activity">${shown.map((a) => html`<a key=${a.id} class="act" href=${href.cloudAgent(a.id)}>
				<span class="act-state">${a.status === 'ACTIVE' ? html`<${Spinner} size=${12} />` : html`<${Icon} name="cloud" size=${13} />`}</span>
				<span class="act-main"><span class="act-title">${a.name || a.id}</span><span class="act-snip">${(a.env && a.env.type) || 'cloud'} · created ${timeAgo(a.createdAt)}${a.firstSeenAt ? '' : ''}</span></span>
				<span class="act-meta"><${Pill} status=${a.status} /><span class="muted">${timeAgo(a.updatedAt || a.createdAt)}</span></span>
			</a>`)}</div>`}`}
	</div>`
}

function NewCloudAgent({ onDone }) {
	const [prompt, setPrompt] = useState('')
	const [repo, setRepo] = useState('')
	const [ref, setRef] = useState('')
	const [model, setModel] = useState('')
	const [name, setName] = useState('')
	const [pr, setPr] = useState(false)
	const [models, setModels] = useState(null)
	const [busy, setBusy] = useState(false)
	useEffect(() => { A.cloudModels().then(setModels, () => setModels([])) }, [])
	const submit = async () => {
		setBusy(true)
		try {
			const body = { prompt: { text: prompt.trim() }, repos: [{ url: repo.trim(), ...(ref.trim() ? { startingRef: ref.trim() } : {}) }], autoCreatePR: pr }
			if (model) body.model = { id: model }
			if (name.trim()) body.name = name.trim()
			const r = await A.createCloudAgent(body)
			toast('Cloud agent launched', 'ok')
			A.loadCloudAgents()
			onDone((r && (r.id || (r.agent && r.agent.id))) || null)
		} catch {} finally { setBusy(false) }
	}
	return html`<div class="card form">
		<div class="card-h"><${Icon} name="cloud" size=${15} /><b>New cloud agent</b></div>
		<${Field} label="Prompt"><textarea class="input" rows="4" autoFocus value=${prompt} onInput=${(e) => setPrompt(e.currentTarget.value)} placeholder="Describe the task…"></textarea></${Field}>
		<div class="row wrap">
			<${Field} label="Repository URL" class="grow"><input class="input mono" value=${repo} onInput=${(e) => setRepo(e.currentTarget.value)} placeholder="https://github.com/org/repo" /></${Field}>
			<${Field} label="Starting ref"><input class="input mono" value=${ref} onInput=${(e) => setRef(e.currentTarget.value)} placeholder="main" /></${Field}>
		</div>
		<div class="row wrap">
			<${Field} label="Model"><select class="input" value=${model} onChange=${(e) => setModel(e.currentTarget.value)}>
				<option value="">${models ? 'Default' : 'Loading…'}</option>
				${(models || []).map((m) => html`<option value=${m.id}>${m.displayName || m.name || m.id}</option>`)}
			</select></${Field}>
			<${Field} label="Name" class="grow"><input class="input" value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="Optional" /></${Field}>
		</div>
		<${Toggle} checked=${pr} onChange=${setPr} label="Automatically open a pull request" />
		<div class="row end"><${Button} kind="ghost" onClick=${() => onDone(null)}>Cancel</${Button}><${Button} kind="primary" icon="send" loading=${busy} disabled=${!prompt.trim() || !/^(https?:\/\/|git@)/.test(repo.trim())} onClick=${submit}>Launch</${Button}></div>
	</div>`
}

const runIdOf = (r) => (r && (r.id || r.runId)) || null
const runActive = (r) => /RUNNING|CREATING|PENDING|ACTIVE|QUEUED/i.test(String((r && r.status) || ''))

export function CloudAgentPage({ agentId }) {
	const listed = useStore((s) => s.cursor.cloud.agents.find((a) => a.id === agentId))
	const [detail, setDetail] = useState(null)
	const [conv, setConv] = useState(null)
	const [err, setErr] = useState(null)
	const [runSel, setRunSel] = useState(null)
	const [stream, setStream] = useState(emptyCloudView())
	const [streaming, setStreaming] = useState(false)
	const ac = useRef(null)
	const agent = (detail && detail.agent) || listed || null
	const runs = (detail && detail.runs && (detail.runs.items || detail.runs)) || []
	const load = async () => {
		try {
			const [d, c] = await Promise.all([A.cloudAgent(agentId), A.cloudConversation(agentId).catch((e) => ({ error: e }))])
			setDetail(d); setConv(c); setErr(null)
			return d
		} catch (e) { setErr(e) }
	}
	useEffect(() => { setDetail(null); setConv(null); setRunSel(null); load() }, [agentId])
	// auto-attach to the latest active run
	useEffect(() => {
		if (runSel || !runs.length) return
		const latest = runs.find((r) => runIdOf(r) === (agent && agent.latestRunId)) || runs[0]
		if (latest && runActive(latest)) setRunSel(runIdOf(latest))
	}, [detail])
	useEffect(() => {
		if (!runSel) return
		const ctrl = new AbortController()
		ac.current = ctrl
		setStream(emptyCloudView())
		setStreaming(true)
		;(async () => {
			try {
				const res = await fetch(A.cloudStreamUrl(agentId, runSel), { credentials: 'same-origin', headers: { Accept: 'text/event-stream' }, signal: ctrl.signal })
				if (!res.ok || !res.body) { let msg = 'HTTP ' + res.status; try { const j = await res.json(); msg = (j.error && j.error.message) || msg } catch {} setStream((v) => ({ ...v, error: msg })); return }
				const reader = res.body.getReader()
				const dec = new TextDecoder()
				const feed = sseParser()
				for (;;) {
					const { value, done } = await reader.read()
					const evs = feed(done ? '' : dec.decode(value, { stream: true }), done)
					if (evs.length) setStream((v) => evs.reduce(applyCloudEvent, v))
					if (done) break
				}
			} catch (e) { if (e.name !== 'AbortError') setStream((v) => ({ ...v, error: e.message })) } finally {
				if (!ctrl.signal.aborted) { setStreaming(false); load() }
			}
		})()
		return () => ctrl.abort()
	}, [runSel, agentId])
	const followup = async (text, mode) => {
		const r = await A.cloudFollowup(agentId, text, mode === 'steer')
		const id = runIdOf(r) || runIdOf(r && r.run)
		const d = await load()
		if (id) setRunSel(id)
		else if (d && d.runs) { const first = (d.runs.items || d.runs)[0]; if (first) setRunSel(runIdOf(first)) }
	}
	const cur = runs.find((r) => runIdOf(r) === runSel)
	const msgs = (conv && Array.isArray(conv.messages) && conv.messages) || []
	const [ref, onScroll] = useStickyScroll(msgs.length + ':' + stream.items.length + ':' + (stream.items.length ? (stream.items[stream.items.length - 1].text || '').length : 0))
	const active = agent && agent.status === 'ACTIVE'
	return html`<div class="session">
		<div class="s-head">
			<div class="s-head-main">
				<div class="s-title-row">${active && html`<${Spinner} size=${14} />`}<h1 class="s-title">${(agent && agent.name) || agentId}</h1></div>
				<div class="s-meta">
					<span class="chip"><${Icon} name="cloud" size=${12} />Cursor cloud</span>
					${agent && html`<${Pill} status=${agent.status} />`}
					${agent && agent.env && agent.env.type && html`<span class="chip">${agent.env.type}</span>`}
					${agent && html`<span class="chip muted">created ${timeAgo(agent.createdAt)}</span>`}
					${agent && agent.url && html`<a class="chip clickable" href=${agent.url} target="_blank" rel="noopener noreferrer">cursor.com <${Icon} name="external" size=${11} /></a>`}
				</div>
			</div>
			<div class="s-actions">
				${cur && runActive(cur) && html`<${AsyncButton} size="sm" kind="danger" icon="stop" onClick=${async () => { await A.cloudCancelRun(agentId, runSel); toast('Cancel requested'); load() }}>Cancel run</${AsyncButton}>`}
				<${Button} size="sm" kind="ghost" icon="refresh" onClick=${load} title="Refresh" />
				${agent && agent.status !== 'ARCHIVED' && html`<${AsyncButton} size="sm" kind="ghost" icon="archive" title="Archive" onClick=${async () => { if (!(await confirmAsk('Archive this cloud agent?', { confirm: 'Archive' }))) return; await A.cloudArchive(agentId); toast('Agent archived', 'ok'); A.loadCloudAgents(); load() }} />`}
			</div>
		</div>
		${runs.length > 0 && html`<div class="runbar">${runs.slice(0, 12).map((r, i) => html`<button key=${runIdOf(r)} class=${cx('runpill', runSel === runIdOf(r) && 'on')} onClick=${() => setRunSel(runIdOf(r))} title=${runIdOf(r)}>
			${runActive(r) ? html`<${Spinner} size=${9} />` : null}<span>Run ${runs.length - i}</span><span class="muted">${String(r.status || '').toLowerCase()}</span><span class="muted">${r.createdAt ? timeAgo(r.createdAt) : ''}</span></button>`)}</div>`}
		<div class="transcript-wrap"><div class="transcript" ref=${ref} onScroll=${onScroll}><div class="transcript-inner">
			${err && html`<${ErrorBox} error=${errorText(err)} onRetry=${load} />`}
			${!detail && !err && html`<${Loading} />`}
			${conv && conv.error && html`<div class="notice warn">Conversation unavailable: ${errorText(conv.error)}</div>`}
			${detail && !msgs.length && !runSel && html`<${Empty} icon="message" title="No conversation yet" />`}
			${msgs.map((mm, i) => mm.type === 'user_message' ? html`<${UserMsg} key=${mm.id || i} item=${{ text: mm.text }} />` : html`<${AssistantMsg} key=${mm.id || i} item=${{ text: mm.text || '' }} />`)}
			${runSel && html`<div class="run-out">
				<div class="run-h"><${Icon} name="activity" size=${13} /><span>Live run</span>${stream.status && html`<${Pill} status=${String(stream.status).toLowerCase()} />`}<span class="grow"></span>${streaming && html`<span class="muted sm"><${Spinner} size=${10} /> streaming</span>`}</div>
				<${CursorItems} items=${stream.items} running=${streaming} />
				${stream.result && stream.result.git && html`<div class="notice info"><${Icon} name="git" size=${13} /><pre class="pre sm">${prettyJson(stream.result.git)}</pre></div>`}
				${stream.error && html`<div class="errorbox"><${Icon} name="alert" size=${13} />${stream.error}</div>`}
				${!stream.items.length && streaming && html`<div class="working"><${Spinner} size=${12} /><span class="shimmer">Waiting for events…</span></div>`}
			</div>`}
		</div></div></div>
		${agent && agent.status !== 'ARCHIVED' ? html`<${CloudComposer} onSend=${followup} running=${!!(cur && runActive(cur)) || streaming} />` : agent && html`<div class="composer-ro"><${Icon} name="archive" size=${13} /> Archived agent — read-only.</div>`}
	</div>`
}

function CloudComposer({ onSend, running }) {
	const [text, setText] = useState('')
	const [steer, setSteer] = useState(false)
	const [busy, setBusy] = useState(false)
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
	const submit = async () => { const v = text.trim(); if (!v || busy) return; setBusy(true); try { await onSend(v, steer ? 'steer' : 'queue'); setText(''); setSteer(false) } catch {} finally { setBusy(false) } }
	return html`<div class=${cx('composer', steer && 'steering')}>
		<textarea rows="2" class="composer-ta" value=${text} placeholder=${running ? (steer ? 'Steer the running agent…' : 'Queue a follow-up…') : 'Send a follow-up…'} onInput=${(e) => setText(e.currentTarget.value)}
			onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!e.shiftKey && !coarse && !e.isComposing))) { e.preventDefault(); submit() } }}></textarea>
		<div class="composer-bar"><${Toggle} checked=${steer} onChange=${setSteer} label="Steer" title="Deliver into the active run instead of starting a follow-up run" /><span class="grow"></span>
			<${Button} kind="primary" size="sm" icon="send" loading=${busy} disabled=${!text.trim()} onClick=${submit}>${steer ? 'Steer' : 'Send'}</${Button}></div>
	</div>`
}
