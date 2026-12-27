import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { appendJsonl, pageTables, bigEnough, numericCells, pool, hash, record, limiter } from './lib.ts'
import { scrapeBytes, scrapeHtml, spent } from './context.ts'
import { rng } from '../src/augment.ts'

// A2: SEC EDGAR 10-K / 10-Q main documents -> data/raw/sec.jsonl
// sec.gov blocks this machine's IP (HTTP 403 on every endpoint, even robots.txt), so both EDGAR full-text
// search and the filing documents are fetched through Context (1 credit per request).
// node pipeline/collect-sec.ts [--filings 800] [--cap 2500]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const TARGET = Number(args.filings ?? 800)
const CAP = Number(args.cap ?? 2500) // total Context credits this script may push the log to
const OUT = 'data/raw/sec.jsonl'
const FILINGS = 'data/raw/sec-filings.json'
const DONE = 'data/raw/sec-done.txt'
const MAX_PER_FILING = 20
const LAYOUT_CAP = 50

const QUERIES = [
	'"total revenues"', '"net interest income"', '"same-store sales"', '"proved reserves"', '"premiums earned"', '"rental revenue"',
	'"research and development"', '"backlog"', '"deferred revenue"', '"segment information"', '"gross margin"', '"cost of goods sold"',
	'"net sales"', '"operating lease"', '"allowance for loan losses"', '"funds from operations"', '"clinical trial"', '"subscription revenue"',
	'"restaurant sales"', '"freight revenue"', '"mining"', '"utility plant"', '"accumulated depreciation"', '"stock-based compensation"',
]
const YEARS = [2009, 2011, 2013, 2015, 2017, 2019, 2021, 2023, 2024, 2025]

type Filing = { cik: string; name: string; adsh: string; file: string; form: string; sic: string | null; date: string; url: string; query: string }

let filings: Filing[] = existsSync(FILINGS) ? JSON.parse(readFileSync(FILINGS, 'utf8')) : []
if (filings.length < TARGET) {
	const byCik = new Map(filings.map((f) => [f.cik, f]))
	const rand = rng('sec-discovery')
	const combos = QUERIES.flatMap((q) => YEARS.map((y) => ({ q, y, form: rand() < 0.7 ? '10-K' : '10-Q' })))
	combos.sort(() => rand() - 0.5)
	for (const { q, y, form } of combos) {
		if (byCik.size >= TARGET * 1.1) break
		const url = `https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(q)}&forms=${form}&dateRange=custom&startdt=${y}-01-01&enddt=${y}-12-31&from=${Math.floor(rand() * 5) * 100}`
		let j: any
		try {
			const b = await scrapeBytes(url, CAP)
			if (!b) continue
			j = JSON.parse(b.data.toString('utf8'))
		} catch (e) { console.error('search failed', q, y, String(e).slice(0, 120)); continue }
		let added = 0
		for (const h of j.hits?.hits ?? []) {
			const s = h._source
			if (s.file_type !== form) continue
			const cik = String(s.ciks?.[0] ?? '').replace(/^0+/, '')
			if (!cik || byCik.has(cik)) continue
			const file = String(h._id).split(':')[1]
			if (!/\.html?$/i.test(file)) continue
			const adsh = s.adsh
			byCik.set(cik, { cik, name: s.display_names?.[0] ?? '', adsh, file, form, sic: s.sics?.[0] ?? null, date: s.file_date, query: q, url: `https://www.sec.gov/Archives/edgar/data/${cik}/${adsh.replace(/-/g, '')}/${file}` })
			added++
		}
		console.log(`search ${q} ${y} ${form}: +${added} -> ${byCik.size} companies (credits ${spent()})`)
		filings = [...byCik.values()]
		writeFileSync(FILINGS, JSON.stringify(filings, null, 1))
	}
}

const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
const todo = filings.filter((f) => !done.has(f.url)).slice(0, Math.max(0, TARGET - done.size))
console.log(`filings: ${filings.length}, done ${done.size}, todo ${todo.length}`)

let layoutKept = existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter((l) => l.includes('"sec-layout"')).length : 0
let n = 0, tables = 0
const rate = limiter(6)

await pool(todo, 6, async (f) => {
	await rate()
	let html: string
	try { html = await scrapeHtml(f.url, { cap: CAP }) } catch (e) { console.error('fetch failed', f.url, String(e).slice(0, 120)); if (String(e).includes('cap')) process.exit(0); return }
	const rand = rng(f.url)
	const all = pageTables(html).filter((t) => t.depth === 0 && bigEnough(t.grid))
	const data = all.filter((t) => numericCells(t.grid) >= 3)
	const layout = all.filter((t) => numericCells(t.grid) < 3)
	const picked = data.length > MAX_PER_FILING ? data.filter(() => rand() < MAX_PER_FILING / data.length) : data
	const category = f.form === '10-Q' ? 'sec-10q' : 'sec-10k'
	const out = picked.map((t) => record({ id: `sec-${f.cik}-${hash(f.adsh, 6)}-${t.index}`, source: 'sec', url: f.url, domain: 'sec.gov', category, html: t.html }))
	if (layoutKept < LAYOUT_CAP && layout.length && rand() < 0.2) {
		const t = layout[Math.floor(rand() * layout.length)]
		layoutKept++
		out.push(record({ id: `sec-${f.cik}-${hash(f.adsh, 6)}-${t.index}`, source: 'sec', url: f.url, domain: 'sec.gov', category: 'sec-layout', html: t.html }))
	}
	appendJsonl(OUT, out)
	appendFileSync(DONE, f.url + '\n')
	n++
	tables += out.length
	if (n % 25 === 0) console.log(`${n} filings, ${tables} tables, credits ${spent()}`)
})
console.log(`done: ${n} filings, ${tables} tables, credits ${spent()}`)
