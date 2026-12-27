import { createReadStream, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { spawnSync } from 'node:child_process'
import { parseTables } from '../src/html.ts'
import { rowFeatures, colFeatures, tableFeatures, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } from '../src/features.ts'
import { loadModel, predict, decide, type Model, type Settings } from '../src/runtime/index.ts'
import { probs, argmax } from '../src/runtime/model.ts'
import type { Grid, TableRecord } from '../src/types.ts'

// Runtime parity and shipped-weight metrics for one run.
//   node pipeline/parity.ts data/runs/<run> [--bin models/cursed.bin] [--features data/features-cache/<key>]
//        [--labelled data/labelled.jsonl] [--json out.json] [--sweep settings.json --transitions transitions.json]
// 1. model parity: the packed model on the cached val feature vectors vs LightGBM's Booster.predict (pipeline/lgb-ref.py),
//    and every val metric of train.py with both (the F1 effect of quantization);
// 2. feature parity: features recomputed in JS from the val grids of --labelled vs the feature cache;
// 3. end to end: predict(grid) on the val grids, model only and with the bin's rules/smoothing;
// --sweep: tries the inference-time rules and smoothing weights on val and writes the best settings (R3).

const argv = process.argv.slice(2)
const runDir = argv.find((a) => !a.startsWith('--') && !argv[argv.indexOf(a) - 1]?.startsWith('--'))!
const arg = (k: string, d?: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d }
if (!runDir) { console.error('usage: node pipeline/parity.ts <run-dir> [--bin f] [--features d] [--labelled f] [--json f] [--sweep out.json --transitions f]'); process.exit(1) }
const runName = runDir.replace(/\/$/, '').split('/').pop()!
function featuresDir(): string {
	const f = arg('features')
	if (f) return f
	const md = `reports/train-runs/${runName}.md`
	const key = existsSync(md) ? /\(features (\w+)\)/.exec(readFileSync(md, 'utf8'))?.[1] : undefined
	if (!key) throw new Error(`no --features and no features key in ${md}`)
	return `data/features-cache/${key}`
}
const feat = featuresDir()
const binPath = arg('bin', 'models/cursed.bin')!
const labelled = arg('labelled', 'data/labelled.jsonl')!
const model = loadModel(readFileSync(binPath))
const refDir = `${runDir}/parity-ref`
if (!existsSync(`${refDir}/tables.csv`)) {
	const r = spawnSync('.venv/bin/python', ['pipeline/lgb-ref.py', '--models', `${runDir}/models`, '--features', feat, '--out', refDir], { stdio: ['ignore', 'ignore', 'inherit'] })
	if (r.status !== 0) process.exit(r.status ?? 1)
}
const meta = JSON.parse(readFileSync(`${feat}/meta.json`, 'utf8'))
const WEB = new Set(['wikipedia', 'sec', 'context', 'layout'])
const r3 = (x: number) => Math.round(x * 1000) / 1000

// ---------- metrics (sklearn precision_recall_fscore_support, macro over classes with support) ----------
function f1s(gold: number[], pred: number[], K: number) {
	const tp = new Array(K).fill(0), fp = new Array(K).fill(0), fn = new Array(K).fill(0), sup = new Array(K).fill(0)
	for (let i = 0; i < gold.length; i++) {
		sup[gold[i]]++
		if (gold[i] === pred[i]) tp[gold[i]]++
		else { fp[pred[i]]++; fn[gold[i]]++ }
	}
	const f1 = tp.map((t, k) => { const p = t / Math.max(t + fp[k], 1), r = t / Math.max(t + fn[k], 1); return p + r ? (2 * p * r) / (p + r) : 0 })
	const present = f1.filter((_, k) => sup[k] > 0)
	return { macro: present.length ? present.reduce((s, x) => s + x, 0) / present.length : NaN, f1, sup, acc: gold.length ? tp.reduce((s, x) => s + x, 0) / gold.length : NaN }
}
type Item = { source: string; set: string; gold: number; pred: number }
// T2 validation sets, as valset() in pipeline/train.py
const PDF_SETS = new Set(['fintabnet', 'pubtables', 'scitsr', 'icdar2013', 'synthetic-pdf', 'doclaynet'])
const valSet = (source: string, category: string, id: string) =>
	WEB.has(source) ? 'web' : source !== 'pdf' ? source : id.startsWith('ptnpdf-') ? 'ptn-pdf' : PDF_SETS.has(category) ? category : 'real-pdf'
function report(items: Item[], classes: string[]) {
	const all = f1s(items.map((x) => x.gold), items.map((x) => x.pred), classes.length)
	const by = (key: (x: Item) => string) => {
		const g = new Map<string, Item[]>()
		for (const x of items) (g.get(key(x)) ?? g.set(key(x), []).get(key(x))!).push(x)
		return Object.fromEntries([...g].sort().map(([k, xs]) => { const f = f1s(xs.map((x) => x.gold), xs.map((x) => x.pred), classes.length); return [k, { n: xs.length, macro_f1: r3(f.macro), accuracy: r3(f.acc) }] }))
	}
	const web = items.filter((x) => WEB.has(x.source))
	const fw = f1s(web.map((x) => x.gold), web.map((x) => x.pred), classes.length)
	return {
		n: items.length, macro_f1: r3(all.macro), accuracy: r3(all.acc), macro: all.macro, web_macro: web.length ? fw.macro : NaN,
		per_class: Object.fromEntries(classes.map((c, k) => [c, { f1: r3(all.f1[k]), n: all.sup[k] }])),
		web_macro_f1: web.length ? r3(fw.macro) : null,
		by_source: by((x) => x.source),
		by_set: by((x) => x.set),
	}
}

// ---------- 1. model parity on cached feature vectors ----------
function readCsv(path: string) {
	const lines = readFileSync(path, 'utf8').split('\n').filter(Boolean)
	const head = lines[0].split(',')
	const ix = Object.fromEntries(head.map((h, i) => [h, i]))
	return { ix, rows: lines.slice(1).map((l) => l.split(',')) }
}
const parity: Record<string, unknown> = {}
const metrics: Record<string, Record<string, unknown>> = { lightgbm: {}, shipped: {} }
function modelParity(file: string, tag: string, trees: string, names: string[], classes: string[], label: string, filter: (row: string[], ix: Record<string, number>) => boolean, ownList: string[], tableNeeded = false) {
	const { ix, rows } = readCsv(`${refDir}/${file}`)
	const K = classes.length
	let agree = 0, n = 0, maxDiff = 0
	const diffs: string[] = []
	const lg: Item[] = [], rt: Item[] = [], lgS: Item[] = [], rtS: Item[] = []
	for (const row of rows) {
		if (!filter(row, ix) || Number(row[ix[label]]) < 0) continue
		const own = ownList.map((f) => Number(row[ix[f]]))
		const table = tableNeeded ? TABLE_FEATURES.map((f) => Number(row[ix[f]])) : null
		const t = row[ix.source] === 'pdf' && trees === 'row' && model.trees.row_pdf ? 'row_pdf' : trees
		const p = probs(model.trees[t], own, table)
		const q = classes.map((_, k) => Number(row[ix[`lgb_${t === 'row_pdf' ? 'rowpdf' : tag}_${k}`]]))
		const a = argmax(p), b = argmax(q)
		for (let k = 0; k < K; k++) maxDiff = Math.max(maxDiff, Math.abs(p[k] - q[k]))
		const gold = Number(row[ix[label]])
		const it = { source: row[ix.source], set: valSet(row[ix.source], row[ix.category], row[ix.id]) }
		const strip = row[ix.variant] === 'valstrip'
		;(strip ? lgS : lg).push({ ...it, gold, pred: b })
		;(strip ? rtS : rt).push({ ...it, gold, pred: a })
		if (strip) continue
		n++
		if (a === b) agree++
		else if (diffs.length < 10) diffs.push(`${row[ix.id]}#${row[ix.r] ?? row[ix.k] ?? ''}: runtime ${classes[a]} ${r3(p[a])} vs lightgbm ${classes[b]} ${r3(q[b])}`)
	}
	parity[names[0]] = { n, agree, rate: n ? agree / n : 1, max_prob_diff: maxDiff, examples: diffs }
	metrics.lightgbm[names[0]] = report(lg, classes)
	metrics.shipped[names[0]] = report(rt, classes)
	if (lgS.length) { metrics.lightgbm[`${names[0]}_stripped`] = report(lgS, classes); metrics.shipped[`${names[0]}_stripped`] = report(rtS, classes) }
}
const orig = (row: string[], ix: Record<string, number>) => row[ix.variant] === 'orig' || row[ix.variant] === 'valstrip'
modelParity('rows.csv', 'row', 'row', ['row'], model.rowClasses, 'label', orig, ROW_FEATURES)
modelParity('cols.csv', 'col', 'col', ['col'], model.colClasses, 'label', orig, COL_FEATURES)
modelParity('tables.csv', 'kind', 'kind', ['kind'], model.kindClasses, 'kind', (r, ix) => r[ix.variant] === 'orig', TABLE_FEATURES)
modelParity('tables.csv', 'orientation', 'orientation', ['orientation'], model.orientationClasses, 'orientation', (r, ix) => r[ix.variant] === 'orig', TABLE_FEATURES)

// ---------- 2 + 3. feature parity and end to end on val grids ----------
const cache = { rows: readCsv(`${refDir}/rows.csv`), cols: readCsv(`${refDir}/cols.csv`), tables: readCsv(`${refDir}/tables.csv`) }
const index = (c: { ix: Record<string, number>; rows: string[][] }, pos: string | null) => {
	const m = new Map<string, string[]>()
	for (const row of c.rows) if (row[c.ix.variant] === 'orig') m.set(pos ? `${row[c.ix.id]}#${row[c.ix[pos]]}` : row[c.ix.id], row)
	return m
}
const cRows = index(cache.rows, 'r'), cCols = index(cache.cols, 'k'), cTables = index(cache.tables, null)
const fmt = (v: number) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : -1)
const featDiff = { tables: 0, vectors: 0, mismatched: 0, missing: 0, byFeature: {} as Record<string, number>, examples: [] as string[] }
function compare(kind: string, key: string, got: number[], names: string[], c: { ix: Record<string, number> }, row: string[] | undefined) {
	if (!row) { featDiff.missing++; return }
	featDiff.vectors++
	let bad = false
	names.forEach((f, i) => {
		if (!(f in c.ix)) return // appended to features.ts after this cache was exported
		const want = Number(row[c.ix[f]])
		if (fmt(got[i]) !== want) {
			bad = true
			featDiff.byFeature[`${kind}.${f}`] = (featDiff.byFeature[`${kind}.${f}`] ?? 0) + 1
			if (featDiff.examples.length < 10) featDiff.examples.push(`${key} ${kind}.${f}: js ${fmt(got[i])} cache ${want}`)
		}
	})
	if (bad) featDiff.mismatched++
}

