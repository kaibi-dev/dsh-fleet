// Grok Bot: the bot list (like Cursor cloud agents) and one chat per bot (like a DSH session).
// Everything renders with the fleet's own transcript, card and composer styles.
import { html, useState, useEffect, useMemo, useRef, useLayoutEffect } from '../lib/html.js'
import { useStore, getState, patch, openModal, confirmAsk, toast } from '../lib/store.js'
import * as A from '../lib/actions.js'
import { href, navigate } from '../lib/router.js'
import { machineList, isChild } from '../lib/model.js'
import { Icon, Button, AsyncButton, Empty, Pill, Badge, Tag, Markdown, Field, Toggle, CopyButton, Spinner, Loading, ErrorBox, Section, Collapsible, useNow } from './ui.js'
import { ImageGallery } from './images.js'
import { cx, timeAgo, fmtTime, sessionTitle, skey, truncate, prettyJson, oneLine } from '../lib/util.js'
import { emptyChat, mergeEntries, activityLabel, clientOf, liveOf, entryText, tsOf } from '../lib/grok-chat.js'
import { mcpAppSummary, buildHostContext, prepareSandboxSrcdoc, parseRpcMessage, handleMcpAppRpc, formatToolCallResponse, resolveConnectorServer, connectorStateOf, ACTIVATION_WINDOW_MS } from '../lib/mcp-app-host.js'

