import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import type { Canonical, Entry } from '../assemble.ts'
import type { ColRole, RowRole } from '../types.ts'

// The metric of docs/output-spec.md.
// A gold value counts as found when some predicted record contains that value under a matching column path and that
// same record contains the gold record's row labels (stub values and section names) anywhere among its values.
// Matching is one-to-one (each predicted value is used for at most one gold value), so precision cannot be inflated by
// repeating values. Strings: NFKC, lowercase, whitespace collapsed, every dash/minus variant = "-".
// Column paths match on token overlap: Dice(gold tokens, predicted tokens) >= 0.5; a gold `_section` entry or a gold
// value without a header path matches any predicted path. Among candidates the best-matching path wins.
//
//   node src/eval/score.ts --gold <gold.jsonl> --pred <pred.jsonl | dir of <id>.json> [--by category] [--tables out.jsonl] [--ids file]
//                          [--gold-labels <records.jsonl> --pred-labels <labels.jsonl>]

const DASHES = /[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g
export const normText = (s: string): string =>
	String(s ?? '').normalize('NFKC').toLowerCase().replace(DASHES, '-').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\s+/g, ' ').trim()

const tokens = (path: string[]): Set<string> => new Set(normText(path.join(' ')).split(/[^\p{L}\p{N}%$€£¥#]+/u).filter(Boolean))

export function pathSimilarity(gold: string[], pred: string[]): number {
	if (gold[0] === '_section' || !gold.length) return 1
	const g = tokens(gold), p = tokens(pred)
	if (!g.size) return pred.length ? 0.5 : 1 // header made of punctuation only ("—"): anything but a missing path
	if (!p.size) return 0
	let both = 0
	for (const t of g) if (p.has(t)) both++
	return (2 * both) / (g.size + p.size)
}

export const PATH_THRESHOLD = 0.5

export type TableScore = {
	id: string
	category: string | null
	tp: number
	nGold: number
	nPred: number
	precision: number
	recall: number
	f1: number
	exact: boolean
	crash: boolean
	ms: number | null
}

const isLabel = (e: Entry) => e.path[0] === '_section' || e.stub === true

type PredIndex = { byValue: Map<string, { rec: number; path: string[] }[]>; values: Set<string>[]; used: Set<string> }

function indexPred(records: Entry[][]): PredIndex {
	const byValue = new Map<string, { rec: number; path: string[] }[]>()
	const values: Set<string>[] = []
	records.forEach((rec, i) => {
		const vs = new Set<string>()
		for (const e of rec) {
			const v = normText(e.value)
			if (!v) continue
			vs.add(v)
			let list = byValue.get(v)
			if (!list) byValue.set(v, (list = []))
			list.push({ rec: i, path: e.path ?? [] })
		}
		values.push(vs)
	})
	return { byValue, values, used: new Set() }
}

// Greedy one-to-one matching of gold entries to predicted entries; returns the number of gold entries found.
function match(gold: Entry[][], idx: PredIndex): number {
	let tp = 0
	for (const rec of gold) {
		const labels = [...new Set(rec.filter(isLabel).map((e) => normText(e.value)).filter(Boolean))]
		for (const e of rec) {
			const v = normText(e.value)
			const cands = idx.byValue.get(v)
			if (!v || !cands) continue
			let best = -1, bestSim = 0
			for (let i = 0; i < cands.length; i++) {
				const c = cands[i]
				const key = `${c.rec}:${i}:${v}`
				if (idx.used.has(key)) continue
				const sim = pathSimilarity(e.path, c.path)
				if (sim < PATH_THRESHOLD || sim <= bestSim) continue
				const vs = idx.values[c.rec]
				if (!labels.every((l) => vs.has(l))) continue
				best = i
				bestSim = sim
				if (sim === 1) break
			}
			if (best >= 0) {
				idx.used.add(`${cands[best].rec}:${best}:${v}`)
				tp++
			}
		}
	}
	return tp
}

const countEntries = (records: Entry[][]) => records.reduce((s, r) => s + r.filter((e) => normText(e.value)).length, 0)

// Rows-orientation tables (one record per column: `_section` entries = the column's header path, other entries =
// attribute -> value) transposed into one record per attribute: the attribute name as a stub value (outer attribute
// levels as sections) plus one value per column under that column's header path.
export function transpose(records: Entry[][]): Entry[][] {
	const byAttr = new Map<string, Entry[]>()
	for (const rec of records) {
		const header = rec.filter((e) => e.path[0] === '_section').map((e) => e.value)
		for (const e of rec) {
			if (e.path[0] === '_section') continue
			const key = JSON.stringify(e.path)
			let out = byAttr.get(key)
			if (!out) {
				out = e.path.slice(0, -1).map((s) => ({ path: ['_section'], value: s }))
				if (e.path.length) out.push({ path: [], value: e.path[e.path.length - 1], stub: true })
				byAttr.set(key, out)
			}
			out.push({ path: header, value: e.value })
		}
	}
	return [...byAttr.values()]
}

// Orientation-invariant: a rows-orientation table (gold or prediction) is also scored transposed; the better reading counts.
export function scoreTable(gold: Canonical, pred: Canonical | null | undefined): TableScore {
	const s = scoreOnce(gold, pred)
	if (!pred || pred.error || s.exact) return s
	let best = s
	const tries: [Canonical, Canonical][] = []
	if (gold.orientation === 'rows') tries.push([{ ...gold, records: transpose(gold.records), ignore: gold.ignore && transpose(gold.ignore) }, pred])
	if (pred.orientation === 'rows' && gold.orientation !== 'rows') tries.push([gold, { ...pred, records: transpose(pred.records) }])
	for (const [g, p] of tries) {
		const t = scoreOnce(g, p)
		if (t.f1 > best.f1) best = t
	}
	return best
}

function scoreOnce(gold: Canonical, pred: Canonical | null | undefined): TableScore {
	const nGold = countEntries(gold.records)
	const base = { id: gold.id, category: gold.category ?? null, nGold, ms: typeof pred?.ms === 'number' ? pred.ms : null }
	if (!pred || pred.error) return { ...base, tp: 0, nPred: 0, precision: 0, recall: 0, f1: 0, exact: false, crash: true }
	const records = Array.isArray(pred.records) ? pred.records : []
	const idx = indexPred(records)
	const tp = match(gold.records, idx)
	let nPred = countEntries(records)
	if (gold.ignore?.length) {
		// predicted values that match a row the gold labellers disagreed on are neither right nor wrong
		const before = idx.used.size
		match(gold.ignore, idx)
		nPred -= idx.used.size - before
	}
	let precision: number, recall: number, f1: number
	if (!nGold && !nPred) precision = recall = f1 = 1
	else {
		precision = nPred ? tp / nPred : 0
		recall = nGold ? tp / nGold : 1
		f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
		if (!nGold) f1 = 0
	}
	return { ...base, tp, nPred, precision, recall, f1, exact: tp === nGold && tp === nPred, crash: false }
}

const quantile = (xs: number[], q: number): number | null => {
	if (!xs.length) return null
	const s = [...xs].sort((a, b) => a - b)
	const pos = (s.length - 1) * q
	const lo = Math.floor(pos), hi = Math.ceil(pos)
	return s[lo] + (s[hi] - s[lo]) * (pos - lo)
}

export type SuiteScore = {
	n: number
	micro: { precision: number; recall: number; f1: number }
	macro: { precision: number; recall: number; f1: number }
	exact: number
	crash: number
	latencyMs: { median: number | null; p95: number | null; p99: number | null }
}

export function aggregate(scores: TableScore[]): SuiteScore {
	const n = scores.length
	const sum = (f: (s: TableScore) => number) => scores.reduce((a, s) => a + f(s), 0)
	const tp = sum((s) => s.tp), ng = sum((s) => s.nGold), np = sum((s) => s.nPred)
	const p = np ? tp / np : 0, r = ng ? tp / ng : 0
	const ms = scores.map((s) => s.ms).filter((x): x is number => typeof x === 'number')
	return {
		n,
		micro: { precision: p, recall: r, f1: p + r ? (2 * p * r) / (p + r) : 0 },
		macro: { precision: n ? sum((s) => s.precision) / n : 0, recall: n ? sum((s) => s.recall) / n : 0, f1: n ? sum((s) => s.f1) / n : 0 },
		exact: n ? sum((s) => (s.exact ? 1 : 0)) / n : 0,
		crash: n ? sum((s) => (s.crash ? 1 : 0)) / n : 0,
		latencyMs: { median: quantile(ms, 0.5), p95: quantile(ms, 0.95), p99: quantile(ms, 0.99) },
	}
}

export function scoreSuite(gold: Canonical[], pred: Map<string, Canonical>, by?: string): { all: SuiteScore; by?: Record<string, SuiteScore>; tables: TableScore[] } {
	const tables = gold.map((g) => scoreTable(g, pred.get(g.id)))
	const out: { all: SuiteScore; by?: Record<string, SuiteScore>; tables: TableScore[] } = { all: aggregate(tables), tables }
	if (by) {
		const groups = new Map<string, TableScore[]>()
		gold.forEach((g, i) => {
			const k = String((g as Record<string, unknown>)[by] ?? 'none')
			if (!groups.has(k)) groups.set(k, [])
			groups.get(k)!.push(tables[i])
		})
		out.by = Object.fromEntries([...groups.entries()].sort().map(([k, v]) => [k, aggregate(v)]))
	}
	return out
}

// ---------------------------------------------------------------- label-level scores (tools that expose roles)

export type RoleLabels = { kind?: string; rows: { role: RowRole | null }[]; cols: { role: ColRole | null }[] }

export type ClassScores = { macroF1: number; perClass: Record<string, { precision: number; recall: number; f1: number; support: number }>; n: number }

export function classScores(pairs: [string | null, string | null | undefined][]): ClassScores {
	const tp = new Map<string, number>(), fp = new Map<string, number>(), fn = new Map<string, number>()
	const inc = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1)
	let n = 0
	for (const [g, p] of pairs) {
		if (g === null) continue // unscored gold
		n++
		if (p === g) inc(tp, g)
		else {
			inc(fn, g)
			if (p) inc(fp, p)
		}
	}
	const classes = [...new Set([...tp.keys(), ...fn.keys()])].sort()
	const perClass: ClassScores['perClass'] = {}
	for (const c of classes) {
		const t = tp.get(c) ?? 0, f = fp.get(c) ?? 0, m = fn.get(c) ?? 0
		const precision = t + f ? t / (t + f) : 0, recall = t + m ? t / (t + m) : 0
		perClass[c] = { precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : 0, support: t + m }
	}
	const macroF1 = classes.length ? classes.reduce((s, c) => s + perClass[c].f1, 0) / classes.length : 0
	return { macroF1, perClass, n }
}

// Row-role and column-role macro F1 over the classes present in gold, on data tables (gold kind data); gold nulls are
// skipped. A missing prediction for a table counts every gold row/col as missed.
export function roleScores(gold: Map<string, RoleLabels>, pred: Map<string, RoleLabels>): { rows: ClassScores; cols: ClassScores; tables: number } {
	const rows: [string | null, string | null][] = [], cols: [string | null, string | null][] = []
	let tables = 0
	for (const [id, g] of gold) {
		if (g.kind === 'layout') continue
		tables++
		const p = pred.get(id)
		g.rows.forEach((r, i) => rows.push([r.role, p?.rows[i]?.role ?? null]))
		g.cols.forEach((c, i) => cols.push([c.role, p?.cols[i]?.role ?? null]))
	}
	return { rows: classScores(rows), cols: classScores(cols), tables }
}

// ---------------------------------------------------------------- CLI

// line by line from a Buffer, so files over V8's 512 MB string limit (data/labelled-pdf.jsonl) work too
const readJsonl = <T>(path: string): T[] => {
	const buf = readFileSync(path)
	const out: T[] = []
	for (let i = 0; i < buf.length; ) {
		let j = buf.indexOf(10, i)
		if (j < 0) j = buf.length
		const line = buf.toString('utf8', i, j)
		if (line.trim()) out.push(JSON.parse(line) as T)
		i = j + 1
	}
	return out
}

// predictions: a canonical JSONL file, or a directory of <id>.json files (pipeline/baselines output)
export function readPredictions(path: string): Map<string, Canonical> {
	const out = new Map<string, Canonical>()
	if (statSync(path).isDirectory()) {
		for (const f of readdirSync(path)) if (f.endsWith('.json')) {
			const c = JSON.parse(readFileSync(`${path}/${f}`, 'utf8')) as Canonical
			out.set(c.id, c)
		}
	} else for (const c of readJsonl<Canonical>(path)) out.set(c.id, c)
	return out
}

if (import.meta.main) {
	const args = process.argv.slice(2)
	const arg = (k: string) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined }
	const goldPath = arg('--gold'), predPath = arg('--pred')
	const result: Record<string, unknown> = {}
	if (goldPath && predPath) {
		if (!existsSync(predPath)) { console.error(`no predictions at ${predPath}`); process.exit(1) }
		const only = arg('--ids') ? new Set(readFileSync(arg('--ids')!, 'utf8').split('\n').map((x) => x.trim()).filter(Boolean)) : null
		const gold = readJsonl<Canonical>(goldPath).filter((g) => !only || only.has(g.id))
		const pred = readPredictions(predPath)
		const s = scoreSuite(gold, pred, arg('--by'))
		result.cells = { all: s.all, ...(s.by ? { by: s.by } : {}) }
		const tablesOut = arg('--tables')
		if (tablesOut) (await import('node:fs')).writeFileSync(tablesOut, s.tables.map((t) => JSON.stringify(t)).join('\n') + '\n')
	}
	const gl = arg('--gold-labels'), pl = arg('--pred-labels')
	if (gl && pl) {
		const gold = new Map<string, RoleLabels>()
		for (const r of readJsonl<{ id: string; labels?: RoleLabels }>(gl)) if (r.labels) gold.set(r.id, r.labels)
		const pred = new Map<string, RoleLabels>()
		for (const r of readJsonl<{ id: string; labels?: RoleLabels } & Partial<RoleLabels>>(pl)) {
			const l = r.labels ?? (r.rows && r.cols ? (r as RoleLabels) : null)
			if (l) pred.set(r.id, l)
		}
		const ids = new Set(pred.keys())
		result.roles = roleScores(new Map([...gold].filter(([id]) => ids.has(id) || !arg('--only-predicted'))), pred)
	}
	if (!Object.keys(result).length) {
		console.error('usage: node src/eval/score.ts --gold <gold.jsonl> --pred <pred.jsonl|dir> [--by category] [--tables out.jsonl] [--ids file]\n       [--gold-labels <records.jsonl> --pred-labels <labels.jsonl> [--only-predicted]]')
		process.exit(1)
	}
	process.stdout.write(JSON.stringify(result, null, 2) + '\n')
}
