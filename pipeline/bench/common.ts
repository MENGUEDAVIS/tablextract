import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

// Shared helpers for the Part B benchmark (pipeline/bench/*).

export const SEED = 'bench-2026-12-24'
export const RAW = 'reports/raw/bench'
// dry runs can point gold elsewhere (BENCH_GOLD_DIR) so stand-in labels never land in the real gold directory
export const GOLD_DIR = process.env.BENCH_GOLD_DIR ?? 'data/bench/gold'
export const SAMPLES_DIR = 'data/bench/samples'

export type Entry = { path: string[]; value: string }
export type Canon = Entry[][]

// One scored output of one tool on one table (canonical form of docs/output-spec.md plus metadata).
export type ToolOutput = {
	id: string
	tool: string
	records: Canon
	error: string | null
	ms?: number | null
	timedOut?: boolean
	cost?: number
	kind?: 'data' | 'layout'
	roles?: { rows: (string | null)[]; cols: (string | null)[] } // tools that expose row / column roles (ours)
	grid?: unknown // tools that expose a cell grid (structure metric)
	canonOrientation?: 'rows' // toCanonical's flag for rows-orientation output (ours)
}

export const sha = (s: string, n = 12) => createHash('sha1').update(s).digest('hex').slice(0, n)

// Fixed seeded subset: the n ids with the smallest sha1(SEED + id). Independent of input order and of tool outputs.
export function seededSubset(ids: string[], n: number, salt = ''): string[] {
	return [...ids].sort((a, b) => (sha(SEED + salt + a, 16) < sha(SEED + salt + b, 16) ? -1 : 1)).slice(0, n)
}

export function readJsonl<T = any>(path: string): T[] {
	if (!existsSync(path)) return []
	return readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

export const jsonLine = (x: unknown) => JSON.stringify(x).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

export function writeJsonl(path: string, rows: unknown[]) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path + '.tmp', rows.map(jsonLine).join('\n') + (rows.length ? '\n' : ''))
	renameSync(path + '.tmp', path)
}

export function writeJson(path: string, x: unknown) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path + '.tmp', JSON.stringify(x))
	renameSync(path + '.tmp', path)
}

export const readJson = <T = any>(path: string): T | null => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)

export const toolDir = (tool: string) => tool.replace(/\//g, '_').replace(/[^A-Za-z0-9._-]/g, '-')

export function quantile(xs: number[], q: number): number | null {
	if (!xs.length) return null
	const s = [...xs].sort((a, b) => a - b)
	const i = (s.length - 1) * q
	const lo = Math.floor(i)
	const hi = Math.ceil(i)
	return s[lo] + (s[hi] - s[lo]) * (i - lo)
}

export async function pool<T>(items: T[], concurrency: number, fn: (x: T, i: number) => Promise<void>) {
	let i = 0
	await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
		while (i < items.length) {
			const k = i++
			try { await fn(items[k], k) } catch (e) { console.error('pool error', String((e as Error)?.stack ?? e).slice(0, 400)) }
		}
	}))
}

export const log = (...a: unknown[]) => console.log(`[bench ${new Date().toISOString().slice(11, 19)}]`, ...a)
