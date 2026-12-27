import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { appendJsonl, pageTables, bigEnough, pool, hash, record, domainOf, fetchText } from './lib.ts'
import { search, scrapeHtml, spent } from './context.ts'
import { rng } from '../src/augment.ts'

// A4: homepages of small and old sites -> data/raw/layout.jsonl (category "layout-candidate"; the labeller decides).
// Discovery uses Context search; homepages are fetched directly (plain HTTP GET, no Context credits): small sites
// rarely block, and the first 150 pages fetched through Context had almost no tables (9 tables / 100 pages).
// node pipeline/collect-layout.ts [--pages 4000] [--cap 6800]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const TARGET = Number(args.pages ?? 4000)
const CAP = Number(args.cap ?? 6800)
const OUT = 'data/raw/layout.jsonl'
const URLS = 'data/raw/layout-urls.json'
const DONE = 'data/raw/layout-done.txt'
const MAX_PER_PAGE = 6
const EXCLUDE = /(^|\.)(wikipedia\.org|sec\.gov|youtube\.com|facebook\.com|twitter\.com|x\.com|instagram\.com|reddit\.com|linkedin\.com|pinterest\.com|amazon\.[a-z.]+|yelp\.com|tripadvisor\.[a-z.]+|google\.[a-z.]+|apple\.com|microsoft\.com)$/

const QUERIES = [
	'"best viewed with" internet explorer homepage', '"under construction" personal home page', '"last updated" 2002 home page', '"you are visitor number"',
	'"sign my guestbook"', '"this site is best viewed"', '"webmaster" "last modified" club home page', 'frontpage church home page 2004',
	'"welcome to our home page" family', '"web ring" home page', 'angelfire home page', 'tripod home page',
	'"hit counter" homepage', '"newsletter archive" volunteer association', '"site map" "contact us" small town',

	'small church website welcome worship times', 'parish newsletter archive', 'baptist church home page ministries', 'methodist church bulletin',
	'elementary school home page principal message', 'middle school website announcements', 'school PTA homepage', 'high school alumni association home page',
	'rotary club homepage meetings', 'lions club chapter website', 'garden club home page', 'model railroad club website', 'amateur radio club home page',
	'chess club homepage', 'quilting guild website', 'bowling league home page', 'genealogy society homepage', 'historical society museum home page',
	'family owned business since 1985 home', 'plumbing company home page serving', 'local bakery home page', 'auto repair shop website',
	'bed and breakfast inn home page', 'dental office home page', 'law office home page attorneys', 'family restaurant homepage menu hours',
	'hardware store homepage', 'antique shop website', 'farm stand website', 'florist home page',
	'email newsletter archive past issues', 'mailing list archive index', 'forum index board statistics', 'phpBB forum index',
	'guestbook personal home page', 'personal homepage links page 1990s', 'webring member page', 'fan site home page links',
	'town government home page', 'village board of trustees website', 'county clerk office website', 'volunteer fire department home page',
	'public library homepage hours', 'small museum hours admission', 'community center homepage programs', 'senior center newsletter',
	'boy scout troop website', 'youth soccer league home page', 'little league homepage', 'swim team home page',
	'campground home page rates', 'marina home page', 'golf course home page tee times', 'horse stable boarding home page',
	'band homepage tour dates', 'choir website concerts', 'community theater home page', 'dance studio homepage schedule',
	'university department home page faculty', 'research lab homepage members', 'professor homepage publications', 'old web page last updated 2003',
]

type Url = { url: string; domain: string; query: string }
let urls: Url[] = existsSync(URLS) ? JSON.parse(readFileSync(URLS, 'utf8')) : []
const searched = new Set(urls.map((u) => u.query))
if (QUERIES.some((q) => !searched.has(q))) {
	const seen = new Set<string>(urls.map((u) => u.domain))
	await pool(QUERIES.filter((q) => !searched.has(q)), 4, async (query) => {
		let hits
		try { hits = await search(query, 40, CAP) } catch (e) { console.error('search failed', query, String(e).slice(0, 120)); return }
		for (const h of hits) {
			const d = domainOf(h.url)
			if (!d || EXCLUDE.test(d) || seen.has(d)) continue
			seen.add(d)
			let home = h.url
			try { const u = new URL(h.url); home = rng(d)() < 0.7 ? `${u.protocol}//${u.host}/` : h.url } catch {}
			urls.push({ url: home, domain: d, query })
		}
	})
	writeFileSync(URLS, JSON.stringify(urls, null, 1))
	console.log(`search: ${urls.length} homepages (credits ${spent()})`)
}

const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
const todo = urls.filter((u) => !done.has(u.url)).slice(0, Math.max(0, TARGET - done.size))
console.log(`pages: ${todo.length} to fetch, ${done.size} done`)
let n = 0, tables = 0
await pool(todo, 24, async (u) => {
	let html: string
	try {
		const r = await fetchText(u.url, { retries: 1, timeoutMs: 15000, headers: { accept: 'text/html' } })
		if (r.status !== 200 || !/html/i.test(r.type)) throw new Error(`status ${r.status}`)
		html = r.text.slice(0, 3_000_000)
	} catch {
		appendFileSync(DONE, u.url + '\n')
		return
	}
	const all = pageTables(html).filter((t) => bigEnough(t.grid))
	const keep = all.slice(0, MAX_PER_PAGE)
	appendJsonl(OUT, keep.map((t) => record({ id: `lay-${hash(u.url)}-${t.index}`, source: 'layout', url: u.url, domain: u.domain, category: 'layout-candidate', html: t.html })))
	appendFileSync(DONE, u.url + '\n')
	n++
	tables += keep.length
	if (n % 100 === 0) console.log(`${n} pages, ${tables} tables, credits ${spent()}`)
})
console.log(`done: ${n} pages, ${tables} tables, credits ${spent()}`)
