import { jsonLine } from './lib.ts'
import { createReadStream, createWriteStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { parseTables } from '../src/html.ts'
import type { Cell, Grid, Labels, TableRecord } from '../src/types.ts'

// A6 + B3: data/raw/pubtabnet-src.jsonl -> data/raw/pubtabnet.jsonl (HTML records) and data/raw/pubtabnet-pdf.jsonl (PDF grids)
// HTML: structure tokens with cell tokens inserted (<b>, <i>, <sup> kept). Labels from markup: <thead> rows are header
// (level = row index within thead), body rows null until the LLM labeller fills them.
// PDF grids: same cells, source "pdf", th/inThead false, bold from <b>, indent/gapAbove from bboxes. fontScale stays 1:
// PubTabNet bboxes cover wrapped multi-line cells, so box height is not a font size.
// Splits: HF "train" -> train; HF "validation" -> val/test by imgid parity (PubTabNet's val split is a separate set of articles).

const esc = (t: string) => (t.length === 1 ? t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : t)

type Src = { hf_split: string; imgid: number; structure: string[]; cells: { tokens: string[]; bbox?: number[] }[]; width: number; height: number }

function toHtml(s: Src): string {
	const code = [...s.structure]
	const at = code.map((t, i) => (t === '<td>' || t === '>' ? i : -1)).filter((i) => i >= 0)
	for (let j = Math.min(at.length, s.cells.length) - 1; j >= 0; j--) {
		const toks = s.cells[j].tokens
		if (toks.length) code.splice(at[j] + 1, 0, toks.map(esc).join(''))
	}
	return `<table>${code.join('')}</table>`
}

const splitOf = (s: Src): TableRecord['split'] => (s.hf_split === 'train' ? 'train' : s.imgid % 2 === 0 ? 'val' : 'test')

function labelsFor(grid: Grid): Labels {
	const theadRows = new Set(grid.cells.filter((c) => c.style.inThead).flatMap((c) => Array.from({ length: c.rowSpan }, (_, i) => c.row + i)))
	return {
		kind: 'data',
		orientation: null as any, // unknown from markup; excluded from the orientation model
		rows: Array.from({ length: grid.nRows }, (_, r) => (theadRows.has(r) ? { role: 'header', level: r } : { role: null, level: 0 })),
		cols: Array.from({ length: grid.nCols }, () => ({ role: null })),
	}
}

// Build a PDF-like grid from the HTML grid plus the cell bboxes (cells are in document order, same as the grid's cell order).
function pdfGrid(html: Grid, s: Src): Grid | null {
	const order = [...html.cells].sort((a, b) => a.row - b.row || a.col - b.col)
	if (order.length !== s.cells.length) return null
	const boxes = s.cells.map((c) => c.bbox)
	const heights = boxes.filter(Boolean).map((b) => b![3] - b![1]).sort((a, b) => a - b)
	if (!heights.length) return null
	const medH = heights[Math.floor(heights.length / 2)] || 1
	const colMinX = new Map<number, number>()
	order.forEach((c, i) => { const b = boxes[i]; if (b && c.colSpan === 1) colMinX.set(c.col, Math.min(colMinX.get(c.col) ?? Infinity, b[0])) })
	const rowTop = new Map<number, number>(), rowBottom = new Map<number, number>()
	order.forEach((c, i) => {
		const b = boxes[i]
		if (!b) return
		rowTop.set(c.row, Math.min(rowTop.get(c.row) ?? Infinity, b[1]))
		if (c.rowSpan === 1) rowBottom.set(c.row, Math.max(rowBottom.get(c.row) ?? -Infinity, b[3]))
	})
	const cells: Cell[] = order.map((c, i) => {
		const b = boxes[i]
		const tokens = s.cells[i].tokens
		const bold = tokens.length > 0 && tokens[0] === '<b>'
		const italic = tokens.length > 0 && tokens[0] === '<i>'
		let indent = 0, gapAbove = 0, fontScale = 1
		if (b) {
			const minX = colMinX.get(c.col)
			if (minX !== undefined && Number.isFinite(minX)) indent = Math.max(0, (b[0] - minX) / medH)
			let prev = c.row - 1
			while (prev >= 0 && !rowBottom.has(prev)) prev--
			if (prev >= 0) gapAbove = Math.max(0, ((rowTop.get(c.row) ?? b[1]) - rowBottom.get(prev)!) / medH)
		}
		return { ...c, style: { ...c.style, th: false, inThead: false, inTfoot: false, bold: bold || c.style.bold, italic: italic || c.style.italic, link: false, shaded: false, align: null, indent: Math.round(indent * 100) / 100, fontScale, gapAbove: Math.round(gapAbove * 100) / 100 } }
	})
	return { source: 'pdf', nRows: html.nRows, nCols: html.nCols, cells, caption: null, attrs: {}, depth: 0 }
}

const htmlOut = createWriteStream('data/raw/pubtabnet.jsonl')
const pdfOut = createWriteStream('data/raw/pubtabnet-pdf.jsonl')
const stats = { rows: 0, html: 0, pdf: 0, small: 0, pdfFail: 0 }
for await (const line of createInterface({ input: createReadStream('data/raw/pubtabnet-src.jsonl') })) {
	if (!line) continue
	const s = JSON.parse(line) as Src
	stats.rows++
	const html = toHtml(s)
	const g = parseTables(html)[0]
	if (!g || g.nRows < 2 || g.nCols < 2) { stats.small++; continue }
	const labels = labelsFor(g)
	const base = { source: 'pubtabnet' as const, url: null, domain: `pubtabnet-${s.imgid}`, category: 'pubtabnet', split: splitOf(s) }
	htmlOut.write(jsonLine({ id: `ptn-${s.imgid}`, ...base, html, labels, labelSource: 'markup' }) + '\n')
	stats.html++
	const pg = pdfGrid(g, s)
	if (!pg) { stats.pdfFail++; continue }
	pdfOut.write(jsonLine({ id: `ptnpdf-${s.imgid}`, ...base, source: 'pdf', category: 'pubtabnet-pdf', grid: pg, labels, labelSource: 'markup' }) + '\n')
	stats.pdf++
}
await Promise.all([htmlOut, pdfOut].map((s) => new Promise((r) => s.end(r))))
console.log(JSON.stringify(stats))
