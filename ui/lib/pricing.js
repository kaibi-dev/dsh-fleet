// Price table for cost estimates: loaded once per page (and on demand), shared via the store.
import { getState, patch, setState } from './store.js'
import { get, post } from './api.js'

let inflight = null
let loadedAt = 0

export function loadPricing(force = false) {
	if (inflight) return inflight
	if (!force && getState().pricing && Date.now() - loadedAt < 30 * 60_000) return Promise.resolve(getState().pricing)
	inflight = get('/api/v1/pricing', { quiet: true })
		.then((v) => { loadedAt = Date.now(); setState((s) => ({ ...s, pricing: v || { models: {} } })); return v })
		.catch(() => { setState((s) => (s.pricing ? s : { ...s, pricing: { models: {}, aliases: {}, custom: {}, error: 'unavailable' } })); return null })
		.finally(() => { inflight = null })
	return inflight
}

export async function refreshPricing() {
	const v = await post('/api/v1/pricing/refresh', {})
	loadedAt = Date.now()
	setState((s) => ({ ...s, pricing: v }))
	return v
}
