import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { parseArgs } from 'node:util'
import { llmIds, loadSuite, type Item } from './suites.ts'
import { convert, parseJson } from './llm-convert.ts'
import { log, pool, RAW, toolDir, writeJson } from './common.ts'

// LLM competitors for Part B via OpenRouter, with the shared baseline prompt (never tuned per model).
// HTML: prompts/baseline-llm.md with the table HTML. PDF: prompts/baseline-llm-pdf.md with the page-image crop
// (pdftoppm, 144 dpi) plus the text extracted from the same region (pdftotext).
// One attempt per table with a 120 s limit (a timeout scores 0); 429 / 5xx / network errors are retried.
// Output: reports/raw/bench/llm/<model>/<id>.json. Night-1 outputs in reports/raw/baselines/<model>/<id>.json
// (same model id, same HTML prompt) are reused and not re-requested.
// Every call is appended to data/logs/openrouter-spend.jsonl with purpose `bench:<model>`; the run stops when the
// bench:* total exceeds --budget or the account total (usage + BYOK) reaches --account-stop.
//   set -a; source ~/.config/cursed-tables/keys.env; set +a
//   node pipeline/bench/llm.ts --suite html --models a/b,c/d [--n 100|all] [--budget 50] [--concurrency 4] [--dry]

const { values: a } = parseArgs({
	options: {
		suite: { type: 'string' },
		models: { type: 'string' },
		n: { type: 'string', default: 'all' },
		ids: { type: 'string' },
		budget: { type: 'string', default: '50' },
		'account-stop': { type: 'string', default: '185' },
		concurrency: { type: 'string', default: '4' },
		timeout: { type: 'string', default: '120' },
		dry: { type: 'boolean', default: false },
	},
})
if (!a.suite || !a.models) {
	console.error('usage: llm.ts --suite <suite> --models a/b,c/d [--n 100|all] [--ids file] [--budget 50] [--concurrency 4] [--dry]')
	process.exit(1)
}

const KEY = process.env.OPENROUTER_API_KEY
const SPEND_LOG = 'data/logs/openrouter-spend.jsonl'
const OUT = `${RAW}/llm`
const NIGHT1 = 'reports/raw/baselines'
const TIMEOUT_S = Number(a.timeout)
const BUDGET = Number(a.budget)
const ACCOUNT_STOP = Number(a['account-stop'])
const PROMPT_HTML = readFileSync('prompts/baseline-llm.md', 'utf8')
const PROMPT_PDF = readFileSync('prompts/baseline-llm-pdf.md', 'utf8')
const BIN = `${process.env.HOME}/.homebrew/bin`
const TMP = process.env.BENCH_TMP ?? '/private/var/folders/qc/wbktfnrj4qv4y5fw_5d75qbm0000gn/T/opencode/bench-crops'

function benchSpend(): number {
	if (!existsSync(SPEND_LOG)) return 0
	return readFileSync(SPEND_LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => String(x.purpose).startsWith('bench:')).reduce((s, x) => s + (x.cost ?? 0), 0)
}

