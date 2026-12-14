// Session view: live transcript via {"t":"follow"}, header actions, model picker, queue, composer.
import { html, useState, useEffect, useRef, useMemo, useLayoutEffect, useCallback } from '../lib/html.js'
import { useStore, openModal, confirmAsk, toast, patch, setUi } from '../lib/store.js'
import { follow, unfollow, refollow, prependPage } from '../lib/live.js'
import { buildItems, oldestSeq, effectiveQueue } from '../lib/transcript.js'
import * as A from '../lib/actions.js'
import { href, navigate } from '../lib/router.js'
import { isChild, isFork, interactionList } from '../lib/model.js'
import { Icon, ProviderIcon, Button, AsyncButton, Spinner, MachineDot, Loading, Empty, Toggle, ErrorBox, useNow } from './ui.js'
import * as H from '../lib/harness.js'
import { AccessChip } from './access.js'
import { SessionRepoChip } from './repos.js'
import { checkoutFor } from '../lib/repos.js'
import { Items } from './transcript-view.js'
import { InteractionCard } from './interactions.js'
import { cx, skey, sessionTitle, modelOf, modelLabel, fmtTokens, timeAgo, shortPath, truncate, oneLine, isMac } from '../lib/util.js'
import { markSeen } from '../lib/seen.js'
import { Workbench, WorkbenchToggles, useWorkbenchEvents, openInWorkbench } from './workbench.js'
import { isPinned, togglePin, sidechatsFor, parentOfSidechat, listStash, pushStash, removeStash, addTemplate, deleteTemplate, DEFAULT_TEMPLATES } from '../lib/prefs.js'
import { subscribeComposerContext, pushComposerContext, composeWithContext, extractTranscriptExcerpt, oneLineSnippet } from '../lib/composer-bus.js'
import { UsageChip, StatsChip, ContextChip } from './usage.js'
import { ImageScope, DraftImages } from './images.js'
import { TodoDock } from './todos.js'
import { todosOf } from '../lib/todos.js'
import { admitImages, filesFromTransfer, transferHasFiles, imageTypeOf, toPromptImage, PROMPT_IMAGE_TYPES } from '../lib/images.js'

/**
 * The follow address mode for a child: the parent's catalog entry knows it; the child's
 * own "subagent" projection may too. "unknown" is accepted by DSH 0.2 for any child, and
 * 0.1.x treats one-shot as the default.
 */
function childModeOf(row, parentId) {
	if (!parentId) return undefined
	const own = row && row.subagent && row.subagent.mode
	if (own === 'one-shot' || own === 'continuable') return own
	return modeFromParent.get(parentId + '|' + (row && row.sessionId)) || 'unknown'
}
const modeFromParent = new Map()
export function rememberChildModes(parentId, catalog) {
	if (!Array.isArray(catalog)) return
	for (const e of catalog) if (e && e.id && e.mode) modeFromParent.set(parentId + '|' + e.id, e.mode)
}

