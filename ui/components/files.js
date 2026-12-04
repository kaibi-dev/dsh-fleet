// Workbench panes for one session's workspace on its machine:
//   <FilesPane>    lazy file tree + viewer (code with inline line annotations, markdown, images)
//   <ChangesPane>  working-tree & local-commit diffs, commit/push/pull, open/review PR, diff annotations
import { html, useState, useEffect, useCallback, useMemo, useRef } from '../lib/html.js'
import { useStore, toast } from '../lib/store.js'
import * as W from '../lib/workbench.js'
import { HIDDEN, MAX_CRAWL_DIRS, dirKey, childPath, parseQuery, filterTree, nextDirsToCrawl } from '../lib/file-tree.js'
import { checkoutFor, createPullRequest, reviewPullRequest } from '../lib/repos.js'
import { parsePatch } from '../lib/diff.js'
import { langOf } from '../lib/highlight.js'
import { CodeView, DiffHunks, DiffStat, PathLabel } from './code.js'
import { MarkdownDoc } from './markdown-view.js'
import { Icon, Button, AsyncButton, Spinner, Loading, ErrorBox, Empty, CopyButton } from './ui.js'
import { cx, fmtBytes, timeAgo, truncate } from '../lib/util.js'
import { ImageViewer } from './images.js'

function FileImage({ url, name }) {
	const [open, setOpen] = useState(false)
	const [dim, setDim] = useState(null)
	return html`<div class="fv-image">
		<img src=${url} alt=${name} title="Click to view full size" style="cursor: zoom-in" onLoad=${(e) => setDim({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })} onClick=${() => setOpen(true)} />
		${open && html`<${ImageViewer} scope=${null} images=${[{ attachmentId: null, inline: url, name, width: dim && dim.width, height: dim && dim.height }]} index=${0} first=${url} onClose=${() => setOpen(false)} />`}
	</div>`
}

const relOf = (cwd, p) => W.relTo(cwd, p)

// ------------------------------------------------------------- tree

function TreeNodes({ dirs, dir, depth, openDirs, sel, selIsDir, onToggleDir, onOpenFile, showHidden }) {
	const st = dirs[dir] || {}
	const entries = (st.entries || []).filter((e) => showHidden || !HIDDEN.has(e.name))
	return html`<div class="tree-kids">
		${st.error && html`<div class="tree-err" style=${{ '--d': depth }}>${W.fileErrorText(st.error)}</div>`}
		${entries.map((e) => {
			const p = childPath(dir, e.name)
			if (e.type === 'directory') {
				const isOpen = openDirs.has(p)
				const childSt = dirs[p] || {}
				return html`<div class="tree-dir" key=${p}>
					<button class=${cx('tree-row', 'dir', isOpen && 'open', selIsDir && sel === p && 'sel')} data-tree-path=${p} style=${{ '--d': depth }} onClick=${() => onToggleDir(p)} title=${p}>
						<${Icon} name="chevR" size=${12} class="chev" /><${Icon} name="folder" size=${13} /><span class="tree-name">${e.name}</span>${childSt.loading && html`<${Spinner} size=${10} />`}
					</button>
					${isOpen && html`<${TreeNodes} dirs=${dirs} dir=${p} depth=${depth + 1} openDirs=${openDirs} sel=${sel} selIsDir=${selIsDir} onToggleDir=${onToggleDir} onOpenFile=${onOpenFile} showHidden=${showHidden} />`}
				</div>`
			}
			return html`<button key=${p} class=${cx('tree-row', 'file', !selIsDir && sel === p && 'sel')} data-tree-path=${p} style=${{ '--d': depth }} onClick=${() => onOpenFile(p)} title=${p}>
				<span class="chev-sp"></span><${Icon} name=${W.imageMime(e.name) ? 'image' : 'file'} size=${13} /><span class="tree-name">${e.name}</span>${e.size != null && html`<span class="tree-size">${fmtBytes(e.size)}</span>`}
			</button>`
		})}
		${st.truncated && html`<div class="tree-err" style=${{ '--d': depth }}>Listing truncated</div>`}
		${st.entries && !entries.length && html`<div class="tree-empty" style=${{ '--d': depth }}>Empty</div>`}
	</div>`
}

function FilteredNodes({ nodes, depth, dirs, openDirs, collapsedInSearch, sel, selIsDir, onToggleDir, onOpenFile, showHidden }) {
	return html`<div class="tree-kids">
		${nodes.map((node) => {
			if (node.type === 'directory') {
				const hasFilteredKids = node.children && node.children.length > 0
				const isOpen = node.autoOpen ? !collapsedInSearch.has(node.path) : openDirs.has(node.path)
				const childSt = dirs[node.path] || {}
				return html`<div class="tree-dir" key=${node.path}>
					<button class=${cx('tree-row', 'dir', isOpen && 'open', selIsDir && sel === node.path && 'sel')} data-tree-path=${node.path} style=${{ '--d': depth }} onClick=${() => onToggleDir(node.path, node.autoOpen)} title=${node.path}>
						<${Icon} name="chevR" size=${12} class="chev" /><${Icon} name="folder" size=${13} /><span class="tree-name">${node.name}</span>${childSt.loading && html`<${Spinner} size=${10} />`}
					</button>
					${isOpen && (hasFilteredKids
						? html`<${FilteredNodes} nodes=${node.children} depth=${depth + 1} dirs=${dirs} openDirs=${openDirs} collapsedInSearch=${collapsedInSearch} sel=${sel} selIsDir=${selIsDir} onToggleDir=${onToggleDir} onOpenFile=${onOpenFile} showHidden=${showHidden} />`
						: html`<${TreeNodes} dirs=${dirs} dir=${node.path} depth=${depth + 1} openDirs=${openDirs} sel=${sel} selIsDir=${selIsDir} onToggleDir=${onToggleDir} onOpenFile=${onOpenFile} showHidden=${showHidden} />`)}
				</div>`
			}
			return html`<button key=${node.path} class=${cx('tree-row', 'file', !selIsDir && sel === node.path && 'sel')} data-tree-path=${node.path} style=${{ '--d': depth }} onClick=${() => onOpenFile(node.path)} title=${node.path}>
				<span class="chev-sp"></span><${Icon} name=${W.imageMime(node.name) ? 'image' : 'file'} size=${13} /><span class="tree-name">${node.name}</span>${node.size != null && html`<span class="tree-size">${fmtBytes(node.size)}</span>`}
			</button>`
		})}
	</div>`
}

