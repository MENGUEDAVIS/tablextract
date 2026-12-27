import { createReadStream, existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { appendJsonl, readJsonl, pool } from '../lib.ts'
import { portPool } from './port-pool.ts'
import type { PdfTable } from '../../src/pdf/index.ts'
import type { Grid, TableRecord } from '../../src/types.ts'
import { structureScore, type TruthCell } from './structure-score.ts'
import { alignTruth } from './align-truth.ts'

// Shared driver for the PDF ground-truth collectors (collect-pubtables.ts, collect-scitsr.ts): run the port on each
// document (port-pool.ts: long-lived child processes, timeout), match every truth table to one port table on its page
// (bbox overlap when the dataset gives a bbox, word overlap otherwise), and write TableRecords with the port's grid, the truth cells, the
// structure score and (when the dataset annotates headers) labels from the alignment.

export type { TruthCell }
export type TruthTable = { id: string; page: number; bbox: number[] | null; pageSize: number[] | null; cells: TruthCell[]; nRows: number; nCols: number }
export type TruthDoc = { key: string; file: string; domain: string; url: string | null; load: () => { split: TableRecord['split']; truth: TruthTable }[] }

export const tokens = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\u2010-\u2015\u2212]/g, '-').split(/[^\p{L}\p{N}.%+\-]+/u).map((t) => t.replace(/^[.\-+]+|[.]+$/g, '')).filter(Boolean)

// share of truth tokens (multiset) found in the grid, and share of grid tokens found in the truth
export function wordOverlap(grid: Grid, truth: TruthCell[]): { recall: number; precision: number } {
	const want = new Map<string, number>()
	let nt = 0
	for (const c of truth) for (const t of tokens(c.text)) { want.set(t, (want.get(t) ?? 0) + 1); nt++ }
	let ng = 0, hit = 0
	for (const c of grid.cells) for (const t of tokens(c.text)) {
		ng++
		const k = want.get(t) ?? 0
		if (k > 0) { hit++; want.set(t, k - 1) }
	}
	return { recall: nt ? hit / nt : 0, precision: ng ? hit / ng : 0 }
}

const area = (b: number[]) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
export function boxOverlap(a: number[], b: number[]): { iou: number; ofTruth: number; ofPred: number } {
	const i = area([Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])])
	const u = area(a) + area(b) - i
	return { iou: u > 0 ? i / u : 0, ofTruth: area(a) > 0 ? i / area(a) : 0, ofPred: area(b) > 0 ? i / area(b) : 0 }
}

export type Match = { truth: number; pred: number; by: 'bbox' | 'text'; iou: number; ofTruth: number; ofPred: number; textRecall: number; textPrecision: number }

// One-to-one greedy matching. bbox: IoU, accepted when the port table covers >= 30% of the truth box (or IoU >= 0.3)
// and shares >= 30% of the words; text (no bbox, or bbox matching failed): word F1 >= 0.5.
export function matchTables(truths: TruthTable[], preds: PdfTable[]): Match[] {
	const cand: Match[] = []
	truths.forEach((t, ti) => preds.forEach((p, pi) => {
		if (p.page !== t.page) return
		const o = t.bbox ? boxOverlap(t.bbox, p.bbox) : { iou: 0, ofTruth: 0, ofPred: 0 }
		const w = wordOverlap(p.grid, t.cells)
		const byBox = !!t.bbox && (o.ofTruth >= 0.3 || o.iou >= 0.3) && w.recall >= 0.3
		const f = w.recall + w.precision > 0 ? (2 * w.recall * w.precision) / (w.recall + w.precision) : 0
		if (byBox || f >= 0.5) cand.push({ truth: ti, pred: pi, by: byBox ? 'bbox' : 'text', iou: o.iou, ofTruth: o.ofTruth, ofPred: o.ofPred, textRecall: w.recall, textPrecision: w.precision })
	}))
	const score = (m: Match) => (m.by === 'bbox' ? 1 + m.iou : 0) + (m.textRecall + m.textPrecision) / 2
	cand.sort((a, b) => score(b) - score(a))
	const usedT = new Set<number>(), usedP = new Set<number>(), out: Match[] = []
	for (const m of cand) {
		if (usedT.has(m.truth) || usedP.has(m.pred)) continue
		usedT.add(m.truth); usedP.add(m.pred); out.push(m)
	}
	return out
}

// truth tables the port did not find, for `structure-score.ts --misses` (scored F1 0)
const missRecord = (o: { category: string; idPrefix?: string }, d: TruthDoc, t: { split: TableRecord['split']; truth: TruthTable }) =>
	({ id: `${o.idPrefix ?? o.category}-${t.truth.id}`, source: 'pdf', url: d.url, domain: d.domain, category: o.category, split: t.split, truth: { cells: t.truth.cells, nRows: t.truth.nRows, nCols: t.truth.nCols }, pdf: { file: d.file, page: t.truth.page, truthBbox: t.truth.bbox } })

