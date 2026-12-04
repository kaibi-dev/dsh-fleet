/**
 * dsh-fleet-agent — stable loader for the hot-swappable fleet agent runtime.
 *
 * The hub talks to the runtime in ./runtime.mjs. When the hub ships a newer
 * agent it sends {t:'update', version, files:[{name,sha256,content}]} over the
 * same authenticated WebSocket; this loader verifies and writes the files to
 * $DSH_HOME/fleet/agent-runtime/<version>/, points current.json at them, then
 * disposes the old module and imports the new one. No reinstall, no DSH restart.
 *
 * The loader itself is intentionally tiny and stable: it is the one file an
 * installer has to replace. Everything else is hot-swappable.
 *
 * CONFIG: row config, else $DSH_HOME/fleet-agent.json
 * DIAGNOSTICS: $DSH_HOME/fleet-agent.log
 */
import { appendFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const name = 'dsh-fleet-agent'
export const inject = ['connection', 'typertGateway']

const here = dirname(fileURLToPath(import.meta.url))
const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')
const root = () => join(dshHome(), 'fleet', 'agent-runtime')
const pointerPath = () => join(root(), 'current.json')
const logPath = () => join(dshHome(), 'fleet-agent.log')
const log = (...a) => appendFile(logPath(), new Date().toISOString() + ' ' + a.map(String).join(' ') + '\n').catch(() => {})

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/
const FILE_NAMES = new Set(['runtime.mjs', 'cursor.mjs'])

const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }
const digest = (s) => createHash('sha256').update(s).digest('hex')

function packagedVersion() {
	try { return JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')).version || 'unknown' } catch { return 'unknown' }
}

function locationFromPointer() {
	const p = readJson(pointerPath())
	if (!p || typeof p.version !== 'string' || typeof p.dir !== 'string') return null
	if (!VERSION_RE.test(p.version)) return null
	if (!existsSync(join(p.dir, 'runtime.mjs'))) return null
	return { version: p.version, dir: p.dir, source: 'hot' }
}

const packagedLocation = () => ({ version: packagedVersion(), dir: here, source: 'package' })
const activeLocation = () => locationFromPointer() || packagedLocation()

async function writePointer(loc) {
	const dir = root()
	await mkdir(dir, { recursive: true })
	const tmp = join(dir, '.current-' + process.pid + '-' + Date.now() + '.json')
	await writeFile(tmp, JSON.stringify({ version: loc.version, dir: loc.dir, at: Date.now() }), { mode: 0o600 })
	await rename(tmp, pointerPath())
}

/** Verify and atomically stage a hub-shipped runtime. Returns the staged version. */
async function stage(msg) {
	const version = typeof msg?.version === 'string' ? msg.version : ''
	if (!VERSION_RE.test(version)) throw new Error('invalid update version')
	if (!Array.isArray(msg?.files) || msg.files.length === 0) throw new Error('update carries no files')
	const incoming = new Map()
	for (const f of msg.files) {
		if (!f || typeof f.name !== 'string' || !FILE_NAMES.has(f.name)) throw new Error('unexpected update file: ' + String(f?.name))
		if (typeof f.content !== 'string') throw new Error('update file ' + f.name + ' has no content')
		if (typeof f.sha256 === 'string' && f.sha256 && digest(f.content) !== f.sha256) throw new Error('checksum mismatch for ' + f.name)
		incoming.set(f.name, f.content)
	}
	if (!incoming.has('runtime.mjs')) throw new Error('update is missing runtime.mjs')

	const dir = root()
	await mkdir(dir, { recursive: true })
	const finalDir = join(dir, version)
	const tmpDir = join(dir, '.tmp-' + process.pid + '-' + Date.now())
	await mkdir(tmpDir, { recursive: true })
	try {
		for (const [name, content] of incoming) await writeFile(join(tmpDir, name), content, { mode: 0o644 })
		await writeFile(join(tmpDir, 'package.json'), JSON.stringify({ name: 'dsh-fleet-agent', version, type: 'module' }, null, 2) + '\n', { mode: 0o644 })
		await rm(finalDir, { recursive: true, force: true })
		await rename(tmpDir, finalDir)
	} catch (e) {
		await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
		throw e
	}
	await writePointer({ version, dir: finalDir })
	// Keep the two previous versions for rollback; prune the rest.
	try {
		const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory() && VERSION_RE.test(e.name) && e.name !== version).sort()
		for (const e of entries.slice(0, Math.max(0, entries.length - 2))) await rm(join(dir, e.name), { recursive: true, force: true })
	} catch {}
	return version
}

/**
 * Load the runtime and register it on the Cordis app. A reload disposes the old
 * module first; if the new module fails to apply, the previous one is restored.
 */
export async function apply(ctx, config = {}) {
	let active = activeLocation()
	let cleanup = null
	let disposed = false
	let chain = Promise.resolve()
	let loading = null

	const host = {
		log,
		get version() { return (loading && loading.version) || active.version },
		stage,
		reload: () => schedule(null),
	}

	async function load(loc) {
		loading = loc
		try {
			const url = pathToFileURL(join(loc.dir, 'runtime.mjs')).href + '?v=' + encodeURIComponent(loc.version + '-' + Date.now())
			const mod = await import(url)
			if (typeof mod.apply !== 'function') throw new Error('runtime has no apply()')
			const fn = await mod.apply(ctx, config, host)
			cleanup = typeof fn === 'function' ? fn : null
			active = loc
			log('runtime', loc.version, 'loaded from', loc.dir)
		} finally {
			loading = null
		}
	}

	async function stop() {
		const fn = cleanup
		cleanup = null
		if (!fn) return
		try { await fn() } catch (e) { log('runtime cleanup failed', e?.stack ?? e) }
	}

	function schedule(loc) {
		chain = chain.then(async () => {
			if (disposed) return
			if (!loc) {
				loc = locationFromPointer() || active
				if (loc.version === active.version && loc.dir === active.dir) return
			}
			const previous = active
			log('reloading runtime', previous.version, '->', loc.version)
			await stop()
			try {
				await load(loc)
			} catch (e) {
				log('runtime', loc.version, 'failed to load:', e?.stack ?? e)
				await writePointer(previous).catch(() => {})
				active = previous
				await load(previous)
			}
		}).catch((e) => log('reload failed:', e?.stack ?? e))
		return chain
	}

	return ctx.effect(() => {
		load(active).catch(async (e) => {
			log('initial runtime failed:', e?.stack ?? e)
			const fallback = packagedLocation()
			if (fallback.dir === active.dir) return
			log('falling back to packaged runtime', fallback.version)
			try { await rm(pointerPath(), { force: true }) } catch {}
			active = fallback
			await load(fallback).catch((err) => log('packaged runtime failed too:', err?.stack ?? err))
		})
		return () => {
			disposed = true
			stop().catch(() => {})
		}
	}, 'dsh-fleet-agent: loader')
}
