// Approval and question cards (Inbox + inline in session view).
import { html, useState } from '../lib/html.js'
import { useStore } from '../lib/store.js'
import { href } from '../lib/router.js'
import { answerInteraction } from '../lib/actions.js'
import { Icon, AsyncButton, MachineDot, Empty, useNow } from './ui.js'
import { cx, skey, sessionTitle, timeAgo, prettyJson } from '../lib/util.js'

export function InteractionCard({ i, compact }) {
	const machine = useStore((s) => s.machines[i.machineId])
	const session = useStore((s) => s.sessions[skey(i.machineId, i.sessionId)])
	useNow(30000)
	const offline = machine && !machine.online
	const ro = machine && machine.readOnly
	return html`<div class=${cx('icard', 'icard-' + i.kind, compact && 'compact')}>
		<div class="icard-h">
			<span class=${cx('icard-kind', i.kind)}><${Icon} name=${i.kind === 'question' ? 'help' : 'shield'} size=${14} />${i.kind === 'question' ? 'Question' : 'Approval'}</span>
			${!compact && html`<span class="icard-where">
				<${MachineDot} machine=${machine || { id: i.machineId }} />
				<span>${(machine && machine.label) || i.machineId}</span>
				<span class="sep">/</span>
				<a href=${href.session(i.machineId, i.sessionId)}>${sessionTitle(session)}</a>
			</span>`}
			<span class="icard-time">${timeAgo(i.receivedAt)}</span>
		</div>
		${i.kind === 'approval' ? html`<${Approval} i=${i} disabled=${offline || ro} />` : html`<${Question} i=${i} disabled=${offline || ro} />`}
		${(offline || ro) && html`<div class="icard-note">${offline ? 'Machine is offline — answer once it reconnects.' : 'Machine is read-only.'}</div>`}
	</div>`
}

function Approval({ i, disabled }) {
	const r = i.request || {}
	const extra = Object.fromEntries(Object.entries(r).filter(([k]) => !['toolName', 'callId', 'reason'].includes(k)))
	const [show, setShow] = useState(false)
	return html`<div class="icard-b">
		<div class="approval-line"><span class="muted">Tool</span> <code class="toolname">${r.toolName || 'unknown tool'}</code></div>
		${r.reason && html`<div class="approval-reason">${r.reason}</div>`}
		${Object.keys(extra).length > 0 && html`<button class="linkbtn" onClick=${() => setShow(!show)}>${show ? 'Hide' : 'Show'} details</button>`}
		${show && html`<pre class="pre sm">${prettyJson(extra)}</pre>`}
		<div class="icard-actions">
			<${AsyncButton} kind="primary" icon="check" disabled=${disabled} onClick=${() => answerInteraction(i, { value: 'allowed-once' })}>Allow once</${AsyncButton}>
			<${AsyncButton} kind="danger-ghost" icon="x" disabled=${disabled} onClick=${() => answerInteraction(i, { value: 'rejected' })}>Reject</${AsyncButton}>
		</div>
	</div>`
}

function Question({ i, disabled }) {
	const qs = (i.request && Array.isArray(i.request.questions) && i.request.questions) || []
	const [sel, setSel] = useState(() => Object.fromEntries(qs.map((q) => [q.id, []])))
	const [custom, setCustom] = useState({})
	const toggle = (q, label) => setSel((s) => {
		const cur = s[q.id] || []
		if (q.multiSelect) return { ...s, [q.id]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] }
		return { ...s, [q.id]: [label] }
	})
	const ready = qs.every((q) => (sel[q.id] || []).length || (custom[q.id] || '').trim() || !(q.options && q.options.length))
	const submit = () => answerInteraction(i, { value: { answers: qs.map((q) => {
		const a = { id: q.id, selected: sel[q.id] || [] }
		const c = (custom[q.id] || '').trim()
		if (c) a.custom = c
		return a
	}) } })
	return html`<div class="icard-b">
		${qs.map((q) => html`<fieldset class="question" key=${q.id} disabled=${disabled}>
			${q.header && html`<div class="q-header">${q.header}</div>`}
			<legend class="q-text">${q.question}</legend>
			${q.detail && html`<div class="q-detail">${q.detail}</div>`}
			<div class="q-options">
				${(q.options || []).map((o) => {
					const on = (sel[q.id] || []).includes(o.label)
					return html`<label class=${cx('q-opt', on && 'on')} key=${o.label}>
						<input type=${q.multiSelect ? 'checkbox' : 'radio'} name=${i.eventId + ':' + q.id} checked=${on} onChange=${() => toggle(q, o.label)} />
						<span class="q-opt-mark"></span>
						<span class="q-opt-text"><span class="q-opt-label">${o.label}</span>${o.description && html`<span class="q-opt-desc">${o.description}</span>`}</span>
					</label>`
				})}
			</div>
			<input class="input sm" type="text" placeholder=${q.options && q.options.length ? 'Or type a custom answer (optional)' : 'Your answer'} value=${custom[q.id] || ''} onInput=${(e) => setCustom({ ...custom, [q.id]: e.currentTarget.value })} />
		</fieldset>`)}
		<div class="icard-actions">
			<${AsyncButton} kind="primary" icon="send" disabled=${disabled || !ready} onClick=${submit}>Submit answer</${AsyncButton}>
		</div>
	</div>`
}

export function InboxView() {
	const interactions = useStore((s) => s.interactions)
	const loaded = useStore((s) => s.loaded)
	const list = Object.values(interactions).sort((a, b) => (a.receivedAt || 0) - (b.receivedAt || 0))
	return html`<div class="page narrow">
		<div class="page-h"><h1>Inbox</h1><span class="muted">${list.length ? list.length + ' waiting' : ''}</span></div>
		${loaded && !list.length && html`<${Empty} icon="inbox" title="All clear">Approvals and questions from every agent on every machine land here. Answer from here or from the host UI — the first answer wins.</${Empty}>`}
		<div class="stack">${list.map((i) => html`<${InteractionCard} key=${i.machineId + i.eventId} i=${i} />`)}</div>
	</div>`
}
