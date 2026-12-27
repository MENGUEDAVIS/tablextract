import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockSum, parseNumber, rowFeatures } from '../src/features.ts'
import { parseTables, expand } from '../src/html.ts'

test('blockSum: totals above and below, text and stop rows end a block', () => {
	const g = parseTables('<table><tr><td>A</td><td>2019</td></tr><tr><td>x</td><td>40</td></tr><tr><td>y</td><td>60</td></tr><tr><td>Total</td><td>100</td></tr><tr><td>z</td><td>n/a</td></tr><tr><td>w</td><td>100</td></tr></table>')[0]
	const m = expand(g)
	assert.equal(blockSum(m, 3, -1), true)
	assert.equal(blockSum(m, 2, -1), false)
	assert.equal(blockSum(m, 0, 1), false)
	assert.equal(blockSum(m, 5, -1), false)
	assert.equal(blockSum(m, 3, -1, true, (j) => j === 1), true)
})

test('row features of a 1000-row table take well under a few seconds', () => {
	const rows = Array.from({ length: 1000 }, (_, i) => `<tr><td>Item ${i}</td>${Array.from({ length: 8 }, (_, k) => `<td>${(i * 37 + k * 11) % 1000},${100 + k}</td>`).join('')}</tr>`).join('')
	const g = parseTables(`<table><tr><th>Name</th>${'<th>Y</th>'.repeat(8)}</tr>${rows}</table>`)[0]
	const t = performance.now()
	assert.equal(rowFeatures(g).length, 1001)
	assert.ok(performance.now() - t < 5000)
})

// The slot-by-slot walk blockSum used before prefix sums: the fast version must agree with it everywhere.
function blockSumWalk(m: ReturnType<typeof expand>, r: number, dir: -1 | 1, strict = true, stop: (row: number) => boolean = () => false): boolean {
	let numeric = 0, hits = 0, big = false
	const num = m.map((row, i) => row.map((x, k) => (x && x.row === i && x.col === k && x.text.trim() ? parseNumber(x.text) : undefined)))
	for (let k = 0; k < m[r].length; k++) {
		const v = num[r][k]
		if (v === null || v === undefined) continue
		numeric++
		big ||= Math.abs(v) >= 100
		if (Math.abs(v) < 10) continue
		const dec = /[.,](\d{1,2})\)?%?$/.exec(m[r][k]!.text.trim())?.[1].length ?? 0
		let sum = 0, n = 0
		for (let i = r + dir; i >= 0 && i < m.length; i += dir) {
			const xv = num[i][k]
			if (xv === undefined) continue
			if (xv === null) break
			sum += xv
			n++
			if (n < 2 || Math.abs(sum - v) > (strict ? n * 0.51 * 10 ** -dec : Math.max(0.01 * Math.abs(v), n * 0.51 * 10 ** -dec))) continue
			let j = i + dir
			while (j >= 0 && j < m.length && num[j][k] === undefined) j += dir
			if (j < 0 || j >= m.length || num[j][k] === null || stop(j)) { hits++; break }
		}
	}
	return hits >= Math.min(2, numeric) && hits / numeric >= 0.5 && (numeric > 1 || big)
}

test('blockSum with prefix sums agrees with the slot-by-slot walk on random tables', () => {
	let seed = 7
	const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31)
	const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]
	let agree = 0, positive = 0
	for (let t = 0; t < 300; t++) {
		const nRows = 2 + Math.floor(rnd() * 30), nCols = 1 + Math.floor(rnd() * 4)
		const vals: string[][] = []
		for (let i = 0; i < nRows; i++) {
			vals.push(Array.from({ length: nCols }, () => pick(['', 'x', 'n/a', '-', String(Math.floor(rnd() * 40)), (rnd() * 30).toFixed(1), (rnd() * 30).toFixed(2), String(Math.floor(rnd() * 2000)), '(12)', '1,234']))) 
			// some rows are sums of the run above (exact, or off by a rounding unit)
			if (i >= 2 && rnd() < 0.3) for (let k = 0; k < nCols; k++) {
				let s = 0, n = 0
				for (let q = i - 1; q >= 0; q--) { const x = parseNumber(vals[q][k]); if (vals[q][k] === '') continue; if (x === null) break; s += x; n++; if (n >= 2 && rnd() < 0.4) break }
				vals[i][k] = (s + pick([0, 0, 0, 0.01, 0.05, 1])).toFixed(pick([0, 1, 2]))
			}
		}
		const g = parseTables(`<table>${vals.map((row) => `<tr>${row.map((v) => `<td>${v}</td>`).join('')}</tr>`).join('')}</table>`)[0]
		const m = expand(g)
		const stops = new Set(Array.from({ length: nRows }, (_, i) => i).filter(() => rnd() < 0.15))
		const stopList = [...stops].sort((a, b) => a - b)
		for (let r = 0; r < nRows; r++) for (const dir of [-1, 1] as const) for (const strict of [true, false]) for (const stop of [undefined, (j: number) => stops.has(j)]) {
			const want = blockSumWalk(m, r, dir, strict, stop)
			assert.equal(blockSum(m, r, dir, strict, stop), want, `table ${t} row ${r} dir ${dir} strict ${strict} stop ${!!stop}`)
			if (stop) assert.equal(blockSum(m, r, dir, strict, stopList), want, `table ${t} row ${r} dir ${dir} strict ${strict} stop list`)
			agree++
			if (want) positive++
		}
	}
	assert.ok(positive > 200, `only ${positive} positives of ${agree}`)
})