const AGENT_COLORS = {
	violet: '#8b5cf6', purple: '#a855f7', indigo: '#6366f1', blue: '#3b82f6', sky: '#0ea5e9', teal: '#14b8a6',
	green: '#22c55e', emerald: '#10b981', lime: '#84cc16', yellow: '#eab308', amber: '#f59e0b', orange: '#f97316',
	red: '#ef4444', rose: '#f43f5e', pink: '#ec4899', gray: '#64748b', slate: '#64748b',
}
export const agentColor = (a) => AGENT_COLORS[String((a && a.avatarColor) || '').toLowerCase()] || 'var(--accent)'
const IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i
const fileUrl = (p) => '/api/v1/grokbot/attachment?path=' + encodeURIComponent(String(p || '').replace(/^file:\/\//, ''))
const isRunning = (live) => !!(live && (live.isRunning || live.isComposingMessage))
const PAGE = 60

function useGrokDoc() {
	const doc = useStore((s) => s.grokChat.doc)
	useEffect(() => { if (!doc) A.grokDoc().then((d) => patch('grokChat', (g) => ({ ...g, doc: d || g.doc }))).catch(() => {}) }, [])
	return doc
}

const refresh = () => A.grokRefresh().then(() => toast('Reconnecting to Grok Bot', 'ok')).catch(() => {})

export function GrokPage({ agentId }) {
	return agentId ? html`<${GrokChat} key=${agentId} agentId=${agentId} />` : html`<${GrokOverview} />`
}

// ---------------------------------------------------------------- bot list

function GrokOverview() {
	const doc = useGrokDoc()
	useNow(30000)
	const agents = ((doc && doc.agents) || []).filter((a) => a && a.agentId)
	const statuses = (doc && doc.statuses) || {}
	const acc = (doc && doc.account) || null
	return html`<div class="page">
		<div class="page-h"><h1>Grok Bot</h1>
			${acc && html`<span class="muted">${[acc.teamName, acc.email].filter(Boolean).join(' · ')}</span>`}
			<span class="grow"></span>
			<${Button} size="sm" kind="ghost" icon="refresh" title="Reconnect the live stream" onClick=${refresh} />
			<${Button} size="sm" kind="ghost" icon="sliders" onClick=${() => navigate(href.settings('grok'))}>Settings</${Button}>
		</div>
		${!doc ? html`<${Loading} />` : !doc.configured ? html`<${Empty} icon="bot" title="Connect Grok Bot" action=${html`<${Button} kind="primary" size="sm" icon="key" onClick=${() => navigate(href.settings('grok'))}>Connect</${Button}>`}>
			Import the desktop app's exported credentials once and every Bot becomes a chat here, live.
		</${Empty}>` : html`
			${doc.error && html`<${ErrorBox} error=${doc.error} onRetry=${refresh} />`}
			${!doc.error && !doc.connected && html`<div class="notice info"><${Spinner} size=${12} />Connecting the live transcript stream…</div>`}
			${!agents.length ? (doc.error ? null : html`<${Loading} label="Loading bots…" />`) : html`<div class="activity">
				${agents.map((a) => html`<${BotRow} key=${a.agentId} agent=${a} status=${statuses[a.agentId]} pinned=${pinsOf(doc).includes(a.agentId)} />`)}
			</div>`}`}
		<${Routines} />
	</div>`
}

function BotRow({ agent, status, pinned }) {
	const client = clientOf(status) || {}
	const live = liveOf(status)
	const running = isRunning(live)
	const unread = Number(client.unreadCount || 0)
	const at = Number(client.lastActivityAtMs || 0)
	return html`<a class=${cx('act', unread > 0 && 'is-ready')} href=${href.grokChat(agent.agentId)}>
		<span class="act-state">${running ? html`<${Spinner} size=${12} />` : html`<span class="mdot" style=${{ '--dot': agentColor(agent) }}></span>`}</span>
		<span class="act-main">
			<span class="act-title">${agent.name || 'Bot'}</span>
			<span class="act-snip">${running ? (activityLabel(live) || 'Working') + '…' : plainPreview(client.lastMessagePreview || agent.description || 'No messages yet')}</span>
		</span>
		<span class="act-meta">${unread > 0 && html`<${Badge}>${unread}</${Badge}>`}<span class="muted">${at ? timeAgo(at) : ''}</span></span>
		<${PinButton} agentId=${agent.agentId} pinned=${pinned} />
	</a>`
}

/** Preview text without markdown syntax: [label](url) -> label, `code` -> code, **b** -> b. */
export const plainPreview = (s) => oneLine(String(s || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*_~]+/g, '').replace(/^[#>\s]+/, ''))

// ---------------------------------------------------------------- chat page

function GrokChat({ agentId }) {
	const doc = useGrokDoc()
	const chat = useStore((s) => s.grokChat.chats[agentId])
	const turnError = useStore((s) => s.grokChat.errors && s.grokChat.errors[agentId])
	const agent = ((doc && doc.agents) || []).find((a) => a.agentId === agentId) || null
	const status = doc && doc.statuses && doc.statuses[agentId]
	const client = clientOf(status) || {}
	const live = liveOf(status)
	const running = isRunning(live)
	const box = doc && doc.box
	const [pending, setPending] = useState([])
	const [replyTo, setReplyTo] = useState(null)
	const [details, setDetails] = useState(false)
	const [older, setOlder] = useState(false)
	const [searchOpen, setSearchOpen] = useState(false)
	const [flashId, setFlashId] = useState(null)
	const jumpTo = useStore((s) => s.grokChat && s.grokChat.jumpTo)
	const anchor = useRef(0)
	if (!anchor.current && client.lastViewedAtMs) anchor.current = Number(client.lastViewedAtMs)
	useNow(30000)

	const setChat = (fn) => patch('grokChat', (g) => ({ ...g, chats: { ...g.chats, [agentId]: fn(g.chats[agentId] || emptyChat()) } }))
	const loadNewest = async (reset) => {
		setChat((c) => ({ ...c, loading: true, error: null }))
		try {
			const page = await A.grokEntries(agentId, { limit: PAGE })
			const entries = (page && page.entries) || []
			setChat((c) => ({ ...mergeEntries(reset ? emptyChat() : c, entries), hasMore: entries.length >= PAGE }))
		} catch (e) { setChat((c) => ({ ...c, loading: false, loaded: true, error: (e && e.message) || String(e) })) }
	}
	useEffect(() => { const c = chat || emptyChat(); if (!c.loaded && !c.loading) loadNewest(false) }, [agentId])

	const items = (chat && chat.items) || []
	const visible = useMemo(() => {
		const echoed = new Set(items.map((e) => e.body && e.body.clientNonce).filter(Boolean))
		return items.concat(pending.filter((p) => !echoed.has(p.body.clientNonce)))
	}, [items, pending])
	const last = visible[visible.length - 1]
	const [ref, onStickyScroll, stickToBottom] = useStickyScroll(visible.length + ':' + (last ? last.updatedSeq + ':' + entryText(last).length : '') + ':' + running)

	// Opening a chat reads it, like the desktop app.
	const unread = Number(client.unreadCount || 0)
	useEffect(() => {
		if (!chat || !chat.loaded || !unread || document.hidden) return
		const t = setTimeout(() => A.grokMarkRead(agentId).then(() => patch('grokChat', (g) => {
			const st = { ...((g.doc && g.doc.statuses) || {}) }
			if (st[agentId]) st[agentId] = { ...st[agentId], client: { ...(st[agentId].client || {}), unreadCount: 0 } }
			return { ...g, doc: g.doc ? { ...g.doc, statuses: st } : g.doc }
		})).catch(() => {}), 800)
		return () => clearTimeout(t)
	}, [agentId, chat && chat.loaded, unread])

	const onScroll = () => {
		onStickyScroll()
		const el = ref.current
		if (!el || el.scrollTop > 160 || older || !chat || !chat.hasMore || chat.beforeSeq == null) return
		setOlder(true)
		const h = el.scrollHeight
		A.grokEntries(agentId, { beforeSeq: chat.beforeSeq, limit: PAGE }).then((page) => {
			const entries = (page && page.entries) || []
			setChat((c) => ({ ...mergeEntries(c, entries), hasMore: entries.length >= PAGE }))
			requestAnimationFrame(() => { const e2 = ref.current; if (e2) e2.scrollTop += e2.scrollHeight - h })
		}).catch(() => {}).finally(() => setOlder(false))
	}

	const send = async ({ text, attachments }) => {
		const messageId = (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random()
		const body = text || '(attachment)'
		setPending((p) => [...p, { seq: String(9e15 + p.length), entryId: 'local-' + messageId, updatedSeq: '0', pending: true, body: { kind: 'message', role: 'user', content: body, timestampMs: Date.now(), clientNonce: messageId } }])
		patch('grokChat', (g) => ({ ...g, errors: { ...(g.errors || {}), [agentId]: null } }))
		stickToBottom()
		try {
			await A.grokSend(agentId, {
				text: body, messageId,
				...(replyTo ? { replyToId: replyTo.entryId } : {}),
				...(attachments.length ? { attachmentPaths: attachments.map((a) => a.alias), attachmentNames: attachments.map((a) => a.fileName) } : {}),
			})
			setReplyTo(null)
		} catch (e) {
			setPending((p) => p.filter((x) => x.body.clientNonce !== messageId))
			toast((e && e.message) || 'Could not send', 'error')
			throw e
		}
	}
	// Jump to a specific message by entryId/seq (loads older pages if needed, then scrolls + flashes).
	const jumpToEntry = async (targetEntryId, targetSeq) => {
		if (!targetEntryId && !targetSeq) return
		const findEl = () => {
			const root = ref.current
			if (!root) return null
			for (const el of root.querySelectorAll('[data-entry-id]')) {
				if (targetEntryId && el.getAttribute('data-entry-id') === targetEntryId) return el
				if (targetSeq && Number(el.getAttribute('data-seq')) === Number(targetSeq)) return el
			}
			return null
		}
		let el = findEl()
		if (!el) {
			let cur = (getState().grokChat.chats || {})[agentId] || emptyChat()
			let guard = 0
			while (guard < 12 && cur.hasMore && cur.beforeSeq != null && (!targetSeq || cur.beforeSeq > Number(targetSeq))) {
				guard++
				try {
					const page = await A.grokEntries(agentId, { beforeSeq: cur.beforeSeq, limit: 100 })
					const entries = (page && page.entries) || []
					cur = { ...mergeEntries(cur, entries), hasMore: entries.length >= 100 }
					setChat(() => cur)
					if (!entries.length) break
					if (entries.some((x) => x.entryId === targetEntryId || Number(x.seq) === Number(targetSeq))) break
				} catch { break }
			}
			await new Promise((r) => setTimeout(r, 60))
			el = findEl()
		}
		if (el) {
			el.scrollIntoView({ behavior: 'smooth', block: 'center' })
			setFlashId(el.getAttribute('data-entry-id'))
			setTimeout(() => setFlashId(null), 2200)
		}
	}

	useEffect(() => {
		if (!jumpTo || jumpTo.agentId !== agentId || !chat || !chat.loaded) return
		const target = jumpTo
		patch('grokChat', (g) => ({ ...g, jumpTo: null }))
		jumpToEntry(target.entryId, target.seq)
	}, [jumpTo, agentId, chat && chat.loaded])

	// Ctrl/Cmd+F toggles in-chat search inside a Grok Bot conversation.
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
	const stop = async () => { try { await A.grokInterrupt(agentId); toast('Stop requested', 'ok') } catch (e) { toast((e && e.message) || 'Could not stop', 'error') } }
	const name = (agent && agent.name) || 'Grok Bot'
	const at = Number(client.lastActivityAtMs || 0)

	return html`<div class=${cx('session-split', details && 'wb-on')}>
		<div class="session">
			<div class="s-head">
				<div class="s-head-main">
					<div class="s-title-row">${running && html`<${Spinner} size=${14} />`}<h1 class="s-title">${name}</h1></div>
					<div class="s-meta">
						<a class="chip" href=${href.grok()}><span class="mdot" style=${{ '--dot': agentColor(agent) }}></span>Grok Bot</a>
						${running ? html`<span class="chip tone-accent"><${Icon} name="activity" size=${12} />${activityLabel(live) || 'Working'}</span>` : at > 0 && html`<span class="chip muted">active ${timeAgo(at)}</span>`}
						${box && box.runState && html`<span class="chip muted" title=${box.hostVersion ? 'host ' + box.hostVersion : ''}><${Icon} name="server" size=${12} />computer ${boxLabel(box)}</span>`}
						${doc && !doc.connected && html`<span class="chip warn"><${Icon} name="wifiOff" size=${12} />not live</span>`}
					</div>
				</div>
				<div class="s-actions">
					${running && html`<${AsyncButton} kind="danger" size="sm" icon="stop" onClick=${stop} title="Stop the bot's current run">Stop</${AsyncButton}>`}
					<${Button} size="sm" kind=${searchOpen ? 'default' : 'ghost'} icon="search" title="Search this chat (Ctrl/⌘+F)" aria-pressed=${searchOpen} onClick=${() => setSearchOpen((o) => !o)} />
					<${PinButton} agentId=${agentId} pinned=${pinsOf(doc).includes(agentId)} />
					<${Button} size="sm" kind=${details ? 'default' : 'ghost'} icon="panel" title="Todos, routines and connectors" aria-pressed=${details} onClick=${() => setDetails(!details)} />
					<${Button} size="sm" kind="ghost" icon="refresh" title="Reload the conversation" onClick=${() => loadNewest(true)} />
				</div>
			</div>
			${searchOpen && html`<${GrokChatSearch} agentId=${agentId} onPick=${(hit) => jumpToEntry(hit.entryId, hit.seq)} onClose=${() => setSearchOpen(false)} />`}
			<div class="transcript-wrap"><div class="transcript" ref=${ref} onScroll=${onScroll}><div class="transcript-inner">
				${older && html`<${Loading} label="Loading earlier messages…" />`}
				${chat && chat.loaded && !chat.hasMore && visible.length > 0 && html`<div class="turn-end quiet">Beginning of the conversation</div>`}
				${chat && chat.error && html`<${ErrorBox} error=${chat.error} onRetry=${() => loadNewest(true)} />`}
				${(!chat || !chat.loaded) && !(chat && chat.error) && html`<${Loading} label="Loading conversation…" />`}
				${chat && chat.loaded && !visible.length && !chat.error && html`<${Empty} icon="message" title="No messages yet">Say hello to ${name}.</${Empty}>`}
				${visible.map((e, i) => html`<${Row} key=${e.entryId || e.seq} agentId=${agentId} entry=${e} prev=${visible[i - 1]} anchor=${anchor.current} flash=${flashId && e.entryId === flashId} onReply=${setReplyTo} />`)}
				${turnError && turnError.summary && html`<div class="turn-fail err" role="status">
					<div class="tf-h"><${Icon} name="alert" size=${14} /><span class="tf-title">The bot's turn failed</span>${turnError.code && html`<span class="tag mono">${String(turnError.code).replace('GROK_BOT_TURN_FAILURE_CODE_', '').toLowerCase()}</span>`}</div>
					<div class="tf-hint">${turnError.summary}</div>
				</div>`}
				${running && html`<div class="working"><${Spinner} size=${12} /><span class="shimmer">${(activityLabel(live) || 'Working') + '…'}</span></div>`}
			</div></div></div>
			<${GrokComposer} agentId=${agentId} name=${name} running=${running} replyTo=${replyTo} onClearReply=${() => setReplyTo(null)} onSend=${send} onStop=${stop} />
		</div>
		${details && html`<${GrokDetails} agentId=${agentId} agent=${agent} client=${client} box=${box} onClose=${() => setDetails(false)} />`}
	</div>`
}

function useStickyScroll(dep) {
	const ref = useRef(null)
	const stick = useRef(true)
	const onScroll = () => { const el = ref.current; if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80 }
	useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight }, [dep])
	return [ref, onScroll, () => { stick.current = true }]
}

const boxLabel = (box) => String(box.runState || '').replace('SAND_BOX_RUN_STATE_', '').toLowerCase()

// ---------------------------------------------------------------- composer

function GrokComposer({ agentId, name, running, replyTo, onClearReply, onSend, onStop }) {
	const [text, setText] = useState('')
	const [files, setFiles] = useState([]) // { id, fileName, size, alias?, error? }
	const [busy, setBusy] = useState(false)
	const [dragging, setDragging] = useState(false)
	const ta = useRef(null)
	useEffect(() => { const el = ta.current; if (el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, innerHeight * 0.4) + 'px' } }, [text])
	useEffect(() => { const on = () => ta.current && ta.current.focus(); document.addEventListener('fleet:focus-composer', on); return () => document.removeEventListener('fleet:focus-composer', on) }, [])
	const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
	const uploading = files.some((f) => !f.alias && !f.error)
	const ready = files.filter((f) => f.alias)
	const addFiles = (list) => {
		for (const file of Array.from(list || [])) {
			const id = Math.random().toString(36).slice(2)
			if (file.size > 25 * 1024 * 1024) { toast(file.name + ' is larger than 25 MB', 'error'); continue }
			setFiles((fs) => [...fs, { id, fileName: file.name || 'file', size: file.size }])
			readBase64(file).then((b64) => A.grokUpload(agentId, file.name || 'file', b64)).then(
				(up) => setFiles((fs) => fs.map((f) => (f.id === id ? { ...f, alias: up.alias, fileName: up.fileName || f.fileName } : f))),
				(e) => { setFiles((fs) => fs.filter((f) => f.id !== id)); toast('Upload failed: ' + ((e && e.message) || e), 'error') },
			)
		}
	}
	const submit = async () => {
		const v = text.trim()
		if ((!v && !ready.length) || busy || uploading) return
		setBusy(true)
		try { await onSend({ text: v, attachments: ready }); setText(''); setFiles([]) } catch {} finally { setBusy(false) }
	}
	const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')
	return html`<div class=${cx('composer', dragging && 'dropping')}
		onDragOver=${(e) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true) } }} onDragLeave=${() => setDragging(false)}
		onDrop=${(e) => { if (!hasFiles(e)) return; e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files) }}>
		${replyTo && html`<div class="composer-ctx"><${Icon} name="message" size=${12} /><span>Replying to “${truncate(oneLine(entryText(replyTo)), 90)}”</span><button class="chip-x" aria-label="Cancel reply" onClick=${onClearReply}><${Icon} name="x" size=${11} /></button></div>`}
		${files.length > 0 && html`<div class="attachments composer-files">${files.map((f) => html`<span key=${f.id} class="attach">
			${f.alias ? html`<${Icon} name=${IMAGE_EXT.test(f.fileName) ? 'image' : 'file'} size=${13} />` : html`<${Spinner} size=${11} />`}${truncate(f.fileName, 36)}
			<button class="chip-x" aria-label=${'Remove ' + f.fileName} onClick=${() => setFiles((fs) => fs.filter((x) => x.id !== f.id))}><${Icon} name="x" size=${11} /></button>
		</span>`)}</div>`}
		<textarea ref=${ta} rows="1" class="composer-ta" value=${text} placeholder=${running ? 'Message ' + name + ' (it is working; this queues)…' : 'Message ' + name + '…'}
			onInput=${(e) => setText(e.currentTarget.value)}
			onPaste=${(e) => { const fl = e.clipboardData && e.clipboardData.files; if (fl && fl.length) { e.preventDefault(); addFiles(fl) } }}
			onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (!e.shiftKey && !coarse && !e.isComposing))) { e.preventDefault(); submit() } }}></textarea>
		<div class="composer-bar">
			<label class="btn btn-ghost btn-sm btn-icon" title="Attach files"><${Icon} name="plus" size=${14} /><input type="file" multiple hidden onChange=${(e) => { addFiles(e.currentTarget.files); e.currentTarget.value = '' }} /></label>
			<span class="composer-hint hide-sm">Enter to send · Shift+Enter for a new line · paste or drop files</span>
			<span class="grow"></span>
			${running && html`<${AsyncButton} kind="danger" size="sm" icon="stop" onClick=${onStop}>Stop</${AsyncButton}>`}
			<${Button} kind="primary" size="sm" icon="send" loading=${busy} disabled=${(!text.trim() && !ready.length) || uploading} onClick=${submit}>Send</${Button}>
		</div>
		${dragging && html`<div class="composer-drop"><${Icon} name="file" size=${16} />Drop files to attach</div>`}
	</div>`
}

function readBase64(file) {
	return new Promise((resolve, reject) => {
		const r = new FileReader()
		r.onload = () => { const s = String(r.result || ''); resolve(s.slice(s.indexOf(',') + 1)) }
		r.onerror = () => reject(r.error || new Error('could not read the file'))
		r.readAsDataURL(file)
	})
}

// ---------------------------------------------------------------- transcript rows

function GrokChatSearch({ agentId, onPick, onClose }) {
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
				const r = await A.grokSearch(term, agentId, ac.signal)
				if (!ac.signal.aborted) setHits((r && r.items) || [])
			} catch (e) {
				if (e && e.name !== 'AbortError' && !ac.signal.aborted) setHits([])
			} finally { if (!ac.signal.aborted) setLoading(false) }
		}, 180)
		return () => { clearTimeout(t); ac.abort() }
	}, [q, agentId])
	return html`<div class="chat-search-bar">
		<div class="chat-search-input">
			<${Icon} name="search" size=${13} />
			<input ref=${inputRef} type="search" placeholder="Search this Grok Bot chat…" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }} />
			${loading ? html`<${Spinner} size=${12} />` : hits && html`<span class="muted xs">${hits.length} match${hits.length === 1 ? '' : 'es'}</span>`}
			<${Button} size="sm" kind="ghost" icon="x" aria-label="Close search" onClick=${onClose} />
		</div>
		${hits && html`<div class="chat-search-results">
			${!hits.length ? html`<div class="muted sm" style=${{ padding: '6px 10px' }}>No matching messages in this chat.</div>` : hits.map((h) => html`<button key=${h.entryId} class="chat-search-hit" onClick=${() => onPick(h)}>
				<span class="tag">${h.role === 'user' ? 'you' : h.role || 'bot'}</span>
				<span class="chat-search-snip">${truncate(oneLine(h.snippet || ''), 160)}</span>
				<span class="muted xs">${h.timestampMs ? timeAgo(h.timestampMs) : '#' + h.seq}</span>
			</button>`)}
		</div>`}
	</div>`
}

