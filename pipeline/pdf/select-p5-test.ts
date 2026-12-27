import { readFileSync, writeFileSync } from 'node:fs'
import { hash, jsonLine } from '../lib.ts'

// E1: ~100 new real-PDF test tables from the P5 held-out test domains (split=test in data/raw/pdf-p5.jsonl):
// at most 3 per domain, round-robin over categories, seeded order, tables of at least 3 rows x 2 columns.
// grep '"split":"test"' data/raw/pdf-p5.jsonl > data/pdf/p5-test-tables.jsonl  (the full export is too big to read at once)
// node pipeline/pdf/select-p5-test.ts --in data/pdf/p5-test-tables.jsonl [--n 100] [--out data/test/pdf-p5-candidates.jsonl]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const N = Number(args.n ?? 100)
const recs = readFileSync(args.in ?? 'data/raw/pdf-p5.jsonl', 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
const pool = recs.filter((r) => r.split === 'test' && r.grid?.nRows >= 3 && r.grid?.nCols >= 2 && r.grid.nRows <= 120)
pool.sort((a, b) => hash(`p5test|${a.id}`).localeCompare(hash(`p5test|${b.id}`)))
const byCat = new Map<string, any[]>()
for (const r of pool) (byCat.get(r.category ?? 'other') ?? byCat.set(r.category ?? 'other', []).get(r.category ?? 'other')!).push(r)
const perDomain = new Map<string, number>()
const out: any[] = []
const queues = [...byCat.values()]
while (out.length < N && queues.some((q) => q.length)) {
	for (const q of queues) {
		while (q.length) {
			const r = q.shift()
			if ((perDomain.get(r.domain) ?? 0) >= 3) continue
			perDomain.set(r.domain, (perDomain.get(r.domain) ?? 0) + 1)
			out.push(r)
			break
		}
		if (out.length >= N) break
	}
}
writeFileSync(args.out ?? 'data/test/pdf-p5-candidates.jsonl', out.map((r) => jsonLine(r)).join('\n') + '\n')
const cats: Record<string, number> = {}
for (const r of out) cats[r.category] = (cats[r.category] ?? 0) + 1
console.log(JSON.stringify({ pool: pool.length, picked: out.length, domains: perDomain.size, cats }))
