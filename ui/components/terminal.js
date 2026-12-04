// Terminals: a real PTY on the machine (agent term/*), rendered with ghostty-web, the
// Ghostty VT parser compiled to WebAssembly (libghostty). The agent owns the shell, so it
// survives page reloads and the hub; every attach replays the scrollback buffer.
import { html, useState, useEffect, useRef, useCallback } from '../lib/html.js'
import { termAttach } from '../lib/live.js'
import { useStore, toast, confirmAsk } from '../lib/store.js'
import * as W from '../lib/workbench.js'
import { Icon, Button, Spinner, Loading, ErrorBox, Empty } from './ui.js'
import { cx, timeAgo, shortPath } from '../lib/util.js'

let ghosttyP = null
function loadGhostty() {
	if (!ghosttyP) ghosttyP = import('../vendor/ghostty-web.mjs').then(async (m) => { await m.init(); return m }).catch((e) => { ghosttyP = null; throw e })
	return ghosttyP
}

const css = (name, fallback) => (getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback)
function themeFor() {
	const dark = document.documentElement.dataset.theme !== 'light'
	return dark ? {
		background: css('--code-bg', '#0a0b0e'), foreground: '#e3e5ec', cursor: '#8d9aff', cursorAccent: '#0a0b0e', selectionBackground: 'rgba(124,140,255,.35)',
		black: '#1c1d24', red: '#f87878', green: '#45d195', yellow: '#f5c451', blue: '#7aa2f7', magenta: '#c49bff', cyan: '#5cc8d6', white: '#c8cad4',
		brightBlack: '#5c5f6e', brightRed: '#ff9a9a', brightGreen: '#6ee7b0', brightYellow: '#ffd479', brightBlue: '#9db8ff', brightMagenta: '#d8b8ff', brightCyan: '#86e1ec', brightWhite: '#f4f5f8',
	} : {
		background: '#fbfbfc', foreground: '#1b1c22', cursor: '#4f5ff0', cursorAccent: '#ffffff', selectionBackground: 'rgba(79,95,240,.22)',
		black: '#1b1c22', red: '#c42f2f', green: '#087a49', yellow: '#946000', blue: '#2f55d4', magenta: '#8a3fc7', cyan: '#0b7285', white: '#d6d7de',
		brightBlack: '#6b6e7a', brightRed: '#e05252', brightGreen: '#14a265', brightYellow: '#b37a00', brightBlue: '#4f6ff0', brightMagenta: '#a65ee0', brightCyan: '#1597a8', brightWhite: '#ffffff',
	}
}

