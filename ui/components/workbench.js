// The session workbench: a resizable side panel (a full-screen sheet on phones) beside the
// transcript with five tabs:
//   Files      browse & read workspace files (click line numbers to annotate)
//   Changes    working-tree & local-commit diffs, commit/push/pull, open/review PR
//   Terminal   real PTY shells on the machine (ghostty-web)
//   Preview    tunneled local dev-server previews (/preview/{m}/{port}/...)
//   Side chat  docked DSH side chats with bidirectional main <-> sidechat context
import { html, useState, useEffect, useRef } from '../lib/html.js'
import { useStore, setUi, getState, patch, toast } from '../lib/store.js'
import { skey, cx } from '../lib/util.js'
import { sidechatsFor } from '../lib/prefs.js'
import { pushComposerContext, oneLineSnippet } from '../lib/composer-bus.js'
import { FilesPane, ChangesPane } from './files.js'
import { TerminalsPane } from './terminal.js'
import { PreviewPane } from './preview.js'
import { SideChatPane } from './sidechat.js'
import { Icon, Button } from './ui.js'

export function openInWorkbench(target) {
	document.dispatchEvent(new CustomEvent('fleet:workbench', { detail: target }))
}

const TABS = [
	['files', 'Files', 'folder'],
	['changes', 'Changes', 'diff'],
	['terminal', 'Terminal', 'terminal'],
	['preview', 'Preview', 'globe'],
	['sidechat', 'Side chat', 'sidechat'],
]

export function useWorkbenchEvents(machineId, sessionId, onSidechatSeed) {
	useEffect(() => {
		const on = (e) => {
			const d = e.detail || {}
			const k = skey(machineId, sessionId)
			if (d.path && d.tab !== 'changes') patch('wb', (w) => ({ ...w, file: { ...w.file, [k]: { path: d.path, line: d.line || null, endLine: d.endLine || null, anchor: d.anchor || null, isDir: !!d.isDir, n: Date.now() } } }))
			if (d.tab === 'changes') patch('wb', (w) => ({ ...w, diff: { ...w.diff, [k]: d.path ? { path: d.path, n: Date.now() } : null } }))
			if (d.tab === 'preview' && d.port) patch('wb', (w) => ({ ...w, preview: { ...(w.preview || {}), [k]: { port: d.port, path: d.path || '/' } } }))
			if (d.seedChip && onSidechatSeed) onSidechatSeed({ chip: d.seedChip, n: Date.now() })
			setUi({ wbOpen: true, wbTab: d.tab || (d.path ? 'files' : getState().ui.wbTab || 'files') })
		}
		document.addEventListener('fleet:workbench', on)
		return () => document.removeEventListener('fleet:workbench', on)
	}, [machineId, sessionId, onSidechatSeed])
}

export function WorkbenchToggles({ compact, machineId, sessionId }) {
	const open = useStore((s) => s.ui.wbOpen)
	const tab = useStore((s) => s.ui.wbTab || 'files')
	const scCount = useStore((s) => (machineId && sessionId ? sidechatsFor(s.prefs, machineId, sessionId).length : 0))
	const nonSideTab = tab === 'sidechat' ? 'files' : tab
	return html`
		<div class="wb-toggles seg sm hide-sm">
			${TABS.map(([id, label, icon]) => html`<button key=${id} class=${cx('seg-btn', open && tab === id && 'on')} title=${label + (open && tab === id ? ' (close)' : '')} aria-pressed=${open && tab === id}
				onClick=${() => setUi(open && tab === id ? { wbOpen: false } : { wbOpen: true, wbTab: id })}><${Icon} name=${icon} size=${13} />${!compact && html`<span>${label}</span>`}${id === 'sidechat' && scCount > 0 && html`<span class="wb-count">${scCount}</span>`}</button>`)}
		</div>
		<div class="wb-toggles-mob only-mobile">
			<button class=${cx('btn btn-ghost btn-sm btn-icon', open && tab !== 'sidechat' && 'on')} title="Open workbench (Files, Changes, Terminal, Preview)" aria-label="Workbench" onClick=${() => setUi(open && tab !== 'sidechat' ? { wbOpen: false } : { wbOpen: true, wbTab: nonSideTab })}><${Icon} name="panel" size=${16} /></button>
			<button class=${cx('btn btn-ghost btn-sm btn-icon sc-mob-btn', open && tab === 'sidechat' && 'on')} title="Side chat" aria-label="Side chat" onClick=${() => setUi(open && tab === 'sidechat' ? { wbOpen: false } : { wbOpen: true, wbTab: 'sidechat' })}><${Icon} name="sidechat" size=${16} />${scCount > 0 && html`<span class="wb-count">${scCount}</span>`}</button>
		</div>`
}

