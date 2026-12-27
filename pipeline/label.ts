import { existsSync, readFileSync, createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseTables } from '../src/html.ts'
import { renderGrid } from '../src/render.ts'
import type { Grid, TableRecord } from '../src/types.ts'
import { appendJsonl, pool } from './lib.ts'
import { chat, spendLogged, accountUsage } from './openrouter.ts'

// A9: label tables with one LLM. Output: data/labels/<name>.jsonl, one {id, model, ok, labels|error, cost} per table.
// node pipeline/label.ts --model openai/gpt-oss-120b --name gptoss --in data/tables.jsonl [--ids ids.txt] [--limit N] [--budget 8]

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const MODEL = args.model
const NAME = args.name
const OUT = `data/labels/${NAME}.jsonl`
const BUDGET = Number(args.budget ?? 10) // max USD this labeller may log in total
const CONC = Number(args.concurrency ?? 16)
const SYSTEM = readFileSync(args.prompt ?? 'prompts/label.md', 'utf8')
export const MAX_ROWS = 60

export const ROW_ROLES = new Set(['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation'])
export const COL_ROLES = new Set(['stub', 'data', 'spacer'])

export function shownRows(nRows: number, maxRows = MAX_ROWS): number[] {
	if (nRows <= maxRows) return Array.from({ length: nRows }, (_, i) => i)
	const keepTail = Math.floor(maxRows / 4)
	const hideFrom = maxRows - keepTail
	const hideTo = nRows - keepTail
	return [...Array.from({ length: hideFrom }, (_, i) => i), ...Array.from({ length: nRows - hideTo }, (_, i) => hideTo + i)]
}

export type RawLabel = { kind: 'data' | 'layout'; orientation: string; rows: { r: number; role: string; level: number }[]; cols: { c: number; role: string }[]; confidence?: string }

export function validate(x: any, grid: Grid): string | null {
	if (!x || typeof x !== 'object') return 'not an object'
	if (x.kind !== 'data' && x.kind !== 'layout') return `bad kind ${x.kind}`
	if (x.kind === 'layout') return null
	if (!['columns', 'rows', 'matrix'].includes(x.orientation)) return `bad orientation ${x.orientation}`
	if (!Array.isArray(x.rows) || !Array.isArray(x.cols)) return 'rows/cols not arrays'
	const want = shownRows(grid.nRows)
	const seen = new Set<number>()
	for (const r of x.rows) {
		if (!Number.isInteger(r?.r) || seen.has(r.r)) return `row index ${r?.r} bad or repeated`
		if (!ROW_ROLES.has(r.role)) return `bad row role ${r.role}`
		if (r.level !== undefined && !(Number.isInteger(r.level) && r.level >= 0 && r.level <= 9)) return `bad level ${r.level}`
		seen.add(r.r)
	}
	if (seen.size !== want.length || !want.every((r) => seen.has(r))) return `rows ${seen.size} != shown ${want.length}`
	const cs = new Set<number>()
	for (const c of x.cols) {
		if (!Number.isInteger(c?.c) || cs.has(c.c) || c.c < 0 || c.c >= grid.nCols) return `col index ${c?.c} bad`
		if (!COL_ROLES.has(c.role)) return `bad col role ${c.role}`
		cs.add(c.c)
	}
	if (cs.size !== grid.nCols) return `cols ${cs.size} != ${grid.nCols}`
	return null
}

export const gridOf = (rec: TableRecord): Grid | null => rec.grid ?? (rec.html ? parseTables(rec.html).find((g) => g.depth === 0) ?? null : null)

const parseJson = (s: string) => {
	const t = s.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')
	try { return JSON.parse(t) } catch {}
	const a = t.indexOf('{'), b = t.lastIndexOf('}')
	if (a >= 0 && b > a) try { return JSON.parse(t.slice(a, b + 1)) } catch {}
	return null
}

async function main() {
	if (!MODEL || !NAME) throw new Error('--model and --name required')
	const done = new Set(existsSync(OUT) ? readFileSync(OUT, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id) : [])
	const ids = args.ids ? new Set(readFileSync(args.ids, 'utf8').split('\n').filter(Boolean)) : null
	const recs: TableRecord[] = []
	for (const f of (args.in ?? 'data/tables.jsonl').split(','))
		for await (const l of createInterface({ input: createReadStream(f) })) {
			if (!l) continue
			if (ids) { const m = /"id":"([^"]+)"/.exec(l.slice(0, 300)); if (m && !ids.has(m[1])) continue }
			const r = JSON.parse(l) as TableRecord
			if (done.has(r.id) || (ids && !ids.has(r.id))) continue
			recs.push(r)
		}
	if (args.ids) {
		const order = new Map(readFileSync(args.ids, 'utf8').split('\n').filter(Boolean).map((id, i) => [id, i]))
		recs.sort((a, b) => order.get(a.id)! - order.get(b.id)!)
	}
	const todo = args.limit ? recs.slice(0, Number(args.limit)) : recs
	console.log(`${NAME}: ${todo.length} to label (${done.size} done), spend so far ${spendLogged(`label:${NAME}`).toFixed(3)}`)
	let n = 0, ok = 0, failed = 0, cost = spendLogged(`label:${NAME}`)
	const reasoning = MODEL.includes('gpt-oss') ? { effort: args.effort ?? 'low' } : undefined
	await pool(todo, CONC, async (rec) => {
		if (cost >= BUDGET) return
		const grid = gridOf(rec)
		if (!grid) return
		const user = renderGrid(grid)
		let error = ''
		let result: any = null
		let spent = 0
		let usage = { in: 0, out: 0 }
		for (let attempt = 0; attempt < 2 && !result; attempt++) {
			try {
				const r = await chat({ model: MODEL, system: SYSTEM, user, purpose: `label:${NAME}`, json: true, maxTokens: 12000, reasoning, extra: { provider: { require_parameters: true, ...(args.sort ? { sort: args.sort } : {}) } } })
				spent += r.cost
				usage = { in: usage.in + r.promptTokens, out: usage.out + r.completionTokens }
				const x = parseJson(r.text)
				const err = validate(x, grid)
				if (err) error = err
				else result = x
			} catch (e) { error = String(e).slice(0, 300) }
		}
		cost += spent
		n++
		if (result) ok++
		else failed++
		appendJsonl(OUT, [{ id: rec.id, model: MODEL, ok: !!result, ...(result ? { labels: result } : { error }), cost: spent, usage }])
		if (n % 200 === 0) console.log(`${NAME}: ${n} done, ${ok} ok, ${failed} failed, $${cost.toFixed(3)}`)
	})
	console.log(`${NAME}: finished ${n}, ${ok} ok, ${failed} failed, $${cost.toFixed(3)}; account usage ${JSON.stringify(await accountUsage())}`)
}

if (import.meta.url === `file://${process.argv[1]}`) await main()
