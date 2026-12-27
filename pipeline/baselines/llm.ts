import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { chat } from '../openrouter.ts'
import { pool, readJsonl } from '../lib.ts'
import type { TableRecord } from '../../src/types.ts'

// LLM competitors via OpenRouter with prompts/baseline-llm.md (temperature 0, JSON mode, 32k output tokens).
// Writes reports/raw/baselines/<provider>_<model>/<id>.json; every call is logged by chat() with purpose
// `baseline:<model>`, and the run stops as soon as the logged baseline:* spend exceeds --budget.
//   node pipeline/baselines/llm.ts --in data/bench/rescuer.jsonl --models a/b,c/d [--ids f] [--limit N] [--split test] [--budget 2] [--concurrency 4] [--timeout 600]
//   node pipeline/baselines/llm.ts --reconvert --models a/b,c/d   (rebuild records from stored raw output, no API calls)

const { values: a } = parseArgs({
	options: {
		in: { type: 'string' },
		models: { type: 'string' },
		ids: { type: 'string' },
		limit: { type: 'string' },
		split: { type: 'string' },
		budget: { type: 'string', default: '2' },
		concurrency: { type: 'string', default: '4' },
		timeout: { type: 'string', default: '600' },
		reconvert: { type: 'boolean', default: false },
	},
})
if (!a.models || (!a.in && !a.reconvert)) {
	console.error('usage: llm.ts --in <jsonl> --models <id,id> [--ids file] [--limit N] [--split test] [--budget USD] [--concurrency N] [--timeout s] | --reconvert --models <id,id>')
	process.exit(1)
}

const LOG = 'data/logs/openrouter-spend.jsonl'
const OUT = 'reports/raw/baselines'
const RAW_LIMIT = 50_000
const PROMPT = readFileSync('prompts/baseline-llm.md', 'utf8')
const budget = Number(a.budget)

const toolDir = (model: string) => model.replace(/\//g, '_').replace(/[^A-Za-z0-9._-]/g, '-')

function baselineSpend(): number {
	if (!existsSync(LOG)) return 0
	return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => String(x.purpose).startsWith('baseline:')).reduce((s, x) => s + (x.cost ?? 0), 0)
}

type Entry = { path: string[]; value: string }

const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cleanPath = (parts: string[]): string[] => {
	const out: string[] = []
	for (const p of parts.map(clean)) if (p && out[out.length - 1] !== p) out.push(p)
	return out
}

function parseJson(text: string): any {
	const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
	return JSON.parse(t)
}

// prompt format -> canonical records: section labels become {_section} entries, cell keys split on " > "
function convert(out: any): Entry[][] {
	// tolerate a top-level array: [{kind, records}] or a bare list of records
	if (Array.isArray(out)) out = out.some((x) => x && typeof x === 'object' && 'records' in x) ? { kind: 'data', records: out.flatMap((x) => (Array.isArray(x?.records) ? x.records : [])) } : { kind: 'data', records: out }
	if (!out || typeof out !== 'object') throw new Error('output is not a JSON object')
	if (out.kind === 'layout') return []
	if (!Array.isArray(out.records)) throw new Error('output has no records array')
	const records: Entry[][] = []
	for (const r of out.records) {
		if (!r || typeof r !== 'object') continue
		const rec: Entry[] = []
		for (const s of Array.isArray(r.path) ? r.path : []) if (clean(s)) rec.push({ path: ['_section'], value: clean(s) })
		const cells = r.cells && typeof r.cells === 'object' ? r.cells : {}
		for (const [k, v] of Object.entries(cells)) {
			const value = clean(typeof v === 'object' && v !== null ? JSON.stringify(v) : v)
			if (value) rec.push({ path: k === '' ? [] : cleanPath(k.split(' > ')), value })
		}
		if (rec.length) records.push(rec)
	}
	return records
}

function truncate(raw: unknown) {
	const s = JSON.stringify(raw)
	return s && s.length > RAW_LIMIT ? { truncated: true, json: s.slice(0, RAW_LIMIT) } : raw
}

function write(dir: string, obj: Record<string, unknown>) {
	mkdirSync(dir, { recursive: true })
	const f = `${dir}/${obj.id}.json`
	writeFileSync(f + '.tmp', JSON.stringify(obj))
	renameSync(f + '.tmp', f)
}

