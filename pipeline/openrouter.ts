import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { sleep } from './lib.ts'

// OpenRouter chat client. Reads OPENROUTER_API_KEY from the environment (never logged).
// Every call appends {t, model, purpose, cost, tokens} to data/logs/openrouter-spend.jsonl.

const KEY = process.env.OPENROUTER_API_KEY
const LOG = 'data/logs/openrouter-spend.jsonl'

export function spendLogged(purpose?: string): number {
	if (!existsSync(LOG)) return 0
	return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => !purpose || x.purpose === purpose).reduce((s, x) => s + (x.cost ?? 0), 0)
}

export async function accountUsage(): Promise<{ usage: number; limit: number | null }> {
	const res = await fetch('https://openrouter.ai/api/v1/key', { headers: { authorization: `Bearer ${KEY}` } })
	const j = (await res.json()) as any
	return { usage: j.data.usage, limit: j.data.limit }
}

// USD per token (prompt, completion) from the OpenRouter model list, used only when a provider reports cost 0
const PRICES: Record<string, [number, number]> = {
	'openai/gpt-oss-120b': [0.09e-6, 0.36e-6],
	'qwen/qwen3-235b-a22b-2507': [0.14e-6, 0.8e-6],
}

export type ChatResult = { text: string; cost: number; promptTokens: number; completionTokens: number; reasoningTokens: number; ms: number; provider?: string }

export async function chat(opts: {
	model: string
	system?: string
	user: string
	images?: string[] // data: URLs sent after the text
	noTemperature?: boolean
	purpose: string
	json?: boolean
	maxTokens?: number
	reasoning?: Record<string, unknown>
	timeoutMs?: number
	extra?: Record<string, unknown>
}): Promise<ChatResult> {
	if (!KEY) throw new Error('OPENROUTER_API_KEY not set')
	const body: Record<string, unknown> = {
		model: opts.model,
		messages: [...(opts.system ? [{ role: 'system', content: opts.system }] : []), { role: 'user', content: opts.images?.length ? [{ type: 'text', text: opts.user }, ...opts.images.map((url) => ({ type: 'image_url', image_url: { url } }))] : opts.user }],
		...(opts.noTemperature ? {} : { temperature: 0 }),
		max_tokens: opts.maxTokens ?? 8000,
		usage: { include: true },
		...(opts.json ? { response_format: { type: 'json_object' } } : {}),
		...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
		...(opts.extra ?? {}),
	}
	let lastErr: unknown
	for (let a = 0; a < 4; a++) {
		const t0 = Date.now()
		let res: Response
		try {
			res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
				method: 'POST',
				headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', 'x-title': 'cursed-tables' },
				body: JSON.stringify(body),
				signal: AbortSignal.timeout(opts.timeoutMs ?? 300000),
			})
		} catch (e) { lastErr = e; await sleep(2000 * 2 ** a); continue }
		const text = await res.text()
		let j: any
		try { j = JSON.parse(text) } catch { lastErr = new Error(`bad body ${res.status}: ${text.slice(0, 200)}`); await sleep(2000 * 2 ** a); continue }
		if (res.status === 429 || res.status >= 500 || j.error?.code === 429 || (j.error && !j.choices)) {
			lastErr = new Error(`HTTP ${res.status}: ${JSON.stringify(j.error ?? j).slice(0, 300)}`)
			if (res.status === 400 || res.status === 402 || res.status === 403) break
			await sleep(3000 * 2 ** a)
			continue
		}
		const u = j.usage ?? {}
		const listed = PRICES[opts.model]
		// BYOK providers on this account: OpenRouter's own `cost` is 0 and the provider bill is in upstream_inference_cost
		const reported = Number(u.cost ?? 0) + Number(u.cost_details?.upstream_inference_cost ?? 0)
		const r: ChatResult = {
			text: j.choices?.[0]?.message?.content ?? '',
			// some providers report cost 0; fall back to the listed price so the budget is never under-counted
			cost: reported > 0 || !listed ? reported : (u.prompt_tokens ?? 0) * listed[0] + (u.completion_tokens ?? 0) * listed[1],
			promptTokens: u.prompt_tokens ?? 0,
			completionTokens: u.completion_tokens ?? 0,
			reasoningTokens: u.completion_tokens_details?.reasoning_tokens ?? 0,
			ms: Date.now() - t0,
			provider: j.provider,
		}
		mkdirSync('data/logs', { recursive: true })
		appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), model: opts.model, purpose: opts.purpose, cost: r.cost, in: r.promptTokens, out: r.completionTokens }) + '\n')
		return r
	}
	throw lastErr
}
