// Token usage and cost, the way the DeepSeek Harness composer reports it, plus a USD
// estimate from the hub's price table (GET /api/v1/pricing: OpenRouter's public list,
// with per-deployment aliases and custom prices from Settings).
// Pure: no DOM, no store (see usage.test.mjs).
//
// DSH tokenUsage buckets are disjoint and billable: uncachedInputTokens, cacheReadTokens,
// cacheWriteTokens, outputTokens. Context = contextPressure, composition = contextBreakdown.

export const billedInput = (u) => (u ? (u.uncachedInputTokens || 0) + (u.cacheReadTokens || 0) + (u.cacheWriteTokens || 0) : 0)
export const totalTokens = (u) => (u ? billedInput(u) + (u.outputTokens || 0) : 0)
export const hasUsage = (u) => totalTokens(u) > 0

/**
 * Cache-hit share of prompt-side input, as DSH shows it: integer when that stays below
 * 100, otherwise the fewest decimals that still read below 100; null with no input.
 */
export function cacheHitPercent(u) {
	const den = billedInput(u)
	if (!den) return null
	const hit = u.cacheReadTokens || 0
	if (hit >= den) return '100'
	const p = (hit / den) * 100
	for (let d = 0; d < 6; d++) {
		const f = 10 ** d
		const r = Math.floor(p * f + 0.5) / f
		if (r < 100) return d ? r.toFixed(d) : String(r)
	}
	return '99.99999'
}

/** Compact: 950, 12.3K, 412K, 1.2M, 27M. */
export function compactTokens(n) {
	if (!Number.isFinite(n)) return '—'
	const s = (x) => (x >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10))
	if (n < 1000) return String(Math.round(n))
	if (n < 1e6) return s(n / 1e3) + 'K'
	if (n < 1e9) return s(n / 1e6) + 'M'
	return s(n / 1e9) + 'B'
}
/** Exact with thin grouping: 27,491,397. */
export const exactTokens = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : '—')

export function fmtUsd(x, { precise = false } = {}) {
	if (x == null || !Number.isFinite(x)) return '—'
	if (x === 0) return '$0'
	const a = Math.abs(x)
	if (!precise && a < 0.01) return '<$0.01'
	if (a < 0.01) return '$' + x.toFixed(4)
	if (a < 100) return '$' + x.toFixed(2)
	if (a < 10000) return '$' + Math.round(x).toLocaleString('en-US')
	return '$' + (x / 1000).toFixed(1) + 'k'
}

/** Per-1M rate for display: $4, $0.2, $0.015. */
export function fmtRate(x) {
	if (x == null || !Number.isFinite(x)) return '—'
	if (x === 0) return '$0'
	if (x >= 1) return '$' + (Math.round(x * 100) / 100)
	return '$' + Number(x.toPrecision(2))
}

export function fmtMs(ms) {
	if (!Number.isFinite(ms) || ms <= 0) return '—'
	const s = ms / 1000
	if (s < 60) return (Math.round(s * 10) / 10) + 's'
	const w = Math.round(s)
	if (w < 3600) return Math.floor(w / 60) + 'm ' + (w % 60) + 's'
	return Math.floor(w / 3600) + 'h ' + Math.floor((w % 3600) / 60) + 'm'
}

export function tokensPerSecond(stats) {
	if (!stats || !(stats.decodeMs > 0) || !(stats.decodeTokens > 0)) return null
	const t = stats.decodeTokens / (stats.decodeMs / 1000)
	return t >= 10 ? Math.round(t) : Math.round(t * 10) / 10
}

/** Context occupancy: { used, window, percent } or null. */
export function contextOf(pressure) {
	if (!pressure || !pressure.contextWindow) return null
	const used = pressure.pressureTokens ?? pressure.projectedTokens
	if (!Number.isFinite(used)) return null
	const percent = Math.min(100, Math.max(0, Math.round((used / pressure.contextWindow) * 100)))
	return { used, window: pressure.contextWindow, percent, exact: (used / pressure.contextWindow) * 100 }
}

// ------------------------------------------------------------- prices

