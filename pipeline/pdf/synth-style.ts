import type { Grid, Labels } from '../../src/types.ts'
import { isNumericText } from '../lib.ts'

// P4 page builder: wraps labelled source grids (re-rendered from the grid, so row indices match the labels) and
// non-table layouts into randomized print pages for headless Chrome. Everything random comes from `rnd`, so a
// job id reproduces its page exactly.

export type Rnd = () => number
export type Source = { id: string; source: string; domain: string | null; category: string | null; split: 'train' | 'val'; grid: Grid; labels: Labels }

export type Layout = 'single' | 'pair' | 'twocol'
export type NegativeKind = 'prose-cols' | 'list' | 'form' | 'toc' | 'chart' | 'layout-table'

export type Style = {
	layout: Layout | 'negative'
	negative?: NegativeKind
	font: string
	family: 'serif' | 'sans' | 'mono' | 'condensed'
	fontPt: number
	lineHeight: number
	border: 'none' | 'all' | 'hrules' | 'booktabs' | 'zebra' | 'outer'
	widths: 'auto' | 'full' | 'narrow'
	numAlign: 'right' | 'center' | 'decimal' | 'left'
	headAlign: 'left' | 'center' | 'right'
	headBold: boolean
	headShade: boolean
	valign: 'top' | 'middle' | 'bottom' | 'baseline'
	padEm: number
	paper: 'letter' | 'a4' | 'legal' | 'a5' | 'a3'
	landscape: boolean
	marginIn: number
	repeatHead: boolean
	title: boolean
	footnotes: number
	proseBefore: number
	proseAfter: number
	headerFooter: boolean
	indentEm: number
	totalBold: boolean
	totalRule: boolean
	sectionStyle: 'bold' | 'italic' | 'plain' | 'shaded'
	refs: boolean
	justify: boolean
	columns: number
	// added after batch b3 (drawn from a separate generator so earlier batches stay reproducible)
	leaders?: number // dot leaders after stub text in value rows: number of " ." pairs (0 = none)
	headCaps?: boolean // header text in capitals
}

export function pickExtras(rnd: Rnd, s: Style) {
	s.leaders = chance(rnd, 0.15) ? 4 + Math.floor(rnd() * 14) : 0
	s.headCaps = chance(rnd, 0.12)
}

// What Chrome prints, plus every non-table string we put on the page (to label absorbed lines as notes).
export type Page = {
	html: string
	print: { paperWidth: number; paperHeight: number; landscape: boolean; marginTop: number; marginBottom: number; marginLeft: number; marginRight: number; displayHeaderFooter: boolean; headerTemplate: string; footerTemplate: string }
	furniture: string[] // running header/footer texts (page numbers are matched by pattern)
	extra: string[] // titles, footnotes, prose: text on the page that is not a source cell
}

const FONTS: Record<Style['family'], string[]> = {
	serif: ['Times New Roman', 'Times', 'Georgia', 'Palatino', 'Baskerville', 'Charter', 'Hoefler Text', 'Iowan Old Style', 'Cochin', 'Big Caslon'],
	sans: ['Helvetica', 'Arial', 'Helvetica Neue', 'Verdana', 'Gill Sans', 'Avenir Next', 'Optima', 'Lucida Grande', 'Futura', 'Geneva', 'Microsoft Sans Serif'],
	mono: ['Courier New', 'Courier', 'Menlo', 'Monaco', 'Andale Mono'],
	condensed: ['Arial Narrow', 'Avenir Next Condensed', 'DIN Condensed', 'Helvetica Neue'],
}
const PAPER: Record<Style['paper'], [number, number]> = { letter: [8.5, 11], a4: [8.27, 11.69], legal: [8.5, 14], a5: [5.83, 8.27], a3: [11.69, 16.54] }

