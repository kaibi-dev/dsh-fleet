// Shell tool results (DSH bash / pwsh / persistent terminals, Cursor shell):
// parse DSH's text envelope into stdout, stderr, status markers and spill notes.
// Pure (see shell.test.mjs).
//
// DSH 0.1.5+ / 0.2 bash and pwsh results are text:
//   <stdout>[\n[output truncated; full output: <path>]]
//   [stderr]\n<stderr>[\n[output truncated; full output: <path>]]
//   [timed out after Nms] | [killed by SIGX] | [exit code: N] | [sandbox: file access denied under <mode> mode]
// Some builds/wrappers prefix "[exit N]". Older hosts return JSON { stdout:{text}, stderr:{text}, exitCode }.

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'powershell', 'shell', 'sh', 'zsh', 'cmd', 'terminal_send', 'terminal_open', 'run_terminal_cmd', 'run_shell_command', 'execute_command', 'bash_persistent', 'pwsh_persistent'])
export const isShellTool = (name) => SHELL_TOOLS.has(String(name || '').toLowerCase())

/** Language for highlighting a shell command. */
export const shellLang = (name) => (/pwsh|powershell/i.test(String(name || '')) ? 'powershell' : /^cmd$/i.test(String(name || '')) ? 'dos' : 'bash')

const MARKER_RE = /^\[(timed out after (\d+)ms|killed by (SIG[A-Z0-9]+)|exit code: (-?\d+)|sandbox: ([^\]]+))\]$/
const ANSI_RE = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g

export const stripAnsi = (s) => String(s ?? '').replace(ANSI_RE, '')

/**
 * @returns {{ stdout, stderr, exitCode: number|null, timedOut: number|null, signal: string|null,
 *            sandbox: string|null, truncated: string[], ok: boolean } | null}
 */
export function parseShellResult(text) {
	if (typeof text !== 'string') return null
	const raw = text.replace(/\r\n/g, '\n')
	const t = raw.trim()
	// legacy JSON envelope
	if (t.startsWith('{') && t.includes('"stdout"')) {
		try {
			const v = JSON.parse(t)
			if (v && typeof v === 'object' && v.stdout != null) {
				const so = typeof v.stdout === 'object' ? v.stdout.text || '' : String(v.stdout)
				const se = v.stderr ? (typeof v.stderr === 'object' ? v.stderr.text || '' : String(v.stderr)) : ''
				return finish({ stdout: so, stderr: se, exitCode: v.exitCode ?? null, timedOut: v.timedOut ? v.timeoutMs || 0 : null, signal: v.signal || null, sandbox: v.sandbox && v.sandbox.denied ? v.sandbox.mode || 'sandbox' : null, truncated: [v.stdout.spillPath, v.stderr && v.stderr.spillPath].filter(Boolean) })
			}
		} catch {}
	}
	let lines = raw.split('\n')
	let exitCode = null, timedOut = null, signal = null, sandbox = null
	// "[exit N]" prefix
	const pre = /^\[exit (-?\d+)\]$/.exec(lines[0] || '')
	if (pre) { exitCode = +pre[1]; lines = lines.slice(1) }
	// trailing markers (possibly several, possibly blank lines between)
	while (lines.length) {
		const last = lines[lines.length - 1].trim()
		if (last === '') { lines.pop(); continue }
		const m = MARKER_RE.exec(last)
		if (!m) break
		if (m[2]) timedOut = +m[2]
		else if (m[3]) signal = m[3]
		else if (m[4] != null) exitCode = +m[4]
		else if (m[5]) sandbox = m[5]
		lines.pop()
	}
	let body = lines.join('\n')
	let stdout = body, stderr = ''
	const i = body.startsWith('[stderr]\n') ? 0 : body.lastIndexOf('\n[stderr]\n')
	if (i >= 0 && (i === 0 || body.indexOf('[stderr]\n') >= 0)) {
		stdout = i === 0 ? '' : body.slice(0, i)
		stderr = body.slice(i === 0 ? '[stderr]\n'.length : i + '\n[stderr]\n'.length)
	}
	const truncated = []
	const cut = (s) => s.replace(/\n?\[output truncated; full output: ([^\]\n]*)\]\s*$/, (_, p) => { truncated.push(p); return '' })
	stdout = cut(stdout); stderr = cut(stderr)
	if (exitCode == null && !timedOut && !signal) exitCode = 0
	return finish({ stdout, stderr, exitCode, timedOut, signal, sandbox, truncated })
}
function finish(r) {
	r.stdout = stripAnsi(r.stdout).replace(/\n{4,}/g, '\n\n\n').replace(/\s+$/, '')
	r.stderr = stripAnsi(r.stderr).replace(/\s+$/, '')
	r.ok = !r.timedOut && !r.signal && !r.sandbox && (r.exitCode == null || r.exitCode === 0)
	return r
}

/**
 * PowerShell decorates native-command stderr as ErrorRecords:
 *   python.exe : Traceback (most recent call last):
 *   At line:1 char:217
 *   + ... & $py -B x.py ...
 *   +     ~~~~~~~~~~~~~
 *       + CategoryInfo          : NotSpecified: (...) [], RemoteException
 *       + FullyQualifiedErrorId : NativeCommandError
 * Strip that noise so the real message reads like a normal stderr stream.
 */
export function cleanPwshStderr(s) {
	if (!s || !/CategoryInfo|FullyQualifiedErrorId|At line:\d+ char:\d+/.test(s)) return s
	const out = []
	const lines = s.split('\n')
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i]
		if (/^At line:\d+ char:\d+$/.test(l.trim())) continue
		if (/^\+ /.test(l) && (/^\+\s+~+\s*$/.test(l) || (lines[i + 1] || '').match(/^\+\s+~+/) || /^\+ \.\.\./.test(l))) continue
		if (/^\s+\+ (CategoryInfo|FullyQualifiedErrorId)\s+:/.test(l)) continue
		out.push(l.replace(/^[\w.-]+\.exe : /, ''))
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

/** A short status label: "exit 0", "exit 1", "timed out 120s", "SIGTERM", "sandbox". */
export function shellStatus(r) {
	if (!r) return null
	if (r.timedOut != null) return { label: 'timed out' + (r.timedOut ? ' ' + Math.round(r.timedOut / 1000) + 's' : ''), tone: 'warn' }
	if (r.signal) return { label: r.signal, tone: 'warn' }
	if (r.sandbox) return { label: 'sandbox denied', tone: 'err' }
	if (r.exitCode != null && r.exitCode !== 0) return { label: 'exit ' + r.exitCode, tone: 'err' }
	return { label: 'exit 0', tone: 'ok' }
}

/** First meaningful line of a command (skip blank lines, comments, and variable prologues when possible). */
export function commandHeadline(cmd) {
	const lines = String(cmd || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
	return lines[0] || ''
}