function Row({ agentId, entry, prev, anchor, flash, onReply }) {
	const ts = tsOf(entry)
	const day = ts && (!prev || new Date(tsOf(prev)).toDateString() !== new Date(ts).toDateString())
	const isNew = anchor && ts > anchor && !entry.pending && (!prev || tsOf(prev) <= anchor) && !(entry.body && entry.body.kind === 'message' && entry.body.role === 'user' && !entry.body.fromAgent)
	return html`${day ? html`<div class="turn-end quiet">${fmtDay(ts)}</div>` : null}${isNew ? html`<div class="turn-end new">New</div>` : null}<div data-entry-id=${entry.entryId || ''} data-seq=${entry.seq || ''} class=${cx('grok-row-wrap', flash && 'grok-row-flash')}><${Entry} agentId=${agentId} entry=${entry} onReply=${onReply} /></div>`
}

function Entry({ agentId, entry, onReply }) {
	const b = entry.body || {}
	const ts = tsOf(entry)
	if (b.kind === 'message') {
		if (b.role === 'user' && !b.fromAgent) return html`<div class="msg user">
			<div class="bubble"><div class="user-text">${b.content || ''}</div></div>
			<div class="msg-time">${entry.pending ? 'Sending…' : ts ? fmtTime(ts) : ''}</div>
		</div>`
		const peer = b.fromAgent || b.toAgent
		const wake = b.cloudAgentWake
		return html`<div class="msg assistant">
			${peer && html`<div class="msg-from"><${Icon} name=${b.fromAgent ? 'cloud' : 'steer'} size=${12} />${b.fromAgent ? '' : 'to '}<a href=${href.cloudAgent(peer.id)}>${truncate(peer.name || peer.id, 80)}</a>${wake && wake.label && html`<span class="muted">· ${wake.url ? html`<a href=${wake.url} target="_blank" rel="noopener noreferrer">${wake.label}</a>` : wake.label}</span>`}</div>`}
			<${Markdown} text=${b.content || ''} />
			<div class="msg-tools"><${CopyButton} text=${b.content || ''} /></div>
		</div>`
	}
	if (b.kind === 'send-message') {
		const m = b.message || {}
		if (m.type === 'text') return html`<${BotText} agentId=${agentId} entry=${entry} onReply=${onReply} />`
		if (m.type === 'widget') return html`<${Widget} agentId=${agentId} entry=${entry} />`
		if (m.type === 'auto-review-approval') return html`<${Approval} agentId=${agentId} entry=${entry} />`
		if (m.type === 'secret-request') return html`<${SecretRequest} agentId=${agentId} entry=${entry} />`
		if (m.type === 'cursor-agent') return html`<${CloudAgentRow} m=${m} />`
		if (m.type === 'attachment') return html`<div class="msg assistant">${fileView(m.url, m.file_name || m.alt, null, 'start')}${m.alt && m.alt !== m.file_name && html`<div class="msg-from">${m.alt}</div>`}</div>`
		if (m.type === 'connector') return html`<${ConnectorCard} agentId=${agentId} m=${m} ts=${ts} />`
		if (m.type === 'connectors') return html`<div class="connector-group">${(m.connectors || []).map((c, i) => html`<${ConnectorCard} key=${i} agentId=${agentId} m=${typeof c === 'string' ? { connector: c, variant: 'connect' } : c} ts=${ts} />`)}</div>`
		return html`<${ToolRow} st="wait" icon="sparkle" name=${m.type || 'card'} summary="Open in the Grok Bot app to interact"><pre class="pre sm">${prettyJson(m)}</pre></${ToolRow}>`
	}
	if (b.kind === 'mcp-app') return html`<${McpApp} agentId=${agentId} entry=${entry} />`
	if (b.kind === 'user-attachment') return html`<div class="msg user">${fileView(b.file_path, b.file_name, b, 'end')}<div class="msg-time">${ts ? fmtTime(ts) : ''}</div></div>`
	if (b.kind === 'event') return html`<div class="turn-end quiet"><${Icon} name="activity" size=${12} />${eventText(b.event)}</div>`
	if (b.kind === 'notice') return html`<div class="turn-end quiet"><${Icon} name="bell" size=${12} />${b.text || 'Notice'}</div>`
	if (b.kind === 'tool-call') return html`<${ToolRow} st="ok" icon="wrench" name=${b.name || 'tool'} summary=${b.summary || ''}><pre class="pre sm">${prettyJson(b)}</pre></${ToolRow}>`
	return html`<${ToolRow} st="wait" icon="sparkle" name=${b.kind || entry.entryKind || 'entry'} summary=""><pre class="pre sm">${prettyJson(b)}</pre></${ToolRow}>`
}