export function SessionView({ machineId, sessionId, parentSessionId, mode }) {
	const listed = useStore((s) => s.sessions[skey(machineId, sessionId)])
	// a child opened through its parent may not be in the fleet session list
	const session = listed || (parentSessionId ? { machineId, sessionId, parentSessionId, origin: 'subagent', title: null, running: false } : listed)
	const machine = useStore((s) => s.machines[machineId])
	const loaded = useStore((s) => s.loaded)
	const connOpen = useStore((s) => s.conn.status === 'open')
	const [sub, setSub] = useState(null)
	const fol = useStore((s) => (sub ? s.follows[sub] : null))
	const delegations = useStore((s) => H.delegationsOf(s.delegations, machineId, sessionId))
	const pending = useStore((s) => {
		const childIds = new Set()
		for (const c of (session && Array.isArray(session.subagentCatalog) ? session.subagentCatalog : [])) if (c && c.id) childIds.add(machineId + '|' + c.id)
		for (const d of delegations) if (d.childSession) childIds.add(d.childMachine + '|' + d.childSession)
		return interactionList(s.interactions, (i) => (i.machineId === machineId && i.sessionId === sessionId) || childIds.has(i.machineId + '|' + i.sessionId))
	})

	// Subagent sessions must be followed through their durable parent address (DSH 0.2
	// rejects a plain session address for them). Use the route's parent, else the row's.
	// A fork also names its source in parentSessionId but is an ordinary session.
	const parentId = parentSessionId || (listed && isChild(listed) ? listed.parentSessionId : null) || null
	const childMode = mode || childModeOf(listed, parentId)
	useEffect(() => {
		const extra = parentId ? { address: { kind: 'subagent', parentSessionId: parentId, childSessionId: sessionId, mode: childMode } } : {}
		const id = follow(machineId, sessionId, extra)
		setSub(id)
		return () => unfollow(id)
	}, [machineId, sessionId, parentId, childMode])

	// Viewing a session marks it read: on open, whenever it finishes while open, and when
	// the tab regains focus. A background tab does not count as having seen it.
	const finishedAt = session && session.finishedAt
	useEffect(() => {
		const mark = () => { if (document.visibilityState === 'visible') markSeen(machineId, sessionId) }
		mark()
		document.addEventListener('visibilitychange', mark)
		window.addEventListener('focus', mark)
		return () => { document.removeEventListener('visibilitychange', mark); window.removeEventListener('focus', mark) }
	}, [machineId, sessionId, finishedAt])

	// a follow that ended because the machine dropped is re-opened when it comes back
	const online = !!(machine && machine.online)
	useEffect(() => { if (sub && fol && fol.ended && online && connOpen) { const t = setTimeout(() => refollow(sub), 800); return () => clearTimeout(t) } }, [online, connOpen, fol && fol.ended])

	if (loaded && !machine) return html`<div class="page"><${Empty} icon="server" title="Unknown machine">This machine is not registered with the hub. <a href="#/">Back to overview</a></${Empty}></div>`
	const tr = fol && fol.tr
	const readOnly = isChild(session) || (machine && machine.readOnly)
	// Fork at a completed turn (DSH's "branch from here"): seq anchors the cut at the first
	// turn/end at or after it; undefined forks the latest completed turn.
	const forkAt = async (seq) => {
		const r = await A.forkSession(machineId, sessionId, seq, session && session.title)
		if (r && r.sessionId) { toast('Forked session', 'ok'); navigate(href.session(machineId, r.sessionId)) }
	}
	const canFork = online && !readOnly
	const [scSeed, setScSeed] = useState(null)
	const [searchOpen, setSearchOpen] = useState(false)
	const onSidechatSeed = useCallback((seed) => setScSeed(seed), [])
	useEffect(() => {
		const onKey = (e) => {
			if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
				e.preventDefault()
				setSearchOpen(true)
			}
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [])
	useWorkbenchEvents(machineId, sessionId, onSidechatSeed)
	const wbOpen = useStore((s) => s.ui.wbOpen)
	const onReply = useCallback((item, selectedText) => {
		const raw = (selectedText || item.text || '').trim()
		if (!raw) return
		const role = item.kind === 'user' ? 'user' : 'assistant'
		pushComposerContext(machineId + '|' + sessionId, { kind: 'reply', role, text: raw.slice(0, 3500), snippet: oneLineSnippet(raw, 80) })
		document.dispatchEvent(new CustomEvent('fleet:focus-composer'))
	}, [machineId, sessionId])
	const onAskSidechat = useCallback((item, selectedText) => {
		const raw = (selectedText || item.text || '').trim()
		if (!raw) return
		const role = item.kind === 'user' ? 'User' : 'Assistant'
		const title = sessionTitle(session)
		openInWorkbench({ tab: 'sidechat', seedChip: { kind: 'main', title: title + ' (' + role + ')', text: '**' + role + ':**\n' + raw.slice(0, 4500), snippet: role + ': ' + oneLineSnippet(raw, 72) } })
	}, [machineId, sessionId, session && session.title])
	const running = !!(session && session.running) || !!(tr && tr.streams && Object.keys(tr.streams).length > 0)
	const queue = useMemo(() => effectiveQueue(fol, tr), [fol && fol.control, tr && tr.inbox])
	return html`<div class=${cx('session-split', wbOpen && 'wb-on')}>
		<div class="session">
		<${SessionHeader} machine=${machine} session=${session} machineId=${machineId} sessionId=${sessionId} tr=${tr} forkAt=${forkAt} searchOpen=${searchOpen} onToggleSearch=${() => setSearchOpen((o) => !o)} />
		${searchOpen && html`<${SessionSearchBar} machineId=${machineId} sessionId=${sessionId} onClose=${() => setSearchOpen(false)} />`}
		<${SubagentBar} machineId=${machineId} sessionId=${sessionId} online=${online} running=${running} catalog=${session && session.subagentCatalog} />
		<${TranscriptPane} fol=${fol} sub=${sub} machine=${machine} session=${session} pending=${pending} onFork=${canFork ? forkAt : null} onReply=${!readOnly ? onReply : null} onAskSidechat=${!readOnly && online ? onAskSidechat : null} />
		<${TodoDock} todos=${todosOf(session, tr)} />
		${queue.length > 0 && html`<${QueuePanel} queue=${queue} machineId=${machineId} sessionId=${sessionId} running=${running} disabled=${!online || readOnly} />`}
		${readOnly
			? html`<div class="composer-ro"><${Icon} name="lock" size=${13} /> ${isChild(session) ? 'Subagent session — read-only. Steer it through its parent session.' : 'This machine is read-only.'}${isChild(session) && session.parentSessionId ? html` <a href=${href.session(machineId, session.parentSessionId)}>Open parent</a>` : ''}</div>`
			: html`<${Composer} machineId=${machineId} sessionId=${sessionId} running=${running} disabled=${!online} commands />`}
		</div>
		${wbOpen && html`<${Workbench} machine=${machine} session=${session} machineId=${machineId} sessionId=${sessionId} mainTr=${tr} pendingSeed=${scSeed} onConsumeSeed=${() => setScSeed(null)} />`}
	</div>`
}

// ------------------------------------------------------------- header

function SessionHeader({ machine, session, machineId, sessionId, tr, forkAt, searchOpen, onToggleSearch }) {
	const wbOpen = useStore((s) => s.ui.wbOpen)
	const pinned = useStore((s) => isPinned(s.prefs, machineId, sessionId))
	const machineSessions = useStore((s) => (session && !(session.permissions && session.permissions.options) ? Object.values(s.sessions).filter((x) => x.machineId === machineId && x.permissions && x.permissions.options).slice(0, 1) : []))
	const [editing, setEditing] = useState(false)
	const [title, setTitle] = useState('')
	const online = !!(machine && machine.online)
	const child = isChild(session)
	const fork = isFork(session)
	const sideParentRef = useStore((s) => parentOfSidechat(s.prefs, machineId, sessionId))
	const sideParent = useStore((s) => (sideParentRef ? s.sessions[skey(sideParentRef.machineId, sideParentRef.sessionId)] : null))
	const source = useStore((s) => (fork ? s.sessions[skey(machineId, session.parentSessionId)] : null))
	const openDockedInParent = () => {
		if (!sideParentRef) return
		const pk = skey(sideParentRef.machineId, sideParentRef.sessionId)
		patch('wb', (w) => ({ ...w, sidechat: { ...(w.sidechat || {}), [pk]: sessionId } }))
		setUi({ wbOpen: true, wbTab: 'sidechat' })
		navigate(href.session(sideParentRef.machineId, sideParentRef.sessionId))
	}
	const ro = !online || (machine && machine.readOnly)
	const t = sessionTitle(session)
	const sel = modelOf(session)
	const tokens = session && session.tokens
	const ctx = (session && session.context) || (tr && tr.projections && tr.projections.values && tr.projections.values.contextPressure) || {}
	const used = ctx.pressureTokens ?? ctx.projectedTokens
	const pct = used && ctx.contextWindow ? Math.min(100, (used / ctx.contextWindow) * 100) : null
	const totalTok = tokens ? (tokens.uncachedInputTokens || 0) + (tokens.cacheReadTokens || 0) + (tokens.cacheWriteTokens || 0) + (tokens.outputTokens || 0) : null
	const [menu, setMenu] = useState(false)
	// The folder chip is redundant when the repo chip already names this exact folder.
	const inRepoRoot = useStore((s) => { const c = session && session.cwd ? checkoutFor(s, machineId, session.cwd) : null; return !!(c && c.path === session.cwd) })
	const titleRef = useRef(null)
	useLayoutEffect(() => { if (editing && titleRef.current) { titleRef.current.focus(); titleRef.current.select() } }, [editing])
	useEffect(() => {
		if (!menu) return
		const close = () => setMenu(false)
		const t = setTimeout(() => document.addEventListener('pointerdown', close, { once: true }), 0)
		return () => { clearTimeout(t); document.removeEventListener('pointerdown', close) }
	}, [menu])

	const startRename = () => { if (!ro && !child) { setTitle(t); setEditing(true) } }
	const cancelRename = () => { titleRef.current = null; setEditing(false) }
	const save = async () => {
		if (!titleRef.current) return // already saved or cancelled
		titleRef.current = null
		const v = title.trim()
		setEditing(false)
		if (v && v !== t) {
			try {
				await A.renameSession(machineId, sessionId, v)
				toast('Session renamed', 'ok', 1600)
			} catch {}
		}
	}
	const doFork = () => forkAt()
	const doArchive = async () => {
		if (!(await confirmAsk('Archive this session? It stays on the host and can be restored from the host UI.', { confirm: 'Archive' }))) return
		await A.archiveSession(machineId, sessionId)
		toast('Session archived', 'ok')
	}
	const doStop = async () => { await A.cancelSession(machineId, sessionId); toast('Stop requested') }
	return html`<div class="s-head">
		<div class="s-head-main">
			<div class="s-title-row">
				${session && session.running && html`<${Spinner} size=${14} />`}
				${editing
					? html`<input ref=${titleRef} class="input title-input" value=${title} onInput=${(e) => setTitle(e.currentTarget.value)} onBlur=${save} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); save() } if (e.key === 'Escape') { e.stopPropagation(); cancelRename() } }} />`
					: html`<h1 class=${cx('s-title', !ro && !child && 'editable')} title=${ro || child ? t : 'Click to rename'} onClick=${startRename}>${t}</h1>`}
			</div>
			<div class="s-meta">
				<a class="chip" href=${href.machine(machineId)}><${MachineDot} machine=${machine || { id: machineId }} />${(machine && machine.label) || machineId}</a>
				${session && session.cwd && html`<${SessionRepoChip} machineId=${machineId} cwd=${session.cwd} machine=${machine} />`}
				${session && session.cwd && !inRepoRoot && html`<span class="chip mono" title=${session.cwd}><${Icon} name="folder" size=${12} />${shortPath(session.cwd, machine && machine.info && machine.info.home)}</span>`}
				${child && (session && session.parentSessionId ? html`<a class="chip warn" href=${href.session(machineId, session.parentSessionId)} title="Open parent session"><${Icon} name="bot" size=${12} />subagent · parent</a>` : html`<span class="chip warn"><${Icon} name="bot" size=${12} />subagent</span>`)}
				${sideParentRef && html`<a class="chip tone-accent" href=${href.session(sideParentRef.machineId, sideParentRef.sessionId)} title=${'Parent thread: ' + sessionTitle(sideParent || { sessionId: sideParentRef.sessionId })}><${Icon} name="sidechat" size=${12} /><span class="ellipsis fork-src">side chat of ${sideParent ? sessionTitle(sideParent) : 'parent session'}</span></a>`}
				${sideParentRef && html`<button class="chip clickable" onClick=${openDockedInParent} title="Return to parent session with this side chat docked open"><${Icon} name="panel" size=${12} />Dock in parent</button>`}
				${fork && (!sideParentRef || sideParentRef.sessionId !== session.parentSessionId) && html`<a class="chip" href=${href.session(machineId, session.parentSessionId)} title=${'Forked from ' + sessionTitle(source || { sessionId: session.parentSessionId })}><${Icon} name="fork" size=${12} /><span class="ellipsis fork-src">from ${source ? sessionTitle(source) : 'source session'}</span></a>`}
				${session && session.agentPreset && html`<span class="chip">${session.agentPreset}</span>`}
				${!online && machine && html`<span class="chip err"><${Icon} name="wifiOff" size=${12} />offline · stale</span>`}
				<${ModelChip} machineId=${machineId} sessionId=${sessionId} sel=${sel} disabled=${ro || child} />
				${session && html`<${AccessChip} machineId=${machineId} session=${session} machineSessions=${machineSessions} disabled=${ro || child} />`}
				<${GoalChip} machineId=${machineId} sessionId=${sessionId} goal=${(session && session.goal) || (tr && tr.projections && tr.projections.values && tr.projections.values.goal)} disabled=${ro || child} />
				<${UsageChip} session=${session} />
				<${StatsChip} session=${session} />
				<${ContextChip} session=${session} tr=${tr} />
			</div>
		</div>
		<div class="s-actions">
			${session && html`<${WorkbenchToggles} compact=${wbOpen} machineId=${machineId} sessionId=${sessionId} />`}
			${session && session.running && html`<${AsyncButton} kind="danger" size="sm" icon="stop" disabled=${ro} onClick=${doStop} title="Stop the current turn">Stop</${AsyncButton}>`}
			<${Button} size="sm" kind=${searchOpen ? 'default' : 'ghost'} icon="search" title="Search this session (Ctrl/⌘+F)" aria-pressed=${searchOpen} onClick=${onToggleSearch} />
			${!child && html`<${Button} class="hide-sm" size="sm" kind=${pinned ? 'default' : 'ghost'} icon="pin" title=${pinned ? 'Unpin session from sidebar' : 'Pin session to top of sidebar'} onClick=${() => togglePin(machineId, sessionId)} />`}
			<div class="s-actions-menu">
				<${Button} size="sm" kind="ghost" icon="more" onClick=${() => setMenu(!menu)} title="Session actions (Fork, Delegate, Hand off, Grok, Archive)" aria-label="More actions" />
				${menu && html`<div class="menu" onPointerDown=${(e) => e.stopPropagation()} onClick=${() => setMenu(false)}>
					${!child && html`<button class="only-mobile-row" onClick=${() => togglePin(machineId, sessionId)}><${Icon} name="pin" size=${14} />${pinned ? 'Unpin session' : 'Pin session'}</button>`}
					${session && session.cwd && html`<button class="only-mobile-row" onClick=${() => openInWorkbench({ tab: 'changes' })}><${Icon} name="diff" size=${14} />Changes & Git</button>`}
					${session && session.cwd && html`<button class="only-mobile-row" onClick=${() => openInWorkbench({ tab: 'terminal' })}><${Icon} name="terminal" size=${14} />Terminal</button>`}
					<button class="only-mobile-row" onClick=${() => openInWorkbench({ tab: 'preview' })}><${Icon} name="globe" size=${14} />Preview server</button>
					<button disabled=${ro || child} onClick=${startRename}><${Icon} name="pencil" size=${14} />Rename session</button>
					<button disabled=${ro || child} onClick=${doFork}><${Icon} name="fork" size=${14} />Fork session</button>
					<button disabled=${ro || child || !(session && session.cwd)} onClick=${() => openModal('delegate', { parentMachine: machineId, parentSession: sessionId, cwd: session.cwd })}><${Icon} name="zap" size=${14} />Delegate task</button>
					<button disabled=${ro || child || !(session && session.cwd)} onClick=${() => openModal('handoff', { machineId, cwd: session.cwd, sourceLabel: 'DSH · ' + t, context: extractTranscriptExcerpt(tr, { maxMessages: 10, maxChars: 12000 }) })}><${Icon} name="swap" size=${14} />Hand off</button>
					<button onClick=${() => openModal('grok-dispatch', { origin: { machineId, sessionId } })}><${Icon} name="bot" size=${14} />Send to Grok</button>
					<div class="menu-sep"></div>
					<button disabled=${ro || child} onClick=${doArchive}><${Icon} name="archive" size=${14} />Archive session</button>
				</div>`}
			</div>
		</div>
	</div>`
}