async function accountTotal(): Promise<number> {
	const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${KEY}` } })
	const d = ((await res.json()) as any).data
	return d.usage + (d.byok_usage ?? 0)
}

// PDF input: page crop (bbox in PDF points, top-left origin, 1-based page) as PNG + the region's text.
function pdfInput(it: Item): { image: string; text: string } {
	const p = it.pdf!
	mkdirSync(TMP, { recursive: true })
	const dpi = 144
	const pad = 8
	const args = ['-f', String(p.page), '-l', String(p.page)]
	let crop: string[] = []
	let textCrop: string[] = []
	if (p.bbox && p.bbox.length === 4) {
		const [x0, y0, x1, y1] = p.bbox
		const X = Math.max(0, x0 - pad), Y = Math.max(0, y0 - pad), W = x1 - x0 + 2 * pad, H = y1 - y0 + 2 * pad
		const s = dpi / 72
		crop = ['-x', String(Math.round(X * s)), '-y', String(Math.round(Y * s)), '-W', String(Math.round(W * s)), '-H', String(Math.round(H * s))]
		textCrop = ['-x', String(Math.round(X)), '-y', String(Math.round(Y)), '-W', String(Math.round(W)), '-H', String(Math.round(H))]
	}
	const base = `${TMP}/${it.id}`
	execFileSync(`${BIN}/pdftoppm`, [...args, '-r', String(dpi), ...crop, '-png', '-singlefile', p.file, base], { timeout: 60000 })
	const image = readFileSync(`${base}.png`).toString('base64')
	rmSync(`${base}.png`, { force: true })
	const text = execFileSync(`${BIN}/pdftotext`, [...args, ...textCrop, '-layout', p.file, '-'], { timeout: 60000 }).toString('utf8')
	return { image, text }
}

type Result = { text: string; cost: number; reported: number; promptTokens: number; completionTokens: number; reasoningTokens: number; ms: number; provider?: string }

let PRICES: Map<string, [number, number]> | null = null
async function prices() {
	if (PRICES) return PRICES
	const j = (await (await fetch('https://openrouter.ai/api/v1/models')).json()) as any
	PRICES = new Map(j.data.map((m: any) => [m.id, [Number(m.pricing?.prompt ?? 0), Number(m.pricing?.completion ?? 0)]]))
	return PRICES
}

class Timeout extends Error {}

async function request(model: string, content: unknown): Promise<Result> {
	const body = { model, messages: [{ role: 'user', content }], temperature: 0, max_tokens: 32000, usage: { include: true }, response_format: { type: 'json_object' } }
	let last: unknown
	for (let attempt = 0; attempt < 4; attempt++) {
		const t0 = Date.now()
		let res: Response
		try {
			res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'x-title': 'cursed-tables' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(TIMEOUT_S * 1000),
			})
		} catch (e) {
			if ((e as Error).name === 'TimeoutError') throw new Timeout(`timeout after ${TIMEOUT_S}s`)
			last = e
			await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt))
			continue
		}
		let text: string
		try { text = await res.text() } catch (e) {
			if ((e as Error).name === 'TimeoutError') throw new Timeout(`timeout after ${TIMEOUT_S}s`)
			throw e
		}
		let j: any
		try { j = JSON.parse(text) } catch { last = new Error(`bad body ${res.status}: ${text.slice(0, 200)}`); await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt)); continue }
		if (res.status === 429 || res.status >= 500 || (j.error && !j.choices)) {
			last = new Error(`HTTP ${res.status}: ${JSON.stringify(j.error ?? j).slice(0, 300)}`)
			if ([400, 401, 402, 403].includes(res.status)) break
			await new Promise((r) => setTimeout(r, 3000 * 2 ** attempt))
			continue
		}
		const u = j.usage ?? {}
		const reported = Number(u.cost ?? 0) + Number(u.cost_details?.upstream_inference_cost ?? 0)
		const pt = u.prompt_tokens ?? 0, ct = u.completion_tokens ?? 0
		const p = (await prices()).get(model)
		const cost = reported > 0 || !p ? reported : pt * p[0] + ct * p[1]
		return { text: j.choices?.[0]?.message?.content ?? '', cost, reported, promptTokens: pt, completionTokens: ct, reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0, ms: Date.now() - t0, provider: j.provider }
	}
	throw last
}

function logSpend(model: string, cost: number, inTok: number, outTok: number, note?: string) {
	mkdirSync('data/logs', { recursive: true })
	appendFileSync(SPEND_LOG, JSON.stringify({ t: new Date().toISOString(), model, purpose: `bench:${model}`, cost, in: inTok, out: outTok, ...(note ? { note } : {}) }) + '\n')
}

// Night-1 output for the same model id and the same (HTML) prompt, if any.
function night1(model: string, id: string): string | null {
	const f = `${NIGHT1}/${toolDir(model)}/${id}.json`
	return existsSync(f) ? f : null
}

const items = await loadSuite(a.suite)
const byId = new Map(items.map((x) => [x.id, x]))
const models = a.models.split(',').map((s) => s.trim()).filter(Boolean)
let ids = a.ids ? readFileSync(a.ids, 'utf8').split('\n').map((s) => s.trim()).filter((s) => byId.has(s)) : llmIds(a.suite, items, a.n === 'all' ? 'all' : Number(a.n))
// table-major order, so a budget stop leaves every model on the same tables
const jobs = ids.flatMap((id) =>
	models.filter((model) => !existsSync(`${OUT}/${toolDir(model)}/${id}.json`) && !(byId.get(id)!.format === 'html' && night1(model, id))).map((model) => ({ model, it: byId.get(id)! })),
)
const reused = models.reduce((s, m) => s + ids.filter((id) => byId.get(id)!.format === 'html' && night1(m, id) && !existsSync(`${OUT}/${toolDir(m)}/${id}.json`)).length, 0)
log(`${a.suite}: ${ids.length} tables x ${models.length} models; ${reused} night-1 outputs reused; ${jobs.length} calls to make; bench spend so far $${benchSpend().toFixed(3)} of $${BUDGET}`)
if (a.dry || !jobs.length) process.exit(0)
if (!KEY) throw new Error('OPENROUTER_API_KEY not set')
const acct = await accountTotal()
log(`account total $${acct.toFixed(2)} (stop at $${ACCOUNT_STOP})`)
if (acct >= ACCOUNT_STOP) process.exit(2)

let stopped = false
let n = 0
await pool(jobs, Number(a.concurrency), async ({ model, it }) => {
	if (stopped) return
	const spent = benchSpend()
	if (spent > BUDGET) { stopped = true; log(`bench budget reached ($${spent.toFixed(2)} > $${BUDGET}); stopping`); return }
	if (++n % 25 === 0 && (await accountTotal()) >= ACCOUNT_STOP) { stopped = true; log('account stop reached; stopping'); return }
	const dir = `${OUT}/${toolDir(model)}`
	const base = { id: it.id, tool: model, suite: it.suite, prompt: it.format === 'pdf' ? 'baseline-llm-pdf.md' : 'baseline-llm.md' }
	let content: unknown
	try {
		if (it.format === 'pdf') {
			const { image, text } = pdfInput(it)
			content = [{ type: 'text', text: PROMPT_PDF.split('{{TABLE_TEXT}}').join(text) }, { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }]
		} else content = PROMPT_HTML.split('{{TABLE_HTML}}').join(it.html!)
	} catch (e) {
		writeJson(`${dir}/${it.id}.json`, { ...base, records: [], error: `input failed: ${String((e as Error).message).slice(0, 300)}`, ms: null, cost: 0, raw: null })
		return
	}
	const t0 = Date.now()
	let res: Result
	try {
		res = await request(model, content)
	} catch (e) {
		const timedOut = e instanceof Timeout
		// an aborted request may still be billed: book a worst case of 32k output tokens so the budget is never under-counted
		if (timedOut) { const p = (await prices()).get(model); if (p) logSpend(model, 32000 * p[1], 0, 0, 'timeout-worst-case') }
		writeJson(`${dir}/${it.id}.json`, { ...base, records: [], error: timedOut ? `timeout after ${TIMEOUT_S}s` : `request failed: ${String((e as Error).message ?? e).slice(0, 500)}`, timedOut, ms: Date.now() - t0, cost: 0, raw: null })
		log(`${model} ${it.id} ${timedOut ? 'TIMEOUT' : 'request failed'}`)
		return
	}
	logSpend(model, res.cost, res.promptTokens, res.completionTokens, res.reported > 0 ? undefined : 'listed-price-estimate')
	let parsed: any = null
	let records: any[] = []
	let kind: string | null = null
	let error: string | null = null
	try {
		parsed = parseJson(res.text)
		const c = convert(parsed)
		records = c.records
		kind = c.kind
	} catch (e) {
		error = `invalid output: ${String((e as Error).message).slice(0, 300)}${res.text ? '' : ' (empty response)'}`
	}
	const raw = JSON.stringify(parsed ?? res.text)
	writeJson(`${dir}/${it.id}.json`, { ...base, records, kind, error, timedOut: false, ms: res.ms, cost: res.cost, costSource: res.reported > 0 ? 'openrouter' : 'listed-price-estimate', tokens: { in: res.promptTokens, out: res.completionTokens, reasoning: res.reasoningTokens }, provider: res.provider, raw: raw.length > 200_000 ? { truncated: true, json: raw.slice(0, 200_000) } : (parsed ?? res.text) })
	log(`${model} ${it.id} $${res.cost.toFixed(4)} ${res.ms}ms recs=${records.length}${error ? ' ERROR ' + error.slice(0, 60) : ''}`)
})
log(`done; bench spend now $${benchSpend().toFixed(3)}`)

