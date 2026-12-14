// Render items from lib/transcript.js (DSH sessions) and lib/cursor.js (Cursor chats/runs).
import { html, useState } from '../lib/html.js'
import { Icon, Markdown, Spinner, CopyButton, AsyncButton } from './ui.js'
import { cx, fmtTime, prettyJson, truncate, oneLine } from '../lib/util.js'
import { editDiffOf, editStats } from '../lib/diff.js'
import { langOf } from '../lib/highlight.js'
import { EditDiff, DiffStat, CodeView, PathLabel } from './code.js'
import { openInWorkbench } from './workbench.js'
import { baseName } from '../lib/paths.js'
import { isShellTool } from '../lib/shell.js'
import { ShellBlock, ShellStatusChip } from './shell-view.js'
import { TurnEnd } from './turn-end.js'
import { toolErrorLine } from '../lib/errors.js'
import { ImageGallery } from './images.js'

const USER_CLAMP = 1500
function selectedTextIn(el) {
	try {
		const sel = window.getSelection()
		if (!sel || sel.isCollapsed || !el) return ''
		if (!el.contains(sel.anchorNode) && !el.contains(sel.focusNode)) return ''
		return sel.toString().trim()
	} catch { return '' }
}

export function UserMsg({ item, onReply, onAskSidechat, onSendToMain }) {
	const [all, setAll] = useState(false)
	const long = item.text && item.text.length > USER_CLAMP
	const imgs = item.images || []
	const hasTools = !!(item.text && (onReply || onAskSidechat || onSendToMain))
	return html`<div class="msg user">
		${imgs.length > 0 && html`<${ImageGallery} images=${imgs} align="end" />`}
		${(item.text || (item.attachments && item.attachments.length > 0)) && html`<div class="bubble">
			${item.text && html`<div class="user-text">${long && !all ? item.text.slice(0, USER_CLAMP).trimEnd() + '…' : item.text}</div>`}
			${long && html`<button class="linkbtn" onClick=${() => setAll(!all)}>${all ? 'Show less' : 'Show all (' + Math.round(item.text.length / 1000) + 'k chars)'}</button>`}
			${item.attachments && item.attachments.length > 0 && html`<div class="attachments">${item.attachments.map((a, i) => html`<span key=${i} class="attach"><${Icon} name=${String(a.type).includes('image') || String(a.mediaType || '').startsWith('image') ? 'image' : 'file'} size=${13} />${a.name || a.mediaType || a.type}</span>`)}</div>`}
		</div>`}
		<div class="msg-meta-row">
			${hasTools && html`<div class="msg-tools user-tools">
				${onReply && html`<button class="btn btn-ghost btn-sm msg-act" title="Quote & reply" onMouseDown=${(e) => { e.preventDefault(); onReply(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="reply" size=${12} />Reply</button>`}
				${onAskSidechat && html`<button class="btn btn-ghost btn-sm msg-act" title="Ask about this in side chat" onMouseDown=${(e) => { e.preventDefault(); onAskSidechat(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="sidechat" size=${12} />Side chat</button>`}
				${onSendToMain && html`<button class="btn btn-ghost btn-sm msg-act" title="Send to main thread composer" onMouseDown=${(e) => { e.preventDefault(); onSendToMain(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="steer" size=${12} />To main</button>`}
			</div>`}
			${item.steered && html`<span class="qplace steering" title="Delivered mid-turn via steer">steered</span>`}
			${item.time && html`<div class="msg-time">${fmtTime(item.time)}</div>`}
		</div>
	</div>`
}

