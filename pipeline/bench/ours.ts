import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { performance } from 'node:perf_hooks'
import { loadavg } from 'node:os'
import type { Grid } from '../../src/types.ts'
import { loadSuite, type Item } from './suites.ts'
import { log, quantile, RAW, writeJson, writeJsonl, type ToolOutput } from './common.ts'

// Our shipped artifact on one suite, single-threaded, in this process:
//   HTML: extract(html) from src/index.ts (first, i.e. outermost, table); PDF: extractPdf from src/pdf/index.ts on the
//   PDF file at run time (pdfTables + extractTable, i.e. what extractPdf does), the table on the item's page that overlaps
//   the frozen bbox most; no overlapping table = a miss (scored 0). Stored grids are never used for ours. Row / column roles come from the runtime's
//   predict() on the same grid (what extractTable assembles from).
// Until src/index.ts lands, falls back to src/runtime + src/assemble.ts on our own parse (recorded as `api: "fallback"`).
// Timing: `coldMs` = model load + first table in this fresh process (module import excluded); warm per-table latency =
// a second, timed pass over every table; throughput = tables / sum of warm times.
// Writes reports/raw/bench/out/<suite>/ours.jsonl and reports/raw/bench/out/<suite>/ours.timing.json.
//   node pipeline/bench/ours.ts --suite html [--bin models/cursed.bin] [--ids file]

const { values: a } = parseArgs({ options: { suite: { type: 'string' }, bin: { type: 'string', default: 'models/cursed.bin' }, ids: { type: 'string' }, tool: { type: 'string', default: 'ours' }, 'items-from': { type: 'string' } } })
if (!a.suite) throw new Error('--suite required')

type Table = any
type Api = {
	name: string
	html: (html: string) => Table | null
	grid: (grid: Grid) => Table | null
	pdf: ((data: Uint8Array, page: number, bbox: number[] | null) => Promise<{ table: Table | null; grid: Grid | null; parseMs: number }>) | null
	roles: (grid: Grid) => { rows: (string | null)[]; cols: (string | null)[]; kind: string; orientation: string }
	gridOf: (html: string) => Grid | null
}

const iou = (p: number[], q: number[]) => {
	const ix = Math.max(0, Math.min(p[2], q[2]) - Math.max(p[0], q[0]))
	const iy = Math.max(0, Math.min(p[3], q[3]) - Math.max(p[1], q[1]))
	const inter = ix * iy
	const area = (b: number[]) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
	return inter / Math.max(1e-9, area(p) + area(q) - inter)
}

async function loadApi(): Promise<Api> {
	const { parseTables } = await import('../../src/html.ts')
	const { loadModel, predict } = await import('../../src/runtime/index.ts')
	const { assemble } = await import('../../src/assemble.ts')
	const t0 = performance.now()
	const model = loadModel(new Uint8Array(readFileSync(a.bin!)))
	const loadMs = performance.now() - t0
	const gridOf = (html: string) => parseTables(html).find((g) => g.depth === 0) ?? null
	const roles = (grid: Grid) => {
		const p = predict(model, grid)
		return { rows: p.rows.map((r) => r.role), cols: p.cols.map((c) => c.role), kind: p.kind, orientation: p.orientation }
	}
	let api: Api
	const index = existsSync('src/index.ts') ? ((await import('../../src/index.ts')) as any) : null
	if (index?.extract && index?.extractTable) {
		const opts = { model }
		api = {
			name: 'src/index.ts',
			html: (html) => index.extract(html, opts)[0] ?? null,
			grid: (grid) => index.extractTable(grid, opts),
			pdf: null,
			// roles exactly as extractTable sees them (same model, same default predict options)
			roles: index.analyze
				? (grid: Grid) => {
					const p = index.analyze(grid, opts).prediction
					return { rows: p.rows.map((r: any) => r.role), cols: p.cols.map((c: any) => c.role), kind: p.kind, orientation: p.orientation }
				}
				: roles,
			gridOf,
		}
	} else {
		api = {
			name: 'fallback (src/runtime + src/assemble.ts)',
			html: (html) => {
				const g = gridOf(html)
				return g ? api.grid(g) : null
			},
			grid: (grid) => {
				const p = predict(model, grid)
				return assemble(grid, { kind: p.kind, orientation: p.orientation, rows: p.rows.map((r) => ({ role: r.role })), cols: p.cols })
			},
			pdf: null,
			roles,
			gridOf,
		}
	}
	const pdfIndex = existsSync('src/pdf/index.ts') ? ((await import('../../src/pdf/index.ts')) as any) : null
	if (pdfIndex?.extractPdf || pdfIndex?.pdfTables) {
		api.pdf = async (data, page, bbox) => {
			const t = performance.now()
			// extractPdf returns assembled tables; we also need the grid (for roles and the structure metric), so when the
			// low-level pdfTables is available we parse once and assemble the matched grid with extractTable.
			const tables: { page: number; bbox: number[]; grid: Grid }[] = await pdfIndex.pdfTables(data, { maxPages: page }) // the parser has no cross-page joins: pages after p cannot change page p
			const parseMs = performance.now() - t
			const on = tables.filter((x) => x.page === page)
			let best: (typeof on)[number] | null = null
			let bestScore = 0
			for (const x of on) {
				const s = bbox ? iou(x.bbox, bbox) : 1
				if (s > bestScore) { best = x; bestScore = s }
			}
			// the table overlapping the frozen bbox most (IoU); no overlap at all = a miss
			if (!best || bestScore <= 0) return { table: null, grid: null, parseMs }
			return { table: api.grid(best.grid), grid: best.grid, parseMs }
		}
	}
	;(api as any).loadMs = loadMs
	return api
}

