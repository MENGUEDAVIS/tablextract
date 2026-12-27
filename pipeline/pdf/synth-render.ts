import { createReadStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { parseTables } from '../../src/html.ts'
import { rng } from '../../src/augment.ts'
import type { Labels, TableRecord } from '../../src/types.ts'
import { appendJsonl, hash, readJsonl } from '../lib.ts'
import { Chrome } from './chrome.ts'
import { buildNegativePage, buildTablePage, pickExtras, pickStyle, type NegativeKind, type Source, type Style } from './synth-style.ts'

// P4: render labelled HTML tables (train -> synthetic train, val -> synthetic val; never test) and layout negatives to
// PDFs with headless Chrome. Tables are re-rendered from the grid src/html.ts builds, so label row/col indices carry over.
//   node pipeline/pdf/synth-render.ts --batch b1 [--train-per-source 2000] [--val-per-source 200] [--neg-train 800] [--neg-val 100]
//                                      [--sources wikipedia,sec,...] [--reuse] [--workers 4] [--no-render] [--limit N]
// Files: data/pdf/synth/sources.jsonl (source grids + labels), jobs.jsonl (one page each), rendered.jsonl, <job>.pdf, html/<job>.html.
// Resumable: a batch is sampled once (jobs.jsonl); rendering skips jobs already in rendered.jsonl.

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]?.startsWith('--') ? '' : xs[i + 1]]] : acc), []))
const DIR = args.dir ?? 'data/pdf/synth'
const SCRATCH = '/private/var/folders/qc/wbktfnrj4qv4y5fw_5d75qbm0000gn/T/opencode/synth-chrome'
const BATCH = args.batch ?? 'b1'
const SOURCES = (args.sources || 'wikipedia,sec,context,hitab,pubtabnet').split(',')
const WORKERS = Math.min(4, Number(args.workers ?? 4))

export type Job = { job: string; batch: string; split: 'train' | 'val'; layout: Style['layout']; negative?: NegativeKind; srcIds: string[] }
export type Rendered = Job & { file: string; style: Style; furniture: string[]; extra: string[]; ms: number; bytes: number }

type Meta = { id: string; source: string; category: string; split: 'train' | 'val'; kind: string; nRows: number; nCols: number }

// PubTabNet HTML records keep only their <thead> labels in labelled.jsonl (build-labelled --ptn-body pdf puts the agreed
// LLM body labels on the night-1 PDF twins only); synthetic PDFs are PDF twins too, so they get the same merge.
let ptnBody: Map<string, Labels> | null = null
function withPtnBody(r: TableRecord): TableRecord {
	if (r.source !== 'pubtabnet' || !r.labels) return r
	ptnBody ??= new Map(readFileSync('data/labels.jsonl', 'utf8').split('\n').filter((l) => l.startsWith('{"id":"ptn-')).map((l) => { const x = JSON.parse(l); return [x.id, x.labels] }))
	const body = ptnBody.get(r.id)
	const labels = structuredClone(r.labels)
	if (body && body.kind === 'data' && body.rows.length === labels.rows.length) {
		labels.rows = labels.rows.map((x, i) => (x.role === 'header' ? x : body.rows[i]?.role && body.rows[i].role !== 'header' ? body.rows[i] : x))
		// thead-only records carry rule-made column guesses; the labellers saw the whole table
		if (body.cols.length === labels.cols.length) labels.cols = body.cols
		if (body.orientation) labels.orientation = body.orientation
	}
	return { ...r, labels }
}

async function* labelled() {
	for await (const line of createInterface({ input: createReadStream('data/labelled.jsonl') })) {
		if (!line) continue
		const r = JSON.parse(line) as TableRecord
		if (r.split !== 'train' && r.split !== 'val') continue // never test
		if (!r.html || !r.labels) continue
		yield withPtnBody(r)
	}
}

