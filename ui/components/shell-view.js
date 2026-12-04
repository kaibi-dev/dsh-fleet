// Shell tool cards (bash / pwsh / persistent terminals): the command with syntax
// highlighting, working folder, stdout and stderr as separate panes, and the exit status
// DSH appends as text markers. PowerShell's ErrorRecord decoration is folded away.
import { html, useState } from '../lib/html.js'
import { parseShellResult, cleanPwshStderr, shellStatus, shellLang } from '../lib/shell.js'
import { CodeView } from './code.js'
import { Icon, CopyButton } from './ui.js'
import { cx } from '../lib/util.js'

const LIMIT = 30000

function OutPane({ label, text, err, raw }) {
	const [all, setAll] = useState(false)
	const [showRaw, setShowRaw] = useState(false)
	const shown = showRaw && raw != null ? raw : text
	const long = shown.length > LIMIT
	return html`<div class=${cx('pane sh-pane', err && 'err')}>
		<div class="pane-h"><span>${label}</span><span class="row-inline">
			${raw != null && raw !== text && html`<button class="linkbtn xs" onClick=${() => setShowRaw(!showRaw)} title="PowerShell wraps native stderr in ErrorRecords; this view folds that away">${showRaw ? 'clean' : 'raw'}</button>`}
			<${CopyButton} text=${shown} /></span></div>
		<pre class="pre sh-out">${long && !all ? shown.slice(-LIMIT) : shown}</pre>
		${long && !all && html`<button class="linkbtn" onClick=${() => setAll(true)}>Showing the last ${Math.round(LIMIT / 1024)} KB · show all (${Math.round(shown.length / 1024)} KB)</button>`}
	</div>`
}

/** Exit/timeout chip for card headers. */
export function ShellStatusChip({ result }) {
	const r = result && !result.isError ? parseShellResult(result.text) : null
	const s = r ? shellStatus(r) : result && result.isError ? { label: 'failed', tone: 'err' } : null
	if (!s || s.label === 'exit 0') return null
	return html`<span class=${'tag tone-' + s.tone}>${s.label}</span>`
}

export function ShellBlock({ name, args, result, running, compact }) {
	const cmd = (args && typeof args.command === 'string' ? args.command : args && typeof args.cmd === 'string' ? args.cmd : args && typeof args.text === 'string' ? args.text : '').replace(/^\s*\n/, '').replace(/\s+$/, '')
	const cwd = (args && (args.workdir || args.cwd)) || (result && result.meta && result.meta.cwd) || null
	const lang = shellLang(name)
	const r = result && !result.isError ? parseShellResult(result.text) : null
	const status = r ? shellStatus(r) : null
	const pwsh = lang === 'powershell'
	const stderr = r && r.stderr ? (pwsh ? cleanPwshStderr(r.stderr) : r.stderr) : ''
	const flags = []
	if (args && args.run_in_background) flags.push('background')
	if (args && (args.timeoutMs || args.timeout)) flags.push('timeout ' + Math.round((args.timeoutMs || args.timeout * 1000) / 1000) + 's')
	if (args && args.sandbox_permissions) flags.push(args.sandbox_permissions)
	return html`<div class=${cx('sh', compact && 'compact')}>
		<div class="pane">
			<div class="pane-h"><span class="row-inline"><span>${pwsh ? 'powershell' : name === 'bash' ? 'bash' : name}</span>${cwd && html`<span class="sh-cwd mono" title=${cwd}><${Icon} name="folder" size=${10} />${cwd}</span>`}${flags.map((f) => html`<span key=${f} class="tag">${f}</span>`)}</span><${CopyButton} text=${cmd} /></div>
			<div class="sh-cmd"><${CodeView} text=${cmd} lang=${lang} wrap cap=${400} /></div>
			${args && args.justification && html`<div class="sh-just muted xs"><${Icon} name="shield" size=${11} />${args.justification}</div>`}
		</div>
		${!result
			? html`<div class="tool-wait">${running ? 'Running…' : 'No result yet'}</div>`
			: result.isError
				? html`<${OutPane} label="error" text=${String(result.text || '')} err />`
				: html`
					${r.stdout && html`<${OutPane} label="output" text=${r.stdout} />`}
					${stderr && html`<${OutPane} label="stderr" text=${stderr} raw=${pwsh ? r.stderr : null} err=${!r.ok} />`}
					${!r.stdout && !stderr && html`<div class="tool-wait">No output</div>`}
					<div class="sh-foot">
						<span class=${'tag tone-' + status.tone}>${status.label}</span>
						${r.sandbox && html`<span class="muted xs">${r.sandbox}</span>`}
						${r.truncated.map((p) => html`<span key=${p} class="muted xs mono" title="Output was cut; the full output was saved on the machine">full output: ${p}</span>`)}
					</div>`}
	</div>`
}
