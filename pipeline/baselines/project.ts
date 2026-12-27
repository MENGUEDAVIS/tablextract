import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { expand, parseTables } from '../../src/html.ts'
import { readJsonl } from '../lib.ts'
import type { TableRecord } from '../../src/types.ts'

// LLM cost projection from the pilot runs in reports/raw/baselines/<model>/.
// Per model: input tokens = (pilot input tokens / pilot HTML chars) x HTML chars; output tokens (incl. reasoning)
// = a + b x J, least squares over the pilot tables, where J approximates the size of the expected JSON
// (for every body slot: value text + its column header text + 6). Prices are OpenRouter list prices.
//   node pipeline/baselines/project.ts --models a/b,c/d [--pilot data/baselines/pilot-ids.txt]
// Writes data/baselines/projection.json (read by report.py).

const args = process.argv.slice(2)
const arg = (k: string, d?: string) => {
	const i = args.indexOf(k)
	return i >= 0 ? args[i + 1] : d
}
const models = (arg('--models') ?? '').split(',').filter(Boolean)
const pilotIds = readFileSync(arg('--pilot', 'data/baselines/pilot-ids.txt')!, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean)
const toolDir = (m: string) => m.replace(/\//g, '_').replace(/[^A-Za-z0-9._-]/g, '-')

type Stats = { html: number; json: number }
function stats(html: string): Stats {
	const g = parseTables(html).find((g) => g.depth === 0)
	if (!g) return { html: html.length, json: 0 }
	const m = expand(g).map((r) => r.map((c) => (c ? c.text : '')))
	let json = 0
	for (let r = 1; r < m.length; r++) for (let c = 0; c < m[r].length; c++) if (m[r][c]) json += m[r][c].length + (m[0][c]?.length ?? 0) + 6
	return { html: html.length, json }
}

// reservoir sample of n records with a given filter, streamed (sec.jsonl is large)
async function sample(path: string, n: number, keep: (r: TableRecord) => boolean, seed = 7): Promise<TableRecord[]> {
	let s = seed
	const rand = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648)
	const out: TableRecord[] = []
	let seen = 0
	const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
	for await (const line of rl) {
		if (!line) continue
		const r = JSON.parse(line) as TableRecord
		if (!r.html || !keep(r)) continue
		seen++
		if (out.length < n) out.push(r)
		else {
			const j = Math.floor(rand() * seen)
			if (j < n) out[j] = r
		}
	}
	return out
}

const prices = new Map<string, [number, number]>()
for (const m of ((await (await fetch('https://openrouter.ai/api/v1/models')).json()) as any).data) prices.set(m.id, [Number(m.pricing.prompt), Number(m.pricing.completion)])

const rescuer = readJsonl<TableRecord>('data/bench/rescuer.jsonl')
const byId = new Map(rescuer.map((r) => [r.id, r]))
const suites: Record<string, { source: string; stats: Stats[] }> = {}
suites['rescuer (30)'] = { source: 'data/bench/rescuer.jsonl', stats: rescuer.map((r) => stats(r.html!)) }
const hitab: Stats[] = []
for await (const line of createInterface({ input: createReadStream('data/raw/hitab.jsonl') })) {
	if (!line) continue
	const r = JSON.parse(line) as TableRecord
	if (r.split === 'test' && r.id.endsWith('-plain')) hitab.push(stats(r.html!))
}
suites['hitab-test plain (538)'] = { source: 'data/raw/hitab.jsonl split=test, -plain', stats: hitab }
if (existsSync('data/test/candidates.jsonl')) {
	suites['candidates (200)'] = { source: 'data/test/candidates.jsonl', stats: readJsonl<TableRecord>('data/test/candidates.jsonl').map((r) => stats(r.html!)) }
} else {
	// proxy for the 200 candidates (not built yet): same source mix as OPENCODE.md A10
	const any = () => true
	const proxy = [
		...(await sample('data/raw/sec.jsonl', 30, any)),
		...(await sample('data/raw/wikipedia.jsonl', 35, any)),
		...(await sample('data/raw/context.jsonl', 115, any)),
		...(await sample('data/raw/layout.jsonl', 20, any)),
	]
	suites['candidates (200, proxy sample)'] = { source: 'random proxy: 30 sec + 35 wikipedia + 115 context + 20 layout from data/raw', stats: proxy.map((r) => stats(r.html!)) }
}

const pilotStats = pilotIds.map((id) => stats(byId.get(id)!.html!))
const result: any = { pilotIds, models: {}, suites: Object.fromEntries(Object.entries(suites).map(([k, v]) => [k, { source: v.source, n: v.stats.length, htmlChars: v.stats.reduce((s, x) => s + x.html, 0), jsonProxy: v.stats.reduce((s, x) => s + x.json, 0) }])) }
for (const model of models) {
	const rows = pilotIds.map((id, i) => {
		const f = `reports/raw/baselines/${toolDir(model)}/${id}.json`
		const o = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null
		return { id, st: pilotStats[i], o }
	}).filter((x) => x.o?.tokens)
	if (!rows.length) continue
	const inRatio = rows.reduce((s, x) => s + x.o.tokens.in, 0) / rows.reduce((s, x) => s + x.st.html, 0)
	// least squares out = a + b*json, clamped to a, b >= 0
	const xs = rows.map((x) => x.st.json), ys = rows.map((x) => x.o.tokens.out)
	const mx = xs.reduce((s, v) => s + v, 0) / xs.length, my = ys.reduce((s, v) => s + v, 0) / ys.length
	let b = xs.reduce((s, v, i) => s + (v - mx) * (ys[i] - my), 0) / Math.max(1e-9, xs.reduce((s, v) => s + (v - mx) ** 2, 0))
	b = Math.max(0, b)
	let a = my - b * mx
	if (a < 0) { a = 0; b = ys.reduce((s, v) => s + v, 0) / Math.max(1, xs.reduce((s, v) => s + v, 0)) }
	const [pin, pout] = prices.get(model) ?? [0, 0]
	const proj: Record<string, number> = {}
	for (const [k, v] of Object.entries(suites)) proj[k] = v.stats.reduce((s, st) => s + Math.min(32000, a + b * st.json) * pout + inRatio * st.html * pin, 0)
	result.models[model] = {
		price: { inPerM: pin * 1e6, outPerM: pout * 1e6 },
		pilot: { tables: rows.length, cost: rows.reduce((s, x) => s + x.o.cost, 0), meanCost: rows.reduce((s, x) => s + x.o.cost, 0) / rows.length, inTokens: rows.reduce((s, x) => s + x.o.tokens.in, 0), outTokens: rows.reduce((s, x) => s + x.o.tokens.out, 0), reasoningTokens: rows.reduce((s, x) => s + x.o.tokens.reasoning, 0), medianMs: rows.map((x) => x.o.ms).sort((p, q) => p - q)[Math.floor(rows.length / 2)] },
		fit: { inTokensPerHtmlChar: inRatio, outFixed: a, outPerJsonChar: b },
		projectedUSD: proj,
	}
}
mkdirSync('data/baselines', { recursive: true })
writeFileSync('data/baselines/projection.json', JSON.stringify(result, null, 2))
for (const [m, v] of Object.entries<any>(result.models)) console.log(m, JSON.stringify(Object.fromEntries(Object.entries<number>(v.projectedUSD).map(([k, c]) => [k, Math.round(c * 100) / 100]))), 'pilot mean', v.pilot.meanCost.toFixed(4))
