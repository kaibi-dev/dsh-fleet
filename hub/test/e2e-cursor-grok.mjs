const T = process.env.TOKEN, HUB = 'http://127.0.0.1:18460'
const H = { authorization: 'Bearer ' + T, 'content-type': 'application/json' }
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a)
const api = async (m, p, b, extra = {}) => { const r = await fetch(HUB + p, { method: m, headers: { ...H, ...extra }, body: b && JSON.stringify(b) }); const t = await r.text(); try { return { s: r.status, j: JSON.parse(t) } } catch { return { s: r.status, t } } }
const mid = (await api('GET', '/api/v1/state')).j.machines.find(m => m.online).id
const ws = new WebSocket('ws://127.0.0.1:18460/api/v1/live', { headers: { authorization: 'Bearer ' + T } })
const frames = []; let run, grokTask
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.t === 'cursor-run-frame') frames.push(m.frame); if (m.t === 'cursor-run') run = m.run; if (m.t === 'grok-task') grokTask = m.task }
await new Promise(r => ws.onopen = r)

// ---- Cursor CLI
const st = await api('POST', '/api/v1/machines/' + mid + '/rpc/cursor/status', {})
log('cursor status', st.j.ok, st.j.value?.installed, st.j.value?.version, 'loggedIn', st.j.value?.loggedIn)
const list = await api('POST', '/api/v1/machines/' + mid + '/rpc/cursor/list', { limit: 3 })
log('cursor list', list.j.ok, list.j.value?.items?.length, JSON.stringify(list.j.value?.items?.[0]).slice(0, 160))
const tr = await api('POST', '/api/v1/machines/' + mid + '/rpc/cursor/transcript', { chatId: list.j.value.items[0].chatId, limit: 4 })
log('cursor transcript', tr.j.ok, tr.j.value?.messages?.length)
const start = await api('POST', '/api/v1/machines/' + mid + '/cursor/runs', { cwd: '/tmp', prompt: 'Reply with exactly: FLEET-CURSOR-OK (no tools).', mode: 'ask' })
log('cursor run start', start.s, JSON.stringify(start.j))
const deadline = Date.now() + 150000
while (Date.now() < deadline && !(run && run.runId === start.j.runId && run.status !== 'running')) await new Promise(r => setTimeout(r, 500))
const text = frames.filter(f => f.type === 'assistant' && f.timestamp_ms && !f.model_call_id).map(f => f.message.content.map(c => c.text).join('')).join('')
const result = frames.find(f => f.type === 'result')
log('cursor run', run?.status, 'exit', run?.exitCode, 'chat', run?.chatId, 'frames', frames.length, 'text', JSON.stringify(text).slice(0, 120), 'result', JSON.stringify(result?.result).slice(0, 80))
const cursorOk = run?.status === 'done' && /FLEET-CURSOR-OK/.test(result?.result ?? text)
// follow-up on the same chat (resume)
let resumeOk = false
if (run?.chatId) {
  frames.length = 0; run = null
  const s2 = await api('POST', '/api/v1/machines/' + mid + '/cursor/runs', { chatId: (await api('GET', '/api/v1/cursor/runs')).j.find(r => r.runId === start.j.runId).chatId, cwd: '/tmp', prompt: 'What exact phrase did you reply with last time? Reply with just it.', mode: 'ask' })
  const d2 = Date.now() + 150000
  while (Date.now() < d2 && !(run && run.runId === s2.j.runId && run.status !== 'running')) await new Promise(r => setTimeout(r, 500))
  const r2 = frames.find(f => f.type === 'result')
  log('cursor resume', run?.status, JSON.stringify(r2?.result).slice(0, 80))
  resumeOk = /FLEET-CURSOR-OK/.test(r2?.result ?? '')
}

// ---- Grok: fake webhook receiver, dispatch, callback
const http = await import('node:http')
let received
const srv = http.createServer((req, res) => { let b = ''; req.on('data', d => b += d); req.on('end', () => { received = { auth: req.headers.authorization, body: JSON.parse(b) }; res.writeHead(200); res.end('{}') }) }).listen(18999)
// The hub requires https webhooks; use the admin API to create the bot with an https URL, then patch DB? Instead test via the validation path:
const badBot = await api('POST', '/api/v1/grok/bots', { name: 'x', webhookUrl: 'http://127.0.0.1:18999/hook', webhookKey: 'k' })
log('http webhook rejected', badBot.s)
srv.close()
const bot = await api('POST', '/api/v1/grok/bots', { name: 'Fleet Worker', webhookUrl: 'https://example.invalid/hook', webhookKey: 'secretkey1234' })
await api('PATCH', '/api/v1/settings', { grokCallbackBase: 'http://127.0.0.1:18462' })
const task = await api('POST', '/api/v1/grok/tasks', { botId: bot.j.id, prompt: 'summarize', payload: { a: 1 } })
log('task', task.s, task.j.status)
await new Promise(r => setTimeout(r, 3000))
log('task after dispatch (unreachable host)', grokTask?.status, (grokTask?.error ?? '').slice(0, 60))
// Simulate the bot calling back: need the callback token -> not exposed; verify 401 for a wrong token, then complete manually.
const cbBad = await fetch('http://127.0.0.1:18462/hooks/grok/' + task.j.id, { method: 'POST', headers: { authorization: 'Bearer nope', 'content-type': 'application/json' }, body: '{"result":"x"}' })
const cbOther = await fetch('http://127.0.0.1:18462/api/v1/state', { headers: { authorization: 'Bearer ' + T } })
log('callback wrong token', cbBad.status, '| callback port serves api?', cbOther.status)
const done = await api('POST', '/api/v1/grok/tasks/' + task.j.id, { status: 'done', result: 'manual result' })
await new Promise(r => setTimeout(r, 300))
log('manual complete', done.s, grokTask?.status, grokTask?.result)
const grokOk = badBot.s === 400 && cbBad.status === 401 && cbOther.status === 404 && grokTask?.status === 'done'

// ---- Settings + audit
const sset = await api('GET', '/api/v1/settings')
log('settings', JSON.stringify(sset.j))
const aud = await api('GET', '/api/v1/audit?limit=5')
log('audit', aud.j.map(x => x.action).join(','))
ws.close()
log({ cursorOk, resumeOk, grokOk })
process.exit(cursorOk && grokOk ? 0 : 1)
