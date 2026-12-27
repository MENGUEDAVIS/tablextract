import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { pdfTables, type PdfTable } from '../../src/pdf/index.ts'
import type { TableRecord } from '../../src/types.ts'

// Run the PDF port (src/pdf/) on one PDF file, in-process or in a child process with a timeout (pdf.js can hang or eat
// memory on hostile files, so batch jobs use the child).
//   import { parsePdfFile, runPortChild, toRecords } from './run-port.ts'
//   const tables = await parsePdfFile('data/pdf/files/x.pdf', { maxPages: 40 })
//   const { ok, tables, error, ms } = await runPortChild('data/pdf/files/x.pdf', { maxPages: 40, timeoutMs: 60_000 })
//   const records = toRecords({ file, url, domain, category }, tables) // TableRecords as in data/raw/pdf.jsonl (>= 2x2 only)
// CLI (prints one PdfTable JSON per line):
//   node pipeline/pdf/run-port.ts file.pdf [--max-pages 40]

export type PdfTableRecord = TableRecord & { pdf: { file: string; page: number; bbox: number[]; kind: PdfTable['kind']; turned: boolean } }
export type ChildResult = { ok: boolean; tables: PdfTable[]; error?: string; ms: number }

const SELF = fileURLToPath(import.meta.url)

export async function parsePdfFile(file: string, opts: { maxPages?: number; onError?: (e: unknown) => void } = {}): Promise<PdfTable[]> {
	return pdfTables(readFileSync(file), opts)
}

// Line-by-line JSONL reader for files past V8's 512 MB string limit (the full PDF export is ~700 MB).
export function eachJsonl<T = any>(path: string, fn: (row: T) => void) {
	if (!existsSync(path)) return
	const fd = openSync(path, 'r')
	const chunk = Buffer.alloc(1 << 24)
	let rest = Buffer.alloc(0)
	try {
		for (let n; (n = readSync(fd, chunk, 0, chunk.length, null)) > 0; ) {
			const buf = Buffer.concat([rest, chunk.subarray(0, n)])
			let start = 0
			for (let nl; (nl = buf.indexOf(10, start)) >= 0; start = nl + 1) if (nl > start) fn(JSON.parse(buf.toString('utf8', start, nl)))
			rest = Buffer.from(buf.subarray(start))
		}
		if (rest.length && rest.toString().trim()) fn(JSON.parse(rest.toString('utf8')))
	} finally {
		closeSync(fd)
	}
}

export function runPortChild(file: string, opts: { maxPages?: number; timeoutMs?: number; maxOldSpaceMb?: number } = {}): Promise<ChildResult> {
	const t0 = Date.now()
	return new Promise((done) => {
		const args = [SELF, file, ...(opts.maxPages === undefined ? [] : ['--max-pages', String(opts.maxPages)])]
		const child = spawn(process.execPath, [`--max-old-space-size=${opts.maxOldSpaceMb ?? 4096}`, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
		let stdout = ''
		let stderr = ''
		// Decode as one stream: a multi-byte character split across two chunks would otherwise turn into U+FFFD.
		child.stdout.setEncoding('utf8')
		child.stderr.setEncoding('utf8')
		child.stdout.on('data', (d) => (stdout += d))
		child.stderr.on('data', (d) => (stderr += d))
		const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs ?? 60_000)
		child.on('close', (code, signal) => {
			clearTimeout(timer)
			const tables: PdfTable[] = []
			for (const line of stdout.split('\n')) {
				if (!line.trim()) continue
				try { tables.push(JSON.parse(line)) } catch {}
			}
			const ms = Date.now() - t0
			if (signal) done({ ok: false, tables, ms, error: `killed (${signal}), timeout?` })
			else if (code !== 0) done({ ok: false, tables, ms, error: `exit ${code}: ${stderr.slice(-300)}` })
			else done({ ok: true, tables, ms, error: stderr ? stderr.slice(-300) : undefined })
		})
	})
}

// Night-1 id scheme: pdf-<file hash>-<page>-<k>, k counting every table on the page (small ones included); grids < 2x2 are dropped.
export function toRecords(m: { file: string; url?: string | null; domain?: string | null; category?: string | null }, tables: PdfTable[]): PdfTableRecord[] {
	const hashId = m.file.replace(/^.*\//, '').replace(/\.pdf$/, '')
	const records: PdfTableRecord[] = []
	const perPage = new Map<number, number>()
	for (const t of tables) {
		const k = perPage.get(t.page) ?? 0
		perPage.set(t.page, k + 1)
		if (t.grid.nRows < 2 || t.grid.nCols < 2) continue
		records.push({
			id: `pdf-${hashId}-${t.page}-${k}`,
			source: 'pdf',
			url: m.url ?? null,
			domain: m.domain ?? null,
			category: m.category ?? null,
			split: 'train',
			grid: t.grid,
			pdf: { file: m.file, page: t.page, bbox: t.bbox, kind: t.kind, turned: t.turned },
		})
	}
	return records
}

if (process.argv[1] === SELF) {
	const args = process.argv.slice(2)
	const at = args.indexOf('--max-pages')
	const maxPages = at >= 0 ? Number(args[at + 1]) : undefined
	const tables = await parsePdfFile(args[0], { maxPages, onError: (e) => process.stderr.write(`table failed: ${String(e).slice(0, 200)}\n`) }).catch((e) => {
		process.stderr.write(`cannot open: ${String(e).slice(0, 200)}\n`)
		return [] as PdfTable[]
	})
	// Exit only once stdout is flushed: pipe writes are asynchronous on macOS.
	process.stdout.write(tables.length ? tables.map((t) => JSON.stringify(t)).join('\n') + '\n' : '', () => process.exit(0))
}
