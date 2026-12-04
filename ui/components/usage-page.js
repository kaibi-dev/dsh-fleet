// Usage page (#/usage): token and estimated cost statistics across the fleet. Totals are
// per session (DSH's tokenUsage projection), so a time window selects sessions by their
// last activity rather than splitting a session's usage by day.
import { html, useState, useMemo } from '../lib/html.js'
import { useStore } from '../lib/store.js'
import { href } from '../lib/router.js'
import * as U from '../lib/usage.js'
import { usePricing } from './usage.js'
import { Icon, ProviderIcon, Tag, Section, Empty, Loading, MachineDot, Toggle } from './ui.js'
import * as H from '../lib/harness.js'
import { cx, sessionTitle, shortPath, timeAgo, basename } from '../lib/util.js'

const WINDOWS = [['24h', 'Last 24 h', 864e5], ['7d', '7 days', 6048e5], ['30d', '30 days', 2592e6], ['all', 'All time', 0]]
const read = (k, d) => { try { return localStorage.getItem(k) || d } catch { return d } }
const keep = (k, v) => { try { localStorage.setItem(k, v) } catch {} }

function Bar({ parts }) {
	const total = parts.reduce((n, p) => n + p[1], 0) || 1
	return html`<span class="ub-bar">${parts.map(([cls, n]) => n > 0 ? html`<span key=${cls} class=${'ub-seg ' + cls} style=${{ width: (n / total) * 100 + '%' }}></span>` : null)}</span>`
}

function Share({ value, max }) {
	return html`<span class="ub-share"><span style=${{ width: max > 0 ? Math.max(1.5, (value / max) * 100) + '%' : 0 }}></span></span>`
}