export const pick = <T>(rnd: Rnd, xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]
const weighted = <T>(rnd: Rnd, xs: [T, number][]): T => {
	let x = rnd() * xs.reduce((t, [, w]) => t + w, 0)
	for (const [v, w] of xs) if ((x -= w) < 0) return v
	return xs[xs.length - 1][0]
}
const chance = (rnd: Rnd, p: number) => rnd() < p
const range = (rnd: Rnd, lo: number, hi: number) => lo + rnd() * (hi - lo)

export const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const maxLen = (g: Grid) => {
	const per = new Array<number>(g.nCols).fill(0)
	for (const c of g.cells) if (c.colSpan === 1) per[c.col] = Math.max(per[c.col], c.text.length)
	return per
}
const avgLen = (g: Grid) => {
	const sum = new Array<number>(g.nCols).fill(0)
	const n = new Array<number>(g.nCols).fill(0)
	for (const c of g.cells) if (c.colSpan === 1 && c.text) { sum[c.col] += c.text.length; n[c.col]++ }
	return sum.map((s, i) => (n[i] ? s / n[i] : 0))
}

export function pickStyle(rnd: Rnd, layout: Style['layout'], grids: Grid[]): Style {
	const family = weighted<Style['family']>(rnd, [['serif', 3], ['sans', 4], ['mono', 1], ['condensed', 1.5]])
	const fontPt = Math.round(range(rnd, 7, 12) * 2) / 2
	const nCols = Math.max(0, ...grids.map((g) => g.nCols))
	const estEm = Math.max(0, ...grids.map((g) => maxLen(g).reduce((t, n) => t + Math.min(n, 40) * 0.5 + 1, 0)))
	const paper = weighted<Style['paper']>(rnd, [['letter', 5], ['a4', 5], ['legal', 1], ['a5', 0.7], ['a3', 0.5]])
	const portraitEm = ((PAPER[paper][0] - 1.5) * 72) / fontPt
	const landscape = layout === 'pair' ? chance(rnd, 0.4) : estEm > portraitEm * 1.1 || nCols >= 9 ? chance(rnd, 0.75) : chance(rnd, 0.08)
	return {
		layout,
		font: pick(rnd, FONTS[family]),
		family,
		fontPt,
		lineHeight: Math.round(range(rnd, 1.05, 1.5) * 100) / 100,
		border: weighted<Style['border']>(rnd, [['none', 3], ['all', 2], ['hrules', 2], ['booktabs', 2.5], ['zebra', 1.5], ['outer', 0.7]]),
		widths: weighted<Style['widths']>(rnd, [['auto', 4], ['full', 3], ['narrow', 3]]),
		numAlign: weighted<Style['numAlign']>(rnd, [['right', 6], ['center', 2], ['decimal', 1.5], ['left', 1]]),
		headAlign: weighted<Style['headAlign']>(rnd, [['center', 4], ['left', 3], ['right', 1.5]]),
		headBold: chance(rnd, 0.8),
		headShade: chance(rnd, 0.25),
		valign: weighted<Style['valign']>(rnd, [['top', 4], ['baseline', 2], ['bottom', 1.5], ['middle', 1.5]]),
		padEm: Math.round(range(rnd, 0.1, 0.6) * 100) / 100,
		paper,
		landscape,
		marginIn: Math.round(range(rnd, 0.35, 1.2) * 100) / 100,
		repeatHead: chance(rnd, 0.8),
		title: chance(rnd, 0.6),
		footnotes: chance(rnd, 0.45) ? 1 + Math.floor(rnd() * 3) : 0,
		proseBefore: chance(rnd, 0.45) ? 1 + Math.floor(rnd() * 3) : 0,
		proseAfter: chance(rnd, 0.35) ? 1 + Math.floor(rnd() * 2) : 0,
		headerFooter: chance(rnd, 0.35),
		indentEm: Math.round(range(rnd, 0.8, 2.5) * 10) / 10,
		totalBold: chance(rnd, 0.7),
		totalRule: chance(rnd, 0.65),
		sectionStyle: weighted<Style['sectionStyle']>(rnd, [['bold', 4], ['italic', 2], ['plain', 2], ['shaded', 1]]),
		refs: chance(rnd, 0.7),
		justify: chance(rnd, 0.4),
		columns: layout === 'twocol' ? 2 : 1,
	}
}