// ------------------------------------------------------------- viewer

const PAGE = 5000

const isDirError = (e) => !!(e && e.code === 'workspace-file/not-regular-file' && ((e.details && e.details.kind === 'directory') || /is a directory/i.test(String(e.message || ''))))

function useFile(m, s, cwd, path, line, nonce, onResolvedPath, onResolvedDir) {
	const [st, setSt] = useState({ loading: true })
	useEffect(() => {
		if (!path) return
		let alive = true
		setSt({ loading: true })
		const loadOne = async (p) => {
			const img = W.imageMime(p)
			try {
				if (img) {
					const stat = await W.statFile(m, s, p)
					const b = await W.fileBlobUrl(m, s, p, img, stat.version)
					return { kind: 'image', resolvedPath: p, url: b.url, bytes: stat.bytes, absolutePath: stat.absolutePath, version: stat.version }
				}
				const startLine = line && line > PAGE ? Math.max(1, line - 200) : 1
				const v = await W.readText(m, s, p, startLine, PAGE)
				return { kind: W.isMarkdown(p) ? 'markdown' : 'text', resolvedPath: p, startLine, text: v.text, lines: v.lines, eof: v.eof, bytes: v.bytes, absolutePath: v.absolutePath, version: v.version }
			} catch (e) {
				if (e && e.code === 'workspace-file/not-text') {
					const stat = await W.statFile(m, s, p).catch(() => null)
					return { kind: 'binary', resolvedPath: p, bytes: stat && stat.bytes, absolutePath: stat && stat.absolutePath, version: stat && stat.version }
				}
				throw e
			}
		}
		;(async () => {
			try {
				return await loadOne(path)
			} catch (e) {
				if (isDirError(e)) {
					if (alive && onResolvedDir) onResolvedDir(path)
					return { kind: 'directory', resolvedPath: path }
				}
				if (e && e.code === 'workspace-file/not-found') {
					for (const cand of W.fallbackReadPaths(cwd, path)) {
						try {
							const res = await loadOne(cand)
							if (alive && onResolvedPath) onResolvedPath(cand)
							return res
						} catch (e2) {
							if (isDirError(e2)) {
								if (alive && onResolvedDir) onResolvedDir(cand)
								return { kind: 'directory', resolvedPath: cand }
							}
						}
					}
				}
				throw e
			}
		})().then((v) => { if (alive) setSt({ loading: false, ...v }) }, (e) => { if (alive) setSt({ loading: false, error: e }) })
		return () => { alive = false }
	}, [m, s, cwd, path, line && line > PAGE ? line : 0, nonce])
	const effectivePath = st.resolvedPath || path
	const more = async () => {
		const start = st.startLine || 1
		const v = await W.readText(m, s, effectivePath, start + st.lines, PAGE)
		setSt((x) => ({ ...x, text: x.text + (v.lines ? '\n' + v.text : ''), lines: x.lines + v.lines, eof: v.eof }))
	}
	const earlier = async () => {
		const start = st.startLine || 1
		if (start <= 1) return
		const prevStart = Math.max(1, start - PAGE)
		const count = start - prevStart
		const v = await W.readText(m, s, effectivePath, prevStart, count)
		setSt((x) => ({ ...x, startLine: prevStart, text: (v.lines ? v.text + '\n' : '') + x.text, lines: x.lines + v.lines }))
	}
	return [st, more, earlier]
}