export function UsagePage() {
	const sessions = useStore((s) => s.sessions)
	const machines = useStore((s) => s.machines)
	const loaded = useStore((s) => s.loaded)
	const pricing = usePricing()
	const [win, setWin] = useState(() => read('fleet.usage.win', '7d'))
	const [machine, setMachine] = useState(() => read('fleet.usage.machine', ''))
	const [children, setChildren] = useState(() => read('fleet.usage.children', '1') === '1')
	const [sortBy, setSortBy] = useState('usd')
	const [view, setView] = useState('cost')
	const harness = useStore((s) => s.harness)
	const ms = (WINDOWS.find((w) => w[0] === win) || WINDOWS[1])[2]
	const agg = useMemo(() => U.aggregateUsage(sessions, pricing, { sinceMs: ms ? Date.now() - ms : 0, machineId: machine || null, includeChildren: children }), [sessions, pricing, ms, machine, children])
	if (!loaded) return html`<div class="page"><${Loading} label="Connecting to hub…" /></div>`
	const t = agg.total
	const hit = U.aggCacheHit(t)
	const mlist = Object.values(machines)
	const topSessions = agg.rows.slice().sort((a, b) => sortBy === 'tokens' ? b.tokens - a.tokens : ((b.usd ?? -1) - (a.usd ?? -1)) || (b.tokens - a.tokens)).slice(0, 25)
	const maxModel = agg.byModel.length ? Math.max(...agg.byModel.map((x) => x.usd || 0)) : 0
	const maxFolder = agg.byFolder.length ? Math.max(...agg.byFolder.map((x) => x.usd || 0)) : 0
	const label = (WINDOWS.find((w) => w[0] === win) || WINDOWS[1])[1]
	return html`<div class="page usage-page">
		<div class="page-h">
			<h1>Usage</h1>
			<div class="seg sm"><button class=${cx('seg-btn', view === 'cost' && 'on')} onClick=${() => setView('cost')}>Cost & tokens</button><button class=${cx('seg-btn', view === 'limits' && 'on')} onClick=${() => setView('limits')}>Limits & plans</button></div>
			<span class="grow"></span>
			${view === 'cost' && html`<div class="seg">${WINDOWS.map(([id, l]) => html`<button key=${id} class=${cx('seg-btn', win === id && 'on')} onClick=${() => { setWin(id); keep('fleet.usage.win', id) }}>${l}</button>`)}</div>`}
		</div>
		${view === 'limits' && html`<${LimitsView} machines=${machines} harness=${harness} />`}
		${view === 'cost' && html`
		<div class="row wrap usage-filters">
			<div class="seg sm">
				<button class=${cx('seg-btn', !machine && 'on')} onClick=${() => { setMachine(''); keep('fleet.usage.machine', '') }}>All machines</button>
				${mlist.map((m) => html`<button key=${m.id} class=${cx('seg-btn', machine === m.id && 'on')} onClick=${() => { setMachine(m.id); keep('fleet.usage.machine', m.id) }}><${MachineDot} machine=${m} />${m.label}</button>`)}
			</div>
			<${Toggle} checked=${children} onChange=${(v) => { setChildren(v); keep('fleet.usage.children', v ? '1' : '0') }} label="Include subagents" title="Subagent sessions have their own token usage, separate from their parent's" />
		</div>

		${!t.sessions ? html`<${Empty} icon="coins" title="No usage in this window">Sessions with token usage appear here.</${Empty}>` : html`
		<div class="stats">
			<div class="stat ok"><span class="stat-v">${pricing ? U.fmtUsd(t.usd) : '…'}</span><span class="stat-l"><${Icon} name="coins" size=${13} />Estimated cost</span></div>
			<div class="stat"><span class="stat-v">${U.compactTokens(t.tokens)}</span><span class="stat-l"><${Icon} name="database" size=${13} />Tokens</span></div>
			<div class="stat"><span class="stat-v">${hit != null ? hit + '%' : '—'}</span><span class="stat-l"><${Icon} name="zap" size=${13} />Cache hit${t.saved > 0.5 ? ' · saved ' + U.fmtUsd(t.saved) : ''}</span></div>
			<div class="stat"><span class="stat-v">${t.sessions}</span><span class="stat-l"><${Icon} name="message" size=${13} />Sessions · ${t.turns.toLocaleString()} turns</span></div>
		</div>
		${t.unpriced > 0 && html`<div class="notice info"><${Icon} name="alert" size=${13} />${t.unpriced} session${t.unpriced === 1 ? '' : 's'} use a model without a known price and count as tokens only. <a href=${href.settings('pricing')}>Add an alias or price</a></div>`}

		<${Section} title="Token mix">
			<div class="card pad ub-mix">
				<${Bar} parts=${[['in', t.input], ['cr', t.cacheRead], ['cw', t.cacheWrite], ['out', t.output]]} />
				<div class="ub-legend">
					<span><i class="ub-sw in"></i>Uncached input <b>${U.compactTokens(t.input)}</b></span>
					<span><i class="ub-sw cr"></i>Cached input <b>${U.compactTokens(t.cacheRead)}</b></span>
					<span><i class="ub-sw cw"></i>Cache write <b>${U.compactTokens(t.cacheWrite)}</b></span>
					<span><i class="ub-sw out"></i>Output <b>${U.compactTokens(t.output)}</b></span>
				</div>
			</div>
		</${Section}>

		<div class="two-col usage-cols">
			<${Section} title="By model" count=${agg.byModel.length}>
				<div class="table-wrap"><table class="table ub-t">
					<thead><tr><th>Model</th><th class="right hide-sm">Sessions</th><th class="right">Tokens</th><th class="right hide-sm">Cached</th><th class="right">Cost</th></tr></thead>
					<tbody>${agg.byModel.map((b) => html`<tr key=${b.key}>
						<td><div class="ub-name mono" title=${b.provider + ' / ' + b.model}>${b.model}</div>
							<div class="ub-subline">${b.pricedAs ? html`<span class="muted xs mono">${b.provider}${b.pricedAs !== b.model ? ' → ' + b.pricedAs : ''}</span>` : html`<${Tag} tone="err">no price</${Tag}>`}${b.via === 'guess' ? html` <${Tag} tone="warn">name match</${Tag}>` : null}</div>
							<${Share} value=${b.usd} max=${maxModel} /></td>
						<td class="right tnum hide-sm">${b.sessions}</td>
						<td class="right mono">${U.compactTokens(b.tokens)}</td>
						<td class="right mono hide-sm">${U.aggCacheHit(b) ?? '—'}${U.aggCacheHit(b) != null ? '%' : ''}</td>
						<td class="right mono strong">${b.priced ? U.fmtUsd(b.usd) : '—'}</td>
					</tr>`)}</tbody>
				</table></div>
			</${Section}>
			<${Section} title="By machine" count=${agg.byMachine.length}>
				<div class="table-wrap"><table class="table ub-t">
					<thead><tr><th>Machine</th><th class="right">Sessions</th><th class="right">Tokens</th><th class="right">Cost</th></tr></thead>
					<tbody>${agg.byMachine.map((b) => { const m = machines[b.machineId]; return html`<tr key=${b.key}>
						<td><a class="row-inline plain" href=${href.machine(b.machineId)}><${MachineDot} machine=${m || { id: b.machineId }} />${(m && m.label) || b.machineId}</a></td>
						<td class="right tnum">${b.sessions}</td><td class="right mono">${U.compactTokens(b.tokens)}</td><td class="right mono strong">${b.priced ? U.fmtUsd(b.usd) : '—'}</td>
					</tr>` })}</tbody>
				</table></div>
			</${Section}>
		</div>

		<${Section} title="By folder" count=${agg.byFolder.length}>
			<div class="table-wrap"><table class="table ub-t">
				<thead><tr><th>Folder</th><th class="hide-sm">Machine</th><th class="right hide-sm">Sessions</th><th class="right">Tokens</th><th class="right">Cost</th></tr></thead>
				<tbody>${agg.byFolder.slice(0, 30).map((b) => { const m = machines[b.machineId]; return html`<tr key=${b.key}>
					<td><div class="ub-name" title=${b.cwd}><b>${basename(b.cwd) || '—'}</b> <span class="muted xs mono">${shortPath(b.cwd, m && m.info && m.info.home)}</span></div><${Share} value=${b.usd} max=${maxFolder} /></td>
					<td class="nowrap hide-sm"><span class="row-inline"><${MachineDot} machine=${m || { id: b.machineId }} />${(m && m.label) || b.machineId}</span></td>
					<td class="right tnum hide-sm">${b.sessions}</td><td class="right mono">${U.compactTokens(b.tokens)}</td><td class="right mono strong">${b.priced ? U.fmtUsd(b.usd) : '—'}</td>
				</tr>` })}</tbody>
			</table></div>
		</${Section}>

		<${Section} title="Top sessions" actions=${html`<div class="seg sm"><button class=${cx('seg-btn', sortBy === 'usd' && 'on')} onClick=${() => setSortBy('usd')}>By cost</button><button class=${cx('seg-btn', sortBy === 'tokens' && 'on')} onClick=${() => setSortBy('tokens')}>By tokens</button></div>`}>
			<div class="table-wrap"><table class="table ub-t">
				<thead><tr><th>Session</th><th class="hide-sm">Model</th><th class="right">Tokens</th><th class="right hide-sm">Cached</th><th class="right hide-sm">Active</th><th class="right">Cost</th></tr></thead>
				<tbody>${topSessions.map((r) => { const s = r.s; const m = machines[s.machineId]; const sel = s.model && (s.model.lastUsed || s.model.next); return html`<tr key=${s.machineId + s.sessionId}>
					<td><a class="ub-name plain" href=${r.child && s.parentSessionId ? href.subagent(s.machineId, s.parentSessionId, s.sessionId) : href.session(s.machineId, s.sessionId)}>${sessionTitle(s)}</a>
						<div class="ub-subline"><span class="row-inline muted xs"><${MachineDot} machine=${m || { id: s.machineId }} />${(m && m.label) || s.machineId} · ${basename(s.cwd || '')}</span>${r.child ? html` <${Tag}>subagent</${Tag}>` : null}</div></td>
					<td class="hide-sm mono xs">${sel ? sel.model : '—'}</td>
					<td class="right mono">${U.compactTokens(r.tokens)}</td>
					<td class="right mono hide-sm">${U.cacheHitPercent(s.tokens) ?? '—'}${U.cacheHitPercent(s.tokens) != null ? '%' : ''}</td>
					<td class="right muted hide-sm nowrap">${timeAgo(s.updatedAt)}</td>
					<td class="right mono strong">${r.usd != null ? U.fmtUsd(r.usd) : '—'}</td>
				</tr>` })}</tbody>
			</table></div>
		</${Section}>
		<p class="muted xs">${label}: sessions active in the window, counted with their whole-session totals. Costs are list-price estimates from <a href=${href.settings('pricing')}>Settings → Pricing</a>${pricing && pricing.fetchedAt ? ' (prices updated ' + timeAgo(pricing.fetchedAt) + ')' : ''}.</p>
		`}`}
	</div>`
}

