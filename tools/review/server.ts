import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { dirname, resolve, extname, join } from 'node:path'
import { execFileSync, execFile } from 'node:child_process'
import { promisify, parseArgs } from 'node:util'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { parseTables, expand } from '../../src/html.ts'
import { renderGrid } from '../../src/render.ts'
import type { Grid, Labels, RowRole, ColRole, TableKind, Orientation } from '../../src/types.ts'

// Local human review tool for test-set labels.
//   node tools/review/server.ts [--in data/test/candidates.jsonl] [--out data/test/human.jsonl] [--port 8787]

const { values: args } = parseArgs({
	options: {
		in: { type: 'string', default: 'data/test/candidates.jsonl' },
		out: { type: 'string', default: 'data/test/human.jsonl' },
		port: { type: 'string', default: '8787' },
	},
})
const inPath = resolve(args.in)
const outPath = resolve(args.out)
const port = Number(args.port)

const ROW_ROLES: RowRole[] = ['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation']
const COL_ROLES: ColRole[] = ['stub', 'data', 'spacer']
const KINDS: TableKind[] = ['data', 'layout']
const ORIENTATIONS: Orientation[] = ['columns', 'rows']

type RawLabel = { kind?: unknown; orientation?: unknown; rows?: unknown; cols?: unknown }
type Labeller = { model?: unknown; labels?: RawLabel } | null | undefined
type Rec = Record<string, any> & { id: string }

const die = (msg: string): never => {
	process.stderr.write(`review: ${msg}\n`)
	process.exit(1)
}

// ---------- input / output files ----------

if (!existsSync(inPath)) die(`input file not found: ${inPath}\n  pass --in <file.jsonl> (one TableRecord per line)`)

const records: Rec[] = []
{
	const seen = new Set<string>()
	let bad = 0, dup = 0
	for (const line of readFileSync(inPath, 'utf8').split('\n')) {
		if (!line.trim()) continue
		let x: any
		try { x = JSON.parse(line) } catch { bad++; continue }
		if (!x || typeof x !== 'object' || x.id == null) { bad++; continue }
		x.id = String(x.id)
		if (seen.has(x.id)) { dup++; continue }
		seen.add(x.id)
		records.push(x)
	}
	if (bad) process.stderr.write(`review: skipped ${bad} unreadable lines in ${inPath}\n`)
	if (dup) process.stderr.write(`review: skipped ${dup} duplicate ids in ${inPath}\n`)
	if (!records.length) die(`no records in ${inPath}`)
}

// Output lines in file order; a re-save replaces the line in place.
const outLines: { id: string | null; line: string }[] = []
const saved = new Map<string, Rec>()
if (existsSync(outPath)) {
	for (const line of readFileSync(outPath, 'utf8').split('\n')) {
		if (!line.trim()) continue
		let x: any = null
		try { x = JSON.parse(line) } catch {}
		const id = x && x.id != null ? String(x.id) : null
		if (id && saved.has(id)) {
			const k = outLines.findIndex((o) => o.id === id)
			outLines[k] = { id, line }
		} else outLines.push({ id, line })
		if (id) saved.set(id, x)
	}
}

const writeOut = () => {
	mkdirSync(dirname(outPath), { recursive: true })
	const tmp = `${outPath}.tmp-${process.pid}`
	writeFileSync(tmp, outLines.map((o) => o.line + '\n').join(''))
	renameSync(tmp, outPath)
}

const savedCount = () => records.reduce((n, r) => n + (saved.has(r.id) ? 1 : 0), 0)

// ---------- grids and defaults ----------

const isGrid = (g: any): g is Grid =>
	g && typeof g === 'object' && Number.isInteger(g.nRows) && Number.isInteger(g.nCols) && Array.isArray(g.cells)

const gridCache = new Map<number, { grid: Grid | null; error: string | null }>()
const gridOf = (i: number) => {
	let v = gridCache.get(i)
	if (v) return v
	const rec = records[i]
	v = { grid: null, error: null }
	try {
		if (typeof rec.html === 'string') {
			v.grid = parseTables(rec.html).find((g) => g.depth === 0) ?? null
			if (!v.grid) v.error = 'no top-level <table> found in html'
		} else if (isGrid(rec.grid)) v.grid = rec.grid
		else v.error = 'record has neither html nor a valid grid'
	} catch (e) {
		v.error = `parse failed: ${(e as Error).message}`
	}
	gridCache.set(i, v)
	return v
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '\u2026' : s)
const intOr = (x: unknown, d: number) => (Number.isInteger(x) && (x as number) >= 0 ? (x as number) : d)
const pick = <T extends string>(xs: readonly T[], v: unknown): T | null => {
	const w = v === 'matrix' ? 'columns' : v // labels from before 'matrix' was merged into 'columns'
	return xs.includes(w as T) ? (w as T) : null
}

