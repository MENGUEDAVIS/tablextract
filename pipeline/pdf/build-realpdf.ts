import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { renderGrid } from '../../src/render.ts'
import type { TableRecord } from '../../src/types.ts'
import { jsonLine } from '../lib.ts'
import { splitOf, structureHash } from '../merge.ts'

// T1: every real-PDF table from the shipped port -> data/raw/realpdf.jsonl (replaces the truncated night-1 pdf records).
// Night-1 PDFs keep night 1's domain split (splitOf("pdf:<domain>"), as in merge.ts); P5 PDFs keep the split chosen at
// collection time (held-out test domains, ~10% val domains) unless their domain was already split by night 1.
// Dedupe as merge.ts: at most 5 tables per structure hash, at least 2x2.
// node pipeline/pdf/build-realpdf.ts [--in data/pdf/port-export.jsonl,data/raw/pdf-p5.jsonl] [--out data/raw/realpdf.jsonl]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const IN = (args.in ?? 'data/pdf/port-export.jsonl,data/raw/pdf-p5.jsonl').split(',').filter(existsSync)
const OUT = args.out ?? 'data/raw/realpdf.jsonl'
const night1 = new Set(readFileSync('data/pdf/manifest.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).domain))
const perHash = new Map<string, number>()
const seen = new Set<string>()
const stats: Record<string, number> = {}
const bump = (k: string) => (stats[k] = (stats[k] ?? 0) + 1)
const out = createWriteStream(OUT)
for (const path of IN) {
	for await (const line of createInterface({ input: createReadStream(path) })) {
		if (!line.trim()) continue
		const r = JSON.parse(line) as TableRecord
		if (seen.has(r.id)) { bump('dup-id'); continue }
		seen.add(r.id)
		const g = r.grid!
		if (!g || g.nRows < 2 || g.nCols < 2) { bump('too-small'); continue }
		const h = structureHash(renderGrid(g, { maxRows: 400, maxCell: 200 }))
		const n = perHash.get(h) ?? 0
		if (n >= 5) { bump('dup-structure'); continue }
		perHash.set(h, n + 1)
		const split = night1.has(r.domain ?? '') || !r.split || path.includes('port-export') ? splitOf(`pdf:${r.domain ?? r.url ?? r.id}`) : r.split
		out.write(jsonLine({ ...r, source: 'pdf', split }) + '\n')
		bump(`${path.includes('p5') ? 'p5' : 'night1'}/${split}`)
	}
}
await new Promise((res) => out.end(res))
console.log(JSON.stringify(stats))
