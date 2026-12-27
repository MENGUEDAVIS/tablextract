import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { appendJsonl, domainOf, hash, pool, readJsonl, UA } from '../lib.ts'
import { scrapeBytes, search, spent } from '../context.ts'
import { QUERIES_P5 } from './queries-p5.ts'

// B1/P5: table-heavy text-layer PDFs via Context search (filetype:pdf) + direct HTTP download.
//   node pipeline/pdf/collect.ts [--results 40] [--budget 340] [--target 1200]
//   node pipeline/pdf/collect.ts --queries p5 --manifest data/pdf/manifest-p5.jsonl --results 50 --budget 2100 --fallback-budget 850 --target 6000
// Writes data/pdf/files/<hash>.pdf and the manifest ({file, url, domain, category, query, pages, bytes}).
// Search hits are cached in data/pdf/search[-<set>].jsonl, so re-runs never repeat a query. With --manifest other than the
// night-1 one, URLs and per-domain counts of data/pdf/manifest.jsonl (and --prior manifests) count too (<= 10 per domain overall).
// Direct download first; on HTTP 401/403/429/5xx or network failure, Context scrapeBytes (1 credit) while --fallback-budget lasts.

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const RESULTS = Number(args.results ?? 40)
const BUDGET = Number(args.budget ?? 340)
const FALLBACK_BUDGET = Number(args['fallback-budget'] ?? 0)
const TARGET = Number(args.target ?? 1200)
const SET = args.queries ?? 'night1'
const DIR = 'data/pdf'
const FILES = `${DIR}/files`
const MANIFEST = args.manifest ?? `${DIR}/manifest.jsonl`
const PRIOR = (args.prior ?? (MANIFEST === `${DIR}/manifest.jsonl` ? '' : `${DIR}/manifest.jsonl`)).split(',').filter(Boolean)
const SUFFIX = SET === 'night1' ? '' : `-${SET}`
const SEARCHES = `${DIR}/search${SUFFIX}.jsonl`
const REJECTS = `${DIR}/rejects${SUFFIX}.jsonl`
const PER_DOMAIN = 10
// Night 1 looked at page 1 only; P5 uses --text-pages 5 (a designed cover page is not a scan).
const TEXT_PAGES = Number(args['text-pages'] ?? 1)
const DOWNLOAD_MS = Number(args['download-timeout'] ?? 20) * 1000
const MAX_BYTES = 25 * 1024 * 1024
const EXCLUDE = /(^|\.)(wikipedia\.org|wikimedia\.org|sec\.gov|youtube\.com|facebook\.com|reddit\.com|linkedin\.com|scribd\.com|dokumen\.pub|pdfcoffee\.com|studocu\.com|coursehero\.com|yumpu\.com|issuu\.com|docplayer\.[a-z.]+|pdf4pro\.com|readkong\.com|studylib\.[a-z]+|vdocuments\.[a-z]+|fdocuments\.[a-z]+|dokumen\.tips|silo\.tips|idoc\.pub|kupdf\.net|epdf\.pub|pdfslide\.[a-z]+|documents\.pub|academia\.edu|researchgate\.net|ncbi\.nlm\.nih\.gov|europepmc\.org|fliphtml5\.com|manualslib\.com)$/
const PDFJS = existsSync('node_modules/pdfjs-dist/legacy/build/pdf.mjs') ? `${process.cwd()}/node_modules/pdfjs-dist/legacy/build/pdf.mjs` : '/Users/nair/Development/brand-dev-server/gcp/functions/node_modules/pdfjs-dist/legacy/build/pdf.mjs'