function BotText({ agentId, entry, onReply }) {
	const b = entry.body || {}
	const text = (b.message && b.message.content) || ''
	const streaming = !!(b.isStreaming || b.streaming)
	const reactions = Array.isArray(b.reactions) ? b.reactions : []
	return html`<div class=${cx('msg assistant', streaming && 'streaming')}>
		<${Markdown} text=${text} streaming=${streaming} />
		${reactions.length > 0 && html`<div class="chips">${reactions.map((r, i) => html`<span key=${i} class="chip sm">${r.emoji}</span>`)}</div>`}
		<div class="msg-tools">
			<${Button} kind="ghost" size="sm" icon="message" title="Reply to this" onClick=${() => onReply(entry)} />
			<${Button} kind="ghost" size="sm" icon="check" title="Good response" onClick=${() => A.grokVote(agentId, entry.entryId, true).then(() => toast('Thanks — feedback sent', 'ok')).catch((e) => toast((e && e.message) || 'Failed', 'error'))} />
			<${CopyButton} text=${text} />
		</div>
	</div>`
}

function fileView(path, name, meta, align) {
	const label = name || String(path || '').split('/').pop() || 'attachment'
	if (IMAGE_EXT.test(label) || IMAGE_EXT.test(String(path || ''))) {
		return html`<${ImageGallery} align=${align} images=${[{ inline: fileUrl(path), name: label, width: meta && meta.width, height: meta && meta.height, bytes: meta && meta.byteSize }]} />`
	}
	return html`<div class="attachments"><a class="attach" href=${fileUrl(path)} target="_blank" rel="noopener noreferrer"><${Icon} name="file" size=${13} />${label}${meta && meta.secondaryText ? ' · ' + meta.secondaryText : ''}</a></div>`
}

/** A settled item in the transcript, in the same shape as a tool call. */
function ToolRow({ st = 'ok', icon, name, summary, extra, children }) {
	const [open, setOpen] = useState(false)
	return html`<div class=${cx('tool', 'st-' + st, open && 'open')}>
		<button class="tool-h" onClick=${() => children && setOpen(!open)}>
			<span class="tool-st"><${Icon} name=${icon || (st === 'err' ? 'x' : st === 'ok' ? 'check' : 'clock')} size=${12} /></span>
			<span class="tool-name">${name}</span><span class="tool-sum">${summary}</span>
			${extra}
			${children && html`<${Icon} name="chevR" size=${13} class="chev" />`}
		</button>
		${open && children && html`<div class="tool-b">${children}</div>`}
	</div>`
}

function CloudAgentRow({ m }) {
	const known = useStore((s) => s.cursor.cloud.agents.find((a) => a.id === m.bcId))
	return html`<a class="tool st-ok tool-link" href=${href.cloudAgent(m.bcId)}>
		<span class="tool-h">
			<span class="tool-st"><${Icon} name="cloud" size=${12} /></span>
			<span class="tool-name">cloud agent</span><span class="tool-sum">${m.title || m.bcId}</span>
			${known && html`<${Pill} status=${String(known.status || '').toLowerCase()} />`}
			<${Icon} name="chevR" size=${13} class="chev" />
		</span>
	</a>`
}

function Widget({ agentId, entry }) {
	const b = entry.body || {}
	const w = (b.message && b.message.widget) || {}
	const [custom, setCustom] = useState('')
	if (b.respondedValue != null) return html`<${ToolRow} st="ok" icon="help" name="question" summary=${(w.prompt || 'Question') + ' → ' + b.respondedValue} />`
	if (b.widgetDismissed) return html`<${ToolRow} st="wait" icon="help" name="question" summary=${(w.prompt || 'Question') + ' (dismissed)'} />`
	const answer = (value) => A.grokWidget(agentId, entry.entryId, value).then(() => setCustom('')).catch((e) => toast((e && e.message) || 'Could not answer', 'error'))
	return html`<div class="icard icard-question">
		<div class="icard-h"><span class="icard-kind question"><${Icon} name="help" size=${14} />Question</span><span class="icard-time">${timeAgo(tsOf(entry))}</span></div>
		<div class="icard-b">
			<div class="q-text">${w.prompt || 'The bot is asking'}</div>
			<div class="icard-actions">${(w.options || []).map((o, i) => html`<${AsyncButton} key=${i} kind=${o.style === 'primary' ? 'primary' : 'default'} onClick=${() => answer(o.value || o.label)}>${o.label || o.value}</${AsyncButton}>`)}</div>
			${w.allowCustom !== false && html`<div class="row">
				<input class="input sm" placeholder="Or type your own answer" value=${custom} onInput=${(e) => setCustom(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && custom.trim()) { e.preventDefault(); answer(custom.trim()) } }} />
				<${AsyncButton} size="sm" disabled=${!custom.trim()} onClick=${() => answer(custom.trim())}>Answer</${AsyncButton}>
			</div>`}
			<button class="linkbtn xs" onClick=${() => A.grokWidgetDismiss(agentId, entry.entryId).catch((e) => toast((e && e.message) || 'Failed', 'error'))}>Dismiss</button>
		</div>
	</div>`
}

const SETTLED = new Set(['approved', 'denied', 'expired', 'always', 'resolved', 'cancelled', 'canceled'])

function Approval({ agentId, entry }) {
	const a = (entry.body.message && entry.body.message.approval) || {}
	const status = String(a.status || '').toLowerCase()
	const where = a.summaryCopy && a.summaryCopy.params && a.summaryCopy.params.serverDisplayName
	if (SETTLED.has(status)) {
		return html`<${ToolRow} st=${status === 'denied' ? 'err' : status === 'expired' || status.startsWith('cancel') ? 'wait' : 'ok'} icon="shield" name="approval" summary=${a.summary || 'Action'} extra=${html`<${Pill} status=${status} />`}>
			${a.reason && html`<div class="approval-reason">${a.reason}</div>`}
			${a.command && html`<pre class="pre sm">${a.command}</pre>`}
		</${ToolRow}>`
	}
	const act = (resolution) => A.grokApproval(agentId, a.requestId, resolution).then(() => toast('Sent', 'ok')).catch((e) => toast((e && e.message) || 'Failed', 'error'))
	return html`<div class="icard icard-approval">
		<div class="icard-h"><span class="icard-kind"><${Icon} name="shield" size=${14} />Approval</span>${where && html`<span class="icard-where">${where}</span>`}<span class="icard-time">${timeAgo(tsOf(entry))}</span></div>
		<div class="icard-b">
			<div class="approval-line">${a.summary || 'The bot wants to run an action.'}</div>
			${a.reason && html`<div class="approval-reason">${a.reason}</div>`}
			${a.command && html`<pre class="pre sm">${a.command}</pre>`}
			<div class="icard-actions">
				<${AsyncButton} kind="primary" icon="check" onClick=${() => act('approve')}>Approve</${AsyncButton}>
				<${AsyncButton} onClick=${() => act('always')}>Always allow</${AsyncButton}>
				<${AsyncButton} kind="danger-ghost" icon="x" onClick=${() => act('deny')}>Deny</${AsyncButton}>
			</div>
		</div>
	</div>`
}

