import { createReadStream, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { parseArgs } from 'node:util'
import { pdfTables } from '../../src/pdf/index.ts'
import { structureScore, normText, type TruthCell } from './structure-score.ts'

// Dev loop for PDF table boundaries and headers: the parser on a fixed seeded sample of FinTabNet / PubTables-1M val
// (never test), the table that overlaps the true table box most, scored with cell-adjacency F1 plus how many true
// header cells (and the bottom header row, the column labels) appear in the grid.
//   node pipeline/pdf/header-dev.ts [--n 300] [--save base.json] [--diff base.json]

const { values: a } = parseArgs({ options: { n: { type: 'string', default: '300' }, save: { type: 'string' }, diff: { type: 'string' }, sets: { type: 'string', default: 'fintabnet,pubtables' } } })
const N = Number(a.n)
const SOURCES: Record<string, string> = { fintabnet: 'data/raw/pre-p6/fintabnet.jsonl', pubtables: 'data/raw/pre-p6/pubtables.jsonl' }

const parse = (x: unknown) => (typeof x === 'string' ? JSON.parse(x) : x)
const key = (id: string) => createHash('sha1').update('header-dev:' + id).digest('hex')

async function sample(path: string) {
	const keep: { k: string; r: any }[] = []
	for await (const line of createInterface({ input: createReadStream(path) })) {
		if (!line.includes('"split":"val"') && !line.includes('"split": "val"')) continue
		const r = JSON.parse(line)
		if (r.split !== 'val') continue
		const pdf = parse(r.pdf), truth = parse(r.truth)
		if (!pdf?.file || !pdf.truthBbox || !truth?.cells?.length || !existsSync(pdf.file)) continue
		keep.push({ k: key(r.id), r: { id: r.id, pdf, truth } })
		keep.sort((x, y) => (x.k < y.k ? -1 : 1))
		if (keep.length > N) keep.pop()
	}
	return keep.map((x) => x.r)
}

const iou = (p: number[], q: number[]) => {
	const ix = Math.max(0, Math.min(p[2], q[2]) - Math.max(p[0], q[0])), iy = Math.max(0, Math.min(p[3], q[3]) - Math.max(p[1], q[1]))
	const u = (p[2] - p[0]) * (p[3] - p[1]) + (q[2] - q[0]) * (q[3] - q[1]) - ix * iy
	return u > 0 ? (ix * iy) / u : 0
}

const per: Record<string, { f1: number; hdr: number; labels: number; nHdr: number }> = {}
for (const set of a.sets!.split(',')) {
	const items = await sample(SOURCES[set])
	let f1 = 0, hdrOk = 0, hdrN = 0, lab = 0, labN = 0, miss = 0
	for (const it of items) {
		let grid = null
		try {
			const tables = await pdfTables(new Uint8Array(readFileSync(it.pdf.file)), { maxPages: it.pdf.page })
			let best = 0
			for (const t of tables) if (t.page === it.pdf.page && iou(t.bbox, it.pdf.truthBbox) > best) { best = iou(t.bbox, it.pdf.truthBbox); grid = t.grid }
		} catch {}
		const cells: TruthCell[] = it.truth.cells
		const s = grid ? structureScore(grid, cells) : { f1: 0 }
		if (!grid) miss++
		const all = grid ? normText(grid.cells.map((c: any) => c.text).join(' ')) : ''
		const hs = cells.filter((c) => c.header && normText(c.text))
		const found = hs.filter((c) => all.includes(normText(c.text))).length
		const last = Math.max(-1, ...hs.map((c) => c.row + c.rowSpan - 1))
		const labels = hs.filter((c) => c.row + c.rowSpan - 1 === last)
		const labFound = labels.filter((c) => all.includes(normText(c.text))).length
		f1 += s.f1; hdrOk += found; hdrN += hs.length; lab += labels.length ? (labFound / labels.length >= 0.5 ? 1 : 0) : 0; labN += labels.length ? 1 : 0
		per[it.id] = { f1: s.f1, hdr: hs.length ? found / hs.length : 1, labels: labels.length ? labFound / labels.length : 1, nHdr: hs.length }
	}
	console.log(`${set}: n=${items.length} structureF1=${(f1 / items.length).toFixed(4)} headerCellsFound=${(hdrOk / hdrN).toFixed(4)} tablesWithColumnLabels=${(lab / labN).toFixed(4)} misses=${miss}`)
}
if (a.save) writeFileSync(a.save, JSON.stringify(per))
if (a.diff) {
	const base = JSON.parse(readFileSync(a.diff, 'utf8'))
	const d = Object.entries(per).map(([id, v]) => ({ id, d: v.f1 - (base[id]?.f1 ?? 0), f1: v.f1, was: base[id]?.f1 }))
	const better = d.filter((x) => x.d > 0.005), worse = d.filter((x) => x.d < -0.005)
	console.log(`vs base: better ${better.length}, worse ${worse.length}`)
	for (const x of worse.sort((p, q) => p.d - q.d).slice(0, 12)) console.log('  worse', x.id, x.was?.toFixed(3), '->', x.f1.toFixed(3))
}