async function sample(): Promise<Job[]> {
	// --reuse: sources of earlier batches may be drawn again (they get a new page style); otherwise only unused tables
	const known = new Set(readJsonl<Source>(`${DIR}/sources.jsonl`).map((s) => s.id))
	const usedIds = 'reuse' in args ? new Set<string>() : known
	const perSource = { train: Number(args['train-per-source'] ?? 2000), val: Number(args['val-per-source'] ?? 200) }
	const metas: Meta[] = []
	for await (const r of labelled()) {
		const L = r.labels!
		const nRows = L.rows.length, nCols = L.cols.length
		if (L.kind === 'layout') {
			if (nRows <= 60 && nCols <= 12 && r.html!.length < 100_000) metas.push({ id: r.id, source: r.source, category: r.category ?? '', split: r.split as Meta['split'], kind: 'layout', nRows, nCols })
			continue
		}
		if (!SOURCES.includes(r.source)) continue
		if (nRows < 2 || nRows > 150 || nCols < 2 || nCols > 16 || r.html!.length > 200_000) continue
		if (L.rows.filter((x) => x.role === null).length > nRows * 0.2) continue
		metas.push({ id: r.id, source: r.source, category: r.category ?? '', split: r.split as Meta['split'], kind: 'data', nRows, nCols })
	}
	const pri = (id: string) => hash(`${BATCH}:${id}`, 8)
	const chosen = new Set<string>()
	for (const split of ['train', 'val'] as const)
		for (const source of SOURCES) {
			const byCat = new Map<string, Meta[]>()
			for (const m of metas) if (m.kind === 'data' && m.split === split && m.source === source && !usedIds.has(m.id)) (byCat.get(m.category) ?? byCat.set(m.category, []).get(m.category)!).push(m)
			const lists = [...byCat.values()].map((xs) => xs.sort((a, b) => pri(a.id).localeCompare(pri(b.id))))
			let k = 0, taken = 0
			while (taken < perSource[split] && lists.some((l) => l.length > k)) {
				for (const l of lists) if (l[k] && taken < perSource[split]) { chosen.add(l[k].id); taken++ }
				k++
			}
			console.error(`${split}/${source}: ${taken} tables from ${lists.length} categories`)
		}
	const negQuota = { train: Number(args['neg-train'] ?? 800), val: Number(args['neg-val'] ?? 100) }
	const layoutPool = { train: [] as Meta[], val: [] as Meta[] }
	for (const m of metas) if (m.kind === 'layout' && !usedIds.has(m.id)) layoutPool[m.split].push(m)
	const layoutChosen = new Set<string>()
	for (const split of ['train', 'val'] as const) {
		const xs = layoutPool[split].sort((a, b) => pri(a.id).localeCompare(pri(b.id))).slice(0, Math.round(negQuota[split] * 0.15))
		for (const m of xs) layoutChosen.add(m.id)
	}
	// Second pass: grids from the shipped HTML parser; labels must line up with them.
	const sources: Source[] = []
	for await (const r of labelled()) {
		if (!chosen.has(r.id) && !layoutChosen.has(r.id)) continue
		let grid
		try { grid = parseTables(r.html!).find((g) => g.depth === 0) } catch { continue }
		if (!grid || (r.labels!.kind === 'data' && (grid.nRows !== r.labels!.rows.length || grid.nCols !== r.labels!.cols.length))) continue
		if (grid.cells.some((c) => c.nested)) continue
		sources.push({ id: r.id, source: r.source, domain: r.domain, category: r.category, split: r.split as Source['split'], grid, labels: r.labels as Labels })
	}
	appendJsonl(`${DIR}/sources.jsonl`, sources.filter((s) => !known.has(s.id)))
	const jobs: Job[] = []
	for (const split of ['val', 'train'] as const) {
		const R = rng(`${BATCH}:${split}`)
		const data = sources.filter((s) => s.split === split && s.labels.kind === 'data').sort((a, b) => pri(a.id).localeCompare(pri(b.id)))
		const small = (s: Source) => s.grid.nCols <= 6 && s.grid.nRows <= 25
		for (let i = 0; i < data.length; i++) {
			const s = data[i]
			const x = R()
			const mk = (layout: Style['layout'], ids: string[]) => jobs.push({ job: `s${hash(`${BATCH}:${layout}:${ids.join('+')}`, 12)}`, batch: BATCH, split, layout, srcIds: ids })
			if (x < 0.1 && small(s) && i + 1 < data.length && small(data[i + 1])) { mk('pair', [s.id, data[i + 1].id]); i++ }
			else if (x < 0.2 && s.grid.nCols <= 5 && s.grid.nRows <= 40) mk('twocol', [s.id])
			else mk('single', [s.id])
		}
		const layouts = sources.filter((s) => s.split === split && s.labels.kind === 'layout')
		const kinds: NegativeKind[] = ['prose-cols', 'prose-cols', 'list', 'form', 'toc', 'chart']
		for (let i = 0; i < negQuota[split]; i++) {
			const neg = i < layouts.length ? 'layout-table' : kinds[Math.floor(R() * kinds.length)]
			const ids = neg === 'layout-table' ? [layouts[i].id] : []
			jobs.push({ job: `n${hash(`${BATCH}:${split}:${neg}:${i}`, 12)}`, batch: BATCH, split, layout: 'negative', negative: neg, srcIds: ids })
		}
	}
	appendJsonl(`${DIR}/jobs.jsonl`, jobs)
	console.error(`batch ${BATCH}: ${sources.length} sources, ${jobs.length} jobs`)
	return jobs
}

