import { parseArgs } from 'node:util'
import { parseTables } from '../../src/html.ts'
import { stripHeaderMarkup, stripStyling } from '../../src/augment.ts'
import type { Grid } from '../../src/types.ts'
import { GOLD_DIR, log, readJsonl, writeJsonl } from './common.ts'
import type { Gold } from './gold.ts'
import type { Item } from './suites.ts'

// Suite 7, robustness slices.
// Transformed copies of suite 1 (every tool re-runs on them; gold = suite-1 gold with the same transformation):
//   html~strip  markup stripped: the parsed grid with stripHeaderMarkup + stripStyling (src/augment.ts), rendered back
//               as plain <table><tr><td> HTML (spans and caption kept; no th, thead, bold, styles)
//   html~euro   European number formats: 1,234.5 -> 1.234,5 in every text node (gold values transformed the same way)
//   html~rtl    dir="rtl" on the table (logical cell order unchanged, so gold is unchanged)
// Subsets of suites 1 and 4 (no new inputs), defined from gold labels and the input only:
//   non-english, long (> 200 rows), multi-level headers (>= 2 header rows), sections/totals, rows orientation,
//   layout-vs-data (kind detection on the whole suite).

export const TRANSFORMS = ['strip', 'euro', 'rtl'] as const
export const SUBSETS = ['non-english', 'long', 'multi-header', 'sections-totals', 'rows-orientation'] as const

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function gridToHtml(g: Grid, attrs = ''): string {
	const rows: string[] = []
	for (let r = 0; r < g.nRows; r++) {
		const cells = g.cells.filter((c) => c.row === r).sort((a, b) => a.col - b.col)
		rows.push('<tr>' + cells.map((c) => `<td${c.colSpan > 1 ? ` colspan="${c.colSpan}"` : ''}${c.rowSpan > 1 ? ` rowspan="${c.rowSpan}"` : ''}>${esc(c.text)}</td>`).join('') + '</tr>')
	}
	return `<table${attrs}>${g.caption ? `<caption>${esc(g.caption)}</caption>` : ''}${rows.join('')}</table>`
}

const NUM = /(?<![\w.,])(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+\.\d+)(?![\w]|[.,]\d)/g
export const euro = (s: string) => s.replace(NUM, (m) => m.replace(/[.,]/g, (c) => (c === ',' ? '.' : ',')))
const euroHtml = (html: string) => html.replace(/>([^<]+)</g, (_, t) => '>' + euro(t) + '<')

export function transform(kind: (typeof TRANSFORMS)[number], html: string): string | null {
	if (kind === 'euro') return euroHtml(html)
	if (kind === 'rtl') return html.replace(/<table\b([^>]*)>/i, (m, at: string) => (/\bdir\s*=/.test(at) ? `<table${at.replace(/\bdir\s*=\s*("[^"]*"|'[^']*'|\S+)/i, 'dir="rtl"')}>` : `<table dir="rtl"${at}>`))
	const g = parseTables(html).find((x) => x.depth === 0)
	if (!g) return null
	const x = stripStyling(stripHeaderMarkup({ grid: structuredClone(g), labels: { kind: 'data', orientation: 'columns', rows: [], cols: [] } }))
	return gridToHtml(x.grid)
}

const SCRIPT_NON_LATIN = /[\u0370-\u03ff\u0400-\u04ff\u0590-\u05ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g
const LATIN_DIACRITIC = /[àâäáãåçéèêëíìîïñóòôöõúùûüýÿßæœøąćęłńśźżčďěňřšťůžő]/gi
const EN_WORDS = /\b(?:the|and|of|total|year|for|in|to|name|number|date|price|per|from|with)\b/gi

// non-English: category says so (non-en / non-english) or the text is mostly non-Latin script or Latin with diacritics
// and few English function words.
export function nonEnglish(category: string, text: string): boolean {
	if (/non-?en/.test(category)) return true
	const letters = (text.match(/\p{L}/gu) ?? []).length
	if (!letters) return false
	const nonLatin = (text.match(SCRIPT_NON_LATIN) ?? []).length
	const dia = (text.match(LATIN_DIACRITIC) ?? []).length
	const en = (text.match(EN_WORDS) ?? []).length
	return nonLatin / letters > 0.3 || (dia / letters > 0.02 && en < 3)
}

export function inSubset(name: (typeof SUBSETS)[number], g: Gold, text: string): boolean {
	if (!g.kind) return false
	if (name === 'non-english') return nonEnglish(g.category, text)
	if (name === 'long') return g.nRows > 200
	if (name === 'multi-header') return g.kind === 'data' && g.headerRows >= 2
	if (name === 'sections-totals') return g.kind === 'data' && (g.hasSection || g.hasTotal)
	if (name === 'rows-orientation') return g.kind === 'data' && g.orientation === 'rows'
	return false
}

// Writes data/bench/slices/html~<t>.jsonl (inputs) and data/bench/gold/html~<t>.jsonl (gold) for the transforms.
export function buildTransforms(items: Item[], gold: Gold[]) {
	const gm = new Map(gold.map((g) => [g.id, g]))
	for (const t of TRANSFORMS) {
		const ins: Item[] = []
		const gs: Gold[] = []
		for (const it of items) {
			if (it.format !== 'html' || !it.html) continue
			const html = transform(t, it.html)
			if (!html) continue
			const id = `${it.id}~${t}`
			ins.push({ suite: `html~${t}`, id, format: 'html', category: it.category, source: it.source, html, base: it.id })
			const g = gm.get(it.id)
			if (g) {
				const fix = (recs: Gold['records']) => (t === 'euro' ? recs.map((r) => r.map((e) => ({ ...e, value: euro(e.value), path: e.path.map(euro) }))) : recs)
				gs.push({ ...g, id, suite: `html~${t}`, records: fix(g.records), ignore: fix(g.ignore), html })
			}
		}
		writeJsonl(`data/bench/slices/html~${t}.jsonl`, ins.map(({ suite, base, ...r }) => ({ ...r, base, split: 'test' })))
		writeJsonl(`${GOLD_DIR}/html~${t}.jsonl`, gs)
		log(`slice html~${t}: ${ins.length} inputs, ${gs.length} gold`)
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	parseArgs({ options: {} })
	const { loadSuite } = await import('./suites.ts')
	const items = await loadSuite('html')
	buildTransforms(items, readJsonl<Gold>(`${GOLD_DIR}/html.jsonl`))
}
