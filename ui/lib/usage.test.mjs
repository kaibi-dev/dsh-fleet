// Run: node ui/lib/usage.test.mjs
import assert from 'node:assert/strict'
import { aggregateUsage, aggCacheHit, cacheHitPercent, compactTokens, exactTokens, fmtUsd, fmtRate, priceFor, costOf, sessionCost, contextOf, tokensPerSecond, totalTokens, tierRates, cacheSavings } from './usage.js'

let passed = 0
const test = (n, f) => { try { f(); passed++; console.log('ok  -', n) } catch (e) { console.error('FAIL -', n); throw e } }

const U = { uncachedInputTokens: 9123, outputTokens: 488618, cacheReadTokens: 27491397, cacheWriteTokens: 1053157 }
const PRICING = {
	models: {
		'anthropic/claude-opus-5.5': { in: 4, out: 20, cr: 0.2, cw: 5, cw1h: 8, ctx: 1000000 },
		'anthropic/claude-haiku-5.5': { in: 0.1, out: 0.5, cr: 0.01, cw: 0.125, tiers: [{ minPrompt: 100000, in: 0.5, out: 2.5, cr: 0.05, cw: 0.625 }] },
		'anthropic/claude-sonnet-5.5': { in: 2, out: 10, cr: 0.2 },
		'anthropic/claude-sonnet-5.5:batch': { in: 1, out: 5 },
		'deepseek/deepseek-v4-pro': { in: 0.5, out: 2, cr: 0.05 },
		'free/model': { in: 0, out: 0 },
	},
	aliases: { '@preset/opus-5-5-bedrock': 'anthropic/claude-opus-5.5' },
	custom: { 'my-local': { in: 0, out: 0 } },
}

