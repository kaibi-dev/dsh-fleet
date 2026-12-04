// Usage, cost and context chips for the session header, styled after the DeepSeek
// Harness composer stats (usage pill · stats pill · context ring), each with a details
// popover. Costs are estimates from the hub's price table (lib/usage.js).
import { html, useState, useEffect, useRef } from '../lib/html.js'
import { useStore } from '../lib/store.js'
import { loadPricing } from '../lib/pricing.js'
import * as U from '../lib/usage.js'
import { href } from '../lib/router.js'
import { Icon } from './ui.js'
import { cx } from '../lib/util.js'

export function usePricing() {
	const p = useStore((s) => s.pricing)
	useEffect(() => { loadPricing() }, [])
	return p
}

/** Popover open state; closes on outside pointer-down or Esc. */
function usePop() {
	const [open, setOpen] = useState(false)
	const ref = useRef(null)
	useEffect(() => {
		if (!open) return
		const down = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
		const key = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
		document.addEventListener('pointerdown', down)
		document.addEventListener('keydown', key, true)
		return () => { document.removeEventListener('pointerdown', down); document.removeEventListener('keydown', key, true) }
	}, [open])
	return [open, setOpen, ref]
}

const Row = ({ k, v, sub, strong }) => html`<dt>${k}</dt><dd class=${cx(strong && 'strong')}>${v}${sub ? html`<span class="us-sub">${sub}</span>` : null}</dd>`

export function UsageChip({ session }) {
	const [open, setOpen, ref] = usePop()
	const pricing = usePricing()
	const u = session && session.tokens
	if (!U.hasUsage(u)) return null
	const total = U.totalTokens(u)
	const hit = U.cacheHitPercent(u)
	const sc = U.sessionCost(session, pricing)
	const cost = sc && sc.cost
	const price = sc && sc.price
	const rate = price && price.rate
	const savings = rate ? U.cacheSavings(u, rate) : null
	const per = (n, r) => (rate && r != null ? U.fmtUsd(((n || 0) * r) / 1e6, { precise: true }) : '')
	const guessed = price && price.via === 'guess'
	return html`<span class="us-wrap" ref=${ref}>
		<button class=${cx('chip us-pill clickable', open && 'on')} onClick=${() => setOpen(!open)} aria-haspopup="dialog" aria-expanded=${open}
			title=${U.exactTokens(total) + ' tokens' + (hit ? ' · cache hit ' + hit + '%' : '') + (cost ? ' · about ' + U.fmtUsd(cost.total, { precise: true }) : '')}>
			<${Icon} name="database" size=${12} />
			<span class="us-l">${U.compactTokens(total)} tok</span>
			${hit != null && html`<span class="us-sep">·</span><span class="us-l us-dim">${hit}% cached</span>`}
			${cost ? html`<span class="us-sep">·</span><span class="us-cost">${U.fmtUsd(cost.total)}</span>` : null}
		</button>
		${open && html`<div class="popover us-pop" role="dialog" aria-label="Token usage">
			<div class="us-title"><span class="us-tl"><${Icon} name="database" size=${14} />Token usage</span><span class="us-tv">${U.exactTokens(total)} tok</span></div>
			<dl class="us-dl">
				${hit != null && html`<${Row} k="Cache hit" v=${hit + '%'} />`}
				<${Row} k="Uncached input" v=${U.exactTokens(u.uncachedInputTokens || 0) + ' tok'} sub=${per(u.uncachedInputTokens, rate && rate.in)} />
				<${Row} k="Cached input" v=${U.exactTokens(u.cacheReadTokens || 0) + ' tok'} sub=${per(u.cacheReadTokens, rate && (rate.cr ?? rate.in))} />
				${(u.cacheWriteTokens || 0) > 0 && html`<${Row} k="Cache write" v=${U.exactTokens(u.cacheWriteTokens) + ' tok'} sub=${per(u.cacheWriteTokens, rate && (rate.cw ?? rate.in))} />`}
				<${Row} k="Output" v=${U.exactTokens(u.outputTokens || 0) + ' tok'} sub=${per(u.outputTokens, rate && rate.out)} />
			</dl>
			<div class="us-rule"></div>
			${cost
				? html`<dl class="us-dl">
					<${Row} k="Estimated cost" v=${U.fmtUsd(cost.total, { precise: true })} strong />
					${savings > 0.005 && html`<${Row} k="Saved by cache" v=${U.fmtUsd(savings)} />`}
					<${Row} k="Priced as" v=${html`<span class="mono us-id" title=${guessed ? 'Matched by model name. Set an alias in Settings → Pricing if this is wrong.' : 'Price source: ' + price.via}>${price.id}</span>`} />
					<${Row} k="Rate per 1M" v=${html`<span class="mono">in ${U.fmtRate(rate.in)} · out ${U.fmtRate(rate.out)}${rate.cr != null ? ' · cached ' + U.fmtRate(rate.cr) : ''}</span>`} />
				</dl>
				<div class="us-note">${cost.tiered ? 'Long-context rates apply. ' : ''}List-price estimate for the whole session at its current model${guessed ? ' (matched by name)' : ''}. <a href=${href.settings('pricing')}>Pricing</a></div>`
				: html`<div class="us-note">No price known for <code>${(sc && sc.sel && sc.sel.model) || 'this model'}</code>. <a href=${href.settings('pricing')}>Add an alias or a price</a>.</div>`}
		</div>`}
	</span>`
}

