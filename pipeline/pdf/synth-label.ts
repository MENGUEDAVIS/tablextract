import { readFileSync, existsSync, appendFileSync, createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { Worker, isMainThread, parentPort } from 'node:worker_threads'
import { pdfTables, type PdfTable } from '../../src/pdf/index.ts'
import type { Grid, TableRecord } from '../../src/types.ts'
import { appendJsonl, readJsonl } from '../lib.ts'
import { ensurePatchedPdfjs } from './patch-pdfjs.ts'
import { structureScore, aggregate, type SpanCell, type StructureScore } from './structure-score.ts'
import { alignGrid, type AlignResult, type AlignState } from './synth-align.ts'
import type { Rendered } from './synth-render.ts'
import type { Source } from './synth-style.ts'

// P4: run the PDF port on every synthetic PDF and transfer the source labels to its grids (synth-align.ts).
//   node pipeline/pdf/synth-label.ts [--workers 6] [--limit N] [--split val]
// Writes data/raw/synthetic-pdf.jsonl (TableRecords, labelSource "synthetic") and data/pdf/synth/structure.jsonl
// (port structure score per source table, truth = the source grid). Resumable via data/pdf/synth/label-done.txt.
//   node pipeline/pdf/synth-label.ts --report   # summary from the files on disk
//   node pipeline/pdf/synth-label.ts --score-only [--split val]   # port structure F1 on synthetic val, writes nothing (P6)

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]?.startsWith('--') ? '' : xs[i + 1]]] : acc), []))
const DIR = args.dir ?? 'data/pdf/synth'
const OUT = args.out ?? 'data/raw/synthetic-pdf.jsonl'
const DONE = `${DIR}/label-done.txt`
const STRUCT = `${DIR}/structure.jsonl`
const TIMEOUT = 60_000

type SynthRecord = TableRecord & { pdf: { file: string; page: number; bbox: number[]; kind: string; turned: boolean }; synth: { srcId: string | null; job: string; layout: string; style: Rendered['style']; align: AlignResult['stats'] | null } }
type StructRow = { job: string; srcId: string; split: string; source: string; layout: string; pages: number; grids: number; score: StructureScore | null }

if (!isMainThread) {
	parentPort!.on('message', async (file: string) => {
		try {
			const tables = await pdfTables(readFileSync(file), { maxPages: 40 })
			parentPort!.postMessage({ ok: true, tables })
		} catch (e) {
			parentPort!.postMessage({ ok: false, error: String(e).slice(0, 300) })
		}
	})
}

class PortPool {
	private idle: Worker[] = []
	private waiting: ((w: Worker) => void)[] = []
	constructor(n: number) { for (let i = 0; i < n; i++) this.idle.push(this.spawn()) }
	private spawn() { return new Worker(new URL(import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 3072 } }) }
	private release(w: Worker) { const f = this.waiting.shift(); if (f) f(w); else this.idle.push(w) }
	async exec(file: string) {
		const w = this.idle.pop() ?? (await new Promise<Worker>((r) => this.waiting.push(r)))
		return new Promise<{ ok: boolean; tables?: PdfTable[]; error?: string }>((done) => {
			let finished = false
			const timer = setTimeout(() => {
				if (finished) return
				finished = true
				w.removeAllListeners('message')
				void w.terminate()
				this.release(this.spawn())
				done({ ok: false, error: 'timeout' })
			}, TIMEOUT)
			w.once('message', (m) => {
				if (finished) return
				finished = true
				clearTimeout(timer)
				this.release(w)
				done(m)
			})
			w.postMessage(file)
		})
	}
	async close() { await Promise.all(this.idle.map((w) => w.terminate())) }
}

const truthOf = (s: Source, refs: boolean): SpanCell[] => s.grid.cells.map((c) => ({ text: c.text + (refs && c.refs.length ? ' ' + c.refs.join('') : ''), row: c.row, col: c.col, rowSpan: c.rowSpan, colSpan: c.colSpan }))

// Grids of one source table stacked in page order (a table broken across pages is one table in the truth).
function stack(grids: Grid[]): SpanCell[] {
	const out: SpanCell[] = []
	let off = 0
	for (const g of grids) {
		for (const c of g.cells) out.push({ text: c.text, row: c.row + off, col: c.col, rowSpan: c.rowSpan, colSpan: c.colSpan })
		off += g.nRows
	}
	return out
}

