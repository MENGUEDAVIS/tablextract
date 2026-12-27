import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { appendJsonl, readJsonl, pool, UA } from '../lib.ts'
import { fileURLToPath } from 'node:url'
import { collectTruthRecords, rebuildMisses, type TruthTable } from './truth-collect.ts'

// P2/P3 for PubTables-1M (Microsoft, CDLA-Permissive-2.0): original PMC OA PDFs + the dataset's PDF annotations
// (PubTables-1M-PDF_Annotations: one JSON per PMCID, table bbox / cells / column header / projected row header in PDF
// points, origin top-left, 0-based page index). Splits are per document (PMCID), so domain = PMCID.
//   node pipeline/pdf/collect-pubtables.ts select [--val 1400 --test 900 --train 13000]   pick documents, extract their annotations
//   node pipeline/pdf/collect-pubtables.ts fetch [--concurrency 16]                         PDFs from s3://pmc-oa-opendata (public https)
//   node pipeline/pdf/collect-pubtables.ts parse [--concurrency 6] [--split val] [--limit N] port + match + truth + labels → data/raw/pubtables.jsonl
//     (+ data/raw/pubtables-misses.jsonl: truth tables the port did not find; --rebuild-misses rewrites it from the done file)
//   node pipeline/pdf/structure-score.ts data/raw/pubtables.jsonl --misses data/raw/pubtables-misses.jsonl
// All stages are resumable.

const DIR = 'data/ext/pubtables'
const ANN = `${DIR}/pdf-annotations`
const PDFS = 'data/pdf/pubtables'
const SELECTED = `${DIR}/selected.jsonl` // { pmcid, split } in priority order
const FETCHED = `${DIR}/fetched.jsonl` // { pmcid, ok, file?, version?, bytes?, error? }
const OUT = 'data/raw/pubtables.jsonl'
const DONE = `${DIR}/parse-done.jsonl`
const MISSES = 'data/raw/pubtables-misses.jsonl'

const args = process.argv.slice(2)
const stage = args[0]
const opt = (name: string, dflt: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt }
const rank = (s: string) => createHash('sha1').update(`pubtables:${s}`).digest('hex')

function select() {
	const want = { val: Number(opt('val', '1400')), test: Number(opt('test', '900')), train: Number(opt('train', '13000')) }
	const ids: Record<string, string[]> = {}
	for (const split of ['val', 'test', 'train'] as const) {
		const lines = readFileSync(`${DIR}/${split}_filelist.txt`, 'utf8').split('\n').filter(Boolean)
		const docs = [...new Set(lines.map((l) => /(PMC\d+)_table_/.exec(l)?.[1]).filter((x): x is string => !!x))]
		ids[split] = docs.sort((a, b) => (rank(a) < rank(b) ? -1 : 1)).slice(0, want[split])
	}
	// priority: val, test, then train (first 4,500 train documents ≈ 10k tables)
	const order = [...ids.val.map((p) => ({ pmcid: p, split: 'val' })), ...ids.test.map((p) => ({ pmcid: p, split: 'test' })), ...ids.train.map((p) => ({ pmcid: p, split: 'train' }))]
	writeFileSync(SELECTED, order.map((x) => JSON.stringify(x)).join('\n') + '\n')
	mkdirSync(ANN, { recursive: true })
	const missing = order.filter((x) => !existsSync(`${ANN}/${x.pmcid}_tables.json`))
	if (missing.length) {
		const list = `${DIR}/extract-list.txt`
		writeFileSync(list, missing.map((x) => `${x.pmcid}_tables.json`).join('\n') + '\n')
		// members missing from the archive are reported by tar but do not stop the extraction
		const r = spawnSync('tar', ['xzf', `${DIR}/PubTables-1M-PDF_Annotations.tar.gz`, '-C', ANN, '-T', list], { stdio: ['ignore', 'inherit', 'pipe'] })
		const notFound = (r.stderr?.toString().match(/Not found in archive/g) ?? []).length
		console.error(`tar exit ${r.status}, ${notFound} not in archive`)
	}
	const have = order.filter((x) => existsSync(`${ANN}/${x.pmcid}_tables.json`)).length
	console.error(`selected ${order.length} documents (val ${ids.val.length}, test ${ids.test.length}, train ${ids.train.length}); annotations for ${have}`)
}

const S3 = 'https://pmc-oa-opendata.s3.amazonaws.com'

async function versions(pmcid: string): Promise<number[]> {
	const res = await fetch(`${S3}/?list-type=2&prefix=${pmcid}.&delimiter=/`, { headers: { 'user-agent': UA } })
	const xml = await res.text()
	return [...xml.matchAll(new RegExp(`<Prefix>${pmcid}\\.(\\d+)/</Prefix>`, 'g'))].map((m) => Number(m[1])).sort((a, b) => a - b)
}

