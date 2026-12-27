import { createReadStream, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import { parseTables, expand } from '../src/html.ts'
import { own, fixRows, fixCols, infoboxLabels, matchboxLabels, INFOBOX, NAVBOX, MATCHBOX } from '../src/rules.ts'
import type { Grid, Labels, TableRecord } from '../src/types.ts'
import { jsonLine } from './lib.ts'
import { shownRows } from './label.ts'

// Labelling conventions decided on 2026-12-23, applied to every source as fixes in data/label-fixes.jsonl.
// Rows:
//  total    = an explicit aggregate ("Total ...", "Subtotal", "Average") or a row whose values add up the rows above it.
//             Computed lines ("Net income", "Gross profit", "Turnout") and parent rows that sum the rows below are data.
//  spacer   = no text of its own (blank, or only cells merged down from above), or only rule characters ("=====").
//  note     = a single spanning cell above or inside the header block (a title), or a narrative single-cell row.
//  section  = a short single-cell label after the data has started ("Production", "Eastern Conference").
//  data     = election summary lines without a sum ("Turnout", "Registered voters", "Blank votes").
// Columns: spacer = no text in data rows (reference, image and colour-swatch columns) or symbols only ($, %, ")").
//  stub = the first column that names the row (text, year or date labels, among the first three columns),
//  plus the next columns to its right while the previous one groups rows with rowspans. Rank columns are data.
// Tables: infoboxes and spec boxes are data with orientation rows; navboxes are layout; match boxes are data.
// node pipeline/fix-rules.ts && node pipeline/build-labelled.ts ...

const FIXES = 'data/label-fixes.jsonl'
const BASE = 'data/labelled-base.jsonl'
const RULE = /"reason":"rule-/
const keep = existsSync(FIXES) ? readFileSync(FIXES, 'utf8').split('\n').filter((l) => l.trim() && !RULE.test(l)) : []
writeFileSync(FIXES, keep.length ? keep.join('\n') + '\n' : '')
// --tables a.jsonl,b.jsonl: extra record files (new real PDFs) are passed through to build-labelled.ts
const extraIdx = process.argv.indexOf('--tables')
const built = spawnSync('node', ['pipeline/build-labelled.ts', '--out', BASE, ...(extraIdx > 0 ? ['--tables', process.argv[extraIdx + 1]] : [])], { stdio: 'inherit' })
if (built.status !== 0) process.exit(built.status ?? 1)


const out: string[] = []
const stats: Record<string, number> = {}
const bump = (k: string, n = 1) => (stats[k] = (stats[k] ?? 0) + n)
const examples: Record<string, string[]> = {}
const gridOf = (rec: TableRecord) => rec.grid ?? (rec.html ? parseTables(rec.html).find((g) => g.depth === 0) : undefined)
const classOf = (g: Grid) => g.attrs.class ?? ''
const boxed = new Set<string>()

// 1. Wikipedia boxes: complete labels by rule, also for tables whose kind the labellers disagreed on
for await (const line of createInterface({ input: createReadStream('data/tables.jsonl') })) {
	if (!line.includes('"source":"wikipedia"') || !/infobox|vcard|navbox|sidebar|nowraplinks|hlist|ambox|mbox-small|metadata|succession-box|vevent|footballbox/.test(line)) continue
	const rec = JSON.parse(line) as TableRecord
	const grid = gridOf(rec)
	if (!grid) continue
	const cls = classOf(grid)
	let labels: Labels | null = null
	if (INFOBOX.test(cls)) { labels = infoboxLabels(grid, expand(grid)); bump('box-infobox') }
	else if (NAVBOX.test(cls)) { labels = { kind: 'layout', orientation: 'columns', rows: [], cols: [] }; bump('box-navbox') }
	else if (MATCHBOX.test(cls) && grid.nRows <= 4) { labels = matchboxLabels(grid, expand(grid)); bump('box-matchbox') }
	if (!labels) continue
	boxed.add(rec.id)
	out.push(jsonLine({ id: rec.id, reason: 'rule-box', labels }))
}

// 2. Row and column conventions on every labelled data table
for await (const line of createInterface({ input: createReadStream(BASE) })) {
	const rec = JSON.parse(line) as TableRecord
	if (!rec.labels || rec.labels.kind !== 'data' || boxed.has(rec.id)) continue
	const grid = gridOf(rec)
	if (!grid || grid.nRows !== rec.labels.rows.length || grid.nCols !== rec.labels.cols.length) continue
	bump('tables')
	const m = expand(grid)
	const shown = new Set(rec.labelSource === 'llm-agree' ? shownRows(grid.nRows) : [])
	const rowFixes = fixRows(grid, m, rec.labels.rows, shown, rec.source === 'hitab')
	const rows = structuredClone(rec.labels.rows)
	for (const fs of rowFixes.values()) for (const f of fs) rows[f.r] = { role: f.role, level: f.level ?? rows[f.r].level }
	const colFixes = fixCols(grid, m, rows, rec.labels.cols, rec.source !== 'hitab')
	for (const [reason, fs] of rowFixes) {
		out.push(jsonLine({ id: rec.id, reason, rows: fs }))
		for (const f of fs) {
			const k = `${reason}:${rec.labels.rows[f.r].role ?? 'null'}->${f.role}`
			bump(k)
			const ex = (examples[k] ??= [])
			if (ex.length < 6 && Math.random() < 0.05) ex.push(`${rec.source} ${rec.id} r${f.r}: ${own(m, f.r).map((c) => c.text.slice(0, 24)).join(' | ').slice(0, 100)}`)
		}
	}
	for (const [reason, fs] of colFixes) {
		out.push(jsonLine({ id: rec.id, reason, cols: fs }))
		for (const f of fs) {
			const k = `${reason}:${rec.labels.cols[f.c].role ?? 'null'}->${f.role}`
			bump(k)
			const ex = (examples[k] ??= [])
			if (ex.length < 4 && Math.random() < 0.02) ex.push(`${rec.source} ${rec.id} c${f.c}: ${m.map((row) => row[f.c]?.text ?? '').filter(Boolean).slice(0, 5).map((t) => t.slice(0, 14)).join(' ; ')}`)
		}
	}
}

writeFileSync(FIXES, [...keep, ...out].join('\n') + '\n')
console.log(JSON.stringify(Object.fromEntries(Object.entries(stats).sort()), null, 1))
if (process.argv.includes('--examples')) for (const [k, xs] of Object.entries(examples).sort()) console.log(`\n${k}\n  ${xs.join('\n  ')}`)