const modelName = (l: Labeller, fallback: string) => {
	const m = l && typeof l.model === 'string' ? l.model : fallback
	return m.split('/').pop()!.replace(/:.*$/, '') || fallback
}

const rawRows = (l: Labeller) => {
	const m = new Map<number, { role: RowRole; level: number }>()
	const rows = l?.labels?.rows
	if (Array.isArray(rows))
		for (const x of rows) {
			const role = pick(ROW_ROLES, x?.role)
			if (role && Number.isInteger(x?.r)) m.set(x.r, { role, level: intOr(x.level, 0) })
		}
	return m
}

const rawCols = (l: Labeller) => {
	const m = new Map<number, ColRole>()
	const cols = l?.labels?.cols
	if (Array.isArray(cols))
		for (const x of cols) {
			const role = pick(COL_ROLES, x?.role)
			if (role && Number.isInteger(x?.c)) m.set(x.c, role)
		}
	return m
}

function view(i: number) {
	const rec = records[i]
	const { grid, error } = gridOf(i)
	const nRows = grid?.nRows ?? 0
	const nCols = grid?.nCols ?? 0
	const savedRec = saved.get(rec.id)
	const base: Partial<Labels> | undefined = savedRec?.labels ?? rec.labels
	const a: Labeller = rec.llm?.a
	const b: Labeller = rec.llm?.b
	const nameA = modelName(a, 'a')
	const nameB = modelName(b, 'b')
	const aRows = rawRows(a), bRows = rawRows(b)
	const aCols = rawCols(a), bCols = rawCols(b)

	const m = grid ? expand(grid) : []
	const rows = []
	for (let r = 0; r < nRows; r++) {
		const bl = Array.isArray(base?.rows) ? base.rows[r] : undefined
		const av = aRows.get(r), bv = bRows.get(r)
		const blRole = pick(ROW_ROLES, bl?.role)
		const role = blRole ?? av?.role ?? 'data'
		const level = blRole ? intOr(bl?.level, 0) : av ? av.level : 0
		const disagree = !!(av && bv && (av.role !== bv.role || (av.role === 'header' && av.level !== bv.level)))
		const preview = m[r]
			.map((c, k) => (!c ? '\u2205' : c.row !== r ? '^' : c.col !== k ? null : c.text ? clip(c.text, 32) : '\u00b7'))
			.filter((s) => s !== null)
			.join(' | ')
		rows.push({ role, level, preview: clip(preview, 160), a: av ? `${av.role}${av.level}` : null, b: bv ? `${bv.role}${bv.level}` : null, disagree })
	}
	const cols = []
	for (let c = 0; c < nCols; c++) {
		const bl = Array.isArray(base?.cols) ? base.cols[c] : undefined
		const av = aCols.get(c), bv = bCols.get(c)
		const role = pick(COL_ROLES, bl?.role) ?? av ?? 'data'
		const first = m.find((row) => row[c]?.col === c && row[c]?.text)?.[c]?.text ?? m.find((row) => row[c]?.text)?.[c]?.text ?? ''
		cols.push({ role, preview: clip(first, 18), a: av ?? null, b: bv ?? null, disagree: !!(av && bv && av !== bv) })
	}
	const top = (key: 'kind' | 'orientation', xs: readonly string[], d: string) => {
		const av = pick(xs, a?.labels?.[key]), bv = pick(xs, b?.labels?.[key])
		return { value: pick(xs, base?.[key]) ?? av ?? d, a: av, b: bv, disagree: !!(av && bv && av !== bv) }
	}

	const { llm, html, grid: _g, ...meta } = rec
	return {
		i,
		n: records.length,
		savedCount: savedCount(),
		saved: !!savedRec,
		reviewedAt: savedRec?.reviewedAt ?? null,
		record: meta,
		html: typeof html === 'string' ? html : null,
		error,
		nRows,
		nCols,
		text: grid ? renderGrid(grid, { maxRows: 100000, maxCell: 80 }) : '',
		models: { a: a ? nameA : null, b: b ? nameB : null },
		kind: top('kind', KINDS, 'data'),
		orientation: top('orientation', ORIENTATIONS, 'columns'),
		rows,
		cols,
		image: imageInfo(i),
	}
}

