import type { PdfLayoutItem } from './pdfLayout.ts'
import type { PdfTableSegment } from './pdfPositionalMarkdown.ts'

// A table wider than a column of a two-column page is read as two tables side by side, split at the page gutter. Two
// text-gap tables on one page whose rows line up one to one, with no more than a gutter between them, are joined back
// into one.

type Entry = PdfTableSegment['rowCells'][number][number]
type Span = { top: number; bottom: number }

const MIN_ROWS = 2
const ROW_ALIGN_TOLERANCE_RATIO = 0.5
const MAX_GUTTER_LINE_HEIGHTS = 10
const MAX_OVERLAP_LINE_HEIGHTS = 2
const MIN_REPEATED_HEADINGS = 2
const MIN_SIDE_BASELINES = 3
const MAX_SHARED_BASELINE_SHARE = 0.5
const BASELINE_TOLERANCE = 1
const MAX_ROWS_ACROSS_SHARE = 0.85

const median = (values: number[]) => {
	const sorted = values.toSorted((a, b) => a - b)
	return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
}

const itemsOf = (entries: Entry[]): PdfLayoutItem[] => entries.flatMap((e) => e.cell.items).filter((i) => i.text.trim() !== '')

const rowSpan = (entries: Entry[]): Span | null => {
	const items = itemsOf(entries)
	if (!items.length) return null
	return { top: Math.max(...items.map((i) => i.y)), bottom: Math.min(...items.map((i) => i.y)) }
}

const extent = (segment: PdfTableSegment) => {
	const items = segment.rowCells.flatMap(itemsOf)
	return { x0: Math.min(...items.map((i) => i.x)), x1: Math.max(...items.map((i) => i.x + i.width)), lineHeight: median(items.map((i) => i.height)) }
}

const columnCount = (segment: PdfTableSegment) => Math.max(0, ...segment.rows.map((row) => row.length))

const isTextGap = (segment: PdfTableSegment) => (segment.meta as { kind?: string } | null)?.kind === 'text'

// Every row on both sides sits at the same height (its first or last line), give or take half a line.
const rowsLineUp = (left: PdfTableSegment, right: PdfTableSegment, tolerance: number): boolean => {
	if (left.rows.length !== right.rows.length || left.rows.length < MIN_ROWS) return false
	let matched = 0
	for (let r = 0; r < left.rows.length; r++) {
		const a = rowSpan(left.rowCells[r])
		const b = rowSpan(right.rowCells[r])
		if (!a || !b) continue
		if (Math.abs(a.top - b.top) > tolerance && Math.abs(a.bottom - b.bottom) > tolerance) return false
		matched++
	}
	return matched >= Math.max(MIN_ROWS, left.rows.length - 1)
}

// Tables set side by side on purpose repeat their column headings ("Mean ± SD | Median" on both sides).
const repeatsHeadings = (left: PdfTableSegment, right: PdfTableSegment): boolean => {
	const headings = new Set(left.rows[0].map((text) => left.normalizeCell(text)).filter(Boolean))
	return right.rows[0].filter((text) => headings.has(right.normalizeCell(text))).length >= MIN_REPEATED_HEADINGS
}

const join = (left: PdfTableSegment, right: PdfTableSegment): PdfTableSegment => {
	const offset = columnCount(left)
	const leftMeta = left.meta as { lines?: unknown[] }
	const rightMeta = right.meta as { lines?: unknown[] }
	return {
		...left,
		rows: left.rows.map((row, r) => [...row, ...Array<string>(offset - row.length).fill(''), ...right.rows[r]]),
		rowCells: left.rowCells.map((entries, r) => [...entries, ...right.rowCells[r].map((e) => ({ ...e, columns: e.columns.map((c) => c + offset) }))]),
		meta: { ...leftMeta, lines: [...(leftMeta.lines ?? []), ...(rightMeta.lines ?? [])] },
	}
}