export function FileViewer({ m, s, cwd, path, line, endLine, anchor, onOpenPath, onResolvedPath, onResolvedDir, onShowDiff, onClose, onAnnotate, onAskSidechat }) {
	const [nonce, setNonce] = useState(0)
	const [st, more, earlier] = useFile(m, s, cwd, path, line, nonce, onResolvedPath, onResolvedDir)
	const [wrap, setWrap] = useState(() => { try { return localStorage.getItem('fleet.wb.wrap') === '1' } catch { return false } })
	const [source, setSource] = useState(!!line)
	const [loadingMore, setLoadingMore] = useState(false)
	const [loadingEarlier, setLoadingEarlier] = useState(false)
	useEffect(() => { setSource(!!line) }, [path, line])
	useEffect(() => { try { localStorage.setItem('fleet.wb.wrap', wrap ? '1' : '0') } catch {} }, [wrap])
	const effectivePath = st.resolvedPath || path
	const rel = relOf(cwd, st.absolutePath || effectivePath)
	const crumbs = String(rel).split('/').filter(Boolean)
	const hl = useMemo(() => W.highlightLines(line, endLine), [line, endLine])
	const download = async () => {
		const mime = W.imageMime(effectivePath) || 'application/octet-stream'
		const b = await W.fileBlobUrl(m, s, effectivePath, mime, st.version || '')
		const a = Object.assign(document.createElement('a'), { href: b.url, download: W.baseName(effectivePath) })
		document.body.appendChild(a); a.click(); a.remove()
	}
	const anno = onAnnotate ? (a) => onAnnotate({ ...a, path: rel }) : null
	const sideAnno = onAskSidechat ? (a) => onAskSidechat({ ...a, path: rel }) : null
	let body
	if (st.loading) body = html`<${Loading} label="Opening file…" />`
	else if (st.error) body = html`<div class="pad"><${ErrorBox} error=${W.fileErrorText(st.error)} onRetry=${() => setNonce(nonce + 1)} /></div>`
	else if (st.kind === 'directory') body = html`<${Empty} icon="folder" title=${W.baseName(rel) || rel}>Opened directory in the file tree.</${Empty}>`
	else if (st.kind === 'image') body = html`<${FileImage} url=${st.url} name=${W.baseName(effectivePath)} />`
	else if (st.kind === 'binary') body = html`<${Empty} icon="file" title="Binary file">${st.bytes != null ? fmtBytes(st.bytes) + ' · ' : ''}No text preview. ${(st.bytes == null || st.bytes <= W.MAX_BYTES) && html`<button class="linkbtn" onClick=${download}>Download</button>`}</${Empty}>`
	else if (st.kind === 'markdown' && !source) body = html`<div class="fv-md"><${MarkdownDoc} text=${st.text} machineId=${m} sessionId=${s} path=${st.absolutePath || effectivePath} anchor=${anchor} onOpenPath=${onOpenPath} /></div>`
	else body = html`<${CodeView} text=${st.text} lang=${st.kind === 'markdown' ? 'markdown' : langOf(effectivePath)} startLine=${st.startLine || 1} highlight=${hl} wrap=${wrap} onAnnotate=${anno} onAskSidechat=${sideAnno} />`
	const textual = st.kind === 'text' || st.kind === 'markdown'
	const showsCode = textual && (st.kind !== 'markdown' || source)
	return html`<div class="fv">
		<div class="fv-h">
			<div class="fv-crumbs"><${PathLabel} path=${crumbs.join('/')} title=${st.absolutePath || effectivePath} /></div>
			<span class="fv-meta">${textual && st.lines != null ? st.lines.toLocaleString() + (st.eof && (st.startLine || 1) === 1 ? '' : '+') + ' lines' : ''}${st.bytes != null ? (textual ? ' · ' : '') + fmtBytes(st.bytes) : ''}</span>
			<div class="fv-actions">
				${st.kind === 'markdown' && html`<div class="seg sm"><button class=${cx('seg-btn', !source && 'on')} onClick=${() => setSource(false)}>Preview</button><button class=${cx('seg-btn', source && 'on')} onClick=${() => setSource(true)}>Source</button></div>`}
				${showsCode && html`<${Button} size="sm" kind=${wrap ? 'default' : 'ghost'} icon="wrap" title="Wrap long lines" onClick=${() => setWrap(!wrap)} />`}
				${onShowDiff && html`<${Button} size="sm" kind="ghost" icon="diff" title="Uncommitted changes in this file" onClick=${() => onShowDiff(st.absolutePath || effectivePath)} />`}
				<${CopyButton} text=${() => st.absolutePath || effectivePath} />
				${(textual || st.kind === 'image') && html`<${Button} size="sm" kind="ghost" icon="download" title="Download" onClick=${download} />`}
				<${Button} size="sm" kind="ghost" icon="refresh" title="Reload" onClick=${() => setNonce(nonce + 1)} />
				${onClose && html`<${Button} size="sm" kind="ghost" icon="x" title="Close file" onClick=${onClose} />`}
			</div>
		</div>
		<div class="fv-b">
			${showsCode && (st.startLine || 1) > 1 && html`<div class="pad"><${Button} size="sm" loading=${loadingEarlier} onClick=${async () => { setLoadingEarlier(true); try { await earlier() } catch {} setLoadingEarlier(false) }}>Load earlier lines (above line ${st.startLine})</${Button}></div>`}
			${body}
			${showsCode && !st.eof && html`<div class="pad"><${Button} size="sm" loading=${loadingMore} onClick=${async () => { setLoadingMore(true); try { await more() } catch {} setLoadingMore(false) }}>Load more lines</${Button}></div>`}
		</div>
	</div>`
}

