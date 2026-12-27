import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { renderGrid } from '../src/render.ts'
import type { Grid, TableRecord } from '../src/types.ts'
import { appendJsonl, jsonLine, pool } from './lib.ts'
import { chat, spendLogged } from './openrouter.ts'
import { gridOf, shownRows, validate, type RawLabel } from './label.ts'

// L1: tie-breaks. Every train/val table where the two labellers agree on kind=data but disagree on at least one row
// (role, or header level) or column goes to a third open-weight labeller with the disputed rows/columns marked.
// A disputed row/column is accepted when the third answer equals one of the two originals.
//   label: node pipeline/tiebreak.ts [--model deepseek/deepseek-v4-pro-0813] [--budget 30] [--limit N] [--source pdf,sec]
// --budget is the cumulative logged tie-break spend at which the run stops. --tables: record files to scan (default data/tables.jsonl).
//   apply: node pipeline/tiebreak.ts --apply   (appends {reason:"tiebreak"} fixes to data/label-fixes.jsonl; fix-rules.ts keeps them)

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]?.startsWith('--') ? '' : xs[i + 1]]] : acc), []))
const MODEL = args.model ?? 'deepseek/deepseek-v4-pro-0813'
const OUT = 'data/labels/tiebreak.jsonl'
const BUDGET = Number(args.budget ?? 30)
const SYSTEM = readFileSync('prompts/label.md', 'utf8')
const load = (name: string) => new Map<string, { ok: boolean; labels?: RawLabel }>(readFileSync(`data/labels/${name}.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => { const x = JSON.parse(l); return [x.id, x] }))
const orient = (o: string) => (o === 'matrix' ? 'columns' : o)

type Dispute = { rows: { r: number; a: string; b: string; la: number; lb: number }[]; cols: { c: number; a: string; b: string }[]; orient: [string, string] | null }

function disputes(grid: Grid, a: RawLabel, b: RawLabel): Dispute {
	const ra = new Map(a.rows.map((r) => [r.r, r])), rb = new Map(b.rows.map((r) => [r.r, r]))
	const rows: Dispute['rows'] = []
	for (const r of shownRows(grid.nRows)) {
		const x = ra.get(r), y = rb.get(r)
		if (!x || !y) continue
		if (x.role !== y.role || (x.role === 'header' && (x.level ?? 0) !== (y.level ?? 0))) rows.push({ r, a: x.role, b: y.role, la: x.level ?? 0, lb: y.level ?? 0 })
	}
	const ca = new Map(a.cols.map((c) => [c.c, c.role])), cb = new Map(b.cols.map((c) => [c.c, c.role]))
	const cols: Dispute['cols'] = []
	for (let k = 0; k < grid.nCols; k++) if (ca.get(k) !== cb.get(k)) cols.push({ c: k, a: ca.get(k)!, b: cb.get(k)! })
	const oa = orient(a.orientation), ob = orient(b.orientation)
	return { rows, cols, orient: oa !== ob ? [oa, ob] : null }
}

async function* candidates() {
	const A = load('gptoss'), B = load('qwen')
	for (const path of (args.tables ?? 'data/tables.jsonl').split(','))
	for await (const line of createInterface({ input: createReadStream(path) })) {
		if (!line) continue
		const m = /"id":"([^"]+)"/.exec(line.slice(0, 300))
		if (!m) continue
		const xa = A.get(m[1]), xb = B.get(m[1])
		if (!xa?.ok || !xb?.ok || xa.labels!.kind !== 'data' || xb.labels!.kind !== 'data') continue
		const rec = JSON.parse(line) as TableRecord
		if (rec.split === 'test') continue
		const grid = gridOf(rec)
		if (!grid) continue
		const d = disputes(grid, xa.labels!, xb.labels!)
		if (d.rows.length || d.cols.length) yield { rec, grid, d }
	}
}

async function label() {
	const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : [])
	const todo: { rec: TableRecord; grid: Grid; d: Dispute }[] = []
	const sources = args.source ? new Set(args.source.split(',')) : null
	for await (const c of candidates()) if (!done.has(c.rec.id) && (!sources || sources.has(c.rec.source))) todo.push(c)
	// tables with disputed rows first, web sources first (the HTML val number), then PDF; small tables first (cheaper)
	const pri = (s: string) => (s === 'wikipedia' || s === 'sec' || s === 'context' || s === 'layout' ? 0 : s === 'pdf' ? 1 : 2)
	todo.sort((x, y) => ('val-first' in args ? +(x.rec.split !== 'val') - +(y.rec.split !== 'val') : 0) || +!x.d.rows.length - +!y.d.rows.length || pri(x.rec.source) - pri(y.rec.source) || x.grid.nRows - y.grid.nRows)
	console.log(`tiebreak: ${todo.length} candidates, ${todo.filter((x) => x.d.rows.length).length} with disputed rows`)
	const list = args.limit ? todo.slice(0, Number(args.limit)) : todo
	let cost = spendLogged('tiebreak')
	console.log(`tiebreak: ${list.length} tables to label (${done.size} done), $${cost.toFixed(2)} logged`)
	let n = 0
	await pool(list, Number(args.concurrency ?? 24), async ({ rec, grid, d }) => {
		if (cost >= BUDGET) return
		const marks = [
			d.rows.length ? `Rows where earlier labellers disagreed (label these with particular care): ${d.rows.map((x) => `r${x.r}`).join(', ')}.` : '',
			d.cols.length ? `Columns where earlier labellers disagreed: ${d.cols.map((x) => `c${x.c}`).join(', ')}.` : '',
		].filter(Boolean).join('\n')
		const user = `${renderGrid(grid)}\n\n${marks}`
		let result: any = null, error = '', spent = 0
		for (let attempt = 0; attempt < 2 && !result; attempt++) {
			try {
				const r = await chat({ model: MODEL, system: SYSTEM, user, purpose: 'tiebreak', json: true, maxTokens: 12000, reasoning: { effort: 'low' }, extra: { provider: { require_parameters: true } } })
				spent += r.cost
				const x = JSON.parse(r.text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''))
				const err = validate(x, grid)
				if (err) error = err
				else result = x
			} catch (e) { error = String(e).slice(0, 300) }
		}
		cost += spent
		appendJsonl(OUT, [{ id: rec.id, source: rec.source, model: MODEL, ok: !!result, ...(result ? { labels: result } : { error }), dispute: d, cost: spent }])
		if (++n % 200 === 0) console.log(`tiebreak: ${n}/${list.length}, $${cost.toFixed(2)}`)
	})
	console.log(`tiebreak: done ${n}, $${cost.toFixed(2)}`)
}

function apply() {
	const fixes: string[] = []
	const rec: Record<string, Record<string, number>> = {}
	const bump = (src: string, k: string) => ((rec[src] ??= {})[k] = (rec[src][k] ?? 0) + 1)
	for (const l of readFileSync(OUT, 'utf8').split('\n')) {
		if (!l) continue
		const x = JSON.parse(l)
		if (!x.ok || x.labels.kind !== 'data') { bump(x.source, 'tablesFailedOrLayout'); continue }
		const c = new Map((x.labels as RawLabel).rows.map((r) => [r.r, r]))
		const rows: { r: number; role: string; level: number }[] = []
		for (const d of x.dispute.rows as Dispute['rows']) {
			const t = c.get(d.r)
			if (!t) continue
			const lv = t.level ?? 0
			if (t.role === d.a && (t.role !== 'header' || lv === d.la)) rows.push({ r: d.r, role: t.role, level: d.la })
			else if (t.role === d.b && (t.role !== 'header' || lv === d.lb)) rows.push({ r: d.r, role: t.role, level: d.lb })
			else { bump(x.source, 'rowsUnresolved'); continue }
			bump(x.source, `row:${t.role}`)
			bump(x.source, 'rowsRecovered')
		}
		const cc = new Map((x.labels as RawLabel).cols.map((k) => [k.c, k.role]))
		const cols: { c: number; role: string }[] = []
		for (const d of x.dispute.cols as Dispute['cols']) {
			const t = cc.get(d.c)
			if (t === d.a || t === d.b) { cols.push({ c: d.c, role: t! }); bump(x.source, 'colsRecovered'); bump(x.source, `col:${t}`) }
			else bump(x.source, 'colsUnresolved')
		}
		const o = x.dispute.orient as [string, string] | null
		const ot = orient(x.labels.orientation)
		const orientation = o && (ot === o[0] || ot === o[1]) ? ot : undefined
		if (orientation) bump(x.source, 'orientRecovered')
		if (rows.length || cols.length || orientation) fixes.push(jsonLine({ id: x.id, reason: 'tiebreak', ...(rows.length ? { rows } : {}), ...(cols.length ? { cols } : {}), ...(orientation ? { orientation } : {}) }))
	}
	const keep = readFileSync('data/label-fixes.jsonl', 'utf8').split('\n').filter((l) => l.trim() && !l.includes('"reason":"tiebreak"'))
	// tie-breaks first so the rule fixes (re-derived by fix-rules.ts) still apply on top
	writeFileSync('data/label-fixes.jsonl', [...fixes, ...keep].join('\n') + '\n')
	writeFileSync('data/tiebreak-recovery.json', JSON.stringify(rec, null, 1))
	console.log(JSON.stringify({ fixes: fixes.length, bySource: rec }, null, 1))
}

if (import.meta.url === `file://${process.argv[1]}`) {
	if ('apply' in args) apply()
	else await label()
}
