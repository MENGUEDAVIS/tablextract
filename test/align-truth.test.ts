import { test } from 'node:test'
import assert from 'node:assert/strict'
import { alignTruth } from '../pipeline/pdf/align-truth.ts'
import type { TruthCell } from '../pipeline/pdf/structure-score.ts'
import type { Cell, Grid } from '../src/types.ts'

const style = { th: false, inThead: false, inTfoot: false, bold: false, italic: false, link: false, shaded: false, align: null, indent: 0, fontScale: 1, gapAbove: 0 }
const grid = (rows: string[][]): Grid => {
	const cells: Cell[] = []
	rows.forEach((r, i) => r.forEach((text, k) => cells.push({ text, row: i, col: k, rowSpan: 1, colSpan: 1, refs: [], nested: false, style })))
	return { source: 'pdf', nRows: rows.length, nCols: rows[0].length, cells, caption: null, attrs: {}, depth: 0 }
}
const t = (text: string, row: number, col: number, extra: Partial<TruthCell> = {}): TruthCell => ({ text, row, col, rowSpan: 1, colSpan: 1, ...extra })

const truth: TruthCell[] = [
	t('', 0, 0, { rowSpan: 2, header: true }),
	t('Years Ended December 31,', 0, 1, { colSpan: 2, header: true }),
	t('2006', 1, 1, { header: true }),
	t('2005', 1, 2, { header: true }),
	t('Revenues', 2, 0, { colSpan: 3, projectedRowHeader: true }),
	t('Premiums', 3, 0), t('100', 3, 1), t('90', 3, 2),
	t('Net investment income from operations', 4, 0), t('50', 4, 1), t('40', 4, 2),
	t('Total revenues', 5, 0), t('150', 5, 1), t('130', 5, 2),
]

test('alignTruth: header levels, projected row headers, wrapped lines and rule totals', () => {
	const g = grid([
		['', 'Years Ended December 31,', ''],
		['', '2006', '2005'],
		['Revenues', '', ''],
		['Premiums', '100', '90'],
		['Net investment income', '50', '40'],
		['from operations', '', ''],
		['Total revenues', '150', '130'],
	])
	const { labels, stats } = alignTruth(g, truth)
	assert.deepEqual(labels.rows.map((r) => r.role), ['header', 'header', 'section', 'data', 'data', 'continuation', 'total'])
	assert.deepEqual(labels.rows.map((r) => r.level), [0, 1, 0, 1, 1, 1, 1])
	assert.deepEqual(labels.cols.map((c) => c.role), ['stub', 'data', 'data'])
	assert.equal(stats.ok, true)
	assert.equal(stats.gridCoverage, 1)
})

test('alignTruth: title outside the truth table is a note', () => {
	const g = grid([
		['Consolidated Statements of Income', '', ''],
		['', 'Years Ended December 31,', ''],
		['', '2006', '2005'],
		['Revenues', '', ''],
		['Premiums', '100', '90'],
		['Net investment income from operations', '50', '40'],
		['Total revenues', '150', '130'],
	])
	const { labels } = alignTruth(g, truth)
	assert.deepEqual(labels.rows.map((r) => r.role), ['note', 'header', 'header', 'section', 'data', 'data', 'total'])
})

test('alignTruth: with bad structure only unambiguous rows keep a role', () => {
	const g = grid([
		['', 'Years Ended December 31,', ''],
		['', '2006', '2005'],
		['Revenues', '', ''],
		['Premiums Net investment income from operations', '100 50', '90 40'],
		['Total revenues', '150', '130'],
	])
	const loose = alignTruth(g, truth)
	const strict = alignTruth(g, truth, { f1: 0.5 })
	assert.equal(strict.stats.strict, true)
	assert.deepEqual(strict.labels.rows.map((r) => r.role), ['header', 'header', 'section', null, 'total'])
	assert.equal(loose.labels.rows[3].role, 'data')
})

test('alignTruth: a row mixing header and body cells stays null', () => {
	const g = grid([
		['', 'Years Ended December 31,', ''],
		['Revenues', '2006', '2005'],
		['Premiums', '100', '90'],
		['Net investment income from operations', '50', '40'],
		['Total revenues', '150', '130'],
	])
	const { labels } = alignTruth(g, truth)
	assert.equal(labels.rows[1].role, null)
	assert.equal(labels.rows[2].role, 'data')
})

test('alignTruth: without header annotations rows above the first number stay null', () => {
	const plain = truth.map(({ header, projectedRowHeader, ...c }) => c)
	const g = grid([
		['', 'Years Ended December 31,', ''],
		['', '2006', '2005'],
		['Premiums', '100', '90'],
		['Net investment income from operations', '50', '40'],
	])
	const { labels } = alignTruth(g, plain.filter((c) => c.text !== 'Revenues' && !/^(?:Total revenues|150|130)$/.test(c.text)))
	assert.deepEqual(labels.rows.map((r) => r.role), [null, null, 'data', 'data'])
})

test('alignTruth: repeated row labels across sections still give the truth stub', () => {
	const rows = [['', '2014', '2013'], ['Revenue:', '', ''], ['Domestic', '100', '90'], ['International', '50', '40'], ['Consolidated', '150', '130'], ['Profit:', '', ''], ['Domestic', '20', '10'], ['International', '30', '40'], ['Consolidated', '50', '50']]
	const tr: TruthCell[] = []
	rows.forEach((r, i) => {
		if (i === 0) r.forEach((x, k) => tr.push(t(x, 0, k, { header: true })))
		else if (!r[1]) tr.push(t(r[0], i, 0, { colSpan: 3, projectedRowHeader: true }))
		else r.forEach((x, k) => tr.push(t(x, i, k)))
	})
	const { labels } = alignTruth(grid(rows), tr)
	assert.deepEqual(labels.cols.map((c) => c.role), ['stub', 'data', 'data'])
	assert.deepEqual(labels.rows.map((r) => r.role), ['header', 'section', 'data', 'data', 'total', 'section', 'data', 'data', 'total'])
})

test('alignTruth: merged columns keep row roles under bad structure', () => {
	const g = grid([
		['', 'Years Ended December 31,'],
		['', '2006 2005'],
		['Revenues', ''],
		['Premiums', '100 90'],
		['Net investment income from operations', '50 40'],
		['Total revenues', '150 130'],
	])
	const { labels } = alignTruth(g, truth, { f1: 0.4 })
	assert.deepEqual(labels.rows.map((r) => r.role), ['header', 'header', 'section', 'data', 'data', 'total'])
})

test('alignTruth: a wrapped label above its values leaves the fragment null', () => {
	const g = grid([
		['', 'Years Ended December 31,', ''],
		['', '2006', '2005'],
		['Revenues', '', ''],
		['Premiums', '100', '90'],
		['Net investment income', '', ''],
		['from operations', '50', '40'],
		['Total revenues', '150', '130'],
	])
	for (const f1 of [1, 0.5]) assert.deepEqual(alignTruth(g, truth, { f1 }).labels.rows.map((r) => r.role), ['header', 'header', 'section', 'data', null, 'data', 'total'])
})