test('totals and cache hit match DSH', () => {
	assert.equal(totalTokens(U), 9123 + 488618 + 27491397 + 1053157)
	assert.equal(cacheHitPercent(U), '96') // 27491397 / 28553677 = 96.28%
	assert.equal(cacheHitPercent({ uncachedInputTokens: 1, cacheReadTokens: 999999, cacheWriteTokens: 0, outputTokens: 1 }), '99.9999')
	assert.equal(cacheHitPercent({ uncachedInputTokens: 0, cacheReadTokens: 5, cacheWriteTokens: 0 }), '100')
	assert.equal(cacheHitPercent({ uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null)
})

test('compact and exact tokens', () => {
	assert.equal(compactTokens(950), '950'); assert.equal(compactTokens(12345), '12.3K'); assert.equal(compactTokens(412345), '412K')
	assert.equal(compactTokens(1234567), '1.2M'); assert.equal(compactTokens(29042295), '29M'); assert.equal(exactTokens(27491397), '27,491,397')
})

test('usd and rate formatting', () => {
	assert.equal(fmtUsd(0), '$0'); assert.equal(fmtUsd(0.004), '<$0.01'); assert.equal(fmtUsd(0.004, { precise: true }), '$0.0040')
	assert.equal(fmtUsd(12.345), '$12.35'); assert.equal(fmtUsd(1234.5), '$1,235'); assert.equal(fmtUsd(null), '—')
	assert.equal(fmtRate(4), '$4'); assert.equal(fmtRate(0.2), '$0.2'); assert.equal(fmtRate(0.015), '$0.015')
})

test('priceFor: custom, alias, exact, guess, unknown', () => {
	assert.equal(priceFor(PRICING, { provider: 'openrouter', model: '@preset/opus-5-5-bedrock' }).via, 'alias')
	assert.equal(priceFor(PRICING, { provider: 'openrouter', model: 'anthropic/claude-opus-5.5' }).via, 'exact')
	const g = priceFor(PRICING, { provider: 'experiential', model: 'claude-sonnet-5.5' })
	assert.equal(g.via, 'guess'); assert.equal(g.id, 'anthropic/claude-sonnet-5.5')
	assert.equal(priceFor(PRICING, { provider: 'x', model: 'my-local' }).via, 'custom')
	assert.equal(priceFor(PRICING, { provider: 'x', model: 'nope-1' }), null)
	assert.equal(priceFor(null, { model: 'a' }), null)
})

test('costOf uses cache rates and tiers', () => {
	const c = costOf(U, PRICING.models['anthropic/claude-opus-5.5'])
	const want = (9123 * 4 + 27491397 * 0.2 + 1053157 * 5 + 488618 * 20) / 1e6
	assert.ok(Math.abs(c.total - want) < 1e-9, c.total + ' vs ' + want)
	assert.ok(Math.abs(c.cacheRead - 5.4982794) < 1e-6)
	const h = PRICING.models['anthropic/claude-haiku-5.5']
	assert.equal(tierRates(h, 50000).in, 0.1); assert.equal(tierRates(h, 150000).in, 0.5)
	const small = costOf({ uncachedInputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, h, { steps: 20 })
	assert.ok(Math.abs(small.total - 0.1) < 1e-12) // 50k avg prompt: base tier
	const big = costOf({ uncachedInputTokens: 1e6, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, h, { steps: 2 })
	assert.ok(Math.abs(big.total - 0.5) < 1e-12 && big.tiered)
	const noCache = costOf({ uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 1e6, cacheWriteTokens: 1e6 }, PRICING.models['deepseek/deepseek-v4-pro'])
	assert.ok(Math.abs(noCache.total - (0.05 + 0.5)) < 1e-12) // no cw: input rate
	assert.equal(costOf(U, PRICING.models['free/model']).total, 0)
	assert.ok(Math.abs(cacheSavings(U, PRICING.models['anthropic/claude-opus-5.5']) - 27491397 * 3.8 / 1e6) < 1e-9)
})

test('sessionCost prefers the last used model', () => {
	const s = { tokens: U, stats: { steps: 125 }, model: { lastUsed: { provider: 'openrouter', model: '@preset/opus-5-5-bedrock' }, next: { provider: 'openrouter', model: 'x/unknown' } } }
	const r = sessionCost(s, PRICING)
	assert.equal(r.price.id, 'anthropic/claude-opus-5.5'); assert.ok(r.cost.total > 20)
	assert.equal(sessionCost({ ...s, model: { next: { model: 'zzz' } } }, PRICING).cost, null)
	assert.equal(sessionCost({ tokens: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } }, PRICING), null)
})

test('context and speed', () => {
	assert.deepEqual(contextOf({ pressureTokens: 416146, contextWindow: 1000000 }).percent, 42)
	assert.equal(contextOf({ pressureTokens: 5 }), null)
	assert.equal(tokensPerSecond({ decodeMs: 4355111, decodeTokens: 477219 }), 110)
	assert.equal(tokensPerSecond({ decodeMs: 0 }), null)
})

test('aggregateUsage buckets, window and children', () => {
	const now = Date.now()
	const sel = { lastUsed: { provider: 'openrouter', model: '@preset/opus-5-5-bedrock' } }
	const tok = (n) => ({ uncachedInputTokens: n, outputTokens: n, cacheReadTokens: 2 * n, cacheWriteTokens: 0 })
	const ss = {
		a: { machineId: 'm1', sessionId: 'a', cwd: '/r', updatedAt: now, model: sel, tokens: tok(1e6), stats: { turns: 2, steps: 10 } },
		b: { machineId: 'm1', sessionId: 'b', cwd: '/r', updatedAt: now - 3 * 864e5, model: sel, tokens: tok(1e6) },
		c: { machineId: 'm2', sessionId: 'c', cwd: '/x', updatedAt: now, model: { lastUsed: { provider: 'x', model: 'zzz' } }, tokens: tok(10) },
		d: { machineId: 'm1', sessionId: 'd', cwd: '/r', updatedAt: now, parentSessionId: 'a', origin: 'subagent', model: sel, tokens: tok(1e6) },
		// a fork names its source but is not a child: it counts with includeChildren off
		f: { machineId: 'm1', sessionId: 'f', cwd: '/r', updatedAt: now, parentSessionId: 'a', tokens: tok(10) },
		e: { machineId: 'm1', sessionId: 'e', updatedAt: now, tokens: tok(0) },
	}
	const all = aggregateUsage(ss, PRICING)
	assert.equal(all.total.sessions, 5); assert.equal(all.total.priced, 3); assert.equal(all.total.unpriced, 2)
	const one = (1e6 * 4 + 2e6 * 0.2 + 1e6 * 20) / 1e6
	assert.ok(Math.abs(all.total.usd - 3 * one) < 1e-9)
	assert.equal(all.byMachine[0].machineId, 'm1'); assert.equal(all.byModel[0].pricedAs, 'anthropic/claude-opus-5.5'); assert.equal(all.byModel[0].via, 'alias')
	assert.equal(all.byFolder.find((f) => f.cwd === '/r').sessions, 4)
	assert.equal(aggregateUsage(ss, PRICING, { sinceMs: now - 864e5 }).total.sessions, 4)
	assert.equal(aggregateUsage(ss, PRICING, { includeChildren: false }).total.sessions, 4) // drops subagent d, keeps fork f
	assert.equal(aggregateUsage(ss, PRICING, { machineId: 'm2' }).total.sessions, 1)
	assert.equal(aggCacheHit(all.total), '67')
	assert.equal(all.total.turns, 2)
})

console.log(passed + ' passed')
