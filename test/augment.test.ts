import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables, expand } from '../src/html.ts'
import { curse, secColumns, type Labelled } from '../src/augment.ts'
import { rowFeatures, colFeatures, tableFeatures, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } from '../src/features.ts'

const base = (): Labelled => {
	const grid = parseTables(`<table>
		<thead><tr><th rowspan=2>Item</th><th colspan=2>Year</th></tr><tr><th>2024</th><th>2023</th></tr></thead>
		<tr><td>Net sales:</td><td></td><td></td></tr>
		<tr><td style="padding-left:1em">Products</td><td>294,866</td><td>(298,085)</td></tr>
		<tr><td style="padding-left:1em">Services</td><td>96,169</td><td>85,200</td></tr>
		<tr><td><b>Total net sales</b></td><td>391,035</td><td>383,285</td></tr>
	</table>`)[0]
	return {
		grid,
		labels: {
			kind: 'data',
			orientation: 'columns',
			rows: [{ role: 'header', level: 0 }, { role: 'header', level: 1 }, { role: 'section', level: 0 }, { role: 'data', level: 1 }, { role: 'data', level: 1 }, { role: 'total', level: 0 }],
			cols: [{ role: 'stub' }, { role: 'data' }, { role: 'data' }],
		},
	}
}

const valid = (x: Labelled) => {
	const g = x.grid
	assert.equal(x.labels.rows.length, g.nRows)
	assert.equal(x.labels.cols.length, g.nCols)
	const seen = new Set<string>()
	for (const c of g.cells)
		for (let r = c.row; r < c.row + c.rowSpan; r++)
			for (let k = c.col; k < c.col + c.colSpan; k++) {
				assert.ok(r < g.nRows && k < g.nCols, 'cell inside grid')
				assert.ok(!seen.has(`${r},${k}`), `slot ${r},${k} covered once`)
				seen.add(`${r},${k}`)
			}
}

test('every cursed variant keeps grid and labels in sync', () => {
	for (let s = 0; s < 300; s++) valid(curse(base(), `seed${s}`))
})

test('SEC columns put $ and ) in their own spacer columns', () => {
	const x = secColumns(base(), () => 0.1)
	valid(x)
	const m = expand(x.grid).map((r) => r.map((c) => c?.text ?? null))
	const products = m[3]
	assert.ok(products.includes('$'))
	assert.ok(products.includes('(298,085'))
	assert.ok(products.includes(')'))
	assert.equal(x.labels.cols.filter((c) => c.role === 'data').length, 2)
})

test('feature vectors match their name lists', () => {
	const { grid } = base()
	assert.ok(rowFeatures(grid).every((f) => f.length === ROW_FEATURES.length && f.every(Number.isFinite)))
	assert.ok(colFeatures(grid).every((f) => f.length === COL_FEATURES.length && f.every(Number.isFinite)))
	assert.equal(tableFeatures(grid).length, TABLE_FEATURES.length)
})