function SecretRequest({ agentId, entry }) {
	const sr = (entry.body.message && entry.body.message.secretRequest) || {}
	const [value, setValue] = useState('')
	if (entry.body.secretProvided) return html`<${ToolRow} st="ok" icon="lock" name="secret" summary=${(sr.label || 'Secret') + ' provided'} />`
	const target = sr.target ? [sr.target.platform, sr.target.name].filter(Boolean).join(' · ') : ''
	return html`<div class="icard icard-question">
		<div class="icard-h"><span class="icard-kind question"><${Icon} name="lock" size=${14} />Secret</span><span class="icard-where">${target}</span><span class="icard-time">${timeAgo(tsOf(entry))}</span></div>
		<div class="icard-b">
			<div class="q-text">${sr.label || 'The bot needs a credential to continue'}</div>
			<div class="row">
				<input class="input sm mono" type="password" autocomplete="off" placeholder="Value (sent to the bot, never stored by the fleet)" value=${value} onInput=${(e) => setValue(e.currentTarget.value)} />
				<${AsyncButton} kind="primary" size="sm" disabled=${!value} onClick=${() => A.grokSecret(agentId, entry.entryId, value).then(() => { setValue(''); toast('Secret submitted', 'ok') }).catch((e) => toast((e && e.message) || 'Failed', 'error'))}>Submit</${AsyncButton}>
			</div>
		</div>
	</div>`
}

// ---------------------------------------------------------------- MCP App cards

const mcpDocCache = new Map() // cacheKey -> { promise?, doc?, error? }

function fetchMcpDoc(agentId, entryId, sha) {
	const key = sha || (agentId + ':' + entryId)
	const hit = mcpDocCache.get(key)
	if (hit && hit.doc) return Promise.resolve(hit.doc)
	if (hit && hit.promise) return hit.promise
	const p = A.grokMcpAppDoc(agentId, entryId).then((r) => {
		if (!r || typeof r.html !== 'string' || !r.html) throw new Error('Saved app page unavailable')
		const doc = { html: r.html, metaJson: r.metaJson || null }
		mcpDocCache.set(key, { doc })
		return doc
	}, (e) => {
		mcpDocCache.delete(key)
		throw e
	})
	mcpDocCache.set(key, { promise: p })
	return p
}

function McpApp({ agentId, entry }) {
	const b = entry.body || {}
	const theme = useStore((s) => s.ui.theme)
	const [open, setOpen] = useState(true)
	const [showJson, setShowJson] = useState(false)
	const [visible, setVisible] = useState(false)
	const [doc, setDoc] = useState(() => {
		const hit = mcpDocCache.get(b.documentSha256 || (agentId + ':' + entry.entryId))
		return (hit && hit.doc) || null
	})
	const [err, setErr] = useState(null)
	const [height, setHeight] = useState(140)
	const [retryTick, setRetryTick] = useState(0)
	const wrapRef = useRef(null)
	const iframeRef = useRef(null)
	const initedRef = useRef(false)
	const activatedAtRef = useRef(0)
	const themeRef = useRef(theme)
	themeRef.current = theme

	const title = b.pluginDisplayName || b.serverName || 'MCP App'
	const tool = b.toolName || ''
	const summary = useMemo(() => mcpAppSummary(b), [b.toolArgumentsJson, b.toolResultJson])

	// Lazy-load once near the viewport so long chats do not mount off-screen iframes.
	useEffect(() => {
		if (!open || visible) return
		const el = wrapRef.current
		if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return }
		const io = new IntersectionObserver((ents) => {
			if (ents.some((x) => x.isIntersecting)) { setVisible(true); io.disconnect() }
		}, { rootMargin: '320px 0px' })
		io.observe(el)
		return () => io.disconnect()
	}, [open, visible])

	useEffect(() => {
		if (!open || !visible || doc) return
		let alive = true
		setErr(null)
		fetchMcpDoc(agentId, entry.entryId, b.documentSha256).then(
			(d) => alive && setDoc(d),
			(e) => alive && setErr((e && e.message) || 'Could not load app'),
		)
		return () => { alive = false }
	}, [open, visible, doc, agentId, entry.entryId, b.documentSha256, retryTick])

	// Memoize srcdoc independent of theme so theme switches do not reload the iframe.
	const srcdoc = useMemo(() => {
		if (!doc) return null
		return prepareSandboxSrcdoc(doc.html, doc.metaJson || b.documentMetaJson, themeRef.current)
	}, [doc, b.documentMetaJson])

	// JSON-RPC 2.0 postMessage host bridge.
	useEffect(() => {
		if (!open || !srcdoc) return
		initedRef.current = false
		const post = (payload) => {
			const w = iframeRef.current && iframeRef.current.contentWindow
			if (w) w.postMessage(payload, '*')
		}
		const onMessage = (ev) => {
			const w = iframeRef.current && iframeRef.current.contentWindow
			if (!w || ev.source !== w) return
			const msg = parseRpcMessage(ev.data)
			if (!msg) return
			const now = Date.now()
			const isActivated = (now - activatedAtRef.current) <= ACTIVATION_WINDOW_MS
			const actions = handleMcpAppRpc(msg, {
				hostContext: buildHostContext(themeRef.current),
				toolArgumentsJson: b.toolArgumentsJson,
				toolResultJson: b.toolResultJson,
				isActivated,
			})
			for (const act of actions) {
				if (act.kind === 'resize') setHeight(act.heightPx)
				else if (act.kind === 'activation') activatedAtRef.current = act.activatedAtMs
				else if (act.kind === 'respond') {
					if (msg.method === 'ui/initialize') initedRef.current = true
					post({ jsonrpc: '2.0', id: act.id, result: act.result })
				} else if (act.kind === 'reject') {
					post({ jsonrpc: '2.0', id: act.id, error: { code: act.code, message: act.message } })
				} else if (act.kind === 'notify') {
					post({ jsonrpc: '2.0', method: act.method, params: act.params })
				} else if (act.kind === 'open-link') {
					window.open(act.url, '_blank', 'noopener,noreferrer')
					post({ jsonrpc: '2.0', id: act.id, result: {} })
				} else if (act.kind === 'call-tool') {
					A.grokMcpAppTool(agentId, {
						entryId: entry.entryId,
						toolName: act.name,
						argumentsJson: JSON.stringify(act.arguments || {}),
						userActivated: isActivated,
					}).then(
						(resp) => post(formatToolCallResponse(act.id, resp)),
						(e) => post({ jsonrpc: '2.0', id: act.id, error: { code: -32000, message: (e && e.message) || 'Tool call failed' } }),
					)
				}
			}
		}
		window.addEventListener('message', onMessage)
		return () => window.removeEventListener('message', onMessage)
	}, [open, srcdoc, agentId, entry.entryId, b.toolArgumentsJson, b.toolResultJson])

	// Live dark/light theme sync without reloading the iframe.
	useEffect(() => {
		if (!initedRef.current) return
		const w = iframeRef.current && iframeRef.current.contentWindow
		if (w) w.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: buildHostContext(theme) }, '*')
	}, [theme])

	return html`<div ref=${wrapRef} class=${cx('mcp-app', open && 'open')}>
		<div class="mcp-app-h">
			<button class="mcp-app-toggle" type="button" onClick=${() => setOpen((o) => !o)} aria-expanded=${open}>
				<span class="mcp-app-ic"><${Icon} name="sparkle" size=${12} /></span>
				<span class="mcp-app-brand">${title}</span>
				${tool && html`<span class="mcp-app-tool mono">${tool}</span>`}
				${summary && html`<span class="mcp-app-sum">${truncate(oneLine(summary), 100)}</span>`}
				<${Icon} name=${open ? 'chevD' : 'chevR'} size=${13} class="chev" />
			</button>
			<button class=${cx('mcp-app-btn', showJson && 'on')} type="button" title="Inspect raw tool payload" onClick=${() => setShowJson((j) => !j)}>JSON</button>
		</div>
		${open && html`<div class="mcp-app-b" onPointerDown=${() => { activatedAtRef.current = Date.now() }}>
			${err ? html`<div class="mcp-app-err">
				<${Icon} name="alert" size=${13} />
				<span>${err}</span>
				<${Button} size="sm" kind="ghost" icon="refresh" onClick=${() => { setDoc(null); setRetryTick((n) => n + 1) }}>Retry</${Button}>
			</div>` : !srcdoc ? html`<div class="mcp-app-loading"><${Spinner} size=${12} /><span>Loading ${title}…</span></div>` : html`<iframe
				ref=${iframeRef}
				class="mcp-app-frame"
				sandbox="allow-scripts"
				title=${title + (tool ? ' · ' + tool : '')}
				srcDoc=${srcdoc}
				style=${{ height: height + 'px' }}
			/>`}
		</div>`}
		${showJson && html`<div class="mcp-app-json"><pre class="pre sm">${prettyJson(b)}</pre></div>`}
	</div>`
}

// ---------------------------------------------------------------- OAuth connector cards

const connectorHub = { servers: null, loading: false, error: null, listeners: new Set() }

function notifyConnectors() {
	for (const fn of connectorHub.listeners) fn()
}

function loadConnectors(force = false) {
	if (connectorHub.loading) return
	if (!force && connectorHub.servers) return
	connectorHub.loading = true
	connectorHub.error = null
	notifyConnectors()
	A.grokConnectors().then((r) => {
		connectorHub.servers = (r && r.servers) || []
		connectorHub.loading = false
		notifyConnectors()
	}, (e) => {
		connectorHub.error = (e && e.message) || 'Could not load connectors'
		connectorHub.loading = false
		notifyConnectors()
	})
}

