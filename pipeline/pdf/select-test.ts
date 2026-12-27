import { createReadStream, writeFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { TableRecord } from '../../src/types.ts'
import { hardness } from '../select.ts'
import { rng } from '../../src/augment.ts'

// B5 pre-selection: PDF tables from held-out (test-split) PDF domains, stratified by document type,
// hardest first, max 3 per domain. Writes data/select/pdf-test-ids.txt (with 30% spare for labelling failures).
// node pipeline/pdf/select-test.ts [--n 100]

const N = process.argv.includes('--n') ? Number(process.argv[process.argv.indexOf('--n') + 1]) : 100
const rand = rng('pdf-test-v1')
const pool: { id: string; cat: string; domain: string; score: number }[] = []
for await (const line of createInterface({ input: createReadStream('data/tables.jsonl') })) {
	if (!line.includes('"source":"pdf"') || !line.startsWith('{"id":"pdf-')) continue
	const r = JSON.parse(line) as TableRecord & { pdf?: unknown }
	if (r.split !== 'test' || !r.grid) continue
	if (r.grid.nRows < 3) continue
	pool.push({ id: r.id, cat: r.category ?? 'other', domain: r.domain ?? '', score: hardness(r.grid) + rand() })
}
const cats = [...new Set(pool.map((p) => p.cat))].sort()
const per = Math.ceil((N * 1.3) / cats.length)
const picked: string[] = []
const perDomain = new Map<string, number>()
const byCat: Record<string, number> = {}
for (const c of cats) {
	for (const p of pool.filter((x) => x.cat === c).sort((a, b) => b.score - a.score)) {
		if ((byCat[c] ?? 0) >= per) break
		if ((perDomain.get(p.domain) ?? 0) >= 3) continue
		perDomain.set(p.domain, (perDomain.get(p.domain) ?? 0) + 1)
		byCat[c] = (byCat[c] ?? 0) + 1
		picked.push(p.id)
	}
}
mkdirSync('data/select', { recursive: true })
writeFileSync('data/select/pdf-test-ids.txt', picked.join('\n') + '\n')
console.log(JSON.stringify({ pool: pool.length, domains: new Set(pool.map((p) => p.domain)).size, picked: picked.length, byCat }))
