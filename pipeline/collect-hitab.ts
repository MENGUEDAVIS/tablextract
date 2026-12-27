import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { parseTables } from '../src/html.ts'
import type { Labels, RowRole, TableRecord } from '../src/types.ts'

// A5: HiTab tables -> data/raw/hitab.jsonl, each table rendered twice (variant "marked" and "plain").
// node pipeline/collect-hitab.ts   (expects data/ext/HiTab with data/tables/raw unzipped)
//
// Notes on HiTab's annotation (checked across all 3,597 tables):
// - top_header_rows_num is one more than the deepest row in top_root for all but one table. The extra row is either
//   a units row ("number", "percent", merged across the value columns, stub empty) or simply the first body row
//   (NSF / ToTTo tables). So: rows in top_root are header; the next row is header only if its stub cells are empty
//   and none of its values are numbers.
// - HiTab texts are lower-cased. Text cells are converted to sentence case so case-based features are not all zero.
// - Levels for body rows count only body-row ancestors in left_root (units rows in the header region are skipped).

const ROOT = 'data/ext/HiTab/data'
const OUT = 'data/raw/hitab.jsonl'

type Node = { row_index: number; column_index: number; children: Node[] }
type Raw = { title: string; top_root: Node; left_root: Node; texts: string[][]; merged_regions: { first_row: number; last_row: number; first_column: number; last_column: number }[]; top_header_rows_num: number | string; left_header_columns_num: number | string }

const NUM = /^[(\-−$€£]*\s*[\d,.]+\s*%?\)?[a-z]?$/i
const isNum = (s: string) => NUM.test(s.trim()) && /\d/.test(s)
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const sentence = (s: string) => (isNum(s) ? s : s.replace(/^(\W*)([a-z])/, (_, p, c) => p + c.toUpperCase()))

const split = new Map<string, TableRecord['split']>()
for (const [file, s] of [['train', 'train'], ['dev', 'val'], ['test', 'test']] as const)
	for (const line of readFileSync(`${ROOT}/${file}_samples.jsonl`, 'utf8').split('\n').filter(Boolean)) {
		const id = JSON.parse(line).table_id
		if (!split.has(id)) split.set(id, s)
	}

function walk(n: Node, depth: number, parent: Node | null, out: { node: Node; depth: number; parent: Node | null }[]) {
	for (const c of n.children) { out.push({ node: c, depth, parent }); walk(c, depth + 1, c, out) }
	return out
}

