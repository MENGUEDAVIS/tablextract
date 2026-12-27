import type { Cell, Grid, Labels, RowRole } from '../../src/types.ts'

// P4 label transfer: align a PDF grid (from the port) back to the source grid it was rendered from.
// Every grid cell's text (letters and digits only) must be the next unread piece of one source cell, or run across
// consecutive source cells of the same row (the parser merged columns). Grid rows are walked top to bottom:
//   - the first grid row showing a source row takes that row's label (a header repeated after a page break included);
//   - later grid rows that only hold more of the same source row are `continuation` (wrapped lines, whichever line
//     the values sit on, so the assembler's merge-into-the-row-above rebuilds the source row);
//   - rows made of titles, footnotes, prose or running headers/footers are `note`;
//   - anything else (partial matches, rows mixing two source rows of different roles) stays null.
// Columns take the role of the source column that supplies at least 80% of their characters.

export const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

type SrcCell = { row: number; col: number; rowSpan: number; colSpan: number; s: string; raw: string }
type Hit = { cell: number; chars: number; fromStart: boolean }
type RowTry = { matched: number; unmatched: number; starts: number; hits: Hit[][]; consumed: Map<number, number> }

export type AlignStats = { gridChars: number; srcChars: number; bagChars: number; extraChars: number; rows: number; aligned: number; starts: number; continuation: number; notes: number; nulls: number; srcNull: number; repeats: number; merged: number; colsMapped: number }
// Where the walk through the source stopped; pass it to the next grid of the same table (next page) to continue there.
export type AlignState = { consumed: Map<number, number>; cur: number; maxSeen: number }
export type AlignResult = { labels: Labels; srcRows: number[]; srcCols: (number | null)[]; stats: AlignStats; layout: boolean; state: AlignState }

const PAGE_NO = /^(?:page|p)?\d{1,4}(?:of\d{1,4})?$/
const DATE_RAW = /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/

