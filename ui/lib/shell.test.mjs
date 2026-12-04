// Run: node ui/lib/shell.test.mjs
import assert from 'node:assert/strict'
import { parseShellResult, cleanPwshStderr, shellStatus, isShellTool, shellLang, commandHeadline } from './shell.js'

let passed = 0
const test = (n, f) => { try { f(); passed++; console.log('ok  -', n) } catch (e) { console.error('FAIL -', n); throw e } }

test('plain stdout, exit 0', () => {
	const r = parseShellResult('hello\r\nworld\r\n')
	assert.equal(r.stdout, 'hello\nworld'); assert.equal(r.stderr, ''); assert.equal(r.exitCode, 0); assert.ok(r.ok)
})
test('stderr section and exit code marker (pwsh on Windows)', () => {
	const r = parseShellResult('focus True\r\nclick (869, 248)\r\n[stderr]\nTraceback (most recent call last):\r\n  File "x.py", line 19\r\nValueError: unknown file extension: \r\n[exit code: 1]')
	assert.equal(r.stdout, 'focus True\nclick (869, 248)')
	assert.ok(r.stderr.startsWith('Traceback')); assert.ok(r.stderr.endsWith('unknown file extension:'))
	assert.equal(r.exitCode, 1); assert.equal(r.ok, false); assert.deepEqual(shellStatus(r), { label: 'exit 1', tone: 'err' })
})
test('stderr only', () => {
	const r = parseShellResult('[stderr]\npowershell : AuthorizationManager check failed.\r\n[exit code: 1]')
	assert.equal(r.stdout, ''); assert.ok(r.stderr.startsWith('powershell :'))
})
test('timeout, signal, sandbox, truncation and [exit N] prefix', () => {
	const t = parseShellResult('partial\n[output truncated; full output: /tmp/spill/1.txt]\n[timed out after 120000ms]')
	assert.equal(t.timedOut, 120000); assert.deepEqual(t.truncated, ['/tmp/spill/1.txt']); assert.equal(t.stdout, 'partial'); assert.equal(shellStatus(t).label, 'timed out 120s')
	assert.equal(parseShellResult('x\n[killed by SIGTERM]').signal, 'SIGTERM')
	assert.equal(parseShellResult('[sandbox: file access denied under workspace-write mode]').sandbox, 'file access denied under workspace-write mode')
	const p = parseShellResult('[exit 0]\nUsing bun 1.4.2\n[stderr]\nwarn\n')
	assert.equal(p.exitCode, 0); assert.equal(p.stdout, 'Using bun 1.4.2'); assert.equal(p.stderr, 'warn')
})
test('legacy JSON envelope and ANSI', () => {
	const r = parseShellResult(JSON.stringify({ stdout: { text: '\x1b[32mok\x1b[0m\n' }, stderr: { text: '' }, exitCode: 2 }))
	assert.equal(r.stdout, 'ok'); assert.equal(r.exitCode, 2)
	assert.equal(parseShellResult(null), null)
})
test('pwsh ErrorRecord noise is stripped', () => {
	const s = 'python.exe : Traceback (most recent call last):\nAt line:1 char:217\n+ ... ython.exe\'; & $py -B C:\\code\\x.py Y ...\n+                 ~~~~~~~~~~~~~~~~~~~~~\n    + CategoryInfo          : NotSpecified: (Traceback (most recent call last)::String) [], RemoteException\n    + FullyQualifiedErrorId : NativeCommandError\n \n  File "x.py", line 3, in <module>\nImportError: nope'
	const c = cleanPwshStderr(s)
	assert.ok(c.startsWith('Traceback (most recent call last):'), c)
	assert.ok(!/CategoryInfo|At line|~~~/.test(c)); assert.ok(c.endsWith('ImportError: nope'))
	assert.equal(cleanPwshStderr('plain error'), 'plain error')
})
test('tool names and headline', () => {
	assert.ok(isShellTool('pwsh') && isShellTool('bash') && isShellTool('run_terminal_cmd') && !isShellTool('read'))
	assert.equal(shellLang('pwsh'), 'powershell'); assert.equal(shellLang('bash'), 'bash')
	assert.equal(commandHeadline('\n# setup\n$paths = @(\n  1\n)'), '$paths = @(')
})
console.log(passed + ' passed')
