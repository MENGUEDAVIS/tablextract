import type { Cell, Grid, Labels } from './types.ts'

// Turns a labelled table into "cursed" variants with the same labels: missing or lying header markup,
// SEC-style currency and spacer columns, spacer rows, notes, zebra striping, stripped styling.

export type Labelled = { grid: Grid; labels: Labels }

const clone = <T>(x: T): T => structuredClone(x)

export function rng(seed: string): () => number {
	let h = 1779033703 ^ seed.length
	for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 3432918353)
	let a = (h << 13) | (h >>> 19)
	return () => {
		a |= 0
		a = (a + 0x6d2b79f5) | 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

const blankStyle = (): Cell['style'] => ({
	th: false, inThead: false, inTfoot: false, bold: false, italic: false, link: false, shaded: false,
	align: null, indent: 0, fontScale: 1, gapAbove: 0,
})

const newCell = (row: number, col: number, text = '', colSpan = 1): Cell => ({
	text, row, col, rowSpan: 1, colSpan, refs: [], nested: false, style: blankStyle(),
})

const sortCells = (g: Grid) => g.cells.sort((a, b) => a.row - b.row || a.col - b.col)

function covered(g: Grid): boolean[][] {
	const m = Array.from({ length: g.nRows }, () => new Array<boolean>(g.nCols).fill(false))
	for (const c of g.cells)
		for (let r = c.row; r < c.row + c.rowSpan; r++) for (let k = c.col; k < c.col + c.colSpan; k++) if (m[r]) m[r][k] = true
	return m
}

// Inserts an empty column before `at`. Cells spanning across the gap grow; uncovered slots get empty cells
// unless `fill` returns text for that row.
export function insertColumn(x: Labelled, at: number, fill: (r: number) => string | null = () => ''): Labelled {
	const g = x.grid
	for (const c of g.cells) {
		if (c.col >= at) c.col++
		else if (c.col + c.colSpan > at) c.colSpan++
	}
	g.nCols++
	const cov = covered(g)
	for (let r = 0; r < g.nRows; r++) {
		if (cov[r][at]) continue
		const text = fill(r)
		if (text === null) continue
		const cell = newCell(r, at, text)
		const right = g.cells.find((c) => c.row <= r && r < c.row + c.rowSpan && c.col === at + 1)
		if (right) cell.style = { ...right.style, bold: right.style.bold && !!text, indent: 0, align: null }
		g.cells.push(cell)
	}
	sortCells(g)
	x.labels.cols.splice(at, 0, { role: 'spacer' })
	return x
}

export function insertRow(x: Labelled, at: number, cells: (r: number, nCols: number) => Cell[], role: Labels['rows'][number]): Labelled {
	const g = x.grid
	for (const c of g.cells) {
		if (c.row >= at) c.row++
		else if (c.row + c.rowSpan > at) c.rowSpan++
	}
	g.nRows++
	const cov = covered(g)
	for (const c of cells(at, g.nCols)) if (!cov[at][c.col]) g.cells.push(c)
	sortCells(g)
	x.labels.rows.splice(at, 0, role)
	return x
}

const headerRows = (l: Labels) => l.rows.map((r, i) => (r.role === 'header' ? i : -1)).filter((i) => i >= 0)
const rowsWith = (l: Labels, role: string) => l.rows.map((r, i) => (r.role === role ? i : -1)).filter((i) => i >= 0)

export function stripHeaderMarkup(x: Labelled): Labelled {
	for (const c of x.grid.cells) { c.style.th = false; c.style.inThead = false; c.style.inTfoot = false }
	return x
}

export function boldHeaders(x: Labelled): Labelled {
	const hs = new Set(headerRows(x.labels))
	for (const c of x.grid.cells) if (hs.has(c.row)) { c.style.th = false; c.style.inThead = false; c.style.bold = !!c.text }
	return x
}

export function thOnStubs(x: Labelled): Labelled {
	const stubs = new Set(x.labels.cols.map((c, k) => (c.role === 'stub' ? k : -1)).filter((k) => k >= 0))
	for (const c of x.grid.cells) if (stubs.has(c.col)) c.style.th = true
	return x
}

export function dataInThead(x: Labelled): Labelled {
	const firstData = x.labels.rows.findIndex((r) => r.role === 'data')
	if (firstData < 0) return x
	for (const c of x.grid.cells) if (c.row <= firstData) c.style.inThead = true
	return x
}

export function stripStyling(x: Labelled): Labelled {
	for (const c of x.grid.cells) c.style = { ...blankStyle(), th: c.style.th, inThead: c.style.inThead, inTfoot: c.style.inTfoot }
	return x
}

export function zebra(x: Labelled, rand: () => number): Labelled {
	const parity = rand() < 0.5 ? 0 : 1
	for (const c of x.grid.cells) c.style.shaded = c.row % 2 === parity
	return x
}

export function indentByLevel(x: Labelled): Labelled {
	const stubs = new Set(x.labels.cols.map((c, k) => (c.role === 'stub' ? k : -1)).filter((k) => k >= 0))
	const first = stubs.size ? Math.min(...stubs) : 0
	for (const c of x.grid.cells) {
		const role = x.labels.rows[c.row]
		if (c.col === first && role && role.role !== 'header') c.style.indent = role.level
	}
	return x
}

export function boldSectionsAndTotals(x: Labelled): Labelled {
	for (const c of x.grid.cells) {
		const role = x.labels.rows[c.row]?.role
		if ((role === 'section' || role === 'total') && c.text) c.style.bold = true
	}
	return x
}

// SEC filings: "$" in its own cell before the first and total rows, ")" after negatives, spacer columns between periods.
export function secColumns(x: Labelled, rand: () => number): Labelled {
	const dataCols = x.labels.cols.map((c, k) => (c.role === 'data' ? k : -1)).filter((k) => k >= 0)
	const firstData = x.labels.rows.findIndex((r) => r.role === 'data')
	const totals = new Set(rowsWith(x.labels, 'total'))
	const dollarRow = (r: number) => r === firstData || totals.has(r)
	const numeric = (r: number, k: number) => {
		const c = x.grid.cells.find((c) => c.row === r && c.col === k)
		return !!c && /^\(?-?[\d,.]+\)?$/.test(c.text)
	}
	for (let i = dataCols.length - 1; i >= 0; i--) {
		const k = dataCols[i]
		if (rand() < 0.6) {
			const neg = new Set<number>()
			for (const c of x.grid.cells) if (c.col === k && /^\(.*[^)]$|^\(.*\)$/.test(c.text) && c.text.startsWith('(')) {
				c.text = c.text.replace(/\)$/, '')
				neg.add(c.row)
			}
			if (neg.size) insertColumn(x, k + 1, (r) => (neg.has(r) ? ')' : ''))
		}
		const pickSym = rand() < 0.8 ? '$' : rand() < 0.5 ? '\u20ac' : '\u00a3'
		insertColumn(x, k, (r) => (dollarRow(r) && x.labels.rows[r]?.role !== 'header' && numeric(r, k + 1) ? pickSym : ''))
		if (i > 0 && rand() < 0.7) insertColumn(x, k, () => '')
	}
	return x
}

