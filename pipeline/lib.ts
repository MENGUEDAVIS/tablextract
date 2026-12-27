import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname } from 'node:path'
import { parseTables } from '../src/html.ts'
import type { Grid, TableRecord } from '../src/types.ts'

// Shared helpers for the data collectors. Tables are cut out of pages as raw `<table>…</table>` substrings
// (same tokenisation rules as src/html.ts: comments and raw-text elements are skipped), and every cut is
// re-parsed with parseTables so the shipped parser stays the only thing that builds grids.

export const CONTACT = 'aadithyanr@users.noreply.github.com'
export const UA = `cursed-tables research (${CONTACT})`

const RAW_TEXT = new Set(['script', 'style', 'textarea', 'template', 'noscript', 'svg', 'math', 'iframe', 'select'])

export type TableSlice = { html: string; depth: number; start: number }

export function sliceTables(html: string): TableSlice[] {
	const lower = html.toLowerCase()
	const out: TableSlice[] = []
	const open: { start: number; depth: number }[] = []
	let i = 0
	const n = html.length
	while (i < n) {
		const lt = html.indexOf('<', i)
		if (lt < 0) break
		i = lt
		if (html.startsWith('<!--', i)) {
			const end = html.indexOf('-->', i + 4)
			i = end < 0 ? n : end + 3
			continue
		}
		const closing = html[i + 1] === '/'
		const m = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(html.slice(closing ? i + 2 : i + 1, i + 40))
		if (!m) { i++; continue }
		const name = m[0].toLowerCase()
		const end = html.indexOf('>', i)
		if (end < 0) break
		if (!closing && RAW_TEXT.has(name) && html[end - 1] !== '/') {
			const close = lower.indexOf(`</${name}`, end)
			i = close < 0 ? n : (html.indexOf('>', close) + 1 || n)
			continue
		}
		if (name === 'table') {
			if (!closing) open.push({ start: i, depth: open.length })
			else if (open.length) {
				const t = open.pop()!
				out.push({ html: html.slice(t.start, end + 1), depth: t.depth, start: t.start })
			}
		}
		i = end + 1
	}
	while (open.length) {
		const t = open.pop()!
		out.push({ html: html.slice(t.start) + '</table>', depth: t.depth, start: t.start })
	}
	return out.sort((a, b) => a.start - b.start)
}

export type PageTable = { html: string; grid: Grid; depth: number; index: number }

// Every table on a page with its own grid (the depth-0 grid of its own slice).
export function pageTables(html: string): PageTable[] {
	const out: PageTable[] = []
	sliceTables(html).forEach((s, index) => {
		try {
			const grid = parseTables(s.html).find((g) => g.depth === 0)
			if (grid) out.push({ html: s.html, grid, depth: s.depth, index })
		} catch {}
	})
	return out
}

export const bigEnough = (g: Grid) => g.nRows >= 2 && g.nCols >= 2

export const isNumericText = (t: string) => {
	const core = t.trim().replace(/^[(\[]|[)\]]$/g, '').replace(/[$€£¥%,\s\u00a0+\-−–]/g, '')
	return core.length > 0 && /^\d+(?:\.\d+)?$/.test(core)
}
export const numericCells = (g: Grid) => g.cells.filter((c) => isNumericText(c.text)).length

export const hash = (s: string, n = 12) => createHash('sha1').update(s).digest('hex').slice(0, n)

// JSON.stringify leaves U+2028/U+2029 raw, and node:readline splits lines on them: escape them in every JSONL line.
export const jsonLine = (x: unknown) => JSON.stringify(x).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function appendJsonl(path: string, rows: unknown[]) {
	if (!rows.length) return
	mkdirSync(dirname(path), { recursive: true })
	appendFileSync(path, rows.map(jsonLine).join('\n') + '\n')
}

export function readJsonl<T = any>(path: string): T[] {
	if (!existsSync(path)) return []
	return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// Token-bucket style limiter: at most `perSecond` starts per second.
export function limiter(perSecond: number) {
	let next = 0
	return async () => {
		const now = Date.now()
		const at = Math.max(now, next)
		next = at + 1000 / perSecond
		if (at > now) await sleep(at - now)
	}
}

export async function fetchText(url: string, init: RequestInit & { retries?: number; timeoutMs?: number } = {}): Promise<{ status: number; text: string; type: string }> {
	const retries = init.retries ?? 3
	let last: unknown
	for (let a = 0; a <= retries; a++) {
		try {
			const res = await fetch(url, { ...init, signal: AbortSignal.timeout(init.timeoutMs ?? 30000), headers: { 'user-agent': UA, ...(init.headers ?? {}) } })
			if (res.status === 429 || res.status >= 500) {
				last = new Error(`HTTP ${res.status}`)
				const ra = Number(res.headers.get('retry-after'))
				await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) * 1000 : 1000 * 2 ** a)
				continue
			}
			return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? '' }
		} catch (e) {
			last = e
			await sleep(500 * 2 ** a)
		}
	}
	throw last
}

export async function pool<T>(items: T[], concurrency: number, fn: (x: T, i: number) => Promise<void>) {
	let i = 0
	await Promise.all(Array.from({ length: concurrency }, async () => {
		while (i < items.length) {
			const k = i++
			try { await fn(items[k], k) } catch (e) { console.error('pool error', String(e).slice(0, 200)) }
		}
	}))
}

export const domainOf = (url: string) => {
	try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase() } catch { return null }
}

export function record(p: Omit<TableRecord, 'split'> & { split?: TableRecord['split'] }): TableRecord {
	return { split: 'train', ...p } as TableRecord
}
