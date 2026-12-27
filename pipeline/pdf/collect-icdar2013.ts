import { readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TruthCell } from './structure-score.ts'
import { portPool } from './port-pool.ts'
import { matchTables, truthRecord, missRecord, type Box } from './truth-record.ts'
import { jsonLine } from '../lib.ts'

// ICDAR 2013 table competition (Göbel et al.; EU and US government PDFs): public benchmark, all of it is test, never
// train on it. Structure from <doc>-str.xml: cells with start/end row/col and boxes in PDF user space (origin bottom-left),
// grouped in regions (a table split across pages or into side-by-side blocks; col/row-increment offsets). One truth
// table per (table, page): the regions on that page merged with their offsets, rows/cols re-based to 0. Boxes are
// converted to the port's displayed top-left coordinates with pdf.js's viewport. No header annotations exist, so header
// rows stay unlabelled (align-truth.ts). Competition set (67 PDFs) -> data/raw/icdar2013.jsonl; the earlier practice set
// (58 PDFs) -> data/raw/icdar2013-practice.jsonl.
//   node pipeline/pdf/collect-icdar2013.ts [--workers 6]

const args = process.argv.slice(2)
const WORKERS = Number(args[args.indexOf('--workers') + 1] || 6)
const ROOT = 'data/ext/icdar2013'
const SETS = [
	{ name: 'competition', out: 'data/raw/icdar2013.jsonl', dirs: [`${ROOT}/icdar2013-competition-dataset-with-gt/competition-dataset-eu`, `${ROOT}/icdar2013-competition-dataset-with-gt/competition-dataset-us`] },
	{ name: 'practice', out: 'data/raw/icdar2013-practice.jsonl', dirs: [`${ROOT}/eu-dataset-20130324/eu-dataset`, `${ROOT}/us-gov-dataset-20130324/us-gov-dataset`] },
]

const attr = (tag: string, name: string) => { const m = new RegExp(`\\b${name}=['"]([^'"]*)['"]`).exec(tag); return m ? m[1] : undefined }
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')

type RawCell = TruthCell & { page: number; box: [number, number, number, number] }
export type IcdarTable = { table: string; page: number; cells: RawCell[] }

export function parseStructure(xml: string): IcdarTable[] {
	const out: IcdarTable[] = []
	for (const tm of xml.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/g)) {
		const tableId = attr(tm[1], 'id') ?? String(out.length + 1)
		const byPage = new Map<number, RawCell[]>()
		for (const rm of tm[2].matchAll(/<region\b([^>]*)>([\s\S]*?)<\/region>/g)) {
			const page = Number(attr(rm[1], 'page') ?? 1)
			const dr = Number(attr(rm[1], 'row-increment') ?? 0), dc = Number(attr(rm[1], 'col-increment') ?? 0)
			for (const cm of rm[2].matchAll(/<cell\b([^>]*)>([\s\S]*?)<\/cell>/g)) {
				const sr = Number(attr(cm[1], 'start-row')), sc = Number(attr(cm[1], 'start-col'))
				const er = Number(attr(cm[1], 'end-row') ?? sr), ec = Number(attr(cm[1], 'end-col') ?? sc)
				const bb = /<bounding-box\b([^>]*)\/?>/.exec(cm[2])
				const box = bb ? (['x1', 'y1', 'x2', 'y2'].map((k) => Number(attr(bb[1], k))) as [number, number, number, number]) : ([NaN, NaN, NaN, NaN] as [number, number, number, number])
				const text = decode(/<content>([\s\S]*?)<\/content>/.exec(cm[2])?.[1] ?? '').replace(/\s+/g, ' ').trim()
				const cells = byPage.get(page) ?? byPage.set(page, []).get(page)!
				cells.push({ text, row: sr + dr, col: sc + dc, rowSpan: Math.max(1, er - sr + 1), colSpan: Math.max(1, ec - sc + 1), page, box })
			}
		}
		for (const [page, cells] of [...byPage].sort((a, b) => a[0] - b[0])) {
			const r0 = Math.min(...cells.map((c) => c.row)), c0 = Math.min(...cells.map((c) => c.col))
			for (const c of cells) { c.row -= r0; c.col -= c0 }
			out.push({ table: tableId, page, cells })
		}
	}
	return out
}

