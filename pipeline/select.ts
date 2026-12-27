import { createReadStream, writeFileSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { expand } from '../src/html.ts'
import { rng } from '../src/augment.ts'
import type { Grid, TableRecord } from '../src/types.ts'
import { gridOf } from './label.ts'
import { groupKey } from './merge.ts'

// Picks what to label (A9) and the test candidates (A10).
// node pipeline/select.ts [--quota wikipedia:3000,sec:3000,context:99999,layout:99999] [--spare 1.3] [--no-cands]
// Writes data/select/label-ids.txt (priority order: test candidates, val, train sample) and data/select/test-pool.json.

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const QUOTA: Record<string, number> = Object.fromEntries((args.quota ?? 'wikipedia:3000,sec:3000,context:99999,layout:99999').split(',').map((x) => [x.split(':')[0], Number(x.split(':')[1])]))
const SPARE = Number(args.spare ?? 1.3)

export const TEST_QUOTA: Record<string, number> = { sec: 30, wikipedia: 35, 'gov-stats': 30, spec: 20, pricing: 15, sports: 15, schedule: 10, other: 25, layout: 20 }

export function bucket(r: TableRecord): string | null {
	if (r.source === 'hitab' || r.source === 'rescuer' || r.source === 'pubtabnet' || r.source === 'pdf') return null
	const c = r.category ?? ''
	if (c === 'layout-candidate' || c === 'wiki-infobox' || c === 'wiki-navbox' || c === 'sec-layout' || r.source === 'layout') return 'layout'
	if (r.source === 'sec') return 'sec'
	if (r.source === 'wikipedia') return 'wikipedia'
	if (c === 'gov-stats' || c === 'non-en') return 'gov-stats' // non-English queries were all government statistics
	if (['spec', 'pricing', 'sports', 'schedule'].includes(c)) return c
	return 'other'
}

// How hard a table looks: multi-level headers, spans, section-like rows, totals, missing <th>, SEC $ columns.
export function hardness(g: Grid): number {
	const m = expand(g)
	let s = 0
	const spans = g.cells.filter((c) => c.rowSpan > 1 || c.colSpan > 1).length
	s += Math.min(spans, 10) * 0.3
	const headerish = m.slice(0, 4).filter((row) => row.some((c) => c && (c.style.th || c.style.inThead))).length
	if (headerish >= 2) s += 2
	const anyTh = g.cells.some((c) => c.style.th || c.style.inThead)
	if (!anyTh) s += 1.5
	let single = 0, totals = 0, syms = 0
	for (let r = 0; r < g.nRows; r++) {
		const origins = new Set(m[r].filter((c) => c && c.row === r && c.text))
		if (origins.size === 1 && g.nCols > 2 && r > 0) single++
		const first = [...origins][0]
		if (first && /^(sub)?total|^net\b|total$/i.test(first.text)) totals++
		for (const c of origins) if (/^[$€£%)]$/.test(c!.text)) syms++
	}
	s += Math.min(single, 4) * 0.5 + Math.min(totals, 3) * 0.7 + (syms > 2 ? 1.5 : 0)
	if (g.nRows > 80) s -= 1
	if (g.nRows < 4) s -= 1
	return s
}

if (import.meta.url === `file://${process.argv[1]}`) {
	mkdirSync('data/select', { recursive: true })
	const rand = rng('select-v1')
	const val: string[] = []
	const trainByGroup = new Map<string, { id: string; src: string }[]>()
	const testPool: { id: string; bucket: string; group: string; domain: string; score: number }[] = []
	for await (const line of createInterface({ input: createReadStream('data/tables.jsonl') })) {
		if (!line) continue
		const r = JSON.parse(line) as TableRecord
		if (r.source === 'hitab' || r.source === 'rescuer') continue
		if (r.source === 'pubtabnet' || r.source === 'pdf') continue // labelled separately (thead free; body rows only if budget allows)
		if (r.split === 'val') { val.push(r.id); continue }
		if (r.split === 'train') {
			const k = groupKey(r)
			;(trainByGroup.get(k) ?? trainByGroup.set(k, []).get(k)!).push({ id: r.id, src: r.source })
			continue
		}
		const b = bucket(r)
		if (!b) continue
		const g = gridOf(r)
		if (!g) continue
		testPool.push({ id: r.id, bucket: b, group: groupKey(r), domain: r.domain ?? '', score: hardness(g) + rand() * 0.5 })
	}
	// test candidates: hardest first per bucket, at most 3 per website group
	const cands: typeof testPool = []
	for (const [b, quota] of Object.entries(TEST_QUOTA)) {
		const perGroup = new Map<string, number>()
		const pool = testPool.filter((t) => t.bucket === b).sort((x, y) => y.score - x.score)
		for (const t of pool) {
			if (cands.filter((c) => c.bucket === b).length >= Math.ceil(quota * SPARE)) break
			const n = perGroup.get(t.group) ?? 0
			if (n >= 3) continue
			perGroup.set(t.group, n + 1)
			cands.push(t)
		}
	}
	// train sample per source: round-robin over website groups (spreads labels across many sites), shuffled
	const groups = [...trainByGroup.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([, xs]) => xs.sort((a, b) => (a.id < b.id ? -1 : 1)))
	const grand = rng('select-train-v1')
	for (const g of groups) g.sort(() => grand() - 0.5)
	groups.sort(() => grand() - 0.5)
	const train: string[] = []
	const taken: Record<string, number> = {}
	for (let i = 0; i < 400; i++) for (const g of groups) {
		const x = g[i]
		if (!x || (taken[x.src] ?? 0) >= (QUOTA[x.src] ?? 0)) continue
		taken[x.src] = (taken[x.src] ?? 0) + 1
		train.push(x.id)
	}
	const ids = [...(args['no-cands'] !== undefined ? [] : cands.map((c) => c.id)), ...val, ...train]
	writeFileSync('data/select/label-ids.txt', ids.join('\n') + '\n')
	writeFileSync('data/select/test-pool.json', JSON.stringify({ cands, poolSizes: Object.fromEntries(Object.keys(TEST_QUOTA).map((b) => [b, testPool.filter((t) => t.bucket === b).length])) }, null, 1))
	const count = (xs: string[]) => xs.reduce<Record<string, number>>((a, id) => ((a[id.split('-')[0]] = (a[id.split('-')[0]] ?? 0) + 1), a), {})
	console.log(JSON.stringify({ candidates: cands.length, byBucket: Object.fromEntries(Object.keys(TEST_QUOTA).map((b) => [b, cands.filter((c) => c.bucket === b).length])), val: val.length, valBySource: count(val), train: train.length, trainBySource: count(train), trainGroups: groups.length }, null, 1))
}