// ---------- filler text ----------

const SENTENCES = [
	'The following table summarizes the results for the periods presented.',
	'Amounts are shown in thousands of dollars unless otherwise indicated.',
	'Revenue increased 12% compared with the prior year, driven primarily by higher volumes in the North America segment.',
	'Operating expenses were $4.2 million, or 18.5% of net sales, compared with $3.9 million in 2024.',
	'Figures for earlier years have been restated to conform to the current presentation.',
	'Participants were recruited from three outpatient clinics between March 2019 and June 2021.',
	'Baseline characteristics did not differ significantly between the treatment and control groups (p > 0.05).',
	'Values are expressed as mean ± standard deviation unless stated otherwise.',
	'The survey was conducted by telephone and online, with a response rate of 41 percent.',
	'Estimates are subject to sampling variability and may not sum to totals because of rounding.',
	'The committee met eleven times during the year, and attendance at each meeting exceeded 90 percent.',
	'Population figures refer to the resident population on 1 January of each year.',
	'The season began in late August and concluded with the championship final in May.',
	'Election results are based on the official count certified by the electoral commission.',
	'Data for the most recent quarter are preliminary and will be revised in the next release.',
	'Capital expenditures totaled $812 million, primarily for network upgrades and new facilities.',
	'Under the terms of the agreement, the company may borrow up to $500 million at a floating rate.',
	'We believe that existing cash, together with cash generated from operations, will be sufficient to fund our needs.',
	'Inflation remained above the target range for most of the year, although it eased in the fourth quarter.',
	'The sample consisted of 1,248 households drawn from 64 enumeration areas.',
	'All analyses were performed using R version 4.3 with a two-sided significance level of 0.05.',
	'Total employment in the sector rose by 3.4 percent, the largest annual gain since 2015.',
	'The band released its second studio album in 2009, which reached number four on the national chart.',
	'These measures are not defined under generally accepted accounting principles and may not be comparable.',
	'Further details are provided in the notes to the consolidated financial statements.',
	'Readers should consult the methodology section before comparing figures across regions.',
	'Exports of goods fell 2.1 percent in the month, while imports were broadly unchanged.',
	'The project was completed on schedule and approximately 6 percent below the approved budget.',
	'Each specimen was tested at room temperature after a curing period of 28 days.',
	'Ticket prices vary by venue, seating category and the date of purchase.',
	'Unless otherwise noted, all percentages are calculated on the basis of reported totals.',
	'The board recommends a final dividend of 24.5 pence per share, payable in June.',
	'Rainfall during the growing season was well below the long-term average in most districts.',
	'The index is rebased so that the average for 2015 equals 100.',
	'Changes in accounting policy are described in Note 2 and had no material effect on the results.',
	'Attendance figures exclude complimentary tickets and corporate hospitality.',
	'Respondents could select more than one answer, so percentages may exceed 100.',
	'The model was trained for 40 epochs with a batch size of 32 and an initial learning rate of 0.001.',
	'Historical data are available on the statistics office website.',
	'Comparative information for the previous financial year is shown in brackets.',
]
const HEADINGS = ['Overview', 'Results of Operations', 'Methods', 'Discussion', 'Background', 'Summary', 'Liquidity and Capital Resources', 'Key Findings', 'Season review', 'Data sources', 'Introduction', 'Outlook', 'Segment information', 'Study population', 'Notes']
const CAPTIONS = [
	'Selected financial data', 'Summary of results', 'Baseline characteristics of participants', 'Population by region', 'Quarterly results (unaudited)',
	'Comparison of methods', 'Distribution of respondents', 'Results by segment', 'Key indicators', 'Changes in fair value', 'Statistics by season',
	'Composition of the sample', 'Revenue by geographic area', 'Performance metrics', 'Estimated parameters',
]
const NOTES = [
	'Source: National Statistics Office, annual survey.', 'Note: Totals may not add due to rounding.', '* Significant at the 5% level.',
	'(a) Includes discontinued operations.', '(1) Restated; see Note 3.', 'n.a. = not available.', 'Source: Company filings and internal estimates.',
	'Figures in parentheses are standard errors.', '† Provisional data.', 'Data as of 31 December.', 'Note: Excludes intercompany transactions.',
]
const RUNNING = ['Annual Report 2025', 'Quarterly Statistical Bulletin', 'CONFIDENTIAL', 'Form 10-K', 'Journal of Applied Research', 'Ministry of Finance', 'Technical Report TR-2026-04', 'Draft for consultation', 'Sustainability Report', 'Season Guide 2026']

