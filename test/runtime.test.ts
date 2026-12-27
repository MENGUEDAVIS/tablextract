import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { loadModel, predict, decide, viterbi } from '../src/runtime/index.ts'
import { probs, argmax, quantize } from '../src/runtime/model.ts'
import { parseTables } from '../src/html.ts'
import { ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } from '../src/features.ts'

// tiny.bin: small LightGBM models on synthetic features packed by pipeline/pack.py (test/fixtures/runtime/make.py);
// expected.json: LightGBM's Booster.predict on held-out vectors.
const dir = new URL('./fixtures/runtime/', import.meta.url)
const bin = readFileSync(new URL('tiny.bin', dir))
const expected = JSON.parse(readFileSync(new URL('expected.json', dir), 'utf8')) as Record<string, { names: string[]; x: number[][]; p: number[][] }>

test('packed models reproduce LightGBM predictions', () => {
	const model = loadModel(bin)
	assert.deepEqual(model.rowClasses, ['header', 'data', 'section', 'total', 'note', 'spacer', 'continuation'])
	const lists: Record<string, string[]> = { row: ROW_FEATURES, col: COL_FEATURES, kind: TABLE_FEATURES, orientation: TABLE_FEATURES }
	for (const [name, c] of Object.entries(expected)) {
		let maxDiff = 0
		c.x.forEach((x, i) => {
			const own = lists[name].map((f) => (c.names.includes(f) ? x[c.names.indexOf(f)] : 0))
			const p = probs(model.trees[name], own, own)
			assert.equal(argmax(p), argmax(c.p[i]), `${name} #${i}`)
			for (let k = 0; k < p.length; k++) maxDiff = Math.max(maxDiff, Math.abs(p[k] - c.p[i][k]))
		})
		assert.ok(maxDiff < 2e-3, `${name}: max prob diff ${maxDiff}`)
	}
})

test('loadModel accepts ArrayBuffer and rejects other files', () => {
	const ab = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength)
	assert.equal(loadModel(ab).run, 'fixture')
	assert.throws(() => loadModel(new Uint8Array([1, 2, 3, 4, 5, 6])), /not a cursed.bin/)
})

test('features are quantized like export-features.ts', () => {
	assert.equal(quantize(0.33333333), 3333)
	assert.equal(quantize(NaN), -10000)
	assert.equal(quantize(Infinity), -10000)
	assert.equal(quantize(2723), 27230000)
})

test('predict returns roles, probabilities and header levels for every row and column', () => {
	const model = loadModel(bin)
	const grid = parseTables('<table><tr><th>Region</th><th>2023</th><th></th></tr><tr><th></th><th>$m</th><th></th></tr><tr><td>North</td><td>1,234</td><td>$</td></tr><tr><td>South</td><td>2,345</td><td>$</td></tr><tr><td>Total</td><td>3,579</td><td>$</td></tr></table>')[0]
	const p = predict(model, grid)
	assert.equal(p.rows.length, grid.nRows)
	assert.equal(p.cols.length, grid.nCols)
	assert.ok(model.kindClasses.includes(p.kind) && p.kindProb >= 0.5)
	assert.ok(Math.abs(p.orientationProbs.reduce((a, b) => a + b, 0) - 1) < 1e-9)
	for (const r of p.rows) assert.equal(r.probs.length, model.rowClasses.length)
	let h = 0
	for (const r of p.rows) assert.equal(r.level, r.role === 'header' ? h++ : 0)
})

test('rules: symbol-only columns become spacers, blank rows spacers; model-only leaves them', () => {
	const model = loadModel(bin)
	const grid = parseTables('<table><tr><td>Region</td><td>Sales</td><td></td></tr><tr><td></td><td></td><td></td></tr><tr><td>North</td><td>1,234</td><td>%</td></tr><tr><td>South</td><td>2,345</td><td>%</td></tr></table>')[0]
	const R = model.rowClasses, C = model.colClasses
	const one = (n: number, i: number) => Array.from({ length: n }, (_, k) => (k === i ? 0.9 : 0.1 / (n - 1)))
	const rowProbs = [one(R.length, R.indexOf('header')), one(R.length, R.indexOf('data')), one(R.length, R.indexOf('data')), one(R.length, R.indexOf('data'))]
	const colProbs = [one(C.length, C.indexOf('stub')), one(C.length, C.indexOf('data')), one(C.length, C.indexOf('data'))]
	const plain = decide(model, grid, rowProbs, colProbs, {})
	assert.deepEqual(plain.cols, ['stub', 'data', 'data'])
	assert.equal(plain.rows[1], 'data')
	const ruled = decide(model, grid, rowProbs, colProbs, { rows: ['rule-blank'], cols: 'spacer' })
	assert.deepEqual(ruled.cols, ['stub', 'data', 'spacer'])
	assert.deepEqual(ruled.rows, ['header', 'spacer', 'data', 'data'])
})

test('viterbi: transitions override an uncertain row, pinned rows are kept', () => {
	// classes: 0 header, 1 data; header -> header is unlikely after data
	const s = { weight: 1, start: [0.9, 0.1], trans: [[0.5, 0.5], [0.01, 0.99]] }
	const p = [[0.9, 0.1], [0.1, 0.9], [0.55, 0.45], [0.1, 0.9]]
	assert.deepEqual(viterbi(p, { ...s, weight: 0 }, null), [0, 1, 0, 1])
	assert.deepEqual(viterbi(p, s, null), [0, 1, 1, 1])
	const pinned = viterbi(p, s, [-1, -1, 0, -1])
	assert.equal(pinned[2], 0)
})

test('runtime and the code it imports use no Node APIs', () => {
	for (const f of ['runtime/index.ts', 'runtime/model.ts', 'features.ts', 'html.ts', 'rules.ts', 'types.ts']) {
		const src = readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8').replace(/\/\/.*$/gm, '')
		assert.ok(!/from 'node:|require\(|\bBuffer\b|\bprocess\./.test(src), f)
	}
})

// The shipped model: pipeline/ship.sh writes data/release/parity.json (runtime vs LightGBM on every val table).
test('shipped model parity >= 99.9%', { skip: !existsSync('data/release/parity.json') || !existsSync('models/cursed.bin') }, () => {
	const r = JSON.parse(readFileSync('data/release/parity.json', 'utf8'))
	for (const [k, v] of Object.entries(r.model_parity as Record<string, { rate: number }>)) assert.ok(v.rate >= 0.999, `${k} ${v.rate}`)
	assert.equal(r.feature_parity.mismatched, 0)
	const model = loadModel(readFileSync('models/cursed.bin'))
	assert.equal(model.run, r.run)
})