export function FilesPane({ m, s, cwd, home, file, onFile, onShowDiff, online, onAnnotate, onAskSidechat }) {
	const [filter, setFilter] = useState('')
	const [showHidden, setShowHidden] = useState(false)
	const [reloadKey, setReloadKey] = useState(0)
	const [dirs, setDirs] = useState({})
	const [openDirs, setOpenDirs] = useState(() => new Set())
	const [collapsedInSearch, setCollapsedInSearch] = useState(() => new Set())
	const [crawling, setCrawling] = useState(false)
	const [crawlCapped, setCrawlCapped] = useState(false)
	const dirsRef = useRef(dirs)
	dirsRef.current = dirs
	const openRef = useRef(openDirs)
	openRef.current = openDirs
	const treeRef = useRef(null)
	const pendingScrollRef = useRef(null)
	const crawlRef = useRef({ key: '', done: false, running: false })

	const loadDir = useCallback((rawPath, force = false) => {
		const key = dirKey(rawPath)
		const cur = dirsRef.current[key]
		if (!force && cur && (cur.loading || cur.entries)) return
		setDirs((prev) => ({ ...prev, [key]: { ...(prev[key] || {}), loading: true, error: null } }))
		W.listDir(m, s, key || '.').then(
			(v) => setDirs((prev) => ({ ...prev, [key]: { loading: false, entries: v.entries, error: null, truncated: v.truncated } })),
			(e) => setDirs((prev) => ({ ...prev, [key]: { loading: false, entries: null, error: e, truncated: false } })),
		)
	}, [m, s])

	// Load root (and reload open dirs on manual refresh)
	useEffect(() => {
		if (!online) return
		crawlRef.current = { key: '', done: false, running: false }
		setCrawlCapped(false)
		if (reloadKey > 0) {
			setDirs({})
			dirsRef.current = {}
			loadDir('', true)
			for (const d of openRef.current) loadDir(d, true)
		} else {
			loadDir('', false)
		}
	}, [online, reloadKey, loadDir])

	const target = useMemo(() => W.resolveWorkspaceTarget(cwd, file, home), [cwd, file, home])
	const sel = target && target.inWorkspace ? target.workspacePath : null
	const selIsDir = !!(target && target.isDir)

	// Scope & expand ancestor directories whenever a file or directory target opens
	useEffect(() => {
		if (!online || !target || !target.inWorkspace || !target.workspacePath) return
		const wp = target.workspacePath
		const parts = wp === '.' ? [] : wp.split('/').filter(Boolean)
		if (parts.some((seg) => HIDDEN.has(seg))) setShowHidden(true)
		if (file && !file.local) setFilter('')
		const ancs = W.ancestorDirs(wp, target.isDir)
		if (ancs.length) {
			setOpenDirs((cur) => {
				let changed = false
				const next = new Set(cur)
				for (const a of ancs) if (!next.has(a)) { next.add(a); changed = true }
				return changed ? next : cur
			})
		}
		loadDir('', false)
		for (const a of ancs) loadDir(a, false)
		if (wp !== '.') pendingScrollRef.current = wp
	}, [online, target && target.workspacePath, target && target.isDir, file && file.n, loadDir])

	// Scroll the newly opened file/dir into view in the tree once its row mounts
	useEffect(() => {
		const p = pendingScrollRef.current
		if (!p || !treeRef.current) return
		const row = treeRef.current.querySelector('[data-tree-path="' + CSS.escape(p) + '"]')
		if (row) {
			row.scrollIntoView({ block: 'nearest' })
			pendingScrollRef.current = null
		}
	}, [dirs, openDirs, sel, filter])

	const tokens = useMemo(() => parseQuery(filter), [filter])
	useEffect(() => { setCollapsedInSearch(new Set()) }, [filter])

	// Bounded background BFS workspace crawl when searching so unloaded subfolders are searched too
	useEffect(() => {
		if (!online || !tokens.length) return
		const crawlKey = reloadKey + ':' + (showHidden ? '1' : '0')
		if (crawlRef.current.key === crawlKey && (crawlRef.current.done || crawlRef.current.running)) return
		let alive = true
		crawlRef.current = { key: crawlKey, done: false, running: true }
		setCrawling(true)
		setCrawlCapped(false)
		;(async () => {
			if (!dirsRef.current[''] || !dirsRef.current[''].entries) {
				try {
					const v = await W.listDir(m, s, '.')
					if (!alive) return
					const next = { ...dirsRef.current, '': { loading: false, entries: v.entries, error: null, truncated: v.truncated } }
					dirsRef.current = next
					setDirs(next)
				} catch (e) {
					if (!alive) return
					setDirs((prev) => ({ ...prev, '': { loading: false, entries: null, error: e, truncated: false } }))
					return
				}
			}
			const visited = new Set()
			let count = 0
			while (alive && count < MAX_CRAWL_DIRS) {
				const batch = nextDirsToCrawl(dirsRef.current, showHidden, visited, Math.min(6, MAX_CRAWL_DIRS - count))
				if (!batch.length) break
				for (const p of batch) visited.add(p)
				count += batch.length
				const results = await Promise.all(batch.map((p) => W.listDir(m, s, p).then(
					(v) => [p, { loading: false, entries: v.entries, error: null, truncated: v.truncated }],
					(e) => [p, { loading: false, entries: null, error: e, truncated: false }],
				)))
				if (!alive) return
				const merged = { ...dirsRef.current }
				for (const [p, entry] of results) merged[p] = entry
				dirsRef.current = merged
				setDirs(merged)
			}
			if (alive) {
				const moreLeft = count >= MAX_CRAWL_DIRS && nextDirsToCrawl(dirsRef.current, showHidden, visited, 1).length > 0
				setCrawlCapped(moreLeft)
				crawlRef.current = { key: crawlKey, done: true, running: false }
			}
		})().finally(() => {
			if (alive) setCrawling(false)
		})
		return () => {
			alive = false
			if (crawlRef.current.key === crawlKey && !crawlRef.current.done) crawlRef.current.running = false
			setCrawling(false)
		}
	}, [online, tokens.length > 0, showHidden, reloadKey, m, s])

	const toggleDir = useCallback((p, autoOpen = false) => {
		if (autoOpen) {
			setCollapsedInSearch((cur) => {
				const next = new Set(cur)
				if (next.has(p)) next.delete(p)
				else next.add(p)
				return next
			})
			return
		}
		setOpenDirs((cur) => {
			const next = new Set(cur)
			if (next.has(p)) next.delete(p)
			else { next.add(p); loadDir(p, false) }
			return next
		})
	}, [loadDir])

	const openFromTree = useCallback((p) => {
		onFile({ path: p, local: true })
	}, [onFile])

	const openFromDoc = useCallback((next) => {
		onFile(typeof next === 'string' ? { path: next } : next)
	}, [onFile])

	const handleResolvedPath = useCallback((resolved) => {
		if (!file || file.path === resolved) return
		onFile({ ...file, path: resolved })
	}, [file, onFile])

	const handleResolvedDir = useCallback((dirPath) => {
		onFile({ path: dirPath, isDir: true })
	}, [onFile])

	const filteredNodes = useMemo(() => (tokens.length ? filterTree(dirs, tokens, showHidden, '') : null), [dirs, tokens, showHidden])
	const rootSt = dirs[''] || {}
	const showViewer = !!(target && !target.isDir)

	if (!online) return html`<${Empty} icon="wifiOff" title="Machine offline">Files are read live from the machine.</${Empty}>`
	return html`<div class=${cx('files', showViewer && 'has-file')}>
		<div class="files-tree">
			<div class="files-tree-h">
				<div class="files-filter">
					${crawling ? html`<${Spinner} size=${12} />` : html`<${Icon} name="search" size=${13} />`}
					<input class="input xs" placeholder="Search files…" value=${filter} onInput=${(e) => setFilter(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Escape' && filter) { e.stopPropagation(); setFilter('') } }} />
					${filter && html`<button class="files-filter-clear" title="Clear search" aria-label="Clear search" onClick=${() => setFilter('')}><${Icon} name="x" size=${11} /></button>`}
				</div>
				<${Button} size="sm" kind=${showHidden ? 'default' : 'ghost'} icon="eye" title="Show .git, node_modules and build folders" onClick=${() => setShowHidden(!showHidden)} />
				<${Button} size="sm" kind="ghost" icon="refresh" title="Reload tree" onClick=${() => setReloadKey(reloadKey + 1)} />
			</div>
			<div class="files-tree-b" ref=${treeRef}>
				${rootSt.loading && !rootSt.entries && html`<div class="tree-empty"><${Spinner} size=${10} /> Loading…</div>`}
				${tokens.length > 0
					? (filteredNodes && filteredNodes.length > 0
						? html`<${FilteredNodes} nodes=${filteredNodes} depth=${0} dirs=${dirs} openDirs=${openDirs} collapsedInSearch=${collapsedInSearch} sel=${sel} selIsDir=${selIsDir} onToggleDir=${toggleDir} onOpenFile=${openFromTree} showHidden=${showHidden} />`
						: html`<div class="tree-empty">${crawling || rootSt.loading ? 'Searching…' : 'No matching files'}</div>`)
					: html`<${TreeNodes} dirs=${dirs} dir="" depth=${0} openDirs=${openDirs} sel=${sel} selIsDir=${selIsDir} onToggleDir=${toggleDir} onOpenFile=${openFromTree} showHidden=${showHidden} />`}
				${tokens.length > 0 && crawlCapped && !crawling && html`<div class="tree-empty">Searched first ${MAX_CRAWL_DIRS} folders</div>`}
			</div>
		</div>
		<div class="files-view">
			${showViewer
				? html`<${FileViewer} key=${target.readPath + '|' + (target.line || '') + '|' + (target.endLine || '') + '|' + (target.anchor || '')} m=${m} s=${s} cwd=${cwd} path=${target.readPath} line=${target.line} endLine=${target.endLine} anchor=${target.anchor} onOpenPath=${openFromDoc} onResolvedPath=${handleResolvedPath} onResolvedDir=${handleResolvedDir} onShowDiff=${onShowDiff} onClose=${() => onFile(null)} onAnnotate=${onAnnotate} onAskSidechat=${onAskSidechat} />`
				: target && target.isDir
					? html`<${Empty} icon="folder" title=${target.workspacePath === '.' ? W.baseName(cwd) : target.workspacePath}>Expanded in the file tree. Pick a file to view it.</${Empty}>`
					: html`<${Empty} icon="file" title="Pick a file">Browse the session workspace. Click any line number to attach an annotation to the composer or side chat.</${Empty}>`}
		</div>
	</div>`
}