const sentence = (rnd: Rnd) => pick(rnd, SENTENCES)
export const paragraph = (rnd: Rnd, n = 3 + Math.floor(rnd() * 4)) => Array.from({ length: n }, () => sentence(rnd)).join(' ')

// ---------- tables ----------

const baseCss = (s: Style) => `
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; }
body { font-family: '${s.font}', ${s.family === 'mono' ? 'monospace' : s.family === 'serif' ? 'serif' : 'sans-serif'}; font-size: ${s.fontPt}pt; line-height: ${s.lineHeight}; color: #000; }
p { margin: 0 0 0.7em 0; ${s.justify ? 'text-align: justify;' : ''} }
h2 { font-size: 1.25em; margin: 0.8em 0 0.4em 0; }
.cap { margin: 0.6em 0 0.35em 0; font-weight: ${s.headBold ? 'bold' : 'normal'}; }
.fn { font-size: 0.85em; margin: 0.15em 0; }
table.t { border-collapse: collapse; margin: 0.4em 0 0.6em 0; }
table.t td, table.t th { padding: ${s.padEm * 0.5}em ${s.padEm + 0.2}em; vertical-align: ${s.valign}; font-weight: normal; text-align: left; }
table.t.full { width: 100%; }
`

const borderCss = (s: Style) => {
	switch (s.border) {
		case 'all': return 'table.t td, table.t th { border: 0.75pt solid #000; }'
		case 'outer': return 'table.t { border: 1pt solid #000; } table.t tr.hd:last-of-type td, table.t tr.hl td { border-bottom: 0.75pt solid #000; }'
		case 'hrules': return 'table.t tr td, table.t tr th { border-bottom: 0.5pt solid #666; }'
		case 'booktabs': return 'table.t { border-top: 1.2pt solid #000; border-bottom: 1.2pt solid #000; } table.t tr.hl td, table.t tr.hl th { border-bottom: 0.6pt solid #000; }'
		case 'zebra': return 'table.t tbody tr:nth-child(even) td { background: #e8e8e8; } table.t tr.hl td { border-bottom: 0.75pt solid #000; }'
		default: return ''
	}
}

type Rendered = { html: string; extra: string[] }

