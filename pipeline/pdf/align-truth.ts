import { parseNumber, cellType } from '../../src/features.ts'
import { applyRules } from '../../src/rules.ts'
import type { Grid, Labels, RowRole } from '../../src/types.ts'
import { normText, type TruthCell } from './structure-score.ts'

// Labels for a parsed grid from annotated table structure (FinTabNet.c, ICDAR 2013, PubTables-1M, SciTSR).
// 1. Tokens (whitespace words, normalized as in structure-score.ts) of the grid and of the truth cells, both in reading
//    order, are aligned by longest common subsequence; leftover grid tokens go to an unused equal truth token nearest
//    to where the row/column already maps. Each grid cell maps to the truth cell holding most of its tokens.
// 2. Row roles: rows whose new truth cells are column headers -> header (level = order from the top), projected row
//    headers -> section, other cells -> data; a row made only of truth cells that started in a row above -> continuation;
//    rows with no truth tokens above/below the table -> note (null when they hold numbers: likely another table).
//    Rows mixing header and body cells stay null. Without header annotations (ICDAR 2013) rows above the first truth
//    row with a number stay null.
// 3. src/rules.ts applyRules (the labelling conventions: totals, blank rows, titles, stub and spacer columns); if that
//    finds no stub, the grid column holding truth column 0's text labels is the stub.
// 4. When the grid's structure disagrees with the truth (opts.f1 < 0.9) only unambiguous rows keep a role: every token
//    matched, and the row holds one truth row (most of it) and nothing of other rows (headers: only header cells).
//    In all modes, a fragment of a truth row whose other cells start in another grid row (wrapped label above its
//    values) stays null; the grid row holding most of the truth row gets the role.
//    Cells may still merge or split truth cells (column errors do not make the row's role ambiguous).
//   import { alignTruth } from './align-truth.ts'
//   const { labels, stats } = alignTruth(grid, truth.cells, { f1 }) // labelSource 'markup'

export type AlignStats = {
	gridTokens: number
	truthTokens: number
	matched: number // grid tokens aligned to a truth token
	gridCoverage: number // matched / gridTokens
	truthCoverage: number // matched / truthTokens
	ok: boolean // both coverages >= 0.9
	rowsLabelled: number
	rowsNull: number
	strict: boolean // only unambiguous rows labelled
	nullReasons: Record<string, number> // rows left null by alignment, by reason (before the rules)
}
export type AlignResult = { labels: Labels; stats: AlignStats; cellTruth: number[] }

const tokens = (s: string) => s.split(/\s+/).map(normText).filter(Boolean)

// suffix-LCS pairs (i, j) of equal tokens
function lcs(a: string[], b: string[]): [number, number][] {
	const n = a.length, m = b.length
	if (!n || !m || n * m > 40e6) return []
	const w = m + 1
	const dp = new Uint16Array((n + 1) * w)
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1])
	const out: [number, number][] = []
	let i = 0, j = 0
	while (i < n && j < m) {
		if (a[i] === b[j] && dp[i * w + j] === dp[(i + 1) * w + j + 1] + 1) { out.push([i, j]); i++; j++ }
		else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++
		else j++
	}
	return out
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN }

