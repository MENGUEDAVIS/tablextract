import { createReadStream, existsSync, readFileSync, writeFileSync, createWriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { Labels, RowRole, ColRole, TableRecord } from '../src/types.ts'
import { gridOf, shownRows, type RawLabel } from './label.ts'

// A9 merge: two labellers -> data/labels.jsonl ({id, labels, labelSource: "llm-agree"}) + agreement report.
// node pipeline/merge-labels.ts [--a gptoss] [--b qwen] [--tables data/tables.jsonl]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const A = args.a ?? 'gptoss'
const B = args.b ?? 'qwen'
const TABLES = args.tables ?? 'data/tables.jsonl'
const OUT = args.out ?? 'data/labels.jsonl'

const load = (name: string) => {
	const m = new Map<string, { ok: boolean; labels?: RawLabel }>()
	const p = `data/labels/${name}.jsonl`
	if (!existsSync(p)) return m
	for (const l of readFileSync(p, 'utf8').split('\n')) if (l) { const x = JSON.parse(l); m.set(x.id, x) }
	return m
}
const la = load(A), lb = load(B)

type Counter = Record<string, number>
const inc = (c: Counter, k: string, n = 1) => (c[k] = (c[k] ?? 0) + n)
const st = {
	tables: 0, bothOk: 0, failedA: 0, failedB: 0,
	kindAgree: 0, kindBoth: 0, orientAgree: 0, orientBoth: 0,
	rowsCompared: 0, rowsAgree: 0, headerLevelDisagree: 0, levelDisagree: 0,
	colsCompared: 0, colsAgree: 0,
	roleEither: {} as Counter, roleBoth: {} as Counter, roleA: {} as Counter, roleAgreeGivenA: {} as Counter,
	colEither: {} as Counter, colBoth: {} as Counter,
	bySource: {} as Record<string, Counter>,
	kindPairs: {} as Counter, orientPairs: {} as Counter,
}
const disagreements: { id: string; r: number; a: string; b: string }[] = []

const out = createWriteStream(OUT)
for (const tablesPath of TABLES.split(','))
for await (const line of createInterface({ input: createReadStream(tablesPath) })) {
	if (!line) continue
	const rec = JSON.parse(line) as TableRecord
	const xa = la.get(rec.id), xb = lb.get(rec.id)
	if (!xa || !xb) continue
	st.tables++
	if (!xa.ok) st.failedA++
	if (!xb.ok) st.failedB++
	if (!xa.ok || !xb.ok) continue
	st.bothOk++
	const a = xa.labels!, b = xb.labels!
	const src = (st.bySource[rec.source] ??= {})
	inc(src, 'tables')
	st.kindBoth++
	inc(st.kindPairs, `${a.kind}/${b.kind}`)
	if (a.kind !== b.kind) continue
	st.kindAgree++
	inc(src, 'kindAgree')
	if (a.kind === 'layout') {
		out.write(JSON.stringify({ id: rec.id, labels: { kind: 'layout', orientation: 'columns', rows: [], cols: [] }, labelSource: 'llm-agree' }) + '\n')
		continue
	}
	const grid = gridOf(rec)!
	st.orientBoth++
	for (const x of [a, b]) if ((x.orientation as string) === 'matrix') x.orientation = 'columns' // merged into columns
	inc(st.orientPairs, `${a.orientation}/${b.orientation}`)
	if (a.orientation === b.orientation) st.orientAgree++
	const ra = new Map(a.rows.map((r) => [r.r, r])), rb = new Map(b.rows.map((r) => [r.r, r]))
	const rows: Labels['rows'] = Array.from({ length: grid.nRows }, () => ({ role: null, level: 0 }))
	for (const r of shownRows(grid.nRows)) {
		const x = ra.get(r), y = rb.get(r)
		if (!x || !y) continue
		st.rowsCompared++
		inc(src, 'rows')
		inc(st.roleEither, x.role)
		if (y.role !== x.role) inc(st.roleEither, y.role)
		inc(st.roleA, x.role)
		const lx = x.level ?? 0, ly = y.level ?? 0
		if (x.role === y.role) {
			if (x.role === 'header' && lx !== ly) { st.headerLevelDisagree++; continue }
			if (lx !== ly) st.levelDisagree++
			st.rowsAgree++
			inc(src, 'rowsAgree')
			inc(st.roleBoth, x.role)
			inc(st.roleAgreeGivenA, x.role)
			rows[r] = { role: x.role as RowRole, level: Math.min(lx, ly) }
		} else if (disagreements.length < 5000) disagreements.push({ id: rec.id, r, a: x.role, b: y.role })
	}
	const ca = new Map(a.cols.map((c) => [c.c, c.role])), cb = new Map(b.cols.map((c) => [c.c, c.role]))
	const cols: Labels['cols'] = Array.from({ length: grid.nCols }, (_, k) => {
		const x = ca.get(k), y = cb.get(k)
		st.colsCompared++
		inc(st.colEither, x!)
		if (x !== y) { inc(st.colEither, y!); return { role: null } }
		st.colsAgree++
		inc(st.colBoth, x!)
		return { role: x as ColRole }
	})
	// orientation only counts if both agree; null (excluded from the orientation model) otherwise
	const labels = { kind: 'data', orientation: a.orientation === b.orientation ? a.orientation : null, rows, cols }
	out.write(JSON.stringify({ id: rec.id, labels, labelSource: 'llm-agree' }) + '\n')
}
await new Promise((res) => out.end(res))

const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : 0)
const roles: Record<string, { jaccard: number; agreeGivenA: number; n: number }> = {}
for (const k of Object.keys(st.roleEither)) roles[k] = { jaccard: pct(st.roleBoth[k] ?? 0, st.roleEither[k]), agreeGivenA: pct(st.roleAgreeGivenA[k] ?? 0, st.roleA[k] ?? 0), n: st.roleEither[k] }
const colRoles: Record<string, number> = {}
for (const k of Object.keys(st.colEither)) colRoles[k] = pct(st.colBoth[k] ?? 0, st.colEither[k])
const bySource = Object.fromEntries(Object.entries(st.bySource).map(([s, c]) => [s, { tables: c.tables, kind: pct(c.kindAgree ?? 0, c.tables), rows: pct(c.rowsAgree ?? 0, c.rows ?? 0) }]))
const summary = {
	tables: st.tables, bothOk: st.bothOk, failedA: st.failedA, failedB: st.failedB,
	kindAgreement: pct(st.kindAgree, st.kindBoth), orientationAgreement: pct(st.orientAgree, st.orientBoth),
	rowAgreement: pct(st.rowsAgree, st.rowsCompared), rowsCompared: st.rowsCompared, headerLevelDisagree: st.headerLevelDisagree, nonHeaderLevelDisagree: st.levelDisagree,
	colAgreement: pct(st.colsAgree, st.colsCompared), roles, colRoles, bySource, kindPairs: st.kindPairs, orientPairs: st.orientPairs,
}
writeFileSync('data/label-agreement.json', JSON.stringify(summary, null, 1))
writeFileSync('data/label-disagreements.json', JSON.stringify(disagreements))
console.log(JSON.stringify(summary, null, 1))
