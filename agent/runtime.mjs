/**
 * dsh-fleet-agent — connect one DSH host (dsh web or DSH Desktop) to a DSH Fleet hub.
 *
 * WHAT IT DOES
 * The agent dials OUT to the hub over the tailnet (wss://<hub>/agent) and acts as a
 * thin, allowlisted tunnel onto this host's own typed Remote API: the exact same
 * /api/<namespace>/<method> calls and Remote streams the DSH web UI uses. The hub
 * therefore never keeps a second conversation store. Every prompt, approval and
 * answer it sends lands in the host's authoritative session log, and the host's own
 * UI sees it immediately.
 *
 * Each WebSocket text message is one single-line JSON HEADER, optionally followed
 * by "\n" and a raw JSON BODY (so the hub can route large frames without
 * re-encoding them). See docs/PROTOCOL.md in the dsh-fleet repo.
 *
 *   hub -> agent  {t:'call',  id, method}   + body {args}   unary Remote call (allowlisted)
 *   hub -> agent  {t:'open',  id, endpoint} + body {args}   Remote stream (allowlisted)
 *   hub -> agent  {t:'close', id}                           cancel a stream
 *   agent -> hub  {t:'reply', id, status, ok} + body        value, or {code,message,details}
 *   agent -> hub  {t:'frame', id} + body / {t:'end', id, error?, code?}
 *
 * Calls run through ctx.connection.createSharedFetchHandler('/api'), i.e. behind the
 * browser-trust fence: the agent is trusted in-process code, the same position as the
 * Electron shell's carrier. Nothing outside the allowlist is reachable (no settings,
 * credentials, dynamic Cordis, or native desktop opener).
 *
 * CONFIG: row config, else $DSH_HOME/fleet-agent.json
 *   { "hubUrl": "wss://fleet.tailnet.ts.net:8460", "token": "...", "label": "MacBook",
 *     "readOnly": false }
 * DIAGNOSTICS: $DSH_HOME/fleet-agent.log (ctx.logger does not reliably reach journals).
 */
import { appendFile, readFile, readdir, readlink, open as openFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { execFile, spawn } from 'node:child_process'
import http from 'node:http'
import { createRequire } from 'node:module'
import { homedir, hostname, platform, arch, release, loadavg, totalmem, freemem, uptime } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { CURSOR_CALLS, CURSOR_STREAMS, CURSOR_WRITE_CALLS, HARNESS_CALLS, HARNESS_STREAMS, HARNESS_WRITE_CALLS } from './cursor.mjs'

/** Hot-swappable implementation; index.mjs is the stable loader that owns this module. */
// 0.3.1: first payload swapped in by the live loader.
// 0.4.0: git/status + git/fetch for the hub's repository linking.
// 0.5.0: workspace files passthrough, git/diff, PTY terminals.
// 0.6.0: git/worktree for session presets (a new branch or a pull request on a fresh worktree).

/** Read from this module's own package.json so the reported version cannot drift. */
export const AGENT_VERSION = (() => {
	try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || 'unknown' } catch { return 'unknown' }
})()

/** Unary endpoints the hub may call. */
const CALLS_READ = new Set([
	'session/list', 'session/search', 'session/modelCatalog', 'session/page', 'session/attachment',
	'skills/list', 'directoryPicker/list', '$events/result',
	'subagents/list', 'commands/list', 'goals/get', 'agentPresets/list',
	// Read-only file preview of a session's filesystem (no mutation exists in this namespace).
	'workspaceFiles/list', 'workspaceFiles/read', 'workspaceFiles/readBytes', 'workspaceFiles/stat',
])
const CALLS_WRITE = new Set([
	'session/create', 'session/selectModel', 'session/rename', 'session/fork', 'session/prompt',
	'session/updateQueue', 'session/cancel',
	'workspace/create', 'workspace/rename', 'workspace/archiveSession', 'workspace/insertSessionBefore', 'workspace/insertBefore',
	'directoryPicker/createDirectory',
	'subagents/prompt', 'subagents/interruptByParent', 'commands/execute',
	'goals/create', 'goals/edit', 'goals/pause', 'goals/resume', 'goals/complete', 'goals/clear',
	'agentPresets/select',
])
/** Remote streams the hub may open. */
const STREAMS = new Set(['session/follow', 'session/control', 'workspace/follow', '$events'])

// ---------------------------------------------------------------- git (repo linking)
// Read-only repository facts for the hub's Repositories view, plus an explicit fetch.
// Runs the machine's own git with prompts disabled, so private remotes use this
// machine's credentials and never block on input.

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', LC_ALL: 'C' }
let gitMissing = false
let gitBinCache = null

/** Locate git even when Desktop/Electron shells lack standard Windows/Homebrew PATH entries. */
function resolveGitBin() {
	if (gitBinCache && (gitBinCache === 'git' || existsSync(gitBinCache))) return gitBinCache
	const win = platform() === 'win32'
	const names = win ? ['git.exe', 'git.cmd'] : ['git']
	const dirs = [...(process.env.PATH ?? '').split(delimiter).filter(Boolean)]
	if (win) {
		const pf = process.env.ProgramFiles || 'C:\\Program Files'
		const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
		const la = process.env.LOCALAPPDATA || ''
		const up = process.env.USERPROFILE || homedir()
		dirs.push(
			join(pf, 'Git', 'cmd'), join(pf, 'Git', 'bin'), join(pf, 'Git', 'mingw64', 'bin'),
			join(pf86, 'Git', 'cmd'), join(pf86, 'Git', 'bin'),
			...(la ? [join(la, 'Programs', 'Git', 'cmd'), join(la, 'Programs', 'Git', 'bin')] : []),
			join(up, 'scoop', 'shims'), 'C:\\ProgramData\\chocolatey\\bin',
		)
	} else {
		dirs.push('/usr/bin', '/usr/local/bin', '/opt/homebrew/bin')
	}
	for (const d of dirs) {
		for (const n of names) {
			const p = join(d, n)
			try { if (existsSync(p) && statSync(p).isFile()) { gitBinCache = p; gitMissing = false; return p } } catch {}
		}
	}
	return 'git'
}

function git(cwd, args, timeout = 10_000, maxBuffer = 8 << 20) {
	const bin = resolveGitBin()
	return new Promise((resolve) => {
		execFile(bin, args, { cwd, env: GIT_ENV, timeout, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
			if (!err) { gitMissing = false }
			else if (err.code === 'ENOENT' && !err.killed && /spawn /.test(String(err.message)) && existsSync(cwd)) {
				gitBinCache = null
				gitMissing = true
			}
			resolve({ ok: !err, code: err ? (typeof err.code === 'number' ? err.code : null) : 0, out: String(stdout ?? ''), err: String(stderr || err?.message || '') })
		})
	})
}

/** Parse a GitHub remote URL (https, ssh, scp-like, and ssh host aliases such as github.com-work). */
export function parseGithubRemote(url) {
	const u = String(url || '').trim()
	let m = u.match(/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i)
	if (!m) return null
	const host = m[1].toLowerCase()
	if (!(host === 'github.com' || host.startsWith('github.com-') || host.startsWith('github-') || host === 'ssh.github.com' || host.endsWith('.github.com'))) return null
	const ok = (s) => /^[A-Za-z0-9._-]{1,100}$/.test(s)
	if (!ok(m[2]) || !ok(m[3])) return null
	return { owner: m[2], name: m[3] }
}

function parseStatus(out) {
	const r = { oid: null, branch: null, detached: false, upstream: null, ahead: 0, behind: 0, staged: 0, unstaged: 0, untracked: 0, conflicts: 0 }
	for (const line of out.split('\n')) {
		if (line.startsWith('# branch.oid ')) { const v = line.slice(13); r.oid = v === '(initial)' ? null : v }
		else if (line.startsWith('# branch.head ')) { const v = line.slice(14); if (v === '(detached)') r.detached = true; else r.branch = v }
		else if (line.startsWith('# branch.upstream ')) r.upstream = line.slice(18)
		else if (line.startsWith('# branch.ab ')) { const m = line.match(/\+(\d+) -(\d+)/); if (m) { r.ahead = +m[1]; r.behind = +m[2] } }
		else if (line.startsWith('1 ') || line.startsWith('2 ')) { const xy = line.slice(2, 4); if (xy[0] !== '.') r.staged++; if (xy[1] !== '.') r.unstaged++ }
		else if (line.startsWith('u ')) r.conflicts++
		else if (line.startsWith('? ')) r.untracked++
	}
	return r
}

async function repoFacts(top) {
	const [st, rem, head, up, dirs, stash] = await Promise.all([
		git(top, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal']),
		git(top, ['remote', '-v']),
		git(top, ['log', '-1', '--format=%H%x1f%s%x1f%an%x1f%cI']),
		git(top, ['rev-parse', '--verify', '--quiet', '@{u}']),
		git(top, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']),
		git(top, ['stash', 'list', '--format=%gd']),
	])
	const s = st.ok ? parseStatus(st.out) : {}
	const remotes = []
	for (const line of rem.out.split('\n')) {
		const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/)
		if (m) remotes.push({ name: m[1], url: m[2].replace(/\/\/[^/@]*:[^/@]*@/, '//') })
	}
	const upRemote = s.upstream ? s.upstream.split('/')[0] : null
	const gh = remotes.find((r) => r.name === upRemote && parseGithubRemote(r.url)) || remotes.find((r) => r.name === 'origin' && parseGithubRemote(r.url)) || remotes.find((r) => parseGithubRemote(r.url))
	const [sha, subject, author, date] = head.ok ? head.out.trim().split('\x1f') : []
	const [gitDir, commonDir] = dirs.ok ? dirs.out.trim().split('\n') : []
	let lastFetchAt = null
	try { if (commonDir) lastFetchAt = statSync(join(commonDir, 'FETCH_HEAD')).mtimeMs } catch {}
	return {
		path: top,
		...s,
		upstreamOid: up.ok ? up.out.trim() || null : null,
		upstreamBranch: s.upstream ? s.upstream.split('/').slice(1).join('/') : null,
		stashes: stash.ok ? stash.out.split('\n').filter(Boolean).length : 0,
		head: sha ? { sha, subject, author, date } : null,
		remotes,
		github: gh ? { ...parseGithubRemote(gh.url), remote: gh.name } : null,
		worktreeOf: gitDir && commonDir && gitDir !== commonDir ? dirname(commonDir) : null,
		lastFetchAt,
		error: st.ok ? null : st.err.slice(0, 300),
		at: Date.now(),
	}
}

async function mapLimit(items, n, fn) {
	const out = new Array(items.length)
	let i = 0
	await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]) } }))
	return out
}

/** Toplevel for a path, or null. Cached briefly: workspaces rarely move between repos. */
const topCache = new Map()
async function toplevel(p) {
	const c = topCache.get(p)
	if (c && Date.now() - c.at < 10 * 60_000) return c.top
	let top = null
	try { if (existsSync(p)) { const r = await git(p, ['rev-parse', '--show-toplevel'], 5000); if (r.ok) top = r.out.trim() || null } } catch {}
	topCache.set(p, { top, at: Date.now() })
	return top
}

