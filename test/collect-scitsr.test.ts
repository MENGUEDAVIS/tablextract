import { test } from 'node:test'
import assert from 'node:assert/strict'
import { truthOf as scitsrTruth, paperOf } from '../pipeline/pdf/collect-scitsr.ts'

test('scitsr structure → truth cells; paper id without version and table index', () => {
	const t = scitsrTruth('1309.2328v1.1', [{ id: 0, tex: 'x', content: ['Shared', 'Loads'], start_row: 0, end_row: 0, start_col: 0, end_col: 1 }, { id: 1, tex: '1', content: ['1'], start_row: 1, end_row: 2, start_col: 1, end_col: 1 }])
	assert.deepEqual(t.cells, [{ text: 'Shared Loads', row: 0, col: 0, rowSpan: 1, colSpan: 2 }, { text: '1', row: 1, col: 1, rowSpan: 2, colSpan: 1 }])
	assert.equal(t.nRows, 3)
	assert.equal(t.nCols, 2)
	assert.equal(paperOf('1309.2328v1.1.pdf'), '1309.2328')
	assert.equal(paperOf('cs0001020v2.12.pdf'), 'cs0001020')
})
