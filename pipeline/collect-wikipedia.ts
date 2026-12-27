import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { readJsonl, appendJsonl, pageTables, bigEnough, fetchText, limiter, pool, hash, record, sliceTables } from './lib.ts'
import { rng } from '../src/augment.ts'

// A1: Wikipedia pages -> data/raw/wikipedia.jsonl
// node pipeline/collect-wikipedia.ts [--pages 5000]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const TARGET = Number(args.pages ?? 5000)
const OUT = 'data/raw/wikipedia.jsonl'
const TITLES = 'data/raw/wikipedia-titles.json'
const MAX_PER_PAGE = 12
const LAYOUT_CAP = 500

const QUERIES: [string, string][] = [
	['wiki-spans', 'insource:"rowspan" insource:"colspan"'],
	['wiki-list', 'intitle:list insource:"wikitable"'],
	['wiki-election', 'intitle:election insource:"wikitable"'],
	['wiki-season', 'intitle:season insource:"wikitable"'],
	['wiki-discography', 'intitle:discography'],
	['wiki-results', 'intitle:results insource:"wikitable"'],
	['wiki-census', 'intitle:census insource:"wikitable"'],
	['wiki-timeline', 'intitle:timeline insource:"wikitable"'],
	['wiki-awards', 'intitle:awards insource:"wikitable"'],
	['wiki-filmography', 'intitle:filmography'],
	['wiki-by-country', 'intitle:"by country" insource:"wikitable"'],
	['wiki-demographics', 'intitle:demographics insource:"wikitable"'],
	['wiki-economy', 'intitle:economy insource:"wikitable"'],
	['wiki-medal', 'intitle:"medal table"'],
	['wiki-climate', 'insource:"climate chart" OR insource:"Weather box" insource:"rowspan"'],
	['wiki-sports-stats', 'intitle:statistics insource:"wikitable" insource:"colspan"'],
]

const api = limiter(20)
const page = limiter(40)

async function search(q: string, n: number): Promise<string[]> {
	const titles = new Set<string>()
	for (let attempt = 0; attempt < 4 && titles.size < n; attempt++) {
		await api()
		const url = `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srprop=&srnamespace=0&srlimit=500&srsort=random&srsearch=${encodeURIComponent(q)}`
		const res = await fetchText(url)
		const j = JSON.parse(res.text)
		for (const s of j.query?.search ?? []) titles.add(s.title)
	}
	return [...titles]
}

let picked: { title: string; category: string }[]
try {
	picked = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(TITLES, 'utf8')))
} catch {
	const per = Math.ceil((TARGET * 1.1) / QUERIES.length)
	const seen = new Set<string>()
	picked = []
	for (const [category, q] of QUERIES) {
		const ts = await search(q, per)
		let k = 0
		for (const t of ts) if (!seen.has(t) && k < per) { seen.add(t); picked.push({ title: t, category }); k++ }
		console.log(category, ts.length, k)
	}
	await import('node:fs').then((fs) => fs.writeFileSync(TITLES, JSON.stringify(picked)))
}

const DONE = 'data/raw/wikipedia-done.txt'
const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
const layoutSeen = { n: readJsonl(OUT).filter((r) => r.category === 'wiki-infobox' || r.category === 'wiki-navbox').length }
const todo = picked.filter((p) => !done.has(`https://en.wikipedia.org/wiki/${encodeURIComponent(p.title.replace(/ /g, '_'))}`)).slice(0, Math.max(0, TARGET - done.size))
console.log(`pages: ${picked.length} picked, ${done.size} done, ${todo.length} to fetch`)

const LAYOUT_CLASS = /\b(infobox|navbox|vertical-navbox|sidebar|navbox-inner|navbox-subgroup|metadata|ambox|mbox-small|plainlinks|succession-box|toccolours|clade|wikitable-collapsible-nav)\b/
let pages = 0, tables = 0, failed = 0

await pool(todo, 16, async ({ title, category }) => {
	await page()
	const slug = encodeURIComponent(title.replace(/ /g, '_'))
	const url = `https://en.wikipedia.org/wiki/${slug}`
	let res
	try {
		res = await fetchText(`https://en.wikipedia.org/api/rest_v1/page/html/${slug}`)
	} catch { failed++; return }
	if (res.status !== 200) { failed++; return }
	const slices = sliceTables(res.text)
	const ends = slices.map((s) => s.start + s.html.length)
	const all = pageTables(res.text)
	const rand = rng(title)
	const out = []
	let kept = 0
	for (const t of all) {
		if (!bigEnough(t.grid)) continue
		const cls = (t.grid.attrs.class ?? '').toLowerCase()
		const s = slices[t.index]
		// any enclosing table with a layout class?
		const insideLayout = slices.some((o, j) => o.start < s.start && ends[j] >= s.start + s.html.length && LAYOUT_CLASS.test((/class="([^"]*)"/.exec(o.html.slice(0, 400))?.[1] ?? '').toLowerCase()))
		const isInfobox = /\binfobox\b/.test(cls)
		const isNavbox = /\b(navbox|vertical-navbox|sidebar|navbox-inner)\b/.test(cls)
		if (isInfobox || isNavbox) {
			if (t.depth === 0 && layoutSeen.n < LAYOUT_CAP && rand() < 0.15) {
				layoutSeen.n++
				out.push(record({ id: `wiki-${hash(title)}-${t.index}`, source: 'wikipedia', url, domain: 'en.wikipedia.org', category: isInfobox ? 'wiki-infobox' : 'wiki-navbox', html: t.html }))
			}
			continue
		}
		if (insideLayout) continue
		if (LAYOUT_CLASS.test(cls) && rand() > 0.1) continue
		if (kept >= MAX_PER_PAGE) continue
		kept++
		out.push(record({ id: `wiki-${hash(title)}-${t.index}`, source: 'wikipedia', url, domain: 'en.wikipedia.org', category, html: t.html }))
	}
	appendJsonl(OUT, out)
	appendFileSync(DONE, url + '\n')
	pages++
	tables += out.length
	if (pages % 100 === 0) console.log(`${pages} pages, ${tables} tables, ${failed} failed, layout ${layoutSeen.n}`)
})
console.log(`done: ${pages} pages, ${tables} tables, ${failed} failed`)