if (a.reconvert) {
	// rebuild records from the stored raw output (no API calls), e.g. after a converter fix
	for (const model of (a.models ?? '').split(',').filter(Boolean)) {
		const dir = `${OUT}/${toolDir(model)}`
		if (!existsSync(dir)) continue
		for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
			const o = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'))
			if (o.raw == null || o.raw?.truncated || (o.error && !String(o.error).startsWith('invalid output'))) continue
			try {
				o.records = convert(typeof o.raw === 'string' ? parseJson(o.raw) : o.raw)
				o.error = null
			} catch (e) {
				o.records = []
				o.error = `invalid output: ${String((e as Error).message).slice(0, 300)}`
			}
			writeFileSync(`${dir}/${f}`, JSON.stringify(o))
		}
	}
	process.exit(0)
}
// BYOK routes (e.g. Anthropic) report usage.cost 0 to chat(): the real charge lands on the provider key.
// Estimate it from the listed price and append a correction line to the spend log so the budget stays honest.
const PRICES = new Map<string, [number, number]>()
{
	const j = (await (await fetch('https://openrouter.ai/api/v1/models')).json()) as any
	for (const m of j.data) PRICES.set(m.id, [Number(m.pricing?.prompt ?? 0), Number(m.pricing?.completion ?? 0)])
}
function costOf(model: string, reported: number, inTok: number, outTok: number): { cost: number; costSource: string } {
	if (reported > 0) return { cost: reported, costSource: 'openrouter' }
	const p = PRICES.get(model)
	if (!p || inTok + outTok === 0) return { cost: reported, costSource: 'openrouter' }
	const cost = inTok * p[0] + outTok * p[1]
	appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), model, purpose: `baseline:${model}`, cost, in: 0, out: 0, note: 'byok-upstream-estimate' }) + '\n')
	return { cost, costSource: 'listed-price-estimate (BYOK)' }
}

let recs = readJsonl<TableRecord>(a.in).filter((r) => r.html && (!a.split || r.split === a.split))
if (a.ids) {
	const want = new Set(readFileSync(a.ids, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean))
	recs = recs.filter((r) => want.has(r.id))
}
if (a.limit) recs = recs.slice(0, Number(a.limit))
const models = a.models.split(',').map((s) => s.trim()).filter(Boolean)
const jobs = models.flatMap((model) => recs.filter((r) => !existsSync(`${OUT}/${toolDir(model)}/${r.id}.json`)).map((r) => ({ model, r })))
console.log(`${recs.length} tables x ${models.length} models, ${jobs.length} calls to make; baseline spend so far $${baselineSpend().toFixed(4)} of $${budget}`)

let stopped = false
let done = 0
await pool(jobs, Number(a.concurrency), async ({ model, r }) => {
	if (stopped) return
	const spent = baselineSpend()
	if (spent > budget) {
		stopped = true
		console.error(`budget exceeded: logged baseline:* spend $${spent.toFixed(4)} > $${budget}; stopping`)
		return
	}
	const dir = `${OUT}/${toolDir(model)}`
	const t0 = Date.now()
	const base = { id: r.id, tool: model }
	let res
	try {
		res = await chat({ model, user: PROMPT.split('{{TABLE_HTML}}').join(r.html!), purpose: `baseline:${model}`, json: true, maxTokens: 32000, timeoutMs: Number(a.timeout) * 1000 })
	} catch (e) {
		write(dir, { ...base, records: [], error: `request failed: ${String((e as Error).message ?? e).slice(0, 500)}`, ms: Date.now() - t0, wallMs: Date.now() - t0, cost: 0, raw: null })
		console.log(`${model} ${r.id} request failed`)
		return
	}
	const { cost, costSource } = costOf(model, res.cost, res.promptTokens, res.completionTokens)
	const meta = { ms: res.ms, wallMs: Date.now() - t0, cost, costSource, tokens: { in: res.promptTokens, out: res.completionTokens, reasoning: res.reasoningTokens }, provider: res.provider }
	let parsed: any = null
	let records: Entry[][] = []
	let error: string | null = null
	try {
		parsed = parseJson(res.text)
		records = convert(parsed)
	} catch (e) {
		error = `invalid output: ${String((e as Error).message).slice(0, 300)}${res.text ? '' : ' (empty response)'}`
	}
	write(dir, { ...base, records, error, ...meta, raw: truncate(parsed ?? res.text) })
	done++
	console.log(`${model} ${r.id} $${cost.toFixed(5)} ${res.ms}ms in=${res.promptTokens} out=${res.completionTokens} (reasoning ${res.reasoningTokens}) recs=${records.length}${error ? ' ERROR ' + error.slice(0, 80) : ''}`)
})
console.log(`done ${done} calls; baseline spend now $${baselineSpend().toFixed(4)}`)