function SessionSearchBar({ machineId, sessionId, onClose }) {
	const [q, setQ] = useState('')
	const [hits, setHits] = useState(null)
	const [loading, setLoading] = useState(false)
	const inputRef = useRef(null)
	useEffect(() => { inputRef.current && inputRef.current.focus() }, [])
	useEffect(() => {
		const term = q.trim()
		if (term.length < 2) { setHits(null); setLoading(false); return }
		const ac = new AbortController()
		setLoading(true)
		const t = setTimeout(async () => {
			try {
				const r = await A.searchSession(machineId, sessionId, term, ac.signal)
				if (!ac.signal.aborted) setHits((r && r.items) || [])
			} catch (e) {
				if (e && e.name !== 'AbortError' && !ac.signal.aborted) setHits([])
			} finally { if (!ac.signal.aborted) setLoading(false) }
		}, 200)
		return () => { clearTimeout(t); ac.abort() }
	}, [q, machineId, sessionId])
	const jumpToSnippet = (hit) => {
		const needle = q.trim().toLowerCase()
		const root = document.querySelector('.transcript')
		if (!root || !needle) return
		const nodes = [...root.querySelectorAll('.msg')]
		const hitNode = nodes.find((n) => (n.textContent || '').toLowerCase().includes(needle))
		if (hitNode) {
			hitNode.scrollIntoView({ behavior: 'smooth', block: 'center' })
			hitNode.classList.add('grok-row-flash')
			setTimeout(() => hitNode.classList.remove('grok-row-flash'), 2200)
		} else {
			toast('Match is in an earlier page — scroll up to load earlier turns', 'info', 2600)
		}
	}
	return html`<div class="chat-search-bar">
		<div class="chat-search-input">
			<${Icon} name="search" size=${13} />
			<input ref=${inputRef} type="search" placeholder="Search messages in this session…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }} />
			${loading ? html`<${Spinner} size=${12} />` : hits && html`<span class="muted xs">${hits.length} match${hits.length === 1 ? '' : 'es'}</span>`}
			<${Button} size="sm" kind="ghost" icon="x" aria-label="Close search" onClick=${onClose} />
		</div>
		${hits && html`<div class="chat-search-results">
			${!hits.length ? html`<div class="muted sm" style=${{ padding: '6px 10px' }}>No matching messages in this session.</div>` : hits.map((h, i) => html`<button key=${String(h.seq || i) + ':' + i} class="chat-search-hit" onClick=${() => jumpToSnippet(h)}>
				<span class="tag">${h.role === 'user' ? 'you' : h.role || 'msg'}</span>
				<span class="chat-search-snip">${truncate(oneLine(h.snippet || ''), 160)}</span>
				<span class="muted xs">${h.time ? timeAgo(h.time) : (h.seq ? '#' + h.seq : '')}</span>
			</button>`)}
		</div>`}
	</div>`
}