export const QUERIES: [string, string][] = [
	['stat-bulletin', 'statistical bulletin tables filetype:pdf'],
	['stat-bulletin', 'quarterly statistical release table population employment filetype:pdf'],
	['stat-bulletin', 'state statistical abstract table filetype:pdf'],
	['stat-bulletin', 'county health statistics annual report tables filetype:pdf'],
	['stat-bulletin', 'crime statistics annual report table offenses filetype:pdf'],
	['stat-bulletin', 'agricultural statistics bulletin crop acreage yield table filetype:pdf'],
	['stat-bulletin', 'vital statistics births deaths table by county filetype:pdf'],
	['stat-bulletin', 'enrollment statistics fall headcount table filetype:pdf'],
	['stat-bulletin', 'labour market statistics monthly bulletin table filetype:pdf'],
	['stat-bulletin', 'tourism statistics arrivals table by country filetype:pdf'],
	['annual-report', 'annual report consolidated statement of financial position filetype:pdf'],
	['annual-report', 'annual report financial highlights table five year summary filetype:pdf'],
	['annual-report', 'nonprofit annual report statement of activities filetype:pdf'],
	['annual-report', 'credit union annual report balance sheet filetype:pdf'],
	['annual-report', 'municipal comprehensive annual financial report statistical section filetype:pdf'],
	['annual-report', 'hospital annual report key statistics table filetype:pdf'],
	['annual-report', 'pension fund annual report investment returns table filetype:pdf'],
	['rate-card', 'rate card advertising rates filetype:pdf'],
	['rate-card', 'fee schedule filetype:pdf'],
	['rate-card', 'bank schedule of fees and charges filetype:pdf'],
	['rate-card', 'physician fee schedule CPT code amount filetype:pdf'],
	['rate-card', 'shipping rates zone chart weight filetype:pdf'],
	['rate-card', 'hotel conference room rates price list filetype:pdf'],
	['rate-card', 'permit fee schedule city building department filetype:pdf'],
	['rate-card', 'tuition and fees schedule academic year filetype:pdf'],
	['datasheet', 'product datasheet electrical characteristics table filetype:pdf'],
	['datasheet', 'MOSFET datasheet absolute maximum ratings filetype:pdf'],
	['datasheet', 'technical data sheet specifications dimensions weight filetype:pdf'],
	['datasheet', 'pump performance data sheet specifications filetype:pdf'],
	['datasheet', 'adhesive technical data sheet typical properties filetype:pdf'],
	['datasheet', 'cable specifications datasheet conductor size filetype:pdf'],
	['datasheet', 'bearing catalogue dimensions load ratings table filetype:pdf'],
	['clinical', 'clinical study report summary table adverse events filetype:pdf'],
	['clinical', 'baseline characteristics table randomized trial filetype:pdf'],
	['clinical', 'clinical trial results summary table efficacy endpoints filetype:pdf'],
	['clinical', 'prescribing information adverse reactions table incidence filetype:pdf'],
	['budget', 'adopted budget expenditures by department table filetype:pdf'],
	['budget', 'school district budget revenue expenditure summary filetype:pdf'],
	['budget', 'state budget appropriations by fund fiscal year filetype:pdf'],
	['budget', 'capital improvement program budget table filetype:pdf'],
	['budget', 'university budget operating revenues table filetype:pdf'],
	['tariff', 'electric utility tariff rate schedule filetype:pdf'],
	['tariff', 'water rates schedule tariff per gallon filetype:pdf'],
	['tariff', 'natural gas tariff rate schedule therms filetype:pdf'],
	['tariff', 'customs tariff schedule duty rates filetype:pdf'],
	['tariff', 'telecom tariff price list filetype:pdf'],
	['timetable', 'school timetable class schedule periods filetype:pdf'],
	['timetable', 'exam timetable schedule filetype:pdf'],
	['timetable', 'bus timetable weekday schedule filetype:pdf'],
	['timetable', 'train timetable departures stations filetype:pdf'],
	['timetable', 'university course schedule section time room instructor filetype:pdf'],
	['insurance', 'schedule of benefits insurance plan filetype:pdf'],
	['insurance', 'summary of benefits and coverage table copay filetype:pdf'],
	['insurance', 'insurance premium rates table age filetype:pdf'],
	['insurance', 'declarations page schedule of coverages limits filetype:pdf'],
	['lab', 'laboratory test results report reference range filetype:pdf'],
	['lab', 'water quality report test results table filetype:pdf'],
	['lab', 'soil test report results table filetype:pdf'],
	['lab', 'certificate of analysis results specification filetype:pdf'],
	['misc', 'nutrition facts table menu nutritional information filetype:pdf'],
	['misc', 'election results official canvass by precinct filetype:pdf'],
	['misc', 'salary schedule step grade table filetype:pdf'],
	['misc', 'price list catalogue item code filetype:pdf'],
	['non-english', 'statistisches jahrbuch tabelle filetype:pdf'],
	['non-english', 'statistique tableau bulletin insee filetype:pdf'],
	['non-english', 'estadísticas cuadro boletín instituto nacional filetype:pdf'],
	['non-english', 'statistiche tavola istat filetype:pdf'],
	['non-english', 'estatísticas tabela boletim ibge filetype:pdf'],
	['non-english', 'statistiek tabel cbs filetype:pdf'],
	['non-english', '統計表 統計局 filetype:pdf'],
]

