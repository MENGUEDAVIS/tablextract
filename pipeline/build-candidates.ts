import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { lookup, loadLabels } from './show.ts'
import { TEST_QUOTA } from './select.ts'
import { jsonLine } from './lib.ts'

// A10: final test candidates -> data/test/candidates.jsonl (200 tables), with the agreed labels and both LLMs' labels.
// Candidates were pre-picked by pipeline/select.ts (hardest first per bucket, max 3 per website, 30% spare);
// here the first `quota` per bucket that both labellers answered are kept.

const pool = JSON.parse(readFileSync('data/select/test-pool.json', 'utf8')).cands as { id: string; bucket: string; score: number }[]
const A = loadLabels('gptoss'), B = loadLabels('qwen')
const agreed = new Map<string, any>()
for (const l of readFileSync('data/labels.jsonl', 'utf8').split('\n')) if (l) { const x = JSON.parse(l); agreed.set(x.id, x.labels) }
const recs = await lookup(pool.map((c) => c.id))
const out: string[] = []
const counts: Record<string, number> = {}
for (const [bucket, quota] of Object.entries(TEST_QUOTA)) {
	let n = 0
	for (const c of pool.filter((x) => x.bucket === bucket)) {
		if (n >= quota) break
		const a = A.get(c.id), b = B.get(c.id), r = recs.get(c.id)
		if (!a?.ok || !b?.ok || !r) continue
		out.push(jsonLine({ ...r, testBucket: bucket, hardness: Math.round(c.score * 100) / 100, labels: agreed.get(c.id) ?? null, llm: { a: { model: a.model, labels: a.labels }, b: { model: b.model, labels: b.labels } } }))
		n++
	}
	counts[bucket] = n
}
// buckets whose test pool is too small (gov-stats, spec) are topped up from "other", then pricing / sports
const used = new Set(out.map((l) => JSON.parse(l).id))
for (const bucket of ['other', 'pricing', 'sports', 'wikipedia']) {
	for (const c of pool.filter((x) => x.bucket === bucket)) {
		if (out.length >= 200) break
		const a = A.get(c.id), b = B.get(c.id), r = recs.get(c.id)
		if (used.has(c.id) || !a?.ok || !b?.ok || !r) continue
		out.push(jsonLine({ ...r, testBucket: bucket, hardness: Math.round(c.score * 100) / 100, labels: agreed.get(c.id) ?? null, llm: { a: { model: a.model, labels: a.labels }, b: { model: b.model, labels: b.labels } } }))
		used.add(c.id)
		counts[bucket]++
	}
}
mkdirSync('data/test', { recursive: true })
writeFileSync('data/test/candidates.jsonl', out.join('\n') + '\n')
console.log(JSON.stringify({ total: out.length, counts }))
