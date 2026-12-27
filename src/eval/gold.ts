import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseTables } from '../html.ts'
import { assemble, toCanonical } from '../assemble.ts'
import type { Canonical, LabelsLike } from '../assemble.ts'
import type { Grid, Labels, TableRecord } from '../types.ts'

// Gold canonical records: gold labels -> assemble -> canonical form (docs/output-spec.md).
//   node src/eval/gold.ts --in data/labelled.jsonl --out gold.jsonl [--split val] [--ids file] [--source sec,wikipedia]

// Rows with a null gold role (labellers disagreed): in the top block (before the first labelled body row, with a header
// row in that block) they are header rows when a header row follows them or, given the grid, when they are styled like
// a header (most cells th / thead / bold); elsewhere they stay null, which the assembler turns into `unscored` records
// (kept out of recall, and predictions matching them are kept out of precision).
// Null column roles: spacer when no body row (data/total, or null) has anything but symbols or footnote markers in it, else data.
const SPACER_TEXT = /^(?:[$\u20ac\u00a3\u00a5\u20b9%()\u2030\s]+|\(?[a-z0-9]{1,2}\)|\[[a-z0-9]{1,3}\]|[*\u2020\u2021\u00a7#]+)$/i
export function resolveGold(labels: Labels, grid?: Grid): LabelsLike {
	const cols = labels.cols.map((c, k) => {
		if (c.role !== null || !grid) return c
		const body = new Set(labels.rows.map((r, i) => (r.role === 'data' || r.role === 'total' || r.role === null ? i : -1)))
		const real = grid.cells.some((x) => x.col === k && x.colSpan === 1 && body.has(x.row) && x.text.trim() && !SPACER_TEXT.test(x.text.trim()))
		return { role: real ? ('data' as const) : ('spacer' as const) }
	})
	const rows = labels.rows.map((r) => ({ ...r }))
	const firstBody = rows.findIndex((r) => r.role === 'data' || r.role === 'total' || r.role === 'section')
	const top = firstBody
	const headerish = (r: number) => {
		if (!grid) return true
		const own = grid.cells.filter((c) => c.row === r && c.text.trim())
		return own.length > 0 && own.filter((c) => c.style.th || c.style.inThead || c.style.bold).length / own.length >= 0.5
	}
	if (top > 0 && rows.slice(0, top).some((r) => r.role === 'header')) {
		let depth = 0
		for (let r = 0; r < top; r++) {
			if (rows[r].role === null && (rows.slice(r + 1, top).some((x) => x.role === 'header') || headerish(r))) rows[r] = { role: 'header', level: depth }
			if (rows[r].role === 'header') rows[r].level = depth++
		}
	}
	return { kind: labels.kind, orientation: labels.orientation ?? 'columns', rows, cols }
}

export const gridOf = (rec: TableRecord): Grid | null => rec.grid ?? (rec.html ? parseTables(rec.html).find((g) => g.depth === 0) ?? null : null)

export function goldCanonical(rec: TableRecord): Canonical | null {
	const grid = gridOf(rec)
	if (!grid || !rec.labels) return null
	const out = toCanonical(assemble(grid, resolveGold(rec.labels, grid)), rec.id, 'gold')
	out.category = rec.category
	return out
}

if (import.meta.main) {
	const args = process.argv.slice(2)
	const arg = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
	const inp = arg('--in'), outPath = arg('--out')
	if (!inp || !outPath) {
		console.error('usage: node src/eval/gold.ts --in <records.jsonl> --out <gold.jsonl> [--split val] [--ids file] [--source a,b]')
		process.exit(1)
	}
	const split = arg('--split')
	const ids = arg('--ids') ? new Set(readFileSync(arg('--ids')!, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)) : null
	const sources = arg('--source') ? new Set(arg('--source')!.split(',')) : null
	const lines: string[] = []
	let skipped = 0
	for await (const line of createInterface({ input: createReadStream(inp), crlfDelay: Infinity })) {
		if (!line.trim()) continue
		const rec = JSON.parse(line) as TableRecord
		if (split && rec.split !== split) continue
		if (ids && !ids.has(rec.id)) continue
		if (sources && !sources.has(rec.source)) continue
		const c = goldCanonical(rec)
		if (c) lines.push(JSON.stringify(c))
		else skipped++
	}
	writeFileSync(outPath, lines.join('\n') + (lines.length ? '\n' : ''))
	console.error(`${lines.length} gold tables written to ${outPath}, ${skipped} skipped (no labels or no grid)`)
}
