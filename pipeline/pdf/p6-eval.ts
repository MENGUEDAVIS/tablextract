import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { loadPdfLayout, type LoadedPdfLayout } from '../../src/pdf/pdfLayout.ts'
import { tablesFromLayoutDoc, type PdfTable } from '../../src/pdf/index.ts'
import { adjacencyRelations, aggregate, structureScore, type StructureScore, type TruthCell } from './structure-score.ts'
import { matchTables, type TruthTable } from './truth-collect.ts'
import { labelJob } from './synth-label.ts'
import { eachJsonl } from './run-port.ts'
import type { Rendered } from './synth-render.ts'
import type { Source } from './synth-style.ts'

// P6 measurement: structure F1 of the parser in this checkout on the val splits (PubTables, SciTSR, FinTabNet, synthetic).
// pdf.js reads (pages, drawings, fonts) are cached per PDF on the first run, so later runs only re-run the parser.
//   node pipeline/pdf/p6-eval.ts build [--add <set>]   # eval sets -> $P6/sets.json
//   node pipeline/pdf/p6-eval.ts run <label> [--workers 6] [--sets pubtables,synth]
//   node pipeline/pdf/p6-eval.ts diff <labelA> <labelB> # per-set summary + most changed tables
// Results: $P6/runs/<label>/<set>.jsonl (one line per truth table) and $P6/runs/<label>/summary.json.

const ROOT = process.env.CT_ROOT ?? '/Users/nair/Development/cursed-tables'
const P6 = process.env.P6_DIR ?? '/private/var/folders/qc/wbktfnrj4qv4y5fw_5d75qbm0000gn/T/opencode/p6-eval'
const CACHE = `${P6}/cache`
const SELF = fileURLToPath(import.meta.url)
const abs = (f: string) => (f.startsWith('/') ? f : `${ROOT}/${f}`)

type DocItem = { set: string; file: string; maxPages: number; truths?: (TruthTable & { recId: string })[]; job?: Rendered }
type Result = { set: string; id: string; score: StructureScore | null; missRel: number; grids?: number; pred?: PdfTable['grid']; hash?: string }

// ---------- cached pdf.js reads ----------
type Rec = { value?: unknown; error?: string }
type Cache = { numPages: number; pages: Record<number, Rec>; graphics: Record<number, Rec>; rules: Record<number, Rec>; fonts: [string, unknown][]; pageSizes: [number, unknown][] }

async function record<T>(store: Record<number, Rec>, n: number, f: () => Promise<T>): Promise<T> {
	try {
		const value = await f()
		store[n] = { value }
		return value
	} catch (e) {
		store[n] = { error: String(e).slice(0, 300) }
		throw e
	}
}
const replay = (store: Record<number, Rec>, n: number, what: string) => {
	const r = store[n]
	if (!r) return Promise.reject(new Error(`cache miss: ${what} ${n}`))
	return r.error !== undefined ? Promise.reject(new Error(r.error)) : Promise.resolve(structuredClone(r.value) as any)
}

async function cachedDoc(file: string): Promise<{ doc: LoadedPdfLayout; save: () => void }> {
	const key = createHash('md5').update(file).digest('hex')
	const path = `${CACHE}/${key.slice(0, 2)}/${key}.json`
	if (existsSync(path)) {
		const c: Cache = JSON.parse(readFileSync(path, 'utf8'))
		const doc: LoadedPdfLayout = {
			numPages: c.numPages,
			fonts: new Map(c.fonts) as LoadedPdfLayout['fonts'],
			pageSizes: new Map(c.pageSizes) as LoadedPdfLayout['pageSizes'],
			getPage: (n) => replay(c.pages, n, 'page'),
			getGraphicsSummary: (n) => replay(c.graphics, n, 'graphics'),
			getHorizontalRules: (n) => replay(c.rules, n, 'rules'),
			destroy: async () => {},
		}
		return { doc, save: () => {} }
	}
	const real = await loadPdfLayout(readFileSync(abs(file)))
	const c: Cache = { numPages: real.numPages, pages: {}, graphics: {}, rules: {}, fonts: [], pageSizes: [] }
	const doc: LoadedPdfLayout = {
		numPages: real.numPages,
		fonts: real.fonts,
		pageSizes: real.pageSizes,
		getPage: (n) => record(c.pages, n, () => real.getPage(n)),
		getGraphicsSummary: (n) => record(c.graphics, n, () => real.getGraphicsSummary(n)),
		getHorizontalRules: (n) => record(c.rules, n, () => real.getHorizontalRules(n)),
		destroy: () => real.destroy(),
	}
	return {
		doc,
		save: () => {
			c.fonts = [...real.fonts]
			c.pageSizes = [...real.pageSizes]
			mkdirSync(`${CACHE}/${key.slice(0, 2)}`, { recursive: true })
			writeFileSync(path, JSON.stringify(c))
		},
	}
}

