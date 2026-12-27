import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { appendJsonl, pageTables, bigEnough, pool, hash, record, domainOf } from './lib.ts'
import { search, scrapeHtml, spent } from './context.ts'

// A3: long-tail pages via Context search + scrape (tables only) -> data/raw/context.jsonl
// node pipeline/collect-context.ts [--pages 3000] [--results 40] [--cap 6000]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const TARGET = Number(args.pages ?? 3000)
const RESULTS = Number(args.results ?? 40)
const CAP = Number(args.cap ?? 6000)
const OUT = 'data/raw/context.jsonl'
const ROUND = args.round ?? ''
const URLS = `data/raw/context-urls${ROUND ? '-' + ROUND : ''}.json`
const DONE = 'data/raw/context-done.txt'
const PER_DOMAIN = 20
const MAX_PER_PAGE = 15
const EXCLUDE = /(^|\.)(wikipedia\.org|wikimedia\.org|sec\.gov|youtube\.com|facebook\.com|twitter\.com|x\.com|instagram\.com|reddit\.com|linkedin\.com|pinterest\.com|amazon\.[a-z.]+|tiktok\.com)$/

export const QUERIES: [string, string][] = [
	['gov-stats', 'Bureau of Labor Statistics table employment by industry'],
	['gov-stats', 'census bureau table population by age and sex state'],
	['gov-stats', 'ONS statistical bulletin table regional GDP'],
	['gov-stats', 'Statistics Canada table labour force characteristics'],
	['gov-stats', 'Eurostat table unemployment rate by country'],
	['gov-stats', 'state department of health annual statistics table'],
	['gov-stats', 'county crime statistics table by offense'],
	['gov-stats', 'state agency budget appropriations table fiscal year'],
	['gov-stats', 'housing starts statistics table monthly'],
	['gov-stats', 'agricultural statistics crop production table by state'],
	['gov-stats', 'Australian Bureau of Statistics table'],
	['gov-stats', 'energy information administration table electricity generation by source'],
	['election', 'election results by county table votes percent'],
	['election', 'precinct results official canvass table'],
	['election', 'district election results candidates votes table'],
	['election', 'municipal election results ward table'],
	['election', 'primary election results by county 2024'],
	['sports', 'box score basketball game stats table'],
	['sports', 'league standings table wins losses points'],
	['sports', 'baseball box score batting pitching'],
	['sports', 'football league table goal difference'],
	['sports', 'cricket scorecard batting bowling'],
	['sports', 'track and field meet results table times'],
	['sports', 'hockey standings conference division'],
	['spec', 'product specifications table dimensions weight'],
	['spec', 'laptop comparison specs table'],
	['spec', 'camera specifications sensor resolution table'],
	['spec', 'technical data sheet electric motor specifications'],
	['spec', 'tire size chart specifications load index'],
	['spec', 'smartphone comparison chart specs'],
	['pricing', 'SaaS pricing compare plans features table'],
	['pricing', 'compare plans starter pro enterprise features'],
	['pricing', 'hosting plans comparison price storage bandwidth'],
	['pricing', 'mobile phone plans price comparison table'],
	['pricing', 'membership fees price list table'],
	['schedule', 'university course timetable class schedule'],
	['schedule', 'tuition and fees schedule per credit hour'],
	['schedule', 'bus timetable route weekday departures'],
	['schedule', 'train timetable stations departures arrival'],
	['schedule', 'ferry schedule departure times'],
	['schedule', 'academic calendar dates table semester'],
	['nutrition', 'nutrition facts table calories protein fat per serving'],
	['nutrition', 'menu nutrition information table restaurant'],
	['clinical', 'clinical trial results table adverse events'],
	['clinical', 'baseline characteristics table patients'],
	['clinical', 'study results primary outcome measure table clinicaltrials'],
	['weather', 'climate normals monthly temperature precipitation table'],
	['weather', 'monthly weather averages table city'],
	['weather', 'rainfall statistics table by month station'],
	['finance', 'fund holdings top 10 holdings table weight'],
	['finance', 'ETF portfolio holdings table'],
	['finance', 'annual report financial highlights table revenue net income'],
	['finance', 'quarterly earnings results table'],
	['finance', 'exchange rates table currency'],
	['rankings', 'school rankings table state'],
	['rankings', 'university rankings table score'],
	['rankings', 'hospital rankings table'],
	['shipping', 'shipping rates table weight zone'],
	['shipping', 'postage rates table letters parcels'],
	['tax', 'income tax brackets table rates'],
	['tax', 'sales tax rates by county table'],
	['tax', 'property tax rates table municipality'],
	['salary', 'salary bands pay scale table grade step'],
	['salary', 'teacher salary schedule table'],
	['salary', 'military pay chart table'],
	['leaderboard', 'leaderboard table rank score model'],
	['leaderboard', 'golf tournament leaderboard scores'],
	['leaderboard', 'esports tournament standings table'],
	['changelog', 'release notes version table changes'],
	['changelog', 'compatibility matrix versions supported table'],
	['changelog', 'browser compatibility table'],
	['other', 'periodic table element properties table'],
	['other', 'conversion chart table units'],
	['other', 'size chart clothing measurements table'],
	['other', 'drug dosage table pediatric'],
	['other', 'bond yields table maturity'],
	['other', 'insurance premium rates table age'],
	['other', 'interest rates table loan term'],
	['other', 'fuel prices table by state'],
	['other', 'medal table olympics results country'],
	['non-en', 'Statistisches Bundesamt Tabelle Bevölkerung Bundesländer'],
	['non-en', 'Statistik Tabelle Arbeitslosenquote Landkreis'],
	['non-en', 'INSEE tableau population par région'],
	['non-en', 'tableau résultats élections par commune'],
	['non-en', 'INE tabla población por provincia'],
	['non-en', 'tabla resultados elecciones municipio votos'],
	['non-en', '統計表 人口 都道府県 総務省'],
	['non-en', '統計 表 年度別 推移 厚生労働省'],
	['non-en', 'tabela dados IBGE população municípios'],
	['non-en', 'tabella dati ISTAT popolazione regioni'],
	['non-en', 'CBS tabel bevolking gemeenten'],
	['non-en', 'tabela GUS ludność województwa'],
]