// ------------------------------------------------------------- changes (working tree + commits + git writes + PR)

const STATUS = { M: ['modified', 'warn'], A: ['added', 'ok'], D: ['deleted', 'err'], R: ['renamed', 'info'], C: ['copied', 'info'], T: ['type changed', 'warn'], U: ['conflict', 'err'], '?': ['untracked', 'ok'] }
const stLetter = (s) => (s === '?' ? 'U' : s || '·')

export function ChangesPane({ m, cwd, online, readOnly, focusFile, onOpenFile, refreshKey, onAnnotate, onAskSidechat }) {
	const [scope, setScope] = useState('wt') // 'wt' | 'commits'
	const [commits, setCommits] = useState(null)
	const [selCommit, setSelCommit] = useState(null)
	const [st, setSt] = useState({ loading: true })
	const [sel, setSel] = useState(null)
	const [checked, setChecked] = useState(null) // Set<path> when user toggles selective commit
	const [commitMsg, setCommitMsg] = useState('')
	const [prForm, setPrForm] = useState(false)
	const [prTitle, setPrTitle] = useState('')
	const [prBase, setPrBase] = useState('')
	const [prBody, setPrBody] = useState('')
	const [prDraft, setPrDraft] = useState(false)
	const [revForm, setRevForm] = useState(false)
	const [revEvent, setRevEvent] = useState('APPROVE')
	const [revBody, setRevBody] = useState('')
	const [mode, setMode] = useState(() => { try { return localStorage.getItem('fleet.diff.mode') || (innerWidth > 1500 ? 'split' : 'unified') } catch { return 'unified' } })
	const [nonce, setNonce] = useState(0)
	const repos = useStore((s) => s.repos)
	const github = useStore((s) => s.github)
	const checkout = useMemo(() => (cwd ? checkoutFor({ repos, github }, m, cwd) : null), [repos, github, m, cwd])
	useEffect(() => { try { localStorage.setItem('fleet.diff.mode', mode) } catch {} }, [mode])

	// Load local commit log when Commits tab is active
	useEffect(() => {
		if (!online || !cwd || scope !== 'commits') return
		let alive = true
		W.gitLog(m, cwd, 30).then((v) => {
			if (!alive) return
			const list = (v && v.commits) || []
			setCommits(list)
			if (!selCommit && list.length) setSelCommit(list[0].sha)
		}, () => { if (alive) setCommits([]) })
		return () => { alive = false }
	}, [m, cwd, online, scope, nonce, refreshKey])

	// Load diff (working tree or selected commit)
	useEffect(() => {
		if (!online || !cwd) return
		if (scope === 'commits' && !selCommit) return
		let alive = true
		setSt((x) => ({ ...x, loading: true, error: null }))
		W.gitDiff(m, cwd, undefined, 3, scope === 'commits' ? selCommit : undefined).then(
			(v) => { if (alive) { setSt({ loading: false, v, files: parsePatch(v.patch || '') }); if (scope === 'wt') setChecked(null) } },
			(e) => { if (alive) setSt({ loading: false, error: e }) },
		)
		return () => { alive = false }
	}, [m, cwd, online, nonce, refreshKey, scope, selCommit])

	useEffect(() => { if (focusFile && st.v && scope === 'wt') setSel(relOf(st.v.root, focusFile)) }, [focusFile, st.v, scope])

	if (!online) return html`<${Empty} icon="wifiOff" title="Machine offline">Changes are read live from the machine.</${Empty}>`
	if (st.error) {
		const code = st.error.code
		return html`<div class="pad">${code === 'git/not-a-repo'
			? html`<${Empty} icon="git" title="Not a git repository">${cwd} is not inside a git checkout.</${Empty}>`
			: html`<${ErrorBox} error=${code === 'fleet/forbidden' ? 'This machine’s agent predates diffs; it updates automatically on reconnect.' : st.error} onRetry=${() => setNonce(nonce + 1)} />`}</div>`
	}
	if (!st.v) return html`<${Loading} label=${scope === 'commits' ? 'Loading commits…' : 'Reading working tree…'} />`

	const v = st.v
	const byPath = new Map(st.files.map((f) => [f.path, f]))
	const rows = (v.files || []).map((f) => ({ ...f, parsed: byPath.get(f.path) || (f.oldPath && byPath.get(f.oldPath)) || null }))
	const totals = rows.reduce((t, f) => ({ a: t.a + (f.additions || 0), d: t.d + (f.deletions || 0) }), { a: 0, d: 0 })
	const shown = sel ? rows.filter((f) => f.path === sel) : rows
	const selectedFiles = checked ? rows.filter((f) => checked.has(f.path)).map((f) => f.path) : rows.map((f) => f.path)
	const toggleFileCheck = (path, e) => {
		e.stopPropagation()
		setChecked((cur) => {
			const next = new Set(cur || rows.map((f) => f.path))
			if (next.has(path)) next.delete(path); else next.add(path)
			return next
		})
	}
	const coSt = checkout && checkout.st
	const gh = checkout && checkout.gh
	const openPr = coSt && coSt.pull
	const canWrite = !readOnly && scope === 'wt'

	const doCommit = async (andPush = false) => {
		const msg = commitMsg.trim()
		if (!msg) { toast('Enter a commit message first', 'error'); return }
		if (!selectedFiles.length) { toast('Select at least one file to commit', 'error'); return }
		const allSel = !checked || selectedFiles.length === rows.length
		const r = await W.gitCommit(m, v.root, msg, allSel ? { all: true } : { files: selectedFiles })
		setCommitMsg('')
		toast('Committed ' + (r && r.sha ? r.sha.slice(0, 7) : ''), 'ok')
		if (andPush) {
			await W.gitPush(m, v.root, { setUpstream: !(checkout && checkout.upstream) })
			toast('Pushed ' + (v.branch || ''), 'ok')
		}
		setNonce((x) => x + 1)
	}
	const doPush = async () => {
		await W.gitPush(m, v.root, { setUpstream: !(checkout && checkout.upstream) })
		toast('Pushed ' + (v.branch || ''), 'ok')
		setNonce((x) => x + 1)
	}
	const doPull = async () => {
		await W.gitPull(m, v.root)
		toast('Pulled ' + (v.branch || ''), 'ok')
		setNonce((x) => x + 1)
	}
	const openPrPanel = () => {
		setPrForm(!prForm)
		setRevForm(false)
		if (!prTitle) setPrTitle((checkout && checkout.head && checkout.head.subject) || v.branch || '')
		if (!prBase) setPrBase((gh && gh.defaultBranch) || 'main')
	}
	const submitPr = async () => {
		if (!checkout || !checkout.github || !v.branch) { toast('No linked GitHub repository for this checkout', 'error'); return }
		const r = await createPullRequest({ owner: checkout.github.owner, name: checkout.github.name, title: prTitle.trim(), body: prBody, head: v.branch, base: prBase.trim() || 'main', draft: prDraft })
		setPrForm(false); setPrTitle(''); setPrBody('')
		toast('Opened PR #' + (r && r.number), 'ok')
	}
	const submitReview = async () => {
		if (!checkout || !checkout.github || !openPr) return
		await reviewPullRequest({ owner: checkout.github.owner, name: checkout.github.name, number: openPr.number, event: revEvent, body: revBody })
		setRevForm(false); setRevBody('')
		toast('Submitted ' + revEvent.toLowerCase().replace('_', ' ') + ' on PR #' + openPr.number, 'ok')
	}

	return html`<div class="changes">
		<div class="changes-h">
			<div class="seg sm">
				<button class=${cx('seg-btn', scope === 'wt' && 'on')} onClick=${() => { setScope('wt'); setSel(null) }}>Working tree</button>
				<button class=${cx('seg-btn', scope === 'commits' && 'on')} onClick=${() => { setScope('commits'); setSel(null) }}>Commits</button>
			</div>
			<span class="chip mono sm"><${Icon} name="gitBranch" size=${11} />${v.branch || (v.head ? v.head.slice(0, 7) : 'no commits')}</span>
			<span class="muted sm nowrap hide-sm">${rows.length} file${rows.length === 1 ? '' : 's'}</span>
			<${DiffStat} additions=${totals.a} deletions=${totals.d} />
			${v.truncated && html`<span class="tag tone-warn">truncated</span>`}
			<span class="grow"></span>
			${canWrite && html`<${AsyncButton} size="sm" kind="ghost" icon="download" title="git pull --ff-only" onClick=${doPull}>Pull${coSt && coSt.behind > 0 ? ' ↓' + coSt.behind : ''}</${AsyncButton}>`}
			${canWrite && html`<${AsyncButton} size="sm" kind=${coSt && coSt.ahead > 0 ? 'primary' : 'ghost'} icon="upload" title="git push" onClick=${doPush}>Push${coSt && coSt.ahead > 0 ? ' ↑' + coSt.ahead : ''}</${AsyncButton}>`}
			${canWrite && checkout && checkout.github && !openPr && v.branch && v.branch !== (gh && gh.defaultBranch) && html`<${Button} size="sm" kind=${prForm ? 'default' : 'ghost'} icon="fork" onClick=${openPrPanel}>Open PR</${Button}>`}
			${canWrite && checkout && checkout.github && openPr && html`<${Button} size="sm" kind=${revForm ? 'default' : 'ghost'} icon="check" onClick=${() => { setRevForm(!revForm); setPrForm(false) }}>Review #${openPr.number}</${Button}>`}
			<div class="seg sm hide-sm"><button class=${cx('seg-btn', mode === 'unified' && 'on')} onClick=${() => setMode('unified')}>Unified</button><button class=${cx('seg-btn', mode === 'split' && 'on')} onClick=${() => setMode('split')}>Split</button></div>
			<${Button} size="sm" kind="ghost" icon="refresh" loading=${st.loading} title="Refresh" onClick=${() => setNonce(nonce + 1)} />
		</div>

		${prForm && html`<div class="git-panel">
			<div class="row wrap">
				<input class="input sm grow" placeholder="Pull request title" value=${prTitle} onInput=${(e) => setPrTitle(e.currentTarget.value)} />
				<input class="input sm mono" style="width:130px" placeholder="base branch" value=${prBase} onInput=${(e) => setPrBase(e.currentTarget.value)} title="Base branch" />
				<label class="chk"><input type="checkbox" checked=${prDraft} onChange=${(e) => setPrDraft(e.currentTarget.checked)} /> draft</label>
			</div>
			<textarea class="input sm" rows="2" placeholder="Description (optional)" value=${prBody} onInput=${(e) => setPrBody(e.currentTarget.value)}></textarea>
			<div class="row end">
				<span class="muted sm mono">${v.branch} → ${prBase || 'main'}</span><span class="grow"></span>
				<${Button} size="sm" kind="ghost" onClick=${() => setPrForm(false)}>Cancel</${Button}>
				<${AsyncButton} size="sm" kind="primary" icon="fork" disabled=${!prTitle.trim()} onClick=${submitPr}>Create PR</${AsyncButton}>
			</div>
		</div>`}

		${revForm && openPr && html`<div class="git-panel">
			<div class="row wrap">
				<span class="sm"><strong>PR #${openPr.number}</strong> ${truncate(openPr.title, 60)}</span><span class="grow"></span>
				<div class="seg sm">
					<button class=${cx('seg-btn', revEvent === 'APPROVE' && 'on')} onClick=${() => setRevEvent('APPROVE')}>Approve</button>
					<button class=${cx('seg-btn', revEvent === 'COMMENT' && 'on')} onClick=${() => setRevEvent('COMMENT')}>Comment</button>
					<button class=${cx('seg-btn', revEvent === 'REQUEST_CHANGES' && 'on')} onClick=${() => setRevEvent('REQUEST_CHANGES')}>Request changes</button>
				</div>
			</div>
			<textarea class="input sm" rows="2" placeholder=${revEvent === 'APPROVE' ? 'Optional approval note…' : 'Review comment (required)…'} value=${revBody} onInput=${(e) => setRevBody(e.currentTarget.value)}></textarea>
			<div class="row end">
				<${Button} size="sm" kind="ghost" onClick=${() => setRevForm(false)}>Cancel</${Button}>
				<${AsyncButton} size="sm" kind="primary" icon="check" disabled=${revEvent !== 'APPROVE' && !revBody.trim()} onClick=${submitReview}>Submit review</${AsyncButton}>
			</div>
		</div>`}

		${scope === 'commits' && html`<div class="commit-strip">
			${!commits ? html`<span class="muted sm"><${Spinner} size=${10} /> Loading commits…</span>`
				: !commits.length ? html`<span class="muted sm">No commits on this branch</span>`
				: commits.map((c) => html`<button key=${c.sha} class=${cx('commit-pill', selCommit === c.sha && 'sel')} onClick=${() => { setSelCommit(c.sha); setSel(null) }} title=${c.subject + ' · ' + c.author + ' · ' + c.date}>
					<span class="mono sha">${c.shortSha}</span>
					<span class="ellipsis">${c.subject}</span>
					${c.unpushed && html`<span class="tag tone-accent">local</span>`}
				</button>`)}
		</div>`}

		${canWrite && rows.length > 0 && html`<div class="commit-bar">
			<input class="input sm grow" placeholder=${'Commit message (' + selectedFiles.length + '/' + rows.length + ' files)…'} value=${commitMsg} onInput=${(e) => setCommitMsg(e.currentTarget.value)} onKeyDown=${(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); doCommit(false) } }} />
			<${AsyncButton} size="sm" kind="primary" icon="gitCommit" disabled=${!commitMsg.trim() || !selectedFiles.length} onClick=${() => doCommit(false)}>Commit</${AsyncButton}>
			<${AsyncButton} size="sm" kind="default" icon="upload" disabled=${!commitMsg.trim() || !selectedFiles.length} onClick=${() => doCommit(true)}>Commit & Push</${AsyncButton}>
		</div>`}

		${scope === 'commits' && v.commit && html`<div class="commit-meta-bar"><span class="mono sha">${v.commit.shortSha}</span><strong>${v.commit.subject}</strong><span class="muted sm">${v.commit.author} · ${timeAgo(v.commit.date)}</span></div>`}

		${!rows.length ? html`<${Empty} icon="check" title=${scope === 'commits' ? 'No files in commit' : 'Working tree clean'}>${scope === 'commits' ? 'Select another commit above.' : 'No uncommitted changes in ' + W.baseName(v.root) + '.'}</${Empty}>` : html`<div class="changes-b">
			<div class="changes-list">
				<button class=${cx('cl-row', !sel && 'sel')} onClick=${() => setSel(null)}><span class="cl-st tone-muted">∗</span><span class="cl-path">All files</span><${DiffStat} additions=${totals.a} deletions=${totals.d} /></button>
				${rows.map((f) => { const [label, tone] = STATUS[f.status] || ['changed', 'muted']; const isChk = !checked || checked.has(f.path); return html`<button key=${f.path} class=${cx('cl-row', sel === f.path && 'sel')} onClick=${() => setSel(f.path)} title=${label + ': ' + f.path}>
					${canWrite && html`<input type="checkbox" class="cl-chk" checked=${isChk} onClick=${(e) => toggleFileCheck(f.path, e)} title="Include in commit" />`}
					<span class=${'cl-st tone-' + tone}>${stLetter(f.status)}</span>
					<span class="cl-path"><${PathLabel} path=${f.path} /></span>
					${f.binary ? html`<span class="tag">bin</span>` : html`<${DiffStat} additions=${f.additions} deletions=${f.deletions} />`}
				</button>` })}
			</div>
			<div class="changes-files">${shown.map((f) => html`<${FileDiff} key=${f.path + ':' + (selCommit || 'wt')} f=${f} mode=${mode} root=${v.root} onOpenFile=${onOpenFile} solo=${!!sel} onAnnotate=${onAnnotate} onAskSidechat=${onAskSidechat} />`)}</div>
		</div>`}
	</div>`
}

function FileDiff({ f, mode, root, onOpenFile, solo, onAnnotate, onAskSidechat }) {
	const big = (f.additions || 0) + (f.deletions || 0) > 1500
	const [open, setOpen] = useState(solo || !big)
	const [label, tone] = STATUS[f.status] || ['changed', 'muted']
	const anno = onAnnotate ? (a) => onAnnotate({ ...a, path: f.path }) : null
	const sideAnno = onAskSidechat ? (a) => onAskSidechat({ ...a, path: f.path }) : null
	return html`<div class=${cx('fdiff', open && 'open')}>
		<div class="fdiff-h">
			<button class="fdiff-toggle" onClick=${() => setOpen(!open)} aria-label="Toggle"><${Icon} name="chevR" size=${12} class="chev" /></button>
			<span class=${'cl-st tone-' + tone} title=${label}>${stLetter(f.status)}</span>
			<button class="fdiff-path" disabled=${f.status === 'D'} onClick=${() => onOpenFile && onOpenFile(W.joinPath(root, f.path))} title=${f.status === 'D' ? f.path : 'Open ' + f.path}>${f.oldPath && f.oldPath !== f.path ? html`<span class="muted">${W.baseName(f.oldPath)} → </span>` : null}<${PathLabel} path=${f.path} /></button>
			<${DiffStat} additions=${f.additions} deletions=${f.deletions} />
		</div>
		${open && html`<div class="fdiff-b">${f.binary ? html`<div class="diff-empty">Binary file</div>` : f.tooLarge ? html`<div class="diff-empty">Untracked file too large to diff</div>` : f.parsed && f.parsed.hunks.length ? html`<${DiffHunks} hunks=${f.parsed.hunks} lang=${langOf(f.path)} mode=${mode} onAnnotate=${anno} onAskSidechat=${sideAnno} />` : html`<div class="diff-empty">${f.status === 'R' ? 'Renamed without content changes' : 'No textual diff'}</div>`}</div>`}
		${!open && big && html`<button class="code-more" onClick=${() => setOpen(true)}>Large diff (${((f.additions || 0) + (f.deletions || 0)).toLocaleString()} lines) — show</button>`}
	</div>`
}
