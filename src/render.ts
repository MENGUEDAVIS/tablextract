import type { Cell, Grid } from './types.ts'
import { expand } from './html.ts'

// Compact text view of a Grid, used for LLM labelling, human review and debugging.
//   r3: Revenue {b} | $ | 1,234 {r} | < | ^
// "<" = slot covered by the cell to the left (colspan), "^" = covered from above (rowspan), "·" = empty cell.

const flags = (c: Cell): string => {
	const s = c.style
	const f: string[] = []
	if (s.th) f.push('th')
	if (s.inThead) f.push('thead')
	if (s.inTfoot) f.push('tfoot')
	if (s.bold) f.push('b')
	if (s.italic) f.push('i')
	if (s.shaded) f.push('bg')
	if (s.align === 'r' || s.align === 'c') f.push(s.align)
	if (s.indent >= 0.5) f.push(`ind${Math.round(s.indent)}`)
	if (s.fontScale >= 1.15 || s.fontScale <= 0.85) f.push(`font${s.fontScale.toFixed(1)}`)
	if (s.gapAbove >= 1.5) f.push('gap')
	if (c.rowSpan > 1 || c.colSpan > 1) f.push(`span${c.rowSpan}x${c.colSpan}`)
	if (c.refs.length) f.push(`ref:${c.refs.join(',')}`)
	if (c.nested) f.push('nested')
	return f.length ? ` {${f.join(',')}}` : ''
}

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + '\u2026' : s)

export function renderGrid(grid: Grid, opts: { maxRows?: number; maxCell?: number } = {}): string {
	const maxRows = opts.maxRows ?? 60
	const maxCell = opts.maxCell ?? 80
	const m = expand(grid)
	const head = [`TABLE ${grid.nRows} rows x ${grid.nCols} cols`]
	if (grid.caption) head.push(`caption: "${clip(grid.caption, 200)}"`)
	const attrs = Object.entries(grid.attrs).map(([k, v]) => `${k}=${clip(v, 40)}`)
	if (attrs.length) head.push(`attrs: ${attrs.join(' ')}`)
	if (grid.depth > 0) head.push(`nested-depth: ${grid.depth}`)
	const lines = [head.join(' | ')]

	const keepTail = Math.floor(maxRows / 4)
	const hideFrom = grid.nRows > maxRows ? maxRows - keepTail : grid.nRows
	const hideTo = grid.nRows > maxRows ? grid.nRows - keepTail : grid.nRows
	for (let r = 0; r < grid.nRows; r++) {
		if (r === hideFrom && hideTo > hideFrom) {
			lines.push(`... rows ${hideFrom}-${hideTo - 1} hidden ...`)
			r = hideTo - 1
			continue
		}
		const slots = m[r].map((c, k) => {
			if (!c) return '\u2205'
			if (c.row !== r) return '^'
			if (c.col !== k) return '<'
			return (c.text ? clip(c.text, maxCell) : '\u00b7') + flags(c)
		})
		lines.push(`r${r}: ${slots.join(' | ')}`)
	}
	return lines.join('\n')
}
