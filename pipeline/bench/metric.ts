import type { Entry } from './common.ts'

// Fallback implementation of the docs/output-spec.md metric, used only while src/eval/score.ts (R6) is missing.
// The benchmark records which implementation scored each run (`scorer` in benchmark.json).
// - Strings: NFKC, lowercase, whitespace collapsed, unicode minus / dashes / hyphens treated as the same.
// - A gold value is found when some predicted record contains it under a matching column path and that record also
//   contains the gold record's row labels (stub values and section names) anywhere among its values.
// - Column paths match on token overlap (token-set F1 >= 0.5); an empty gold path (unlabelled row-label column) matches any path.
// - Predicted records that match a gold `ignore` record (rows the jury disagreed on) better than any scored record are dropped.

export type GoldLike = { records: Entry[][]; ignore?: Entry[][] }
export type TableScore = { tp: number; tpP: number; nGold: number; nPred: number; p: number; r: number; f1: number; exact: boolean; hpaN: number; hpaOk: number }

export const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[\u2212\u2010-\u2015\ufe63\uff0d]/g, '-').replace(/\s+/g, ' ').trim()
const tokens = (p: string[]) => new Set(p.map(norm).join(' ').split(/[^\p{L}\p{N}%$€£¥]+/u).filter(Boolean))

function pathMatch(gold: string[], pred: string[]): boolean {
	const g = gold.filter((x) => x.trim())
	if (!g.length) return true
	if (g.length === 1 && g[0] === '_section') return pred.length === 1 && pred[0] === '_section'
	if (pred[0] === '_section') return false
	const a = tokens(g), b = tokens(pred)
	if (!a.size) return true
	let inter = 0
	for (const t of a) if (b.has(t)) inter++
	return b.size > 0 && (2 * inter) / (a.size + b.size) >= 0.5
}

const exactPath = (gold: string[], pred: string[]) => {
	const g = gold.map(norm).filter(Boolean), p = pred.map(norm).filter(Boolean)
	return g.length === p.length && g.every((x, i) => x === p[i])
}

type NRec = { entries: { path: string[]; v: string }[]; values: Set<string>; labels: string[] }
const prep = (rec: Entry[]): NRec => {
	const entries = rec.map((e) => ({ path: e.path, v: norm(e.value) })).filter((e) => e.v)
	return { entries, values: new Set(entries.map((e) => e.v)), labels: rec.filter((e) => (e as any).stub || e.path[0] === '_section').map((e) => norm(e.value)).filter(Boolean) }
}

// one-to-one matches between a gold and a predicted record
function matches(g: NRec, p: NRec): number {
	const used = new Array<boolean>(p.entries.length).fill(false)
	let n = 0
	for (const ge of g.entries) {
		const j = p.entries.findIndex((pe, k) => !used[k] && pe.v === ge.v && pathMatch(ge.path, pe.path))
		if (j >= 0) { used[j] = true; n++ }
	}
	return n
}
const hasLabels = (g: NRec, p: NRec) => g.labels.every((l) => p.values.has(l))

export function scoreTable(gold: GoldLike, pred: Entry[][]): TableScore {
	const G = gold.records.map(prep).filter((g) => g.entries.length)
	const I = (gold.ignore ?? []).map(prep).filter((g) => g.entries.length)
	let P = pred.map(prep).filter((p) => p.entries.length)
	// drop predicted records that belong to unscored (jury-disagreed) rows
	if (I.length)
		P = P.filter((p) => {
			const bestI = Math.max(0, ...I.filter((g) => g.labels.length && hasLabels(g, p)).map((g) => matches(g, p)))
			const bestG = Math.max(0, ...G.filter((g) => hasLabels(g, p)).map((g) => matches(g, p)))
			return !(bestI > 0 && bestI >= bestG)
		})
	const nGold = G.reduce((s, g) => s + g.entries.length, 0)
	const nPred = P.reduce((s, p) => s + p.entries.length, 0)
	let tpR = 0
	let hpaN = 0, hpaOk = 0
	for (const g of G) {
		let best = 0
		let bestP: NRec | null = null
		for (const p of P) {
			if (!hasLabels(g, p)) continue
			const m = matches(g, p)
			if (m > best) { best = m; bestP = p }
		}
		tpR += best
		// header-path accuracy: gold column values found (same value, row labels present) whose full path is exactly right
		if (bestP)
			for (const ge of g.entries) {
				if (ge.path[0] === '_section' || !ge.path.length) continue
				const cands = bestP.entries.filter((pe) => pe.v === ge.v && pe.path[0] !== '_section')
				if (!cands.length) continue
				hpaN++
				if (cands.some((pe) => exactPath(ge.path, pe.path))) hpaOk++
			}
	}
	let tpP = 0
	for (const p of P) {
		let best = 0
		for (const g of G) if (hasLabels(g, p)) best = Math.max(best, matches(g, p))
		tpP += best
	}
	const p = nPred ? tpP / nPred : nGold ? 0 : 1
	const r = nGold ? tpR / nGold : 1
	const f1 = p + r ? (2 * p * r) / (p + r) : 0
	return { tp: tpR, tpP, nGold, nPred, p, r, f1, exact: f1 >= 1 - 1e-9, hpaN, hpaOk }
}

// Header-path accuracy (not part of R6): for each gold record, the predicted record that holds its row labels and most
// of its values; among the gold column values found there (same value, any path), the share whose predicted column path
// equals the gold path exactly (normalized levels). Indexed by value, so it stays linear-ish on big tables.
export function headerPathAccuracy(gold: Entry[][], pred: Entry[][]): { hpaN: number; hpaOk: number } {
	const recs = pred.map((r) => r.map((e) => ({ v: norm(e.value), path: e.path ?? [] })).filter((e) => e.v))
	const sets = recs.map((r) => new Set(r.map((e) => e.v)))
	const byValue = new Map<string, number[]>()
	recs.forEach((r, i) => { for (const e of r) { const l = byValue.get(e.v); if (!l) byValue.set(e.v, [i]); else if (l[l.length - 1] !== i) l.push(i) } })
	let hpaN = 0, hpaOk = 0
	for (const g of gold) {
		const ge = g.map((e) => ({ v: norm(e.value), path: e.path ?? [], label: (e as any).stub || e.path?.[0] === '_section' })).filter((e) => e.v)
		const labels = ge.filter((e) => e.label).map((e) => e.v)
		const count = new Map<number, number>()
		for (const e of ge) for (const i of byValue.get(e.v) ?? []) count.set(i, (count.get(i) ?? 0) + 1)
		let best = -1, bestN = 0
		for (const [i, n] of count) if (n > bestN && labels.every((l) => sets[i].has(l))) { best = i; bestN = n }
		if (best < 0) continue
		for (const e of ge) {
			if (e.path[0] === '_section' || !e.path.length) continue
			const cands = recs[best].filter((pe) => pe.v === e.v && pe.path[0] !== '_section')
			if (!cands.length) continue
			hpaN++
			if (cands.some((pe) => exactPath(e.path, pe.path))) hpaOk++
		}
	}
	return { hpaN, hpaOk }
}
