import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import type { TableRecord } from '../../src/types.ts'
import type { TruthCell } from './structure-score.ts'
import { portPool } from './port-pool.ts'
import { matchTables, truthRecord, missRecord, type Box } from './truth-record.ts'
import { jsonLine } from '../lib.ts'

// FinTabNet (IBM, CDLA-Permissive) single-page annual-report PDFs with the FinTabNet.c structure annotations (bsmock,
// cleaned: column headers and projected row headers). Every page goes through the PDF port; each annotated table is
// matched to a port table by box overlap (both top-left origin, PDF points) and becomes a TableRecord with the truth
// cells, the structure score and labels from the truth (align-truth.ts); unmatched truth tables go to the misses file.
// Splits are FinTabNet.c's (company-disjoint); domain = company ticker. Resumable (done file of page ids).
//   node pipeline/pdf/collect-fintabnet.ts --split val [--pages 1000] [--workers 6] [--out data/raw/fintabnet.jsonl] [--done <out>-done.txt] [--docs a,b | --docs-file pages.txt]
// Inputs: data/ext/fintabnet/c/FinTabNet.c-PDF_Annotations/*.json, data/ext/fintabnet/fintabnet/pdf/<TICKER>/<year>/page_N.pdf

const args = process.argv.slice(2)
const opt = (name: string, def?: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def }
const SPLIT = opt('--split', 'val') as TableRecord['split']
const PAGES = Number(opt('--pages', 'Infinity'))
const WORKERS = Number(opt('--workers', '6'))
const OUT = opt('--out', 'data/raw/fintabnet.jsonl')!
const MISSES = OUT.replace(/\.jsonl$/, '-misses.jsonl')
const DONE = opt('--done', OUT.replace(/\.jsonl$/, '-done.txt'))!
const ANN = 'data/ext/fintabnet/c/FinTabNet.c-PDF_Annotations'
const PDF_ROOT = opt('--pdf-root', 'data/ext/fintabnet/fintabnet/pdf')!
const INDEX = 'data/ext/fintabnet/c-index.json'

type FtnCell = { row_nums: number[]; column_nums: number[]; is_column_header: boolean; is_projected_row_header: boolean; json_text_content: string; pdf_text_content: string }
type FtnTable = { cells: FtnCell[]; split: string; pdf_folder: string; pdf_file_name: string; document_id: string; structure_id: string; pdf_page_index: number; pdf_table_bbox: Box; exclude_for_structure: boolean }

// page id -> split (all tables of a page share the split)
let index: Record<string, string>
if (existsSync(INDEX)) index = JSON.parse(readFileSync(INDEX, 'utf8'))
else {
	index = {}
	for (const f of readdirSync(ANN)) if (f.endsWith('_tables.json')) index[f.replace(/_tables\.json$/, '')] = (JSON.parse(readFileSync(`${ANN}/${f}`, 'utf8')) as FtnTable[])[0]?.split ?? ''
	writeFileSync(INDEX, JSON.stringify(index))
}

const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
// --retry-failed: pages whose parse failed (timeout, crashed worker) are dropped from the done and misses files and redone
if (args.includes('--retry-failed') && existsSync(MISSES)) {
	const lines = readFileSync(MISSES, 'utf8').split('\n').filter(Boolean)
	const failed = new Set(lines.map((l) => JSON.parse(l)).filter((m) => m.reason !== 'not found').map((m) => m.id.replace(/^fintabnet-/, '').replace(/_\d+$/, '')))
	writeFileSync(MISSES, lines.filter((l) => !failed.has(JSON.parse(l).id.replace(/^fintabnet-/, '').replace(/_\d+$/, ''))).map((l) => l + '\n').join(''))
	for (const d of failed) done.delete(d)
	writeFileSync(DONE, [...done].map((d) => d + '\n').join(''))
	console.log(`retrying ${failed.size} failed pages`)
}
const hash = (s: string) => createHash('md5').update(s).digest('hex')
const DOCS = opt('--docs')?.split(',') ?? (opt('--docs-file') ? readFileSync(opt('--docs-file')!, 'utf8').split('\n').filter(Boolean) : undefined)
const pages = (DOCS ?? Object.keys(index)).filter((d) => index[d] === SPLIT && !done.has(d)).sort((a, b) => (hash(a) < hash(b) ? -1 : 1)).slice(0, PAGES)
console.log(`${SPLIT}: ${pages.length} pages to do (${done.size} done)`)
mkdirSync(dirname(OUT), { recursive: true })

