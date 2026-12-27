import { createReadStream, mkdirSync, writeFileSync, createWriteStream, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawn, execSync } from 'node:child_process'
import { parseTables } from '../src/html.ts'
import { rowFeatures, colFeatures, tableFeatures, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } from '../src/features.ts'
import { curse, stripHeaderMarkup, stripStyling, type Labelled } from '../src/augment.ts'
import { renderGrid } from '../src/render.ts'
import type { Grid, TableRecord } from '../src/types.ts'

// node pipeline/export-features.ts --in data/labelled.jsonl --out data/features [--augment 4] [--jobs 6] [--augment-pdf 1]
// --jobs N: N child processes each take every N-th record (--shard i), then the CSVs are concatenated in shard order.
// --augment-pdf K: cursed variants per PDF train table (default: same as --augment).
// Input: TableRecords that carry `labels`. Output: rows.csv, cols.csv, tables.csv (+ val renders for error analysis).

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const input = args.in ?? 'data/labelled.jsonl'
const outDir = args.out ?? 'data/features'
const variants = Number(args.augment ?? 4)
const variantsPdf = Number(args['augment-pdf'] ?? variants)
const JOBS = Number(args.jobs ?? 1)
const SHARD = args.shard === undefined ? -1 : Number(args.shard)

if (JOBS > 1 && SHARD < 0) {
	const passthrough = process.argv.slice(2).filter((a, i, xs) => !['--jobs', '--out'].includes(a) && !['--jobs', '--out'].includes(xs[i - 1]))
	const dirs = Array.from({ length: JOBS }, (_, i) => `${outDir}/shard-${i}`)
	const codes = await Promise.all(dirs.map((d, i) => new Promise<number>((res) => spawn(process.execPath, [process.argv[1], ...passthrough, '--out', d, '--shard', String(i), '--shards', String(JOBS)], { stdio: 'inherit' }).on('close', (c) => res(c ?? 1)))))
	if (codes.some((c) => c !== 0)) throw new Error(`export shard failed: ${codes}`)
	mkdirSync(`${outDir}/render`, { recursive: true })
	for (const f of ['rows.csv', 'cols.csv', 'tables.csv']) {
		const out = createWriteStream(`${outDir}/${f}`)
		dirs.forEach((d, i) => { const t = readFileSync(`${d}/${f}`, 'utf8'); out.write(i === 0 ? t : t.slice(t.indexOf('\n') + 1)) })
		await new Promise((res) => out.end(res))
	}
	const metas = dirs.map((d) => JSON.parse(readFileSync(`${d}/meta.json`, 'utf8')))
	const stats: Record<string, number> = {}
	for (const m of metas) for (const [k, v] of Object.entries(m.stats as Record<string, number>)) stats[k] = (stats[k] ?? 0) + v
	const ROW_LABELS_ALL = ['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation']
	writeFileSync(`${outDir}/meta.json`, JSON.stringify({ ...metas[0], ROW_LABELS: stats.continuation ? ROW_LABELS_ALL : ROW_LABELS_ALL.slice(0, -1), stats }, null, 2))
	for (const d of dirs) execSync(`cp -R ${d}/render/. ${outDir}/render/ && rm -rf ${d}`)
	console.log(JSON.stringify(stats))
	process.exit(0)
}
const SHARDS = Number(args.shards ?? 1)

const ROW_LABELS = ['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation']
const COL_LABELS = ['stub', 'data', 'spacer']
const ORIENT = ['columns', 'rows']

mkdirSync(`${outDir}/render`, { recursive: true })
const meta = 'id,split,source,category,variant'
const rowsOut = createWriteStream(`${outDir}/rows.csv`)
const colsOut = createWriteStream(`${outDir}/cols.csv`)
const tablesOut = createWriteStream(`${outDir}/tables.csv`)
rowsOut.write(`${meta},r,label,level,weight,${ROW_FEATURES.join(',')}\n`)
colsOut.write(`${meta},k,label,weight,${COL_FEATURES.join(',')}\n`)
tablesOut.write(`${meta},kind,orientation,${TABLE_FEATURES.join(',')}\n`)

