const T = process.env.TOKEN, HUB = process.env.HUB ?? 'http://127.0.0.1:18460'
const H = { authorization: 'Bearer ' + T, 'content-type': 'application/json' }
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a)
const api = async (m, p, b) => { const r = await fetch(HUB + p, { method: m, headers: H, body: b && JSON.stringify(b) }); const t = await r.text(); try { return { s: r.status, j: JSON.parse(t) } } catch { return { s: r.status, t } } }
const mid = process.env.MID ?? (await api('GET', '/api/v1/state')).j.machines.find(m => m.online).id
const ws = new WebSocket(HUB.replace('http', 'ws') + '/api/v1/live', { headers: { authorization: 'Bearer ' + T } })
let sid, approval, removed = false, text = ''
ws.onmessage = async (e) => {
  const m = JSON.parse(e.data)
  if (m.t === 'interaction' && m.interaction.kind === 'approval') {
    approval = m.interaction; log('approval', JSON.stringify(approval.request))
    const r = await api('POST', '/api/v1/machines/' + mid + '/interactions/' + approval.eventId, { value: 'rejected' })
    log('reject ->', r.s)
  }
  if (m.t === 'interaction-remove') removed = true
  if (m.t === 'frame' && m.data.type === 'event' && m.data.event.type === 'assistant/message') for (const c of m.data.event.data.message.content) if (c.type === 'text') text += c.text
}
await new Promise(r => ws.onopen = r)
const c = await api('POST', '/api/v1/sessions', { machineId: mid, cwd: '/tmp', prompt: 'Run this exact bash command with sandbox_permissions "danger-full-access" and justification "fleet approval test" right away (do not try without it first): touch /etc/fleet-approval-test . Afterwards reply with APPROVAL-ALLOWED or APPROVAL-DENIED depending on whether it was approved.' })
sid = c.j.sessionId
ws.send(JSON.stringify({ t: 'follow', sub: 'a', machineId: mid, sessionId: sid }))
const d = Date.now() + 150000
while (Date.now() < d && !/APPROVAL-(ALLOWED|DENIED)/.test(text)) await new Promise(r => setTimeout(r, 500))
log('text', JSON.stringify(text.slice(-200)), 'approval seen', !!approval, 'removed', removed)
ws.close()
process.exit(approval && removed && /APPROVAL-DENIED/.test(text) ? 0 : 1)