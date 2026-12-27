import { expand } from './html.ts'
import { parseNumber, blockSum, stubColumns, narrative, EXPLICIT_TOTAL, ELECTION_LINE } from './features.ts'
import type { Cell, Grid, Labels, RowRole, ColRole } from './types.ts'

// Labelling conventions as code, shared by pipeline/fix-rules.ts (training labels), the test-set jury and the runtime's
// inference-time rules. See pipeline/fix-rules.ts for the conventions in words.
export const RULE_CHARS = /^[\s=\-_\u2013\u2014~.\u00b7*]+$/
export const SYMBOLS = /^[$\u20ac\u00a3\u00a5\u20b9%()\u2030]+$/
export const INFOBOX = /\b(?:infobox|vcard)\b/
export const NAVBOX = /\b(?:navbox|navbox-inner|navbox-subgroup|vertical-navbox|sidebar|nowraplinks|hlist|ambox|mbox-small|metadata|succession-box)\b/
export const MATCHBOX = /\b(?:vevent|footballbox)\b/

export type M = (Cell | null)[][]
export const own = (m: M, r: number) => m[r].filter((c, k): c is Cell => !!c && c.row === r && c.col === k && !!c.text.trim())
export const inherited = (m: M, r: number) => m[r].some((c) => !!c && c.row < r && !!c.text.trim())
export type RowFix = { r: number; role: RowRole; level?: number }
export type ColFix = { c: number; role: ColRole }

// shown: rows the labellers saw; unlabelled rows they did not see (long-table middles, unlabelled PubTabNet bodies) stay null
export function fixRows(grid: Grid, m: M, rows: Labels['rows'], shown: Set<number>, gold: boolean): Map<string, RowFix[]> {
	const out = new Map<string, RowFix[]>()
	const role = rows.map((l) => l.role)
	const set = (reason: string, r: number, to: RowRole, level?: number) => {
		if (role[r] === to || (role[r] === null && !shown.has(r))) return
		role[r] = to
		;(out.get(reason) ?? out.set(reason, []).get(reason)!).push(level === undefined ? { r, role: to } : { r, role: to, level })
	}
	const info = rows.map((_, r) => {
		const cells = own(m, r)
		const nums = cells.filter((c) => parseNumber(c.text) !== null)
		const texts = cells.filter((c) => parseNumber(c.text) === null)
		return { cells, nums, texts, first: texts[0]?.text.trim() ?? '', single: cells.length === 1 && texts.length === 1 && /\p{L}/u.test(texts[0].text) && !inherited(m, r) }
	})
	const spanning = (r: number) => info[r].single && info[r].cells[0].col === 0 && info[r].cells[0].colSpan >= Math.max(2, grid.nCols - 1)

	for (let r = 0; r < rows.length; r++) {
		const { cells } = info[r]
		if (!cells.length) set('rule-blank', r, 'spacer', 0)
		else if (cells.every((c) => RULE_CHARS.test(c.text)) && cells.some((c) => /([=\-_~])\1\1/.test(c.text))) set('rule-blank', r, 'spacer', 0)
	}

	const dataStart = role.findIndex((x, r) => x === 'data' || x === 'total' || (x === null && info[r].nums.length > 0))
	const end = dataStart < 0 ? rows.length : dataStart
	let lastMultiHeader = -1
	for (let r = 0; r < end; r++) if (role[r] === 'header' && info[r].cells.length >= 2) lastMultiHeader = r
	const firstContent = role.findIndex((x) => x !== 'spacer')

	for (let r = 0; r < end; r++) {
		if (!spanning(r) || !(role[r] === 'header' || role[r] === 'data' || role[r] === null)) continue
		const title = r < lastMultiHeader || (lastMultiHeader < 0 && r === firstContent && !/:$/.test(info[r].first))
		if (title) set('rule-title', r, 'note', 0)
		else if (role[r] === null) set('rule-fullwidth', r, narrative(info[r].first) ? 'note' : 'section')
	}
	const near = (r: number, dir: -1 | 1) => { let i = r + dir; while (i >= 0 && i < rows.length && role[i] === 'spacer') i += dir; return role[i] }
	for (let r = end + 1; r < rows.length; r++) {
		if (!info[r].single || info[r].nums.length || !(role[r] === 'header' || role[r] === null)) continue
		if (role[r] === 'header' && (near(r, -1) === 'header' || near(r, 1) === 'header')) continue
		set('rule-fullwidth', r, narrative(info[r].first) ? 'note' : 'section', narrative(info[r].first) ? 0 : undefined)
	}

	// blocks end at labelled totals and headers: kept as the ascending list of those rows (only role[r] changes below)
	const isStop = (j: number) => role[j] === 'total' || role[j] === 'header'
	const stop = role.flatMap((_, j) => (isStop(j) ? [j] : []))
	for (let r = Math.max(end, 0); r < rows.length; r++) {
		const { nums, texts, first } = info[r]
		if (!nums.length || role[r] === 'header' || role[r] === 'spacer') continue
		const explicit = EXPLICIT_TOTAL.test(first)
		const was = isStop(r)
		if (role[r] === 'total') { if (!gold && !explicit && !blockSum(m, r, -1, false, stop) && !blockSum(m, r, 1, false, stop)) set('rule-total', r, 'data') }
		else if (explicit || blockSum(m, r, -1, true, stop)) set('rule-total', r, 'total')
		else if ((role[r] === null || role[r] === 'note') && ELECTION_LINE.test(first)) set('rule-election', r, 'data')
		else if (!texts.length && (role[r] === null || role[r] === 'note')) set('rule-valueonly', r, 'data')
		if (isStop(r) !== was) {
			let q = 0
			while (q < stop.length && stop[q] < r) q++
			if (was) stop.splice(q, 1)
			else stop.splice(q, 0, r)
		}
	}
	return out
}

