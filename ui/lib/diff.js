// Pure diff model: line diffs (Myers), unified-patch parsing, intraline (word) highlights,
// and diffs derived from edit/write tool calls. No DOM access: importable from node
// (see diff.test.mjs).
//
//   const d = diffTexts(oldText, newText)      // { hunks, additions, deletions }
//   const files = parsePatch(gitPatchText)     // [{ path, oldPath, status, hunks, additions, deletions, binary }]
//   const e = editDiffOf(toolName, args)       // { path, oldText, newText, kind } | null

// ------------------------------------------------------------- line diff

export function splitLines(text) {
	if (text == null || text === '') return []
	const s = String(text).replace(/\r\n?/g, '\n')
	const lines = s.split('\n')
	if (lines.length && lines[lines.length - 1] === '') lines.pop()
	return lines
}

/**
 * Myers O(ND) shortest edit script over two line arrays, after trimming the common
 * prefix and suffix. When the edit distance exceeds maxD the middle is reported as a
 * plain delete-then-insert block (keeps huge rewrites fast).
 * @returns ops [{ t: ' ' | '-' | '+', text, a?: oldLineNo, b?: newLineNo }]
 */
export function diffLines(a, b, maxD = 1500) {
	let pre = 0
	while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
	let suf = 0
	while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
	const A = a.slice(pre, a.length - suf)
	const B = b.slice(pre, b.length - suf)
	const mid = myers(A, B, maxD)
	const ops = []
	for (let i = 0; i < pre; i++) ops.push({ t: ' ', text: a[i], a: i + 1, b: i + 1 })
	let ai = pre, bi = pre
	for (const op of mid) {
		if (op === ' ') { ops.push({ t: ' ', text: a[ai], a: ai + 1, b: bi + 1 }); ai++; bi++ }
		else if (op === '-') { ops.push({ t: '-', text: a[ai], a: ai + 1 }); ai++ }
		else { ops.push({ t: '+', text: b[bi], b: bi + 1 }); bi++ }
	}
	for (let i = 0; i < suf; i++) ops.push({ t: ' ', text: a[ai + i], a: ai + i + 1, b: bi + i + 1 })
	return ops
}

function myers(A, B, maxD) {
	const N = A.length, M = B.length
	if (!N && !M) return []
	if (!N) return Array(M).fill('+')
	if (!M) return Array(N).fill('-')
	const max = Math.min(N + M, maxD)
	const off = max + 1
	const V = new Int32Array(2 * max + 3)
	const trace = []
	let found = -1
	for (let d = 0; d <= max; d++) {
		trace.push(V.slice())
		for (let k = -d; k <= d; k += 2) {
			let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1
			let y = x - k
			while (x < N && y < M && A[x] === B[y]) { x++; y++ }
			V[off + k] = x
			if (x >= N && y >= M) { found = d; break }
		}
		if (found >= 0) break
	}
	if (found < 0) return [...Array(N).fill('-'), ...Array(M).fill('+')]
	const out = []
	let x = N, y = M
	for (let d = found; d > 0; d--) {
		const Vd = trace[d]
		const k = x - y
		const prevK = k === -d || (k !== d && Vd[off + k - 1] < Vd[off + k + 1]) ? k + 1 : k - 1
		const px = Vd[off + prevK]
		const py = px - prevK
		while (x > px && y > py) { out.push(' '); x--; y-- }
		if (x === px) { out.push('+'); y-- } else { out.push('-'); x-- }
	}
	while (x > 0 && y > 0) { out.push(' '); x--; y-- }
	return out.reverse()
}

/** Group ops into hunks with N lines of context. */
export function toHunks(ops, context = 3) {
	const hunks = []
	const n = ops.length
	let i = 0
	while (i < n) {
		while (i < n && ops[i].t === ' ') i++
		if (i >= n) break
		const start = Math.max(0, i - context)
		let end = i
		let j = i
		while (j < n) {
			if (ops[j].t !== ' ') { end = j; j++; continue }
			let k = j
			while (k < n && ops[k].t === ' ') k++
			if (k < n && k - j <= 2 * context) { j = k; continue }
			break
		}
		const stop = Math.min(n, end + 1 + context)
		hunks.push(hunkOf(ops.slice(start, stop)))
		i = stop
	}
	return hunks
}

function hunkOf(lines) {
	const firstA = lines.find((l) => l.a != null)
	const firstB = lines.find((l) => l.b != null)
	return {
		oldStart: firstA ? firstA.a : 0, oldLines: lines.filter((l) => l.t !== '+').length,
		newStart: firstB ? firstB.b : 0, newLines: lines.filter((l) => l.t !== '-').length,
		header: '',
		lines,
	}
}