export function renderTable(rnd: Rnd, s: Style, src: Source, tableNo: number, avail: number): Rendered {
	const { grid: g, labels } = src
	const extra: string[] = []
	const rows: string[][] = Array.from({ length: g.nRows }, () => [])
	const roles = labels.rows.map((r) => r?.role ?? null)
	const levels = labels.rows.map((r) => r?.level ?? 0)
	let headEnd = 0
	while (headEnd < g.nRows && roles[headEnd] === 'header') headEnd++
	if (headEnd === g.nRows) headEnd = 0
	const stubCol = Math.max(0, labels.cols.findIndex((c) => c?.role === 'stub'))
	const lens = avgLen(g)
	const colNumeric = Array.from({ length: g.nCols }, (_, k) => {
		const cs = g.cells.filter((c) => c.col === k && c.colSpan === 1 && c.text && roles[c.row] !== 'header')
		return cs.length > 0 && cs.filter((c) => isNumericText(c.text)).length / cs.length >= 0.6
	})
	for (const c of g.cells) {
		const role = roles[c.row]
		const header = role === 'header'
		const css: string[] = []
		const numeric = !header && isNumericText(c.text)
		let inner = esc(c.text)
		if (numeric && s.numAlign === 'decimal') {
			const m = /^(.*?)([.,]\d+)?(\)?%?)$/.exec(c.text)!
			inner = `${esc(m[1])}<span style="display:inline-block;min-width:2.6ch;text-align:left">${esc((m[2] ?? '') + m[3])}</span>`
		}
		if (s.refs && c.refs.length) inner += c.refs.map((r) => `<sup>${esc(r)}</sup>`).join('')
		if (s.leaders && c.col === stubCol && c.text && (role === 'data' || role === 'total')) inner += `<span style="white-space:nowrap">${' .'.repeat(s.leaders)}</span>`
		if (s.headCaps && header) css.push('text-transform:uppercase')
		if (header) {
			css.push(`text-align:${c.col === stubCol && c.colSpan === 1 && s.headAlign !== 'left' && rnd() < 0.5 ? 'left' : s.headAlign}`)
			if (s.headBold) css.push('font-weight:bold')
			if (s.headShade) css.push('background:#d9d9d9')
		} else if (numeric || (colNumeric[c.col] && c.colSpan === 1)) {
			css.push(`text-align:${s.numAlign === 'decimal' ? 'right' : s.numAlign}`, 'white-space:nowrap')
		}
		if (!header && levels[c.row] > 0 && c.col === stubCol) css.push(`padding-left:${(levels[c.row] * s.indentEm + s.padEm + 0.2).toFixed(2)}em`)
		if (role === 'total') {
			if (s.totalBold) css.push('font-weight:bold')
			if (s.totalRule) css.push('border-top:0.75pt solid #000')
		}
		if (role === 'section') {
			if (s.sectionStyle === 'bold') css.push('font-weight:bold')
			else if (s.sectionStyle === 'italic') css.push('font-style:italic')
			else if (s.sectionStyle === 'shaded') css.push('background:#eeeeee')
		}
		if (role === 'note') css.push('font-size:0.9em')
		if (c.style.bold && !header && role !== 'total') css.push('font-weight:bold')
		if (c.style.italic) css.push('font-style:italic')
		const tag = header ? 'th' : 'td'
		const span = `${c.rowSpan > 1 ? ` rowspan="${c.rowSpan}"` : ''}${c.colSpan > 1 ? ` colspan="${c.colSpan}"` : ''}`
		rows[c.row].push(`<${tag}${span}${css.length ? ` style="${css.join(';')}"` : ''}>${inner}</${tag}>`)
	}
	// Narrow: long-text columns get widths that wrap their average cell onto 2-3 lines.
	let colgroup = ''
	let cls = 't'
	if (s.widths === 'narrow') {
		colgroup = '<colgroup>' + lens.map((n) => (n > 12 ? `<col style="width:${Math.max(4, Math.round(n / range(rnd, 1.8, 3.2)) * 0.55).toFixed(1)}em">` : '<col>')).join('') + '</colgroup>'
	} else if (s.widths === 'full') cls += ' full'
	const tr = (r: number) => {
		const c = [r < headEnd ? 'hd' : '', r === headEnd - 1 ? 'hl' : ''].filter(Boolean).join(' ')
		return `<tr${c ? ` class="${c}"` : ''}>${rows[r].join('')}</tr>`
	}
	const head = Array.from({ length: headEnd }, (_, r) => tr(r)).join('')
	const body = Array.from({ length: g.nRows - headEnd }, (_, r) => tr(r + headEnd)).join('')
	const table = headEnd && s.repeatHead
		? `<table class="${cls}">${colgroup}<thead style="display:table-header-group">${head}</thead><tbody>${body}</tbody></table>`
		: `<table class="${cls}">${colgroup}<tbody>${head}${body}</tbody></table>`
	const parts: string[] = []
	if (s.title) {
		const text = `${pick(rnd, ['Table', 'TABLE', 'Table', 'Exhibit'])} ${tableNo}${pick(rnd, [':', '.', ' \u2014', ''])} ${g.caption || pick(rnd, CAPTIONS)}`
		extra.push(text)
		parts.push(`<div class="cap" style="text-align:${pick(rnd, ['left', 'center'])}">${esc(text)}</div>`)
	}
	parts.push(table)
	for (let i = 0; i < s.footnotes; i++) {
		const text = pick(rnd, NOTES)
		extra.push(text)
		parts.push(`<div class="fn">${esc(text)}</div>`)
	}
	void avail
	return { html: parts.join('\n'), extra }
}