function pageFor(job: Job, src: Map<string, Source>) {
	const R = rng(job.job)
	const srcs = job.srcIds.map((id) => src.get(id)!)
	if (job.layout === 'negative') {
		const s = pickStyle(R, 'negative', srcs.map((x) => x.grid))
		s.negative = job.negative
		return { style: s, page: buildNegativePage(R, s, job.negative!, srcs[0]) }
	}
	const s = pickStyle(R, job.layout, srcs.map((x) => x.grid))
	if (!['b1', 'b2', 'b3'].includes(job.batch)) pickExtras(rng(`${job.job}:extras`), s)
	return { style: s, page: buildTablePage(R, s, srcs) }
}

async function render(jobs: Job[]) {
	const src = new Map(readJsonl<Source>(`${DIR}/sources.jsonl`).map((s) => [s.id, s]))
	const done = new Set(readJsonl<Rendered>(`${DIR}/rendered.jsonl`).map((r) => r.job))
	const failed = new Set(readJsonl<{ job: string }>(`${DIR}/render-failures.jsonl`).map((r) => r.job))
	const todo = jobs.filter((j) => !done.has(j.job) && !failed.has(j.job) && j.srcIds.every((id) => src.has(id))).slice(0, Number(args.limit ?? Infinity))
	console.error(`${todo.length} jobs to render with ${WORKERS} chrome workers`)
	mkdirSync(`${DIR}/html`, { recursive: true })
	let next = 0, n = 0
	const t0 = Date.now()
	await Promise.all(Array.from({ length: WORKERS }, async (_, w) => {
		let chrome: Chrome | null = null
		let uses = 0
		while (next < todo.length) {
			const job = todo[next++]
			try {
				if (!chrome || chrome.dead || uses >= 400) {
					await chrome?.close()
					chrome = new Chrome(`${SCRATCH}/w${w}`)
					await chrome.open()
					uses = 0
				}
				uses++
				const { style, page } = pageFor(job, src)
				const htmlPath = resolve(`${DIR}/html/${job.job}.html`)
				writeFileSync(htmlPath, page.html)
				const t = Date.now()
				const pdf = await chrome.print(`file://${htmlPath}`, page.print)
				const file = `${DIR}/${job.job}.pdf`
				writeFileSync(file, pdf)
				appendJsonl(`${DIR}/rendered.jsonl`, [{ ...job, file, style, furniture: page.furniture, extra: page.extra, ms: Date.now() - t, bytes: pdf.length } satisfies Rendered])
				if (++n % 200 === 0) console.error(`${n}/${todo.length} rendered, ${(n / ((Date.now() - t0) / 1000)).toFixed(1)}/s`)
			} catch (e) {
				appendJsonl(`${DIR}/render-failures.jsonl`, [{ job: job.job, error: String(e).slice(0, 300) }])
				await chrome?.close()
				chrome = null
			}
		}
		await chrome?.close()
	}))
	console.error(`rendered ${n} in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
}

if (import.meta.main) {
	mkdirSync(DIR, { recursive: true })
	let jobs = readJsonl<Job>(`${DIR}/jobs.jsonl`).filter((j) => j.batch === BATCH)
	if (!jobs.length) jobs = await sample()
	if (!('no-render' in args)) await render(jobs)
}