export function spacerColumns(x: Labelled, rand: () => number): Labelled {
	for (let k = x.grid.nCols - 1; k > 0; k--) if (rand() < 0.35) insertColumn(x, k, () => '')
	return x
}

export function spacerRows(x: Labelled, rand: () => number): Labelled {
	const body = x.labels.rows.map((r, i) => (r.role !== 'header' ? i : -1)).filter((i) => i > 0)
	const picks = body.filter(() => rand() < 0.12).reverse()
	for (const at of picks)
		insertRow(x, at, (r, n) => (rand() < 0.5 ? [newCell(r, 0, '', n)] : Array.from({ length: n }, (_, k) => newCell(r, k))), { role: 'spacer', level: 0 })
	return x
}

const NOTES = [
	'Source: U.S. Census Bureau, American Community Survey',
	'Note: Figures may not add to totals due to rounding.',
	'(1) Includes discontinued operations.',
	'* Preliminary estimate',
	'\u2020 Not statistically significant at the 95% level.',
	'Source: Bureau of Labor Statistics',
	'a Restated to reflect the adoption of ASU 2016-02.',
	'Data as of the end of the period.',
	'Figures in brackets are negative.',
	'NA = not available',
]
const UNITS = ['(in millions, except per share data)', '(In thousands)', '(Dollars in millions)', 'Amounts in \u20ac thousands', '(percent)', 'Thousands of persons']

export function noteRows(x: Labelled, rand: () => number): Labelled {
	const n = x.grid.nCols
	if (rand() < 0.6) {
		const text = NOTES[Math.floor(rand() * NOTES.length)]
		const at = x.grid.nRows
		insertRow(x, at, (r) => [{ ...newCell(r, 0, text, rand() < 0.7 ? n : 1), style: { ...blankStyle(), italic: rand() < 0.3 } }], { role: 'note', level: 0 })
	}
	if (rand() < 0.4) {
		const text = UNITS[Math.floor(rand() * UNITS.length)]
		insertRow(x, 0, (r) => [newCell(r, 0, text, rand() < 0.5 ? n : 1)], { role: 'note', level: 0 })
	}
	return x
}

type Op = (x: Labelled, rand: () => number) => Labelled

const OPS: { op: Op; p: number }[] = [
	{ op: (x) => stripHeaderMarkup(x), p: 0.5 },
	{ op: (x) => boldHeaders(x), p: 0.25 },
	{ op: (x) => thOnStubs(x), p: 0.15 },
	{ op: (x) => dataInThead(x), p: 0.05 },
	{ op: (x) => stripStyling(x), p: 0.2 },
	{ op: zebra, p: 0.25 },
	{ op: (x) => indentByLevel(x), p: 0.4 },
	{ op: (x) => boldSectionsAndTotals(x), p: 0.4 },
	{ op: secColumns, p: 0.2 },
	{ op: spacerColumns, p: 0.1 },
	{ op: spacerRows, p: 0.2 },
	{ op: noteRows, p: 0.3 },
]

export function curse(x: Labelled, seed: string): Labelled {
	const rand = rng(seed)
	let y = clone(x)
	let applied = 0
	for (const { op, p } of OPS) if (rand() < p) { y = op(y, rand); applied++ }
	if (!applied) y = stripHeaderMarkup(y)
	return y
}
