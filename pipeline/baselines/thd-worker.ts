import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { expand, parseTables } from '../../src/html.ts'

// table-header-detective worker for run.py (same line protocol as worker.py).
// It only classifies rows, so it gets each row's text from our grid (covered slots repeat the
// spanning cell's text); detected header rows become column paths, every other row a record.

const require = createRequire(import.meta.url)
const { detectHeaderRows, DEFAULT_HEURISTICS } = require('../../data/ext/table-header-detective/dist/index.js')

type Entry = { path: string[]; value: string }

const clean = (s: string) => s.replace(/\s+/g, ' ').trim()
const cleanPath = (parts: string[]): string[] => {
	const out: string[] = []
	for (const p of parts.map(clean)) if (p && out[out.length - 1] !== p) out.push(p)
	return out
}

function run(html: string) {
	const grid = parseTables(html).find((g) => g.depth === 0)
	if (!grid) throw new Error('no table in input')
	const rows = expand(grid).map((r) => r.map((c) => (c ? c.text : '')))
	const t0 = performance.now()
	const res = detectHeaderRows(rows, {}, DEFAULT_HEURISTICS)
	const header = new Set<number>(res.headerRowIndices)
	const headRows = rows.filter((_, i) => header.has(i))
	const paths = Array.from({ length: grid.nCols }, (_, c) => cleanPath(headRows.map((r) => r[c] ?? '')))
	const records: Entry[][] = []
	rows.forEach((r, i) => {
		if (header.has(i)) return
		const rec = r.map((v, c) => ({ path: paths[c], value: clean(v) })).filter((e) => e.value)
		if (rec.length) records.push(rec)
	})
	const ms = performance.now() - t0
	return { records, ms, raw: { headerRowIndices: res.headerRowIndices, confidence: res.confidence, message: res.message } }
}

const send = (o: unknown) => process.stdout.write(JSON.stringify(o) + '\n')
send({ ready: true })
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
	if (!line.trim()) return
	const task = JSON.parse(line)
	try {
		const r = run(task.html)
		send({ id: task.id, records: r.records, error: null, ms: Math.round(r.ms * 100) / 100, raw: r.raw })
	} catch (e) {
		send({ id: task.id, records: [], error: `${(e as Error).name}: ${String((e as Error).message).slice(0, 500)}`, ms: 0, raw: null })
	}
})