const GIT_CALLS = {
	/** {paths:[...]} -> {items:[repo facts + inputs]} for every distinct repository. */
	async 'git/status'(args) {
		const paths = [...new Set((Array.isArray(args.paths) ? args.paths : []).filter((p) => typeof p === 'string' && p.length > 0 && p.length < 4096))].slice(0, 400)
		if (gitMissing) return { items: [], git: false }
		const tops = await mapLimit(paths, 6, toplevel)
		const byTop = new Map()
		paths.forEach((p, i) => { const t = tops[i]; if (t) { if (!byTop.has(t)) byTop.set(t, []); byTop.get(t).push(p) } })
		const items = await mapLimit([...byTop.keys()], 4, async (top) => ({ ...(await repoFacts(top)), inputs: byTop.get(top) }))
		return { items, git: !gitMissing }
	},
	/** {path} -> git fetch --prune for that repository (uses this machine's credentials). */
	async 'git/fetch'(args) {
		const top = typeof args.path === 'string' ? await toplevel(args.path) : null
		if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
		const r = await git(top, ['fetch', '--prune', '--quiet'], 90_000)
		if (!r.ok) throw Object.assign(new Error(r.err.trim().slice(0, 500) || 'git fetch failed'), { code: 'git/fetch-failed' })
		return await repoFacts(top)
	},
}
/** A folder-name slug safe on every filesystem (branch names may contain "/" and more). */
function slugify(s, max = 80) {
	const out = String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+|[-.]+$/g, '')
	return (out.slice(0, max).replace(/[-.]+$/, '') || 'worktree')
}

/** The remote that points at GitHub, preferring origin: PR heads are fetched from it. */
async function githubRemote(top) {
	const r = await git(top, ['remote', '-v'])
	const names = []
	for (const line of r.out.split('\n')) {
		const m = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)$/)
		if (m && parseGithubRemote(m[2]) && !names.includes(m[1])) names.push(m[1])
	}
	if (names.includes('origin')) return 'origin'
	return names[0] || 'origin'
}

/**
 * {path, branch, base?, pr?, dir?} -> a fresh git worktree for a new session.
 * - branch: the local branch to check out (created from base, or the PR head when pr is set)
 * - pr: fetch origin pull/<n>/head first, so fork PRs work too
 * - dir: absolute folder (default: <repo parent>/<repo>-wt/<branch slug>)
 */
async function gitWorktree(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const rawPr = args.pr
	const pr = rawPr === undefined || rawPr === null || rawPr === '' ? null : Math.trunc(Number(rawPr))
	if (pr !== null && (!Number.isFinite(pr) || pr < 1 || pr > 99_999_999)) throw Object.assign(new Error('bad pull request number: ' + rawPr), { code: 'git/bad-pr' })
	let branch = typeof args.branch === 'string' ? args.branch.trim() : ''
	if (!branch) branch = pr ? 'pr-' + pr : ''
	if (!branch || branch.length > 200 || branch.startsWith('-') || /[\x00-\x1f\x7f]/.test(branch)) throw Object.assign(new Error('bad branch name: ' + branch), { code: 'git/bad-branch' })
	const chk = await git(top, ['check-ref-format', '--branch', branch], 5000)
	if (!chk.ok) throw Object.assign(new Error('bad branch name: ' + branch), { code: 'git/bad-branch' })
	const baseIn = typeof args.base === 'string' ? args.base.trim() : ''
	if (baseIn.startsWith('-') || /[\x00-\x1f\x7f]/.test(baseIn)) throw Object.assign(new Error('bad base: ' + baseIn), { code: 'git/bad-base' })
	const dirIn = typeof args.dir === 'string' ? args.dir.trim() : ''
	let dir
	if (dirIn) {
		if (!isAbsolute(dirIn) || dirIn.length > 4096) throw Object.assign(new Error('worktree folder must be an absolute path: ' + dirIn), { code: 'git/bad-dir' })
		dir = dirIn.replace(/[\\/]+$/, '')
	} else {
		dir = join(dirname(top), basename(top) + '-wt', slugify(branch))
	}
	const fwd = (p) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
	if (fwd(dir) === fwd(top) || fwd(dir).startsWith(fwd(top) + '/')) throw Object.assign(new Error('worktree folder must be outside the repository: ' + dir), { code: 'git/bad-dir' })
	if (existsSync(dir)) throw Object.assign(new Error('folder already exists: ' + dir), { code: 'git/worktree-exists' })

	const hasBranch = (await git(top, ['show-ref', '--verify', '--quiet', 'refs/heads/' + branch], 5000)).ok
	if (pr !== null && hasBranch) throw Object.assign(new Error('local branch already exists: ' + branch + ' (pick another name for the PR worktree)'), { code: 'git/branch-exists' })
	let from = baseIn
	if (pr !== null) {
		const remote = await githubRemote(top)
		const ref = 'refs/fleet/pr-' + pr
		const fetched = await git(top, ['fetch', '--quiet', remote, 'pull/' + pr + '/head:' + ref], 90_000)
		if (!fetched.ok) throw Object.assign(new Error(fetched.err.trim().slice(0, 500) || 'could not fetch pull request ' + pr), { code: 'git/fetch-failed' })
		from = ref
	} else if (!hasBranch) {
		if (!from) {
			const head = await git(top, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], 5000)
			if (head.ok && head.out.trim()) from = head.out.trim()
		}
		if (!from) from = 'HEAD'
		let resolved = null
		for (const cand of [from, 'origin/' + from, 'refs/heads/' + from]) {
			if (cand.startsWith('-')) continue
			const v = await git(top, ['rev-parse', '--verify', '--quiet', cand + '^{commit}'], 5000)
			if (v.ok && v.out.trim()) { resolved = cand; break }
		}
		if (!resolved) throw Object.assign(new Error('unknown base branch: ' + from), { code: 'git/bad-base' })
		from = resolved
	}
	try { mkdirSync(dirname(dir), { recursive: true }) } catch (e) { throw Object.assign(new Error('cannot create ' + dirname(dir) + ': ' + (e?.message ?? e)), { code: 'git/bad-dir' }) }
	const w = await git(top, hasBranch ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, from], 60_000)
	if (!w.ok) throw Object.assign(new Error(w.err.trim().slice(0, 500) || 'git worktree add failed'), { code: 'git/worktree-failed' })
	return { path: dir, branch, repo: top, base: hasBranch ? branch : from, pr, item: await repoFacts(dir) }
}
GIT_CALLS['git/worktree'] = gitWorktree

function safeSha(s) {
	const v = typeof s === 'string' ? s.trim() : ''
	if (!/^[0-9a-fA-F]{4,40}$/.test(v)) throw Object.assign(new Error('invalid commit sha: ' + s), { code: 'git/bad-sha' })
	return v
}

