// node lib/youtube.test.mjs — YouTube playback, Work Mode, and Shorts auto-scroll helpers
import assert from 'node:assert/strict'
import './test-importmap.mjs'
globalThis.localStorage = { _m: {}, getItem(k) { return this._m[k] ?? null }, setItem(k, v) { this._m[k] = String(v) }, removeItem(k) { delete this._m[k] } }
const {
	validVideoId, parseYouTubeInput, embedUrl, runningAgentsSummary,
	isPlaybackBlocked, resolveWorkModeTransition, nextShortAfterEnd,
	needsShortsPrefetch, readYtPrefs, writeYtPref, readYtDock, writeYtDock, readSkipKey, writeSkipKey, rememberPlaybackTime, getPlaybackTime,
} = await import('./youtube.js')

let n = 0
const test = (name, fn) => { fn(); n++; console.log('ok', name) }

test('validVideoId accepts 11-char IDs only', () => {
	assert.equal(validVideoId('5C_HPTJg5ek'), true)
	assert.equal(validVideoId('dQw4w9WgXcQ'), true)
	assert.equal(validVideoId('short'), false)
	assert.equal(validVideoId('bad/char123'), false)
	assert.equal(validVideoId(''), false)
})

test('parseYouTubeInput parses watch, shorts, youtu.be, live, embed, raw ID, and rejects search queries', () => {
	assert.deepEqual(parseYouTubeInput('https://www.youtube.com/watch?v=5C_HPTJg5ek&t=12'), { videoId: '5C_HPTJg5ek', isShort: false, listId: null })
	assert.deepEqual(parseYouTubeInput('https://youtube.com/shorts/Fze6w1LbDmc?feature=share'), { videoId: 'Fze6w1LbDmc', isShort: true, listId: null })
	assert.deepEqual(parseYouTubeInput('https://youtu.be/dQw4w9WgXcQ?list=PL123'), { videoId: 'dQw4w9WgXcQ', isShort: false, listId: 'PL123' })
	assert.deepEqual(parseYouTubeInput('m.youtube.com/live/5C_HPTJg5ek'), { videoId: '5C_HPTJg5ek', isShort: false, listId: null })
	assert.deepEqual(parseYouTubeInput('5C_HPTJg5ek'), { videoId: '5C_HPTJg5ek', isShort: false, listId: null })
	assert.equal(parseYouTubeInput('rust tutorial'), null)
	assert.equal(parseYouTubeInput('https://example.com/watch?v=5C_HPTJg5ek'), null)
})

test('embedUrl uses www.youtube.com with JS API enabled', () => {
	const u = embedUrl('5C_HPTJg5ek', { autoplay: true, mute: true, origin: 'https://fleet.tailnet.ts.net:8460' })
	assert.ok(u.startsWith('https://www.youtube.com/embed/5C_HPTJg5ek?'))
	assert.ok(u.includes('enablejsapi=1'))
	assert.ok(u.includes('autoplay=1'))
	assert.ok(u.includes('mute=1'))
	assert.ok(u.includes('origin=https%3A%2F%2Ffleet.tailnet.ts.net%3A8460'))
	assert.equal(embedUrl('bad'), '')
})

test('runningAgentsSummary aggregates DSH, harness, Cursor CLI, Cursor Cloud, and Grok Bot', () => {
	assert.equal(runningAgentsSummary({}).count, 0)
	assert.equal(runningAgentsSummary({}).hasRunning, false)
	const st = {
		sessions: { 'm1|s1': { running: true }, 'm1|s2': { running: false } },
		harness: {
			runs: { r1: { machineId: 'm1', instanceId: 'i1', threadId: 't1', status: 'running' }, r2: { machineId: 'm1', instanceId: 'i1', threadId: 't2', status: 'done' } },
			threads: { m1: { items: [{ instanceId: 'i1', threadId: 't1', running: true }, { instanceId: 'i2', threadId: 't9', running: true }] } },
		},
		cursor: {
			runs: { c1: { status: 'running' }, c2: { status: 'completed' } },
			cloud: { agents: [{ status: 'ACTIVE' }, { status: 'FINISHED' }] },
		},
		grokChat: {
			doc: {
				agents: [{ agentId: 'b1' }, { agentId: 'b2' }],
				statuses: {
					b1: { live: { isRunning: true } },
					b2: { live: { isRunning: false, isComposingMessage: false } },
				},
			},
		},
	}
	const s = runningAgentsSummary(st)
	assert.equal(s.dsh, 1)
	assert.equal(s.harness, 2) // r1/t1 deduplicated + t9
	assert.equal(s.cursor, 1)
	assert.equal(s.cloud, 1)
	assert.equal(s.grok, 1)
	assert.equal(s.count, 6)
	assert.equal(s.hasRunning, true)
})