type Hit = { url: string; category: string; query: string }

async function discover(): Promise<Hit[]> {
	const done = new Set(readJsonl(SEARCHES).map((r: any) => r.query))
	const start = spent()
	const queries = (SET === 'p5' ? QUERIES_P5 : QUERIES).filter(([, q]) => !done.has(q))
	await pool(queries, Number(args['search-concurrency'] ?? 1), async ([category, query]) => {
		if (spent() - start + RESULTS / 10 > BUDGET) return
		try {
			const hits = await search(query, RESULTS, start + BUDGET)
			appendJsonl(SEARCHES, [{ query, category, urls: hits.map((h) => h.url) }])
			console.error(`${category} | ${query} -> ${hits.length}`)
		} catch (e) {
			console.error('search failed', query, String(e).slice(0, 200))
		}
	})
	console.error(`context credits this run (search): ${spent() - start}`)
	const seen = new Set<string>()
	const hits: Hit[] = []
	for (const r of readJsonl(SEARCHES)) for (const url of r.urls) {
		if (seen.has(url)) continue
		seen.add(url)
		hits.push({ url, category: r.category, query: r.query })
	}
	return hits
}

async function download(url: string): Promise<Buffer | string> {
	const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS), headers: { 'user-agent': UA, accept: 'application/pdf,*/*' }, redirect: 'follow' })
	if (res.status !== 200) return `HTTP ${res.status}`
	const len = Number(res.headers.get('content-length') ?? 0)
	if (len > MAX_BYTES) return 'too big'
	const reader = res.body!.getReader()
	const chunks: Uint8Array[] = []
	let n = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		n += value.length
		if (n > MAX_BYTES) { await reader.cancel(); return 'too big' }
		chunks.push(value)
	}
	const buf = Buffer.concat(chunks)
	if (buf.subarray(0, 1024).indexOf('%PDF') < 0) return 'not a pdf'
	return buf
}

let fallbackUsed = 0
const retryable = (why: string) => /^HTTP (401|403|429)|^fetch: TypeError/.test(why)

async function fetchPdf(url: string): Promise<{ buf: Buffer; via: 'direct' | 'context' } | string> {
	const direct = await download(url).catch((e) => `fetch: ${String(e).slice(0, 80)}`)
	if (typeof direct !== 'string') return { buf: direct, via: 'direct' }
	if (!retryable(direct) || fallbackUsed >= FALLBACK_BUDGET) return direct
	fallbackUsed++
	const r = await scrapeBytes(url).catch((e) => `context: ${String(e).slice(0, 80)}`)
	if (typeof r === 'string') return `${direct}; ${r}`
	if (!r) return `${direct}; context: no bytes`
	if (r.data.length > MAX_BYTES) return 'too big'
	if (r.data.subarray(0, 1024).indexOf('%PDF') < 0) return `${direct}; context: not a pdf`
	return { buf: r.data, via: 'context' }
}