const esc = (s: string | null | undefined) => (s ?? '').replace(/[,\n\r"]/g, ' ')
const fmt = (xs: number[]) => xs.map((v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : -1)).join(',')

const stats = { records: 0, skipped: 0, mismatched: 0, variants: 0, rows: 0, cols: 0, continuation: 0 }

function emit(rec: TableRecord, x: Labelled, variant: string) {
	const m = `${esc(rec.id)},${rec.split},${rec.source},${esc(rec.category)},${variant}`
	const { grid, labels } = x
	tablesOut.write(`${m},${labels.kind === 'layout' ? 1 : 0},${labels.kind === 'data' ? ORIENT.indexOf(labels.orientation) : -1},${fmt(tableFeatures(grid))}\n`)
	if (labels.kind !== 'data') return
	const weight = 1 / Math.sqrt(Math.max(grid.nRows, 1))
	rowFeatures(grid).forEach((f, r) => {
		const l = labels.rows[r]
		if (!l?.role) return
		rowsOut.write(`${m},${r},${ROW_LABELS.indexOf(l.role)},${l.level},${weight.toFixed(4)},${fmt(f)}\n`)
		stats.rows++
		if (l.role === 'continuation') stats.continuation++
	})
	const cw = 1 / Math.sqrt(Math.max(grid.nCols, 1))
	colFeatures(grid).forEach((f, k) => {
		const l = labels.cols[k]
		if (!l?.role) return
		colsOut.write(`${m},${k},${COL_LABELS.indexOf(l.role)},${cw.toFixed(4)},${fmt(f)}\n`)
		stats.cols++
	})
}

const gridOf = (rec: TableRecord): Grid | null => rec.grid ?? (rec.html ? parseTables(rec.html).find((g) => g.depth === 0) ?? null : null)

let lineNo = -1
for await (const line of createInterface({ input: createReadStream(input) })) {
	if (!line.trim()) continue
	lineNo++
	if (SHARD >= 0 && lineNo % SHARDS !== SHARD) continue
	const rec = JSON.parse(line) as TableRecord
	stats.records++
	const grid = gridOf(rec)
	if (!grid || !rec.labels) { stats.skipped++; continue }
	if (rec.labels.kind === 'data' && (rec.labels.rows.length !== grid.nRows || rec.labels.cols.length !== grid.nCols)) { stats.mismatched++; continue }
	const x: Labelled = { grid, labels: rec.labels }
	emit(rec, x, 'orig')
	if (rec.split === 'val' || rec.split === 'test') writeFileSync(`${outDir}/render/${rec.id.replace(/[^\w.-]/g, '_')}.txt`, renderGrid(grid, { maxRows: 200 }))
	// --strip-val: also emit each val data table with all markup and styling removed (variant "valstrip"), a robustness
	// check scored separately by train.py; early stopping and the main val numbers use the original tables only.
	if ('strip-val' in args && rec.split === 'val' && rec.labels.kind === 'data') emit(rec, stripStyling(stripHeaderMarkup(structuredClone(x))), 'valstrip')
	if (rec.split !== 'train' || rec.labels.kind !== 'data') continue
	for (let v = 0; v < (grid.source === 'pdf' ? variantsPdf : variants); v++) {
		emit(rec, curse(x, `${rec.id}#${v}`), `cursed${v}`)
		stats.variants++
	}
}

await Promise.all([rowsOut, colsOut, tablesOut].map((s) => new Promise((res) => s.end(res))))
// no continuation labels yet (HTML only): leave the class out so the row model does not grow trees for it
writeFileSync(`${outDir}/meta.json`, JSON.stringify({ ROW_LABELS: stats.continuation ? ROW_LABELS : ROW_LABELS.slice(0, -1), COL_LABELS, ORIENT, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES, stats }, null, 2))
console.log(JSON.stringify(stats))