function convert(id: string, t: Raw) {
	const texts = t.texts.map((r) => r.map((x) => (x ?? '').toString().replace(/\s+/g, ' ').trim()))
	const nRows = texts.length
	const nCols = Math.max(...texts.map((r) => r.length))
	for (const r of texts) while (r.length < nCols) r.push('')
	const L = Math.min(Number(t.left_header_columns_num), nCols)
	const top = walk(t.top_root, 0, null, [])
	const left = walk(t.left_root, 0, null, [])
	const maxTop = Math.max(0, ...top.map((x) => x.node.row_index + 1))

	// covered slots from merged regions
	const span = new Map<string, { rs: number; cs: number }>()
	const covered = new Set<string>()
	for (const m of t.merged_regions) {
		if (m.first_row >= nRows || m.first_column >= nCols) continue
		const lr = Math.min(m.last_row, nRows - 1), lc = Math.min(m.last_column, nCols - 1)
		span.set(`${m.first_row},${m.first_column}`, { rs: lr - m.first_row + 1, cs: lc - m.first_column + 1 })
		for (let r = m.first_row; r <= lr; r++) for (let c = m.first_column; c <= lc; c++) if (r !== m.first_row || c !== m.first_column) covered.add(`${r},${c}`)
	}

	let nHeader = maxTop
	if (maxTop < nRows) {
		const row = texts[maxTop]
		const stubEmpty = row.slice(0, L).every((x) => !x)
		const vals = row.slice(L).filter(Boolean)
		if (stubEmpty && vals.length && vals.every((v) => !isNum(v))) nHeader = maxTop + 1
	}

	const rowHasValues = (r: number) => texts[r].slice(L).some((x, k) => x && !covered.has(`${r},${k + L}`))
	const rows: Labels['rows'] = Array.from({ length: nRows }, (_, r) => ({ role: null as RowRole | null, level: 0 }))
	for (let r = 0; r < nHeader; r++) rows[r] = { role: 'header', level: r }

	// left tree -> body roles
	// A stub cell whose rowspan covers row q groups q by layout, not as a sub-item ("Swindon town" spanning its seasons).
	const spans = (n: Node, q: number) => q > n.row_index && q < n.row_index + (span.get(`${n.row_index},${n.column_index}`)?.rs ?? 1)
	const otherRowDescendants = (n: Node, r: number): number =>
		n.children.reduce((s, c) => s + (c.row_index === r ? otherRowDescendants(c, r) : spans(n, c.row_index) ? otherRowDescendants(c, c.row_index) : c.row_index >= nHeader ? 1 : 0), 0)
	const info = new Map<number, { children: number; ancestors: number[] }>()
	const parentOf = new Map<Node, Node | null>()
	for (const x of left) parentOf.set(x.node, x.parent)
	for (const x of left) {
		const r = x.node.row_index
		if (r < nHeader || r >= nRows) continue
		const ancestors: number[] = []
		let p = x.parent
		while (p) { if (p.row_index >= nHeader && p.row_index !== r && !spans(p, r) && !ancestors.includes(p.row_index)) ancestors.push(p.row_index); p = parentOf.get(p) ?? null }
		const prev = info.get(r)
		// With several stub columns the left tree links "Rank" -> "Airport" on the same row; only rows below count as children.
		const kids = otherRowDescendants(x.node, r)
		if (!prev || kids > prev.children || ancestors.length > prev.ancestors.length) info.set(r, { children: Math.max(kids, prev?.children ?? 0), ancestors })
	}
	for (let r = nHeader; r < nRows; r++) {
		const empty = texts[r].every((x) => !x)
		if (empty) { rows[r] = { role: 'spacer', level: 0 }; continue }
		const i = info.get(r)
		const vals = rowHasValues(r)
		if (!i) { rows[r] = { role: vals ? 'data' : 'section', level: 0 }; continue }
		// a units line inside the body ("", "Percent", "Percent") introduces the rows below it: section, not total
		const unitsLine = texts[r].slice(0, L).every((x) => !x) && texts[r].slice(L).every((x) => !x || !isNum(x))
		const role: RowRole = i.children > 0 ? (vals && !unitsLine ? 'total' : 'section') : vals ? 'data' : 'section'
		rows[r] = { role, level: i.ancestors.length }
	}
	// HiTab sometimes hangs "total" rows under the row above them ("other" -> "total"); flatten that case.
	for (let r = nHeader; r < nRows; r++) {
		const i = info.get(r)
		if (!i || rows[r].role !== 'data' || !/^(?:grand )?totals?[a-z]?\b/.test(texts[r][0] ?? '')) continue
		const parent = i.ancestors[0]
		if (parent !== undefined && rows[parent].role === 'total' && !/^total\b|total$/.test(texts[parent][0] ?? '')) {
			rows[parent] = { role: 'data', level: rows[parent].level }
			rows[r] = { role: 'total', level: rows[parent].level }
		}
	}
	// HiTab leaves most "Total" / "Career total" lines as leaves; in our schema they are totals.
	for (let r = nHeader; r < nRows; r++) {
		const first = texts[r].find((x, k) => x && !covered.has(`${r},${k}`)) ?? ''
		if (rows[r].role === 'data' && /^(?:grand |career |overall |sub-?)?totals?\b|\btotals?$/.test(first)) rows[r] = { role: 'total', level: rows[r].level }
	}

	const cols: Labels['cols'] = Array.from({ length: nCols }, (_, k) => {
		const empty = texts.every((row, r) => !row[k] || covered.has(`${r},${k}`))
		return { role: empty ? 'spacer' : k < L ? 'stub' : 'data' }
	})
	const labels: Labels = { kind: 'data', orientation: 'columns', rows, cols }

	const render = (marked: boolean) => {
		const out: string[] = [`<table>`]
		if (t.title) out.push(`<caption>${esc(sentence(t.title))}</caption>`)
		if (marked && nHeader) out.push('<thead>')
		for (let r = 0; r < nRows; r++) {
			if (marked && r === nHeader && nHeader) out.push('</thead><tbody>')
			const cells: string[] = []
			for (let k = 0; k < nCols; k++) {
				if (covered.has(`${r},${k}`)) continue
				const s = span.get(`${r},${k}`)
				const attrs: string[] = []
				if (s && s.rs > 1) attrs.push(`rowspan="${s.rs}"`)
				if (s && s.cs > 1) attrs.push(`colspan="${s.cs}"`)
				const lvl = rows[r].level
				if (marked && r >= nHeader && k === 0 && lvl > 0) attrs.push(`style="padding-left: ${lvl}em"`)
				const tag = marked && r < nHeader ? 'th' : 'td'
				cells.push(`<${tag}${attrs.length ? ' ' + attrs.join(' ') : ''}>${esc(sentence(texts[r][k]))}</${tag}>`)
			}
			out.push(`<tr>${cells.join('')}</tr>`)
		}
		if (marked && nHeader) out.push(nHeader < nRows ? '</tbody>' : '</thead>')
		out.push('</table>')
		return out.join('')
	}
	return { labels, render }
}

mkdirSync('data/raw', { recursive: true })
const out: string[] = []
const stats: Record<string, number> = {}
let mismatch = 0
for (const f of readdirSync(`${ROOT}/tables/raw`)) {
	const tid = f.replace(/\.json$/, '')
	const t = JSON.parse(readFileSync(`${ROOT}/tables/raw/${f}`, 'utf8')) as Raw
	const src = /totto/.test(tid) ? 'totto' : /nsf/.test(tid) ? 'nsf' : 'statcan'
	const { labels, render } = convert(tid, t)
	const s = split.get(tid) ?? 'train'
	for (const variant of ['marked', 'plain'] as const) {
		const html = render(variant === 'marked')
		const g = parseTables(html)[0]
		if (!g || g.nRows !== labels.rows.length || g.nCols !== labels.cols.length) { mismatch++; continue }
		const rec: TableRecord = { id: `hitab-${tid}-${variant}`, source: 'hitab', url: null, domain: `hitab-${tid}`, category: `hitab-${src}`, split: s, html, labels, labelSource: 'hitab' }
		out.push(JSON.stringify(rec))
		stats[`${s}/${variant}`] = (stats[`${s}/${variant}`] ?? 0) + 1
	}
	for (const r of labels.rows) stats[`role:${r.role}`] = (stats[`role:${r.role}`] ?? 0) + 1
}
writeFileSync(OUT, out.join('\n') + '\n')
console.log(JSON.stringify({ records: out.length, mismatch, stats }, null, 1))