/** {path, limit?} -> recent commits on the current branch, marking unpushed ones. */
async function gitLog(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const limit = Math.max(1, Math.min(100, Number.isFinite(+args.limit) ? Math.trunc(+args.limit) : 25))
	const [logR, unpR] = await Promise.all([
		git(top, ['log', '-' + limit, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI%x1f%D'], 15_000),
		git(top, ['rev-list', '@{u}..HEAD'], 10_000),
	])
	if (!logR.ok) {
		if (/does not have any commits yet|bad default revision/i.test(logR.err)) return { root: top, hasUpstream: false, commits: [] }
		throw Object.assign(new Error(logR.err.trim().slice(0, 500) || 'git log failed'), { code: 'git/log-failed' })
	}
	const unpushed = new Set(unpR.ok ? unpR.out.split('\n').map((x) => x.trim()).filter(Boolean) : [])
	const hasUpstream = unpR.ok
	const commits = logR.out.split('\n').filter(Boolean).map((line) => {
		const [sha, shortSha, subject, author, date, refs] = line.split('\x1f')
		return { sha, shortSha, subject, author, date, refs: refs || '', unpushed: hasUpstream ? unpushed.has(sha) : false }
	})
	return { root: top, hasUpstream, commits }
}
GIT_CALLS['git/log'] = gitLog

async function gitStage(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const unstage = !!args.unstage
	const files = Array.isArray(args.files) ? args.files.map(safeRelPath).filter(Boolean) : []
	let r
	if (args.all || !files.length) {
		r = unstage ? await git(top, ['reset', 'HEAD'], 30_000) : await git(top, ['add', '-A'], 30_000)
	} else {
		r = unstage ? await git(top, ['reset', 'HEAD', '--', ...files], 30_000) : await git(top, ['add', '--', ...files], 30_000)
	}
	if (!r.ok) throw Object.assign(new Error(r.err.trim().slice(0, 500) || 'git stage failed'), { code: 'git/stage-failed' })
	return { ok: true, item: await repoFacts(top) }
}
GIT_CALLS['git/stage'] = gitStage

async function gitCommit(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const message = typeof args.message === 'string' ? args.message.trim() : ''
	if (!message || message.length > 20_000) throw Object.assign(new Error('commit message is required'), { code: 'git/bad-message' })
	const files = Array.isArray(args.files) ? args.files.map(safeRelPath).filter(Boolean) : []
	if (files.length > 0) {
		const st = await git(top, ['add', '--', ...files], 30_000)
		if (!st.ok) throw Object.assign(new Error(st.err.trim().slice(0, 500) || 'git add failed'), { code: 'git/stage-failed' })
	} else if (args.all) {
		const st = await git(top, ['add', '-A'], 30_000)
		if (!st.ok) throw Object.assign(new Error(st.err.trim().slice(0, 500) || 'git add -A failed'), { code: 'git/stage-failed' })
	}
	const c = await git(top, ['commit', '-m', message], 60_000)
	if (!c.ok) throw Object.assign(new Error((c.err || c.out).trim().slice(0, 600) || 'git commit failed'), { code: 'git/commit-failed' })
	const item = await repoFacts(top)
	return { sha: item.head?.sha || null, subject: item.head?.subject || message.split('\n')[0], out: (c.out || '').trim().slice(0, 1000), item }
}
GIT_CALLS['git/commit'] = gitCommit

async function gitPush(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const facts = await repoFacts(top)
	if (facts.detached || !facts.branch) throw Object.assign(new Error('cannot push from detached HEAD'), { code: 'git/detached' })
	const argv = ['push']
	if (args.forceWithLease) argv.push('--force-with-lease')
	if (!facts.upstream || args.setUpstream) {
		const remote = await githubRemote(top)
		argv.push('-u', remote, facts.branch)
	}
	const r = await git(top, argv, 120_000)
	if (!r.ok) throw Object.assign(new Error((r.err || r.out).trim().slice(0, 600) || 'git push failed'), { code: 'git/push-failed' })
	return { ok: true, out: (r.err || r.out || '').trim().slice(0, 1000), item: await repoFacts(top) }
}
GIT_CALLS['git/push'] = gitPush

async function gitPull(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const argv = args.rebase ? ['pull', '--rebase'] : ['pull', '--ff-only']
	const r = await git(top, argv, 120_000)
	if (!r.ok) throw Object.assign(new Error((r.err || r.out).trim().slice(0, 600) || 'git pull failed'), { code: 'git/pull-failed' })
	return { ok: true, out: (r.out || r.err || '').trim().slice(0, 1000), item: await repoFacts(top) }
}
GIT_CALLS['git/pull'] = gitPull

async function gitWorktreeRemove(args) {
	const raw = typeof args.path === 'string' ? args.path.trim() : ''
	if (!raw || !isAbsolute(raw)) throw Object.assign(new Error('absolute worktree path required'), { code: 'git/bad-dir' })
	const top = await toplevel(raw)
	if (!top) throw Object.assign(new Error('not a git repository: ' + raw), { code: 'git/not-a-repo' })
	const facts = await repoFacts(top)
	if (!facts.worktreeOf) throw Object.assign(new Error('refusing to remove the main repository checkout (not a linked worktree)'), { code: 'git/not-a-worktree' })
	const dirty = (facts.staged || 0) + (facts.unstaged || 0) + (facts.untracked || 0) + (facts.conflicts || 0)
	if (dirty > 0 && !args.force) throw Object.assign(new Error('worktree has ' + dirty + ' uncommitted changes; pass force to remove anyway'), { code: 'git/dirty-worktree' })
	const parent = facts.worktreeOf
	const argv = ['worktree', 'remove', ...(args.force ? ['--force'] : []), top]
	const r = await git(parent, argv, 120_000)
	if (!r.ok) throw Object.assign(new Error((r.err || r.out).trim().slice(0, 600) || 'git worktree remove failed'), { code: 'git/worktree-remove-failed' })
	await git(parent, ['worktree', 'prune'], 30_000)
	let branchDeleted = false
	if (args.deleteBranch && facts.branch && !facts.detached) {
		const bd = await git(parent, ['branch', args.force ? '-D' : '-d', facts.branch], 15_000)
		branchDeleted = bd.ok
	}
	topCache.delete(raw)
	topCache.delete(top)
	return { ok: true, removed: top, parent, branch: facts.branch, branchDeleted }
}
GIT_CALLS['git/worktreeRemove'] = gitWorktreeRemove

const GIT_WRITE_CALLS = new Set(['git/fetch', 'git/worktree', 'git/stage', 'git/commit', 'git/push', 'git/pull', 'git/worktreeRemove'])

// ---------------------------------------------------------------- git diff (file viewer)

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const PATCH_CAP = 3 << 20
const UNTRACKED_CAP = 200
const UNTRACKED_MAX_BYTES = 512 << 10

/** A repository-relative path without '..' segments; null when absent. */
function safeRelPath(f) {
	if (f === undefined || f === null || f === '') return null
	if (typeof f !== 'string' || f.length > 4096 || f.includes('\0')) throw Object.assign(new Error('invalid file path'), { code: 'git/bad-path' })
	const s = f.replace(/\\/g, '/')
	if (isAbsolute(f) || s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.split('/').some((x) => x === '..')) throw Object.assign(new Error('file must be relative to the repository root: ' + f), { code: 'git/bad-path' })
	return s.replace(/^\.\//, '')
}

/** Parse `git diff --numstat -z` (renames: "a\td\t\0old\0new\0"). */
function parseNumstat(out) {
	const map = new Map()
	const parts = out.split('\0')
	for (let i = 0; i < parts.length; i++) {
		const p = parts[i]
		if (!p) continue
		const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(p)
		if (!m) continue
		let path = m[3]
		let oldPath
		if (path === '') { oldPath = parts[++i]; path = parts[++i] }
		const binary = m[1] === '-' && m[2] === '-'
		map.set(path, { additions: binary ? 0 : +m[1], deletions: binary ? 0 : +m[2], binary, oldPath })
	}
	return map
}

/** Parse `git diff --name-status -z` ("M\0path\0", "R100\0old\0new\0"). */
function parseNameStatus(out) {
	const list = []
	const parts = out.split('\0')
	for (let i = 0; i < parts.length; i++) {
		const code = parts[i]
		if (!code) continue
		const s = code[0]
		if (s === 'R' || s === 'C') { const oldPath = parts[++i]; const path = parts[++i]; list.push({ path, oldPath, status: s }) }
		else list.push({ path: parts[++i], status: 'MADTUX'.includes(s) ? (s === 'X' ? 'U' : s) : 'M' })
	}
	return list
}

async function gitDiff(args) {
	const top = typeof args.path === 'string' && args.path ? await toplevel(args.path) : null
	if (!top) throw Object.assign(new Error('not a git repository: ' + args.path), { code: 'git/not-a-repo' })
	const file = safeRelPath(args.file)
	const n = Math.max(0, Math.min(20, Number.isFinite(+args.contextLines) ? Math.trunc(+args.contextLines) : 3))
	const spec = file ? ['--', file] : []
	const BIG = 64 << 20

	if (args.commit) {
		const sha = safeSha(args.commit)
		const [meta, patch, num, ns, br] = await Promise.all([
			git(top, ['show', '-s', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%cI%x1f%b', sha], 15_000),
			git(top, ['show', '--no-color', '--no-ext-diff', '-M', '-U' + n, '--format=', sha, ...spec], 60_000, BIG),
			git(top, ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '--numstat', '-z', sha, ...spec], 60_000, BIG),
			git(top, ['diff-tree', '--root', '--no-commit-id', '-r', '-M', '--name-status', '-z', sha, ...spec], 60_000, BIG),
			git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
		])
		if (!meta.ok) throw Object.assign(new Error(meta.err.trim().slice(0, 500) || 'unknown commit: ' + sha), { code: 'git/bad-sha' })
		const [fullSha, shortSha, subject, author, date, body] = meta.out.split('\x1f')
		const stats = parseNumstat(num.out)
		const files = parseNameStatus(ns.out).map((f) => {
			const s = stats.get(f.path) || { additions: 0, deletions: 0, binary: false }
			const o = { path: f.path, status: f.status, additions: s.additions, deletions: s.deletions, binary: s.binary }
			if (f.oldPath) o.oldPath = f.oldPath
			return o
		})
		let text = patch.out
		let truncated = false
		if (text.length > PATCH_CAP) {
			const cut = text.lastIndexOf('\n', PATCH_CAP)
			text = text.slice(0, cut > 0 ? cut + 1 : PATCH_CAP)
			truncated = true
		}
		return { root: top, branch: br.ok ? br.out.trim() || null : null, head: fullSha, commit: { sha: fullSha, shortSha, subject, author, date, body: (body || '').trim() }, files, stagedFiles: [], patch: text, truncated, untracked: 0 }
	}

	const [head, br] = await Promise.all([
		git(top, ['rev-parse', '--verify', '--quiet', 'HEAD']),
		git(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
	])
	const headSha = head.ok ? head.out.trim() || null : null
	const base = headSha ? 'HEAD' : EMPTY_TREE
	const [patch, num, ns, others, staged] = await Promise.all([
		git(top, ['diff', base, '--no-color', '--no-ext-diff', '-M', '-U' + n, ...spec], 60_000, BIG),
		git(top, ['diff', base, '--no-ext-diff', '-M', '--numstat', '-z', ...spec], 60_000, BIG),
		git(top, ['diff', base, '--no-ext-diff', '-M', '--name-status', '-z', ...spec], 60_000, BIG),
		git(top, ['ls-files', '--others', '--exclude-standard', '-z', ...spec], 30_000, BIG),
		git(top, ['diff', '--cached', '--name-only', '-z', ...spec], 15_000, BIG),
	])
	if (!patch.ok && !patch.out) throw Object.assign(new Error(patch.err.trim().slice(0, 500) || 'git diff failed'), { code: 'git/diff-failed' })
	const stats = parseNumstat(num.out)
	const files = parseNameStatus(ns.out).map((f) => {
		const s = stats.get(f.path) || { additions: 0, deletions: 0, binary: false }
		const o = { path: f.path, status: f.status, additions: s.additions, deletions: s.deletions, binary: s.binary }
		if (f.oldPath) o.oldPath = f.oldPath
		return o
	})
	let text = patch.out
	let truncated = false
	const untrackedAll = others.ok ? others.out.split('\0').filter(Boolean) : []
	for (const u of untrackedAll.slice(0, UNTRACKED_CAP)) {
		const entry = { path: u, status: '?', additions: 0, deletions: 0, binary: false }
		files.push(entry)
		let size = 0
		try { const st = statSync(join(top, u)); if (!st.isFile()) continue; size = st.size } catch { continue }
		if (size > UNTRACKED_MAX_BYTES) { entry.tooLarge = true; continue }
		if (text.length >= PATCH_CAP) { truncated = true; continue }
		const d = await git(top, ['diff', '--no-index', '--no-color', '--no-ext-diff', '-U' + n, '--', '/dev/null', u], 20_000, 4 << 20)
		// --no-index exits 1 when the files differ; that is the normal case here.
		if (!d.out) continue
		if (/^Binary files /m.test(d.out)) { entry.binary = true; continue }
		for (const line of d.out.split('\n')) if (line.startsWith('+') && !line.startsWith('+++')) entry.additions++
		text += (text && !text.endsWith('\n') ? '\n' : '') + d.out
	}
	if (text.length > PATCH_CAP) {
		const cut = text.lastIndexOf('\n', PATCH_CAP)
		text = text.slice(0, cut > 0 ? cut + 1 : PATCH_CAP)
		truncated = true
	}
	const stagedFiles = staged.ok ? staged.out.split('\0').filter(Boolean) : []
	return { root: top, branch: br.ok ? br.out.trim() || null : null, head: headSha, files, stagedFiles, patch: text, truncated, untracked: untrackedAll.length }
}
GIT_CALLS['git/diff'] = gitDiff

// ---------------------------------------------------------------- terminals
// Interactive PTY shells owned by this agent process. They survive browser and hub
// disconnects (and hot runtime swaps: the registry lives on globalThis so a newer
// runtime adopts live terminals). The hub only relays bytes: term/attach streams
// output, term/input and term/resize are fire-and-forget calls.

const TERM_MAX_LIVE = 16
const TERM_RING = 1 << 20
const TERM_KEEP_EXITED_MS = 10 * 60_000
const TREG = (globalThis.__dshFleetTerminals ??= { terms: new Map(), nodePty: undefined, python: undefined, lastBackend: null, hooked: false })
if (!TREG.hooked) {
	TREG.hooked = true
	process.once('exit', () => { for (const t of TREG.terms.values()) try { t.proc?.kill() } catch {} })
	const prune = setInterval(() => {
		const now = Date.now()
		for (const [id, t] of TREG.terms) if (t.exitedAt != null && now - t.exitedAt > TERM_KEEP_EXITED_MS && t.listeners.size === 0) TREG.terms.delete(id)
	}, 60_000)
	prune.unref?.()
}

async function loadNodePty() {
	if (TREG.nodePty !== undefined) return TREG.nodePty
	const bases = [process.argv[1], process.execPath, join(process.cwd(), 'noop.js')].filter(Boolean)
	for (const b of bases.slice()) {
		try {
			const r = createRequire(b)
			for (const pkg of ['@deepseek-ai/dsh-subprocess-local', '@deepseek-ai/dsh-terminal-bash']) {
				try { bases.push(r.resolve(pkg)) } catch {}
				try { bases.push(r.resolve(pkg + '/package.json')) } catch {}
			}
		} catch {}
	}
	for (const b of bases) {
		try { const m = createRequire(b)('node-pty'); if (m && typeof m.spawn === 'function') return (TREG.nodePty = m) } catch {}
	}
	try { const m = await import('node-pty'); const x = m.default ?? m; if (typeof x.spawn === 'function') return (TREG.nodePty = x) } catch {}
	return (TREG.nodePty = null)
}

function findPython() {
	if (TREG.python !== undefined) return TREG.python
	if (platform() === 'win32') return (TREG.python = null)
	for (const d of [...(process.env.PATH ?? '').split(delimiter), '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin']) {
		if (!d) continue
		const p = join(d, 'python3')
		try { if (existsSync(p) && statSync(p).isFile()) return (TREG.python = p) } catch {}
	}
	return (TREG.python = null)
}

// pty.fork()s the shell; relays stdin -> pty and pty -> stdout; resize commands arrive
// on fd 3 as JSON lines {cols,rows}. On exit prints {"code","signal"} on stderr.
const PY_PTY = [
	'import os, sys, pty, select, json, fcntl, termios, struct, signal',
	'argv = json.loads(sys.argv[1]); cols = int(sys.argv[2]); rows = int(sys.argv[3])',
	'def ws(fd, c, r): fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))',
	'pid, fd = pty.fork()',
	'if pid == 0:',
	'    try: ws(0, cols, rows)',
	'    except Exception: pass',
	'    os.execvp(argv[0], argv)',
	'def hup(*a):',
	'    try: os.kill(pid, signal.SIGHUP)',
	'    except Exception: pass',
	'signal.signal(signal.SIGTERM, hup)',
	'signal.signal(signal.SIGHUP, hup)',
	'def wall(f, b):',
	'    while b:',
	'        n = os.write(f, b); b = b[n:]',
	'fds = [0, fd, 3]; buf = b""',
	'while True:',
	'    try: r, _, _ = select.select(fds, [], [])',
	'    except InterruptedError: continue',
	'    if fd in r:',
	'        try: d = os.read(fd, 65536)',
	'        except OSError: d = b""',
	'        if not d: break',
	'        wall(1, d)',
	'    if 0 in r:',
	'        d = os.read(0, 65536)',
	'        if not d: fds.remove(0); hup()',
	'        else:',
	'            try: wall(fd, d)',
	'            except OSError: pass',
	'    if 3 in r:',
	'        d = os.read(3, 4096)',
	'        if not d: fds.remove(3)',
	'        else:',
	'            buf += d',
	'            while b"\\n" in buf:',
	'                line, buf = buf.split(b"\\n", 1)',
	'                try:',
	'                    m = json.loads(line); ws(fd, int(m["cols"]), int(m["rows"])); os.kill(pid, signal.SIGWINCH)',
	'                except Exception: pass',
	'_, st = os.waitpid(pid, 0)',
	'code = os.WEXITSTATUS(st) if os.WIFEXITED(st) else None',
	'sig = os.WTERMSIG(st) if os.WIFSIGNALED(st) else None',
	'sys.stderr.write(json.dumps({"code": code, "signal": sig}) + "\\n"); sys.stderr.flush()',
].join('\n')

const SIGNAMES = { 1: 'SIGHUP', 2: 'SIGINT', 9: 'SIGKILL', 15: 'SIGTERM' }

function spawnNodePty(m, shell, args, o) {
	const p = m.spawn(shell, args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env, encoding: 'utf8' })
	return {
		pid: p.pid,
		write: (s) => p.write(s),
		resize: (c, r) => p.resize(c, r),
		kill: () => { try { p.kill(platform() === 'win32' ? undefined : 'SIGHUP') } catch {} },
		onData: (cb) => p.onData((d) => cb(typeof d === 'string' ? d : Buffer.from(d).toString('utf8'))),
		onExit: (cb) => p.onExit((e) => cb(e?.exitCode ?? null, e?.signal ? (SIGNAMES[e.signal] ?? String(e.signal)) : null)),
	}
}

function spawnPython(py, shell, args, o) {
	const child = spawn(py, ['-c', PY_PTY, JSON.stringify([shell, ...args]), String(o.cols), String(o.rows)], { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
	let errTail = ''
	let exitCb = null
	let dataCb = null
	let exited = false
	const pre = []
	child.stdout.setEncoding('utf8')
	child.stdout.on('data', (d) => { if (dataCb) dataCb(d); else pre.push(d) })
	child.stderr.setEncoding('utf8')
	child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000) })
	child.stdin.on('error', () => {})
	child.stdio[3]?.on?.('error', () => {})
	child.on('error', (e) => { errTail += String(e?.message ?? e) })
	child.on('close', (code, sig) => {
		if (exited) return
		exited = true
		let c = code, s = sig
		const last = errTail.trim().split('\n').pop()
		try { const j = JSON.parse(last); c = j.code; s = j.signal != null ? (SIGNAMES[j.signal] ?? String(j.signal)) : null } catch {
			if (errTail.trim() && dataCb) dataCb('\r\n[fleet terminal helper: ' + errTail.trim().slice(-500).replace(/\n/g, '\r\n') + ']\r\n')
		}
		exitCb?.(c ?? null, s ?? null)
	})
	return {
		pid: child.pid,
		write: (s) => { try { child.stdin.write(s) } catch {} },
		resize: (c, r) => { try { child.stdio[3].write(JSON.stringify({ cols: c, rows: r }) + '\n') } catch {} },
		kill: () => { try { child.kill('SIGTERM') } catch {} },
		onData: (cb) => { dataCb = cb; for (const d of pre.splice(0)) cb(d) },
		onExit: (cb) => { exitCb = cb },
	}
}

function defaultShell() {
	if (platform() === 'win32') {
		for (const c of ['pwsh.exe', 'powershell.exe']) for (const d of (process.env.PATH ?? '').split(delimiter)) { if (d && existsSync(join(d, c))) return join(d, c) }
		return process.env.COMSPEC || 'cmd.exe'
	}
	return process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh'
}

const clampInt = (v, lo, hi, d) => { const n = Math.trunc(Number(v)); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : d }

function termView(t) {
	return { id: t.id, cwd: t.cwd, shell: t.shell, pid: t.pid, cols: t.cols, rows: t.rows, title: t.title, createdAt: t.createdAt, exitedAt: t.exitedAt, exitCode: t.exitCode, signal: t.signal, backend: t.backend }
}

function termGet(id) {
	const t = typeof id === 'string' ? TREG.terms.get(id) : undefined
	if (!t) throw Object.assign(new Error('term/not-found: unknown terminal ' + id), { code: 'term/not-found' })
	return t
}

async function termAvailability() {
	const m = await loadNodePty()
	const py = findPython()
	if (!m && !py) return { available: false, reason: 'no PTY backend: node-pty is not resolvable from the host and python3 is missing' }
	return { available: true, backend: TREG.lastBackend || (m ? 'node-pty' : 'python') }
}

async function termCreate(args) {
	const live = [...TREG.terms.values()].filter((t) => t.exitedAt == null).length
	if (live >= TERM_MAX_LIVE) throw Object.assign(new Error('too many terminals (max ' + TERM_MAX_LIVE + ')'), { code: 'term/limit' })
	const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : homedir()
	let st
	try { st = statSync(cwd) } catch {}
	if (!st || !st.isDirectory()) throw Object.assign(new Error('not a directory: ' + cwd), { code: 'term/bad-cwd' })
	const shell = typeof args.shell === 'string' && args.shell ? args.shell : defaultShell()
	const cols = clampInt(args.cols, 2, 500, 100)
	const rows = clampInt(args.rows, 1, 300, 30)
	const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' }
	const sargs = platform() === 'darwin' && /(bash|zsh|fish)$/.test(shell) ? ['-l'] : []
	const o = { cwd, cols, rows, env }
	let proc = null, backend = null, firstErr = null
	const m = await loadNodePty()
	if (m) { try { proc = spawnNodePty(m, shell, sargs, o); backend = 'node-pty' } catch (e) { firstErr = e } }
	if (!proc) {
		const py = findPython()
		if (py) { proc = spawnPython(py, shell, sargs, o); backend = 'python' }
	}
	if (!proc) throw Object.assign(new Error('cannot start a terminal: ' + (firstErr?.message ?? 'no PTY backend')), { code: 'term/unavailable' })
	TREG.lastBackend = backend
	const t = {
		id: 't_' + Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-6),
		cwd, shell, pid: proc.pid, cols, rows, title: basename(cwd) || basename(shell), createdAt: Date.now(),
		exitedAt: null, exitCode: null, signal: null, backend, proc, chunks: [], size: 0, listeners: new Set(),
	}
	proc.onData((d) => {
		t.chunks.push(d)
		t.size += d.length
		while (t.size > TERM_RING && t.chunks.length > 1) t.size -= t.chunks.shift().length
		if (t.size > TERM_RING) { t.chunks[0] = t.chunks[0].slice(t.size - TERM_RING); t.size = TERM_RING }
		for (const l of t.listeners) try { l.data(d) } catch {}
	})
	proc.onExit((code, sig) => {
		if (t.exitedAt != null) return
		t.exitedAt = Date.now(); t.exitCode = code; t.signal = sig
		for (const l of t.listeners) try { l.exit(code, sig) } catch {}
	})
	TREG.terms.set(t.id, t)
	return termView(t)
}

async function* termAttach(args, signal) {
	const t = termGet(args?.id)
	const q = []
	let wake = null, pending = '', timer = null
	const push = (x) => { q.push(x); const w = wake; wake = null; w?.() }
	const flush = () => { clearTimeout(timer); timer = null; if (pending) { push({ type: 'data', data: pending }); pending = '' } }
	const l = {
		data(d) { pending += d; if (pending.length >= 64 * 1024) flush(); else if (!timer) timer = setTimeout(flush, 8) },
		exit(code, sig) { flush(); push({ type: 'exit', code, signal: sig }) },
	}
	t.listeners.add(l)
	const onAbort = () => { const w = wake; wake = null; w?.() }
	signal?.addEventListener('abort', onAbort, { once: true })
	try {
		yield { type: 'replay', data: t.chunks.join(''), cols: t.cols, rows: t.rows, exited: t.exitedAt != null, exitCode: t.exitCode }
		if (t.exitedAt != null) { yield { type: 'exit', code: t.exitCode, signal: t.signal }; return }
		for (;;) {
			while (q.length) { const x = q.shift(); yield x; if (x.type === 'exit') return }
			if (signal?.aborted) return
			await new Promise((r) => { wake = r })
		}
	} finally {
		t.listeners.delete(l)
		clearTimeout(timer)
		signal?.removeEventListener('abort', onAbort)
	}
}

const TERM_CALLS = {
	async 'term/list'(_args, cfg) {
		const items = [...TREG.terms.values()].map(termView)
		if (cfg.readOnly) return { available: false, reason: 'read-only', items: [] }
		return { ...(await termAvailability()), items }
	},
	'term/create': (args) => termCreate(args),
	'term/input'(args) {
		const t = termGet(args.id)
		if (typeof args.data !== 'string') throw Object.assign(new Error('data must be a string'), { code: 'term/bad-input' })
		if (t.exitedAt == null) t.proc.write(args.data.slice(0, 64 * 1024))
		return { ok: true }
	},
	'term/resize'(args) {
		const t = termGet(args.id)
		const cols = clampInt(args.cols, 2, 500, t.cols), rows = clampInt(args.rows, 1, 300, t.rows)
		if (t.exitedAt == null && (cols !== t.cols || rows !== t.rows)) { t.cols = cols; t.rows = rows; try { t.proc.resize(cols, rows) } catch {} }
		return { ok: true }
	},
	'term/close'(args) {
		const t = termGet(args.id)
		if (t.exitedAt == null) {
			t.proc.kill()
			// Escalate if the shell ignores SIGHUP; drop the entry once nobody watches.
			setTimeout(() => { if (t.exitedAt == null) try { process.kill(t.pid, 'SIGKILL') } catch {} }, 3000).unref?.()
		}
		t.closed = true
		const drop = () => { if (t.listeners.size === 0) TREG.terms.delete(t.id); else setTimeout(drop, 2000).unref?.() }
		setTimeout(drop, t.exitedAt == null ? 500 : 0).unref?.()
		return { ok: true }
	},
}
const TERM_WRITE_CALLS = new Set(['term/create', 'term/input', 'term/resize', 'term/close'])
const TERM_STREAMS = { 'term/attach': termAttach }

// ---------------------------------------------------------------- preview (local dev-server tunnel)
const PREVIEW_MAX_BODY = 16 << 20
const PREVIEW_TIMEOUT_MS = 25_000
const PREVIEW_STRIP_REQ = new Set(['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'accept-encoding', 'x-fleet-request', 'tailscale-user-login', 'tailscale-user-name', 'tailscale-user-profile-pic', 'authorization'])
const PREVIEW_STRIP_RES = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade', 'content-length', 'content-encoding', 'x-frame-options', 'content-security-policy'])

function execShort(cmd, args, timeout = 4000) {
	return new Promise((resolve) => {
		execFile(cmd, args, { timeout, maxBuffer: 2 << 20, windowsHide: true }, (err, stdout) => {
			resolve({ ok: !err, out: String(stdout ?? '') })
		})
	})
}

function terminalPorts() {
	const found = new Map()
	const re = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{4,5})(\/[^\s"'<>)\]]*)?/gi
	for (const t of TREG.terms.values()) {
		if (t.exitedAt != null) continue
		const tail = t.chunks.join('').slice(-32_768).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '')
		for (const m of tail.matchAll(re)) {
			const port = Number(m[1])
			if (port >= 1024 && port <= 65535) found.set(port, { url: m[0], path: m[2] || '/', termId: t.id, cwd: t.cwd })
		}
	}
	return found
}

async function discoverLinuxPorts() {
	const byInode = new Map()
	for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
		let txt = ''
		try { txt = await readFile(f, 'utf8') } catch { continue }
		for (const line of txt.split('\n').slice(1)) {
			const cols = line.trim().split(/\s+/)
			if (cols.length < 10 || cols[3] !== '0A') continue
			const hexPort = cols[1].split(':')[1]
			const port = parseInt(hexPort, 16)
			if (!(port >= 1024 && port <= 65535)) continue
			const inode = cols[9]
			if (!byInode.has(inode)) byInode.set(inode, port)
		}
	}
	const portMap = new Map()
	for (const port of new Set(byInode.values())) portMap.set(port, { port, pid: null, process: null })
	if (byInode.size > 0) {
		try {
			const pids = (await readdir('/proc')).filter((x) => /^\d+$/.test(x))
			for (const pid of pids) {
				let fds
				try { fds = await readdir('/proc/' + pid + '/fd') } catch { continue }
				for (const fd of fds) {
					let target = ''
					try { target = await readlink('/proc/' + pid + '/fd/' + fd) } catch { continue }
					const m = /^socket:\[(\d+)\]$/.exec(target)
					if (!m || !byInode.has(m[1])) continue
					const port = byInode.get(m[1])
					const cur = portMap.get(port)
					if (cur && cur.pid == null) {
						let proc = null
						try {
							const cmd = (await readFile('/proc/' + pid + '/cmdline', 'utf8')).split('\0').filter(Boolean)
							if (cmd.length) proc = (basename(cmd[0]) + (cmd[1] ? ' ' + basename(cmd[1]) : '')).slice(0, 64)
						} catch {}
						if (!proc) try { proc = (await readFile('/proc/' + pid + '/comm', 'utf8')).trim() } catch {}
						cur.pid = Number(pid)
						cur.process = proc
					}
				}
			}
		} catch {}
	}
	return [...portMap.values()]
}

async function discoverMacPorts() {
	const r = await execShort('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'])
	if (!r.ok) return []
	const map = new Map()
	let pid = null, proc = null
	for (const line of r.out.split('\n')) {
		if (line.startsWith('p')) { pid = Number(line.slice(1)) || null; proc = null }
		else if (line.startsWith('c')) proc = line.slice(1).slice(0, 64)
		else if (line.startsWith('n')) {
			const m = /:(\d+)$/.exec(line.slice(1))
			const port = m ? Number(m[1]) : 0
			if (port >= 1024 && port <= 65535 && !map.has(port)) map.set(port, { port, pid, process: proc })
		}
	}
	return [...map.values()]
}

async function discoverWinPorts() {
	const r = await execShort('netstat', ['-ano', '-p', 'TCP'])
	if (!r.ok) return []
	const map = new Map()
	for (const line of r.out.split(/\r?\n/)) {
		const m = /^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line)
		if (!m) continue
		const port = Number(m[1]), pid = Number(m[2])
		if (port >= 1024 && port <= 65535 && !map.has(port)) map.set(port, { port, pid, process: null })
	}
	return [...map.values()]
}

async function previewPorts() {
	const p = platform()
	const raw = p === 'linux' ? await discoverLinuxPorts() : p === 'darwin' ? await discoverMacPorts() : p === 'win32' ? await discoverWinPorts() : []
	const tports = terminalPorts()
	const byPort = new Map()
	for (const x of raw) byPort.set(x.port, x)
	for (const [port, info] of tports) {
		const cur = byPort.get(port) || { port, pid: null, process: null }
		byPort.set(port, { ...cur, fromTerminal: true, path: info.path, cwd: info.cwd })
	}
	const items = [...byPort.values()].sort((a, b) => (b.fromTerminal ? 1 : 0) - (a.fromTerminal ? 1 : 0) || a.port - b.port)
	return { items }
}

function rewritePreviewHtml(htmlText, prefix) {
	const p = prefix.replace(/\/+$/, '')
	let out = htmlText
	out = out.replace(/(\b(?:href|src|action|poster)=["'])\/(?!\/)/gi, (m, pre) => {
		return m.startsWith(pre + p.slice(1) + '/') ? m : pre + p + '/'
	})
	out = out.replace(/(\b(?:from|import)\s*["'])\/(?!\/)/g, (m, pre) => pre + p + '/')
	if (!/<base\b/i.test(out)) {
		if (/<head\b[^>]*>/i.test(out)) out = out.replace(/<head\b[^>]*>/i, (m) => m + '<base href="' + p + '/">')
		else out = '<base href="' + p + '/">' + out
	}
	return out
}

function previewRequestOnce(host, port, method, path, headers, bodyBuf) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host, port, method, path, headers, timeout: PREVIEW_TIMEOUT_MS }, (res) => {
			const chunks = []
			let total = 0
			let tooBig = false
			res.on('data', (c) => {
				total += c.length
				if (total > PREVIEW_MAX_BODY) { tooBig = true; req.destroy(); return }
				chunks.push(c)
			})
			res.on('end', () => {
				if (tooBig) return reject(Object.assign(new Error('preview response exceeds 16 MB'), { code: 'preview/too-large' }))
				resolve({ status: res.statusCode || 502, headers: res.headers, rawHeaders: res.rawHeaders, body: Buffer.concat(chunks) })
			})
			res.on('error', reject)
		})
		req.on('timeout', () => { req.destroy(Object.assign(new Error('local server timed out'), { code: 'preview/timeout' })) })
		req.on('error', reject)
		if (bodyBuf && bodyBuf.length) req.write(bodyBuf)
		req.end()
	})
}