// ---------- PDF images ----------

const has = (cmd: string) => {
	try { execFileSync('which', [cmd], { stdio: 'ignore' }); return true } catch { return false }
}
const renderer: 'pdftoppm' | 'mutool' | 'sips' | null =
	has('pdftoppm') ? 'pdftoppm' : has('mutool') ? 'mutool' : process.platform === 'darwin' && has('sips') ? 'sips' : null
const DPI = 144
const cacheDir = join(tmpdir(), 'cursed-tables-review')
const run = promisify(execFile)

const findFile = (p: unknown): string | null => {
	if (typeof p !== 'string' || !p) return null
	for (const f of [resolve(p), resolve(dirname(inPath), p)]) if (existsSync(f)) return f
	return null
}

function imageInfo(i: number) {
	const rec = records[i]
	if (typeof rec.html === 'string') return null
	if (typeof rec.pageImage === 'string') {
		if (findFile(rec.pageImage)) return { kind: 'img', src: `/img/${i}`, crop: null }
		return { kind: 'none', message: `pageImage not found: ${rec.pageImage}` }
	}
	const pdf = rec.pdf
	if (!pdf || typeof pdf !== 'object') return { kind: 'none', message: 'no pdf or pageImage on this record; text view only' }
	if (!findFile(pdf.path)) return { kind: 'none', message: `pdf not found: ${pdf.path}` }
	const page = intOr(pdf.page, 1) || 1
	const pdfView = { kind: 'pdf', src: `/pdf/${i}#page=${page}` }
	if (!renderer) return { ...pdfView, message: 'no PDF renderer (install poppler for pdftoppm); showing the PDF itself' }
	if (renderer === 'sips' && page !== 1) return { ...pdfView, message: `sips can only render page 1 (this is page ${page}); install poppler for crops` }
	const bb = pdf.bbox
	const crop =
		Array.isArray(bb) && bb.length === 4 && bb.every((v: unknown) => typeof v === 'number')
			? { x: bb[0], y: bb[1], w: bb[2] - bb[0], h: bb[3] - bb[1], scale: renderer === 'sips' ? 1 : DPI / 72 }
			: null
	return { kind: 'img', src: `/img/${i}`, crop, pdf: `/pdf/${i}#page=${page}` }
}

async function renderPage(file: string, page: number): Promise<string> {
	mkdirSync(cacheDir, { recursive: true })
	const key = createHash('sha1').update(`${file}|${statSync(file).mtimeMs}|${page}|${renderer}|${DPI}`).digest('hex').slice(0, 16)
	const out = join(cacheDir, `${key}.png`)
	if (existsSync(out)) return out
	const opts = { timeout: 60_000 }
	if (renderer === 'pdftoppm') await run('pdftoppm', ['-png', '-r', String(DPI), '-f', String(page), '-l', String(page), '-singlefile', file, out.slice(0, -4)], opts)
	else if (renderer === 'mutool') await run('mutool', ['draw', '-q', '-r', String(DPI), '-o', out, file, String(page)], opts)
	else if (renderer === 'sips') await run('sips', ['-s', 'format', 'png', file, '--out', out], opts)
	else throw new Error('no PDF renderer')
	if (!existsSync(out)) throw new Error('renderer produced no output')
	return out
}

// ---------- saving ----------

function save(body: any): { ok: true; savedCount: number } | { ok: false; error: string } {
	const i = body?.i
	if (!Number.isInteger(i) || i < 0 || i >= records.length) return { ok: false, error: 'bad table index' }
	const rec = records[i]
	const { grid } = gridOf(i)
	const l = body.labels ?? {}
	const kind = pick(KINDS, l.kind)
	const orientation = pick(ORIENTATIONS, l.orientation)
	if (!kind || !orientation) return { ok: false, error: 'bad kind or orientation' }
	const labels: Labels = { kind, orientation, rows: [], cols: [] }
	if (kind === 'data') {
		const nRows = grid?.nRows ?? 0, nCols = grid?.nCols ?? 0
		if (!Array.isArray(l.rows) || l.rows.length !== nRows) return { ok: false, error: `rows must have ${nRows} entries` }
		if (!Array.isArray(l.cols) || l.cols.length !== nCols) return { ok: false, error: `cols must have ${nCols} entries` }
		for (const x of l.rows) {
			const role = pick(ROW_ROLES, x?.role)
			if (!role || !Number.isInteger(x.level) || x.level < 0) return { ok: false, error: 'bad row label' }
			labels.rows.push({ role, level: x.level })
		}
		for (const x of l.cols) {
			const role = pick(COL_ROLES, x?.role)
			if (!role) return { ok: false, error: 'bad col label' }
			labels.cols.push({ role })
		}
	}
	const { llm, ...rest } = rec
	const out = { ...rest, labels, labelSource: 'human', reviewedAt: new Date().toISOString() }
	const line = JSON.stringify(out)
	const k = outLines.findIndex((o) => o.id === rec.id)
	if (k >= 0) outLines[k] = { id: rec.id, line }
	else outLines.push({ id: rec.id, line })
	saved.set(rec.id, out)
	writeOut()
	return { ok: true, savedCount: savedCount() }
}