// Rebuild the misses file from the done file (documents parsed before misses were written).
export function rebuildMisses(o: { done: string; misses: string; category: string; idPrefix?: string; docs: TruthDoc[] }) {
	const byKey = new Map(o.docs.map((d) => [d.key, d]))
	const out: unknown[] = []
	for (const x of readJsonl(o.done) as { key: string; missed?: { id: string }[] }[]) {
		const d = byKey.get(x.key)
		if (!d || !x.missed?.length) continue
		const ids = new Set(x.missed.map((m) => m.id))
		for (const t of d.load()) if (ids.has(t.truth.id)) out.push(missRecord(o, d, t))
	}
	writeFileSync(o.misses, out.map((x) => JSON.stringify(x)).join('\n') + (out.length ? '\n' : ''))
	console.error(`${o.category}: ${out.length} misses → ${o.misses}`)
}

const r3 = (x: number) => Math.round(x * 1000) / 1000

export async function collectTruthRecords(o: { out: string; done: string; misses: string; category: string; idPrefix?: string; concurrency: number; limit: number; docs: TruthDoc[]; maxPagesCap?: number }) {
	const done = new Set(readJsonl(o.done).map((x: any) => x.key))
	// records of a document interrupted after its records were written but before it was marked done
	const written = new Set<string>()
	if (existsSync(o.out)) for await (const line of createInterface({ input: createReadStream(o.out) })) { const m = /^\{"id":"([^"]+)"/.exec(line); if (m) written.add(m[1]) }
	const todo = o.docs.filter((d) => !done.has(d.key) && existsSync(d.file)).slice(0, o.limit)
	console.error(`${o.category}: ${todo.length} documents to parse`)
	const port = portPool({ workers: o.concurrency, timeoutMs: 120_000 })
	let n = 0, tables = 0, matched = 0
	await pool(todo, o.concurrency, async (d) => {
		let truths: { split: TableRecord['split']; truth: TruthTable }[] = []
		try { truths = d.load() } catch (e) { appendJsonl(o.done, [{ key: d.key, ok: false, error: `load: ${String(e).slice(0, 200)}` }]); return }
		if (!truths.length) { appendJsonl(o.done, [{ key: d.key, ok: true, truth: 0, matched: 0 }]); return }
		const maxPages = Math.min(o.maxPagesCap ?? 200, Math.max(...truths.map((t) => t.truth.page)))
		const res = await port.run(d.file, { maxPages })
		const matches = matchTables(truths.map((t) => t.truth), res.tables)
		const records: unknown[] = []
		for (const m of matches) {
			const { split, truth } = truths[m.truth]
			const p = res.tables[m.pred]
			const s = structureScore(p.grid, truth.cells)
			const rec: Record<string, unknown> = {
				id: `${o.idPrefix ?? o.category}-${truth.id}`,
				source: 'pdf',
				url: d.url,
				domain: d.domain,
				category: o.category,
				split,
				grid: p.grid,
				truth: { cells: truth.cells, nRows: truth.nRows, nCols: truth.nCols },
				pdf: { file: d.file, page: p.page, bbox: p.bbox, kind: p.kind, turned: p.turned, truthBbox: truth.bbox, match: { by: m.by, iou: r3(m.iou), ofTruth: r3(m.ofTruth), ofPred: r3(m.ofPred), textRecall: r3(m.textRecall), textPrecision: r3(m.textPrecision) } },
				structureF1: r3(s.f1),
				structureExact: s.exact,
			}
			try {
				const a = alignTruth(p.grid, truth.cells, { f1: s.f1 })
				rec.labels = a.labels
				rec.labelSource = 'markup'
				rec.align = { ok: a.stats.ok, gridCoverage: r3(a.stats.gridCoverage), truthCoverage: r3(a.stats.truthCoverage), strict: a.stats.strict, rowsNull: a.stats.rowsNull }
			} catch (e) {
				rec.align = { ok: false, error: String(e).slice(0, 200) }
			}
			records.push(rec)
		}
		appendJsonl(o.out, records.filter((r: any) => !written.has(r.id)))
		const missed = truths.filter((_, i) => !matches.some((m) => m.truth === i))
		appendJsonl(o.misses, missed.map((t) => missRecord(o, d, t)))
		appendJsonl(o.done, [{ key: d.key, ok: res.ok, ms: res.ms, error: res.error?.slice(0, 200), portTables: res.tables.length, truth: truths.length, matched: matches.length, missed: missed.map((t) => ({ id: t.truth.id, split: t.split })) }])
		n++; tables += truths.length; matched += matches.length
		if (n % 100 === 0) console.error(`${n}/${todo.length} docs, ${matched}/${tables} truth tables matched`)
	})
	await port.close()
	console.error(`${o.category}: done ${n} docs, ${matched}/${tables} truth tables matched`)
}