export function AssistantMsg({ item, streaming, onReply, onAskSidechat, onSendToMain }) {
	const onOpenFile = (f) => openInWorkbench({ path: f.path, line: f.line, endLine: f.endLine, anchor: f.anchor, isDir: f.isDir })
	return html`<div class=${cx('msg assistant', streaming && 'streaming')}>
		<${Markdown} text=${item.text} streaming=${streaming} onOpenFile=${onOpenFile} />
		<div class="msg-tools">
			${!streaming && onReply && html`<button class="btn btn-ghost btn-sm msg-act" title="Reply to this response (highlight text to quote a passage)" onMouseDown=${(e) => { e.preventDefault(); onReply(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="reply" size=${12} />Reply</button>`}
			${!streaming && onAskSidechat && html`<button class="btn btn-ghost btn-sm msg-act" title="Ask about this in a side chat" onMouseDown=${(e) => { e.preventDefault(); onAskSidechat(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="sidechat" size=${12} />Side chat</button>`}
			${!streaming && onSendToMain && html`<button class="btn btn-ghost btn-sm msg-act" title="Send this reply to main thread composer" onMouseDown=${(e) => { e.preventDefault(); onSendToMain(item, selectedTextIn(e.currentTarget.closest('.msg'))) }}><${Icon} name="steer" size=${12} />Send to main</button>`}
			<${CopyButton} text=${item.text} />
		</div>
	</div>`
}

export function Reasoning({ text, live }) {
	const [open, setOpen] = useState(false)
	const first = truncate(oneLine(text), 110)
	return html`<div class=${cx('reasoning', open && 'open')}>
		<button class="reasoning-h" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<${Icon} name="chevR" size=${12} class="chev" />
			${live ? html`<span class="shimmer">Thinking…</span>` : html`<span>Thought</span>`}
			${!open && html`<span class="reasoning-peek">${first}</span>`}
		</button>
		${open && html`<div class="reasoning-b">${text}</div>`}
	</div>`
}

function statusOf(t, live) {
	if (t.result) return t.result.isError ? 'err' : 'ok'
	return live ? 'run' : 'wait'
}

/** Parse the DSH read tool's result envelope: <path>…</path><type>file</type><content>\n1: …</content>. */
export function readResultOf(name, text) {
	if (name !== 'read' || typeof text !== 'string') return null
	const m = /^<path>([^\n]*)<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*?)\n?<\/content>/.exec(text)
	if (!m) return null
	const lines = m[2].split('\n')
	const first = /^(\d+): /.exec(lines[0] || '')
	if (!first) return null
	const body = []
	for (const l of lines) { const x = /^(\d+): ?(.*)$/.exec(l); if (!x) break; body.push(x[2]) }
	return { path: m[1], start: +first[1], text: body.join('\n'), lines: body.length }
}

const isWin = (p) => /^[A-Za-z]:[\\/]/.test(p)
function FileLink({ path, line, label }) {
	return html`<button class="file-link" title=${'Open ' + path + ' in the workbench'} onClick=${(e) => { e.stopPropagation(); openInWorkbench({ path, line }) }}>${label === path ? html`<${PathLabel} path=${path} title=${'Open ' + path + ' in the workbench'} />` : label || baseName(path)}</button>`
}

/** Inline diff for an edit-like call (top-level or a PTC sub-call). */
function EditBlock({ edit, isError, compact }) {
	const [mode, setMode] = useState('unified')
	return html`<div class=${cx('edit-block', compact && 'compact', isError && 'err')}>
		<div class="edit-h">
			<${Icon} name=${edit.kind === 'edit' ? 'pencil' : 'file'} size=${12} />
			<${FileLink} path=${edit.path} label=${edit.path} />
			${edit.kind !== 'edit' && html`<span class="tag tone-ok">${edit.kind === 'create' ? 'new' : 'write'}</span>`}
			${edit.replaceAll && html`<span class="tag">all</span>`}
			${edit.edits > 1 && html`<span class="tag">${edit.edits} edits</span>`}
			<span class="grow"></span>
			<button class="linkbtn xs" onClick=${() => openInWorkbench({ tab: 'changes', path: edit.path })} title="Show the file's uncommitted diff">git diff</button>
			<button class="linkbtn xs hide-sm" onClick=${() => setMode(mode === 'split' ? 'unified' : 'split')}>${mode === 'split' ? 'unified' : 'split'}</button>
		</div>
		<${EditDiff} edit=${edit} mode=${mode} />
	</div>`
}

export function ToolCard({ t, live, running }) {
	const [open, setOpen] = useState(false)
	const st = statusOf(t, running)
	const subs = t.subcalls || []
	const edit = !t.orphan ? editDiffOf(t.name, t.args) : null
	const stats = edit ? editStats(edit) : null
	const subEdits = subs.map((x) => editDiffOf(x.name, x.args)).filter(Boolean)
	const read = t.result ? readResultOf(t.name, t.result.text) : null
	const shell = !t.code && isShellTool(t.name) && (t.args || t.result)
	const failedSubs = subs.filter((x) => x.isError)
	const errLine = t.result && t.result.isError ? toolErrorLine(t.result.text) : failedSubs.length ? (failedSubs.length > 1 ? failedSubs.length + ' sub-calls failed · ' : '') + failedSubs[0].name + ': ' + toolErrorLine(failedSubs[0].text) : null
	// edits are the interesting part of a card: show them without opening the raw arguments
	if (edit && !t.code) return html`<div class=${cx('tool tool-edit', 'st-' + st, open && 'open')}>
		<button class="tool-h" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<span class="tool-st">${st === 'run' ? html`<${Spinner} size=${11} />` : st === 'err' ? html`<${Icon} name="x" size=${12} />` : st === 'ok' ? html`<${Icon} name="check" size=${12} />` : html`<${Icon} name="clock" size=${12} />`}</span>
			<span class="tool-name">${t.name}</span>
			<span class="tool-sum">${edit.path}</span>
			${stats && html`<${DiffStat} additions=${stats.additions} deletions=${stats.deletions} />`}
			<${Icon} name="chevR" size=${13} class="chev" />
		</button>
		<div class="tool-b">
			<${EditBlock} edit=${edit} isError=${t.result && t.result.isError} />
			${t.result && t.result.isError && html`<div class="tool-err inline"><${Icon} name="alert" size=${12} /><span>${toolErrorLine(t.result.text)}</span></div>`}
			${open && t.result && !t.result.isError && html`<${Pane} label="result" text=${prettyResult(t.result.text)} />`}
		</div>
	</div>`
	const activeSub = subs.find((s) => !s.done) || null
	return html`<div class=${cx('tool', 'st-' + st, open && 'open')}>
		<button class="tool-h" onClick=${() => setOpen(!open)} aria-expanded=${open}>
			<span class="tool-st">${st === 'run' ? html`<${Spinner} size=${11} />` : st === 'err' ? html`<${Icon} name="x" size=${12} />` : st === 'ok' ? html`<${Icon} name="check" size=${12} />` : html`<${Icon} name="clock" size=${12} />`}</span>
			<span class="tool-name">${t.name}</span>
			<span class="tool-sum">${t.summary || (shell && t.args ? oneLine(String(t.args.command || '')).slice(0, 160) : '') || (t.orphan && t.result ? truncateRes(t.result.text) : '')}</span>
			${shell && html`<${ShellStatusChip} result=${t.result} />`}
			${activeSub && html`<span class="tool-subs live" title=${activeSub.summary || activeSub.name}><${Spinner} size=${9} /> ${activeSub.name}${activeSub.summary ? ': ' + truncate(activeSub.summary, 42) : ''}</span>`}
			${!activeSub && subEdits.length > 0 && html`<span class="tool-subs"><${Icon} name="pencil" size=${10} /> ${subEdits.length === 1 ? baseName(subEdits[0].path) : subEdits.length + ' files'}</span>`}
			${!activeSub && subs.length > 0 && !subEdits.length && html`<span class="tool-subs">${subs.map((s) => s.name).filter((v, i, a) => a.indexOf(v) === i).slice(0, 3).join(', ')}${subs.length > 1 ? ' ×' + subs.length : ''}</span>`}
			<${Icon} name="chevR" size=${13} class="chev" />
		</button>
		${!open && errLine && html`<button class="tool-err" onClick=${() => setOpen(true)} title="Show details"><${Icon} name="alert" size=${12} /><span>${errLine}</span></button>`}
		${open && html`<div class="tool-b">
			${shell ? html`<${ShellBlock} name=${t.name} args=${t.args || {}} result=${t.result} running=${running} />` : t.code != null ? html`<${Pane} label="code" text=${t.code} />` : (t.argsText || t.args !== undefined) && html`<${Pane} label="arguments" text=${t.argsText != null && t.argsText !== '' ? prettyJson(t.argsText) : prettyJson(t.args)} />`}
			${subs.length > 0 && html`<div class="subcalls">${subs.map((s) => { const se = editDiffOf(s.name, s.args); const fp = !se && s.args && typeof s.args.file_path === 'string' ? s.args.file_path : null; return html`<div key=${s.id} class="subcall-wrap">
				<div class=${cx('subcall', s.isError && 'err')}>
					<span class="tool-st">${s.done ? html`<${Icon} name=${s.isError ? 'x' : 'check'} size=${11} />` : html`<${Spinner} size=${10} />`}</span>
					<code>${s.name}</code>${s.isError ? html`<span class="sub-err" title=${s.text}>${toolErrorLine(s.text)}</span>` : fp ? html`<${FileLink} path=${fp} label=${fp} line=${s.args.offset} />` : html`<span class="muted">${s.summary}</span>`}
					${se && html`<${DiffStat} ...${editStats(se)} />`}
				</div>
				${se && html`<${EditBlock} edit=${se} isError=${s.isError} compact />`}
				${!se && isShellTool(s.name) && html`<${SubShell} s=${s} />`}
				${s.images && s.images.length > 0 && html`<${ImageGallery} images=${s.images} max=${160} class="sub-images" />`}
			</div>` })}</div>`}
			${shell ? null : read ? html`<div class="pane"><div class="pane-h"><span>${read.lines} lines from line ${read.start}</span><span class="row-inline"><${FileLink} path=${read.path} line=${read.start} label="open file" /><${CopyButton} text=${read.text} /></span></div><div class="read-code"><${CodeView} text=${read.text} lang=${langOf(read.path)} startLine=${read.start} cap=${600} /></div></div>`
				: t.result ? html`<${Pane} label=${t.result.isError ? 'error' : 'result'} text=${prettyResult(t.result.text)} err=${t.result.isError} />` : html`<div class="tool-wait">${running ? 'Running…' : 'No result yet'}</div>`}
			${t.result && t.result.images && t.result.images.length > 0 && html`<${ImageGallery} images=${t.result.images} max=${200} class="tool-images" />`}
			${t.result && t.result.attachments && t.result.attachments.length > 0 && html`<div class="attachments">${t.result.attachments.map((a, i) => html`<span key=${i} class="attach"><${Icon} name="file" size=${13} />${a.name || a.mediaType || a.type}</span>`)}</div>`}
		</div>`}
	</div>`
}

/** A shell sub-call inside run_code: one line, expandable to the command and its output. */
function SubShell({ s }) {
	const [open, setOpen] = useState(false)
	const res = s.done ? { text: s.text, isError: s.isError } : null
	return html`<div class="subshell">
		<button class="linkbtn xs" onClick=${() => setOpen(!open)}>${open ? 'hide' : 'show'} command and output</button><${ShellStatusChip} result=${res} />
		${open && html`<${ShellBlock} name=${s.name} args=${s.args || {}} result=${res} running=${!s.done} compact />`}
	</div>`
}

/** One-line preview of a result, for results whose call is not loaded. */
const truncateRes = (text) => { const s = String(text ?? '').replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f]/g, '').replace(/\s+/g, ' ').trim(); return s.length > 90 ? s.slice(0, 89) + '…' : s }

function prettyResult(text) {
	if (typeof text !== 'string') return prettyJson(text)
	const s = text.trim()
	if ((s.startsWith('{') || s.startsWith('[')) && s.length < 200000) {
		try {
			const v = JSON.parse(s)
			// DSH bash result: surface stdout/stderr readably
			if (v && typeof v === 'object' && v.stdout && typeof v.stdout === 'object' && 'text' in v.stdout) {
				let out = v.stdout.text || ''
				if (v.stderr && v.stderr.text) out += (out ? '\n' : '') + '[stderr] ' + v.stderr.text
				return out + '\n[exit ' + (v.exitCode ?? '?') + ']'
			}
			return JSON.stringify(v, null, 2)
		} catch {}
	}
	return text
}

function Pane({ label, text, err }) {
	const LIMIT = 20000
	const [all, setAll] = useState(false)
	const long = text && text.length > LIMIT
	return html`<div class=${cx('pane', err && 'err')}>
		<div class="pane-h"><span>${label}</span><${CopyButton} text=${text} /></div>
		<pre class="pre">${long && !all ? text.slice(0, LIMIT) : text}</pre>
		${long && !all && html`<button class="linkbtn" onClick=${() => setAll(true)}>Show all (${Math.round(text.length / 1024)} KB)</button>`}
	</div>`
}

export function StreamBubble({ item }) {
	const blocks = item.blocks || []
	if (!blocks.length) return html`<div class="msg assistant streaming"><span class="typing"><i></i><i></i><i></i></span></div>`
	return html`<div class="stream">${blocks.map((b, i) => {
		if (b.type === 'reasoning') return html`<${Reasoning} key=${i} text=${b.text} live=${!b.done} />`
		if (b.type === 'tool-call') return html`<${ToolCard} key=${i} t=${{ name: b.name || 'tool', summary: summarizeArgs(b.args), argsText: b.args, args: b.done ? tryJson(b.args) : undefined, code: codeOf(b.args) }} running=${true} />`
		if (b.text) return html`<${AssistantMsg} key=${i} item=${{ text: b.text }} streaming=${!b.done} />`
		return null
	})}</div>`
}

function tryJson(s) { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : undefined } catch { return undefined } }
function codeOf(args) { try { const v = JSON.parse(args); return typeof v.code === 'string' ? v.code : null } catch { const m = /"code"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(args || ''); if (!m) return null; try { return JSON.parse('"' + m[1] + '"') } catch { return m[1] } } }
const STREAM_SUMMARY_KEYS = ['description', 'command', 'cmd', 'file_path', 'filePath', 'path', 'pattern', 'query', 'url', 'prompt', 'objective', 'title']
function summarizeArgs(args) {
	if (!args) return ''
	const parsed = tryJson(args)
	if (parsed) {
		for (const k of STREAM_SUMMARY_KEYS) {
			if (typeof parsed[k] === 'string' && parsed[k].trim()) return parsed[k].split('\n')[0].slice(0, 160)
		}
	}
	for (const k of STREAM_SUMMARY_KEYS) {
		const m = new RegExp('"' + k + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)').exec(args)
		if (m && m[1]) {
			try { return JSON.parse('"' + m[1] + '"').split('\n')[0].slice(0, 160) } catch { return m[1].split('\n')[0].slice(0, 160) }
		}
	}
	return ''
}

/**
 * "Fork from here" under each ended turn, like DSH's branch action: the fork keeps every
 * event through that turn's turn/end. The latest turn always shows it; earlier ones on hover.
 */
function TurnFork({ item, latest, onFork }) {
	return html`<div class=${cx('turn-actions', latest && 'latest')}>
		<${AsyncButton} size="sm" kind="ghost" icon="fork" class="turn-fork" onClick=${() => onFork(item.seq)} title=${'Fork a new session from the end of turn ' + (item.turn ?? '') + '. This session stays as it is.'}>Fork from here</${AsyncButton}>
	</div>`
}

/** Generic list renderer used by both DSH and Cursor transcripts. */
export function Items({ items, running, onFork, onReply, onAskSidechat, onSendToMain }) {
	const lastEnd = onFork ? items.reduce((k, it) => (it.kind === 'turn-end' ? it.key : k), null) : null
	// last tool without result is "running" only when the session is running
	return items.map((it) => {
		if (it.kind === 'turn-end' && onFork) return html`<div key=${it.key} class="turn-end-wrap">
			${it.reason && it.reason !== 'completed' && html`<${TurnEnd} item=${it} />`}
			<${TurnFork} item=${it} latest=${it.key === lastEnd} onFork=${onFork} />
		</div>`
		switch (it.kind) {
			case 'user': return html`<${UserMsg} key=${it.key} item=${it} onReply=${onReply} onAskSidechat=${onAskSidechat} onSendToMain=${onSendToMain} />`
			case 'assistant': return html`<${AssistantMsg} key=${it.key} item=${it} onReply=${onReply} onAskSidechat=${onAskSidechat} onSendToMain=${onSendToMain} />`
			case 'reasoning': return html`<${Reasoning} key=${it.key} text=${it.text} />`
			case 'tool': return html`<${ToolCard} key=${it.key} t=${it} running=${running && !it.result} />`
			case 'turn': return html`<div key=${it.key} class="turn-sep"><span>Turn ${it.turn ?? ''}${it.time ? ' · ' + fmtTime(it.time) : ''}</span></div>`
			case 'turn-end': return it.reason && it.reason !== 'completed' ? html`<${TurnEnd} key=${it.key} item=${it} />` : null
			case 'notice': return html`<div key=${it.key} class=${cx('notice', it.level)}><${Icon} name=${it.level === 'error' ? 'alert' : 'shield'} size=${13} />${it.text}</div>`
			case 'stream': return html`<${StreamBubble} key=${it.key} item=${it} />`
			default: return null
		}
	})
}