export function labelJob(r: Rendered, srcs: Source[], tables: PdfTable[]): { records: SynthRecord[]; structure: StructRow[] } {
	const records: SynthRecord[] = []
	const bySrc = new Map<string, { grids: Grid[]; pages: Set<number> }>()
	const perPage = new Map<number, number>()
	const states = new Map<string, AlignState>()
	for (const t of tables) {
		const k = perPage.get(t.page) ?? 0
		perPage.set(t.page, k + 1)
		const results = srcs.map((s) => ({ s, a: alignGrid(s, t.grid, { refs: r.style.refs, extra: r.extra, furniture: r.furniture, state: states.get(s.id) }) })).sort((a, b) => b.a.stats.srcChars - a.a.stats.srcChars || b.a.stats.bagChars - a.a.stats.bagChars)
		const best = results[0]
		if (best && best.a.stats.srcChars > 0) states.set(best.s.id, best.a.state)
		const negative = r.layout === 'negative'
		if (best && !best.a.layout && best.s.labels.kind === 'data') {
			const e = bySrc.get(best.s.id) ?? { grids: [], pages: new Set() }
			e.grids.push(t.grid)
			e.pages.add(t.page)
			bySrc.set(best.s.id, e)
		}
		if (t.grid.nRows < 2 || t.grid.nCols < 2) continue
		const labels = best ? best.a.labels : { kind: 'layout' as const, orientation: 'columns' as const, rows: [], cols: [] }
		records.push({
			id: `synth-${r.job}-${t.page}-${k}`,
			source: 'pdf',
			url: null,
			domain: best && !negative ? best.s.domain : `synth-${r.job}`,
			category: 'synthetic-pdf',
			split: r.split,
			grid: t.grid,
			labels,
			labelSource: 'synthetic',
			pdf: { file: r.file, page: t.page, bbox: t.bbox, kind: t.kind, turned: t.turned },
			synth: { srcId: best?.s.id ?? null, job: r.job, layout: r.negative ? `negative:${r.negative}` : r.layout, style: r.style, align: best?.a.stats ?? null },
		})
	}
	const structure: StructRow[] = []
	if (r.layout !== 'negative')
		for (const s of srcs) {
			const e = bySrc.get(s.id)
			const score = e ? structureScore(e.grids.length === 1 ? e.grids[0] : stack(e.grids), truthOf(s, r.style.refs)) : null
			structure.push({ job: r.job, srcId: s.id, split: r.split, source: s.source, layout: r.layout, pages: e?.pages.size ?? 0, grids: e?.grids.length ?? 0, score })
		}
	return { records, structure }
}

type Light = Pick<SynthRecord, 'split' | 'labels'> & { synth: Pick<SynthRecord['synth'], 'srcId' | 'layout' | 'align'> }

// Streams the output (it outgrows a single string) keeping only what the summary needs.
async function readLight(): Promise<Light[]> {
	const out: Light[] = []
	if (!existsSync(OUT)) return out
	for await (const line of createInterface({ input: createReadStream(OUT) })) {
		if (!line) continue
		const r = JSON.parse(line) as SynthRecord
		out.push({ split: r.split, labels: r.labels, synth: { srcId: r.synth.srcId, layout: r.synth.layout, align: r.synth.align } })
	}
	return out
}