export function joinSideBySideTables(segments: PdfTableSegment[]): PdfTableSegment[] {
	const out = [...segments]
	for (let i = 0; i < out.length; i++) {
		const left = out[i]
		if (!isTextGap(left) || left.isRtl) continue
		for (let j = 0; j < out.length; j++) {
			const right = out[j]
			if (j === i || right.pageNumber !== left.pageNumber || !isTextGap(right) || right.isRtl) continue
			const a = extent(left)
			const b = extent(right)
			const lineHeight = Math.max(a.lineHeight, b.lineHeight)
			const gutter = b.x0 - a.x1
			if (gutter < -lineHeight * MAX_OVERLAP_LINE_HEIGHTS || gutter > lineHeight * MAX_GUTTER_LINE_HEIGHTS) continue
			if (!rowsLineUp(left, right, lineHeight * ROW_ALIGN_TOLERANCE_RATIO) || repeatsHeadings(left, right)) continue
			out[i] = join(left, right)
			out.splice(j, 1)
			if (j < i) i--
			// Look again from the joined table: a third part may sit to its right.
			i--
			break
		}
	}
	return out
}

// Two tables set side by side are read as one when their rows sit close enough to share lines. The rows of one table
// sit on their own baselines: split at the column boundary where the baselines on its two sides mostly differ.
const baselines = (entries: Entry[]): number[] => [...new Set(itemsOf(entries).map((i) => Math.round(i.y)))]

const splitAt = (segment: PdfTableSegment, column: number): [PdfTableSegment, PdfTableSegment] => {
	const side = (keep: (e: Entry) => boolean, shift: number, slice: (row: string[]) => string[]): PdfTableSegment => {
		const kept = segment.rows.map((row, r) => ({ row: slice(row), entries: segment.rowCells[r].filter(keep).map((e) => ({ ...e, columns: e.columns.map((c) => c - shift) })) })).filter((x) => x.entries.length > 0)
		return { ...segment, rows: kept.map((x) => x.row), rowCells: kept.map((x) => x.entries) }
	}
	return [
		side((e) => Math.max(...e.columns) < column, 0, (row) => row.slice(0, column)),
		side((e) => Math.min(...e.columns) >= column, column, (row) => row.slice(column)),
	]
}

const findSideBySideSplit = (segment: PdfTableSegment): number | null => {
	const columns = columnCount(segment)
	const entries = segment.rowCells.flat().filter((e) => e.columns.length > 0)
	let best: { column: number; share: number } | null = null
	for (let column = 2; column <= columns - 2; column++) {
		if (entries.some((e) => Math.min(...e.columns) < column && Math.max(...e.columns) >= column)) continue
		const left = baselines(entries.filter((e) => Math.max(...e.columns) < column))
		const right = baselines(entries.filter((e) => Math.min(...e.columns) >= column))
		if (left.length < MIN_SIDE_BASELINES || right.length < MIN_SIDE_BASELINES) continue
		const shared = left.filter((y) => right.some((z) => Math.abs(y - z) <= BASELINE_TOLERANCE)).length
		const share = shared / Math.min(left.length, right.length)
		// Rows the parser built across both sides (cells centered in tall rows sit off each other's baselines) make one table.
		const rowsAcross = segment.rowCells.filter((rowEntries) => rowEntries.some((e) => Math.max(...e.columns) < column) && rowEntries.some((e) => Math.min(...e.columns) >= column)).length
		if (rowsAcross > segment.rows.length * MAX_ROWS_ACROSS_SHARE) continue
		if (share <= MAX_SHARED_BASELINE_SHARE && (!best || share < best.share)) best = { column, share }
	}
	return best?.column ?? null
}

export function splitSideBySideTables(segments: PdfTableSegment[]): PdfTableSegment[] {
	return segments.flatMap((segment) => {
		if (!isTextGap(segment) || segment.isRtl) return [segment]
		const column = findSideBySideSplit(segment)
		return column === null ? [segment] : splitSideBySideTables(splitAt(segment, column))
	})
}
