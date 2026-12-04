// Machine-wide terminals: every shell the fleet agent runs on this machine (#/m/<id>/terminal).
import { html } from '../lib/html.js'
import { useStore } from '../lib/store.js'
import { href } from '../lib/router.js'
import { TerminalsPane } from './terminal.js'
import { MachineDot, Empty } from './ui.js'

export function MachineTerminalPage({ machineId }) {
	const m = useStore((s) => s.machines[machineId])
	const loaded = useStore((s) => s.loaded)
	if (!m) return html`<div class="page">${loaded ? html`<${Empty} icon="server" title="Unknown machine"><a href="#/">Back to overview</a></${Empty}>` : null}</div>`
	return html`<div class="term-page">
		<div class="s-head term-page-h">
			<div class="s-head-main"><div class="s-title-row"><${MachineDot} machine=${m} size=${10} /><h1 class="s-title">Terminals</h1><a class="chip" href=${href.machine(machineId)}>${m.label}</a><span class="muted sm hide-sm">${(m.info && m.info.hostname) || ''}</span></div></div>
		</div>
		<${TerminalsPane} machineId=${machineId} cwd=${(m.info && m.info.home) || undefined} online=${!!m.online} readOnly=${!!m.readOnly} />
	</div>`
}