const tA = performance.now()
const api = await loadApi()
const importMs = performance.now() - tA
let items: Item[] = await loadSuite(a.suite)
if (a['items-from']) items = JSON.parse(readFileSync(a['items-from'], 'utf8'))
if (a.ids) {
	const want = new Set(readFileSync(a.ids, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
	items = items.filter((x) => want.has(x.id))
}
log(`ours on ${a.suite}: ${items.length} tables via ${api.name}`)

const { toCanonical } = await import('../../src/assemble.ts')
const outs: ToolOutput[] = []
const warm: number[] = []
const pdfParse: number[] = []
let coldMs: number | null = null

async function runOne(it: Item): Promise<{ out: ToolOutput; ms: number }> {
	const t0 = performance.now()
	try {
		let table: Table | null = null
		let grid: Grid | null = null
		if (it.format === 'html') {
			table = api.html(it.html!)
			grid = api.gridOf(it.html!)
		} else {
			// always the shipped parser at run time on the PDF page; stored grids (data/raw, jury files) are never used for ours
			if (!api.pdf) throw new Error('no PDF entry point (src/pdf/index.ts)')
			if (!it.pdf || !existsSync(it.pdf.file)) throw new Error('no PDF file')
			const r = await api.pdf(new Uint8Array(readFileSync(it.pdf.file)), it.pdf.page, it.pdf.bbox)
			pdfParse.push(r.parseMs)
			table = r.table
			grid = r.grid
			if (!table) throw new Error('miss: no table overlapping the bbox on this page')
		}
		const ms = performance.now() - t0
		const c = toCanonical(table, it.id, a.tool!)
		const r = grid ? api.roles(grid) : null
		return { ms, out: { id: it.id, tool: a.tool!, records: c.records, error: null, ms, kind: table?.kind ?? 'layout', roles: r ? { rows: r.rows, cols: r.cols } : undefined, grid: it.format === 'pdf' ? grid : undefined, ...(c.orientation ? { canonOrientation: c.orientation } : {}) } as ToolOutput }
	} catch (e) {
		const ms = performance.now() - t0
		return { ms, out: { id: it.id, tool: a.tool!, records: [], error: String((e as Error)?.message ?? e).slice(0, 300), ms } }
	}
}

const first: number[] = []
for (const [i, it] of items.entries()) {
	const t = performance.now()
	const r = await runOne(it)
	if (i === 0) coldMs = (api as any).loadMs + (performance.now() - t)
	outs.push(r.out)
	first.push(r.ms)
}
// warm pass (timing only; the HTML path re-parses, the PDF path re-reads and re-parses the document). BENCH_TIME_N caps
// the timed tables on PDF suites (whole-document parses are slow on a loaded machine); default: every table.
const capN = Number(process.env.BENCH_TIME_N ?? 0)
const timed = capN > 0 && items.length && items[0].format === 'pdf' ? items.slice(0, capN) : items
const load0 = loadavg()[0]
for (const it of timed) warm.push((await runOne(it)).ms)
const total = warm.reduce((s, x) => s + x, 0)
const timing = {
	suite: a.suite,
	api: api.name,
	n: items.length,
	nTimed: warm.length,
	importMs,
	loadMs: (api as any).loadMs,
	coldMs,
	warm: { p50: quantile(warm, 0.5), p95: quantile(warm, 0.95), p99: quantile(warm, 0.99), mean: total / Math.max(1, warm.length) },
	throughput: warm.length ? warm.length / (total / 1000) : null,
	pdfParse: pdfParse.length ? { p50: quantile(pdfParse, 0.5), p95: quantile(pdfParse, 0.95) } : null,
	node: process.version,
	bin: a.bin,
	load: { start: load0, end: loadavg()[0] }, // 1-min load average around the warm pass
	measuredAt: new Date().toISOString(),
}
for (const [i, o] of outs.entries()) o.ms = warm[i] ?? first[i]
writeJsonl(`${RAW}/out/${a.suite}/${a.tool}.jsonl`, outs)
writeJson(`${RAW}/out/${a.suite}/${a.tool}.timing.json`, timing)
log(`ours ${a.suite}: ${outs.filter((o) => o.error).length} errors, warm p50 ${timing.warm.p50?.toFixed(2)} ms, cold ${coldMs?.toFixed(1)} ms`)