async function pageViewports(file: string) {
	const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
	const doc = await pdfjs.getDocument({ data: new Uint8Array(readFileSync(file)), verbosity: 0, isEvalSupported: false }).promise
	const vps = new Map<number, any>()
	for (let p = 1; p <= doc.numPages; p++) vps.set(p, (await doc.getPage(p)).getViewport({ scale: 1 }))
	await doc.destroy()
	return vps
}

async function main() {
	const pool = portPool({ workers: WORKERS, timeoutMs: 180_000 })
	const report: Record<string, unknown> = {}
	for (const set of SETS) {
		const recs: string[] = [], misses: string[] = []
		const st = { pdfs: 0, tables: 0, found: 0, labelled: 0, f1: 0, exact: 0, failed: 0 }
		const files = set.dirs.filter(existsSync).flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.pdf')).map((f) => `${d}/${f}`)).sort()
		await Promise.all(files.map(async (file) => {
			const doc = basename(file, '.pdf')
			const strFile = file.replace(/\.pdf$/, '-str.xml')
			if (!existsSync(strFile)) return
			const truth = parseStructure(readFileSync(strFile, 'utf8'))
			const [res, vps] = await Promise.all([pool.run(file), pageViewports(file)])
			st.pdfs++
			if (!res.ok) st.failed++
			const boxes = truth.map((t) => {
				const vp = vps.get(t.page)
				const pts = t.cells.filter((c) => c.box.every(Number.isFinite)).flatMap((c) => [vp.convertToViewportPoint(c.box[0], c.box[1]), vp.convertToViewportPoint(c.box[2], c.box[3])])
				const xs = pts.map((p: number[]) => p[0]), ys = pts.map((p: number[]) => p[1])
				return { page: t.page, bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as Box }
			})
			const match = matchTables(res.tables, boxes)
			truth.forEach((t, i) => {
				const cells: TruthCell[] = t.cells.map(({ page, box, ...c }) => c)
				const prefix = set.name === 'competition' ? 'icdar2013' : 'icdar2013p'
				const base = { id: `${prefix}-${doc}-t${t.table}-p${t.page}`, url: `icdar2013:${set.name}/${doc}.pdf`, domain: `${prefix}-${doc}`, category: 'icdar2013', split: 'test' as const }
				st.tables++
				if (match[i] < 0) { misses.push(jsonLine(missRecord(base, cells, { file, page: t.page, truthBbox: boxes[i].bbox }, res.ok ? 'not found' : (res.error ?? 'failed')))); return }
				const rec = truthRecord(base, res.tables[match[i]], cells, { file, truthBbox: boxes[i].bbox })
				st.found++; st.f1 += rec.structureF1; st.exact += rec.structureExact ? 1 : 0
				if (rec.labels) st.labelled++
				recs.push(jsonLine(rec))
			})
		}))
		mkdirSync('data/raw', { recursive: true })
		writeFileSync(set.out, recs.sort().join('\n') + '\n')
		writeFileSync(set.out.replace(/\.jsonl$/, '-misses.jsonl'), misses.length ? misses.sort().join('\n') + '\n' : '')
		report[set.name] = { ...st, f1: +(st.f1 / Math.max(1, st.found)).toFixed(4), exact: +(st.exact / Math.max(1, st.found)).toFixed(4), recall: +(st.found / Math.max(1, st.tables)).toFixed(4) }
		console.log(set.name, JSON.stringify(report[set.name]))
	}
	await pool.close()
}

if (resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { await main(); process.exit(0) }