export function alignGrid(src: { grid: Grid; labels: Labels }, grid: Grid, opts: { refs: boolean; extra: string[]; furniture: string[]; state?: AlignState }): AlignResult {
	const sg = src.grid
	const cells: SrcCell[] = sg.cells.map((c) => ({ row: c.row, col: c.col, rowSpan: c.rowSpan, colSpan: c.colSpan, raw: c.text, s: norm(c.text + (opts.refs ? c.refs.join('') : '')) }))
	// Per source row: cells anchored there plus row-spanning cells from above, in column order.
	const pools: number[][] = Array.from({ length: sg.nRows }, () => [])
	cells.forEach((c, i) => { for (let r = c.row; r < c.row + c.rowSpan && r < sg.nRows; r++) pools[r].push(i) })
	for (const p of pools) p.sort((a, b) => cells[a].col - cells[b].col)
	const rowHasText = pools.map((p, r) => p.some((i) => cells[i].row === r && cells[i].s))
	const roleOf = (r: number) => src.labels.rows[r]?.role ?? null
	const extraNorm = [...opts.extra, ...opts.furniture].map(norm).filter((s) => s.length >= 3)
	const furnitureRaw = opts.furniture

	// grid rows: non-empty cells in column order
	const gCells: Cell[][] = Array.from({ length: grid.nRows }, () => [])
	for (const c of grid.cells) gCells[c.row]?.push(c)
	for (const r of gCells) r.sort((a, b) => a.col - b.col)

	let consumed = new Map(opts.state?.consumed ?? [])
	const rem = (cons: Map<number, number>, i: number) => cells[i].s.slice(cons.get(i) ?? 0)

	// Match a grid row against the cells of source rows `rows` (one row, or two for parser-merged rows).
	const tryRows = (rows: number[], qs: string[], base: Map<number, number>, fresh: boolean): RowTry => {
		const pool = [...new Set(rows.flatMap((r) => pools[r]))].sort((a, b) => cells[a].row - cells[b].row || cells[a].col - cells[b].col)
		const cons = new Map(base)
		if (fresh) for (const i of pool) if (rows.includes(cells[i].row)) cons.delete(i)
		const out: RowTry = { matched: 0, unmatched: 0, starts: 0, hits: [], consumed: cons }
		let lastIdx = 0
		for (const q of qs) {
			const hits: Hit[] = []
			if (!q) { out.hits.push(hits); continue }
			const order = [...pool.slice(lastIdx), ...pool.slice(0, lastIdx)]
			let done = false
			for (const i of order) {
				const r0 = rem(cons, i)
				if (!r0) continue
				if (r0.startsWith(q)) {
					hits.push({ cell: i, chars: q.length, fromStart: !cons.get(i) })
					cons.set(i, (cons.get(i) ?? 0) + q.length)
					done = true
				} else if (q.startsWith(r0)) {
					// run across consecutive cells of the pool (merged columns)
					const trial = new Map(cons)
					const th: Hit[] = []
					let left = q
					let k = pool.indexOf(i)
					while (left && k < pool.length) {
						const j = pool[k]
						const rj = rem(trial, j)
						if (!rj) { k++; continue }
						const take = left.startsWith(rj) ? rj.length : rj.startsWith(left) ? left.length : -1
						if (take < 0) break
						th.push({ cell: j, chars: take, fromStart: !trial.get(j) })
						trial.set(j, (trial.get(j) ?? 0) + take)
						left = left.slice(take)
						k++
					}
					if (!left) {
						hits.push(...th)
						for (const [k2, v] of trial) cons.set(k2, v)
						done = true
					}
				}
				if (done) { lastIdx = Math.max(0, pool.indexOf(hits[hits.length - 1].cell)); break }
			}
			if (done) {
				out.matched += q.length
				out.starts += hits.filter((h) => h.fromStart).length
			} else out.unmatched += q.length
			out.hits.push(hits)
		}
		return out
	}
	const hasRemaining = (r: number, cons: Map<number, number>) => pools[r].some((i) => rem(cons, i).length > 0 && (cons.get(i) ?? 0) > 0)
	const full = (t: RowTry) => t.unmatched === 0 && t.matched > 0

	const rows: { role: RowRole | null; level: number }[] = []
	const srcRows: number[] = []
	const rowHits: Hit[][][] = []
	const stats: AlignStats = { gridChars: 0, srcChars: 0, bagChars: 0, extraChars: 0, rows: grid.nRows, aligned: 0, starts: 0, continuation: 0, notes: 0, nulls: 0, srcNull: 0, repeats: 0, merged: 0, colsMapped: 0 }
	let cur = opts.state?.cur ?? -1
	let maxSeen = opts.state?.maxSeen ?? -1
	const WINDOW = 40
	const level = (r: number) => src.labels.rows[r]?.level ?? 0

	for (let g = 0; g < grid.nRows; g++) {
		const qs = gCells[g].map((c) => norm(c.text))
		const total = qs.reduce((t, q) => t + q.length, 0)
		stats.gridChars += total
		const set = (role: RowRole | null, s: number, t: RowTry | null, lvl = 0) => {
			rows.push({ role, level: lvl })
			srcRows.push(s)
			rowHits.push(t?.hits ?? qs.map(() => []))
			if (t) { stats.srcChars += t.matched; consumed = t.consumed }
			if (role === null) { stats.nulls++; if (s >= 0 && t && full(t) && roleOf(s) === null) stats.srcNull++ }
			else stats.aligned++
		}
		if (!total) {
			const blank = gCells[g].every((c) => !c.text.trim())
			set(blank ? 'spacer' : null, -1, null)
			continue
		}
		// 1. more of the current source row
		const cont = cur >= 0 ? tryRows([cur], qs, consumed, false) : null
		const contRole = (): RowRole | null => (g === 0 ? null : 'continuation')
		if (cont && full(cont) && hasRemaining(cur, consumed)) { set(contRole(), cur, cont, level(cur)); stats.continuation++; continue }
		// 2. the next source row(s) (inside a repeated header block, the rows after it too)
		const next: number[] = []
		if (cur < maxSeen) for (let s = cur + 1; s <= maxSeen && roleOf(s) === 'header'; s++) if (rowHasText[s]) next.push(s)
		for (let s = maxSeen + 1; s < sg.nRows && s <= maxSeen + WINDOW; s++) if (rowHasText[s]) next.push(s)
		let picked: { s: number; t: RowTry } | null = null
		for (const s of next) {
			const t = tryRows([s], qs, consumed, s <= maxSeen)
			if (full(t) && t.starts > 0) { picked = { s, t }; break }
		}
		if (picked) {
			set(roleOf(picked.s), picked.s, picked.t, level(picked.s))
			stats.starts++
			cur = picked.s
			maxSeen = Math.max(maxSeen, cur)
			continue
		}
		if (cont && full(cont)) { set(contRole(), cur, cont, level(cur)); stats.continuation++; continue }
		// 3. a header row repeated (page break)
		let rep: { s: number; t: RowTry } | null = null
		for (let s = 0; s <= maxSeen && roleOf(s) === 'header'; s++) {
			if (!rowHasText[s]) continue
			const t = tryRows([s], qs, consumed, true)
			if (full(t) && t.starts > 0) { rep = { s, t }; break }
		}
		if (rep) {
			set('header', rep.s, rep.t, level(rep.s))
			stats.starts++
			stats.repeats++
			cur = rep.s
			continue
		}
		// 4. two source rows merged into one grid row
		let pair: { s: number; t: RowTry } | null = null
		for (const s of [cur, ...next].filter((s) => s >= 0 && s + 1 < sg.nRows).slice(0, WINDOW)) {
			const t = tryRows([s, s + 1], qs, consumed, s + 1 <= maxSeen)
			if (full(t) && t.starts > 0) { pair = { s: s + 1, t }; break }
		}
		if (pair) {
			const a = roleOf(pair.s - 1), b = roleOf(pair.s)
			set(a === b && a !== null ? a : null, pair.s, pair.t, level(pair.s - 1))
			stats.merged++
			cur = pair.s
			maxSeen = Math.max(maxSeen, cur)
			continue
		}
		// 5. page furniture, titles, footnotes, prose
		const joined = qs.join('')
		const rawJoined = gCells[g].map((c) => c.text).join(' ')
		const filled = qs.filter(Boolean)
		const inExtra = (q: string) => q.length >= 3 && extraNorm.some((e) => e.includes(q))
		const edge = g === 0 || g === grid.nRows - 1
		if ((edge && filled.length === 1 && PAGE_NO.test(joined)) || DATE_RAW.test(rawJoined) || furnitureRaw.some((f) => norm(f) === joined) || inExtra(joined) || (filled.some(inExtra) && filled.every((q) => inExtra(q) || PAGE_NO.test(q)))) {
			set('note', -1, null)
			stats.notes++
			stats.extraChars += total
			continue
		}
		// 6. partial: keep the alignment moving, but no label
		const cands = [...(cont ? [{ s: cur, t: cont }] : []), ...next.slice(0, 5).map((s) => ({ s, t: tryRows([s], qs, consumed, s <= maxSeen) }))]
		const best = cands.sort((a, b) => b.t.matched - a.t.matched)[0]
		if (best && best.t.matched >= 0.5 * total) {
			set(null, best.s, best.t)
			if (best.s !== cur) { cur = best.s; maxSeen = Math.max(maxSeen, cur) }
		} else set(null, -1, null)
	}

	// Columns: the source column supplying most characters (a spanning source cell counts for its first column).
	const tally: Map<number, number>[] = Array.from({ length: grid.nCols }, () => new Map())
	const headTally: Map<number, number>[] = Array.from({ length: grid.nCols }, () => new Map())
	// value rows (data/total): a column with no letters or digits in any of them is a spacer ("$", ")", or empty)
	const valueText = new Array<boolean>(grid.nCols).fill(false)
	const valueRows = rows.filter((r) => r.role === 'data' || r.role === 'total').length
	for (let g = 0; g < grid.nRows; g++) {
		gCells[g].forEach((c, k) => {
			if (c.colSpan === 1 && (rows[g].role === 'data' || rows[g].role === 'total') && norm(c.text)) valueText[c.col] = true
			if (c.colSpan !== 1 || srcRows[g] < 0 || rows[g].role === null) return
			for (const h of rowHits[g][k] ?? []) {
				const sc = cells[h.cell]
				if (sc.colSpan !== 1 && roleOf(sc.row) === 'header') continue
				const t = roleOf(sc.row) === 'header' ? headTally : tally
				t[c.col].set(sc.col, (t[c.col].get(sc.col) ?? 0) + h.chars)
			}
		})
	}
	// Body rows decide; header text only for columns with no body text.
	const srcCols: (number | null)[] = tally.map((b, k) => {
		const t = b.size ? b : headTally[k]
		const tot = [...t.values()].reduce((a, b) => a + b, 0)
		const best = [...t.entries()].sort((a, b) => b[1] - a[1])[0]
		return best && best[1] >= 0.8 * tot ? best[0] : null
	})
	const cols = srcCols.map((s, k) => {
		if (valueRows > 0 && !valueText[k]) return { role: 'spacer' as const }
		if (s !== null) { stats.colsMapped++; return { role: src.labels.cols[s]?.role ?? null } }
		return { role: null }
	})
	// Kind: grids whose words mostly come from the source table are that table (however garbled); the rest is prose,
	// titles or page furniture detected as a table.
	const bag = new Map<string, number>()
	for (const c of cells) for (const w of c.raw.split(/\s+/).map(norm).filter(Boolean)) bag.set(w, (bag.get(w) ?? 0) + 1)
	if (opts.refs) for (const c of sg.cells) for (const r of c.refs) { const w = norm(r); if (w) bag.set(w, (bag.get(w) ?? 0) + 1) }
	for (const c of grid.cells) for (const w of c.text.split(/\s+/).map(norm).filter(Boolean)) {
		const n = bag.get(w) ?? 0
		if (n > 0) { stats.bagChars += w.length; bag.set(w, n - 1) }
	}
	const layout = src.labels.kind === 'layout' || (stats.srcChars < 0.3 * stats.gridChars && stats.bagChars < 0.5 * stats.gridChars)
	const labels: Labels = layout
		? { kind: 'layout', orientation: src.labels.orientation ?? 'columns', rows: [], cols: [] }
		: { kind: src.labels.kind, orientation: src.labels.orientation, rows, cols }
	return { labels, srcRows, srcCols, stats, layout, state: { consumed, cur, maxSeen } }
}