export function alignTruth(grid: Grid, truth: TruthCell[], opts: { f1?: number } = {}): AlignResult {
	// tokens in reading order
	const gTok: { cell: number; row: number; col: number; t: string }[] = []
	grid.cells.forEach((c, i) => { for (const t of tokens(c.text)) gTok.push({ cell: i, row: c.row, col: c.col, t }) })
	const order = truth.map((_, i) => i).sort((x, y) => truth[x].row - truth[y].row || truth[x].col - truth[y].col)
	const tTok: { cell: number; t: string }[] = []
	for (const i of order) for (const t of tokens(truth[i].text)) tTok.push({ cell: i, t })

	const assign = new Int32Array(gTok.length).fill(-1) // grid token -> truth token
	const used = new Uint8Array(tTok.length)
	for (const [i, j] of lcs(gTok.map((x) => x.t), tTok.map((x) => x.t))) { assign[i] = j; used[j] = 1 }

	// leftovers: nearest unused equal truth token, by the truth row/col that the grid row/col already maps to
	if (assign.some((j) => j < 0)) {
		const rowExp = new Map<number, number[]>(), colExp = new Map<number, number[]>()
		gTok.forEach((g, i) => {
			if (assign[i] < 0) return
			const t = truth[tTok[assign[i]].cell]
			;(rowExp.get(g.row) ?? rowExp.set(g.row, []).get(g.row)!).push(t.row)
			;(colExp.get(g.col) ?? colExp.set(g.col, []).get(g.col)!).push(t.col)
		})
		const byText = new Map<string, number[]>()
		tTok.forEach((x, j) => { if (!used[j]) (byText.get(x.t) ?? byText.set(x.t, []).get(x.t)!).push(j) })
		gTok.forEach((g, i) => {
			if (assign[i] >= 0) return
			const cands = byText.get(g.t)?.filter((j) => !used[j])
			if (!cands?.length) return
			const er = median(rowExp.get(g.row) ?? []), ec = median(colExp.get(g.col) ?? [])
			let best = -1, bestD = Infinity
			for (const j of cands) {
				const t = truth[tTok[j].cell]
				const d = (Number.isNaN(er) ? 0 : Math.abs(t.row - er) * 4) + (Number.isNaN(ec) ? 0 : Math.abs(t.col - ec))
				if (d < bestD) { bestD = d; best = j }
			}
			if (best >= 0 && (bestD <= 8 || Number.isNaN(er))) { assign[i] = best; used[best] = 1 }
		})
	}

	// grid cell -> truth cell
	const nCells = grid.cells.length
	const perCell: Map<number, number>[] = Array.from({ length: nCells }, () => new Map())
	const nTok = new Int32Array(nCells)
	gTok.forEach((g, i) => {
		nTok[g.cell]++
		if (assign[i] >= 0) { const t = tTok[assign[i]].cell; perCell[g.cell].set(t, (perCell[g.cell].get(t) ?? 0) + 1) }
	})
	const cellTruth = new Array<number>(nCells).fill(-1)
	perCell.forEach((mp, i) => {
		let best = -1, bestN = 0, sum = 0
		for (const [t, n] of mp) { sum += n; if (n > bestN) { best = t; bestN = n } }
		if (best >= 0 && sum >= nTok[i] * 0.5) cellTruth[i] = best
	})

	// first grid row of every truth cell (by tokens)
	const firstRow = new Map<number, number>()
	gTok.forEach((g, i) => { if (assign[i] >= 0) { const t = tTok[assign[i]].cell; firstRow.set(t, Math.min(firstRow.get(t) ?? Infinity, g.row)) } })
	const truthRowStarts = new Map<number, Set<number>>() // truth row -> grid rows where its cells start
	const startCount = new Map<string, number>() // "truthRow:gridRow" -> truth cells of that row starting there
	for (const [t, r] of firstRow) {
		const tr = truth[t].row
		;(truthRowStarts.get(tr) ?? truthRowStarts.set(tr, new Set()).get(tr)!).add(r)
		startCount.set(`${tr}:${r}`, (startCount.get(`${tr}:${r}`) ?? 0) + 1)
	}
	// the grid row holding most of a truth row's cells (ties: the later one, where wrapped labels put their values)
	const mainRow = (tr: number) => { let best = -1, bestN = 0; for (const r of truthRowStarts.get(tr) ?? []) { const n = startCount.get(`${tr}:${r}`)!; if (n > bestN || (n === bestN && r > best)) { best = r; bestN = n } } return best }

	const hasHeaders = truth.some((t) => t.header)
	const firstNumTruthRow = hasHeaders ? -1 : Math.min(...truth.filter((t) => parseNumber(t.text) !== null).map((t) => t.row), Infinity)
	const strict = (opts.f1 ?? 1) < 0.9
	const rowsTok = Array.from({ length: grid.nRows }, () => ({ tok: 0, matched: 0 }))
	gTok.forEach((g, i) => { rowsTok[g.row].tok++; if (assign[i] >= 0) rowsTok[g.row].matched++ })
	const matchedRows = rowsTok.map((x, r) => (x.matched ? r : -1)).filter((r) => r >= 0)
	const firstMatched = matchedRows[0] ?? Infinity, lastMatched = matchedRows.at(-1) ?? -1

	const nullReasons: Record<string, number> = {}
	const no = (reason: string) => { nullReasons[reason] = (nullReasons[reason] ?? 0) + 1; return null }
	const roles: (RowRole | null)[] = rowsTok.map((x, r) => {
		const own = grid.cells.filter((c) => c.row === r && c.text.trim())
		if (!own.length) return 'data' // blank: the rules make it a spacer
		if (!x.tok) return strict ? no('no-words') : 'data'
		if (!x.matched) {
			if (r > firstMatched && r < lastMatched) return no('unmatched-inside')
			return own.some((c) => parseNumber(c.text) !== null) ? no('unmatched-numbers') : 'note'
		}
		const ts = new Set<number>()
		gTok.forEach((g, i) => { if (g.row === r && assign[i] >= 0) ts.add(tTok[assign[i]].cell) })
		const fresh = [...ts].filter((t) => firstRow.get(t) === r)
		const clean = x.matched === x.tok
		if (!fresh.length) {
			if (!(strict ? clean : x.matched >= x.tok * 0.8)) return no('continuation-unmatched')
			// several body columns with numbers continuing earlier cells: a truth cell holding several rows (annotation error)
			if ([...ts].some((t) => !truth[t].header) && own.length >= 2 && own.some((c) => parseNumber(c.text) !== null)) return no('multirow-truth-cell')
			return 'continuation'
		}
		const cats = new Set(fresh.map((t) => (truth[t].header ? 'header' : truth[t].projectedRowHeader ? 'section' : 'data')))
		if (cats.size > 1) return no(`mixed-${[...cats].sort().join('-')}`)
		const cat = [...cats][0] as 'header' | 'section' | 'data'
		if (!hasHeaders && Math.min(...fresh.map((t) => truth[t].row)) < firstNumTruthRow) return no('no-header-annotation')
		const trs = new Set(fresh.map((t) => truth[t].row))
		// a truth row split over grid rows (e.g. a wrapped label above its values): only the row with most of it is labelled
		if (cat !== 'header' && trs.size === 1 && mainRow([...trs][0]) !== r) return no('truth-row-fragment')
		if (strict) {
			if (!clean) return no('strict-unmatched-words')
			if (cat !== 'header') {
				if (trs.size !== 1) return no('strict-several-truth-rows')
				const tr = [...trs][0]
				if ([...ts].some((t) => truth[t].row > tr || truth[t].row + truth[t].rowSpan <= tr)) return no('strict-other-row-parts')
			}
		}
		return cat
	})

	let hdr = 0
	const rows: Labels['rows'] = roles.map((role) => ({ role, level: role === 'header' ? hdr++ : 0 }))
	const base: Labels = { kind: 'data', orientation: 'columns', rows, cols: Array.from({ length: grid.nCols }, () => ({ role: 'data' as const })) }
	const shown = new Set(rows.map((x, r) => (x.role === null ? -1 : r)).filter((r) => r >= 0))
	const labels = applyRules(grid, base, { shown, gold: false, stubs: true })
	// truth stub: when stubColumns() finds none (e.g. labels repeated in every section), the first live grid column whose
	// body cells sit in truth column 0 and are mostly text names the rows
	if (!labels.cols.some((c) => c.role === 'stub')) {
		const body = new Set(labels.rows.map((x, r) => (x.role === 'data' || x.role === 'total' ? r : -1)).filter((r) => r >= 0))
		const k = labels.cols.findIndex((c) => c.role !== 'spacer')
		const cs = grid.cells.map((c, i) => ({ c, t: cellTruth[i] })).filter(({ c }) => c.col === k && body.has(c.row) && c.text.trim())
		const inCol0 = cs.filter(({ t }) => t >= 0 && truth[t].col === 0).length
		const text = cs.filter(({ c }) => cellType(c.text) === 'text').length
		if (k >= 0 && cs.length >= 2 && inCol0 >= 0.6 * cs.length && text >= 0.6 * cs.length) labels.cols[k] = { role: 'stub' }
	}
	// nesting: rows under a section are level 1 until the next section/header; continuation keeps its row's level
	let inSection = false
	labels.rows.forEach((x, r) => {
		if (x.role === 'header') { inSection = false; return }
		if (x.role === 'section') { x.level = 0; inSection = true; return }
		if (x.role === 'continuation') { x.level = r > 0 ? labels.rows[r - 1].level : 0; return }
		x.level = (x.role === 'data' || x.role === 'total') && inSection ? 1 : 0
	})

	const matched = assign.reduce((s, j) => s + (j >= 0 ? 1 : 0), 0)
	const gridCoverage = gTok.length ? matched / gTok.length : 0, truthCoverage = tTok.length ? matched / tTok.length : 0
	const rowsNull = labels.rows.filter((x) => x.role === null).length
	return {
		labels,
		cellTruth,
		stats: { gridTokens: gTok.length, truthTokens: tTok.length, matched, gridCoverage, truthCoverage, ok: gridCoverage >= 0.9 && truthCoverage >= 0.9, rowsLabelled: grid.nRows - rowsNull, rowsNull, strict, nullReasons },
	}
}
