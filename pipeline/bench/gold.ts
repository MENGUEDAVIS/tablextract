import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { parseTables, expand } from '../../src/html.ts'
import { assemble, toCanonical } from '../../src/assemble.ts'
import { resolveGold } from '../../src/eval/gold.ts'
import { stubColumns } from '../../src/features.ts'
import type { Cell, Grid, Labels } from '../../src/types.ts'
import { FILES, STRUCTURE_SUITES, loadSuite } from './suites.ts'
import { GOLD_DIR, log, readJson, readJsonl, sha, writeJson, writeJsonl } from './common.ts'

// Gold canonical records per suite: gold labels -> resolveGold + assemble -> toCanonical, exactly R6's src/eval/gold.ts.
// Labels are read as they are (never edited here); rows the jury disagreed on (role null) are assembled as `unscored`
// records and land in `ignore` (predictions matching them are not counted; null rows inside the top header block count
// as header rows, see resolveGold). Tables whose kind is null are not scored at all.
//   html     data/test/jury.jsonl              (E1 jury, llm-agree)
//   hitab    data/labelled.jsonl source=hitab split=test (HiTab annotations + fix-rules)
//   rescuer  data/bench/rescuer-jury.jsonl     (same jury procedure; the rescuer corpus ships no expected output)
//   pdf      data/test/pdf-jury.jsonl
//   icdar2013 / fintabnet / pubtables / scitsr: grid built from the dataset's truth cells (parser-independent);
//            records only where the dataset annotates headers (fintabnet.c, pubtables-1m).
// Writes data/bench/gold/<suite>.jsonl and data/bench/gold/manifest.json (source file sizes, mtimes and hashes).
//   node pipeline/bench/gold.ts [--suites html,hitab,...]

export type Gold = {
	id: string
	suite: string
	category: string
	kind: 'data' | 'layout' | null
	orientation: string | null
	records: { path: string[]; value: string; stub?: true }[][]
	ignore: { path: string[]; value: string; stub?: true }[][]
	rows: (string | null)[]
	cols: (string | null)[]
	nRows: number
	nCols: number
	headerRows: number
	hasSection: boolean
	hasTotal: boolean
	nullRows: number
	canonOrientation?: 'rows' // toCanonical's flag: rows-orientation table (R6 also scores it transposed)
	html?: string
}

const obj = <T>(x: unknown): T => (typeof x === 'string' ? JSON.parse(x) : x) as T

function goldOf(suite: string, id: string, category: string, grid: Grid, labels: Labels, html?: string): Gold {
	const rows = labels.rows.map((r) => r?.role ?? null)
	const cols = labels.cols.map((c) => c?.role ?? null)
	const base = {
		id, suite, category, kind: labels.kind ?? null, orientation: labels.orientation ?? null, rows, cols, nRows: grid.nRows, nCols: grid.nCols,
		headerRows: rows.filter((r) => r === 'header').length, hasSection: rows.includes('section'), hasTotal: rows.includes('total'), nullRows: rows.filter((r) => r === null).length,
		...(html ? { html } : {}),
	}
	if (!labels.kind) return { ...base, records: [], ignore: [] }
	const c = toCanonical(assemble(grid, resolveGold(labels, grid)), id, 'gold')
	return { ...base, records: c.records, ignore: c.ignore ?? [], ...(c.orientation ? { canonOrientation: c.orientation } : {}) }
}

const htmlGrid = (html: string) => parseTables(html).find((g) => g.depth === 0) ?? null

