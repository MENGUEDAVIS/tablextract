import { jsonLine } from './lib.ts'
import { createReadStream, createWriteStream, existsSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'
import { renderGrid } from '../src/render.ts'
import type { TableRecord } from '../src/types.ts'
import { gridOf } from './label.ts'
import { RESCUER_ARTICLES } from './collect-rescuer.ts'

// A8: merge data/raw/*.jsonl -> data/tables.jsonl. Dedupe by structure hash (rendered grid, digits -> 9, letters -> a;
// at most 5 tables per hash), drop tables under 2x2, assign splits by website group (85/5/10).
// HiTab and rescuer keep their own splits. Writes data/tables-stats.json.
// node pipeline/merge.ts

const SOURCES = ['hitab', 'rescuer', 'wikipedia', 'sec', 'context', 'layout', 'pubtabnet', 'pubtabnet-pdf', 'pdf']
const OWN_SPLIT = new Set(['hitab', 'rescuer', 'pubtabnet', 'pubtabnet-pdf'])
const OUT = 'data/tables.jsonl'
const MAX_PER_HASH = 5

export function groupKey(r: TableRecord): string {
	switch (r.source) {
		case 'wikipedia': return `wiki:${r.url}`
		case 'sec': return `sec:${/\/data\/(\d+)\//.exec(r.url ?? '')?.[1] ?? r.url}`
		case 'pubtabnet': return `ptn:${r.domain ?? r.url ?? r.id}`
		default: return `${r.source}:${r.domain ?? r.url ?? r.id}`
	}
}

export function splitOf(key: string): TableRecord['split'] {
	const h = createHash('sha1').update('split-v1:' + key).digest().readUInt32BE(0) / 2 ** 32
	return h < 0.85 ? 'train' : h < 0.9 ? 'val' : 'test'
}

export const structureHash = (rendered: string) =>
	createHash('sha1').update(rendered.replace(/^TABLE[^\n]*\n/, '').replace(/\p{N}/gu, '9').replace(/\p{L}/gu, 'a')).digest('hex').slice(0, 16)

if (import.meta.url === `file://${process.argv[1]}`) {
	const rescuerUrls = new Set(RESCUER_ARTICLES.map((t) => `https://en.wikipedia.org/wiki/${encodeURIComponent(t)}`))
	const out = createWriteStream(OUT)
	const perHash = new Map<string, number>()
	const stats: Record<string, Record<string, number>> = { source: {}, category: {}, split: {}, sourceSplit: {}, dropped: {} }
	const bump = (k: string, v: string) => (stats[k][v] = (stats[k][v] ?? 0) + 1)
	const seenIds = new Set<string>()
	const groups: Record<string, Set<string>> = {}

	for (const src of SOURCES) {
		const path = src === 'rescuer' ? 'data/bench/rescuer.jsonl' : `data/raw/${src}.jsonl`
		if (!existsSync(path)) continue
		for await (const line of createInterface({ input: createReadStream(path) })) {
			if (!line.trim()) continue
			const r = JSON.parse(line) as TableRecord
			if (seenIds.has(r.id)) { bump('dropped', 'duplicate-id'); continue }
			seenIds.add(r.id)
			const g = gridOf(r)
			if (!g || g.nRows < 2 || g.nCols < 2) { bump('dropped', `${src}:too-small`); continue }
			if (src !== 'hitab' && src !== 'rescuer') {
				const h = structureHash(renderGrid(g, { maxRows: 400, maxCell: 200 }))
				const n = perHash.get(`${g.source}:${h}`) ?? 0
				if (n >= MAX_PER_HASH) { bump('dropped', `${src}:dup-structure`); continue }
				perHash.set(`${g.source}:${h}`, n + 1)
				if (!OWN_SPLIT.has(src)) r.split = splitOf(groupKey(r))
				// articles that html-table-rescuer's benchmark was cut from never go to train/val
				if (r.source === 'wikipedia' && rescuerUrls.has(r.url ?? '')) r.split = 'test'
			}
			;(groups[src] ??= new Set()).add(groupKey(r))
			bump('source', r.source)
			bump('category', r.category ?? 'none')
			bump('split', r.split)
			bump('sourceSplit', `${r.source}/${r.split}`)
			out.write(jsonLine(r) + '\n')
		}
	}
	await new Promise((res) => out.end(res))
	const result = { ...stats, groups: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.size])) }
	writeFileSync('data/tables-stats.json', JSON.stringify(result, null, 1))
	console.log(JSON.stringify(result, null, 1))
}