const prose = (rnd: Rnd, n: number, extra: string[]) => {
	const out: string[] = []
	for (let i = 0; i < n; i++) {
		if (rnd() < 0.3) { const h = pick(rnd, HEADINGS); extra.push(h); out.push(`<h2>${esc(h)}</h2>`) }
		const p = paragraph(rnd)
		extra.push(p)
		out.push(`<p>${esc(p)}</p>`)
	}
	return out.join('\n')
}

function printOpts(rnd: Rnd, s: Style, furniture: string[]): Page['print'] {
	const [w, h] = PAPER[s.paper]
	let headerTemplate = '<span></span>'
	let footerTemplate = '<span></span>'
	if (s.headerFooter) {
		const fs = `font-size:${Math.round(range(rnd, 7, 10))}px;font-family:${s.font};width:100%;margin:0 0.5in;`
		const left = pick(rnd, RUNNING)
		furniture.push(left)
		const head = pick(rnd, [
			`<div style="${fs}display:flex;justify-content:space-between"><span>${left}</span><span class="date"></span></div>`,
			`<div style="${fs}text-align:center">${left}</div>`,
			`<div style="${fs}text-align:right"><span class="title"></span></div>`,
		])
		const foot = pick(rnd, [
			`<div style="${fs}text-align:center"><span class="pageNumber"></span></div>`,
			`<div style="${fs}text-align:center">Page <span class="pageNumber"></span> of <span class="totalPages"></span></div>`,
			`<div style="${fs}text-align:right">- <span class="pageNumber"></span> -</div>`,
			`<div style="${fs}display:flex;justify-content:space-between"><span class="date"></span><span class="pageNumber"></span></div>`,
		])
		const both = rnd()
		headerTemplate = both < 0.75 ? head : headerTemplate
		footerTemplate = both > 0.25 ? foot : footerTemplate
	}
	const m = s.marginIn
	return {
		paperWidth: w, paperHeight: h, landscape: s.landscape,
		marginTop: s.headerFooter ? Math.max(m, 0.6) : m, marginBottom: s.headerFooter ? Math.max(m, 0.6) : m,
		marginLeft: m, marginRight: m,
		displayHeaderFooter: s.headerFooter, headerTemplate, footerTemplate,
	}
}

const docTitle = (rnd: Rnd) => pick(rnd, RUNNING)