async function report() {
	const recs = await readLight()
	const struct = readJsonl<StructRow>(STRUCT)
	const out: string[] = []
	const count = (xs: string[]) => { const m: Record<string, number> = {}; for (const x of xs) m[x] = (m[x] ?? 0) + 1; return m }
	out.push(`records: ${recs.length}`, `by split/kind: ${JSON.stringify(count(recs.map((x) => `${x.split}/${x.labels!.kind}`)))}`)
	const src = new Map(readJsonl<Source>(`${DIR}/sources.jsonl`).map((s) => [s.id, s.source]))
	out.push(`by split/source (data): ${JSON.stringify(count(recs.filter((x) => x.labels!.kind === 'data').map((x) => `${x.split}/${src.get(x.synth.srcId!) ?? '?'}`)))}`)
	out.push(`by layout: ${JSON.stringify(count(recs.map((x) => `${x.synth.layout}/${x.labels!.kind}`)))}`)
	const data = recs.filter((x) => x.labels!.kind === 'data')
	const rows = data.flatMap((x) => x.labels!.rows)
	out.push(`data rows: ${rows.length}, labelled ${rows.filter((x) => x.role).length} (${(rows.filter((x) => x.role).length / Math.max(1, rows.length) * 100).toFixed(1)}%)`)
	out.push(`row roles: ${JSON.stringify(count(rows.map((x) => x.role ?? 'null')))}`)
	const cols = data.flatMap((x) => x.labels!.cols)
	out.push(`col roles: ${JSON.stringify(count(cols.map((x) => x.role ?? 'null')))}`)
	const st = data.map((x) => x.synth.align!).filter(Boolean)
	const sum = (k: keyof AlignResult['stats']) => st.reduce((t, x) => t + (x[k] ?? 0), 0)
	out.push(`alignment: grid rows ${sum('rows')}, labelled ${sum('aligned')} (${(sum('aligned') / sum('rows') * 100).toFixed(1)}%), null ${sum('nulls')} of which source label null ${sum('srcNull')}; rate excluding source nulls ${(sum('aligned') / (sum('rows') - sum('srcNull')) * 100).toFixed(1)}%`)
	out.push(`starts ${sum('starts')}, continuation ${sum('continuation')}, header repeats ${sum('repeats')}, merged row pairs ${sum('merged')}, notes ${sum('notes')}; grid chars from the source ${(sum('srcChars') / sum('gridChars') * 100).toFixed(1)}%`)
	const full = data.filter((x) => x.labels!.rows.every((r) => r.role)).length
	out.push(`data tables with every row labelled: ${full}/${data.length}`)
	for (const split of ['val', 'train']) {
		const ss = struct.filter((x) => x.split === split)
		if (!ss.length) continue
		const agg = aggregate(ss.map((x) => x.score))
		const one = aggregate(ss.filter((x) => x.pages <= 1).map((x) => x.score))
		out.push(`structure ${split}: ${JSON.stringify(agg)}`, `  single-page: ${JSON.stringify(one)}`)
		for (const s of ['wikipedia', 'sec', 'context', 'hitab', 'pubtabnet']) out.push(`  ${s}: ${JSON.stringify(aggregate(ss.filter((x) => x.source === s).map((x) => x.score)))}`)
		for (const l of ['single', 'pair', 'twocol']) out.push(`  layout ${l}: ${JSON.stringify(aggregate(ss.filter((x) => x.layout === l).map((x) => x.score)))}`)
		if (split !== 'val') continue
		const styles = new Map(readJsonl<Rendered>(`${DIR}/rendered.jsonl`).map((x) => [x.job, x.style]))
		const short = (a: ReturnType<typeof aggregate>) => `${a.tables} tables mean ${a.meanF1.toFixed(3)} micro ${a.microF1.toFixed(3)}`
		for (const k of ['border', 'valign', 'widths', 'family', 'headerFooter', 'repeatHead', 'refs'] as const) {
			const vals = [...new Set(ss.map((x) => String(styles.get(x.job)?.[k])))].sort()
			out.push(`  by ${k}: ` + vals.map((v) => `${v}: ${short(aggregate(ss.filter((x) => String(styles.get(x.job)?.[k]) === v).map((x) => x.score)))}`).join('; '))
		}
	}
	console.log(out.join('\n'))
}

async function main() {
	ensurePatchedPdfjs()
	const rendered = readJsonl<Rendered>(`${DIR}/rendered.jsonl`)
	const sources = new Map(readJsonl<Source>(`${DIR}/sources.jsonl`).map((s) => [s.id, s]))
	// --score-only: structure F1 of the current port on synthetic val (or --split), nothing written; for parser changes (P6)
	const scoreOnly = 'score-only' in args
	const split = args.split || (scoreOnly ? 'val' : '')
	const done = new Set(!scoreOnly && existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
	const todo = rendered.filter((r) => !done.has(r.job) && (!split || r.split === split)).slice(0, Number(args.limit ?? Infinity))
	const scored: StructRow[] = []
	const pool = new PortPool(Number(args.workers ?? 6))
	console.error(`${todo.length} pdfs to label`)
	let n = 0, recs = 0
	const t0 = Date.now()
	let next = 0
	await Promise.all(Array.from({ length: Number(args.workers ?? 6) }, async () => {
		while (next < todo.length) {
			const r = todo[next++]
			const res = await pool.exec(r.file)
			if (!res.ok) appendJsonl(`${DIR}/label-failures.jsonl`, [{ job: r.job, error: res.error }])
			else {
				const { records, structure } = labelJob(r, r.srcIds.map((id) => sources.get(id)!).filter(Boolean), res.tables!)
				recs += records.length
				if (scoreOnly) scored.push(...structure)
				else {
					appendJsonl(OUT, records)
					appendJsonl(STRUCT, structure)
				}
			}
			if (!scoreOnly) appendFileSync(DONE, r.job + '\n')
			if (++n % 200 === 0) console.error(`${n}/${todo.length} pdfs, ${recs} records, ${(n / ((Date.now() - t0) / 1000)).toFixed(1)} pdf/s`)
		}
	}))
	await pool.close()
	console.error(`labelled ${n} pdfs -> ${recs} records in ${((Date.now() - t0) / 1000).toFixed(0)}s`)
	if (scoreOnly) {
		console.log(`structure ${split}: ${JSON.stringify(aggregate(scored.map((x) => x.score)))}`)
		for (const s of ['wikipedia', 'sec', 'context', 'hitab', 'pubtabnet']) console.log(`  ${s}: ${JSON.stringify(aggregate(scored.filter((x) => x.source === s).map((x) => x.score)))}`)
		for (const l of ['single', 'pair', 'twocol']) console.log(`  layout ${l}: ${JSON.stringify(aggregate(scored.filter((x) => x.layout === l).map((x) => x.score)))}`)
		return
	}
	await report()
}

if (isMainThread && import.meta.main) {
	if ('report' in args) await report()
	else await main()
}