test('Work Mode blocks playback whenever workMode is ON and runningCount is 0', () => {
	assert.equal(isPlaybackBlocked(false, 0), false)
	assert.equal(isPlaybackBlocked(true, 0), true)
	assert.equal(isPlaybackBlocked(true, 1), false)

	// Transition into locked while playing -> pause & remember pausedByWorkMode
	assert.deepEqual(
		resolveWorkModeTransition({ wasLocked: false, locked: true, isPlaying: true, pausedByWorkMode: false, autoResume: true }),
		{ action: 'pause', pausedByWorkMode: true }
	)
	// Transition into locked while already paused -> stay paused, don't claim pausedByWorkMode
	assert.deepEqual(
		resolveWorkModeTransition({ wasLocked: false, locked: true, isPlaying: false, pausedByWorkMode: false, autoResume: true }),
		{ action: 'none', pausedByWorkMode: false }
	)
	// Transition out of locked when pausedByWorkMode && autoResume -> resume
	assert.deepEqual(
		resolveWorkModeTransition({ wasLocked: true, locked: false, isPlaying: false, pausedByWorkMode: true, autoResume: true }),
		{ action: 'resume', pausedByWorkMode: false }
	)
	// Transition out of locked when autoResume is OFF -> do not auto-resume
	assert.deepEqual(
		resolveWorkModeTransition({ wasLocked: true, locked: false, isPlaying: false, pausedByWorkMode: true, autoResume: false }),
		{ action: 'none', pausedByWorkMode: false }
	)
})

test('Shorts auto-scroll advances, prefetches, loops when off, and refuses when Work Mode locked', () => {
	assert.deepEqual(nextShortAfterEnd({ index: 0, total: 5, autoScroll: true, locked: false }), { action: 'advance', nextIndex: 1 })
	assert.deepEqual(nextShortAfterEnd({ index: 4, total: 5, autoScroll: true, locked: false }), { action: 'loadMore', nextIndex: 4 })
	assert.deepEqual(nextShortAfterEnd({ index: 0, total: 5, autoScroll: false, locked: false }), { action: 'loop', nextIndex: 0 })
	assert.deepEqual(nextShortAfterEnd({ index: 0, total: 5, autoScroll: true, locked: true }), { action: 'pause', nextIndex: 0 })
	assert.equal(needsShortsPrefetch(6, 10, true), true)
	assert.equal(needsShortsPrefetch(2, 10, true), false)
	assert.equal(needsShortsPrefetch(9, 10, false), false)
})

test('preferences default cleanly and persist in localStorage', () => {
	const d = readYtPrefs()
	assert.equal(d.workMode, false)
	assert.equal(d.autoResume, true)
	assert.equal(d.autoScroll, true)
	writeYtPref('workMode', true)
	writeYtPref('autoScroll', false)
	const after = readYtPrefs()
	assert.equal(after.workMode, true)
	assert.equal(after.autoScroll, false)
})

test('persistent dock prefs default, clamp width, and survive persistence', () => {
	const d = readYtDock()
	assert.equal(d.open, false)
	assert.equal(d.layout, 'dock')
	assert.equal(d.tab, 'shorts')
	writeYtDock({ open: true, layout: 'float', width: 9999, tab: 'videos', videoId: '5C_HPTJg5ek', shortSeed: 'bad' })
	const after = readYtDock()
	assert.equal(after.open, true)
	assert.equal(after.layout, 'float')
	assert.equal(after.width, 680)
	assert.equal(after.tab, 'videos')
	assert.equal(after.videoId, '5C_HPTJg5ek')
	assert.equal(after.shortSeed, null)
})

test('custom skip keybind defaults to ] and persists', () => {
	assert.equal(readSkipKey(), ']')
	writeSkipKey('s')
	assert.equal(readSkipKey(), 's')
	writeSkipKey('')
	assert.equal(readSkipKey(), ']')
})

test('embedUrl encodes start seconds and playback time cache survives transitions', () => {
	const u = embedUrl('5C_HPTJg5ek', { autoplay: true, start: 84.9 })
	assert.ok(u.includes('start=84'))
	rememberPlaybackTime('5C_HPTJg5ek', 127.4)
	assert.equal(getPlaybackTime('5C_HPTJg5ek', 0), 127.4)
	assert.equal(getPlaybackTime('dQw4w9WgXcQ', 42), 42)
})

console.log(n + ' passed')
