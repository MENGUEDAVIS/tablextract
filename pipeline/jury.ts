import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { renderGrid } from '../src/render.ts'
import { applyRules } from '../src/rules.ts'
import type { Grid, Labels, TableRecord } from '../src/types.ts'
import { appendJsonl, jsonLine, pool } from './lib.ts'
import { chat, spendLogged } from './openrouter.ts'
import { gridOf, shownRows, validate, type RawLabel } from './label.ts'

// E1: test labels by jury. Three flagship models label every test table with prompts/label.md (JSON mode; PDFs also get the
// cropped page image). A row / column / kind / orientation label counts only when all three agree; the rest is null.
//   label: node pipeline/jury.ts --in data/test/candidates.jsonl [--limit N] [--budget 40] [--concurrency 6]
//   merge: node pipeline/jury.ts --merge --in data/test/candidates.jsonl --out data/test/jury.jsonl
// Raw answers: data/labels/jury-<model>.jsonl (resumable).

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]?.startsWith('--') ? '' : xs[i + 1]]] : acc), []))
export const JURY = (args.models ?? 'anthropic/claude-opus-5.6,openai/gpt-6.3-astra,google/gemini-4-argon').split(',')
const BUDGET = Number(args.budget ?? 40)
const CONC = Number(args.concurrency ?? 6)
const SYSTEM = readFileSync('prompts/label.md', 'utf8')
const PDFTOPPM = existsSync(`${process.env.HOME}/.homebrew/bin/pdftoppm`) ? `${process.env.HOME}/.homebrew/bin/pdftoppm` : 'pdftoppm'
const CROPS = 'data/test/crops'
const slug = (m: string) => m.replace(/^.*\//, '').replace(/[^a-z0-9.]+/gi, '-')
const rawPath = (m: string) => `data/labels/jury-${slug(m)}.jsonl`

const readRecs = (paths: string): TableRecord[] => paths.split(',').flatMap((p) => readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
const loadRaw = (m: string) => new Map<string, any>(existsSync(rawPath(m)) ? readFileSync(rawPath(m), 'utf8').split('\n').filter(Boolean).map((l) => { const x = JSON.parse(l); return [x.id, x] }) : [])

// page crop of the table (bbox in PDF points, top-left origin, 1-based page), PNG data URL
export function cropDataUrl(pdf: { file: string; page: number; bbox: number[] }, dpi = 110): string | null {
	mkdirSync(CROPS, { recursive: true })
	const key = createHash('sha1').update(`${pdf.file}|${pdf.page}|${pdf.bbox.join(',')}|${dpi}`).digest('hex').slice(0, 16)
	const out = `${CROPS}/${key}`
	if (!existsSync(out + '.png')) {
		const s = dpi / 72, pad = 10
		const [x0, y0, x1, y1] = pdf.bbox
		try {
			execFileSync(PDFTOPPM, ['-png', '-r', String(dpi), '-f', String(pdf.page), '-l', String(pdf.page), '-singlefile',
				'-x', String(Math.max(0, Math.floor((x0 - pad) * s))), '-y', String(Math.max(0, Math.floor((y0 - pad) * s))),
				'-W', String(Math.ceil((x1 - x0 + 2 * pad) * s)), '-H', String(Math.ceil((y1 - y0 + 2 * pad) * s)), pdf.file, out], { timeout: 60000, stdio: 'ignore' })
		} catch { return null }
	}
	return existsSync(out + '.png') ? `data:image/png;base64,${readFileSync(out + '.png').toString('base64')}` : null
}

const parseJson = (s: string) => {
	const t = s.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
	try { return JSON.parse(t) } catch {}
	const a = t.indexOf('{'), b = t.lastIndexOf('}')
	if (a >= 0 && b > a) try { return JSON.parse(t.slice(a, b + 1)) } catch {}
	return null
}

async function label() {
	const recs = readRecs(args.in).slice(0, args.limit ? Number(args.limit) : undefined)
	const todo: { rec: TableRecord; model: string }[] = []
	for (const model of JURY) { const done = loadRaw(model); for (const rec of recs) if (!done.get(rec.id)?.ok && !(done.get(rec.id)?.tries >= 2)) todo.push({ rec, model }) }
	// interleave models so a budget stop leaves complete tables rather than one complete model
	todo.sort((a, b) => recs.indexOf(a.rec) - recs.indexOf(b.rec))
	const prior = () => JURY.reduce((s, m) => s + spendLogged(`jury:${slug(m)}`), 0)
	let cost = prior()
	console.log(`jury: ${todo.length} calls to make, logged jury spend so far $${cost.toFixed(2)}, budget $${BUDGET}`)
	let n = 0
	await pool(todo, CONC, async ({ rec, model }) => {
		if (cost >= BUDGET) return
		const grid = gridOf(rec) as Grid
		const pdf = (rec as any).pdf
		const img = pdf?.file && pdf.bbox ? cropDataUrl({ file: pdf.file, page: pdf.page, bbox: pdf.bbox }) : null
		const user = renderGrid(grid) + (img ? '\n\nThe cropped PDF page image of this table is attached.' : '')
		let result: any = null, error = '', spent = 0
		const prev = loadRaw(model).get(rec.id)
		for (let attempt = 0; attempt < 2 && !result; attempt++) {
			try {
				const r = await chat({ model, system: SYSTEM, user, images: img ? [img] : undefined, purpose: `jury:${slug(model)}`, json: true, maxTokens: 16000, reasoning: { effort: args.effort ?? 'low' }, noTemperature: !model.startsWith('google/'), timeoutMs: 240000 })
				spent += r.cost
				const x = parseJson(r.text)
				const err = validate(x, grid)
				if (err) error = err
				else result = x
			} catch (e) { error = String(e).slice(0, 300) }
		}
		cost += spent
		appendJsonl(rawPath(model), [{ id: rec.id, model, ok: !!result, ...(result ? { labels: result } : { error }), cost: spent, image: !!img, tries: (prev?.tries ?? 0) + 1 }])
		if (++n % 20 === 0) console.log(`jury: ${n}/${todo.length}, $${cost.toFixed(2)}`)
	})
	console.log(`jury: done, logged jury spend $${prior().toFixed(2)}`)
}

const orient = (o: string | undefined) => (o === 'matrix' ? 'columns' : o)

function merge() {
	const recs = readRecs(args.in)
	const raws = JURY.map(loadRaw)
	const st = { tables: 0, allAnswered: 0, kindAgree: 0, orientAgree: 0, orientBoth: 0, rows: 0, rowsAgree: 0, cols: 0, colsAgree: 0 }
	const dis: { id: string; category: string | null; source: string; disagree: number; rows: number }[] = []
	const out: string[] = []
	for (const rec of recs) {
		st.tables++
		const grid = gridOf(rec) as Grid
		const ls = raws.map((m) => m.get(rec.id)).map((x) => (x?.ok ? (x.labels as RawLabel) : null))
		const { labels: _l, llm: _llm, labelSource: _s, ...rest } = rec as any
		const jury = { models: JURY, answered: ls.map((l) => !!l) }
		if (ls.some((l) => !l)) { out.push(jsonLine({ ...rest, labels: null, labelSource: 'llm-agree', jury })); continue }
		st.allAnswered++
		const [a, b, c] = ls as RawLabel[]
		const kindAgree = a.kind === b.kind && b.kind === c.kind
		if (kindAgree) st.kindAgree++
		let disagree = kindAgree ? 0 : 5
		let labels: Labels | null = null
		if (kindAgree && a.kind === 'layout') labels = { kind: 'layout', orientation: 'columns', rows: [], cols: [] }
		else {
			const shown = shownRows(grid.nRows)
			const byR = ls.map((l) => (l!.kind === 'data' ? new Map(l!.rows.map((r) => [r.r, r])) : new Map()))
			const rows: Labels['rows'] = Array.from({ length: grid.nRows }, () => ({ role: null, level: 0 }))
			for (const r of shown) {
				const xs = byR.map((m) => m.get(r))
				st.rows++
				if (xs.every((x) => x && x.role === xs[0]!.role)) {
					st.rowsAgree++
					const lv = xs.map((x) => x!.level ?? 0).sort()
					rows[r] = { role: xs[0]!.role as any, level: lv[1] }
				} else disagree++
			}
			const byC = ls.map((l) => (l!.kind === 'data' ? new Map(l!.cols.map((x) => [x.c, x.role])) : new Map()))
			const cols: Labels['cols'] = Array.from({ length: grid.nCols }, (_, k) => {
				st.cols++
				const xs = byC.map((m) => m.get(k))
				if (xs[0] && xs.every((x) => x === xs[0])) { st.colsAgree++; return { role: xs[0] as any } }
				disagree++
				return { role: null }
			})
			const os = ls.map((l) => orient(l!.orientation))
			const oAgree = os.every((o) => o && o === os[0])
			if (os.every(Boolean)) { st.orientBoth++; if (oAgree) st.orientAgree++ }
			if (!kindAgree) labels = null
			else labels = applyRules(grid, { kind: 'data', orientation: (oAgree ? os[0] : null) as any, rows, cols }, { shown: new Set(shown) })
		}
		dis.push({ id: rec.id, category: rec.category, source: rec.source, disagree, rows: grid.nRows })
		out.push(jsonLine({ ...rest, labels, labelSource: 'llm-agree', jury }))
	}
	writeFileSync(args.out, out.join('\n') + '\n')
	const pct = (a: number, b: number) => +((100 * a) / Math.max(1, b)).toFixed(1)
	const report = { ...st, kindPct: pct(st.kindAgree, st.allAnswered), orientPct: pct(st.orientAgree, st.orientBoth), rowPct: pct(st.rowsAgree, st.rows), colPct: pct(st.colsAgree, st.cols) }
	console.log(JSON.stringify(report))
	writeFileSync(args.out.replace(/\.jsonl$/, '-agreement.json'), JSON.stringify({ report, mostDisagreed: dis.sort((x, y) => y.disagree / y.rows - x.disagree / x.rows).slice(0, 20) }, null, 1))
}

if (import.meta.url === `file://${process.argv[1]}`) {
	if ('merge' in args) merge()
	else await label()
}