type Url = { url: string; domain: string; category: string; query: string }

let urls: Url[] = existsSync(URLS) ? JSON.parse(readFileSync(URLS, 'utf8')) : []
const queries: [string, string][] = args.queries ? JSON.parse(readFileSync(args.queries, 'utf8')) : QUERIES
if (!urls.length) {
	const seen = new Set<string>(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
	await pool(queries, 4, async ([category, query]) => {
		let hits
		try { hits = await search(query, RESULTS, CAP) } catch (e) { console.error('search failed', query, String(e).slice(0, 120)); return }
		for (const h of hits) {
			const d = domainOf(h.url)
			if (!d || EXCLUDE.test(d) || seen.has(h.url) || /\.(pdf|xlsx?|docx?|csv|zip)(\?|$)/i.test(h.url)) continue
			seen.add(h.url)
			urls.push({ url: h.url, domain: d, category, query })
		}
	})
	writeFileSync(URLS, JSON.stringify(urls, null, 1))
	console.log(`search: ${urls.length} urls from ${new Set(urls.map((u) => u.domain)).size} domains (credits ${spent()})`)
}

// round-robin across categories, at most PER_DOMAIN pages per domain
const byDomain = new Map<string, number>()
const buckets = new Map<string, Url[]>()
for (const u of urls) (buckets.get(u.category) ?? buckets.set(u.category, []).get(u.category)!).push(u)
const ordered: Url[] = []
for (let i = 0; ordered.length < urls.length && i < 1000; i++) for (const b of buckets.values()) if (b[i]) ordered.push(b[i])
const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
const todo = ordered.filter((u) => {
	const n = byDomain.get(u.domain) ?? 0
	if (n >= PER_DOMAIN) return false
	byDomain.set(u.domain, n + 1)
	return !done.has(u.url)
}).slice(0, Math.max(0, TARGET - urls.filter((u) => done.has(u.url)).length))
console.log(`pages: ${todo.length} to fetch, ${done.size} done`)

let n = 0, withTables = 0, tables = 0
await pool(todo, 8, async (u) => {
	let html: string
	try { html = await scrapeHtml(u.url, { cap: CAP }) } catch (e) {
		if (String(e).includes('cap')) { console.error('credit cap reached'); process.exit(0) }
		appendFileSync(DONE, u.url + '\n')
		return
	}
	const all = pageTables(html).filter((t) => bigEnough(t.grid))
	const keep = all.slice(0, MAX_PER_PAGE)
	appendJsonl(OUT, keep.map((t) => record({ id: `ctx-${hash(u.url)}-${t.index}`, source: 'context', url: u.url, domain: u.domain, category: u.category, html: t.html })))
	appendFileSync(DONE, u.url + '\n')
	n++
	if (keep.length) withTables++
	tables += keep.length
	if (n % 100 === 0) console.log(`${n} pages, ${withTables} with tables, ${tables} tables, credits ${spent()}`)
})
console.log(`done: ${n} pages, ${withTables} with tables, ${tables} tables, credits ${spent()}`)