// Truth cells (dataset structure) -> Grid + labels: rows whose cells are all column headers -> header,
// projected row headers -> section, else data; stub by the shared stubColumns() convention.
export function truthGold(suite: string, id: string, category: string, truth: { cells: any[] }): Gold | null {
	const tc = truth.cells ?? []
	if (!tc.length) return null
	const nRows = Math.max(...tc.map((c) => c.row + (c.rowSpan ?? 1)))
	const nCols = Math.max(...tc.map((c) => c.col + (c.colSpan ?? 1)))
	const style = { th: false, inThead: false, inTfoot: false, bold: false, italic: false, link: false, shaded: false, align: null, indent: 0, fontScale: 1, gapAbove: 0 }
	const cells: Cell[] = tc.map((c) => ({ text: String(c.text ?? ''), row: c.row, col: c.col, rowSpan: c.rowSpan ?? 1, colSpan: c.colSpan ?? 1, refs: [], nested: false, style: { ...style } }))
	cells.sort((p, q) => p.row - q.row || p.col - q.col)
	const grid: Grid = { source: 'pdf', nRows, nCols, cells, caption: null, attrs: {}, depth: 0 }
	const annotated = tc.some((c) => c.header || c.projectedRowHeader)
	const rowRole = Array.from({ length: nRows }, (_, r) => {
		const own = tc.filter((c) => c.row === r && String(c.text ?? '').trim())
		if (!own.length) return 'spacer'
		if (own.every((c) => c.header)) return 'header'
		if (own.some((c) => c.projectedRowHeader)) return 'section'
		return 'data'
	})
	const m = expand(grid)
	const body = rowRole.map((r, i) => (r === 'data' ? i : -1)).filter((i) => i >= 0)
	const stubs = stubColumns(m, body, nCols)
	const labels: Labels = { kind: 'data', orientation: 'columns', rows: rowRole.map((role) => ({ role: role as any, level: 0 })), cols: Array.from({ length: nCols }, (_, k) => ({ role: stubs.has(k) ? 'stub' : 'data' })) }
	const g = goldOf(suite, id, category, grid, labels)
	return annotated ? g : { ...g, records: [], ignore: [], kind: null }
}

async function* lines(path: string) {
	for await (const l of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (l) yield l
}

const fileInfo = (f: string) => (existsSync(f) ? { file: f, bytes: statSync(f).size, mtime: statSync(f).mtime.toISOString(), sha1: f.endsWith('labelled.jsonl') ? null : sha(readFileSync(f, 'utf8'), 16) } : { file: f, missing: true })

export async function buildGold(suite: string): Promise<{ gold: Gold[]; source: unknown }> {
	const out: Gold[] = []
	if (suite === 'html' || suite === 'rescuer' || suite === 'pdf') {
		const files = suite === 'html' ? [FILES.htmlJury] : suite === 'rescuer' ? [FILES.rescuerJury] : [FILES.pdfJury, FILES.pdfJuryNight1]
		const seen = new Set<string>()
		for (const r of files.flatMap((f) => readJsonl(f))) {
			if (seen.has(r.id)) continue
			seen.add(r.id)
			if (!r.labels) continue
			const labels = obj<Labels>(r.labels)
			const grid = r.html ? htmlGrid(r.html) : r.grid ? obj<Grid>(r.grid) : null
			if (!grid) continue
			out.push(goldOf(suite, r.id, r.category ?? suite, grid, labels, suite === 'pdf' ? undefined : r.html))
		}
		return { gold: out, source: files.map(fileInfo) }
	}
	if (suite === 'hitab') {
		for await (const l of lines(FILES.hitabGold)) {
			if (!l.includes('"source":"hitab"') || !l.includes('"split":"test"')) continue
			const r = JSON.parse(l)
			if (r.source !== 'hitab' || r.split !== 'test' || !r.labels || !r.html) continue
			const grid = htmlGrid(r.html)
			if (grid) out.push(goldOf(suite, r.id, r.category ?? 'hitab', grid, obj<Labels>(r.labels), r.html))
		}
		return { gold: out, source: fileInfo(FILES.hitabGold) }
	}
	if (STRUCTURE_SUITES.includes(suite)) {
		for (const it of await loadSuite(suite)) {
			if (!it.truth) continue
			const g = truthGold(suite, it.id, it.category, it.truth)
			if (g) out.push(g)
		}
		return { gold: out, source: fileInfo(`data/bench/inputs/${suite}.jsonl`) }
	}
	return { gold: out, source: null }
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const { values: a } = parseArgs({ options: { suites: { type: 'string', default: ['html', 'hitab', 'rescuer', 'pdf', ...STRUCTURE_SUITES].join(',') } } })
	const manifest: Record<string, unknown> = readJson(`${GOLD_DIR}/manifest.json`) ?? {}
	for (const s of a.suites!.split(',')) {
		const { gold, source } = await buildGold(s)
		writeJsonl(`${GOLD_DIR}/${s}.jsonl`, gold)
		manifest[s] = { n: gold.length, scored: gold.filter((g) => g.kind).length, layout: gold.filter((g) => g.kind === 'layout').length, nullRows: gold.reduce((x, g) => x + g.nullRows, 0), source, builtAt: new Date().toISOString() }
		log(`gold ${s}: ${gold.length} tables`, JSON.stringify(manifest[s]))
	}
	writeJson(`${GOLD_DIR}/manifest.json`, manifest)
}
