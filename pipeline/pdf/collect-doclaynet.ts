import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { appendJsonl, readJsonl, pool } from '../lib.ts'
import { portPool } from './port-pool.ts'
import type { PdfTable } from '../../src/pdf/index.ts'
import type { Labels } from '../../src/types.ts'

// P2 (kind) for DocLayNet v1.2 (IBM, CDLA-Permissive-1.0): single-page PDFs from financial reports, manuals, scientific
// articles, laws, patents and tenders with human layout boxes. Run the port on every page; a port table (>= 2x2) whose
// area lies < 20% inside marked Table boxes (and that holds < 50% of every Table box) is a `layout` example (labelSource
// "markup"; the brief says < 50%, the 20-50% band is mostly table fragments and stays unlabelled); the others are
// real-PDF grids without row labels. A Table box that port tables cover < 50% of is a recall miss.
// Pages come from pipeline/pdf/doclaynet-extract.py (data/ext/doclaynet/pages.jsonl). Official split; domain = source PDF.
//   node pipeline/pdf/collect-doclaynet.ts [--concurrency 6] [--split val] [--limit N]   → data/raw/doclaynet.jsonl (resumable)

const PAGES = 'data/ext/doclaynet/pages.jsonl'
const OUT = 'data/raw/doclaynet.jsonl'
const DONE = 'data/ext/doclaynet/parse-done.jsonl'

type Box = { cat: string; bbox: number[] }
type Page = { hash: string; split: 'train' | 'val' | 'test'; file: string; category: string; doc: string; page: number; width: number; height: number; boxes: Box[] }

const area = (b: number[]) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
const inter = (a: number[], b: number[]) => area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])])

// share of `a` covered by the boxes in `bs` (boxes of one class rarely overlap each other; capped at 1)
export const coveredBy = (a: number[], bs: number[][]) => (area(a) > 0 ? Math.min(1, bs.reduce((s, b) => s + inter(a, b), 0) / area(a)) : 0)

export const LAYOUT: Labels = { kind: 'layout', orientation: 'columns', rows: [], cols: [] }

export function classify(tables: PdfTable[], boxes: Box[]) {
	const truth = boxes.filter((b) => b.cat === 'Table').map((b) => b.bbox)
	// layout: < 20% of the port table inside Table boxes, and it does not hold >= 50% of any Table box either (a real table
	// the port merged with its heading, or a fragment of a table it split, is not a negative); 20-50% stays unlabelled
	const found = tables.map((t) => ({ t, inTable: coveredBy(t.bbox, truth), holdsTable: truth.some((b) => inter(t.bbox, b) >= 0.5 * area(b)), cats: [...new Set(boxes.filter((b) => b.cat !== 'Table' && inter(t.bbox, b.bbox) > 0.5 * area(b.bbox)).map((b) => b.cat))] }))
	const boxes2 = tables.map((t) => t.bbox)
	const truthFound = truth.map((b) => coveredBy(b, boxes2) >= 0.5)
	return { found, truth: truth.length, truthFound: truthFound.filter(Boolean).length }
}

async function main() {
	const args = process.argv.slice(2)
	const opt = (name: string, dflt: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt }
	const onlySplit = opt('split', '')
	const done = new Set(readJsonl(DONE).map((x: any) => x.hash))
	const order = { val: 0, test: 1, train: 2 }
	const pages = (readJsonl(PAGES) as Page[]).filter((p) => !done.has(p.hash) && existsSync(p.file) && (!onlySplit || p.split === onlySplit)).sort((a, b) => order[a.split] - order[b.split]).slice(0, Number(opt('limit', 'Infinity')))
	const concurrency = Number(opt('concurrency', '6'))
	const port = portPool({ workers: concurrency, timeoutMs: 60_000 })
	console.error(`doclaynet: ${pages.length} pages to parse`)
	let n = 0, layout = 0, data = 0
	await pool(pages, concurrency, async (p) => {
		const res = await port.run(p.file, { maxPages: 1 })
		const c = classify(res.tables, p.boxes)
		const records: unknown[] = []
		c.found.forEach(({ t, inTable, holdsTable, cats }, k) => {
			if (t.grid.nRows < 2 || t.grid.nCols < 2) return
			const isLayout = inTable < 0.2 && !holdsTable
			records.push({
				id: `doclaynet-${p.hash.slice(0, 16)}-${k}`,
				source: 'pdf',
				url: null,
				domain: `doclaynet:${p.doc}`,
				category: 'doclaynet',
				split: p.split,
				grid: t.grid,
				...(isLayout ? { labels: LAYOUT, labelSource: 'markup' } : {}),
				pdf: { file: p.file, page: t.page, bbox: t.bbox, kind: t.kind, turned: t.turned },
				doclaynet: { category: p.category, page: p.page, inTable: Math.round(inTable * 1000) / 1000, regions: cats },
			})
			if (isLayout) layout++
			else data++
		})
		appendJsonl(OUT, records)
		appendJsonl(DONE, [{ hash: p.hash, split: p.split, category: p.category, ok: res.ok, ms: res.ms, error: res.error?.slice(0, 200), portTables: res.tables.length, truthTables: c.truth, truthFound: c.truthFound }])
		if (++n % 200 === 0) console.error(`${n}/${pages.length} pages, ${layout} layout / ${data} data grids`)
	})
	await port.close()
	console.error(`doclaynet: done ${n} pages, ${layout} layout / ${data} data grids`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