/** One attached terminal. */
export function TerminalView({ machineId, term, active = true, onExit, fontSize: fs }) {
	const host = useRef(null)
	const [err, setErr] = useState(null)
	const [state, setState] = useState('loading') // loading | live | exited | ended
	const [exit, setExit] = useState(null)
	const theme = useStore((s) => s.ui.theme)
	const xref = useRef(null)
	useEffect(() => {
		let disposed = false
		let t = null, fit = null, link = null, ro = null
		const narrow = innerWidth < 700
		loadGhostty().then((G) => {
			if (disposed || !host.current) return
			t = new G.Terminal({ fontSize: fs || (narrow ? 12 : 13), fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace', cursorBlink: true, scrollback: 10000, theme: themeFor() })
			fit = new G.FitAddon()
			t.loadAddon(fit)
			t.open(host.current)
			if (host.current.clientWidth > 80) try { fit.fit() } catch {}
			xref.current = t
			let replayed = false
			link = termAttach(machineId, term.id, {
				onFrame: (f) => {
					if (!f || typeof f !== 'object') return
					if (f.type === 'replay') {
						// every (re)attach starts from the agent's full buffer
						t.reset()
						if (f.data) t.write(f.data)
						replayed = true
						if (f.exited) { setState('exited'); setExit({ code: f.exitCode }) } else setState('live')
						const d = fit.proposeDimensions && fit.proposeDimensions()
						const cols = (d && d.cols) || t.cols, rows = (d && d.rows) || t.rows
						if (!f.exited && (cols !== f.cols || rows !== f.rows)) link.resize(cols, rows)
					} else if (f.type === 'data') {
						if (replayed) t.write(f.data)
					} else if (f.type === 'exit') {
						setState('exited'); setExit({ code: f.code, signal: f.signal })
						t.write('\r\n\x1b[2m[process exited' + (f.code != null ? ' with code ' + f.code : '') + (f.signal ? ' (' + f.signal + ')' : '') + ']\x1b[0m\r\n')
						onExit && onExit(term.id)
					}
				},
				onEnd: (e) => {
					if (disposed) return
					if (e && /term\/not-found/.test(e)) { setState('ended'); setErr('This terminal no longer exists on the machine.') }
					else if (e) { setState('ended'); setErr(e) }
				},
			})
			t.onData((d) => link.input(d))
			t.onResize(({ cols, rows }) => link.resize(cols, rows))
			// a hidden pane measures 0x0; fitting then would shrink the remote PTY to 2 columns
			ro = new ResizeObserver(() => { const el = host.current; if (el && el.clientWidth > 80 && el.clientHeight > 40) try { fit.fit() } catch {} })
			ro.observe(host.current)
			if (active) setTimeout(() => t.focus(), 30)
		}, (e) => { if (!disposed) { setErr('Could not start the terminal renderer: ' + (e && e.message || e)); setState('ended') } })
		return () => {
			disposed = true
			try { ro && ro.disconnect() } catch {}
			try { link && link.detach() } catch {}
			try { t && t.dispose() } catch {}
			xref.current = null
		}
	}, [machineId, term.id])
	useEffect(() => { const t = xref.current; if (t) try { t.options.theme = themeFor() } catch {} }, [theme])
	useEffect(() => { const t = xref.current; if (t && active) setTimeout(() => { try { t.focus() } catch {} }, 30) }, [active])
	const reattach = () => { setErr(null); setState('loading'); const t = xref.current; if (t) t.reset() }
	return html`<div class=${cx('term', state)} onClick=${() => xref.current && xref.current.focus()}>
		<div class="term-host" ref=${host}></div>
		${state === 'loading' && html`<div class="term-overlay"><${Spinner} size=${14} /> Attaching…</div>`}
		${err && html`<div class="term-overlay err"><${Icon} name="alert" size=${14} />${err}</div>`}
	</div>`
}

/** Terminal tabs for one machine, optionally scoped to a working directory. */
export function TerminalsPane({ machineId, cwd, online, readOnly, compact }) {
	const [list, setList] = useState(null)
	const [err, setErr] = useState(null)
	const [active, setActive] = useState(null)
	const [busy, setBusy] = useState(false)
	const load = useCallback(() => W.listTerms(machineId).then((v) => { setList(v); setErr(null); return v }, (e) => { setErr(e); return null }), [machineId])
	useEffect(() => { if (online) load() }, [online, load])
	const items = (list && list.items) || []
	const mine = cwd ? items.filter((t) => t.cwd === cwd) : items
	const others = cwd ? items.filter((t) => t.cwd !== cwd) : []
	useEffect(() => {
		if (active && items.some((t) => t.id === active)) return
		const pick = mine.find((t) => !t.exitedAt) || mine[0]
		setActive(pick ? pick.id : null)
	}, [list])
	const create = async () => {
		setBusy(true)
		try { const t = await W.createTerm(machineId, { cwd }); await load(); setActive(t.id) } catch {} finally { setBusy(false) }
	}
	const close = async (t, e) => {
		e && e.stopPropagation()
		if (!t.exitedAt && !(await confirmAsk('Close this terminal? Its shell and anything running in it are killed.', { confirm: 'Close', danger: true }))) return
		await W.closeTerm(machineId, t.id).catch(() => {})
		setTimeout(load, 700)
		if (active === t.id) setActive(null)
	}
	if (!online) return html`<${Empty} icon="wifiOff" title="Machine offline">Terminals run on the machine.</${Empty}>`
	if (err) return html`<div class="pad"><${ErrorBox} error=${err.code === 'fleet/forbidden' ? 'This machine’s agent predates terminals; it updates automatically on reconnect.' : err} onRetry=${load} /></div>`
	if (!list) return html`<${Loading} label="Loading terminals…" />`
	if (!list.available) return html`<${Empty} icon="terminal" title="Terminals unavailable">${list.reason === 'read-only' ? 'This machine is read-only.' : list.reason || 'No PTY backend on this machine.'}</${Empty}>`
	const cur = items.find((t) => t.id === active)
	const tab = (t) => html`<button key=${t.id} class=${cx('term-tab', t.id === active && 'on', t.exitedAt && 'exited')} onClick=${() => setActive(t.id)} title=${t.cwd + ' · ' + t.shell}>
		<${Icon} name="terminal" size=${12} /><span class="ellipsis">${t.title || W.baseName(t.cwd)}</span>
		<span class="term-tab-x" role="button" aria-label="Close terminal" onClick=${(e) => close(t, e)}><${Icon} name="x" size=${11} /></span>
	</button>`
	return html`<div class=${cx('terms', compact && 'compact')}>
		<div class="term-tabs">
			${mine.map(tab)}
			${others.length > 0 && html`<span class="term-sep" title="Terminals in other folders on this machine">other</span>`}
			${others.map(tab)}
			<${Button} size="sm" kind="ghost" icon="plus" loading=${busy} disabled=${readOnly} title=${'New terminal' + (cwd ? ' in ' + cwd : '')} onClick=${create}>${items.length ? '' : 'New terminal'}</${Button}>
			<span class="grow"></span>
			${cur && html`<span class="muted xs ellipsis term-info" title=${cur.cwd}>${cur.backend || ''} · ${cur.shell ? W.baseName(cur.shell) : ''} · ${cur.cols}×${cur.rows} · ${timeAgo(cur.createdAt)}</span>`}
		</div>
		${cur
			? html`<${TerminalView} key=${cur.id} machineId=${machineId} term=${cur} onExit=${() => setTimeout(load, 300)} />`
			: html`<${Empty} icon="terminal" title="No terminal here yet" action=${html`<${Button} kind="primary" size="sm" icon="plus" loading=${busy} disabled=${readOnly} onClick=${create}>Open a terminal</${Button}>`}>A real shell on this machine${cwd ? ', started in ' + cwd : ''}. It keeps running when you leave; reattach from any device.</${Empty}>`}
	</div>`
}
