const T = process.env.TOKEN, HUB = 'http://127.0.0.1:18460'
const H = { authorization: 'Bearer ' + T, 'content-type': 'application/json' }
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a)
const api = async (m, p, b) => { const r = await fetch(HUB + p, { method: m, headers: H, body: b && JSON.stringify(b) }); const t = await r.text(); try { return { s: r.status, j: JSON.parse(t) } } catch { return { s: r.status, t } } }
const st = (await api('GET', '/api/v1/state')).j
const mid = st.machines.find(m => m.online)?.id
log('online machine', mid, 'sessions', st.sessions.length)
// 1. many concurrent live clients each following the same session
const sid = st.sessions[0].sessionId
const clients = []
for (let i = 0; i < 40; i++) {
  const ws = new WebSocket('ws://127.0.0.1:18460/api/v1/live', { headers: { authorization: 'Bearer ' + T } })
  const c = { ws, snap: false, frames: 0 }
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'snapshot') c.snap = true; if (m.t === 'frame') c.frames++ }
  clients.push(c)
}
await new Promise(r => setTimeout(r, 1500))
for (const [i, c] of clients.entries()) c.ws.send(JSON.stringify({ t: 'follow', sub: 'f' + i, machineId: mid, sessionId: sid }))
await new Promise(r => setTimeout(r, 3000))
log('clients with snapshot', clients.filter(c => c.snap).length, 'with follow frames', clients.filter(c => c.frames > 0).length)
// 2. concurrent rpc calls
const t0 = Date.now()
const rs = await Promise.all(Array.from({ length: 100 }, () => api('POST', '/api/v1/machines/' + mid + '/rpc/session/list', { _request: {} })))
log('100 concurrent session/list ok', rs.filter(r => r.j?.ok).length, 'in', Date.now() - t0, 'ms')
// 3. abrupt client disconnects while following
for (const c of clients.slice(0, 20)) c.ws.close()
await new Promise(r => setTimeout(r, 1000))
// 4. hub still serves
const st2 = await api('GET', '/api/v1/state')
log('state after churn', st2.s, st2.j.machines.find(m => m.id === mid)?.online)
for (const c of clients.slice(20)) c.ws.close()
process.exit(0)
