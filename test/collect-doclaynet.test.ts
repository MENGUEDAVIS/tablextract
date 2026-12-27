import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classify, coveredBy } from '../pipeline/pdf/collect-doclaynet.ts'
import type { PdfTable } from '../src/pdf/index.ts'

const table = (bbox: number[]): PdfTable => ({ page: 1, bbox, kind: 'text-gap', turned: false, grid: { source: 'pdf', nRows: 2, nCols: 2, cells: [], caption: null, attrs: {}, depth: 0 } })

test('coveredBy sums the overlap with several boxes, capped at 1', () => {
	assert.equal(coveredBy([0, 0, 10, 10], [[0, 0, 5, 10], [5, 0, 10, 10]]), 1)
	assert.equal(coveredBy([0, 0, 10, 10], [[0, 0, 10, 2]]), 0.2)
	assert.equal(coveredBy([0, 0, 10, 10], []), 0)
})

test('classify: overlap with Table boxes, held tables and recall', () => {
	const boxes = [
		{ cat: 'Table', bbox: [0, 100, 100, 200] },
		{ cat: 'Text', bbox: [0, 300, 100, 340] },
		{ cat: 'Table', bbox: [0, 500, 100, 600] },
	]
	const c = classify([table([0, 100, 100, 200]), table([0, 300, 100, 340]), table([0, 40, 100, 140])], boxes)
	assert.deepEqual(c.found.map((f) => [f.inTable, f.holdsTable, f.cats]), [[1, true, []], [0, false, ['Text']], [0.4, false, []]])
	assert.equal(c.truth, 2)
	assert.equal(c.truthFound, 1)
})
