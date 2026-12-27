import { createReadStream, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseTables, expand } from '../src/html.ts'
import { parseNumber } from '../src/features.ts'
import type { TableRecord } from '../src/types.ts'
import { jsonLine } from './lib.ts'

// C5 label fix: rows both LLM labellers called "section" although they carry values of their own. The prompt says
// "a row that has values of its own is never a section"; the usual case is the first row of a rowspan group
// (`Central Malaita {span9x1} | Collin Gauwane | 567 | 37.80 | Elected`). Such rows become data.
// Second rule: rows both labellers called "data" whose first cell starts with "Total" and that have values of their own
// ("Total revenues", "Total current assets"): the prompt defines those as total.
// Writes fixes with reasons "section-with-values" / "total-word-data" into data/label-fixes.jsonl (other fixes are kept).
// node pipeline/build-labelled.ts --drop-source pdf --out data/labelled-nofix.jsonl --no-fixes && node pipeline/fix-sections.ts

const FIXES = 'data/label-fixes.jsonl'
const keep = existsSync(FIXES) ? readFileSync(FIXES, 'utf8').split('\n').filter((l) => l.trim() && !l.includes('"reason":"section-with-values"') && !l.includes('"reason":"total-word-data"')) : []
const out: string[] = []
const stats = { tables: 0, sectionRows: 0, fixedRows: 0, fixedTables: 0, bySource: {} as Record<string, number>, totalFixed: 0, totalBySource: {} as Record<string, number> }
const TOTAL = /^totals?\b(?!\s+(?:number|no\.|#))/i
for await (const line of createInterface({ input: createReadStream(process.argv[2] ?? 'data/labelled-nofix.jsonl') })) {
	const r = JSON.parse(line) as TableRecord
	if (r.labelSource !== 'llm-agree' || !r.labels || r.labels.kind !== 'data') continue
	const grid = r.grid ?? (r.html ? parseTables(r.html)[0] : undefined)
	if (!grid || grid.nRows !== r.labels.rows.length) continue
	stats.tables++
	const m = expand(grid)
	const rows: { r: number; role: 'data' }[] = []
	const totals: { r: number; role: 'total' }[] = []
	r.labels.rows.forEach((lab, i) => {
		if (lab.role !== 'section') return
		stats.sectionRows++
		// cells that start on this row and hold text; a section label plus empty cells has exactly one
		const own = new Set(m[i].filter((c) => c && c.row === i && c.text.trim()))
		if (own.size >= 3) rows.push({ r: i, role: 'data' })
	})
	r.labels.rows.forEach((lab, i) => {
		if (lab.role !== 'data') return
		const own = m[i].filter((c, k) => c && c.row === i && c.col === k && c.text.trim())
		if (own.length >= 2 && TOTAL.test(own[0]!.text.trim()) && own.slice(1).some((c) => parseNumber(c!.text) !== null)) totals.push({ r: i, role: 'total' })
	})
	if (totals.length) {
		stats.totalFixed += totals.length
		stats.totalBySource[r.source] = (stats.totalBySource[r.source] ?? 0) + totals.length
		out.push(jsonLine({ id: r.id, reason: 'total-word-data', rows: totals }))
	}
	if (!rows.length) continue
	stats.fixedRows += rows.length
	stats.fixedTables++
	stats.bySource[r.source] = (stats.bySource[r.source] ?? 0) + rows.length
	out.push(jsonLine({ id: r.id, reason: 'section-with-values', rows }))
}
writeFileSync(FIXES, [...keep, ...out].join('\n') + '\n')
console.log(JSON.stringify(stats))
