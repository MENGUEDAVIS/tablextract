import { createReadStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import type { Grid } from '../../src/types.ts'

// Table structure metrics against ground-truth cells.
//  (a) ICDAR 2013 cell-adjacency F1 (Göbel et al. 2012/2013): every non-empty cell gets one relation to its nearest
//      non-empty neighbour to the right (per row it spans) and one below (per column it spans), blank cells skipped.
//      A relation is (text, neighbour text, direction) with normalized texts; predicted and true relation multisets are
//      compared. Texts are normalized by NFKC + lower case + keeping only letters and digits, so whitespace, dot leaders,
//      currency signs and punctuation do not count ("$" or "—" alone counts as blank).
//  (b) exact table: after dropping rows/columns that no non-empty cell covers, the multisets of non-empty cells
//      (text, row, col, rowSpan, colSpan) are identical.
//   import { structureScore, aggregate } from './structure-score.ts'
//   const s = structureScore(grid, truth.cells) // { tp, nPred, nTruth, precision, recall, f1, exact }
//   aggregate(scores) // { tables, meanF1, microF1, precision, recall, exactRate }
// CLI (records with `grid` and `truth.cells`, e.g. data/raw/fintabnet.jsonl; misses = truth tables the parser did not find, scored 0):
//   node pipeline/pdf/structure-score.ts data/raw/fintabnet.jsonl [--split val] [--misses data/raw/fintabnet-misses.jsonl] [--by category]

export type SpanCell = { text: string; row: number; col: number; rowSpan: number; colSpan: number }
export type TruthCell = SpanCell & { header?: true; projectedRowHeader?: true }
export type StructureScore = { tp: number; nPred: number; nTruth: number; precision: number; recall: number; f1: number; exact: boolean }
export type StructureSummary = { tables: number; meanF1: number; microF1: number; precision: number; recall: number; exactRate: number }

export const normText = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

const cellsOf = (x: Grid | SpanCell[]): SpanCell[] => (Array.isArray(x) ? x : x.cells)

// Occupancy matrix of cell indices (-1 = no cell); overlapping truth cells keep the first.
function occupancy(cells: SpanCell[]) {
	let nRows = 0, nCols = 0
	for (const c of cells) { nRows = Math.max(nRows, c.row + Math.max(1, c.rowSpan)); nCols = Math.max(nCols, c.col + Math.max(1, c.colSpan)) }
	const occ = Array.from({ length: nRows }, () => new Int32Array(nCols).fill(-1))
	cells.forEach((c, i) => {
		for (let r = c.row; r < c.row + Math.max(1, c.rowSpan); r++) for (let k = c.col; k < c.col + Math.max(1, c.colSpan); k++) if (occ[r][k] < 0) occ[r][k] = i
	})
	return { occ, nRows, nCols }
}

export function adjacencyRelations(input: Grid | SpanCell[]): string[] {
	const cells = cellsOf(input)
	const texts = cells.map((c) => normText(c.text))
	const { occ, nRows, nCols } = occupancy(cells)
	const out: string[] = []
	cells.forEach((c, i) => {
		if (!texts[i]) return
		const seen = new Set<number>()
		const rs = Math.max(1, c.rowSpan), cs = Math.max(1, c.colSpan)
		for (let r = c.row; r < c.row + rs && r < nRows; r++) {
			for (let k = c.col + cs; k < nCols; k++) {
				const j = occ[r][k]
				if (j < 0 || j === i || !texts[j]) continue
				if (!seen.has(j)) { seen.add(j); out.push(`${texts[i]}\u0001${texts[j]}\u0001h`) }
				break
			}
		}
		seen.clear()
		for (let k = c.col; k < c.col + cs && k < nCols; k++) {
			for (let r = c.row + rs; r < nRows; r++) {
				const j = occ[r][k]
				if (j < 0 || j === i || !texts[j]) continue
				if (!seen.has(j)) { seen.add(j); out.push(`${texts[i]}\u0001${texts[j]}\u0001v`) }
				break
			}
		}
	})
	return out
}

function multisetOverlap(a: string[], b: string[]): number {
	const count = new Map<string, number>()
	for (const x of a) count.set(x, (count.get(x) ?? 0) + 1)
	let tp = 0
	for (const x of b) {
		const n = count.get(x) ?? 0
		if (n > 0) { tp++; count.set(x, n - 1) }
	}
	return tp
}

export function adjacencyScore(pred: Grid | SpanCell[], truth: SpanCell[]): Omit<StructureScore, 'exact'> {
	const p = adjacencyRelations(pred), t = adjacencyRelations(truth)
	const tp = multisetOverlap(p, t)
	const precision = p.length ? tp / p.length : t.length ? 0 : 1
	const recall = t.length ? tp / t.length : p.length ? 0 : 1
	const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
	return { tp, nPred: p.length, nTruth: t.length, precision, recall, f1 }
}

// Canonical non-empty cells: rows/columns not covered by any non-empty cell are dropped and spans shrink accordingly.
function canonical(input: Grid | SpanCell[]): string[] {
	const cells = cellsOf(input).filter((c) => normText(c.text))
	const rows = new Set<number>(), cols = new Set<number>()
	for (const c of cells) {
		for (let r = c.row; r < c.row + Math.max(1, c.rowSpan); r++) rows.add(r)
		for (let k = c.col; k < c.col + Math.max(1, c.colSpan); k++) cols.add(k)
	}
	const rIdx = new Map([...rows].sort((a, b) => a - b).map((r, i) => [r, i]))
	const cIdx = new Map([...cols].sort((a, b) => a - b).map((k, i) => [k, i]))
	return cells
		.map((c) => {
			const r0 = rIdx.get(c.row)!, r1 = rIdx.get(c.row + Math.max(1, c.rowSpan) - 1)!
			const c0 = cIdx.get(c.col)!, c1 = cIdx.get(c.col + Math.max(1, c.colSpan) - 1)!
			return `${normText(c.text)}\u0001${r0}\u0001${c0}\u0001${r1 - r0 + 1}\u0001${c1 - c0 + 1}`
		})
		.sort()
}

export function exactTable(pred: Grid | SpanCell[], truth: SpanCell[]): boolean {
	const a = canonical(pred), b = canonical(truth)
	return a.length === b.length && a.every((x, i) => x === b[i])
}

export function structureScore(pred: Grid | SpanCell[], truth: SpanCell[]): StructureScore {
	return { ...adjacencyScore(pred, truth), exact: exactTable(pred, truth) }
}

// Misses (null) count as F1 0, not exact, with all true relations unmatched.
export function aggregate(scores: (StructureScore | null)[], missTruth: number[] = []): StructureSummary {
	let tp = 0, nPred = 0, nTruth = 0, f1 = 0, exact = 0
	for (const s of scores) {
		if (!s) continue
		tp += s.tp; nPred += s.nPred; nTruth += s.nTruth; f1 += s.f1; exact += s.exact ? 1 : 0
	}
	for (const n of missTruth) nTruth += n
	const tables = scores.length
	const precision = nPred ? tp / nPred : 0, recall = nTruth ? tp / nTruth : 0
	return {
		tables,
		meanF1: tables ? f1 / tables : 0,
		microF1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0,
		precision,
		recall,
		exactRate: tables ? exact / tables : 0,
	}
}

async function main() {
	const args = process.argv.slice(2)
	const opt = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
	const files = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')))
	const split = opt('--split'), misses = opt('--misses'), by = opt('--by') ?? 'split'
	const groups = new Map<string, { scores: (StructureScore | null)[]; miss: number[] }>()
	const add = (key: string, s: StructureScore | null, missTruth?: number) => {
		const g = groups.get(key) ?? groups.set(key, { scores: [], miss: [] }).get(key)!
		g.scores.push(s)
		if (missTruth !== undefined) g.miss.push(missTruth)
	}
	const read = async (file: string, miss: boolean) => {
		for await (const line of createInterface({ input: createReadStream(file) })) {
			if (!line.trim()) continue
			const rec = JSON.parse(line)
			if (split && rec.split !== split) continue
			const cells: TruthCell[] | undefined = rec.truth?.cells
			if (!cells) continue
			const key = String(rec[by] ?? 'all')
			if (miss || !rec.grid) add(key, null, adjacencyRelations(cells).length)
			else add(key, structureScore(rec.grid, cells))
		}
	}
	for (const f of files) await read(f, false)
	if (misses && existsSync(misses)) await read(misses, true)
	const out: Record<string, StructureSummary & { misses: number }> = {}
	for (const [k, g] of [...groups].sort()) out[k] = { ...aggregate(g.scores, g.miss), misses: g.scores.filter((s) => !s).length }
	console.log(JSON.stringify(out, (_, v) => (typeof v === 'number' && !Number.isInteger(v) ? Math.round(v * 10000) / 10000 : v), 1))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
