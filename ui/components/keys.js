// Discord-style keyboard layer: the Ctrl/Cmd+K quick switcher and the Ctrl/Cmd+/ shortcuts
// sheet. Key handling itself lives in lib/keys.js.
import { html, useState, useEffect, useLayoutEffect, useRef, useMemo } from '../lib/html.js'
import { getState, useStore } from '../lib/store.js'
import { navigate } from '../lib/router.js'
import { switcherItems, keyLabel } from '../lib/nav.js'
import { Icon, MachineDot, Spinner } from './ui.js'
import { cx, isMac, timeAgo } from '../lib/util.js'
import { SHORTCUTS, takeTypeAhead, peekTypeAhead } from '../lib/keys.js'

export function QuickSwitcher({ onClose }) {
	const [q, setQ] = useState('')
	const [sel, setSel] = useState(0)
	const sessions = useStore((s) => s.sessions)
	const machines = useStore((s) => s.machines)
	const seen = useStore((s) => s.seen)
	const interactions = useStore((s) => s.interactions)
	const items = useMemo(() => switcherItems(getState(), q), [q, sessions, machines, seen, interactions])
	const list = useRef(null)
	const input = useRef(null)
	// focus explicitly: autoFocus does not fire when the dialog is reused
	// Focus as soon as the input exists, then take over whatever was typed meanwhile.
	useLayoutEffect(() => {
		const el = input.current
		if (!el) return
		el.focus()
		if (document.activeElement === el) { const more = takeTypeAhead(); if (more) setQ((v) => v + more) }
		const t = setTimeout(() => { if (document.activeElement !== el) el.focus(); const more = takeTypeAhead(); if (more) setQ((v) => v + more) }, 0)
		return () => clearTimeout(t)
	}, [])
	useEffect(() => setSel(0), [q])
	useEffect(() => {
		const el = list.current && list.current.querySelector('.qs-item.sel')
		if (el) el.scrollIntoView({ block: 'nearest' })
	}, [sel, items])
	const go = (it, newTab) => {
		if (!it) return
		onClose()
		if (newTab) window.open(location.pathname + it.href, '_blank', 'noopener')
		else navigate(it.href)
	}
	const onKey = (e) => {
		if (e.key === 'ArrowDown' || (e.key === 'n' && e.ctrlKey) || (e.key === 'Tab' && !e.shiftKey)) { e.preventDefault(); setSel((x) => Math.min(items.length - 1, x + 1)) }
		else if (e.key === 'ArrowUp' || (e.key === 'p' && e.ctrlKey) || (e.key === 'Tab' && e.shiftKey)) { e.preventDefault(); setSel((x) => Math.max(0, x - 1)) }
		else if (e.key === 'Enter') { e.preventDefault(); go(items[sel], e.metaKey || e.ctrlKey) }
		else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() }
	}
	const groupOf = (it) => (it.kind === 'session' ? (q ? 'Sessions' : it.attention ? 'Needs you' : 'Recent') : it.kind === 'machine' ? 'Machines' : it.kind === 'page' ? 'Pages' : 'Grok Bot')
	let lastGroup = null
	return html`<div class="qs" role="dialog" aria-label="Quick switcher">
		<div class="qs-field">
			<${Icon} name="search" size=${16} />
			<input ref=${input} autoFocus value=${q} onInput=${(e) => setQ(e.currentTarget.value)} onKeyDown=${onKey} placeholder="Where would you like to go?" aria-label="Search sessions, machines and pages" spellcheck="false" autocomplete="off" />
		</div>
		<div class="qs-list" ref=${list}>
			${!items.length && html`<div class="qs-empty">No matches. Try <code>@</code> machines, <code>#</code> sessions, <code>></code> pages, <code>*</code> Grok bots.</div>`}
			${items.map((it, i) => {
				const g = groupOf(it)
				const head = g !== lastGroup ? html`<div class="qs-group">${g}</div>` : null
				lastGroup = g
				return html`${head}<button key=${it.key} class=${cx('qs-item', i === sel && 'sel')} onMouseMove=${() => i !== sel && setSel(i)} onClick=${(e) => go(it, e.metaKey || e.ctrlKey)}>
					<span class="qs-ic">${it.kind === 'session' || it.kind === 'machine' ? html`<${MachineDot} machine=${it.machine} />` : html`<${Icon} name=${it.icon} size=${14} />`}</span>
					<span class="qs-main"><span class="qs-title">${it.kind === 'session' ? '# ' : ''}${it.title}</span><span class="qs-sub">${it.sub}</span></span>
					${it.running && html`<${Spinner} size=${11} />`}
					${it.attention === 'pending' && html`<span class="qs-badge warn">waiting</span>`}
					${it.attention === 'ready' && html`<span class="qs-badge ok">unread</span>`}
					${it.archived && html`<span class="qs-badge">archived</span>`}
					${it.at && !it.attention && html`<span class="qs-when">${timeAgo(it.at)}</span>`}
				</button>`
			})}
		</div>
		<div class="qs-foot">
			<span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>${isMac ? '⌘' : 'Ctrl'}</kbd><kbd>↵</kbd> new tab</span><span><kbd>esc</kbd> close</span>
			<span class="grow"></span>
			<span class="muted">Prefixes: <code>@</code> machine <code>#</code> session <code>></code> page <code>*</code> bot</span>
		</div>
	</div>`
}

/** "Alt+Up" + "Alt+Down" -> Alt ↑ / ↓ (shared modifiers once); anything else "a or b". */
function pairLabel(combos) {
	if (combos.length === 2) {
		const a = keyLabel(combos[0], isMac), b = keyLabel(combos[1], isMac)
		if (a.length === b.length && a.slice(0, -1).join() === b.slice(0, -1).join()) {
			return html`${a.slice(0, -1).map((k) => html`<kbd>${k}</kbd>`)}<kbd>${a[a.length - 1]}</kbd><span class="kb-or">/</span><kbd>${b[b.length - 1]}</kbd>`
		}
	}
	return combos.map((c, i) => html`${i > 0 && html`<span class="kb-or">or</span>`}${keyLabel(c, isMac).map((k) => html`<kbd>${k}</kbd>`)}`)
}

export function ShortcutsSheet({ onClose }) {
	return html`<div class="modal-body kb-sheet">
		<div class="modal-h"><h2>Keyboard shortcuts</h2><button class="btn btn-ghost btn-sm btn-icon" onClick=${onClose} aria-label="Close"><${Icon} name="x" size=${16} /></button></div>
		<div class="modal-scroll kb-grid">
			${SHORTCUTS.map((sec) => html`<section key=${sec.title}>
				<h3>${sec.title}</h3>
				${sec.items.map(([combos, label]) => html`<div class="kb-row" key=${label}>
					<span class="kb-label">${label}</span>
					<span class="kb-keys">${pairLabel(combos)}</span>
				</div>`)}
			</section>`)}
		</div>
	</div>`
}

