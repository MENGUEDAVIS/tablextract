import { createReadStream, existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { structureScore, aggregate, type StructureScore } from './structure-score.ts'

// Per-split summary of an annotated-PDF collection: truth tables, port recall, alignment success, structure adjacency F1
// (found tables only, and with misses scored 0), exact-table rate, label counts per row/column role.
//   node pipeline/pdf/truth-report.ts data/raw/fintabnet.jsonl [more.jsonl ...]   (reads <file>-misses.jsonl too)

type Acc = { found: number; misses: number; alignOk: number; labelled: number; scores: (StructureScore | null)[]; missRel: number[]; rows: Record<string, number>; cols: Record<string, number>; strict: number; nullReasons: Record<string, number> }
const groups = new Map<string, Acc>()
const acc = (k: string) => groups.get(k) ?? groups.set(k, { found: 0, misses: 0, alignOk: 0, labelled: 0, scores: [], missRel: [], rows: {}, cols: {}, strict: 0, nullReasons: {} }).get(k)!

for (const file of process.argv.slice(2).filter((a) => !a.startsWith('--'))) {
	for await (const line of createInterface({ input: createReadStream(file) })) {
		if (!line.trim()) continue
		const r = JSON.parse(line)
		const a = acc(`${r.id.split("-")[0]}/${r.split}`)
		a.found++
		a.scores.push(structureScore(r.grid, r.truth.cells))
		if (r.align?.ok) a.alignOk++
		if (r.align?.strict) a.strict++
		if (r.labels) for (const [k, n] of Object.entries(r.align?.nullReasons ?? {})) a.nullReasons[k] = (a.nullReasons[k] ?? 0) + (n as number)
		if (r.labels) {
			a.labelled++
			for (const x of r.labels.rows) a.rows[x.role ?? 'null'] = (a.rows[x.role ?? 'null'] ?? 0) + 1
			for (const x of r.labels.cols) a.cols[x.role ?? 'null'] = (a.cols[x.role ?? 'null'] ?? 0) + 1
		}
	}
	const mf = file.replace(/\.jsonl$/, '-misses.jsonl')
	if (existsSync(mf)) for await (const line of createInterface({ input: createReadStream(mf) })) {
		if (!line.trim()) continue
		const r = JSON.parse(line)
		const a = acc(`${r.id.split("-")[0]}/${r.split}`)
		a.misses++
		a.missRel.push(r.truthRelations)
	}
}

const f = (x: number) => Math.round(x * 1000) / 1000
for (const [k, a] of [...groups].sort()) {
	const found = aggregate(a.scores)
	const all = aggregate([...a.scores, ...a.missRel.map(() => null)], a.missRel)
	console.log(JSON.stringify({
		set: k,
		truthTables: a.found + a.misses,
		found: a.found,
		recall: f(a.found / Math.max(1, a.found + a.misses)),
		alignOk: f(a.alignOk / Math.max(1, a.found)),
		strict: a.strict,
		labelledTables: a.labelled,
		f1Found: f(found.meanF1),
		exactFound: f(found.exactRate),
		f1All: f(all.meanF1),
		microF1All: f(all.microF1),
		exactAll: f(all.exactRate),
		rows: a.rows,
		cols: a.cols,
		nullReasons: a.nullReasons,
	}))
}
