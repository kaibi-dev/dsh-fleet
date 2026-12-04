#!/usr/bin/env node
// End-to-end hot-update test. Creates a throwaway machine on the local hub, runs the
// real agent loader against it with a fake Cordis context, and waits for the hub to
// push the shipped runtime. Verifies the staged files and the reconnection version.
//
//   TOKEN=$(cat ~/.dsh-fleet/admin.token) node test/e2e-update.mjs
//
// Uses a temporary DSH_HOME; deletes the machine on exit. Never prints the token.
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HTTP = process.env.HUB_HTTP || 'http://127.0.0.1:8460'
const WS = process.env.HUB_WS || 'ws://127.0.0.1:8460'
const TOKEN = process.env.TOKEN
if (!TOKEN) { console.error('TOKEN required'); process.exit(2) }

const auth = { authorization: 'Bearer ' + TOKEN }
const label = 'test-update-' + Math.random().toString(36).slice(2, 7)
let machineId = ''

const api = async (path, init = {}) => {
	const res = await fetch(HTTP + path, { ...init, headers: { ...auth, 'content-type': 'application/json', ...(init.headers || {}) } })
	const text = await res.text()
	let body
	try { body = JSON.parse(text) } catch { body = text }
	if (!res.ok) throw new Error(path + ' -> ' + res.status + ' ' + text.slice(0, 300))
	return body
}

const home = await mkdtemp(join(tmpdir(), 'fleet-update-'))
const cleanup = async () => {
	try { if (machineId) await api('/api/v1/machines/' + machineId, { method: 'DELETE' }) } catch {}
	await rm(home, { recursive: true, force: true })
}

try {
	process.env.DSH_HOME = home
	const state = await api('/api/v1/state')
	const expected = state.hub && state.hub.agentVersion
	if (!expected || expected === 'unknown') throw new Error('hub did not report a shipped agent version')
	const created = await api('/api/v1/machines', { method: 'POST', body: JSON.stringify({ label }) })
	machineId = created.machine.id
	const config = await api('/install/' + created.enroll.code + '/config.json')
	await writeFile(join(home, 'fleet-agent.json'), JSON.stringify(config), { mode: 0o600 })

	const emptyEnvelope = JSON.stringify({ type: 'server-response', rpcId: 'test', result: { ok: true, value: { items: [], workspaces: [] } } })
	const ctx = {
		connection: {
			createSharedFetchHandler: () => ({ fetch: async () => new Response(emptyEnvelope, { status: 200, headers: { 'content-type': 'application/json' } }) }),
			createPeer: () => ({ signal: new AbortController().signal, dispose: async () => {} }),
		},
		typertGateway: { wireStream: { open: async function* () {}, failure: (e) => ({ code: 'test', message: String(e?.message ?? e) }) } },
		effect(fn) { return fn() },
	}

	// Pretend this host still runs an older hot-updatable agent: copy the package and
	// lower its version so the hub has something to push.
	const source = fileURLToPath(new URL('../../agent/', import.meta.url))
	const oldDir = join(home, 'agent-old')
	await cp(source, oldDir, { recursive: true })
	const oldPkg = JSON.parse(await readFile(join(oldDir, 'package.json'), 'utf8'))
	oldPkg.version = '0.2.9'
	await writeFile(join(oldDir, 'package.json'), JSON.stringify(oldPkg, null, 2))
	const loader = await import(pathToFileURL(join(oldDir, 'index.mjs')).href)
	const dispose = await loader.apply(ctx, {})
	console.log('fake agent started for', machineId)

	const deadline = Date.now() + 20_000
	let version = ''
	while (Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 250))
		const machines = await api('/api/v1/machines')
		const m = machines.find((x) => x.id === machineId)
		version = (m?.info && m.info.agentVersion) || ''
		if (version === expected) break
	}
	const pointerPath = join(home, 'fleet', 'agent-runtime', 'current.json')
	const pointer = existsSync(pointerPath) ? JSON.parse(await readFile(pointerPath, 'utf8')) : null
	if (!pointer) throw new Error('loader did not stage an update (agent version ' + version + ', expected ' + expected + ')')
	for (const f of ['runtime.mjs', 'cursor.mjs', 'package.json']) {
		if (!existsSync(join(pointer.dir, f))) throw new Error('staged update missing ' + f)
	}
	console.log('staged update:', pointer.version, '->', pointer.dir)
	console.log('agent reconnected as:', version)
	if (version !== pointer.version) throw new Error('agent reports ' + version + ', expected ' + pointer.version)
	await dispose?.()
	console.log('PASS')
} catch (e) {
	try { console.error('--- agent log ---\n' + await readFile(join(home, 'fleet-agent.log'), 'utf8')) } catch {}
	throw e
} finally {
	await cleanup()
}