function useConnectors() {
	const [, bump] = useState(0)
	useEffect(() => {
		const fn = () => bump((n) => n + 1)
		connectorHub.listeners.add(fn)
		loadConnectors(false)
		return () => connectorHub.listeners.delete(fn)
	}, [])
	return {
		servers: connectorHub.servers,
		loading: connectorHub.loading,
		error: connectorHub.error,
		refresh: () => loadConnectors(true),
	}
}

function pickStatus(resp, target) {
	const list = (resp && resp.statuses) || []
	if (!list.length) return null
	if (target && target.serverId && /^\d+$/.test(String(target.serverId))) {
		const hit = list.find((s) => Number(s.id) === Number(target.serverId))
		if (hit) return hit
	}
	return list[0]
}

function useConnectorAuth({ server, fallbackId, fallbackIdent, agentId, onConnected }) {
	const [status, setStatus] = useState(null)
	const [busy, setBusy] = useState(false)
	const [pendingUrl, setPendingUrl] = useState(null)
	const [err, setErr] = useState(null)

	const target = () => {
		if (server && Number(server.id) > 0) return { serverId: Number(server.id) }
		if (server && server.serverIdentifier) return { serverIdentifier: server.serverIdentifier }
		if (fallbackId && /^\d+$/.test(String(fallbackId))) return { serverId: Number(fallbackId) }
		if (fallbackIdent) return { serverIdentifier: fallbackIdent }
		return null
	}

	const check = async ({ silent = false } = {}) => {
		const t = target()
		if (!t) return null
		if (!silent) { setBusy(true); setErr(null) }
		try {
			const r = await A.grokConnectorStatus({ ...t, agentId: agentId || undefined, statusOnly: true })
			const st = pickStatus(r, t)
			setStatus(st)
			const s = connectorStateOf(st, server)
			if (s.kind === 'connected') {
				setPendingUrl(null)
				if (onConnected) onConnected()
			}
			return st
		} catch (e) {
			if (!silent) setErr((e && e.message) || 'Status check failed')
			return null
		} finally {
			if (!silent) setBusy(false)
		}
	}

	const start = async ({ forceReauth = false } = {}) => {
		const t = target()
		if (!t) { toast('Unknown connector target', 'error'); return }
		setBusy(true)
		setErr(null)
		try {
			const r = await A.grokConnectorStatus({ ...t, agentId: agentId || undefined, statusOnly: false, forceReauth })
			const st = pickStatus(r, t)
			setStatus(st)
			if (st && st.authUrl) {
				setPendingUrl(st.authUrl)
				window.open(st.authUrl, '_blank', 'noopener,noreferrer')
				return
			}
			const s = connectorStateOf(st, server)
			if (s.kind === 'connected') {
				setPendingUrl(null)
				toast((server && (server.pluginDisplayName || server.name)) ? (server.pluginDisplayName || server.name) + ' is connected' : 'Connected', 'ok')
				if (onConnected) onConnected()
				return
			}
			setErr((st && st.error) || 'No sign-in link returned for this connector')
		} catch (e) {
			setErr((e && e.message) || 'Could not start sign-in')
		} finally {
			setBusy(false)
		}
	}

	// Auto-recheck when the user returns from the OAuth tab.
	useEffect(() => {
		if (!pendingUrl) return
		const onReturn = () => {
			if (document.visibilityState === 'hidden') return
			check({ silent: true })
		}
		window.addEventListener('focus', onReturn)
		document.addEventListener('visibilitychange', onReturn)
		return () => {
			window.removeEventListener('focus', onReturn)
			document.removeEventListener('visibilitychange', onReturn)
		}
	}, [pendingUrl, server && server.id])

	return { status, busy, pendingUrl, err, check, start }
}

function ConnectorCard({ agentId, m, ts }) {
	const { servers, refresh } = useConnectors()
	const server = useMemo(() => resolveConnectorServer(servers, { serverId: m.serverId, connector: m.connector }), [servers, m.serverId, m.connector])
	const auth = useConnectorAuth({
		server,
		fallbackId: m.serverId,
		fallbackIdent: typeof m.serverId === 'string' && !/^\d+$/.test(m.serverId) ? m.serverId : '',
		agentId,
		onConnected: refresh,
	})
	const info = connectorStateOf(auth.status, server)
	const label = (server && (server.pluginDisplayName || server.name)) || m.connector || m.serverId || 'Connector'
	const sub = server && server.name && server.name !== label ? server.name : ''
	const logo = server && server.logoUrl

	if (info.kind === 'connected' && !auth.pendingUrl) {
		return html`<div class="connector-row">
			<span class="connector-ic">${logo ? html`<img src=${logo} alt="" />` : html`<${Icon} name="zap" size=${13} />`}</span>
			<span class="connector-name">${label}</span>
			${sub && html`<span class="muted xs">${sub}</span>`}
			<${Tag} tone="ok">Connected</${Tag}>
			<span class="grow"></span>
			<${Button} size="sm" kind="ghost" disabled=${auth.busy} onClick=${() => auth.start({ forceReauth: true })}>Reconnect</${Button}>
		</div>`
	}

	return html`<div class="icard icard-connector">
		<div class="icard-h">
			<span class="icard-kind question"><${Icon} name="zap" size=${13} />Connector</span>
			<span class="connector-where">
				${logo && html`<img class="connector-logo" src=${logo} alt="" />`}
				<b>${label}</b>
				${sub && html`<span class="muted">${sub}</span>`}
			</span>
			<${Tag} tone=${info.tone}>${info.label}</${Tag}>
			${ts ? html`<span class="icard-time">${timeAgo(ts)}</span>` : null}
		</div>
		<div class="icard-b">
			${auth.pendingUrl ? html`<div class="connector-note">
				Finish sign-in in the new tab (sign into Cursor if prompted) — status refreshes automatically when you return.
			</div>` : html`<div class="muted sm">
				${info.kind === 'expired' ? 'Your ' + label + ' connection expired. Reconnect to let the bot use it again.' : 'Connect ' + label + ' so the bot can access it.'}
			</div>`}
			${auth.err && html`<div class="errorbox sm" style=${{ marginTop: 'var(--sp-2)' }}><${Icon} name="alert" size=${13} />${auth.err}</div>`}
			<div class="icard-actions">
				${!auth.pendingUrl ? html`<${Button} kind="primary" size="sm" icon="external" disabled=${auth.busy} onClick=${() => auth.start({ forceReauth: false })}>${auth.busy ? 'Opening…' : info.kind === 'expired' ? 'Reconnect ' + label : 'Connect ' + label}</${Button}>` : html`
					<${Button} kind="primary" size="sm" icon="refresh" disabled=${auth.busy} onClick=${() => auth.check()}>Check status</${Button}>
					<a class="btn btn-sm btn-default" href=${auth.pendingUrl} target="_blank" rel="noopener noreferrer"><${Icon} name="external" size=${13} />Open sign-in again</a>
				`}
				${!auth.pendingUrl && html`<${Button} size="sm" kind="ghost" icon="refresh" disabled=${auth.busy} onClick=${() => auth.check()}>Refresh</${Button}>`}
			</div>
		</div>
	</div>`
}

function ConnectorDetailsRow({ agentId, server, onRefresh }) {
	const auth = useConnectorAuth({ server, agentId, onConnected: onRefresh })
	const info = connectorStateOf(auth.status, server)
	const label = server.pluginDisplayName || server.name || server.serverIdentifier
	const sub = server.name && server.name !== label ? server.name : ''
	return html`<div class="grok-conn-row">
		<span class="connector-ic">${server.logoUrl ? html`<img src=${server.logoUrl} alt="" />` : html`<${Icon} name="zap" size=${12} />`}</span>
		<div class="grok-conn-main">
			<div class="grok-conn-name">${label}${sub && html` <span class="muted xs">${sub}</span>`}</div>
			${auth.pendingUrl ? html`<div class="muted xs">Waiting for OAuth tab…</div>` : auth.err ? html`<div class="err-text xs">${auth.err}</div>` : null}
		</div>
		${info.kind === 'connected' && !auth.pendingUrl ? html`<${Tag} tone="ok">on</${Tag}>` : auth.pendingUrl ? html`<${Button} size="sm" kind="ghost" disabled=${auth.busy} onClick=${() => auth.check()}>Check</${Button}>` : html`<${Button} size="sm" kind="default" disabled=${auth.busy} onClick=${() => auth.start({ forceReauth: false })}>${auth.busy ? '…' : 'Connect'}</${Button}>`}
	</div>`
}

function eventText(ev) {
	if (!ev) return 'Event'
	if (ev.type === 'automation-changed') return 'Routine “' + (ev.automationName || ev.automationId || '') + '” ' + (ev.action || 'changed')
	return String(ev.type || 'Event').replace(/-/g, ' ')
}

