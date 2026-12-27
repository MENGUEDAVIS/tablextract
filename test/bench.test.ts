import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseTables } from '../src/html.ts'
import { euro, gridToHtml, transform, nonEnglish } from '../pipeline/bench/slices.ts'
import { seededSubset } from '../pipeline/bench/common.ts'
import { headerPathAccuracy } from '../pipeline/bench/metric.ts'
import { pairedBootstrap, cellF1 } from '../pipeline/bench/stats.ts'
import { spanCells } from '../pipeline/bench/collect.ts'
import type { Row } from '../pipeline/bench/score.ts'

test('euro swaps separators only inside numbers', () => {
	assert.equal(euro('1,234.5'), '1.234,5')
	assert.equal(euro('$294,866'), '$294.866')
	assert.equal(euro('(1,234)'), '(1.234)')
	assert.equal(euro('3.14 and 2,000,000'), '3,14 and 2.000.000')
	assert.equal(euro('2024'), '2024')
	assert.equal(euro('Hello, world.'), 'Hello, world.')
})

test('markup-stripped slice keeps text and spans but drops th, thead and bold', () => {
	const html = '<table><thead><tr><th colspan="2"><b>Head</b></th></tr></thead><tr><td rowspan="2">a</td><td style="font-weight:bold">1</td></tr><tr><td>2</td></tr></table>'
	const out = transform('strip', html)!
	assert.doesNotMatch(out, /<th|<thead|<b>|style=/)
	const a = parseTables(html)[0], b = parseTables(out)[0]
	assert.deepEqual(b.cells.map((c) => [c.text, c.row, c.col, c.rowSpan, c.colSpan]), a.cells.map((c) => [c.text, c.row, c.col, c.rowSpan, c.colSpan]))
	assert.ok(b.cells.every((c) => !c.style.th && !c.style.inThead && !c.style.bold))
})

test('rtl slice sets dir on the table only', () => {
	assert.equal(transform('rtl', '<table class="x"><tr><td>a</td></tr></table>'), '<table dir="rtl" class="x"><tr><td>a</td></tr></table>')
	assert.equal(transform('rtl', '<table dir="ltr"><tr><td>a</td></tr></table>'), '<table dir="rtl"><tr><td>a</td></tr></table>')
})

test('gridToHtml escapes text', () => {
	const g = parseTables('<table><tr><td>a &amp; b &lt;c&gt;</td></tr></table>')[0]
	assert.equal(parseTables(gridToHtml(g))[0].cells[0].text, 'a & b <c>')
})

test('seeded subsets are fixed and nested', () => {
	const ids = Array.from({ length: 500 }, (_, i) => `t${i}`)
	const a = seededSubset(ids, 100), b = seededSubset([...ids].reverse(), 30)
	assert.deepEqual(b, a.slice(0, 30))
})

test('non-English detection', () => {
	assert.ok(nonEnglish('other', 'Bevölkerung Einwohner Gemeinde Fläche Bürgermeister Größe'))
	assert.ok(nonEnglish('other', 'Население городов России'))
	assert.ok(!nonEnglish('other', 'Total revenue for the year and number of employees'))
	assert.ok(nonEnglish('non-en', 'anything'))
})

test('header-path accuracy counts exact paths among found values', () => {
	const gold = [[{ path: ['Name'], value: 'A', stub: true as const }, { path: ['2024', 'Q1'], value: '5' }, { path: ['2024', 'Q2'], value: '6' }]]
	const pred = [[{ path: ['Name'], value: 'A' }, { path: ['2024', 'Q1'], value: '5' }, { path: ['Q2'], value: '6' }]]
	assert.deepEqual(headerPathAccuracy(gold, pred), { hpaN: 3, hpaOk: 2 })
})

test('paired bootstrap: identical tools differ by 0, a better tool is significant', () => {
	const row = (id: string, tp: number): Row => ({ id, category: 'c', tool: 't', p: tp / 10, r: tp / 10, f1: tp / 10, exact: tp === 10, tpP: tp, tpR: tp, nGold: 10, nPred: 10, hpaN: 0, hpaOk: 0, crash: false, timeout: false, ms: 1, cost: 0, goldKind: 'data', predKind: 'data' })
	const a = Array.from({ length: 50 }, (_, i) => row(`t${i}`, 9))
	const b = Array.from({ length: 50 }, (_, i) => row(`t${i}`, i % 2 ? 9 : 5))
	const same = pairedBootstrap(a, a, (rs) => cellF1(rs).f1)!
	assert.equal(same.diff, 0)
	const r = pairedBootstrap(a, b, (rs) => cellF1(rs).f1)!
	assert.ok(r.diff > 0 && r.p < 0.05 && r.ci[0] > 0)
})

test('pdf-tools grids become span cells', () => {
	const cells = spanCells([['A', ''], ['x', 'y']], [[0, 0, 1, 2]])!
	assert.deepEqual(cells, [{ text: 'A', row: 0, col: 0, rowSpan: 1, colSpan: 2 }, { text: 'x', row: 1, col: 0, rowSpan: 1, colSpan: 1 }, { text: 'y', row: 1, col: 1, rowSpan: 1, colSpan: 1 }])
})