/** Diff two texts. lineOffset shifts line numbers (a snippet that starts at file line lineOffset+1). */
export function diffTexts(oldText, newText, { context = 3, lineOffset = 0, full = false } = {}) {
	const ops = diffLines(splitLines(oldText), splitLines(newText))
	if (lineOffset) for (const o of ops) { if (o.a != null) o.a += lineOffset; if (o.b != null) o.b += lineOffset }
	let additions = 0, deletions = 0
	for (const o of ops) { if (o.t === '+') additions++; else if (o.t === '-') deletions++ }
	const hunks = full ? (ops.length ? [hunkOf(ops)] : []) : toHunks(ops, context)
	return { hunks, additions, deletions }
}

// ------------------------------------------------------------- unified patch

const unq = (p) => {
	if (p == null) return p
	let s = p.trim()
	if (s.startsWith('"') && s.endsWith('"')) { try { s = JSON.parse(s) } catch { s = s.slice(1, -1) } }
	return s
}
const stripAB = (p) => (p && /^[ab]\//.test(p) ? p.slice(2) : p)

/** Parse git diff output into files. Tolerates plain ---/+++ patches without a diff --git line. */
export function parsePatch(text) {
	const files = []
	let f = null
	let h = null
	let a = 0, b = 0
	const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
	const begin = (oldPath, newPath) => {
		f = { oldPath, newPath, path: newPath || oldPath, status: 'M', binary: false, hunks: [], additions: 0, deletions: 0, meta: [] }
		files.push(f)
		h = null
	}
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]
		if (h) {
			const remainingOld = a < h.oldStart + h.oldLines
			const remainingNew = b < h.newStart + h.newLines
			const c = line[0]
			if (c === '\\') { const last = h.lines[h.lines.length - 1]; if (last) last.noEol = true; continue }
			if (remainingOld || remainingNew) {
				if (c === '+') { h.lines.push({ t: '+', text: line.slice(1), b: b++ }); f.additions++; continue }
				if (c === '-') { h.lines.push({ t: '-', text: line.slice(1), a: a++ }); f.deletions++; continue }
				if (c === ' ' || line === '') { h.lines.push({ t: ' ', text: line.slice(1), a: a++, b: b++ }); continue }
			}
			h = null
		}
		if (line.startsWith('diff --git ')) {
			const m = /^diff --git ("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|\S+)$/.exec(line)
			begin(m ? stripAB(unq(m[1])) : null, m ? stripAB(unq(m[2])) : null)
			continue
		}
		if (line.startsWith('--- ') && (lines[i + 1] || '').startsWith('+++ ')) {
			const op = unq(line.slice(4).split('\t')[0])
			const np = unq(lines[i + 1].slice(4).split('\t')[0])
			if (!f || f.hunks.length) begin(op === '/dev/null' ? null : stripAB(op), np === '/dev/null' ? null : stripAB(np))
			if (op === '/dev/null') { f.status = 'A'; f.oldPath = null } else f.oldPath = stripAB(op)
			if (np === '/dev/null') { f.status = 'D'; f.newPath = null } else f.newPath = stripAB(np)
			f.path = f.newPath || f.oldPath
			i++
			continue
		}
		if (!f) continue
		const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line)
		if (hm) {
			h = { oldStart: +hm[1], oldLines: hm[2] == null ? 1 : +hm[2], newStart: +hm[3], newLines: hm[4] == null ? 1 : +hm[4], header: hm[5] || '', lines: [] }
			f.hunks.push(h)
			a = h.oldStart; b = h.newStart
			continue
		}
		if (line.startsWith('new file mode')) f.status = 'A'
		else if (line.startsWith('deleted file mode')) f.status = 'D'
		else if (line.startsWith('rename from ')) { f.oldPath = unq(line.slice(12)); f.status = 'R' }
		else if (line.startsWith('rename to ')) { f.newPath = unq(line.slice(10)); f.path = f.newPath; f.status = 'R' }
		else if (line.startsWith('copy from ')) { f.oldPath = unq(line.slice(10)); f.status = 'C' }
		else if (line.startsWith('copy to ')) { f.newPath = unq(line.slice(8)); f.path = f.newPath; f.status = 'C' }
		else if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) f.binary = true
		else if (line.startsWith('old mode') || line.startsWith('new mode') || line.startsWith('similarity index')) f.meta.push(line)
	}
	return files
}

// ------------------------------------------------------------- intraline

const TOKEN_RE = /[A-Za-z0-9_\u00C0-\uFFFF]+|\s+|[^A-Za-z0-9_\s]/g
const tokens = (s) => s.match(TOKEN_RE) || []

/**
 * Character ranges that differ between two lines, by word-level diff.
 * @returns {{ del: number[][], ins: number[][] } | null} null when the lines are too different to pair.
 */
