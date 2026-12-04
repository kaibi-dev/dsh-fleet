// Docked Side Chat pane for any session: real DSH sessions in the same cwd,
// with bidirectional context transfer:
//   Main -> Side chat: seed with main context, fork from main, or pull main messages anytime
//   Side chat -> Main: send any side chat reply or full Q&A summary into the main composer
import { html, useState, useEffect, useRef, useMemo, useLayoutEffect } from '../lib/html.js'
import { useStore, patch, toast, confirmAsk } from '../lib/store.js'
import { follow, unfollow, refollow, prependPage } from '../lib/live.js'
import { buildItems, oldestSeq } from '../lib/transcript.js'
import * as A from '../lib/actions.js'
import { href } from '../lib/router.js'
import { sidechatsFor, linkSidechat, unlinkSidechat } from '../lib/prefs.js'
import { pushComposerContext, extractTranscriptExcerpt, oneLineSnippet } from '../lib/composer-bus.js'
import { Items } from './transcript-view.js'
import { InteractionCard } from './interactions.js'
import { Composer } from './session.js'
import { interactionList } from '../lib/model.js'
import { Icon, Button, AsyncButton, Spinner, Loading, Empty, ErrorBox } from './ui.js'
import { cx, skey, sessionTitle, truncate } from '../lib/util.js'