function ModelChip({ machineId, sessionId, sel, disabled }) {
	// A session that has not picked or used a model yet runs on the machine's current
	// default: name it instead of a generic "Default model".
	const [hostDefault, setHostDefault] = useState(null)
	useEffect(() => {
		if (sel && sel.model) return
		let alive = true
		A.modelCatalog(machineId).then((c) => alive && setHostDefault((c && c.default) || null), () => {})
		return () => { alive = false }
	}, [machineId, !!(sel && sel.model)])
	const shown = sel && sel.model ? sel : hostDefault
	const isDefault = !(sel && sel.model)
	return html`<button class=${cx('chip', 'model-chip', !disabled && 'clickable')} disabled=${disabled} title=${shown ? shown.provider + ' / ' + shown.model + (isDefault ? ' (machine default)' : '') : 'Host default model'} onClick=${() => openModal('model-picker', { machineId, sessionId, sel, note: "Like DSH, this also becomes the machine's default for new sessions." })}>
		<${Icon} name="sparkle" size=${12} />${modelLabel(shown)}${isDefault && shown && html`<span class="muted"> · default</span>`}${!disabled && html`<${Icon} name="chevD" size=${11} />`}
	</button>`
}

export function ModelPicker({ machineId, sel, onPick, onClose, title = 'Choose model', allowDefault, note }) {
	const [cat, setCat] = useState(null)
	const [err, setErr] = useState(null)
	const [q, setQ] = useState('')
	const [pick, setPick] = useState(sel ? { provider: sel.provider, model: sel.model } : null)
	const [effort, setEffort] = useState(sel ? sel.reasoningEffort || '' : '')
	const [busy, setBusy] = useState(false)
	const load = (force) => { setErr(null); A.modelCatalog(machineId, force).then(setCat, (e) => setErr(e)) }
	useEffect(() => load(false), [machineId])
	const groups = (cat && Array.isArray(cat.groups) ? cat.groups : [])
	const term = q.trim().toLowerCase()
	const filtered = groups.map((g) => ({ ...g, models: (g.models || []).filter((m) => !term || (m.name || '').toLowerCase().includes(term) || (m.id || '').toLowerCase().includes(term)) })).filter((g) => g.models.length)
	const findModel = (p) => { if (!p) return null; const g = groups.find((x) => x.id === p.provider); return g && (g.models || []).find((m) => m.id === p.model) }
	const curModel = findModel(pick)
	const efforts = (curModel && curModel.reasoning && curModel.reasoning.efforts) || []
	useEffect(() => {
		if (!curModel) return
		const r = curModel.reasoning
		if (!r) { setEffort(''); return }
		if (!r.efforts.some((e) => e.id === effort)) setEffort(r.defaultEffort || (r.efforts.find((e) => e.id === 'high') || r.efforts[0] || {}).id || '')
	}, [pick && pick.provider, pick && pick.model, cat])
	const shown = filtered.reduce((n, g) => n + g.models.length, 0)
	const LIMIT = 200
	let budget = LIMIT
	const apply = async () => {
		if (!pick) return
		setBusy(true)
		try { await onPick({ provider: pick.provider, model: pick.model, ...(effort ? { reasoningEffort: effort } : {}) }); onClose() } catch {} finally { setBusy(false) }
	}
	return html`<div class="modal-body model-picker">
		<div class="modal-h"><h2>${title}</h2><${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" /></div>
		${note && html`<div class="mp-note muted sm">${note}</div>`}
		<div class="mp-search"><${Icon} name="search" size=${14} /><input class="input" autoFocus placeholder="Filter models…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} /></div>
		<div class="mp-list">
			${!cat && !err && html`<${Loading} label="Loading model catalog…" />`}
			${err && html`<${ErrorBox} error=${err} onRetry=${() => load(true)} />`}
			${cat && allowDefault && !term && html`<button class=${cx('mp-item', !pick && 'sel')} onClick=${() => setPick(null)}><span class="mp-name">Host default</span><span class="mp-id">${cat.default ? cat.default.model : ''}</span></button>`}
			${cat && !shown && html`<div class="muted pad">No models match “${q}”.</div>`}
			${filtered.map((g) => {
				if (budget <= 0) return null
				const ms = g.models.slice(0, budget)
				budget -= ms.length
				return html`<div class="mp-group" key=${g.id}>
					<div class="mp-group-h">${g.name || g.id}<span>${g.models.length}</span></div>
					${ms.map((m) => {
						const on = pick && pick.provider === g.id && pick.model === m.id
						const isDefault = cat.default && cat.default.provider === g.id && cat.default.model === m.id
						return html`<button key=${m.id} class=${cx('mp-item', on && 'sel')} onClick=${() => setPick({ provider: g.id, model: m.id })} onDblClick=${apply}>
							<span class="mp-name">${m.name || m.id}${isDefault && html`<span class="tag">default</span>`}${m.reasoning && html`<span class="tag subtle">reasoning</span>`}</span>
							<span class="mp-id">${m.id}</span>
						</button>`
					})}
				</div>`
			})}
			${shown > LIMIT && html`<div class="muted pad sm">Showing ${LIMIT} of ${shown}. Refine the filter to see more.</div>`}
		</div>
		<div class="modal-f">
			${efforts.length > 0 && html`<label class="effort">Effort
				<select class="input sm" value=${effort} onChange=${(e) => setEffort(e.currentTarget.value)}>
					${efforts.map((e) => html`<option value=${e.id}>${e.name || e.id}</option>`)}
				</select></label>`}
			<span class="grow"></span>
			<${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}>
			<${Button} kind="primary" loading=${busy} disabled=${!pick && !allowDefault} onClick=${apply}>Apply</${Button}>
		</div>
	</div>`
}

// ------------------------------------------------------------- transcript

function TranscriptPane({ fol, sub, machine, session, pending, onFork, onReply, onAskSidechat }) {
	const scroller = useRef(null)
	const stick = useRef(true)
	const [loadingMore, setLoadingMore] = useState(false)
	const [newBelow, setNewBelow] = useState(false)
	const tr = fol && fol.tr
	const items = useMemo(() => (tr ? buildItems(tr) : []), [tr])
	const imageScope = useMemo(() => (fol ? { machineId: fol.machineId, sessionId: fol.sessionId } : null), [fol && fol.machineId, fol && fol.sessionId])
	const running = !!(session && session.running)
	const last = items.length ? items[items.length - 1] : null
	const sig = items.length + ':' + (last
		? (last.blocks
			? last.blocks.map((b) => (b.text || '').length + ':' + (b.args || '').length + ':' + (b.name || '')).join(',')
			: last.key + ':' + (last.subcalls ? last.subcalls.length + '/' + last.subcalls.filter((x) => x.done).length : '') + ':' + (last.result ? 1 : 0))
		: '') + ':' + pending.length

	const onScroll = () => {
		const el = scroller.current
		if (!el) return
		const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
		stick.current = near
		if (near) setNewBelow(false)
	}
	useLayoutEffect(() => {
		const el = scroller.current
		if (!el) return
		if (stick.current) el.scrollTop = el.scrollHeight
		else setNewBelow(true)
	}, [sig])
	// first load always jumps to the bottom
	useLayoutEffect(() => { stick.current = true }, [sub])

	const loadEarlier = async () => {
		if (!tr || loadingMore) return
		const el = scroller.current
		const before = el ? el.scrollHeight - el.scrollTop : 0
		setLoadingMore(true)
		try {
			const v = await A.pageSession(fol.machineId, fol.sessionId, tr.cursor, oldestSeq(tr), 30)
			prependPage(sub, (v && v.records) || [], !!(v && v.hasMore))
			requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - before })
		} catch {} finally { setLoadingMore(false) }
	}
	const jump = () => { const el = scroller.current; if (el) { el.scrollTop = el.scrollHeight; stick.current = true; setNewBelow(false) } }

	let body
	if (!fol || !tr || !tr.loaded) {
		body = fol && fol.ended ? html`<${ErrorBox} error=${fol.error || 'The live transcript stream ended.'} onRetry=${() => refollow(sub)} />` : html`<${Loading} label=${machine && !machine.online ? 'Machine is offline — waiting for it to reconnect…' : 'Opening live transcript…'} />`
	} else if (!items.length) {
		body = html`<${Empty} icon="message" title=${session && session.blank ? 'New session' : 'Nothing to show yet'}>${session && session.blank ? 'Send the first prompt below.' : 'Visible messages will appear here.'}</${Empty}>`
	} else {
		body = html`<${ImageScope.Provider} value=${imageScope}><${Items} items=${items} running=${running} onFork=${onFork} onReply=${onReply} onAskSidechat=${onAskSidechat} /></${ImageScope.Provider}>`
	}
	return html`<div class="transcript-wrap">
		<div class="transcript" ref=${scroller} onScroll=${onScroll}>
			<div class="transcript-inner">
				${tr && tr.hasMore && html`<div class="load-earlier"><${Button} size="sm" kind="ghost" loading=${loadingMore} icon="arrowUp" onClick=${loadEarlier}>Load earlier messages</${Button}></div>`}
				${body}
				${fol && fol.ended && tr && tr.loaded && html`<div class="notice warn"><${Icon} name="wifiOff" size=${13} />Live stream ended${fol.error ? ': ' + fol.error : ''}. <button class="linkbtn" onClick=${() => refollow(sub)}>Reconnect</button></div>`}
				${running && tr && tr.loaded && !items.some((i) => i.kind === 'stream') && html`<div class="working"><${Spinner} size=${12} /><span class="shimmer">Working…</span></div>`}
				${pending.length > 0 && html`<div class="inline-interactions">${pending.map((i) => html`<${InteractionCard} key=${i.eventId} i=${i} compact />`)}</div>`}
			</div>
		</div>
		${newBelow && html`<button class="new-below" onClick=${jump}><${Icon} name="chevD" size=${14} />New activity</button>`}
	</div>`
}

