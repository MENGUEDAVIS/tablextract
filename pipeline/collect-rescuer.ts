import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { parseTables } from '../src/html.ts'
import { hash } from './lib.ts'

// A7: html-table-rescuer's 30 benchmark tables (MIT) -> data/bench/rescuer.jsonl, split "test", never trained on.
// Their source articles are listed in RESCUER_ARTICLES so the Wikipedia split can force them into test.

const SRC = 'data/ext/html-table-rescuer'
export const RESCUER_ARTICLES = [
	'Help:Table', 'List_of_countries_by_GDP_(nominal)', 'Michael_Jackson_discography', '2024_Summer_Olympics_medal_table',
	"List_of_Formula_One_World_Drivers'_Champions", 'Comparison_of_programming_languages', 'List_of_countries_by_population_(United_Nations)',
	'UEFA_Euro_2024', 'List_of_highest-grossing_films', 'Periodic_table',
]

if (import.meta.url === `file://${process.argv[1]}`) {
	const corpus = JSON.parse(readFileSync(`${SRC}/benchmarks/data/corpus.json`, 'utf8')) as { source: string; html: string }[]
	mkdirSync('data/bench/rescuer', { recursive: true })
	copyFileSync(`${SRC}/LICENSE`, 'data/bench/rescuer/LICENSE')
	writeFileSync('data/bench/rescuer/ATTRIBUTION.md', `Tables from html-table-rescuer (https://github.com/Encephos/html-table-rescuer), benchmarks/data/corpus.json,\nMIT licence (see LICENSE). The tables themselves are from English Wikipedia (CC BY-SA 4.0).\n`)
	const out = corpus.map((t, i) => {
		const g = parseTables(t.html).find((x) => x.depth === 0)
		return { id: `rescuer-${String(i).padStart(2, '0')}-${hash(t.source + i, 6)}`, source: 'rescuer', url: `https://en.wikipedia.org/wiki/${encodeURIComponent(t.source)}`, domain: 'en.wikipedia.org', category: 'rescuer', split: 'test', html: t.html, _rows: g?.nRows, _cols: g?.nCols }
	})
	writeFileSync('data/bench/rescuer.jsonl', out.map(({ _rows, _cols, ...r }) => JSON.stringify(r)).join('\n') + '\n')
	console.log(out.map((r) => `${r.id} ${r._rows}x${r._cols}`).join('\n'))
}