export function Workbench({ machine, session, machineId, sessionId, mainTr, pendingSeed, onConsumeSeed }) {
	const tab = useStore((s) => s.ui.wbTab || 'files')
	const width = useStore((s) => s.ui.wbWidth || 0)
	const scCount = useStore((s) => sidechatsFor(s.prefs, machineId, sessionId).length)
	const k = skey(machineId, sessionId)
	const file = useStore((s) => (s.wb.file || {})[k] || null)
	const diff = useStore((s) => (s.wb.diff || {})[k] || null)
	const online = !!(machine && machine.online)
	const readOnly = !!(machine && machine.readOnly)
	const cwd = session && session.cwd
	const [seen, setSeen] = useState(() => new Set([tab]))
	useEffect(() => { if (!seen.has(tab)) setSeen(new Set([...seen, tab])) }, [tab])
	const ref = useRef(null)
	const drag = (e) => {
		e.preventDefault()
		const startX = e.clientX
		const startW = ref.current ? ref.current.getBoundingClientRect().width : 600
		const move = (ev) => {
			const w = Math.max(360, Math.min(innerWidth - 380, startW + (startX - ev.clientX)))
			if (ref.current) ref.current.style.width = w + 'px'
		}
		const up = () => {
			removeEventListener('pointermove', move); removeEventListener('pointerup', up)
			document.body.classList.remove('resizing')
			if (ref.current) setUi({ wbWidth: Math.round(ref.current.getBoundingClientRect().width) })
		}
		document.body.classList.add('resizing')
		addEventListener('pointermove', move); addEventListener('pointerup', up)
	}
	const setFile = (f) => patch('wb', (w) => ({ ...w, file: { ...w.file, [k]: f ? { ...f, n: Date.now() } : null } }))
	const refreshKey = (session && session.finishedAt) || 0

	const makeAnnoChip = (a) => {
		const range = a.endLine && a.endLine !== a.startLine ? 'L' + a.startLine + '-L' + a.endLine : 'L' + a.startLine
		return { kind: 'annotation', path: a.path, startLine: a.startLine, endLine: a.endLine, code: a.code, note: a.note, lang: a.lang, isDiff: !!a.isDiff, snippet: a.path + ':' + range + (a.note ? ' — ' + oneLineSnippet(a.note, 50) : '') }
	}
	const annotateToMain = (a) => {
		pushComposerContext(machineId + '|' + sessionId, makeAnnoChip(a))
		document.dispatchEvent(new CustomEvent('fleet:focus-composer'))
		toast('Added annotation to composer', 'ok')
	}
	const annotateToSidechat = (a) => {
		openInWorkbench({ tab: 'sidechat', seedChip: makeAnnoChip(a) })
	}

	return html`<aside class="wb" ref=${ref} style=${width ? { width: width + 'px' } : null} aria-label="Workbench">
		<div class="wb-resize" onPointerDown=${drag} title="Drag to resize"></div>
		<div class="wb-h">
			<div class="tabs wb-tabs">${TABS.map(([id, label, icon]) => html`<button key=${id} class=${cx('tab', tab === id && 'on')} onClick=${() => setUi({ wbTab: id })}><${Icon} name=${icon} size=${14} />${label}${id === 'sidechat' && scCount > 0 && html`<span class="wb-count">${scCount}</span>`}</button>`)}</div>
			<span class="grow"></span>
			<${Button} size="sm" kind="ghost" icon="x" title="Close panel" onClick=${() => setUi({ wbOpen: false })} />
		</div>
		<div class="wb-b">
			${seen.has('files') && html`<div key="files" class="wb-pane" hidden=${tab !== 'files'}>${!cwd ? html`<div class="pad muted">This session has no working folder.</div>` : html`<${FilesPane} key=${k + '|' + cwd} m=${machineId} s=${sessionId} cwd=${cwd} home=${machine && machine.info && machine.info.home} online=${online} file=${file} onFile=${setFile} onShowDiff=${(p) => openInWorkbench({ tab: 'changes', path: p })} onAnnotate=${annotateToMain} onAskSidechat=${annotateToSidechat} />`}</div>`}
			${seen.has('changes') && html`<div key="changes" class="wb-pane" hidden=${tab !== 'changes'}>${!cwd ? html`<div class="pad muted">This session has no working folder.</div>` : html`<${ChangesPane} m=${machineId} cwd=${cwd} online=${online} readOnly=${readOnly} focusFile=${diff && diff.path} refreshKey=${refreshKey + ':' + (diff ? diff.n : 0)} onOpenFile=${(p) => openInWorkbench({ path: p })} onAnnotate=${annotateToMain} onAskSidechat=${annotateToSidechat} />`}</div>`}
			${seen.has('terminal') && html`<div key="terminal" class="wb-pane" hidden=${tab !== 'terminal'}>${!cwd ? html`<div class="pad muted">This session has no working folder.</div>` : html`<${TerminalsPane} machineId=${machineId} cwd=${cwd} online=${online} readOnly=${readOnly} compact />`}</div>`}
			${seen.has('preview') && html`<div key="preview" class="wb-pane" hidden=${tab !== 'preview'}><${PreviewPane} machineId=${machineId} sessionId=${sessionId} online=${online} /></div>`}
			${seen.has('sidechat') && html`<div key="sidechat" class="wb-pane" hidden=${tab !== 'sidechat'}><${SideChatPane} machine=${machine} machineId=${machineId} parentSessionId=${sessionId} parentSession=${session} mainTr=${mainTr} pendingSeed=${pendingSeed} onConsumeSeed=${onConsumeSeed} /></div>`}
		</div>
	</aside>`
}
