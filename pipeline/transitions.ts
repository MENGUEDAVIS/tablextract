import { createReadStream, writeFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { TableRecord } from '../src/types.ts'

// Row-role transition matrix for the runtime's sequence smoother, from the train split's gold labels.
//   node pipeline/transitions.ts [--in data/labelled.jsonl] [--out data/release/transitions.json]
// trans[i][j] = P(role j | previous row role i) and start[j] = P(first row role j), add-0.5 smoothed. Unlabelled rows
// (role null) break the chain: the pair across them is not counted.

const argv = process.argv.slice(2)
const arg = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d }
const input = arg('in', 'data/labelled.jsonl')
const out = arg('out', 'data/release/transitions.json')
const classes = ['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation']
const K = classes.length
const trans = Array.from({ length: K }, () => new Array<number>(K).fill(0.5))
const start = new Array<number>(K).fill(0.5)
let tables = 0, pairs = 0
for await (const line of createInterface({ input: createReadStream(input) })) {
	if (!line.includes('"split":"train"')) continue
	const rec = JSON.parse(line) as TableRecord
	if (rec.split !== 'train' || rec.labels?.kind !== 'data') continue
	tables++
	const roles = rec.labels.rows.map((l) => (l.role ? classes.indexOf(l.role) : -1))
	if (roles[0] >= 0) start[roles[0]]++
	for (let r = 1; r < roles.length; r++) if (roles[r - 1] >= 0 && roles[r] >= 0) { trans[roles[r - 1]][roles[r]]++; pairs++ }
}
const norm = (xs: number[]) => { const s = xs.reduce((a, b) => a + b, 0); return xs.map((x) => Math.round((x / s) * 1e5) / 1e5) }
mkdirSync(out.replace(/\/[^/]*$/, ''), { recursive: true })
writeFileSync(out, JSON.stringify({ classes, start: norm(start), trans: trans.map(norm), tables, pairs }, null, 1))
console.log(`${out}: ${tables} train tables, ${pairs} transitions`)
