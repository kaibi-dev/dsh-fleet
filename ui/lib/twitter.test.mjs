// node lib/twitter.test.mjs — X (Twitter) helpers
import assert from 'node:assert/strict'
import './test-importmap.mjs'
const { validTweetId, validHandle, parseXInput, fmtCount, fmtTweetTime, tweetUrl } = await import('./twitter.js')

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

test('parseXInput parses tweet URLs, profiles, @handles, raw IDs, and leaves search queries null', () => {
	assert.deepEqual(parseXInput('https://x.com/OpenAI/status/1897319612627423626?s=20'), { kind: 'tweet', id: '1897319612627423626' })
	assert.deepEqual(parseXInput('twitter.com/jack/status/20'), { kind: 'tweet', id: '20' })
	assert.deepEqual(parseXInput('https://x.com/karpathy'), { kind: 'user', handle: 'karpathy' })
	assert.deepEqual(parseXInput('@sama'), { kind: 'user', handle: 'sama' })
	assert.deepEqual(parseXInput('1897319612627423626'), { kind: 'tweet', id: '1897319612627423626' })
	assert.equal(parseXInput('rust async runtime'), null)
	assert.equal(parseXInput('https://x.com/home'), null)
})

test('fmtCount and fmtTweetTime format compactly', () => {
	assert.equal(fmtCount(0), '')
	assert.equal(fmtCount(420), '420')
	assert.equal(fmtCount(1500), '1.5K')
	assert.equal(fmtCount(24000), '24K')
	assert.equal(fmtCount(2450000), '2.5M')
	const now = Date.parse('2026-12-03T07:00:00Z')
	assert.equal(fmtTweetTime('2026-12-03T06:59:20Z', now), '40s')
	assert.equal(fmtTweetTime('2026-12-03T06:30:00Z', now), '30m')
	assert.equal(fmtTweetTime('2026-12-03T04:00:00Z', now), '3h')
	assert.equal(fmtTweetTime('2026-12-01T07:00:00Z', now), '2d')
	assert.equal(validTweetId('20'), true)
	assert.equal(validHandle('OpenAI'), true)
	assert.equal(tweetUrl({ id: '20', author: { screenName: 'jack' } }), 'https://x.com/jack/status/20')
})

console.log(n + ' passed')