// ---------- http ----------

const page = readFileSync(new URL('./page.html', import.meta.url), 'utf8')

const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
	res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
	res.end(body)
}
const json = (res: ServerResponse, status: number, x: unknown) => send(res, status, JSON.stringify(x), 'application/json; charset=utf-8')

const readBody = (req: IncomingMessage) =>
	new Promise<string>((ok, fail) => {
		let s = ''
		req.setEncoding('utf8')
		req.on('data', (d) => {
			s += d
			if (s.length > 5_000_000) { fail(new Error('body too large')); req.destroy() }
		})
		req.on('end', () => ok(s))
		req.on('error', fail)
	})

const TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml' }

async function handle(req: IncomingMessage, res: ServerResponse) {
	const url = new URL(req.url ?? '/', 'http://localhost')
	const p = url.pathname
	const idx = (prefix: string) => {
		const i = Number(p.slice(prefix.length))
		return Number.isInteger(i) && i >= 0 && i < records.length ? i : -1
	}

	if (req.method === 'GET' && p === '/') return send(res, 200, page, 'text/html; charset=utf-8')
	if (req.method === 'GET' && p === '/api/tables') {
		const items = records.map((r) => ({ id: r.id, saved: saved.has(r.id) }))
		const first = items.findIndex((x) => !x.saved)
		return json(res, 200, { items, first: first < 0 ? 0 : first, savedCount: savedCount(), in: inPath, out: outPath, renderer })
	}
	if (req.method === 'GET' && p.startsWith('/api/table/')) {
		const i = idx('/api/table/')
		if (i < 0) return json(res, 404, { error: 'no such table' })
		return json(res, 200, view(i))
	}
	if (req.method === 'POST' && p === '/api/save') {
		let body: any
		try { body = JSON.parse(await readBody(req)) } catch { return json(res, 400, { ok: false, error: 'bad json' }) }
		const r = save(body)
		return json(res, r.ok ? 200 : 400, r)
	}
	if (req.method === 'GET' && p.startsWith('/img/')) {
		const i = idx('/img/')
		if (i < 0) return send(res, 404, 'no such table', 'text/plain')
		const rec = records[i]
		const img = findFile(rec.pageImage)
		if (img) return send(res, 200, readFileSync(img), TYPES[extname(img).toLowerCase()] ?? 'application/octet-stream')
		const pdf = findFile(rec.pdf?.path)
		if (!pdf) return send(res, 404, 'no image', 'text/plain')
		try {
			return send(res, 200, readFileSync(await renderPage(pdf, intOr(rec.pdf.page, 1) || 1)), 'image/png')
		} catch (e) {
			return send(res, 500, `render failed: ${(e as Error).message}`, 'text/plain')
		}
	}
	if (req.method === 'GET' && p.startsWith('/pdf/')) {
		const i = idx('/pdf/')
		const pdf = i < 0 ? null : findFile(records[i].pdf?.path)
		if (!pdf) return send(res, 404, 'no pdf', 'text/plain')
		return send(res, 200, readFileSync(pdf), 'application/pdf')
	}
	send(res, 404, 'not found', 'text/plain')
}

createServer((req, res) => {
	handle(req, res).catch((e) => {
		process.stderr.write(`review: ${(e as Error).stack}\n`)
		if (!res.headersSent) json(res, 500, { error: (e as Error).message })
		else res.end()
	})
})
	.on('error', (e) => die((e as Error).message))
	.listen(port, '127.0.0.1', () => {
		process.stdout.write(
			`review: ${records.length} tables from ${inPath}\n` +
				`review: saving to ${outPath} (${savedCount()} already saved)\n` +
				`review: pdf renderer: ${renderer ?? 'none'}\n` +
				`review: http://127.0.0.1:${port}/\n`,
		)
	})