// ------------------------------------------------------------- goal

function GoalChip({ machineId, sessionId, goal: raw, disabled }) {
	const [live, setLive] = useState(undefined) // GoalView from goals/get (has activation)
	const [open, setOpen] = useState(false)
	const [objective, setObjective] = useState('')
	const proj = A.normGoal(raw)
	const g = live !== undefined ? A.normGoal(live) : proj
	// refresh the authoritative view when the projection revision changes
	const rev = proj ? proj.id + ':' + proj.revision : 'none'
	useEffect(() => { setLive(undefined) }, [rev])
	const refresh = () => A.getGoal(machineId, sessionId).then((v) => setLive(v || null), () => {})
	useEffect(() => { if (open) refresh() }, [open])
	useEffect(() => {
		if (!open) return
		const close = (e) => { if (!e.target.closest || !e.target.closest('.goal-pop, .goal-chip')) setOpen(false) }
		document.addEventListener('pointerdown', close)
		return () => document.removeEventListener('pointerdown', close)
	}, [open])
	if (!g && disabled) return null
	const act = async (action) => {
		const v = await A.goalAction(machineId, sessionId, action, g)
		if (action === 'clear') setLive(null)
		else if (v && v.id) setLive(v)
		else await refresh()
		toast('Goal ' + (action === 'clear' ? 'cleared' : action === 'pause' ? 'paused' : action === 'resume' ? 'resumed' : 'completed'), 'ok')
	}
	const tone = !g ? '' : g.phase === 'active' ? 'accent' : g.phase === 'blocked' ? 'err' : g.phase === 'complete' ? 'ok' : 'muted'
	return html`<span class="goal-wrap">
		<button class=${cx('chip goal-chip clickable', tone && 'tone-' + tone)} onClick=${() => setOpen(!open)} title=${g ? g.objective : 'Set a goal'}>
			<${Icon} name="zap" size=${12} />${g ? html`<span class="ellipsis goal-text">${truncate(g.objective, 40)}</span><span class="goal-phase">${g.phase}</span>` : 'Goal'}
		</button>
		${open && html`<div class="goal-pop">
			${g ? html`
				<div class="goal-obj">${g.objective}</div>
				<div class="muted sm">${g.phase}${g.activation ? ' · ' + g.activation : ''} · round ${g.roundsStarted ?? 0}/${g.maxGoalRounds ?? '∞'}${g.updatedAt ? ' · ' + timeAgo(g.updatedAt) : ''}</div>
				${g.blockedReason && html`<div class="errorbox sm">${g.blockedReason.message || g.blockedReason.code}</div>`}
				<div class="row wrap">
					${g.phase === 'active' && html`<${AsyncButton} size="sm" disabled=${disabled} onClick=${() => act('pause')}>Pause</${AsyncButton}>`}
					${(g.phase === 'paused' || g.phase === 'blocked') && html`<${AsyncButton} size="sm" disabled=${disabled} onClick=${() => act('resume')}>Resume</${AsyncButton}>`}
					${g.phase !== 'complete' && html`<${AsyncButton} size="sm" kind="ghost" disabled=${disabled} onClick=${() => act('complete')}>Complete</${AsyncButton}>`}
					<${AsyncButton} size="sm" kind="danger-ghost" disabled=${disabled} onClick=${() => act('clear')}>Clear</${AsyncButton}>
				</div>`
			: html`
				<div class="muted sm">A goal keeps the agent working across turns until the objective is met.</div>
				<textarea class="input" rows="3" placeholder="Objective…" value=${objective} onInput=${(e) => setObjective(e.currentTarget.value)}></textarea>
				<div class="row end"><${AsyncButton} size="sm" kind="primary" disabled=${disabled || !objective.trim()} onClick=${async () => { await A.createGoal(machineId, sessionId, objective.trim()); setObjective(''); await refresh(); toast('Goal set', 'ok') }}>Set goal</${AsyncButton}></div>`}
		</div>`}
	</span>`
}

// ------------------------------------------------------------- subagents

function SubagentBar({ machineId, sessionId, online, running, catalog }) {
	// DSH >= 0.2 publishes direct children as the live "subagentCatalog" projection on the
	// parent (the hub passes it through). DSH 0.1.x has no projection but a subagents/list call.
	const hasProjection = Array.isArray(catalog)
	if (hasProjection) rememberChildModes(sessionId, catalog)
	const [cat, setCat] = useState(null)
	const load = () => A.listSubagents(machineId, sessionId).then(setCat, () => setCat(null))
	useEffect(() => { if (online && !hasProjection) load() }, [machineId, sessionId, online, hasProjection])
	// re-poll while the parent runs (children appear mid-turn) - only for the legacy call
	useEffect(() => { if (hasProjection || !running || !online) return; const t = setInterval(load, 8000); return () => clearInterval(t) }, [running, online, hasProjection])
	const sessions = useStore((s) => s.sessions)
	const raw = hasProjection ? catalog : (cat && cat.entries) || []
	const entries = raw.filter((e) => e && e.id && e.mode !== 'external').map((e) => {
		const row = sessions[skey(machineId, e.id)]
		return { ...e, activity: e.activity || (row && row.running ? 'running' : undefined) }
	})
	const dels = useStore((s) => H.delegationsOf(s.delegations, machineId, sessionId))
	const machines = useStore((s) => s.machines)
	if (!entries.length && !dels.length) return null
	return html`<div class="runbar subagents">
		<span class="muted sm"><${Icon} name="bot" size=${12} /> Lineage</span>
		${entries.map((e) => html`<a key=${e.id} class="runpill" href=${href.subagent(machineId, sessionId, e.id, e.mode)} title=${e.id}>
			${e.activity === 'running' ? html`<${Spinner} size=${9} />` : html`<${ProviderIcon} driver="dsh" size=${10} />`}<span>${e.label || e.id.slice(0, 16)}</span><span class="muted">${e.mode}</span>${e.hasChildren && html`<span class="muted">+</span>`}
		</a>`)}
		${dels.map((d) => {
			const link = d.childSession ? (d.childDriver === 'dsh' ? href.session(d.childMachine, d.childSession) : href.harnessThread(d.childMachine, d.childInstance || d.childDriver, d.childSession)) : null
			const mLbl = (machines[d.childMachine] && machines[d.childMachine].label) || d.childMachine
			return html`<span key=${d.id} class=${cx('runpill del-pill', 'st-' + d.status)} title=${d.prompt}>
				${d.status === 'running' ? html`<${Spinner} size=${9} />` : html`<${ProviderIcon} driver=${d.childDriver} size=${11} />`}
				${link ? html`<a href=${link}>${truncate(oneLine(d.prompt), 36)}</a>` : html`<span>${truncate(oneLine(d.prompt), 36)}</span>`}
				${d.childMachine !== machineId && html`<span class="muted">@${mLbl}</span>`}
				<span class="muted">${d.status}</span>
				${d.status === 'running' && html`<button class="ctx-x" title="Cancel delegation" onClick=${() => H.cancelDelegation(d.id)}><${Icon} name="x" size=${10} /></button>`}
			</span>`
		})}
	</div>`
}

