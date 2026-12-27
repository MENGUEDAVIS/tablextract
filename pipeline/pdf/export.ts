import { existsSync, readFileSync, appendFileSync } from 'node:fs'
import { appendJsonl, readJsonl, pool } from '../lib.ts'
import { ensurePatchedPdfjs } from './patch-pdfjs.ts'
import { eachJsonl, runPortChild, toRecords } from './run-port.ts'

// Batch driver: runs the PDF port (src/pdf/, one child process per PDF, 60 s timeout) on every PDF of a manifest and writes
// one TableRecord per table (>= 2x2), ids `pdf-<file hash>-<page>-<k>`, `pdf: { file, page, bbox, kind, turned }`.
//   node pipeline/pdf/export.ts [--manifest data/pdf/manifest.jsonl] [--out data/raw/pdf.jsonl] [--done data/pdf/export-done.txt]
//                               [--failures data/pdf/export-failures.jsonl] [--concurrency 8] [--max-pages 40] [--limit N]
// Manifest lines: { file, url, domain, category } (more fields are ignored). Resumable: finished PDFs are listed in --done,
// failures (timeouts, crashes) in --failures; a failed PDF contributes no tables.

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const CONCURRENCY = Number(args.concurrency ?? 8)
const MAX_PAGES = Number(args['max-pages'] ?? 40)
const LIMIT = Number(args.limit ?? Infinity)
const TIMEOUT_MS = 60_000
const MANIFEST = args.manifest ?? 'data/pdf/manifest.jsonl'
const OUT = args.out ?? 'data/raw/pdf.jsonl'
const DONE = args.done ?? 'data/pdf/export-done.txt'
const FAILURES = args.failures ?? 'data/pdf/export-failures.jsonl'

async function main() {
	console.error(`pdfjs-dist: ${ensurePatchedPdfjs()}`)
	const manifest = readJsonl(MANIFEST).slice(0, LIMIT)
	const done = new Set(existsSync(DONE) ? readFileSync(DONE, 'utf8').split('\n').filter(Boolean) : [])
	const todo = manifest.filter((m: any) => !done.has(m.file))
	console.error(`${manifest.length} pdfs, ${todo.length} to do`)
	let tables = 0
	let finished = 0
	await pool(todo, CONCURRENCY, async (m: any) => {
		const res = await runPortChild(m.file, { maxPages: MAX_PAGES, timeoutMs: TIMEOUT_MS })
		const records = toRecords(m, res.tables)
		if (!res.ok) appendJsonl(FAILURES, [{ file: m.file, url: m.url, error: res.error, partialTables: records.length }])
		// A timed-out run may have printed only part of its tables; only complete runs contribute.
		if (res.ok) {
			appendJsonl(OUT, records)
			tables += records.length
		}
		appendFileSync(DONE, m.file + '\n')
		finished++
		if (finished % 25 === 0) console.error(`${finished}/${todo.length} pdfs, ${tables} tables (last ${(res.ms / 1000).toFixed(1)}s)`)
	})
	// The export is GBs: stream it for the summary.
	let total = 0
	const domains = new Set<string>()
	eachJsonl(OUT, (r: any) => {
		total++
		domains.add(r.domain)
	})
	console.log(JSON.stringify({ pdfs: manifest.length, tables: total, domains: domains.size, failures: existsSync(FAILURES) ? readJsonl(FAILURES).length : 0 }))
}

main()