function fmtDay(ts) {
	const d = new Date(ts)
	if (d.toDateString() === new Date().toDateString()) return 'Today'
	if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday'
	return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })
}

// ---------------------------------------------------------------- details panel

function GrokDetails({ agentId, agent, client, box, onClose }) {
	const [todos, setTodos] = useState(null)
	const [routines, setRoutines] = useState(null)
	const [err, setErr] = useState(null)
	const connectors = useConnectors()
	useEffect(() => {
		let alive = true
		A.grokInfo(agentId, 'todos').then((v) => alive && setTodos((v && v.todos) || []), (e) => alive && setErr((e && e.message) || String(e)))
		A.grokInfo(agentId, 'automations').then((v) => alive && setRoutines(((v && v.automations) || []).map((a) => { try { return { id: a.automationId, ...JSON.parse(a.recordJson || '{}') } } catch { return { id: a.automationId } } })), () => alive && setRoutines([]))
		return () => { alive = false }
	}, [agentId])
	const state = (s) => String(s || '').replace('TODO_STATUS_', '').toLowerCase()
	const open = (todos || []).filter((t) => !['completed', 'cancelled'].includes(state(t.status)))
	const done = (todos || []).filter((t) => ['completed', 'cancelled'].includes(state(t.status)))
	return html`<aside class="wb grok-details-wb" aria-label="Bot details">
		<div class="wb-h"><${Icon} name="panel" size=${14} /><b>Details</b><span class="grow"></span><${Button} size="sm" kind="ghost" icon="x" aria-label="Close details" onClick=${onClose} /></div>
		<div class="wb-b"><div class="grok-details">
			<div>
				<div class="pane-h"><span>Bot</span></div>
				${agent && agent.description && html`<p class="muted sm">${agent.description}</p>`}
				<div class="kv"><span>Visibility</span><span>${String((agent && agent.visibility) || '').replace('GROK_BOT_AGENT_VISIBILITY_', '').toLowerCase() || '—'}</span></div>
				<div class="kv"><span>Computer</span><span>${box ? boxLabel(box) : '—'}${box && box.hostVersion ? ' · ' + box.hostVersion : ''}</span></div>
				<div class="kv"><span>Read</span><span>${client && client.lastViewedAtMs ? timeAgo(Number(client.lastViewedAtMs)) : '—'}</span></div>
			</div>
			<div>
				<div class="pane-h"><span>Todos</span><span>${todos ? open.length + ' open' : ''}</span></div>
				${err && html`<div class="muted sm">${err}</div>`}
				${!todos && !err && html`<${Loading} />`}
				${todos && !todos.length && html`<div class="muted sm">No todos.</div>`}
				<ul class="grok-todos">
					${open.map((t) => html`<li key=${t.id} class=${state(t.status)}><${Icon} name=${state(t.status) === 'in_progress' ? 'activity' : 'clock'} size=${12} /><span>${t.content}</span></li>`)}
					${done.map((t) => html`<li key=${t.id} class="done"><${Icon} name="check" size=${12} /><span>${t.content}</span></li>`)}
				</ul>
			</div>
			<div>
				<div class="pane-h"><span>Routines</span><span>${routines ? routines.length : ''}</span></div>
				${!routines && html`<${Loading} />`}
				${routines && !routines.length && html`<div class="muted sm">No routines.</div>`}
				${(routines || []).map((r) => html`<div key=${r.id} class="grok-routine">
					<div class="row-inline"><b>${r.name || r.id}</b>${r.isEnabled === false ? html`<${Tag}>off</${Tag}>` : html`<${Tag} tone="ok">on</${Tag}>`}</div>
					<div class="muted sm">${r.triggerDescription || (r.trigger && r.trigger.type) || r.schedule || 'manual'}${r.lastRunAt ? ' · last run ' + timeAgo(r.lastRunAt) : ''}</div>
				</div>`)}
			</div>
			<div>
				<div class="pane-h"><span>Connectors</span><span class="row-inline">${connectors.servers ? connectors.servers.filter((x) => x.userHasAccessToken).length + '/' + connectors.servers.length : ''}<${Button} size="sm" kind="ghost" icon="refresh" aria-label="Refresh connectors" onClick=${connectors.refresh} /></span></div>
				${connectors.error && html`<div class="muted sm">${connectors.error}</div>`}
				${!connectors.servers && !connectors.error && html`<${Loading} />`}
				${connectors.servers && !connectors.servers.length && html`<div class="muted sm">No connectors.</div>`}
				${connectors.servers && connectors.servers.length > 0 && html`<div class="grok-conns">
					${connectors.servers.filter((s) => Number(s.id) > 0 || s.serverIdentifier).map((s) => html`<${ConnectorDetailsRow} key=${s.id + ':' + (s.serverIdentifier || '')} agentId=${agentId} server=${s} onRefresh=${connectors.refresh} />`)}
				</div>`}
			</div>
		</div></div>
	</aside>`
}

// ---------------------------------------------------------------- legacy routine webhooks

function Routines() {
	const bots = useStore((s) => s.grok.bots)
	const tasksObj = useStore((s) => s.grok.tasks)
	const [editing, setEditing] = useState(null)
	useEffect(() => { A.refreshBots().catch(() => {}); A.refreshTasks().catch(() => {}) }, [])
	const tasks = Object.values(tasksObj).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 10)
	return html`<${Section} title="Routine webhooks" count=${bots.length || null} actions=${html`
		<${Button} size="sm" kind="ghost" icon="send" disabled=${!bots.length} onClick=${() => openModal('grok-dispatch', {})}>Dispatch</${Button}>
		<${Button} size="sm" kind="ghost" icon="plus" onClick=${() => setEditing('new')}>Add</${Button}>`}>
		<p class="muted sm">One-way dispatch to a Grok Bot routine's webhook, with the result relayed back into a DSH session. The chats above don't need this.</p>
		${editing && html`<${BotForm} bot=${editing === 'new' ? null : editing} onDone=${() => setEditing(null)} />`}
		${bots.length > 0 && html`<div class="list">${bots.map((b) => html`<div class="list-row" key=${b.id}>
			<span class="act-main"><span class="act-title">${b.name}</span><span class="act-snip mono">${b.webhookUrl}</span></span>
			<${Button} size="sm" kind="ghost" icon="send" title="Dispatch" onClick=${() => openModal('grok-dispatch', { botId: b.id })} />
			<${Button} size="sm" kind="ghost" icon="pencil" title="Edit" onClick=${() => setEditing(b)} />
			<${AsyncButton} size="sm" kind="ghost" icon="trash" title="Delete" onClick=${async () => { if (await confirmAsk('Delete routine webhook “' + b.name + '”?', { confirm: 'Delete', danger: true })) { await A.deleteBot(b.id); await A.refreshBots(); toast('Deleted', 'ok') } }} />
		</div>`)}</div>`}
		${tasks.length > 0 && html`<div class="stack" style=${{ marginTop: 'var(--sp-3)' }}>${tasks.map((t) => html`<${TaskCard} key=${t.id} t=${t} bots=${bots} />`)}</div>`}
	</${Section}>`
}

function BotForm({ bot, onDone }) {
	const [name, setName] = useState(bot ? bot.name : '')
	const [url, setUrl] = useState(bot ? bot.webhookUrl : '')
	const [key, setKey] = useState('')
	const [desc, setDesc] = useState(bot ? bot.description || '' : '')
	const valid = name.trim() && /^https:\/\//.test(url.trim()) && (bot || key.trim())
	const save = async () => {
		const body = { name: name.trim(), webhookUrl: url.trim(), description: desc.trim() }
		if (key.trim()) body.webhookKey = key.trim()
		await A.saveBot(bot && bot.id, body)
		await A.refreshBots().catch(() => {})
		toast(bot ? 'Routine webhook updated' : 'Routine webhook added', 'ok')
		onDone()
	}
	return html`<div class="card form">
		<div class="card-h"><b>${bot ? 'Edit routine webhook' : 'Add a routine webhook'}</b></div>
		<p class="muted sm">In Grok Bot, give a routine a <b>Webhook trigger</b> and paste its “POST to” URL and key here.</p>
		<${Field} label="Name"><input class="input" value=${name} onInput=${(e) => setName(e.currentTarget.value)} placeholder="Fleet worker" /></${Field}>
		<${Field} label="Webhook URL"><input class="input mono" value=${url} onInput=${(e) => setUrl(e.currentTarget.value)} placeholder="https://…" /></${Field}>
		<${Field} label="Webhook key" hint=${bot ? 'Write-only. Leave blank to keep ' + (bot.keyHint || 'the current key') + '.' : 'Write-only: never shown again.'}><input class="input mono" type="password" autocomplete="off" value=${key} onInput=${(e) => setKey(e.currentTarget.value)} /></${Field}>
		<${Field} label="Description"><input class="input" value=${desc} onInput=${(e) => setDesc(e.currentTarget.value)} placeholder="Optional" /></${Field}>
		<div class="row end"><${Button} kind="ghost" onClick=${onDone}>Cancel</${Button}><${AsyncButton} kind="primary" disabled=${!valid} onClick=${save}>${bot ? 'Save' : 'Add'}</${AsyncButton}></div>
	</div>`
}

