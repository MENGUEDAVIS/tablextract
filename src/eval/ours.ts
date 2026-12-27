import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseTables } from '../html.ts'
import { analyze, getModel } from '../index.ts'
import { toCanonical } from '../assemble.ts'
import type { TableRecord } from '../types.ts'

// Our predictions in the canonical form, for src/eval/score.ts. Same input as the competitors: the record's HTML
// (first top-level table) or, for PDF records, the stored grid. ms = parse + predict + assemble, single-threaded, warm.
//   node src/eval/ours.ts --in <records.jsonl> --out <pred.jsonl> [--labels-out <roles.jsonl>] [--model models/cursed.bin]
//                         [--split val] [--ids file] [--no-rules] [--no-smooth] [--tool ours]

const args = process.argv.slice(2)
const arg = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
const inp = arg('--in'), outPath = arg('--out')
if (!inp || !outPath) {
	console.error('usage: node src/eval/ours.ts --in <records.jsonl> --out <pred.jsonl> [--labels-out f] [--model bin] [--split val] [--ids file] [--no-rules] [--no-smooth]')
	process.exit(1)
}
const model = getModel({ model: readFileSync(arg('--model') ?? new URL('../../models/cursed.bin', import.meta.url)) })
const predictOpts = { rules: !args.includes('--no-rules'), smooth: !args.includes('--no-smooth') }
const split = arg('--split')
const ids = arg('--ids') ? new Set(readFileSync(arg('--ids')!, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)) : null
const tool = arg('--tool') ?? 'ours'
const out: string[] = [], labels: string[] = []
let n = 0
for await (const line of createInterface({ input: createReadStream(inp), crlfDelay: Infinity })) {
	if (!line.trim()) continue
	const rec = JSON.parse(line) as TableRecord
	if (split && rec.split !== split) continue
	if (ids && !ids.has(rec.id)) continue
	if (!rec.html && !rec.grid) continue
	const t0 = performance.now()
	try {
		const grid = rec.grid ?? parseTables(rec.html!).find((g) => g.depth === 0)
		if (!grid) throw new Error('no table')
		const { table, prediction } = analyze(grid, { model, predict: predictOpts })
		const ms = performance.now() - t0
		out.push(JSON.stringify({ ...toCanonical(table, rec.id, tool), ms: Math.round(ms * 1000) / 1000 }))
		labels.push(JSON.stringify({ id: rec.id, labels: { kind: prediction.kind, orientation: prediction.orientation, rows: prediction.rows.map((r) => ({ role: r.role })), cols: prediction.cols.map((c) => ({ role: c.role })) } }))
	} catch (e) {
		out.push(JSON.stringify({ id: rec.id, tool, records: [], error: String((e as Error)?.message ?? e), ms: performance.now() - t0 }))
	}
	n++
}
writeFileSync(outPath, out.join('\n') + '\n')
if (arg('--labels-out')) writeFileSync(arg('--labels-out')!, labels.join('\n') + '\n')
console.error(`${n} tables -> ${outPath}`)