let pdfjs: any
async function textCheck(buf: Buffer): Promise<{ pages: number; chars: number }> {
	pdfjs ??= await import(PDFJS)
	const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0, isEvalSupported: false, disableFontFace: true }).promise
	try {
		let chars = 0
		for (let p = 1; p <= Math.min(TEXT_PAGES, doc.numPages) && chars < 40; p++) {
			const tc = await (await doc.getPage(p)).getTextContent()
			chars = Math.max(chars, tc.items.map((i: any) => i.str ?? '').join('').replace(/\s+/g, '').length)
		}
		return { pages: doc.numPages, chars }
	} finally {
		await doc.destroy()
	}
}

const withTimeout = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))])

async function main() {
	mkdirSync(FILES, { recursive: true })
	const hits = await discover()
	const manifest = readJsonl(MANIFEST)
	const prior = PRIOR.flatMap((p) => readJsonl(p))
	const perDomain = new Map<string, number>()
	for (const m of [...prior, ...manifest]) perDomain.set(m.domain, (perDomain.get(m.domain) ?? 0) + 1)
	const tried = new Set([...prior.map((m: any) => m.url), ...manifest.map((m: any) => m.url), ...readJsonl(REJECTS).map((r: any) => r.url)])
	const inFlight = new Map<string, number>()
	let kept = manifest.length
	console.error(`${hits.length} unique urls, ${kept} already kept`)
	// Round-robin over queries so the early categories do not use up the whole target.
	const byQuery = new Map<string, Hit[]>()
	for (const h of hits) if (!tried.has(h.url) && domainOf(h.url) && !EXCLUDE.test(domainOf(h.url)!)) byQuery.set(h.query, [...(byQuery.get(h.query) ?? []), h])
	const todo: Hit[] = []
	for (let k = 0; todo.length < [...byQuery.values()].reduce((s, l) => s + l.length, 0); k++) for (const l of byQuery.values()) if (l[k]) todo.push(l[k])
	let attempts = 0
	const t0 = Date.now()
	await pool(todo, 16, async (h) => {
		if (kept >= TARGET) return
		if (++attempts % 200 === 0) console.error(`${attempts}/${todo.length} tried, kept ${kept}, fallback credits ${fallbackUsed}, ${((Date.now() - t0) / 60000).toFixed(1)} min`)
		const domain = domainOf(h.url)!
		if ((perDomain.get(domain) ?? 0) + (inFlight.get(domain) ?? 0) >= PER_DOMAIN) return
		inFlight.set(domain, (inFlight.get(domain) ?? 0) + 1)
		try {
			const got = await fetchPdf(h.url)
			if (typeof got === 'string') { appendJsonl(REJECTS, [{ url: h.url, why: got }]); return }
			const { buf, via } = got
			const check = await withTimeout(textCheck(buf), 20000).catch((e) => String(e).slice(0, 80))
			if (typeof check === 'string') { appendJsonl(REJECTS, [{ url: h.url, why: `pdfjs: ${check}` }]); return }
			if (check.chars < 40) { appendJsonl(REJECTS, [{ url: h.url, why: `no text (${check.chars})` }]); return }
			const id = hash(h.url)
			const file = `${FILES}/${id}.pdf`
			if (!existsSync(file)) writeFileSync(file, buf)
			if ((perDomain.get(domain) ?? 0) >= PER_DOMAIN) return
			perDomain.set(domain, (perDomain.get(domain) ?? 0) + 1)
			kept++
			appendJsonl(MANIFEST, [{ file, url: h.url, domain, category: h.category, query: h.query, pages: check.pages, bytes: buf.length, ...(via === 'context' ? { via } : {}) }])
		} finally {
			inFlight.set(domain, inFlight.get(domain)! - 1)
		}
	})
	const final = readJsonl(MANIFEST)
	console.log(JSON.stringify({ kept: final.length, domains: new Set(final.map((m: any) => m.domain)).size, fallbackCredits: fallbackUsed }))
}

main()
