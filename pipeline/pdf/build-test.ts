import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { lookup, loadLabels } from '../show.ts'
import { jsonLine } from '../lib.ts'

// B5: data/test/pdf-candidates.jsonl: 100 PDF tables (pre-picked by select-test.ts) with both LLMs' labels,
// the agreed labels and `pdf.path` / `pdf.page` / `pdf.bbox` so tools/review can crop the page image.

const ids = readFileSync('data/select/pdf-test-ids.txt', 'utf8').split('\n').filter(Boolean)
const A = loadLabels('gptoss'), B = loadLabels('qwen')
const agreed = new Map<string, any>()
for (const l of readFileSync('data/labels.jsonl', 'utf8').split('\n')) if (l) { const x = JSON.parse(l); agreed.set(x.id, x.labels) }
const recs = await lookup(ids)
const perCat: Record<string, number> = {}
const cats = [...new Set(ids.map((id) => recs.get(id)?.category ?? ''))]
const quota = Math.ceil(100 / cats.length)
const out: string[] = []
for (const pass of [quota, Infinity])
	for (const id of ids) {
		if (out.length >= 100) break
		const r = recs.get(id) as any, a = A.get(id), b = B.get(id)
		if (!r || !a?.ok || !b?.ok || out.some((l) => l.includes(`"id":"${id}"`))) continue
		if ((perCat[r.category] ?? 0) >= pass) continue
		perCat[r.category] = (perCat[r.category] ?? 0) + 1
		out.push(jsonLine({ ...r, pdf: { ...r.pdf, path: r.pdf?.file }, labels: agreed.get(id) ?? null, llm: { a: { model: a.model, labels: a.labels }, b: { model: b.model, labels: b.labels } } }))
	}
mkdirSync('data/test', { recursive: true })
writeFileSync('data/test/pdf-candidates.jsonl', out.join('\n') + '\n')
console.log(JSON.stringify({ total: out.length, perCat }))
