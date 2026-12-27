import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables } from '../src/html.ts'
import { alignGrid } from '../pipeline/pdf/synth-align.ts'
import type { Labels } from '../src/types.ts'

const table = (rows: string[][]) => parseTables(`<table>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`)[0]

const src = {
	grid: table([
		['Region', 'Revenue 2024', 'Revenue 2025'],
		['North America and Mexico', '$', '1,234'],
		['Europe', '$', '2,000'],
		['Total revenue', '$', '3,234'],
	]),
	labels: {
		kind: 'data',
		orientation: 'columns',
		rows: [{ role: 'header', level: 0 }, { role: 'data', level: 1 }, { role: 'data', level: 1 }, { role: 'total', level: 0 }],
		cols: [{ role: 'stub' }, { role: 'spacer' }, { role: 'data' }],
	} as Labels,
}
const opts = { refs: false, extra: ['Table 3: Revenue by region', 'Source: company filings.'], furniture: ['Annual Report 2025'] }

test('alignGrid: wrapped lines become continuation, merged columns and repeated headers align', () => {
	const pdf = table([
		['Table 3: Revenue by region', '', ''],
		['Region', 'Revenue', 'Revenue'],
		['', '2024', '2025'],
		['North America', '', ''],
		['and Mexico', '$ 1,234', ''],
		['Annual Report 2025', '', '7'],
		['Region', 'Revenue 2024', 'Revenue 2025'],
		['Europe', '$ 2,000', ''],
		['Total revenue', '$ 3,234', ''],
		['Source: company filings.', '', ''],
	])
	const { labels, srcRows, stats } = alignGrid(src, pdf, opts)
	assert.deepEqual(labels.rows.map((r) => r.role), ['note', 'header', 'continuation', 'data', 'continuation', 'note', 'header', 'data', 'total', 'note'])
	assert.deepEqual(srcRows, [-1, 0, 0, 1, 1, -1, 0, 2, 3, -1])
	assert.equal(labels.rows[4].level, 1)
	assert.equal(stats.repeats, 1)
	assert.deepEqual(labels.cols.map((c) => c.role), ['stub', 'data', 'spacer'], 'a column with no value text is a spacer')
})

test('alignGrid: page numbers are notes, prose-only grids are layout', () => {
	const page = table([['Europe', '$ 2,000'], ['Total revenue', '$ 3,234'], ['12', '']])
	assert.deepEqual(alignGrid(src, page, opts).labels.rows.map((r) => r.role), ['data', 'total', 'note'])
	const prose = table([['Readers should consult the', 'methodology section before'], ['comparing figures across', 'regions.']])
	const res = alignGrid(src, prose, { ...opts, extra: ['Readers should consult the methodology section before comparing figures across regions.'] })
	assert.equal(res.labels.kind, 'layout')
	assert.equal(res.layout, true)
})

test('alignGrid: a table broken across pages continues from the state of the previous page', () => {
	const p1 = table([['Region', 'Revenue 2024', 'Revenue 2025'], ['North America', '$ 1,234', '']])
	const a = alignGrid(src, p1, opts)
	const p2 = table([['and Mexico', '', ''], ['Europe', '$ 2,000', '']])
	const b = alignGrid(src, p2, { ...opts, state: a.state })
	assert.deepEqual(b.srcRows, [1, 2])
	assert.deepEqual(b.labels.rows.map((r) => r.role), [null, 'data'], 'a continuation at the top of a page is left unlabelled')
	const fresh = alignGrid(src, p2, opts)
	assert.deepEqual(fresh.labels.rows.map((r) => r.role), [null, 'data'])
})
