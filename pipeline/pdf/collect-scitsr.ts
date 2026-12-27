import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { collectTruthRecords, rebuildMisses, type TruthTable } from './truth-collect.ts'
import type { TableRecord } from '../../src/types.ts'

// P2/P3 for SciTSR (MIT; github.com/Academic-Hammer/SciTSR): 15,000 arXiv tables, one single-page PDF per table (the
// page holds only the table) + structure json (cells with start/end row/col and content words, no header annotation).
// Official split: train 12,000 / test 3,000. Test stays test; 10% of the train papers (by hash of the arXiv id) become
// val so parser changes can be measured without touching test. Domain = arXiv paper id (version stripped).
// The official split is by table, not by paper: 3,419 train tables come from 1,517 papers that also have test tables.
// Those are skipped (a domain is entirely train, val or test), so train + val hold ~8.6k tables.
// Download: https://drive.google.com/file/d/1qXaJblBg9sbPN0xknWsYls1aGGtlp4ZN (SciTSR.zip, a tar.gz) → data/ext/scitsr/SciTSR
//   node pipeline/pdf/collect-scitsr.ts [--concurrency 6] [--split test] [--limit N]   → data/raw/scitsr.jsonl (resumable)
//   + data/raw/scitsr-misses.jsonl (truth tables the port missed; --rebuild-misses rewrites it from the done file)
//   node pipeline/pdf/structure-score.ts data/raw/scitsr.jsonl --misses data/raw/scitsr-misses.jsonl

const DIR = 'data/ext/scitsr/SciTSR'
const OUT = 'data/raw/scitsr.jsonl'
const DONE = 'data/ext/scitsr/parse-done.jsonl'
const MISSES = 'data/raw/scitsr-misses.jsonl'

type SciCell = { id: number; tex: string; content: string[]; start_row: number; end_row: number; start_col: number; end_col: number }

export const paperOf = (name: string) => name.replace(/\.pdf$/, '').replace(/\.\d+$/, '').replace(/v\d+$/, '')
const valPaper = (paper: string) => parseInt(createHash('sha1').update(`scitsr:${paper}`).digest('hex').slice(0, 8), 16) % 10 === 0

export function truthOf(id: string, cells: SciCell[]): TruthTable {
	const out = cells
		.filter((c) => c.start_row >= 0 && c.start_col >= 0 && c.end_row >= c.start_row && c.end_col >= c.start_col)
		.map((c) => ({ text: c.content.join(' ').replace(/\s+/g, ' ').trim(), row: c.start_row, col: c.start_col, rowSpan: c.end_row - c.start_row + 1, colSpan: c.end_col - c.start_col + 1 }))
	return { id, page: 1, bbox: null, pageSize: null, cells: out, nRows: Math.max(0, ...out.map((c) => c.row + c.rowSpan)), nCols: Math.max(0, ...out.map((c) => c.col + c.colSpan)) }
}

async function main() {
	const args = process.argv.slice(2)
	const opt = (name: string, dflt: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt }
	const onlySplit = opt('split', '')
	const docs: Parameters<typeof collectTruthRecords>[0]['docs'] = []
	const testPapers = new Set(readdirSync(`${DIR}/test/pdf`).map(paperOf))
	// test first: it is what the benchmark needs
	for (const part of ['test', 'train'] as const) {
		for (const name of readdirSync(`${DIR}/${part}/pdf`).filter((f) => f.endsWith('.pdf')).sort()) {
			const id = name.replace(/\.pdf$/, '')
			const paper = paperOf(name)
			if (part === 'train' && testPapers.has(paper)) continue
			const split: TableRecord['split'] = part === 'test' ? 'test' : valPaper(paper) ? 'val' : 'train'
			if (onlySplit && split !== onlySplit) continue
			const structure = `${DIR}/${part}/structure/${id}.json`
			if (!existsSync(structure)) continue
			docs.push({
				key: `${part}/${id}`,
				file: `${DIR}/${part}/pdf/${name}`,
				domain: `arxiv:${paper}`,
				url: `https://arxiv.org/abs/${id.replace(/\.\d+$/, '')}`,
				load: () => [{ split, truth: truthOf(id, (JSON.parse(readFileSync(structure, 'utf8')) as { cells: SciCell[] }).cells) }],
			})
		}
	}
	if (args.includes('--rebuild-misses')) return rebuildMisses({ done: DONE, misses: MISSES, category: 'scitsr', docs })
	await collectTruthRecords({ out: OUT, done: DONE, misses: MISSES, category: 'scitsr', concurrency: Number(opt('concurrency', '6')), limit: Number(opt('limit', 'Infinity')), docs, maxPagesCap: 1 })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