async function previewHttp(args) {
	const port = Math.trunc(Number(args.port))
	if (!Number.isFinite(port) || port < 1024 || port > 65535) throw Object.assign(new Error('port must be between 1024 and 65535'), { code: 'preview/bad-port' })
	const method = String(args.method || 'GET').toUpperCase()
	if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) throw Object.assign(new Error('unsupported method: ' + method), { code: 'preview/bad-method' })
	let path = typeof args.path === 'string' && args.path ? args.path : '/'
	if (!path.startsWith('/')) path = '/' + path
	const reqHeaders = { host: '127.0.0.1:' + port, 'accept-encoding': 'identity' }
	if (Array.isArray(args.headers)) {
		for (const pair of args.headers) {
			if (!Array.isArray(pair) || pair.length < 2) continue
			const k = String(pair[0] || '').toLowerCase().trim()
			if (!k || PREVIEW_STRIP_REQ.has(k)) continue
			reqHeaders[k] = String(pair[1] ?? '')
		}
	}
	const bodyBuf = typeof args.bodyBase64 === 'string' && args.bodyBase64 ? Buffer.from(args.bodyBase64, 'base64') : null
	if (bodyBuf && bodyBuf.length) reqHeaders['content-length'] = String(bodyBuf.length)

	let res
	try {
		res = await previewRequestOnce('127.0.0.1', port, method, path, reqHeaders, bodyBuf)
	} catch (e) {
		if (e && (e.code === 'ECONNREFUSED' || e.code === 'EHOSTUNREACH')) {
			try { res = await previewRequestOnce('::1', port, method, path, reqHeaders, bodyBuf) }
			catch (e2) { throw Object.assign(new Error('nothing listening on localhost:' + port + ' (' + (e2?.code || e2?.message || 'refused') + ')'), { code: 'preview/refused' }) }
		} else {
			throw Object.assign(new Error(String(e?.message ?? e)), { code: e?.code ?? 'preview/error' })
		}
	}

	const prefix = typeof args.prefix === 'string' && args.prefix.startsWith('/preview/') ? args.prefix.replace(/\/+$/, '') : ''
	const outHeaders = []
	let contentType = ''
	for (let i = 0; i < (res.rawHeaders?.length || 0); i += 2) {
		const k = res.rawHeaders[i]
		let v = res.rawHeaders[i + 1]
		const kl = k.toLowerCase()
		if (PREVIEW_STRIP_RES.has(kl)) continue
		if (kl === 'content-type') contentType = v
		if (kl === 'location' && prefix) {
			const lm = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d+)(\/.*)?$/i.exec(v)
			if (lm && Number(lm[1]) === port) v = prefix + (lm[2] || '/')
			else if (v.startsWith('/') && !v.startsWith('//') && !v.startsWith(prefix + '/')) v = prefix + v
		}
		outHeaders.push([k, v])
	}
	let body = res.body
	if (prefix && args.rewrite !== false && /^text\/html\b/i.test(contentType) && body.length < 4 << 20) {
		body = Buffer.from(rewritePreviewHtml(body.toString('utf8'), prefix), 'utf8')
	}
	return { status: res.status, headers: outHeaders, bodyBase64: body.toString('base64') }
}

