import { jsonLine } from './lib.ts'
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { Labels, TableRecord } from '../src/types.ts'

// C1: data/tables.jsonl + data/labels.jsonl (+ data/label-fixes.jsonl overlay) -> data/labelled.jsonl
// HiTab keeps its own labels; PubTabNet keeps its <thead> header labels and takes agreed LLM labels for body rows;
// everything else takes the agreed LLM labels. Human test labels are never used here.
// node pipeline/build-labelled.ts [--out data/labelled.jsonl] [--drop-source hitab,pubtabnet] [--drop-category x,y] [--ptn-body pdf] [--tables extra1.jsonl,extra2.jsonl]
// Extra files: records with their own labels (FinTabNet / PubTables-1M annotations, synthetic PDFs) or LLM labels in data/labels.jsonl (new real PDFs).

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const OUT = args.out ?? 'data/labelled.jsonl'
const dropSource = new Set((args['drop-source'] ?? '').split(',').filter(Boolean))
const dropCategory = new Set((args['drop-category'] ?? '').split(',').filter(Boolean))
const extra = (args.tables ?? '').split(',').filter(Boolean)
// --drop-id-prefix pdf-: drop night-1 real-PDF records of data/tables.jsonl when data/raw/realpdf.jsonl (the port's export) is passed via --tables
const dropPrefix = args['drop-id-prefix'] ?? ''

// labels: complete rule-made labels that replace whatever the labellers said (or provide them when they disagreed on kind)
type Fix = { id: string; labels?: Labels; kind?: Labels['kind']; orientation?: Labels['orientation']; rows?: { r: number; role: Labels['rows'][number]['role']; level?: number }[]; cols?: { c: number; role: Labels['cols'][number]['role'] }[] }

const llm = new Map<string, Labels>()
if (existsSync('data/labels.jsonl')) for (const l of readFileSync('data/labels.jsonl', 'utf8').split('\n')) if (l) { const x = JSON.parse(l); llm.set(x.id, x.labels) }
const fixes = new Map<string, Fix[]>()
if (!('no-fixes' in args) && existsSync('data/label-fixes.jsonl')) for (const l of readFileSync('data/label-fixes.jsonl', 'utf8').split('\n')) if (l.trim()) { const f = JSON.parse(l) as Fix; (fixes.get(f.id) ?? fixes.set(f.id, []).get(f.id)!).push(f) }

function applyFixes(id: string, labels: Labels): Labels {
	if ((labels.orientation as string) === 'matrix') labels.orientation = 'columns'
	for (const f of fixes.get(id) ?? []) {
		if (f.labels) labels = structuredClone(f.labels)
		if (f.kind) labels.kind = f.kind
		if (f.orientation) labels.orientation = f.orientation
		for (const r of f.rows ?? []) if (labels.rows[r.r]) labels.rows[r.r] = { role: r.role, level: r.level ?? labels.rows[r.r].level }
		for (const c of f.cols ?? []) if (labels.cols[c.c]) labels.cols[c.c] = { role: c.role }
	}
	return labels
}

const out = createWriteStream(OUT)
const stats: Record<string, number> = {}
for (const path of ['data/tables.jsonl', ...extra]) {
	const isExtra = path !== 'data/tables.jsonl'
	for await (const line of createInterface({ input: createReadStream(path) })) {
		if (!line) continue
		const rec = JSON.parse(line) as TableRecord
		if (dropSource.has(rec.source) || dropCategory.has(rec.category ?? '')) continue
		if (dropPrefix && !isExtra && rec.id.startsWith(dropPrefix)) continue
		let labels: Labels | undefined
		let source = rec.labelSource
		if (rec.source === 'hitab' && rec.labels) labels = rec.labels
		else if ((rec.source === 'pubtabnet' || rec.id.startsWith('ptnpdf-')) && rec.labels) {
			// PubTabNet HTML and its PDF twin share the HTML table's LLM body labels
			labels = structuredClone(rec.labels)
			// --ptn-body pdf: body labels only on the PDF twins (they cost ~0.4 points of web-source row F1 on the HTML side)
			const body = args['ptn-body'] === 'pdf' && rec.source === 'pubtabnet' ? undefined : llm.get(rec.id.replace(/^ptnpdf-/, 'ptn-'))
			if (body && body.kind === 'data' && body.rows.length === labels.rows.length) {
				labels.rows = labels.rows.map((r, i) => (r.role === 'header' ? r : body.rows[i]?.role && body.rows[i].role !== 'header' ? body.rows[i] : r))
				if (labels.cols.every((c) => c.role === null)) labels.cols = body.cols
				if (body.orientation) labels.orientation = body.orientation
				source = 'llm-agree'
			}
		} else if (rec.source === 'rescuer') continue
		else if (llm.has(rec.id)) { labels = llm.get(rec.id); source = 'llm-agree' }
		// extra files (--tables) bring their own labels: dataset annotations (markup) and synthetic PDFs
		else if (isExtra && rec.labels) labels = rec.labels
		const full = fixes.get(rec.id)?.find((f) => f.labels)
		if (full) source = 'rule'
		if (!labels && full) labels = full.labels
		if (!labels) { stats.unlabelled = (stats.unlabelled ?? 0) + 1; continue }
		labels = applyFixes(rec.id, structuredClone(labels))
		const { labels: _old, labelSource: _ls, ...rest } = rec
		out.write(jsonLine({ ...rest, labels, labelSource: source }) + '\n')
		const k = `${rec.source}/${rec.split}`
		stats[k] = (stats[k] ?? 0) + 1
	}
}
await new Promise((res) => out.end(res))
console.log(JSON.stringify(stats))
