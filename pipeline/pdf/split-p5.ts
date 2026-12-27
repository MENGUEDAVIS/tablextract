import { createReadStream, createWriteStream, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { hash, jsonLine, readJsonl } from '../lib.ts'

// P5 splits by domain: port export of data/pdf/manifest-p5.jsonl → data/raw/pdf-p5.jsonl with category from the manifest and
//   test: held-out domains in data/pdf/p5-test-domains.txt (picked once, then frozen: ~40 domains not in night-1's manifest,
//         round-robin over categories in hash order, only domains that already have a table of >= 3 rows x 2 columns);
//   val:  ~10% of the other new domains, hash(domain) % 10 == 0, listed in data/pdf/p5-val-domains.txt;
//   train: the rest (night-1 domains always stay train, like their night-1 records).
//   node pipeline/pdf/split-p5.ts [--in data/pdf/export-p5.jsonl] [--out data/raw/pdf-p5.jsonl] [--test-domains 40]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const IN = args.in ?? 'data/pdf/export-p5.jsonl'
const OUT = args.out ?? 'data/raw/pdf-p5.jsonl'
const TEST = 'data/pdf/p5-test-domains.txt'
const VAL = 'data/pdf/p5-val-domains.txt'
const N_TEST = Number(args['test-domains'] ?? 40)

const manifest = readJsonl('data/pdf/manifest-p5.jsonl')
const night1 = new Set(readJsonl('data/pdf/manifest.jsonl').map((m: any) => m.domain))
const catOf = new Map<string, string>(manifest.map((m: any) => [m.file, m.category]))
const domainCat = new Map<string, string>()
{
	const counts = new Map<string, Map<string, number>>()
	for (const m of manifest) {
		const c = counts.get(m.domain) ?? counts.set(m.domain, new Map()).get(m.domain)!
		c.set(m.category, (c.get(m.category) ?? 0) + 1)
	}
	for (const [d, c] of counts) domainCat.set(d, [...c].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0])
}
// The export is GBs (big grids with styles): stream it.
async function* records(): AsyncGenerator<any> {
	for await (const line of createInterface({ input: createReadStream(IN), crlfDelay: Infinity })) if (line) yield JSON.parse(line)
}

if (!existsSync(TEST)) {
	const withTables = new Set<string>()
	for await (const r of records()) if (r.grid.nRows >= 3 && r.grid.nCols >= 2) withTables.add(r.domain)
	const byCat = new Map<string, string[]>()
	for (const d of [...withTables].filter((d) => !night1.has(d)).sort((a, b) => hash(`p5test|${a}`).localeCompare(hash(`p5test|${b}`)))) {
		const c = domainCat.get(d) ?? 'other'
		;(byCat.get(c) ?? byCat.set(c, []).get(c)!).push(d)
	}
	const picked: string[] = []
	const queues = [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([, q]) => q)
	while (picked.length < N_TEST && queues.some((q) => q.length)) for (const q of queues) if (q.length && picked.length < N_TEST) picked.push(q.shift()!)
	writeFileSync(TEST, picked.join('\n') + '\n')
	console.error(`picked ${picked.length} test domains`)
}
const test = new Set(readFileSync(TEST, 'utf8').split('\n').filter(Boolean))
const isVal = (d: string) => !test.has(d) && !night1.has(d) && parseInt(hash(`p5val|${d}`, 8), 16) % 10 === 0
const val = [...new Set(manifest.map((m: any) => m.domain as string))].filter(isVal).sort()
writeFileSync(VAL, val.join('\n') + '\n')
const valSet = new Set(val)

const splits: Record<string, number> = {}
const cats: Record<string, number> = {}
const tmp = `${OUT}.tmp`
const ws = createWriteStream(tmp)
const pdfs = new Set<string>()
const domains = new Set<string>()
const pdfsByCat: Record<string, Set<string>> = {}
let n = 0
for await (const r of records()) {
	const split = test.has(r.domain) ? 'test' : valSet.has(r.domain) ? 'val' : 'train'
	const category = catOf.get(r.pdf?.file) ?? r.category
	splits[split] = (splits[split] ?? 0) + 1
	cats[category] = (cats[category] ?? 0) + 1
	;(pdfsByCat[category] ??= new Set()).add(r.pdf?.file)
	pdfs.add(r.pdf?.file)
	domains.add(r.domain)
	n++
	if (!ws.write(jsonLine({ ...r, category, split }) + '\n')) await new Promise((ok) => ws.once('drain', ok))
}
await new Promise((ok) => ws.end(ok))
renameSync(tmp, OUT)
console.log(JSON.stringify({ tables: n, pdfs: pdfs.size, domains: domains.size, testDomains: test.size, valDomains: val.length, splits, tablesByCat: cats, pdfsByCat: Object.fromEntries(Object.entries(pdfsByCat).map(([k, v]) => [k, v.size])) }))