const PREVIEW_CALLS = {
	'preview/ports': () => previewPorts(),
	'preview/http': (args) => previewHttp(args),
}

// ---------------------------------------------------------------- directoryPicker fallback (for DSH Desktop)
// DSH Desktop composes directoryPicker with 'native' (OS dialog) instead of 'browse',
// so directoryPicker/list rejects over Remote RPC. Provide a matching local folder lister
// (with Windows drive-root support) whenever the host picker declines.

const DIR_ENTRY_CAP = 500

async function localDirectoryList(args = {}) {
	const home = homedir()
	const win = platform() === 'win32'
	const rawIn = typeof args.path === 'string' ? args.path.trim() : ''
	if (win && rawIn === '__drives__') {
		const entries = []
		for (let c = 65; c <= 90; c++) {
			const d = String.fromCharCode(c) + ':\\'
			try { if (existsSync(d)) entries.push({ name: d, path: d, hidden: false }) } catch {}
		}
		return { path: '__drives__', home, crumbs: [{ name: 'Drives', path: '__drives__', hidden: false }], entries, truncated: false }
	}
	let target = rawIn || home
	if (target.startsWith('~/') || target === '~') target = target === '~' ? home : join(home, target.slice(2))
	if (win && /^[A-Za-z]:$/.test(target)) target += '\\'
	let st
	try { st = statSync(target) } catch { throw Object.assign(new Error('folder not found: ' + target), { code: 'dir/not-found' }) }
	if (!st.isDirectory()) target = dirname(target)
	const dirents = await readdir(target, { withFileTypes: true })
	const entries = []
	let truncated = false
	for (const d of dirents) {
		let isDir = d.isDirectory()
		if (!isDir && d.isSymbolicLink()) {
			try { isDir = statSync(join(target, d.name)).isDirectory() } catch {}
		}
		if (!isDir) continue
		if (entries.length >= DIR_ENTRY_CAP) { truncated = true; break }
		entries.push({ name: d.name, path: join(target, d.name), hidden: d.name.startsWith('.') })
	}
	entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }))
	const crumbs = []
	if (win) {
		crumbs.push({ name: 'Drives', path: '__drives__', hidden: false })
		const m = /^([A-Za-z]:)[\\/]?(.*)$/.exec(target)
		if (m) {
			const root = m[1] + '\\'
			crumbs.push({ name: root, path: root, hidden: false })
			let acc = root
			for (const seg of m[2].split(/[\\/]+/).filter(Boolean)) {
				acc = join(acc, seg)
				crumbs.push({ name: seg, path: acc, hidden: seg.startsWith('.') })
			}
		}
	} else {
		crumbs.push({ name: '/', path: '/', hidden: false })
		let acc = '/'
		for (const seg of target.split('/').filter(Boolean)) {
			acc = join(acc, seg)
			crumbs.push({ name: seg, path: acc, hidden: seg.startsWith('.') })
		}
	}
	return { path: target, home, crumbs, entries, truncated }
}