export function fixCols(grid: Grid, m: M, rows: Labels['rows'], cols: Labels['cols'], stubs: boolean): Map<string, ColFix[]> {
	const out = new Map<string, ColFix[]>()
	const role = cols.map((c) => c.role)
	const set = (reason: string, c: number, to: ColRole) => {
		if (role[c] === to) return
		role[c] = to
		;(out.get(reason) ?? out.set(reason, []).get(reason)!).push({ c, role: to })
	}
	const body = rows.map((l, r) => (l.role === 'data' || l.role === 'total' ? r : -1)).filter((r) => r >= 0)
	if (!body.length) return out
	// distinct cells of column k in body rows, rowspan groups included (their first row may be unlabelled)
	const cells = cols.map((_, k) => [...new Set(body.map((r) => m[r][k]).filter((c): c is Cell => !!c && c.col === k && !!c.text.trim()))])
	if (body.length < 2) return out
	cells.forEach((cs, k) => {
		if (!body.some((r) => m[r][k]?.text.trim())) set('rule-colspacer', k, 'spacer')
		else if (cs.length && cs.every((c) => SYMBOLS.test(c.text.trim()))) set('rule-colspacer', k, 'spacer')
	})
	if (!stubs) return out
	const live = cols.map((_, k) => k).filter((k) => role[k] !== 'spacer')
	const stub = stubColumns(m, body, grid.nCols)
	for (const k of live) set('rule-stub', k, stub.has(k) ? 'stub' : 'data')
	return out
}

export function infoboxLabels(grid: Grid, m: M): Labels {
	const rows: Labels['rows'] = []
	let firstContent = -1, inSection = false
	for (let r = 0; r < grid.nRows; r++) {
		const cells = own(m, r)
		if (!cells.length) { rows.push({ role: 'spacer', level: 0 }); continue }
		if (firstContent < 0) firstContent = r
		if (cells.length >= 2 || inherited(m, r)) { rows.push({ role: 'data', level: inSection ? 1 : 0 }); continue }
		const t = cells[0].text.trim()
		const wide = cells[0].colSpan >= Math.max(2, grid.nCols - 1) || grid.nCols === 1
		if (!wide) rows.push({ role: 'data', level: inSection ? 1 : 0 })
		else if (r === firstContent || narrative(t)) rows.push({ role: 'note', level: 0 })
		else { rows.push({ role: 'section', level: 0 }); inSection = true }
	}
	const body = rows.map((l, r) => (l.role === 'data' ? r : -1)).filter((r) => r >= 0)
	const cols: Labels['cols'] = Array.from({ length: grid.nCols }, (_, k) => {
		const has = body.some((r) => { const c = m[r][k]; return !!c && c.row === r && c.col === k && !!c.text.trim() })
		return { role: !has ? 'spacer' : k === 0 ? 'stub' : 'data' }
	})
	return { kind: 'data', orientation: 'rows', rows, cols }
}

export function matchboxLabels(grid: Grid, m: M): Labels {
	const rows: Labels['rows'] = Array.from({ length: grid.nRows }, (_, r) => ({ role: own(m, r).length ? 'data' : 'spacer', level: 0 }))
	const cols: Labels['cols'] = Array.from({ length: grid.nCols }, (_, k) => ({ role: m.some((row, r) => { const c = row[k]; return !!c && c.row === r && c.col === k && !!c.text.trim() }) ? 'data' : 'spacer' }))
	return { kind: 'data', orientation: 'columns', rows, cols }
}

// All row and column conventions applied to one labelled data table (labels are not modified).
// shown: rows the labellers saw (null roles outside it stay null); gold: HiTab-style gold totals are trusted; stubs: recompute stub columns.
export function applyRules(grid: Grid, labels: Labels, opts: { shown?: Set<number>; gold?: boolean; stubs?: boolean } = {}): Labels {
	if (labels.kind !== 'data' || grid.nRows !== labels.rows.length || grid.nCols !== labels.cols.length) return labels
	const m = expand(grid)
	const shown = opts.shown ?? new Set(labels.rows.map((_, r) => r))
	const rows = structuredClone(labels.rows)
	for (const fs of fixRows(grid, m, labels.rows, shown, opts.gold ?? false).values()) for (const f of fs) rows[f.r] = { role: f.role, level: f.level ?? rows[f.r].level }
	const cols = structuredClone(labels.cols)
	for (const fs of fixCols(grid, m, rows, labels.cols, opts.stubs ?? true).values()) for (const f of fs) cols[f.c] = { role: f.role }
	return { ...labels, rows, cols }
}
