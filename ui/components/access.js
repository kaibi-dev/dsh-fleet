// Access (permission preset) controls: session chip + picker, bulk picker, row marker.
import { html, useEffect, useState } from '../lib/html.js'
import { confirmAsk, toast } from '../lib/store.js'
import { accessOf, accessOptions, accessLabel, accessTone, accessIcon, isFull, setAccess, setAccessMany } from '../lib/access.js'
import { Icon, Spinner } from './ui.js'
import { cx } from '../lib/util.js'

const FULL_WARNING = 'Full access lets the agent change any file and run commands without asking first, including sensitive operations. Only use it when you trust the current task.'

export async function confirmFull(count = 1) {
	return confirmAsk(count > 1 ? FULL_WARNING + ' This applies to ' + count + ' sessions.' : FULL_WARNING, { title: 'Enable full access?', confirm: 'Enable full access', danger: true })
}

/** Popover list of presets. onPick(value) is awaited; the popover closes on success. */
function AccessMenu({ options, current, onPick, onClose, busy }) {
	useEffect(() => {
		const close = (e) => { if (!e.target.closest || !e.target.closest('.access-pop, .access-trigger')) onClose() }
		const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }
		document.addEventListener('pointerdown', close)
		document.addEventListener('keydown', key, true)
		return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key, true) }
	}, [])
	return html`<div class="access-pop popover" role="menu">
		${options.map((o) => html`<button key=${o.value} role="menuitemradio" aria-checked=${o.value === current} class=${cx('access-opt', o.value === current && 'on', 'tone-' + accessTone(o.value))} disabled=${busy} onClick=${() => onPick(o.value)}>
			<span class="access-ico"><${Icon} name=${accessIcon(o.value)} size=${14} /></span>
			<span class="access-txt"><span class="access-name">${o.name}</span>${o.description && html`<span class="access-desc">${o.description}</span>`}</span>
			${o.value === current && html`<${Icon} name="check" size=${14} />`}
		</button>`)}
	</div>`
}

/** Session header chip: shows the current access and switches it. */
export function AccessChip({ machineId, session, machineSessions, disabled }) {
	const [open, setOpen] = useState(false)
	const [busy, setBusy] = useState(false)
	const cur = accessOf(session)
	if (!cur && disabled) return null
	const options = accessOptions(session, machineSessions)
	const pick = async (v) => {
		if (v === cur) { setOpen(false); return }
		if (isFull(v) && !(await confirmFull())) return
		setBusy(true)
		try { await setAccess(machineId, session.sessionId, v); toast('Access: ' + accessLabel(v), 'ok'); setOpen(false) } catch {} finally { setBusy(false) }
	}
	return html`<span class="access-wrap">
		<button class=${cx('chip access-trigger', !disabled && 'clickable', 'tone-' + accessTone(cur))} disabled=${disabled} aria-haspopup="menu" aria-expanded=${open} title=${'Access: ' + accessLabel(cur) + (disabled ? '' : ' (click to change)')} onClick=${() => setOpen(!open)}>
			${busy ? html`<${Spinner} size=${10} />` : html`<${Icon} name=${accessIcon(cur)} size=${12} />`}${accessLabel(cur)}${!disabled && html`<${Icon} name="chevD" size=${11} />`}
		</button>
		${open && html`<${AccessMenu} options=${options} current=${cur} busy=${busy} onPick=${pick} onClose=${() => setOpen(false)} />`}
	</span>`
}

/** Bulk control for a group of sessions (machine page workspace header). */
export function BulkAccess({ machineId, sessions, machineSessions, disabled }) {
	const [open, setOpen] = useState(false)
	const [busy, setBusy] = useState(false)
	const live = sessions.filter((s) => !s.archived)
	if (!live.length) return null
	const counts = {}
	for (const s of live) { const v = accessOf(s) || 'unknown'; counts[v] = (counts[v] || 0) + 1 }
	const vals = Object.keys(counts)
	const uniform = vals.length === 1 ? vals[0] : null
	const options = accessOptions(null, machineSessions)
	const pick = async (v) => {
		const targets = live.filter((s) => accessOf(s) !== v && !s.running)
		const skipped = live.filter((s) => accessOf(s) !== v && s.running).length
		if (!targets.length) { setOpen(false); if (skipped) toast(skipped + ' running session' + (skipped > 1 ? 's were' : ' was') + ' left unchanged', 'warn'); return }
		if (isFull(v) && !(await confirmFull(targets.length))) return
		setBusy(true)
		try {
			const r = await setAccessMany(machineId, targets.map((s) => s.sessionId), v)
			toast(accessLabel(v) + ' on ' + r.changed + ' session' + (r.changed === 1 ? '' : 's') + (skipped ? ' · ' + skipped + ' running left as is' : ''), 'ok')
			setOpen(false)
		} catch {} finally { setBusy(false) }
	}
	const label = uniform ? accessLabel(uniform === 'unknown' ? null : uniform) : 'Mixed'
	const title = Object.entries(counts).map(([k, n]) => n + ' ' + (k === 'unknown' ? 'unreported' : accessLabel(k))).join(' · ')
	return html`<span class="access-wrap">
		<button class=${cx('chip sm access-trigger', !disabled && 'clickable', uniform && 'tone-' + accessTone(uniform))} disabled=${disabled} title=${'Access for every session in this folder: ' + title} onClick=${() => setOpen(!open)}>
			${busy ? html`<${Spinner} size=${10} />` : html`<${Icon} name=${uniform ? accessIcon(uniform) : 'shield'} size=${11} />`}${label}${!uniform && html`<span class="muted">${' ' + title}</span>`}${!disabled && html`<${Icon} name="chevD" size=${10} />`}
		</button>
		${open && html`<${AccessMenu} options=${options} current=${uniform} busy=${busy} onPick=${pick} onClose=${() => setOpen(false)} />`}
	</span>`
}

/** Tiny marker for list rows: shown only for full access (the risky one). */
export function AccessMark({ s }) {
	const v = accessOf(s)
	if (!isFull(v)) return null
	return html`<span class="access-mark" title="Full access: no approval prompts"><${Icon} name="zap" size=${10} /></span>`
}

/** Picker for the new-session dialog. value '' = host default. */
export function AccessSelect({ value, onChange, options }) {
	return html`<div class="seg wrap access-seg">
		<button class=${cx('seg-btn', !value && 'on')} onClick=${() => onChange('')}>Host default</button>
		${options.map((o) => html`<button key=${o.value} class=${cx('seg-btn', value === o.value && 'on', isFull(o.value) && 'danger')} title=${o.description || ''} onClick=${async () => { if (isFull(o.value) && value !== o.value && !(await confirmFull())) return; onChange(o.value) }}><${Icon} name=${accessIcon(o.value)} size=${12} />${o.name}</button>`)}
	</div>`
}