function localDirectoryCreate(args = {}) {
	const parent = typeof args.parentPath === 'string' ? args.parentPath.trim() : typeof args.path === 'string' ? args.path.trim() : ''
	const name = typeof args.name === 'string' ? args.name.trim() : ''
	const full = name && parent ? join(parent, name) : parent
	if (!full || !isAbsolute(full) || full.includes('..')) throw Object.assign(new Error('invalid directory path'), { code: 'dir/bad-path' })
	mkdirSync(full, { recursive: true })
	return { path: full }
}

/** For tests only. */
export const __internals = { GIT_CALLS, TERM_CALLS, TERM_STREAMS, PREVIEW_CALLS, rewritePreviewHtml, localDirectoryList }

const dshHome = () => process.env.DSH_HOME || join(homedir(), '.dsh')

/** An uplink that ends immediately (the fleet never sends uplink items). */
async function* emptyUplink() {}

function detectDsh() {
	const out = { version: 'unknown', surface: process.versions.electron ? 'desktop' : 'web' }
	if (process.versions.electron) out.electron = process.versions.electron
	const starts = [process.argv[1], process.execPath].filter(Boolean)
	for (const start of starts) {
		let dir = dirname(start)
		for (let i = 0; i < 6; i++) {
			const pj = join(dir, 'package.json')
			try {
				if (existsSync(pj)) {
					const j = JSON.parse(readFileSync(pj, 'utf8'))
					if (typeof j.name === 'string' && /dsh/.test(j.name) && j.version) {
						out.version = j.version
						out.package = j.name
						return out
					}
				}
			} catch {}
			const up = dirname(dir)
			if (up === dir) break
			dir = up
		}
	}
	return out
}

// ---------------------------------------------------------------- local FTS5 session search
// DSH >= 0.1.5 ships session-query-sqlite with openAt: 'never' by default, so host
// session/search throws 'session search is disabled'. When that happens, we index
// only human conversation text (titles, user prompts, assistant replies — skipping
// huge tool outputs/images) into $DSH_HOME/fleet/search.sqlite using Node's built-in
// node:sqlite FTS5. Incremental by (mtime, size), ~10-20 MB for 1,000 sessions.

const ZSTD_MAGIC = 0xFD2FB528
const LOG_PRIORITY = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd', 'session.jsonl']
const MAX_INDEXED_CHARS = 200_000

export function scanZstdFrames(buffer) {
	const frames = []
	let offset = 0
	while (offset < buffer.length) {
		const start = offset
		if (buffer.length - offset < 4) break
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break
		offset += 4
		if (offset === buffer.length) break
		const desc = buffer.readUInt8(offset++)
		if ((desc & 0x18) !== 0) break
		const csf = desc >>> 6, ss = (desc & 0x20) !== 0, chk = (desc & 0x04) !== 0, df = desc & 0x03
		const rem = (ss ? 0 : 1) + (df === 3 ? 4 : df) + (csf === 0 ? (ss ? 1 : 0) : 1 << csf)
		if (buffer.length - offset < rem) break
		offset += rem
		let ok = true
		for (;;) {
			if (buffer.length - offset < 3) { ok = false; break }
			const bh = buffer.readUIntLE(offset, 3)
			offset += 3
			const last = (bh & 1) !== 0, bt = (bh >>> 1) & 0x03, bs = bh >>> 3
			if (bt === 3) { ok = false; break }
			const pb = bt === 1 ? 1 : bs
			if (buffer.length - offset < pb) { ok = false; break }
			offset += pb
			if (last) break
		}
		if (!ok) break
		if (chk) { if (buffer.length - offset < 4) break; offset += 4 }
		frames.push({ start, end: offset })
	}
	return frames
}

function decodeSessionFile(filePath) {
	const raw = readFileSync(filePath)
	if (!filePath.endsWith('.zstd')) return raw.toString('utf8')
	const frames = scanZstdFrames(raw)
	const chunks = []
	for (const { start, end } of frames) {
		try { chunks.push(zstdDecompressSync(raw.subarray(start, end)).toString('utf8')) } catch {}
	}
	return chunks.join('')
}

function extractTextParts(content) {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	const out = []
	for (const p of content) {
		if (!p) continue
		if (typeof p === 'string') { out.push(p); continue }
		if (p.type === 'text' && typeof p.text === 'string') out.push(p.text)
	}
	return out.join('\n')
}

function stripReminders(s) {
	return s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ').replace(/\s+/g, ' ').trim()
}

export function extractSessionMessages(filePath) {
	const txt = decodeSessionFile(filePath)
	let sessionId = null, title = '', cwd = '', updatedAt = 0
	const messages = []
	for (const line of txt.split('\n')) {
		if (!line || line.length < 16) continue
		if (!line.includes('"user/message"') && !line.includes('"assistant/message"') && !line.includes('"session/title"') && !line.includes('"type":"session"')) continue
		let j
		try { j = JSON.parse(line) } catch { continue }
		if (typeof j.time === 'number' && j.time > updatedAt) updatedAt = j.time
		if (j.type === 'session') {
			if (j.id) sessionId = String(j.id)
			if (j.cwd) cwd = String(j.cwd)
			if (typeof j.createdAt === 'number' && j.createdAt > updatedAt) updatedAt = j.createdAt
		} else if (j.type === 'session/title') {
			const t = j.data?.title ?? j.title
			if (typeof t === 'string' && t.trim()) title = t.trim()
		} else if (j.type === 'user/message') {
			const raw = extractTextParts(j.data?.content ?? j.data?.message?.content ?? j.content)
			const clean = stripReminders(raw)
			if (clean) messages.push({ role: 'user', seq: j.seq ?? 0, time: j.time ?? 0, text: clean })
		} else if (j.type === 'assistant/message') {
			const raw = extractTextParts(j.data?.message?.content ?? j.data?.content ?? j.content)
			const clean = stripReminders(raw)
			if (clean) messages.push({ role: 'assistant', seq: j.seq ?? 0, time: j.time ?? 0, text: clean })
		}
	}
	let body = messages.map((m) => m.text).join('\n')
	if (body.length > MAX_INDEXED_CHARS) {
		body = body.slice(0, 60_000) + '\n…\n' + body.slice(-(MAX_INDEXED_CHARS - 60_000))
	}
	return { sessionId, title, cwd, updatedAt, body, messages }
}

