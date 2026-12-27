import { test } from 'node:test'
import assert from 'node:assert/strict'
import { boxOverlap, matchTables, wordOverlap, type TruthTable } from '../pipeline/pdf/truth-collect.ts'
import { truthOf as pubtablesTruth } from '../pipeline/pdf/collect-pubtables.ts'
import type { PdfTable } from '../src/pdf/index.ts'
import type { Grid } from '../src/types.ts'

const style = { th: false, inThead: false, inTfoot: false, bold: false, italic: false, link: false, shaded: false, align: null, indent: 0, fontScale: 1, gapAbove: 0 }
const grid = (rows: string[][]): Grid => ({
	source: 'pdf',
	nRows: rows.length,
	nCols: rows[0].length,
	cells: rows.flatMap((r, i) => r.map((text, k) => ({ text, row: i, col: k, rowSpan: 1, colSpan: 1, refs: [], nested: false, style }))),
	caption: null,
	attrs: {},
	depth: 0,
})
const pdfTable = (page: number, bbox: number[], rows: string[][]): PdfTable => ({ page, bbox, kind: 'text-gap', turned: false, grid: grid(rows) })
const truth = (id: string, page: number, bbox: number[] | null, rows: string[][]): TruthTable => ({
	id, page, bbox, pageSize: null, nRows: rows.length, nCols: rows[0].length,
	cells: rows.flatMap((r, i) => r.map((text, k) => ({ text, row: i, col: k, rowSpan: 1, colSpan: 1 }))),
})

test('box overlap', () => {
	assert.deepEqual(boxOverlap([0, 0, 10, 10], [0, 0, 10, 10]), { iou: 1, ofTruth: 1, ofPred: 1 })
	const o = boxOverlap([0, 0, 10, 10], [0, 0, 10, 5])
	assert.equal(o.ofTruth, 0.5)
	assert.equal(o.ofPred, 1)
	assert.equal(boxOverlap([0, 0, 1, 1], [2, 2, 3, 3]).iou, 0)
})

test('word overlap counts tokens as a multiset', () => {
	const w = wordOverlap(grid([['a', '1'], ['b', '1']]), truth('t', 1, null, [['a', '1'], ['c', '2']]).cells)
	assert.equal(w.recall, 0.5)
	assert.equal(w.precision, 0.5)
})

test('matching: bbox first, one-to-one, same page only, text fallback without bbox', () => {
	const rowsA = [['Gene', 'Count'], ['abc', '12'], ['def', '7']]
	const rowsB = [['Drug', 'Dose'], ['x', '5 mg'], ['y', '10 mg']]
	const truths = [truth('A', 2, [50, 100, 300, 200], rowsA), truth('B', 2, [50, 300, 300, 400], rowsB), truth('C', 3, [50, 100, 300, 200], rowsA)]
	const preds = [pdfTable(2, [50, 300, 300, 400], rowsB), pdfTable(2, [52, 98, 300, 198], rowsA), pdfTable(4, [50, 100, 300, 200], rowsA)]
	const m = matchTables(truths, preds).sort((a, b) => a.truth - b.truth)
	assert.deepEqual(m.map((x) => [x.truth, x.pred, x.by]), [[0, 1, 'bbox'], [1, 0, 'bbox']])
	const t = matchTables([truth('S', 1, null, rowsB)], [pdfTable(1, [0, 0, 1, 1], rowsA), pdfTable(1, [0, 0, 1, 1], rowsB)])
	assert.deepEqual(t.map((x) => [x.pred, x.by]), [[1, 'text']])
})

test('pubtables annotation → truth cells with spans, headers and projected row headers', () => {
	const t = pubtablesTruth({
		pmc_id: 'PMC1', split: 'val', structure_id: 'PMC1_table_0', exclude_for_structure: false, pdf_page_index: 2,
		pdf_full_page_bbox: [0, 0, 612, 792], pdf_table_bbox: [10, 20, 300, 400], rows: [{}, {}, {}], columns: [{}, {}],
		cells: [
			{ row_nums: [0], column_nums: [1, 0], is_column_header: true, is_projected_row_header: false, pdf_text_content: ' Group  A ' },
			{ row_nums: [1], column_nums: [0, 1], is_column_header: false, is_projected_row_header: true, pdf_text_content: 'Men' },
			{ row_nums: [2], column_nums: [0], is_column_header: false, is_projected_row_header: false, pdf_text_content: '' },
		],
	})
	assert.equal(t.page, 3)
	assert.deepEqual(t.pageSize, [612, 792])
	assert.deepEqual(t.cells, [
		{ text: 'Group A', row: 0, col: 0, rowSpan: 1, colSpan: 2, header: true },
		{ text: 'Men', row: 1, col: 0, rowSpan: 1, colSpan: 2, projectedRowHeader: true },
		{ text: '', row: 2, col: 0, rowSpan: 1, colSpan: 1 },
	])
})
