#!/usr/bin/env node
// End-to-end terminal test against a running hub and a connected agent.
// Creates a terminal on a machine (REST term/create), attaches over the live UI socket
// (term-attach), types a command (term-input), resizes (term-resize), checks the
// output, reattaches to verify the replay buffer, then closes it (term/close).
//
//   TOKEN=$(cat ~/.dsh-fleet/admin.token) node test/e2e-term.mjs [machineId]
//
// The default machine is the first online, writable one with terminals. Never prints the token.
const HTTP = process.env.HUB_HTTP || 'http://127.0.0.1:8460'
const WS = process.env.HUB_WS || HTTP.replace(/^http/, 'ws')
const TOKEN = process.env.TOKEN
if (!TOKEN) { console.error('TOKEN required'); process.exit(2) }
const auth = { authorization: 'Bearer ' + TOKEN }

const api = async (path, body) => {
	const res = await fetch(HTTP + path, body === undefined ? { headers: auth } : { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) })
	const text = await res.text()
	let v
	try { v = JSON.parse(text) } catch { v = text }
	if (!res.ok) throw new Error(path + ' -> ' + res.status + ' ' + text.slice(0, 300))
	return v
}
const rpc = async (m, method, args) => {
	const r = await api('/api/v1/machines/' + encodeURIComponent(m) + '/rpc/' + method, args)
	if (!r || r.ok !== true) throw new Error(method + ' failed: ' + JSON.stringify(r && r.error))
	return r.value
}
const fail = (msg) => { console.error('FAIL -', msg); process.exitCode = 1 }
const ok = (msg) => console.log('ok  -', msg)

const machines = await api('/api/v1/machines')
const m = process.argv[2] ? machines.find((x) => x.id === process.argv[2]) : machines.find((x) => x.online && !x.readOnly && (x.capabilities?.streams || []).includes('term/attach'))
if (!m) { console.error('no online machine with terminals'); process.exit(2) }
const mid = m.id
const win = m.info && m.info.platform === 'win32'

const avail = await rpc(mid, 'term/list', {})
if (!avail.available) { fail('term/list: unavailable: ' + avail.reason); process.exit(1) }
ok('term/list available, backend ' + avail.backend)

const term = await rpc(mid, 'term/create', { cols: 90, rows: 20 })
ok('term/create ' + term.id + ' pid ' + term.pid + ' shell ' + term.shell)

// Node's WebSocket (undici) accepts request headers as a constructor option.
const ws = new WebSocket(WS + '/api/v1/live', { headers: auth })
let text = ''
let ended = null
const subs = {}
const waitFor = (pred, ms, what) => new Promise((resolve, reject) => {
	const t0 = Date.now()
	const tick = () => { if (pred()) return resolve(); if (Date.now() - t0 > ms) return reject(new Error('timeout waiting for ' + what)); setTimeout(tick, 50) }
	tick()
})
ws.onmessage = (e) => {
	let msg
	try { msg = JSON.parse(e.data) } catch { return }
	if (msg.t === 'frame' && subs[msg.sub]) {
		subs[msg.sub].push(msg.data)
		if (msg.sub === 'term-a' && msg.data && typeof msg.data.data === 'string') text += msg.data.data
	}
	if (msg.t === 'end' && subs[msg.sub]) ended = { sub: msg.sub, error: msg.error }
}
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('live socket failed')) })
ok('live socket open')

try {
	const frames = (subs['term-a'] = [])
	ws.send(JSON.stringify({ t: 'term-attach', sub: 'term-a', machineId: mid, termId: term.id }))
	await waitFor(() => frames.length > 0, 10000, 'replay frame')
	if (frames[0].type !== 'replay') fail('first frame is ' + frames[0].type); else ok('replay frame (cols ' + frames[0].cols + ')')

	const marker = 'FLEET_TERM_OK'
	// Split the marker so the echoed command line alone cannot satisfy the check.
	const cmd = win ? 'echo FLEET_TERM_""OK\r' : "echo FLEET_TERM_''OK\r"
	ws.send(JSON.stringify({ t: 'term-input', machineId: mid, termId: term.id, data: cmd }))
	await waitFor(() => text.includes(marker), 15000, 'command output')
	ok('term-input output seen')

	ws.send(JSON.stringify({ t: 'term-resize', machineId: mid, termId: term.id, cols: 120, rows: 33 }))
	await new Promise((r) => setTimeout(r, 300))
	const sizeCmd = win ? 'echo "SIZE_$($Host.UI.RawUI.WindowSize.Width)x$($Host.UI.RawUI.WindowSize.Height)"\r' : 'echo SIZE_$(tput cols)x$(tput lines)\r'
	ws.send(JSON.stringify({ t: 'term-input', machineId: mid, termId: term.id, data: sizeCmd }))
	await waitFor(() => /SIZE_120x33/.test(text), 15000, 'resized size 120x33')
	ok('term-resize applied (120x33)')

	const second = (subs['term-b'] = [])
	ws.send(JSON.stringify({ t: 'term-attach', sub: 'term-b', machineId: mid, termId: term.id }))
	await waitFor(() => second.length > 0, 10000, 'second replay')
	if (second[0].type === 'replay' && second[0].data.includes(marker)) ok('second attach replays the buffer'); else fail('reattach replay missing output')
	ws.send(JSON.stringify({ t: 'unfollow', sub: 'term-b' }))

	const listed = await rpc(mid, 'term/list', {})
	if (listed.items.some((t) => t.id === term.id && t.cols === 120)) ok('term/list shows the terminal at 120 cols'); else fail('term/list missing the resized terminal')

	subs['term-x'] = []
	ended = null
	ws.send(JSON.stringify({ t: 'term-attach', sub: 'term-x', machineId: mid, termId: 't_doesnotexist' }))
	await waitFor(() => ended && ended.sub === 'term-x', 10000, 'not-found end')
	if (/term\/not-found/.test(ended.error || '')) ok('unknown id ends with term/not-found'); else fail('unexpected end error ' + ended.error)

	ended = null
	await rpc(mid, 'term/close', { id: term.id })
	await waitFor(() => frames.some((f) => f.type === 'exit') && ended && ended.sub === 'term-a', 10000, 'exit + end after close')
	ok('term/close: exit frame and end received')
} catch (e) {
	fail(e.message)
	try { await rpc(mid, 'term/close', { id: term.id }) } catch {}
} finally {
	ws.close()
}
if (!process.exitCode) console.log('e2e-term passed on', m.label || mid)
