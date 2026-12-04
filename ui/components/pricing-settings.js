// Settings → Pricing: the hub's model price table (OpenRouter list prices, refreshed every
// 12 h), aliases from DSH model ids to priced ids, and custom per-1M prices.
import { html, useState, useEffect, useMemo } from '../lib/html.js'
import { useStore, toast } from '../lib/store.js'
import * as A from '../lib/actions.js'
import { loadPricing, refreshPricing } from '../lib/pricing.js'
import { priceFor, fmtRate, sessionCost, fmtUsd } from '../lib/usage.js'
import { Icon, Button, AsyncButton, Section, Loading, ErrorBox, Tag, Empty } from './ui.js'
import { cx, timeAgo } from '../lib/util.js'

const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : null }

export function PricingSettings() {
	const pricing = useStore((s) => s.pricing)
	const sessions = useStore((s) => s.sessions)
	const [aliases, setAliases] = useState(null)
	const [custom, setCustom] = useState(null)
	const [q, setQ] = useState('')
	const [err, setErr] = useState(null)
	useEffect(() => { loadPricing(true) }, [])
	useEffect(() => {
		A.getSettings().then((s) => {
			setAliases(Object.entries((s && s.modelAliases) || {}).map(([from, to]) => ({ from, to })))
			setCustom(Object.entries((s && s.modelPrices) || {}).map(([id, r]) => ({ id, in: String(r.in ?? ''), out: String(r.out ?? ''), cr: r.cr == null ? '' : String(r.cr), cw: r.cw == null ? '' : String(r.cw) })))
		}, setErr)
	}, [])
	// every model the fleet's sessions actually use, with how it is priced today
	const used = useMemo(() => {
		const m = new Map()
		for (const s of Object.values(sessions)) {
			const sel = s.model && (s.model.lastUsed || s.model.next)
			if (!sel || !sel.model) continue
			const k = sel.provider + '/' + sel.model
			const cur = m.get(k) || { sel, sessions: 0, usd: 0 }
			cur.sessions++
			const c = sessionCost(s, pricing)
			if (c && c.cost) cur.usd += c.cost.total
			m.set(k, cur)
		}
		return [...m.values()].sort((a, b) => b.sessions - a.sessions)
	}, [sessions, pricing])
	const models = (pricing && pricing.models) || {}
	const ids = useMemo(() => Object.keys(models).sort(), [pricing])
	const found = q.trim() ? ids.filter((id) => id.toLowerCase().includes(q.trim().toLowerCase())).slice(0, 40) : []
	if (err) return html`<${ErrorBox} error=${err} />`
	if (!pricing || !aliases) return html`<${Loading} />`
	const save = async () => {
		const modelAliases = {}
		for (const a of aliases) if (a.from.trim() && a.to.trim()) modelAliases[a.from.trim()] = a.to.trim()
		const modelPrices = {}
		for (const c of custom) {
			if (!c.id.trim() || num(c.in) == null || num(c.out) == null) continue
			modelPrices[c.id.trim()] = { in: num(c.in), out: num(c.out), ...(num(c.cr) != null ? { cr: num(c.cr) } : {}), ...(num(c.cw) != null ? { cw: num(c.cw) } : {}) }
		}
		await A.saveSettings({ modelAliases, modelPrices })
		await loadPricing(true)
		toast('Pricing saved', 'ok')
	}
	const addAlias = (from, to = '') => setAliases([...aliases.filter((a) => a.from !== from), { from, to }])
	return html`<div class="settings-form pricing">
		<p class="muted sm">Costs are estimates: each session's token usage (uncached input, cache reads, cache writes, output) times list prices. Prices come from OpenRouter's public model list and refresh every 12 hours. Map a DSH model id (a preset, or a bare name from another router) to a priced model with an alias, or set your own price per million tokens.</p>
		<div class="row wrap">
			<span class="chip sm"><${Icon} name="coins" size=${11} />${Object.keys(models).length} priced models</span>
			<span class="muted sm">${pricing.fetchedAt ? 'updated ' + timeAgo(pricing.fetchedAt) : 'never fetched'}</span>
			${pricing.error && html`<${Tag} tone="err" title=${pricing.error}>last refresh failed</${Tag}>`}
			<span class="grow"></span>
			<${AsyncButton} size="sm" icon="refresh" onClick=${async () => { await refreshPricing(); toast('Prices refreshed', 'ok') }}>Refresh now</${AsyncButton}>
		</div>

		<${Section} title="Models in use" count=${used.length}>
			${!used.length ? html`<${Empty} icon="coins" title="No sessions yet" />` : html`<div class="table-wrap"><table class="table pr-used">
				<thead><tr><th>Model</th><th>Priced as</th><th class="right">In / 1M</th><th class="right">Out / 1M</th><th class="right">Cached / 1M</th><th class="right">Sessions</th><th class="right">Est. total</th><th></th></tr></thead>
				<tbody>${used.map((u) => {
					const p = priceFor(pricing, u.sel)
					const r = p && p.rate
					return html`<tr key=${u.sel.provider + u.sel.model}>
						<td><span class="mono">${u.sel.model}</span><div class="muted xs">${u.sel.provider}</div></td>
						<td>${p ? html`<span class="mono sm">${p.id}</span> <${Tag} tone=${p.via === 'guess' ? 'warn' : p.via === 'exact' ? 'muted' : 'accent'}>${p.via === 'guess' ? 'name match' : p.via}</${Tag}>` : html`<${Tag} tone="err">no price</${Tag}>`}</td>
						<td class="right mono">${r ? fmtRate(r.in) : '—'}</td><td class="right mono">${r ? fmtRate(r.out) : '—'}</td><td class="right mono">${r && r.cr != null ? fmtRate(r.cr) : '—'}</td>
						<td class="right tnum">${u.sessions}</td><td class="right mono">${p ? fmtUsd(u.usd) : '—'}</td>
						<td class="right">${(!p || p.via === 'guess') && !aliases.some((a) => a.from === u.sel.model) && html`<${Button} size="sm" kind="ghost" icon="plus" onClick=${() => addAlias(u.sel.model, p ? p.id : '')}>Alias</${Button}>`}</td>
					</tr>`
				})}</tbody>
			</table></div>`}
		</${Section}>

		<${Section} title="Aliases" count=${aliases.length} actions=${html`<${Button} size="sm" kind="ghost" icon="plus" onClick=${() => setAliases([...aliases, { from: '', to: '' }])}>Add</${Button}>`}>
			<p class="muted sm">DSH model id → OpenRouter id, for presets such as <code>@preset/opus-5-5-bedrock</code> or models routed through another provider.</p>
			<datalist id="pr-ids">${ids.filter((id) => !id.includes(':')).map((id) => html`<option key=${id} value=${id} />`)}</datalist>
			${aliases.map((a, i) => html`<div class="row pr-row" key=${i}>
				<input class="input mono sm" placeholder="@preset/my-preset" value=${a.from} onInput=${(e) => setAliases(aliases.map((x, j) => (j === i ? { ...x, from: e.currentTarget.value } : x)))} />
				<${Icon} name="steer" size=${14} />
				<input class=${cx('input mono sm', a.to && !models[a.to] && 'bad')} list="pr-ids" placeholder="anthropic/claude-opus-5.5" value=${a.to} onInput=${(e) => setAliases(aliases.map((x, j) => (j === i ? { ...x, to: e.currentTarget.value } : x)))} />
				<span class="pr-rate mono xs">${models[a.to] ? fmtRate(models[a.to].in) + ' / ' + fmtRate(models[a.to].out) : a.to ? 'unknown id' : ''}</span>
				<${Button} size="sm" kind="ghost" icon="trash" aria-label="Remove alias" onClick=${() => setAliases(aliases.filter((_, j) => j !== i))} />
			</div>`)}
		</${Section}>

		<${Section} title="Custom prices" count=${custom.length} actions=${html`<${Button} size="sm" kind="ghost" icon="plus" onClick=${() => setCustom([...custom, { id: '', in: '', out: '', cr: '', cw: '' }])}>Add</${Button}>`}>
			<p class="muted sm">USD per million tokens. Custom prices win over OpenRouter's (use 0 for local or prepaid models). Cached and cache-write rates are optional and default to the input rate.</p>
			${custom.length > 0 && html`<div class="pr-head muted xs"><span>Model id</span><span>Input</span><span>Output</span><span>Cached</span><span>Cache write</span><span></span></div>`}
			${custom.map((c, i) => { const set = (k) => (e) => setCustom(custom.map((x, j) => (j === i ? { ...x, [k]: e.currentTarget.value } : x))); return html`<div class="pr-grid" key=${i}>
				<input class="input mono sm" placeholder="model id" value=${c.id} onInput=${set('id')} />
				<input class="input mono sm" inputmode="decimal" placeholder="3" value=${c.in} onInput=${set('in')} />
				<input class="input mono sm" inputmode="decimal" placeholder="15" value=${c.out} onInput=${set('out')} />
				<input class="input mono sm" inputmode="decimal" placeholder="—" value=${c.cr} onInput=${set('cr')} />
				<input class="input mono sm" inputmode="decimal" placeholder="—" value=${c.cw} onInput=${set('cw')} />
				<${Button} size="sm" kind="ghost" icon="trash" aria-label="Remove price" onClick=${() => setCustom(custom.filter((_, j) => j !== i))} />
			</div>` })}
		</${Section}>

		<div class="row end"><${AsyncButton} kind="primary" onClick=${save}>Save pricing</${AsyncButton}></div>

		<${Section} title="Look up a price">
			<input class="input" placeholder="Search OpenRouter models, e.g. opus, deepseek, gpt" value=${q} onInput=${(e) => setQ(e.currentTarget.value)} />
			${found.length > 0 && html`<div class="table-wrap"><table class="table"><thead><tr><th>Id</th><th class="right">In</th><th class="right">Out</th><th class="right">Cached</th><th class="right">Cache write</th><th class="right">Context</th></tr></thead>
				<tbody>${found.map((id) => { const r = models[id]; return html`<tr key=${id}><td class="mono sm">${id}${r.tiers && r.tiers.length ? html` <${Tag} title="Higher rates above a prompt size">tiered</${Tag}>` : null}</td><td class="right mono">${fmtRate(r.in)}</td><td class="right mono">${fmtRate(r.out)}</td><td class="right mono">${r.cr != null ? fmtRate(r.cr) : '—'}</td><td class="right mono">${r.cw != null ? fmtRate(r.cw) : '—'}</td><td class="right tnum">${r.ctx ? Math.round(r.ctx / 1000) + 'K' : ''}</td></tr>` })}</tbody></table></div>`}
		</${Section}>
	</div>`
}