export function intraline(oldLine, newLine) {
	if (oldLine === newLine) return { del: [], ins: [] }
	if (oldLine.length > 1000 || newLine.length > 1000) return null
	const A = tokens(oldLine), B = tokens(newLine)
	const ops = myers(A, B, 400)
	const del = [], ins = []
	let ai = 0, bi = 0, ap = 0, bp = 0, same = 0
	for (const op of ops) {
		if (op === ' ') { ap += A[ai].length; bp += B[bi].length; same += A[ai].trim() ? A[ai].length : 0; ai++; bi++ }
		else if (op === '-') { push(del, ap, ap + A[ai].length); ap += A[ai].length; ai++ }
		else { push(ins, bp, bp + B[bi].length); bp += B[bi].length; bi++ }
	}
	const denom = Math.max(oldLine.replace(/\s/g, '').length, newLine.replace(/\s/g, '').length, 1)
	if (same / denom < 0.35) return null
	return { del, ins }
}
function push(arr, s, e) {
	const last = arr[arr.length - 1]
	if (last && last[1] === s) last[1] = e
	else arr.push([s, e])
}

/** Pair each change block's '-' and '+' lines and attach line.hl = [[start, end], ...]. Mutates lines. */
export function markIntraline(lines) {
	let i = 0
	while (i < lines.length) {
		if (lines[i].t !== '-') { i++; continue }
		let j = i
		while (j < lines.length && lines[j].t === '-') j++
		let k = j
		while (k < lines.length && lines[k].t === '+') k++
		const dels = j - i, adds = k - j
		if (adds && dels && dels <= 40 && adds <= 40) {
			for (let p = 0; p < Math.min(dels, adds); p++) {
				const r = intraline(lines[i + p].text, lines[j + p].text)
				if (r) { lines[i + p].hl = r.del; lines[j + p].hl = r.ins }
			}
		}
		i = k
	}
	return lines
}

/** Rows for a side-by-side view: [{ left: line|null, right: line|null }]. */
export function splitRows(lines) {
	const rows = []
	let i = 0
	while (i < lines.length) {
		const l = lines[i]
		if (l.t === ' ') { rows.push({ left: l, right: l }); i++; continue }
		let j = i
		while (j < lines.length && lines[j].t === '-') j++
		let k = j
		while (k < lines.length && lines[k].t === '+') k++
		const dels = lines.slice(i, j), adds = lines.slice(j, k)
		for (let p = 0; p < Math.max(dels.length, adds.length); p++) rows.push({ left: dels[p] || null, right: adds[p] || null })
		i = k > i ? k : i + 1
	}
	return rows
}

// ------------------------------------------------------------- tool calls

const str = (v) => (typeof v === 'string' ? v : '')

/**
 * Diff intent of an edit-like tool call (DSH edit/write/str_replace_editor, Cursor
 * edit_file/search_replace, Claude-style Edit/Write/MultiEdit).
 * @returns {{ path, kind: 'edit'|'write'|'create', oldText: string|null, newText: string, replaceAll?: boolean, edits?: number } | null}
 */
export function editDiffOf(name, args) {
	if (!args || typeof args !== 'object') return null
	const n = String(name || '').toLowerCase()
	const path = args.file_path ?? args.filePath ?? args.path ?? args.target_file ?? args.file
	if (typeof path !== 'string' || !path.trim()) return null
	if (n === 'str_replace_editor' || n === 'str_replace_based_edit_tool') {
		if (args.command === 'create') return { path, kind: 'create', oldText: null, newText: str(args.file_text) }
		if (args.command === 'str_replace') return { path, kind: 'edit', oldText: str(args.old_str), newText: str(args.new_str) }
		if (args.command === 'insert') return { path, kind: 'edit', oldText: '', newText: str(args.new_str ?? args.insert_text) }
		return null
	}
	if (n === 'write' || n === 'write_file' || n === 'create_file') {
		const content = args.content ?? args.file_text ?? args.contents
		return typeof content === 'string' ? { path, kind: 'write', oldText: null, newText: content } : null
	}
	if (n === 'edit' || n === 'edit_file' || n === 'search_replace' || n === 'replace' || n === 'str_replace') {
		const o = args.old_string ?? args.oldString ?? args.old_str
		const nw = args.new_string ?? args.newString ?? args.new_str
		if (typeof o === 'string' && typeof nw === 'string') return { path, kind: 'edit', oldText: o, newText: nw, replaceAll: !!args.replace_all }
		return null
	}
	if (n === 'multiedit' || n === 'multi_edit') {
		const edits = Array.isArray(args.edits) ? args.edits.filter((e) => e && typeof e.old_string === 'string' && typeof e.new_string === 'string') : []
		if (!edits.length) return null
		return { path, kind: 'edit', oldText: edits.map((e) => e.old_string).join('\n'), newText: edits.map((e) => e.new_string).join('\n'), edits: edits.length }
	}
	return null
}

/** +/- counts for a tool edit. */
export function editStats(e) {
	if (!e) return null
	if (e.oldText == null) return { additions: splitLines(e.newText).length, deletions: 0 }
	const d = diffTexts(e.oldText, e.newText)
	return { additions: d.additions, deletions: d.deletions }
}

/** 1-based line where snippet starts inside content, or 0 when absent. */
export function locateSnippet(content, snippet) {
	if (!content || !snippet) return 0
	const i = content.indexOf(snippet)
	if (i < 0) return 0
	let line = 1
	for (let p = 0; p < i; p++) if (content.charCodeAt(p) === 10) line++
	return line
}