export function buildTablePage(rnd: Rnd, s: Style, srcs: Source[]): Page {
	const extra: string[] = []
	const furniture: string[] = []
	const title = docTitle(rnd)
	furniture.push(title)
	const firstNo = 1 + Math.floor(rnd() * 24)
	const [w, h] = PAPER[s.paper]
	const avail = ((s.landscape ? h : w) - 2 * s.marginIn) * 72
	const body: string[] = []
	if (s.proseBefore) body.push(prose(rnd, s.proseBefore, extra))
	if (s.layout === 'pair') {
		const gap = range(rnd, 1, 3).toFixed(1)
		const ts = srcs.map((src, i) => renderTable(rnd, { ...s, title: s.title, widths: s.widths === 'full' ? 'auto' : s.widths }, src, firstNo + i, avail / 2))
		for (const t of ts) extra.push(...t.extra)
		body.push(`<div style="display:flex;gap:${gap}em;align-items:flex-start">${ts.map((t) => `<div style="flex:1 1 0">${t.html}</div>`).join('')}</div>`)
	} else if (s.layout === 'twocol') {
		const t = renderTable(rnd, { ...s, widths: s.widths === 'narrow' ? 'narrow' : 'full' }, srcs[0], firstNo, avail / 2)
		extra.push(...t.extra)
		const before = prose(rnd, 1 + Math.floor(rnd() * 3), extra)
		const after = prose(rnd, 1 + Math.floor(rnd() * 3), extra)
		body.push(`<div style="column-count:2;column-gap:${range(rnd, 1.2, 2.5).toFixed(1)}em">${before}${t.html}${after}</div>`)
	} else {
		const t = renderTable(rnd, s, srcs[0], firstNo, avail)
		extra.push(...t.extra)
		body.push(t.html)
	}
	if (s.proseAfter) body.push(prose(rnd, s.proseAfter, extra))
	const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${baseCss(s)}${borderCss(s)}</style></head><body>\n${body.join('\n')}\n</body></html>`
	return { html, print: printOpts(rnd, s, furniture), furniture, extra }
}

// ---------- negatives (kind layout) ----------

const TOC_ITEMS = ['Introduction', 'Scope and purpose', 'Definitions', 'Background', 'Methodology', 'Data collection', 'Results', 'Financial statements', 'Risk factors', 'Management discussion', 'Governance', 'Appendix A: Glossary', 'Appendix B: Tables', 'References', 'Acknowledgements', 'Executive summary', 'Market overview', 'Outlook', 'Regional analysis', 'Annex']
const FORM_FIELDS = ['Name', 'Date of birth', 'Address', 'City', 'Postal code', 'Telephone', 'Email', 'Account number', 'Signature', 'Date', 'Employer', 'Occupation', 'Policy number', 'Amount claimed', 'Reason for request', 'Country']
const CATEGORIES = ['North', 'South', 'East', 'West', 'Central', 'Retail', 'Wholesale', 'Online', 'Services', 'Other', 'Q1', 'Q2', 'Q3', 'Q4', 'Group A', 'Group B', 'Control', 'Treatment']

export function buildNegativePage(rnd: Rnd, s: Style, kind: NegativeKind, layoutSrc?: Source): Page {
	const extra: string[] = []
	const furniture: string[] = []
	const title = docTitle(rnd)
	furniture.push(title)
	const body: string[] = []
	if (kind === 'prose-cols') {
		const cols = pick(rnd, [2, 2, 3])
		const ps: string[] = []
		for (let i = 0; i < 6 + Math.floor(rnd() * 8); i++) ps.push(prose(rnd, 1, extra))
		body.push(`<div style="column-count:${cols};column-gap:${range(rnd, 1, 2.5).toFixed(1)}em${chance(rnd, 0.4) ? ';column-rule:0.5pt solid #888' : ''}">${ps.join('\n')}</div>`)
	} else if (kind === 'list') {
		const n = 6 + Math.floor(rnd() * 14)
		const style = pick(rnd, ['decimal', 'lower-alpha', 'upper-roman', 'decimal'])
		const items = Array.from({ length: n }, () => { const t = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => sentence(rnd)).join(' '); extra.push(t); return `<li style="margin-bottom:${range(rnd, 0, 0.6).toFixed(2)}em">${esc(t)}</li>` })
		body.push(prose(rnd, 1, extra), `<ol style="list-style-type:${style};padding-left:${range(rnd, 1.5, 3).toFixed(1)}em">${items.join('')}</ol>`)
	} else if (kind === 'form') {
		const fields = [...FORM_FIELDS].sort(() => rnd() - 0.5).slice(0, 6 + Math.floor(rnd() * 8))
		const two = chance(rnd, 0.5)
		const rows = fields.map((f) => { extra.push(f); return `<div style="display:flex;gap:0.6em;margin:0.5em 0;align-items:flex-end;${two ? 'width:48%;display:inline-flex;margin-right:2%' : ''}"><span style="white-space:nowrap">${esc(f)}:</span><span style="flex:1;border-bottom:0.6pt solid #000;min-width:6em">&nbsp;</span></div>` })
		const boxes = Array.from({ length: 2 + Math.floor(rnd() * 3) }, () => { const q = sentence(rnd); extra.push(q); return `<div style="margin:0.4em 0">${esc(q)} &nbsp; &#9744; Yes &nbsp;&nbsp; &#9744; No</div>` })
		body.push(`<h2>${pick(rnd, ['Application form', 'Claim form', 'Registration', 'Change of address'])}</h2>`, rows.join(''), boxes.join(''))
	} else if (kind === 'toc') {
		let page = 1 + Math.floor(rnd() * 4)
		const items = [...TOC_ITEMS].sort(() => rnd() - 0.5).slice(0, 8 + Math.floor(rnd() * 10))
		const lines = items.map((t, i) => {
			const level = i > 0 && chance(rnd, 0.35) ? 1 : 0
			page += 1 + Math.floor(rnd() * 6)
			const num = level ? `${i}.${1 + Math.floor(rnd() * 4)}` : `${i + 1}`
			extra.push(`${num} ${t}`)
			const lead = chance(rnd, 0.75)
			return `<div style="display:flex;margin:0.25em 0 0.25em ${level * 1.5}em"><span>${num}&nbsp;&nbsp;${esc(t)}</span><span style="flex:1;${lead ? 'border-bottom:1.2pt dotted #000;margin:0 0.3em 0.25em' : ''}"></span><span>${page}</span></div>`
		})
		body.push(`<h2>${pick(rnd, ['Contents', 'Table of Contents', 'CONTENTS'])}</h2>`, lines.join(''))
	} else if (kind === 'chart') {
		const n = 3 + Math.floor(rnd() * 6)
		const cats = [...CATEGORIES].sort(() => rnd() - 0.5).slice(0, n)
		const max = pick(rnd, [10, 50, 100, 200, 1000])
		const vals = cats.map(() => Math.round(rnd() * max * 10) / 10)
		const W = 360
		const bars = cats.map((c, i) => `<div style="display:flex;align-items:center;height:1.6em"><span style="width:7em;text-align:right;padding-right:0.5em">${esc(c)}</span><span style="display:inline-block;height:1em;width:${((vals[i] / max) * W).toFixed(0)}pt;background:#555"></span><span style="padding-left:0.3em">${vals[i]}</span></div>`)
		const ticks = Array.from({ length: 6 }, (_, i) => `<span style="position:absolute;left:${((i / 5) * W).toFixed(0)}pt">${(max * i) / 5}</span>`)
		body.push(prose(rnd, 1, extra), `<div class="cap">Figure ${1 + Math.floor(rnd() * 9)}. ${pick(rnd, CAPTIONS)}</div>`, `<div>${bars.join('')}<div style="position:relative;margin-left:7.5em;height:1.4em;border-top:0.6pt solid #000">${ticks.join('')}</div></div>`, prose(rnd, 1, extra))
	} else if (kind === 'layout-table' && layoutSrc) {
		const t = renderTable(rnd, { ...s, title: false, footnotes: 0 }, layoutSrc, 1, 500)
		body.push(prose(rnd, 1, extra), t.html, prose(rnd, 1, extra))
	}
	const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${baseCss(s)}${borderCss(s)}</style></head><body>\n${body.join('\n')}\n</body></html>`
	return { html, print: printOpts(rnd, s, furniture), furniture, extra }
}