function LimitsView({ machines, harness }) {
	const rows = []
	for (const [mid, doc] of Object.entries((harness && harness.instances) || {})) {
		const m = machines[mid]
		for (const inst of (doc && doc.items) || []) rows.push({ mid, m, inst })
	}
	const limitedMeta = ((harness && harness.meta) || []).filter((x) => x.status === 'limited')
	return html`<div class="limits-view">
		<${Section} title="Connected plans & quota status" count=${rows.length} actions=${html`<a class="btn btn-ghost btn-sm" href=${href.settings('providers')}><${Icon} name="sliders" size=${13} />Manage plans</a>`}>
			${!rows.length ? html`<${Empty} icon="sparkle" title="No external provider plans configured">Add Antigravity, Codex, or Claude Code plans in Settings → Providers to track quotas across machines.</${Empty}>`
			: html`<div class="card flush">${rows.map(({ mid, m, inst }) => html`<div key=${mid + '|' + inst.id} class="prov-row">
				<${ProviderIcon} driver=${inst.driver} size=${18} />
				<div class="prov-main">
					<div class="row wrap">
						<strong>${inst.label}</strong>
						<span class="chip sm"><${MachineDot} machine=${m || { id: mid }} />${(m && m.label) || mid}</span>
						${inst.loggedIn ? html`<${Tag} tone="ok">${inst.accountHint || 'ready'}</${Tag}>` : html`<${Tag} tone="warn">signed out</${Tag}>`}
						${inst.quota && inst.quota.limited ? html`<${Tag} tone="err">Limited${inst.quota.resetAt ? ' · resets ' + timeAgo(inst.quota.resetAt) : ''}</${Tag}>` : html`<${Tag} tone="ok">Available</${Tag}>`}
					</div>
					<div class="muted sm">${H.driverLabel(inst.driver)}${inst.version ? ' ' + inst.version : ''}${inst.models && inst.models.length ? ' · ' + inst.models.length + ' models' : ''}${inst.quota && inst.quota.reason ? ' · ' + inst.quota.reason : ''}</div>
				</div>
			</div>`)}</div>`}
		</${Section}>
		${limitedMeta.length > 0 && html`<${Section} title="Limited threads" count=${limitedMeta.length}>
			<div class="card flush">${limitedMeta.map((x) => html`<a key=${x.machineId + x.instanceId + x.threadId} class="prov-row" href=${href.harnessThread(x.machineId, x.instanceId, x.threadId)}>
				<${ProviderIcon} driver=${x.driver} size=${16} />
				<div class="prov-main"><strong>${x.title || x.threadId}</strong><div class="muted sm">${x.limitedReason || 'Quota reached'}${x.limitedUntil ? ' · resets ' + timeAgo(x.limitedUntil) : ''}${x.autoResume ? ' · auto-resume ON' : ''}</div></div>
			</a>`)}</div>
		</${Section}>`}
	</div>`
}