type Val = { rec: TableRecord; grid: Grid; rowProbs: number[][]; colProbs: number[][]; kind: number; orient: number }
const vals: Val[] = []
const esc = (s: string | null | undefined) => (s ?? '').replace(/[,\n\r"]/g, ' ')
for await (const line of createInterface({ input: createReadStream(labelled) })) {
	if (!line.includes('"split":"val"')) continue
	const rec = JSON.parse(line) as TableRecord
	if (rec.split !== 'val' || !rec.labels) continue
	const grid = rec.grid ?? (rec.html ? parseTables(rec.html).find((g) => g.depth === 0) : undefined)
	if (!grid) continue
	if (rec.labels.kind === 'data' && (rec.labels.rows.length !== grid.nRows || rec.labels.cols.length !== grid.nCols)) continue
	const id = esc(rec.id)
	featDiff.tables++
	compare('table', id, tableFeatures(grid), TABLE_FEATURES, cache.tables, cTables.get(id))
	if (rec.labels.kind === 'data') {
		rowFeatures(grid).forEach((f, r) => { if (rec.labels!.rows[r]?.role) compare('row', `${id}#${r}`, f, ROW_FEATURES, cache.rows, cRows.get(`${id}#${r}`)) })
		colFeatures(grid).forEach((f, k) => { if (rec.labels!.cols[k]?.role) compare('col', `${id}#${k}`, f, COL_FEATURES, cache.cols, cCols.get(`${id}#${k}`)) })
	}
	const p = predict(model, grid, { rules: false, smooth: false })
	vals.push({ rec, grid, rowProbs: p.rows.map((x) => x.probs), colProbs: p.cols.map((x) => x.probs), kind: model.kindClasses.indexOf(p.kind), orient: model.orientationClasses.indexOf(p.orientation) })
}

function endToEnd(settings: Settings, smooth: boolean) {
	const rows: Item[] = [], cols: Item[] = [], kind: Item[] = [], orient: Item[] = []
	for (const v of vals) {
		const it = { source: v.rec.source, set: valSet(v.rec.source, esc(v.rec.category), esc(v.rec.id)) }
		const L = v.rec.labels!
		kind.push({ ...it, gold: model.kindClasses.indexOf(L.kind), pred: v.kind })
		if (L.kind !== 'data') continue
		if (model.orientationClasses.includes(L.orientation)) orient.push({ ...it, gold: model.orientationClasses.indexOf(L.orientation), pred: v.orient })
		const d = decide(model, v.grid, v.rowProbs, v.colProbs, settings, smooth ? settings.smooth : undefined)
		L.rows.forEach((l, r) => { if (l.role && model.rowClasses.includes(l.role)) rows.push({ ...it, gold: model.rowClasses.indexOf(l.role), pred: model.rowClasses.indexOf(d.rows[r]) }) })
		L.cols.forEach((l, k) => { if (l.role) cols.push({ ...it, gold: model.colClasses.indexOf(l.role), pred: model.colClasses.indexOf(d.cols[k]) }) })
	}
	return { row: report(rows, model.rowClasses), col: report(cols, model.colClasses), kind: report(kind, model.kindClasses), orientation: report(orient, model.orientationClasses) }
}
const r4 = (x: number) => Math.round(x * 1e4) / 1e4
const brief = (e: ReturnType<typeof endToEnd>) => ({
	row: r4(e.row.macro), row_web: r4(e.row.web_macro), ...(e.row.by_set['real-pdf'] ? { row_pdf: e.row.by_set['real-pdf'].macro_f1 } : {}),
	col: r4(e.col.macro), col_web: r4(e.col.web_macro), kind: r4(e.kind.macro), orientation: r4(e.orientation.macro),
	row_by_set: Object.fromEntries(Object.entries(e.row.by_set).map(([k, v]) => [k, v.macro_f1])),
})
// R3 selection objective (as T3 picks models): web HTML val, averaged with real-PDF val when the val set has PDFs;
// a step is kept only if it raises the objective and the overall val macro F1 does not drop by more than 0.003.
// HiTab is left out of the objective because its gold totals and stubs are not made by the label rules.

const e2e: Record<string, unknown> = { model_only: endToEnd({}, false) }
const shipped = model.settings
if (Object.keys(shipped).length) e2e.with_settings = endToEnd(shipped, true)

let sweep: { name: string; settings: Settings; score: ReturnType<typeof brief> }[] | undefined
if (arg('sweep')) {
	const tr = JSON.parse(readFileSync(arg('transitions')!, 'utf8')) as { classes: string[]; start: number[]; trans: number[][] }
	const ci = model.rowClasses.map((c) => tr.classes.indexOf(c))
	const norm = (xs: number[]) => { const s = xs.reduce((a, b) => a + b, 0); return xs.map((x) => x / s) }
	const smoothOf = (w: number) => ({ weight: w, start: norm(ci.map((i) => tr.start[i])), trans: ci.map((i) => norm(ci.map((j) => tr.trans[i][j]))) })
	sweep = []
	const run = (name: string, s: Settings) => { const score = brief(endToEnd(s, true)); sweep!.push({ name, settings: s, score }); console.error(name, JSON.stringify(score)); return score }
	const base = run('model', {})
	const objRow = (x: ReturnType<typeof brief>) => ('row_pdf' in x ? (x.row_web + (x.row_pdf as number)) / 2 : x.row_web)
	const better = (x: ReturnType<typeof brief>, y: ReturnType<typeof brief>, col = false) => (col ? x.col_web > y.col_web && x.col >= base.col - 0.003 : objRow(x) > objRow(y) && x.row >= base.row - 0.003)
	// rows: each rule alone, then cumulatively
	const reasons = ['rule-blank', 'rule-title', 'rule-fullwidth', 'rule-total', 'rule-election', 'rule-valueonly']
	for (const r of reasons) run(`rows:${r}`, { rows: [r] })
	const keptRows: string[] = []
	let best = base
	for (const r of reasons) { const s = run(`rows+:${[...keptRows, r].join(',')}`, { rows: [...keptRows, r] }); if (better(s, best)) { best = s; keptRows.push(r) } }
	let cols: Settings['cols'] = undefined, colBest = best
	for (const c of ['spacer', 'model+rule', 'rule'] as const) { const s = run(`cols:${c}`, { rows: keptRows, cols: c }); if (better(s, colBest, true)) { colBest = s; cols = c } }
	let bestW = 0, bestSm = colBest
	// the smoothing weight is tuned, so it has to beat the rules-only objective by more than noise (0.001)
	for (const w of [0.05, 0.1, 0.15, 0.2, 0.3, 0.5, 0.75]) { const s = run(`smooth:${w}`, { rows: keptRows, cols, smooth: smoothOf(w) }); if (better(s, bestSm) && objRow(s) > objRow(colBest) + 0.001) { bestSm = s; bestW = w } }
	const chosen: Settings = { ...(keptRows.length ? { rows: keptRows } : {}), ...(cols ? { cols } : {}), ...(bestW ? { smooth: smoothOf(bestW) } : {}) }
	writeFileSync(arg('sweep')!, JSON.stringify(chosen))
	console.error('chosen', JSON.stringify({ rows: chosen.rows, cols: chosen.cols, smooth: chosen.smooth?.weight }))
}

const out = {
	run: runName, bin: binPath, features: feat, labelled,
	model_parity: parity,
	metrics_cached_features: metrics,
	feature_parity: { ...featDiff, byFeature: Object.fromEntries(Object.entries(featDiff.byFeature).sort((a, b) => b[1] - a[1]).slice(0, 20)) },
	end_to_end: e2e,
	sweep: sweep?.map((s) => ({ name: s.name, ...s.score })),
}
if (arg('json')) { mkdirSync(arg('json')!.replace(/\/[^/]*$/, ''), { recursive: true }); writeFileSync(arg('json')!, JSON.stringify(out, null, 1)) }

// summary
const pct = (x: number) => `${(100 * x).toFixed(3)}%`
const P = parity as Record<string, { n: number; agree: number; rate: number; max_prob_diff: number; examples: string[] }>
console.log(`parity (packed runtime vs LightGBM on cached val features): ${Object.entries(P).map(([k, v]) => `${k} ${pct(v.rate)} (${v.n - v.agree}/${v.n} differ, max |dp| ${v.max_prob_diff.toExponential(1)})`).join(', ')}`)
for (const v of Object.values(P)) for (const e of v.examples) console.log(`  diff ${e}`)
const M = metrics as Record<string, Record<string, ReturnType<typeof report>>>
for (const k of ['row', 'row_stripped', 'col', 'kind', 'orientation']) if (M.shipped[k]) console.log(`val ${k}: macro F1 lightgbm ${M.lightgbm[k].macro_f1} -> shipped ${M.shipped[k].macro_f1}${M.shipped[k].web_macro_f1 !== null ? ` (web ${M.lightgbm[k].web_macro_f1} -> ${M.shipped[k].web_macro_f1})` : ''}; per class ${Object.entries(M.shipped[k].per_class).map(([c, v]) => `${c} ${v.f1}`).join(' ')}`)
console.log(`val row macro F1 by source (shipped): ${Object.entries(M.shipped.row.by_source).map(([s, v]) => `${s} ${v.macro_f1} (n=${v.n})`).join(', ')}`)
for (const k of ['row', 'col', 'kind', 'orientation']) console.log(`val ${k} macro F1 by val set (lightgbm -> shipped): ${Object.entries(M.shipped[k].by_set).map(([s, v]) => `${s} ${M.lightgbm[k].by_set[s]?.macro_f1} -> ${v.macro_f1} (n=${v.n})`).join(', ')}`)
console.log(`feature parity (JS from ${labelled} vs cache): ${featDiff.vectors} vectors from ${featDiff.tables} val tables, ${featDiff.mismatched} differ, ${featDiff.missing} not in cache${featDiff.examples.length ? '\n  ' + featDiff.examples.join('\n  ') : ''}`)
console.log(`end to end on val grids, model only: ${JSON.stringify(brief(e2e.model_only as ReturnType<typeof endToEnd>))}`)
if (e2e.with_settings) console.log(`end to end on val grids, shipped rules/smoothing: ${JSON.stringify(brief(e2e.with_settings as ReturnType<typeof endToEnd>))}`)
const minRate = Math.min(...Object.values(P).map((v) => v.rate))
console.log(minRate >= 0.999 ? `PARITY OK (min ${pct(minRate)})` : `PARITY FAIL (min ${pct(minRate)} < 99.9%)`)
if (minRate < 0.999) process.exitCode = 2