export function StatsChip({ session }) {
	const [open, setOpen, ref] = usePop()
	const st = session && session.stats
	if (!st || !(st.steps > 0)) return null
	const tps = U.tokensPerSecond(st)
	return html`<span class="us-wrap" ref=${ref}>
		<button class=${cx('chip us-pill clickable', open && 'on')} onClick=${() => setOpen(!open)} aria-haspopup="dialog" aria-expanded=${open} title="Session statistics">
			<${Icon} name="gauge" size=${12} />
			<span class="us-l">${st.turns} turn${st.turns === 1 ? '' : 's'} · ${st.steps} step${st.steps === 1 ? '' : 's'}</span>
			${tps != null && html`<span class="us-sep">·</span><span class="us-l us-dim">${tps} tok/s</span>`}
		</button>
		${open && html`<div class="popover us-pop" role="dialog" aria-label="Session statistics">
			<div class="us-title"><span class="us-tl"><${Icon} name="gauge" size=${14} />Session statistics</span></div>
			<dl class="us-dl">
				${st.llmMs > 0 && html`<${Row} k="LLM time" v=${U.fmtMs(st.llmMs)} />`}
				${st.toolMs > 0 && html`<${Row} k="Tool time" v=${U.fmtMs(st.toolMs)} />`}
				${st.ttftSteps > 0 && html`<${Row} k="Avg time to first token" v=${U.fmtMs(st.ttftMs / st.ttftSteps)} />`}
				${tps != null && html`<${Row} k="Output speed" v=${tps + ' tok/s'} />`}
			</dl>
		</div>`}
	</span>`
}

const RING_R = 5.5
const RING_C = 2 * Math.PI * RING_R

export function ContextChip({ session, tr }) {
	const [open, setOpen, ref] = usePop()
	const vals = tr && tr.projections && tr.projections.values
	const pressure = (session && session.context) || (vals && vals.contextPressure)
	const bd = (session && session.contextBreakdown) || (vals && vals.contextBreakdown)
	const c = U.contextOf(pressure)
	if (!c) return null
	const tone = c.percent >= 90 ? 'err' : c.percent >= 75 ? 'warn' : ''
	const parts = bd ? [['System prompt', bd.systemTokens || 0, 'sys'], ['Tools', bd.toolsTokens || 0, 'tools'], ['Conversation', bd.messageTokens || 0, 'msgs']] : []
	const bdTotal = parts.reduce((n, p) => n + p[1], 0)
	return html`<span class="us-wrap" ref=${ref}>
		<button class=${cx('chip us-pill ctx-pill clickable', tone && 'tone-' + tone, open && 'on')} onClick=${() => setOpen(!open)} aria-haspopup="dialog" aria-expanded=${open} title=${c.percent + '% of context used'}>
			<svg class="ctx-ring" viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
				<circle class="ctx-track" cx="7" cy="7" r=${RING_R} />
				<circle class="ctx-fill" cx="7" cy="7" r=${RING_R} stroke-dasharray=${(RING_C * c.percent) / 100 + ' ' + RING_C} transform="rotate(-90 7 7)" />
			</svg>
			<span class="us-l">${c.percent < 1 ? '<1' : c.percent}%</span>
		</button>
		${open && html`<div class="popover us-pop" role="dialog" aria-label="Context used">
			<div class="us-title"><span class="us-tl"><b class=${cx('ctx-big', tone && 'tone-' + tone)}>${c.percent}%</b> of context used</span><span class="us-tv">~${U.compactTokens(c.used)} / ${U.compactTokens(c.window)}</span></div>
			<div class="ctx-bar2">${bdTotal > 0
				? parts.map(([k, n, cls]) => n > 0 ? html`<span key=${k} class=${'ctx-seg ' + cls} style=${{ width: (c.exact * n) / bdTotal + '%' }}></span>` : null)
				: html`<span class="ctx-seg msgs" style=${{ width: c.exact + '%' }}></span>`}</div>
			${bdTotal > 0 && html`<dl class="us-dl">${parts.map(([k, n, cls]) => [html`<dt key=${k + 'k'}><span class=${'ctx-sw ' + cls}></span>${k}</dt>`, html`<dd key=${k + 'v'}>~${U.compactTokens(n)}</dd>`])}</dl>`}
			<div class="us-note">Estimated from the session log. /compact frees conversation space.</div>
		</div>`}
	</span>`
}