function truthCells(t: FtnTable): TruthCell[] {
	return t.cells.map((c) => {
		const cell: TruthCell = {
			text: (c.pdf_text_content || c.json_text_content || '').replace(/\s+/g, ' ').trim(),
			row: Math.min(...c.row_nums),
			col: Math.min(...c.column_nums),
			rowSpan: Math.max(...c.row_nums) - Math.min(...c.row_nums) + 1,
			colSpan: Math.max(...c.column_nums) - Math.min(...c.column_nums) + 1,
		}
		if (c.is_column_header) cell.header = true
		if (c.is_projected_row_header) cell.projectedRowHeader = true
		return cell
	})
}

const pool = portPool({ workers: WORKERS, timeoutMs: 60_000 })
const stats = { pages: 0, tables: 0, found: 0, missed: 0, labelled: 0, f1: 0, exact: 0, failed: 0, excluded: 0 }
const t0 = Date.now()
let next = 0

async function doPage(doc: string) {
	const tables = (JSON.parse(readFileSync(`${ANN}/${doc}_tables.json`, 'utf8')) as FtnTable[]).filter((t) => {
		if (t.exclude_for_structure) stats.excluded++
		return !t.exclude_for_structure
	})
	if (!tables.length) { appendFileSync(DONE, doc + '\n'); return }
	const file = `${PDF_ROOT}/${tables[0].pdf_folder.replace(/\/?$/, '/')}${tables[0].pdf_file_name}`
	const res = existsSync(file) ? await pool.run(file) : { ok: false, tables: [], error: 'no pdf', ms: 0 }
	if (!res.ok) stats.failed++
	const truth = tables.map((t) => ({ page: t.pdf_page_index + 1, bbox: t.pdf_table_bbox }))
	const match = matchTables(res.tables, truth)
	const recs: string[] = [], misses: string[] = []
	tables.forEach((t, i) => {
		const cells = truthCells(t)
		const ticker = t.pdf_folder.split('/')[0]
		const base = { id: `fintabnet-${t.structure_id}`, url: `fintabnet:${t.pdf_folder.replace(/\/?$/, '/')}${t.pdf_file_name}`, domain: ticker, category: 'fintabnet', split: SPLIT }
		stats.tables++
		if (match[i] < 0) {
			stats.missed++
			misses.push(jsonLine(missRecord(base, cells, { file, page: truth[i].page, truthBbox: t.pdf_table_bbox }, res.ok ? 'not found' : (res.error ?? 'failed'))))
			return
		}
		const rec = truthRecord(base, res.tables[match[i]], cells, { file, truthBbox: t.pdf_table_bbox })
		stats.found++
		stats.f1 += rec.structureF1
		stats.exact += rec.structureExact ? 1 : 0
		if (rec.labels) stats.labelled++
		recs.push(jsonLine(rec))
	})
	if (recs.length) appendFileSync(OUT, recs.join('\n') + '\n')
	if (misses.length) appendFileSync(MISSES, misses.join('\n') + '\n')
	appendFileSync(DONE, doc + '\n')
	if (++stats.pages % 200 === 0) log()
}

const log = () => console.log(JSON.stringify({ ...stats, f1: +(stats.f1 / Math.max(1, stats.found)).toFixed(4), exact: +(stats.exact / Math.max(1, stats.found)).toFixed(4), recall: +(stats.found / Math.max(1, stats.tables)).toFixed(4), min: +((Date.now() - t0) / 60000).toFixed(1) }))

await Promise.all(Array.from({ length: WORKERS * 2 }, async () => { while (next < pages.length) await doPage(pages[next++]) }))
log()
await pool.close()
process.exit(0)
