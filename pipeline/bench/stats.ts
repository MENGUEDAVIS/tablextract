import { quantile } from './common.ts'
import type { Row } from './score.ts'

// Aggregates over per-table rows and bootstrap statistics (1,000 resamples over tables, seeded).

export const B = 1000

export function rng(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6d2b79f5) | 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const f1 = (p: number, r: number) => (p + r ? (2 * p * r) / (p + r) : 0)

export function cellF1(rows: Row[]): { p: number; r: number; f1: number } {
	let tpP = 0, tpR = 0, nP = 0, nG = 0
	for (const x of rows) { tpP += x.tpP; tpR += x.tpR; nP += x.nPred; nG += x.nGold }
	const p = nP ? tpP / nP : nG ? 0 : 1
	const r = nG ? tpR / nG : 1
	return { p, r, f1: f1(p, r) }
}

export const meanF1 = (rows: Row[]) => (rows.length ? rows.reduce((s, x) => s + x.f1, 0) / rows.length : 0)

export function macroRoleF1(rows: Row[], which: 'rows' | 'cols'): { macro: number; perClass: Record<string, number> } | null {
	const tot: Record<string, [number, number, number]> = {}
	let any = false
	for (const x of rows) {
		const c = x.roles?.[which]
		if (!c) continue
		any = true
		for (const [k, v] of Object.entries(c)) { const t = (tot[k] ??= [0, 0, 0]); t[0] += v[0]; t[1] += v[1]; t[2] += v[2] }
	}
	if (!any) return null
	const perClass: Record<string, number> = {}
	for (const [k, [tp, fp, fn]] of Object.entries(tot)) if (tp + fn > 0) perClass[k] = tp ? (2 * tp) / (2 * tp + fp + fn) : 0
	const v = Object.values(perClass)
	return { macro: v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0, perClass }
}

export function layoutDetection(rows: Row[]) {
	const xs = rows.filter((x) => x.goldKind)
	let tp = 0, fp = 0, fn = 0, ok = 0
	for (const x of xs) {
		const g = x.goldKind === 'layout', p = x.predKind === 'layout'
		if (g && p) tp++
		else if (p) fp++
		else if (g) fn++
		if (g === p) ok++
	}
	return { n: xs.length, nLayout: xs.filter((x) => x.goldKind === 'layout').length, accuracy: xs.length ? ok / xs.length : null, layoutP: tp + fp ? tp / (tp + fp) : null, layoutR: tp + fn ? tp / (tp + fn) : null, layoutF1: tp ? (2 * tp) / (2 * tp + fp + fn) : tp + fp + fn ? 0 : null }
}

export function bootstrapCI(rows: Row[], stat: (rs: Row[]) => number, seed = 1): [number, number] | null {
	if (rows.length < 2) return null
	const r = rng(seed)
	const vals: number[] = []
	for (let b = 0; b < B; b++) {
		const s: Row[] = new Array(rows.length)
		for (let i = 0; i < rows.length; i++) s[i] = rows[Math.floor(r() * rows.length)]
		vals.push(stat(s))
	}
	return [quantile(vals, 0.025)!, quantile(vals, 0.975)!]
}

// Paired bootstrap over the tables both tools were scored on: difference A - B of the statistic.
export function pairedBootstrap(a: Row[], b: Row[], stat: (rs: Row[]) => number, seed = 7) {
	const bm = new Map(b.map((x) => [x.id, x]))
	const pairs = a.filter((x) => bm.has(x.id)).map((x) => [x, bm.get(x.id)!] as const)
	if (pairs.length < 2) return null
	const A = pairs.map((p) => p[0]), Bs = pairs.map((p) => p[1])
	const diff = stat(A) - stat(Bs)
	const r = rng(seed)
	const ds: number[] = []
	for (let k = 0; k < B; k++) {
		const sa: Row[] = [], sb: Row[] = []
		for (let i = 0; i < pairs.length; i++) { const j = Math.floor(r() * pairs.length); sa.push(A[j]); sb.push(Bs[j]) }
		ds.push(stat(sa) - stat(sb))
	}
	const le = ds.filter((d) => d <= 0).length / B
	const ge = ds.filter((d) => d >= 0).length / B
	return { n: pairs.length, diff, ci: [quantile(ds, 0.025)!, quantile(ds, 0.975)!] as [number, number], p: Math.min(1, 2 * Math.min(le, ge)) }
}

export function summarize(rows: Row[], seed = 1) {
	const n = rows.length
	const c = cellF1(rows)
	const ms = rows.map((x) => x.ms).filter((x): x is number => typeof x === 'number')
	const cost = rows.reduce((s, x) => s + (x.cost ?? 0), 0)
	const hpaN = rows.reduce((s, x) => s + x.hpaN, 0), hpaOk = rows.reduce((s, x) => s + x.hpaOk, 0)
	const st = rows.filter((x) => x.structure)
	return {
		n,
		cellP: c.p,
		cellR: c.r,
		cellF1: c.f1,
		cellF1CI: bootstrapCI(rows, (rs) => cellF1(rs).f1, seed),
		meanTableF1: meanF1(rows),
		meanTableF1CI: bootstrapCI(rows, meanF1, seed + 1),
		exact: n ? rows.filter((x) => x.exact).length / n : null,
		headerPathAcc: hpaN ? hpaOk / hpaN : null,
		crash: n ? rows.filter((x) => x.crash).length / n : null,
		timeout: n ? rows.filter((x) => x.timeout).length / n : null,
		ms: { p50: quantile(ms, 0.5), p95: quantile(ms, 0.95), p99: quantile(ms, 0.99) },
		costPer1k: n ? (cost / n) * 1000 : null,
		cost,
		rowRoleF1: macroRoleF1(rows, 'rows'),
		rolesN: rows.filter((x) => x.roles).length, // tables whose grid lines up with the gold grid (role scores use only these)
		colRoleF1: macroRoleF1(rows, 'cols'),
		kind: layoutDetection(rows),
		structure: st.length ? { n: st.length, f1: st.reduce((s, x) => s + x.structure!.f1, 0) / st.length, f1CI: bootstrapCI(st, (rs) => rs.reduce((s, x) => s + x.structure!.f1, 0) / rs.length, seed + 2), exact: st.filter((x) => x.structure!.exact).length / st.length } : null,
	}
}
export type Summary = ReturnType<typeof summarize>