async function fetchOne(pmcid: string): Promise<{ pmcid: string; ok: boolean; file?: string; version?: number; bytes?: number; error?: string }> {
	const file = `${PDFS}/${pmcid}.pdf`
	if (existsSync(file) && statSync(file).size > 1000) return { pmcid, ok: true, file, bytes: statSync(file).size }
	const vs = await versions(pmcid)
	if (!vs.length) return { pmcid, ok: false, error: 'not in pmc-oa-opendata' }
	// the oldest version is the closest to the 2021 PDFs PubTables-1M was annotated on
	for (const v of vs) {
		const res = await fetch(`${S3}/${pmcid}.${v}/${pmcid}.${v}.pdf`, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(120_000) })
		if (!res.ok) continue
		const buf = new Uint8Array(await res.arrayBuffer())
		if (buf.length < 1000 || String.fromCharCode(...buf.slice(0, 5)) !== '%PDF-') continue
		writeFileSync(file, buf)
		return { pmcid, ok: true, file, version: v, bytes: buf.length }
	}
	return { pmcid, ok: false, error: `no pdf in versions ${vs.join(',')}` }
}

async function fetchAll() {
	mkdirSync(PDFS, { recursive: true })
	// network errors and timeouts are retried on the next run; missing PDFs are not
	const done = new Set(readJsonl(FETCHED).filter((x: any) => x.ok || /^no pdf|^not in/.test(x.error)).map((x: any) => x.pmcid))
	const todo = readJsonl(SELECTED).filter((x: any) => !done.has(x.pmcid) && existsSync(`${ANN}/${x.pmcid}_tables.json`))
	console.error(`${todo.length} PDFs to fetch`)
	let n = 0, ok = 0
	await pool(todo, Number(opt('concurrency', '16')), async (x: any) => {
		let r
		try { r = await fetchOne(x.pmcid) } catch (e) { r = { pmcid: x.pmcid, ok: false, error: String(e).slice(0, 200) } }
		appendJsonl(FETCHED, [r])
		n++
		if (r.ok) ok++
		if (n % 200 === 0) console.error(`${n}/${todo.length} fetched, ${ok} ok`)
	})
	console.error(`done: ${n} fetched, ${ok} ok`)
}

type PtCell = { row_nums: number[]; column_nums: number[]; is_column_header: boolean; is_projected_row_header: boolean; pdf_text_content?: string; xml_text_content?: string; pdf_bbox?: number[] }
type PtTable = { pmc_id: string; split: string; structure_id: string; exclude_for_structure: boolean; pdf_page_index: number; pdf_full_page_bbox: number[]; pdf_table_bbox: number[]; cells: PtCell[]; rows: unknown[]; columns: unknown[] }

export function truthOf(t: PtTable): TruthTable {
	const cells = t.cells.map((c) => {
		const rows = [...c.row_nums].sort((a, b) => a - b)
		const cols = [...c.column_nums].sort((a, b) => a - b)
		const cell: TruthTable['cells'][number] = { text: (c.pdf_text_content ?? c.xml_text_content ?? '').replace(/\s+/g, ' ').trim(), row: rows[0], col: cols[0], rowSpan: rows.length, colSpan: cols.length }
		if (c.is_column_header) cell.header = true
		if (c.is_projected_row_header) cell.projectedRowHeader = true
		return cell
	}).filter((c) => c.row !== undefined && c.col !== undefined)
	return { page: t.pdf_page_index + 1, bbox: t.pdf_table_bbox, pageSize: [t.pdf_full_page_bbox[2] - t.pdf_full_page_bbox[0], t.pdf_full_page_bbox[3] - t.pdf_full_page_bbox[1]], id: t.structure_id, cells, nRows: t.rows.length, nCols: t.columns.length }
}

async function parse() {
	const fetched = new Map(readJsonl(FETCHED).filter((x: any) => x.ok).map((x: any) => [x.pmcid, x.file]))
	const onlySplit = opt('split', '')
	const docs = readJsonl(SELECTED).filter((x: any) => fetched.has(x.pmcid) && (!onlySplit || x.split === onlySplit))
	const list = docs.map((x: any) => ({
		key: x.pmcid,
		file: fetched.get(x.pmcid)!,
		domain: x.pmcid,
		url: `https://www.ncbi.nlm.nih.gov/pmc/articles/${x.pmcid}/`,
		load: () => {
			const tables = JSON.parse(readFileSync(`${ANN}/${x.pmcid}_tables.json`, 'utf8')) as PtTable[]
			return tables.filter((t) => !t.exclude_for_structure).map((t) => ({ split: t.split === 'val' || t.split === 'test' ? t.split : 'train', truth: truthOf(t) }))
		},
	}))
	if (args.includes('--rebuild-misses')) return rebuildMisses({ done: DONE, misses: MISSES, category: 'pubtables', docs: list })
	await collectTruthRecords({ out: OUT, done: DONE, misses: MISSES, category: 'pubtables', concurrency: Number(opt('concurrency', '6')), limit: Number(opt('limit', 'Infinity')), docs: list })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	if (stage === 'select') select()
	else if (stage === 'fetch') await fetchAll()
	else if (stage === 'parse') await parse()
	else console.error('usage: node pipeline/pdf/collect-pubtables.ts select|fetch|parse [options]')
}
