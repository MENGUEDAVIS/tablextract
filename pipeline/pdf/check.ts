import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { readJsonl, hash } from '../lib.ts'
import { renderGrid } from '../../src/render.ts'

// B2 eye check: N random exported PDF tables -> data/pdf/check/<id>.txt (renderGrid) and <id>.png (page crop at the bbox).
//   node pipeline/pdf/check.ts [--n 20] [--seed check1]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const N = Number(args.n ?? 20)
const SEED = args.seed ?? 'check1'
const DIR = 'data/pdf/check'
const DPI = 110
const MARGIN = 12
const PDFTOPPM = process.env.PDFTOPPM ?? 'pdftoppm'

const records = readJsonl('data/raw/pdf.jsonl')
// One table per PDF, chosen by a seeded hash order, so the sample spreads over documents.
const seen = new Set<string>()
const sample = records
	.map((r: any) => ({ r, k: hash(SEED + r.id) }))
	.sort((a, b) => (a.k < b.k ? -1 : 1))
	.filter(({ r }) => (seen.has(r.pdf.file) ? false : (seen.add(r.pdf.file), true)))
	.slice(0, N)
	.map(({ r }) => r)

mkdirSync(DIR, { recursive: true })
for (const r of sample) {
	const [x0, y0, x1, y1] = r.pdf.bbox
	const s = DPI / 72
	const x = Math.max(0, Math.floor((x0 - MARGIN) * s))
	const y = Math.max(0, Math.floor((y0 - MARGIN) * s))
	const w = Math.ceil((x1 - x0 + 2 * MARGIN) * s)
	const h = Math.ceil((y1 - y0 + 2 * MARGIN) * s)
	try {
		execFileSync(PDFTOPPM, ['-f', String(r.pdf.page), '-l', String(r.pdf.page), '-r', String(DPI), '-x', String(x), '-y', String(y), '-W', String(w), '-H', String(h), '-png', '-singlefile', r.pdf.file, `${DIR}/${r.id}`], { timeout: 60000 })
	} catch (e) {
		console.error('crop failed', r.id, String(e).slice(0, 200))
	}
	writeFileSync(`${DIR}/${r.id}.txt`, `${r.id}\n${r.url}\npage ${r.pdf.page} ${r.pdf.kind} bbox ${r.pdf.bbox.join(',')}\n\n${renderGrid(r.grid, { maxRows: 80, maxCell: 60 })}\n`)
	console.log(r.id)
}
