// Turn failure card: what went wrong, where it came from, and what to do about it.
import { html, useState } from '../lib/html.js'
import { turnEndInfo } from '../lib/errors.js'
import { Icon, CopyButton } from './ui.js'
import { cx } from '../lib/util.js'

export function TurnEnd({ item }) {
	const [raw, setRaw] = useState(false)
	const i = turnEndInfo(item.detail || item.reason)
	if (!i) return null
	if (i.quiet) return html`<div class="turn-end quiet"><${Icon} name="stop" size=${12} />${i.title}</div>`
	const err = i.kind === 'error'
	return html`<div class=${cx('turn-fail', err ? 'err' : 'warn')} role="status">
		<div class="tf-h">
			<${Icon} name="alert" size=${14} />
			<span class="tf-title">${i.title}</span>
			${i.provider && html`<span class="tag">${i.provider}</span>`}
			${i.code && html`<span class="tag mono">${i.code}</span>`}
			<span class="grow"></span>
			<${CopyButton} text=${i.raw || i.message || i.title} />
		</div>
		${i.message && html`<div class="tf-msg">${i.message}</div>`}
		${i.hint && html`<div class="tf-hint">${i.hint}</div>`}
		${i.raw && html`<button class="linkbtn xs" onClick=${() => setRaw(!raw)}>${raw ? 'hide' : 'show'} provider response</button>`}
		${raw && html`<pre class="pre sm tf-raw">${i.raw}</pre>`}
	</div>`
}