export async function parseCached(file: string, maxPages: number): Promise<PdfTable[]> {
	const { doc, save } = await cachedDoc(file)
	try {
		const tables = await tablesFromLayoutDoc(doc, { maxPages })
		save()
		return tables
	} finally {
		await doc.destroy().catch(() => undefined)
	}
}

// ---------- eval sets ----------
// --add <set>: append one truth set to an existing sets.json (the other sets stay as they were).
function build(addSet?: string) {
	mkdirSync(P6, { recursive: true })
	const items: DocItem[] = addSet ? JSON.parse(readFileSync(`${P6}/sets.json`, 'utf8')).filter((d: DocItem) => d.set !== addSet) : []
	for (const [set, name] of [['pubtables', 'pubtables'], ['scitsr', 'scitsr'], ['fintabnet', 'fintabnet']] as const) {
		if (addSet && set !== addSet) continue
		const path = `${ROOT}/data/raw/${name}.jsonl`
		if (!existsSync(path)) { console.error(`${set}: no ${path}`); continue }
		const byFile = new Map<string, DocItem>()
		const add = (r: any) => {
			if (r.split !== 'val') return
			const file = r.pdf.file
			const d = byFile.get(file) ?? { set, file, maxPages: 0, truths: [] }
			byFile.set(file, d)
			const cells: TruthCell[] = r.truth.cells
			d.truths!.push({ recId: r.id, id: r.id, page: r.pdf.page, bbox: r.pdf.truthBbox ?? null, pageSize: null, cells, nRows: r.truth.nRows ?? 0, nCols: r.truth.nCols ?? 0 })
			d.maxPages = Math.max(d.maxPages, r.pdf.page)
		}
		eachJsonl(path, add)
		eachJsonl(path.replace(/\.jsonl$/, '-misses.jsonl'), add)
		let docs = [...byFile.values()]
		const cap = Number(process.env[`P6_CAP_${set.toUpperCase()}`] ?? Infinity)
		docs = docs.sort((a, b) => (createHash('md5').update(a.file).digest('hex') < createHash('md5').update(b.file).digest('hex') ? -1 : 1)).slice(0, cap)
		for (const d of docs) d.maxPages = Math.min(set === 'scitsr' ? 1 : 200, d.maxPages)
		items.push(...docs)
		console.error(`${set}: ${docs.length} docs, ${docs.reduce((n, d) => n + d.truths!.length, 0)} truth tables`)
	}
	if (addSet) {
		writeFileSync(`${P6}/sets.json`, JSON.stringify(items))
		return
	}
	const rendered = `${ROOT}/data/pdf/synth/rendered.jsonl`
	const labelled = new Set(readFileSync(`${ROOT}/data/pdf/synth/label-done.txt`, 'utf8').split('\n'))
	const jobs: Rendered[] = []
	eachJsonl<Rendered>(rendered, (r) => { if (r.split === 'val' && labelled.has(r.job)) jobs.push(r) })
	for (const job of jobs) items.push({ set: 'synth', file: job.file, maxPages: 40, job })
	console.error(`synth: ${jobs.length} val jobs`)
	// Real PDFs (night-1 manifest): only whether grids change, since those grids carry LLM labels.
	const manifest = readFileSync(`${ROOT}/data/pdf/manifest.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).file as string)
	const real = manifest.sort((a, b) => (createHash('md5').update('p6' + a).digest('hex') < createHash('md5').update('p6' + b).digest('hex') ? -1 : 1)).slice(0, 200)
	for (const file of real) items.push({ set: 'real', file, maxPages: 40 })
	writeFileSync(`${P6}/sets.json`, JSON.stringify(items))
}

// ---------- worker ----------
async function worker(label: string, shard: number, shards: number, sets: Set<string> | null) {
	const items: DocItem[] = JSON.parse(readFileSync(`${P6}/sets.json`, 'utf8'))
	const mine = items.filter((d, i) => i % shards === shard && (!sets || sets.has(d.set)))
	let sources: Map<string, Source> | null = null
	if (mine.some((d) => d.set === 'synth')) {
		const need = new Set(mine.flatMap((d) => d.job?.srcIds ?? []))
		sources = new Map()
		eachJsonl<Source>(`${ROOT}/data/pdf/synth/sources.jsonl`, (s) => { if (need.has(s.id)) sources!.set(s.id, s) })
	}
	const out = `${P6}/runs/${label}/shard-${shard}.jsonl`
	for (const d of mine) {
		let tables: PdfTable[] = []
		try { tables = await parseCached(d.file, d.maxPages) } catch (e) { process.stderr.write(`${d.file}: ${String(e).slice(0, 200)}\n`) }
		const results: Result[] = []
		if (d.set === 'real') {
			const perPage = new Map<number, number>()
			const hashId = d.file.replace(/^.*\//, '').replace(/\.pdf$/, '')
			for (const t of tables) {
				const k = perPage.get(t.page) ?? 0
				perPage.set(t.page, k + 1)
				if (t.grid.nRows < 2 || t.grid.nCols < 2) continue
				results.push({ set: 'real', id: `pdf-${hashId}-${t.page}-${k}`, score: null, missRel: 0, hash: createHash('md5').update(JSON.stringify(t.grid)).digest('hex') })
			}
		} else if (d.set === 'synth') {
			const job = d.job!
			if (job.layout === 'negative') results.push({ set: 'synthneg', id: job.job, score: null, missRel: 0, grids: tables.filter((t) => t.grid.nRows >= 2 && t.grid.nCols >= 2).length })
			const { structure } = labelJob(job, job.srcIds.map((id) => sources!.get(id)!).filter(Boolean), tables)
			for (const s of structure) if (s.split === 'val') results.push({ set: 'synth', id: `${job.job}:${s.srcId}`, score: s.score, missRel: 0, grids: s.grids })
		} else {
			const truths = d.truths!
			const matches = matchTables(truths, tables)
			truths.forEach((t, i) => {
				const m = matches.find((x) => x.truth === i)
				const pred = m ? tables[m.pred].grid : undefined
				results.push({ set: d.set, id: t.recId, score: pred ? structureScore(pred, t.cells) : null, missRel: pred ? 0 : adjacencyRelations(t.cells).length, pred })
			})
		}
		appendFileSync(out, results.map((r) => JSON.stringify(r)).join('\n') + (results.length ? '\n' : ''))
	}
}

// ---------- driver ----------
function summarize(label: string) {
	const dir = `${P6}/runs/${label}`
	const bySet = new Map<string, Result[]>()
	for (let s = 0; existsSync(`${dir}/shard-${s}.jsonl`); s++)
		eachJsonl<Result>(`${dir}/shard-${s}.jsonl`, (r) => { delete r.pred; bySet.set(r.set, [...(bySet.get(r.set) ?? []), r]) })
	const summary: Record<string, unknown> = {}
	for (const [set, rs] of [...bySet].sort()) {
		if (set === 'real') {
			summary[set] = { tables: rs.length }
			continue
		}
		if (set === 'synthneg') {
			summary[set] = { pages: rs.length, pagesWithTables: rs.filter((r) => (r.grids ?? 0) > 0).length, tables: rs.reduce((n, r) => n + (r.grids ?? 0), 0) }
			continue
		}
		const a = aggregate(rs.map((r) => r.score), rs.map((r) => r.missRel))
		summary[set] = { tables: a.tables, meanF1: +a.meanF1.toFixed(4), microF1: +a.microF1.toFixed(4), exact: +a.exactRate.toFixed(4), found: rs.filter((r) => r.score).length }
	}
	writeFileSync(`${dir}/summary.json`, JSON.stringify(summary, null, 1))
	return summary
}

async function run(label: string, workers: number, sets: string | undefined) {
	const dir = `${P6}/runs/${label}`
	mkdirSync(dir, { recursive: true })
	for (let s = 0; s < workers; s++) writeFileSync(`${dir}/shard-${s}.jsonl`, '')
	const t0 = Date.now()
	await Promise.all(Array.from({ length: workers }, (_, s) => new Promise<void>((done) => {
		const child = spawn(process.execPath, ['--max-old-space-size=4096', SELF, 'worker', label, String(s), String(workers), sets ?? ''], { stdio: ['ignore', 'inherit', 'inherit'] })
		child.on('close', () => done())
	})))
	const summary = summarize(label)
	console.log(JSON.stringify({ label, seconds: Math.round((Date.now() - t0) / 1000), ...summary }))
}

function diff(a: string, b: string, n = 25) {
	const load = (label: string) => {
		const m = new Map<string, Result>()
		for (let s = 0; existsSync(`${P6}/runs/${label}/shard-${s}.jsonl`); s++) eachJsonl<Result>(`${P6}/runs/${label}/shard-${s}.jsonl`, (r) => m.set(`${r.set}|${r.id}`, r))
		return m
	}
	const A = load(a), B = load(b)
	const realA = [...A.values()].filter((r) => r.set === 'real'), realB = [...B.values()].filter((r) => r.set === 'real')
	if (realA.length) {
		const same = realA.filter((r) => B.get(`real|${r.id}`)?.hash === r.hash).length
		console.log(`real: ${realA.length} -> ${realB.length} tables, ${same} unchanged (${((100 * same) / realA.length).toFixed(1)}%), ${realA.length - same} changed or gone, ${realB.filter((r) => !A.has(`real|${r.id}`)).length} new ids`)
	}
	const changes: { key: string; fa: number; fb: number }[] = []
	for (const [k, ra] of A) {
		if (ra.set === 'real' || ra.set === 'synthneg') continue
		const rb = B.get(k)
		const fa = ra.score?.f1 ?? 0, fb = rb?.score?.f1 ?? 0
		if (Math.abs(fa - fb) > 1e-9) changes.push({ key: k, fa, fb })
	}
	const sets = new Set(changes.map((c) => c.key.split('|')[0]))
	for (const s of sets) {
		const cs = changes.filter((c) => c.key.startsWith(s + '|'))
		console.log(`${s}: ${cs.length} tables changed, ${cs.filter((c) => c.fb > c.fa).length} better, ${cs.filter((c) => c.fb < c.fa).length} worse`)
		for (const c of cs.sort((x, y) => x.fb - x.fa - (y.fb - y.fa)).slice(0, n)) console.log(`  ${c.fa.toFixed(3)} -> ${c.fb.toFixed(3)}  ${c.key}`)
	}
}

if (process.argv[1] === SELF) {
	const [cmd, ...rest] = process.argv.slice(2)
	const opt = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined }
	if (cmd === 'build') build(opt('--add'))
	else if (cmd === 'worker') await worker(rest[0], Number(rest[1]), Number(rest[2]), rest[3] ? new Set(rest[3].split(',')) : null)
	else if (cmd === 'run') await run(rest[0], Number(opt('--workers') ?? 6), opt('--sets'))
	else if (cmd === 'summary') console.log(JSON.stringify(summarize(rest[0]), null, 1))
	else if (cmd === 'diff') diff(rest[0], rest[1], Number(rest[2] ?? 25))
	else console.error('usage: p6-eval.ts build | run <label> | summary <label> | diff <a> <b>')
	process.exit(0)
}
