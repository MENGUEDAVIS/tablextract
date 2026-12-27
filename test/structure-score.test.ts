import { test } from 'node:test'
import assert from 'node:assert/strict'
import { adjacencyRelations, adjacencyScore, exactTable, structureScore, aggregate, normText, type SpanCell } from '../pipeline/pdf/structure-score.ts'

const c = (text: string, row: number, col: number, rowSpan = 1, colSpan = 1): SpanCell => ({ text, row, col, rowSpan, colSpan })

// | Item  | 2024 | 2023 |
// | Sales |  10  |  9   |
// | Costs |      |  4   |
const truth = [c('Item', 0, 0), c('2024', 0, 1), c('2023', 0, 2), c('Sales', 1, 0), c('10', 1, 1), c('9', 1, 2), c('Costs', 2, 0), c('', 2, 1), c('4', 2, 2)]

test('normText keeps letters and digits only', () => {
	assert.equal(normText(' Net  Sales......'), 'netsales')
	assert.equal(normText('$'), '')
	assert.equal(normText('(1,234)'), '1234')
})

test('adjacency relations skip blank cells to the nearest non-empty neighbour', () => {
	const rel = adjacencyRelations(truth).map((r) => r.replaceAll('\u0001', ' ')).sort()
	assert.ok(rel.includes('costs 4 h'), 'blank cell skipped horizontally')
	assert.ok(rel.includes('10 2024 v') === false)
	assert.ok(rel.includes('2024 10 v'))
	assert.ok(!rel.some((r) => r.startsWith('10 ') && r.endsWith(' v')), 'nothing below 10 but a blank')
	assert.equal(rel.length, 10)
})

test('identical structure scores 1 and is exact, also with extra empty rows and columns', () => {
	const s = structureScore(truth, truth)
	assert.equal(s.f1, 1)
	assert.equal(s.exact, true)
	const padded = [...truth.map((x) => ({ ...x, row: x.row + 1, col: x.col * 2 })), c('', 0, 0), c('$', 1, 1)]
	assert.equal(structureScore(padded, truth).f1, 1)
	assert.equal(exactTable(padded, truth), true)
})

test('a merged row loses relations and is not exact', () => {
	const merged = [c('Item', 0, 0), c('2024', 0, 1), c('2023', 0, 2), c('Sales Costs', 1, 0), c('10', 1, 1), c('9 4', 1, 2)]
	const s = adjacencyScore(merged, truth)
	assert.ok(s.f1 < 1 && s.f1 > 0)
	assert.equal(s.tp, 3) // item>2024, 2024>2023, 2024 v 10
	assert.equal(exactTable(merged, truth), false)
})

test('spanning cells relate to every neighbour along the span', () => {
	const t = [c('Years', 0, 1, 1, 2), c('2024', 1, 1), c('2023', 1, 2), c('Label', 0, 0, 2, 1)]
	const rel = adjacencyRelations(t).map((r) => r.replaceAll('\u0001', ' ')).sort()
	assert.deepEqual(rel, ['2024 2023 h', 'label 2024 h', 'label years h', 'years 2023 v', 'years 2024 v'])
	// same text, different span: relations equal but not exact
	const flat = [c('Years', 0, 1), c('', 0, 2), c('2024', 1, 1), c('2023', 1, 2), c('Label', 0, 0, 2, 1)]
	assert.equal(exactTable(flat, t), false)
	assert.ok(adjacencyScore(flat, t).recall < 1)
})

test('aggregate counts misses as zero', () => {
	const s = structureScore(truth, truth)
	const a = aggregate([s, null], [adjacencyRelations(truth).length])
	assert.equal(a.tables, 2)
	assert.equal(a.meanF1, 0.5)
	assert.equal(a.exactRate, 0.5)
	assert.equal(a.precision, 1)
	assert.equal(a.recall, 0.5)
})
