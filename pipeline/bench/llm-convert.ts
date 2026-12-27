import type { Canon, Entry } from './common.ts'

// The baseline prompt's output format -> canonical records. Same conversion as night 1 (pipeline/baselines/llm.ts):
// section labels become {_section} entries, cell keys split on " > ", notes and total flags are not scored.

const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()
const cleanPath = (parts: string[]): string[] => {
	const out: string[] = []
	for (const p of parts.map(clean)) if (p && out[out.length - 1] !== p) out.push(p)
	return out
}

export function parseJson(text: string): any {
	const t = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
	return JSON.parse(t)
}

export function convert(out: any): { records: Canon; kind: 'data' | 'layout' } {
	if (Array.isArray(out)) out = out.some((x) => x && typeof x === 'object' && 'records' in x) ? { kind: 'data', records: out.flatMap((x) => (Array.isArray(x?.records) ? x.records : [])) } : { kind: 'data', records: out }
	if (!out || typeof out !== 'object') throw new Error('output is not a JSON object')
	if (out.kind === 'layout') return { records: [], kind: 'layout' }
	if (!Array.isArray(out.records)) throw new Error('output has no records array')
	const records: Canon = []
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
	return { records, kind: 'data' }
}