function TaskCard({ t, bots }) {
	const bot = bots.find((b) => b.id === t.botId)
	const origin = t.origin
	const sess = useStore((s) => (origin ? s.sessions[skey(origin.machineId, origin.sessionId)] : null))
	const [done, setDone] = useState(false)
	const [result, setResult] = useState('')
	const resultText = t.result == null ? '' : typeof t.result === 'string' ? t.result : (t.result.text ?? t.result.result ?? prettyJson(t.result))
	return html`<div class=${cx('card task', 'task-' + t.status)}>
		<div class="card-h"><${Pill} status=${t.status} /><span class="muted sm">${bot ? bot.name : t.botId}</span><span class="grow"></span><span class="muted sm" title=${fmtTime(t.createdAt)}>${timeAgo(t.createdAt)}</span></div>
		<div class="task-prompt">${truncate(t.prompt, 400)}</div>
		${origin && html`<div class="task-origin"><${Icon} name="git" size=${12} />from <a href=${href.session(origin.machineId, origin.sessionId)}>${sessionTitle(sess)}</a></div>`}
		${t.error && html`<div class="errorbox sm"><${Icon} name="alert" size=${13} />${t.error}</div>`}
		${resultText && html`<${Collapsible} summary=${'Result · ' + truncate(oneLine(resultText), 90)}><div class="task-result"><${Markdown} text=${resultText} /></div></${Collapsible}>`}
		${!done && t.status !== 'done' && html`<div class="row end"><${Button} size="sm" kind="ghost" icon="check" onClick=${() => setDone(true)}>Mark done / paste result</${Button}></div>`}
		${done && html`<div class="done-form">
			<textarea class="input" rows="3" placeholder="Paste Grok's result (markdown)…" value=${result} onInput=${(e) => setResult(e.currentTarget.value)}></textarea>
			<div class="row end"><${Button} size="sm" kind="ghost" onClick=${() => setDone(false)}>Cancel</${Button}><${AsyncButton} size="sm" kind="primary" onClick=${async () => { await A.completeGrok(t.id, { status: 'done', result, relay: false }); setDone(false); toast('Task marked done', 'ok') }}>Save</${AsyncButton}></div>
		</div>`}
	</div>`
}

export function GrokDispatch({ onClose, botId: initialBot, origin: initialOrigin, prompt: initialPrompt }) {
	const bots = useStore((s) => s.grok.bots)
	const sessions = useStore((s) => s.sessions)
	const machines = useStore((s) => s.machines)
	const [botId, setBotId] = useState(initialBot || (bots[0] && bots[0].id) || '')
	const [prompt, setPrompt] = useState(initialPrompt || '')
	const [payload, setPayload] = useState('')
	const [om, setOm] = useState(initialOrigin ? initialOrigin.machineId : '')
	const [os, setOs] = useState(initialOrigin ? initialOrigin.sessionId : '')
	const [relay, setRelay] = useState(!!initialOrigin)
	const [busy, setBusy] = useState(false)
	useEffect(() => { if (!botId && bots[0]) setBotId(bots[0].id) }, [bots])
	let payloadErr = null
	let payloadVal
	if (payload.trim()) { try { payloadVal = JSON.parse(payload) } catch (e) { payloadErr = 'Invalid JSON: ' + e.message } }
	const machineSessions = useMemo(() => Object.values(sessions).filter((s) => s.machineId === om && !s.archived && !isChild(s)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 100), [sessions, om])
	const submit = async () => {
		setBusy(true)
		try {
			const body = { botId, prompt: prompt.trim() }
			if (payloadVal !== undefined) body.payload = payloadVal
			if (om && os) { body.origin = { machineId: om, sessionId: os }; body.relay = relay }
			await A.dispatchGrok(body)
			toast('Task dispatched to the routine', 'ok')
			onClose()
		} catch {} finally { setBusy(false) }
	}
	return html`<div class="modal-body">
		<div class="modal-h"><h2>Send to a Grok routine</h2><${Button} kind="ghost" size="sm" icon="x" onClick=${onClose} aria-label="Close" /></div>
		${!bots.length ? html`<div class="pad"><${Empty} icon="zap" title="No routine webhooks">Add one under “Routine webhooks” on the Grok Bot page — or just message a bot directly.</${Empty}></div>` : html`
		<div class="modal-scroll">
			<${Field} label="Routine"><select class="input" value=${botId} onChange=${(e) => setBotId(e.currentTarget.value)}>${bots.map((b) => html`<option value=${b.id}>${b.name}</option>`)}</select></${Field}>
			<${Field} label="Prompt"><textarea class="input" rows="5" autoFocus value=${prompt} onInput=${(e) => setPrompt(e.currentTarget.value)} placeholder="What should Grok do?" onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && prompt.trim()) { e.preventDefault(); submit() } }}></textarea></${Field}>
			<${Field} label="JSON payload" hint=${payloadErr || 'Optional structured data sent alongside the prompt.'} class=${payloadErr ? 'invalid' : ''}><textarea class="input mono" rows="3" value=${payload} onInput=${(e) => setPayload(e.currentTarget.value)} placeholder="{}"></textarea></${Field}>
			<${Field} label="Origin session (optional)">
				<div class="row">
					<select class="input" value=${om} onChange=${(e) => { setOm(e.currentTarget.value); setOs('') }}>
						<option value="">— machine —</option>
						${machineList(machines).map((m) => html`<option value=${m.id}>${m.label}</option>`)}
					</select>
					<select class="input" value=${os} onChange=${(e) => setOs(e.currentTarget.value)}>
						<option value="">— session —</option>
						${machineSessions.map((s) => html`<option value=${s.sessionId}>${truncate(sessionTitle(s), 60)}</option>`)}
					</select>
				</div>
			</${Field}>
			<${Toggle} checked=${relay} disabled=${!om || !os} onChange=${setRelay} label="Relay the result back to that session" />
		</div>
		<div class="modal-f"><span class="grow"></span><${Button} kind="ghost" onClick=${onClose}>Cancel</${Button}><${Button} kind="primary" icon="send" loading=${busy} disabled=${!botId || !prompt.trim() || !!payloadErr} onClick=${submit}>Dispatch</${Button}></div>`}
	</div>`
}

// ---------------------------------------------------------------- pins (overview cards)

export const pinsOf = (doc) => (doc && Array.isArray(doc.pins) ? doc.pins : [])

/** Pin or unpin a bot; the hub keeps the list and pushes it to every device. */
export async function togglePin(agentId) {
	const doc = getState().grokChat.doc
	const cur = pinsOf(doc)
	const next = cur.includes(agentId) ? cur.filter((x) => x !== agentId) : [...cur, agentId]
	patch('grokChat', (g) => ({ ...g, doc: g.doc ? { ...g.doc, pins: next } : g.doc }))
	try { await A.grokSetPins(next) } catch { patch('grokChat', (g) => ({ ...g, doc: g.doc ? { ...g.doc, pins: cur } : g.doc })) }
}

function PinButton({ agentId, pinned, size = 'sm' }) {
	return html`<${Button} size=${size} kind="ghost" icon="pin" class=${cx('pin-btn', pinned && 'on')} aria-pressed=${pinned} title=${pinned ? 'Unpin from the fleet overview' : 'Pin to the fleet overview'}
		onClick=${(e) => { e.preventDefault(); e.stopPropagation(); togglePin(agentId) }} />`
}

/** A pinned bot on the fleet overview, shaped like a machine card. */
export function GrokBotCard({ agent, status }) {
	const client = clientOf(status) || {}
	const live = liveOf(status)
	const running = isRunning(live)
	const unread = Number(client.unreadCount || 0)
	const at = Number(client.lastActivityAtMs || 0)
	const preview = plainPreview(client.lastMessagePreview || agent.description || '')
	return html`<a class=${cx('mcard', 'grok-card')} href=${href.grokChat(agent.agentId)} style=${{ '--mc': agentColor(agent) }}>
		<div class="mcard-h">
			<span class="mcard-icon"><${Icon} name="bot" size=${18} /></span>
			<span class="mcard-t">
				<span class="mcard-label"><span class="ellipsis">${agent.name || 'Bot'}</span></span>
				<span class="mcard-host">${running ? html`<span class="accent-text">working</span>` : unread > 0 ? html`<span class="accent-text">${unread} new</span>` : 'idle'}${at ? ' · ' + timeAgo(at) : ''}</span>
			</span>
			${running ? html`<${Spinner} size=${12} />` : unread > 0 ? html`<span class="sdot ready" title=${unread + ' unread'}></span>` : null}
			<${PinButton} agentId=${agent.agentId} pinned=${true} />
		</div>
		<div class=${cx('grok-card-msg', unread > 0 && 'unread')}>${running ? html`<span class="shimmer">${(activityLabel(live) || 'Working') + '…'}</span>` : preview || html`<span class="muted">No messages yet</span>`}</div>
	</a>`
}