// ------------------------------------------------------------- queue

const isSteerPlacement = (p) => p === 'steer' || p === 'steering'

function QueuePanel({ queue, machineId, sessionId, running, disabled }) {
	const [open, setOpen] = useState(true)
	const steeringCount = queue.filter((q) => isSteerPlacement(q.placement)).length
	const queuedCount = queue.length - steeringCount
	return html`<div class="queue">
		<button class="queue-h" onClick=${() => setOpen(!open)}>
			<${Icon} name=${open ? 'chevD' : 'chevR'} size=${13} />
			${steeringCount > 0 && queuedCount === 0
				? html`Steering <span class="badge tone-warn">${steeringCount}</span>`
				: html`Queued <span class="badge tone-muted">${queuedCount}</span>${steeringCount > 0 && html`<span class="badge tone-warn">${steeringCount} steering</span>`}`}
		</button>
		${open && html`<div class="queue-b">${queue.map((q) => {
			const text = queueText(q)
			const steering = isSteerPlacement(q.placement)
			return html`<div class="queue-item" key=${q.id}>
				<span class=${cx('qplace', steering ? 'steering' : 'queued')}>${steering ? 'steering' : (q.placement || 'queued')}</span>
				<span class="queue-text" title=${text}>${truncate(oneLine(text), 200) || '(attachment)'}</span>
				${!steering && html`<${AsyncButton} size="sm" kind="ghost" icon="steer" disabled=${disabled || !running} title=${running ? 'Steer: deliver at the next step' : 'Steering is available only while the agent is running'} onClick=${() => A.updateQueue(machineId, sessionId, q.id, 'steer')}>Steer</${AsyncButton}>`}
				<${AsyncButton} size="sm" kind="ghost" icon="x" disabled=${disabled} title="Remove from queue" onClick=${() => A.updateQueue(machineId, sessionId, q.id, 'remove')} />
			</div>`
		})}</div>`}
	</div>`
}
function queueText(q) {
	const c = (q.message && q.message.content) || q.content || []
	if (typeof c === 'string') return c
	return c.filter((b) => b && b.type === 'text').map((b) => b.text).join(' ')
}

// ------------------------------------------------------------- composer

const drafts = new Map()
const chipDrafts = new Map()
// Draft images per session: [{ id, file, url (object URL), name, size, mediaType, width, height }]
const imageDrafts = new Map()
let draftSeq = 0
function releaseDrafts(list) { for (const d of list || []) try { URL.revokeObjectURL(d.url) } catch {} }
function measure(d) {
	return new Promise((resolve) => {
		const im = new Image()
		im.onload = () => resolve({ ...d, width: im.naturalWidth, height: im.naturalHeight })
		im.onerror = () => resolve(d)
		im.src = d.url
	})
}

const CHIP_META = {
	reply: ['reply', 'Reply', 'accent'],
	annotation: ['diff', 'Code', 'info'],
	sidechat: ['sidechat', 'Side chat', 'ok'],
	main: ['message', 'Main thread', 'accent'],
	session: ['message', 'Session', 'muted'],
}

