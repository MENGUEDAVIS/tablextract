import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { sleep } from './lib.ts'

// Context.dev client. Reads CONTEXT_API_KEY from the environment (never logged).
// Every call appends {t, op, credits} to data/logs/context-credits.jsonl so spend can be totalled.

const KEY = process.env.CONTEXT_API_KEY
const LOG = 'data/logs/context-credits.jsonl'
export const CONTEXT_BUDGET = 20780 // cumulative cap: night 1 used 5,780, night 2 may use 15,000 more

export function creditsUsed(): number {
	if (!existsSync(LOG)) return 0
	return readFileSync(LOG, 'utf8').split('\n').filter(Boolean).reduce((s, l) => s + (JSON.parse(l).credits ?? 0), 0)
}

let used = creditsUsed()
export const spent = () => used

function log(op: string, credits: number, extra: Record<string, unknown> = {}) {
	used += credits
	mkdirSync('data/logs', { recursive: true })
	appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), op, credits, ...extra }) + '\n')
}

async function call(op: string, url: string, init: RequestInit, cap: number): Promise<any> {
	if (!KEY) throw new Error('CONTEXT_API_KEY not set')
	if (used >= cap) throw new Error(`context credit cap ${cap} reached (${used})`)
	for (let a = 0; a < 4; a++) {
		let res: Response
		try {
			res = await fetch(url, { ...init, signal: AbortSignal.timeout(90000), headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...(init.headers ?? {}) } })
		} catch (e) {
			await sleep(2000 * 2 ** a)
			continue
		}
		const credits = Number(res.headers.get('x-credits-used') ?? 0)
		if (res.status === 429 || res.status >= 500 || res.status === 408) {
			log(op, credits, { status: res.status })
			const ra = Number(res.headers.get('retry-after'))
			await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 2000 * 2 ** a)
			continue
		}
		const text = await res.text()
		let body: any
		try { body = JSON.parse(text) } catch { body = { raw: text.slice(0, 500) } }
		const c = credits || body?.key_metadata?.credits_consumed || 0
		log(op, c, { status: res.status })
		if (res.status !== 200) throw new Error(`context ${op} HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`)
		return body
	}
	throw new Error(`context ${op} failed after retries`)
}

// Rendered DOM, filtered to the given selectors (default: tables only).
export async function scrapeHtml(url: string, opts: { selectors?: string[]; cap?: number } = {}): Promise<string> {
	const sel = (opts.selectors ?? ['table']).map((s) => `&includeSelectors=${encodeURIComponent(s)}`).join('')
	const body = await call('scrape-html', `https://api.context.dev/v1/web/scrape/html?url=${encodeURIComponent(url)}${sel}`, { method: 'GET' }, opts.cap ?? CONTEXT_BUDGET)
	return typeof body.html === 'string' ? body.html : body.html?.data ?? ''
}

// Raw response bytes (for JSON endpoints and PDFs).
export async function scrapeBytes(url: string, cap = CONTEXT_BUDGET): Promise<{ contentType: string; data: Buffer } | null> {
	const body = await call('scrape-bytes', 'https://api.context.dev/v1/web/scrape', { method: 'POST', body: JSON.stringify({ url, formats: { bytes: true } }) }, cap)
	const d = body.bytes?.data
	if (!body.bytes?.success || !d) return null
	return { contentType: d.contentType, data: Buffer.from(d.base64, 'base64') }
}

export type SearchHit = { url: string; title?: string; description?: string }

export async function search(query: string, numResults = 20, cap = CONTEXT_BUDGET): Promise<SearchHit[]> {
	const body = await call('search', 'https://api.context.dev/v1/web/search', { method: 'POST', body: JSON.stringify({ query, numResults }) }, cap)
	const results = body.results ?? body.data ?? body.web ?? []
	return results.map((r: any) => ({ url: r.url ?? r.link, title: r.title, description: r.description ?? r.snippet })).filter((r: SearchHit) => r.url)
}