const norm = (s) => String(s || '').toLowerCase().replace(/^@preset\//, '').replace(/[._]/g, '-')

/**
 * Find the price entry for a DSH model selection {provider, model}.
 * Order: custom price (exact id) → alias → exact OpenRouter id → id with an
 * "anthropic/"-style vendor prefix guessed from the bare name → normalized match.
 * @returns {{ rate, id, via: 'custom'|'alias'|'exact'|'guess' } | null}
 */
export function priceFor(pricing, sel) {
	if (!pricing || !sel || !sel.model) return null
	const model = String(sel.model)
	const models = pricing.models || {}
	const custom = pricing.custom || {}
	const aliases = pricing.aliases || {}
	if (custom[model]) return { rate: custom[model], id: model, via: 'custom' }
	const al = aliases[model] || aliases[(sel.provider || '') + '/' + model]
	if (al && models[al]) return { rate: models[al], id: al, via: 'alias' }
	if (al && custom[al]) return { rate: custom[al], id: al, via: 'alias' }
	if (models[model]) return { rate: models[model], id: model, via: 'exact' }
	// "experiential" and other routers name bare models: claude-sonnet-5.5, deepseek-v4-pro
	const bare = model.split('/').pop()
	const n = norm(bare)
	let hit = null
	for (const id of Object.keys(models)) {
		if (id.includes(':')) continue
		const tail = norm(id.split('/').pop())
		if (tail === n) { hit = id; break }
	}
	if (hit) return { rate: models[hit], id: hit, via: 'guess' }
	return null
}

/** Rates in effect for a prompt of this size (long-context tiers). */
export function tierRates(rate, promptTokens = 0) {
	if (!rate) return null
	let r = rate
	for (const t of rate.tiers || []) if (promptTokens >= (t.minPrompt || Infinity)) r = { ...r, ...t }
	return r
}

/**
 * USD for a usage block at a rate. Cache writes use cw (5-minute TTL) — DSH's Anthropic
 * cache_control writes are 5-minute — falling back to the input rate. Long-context
 * tiers apply when the average prompt per step crosses the tier threshold.
 * @returns {{ total, input, cacheRead, cacheWrite, output } | null}
 */
export function costOf(usage, rate, { steps } = {}) {
	if (!usage || !rate) return null
	const prompt = billedInput(usage)
	const avgPrompt = steps > 0 ? prompt / steps : prompt
	const r = tierRates(rate, avgPrompt)
	const per = (n, x) => ((n || 0) * (x || 0)) / 1e6
	const input = per(usage.uncachedInputTokens, r.in)
	const cacheRead = per(usage.cacheReadTokens, r.cr ?? r.in)
	const cacheWrite = per(usage.cacheWriteTokens, r.cw ?? r.in)
	const output = per(usage.outputTokens, r.out)
	return { total: input + cacheRead + cacheWrite + output, input, cacheRead, cacheWrite, output, tiered: r !== rate }
}

/** What the cache saved versus paying the full input rate for cached reads. */
export function cacheSavings(usage, rate) {
	if (!usage || !rate || rate.cr == null) return null
	return ((usage.cacheReadTokens || 0) * ((rate.in || 0) - rate.cr)) / 1e6
}

/** Session cost estimate: { cost, price } | null (price unknown) . */
export function sessionCost(session, pricing) {
	if (!session) return null
	const u = session.tokens
	if (!hasUsage(u)) return null
	const m = session.model
	const sel = (m && (m.lastUsed || m.next)) || null
	const price = priceFor(pricing, sel)
	if (!price) return { cost: null, price: null, sel }
	return { cost: costOf(u, price.rate, { steps: session.stats && session.stats.steps }), price, sel }
}

// ------------------------------------------------------------- aggregation (Usage page)

const emptyAgg = () => ({ sessions: 0, priced: 0, unpriced: 0, usd: 0, saved: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, tokens: 0, turns: 0, steps: 0 })
function addTo(a, s, c) {
	const u = s.tokens
	a.sessions++
	a.input += u.uncachedInputTokens || 0
	a.cacheRead += u.cacheReadTokens || 0
	a.cacheWrite += u.cacheWriteTokens || 0
	a.output += u.outputTokens || 0
	a.tokens += totalTokens(u)
	if (s.stats) { a.turns += s.stats.turns || 0; a.steps += s.stats.steps || 0 }
	if (c && c.cost) { a.priced++; a.usd += c.cost.total; const sv = cacheSavings(u, c.price.rate); if (sv > 0) a.saved += sv } else a.unpriced++
}
/** Cache-hit percent for an aggregate bucket. */
export const aggCacheHit = (a) => cacheHitPercent({ uncachedInputTokens: a.input, cacheReadTokens: a.cacheRead, cacheWriteTokens: a.cacheWrite })

/**
 * Totals and breakdowns over sessions active since sinceMs (whole-session totals: a
 * session's usage is not split by day, so a window selects sessions by last activity).
 * @param sessions - store sessions map or array
 * @param opts - { sinceMs, machineId, includeChildren = true, now }
 * @returns { total, byModel, byMachine, byFolder, rows } — buckets sorted by cost, then tokens
 */
export function aggregateUsage(sessions, pricing, { sinceMs = 0, machineId = null, includeChildren = true } = {}) {
	const total = emptyAgg()
	const byModel = new Map(), byMachine = new Map(), byFolder = new Map()
	const rows = []
	const bucket = (m, k, extra) => { let b = m.get(k); if (!b) { b = { key: k, ...extra, ...emptyAgg() }; m.set(k, b) } return b }
	for (const s of Array.isArray(sessions) ? sessions : Object.values(sessions || {})) {
		if (!s || !hasUsage(s.tokens)) continue
		if (machineId && s.machineId !== machineId) continue
		// subagents only: a fork (parentSessionId without origin) is an ordinary session
		const child = !!(s.origin === 'subagent' || (s.subagent && typeof s.subagent === 'object'))
		if (child && !includeChildren) continue
		const at = typeof s.updatedAt === 'number' ? s.updatedAt : Date.parse(s.updatedAt) || 0
		if (sinceMs && at < sinceMs) continue
		const c = sessionCost(s, pricing)
		addTo(total, s, c)
		const sel = (c && c.sel) || null
		const modelKey = sel ? (sel.provider || '') + '/' + sel.model : '(unknown)'
		addTo(bucket(byModel, modelKey, { model: sel ? sel.model : '(unknown)', provider: sel ? sel.provider : '', pricedAs: c && c.price ? c.price.id : null, via: c && c.price ? c.price.via : null }), s, c)
		addTo(bucket(byMachine, s.machineId, { machineId: s.machineId }), s, c)
		addTo(bucket(byFolder, s.machineId + '|' + (s.cwd || ''), { machineId: s.machineId, cwd: s.cwd || '' }), s, c)
		rows.push({ s, child, at, usd: c && c.cost ? c.cost.total : null, tokens: totalTokens(s.tokens), cost: c && c.cost, price: c && c.price })
	}
	const sort = (arr) => arr.sort((a, b) => (b.usd - a.usd) || (b.tokens - a.tokens))
	return { total, byModel: sort([...byModel.values()]), byMachine: sort([...byMachine.values()]), byFolder: sort([...byFolder.values()]), rows }
}