export function Composer({ machineId, sessionId, running, disabled, onSend, placeholder, extra, steerable = true, commands: withCommands, images: allowImages = !onSend, compact }) {
	const key = machineId + '|' + sessionId
	const [text, setText] = useState(() => drafts.get(key) || '')
	const [chips, setChipsState] = useState(() => chipDrafts.get(key) || [])
	const [steer, setSteer] = useState(false)
	const [busy, setBusy] = useState(false)
	const [imgs, setImgsState] = useState(() => imageDrafts.get(key) || [])
	const [dragging, setDragging] = useState(false)
	const [stashOpen, setStashOpen] = useState(false)
	const [stashItems, setStashItems] = useState(() => listStash(key))
	const [tplOpen, setTplOpen] = useState(false)
	const [tplName, setTplName] = useState('')
	const [atClosed, setAtClosed] = useState(false)
	const [atIdx, setAtIdx] = useState(0)
	const [attaching, setAttaching] = useState(false)
	const prefs = useStore((s) => s.prefs)
	const allSessions = useStore((s) => s.sessions)
	const machines = useStore((s) => s.machines)
	const templates = (prefs && prefs.templates && prefs.templates.length) ? prefs.templates : DEFAULT_TEMPLATES
	const ta = useRef(null)
	const fileInput = useRef(null)
	const imgsRef = useRef(imgs)
	const chipsRef = useRef(chips)
	const setImgs = (next) => { const v = typeof next === 'function' ? next(imgsRef.current) : next; imgsRef.current = v; imageDrafts.set(key, v); setImgsState(v) }
	const setChips = (next) => { const v = typeof next === 'function' ? next(chipsRef.current) : next; chipsRef.current = v; chipDrafts.set(key, v); setChipsState(v) }
	useEffect(() => {
		setText(drafts.get(key) || ''); setSteer(false)
		const v = imageDrafts.get(key) || []; imgsRef.current = v; setImgsState(v)
		const cv = chipDrafts.get(key) || []; chipsRef.current = cv; setChipsState(cv)
		setStashItems(listStash(key)); setStashOpen(false); setTplOpen(false)
	}, [key])
	useEffect(() => subscribeComposerContext(key, (chip) => {
		setChips((cur) => [...cur.filter((x) => x.id !== chip.id), chip])
		setTimeout(() => ta.current && ta.current.focus(), 0)
	}), [key])
	const removeChip = (id) => setChips((cur) => cur.filter((x) => x.id !== id))
	const addFiles = async (files) => {
		if (!allowImages || disabled || !files.length) return
		const images = files.filter((f) => imageTypeOf(f) || String(f.type || '').startsWith('image/'))
		if (!images.length) { if (files.length) toast('Only images can be attached here (PNG, JPEG, WebP, GIF)', 'error'); return }
		const { accept, errors } = admitImages(images, imgsRef.current)
		for (const e of errors) toast(e, 'error')
		if (!accept.length) return
		const added = await Promise.all(accept.map((f) => measure({ id: 'img' + ++draftSeq, file: f, url: URL.createObjectURL(f), name: f.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(f.name) ? f.name : '', size: f.size, mediaType: imageTypeOf(f) })))
		setImgs((cur) => [...cur, ...added])
		ta.current && ta.current.focus()
	}
	const removeImage = (id) => setImgs((cur) => { const gone = cur.filter((d) => d.id === id); releaseDrafts(gone); return cur.filter((d) => d.id !== id) })
	const onPaste = (e) => {
		if (!allowImages) return
		const files = filesFromTransfer(e.clipboardData)
		if (!files.length) return
		const imgFiles = files.filter((f) => imageTypeOf(f) || String(f.type || '').startsWith('image/'))
		if (!imgFiles.length) return
		// a screenshot paste also carries text/html on some browsers; the image wins
		e.preventDefault()
		addFiles(imgFiles)
	}
	const onDragOver = (e) => { if (!allowImages || disabled || !transferHasFiles(e.dataTransfer)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!dragging) setDragging(true) }
	const onDragLeave = (e) => { if (e.currentTarget.contains(e.relatedTarget)) return; setDragging(false) }
	const onDrop = (e) => { if (!allowImages || !transferHasFiles(e.dataTransfer)) return; e.preventDefault(); setDragging(false); addFiles(filesFromTransfer(e.dataTransfer)) }
	useEffect(() => { drafts.set(key, text); autosize() }, [text])
	useEffect(() => {
		const f = () => ta.current && ta.current.focus()
		document.addEventListener('fleet:focus-composer', f)
		return () => document.removeEventListener('fleet:focus-composer', f)
	}, [])
	// ---- slash command palette (commands/list → commands/execute)
	const [cmds, setCmds] = useState(null)
	const [pal, setPal] = useState(0)
	const [palClosed, setPalClosed] = useState(false)
	const slash = withCommands && /^\/[^\s]*$/.test(text) ? text.slice(1).toLowerCase() : null
	useEffect(() => { if (slash != null && !cmds && !disabled) A.listCommands(machineId, sessionId).then(setCmds, () => setCmds([])) }, [slash != null])
	const matches = slash != null && !palClosed ? (cmds || []).filter((c) => c.name.startsWith(slash) || (slash.length > 1 && c.name.includes(slash))).slice(0, 12) : []
	useEffect(() => { setPal(0); setPalClosed(false) }, [slash])
	const isCommandLine = withCommands && /^\/[a-z][\w-]*(\s|$)/i.test(text.trim()) && (cmds || []).some((c) => c.name === text.trim().slice(1).split(/\s/)[0].toLowerCase())
	const pick = (c) => { setText('/' + c.name + (c.input ? ' ' : '')); setPalClosed(true); setTimeout(() => ta.current && ta.current.focus(), 0) }
	const runCommand = async (line) => {
		const r = await A.executeCommand(machineId, sessionId, line)
		const res = r && r.result
		if (res && res.kind === 'error') toast('/' + line.slice(1).split(' ')[0] + ': ' + res.text, 'error')
		else toast((res && res.text) || 'Ran ' + line.split(' ')[0], 'ok')
	}
	const atMatch = !compact && /(?:^|\s)@([^\s@]{0,40})$/.exec(text)
	const atQuery = atMatch ? atMatch[1].toLowerCase() : null
	useEffect(() => { setAtIdx(0); setAtClosed(false) }, [atQuery])
	const atCandidates = useMemo(() => {
		if (atQuery == null || atClosed) return []
		const out = []
		const scs = sidechatsFor(prefs, machineId, sessionId)
		for (const sc of scs) {
			const row = allSessions[skey(machineId, sc.sessionId)]
			const title = (row && row.title) || sc.title || 'Side chat'
			if (!atQuery || title.toLowerCase().includes(atQuery) || 'side'.includes(atQuery)) {
				out.push({ kind: 'sidechat', machineId, sessionId: sc.sessionId, title, sub: 'Side chat' })
			}
		}
		const scIds = new Set(scs.map((x) => x.sessionId))
		const others = Object.values(allSessions).filter((s) => s && !s.archived && !isChild(s) && !(s.machineId === machineId && (s.sessionId === sessionId || scIds.has(s.sessionId))))
		others.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
		for (const s of others) {
			const m = machines[s.machineId]
			if (!m || !m.online) continue
			const title = sessionTitle(s)
			const hay = (title + ' ' + (m.label || '') + ' ' + (s.cwd || '')).toLowerCase()
			if (!atQuery || hay.includes(atQuery)) {
				out.push({ kind: 'session', machineId: s.machineId, sessionId: s.sessionId, title, sub: m.label || s.machineId })
				if (out.length >= 10) break
			}
		}
		return out
	}, [atQuery, atClosed, prefs, allSessions, machines, machineId, sessionId])
	const pickAt = async (cand) => {
		if (!cand || attaching) return
		setAttaching(true)
		setText((cur) => cur.replace(/(?:^|\s)@[^\s@]{0,40}$/, (m) => (m.startsWith(' ') ? ' ' : '')))
		setAtClosed(true)
		try {
			const page = await A.pageSession(cand.machineId, cand.sessionId, undefined, undefined, 16)
			const excerpt = extractTranscriptExcerpt((page && page.records) || [], { maxMessages: 8, maxChars: 5500 })
			if (!excerpt) { toast('That session has no text messages yet', 'info'); return }
			setChips((cur) => [...cur, { id: 'at_' + Date.now().toString(36), kind: cand.kind, sessionId: cand.sessionId, title: cand.title, machineLabel: cand.sub, text: excerpt, snippet: (cand.kind === 'sidechat' ? 'Side: ' : cand.sub + ': ') + truncate(cand.title, 48) }])
			toast('Attached context from ' + truncate(cand.title, 40), 'ok')
		} catch {} finally { setAttaching(false); setTimeout(() => ta.current && ta.current.focus(), 0) }
	}
	const doStash = () => {
		if (!text.trim() && !chipsRef.current.length) return
		setStashItems(pushStash(key, { text, chips: chipsRef.current }))
		setText(''); drafts.delete(key); setChips([])
		toast('Draft stashed', 'ok')
	}
	const restoreStash = (it) => {
		setText(it.text || ''); setChips(it.chips || [])
		setStashItems(removeStash(key, it.id)); setStashOpen(false)
		setTimeout(() => ta.current && ta.current.focus(), 0)
	}
	const saveAsTemplate = async () => {
		if (!tplName.trim() || !text.trim()) return
		await addTemplate(tplName.trim(), text.trim())
		setTplName(''); toast('Template saved', 'ok')
	}
	const autosize = () => { const el = ta.current; if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + 'px' }
	const submit = async () => {
		const raw = text.trim()
		const curChips = chipsRef.current
		const pending = imgsRef.current
		if ((!raw && !pending.length && !curChips.length) || busy || disabled) return
		const v = composeWithContext(raw, curChips)
		setBusy(true)
		try {
			if (isCommandLine && !pending.length && !curChips.length) await runCommand(raw)
			else if (onSend) await onSend(v, steer ? 'steer' : 'queue')
			else {
				const images = pending.length ? await Promise.all(pending.map(toPromptImage)) : undefined
				await A.sendPrompt(machineId, sessionId, v, steer ? 'steer' : 'queue', images)
			}
			setText('')
			drafts.delete(key)
			if (curChips.length) setChips([])
			if (pending.length) { releaseDrafts(pending); setImgs([]) }
			setSteer(false)
		} catch {} finally { setBusy(false) }
	}
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
	const onKey = (e) => {
		if (atCandidates.length) {
			if (e.key === 'ArrowDown') { e.preventDefault(); setAtIdx((x) => (x + 1) % atCandidates.length); return }
			if (e.key === 'ArrowUp') { e.preventDefault(); setAtIdx((x) => (x - 1 + atCandidates.length) % atCandidates.length); return }
			if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickAt(atCandidates[atIdx]); return }
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setAtClosed(true); return }
		}
		if (matches.length) {
			if (e.key === 'ArrowDown') { e.preventDefault(); setPal((x) => (x + 1) % matches.length); return }
			if (e.key === 'ArrowUp') { e.preventDefault(); setPal((x) => (x - 1 + matches.length) % matches.length); return }
			if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
				const c = matches[pal]
				e.preventDefault()
				if (e.key === 'Enter' && c && c.name === slash && !c.input) { submit(); return }
				if (c) pick(c)
				return
			}
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setPalClosed(true); return }
		}
		if ((e.key === String.fromCharCode(96) || e.key === '*' || e.key === '_') && !e.metaKey && !e.ctrlKey && !e.altKey && ta.current) {
			const s = ta.current.selectionStart, end = ta.current.selectionEnd
			if (s != null && end != null && end > s) {
				e.preventDefault()
				const ch = e.key
				const next = text.slice(0, s) + ch + text.slice(s, end) + ch + text.slice(end)
				setText(next)
				requestAnimationFrame(() => { if (ta.current) { ta.current.selectionStart = s + 1; ta.current.selectionEnd = end + 1 } })
				return
			}
		}
		if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); return }
		if (e.key === 'Enter' && !e.shiftKey && !coarse && !e.isComposing) { e.preventDefault(); submit() }
		if (e.key === 'Escape') ta.current && ta.current.blur()
	}
	const canSend = !!text.trim() || imgs.length > 0 || chips.length > 0
	return html`<div class=${cx('composer', compact && 'compact', steer && 'steering', isCommandLine && 'commanding', dragging && 'dropping')} onDragOver=${onDragOver} onDragEnter=${onDragOver} onDragLeave=${onDragLeave} onDrop=${onDrop}>
		${dragging && html`<div class="composer-drop"><${Icon} name="image" size=${16} />Drop images to attach</div>`}
		${chips.length > 0 && html`<div class="ctx-chips">${chips.map((c) => {
			const [ic, label, tone] = CHIP_META[c.kind] || ['file', 'Context', 'muted']
			return html`<span key=${c.id} class=${cx('ctx-chip', 'tone-' + tone)} title=${c.text || c.code || c.snippet}>
				<${Icon} name=${ic} size=${11} /><strong class="ctx-kind">${label}</strong><span class="ellipsis">${c.snippet || oneLineSnippet(c.text, 60)}</span>
				<button class="ctx-x" onClick=${() => removeChip(c.id)} aria-label="Remove context"><${Icon} name="x" size=${10} /></button>
			</span>`
		})}</div>`}
		${allowImages && html`<${DraftImages} drafts=${imgs} onRemove=${removeImage} disabled=${busy} />`}
		${atCandidates.length > 0 && html`<div class="palette at-palette">
			<div class="pal-head">Attach context from side chat or session</div>
			${atCandidates.map((c, i) => html`<button key=${c.machineId + ':' + c.sessionId} class=${cx('pal-item', i === atIdx && 'sel')} onMouseDown=${(e) => { e.preventDefault(); pickAt(c) }} onMouseEnter=${() => setAtIdx(i)}>
				<${Icon} name=${c.kind === 'sidechat' ? 'sidechat' : 'message'} size=${12} />
				<span class="ellipsis">${c.title}</span>
				<span class="pal-desc">${c.sub}</span>
			</button>`)}
		</div>`}
		${slash != null && !palClosed && html`<div class="palette">
			${!cmds ? html`<div class="pal-empty"><${Spinner} size=${11} /> Loading commands…</div>` : !matches.length ? html`<div class="pal-empty">No matching command</div>` : matches.map((c, i) => html`<button key=${c.name} class=${cx('pal-item', i === pal && 'sel')} onMouseDown=${(e) => { e.preventDefault(); pick(c) }} onMouseEnter=${() => setPal(i)}>
				<code>/${c.name}</code>${c.input && html`<span class="pal-hint">${c.input.hint}</span>`}<span class="pal-desc">${c.description}</span>
			</button>`)}
		</div>`}
		${stashOpen && html`<div class="composer-pop popover">
			<div class="cpop-h"><span>Prompt stash</span><span class="grow"></span><${Button} size="sm" kind="primary" disabled=${!text.trim() && !chips.length} onClick=${doStash}>Stash current</${Button}></div>
			${!stashItems.length ? html`<div class="muted sm pad">No stashed drafts for this session.</div>` : stashItems.map((it) => html`<div key=${it.id} class="cpop-row">
				<button class="cpop-main" onClick=${() => restoreStash(it)}><span class="ellipsis">${oneLineSnippet(it.text, 70) || '(context only)'}</span>${it.chips && it.chips.length > 0 && html`<span class="tag">+${it.chips.length} ctx</span>`}</button>
				<${Button} size="sm" kind="ghost" icon="trash" onClick=${() => setStashItems(removeStash(key, it.id))} />
			</div>`)}
		</div>`}
		${tplOpen && html`<div class="composer-pop popover">
			<div class="cpop-h"><span>Prompt templates</span></div>
			${templates.map((t) => html`<div key=${t.id} class="cpop-row">
				<button class="cpop-main" title=${t.text} onClick=${() => { setText((cur) => (cur ? cur + '\n\n' + t.text : t.text)); setTplOpen(false); setTimeout(() => ta.current && ta.current.focus(), 0) }}><strong>${t.name}</strong><span class="muted sm ellipsis">${oneLineSnippet(t.text, 60)}</span></button>
				<${Button} size="sm" kind="ghost" icon="trash" title="Delete template" onClick=${() => deleteTemplate(t.id)} />
			</div>`)}
			${text.trim() && html`<div class="cpop-save"><input class="input xs grow" placeholder="Save current prompt as template…" value=${tplName} onInput=${(e) => setTplName(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); saveAsTemplate() } }} /><${Button} size="sm" kind="primary" disabled=${!tplName.trim()} onClick=${saveAsTemplate}>Save</${Button}></div>`}
		</div>`}
		<textarea ref=${ta} rows="1" class="composer-ta" value=${text} disabled=${disabled}
			placeholder=${disabled ? 'Machine offline' : placeholder || (running ? (steer ? 'Steer the running turn…' : 'Queue a follow-up…') : withCommands ? 'Message the agent…  (/ commands, @ attach session/sidechat)' : 'Message the agent…')}
			onInput=${(e) => setText(e.currentTarget.value)} onKeyDown=${onKey} onPaste=${onPaste}></textarea>
		<div class="composer-bar">
			${allowImages && html`<${Button} kind="ghost" size="sm" icon="image" title="Attach images (or paste / drop them)" aria-label="Attach images" disabled=${disabled || busy} onClick=${() => fileInput.current && fileInput.current.click()} />
				<input ref=${fileInput} type="file" accept=${PROMPT_IMAGE_TYPES.join(',') + ',.png,.jpg,.jpeg,.webp,.gif'} multiple hidden onChange=${(e) => { const fs = Array.from(e.currentTarget.files || []); e.currentTarget.value = ''; addFiles(fs) }} />`}
			${!compact && html`<${Button} kind=${stashOpen ? 'default' : 'ghost'} size="sm" icon="bookmark" title="Prompt stash" onClick=${() => { setStashOpen(!stashOpen); setTplOpen(false) }}>${stashItems.length > 0 ? stashItems.length : ''}</${Button}>`}
			${!compact && html`<${Button} kind=${tplOpen ? 'default' : 'ghost'} size="sm" icon="template" title="Prompt templates" onClick=${() => { setTplOpen(!tplOpen); setStashOpen(false) }} />`}
			${steerable && html`<${Toggle} checked=${steer} onChange=${setSteer} label="Steer" title="Steer: deliver into the running turn at its next step instead of queueing" disabled=${disabled} />`}
			${attaching && html`<span class="muted sm"><${Spinner} size=${10} /> Attaching…</span>`}
			${extra}
			<span class="grow"></span>
			${!compact && html`<span class="composer-hint hide-sm">${coarse ? '' : 'Enter to send · Shift+Enter newline'}</span>`}
			<${Button} kind="primary" size="sm" icon=${isCommandLine ? 'terminal' : 'send'} loading=${busy} disabled=${disabled || !canSend} onClick=${submit} title=${(isMac ? '⌘' : 'Ctrl') + '+Enter'}>${isCommandLine ? 'Run' : steer ? 'Steer' : running ? 'Queue' : 'Send'}</${Button}>
		</div>
	</div>`
}