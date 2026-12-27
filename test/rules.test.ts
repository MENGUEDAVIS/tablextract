import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables } from '../src/html.ts'
import { applyRules } from '../src/rules.ts'
import type { Labels } from '../src/types.ts'

const grid = parseTables(`<table>
<tr><td>Item</td><td>2024</td><td></td></tr>
<tr><td>Apples</td><td>10</td><td></td></tr>
<tr><td>Pears</td><td>20</td><td></td></tr>
<tr><td></td><td></td><td></td></tr>
<tr><td>Total</td><td>30</td><td></td></tr>
</table>`)[0]

test('applyRules: totals, blank rows, empty columns, stub', () => {
	const labels: Labels = {
		kind: 'data',
		orientation: 'columns',
		rows: [{ role: 'header', level: 0 }, { role: 'data', level: 0 }, { role: 'data', level: 0 }, { role: 'data', level: 0 }, { role: 'data', level: 0 }],
		cols: [{ role: 'data' }, { role: 'data' }, { role: 'data' }],
	}
	const fixed = applyRules(grid, labels)
	assert.deepEqual(fixed.rows.map((r) => r.role), ['header', 'data', 'data', 'spacer', 'total'])
	assert.deepEqual(fixed.cols.map((c) => c.role), ['stub', 'data', 'spacer'])
	assert.equal(labels.rows[4].role, 'data', 'input labels are not modified')
})

test('applyRules: leaves layout tables and shape mismatches alone', () => {
	const layout: Labels = { kind: 'layout', orientation: 'columns', rows: [], cols: [] }
	assert.equal(applyRules(grid, layout), layout)
})
