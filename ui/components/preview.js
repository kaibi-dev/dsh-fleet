// Remote dev-server preview pane: discovers listening local TCP ports on the session's
// machine (preview/ports) and embeds /preview/{machineId}/{port}/... via the hub tunnel.
import { html, useState, useEffect, useCallback } from '../lib/html.js'
import { useStore, patch } from '../lib/store.js'
import * as W from '../lib/workbench.js'
import { Icon, Button, Spinner, Empty, ErrorBox } from './ui.js'
import { cx, enc, skey } from '../lib/util.js'

const VIEWPORTS = [['full', 'Full', null], ['tablet', 'Tablet', 768], ['mobile', 'Phone', 390]]

export function PreviewPane({ machineId, sessionId, online }) {
	const k = skey(machineId, sessionId)
	const saved = useStore((s) => (s.wb.preview || {})[k] || null)
	const [ports, setPorts] = useState(null)
	const [loadingPorts, setLoadingPorts] = useState(false)
	const [portsErr, setPortsErr] = useState(null)
	const [portInput, setPortInput] = useState(() => (saved && saved.port ? String(saved.port) : ''))
	const [pathInput, setPathInput] = useState(() => (saved && saved.path) || '/')
	const [active, setActive] = useState(() => (saved && saved.port ? { port: saved.port, path: saved.path || '/', n: 1 } : null))
	const [vp, setVp] = useState('full')

	const scanPorts = useCallback(() => {
		if (!online) return
		setLoadingPorts(true); setPortsErr(null)
		W.previewPorts(machineId).then(
			(v) => { setLoadingPorts(false); setPorts((v && v.items) || []) },
			(e) => { setLoadingPorts(false); setPortsErr(e) },
		)
	}, [machineId, online])

	useEffect(() => { scanPorts() }, [scanPorts])
	useEffect(() => {
		if (saved && saved.port && (!active || active.port !== saved.port || active.path !== (saved.path || '/'))) {
			setPortInput(String(saved.port))
			setPathInput(saved.path || '/')
			setActive({ port: saved.port, path: saved.path || '/', n: Date.now() })
		}
	}, [saved && saved.port, saved && saved.path])

	const openPort = (portNum, pathStr = '/') => {
		const p = Math.trunc(Number(portNum))
		if (!Number.isFinite(p) || p < 1024 || p > 65535) return
		const normPath = pathStr && pathStr.startsWith('/') ? pathStr : '/' + (pathStr || '')
		setPortInput(String(p))
		setPathInput(normPath)
		setActive({ port: p, path: normPath, n: Date.now() })
		patch('wb', (w) => ({ ...w, preview: { ...(w.preview || {}), [k]: { port: p, path: normPath } } }))
	}

	if (!online) return html`<${Empty} icon="wifiOff" title="Machine offline">Dev-server previews tunnel through the live machine connection.</${Empty}>`

	const src = active ? '/preview/' + enc(machineId) + '/' + active.port + active.path : null
	const vpWidth = (VIEWPORTS.find((x) => x[0] === vp) || VIEWPORTS[0])[2]

	return html`<div class="preview">
		<div class="preview-bar">
			<form class="preview-url" onSubmit=${(e) => { e.preventDefault(); openPort(portInput, pathInput) }}>
				<span class="muted sm mono">localhost:</span>
				<input class="input xs mono preview-port" type="number" min="1024" max="65535" placeholder="3000" value=${portInput} onInput=${(e) => setPortInput(e.currentTarget.value)} aria-label="Port" />
				<input class="input xs mono grow" placeholder="/" value=${pathInput} onInput=${(e) => setPathInput(e.currentTarget.value)} aria-label="Path" />
				<${Button} size="sm" kind="primary" type="submit" disabled=${!portInput}>Go</${Button}>
			</form>
			<div class="seg sm hide-sm">${VIEWPORTS.map(([id, label]) => html`<button key=${id} class=${cx('seg-btn', vp === id && 'on')} onClick=${() => setVp(id)}>${label}</button>`)}</div>
			${active && html`<${Button} size="sm" kind="ghost" icon="refresh" title="Reload preview" onClick=${() => setActive((a) => (a ? { ...a, n: Date.now() } : a))} />`}
			${src && html`<a class="btn btn-ghost btn-sm btn-icon" href=${src} target="_blank" rel="noopener noreferrer" title="Open preview in new tab"><${Icon} name="external" size=${14} /></a>`}
		</div>
		<div class="preview-ports">
			<span class="eyebrow">Listening</span>
			${loadingPorts && !ports && html`<${Spinner} size=${10} />`}
			${portsErr && html`<span class="muted sm">${portsErr.code === 'fleet/forbidden' ? 'Agent update needed for port scan' : portsErr.message}</span>`}
			${ports && !ports.length && html`<span class="muted sm">No local servers detected (1024–65535) — enter a port above.</span>`}
			${(ports || []).slice().sort((a, b) => (b.fromTerminal ? 1 : 0) - (a.fromTerminal ? 1 : 0) || (b.process ? 1 : 0) - (a.process ? 1 : 0) || a.port - b.port).slice(0, 16).map((p) => html`<button key=${p.port} class=${cx('port-pill', active && active.port === p.port && 'on', p.fromTerminal && 'from-term')} title=${(p.process || 'TCP server') + (p.pid ? ' (pid ' + p.pid + ')' : '')} onClick=${() => openPort(p.port, p.path || '/')}>
				<span class="mono">:${p.port}</span>${p.process && html`<span class="muted">${p.process}</span>`}
			</button>`)}
			<span class="grow"></span>
			<${Button} size="sm" kind="ghost" icon="refresh" loading=${loadingPorts} title="Rescan listening ports" onClick=${scanPorts} />
		</div>
		<div class="preview-stage">
			${!src
				? html`<${Empty} icon="globe" title="Preview a local dev server">Pick a listening port above or type any port (1024–65535) running on this machine. Traffic tunnels through the hub behind your Tailscale login.</${Empty}>`
				: html`<div class="preview-frame-wrap" style=${vpWidth ? { maxWidth: vpWidth + 'px' } : null}>
					<iframe key=${active.port + ':' + active.path + ':' + active.n} class="preview-frame" src=${src} title=${'Preview localhost:' + active.port} />
				</div>`}
		</div>
	</div>`
}