export function SideChatPane({ machine, machineId, parentSessionId, parentSession, mainTr, pendingSeed, onConsumeSeed }) {
	const pk = skey(machineId, parentSessionId)
	const prefs = useStore((s) => s.prefs)
	const sessions = useStore((s) => s.sessions)
	const list = useMemo(() => sidechatsFor(prefs, machineId, parentSessionId), [prefs, machineId, parentSessionId])
	const activeId = useStore((s) => (s.wb.sidechat || {})[pk] || null)
	const currentId = (activeId && list.some((x) => x.sessionId === activeId)) ? activeId : (list[0] && list[0].sessionId) || null
	const setActive = (sid) => patch('wb', (w) => ({ ...w, sidechat: { ...(w.sidechat || {}), [pk]: sid } }))
	const [busyCreate, setBusyCreate] = useState(false)
	const [pullMenu, setPullMenu] = useState(false)

	const online = !!(machine && machine.online)
	const readOnly = !!(machine && machine.readOnly)
	const cwd = parentSession && parentSession.cwd
	const parentTitle = sessionTitle(parentSession)

	const startNew = async ({ seedMain = true, customChip = null } = {}) => {
		if (!online || readOnly || !cwd || busyCreate) return null
		setBusyCreate(true)
		try {
			const r = await A.createSession({ machineId, cwd })
			const sid = r && r.sessionId
			if (!sid) return null
			const title = 'Side: ' + truncate(parentTitle, 42)
			await A.renameSession(machineId, sid, title).catch(() => {})
			await linkSidechat(machineId, parentSessionId, { sessionId: sid, title, mode: 'new', createdAt: Date.now() })
			setActive(sid)
			const targetKey = machineId + '|' + sid
			if (customChip) {
				pushComposerContext(targetKey, customChip)
			} else if (seedMain && mainTr) {
				const excerpt = extractTranscriptExcerpt(mainTr, { maxMessages: 6, maxChars: 5000 })
				if (excerpt) pushComposerContext(targetKey, { kind: 'main', title: parentTitle, text: excerpt, snippet: 'Recent context from ' + truncate(parentTitle, 40) })
			}
			return sid
		} finally { setBusyCreate(false) }
	}

	const startFork = async () => {
		if (!online || readOnly || busyCreate) return null
		setBusyCreate(true)
		try {
			const r = await A.forkSession(machineId, parentSessionId, undefined, null)
			const sid = r && r.sessionId
			if (!sid) return null
			const title = 'Side (fork): ' + truncate(parentTitle, 38)
			await A.renameSession(machineId, sid, title).catch(() => {})
			await linkSidechat(machineId, parentSessionId, { sessionId: sid, title, mode: 'fork', createdAt: Date.now() })
			setActive(sid)
			toast('Forked main thread into side chat', 'ok')
			return sid
		} finally { setBusyCreate(false) }
	}

	// When user clicks 'Ask in side chat' from a main message or code annotation
	useEffect(() => {
		if (!pendingSeed) return
		const chip = pendingSeed.chip
		onConsumeSeed && onConsumeSeed()
		if (currentId) {
			pushComposerContext(machineId + '|' + currentId, chip)
		} else {
			startNew({ seedMain: false, customChip: chip })
		}
	}, [pendingSeed && pendingSeed.n])

	// Live follow for the currently selected side chat
	const [sub, setSub] = useState(null)
	const fol = useStore((s) => (sub ? s.follows[sub] : null))
	const sideSess = currentId ? sessions[skey(machineId, currentId)] : null
	const sidePending = useStore((s) => (currentId ? interactionList(s.interactions, (i) => i.machineId === machineId && i.sessionId === currentId) : []))
	useEffect(() => {
		if (!currentId) { setSub(null); return }
		const id = follow(machineId, currentId)
		setSub(id)
		return () => unfollow(id)
	}, [machineId, currentId])

	const sideTr = fol && fol.tr
	const sideItems = useMemo(() => (sideTr ? buildItems(sideTr) : []), [sideTr])
	const mainItems = useMemo(() => (mainTr ? buildItems(mainTr).filter((it) => (it.kind === 'user' || it.kind === 'assistant') && it.text) : []), [mainTr])
	const scroller = useRef(null)
	useLayoutEffect(() => { const el = scroller.current; if (el) el.scrollTop = el.scrollHeight }, [sideItems.length, currentId])

	// Bidirectional transfer handlers
	const pullLatestFromMain = () => {
		if (!currentId) return
		const excerpt = extractTranscriptExcerpt(mainTr, { maxMessages: 6, maxChars: 5500 })
		if (!excerpt) { toast('Main thread has no loaded messages yet', 'info'); return }
		pushComposerContext(machineId + '|' + currentId, { kind: 'main', title: parentTitle, text: excerpt, snippet: 'Latest turns from main thread' })
		setPullMenu(false)
		toast('Pulled main thread context into side chat', 'ok')
	}
	const pullOneMainMsg = (it) => {
		if (!currentId || !it || !it.text) return
		const role = it.kind === 'user' ? 'User' : 'Assistant'
		pushComposerContext(machineId + '|' + currentId, { kind: 'main', title: parentTitle + ' (' + role + ')', text: '**' + role + ':**\n' + it.text.slice(0, 4000), snippet: role + ': ' + oneLineSnippet(it.text, 70) })
		setPullMenu(false)
		toast('Added main message to side chat composer', 'ok')
	}
	const sendSideSummaryToMain = () => {
		if (!sideTr) return
		const excerpt = extractTranscriptExcerpt(sideTr, { maxMessages: 8, maxChars: 6000 })
		if (!excerpt) { toast('Side chat has no messages yet', 'info'); return }
		const title = (sideSess && sideSess.title) || (list.find((x) => x.sessionId === currentId) || {}).title || 'Side chat'
		pushComposerContext(machineId + '|' + parentSessionId, { kind: 'sidechat', sessionId: currentId, title, text: excerpt, snippet: 'Summary from ' + truncate(title, 44) })
		document.dispatchEvent(new CustomEvent('fleet:focus-composer'))
		toast('Pulled side chat context into main composer', 'ok')
	}
	const sendSideMsgToMain = (item, selectedText) => {
		const raw = (selectedText || item.text || '').trim()
		if (!raw) return
		const title = (sideSess && sideSess.title) || 'Side chat'
		pushComposerContext(machineId + '|' + parentSessionId, { kind: 'sidechat', sessionId: currentId, title, text: raw.slice(0, 5000), snippet: oneLineSnippet(raw, 72) })
		document.dispatchEvent(new CustomEvent('fleet:focus-composer'))
		toast('Sent side chat message to main composer', 'ok')
	}
	const closeSide = async (sid) => {
		const ok = await confirmAsk('Unlink and archive this side chat?', { confirm: 'Archive & unlink' })
		if (!ok) return
		await unlinkSidechat(machineId, parentSessionId, sid)
		await A.archiveSession(machineId, sid).catch(() => {})
		toast('Side chat archived', 'ok')
	}

	if (!online) return html`<${Empty} icon="wifiOff" title="Machine offline">Side chats run live on the machine.</${Empty}>`

	return html`<div class="sidechat">
		<div class="sc-tabs">
			<div class="sc-tablist">
				${list.map((entry, idx) => {
					const srow = sessions[skey(machineId, entry.sessionId)]
					const lbl = (srow && srow.title) || entry.title || ('Side #' + (idx + 1))
					return html`<button key=${entry.sessionId} class=${cx('sc-tab', entry.sessionId === currentId && 'on')} onClick=${() => setActive(entry.sessionId)} title=${lbl}>
						${srow && srow.running && html`<${Spinner} size=${9} />`}
						<span class="ellipsis">${lbl.replace(/^Side(?: \(fork\))?:\s*/i, '')}</span>
						${entry.mode === 'fork' && html`<${Icon} name="fork" size=${10} />`}
					</button>`
				})}
			</div>
			<div class="sc-tab-actions">
				<${Button} size="sm" kind="ghost" icon="plus" loading=${busyCreate} disabled=${readOnly || !cwd} title="New side chat (seeded with recent main context)" onClick=${() => startNew({ seedMain: true })}>New</${Button}>
				<${Button} size="sm" kind="ghost" icon="fork" loading=${busyCreate} disabled=${readOnly} title="Fork full main thread history into a side chat" onClick=${startFork}>Fork</${Button}>
			</div>
		</div>

		${!currentId ? html`<${Empty} icon="sidechat" title="Ask a side question">
			Explore a tangent without derailing the main thread. Start fresh (seeded with recent main context) or fork the full main thread, then pull conclusions right back into the main composer.
			<div class="row wrap" style="justify-content:center;margin-top:12px">
				<${Button} kind="primary" size="sm" icon="plus" loading=${busyCreate} disabled=${readOnly || !cwd} onClick=${() => startNew({ seedMain: true })}>New side chat (with main context)</${Button}>
				<${Button} kind="default" size="sm" icon="fork" loading=${busyCreate} disabled=${readOnly} onClick=${startFork}>Fork main into side chat</${Button}>
			</div>
		</${Empty}>` : html`
		<div class="sc-bar">
			<div class="sc-pull-wrap">
				<${Button} size="sm" kind="ghost" icon="reply" title="Pull context from the main thread into this side chat" onClick=${() => setPullMenu(!pullMenu)}>← Pull from main</${Button}>
				${pullMenu && html`<div class="popover sc-pull-pop">
					<button class="sc-pull-item strong" onClick=${pullLatestFromMain}><${Icon} name="sparkle" size=${12} />Latest main turns (up to 6 messages)</button>
					${mainItems.length > 0 && html`<div class="sc-pull-sep">Or pick a message from main</div>`}
					${mainItems.slice(-10).reverse().map((it) => html`<button key=${it.key} class="sc-pull-item" onClick=${() => pullOneMainMsg(it)}>
						<span class="tag">${it.kind === 'user' ? 'you' : 'ai'}</span>
						<span class="ellipsis">${oneLineSnippet(it.text, 64)}</span>
					</button>`)}
				</div>`}
			</div>
			<${Button} size="sm" kind="default" icon="steer" disabled=${!sideItems.length} title="Pull this side chat's Q&A into the main thread composer" onClick=${sendSideSummaryToMain}>Pull into main →</${Button}>
			<span class="grow"></span>
			${sideSess && sideSess.running && html`<${AsyncButton} size="sm" kind="danger-ghost" icon="stop" onClick=${() => A.cancelSession(machineId, currentId)} title="Stop side chat" />`}
			<a class="btn btn-ghost btn-sm btn-icon" href=${href.session(machineId, currentId)} title="Open side chat as full session"><${Icon} name="external" size=${13} /></a>
			<${Button} size="sm" kind="ghost" icon="archive" disabled=${readOnly} title="Archive and unlink side chat" onClick=${() => closeSide(currentId)} />
		</div>
		<div class="sc-body" ref=${scroller}>
			${!fol || !sideTr || !sideTr.loaded
				? (fol && fol.ended ? html`<${ErrorBox} error=${fol.error || 'Stream ended'} onRetry=${() => refollow(sub)} />` : html`<${Loading} label="Opening side chat…" />`)
				: !sideItems.length ? html`<${Empty} icon="sidechat" title="Side chat ready">Ask anything about this workspace or the main thread. Hover any reply to send it back to main.</${Empty}>`
				: html`<${Items} items=${sideItems} running=${!!(sideSess && sideSess.running)} onSendToMain=${sendSideMsgToMain} />`}
			${sidePending.length > 0 && html`<div class="inline-interactions">${sidePending.map((i) => html`<${InteractionCard} key=${i.eventId} i=${i} compact />`)}</div>`}
		</div>
		<div class="sc-composer">
			<${Composer} machineId=${machineId} sessionId=${currentId} running=${!!(sideSess && sideSess.running)} disabled=${!online || readOnly} placeholder="Ask a side question…" compact />
		</div>`}
	</div>`
}
