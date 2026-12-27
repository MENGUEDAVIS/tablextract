import { existsSync } from 'node:fs'
import type { Entry, ToolOutput } from './common.ts'
import { scoreTable as fallbackScore, headerPathAccuracy, type GoldLike } from './metric.ts'
import type { Gold } from './gold.ts'

// Per-table scores of one tool output against gold. Uses R6's src/eval/score.ts when present (the shipped metric),
// else the fallback in metric.ts; `scorerName` says which one ran.

export type Row = {
	id: string
	category: string
	tool: string
	p: number
	r: number
	f1: number
	exact: boolean
	tpP: number
	tpR: number
	nGold: number
	nPred: number
	hpaN: number
	hpaOk: number
	crash: boolean
	miss?: boolean // ours on PDFs: no table of the shipped parser overlaps the input region (counted in crash, scored 0)
	timeout: boolean
	ms: number | null
	cost: number
	goldKind: string | null
	predKind: string | null
	roles?: { rows: Record<string, [number, number, number]>; cols: Record<string, [number, number, number]> } // per class [tp, fp, fn]
	structure?: { f1: number; p: number; r: number; exact: boolean } | null
}

type Scorer = (gold: GoldLike & { orientation?: 'rows' }, pred: Entry[][], predOrientation?: 'rows') => { tp?: number; tpP?: number; nGold: number; nPred: number; p: number; r: number; f1: number; exact?: boolean; hpaN?: number; hpaOk?: number }

let scorer: Scorer = fallbackScore
export let scorerName = 'pipeline/bench/metric.ts (fallback)'
if (existsSync('src/eval/score.ts')) {
	const m = (await import('../../src/eval/score.ts')) as any
	const fn = m.scoreTable ?? m.score ?? m.scoreRecords
	if (typeof fn === 'function') {
		scorer = (gold, pred, predOrientation) => {
			const s = fn({ id: '', tool: 'gold', records: gold.records, ignore: gold.ignore, error: null, ...(gold.orientation ? { orientation: gold.orientation } : {}) }, { id: '', tool: 'pred', records: pred, error: null, ...(predOrientation ? { orientation: predOrientation } : {}) })
			// header-path accuracy is not part of R6: take it from the fallback
			const h = headerPathAccuracy(gold.records, pred)
			const tpR = s.tp ?? s.tpR ?? s.found ?? Math.round((s.recall ?? s.r) * (s.nGold ?? s.gold ?? 0))
			const tpP = s.tpP ?? s.correct ?? Math.round((s.precision ?? s.p) * (s.nPred ?? s.pred ?? 0))
			const p = s.precision ?? s.p, r = s.recall ?? s.r
			const f1 = s.f1 ?? (p + r ? (2 * p * r) / (p + r) : 0)
			return { tp: tpR, tpP, nGold: s.nGold ?? s.gold, nPred: s.nPred ?? s.pred, p, r, f1, exact: s.exact ?? f1 >= 1 - 1e-9, hpaN: h.hpaN, hpaOk: h.hpaOk }
		}
		scorerName = `src/eval/score.ts (${m.scoreTable ? 'scoreTable' : m.score ? 'score' : 'scoreRecords'}) + header-path accuracy from pipeline/bench/metric.ts`
	}
}

let structureFn: ((grid: any, cells: any[]) => any) | null = null
if (existsSync('pipeline/pdf/structure-score.ts')) {
	const m = (await import('../pdf/structure-score.ts')) as any
	structureFn = m.structureScore ?? m.scoreStructure ?? m.adjacencyF1 ?? null
}
export const structureName = structureFn ? 'pipeline/pdf/structure-score.ts' : null

function confusion(gold: (string | null)[], pred: (string | null)[] | undefined): Record<string, [number, number, number]> | undefined {
	if (!pred) return undefined
	const c: Record<string, [number, number, number]> = {}
	const at = (k: string) => (c[k] ??= [0, 0, 0])
	for (let i = 0; i < gold.length; i++) {
		const g = gold[i]
		if (g === null || g === undefined) continue
		const p = pred[i] ?? 'none'
		if (p === g) at(g)[0]++
		else { at(p)[1]++; at(g)[2]++ }
	}
	return c
}

export function scoreOne(gold: Gold, out: ToolOutput | undefined, truth?: { cells: any[] } | null): Row {
	const base = { id: gold.id, category: gold.category, tool: out?.tool ?? '?', goldKind: gold.kind, cost: out?.cost ?? 0, ms: out?.ms ?? null }
	const failed = !out || !!out.error
	const records = failed ? [] : out!.records
	const s = scorer({ records: gold.records, ignore: gold.ignore, orientation: gold.canonOrientation }, records, failed ? undefined : out!.canonOrientation)
	const predKind = failed ? null : out!.kind ?? (records.length ? 'data' : 'layout')
	const row: Row = {
		...base,
		p: s.p, r: s.r, f1: s.f1, exact: !!s.exact, tpP: s.tpP ?? 0, tpR: s.tp ?? 0, nGold: s.nGold, nPred: s.nPred, hpaN: s.hpaN ?? 0, hpaOk: s.hpaOk ?? 0,
		crash: !!out?.error && !out?.timedOut, timeout: !!out?.timedOut, predKind,
		...(out?.error?.startsWith('miss') ? { miss: true } : {}),
	}
	if (failed) { row.p = 0; row.r = gold.records.length ? 0 : 0; row.f1 = 0; row.exact = false }
	// roles only when the tool's grid is the gold grid (same row/column count); otherwise rows would not line up
	if (out?.roles && out.roles.rows.length === gold.rows.length && out.roles.cols.length === gold.cols.length) row.roles = { rows: confusion(gold.rows, out.roles.rows)!, cols: confusion(gold.cols, out.roles.cols)! }
	if (truth && structureFn) {
		const grid = (out as any)?.grid
		if (grid && !out?.error) {
			try {
				const st = structureFn(grid, truth.cells)
				row.structure = { f1: st.f1 ?? st.adjacencyF1 ?? 0, p: st.p ?? st.precision ?? 0, r: st.r ?? st.recall ?? 0, exact: !!(st.exact ?? st.exactTable) }
			} catch { row.structure = { f1: 0, p: 0, r: 0, exact: false } }
		} else row.structure = { f1: 0, p: 0, r: 0, exact: false }
	}
	return row
}