export function buildFtsQuery(raw) {
	const tokens = String(raw || '').trim().split(/\s+/).map((t) => t.replace(/["'*():^]/g, '').trim()).filter(Boolean)
	if (!tokens.length) return ''
	return tokens.map((t) => '"' + t + '"*').join(' ')
}

function discoverSessionFiles(home) {
	const root = join(home, 'sessions')
	if (!existsSync(root)) return []
	const found = new Map()
	const inspectDir = (dir, fallbackId) => {
		for (const name of LOG_PRIORITY) {
			const p = join(dir, name)
			if (!existsSync(p)) continue
			try {
				const st = statSync(p)
				if (!st.isFile() || st.size === 0) continue
				found.set(fallbackId, { sessionId: fallbackId, filePath: p, mtimeMs: Math.floor(st.mtimeMs), size: st.size })
				return true
			} catch {}
		}
		return false
	}
	try {
		for (const e1 of readdirSync(root, { withFileTypes: true })) {
			if (!e1.isDirectory()) continue
			const d1 = join(root, e1.name)
			if (inspectDir(d1, e1.name)) continue
			try {
				for (const e2 of readdirSync(d1, { withFileTypes: true })) {
					if (e2.isDirectory()) inspectDir(join(d1, e2.name), e2.name)
				}
			} catch {}
		}
	} catch {}
	return [...found.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)
}

let searchDb = null
let searchDbPath = null
let syncInFlight = null
let bgWarmupTimer = null

async function openSearchDb(home) {
	const dir = join(home, 'fleet')
	const dbPath = join(dir, 'search.sqlite')
	if (searchDb && searchDbPath === dbPath) return searchDb
	try { mkdirSync(dir, { recursive: true }) } catch {}
	const { DatabaseSync } = await import('node:sqlite')
	const db = new DatabaseSync(dbPath)
	db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
	db.exec('CREATE TABLE IF NOT EXISTS meta (session_id TEXT PRIMARY KEY, file_path TEXT NOT NULL, mtime_ms INTEGER NOT NULL, size INTEGER NOT NULL, title TEXT, cwd TEXT, updated_at INTEGER NOT NULL)')
	db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(session_id UNINDEXED, title, body, tokenize='unicode61')")
	searchDb = db
	searchDbPath = dbPath
	return db
}

async function syncSearchIndex(home, { budgetMs = 3500 } = {}) {
	if (syncInFlight) return syncInFlight
	syncInFlight = (async () => {
		const db = await openSearchDb(home)
		const files = discoverSessionFiles(home)
		const existing = new Map()
		for (const row of db.prepare('SELECT session_id, file_path, mtime_ms, size FROM meta').all()) {
			existing.set(row.session_id, row)
		}
		const seen = new Set()
		const delFts = db.prepare('DELETE FROM fts WHERE session_id = ?')
		const insFts = db.prepare('INSERT INTO fts (session_id, title, body) VALUES (?, ?, ?)')
		const upMeta = db.prepare('INSERT OR REPLACE INTO meta (session_id, file_path, mtime_ms, size, title, cwd, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
		const delMeta = db.prepare('DELETE FROM meta WHERE session_id = ?')
		const t0 = performance.now()
		let indexed = 0
		let pending = 0
		for (const f of files) {
			seen.add(f.sessionId)
			const cur = existing.get(f.sessionId)
			if (cur && cur.file_path === f.filePath && cur.mtime_ms === f.mtimeMs && cur.size === f.size) continue
			if (performance.now() - t0 >= budgetMs) { pending++; continue }
			try {
				const ex = extractSessionMessages(f.filePath)
				const sid = ex.sessionId || f.sessionId
				seen.add(sid)
				delFts.run(sid)
				insFts.run(sid, ex.title || '', ex.body || '')
				upMeta.run(sid, f.filePath, f.mtimeMs, f.size, ex.title || '', ex.cwd || '', ex.updatedAt || f.mtimeMs)
				indexed++
				if (indexed % 6 === 0) await new Promise((r) => setImmediate(r))
			} catch {}
		}
		if (pending === 0) {
			for (const sid of existing.keys()) {
				if (!seen.has(sid)) { delFts.run(sid); delMeta.run(sid) }
			}
		}
		return { indexed, pending, total: files.length }
	})().finally(() => { syncInFlight = null })
	return syncInFlight
}

function scheduleBackgroundWarmup(home) {
	if (bgWarmupTimer) return
	bgWarmupTimer = setTimeout(async () => {
		bgWarmupTimer = null
		try {
			const st = await syncSearchIndex(home, { budgetMs: 1200 })
			if (st.pending > 0) scheduleBackgroundWarmup(home)
		} catch {}
	}, 1500)
	if (bgWarmupTimer.unref) bgWarmupTimer.unref()
}

export async function localSessionSearch(home, query, { limit = 25, sessionId = null } = {}) {
	const q = String(query || '').trim()
	if (!q) return { items: [] }
	if (sessionId) {
		const files = discoverSessionFiles(home)
		const target = files.find((f) => f.sessionId === sessionId)
		if (!target) return { items: [] }
		const ex = extractSessionMessages(target.filePath)
		const tokens = q.toLowerCase().split(/\s+/).filter(Boolean)
		const items = []
		for (const m of ex.messages) {
			const low = m.text.toLowerCase()
			if (!tokens.every((tok) => low.includes(tok))) continue
			const idx = low.indexOf(tokens[0])
			const start = Math.max(0, idx - 60)
			const end = Math.min(m.text.length, idx + 140)
			const snippet = (start > 0 ? '…' : '') + m.text.slice(start, end) + (end < m.text.length ? '…' : '')
			items.push({ sessionId, seq: m.seq, role: m.role, time: m.time, snippet })
			if (items.length >= limit) break
		}
		return { items }
	}
	const db0 = await openSearchDb(home)
	const countRow = db0.prepare('SELECT COUNT(*) AS n FROM meta').get()
	const budgetMs = (countRow && countRow.n >= 20) ? 250 : 2500
	const st = await syncSearchIndex(home, { budgetMs })
	if (st.pending > 0) scheduleBackgroundWarmup(home)
	const ftsQ = buildFtsQuery(q)
	if (!ftsQ) return { items: [] }
	const db = await openSearchDb(home)
	const rows = db.prepare("SELECT f.session_id AS sessionId, m.title AS title, m.cwd AS cwd, m.updated_at AS updatedAt, snippet(fts, -1, '', '', '…', 24) AS snippet, bm25(fts, 0.0, 4.0, 1.0) AS score FROM fts f LEFT JOIN meta m ON m.session_id = f.session_id WHERE fts MATCH ? ORDER BY score ASC, m.updated_at DESC LIMIT ?").all(ftsQ, Math.max(1, Math.min(Number(limit) || 25, 50)))
	return {
		items: rows.map((r) => ({
			sessionId: r.sessionId,
			snippet: (r.snippet || '').replace(/\s+/g, ' ').trim(),
			title: r.title || '',
			cwd: r.cwd || '',
			updatedAt: r.updatedAt || 0,
		})),
		indexing: st.pending > 0,
	}
}

export async function apply(ctx, config = {}, host = {}) {
	const logPath = join(dshHome(), 'fleet-agent.log')
	const log = host.log ?? ((...a) => appendFile(logPath, new Date().toISOString() + ' ' + a.map(String).join(' ') + '\n').catch(() => {}))
	const version = host.version || AGENT_VERSION

	let fileCfg = {}
	try { fileCfg = JSON.parse(await readFile(join(dshHome(), 'fleet-agent.json'), 'utf8')) } catch {}
	const cfg = { ...fileCfg, ...Object.fromEntries(Object.entries(config ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) }
	if (!cfg.hubUrl || !cfg.token) {
		log('not configured: need hubUrl and token in row config or', join(dshHome(), 'fleet-agent.json'))
		return
	}
	if (typeof WebSocket !== 'function') {
		log('this runtime has no global WebSocket; fleet agent disabled')
		return
	}

	const handler = ctx.connection.createSharedFetchHandler('/api')
	const gateway = ctx.typertGateway
	// DSH >= 0.2 routes every Remote call through an explicit caller identity (a
	// Peer). Older hosts take none. The fleet acts as the host's owner, the same
	// principal the host's own browser/Electron UI uses, with interaction rights so
	// approvals and questions can be answered.
	const peerApi = typeof ctx.connection.createPeer === 'function'
	let peer = null
	const getPeer = () => {
		if (!peerApi) return undefined
		if (peer === null || peer.signal?.aborted) peer = ctx.connection.createPeer({ principal: { kind: 'owner' }, interactions: 'answer' })
		return peer
	}
	const resetPeer = () => {
		const p = peer
		peer = null
		if (p) p.dispose?.().catch?.(() => {})
	}
	const dsh = detectDsh()
	const allowCalls = new Set([...CALLS_READ, ...(cfg.readOnly ? [] : CALLS_WRITE)])

	let disposed = false
	let ws = null
	let backoff = 1000
	let timer = null
	let statsTimer = null
	let rejected = false
	const streams = new Map()

	const cursorCalls = Object.keys(CURSOR_CALLS).filter((m) => !cfg.readOnly || !CURSOR_WRITE_CALLS.has(m))
	const cursorStreams = cfg.readOnly || cfg.cursor === false ? [] : Object.keys(CURSOR_STREAMS)
	const gitCalls = cfg.git === false ? [] : Object.keys(GIT_CALLS).filter((m) => !cfg.readOnly || !GIT_WRITE_CALLS.has(m))
	// Terminals: off with terminal:false; a read-only machine gets no shell (term/list still answers).
	const termCalls = cfg.terminal === false ? [] : Object.keys(TERM_CALLS).filter((m) => !cfg.readOnly || !TERM_WRITE_CALLS.has(m))
	const termStreams = cfg.terminal === false || cfg.readOnly ? [] : Object.keys(TERM_STREAMS)
	const previewCalls = cfg.preview === false ? [] : Object.keys(PREVIEW_CALLS)
	const harnessCalls = cfg.harnesses === false ? [] : Object.keys(HARNESS_CALLS).filter((m) => !cfg.readOnly || !HARNESS_WRITE_CALLS.has(m))
	const harnessStreams = cfg.harnesses === false || cfg.readOnly ? [] : Object.keys(HARNESS_STREAMS)
	const capabilities = () => ({ calls: [...allowCalls, ...(cfg.cursor === false ? [] : cursorCalls), ...gitCalls, ...termCalls, ...previewCalls, ...harnessCalls], streams: [...STREAMS, ...cursorStreams, ...termStreams, ...harnessStreams], peer: !!peerApi, update: 1 })
	const isGitCall = (m) => gitCalls.includes(m)
	const isTermCall = (m) => termCalls.includes(m)
	const isTermStream = (e) => termStreams.includes(e)
	const isPreviewCall = (m) => previewCalls.includes(m)
	const isHarnessCall = (m) => harnessCalls.includes(m)
	const isHarnessStream = (e) => harnessStreams.includes(e)
	let searchBusy = false
	const isCursorCall = (m) => cfg.cursor !== false && Object.hasOwn(CURSOR_CALLS, m) && (!cfg.readOnly || !CURSOR_WRITE_CALLS.has(m))
	const isCursorStream = (e) => cursorStreams.includes(e)
	const hostInfo = () => ({
		hostname: hostname(), platform: platform(), arch: arch(), osRelease: release(),
		node: process.versions.node, pid: process.pid, home: homedir(), dshHome: dshHome(),
		cwd: process.cwd(), dsh, agentVersion: version, readOnly: !!cfg.readOnly,
	})
	const stats = () => ({ load: loadavg(), mem: { total: totalmem(), free: freemem(), rss: process.memoryUsage().rss }, uptime: uptime(), procUptime: process.uptime() })

	/** Send one header, with an optional pre-serialized or serializable body. */
	const send = (header, body) => {
		if (!ws || ws.readyState !== 1) return false
		if (ws.bufferedAmount > 64 * 1024 * 1024) { log('hub backpressure: dropping link'); try { ws.close(4000, 'backpressure') } catch {} return false }
		let text = JSON.stringify(header)
		if (body !== undefined) text += '\n' + (typeof body === 'string' ? body : JSON.stringify(body))
		ws.send(text)
		return true
	}

	/** Decode a multipart bridge response into one JSON envelope with base64 bytes inline. */
	async function inlineMultipart(res) {
		const form = await res.formData()
		const meta = form.get('metadata')
		const envelope = JSON.parse(typeof meta === 'string' ? meta : await meta.text())
		const atts = Array.isArray(envelope.attachments) ? envelope.attachments : []
		delete envelope.attachments
		for (const a of atts) {
			const part = form.get(a.part)
			if (!part || typeof part === 'string' || !Array.isArray(a.path) || !a.path.length) continue
			const b64 = Buffer.from(await part.arrayBuffer()).toString('base64')
			// path is relative to the call result: ['value','data'] or ['data']
			let node = envelope.result
			const keys = a.path[0] === 'value' || node?.value === undefined ? [...a.path] : ['value', ...a.path]
			for (let i = 0; i < keys.length - 1 && node != null; i++) node = node[keys[i]]
			if (node != null && typeof node === 'object') node[keys[keys.length - 1]] = b64
		}
		return envelope
	}

	async function call(method, payload) {
		const request = new Request('http://fleet-agent.invalid/api/' + method, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ type: 'client-request', rpcId: 'fleet-' + Math.random().toString(36).slice(2), method, payload }),
		})
		const res = peerApi ? await handler.fetch(request, getPeer()) : await handler.fetch(request)
		// Successful bridge responses are {type:'server-response', rpcId, result:{ok,value|error}}.
		// DSH >= 0.2 returns binary values (workspaceFiles/readBytes) as multipart/form-data:
		// a "metadata" part with the envelope plus {attachments:[{path, codec:'bytes', part}]}
		// and one raw part per attachment. The hub link is JSON, so put the bytes back inline
		// as base64 at their path (the 0.1.x wire shape the UI already reads).
		let envelope
		let text = ''
		if (/multipart\/form-data/i.test(res.headers.get('content-type') || '')) {
			try { envelope = await inlineMultipart(res) } catch (e) { text = 'multipart decode failed: ' + String(e?.message ?? e) }
		} else {
			text = await res.text()
			try { envelope = JSON.parse(text) } catch {}
		}
		const result = envelope?.result
		if (res.status === 200 && result && typeof result.ok === 'boolean') {
			return result.ok
				? { status: 200, ok: true, body: result.value === undefined ? 'null' : JSON.stringify(result.value) }
				: { status: 200, ok: false, body: JSON.stringify(result.error ?? { code: 'unknown', message: 'unknown failure' }) }
		}
		return { status: res.status, ok: false, body: JSON.stringify({ code: 'http/' + res.status, message: text.slice(0, 500) }) }
	}

	async function onMessage(msg, payload) {
		if (msg.t === 'call' && isGitCall(msg.method)) {
			try { const v = await GIT_CALLS[msg.method](payload?.args ?? {}); send({ t: 'reply', id: msg.id, status: 200, ok: true }, v ?? null) }
			catch (e) { send({ t: 'reply', id: msg.id, status: 200, ok: false }, { code: e?.code ?? 'git/error', message: String(e?.message ?? e) }) }
		} else if (msg.t === 'call' && isTermCall(msg.method)) {
			try { const v = await TERM_CALLS[msg.method](payload?.args ?? {}, cfg); send({ t: 'reply', id: msg.id, status: 200, ok: true }, v ?? null) }
			catch (e) { send({ t: 'reply', id: msg.id, status: 200, ok: false }, { code: e?.code ?? 'term/error', message: String(e?.message ?? e) }) }
		} else if (msg.t === 'call' && isHarnessCall(msg.method)) {
			try { const v = await HARNESS_CALLS[msg.method](payload?.args ?? {}); send({ t: 'reply', id: msg.id, status: 200, ok: true }, v ?? null) }
			catch (e) { send({ t: 'reply', id: msg.id, status: 200, ok: false }, { code: e?.code ?? 'harness/error', message: String(e?.message ?? e) }) }
		} else if (msg.t === 'call' && isPreviewCall(msg.method)) {
			try { const v = await PREVIEW_CALLS[msg.method](payload?.args ?? {}); send({ t: 'reply', id: msg.id, status: 200, ok: true }, v ?? null) }
			catch (e) { send({ t: 'reply', id: msg.id, status: 200, ok: false }, { code: e?.code ?? 'preview/error', message: String(e?.message ?? e) }) }
		} else if (msg.t === 'call' && isCursorCall(msg.method)) {
			try { const v = await CURSOR_CALLS[msg.method](payload?.args ?? {}); send({ t: 'reply', id: msg.id, status: 200, ok: true }, v ?? null) }
			catch (e) { send({ t: 'reply', id: msg.id, status: 200, ok: false }, { code: e?.code ?? 'cursor/error', message: String(e?.message ?? e) }) }
		} else if (msg.t === 'call') {
			if (!allowCalls.has(msg.method)) return send({ t: 'reply', id: msg.id, status: 403, ok: false }, { code: 'fleet/forbidden', message: 'endpoint not allowed by fleet agent: ' + msg.method })
			if (msg.method === 'session/search') {
				if (searchBusy) return send({ t: 'reply', id: msg.id, status: 429, ok: false }, { code: 'fleet/search-busy', message: 'another search is already running on this machine' })
				searchBusy = true
			}
			try {
				const a = payload?.args ?? {}
				if (msg.method === 'directoryPicker/list' && a.path === '__drives__') {
					const v = await localDirectoryList(a)
					return send({ t: 'reply', id: msg.id, status: 200, ok: true }, v)
				}
				if (msg.method === 'session/search' && a.request?.sessionId) {
					const v = await localSessionSearch(dshHome(), a.request.query || '', { limit: a.request.limit || 40, sessionId: a.request.sessionId })
					return send({ t: 'reply', id: msg.id, status: 200, ok: true }, v)
				}
				const r = await call(msg.method, payload ?? { args: {} })
				if (!r.ok && (msg.method === 'directoryPicker/list' || msg.method === 'directoryPicker/createDirectory') && /browse capability|serves "native"/i.test(r.body || '')) {
					const v = msg.method === 'directoryPicker/list' ? await localDirectoryList(a) : localDirectoryCreate(a)
					return send({ t: 'reply', id: msg.id, status: 200, ok: true }, v)
				}
				if (!r.ok && msg.method === 'session/search' && /search is disabled|openAt/i.test(r.body || '')) {
					const v = await localSessionSearch(dshHome(), a.request?.query || '', { limit: a.request?.limit || 25 })
					return send({ t: 'reply', id: msg.id, status: 200, ok: true }, v)
				}
				send({ t: 'reply', id: msg.id, status: r.status, ok: r.ok }, r.body)
			}
			catch (e) { send({ t: 'reply', id: msg.id, status: 500, ok: false }, { code: e?.code ?? 'fleet/agent-error', message: String(e?.message ?? e) }) }
			finally { if (msg.method === 'session/search') searchBusy = false }
		} else if (msg.t === 'open' && (isCursorStream(msg.endpoint) || isTermStream(msg.endpoint) || isHarnessStream(msg.endpoint))) {
			const ac = new AbortController()
			streams.set(msg.id, ac)
			const gen = isHarnessStream(msg.endpoint) ? HARNESS_STREAMS[msg.endpoint] : isTermStream(msg.endpoint) ? TERM_STREAMS[msg.endpoint] : CURSOR_STREAMS[msg.endpoint]
			;(async () => {
				try {
					for await (const data of gen(payload?.args ?? {}, ac.signal)) { if (ac.signal.aborted) break; send({ t: 'frame', id: msg.id }, data) }
					send({ t: 'end', id: msg.id })
				} catch (e) {
					if (!ac.signal.aborted) send({ t: 'end', id: msg.id, error: String(e?.message ?? e), code: e?.code ?? (isTermStream(msg.endpoint) ? 'term/error' : 'cursor/error') })
				} finally { streams.delete(msg.id) }
			})()
		} else if (msg.t === 'open') {
			if (!STREAMS.has(msg.endpoint)) return send({ t: 'end', id: msg.id, error: 'stream not allowed by fleet agent: ' + msg.endpoint, code: 'fleet/forbidden' })
			const ac = new AbortController()
			streams.set(msg.id, ac)
			;(async () => {
				try {
					// 0.1.x: open(endpoint, payload, signal); >= 0.2: open(endpoint, payload, uplink, peer, signal).
					const it = peerApi
						? await gateway.wireStream.open(msg.endpoint, payload ?? { args: {} }, emptyUplink(), getPeer(), ac.signal)
						: await gateway.wireStream.open(msg.endpoint, payload ?? { args: {} }, ac.signal)
					for await (const data of it) { if (ac.signal.aborted) break; send({ t: 'frame', id: msg.id }, data) }
					send({ t: 'end', id: msg.id })
				} catch (e) {
					if (!ac.signal.aborted) {
						let f
						try { f = gateway.wireStream.failure(e) } catch {}
						send({ t: 'end', id: msg.id, error: f?.message ?? String(e?.message ?? e), code: f?.code })
					}
				} finally { streams.delete(msg.id) }
			})()
		} else if (msg.t === 'close') {
			streams.get(msg.id)?.abort(new Error('closed by hub'))
			streams.delete(msg.id)
		} else if (msg.t === 'ping') {
			send({ t: 'pong', ts: msg.ts })
		} else if (msg.t === 'update') {
			// The hub ships this module's source; the loader verifies, stages and reloads it.
			if (!host.stage || !host.reload) log('hub offered agent update, but this loader cannot apply one')
			else try {
				const next = await host.stage(msg)
				log('agent update staged:', next)
				send({ t: 'update-ack', version: next, ok: true })
				// Let the ack leave this socket before the loader disposes it.
				setTimeout(() => host.reload(), 150)
			} catch (e) {
				log('agent update failed:', e?.stack ?? e)
				send({ t: 'update-ack', version, ok: false, error: String(e?.message ?? e) })
			}
		} else if (msg.t === 'welcome') {
			log('connected to hub as', msg.machineId, msg.label ?? '')
			backoff = 1000
		} else if (msg.t === 'reject') {
			log('hub rejected this agent:', msg.reason)
			rejected = true
		}
	}

	function teardownStreams() {
		for (const ac of streams.values()) ac.abort(new Error('hub link lost'))
		streams.clear()
		clearInterval(statsTimer)
		// A fresh Peer per hub link: its $events client and streams die with the old one.
		resetPeer()
	}

	function connect() {
		if (disposed) return
		const url = cfg.hubUrl.replace(/\/+$/, '') + '/agent'
		let sock
		try { sock = new WebSocket(url) } catch (e) { log('dial failed', e?.message ?? e); return schedule() }
		ws = sock
		sock.onopen = () => {
			send({ t: 'hello', token: cfg.token, label: cfg.label, info: hostInfo(), capabilities: capabilities() })
			send({ t: 'stats' }, stats())
			statsTimer = setInterval(() => send({ t: 'stats' }, stats()), 30000)
		}
		sock.onmessage = (ev) => {
			const text = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')
			const nl = text.indexOf('\n')
			let msg, payload
			try {
				msg = JSON.parse(nl < 0 ? text : text.slice(0, nl))
				if (nl >= 0) payload = JSON.parse(text.slice(nl + 1))
			} catch { return }
			onMessage(msg, payload).catch((e) => log('handler error', e?.stack ?? e))
		}
		sock.onerror = () => {}
		sock.onclose = (ev) => {
			if (ws === sock) ws = null
			teardownStreams()
			if (!disposed) { log('hub link closed', ev.code, ev.reason || ''); schedule() }
		}
	}
	function schedule() {
		if (disposed) return
		const delay = rejected ? 5 * 60_000 : backoff * (0.5 + Math.random() / 2)
		backoff = Math.min(backoff * 2, 30000)
		rejected = false
		timer = setTimeout(connect, delay)
	}

	// The loader calls this when the row unloads, the host shuts down, or a staged
	// update replaces this module.
	log('starting; hub', cfg.hubUrl, 'dsh', dsh.surface, dsh.version, 'agent', version, peerApi ? 'peer-api' : 'legacy-api', cfg.readOnly ? '(read-only)' : '')
	// Let the host finish booting its Remote services before the hub starts calling.
	timer = setTimeout(connect, 1500)
	const warmup = setTimeout(() => { if (!disposed) scheduleBackgroundWarmup(dshHome()) }, 10000)
	return () => {
		disposed = true
		clearTimeout(timer)
		clearTimeout(warmup)
		if (bgWarmupTimer) { clearTimeout(bgWarmupTimer); bgWarmupTimer = null }
		teardownStreams()
		try { ws?.close(1001, 'host shutting down') } catch {}
	}
}