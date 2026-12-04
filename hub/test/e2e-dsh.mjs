// E2E: drive a DSH host through the Zig hub as a live UI client would.
const T = process.env.TOKEN, HUB = process.env.HUB ?? 'http://127.0.0.1:18460'
const H = { authorization: 'Bearer ' + T, 'content-type': 'application/json' }
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a)
const api = async (m, p, b) => { const r = await fetch(HUB + p, { method: m, headers: H, body: b && JSON.stringify(b) }); const t = await r.text(); try { return { s: r.status, j: JSON.parse(t) } } catch { return { s: r.status, t } } }
const state = (await api('GET', '/api/v1/state')).j
const mid = process.env.MID ?? state.machines.find(m => m.online).id
log('machine', mid)
const ws = new WebSocket(HUB.replace('http', 'ws') + '/api/v1/live', { headers: { authorization: 'Bearer ' + T } })
const seen = { types: {}, frames: 0, interactionRemoved: false, sessionUpdates: 0, text: '' }
let sid, interaction, cursor = 0
ws.onmessage = async (e) => {
  const m = JSON.parse(e.data)
  seen.types[m.t] = (seen.types[m.t] ?? 0) + 1
  if (m.t === 'session' && m.session.sessionId === sid) seen.sessionUpdates++
  if (m.t === 'frame') {
    seen.frames++
    const d = m.data
    if (d.type === 'snapshot') cursor = d.cursor
    if (d.type === 'event') cursor = Math.max(cursor, d.event.seq)
    if (d.type === 'event' && d.event.type === 'assistant/message') for (const c of d.event.data.message.content) if (c.type === 'text') seen.text += c.text
  }
  if (m.t === 'interaction' && m.interaction.sessionId === sid) {
    interaction = m.interaction
    log('interaction', interaction.kind, JSON.stringify(interaction.request).slice(0, 200))
    const q = interaction.request.questions?.[0]
    const value = interaction.kind === 'question' ? { answers: [{ id: q.id, selected: [q.options[1].label] }] } : 'allowed-once'
    const r = await api('POST', '/api/v1/machines/' + mid + '/interactions/' + interaction.eventId, { value })
    log('answer ->', r.s, JSON.stringify(r.j))
  }
  if (m.t === 'interaction-remove') { seen.interactionRemoved = true; log('interaction-remove by', m.answeredBy) }
}
await new Promise(r => ws.onopen = r)
const c = await api('POST', '/api/v1/sessions', { machineId: mid, cwd: '/tmp', prompt: 'Use the ask_user_question tool to ask me to choose between options Alpha and Beta (question id "pick"). Then reply with exactly: CHOSE <option>' })
log('create', c.s, JSON.stringify(c.j))
sid = c.j.sessionId
ws.send(JSON.stringify({ t: 'follow', sub: 's1', machineId: mid, sessionId: sid }))
const deadline = Date.now() + 120000
while (Date.now() < deadline && !/CHOSE/.test(seen.text)) await new Promise(r => setTimeout(r, 500))
log('assistant text:', JSON.stringify(seen.text))
const st = (await api('GET', '/api/v1/state')).j
const row = st.sessions.find(s => s.sessionId === sid)
log('row', JSON.stringify({ title: row?.title, running: row?.running, tokens: row?.tokens, outline: row?.outline }).slice(0, 400))
const page = await api('POST', '/api/v1/machines/' + mid + '/rpc/session/page', { request: { address: { kind: 'session', sessionId: sid }, throughSeq: cursor, maxMessages: 10 } })
log('page', page.s, page.j.ok, page.j.value?.records?.length)
const search = await api('GET', '/api/v1/search?q=CHOSE')
log('search', search.s, search.j.items.length)
const ro = await api('POST', '/api/v1/machines/' + mid + '/rpc/settings/get', {})
log('blocked endpoint ->', ro.s, JSON.stringify(ro.j).slice(0, 120))
const mcpTok = await api('POST', '/api/v1/mcp/tokens', { label: 'e2e', scope: 'operate' })
const mcp = async (method, params) => (await (await fetch(HUB + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + mcpTok.j.token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json())
const init = await mcp('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } })
const tl = await mcp('tools/list', {})
const rs = await mcp('tools/call', { name: 'read_session', arguments: { machineId: mid, sessionId: sid } })
log('mcp', init.result?.serverInfo?.name, 'tools', tl.result?.tools?.length, 'read_session:', JSON.stringify(rs.result?.content?.[0]?.text).slice(0, 200))
const mcpOk = /CHOSE Beta/.test(rs.result?.content?.[0]?.text ?? '')
log('seen', JSON.stringify(seen.types), 'frames', seen.frames, 'sessionUpdates', seen.sessionUpdates, 'removed', seen.interactionRemoved)
ws.send(JSON.stringify({ t: 'unfollow', sub: 's1' }))
ws.close()
const ok = /CHOSE Beta/.test(seen.text) && seen.interactionRemoved && seen.frames > 10 && page.j.ok && mcpOk && search.j.items.length > 0
log(ok ? 'E2E PASS' : 'E2E FAIL')
process.exit(ok ? 0 : 1)