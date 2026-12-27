import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { appendJsonl, readJsonl, pool } from '../lib.ts'
import type { Grid } from '../../src/types.ts'
import type { PdfTable } from '../../src/pdf/index.ts'
import { ensurePatchedPdfjs } from './patch-pdfjs.ts'
import { eachJsonl, runPortChild, toRecords, type PdfTableRecord } from './run-port.ts'

// P1 acceptance: run every PDF of data/pdf/manifest.jsonl through the port (src/pdf/) as night 1 ran the brand-dev-server
// exporter (child process per PDF, 60 s timeout, first 40 pages, max 8 at a time) and compare table by table (count, page,
// kind, turned, bbox, nRows/nCols, cell texts, spans, styles) with
//   (a) data/raw/pdf.jsonl, the night-1 export, and
//   (b) a fresh reference run of the brand-dev-server exporter with its stdout going to a file. Night 1 piped that stdout and
//       the exporter exits right after writing, so on macOS everything past the first ~64-80 KB per PDF was lost; (b) has it all.
//   node pipeline/pdf/parity.ts [--concurrency 8] [--limit N] [--skip-reference] [--compare-only]
// Writes data/pdf/port-export.jsonl (TableRecords, same format as data/raw/pdf.jsonl), data/pdf/port-runs.jsonl (one line
// per PDF, resumable), data/pdf/bds-ref/<hash>.jsonl + data/pdf/bds-ref-runs.jsonl, data/pdf/parity-diffs.jsonl, and
// prints the summary as JSON. The reference run needs the read-only worktree (pipeline/pdf/bds/README.md, BDS_EXPORT_DIR).

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1] === undefined || xs[i + 1].startsWith('--') ? 'true' : xs[i + 1]]] : acc), []))
const CONCURRENCY = Number(args.concurrency ?? 8)
const LIMIT = Number(args.limit ?? Infinity)
const MAX_PAGES = 40
const TIMEOUT_MS = 60_000
const MANIFEST = args.manifest ?? 'data/pdf/manifest.jsonl'
const NIGHT1 = args.night1 ?? 'data/raw/pdf.jsonl'
const OUT = args.out ?? 'data/pdf/port-export.jsonl'
const RUNS = args.runs ?? 'data/pdf/port-runs.jsonl'
const REF_DIR = args['ref-dir'] ?? 'data/pdf/bds-ref'
const REF_RUNS = args['ref-runs'] ?? 'data/pdf/bds-ref-runs.jsonl'
const DIFFS = args.diffs ?? 'data/pdf/parity-diffs.jsonl'
const BDS = process.env.BDS_EXPORT_DIR ?? '/private/var/folders/qc/wbktfnrj4qv4y5fw_5d75qbm0000gn/T/opencode/bds-export/gcp/functions'

type Manifest = { file: string; url: string; domain: string; category: string }
type Run = { file: string; ok: boolean; ms: number; tables: number; records?: number; error?: string; diffs?: string[] }
type RefTable = { page: number; kind: 'text' | 'drawn'; turned: boolean; bbox: number[]; grid: Grid }

const hashOf = (file: string) => file.replace(/^.*\//, '').replace(/\.pdf$/, '')
const refPath = (file: string) => `${REF_DIR}/${hashOf(file)}.jsonl`
const readLines = <T>(path: string): T[] => (existsSync(path) ? readJsonl<T>(path) : [])

function runReference(file: string): Promise<{ ok: boolean; ms: number; error?: string }> {
	const t0 = Date.now()
	const tmp = `${refPath(file)}.tmp`
	const fd = openSync(tmp, 'w')
	return new Promise((done) => {
		const child = spawn(`${BDS}/node_modules/.bin/tsx`, ['scripts/export-grids.ts', resolve(file), '--max-pages', String(MAX_PAGES)], {
			cwd: BDS,
			env: { PATH: process.env.PATH, HOME: process.env.HOME, FB_PROJECT_ID: 'context-dev-development', NODE_OPTIONS: '--max-old-space-size=4096' },
			stdio: ['ignore', fd, 'pipe'],
		})
		let stderr = ''
		child.stderr!.on('data', (d) => (stderr += d))
		const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS)
		child.on('close', (code, signal) => {
			clearTimeout(timer)
			closeSync(fd)
			renameSync(tmp, refPath(file))
			const ms = Date.now() - t0
			if (signal) done({ ok: false, ms, error: `killed (${signal}), timeout?` })
			else if (code !== 0) done({ ok: false, ms, error: `exit ${code}: ${stderr.slice(-300)}` })
			else done({ ok: true, ms, ...(stderr ? { error: stderr.slice(-300) } : {}) })
		})
	})
}

const STYLE_KEYS = ['th', 'inThead', 'inTfoot', 'bold', 'italic', 'link', 'shaded', 'align', 'indent', 'fontScale', 'gapAbove'] as const

function diffGrid(ga: Grid, gb: Grid): string[] {
	if (ga.nRows !== gb.nRows || ga.nCols !== gb.nCols) return ['shape']
	if (ga.cells.length !== gb.cells.length) return ['cells']
	const kinds = new Set<string>()
	ga.cells.forEach((ca, i) => {
		const cb = gb.cells[i]
		if (ca.row !== cb.row || ca.col !== cb.col || ca.rowSpan !== cb.rowSpan || ca.colSpan !== cb.colSpan) kinds.add('spans')
		else if (ca.text !== cb.text) kinds.add('text')
		for (const k of STYLE_KEYS) if (ca.style[k] !== cb.style[k]) kinds.add(`style.${k}`)
		if (JSON.stringify(ca.refs) !== JSON.stringify(cb.refs) || ca.nested !== cb.nested) kinds.add('refs')
	})
	for (const k of ['caption', 'depth', 'source'] as const) if (ga[k] !== gb[k]) kinds.add(`grid.${k}`)
	if (JSON.stringify(ga.attrs) !== JSON.stringify(gb.attrs)) kinds.add('grid.attrs')
	return [...kinds]
}

function diffTable(a: { page: number; kind: string; turned: boolean; bbox: number[]; grid: Grid }, b: PdfTable): string[] {
	const out = diffGrid(a.grid, b.grid)
	if (a.page !== b.page) out.push('page')
	if ((a.kind === 'text' ? 'text-gap' : a.kind) !== b.kind) out.push('kind')
	if (a.turned !== b.turned) out.push('turned')
	if (JSON.stringify(a.bbox) !== JSON.stringify(b.bbox)) out.push('bbox')
	return out
}

// Port tables vs the reference run of one PDF, table by table in emission order.
function compareWithReference(file: string, tables: PdfTable[]): string[] {
	if (!existsSync(refPath(file))) return ['no-reference']
	const ref = readFileSync(refPath(file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RefTable)
	const out = new Set<string>()
	if (ref.length !== tables.length) out.add(`count ${ref.length} -> ${tables.length}`)
	for (let i = 0; i < Math.min(ref.length, tables.length); i++) for (const k of diffTable(ref[i], tables[i])) out.add(k)
	return [...out]
}

async function reference(manifest: Manifest[]) {
	mkdirSync(REF_DIR, { recursive: true })
	const done = new Set(readLines<Run>(REF_RUNS).map((r) => r.file))
	const todo = manifest.filter((m) => !done.has(m.file))
	console.error(`reference: ${todo.length} to do`)
	let finished = 0
	await pool(todo, CONCURRENCY, async (m) => {
		const res = await runReference(m.file)
		const tables = readFileSync(refPath(m.file), 'utf8').split('\n').filter(Boolean).length
		appendJsonl(REF_RUNS, [{ file: m.file, ok: res.ok, ms: res.ms, tables, ...(res.error ? { error: res.error } : {}) }])
		if (++finished % 100 === 0) console.error(`reference ${finished}/${todo.length}`)
	})
}

async function port(manifest: Manifest[]) {
	console.error(`pdfjs-dist: ${ensurePatchedPdfjs()}`)
	const done = new Set(readLines<Run>(RUNS).map((r) => r.file))
	const todo = manifest.filter((m) => !done.has(m.file))
	console.error(`port: ${todo.length} to do`)
	let finished = 0
	await pool(todo, CONCURRENCY, async (m) => {
		const res = await runPortChild(m.file, { maxPages: MAX_PAGES, timeoutMs: TIMEOUT_MS })
		const records = toRecords(m, res.tables)
		// As night 1: only complete runs contribute tables.
		if (res.ok) appendJsonl(OUT, records)
		const diffs = compareWithReference(m.file, res.tables)
		appendJsonl(RUNS, [{ file: m.file, ok: res.ok, ms: res.ms, tables: res.tables.length, records: records.length, ...(res.error ? { error: res.error } : {}), ...(diffs.length ? { diffs } : {}) }])
		if (++finished % 100 === 0) console.error(`port ${finished}/${todo.length}`)
	})
}

// Night-1 bytes on stdout up to and including each table, in the exporter's line format.
const night1Offsets = (tables: PdfTable[]) => {
	let cum = 0
	return tables.map((t) => (cum += Buffer.byteLength(JSON.stringify({ page: t.page, kind: t.kind === 'drawn' ? 'drawn' : 'text', turned: t.turned, bbox: t.bbox, grid: t.grid }) + '\n')))
}

function compare(manifest: Manifest[]) {
	const files = new Set(manifest.map((m) => m.file))
	const night1 = readJsonl<PdfTableRecord>(NIGHT1).filter((r) => files.has(r.pdf.file))
	const runs = readLines<Run>(RUNS).filter((r) => files.has(r.file))
	const refRuns = readLines<Run>(REF_RUNS).filter((r) => files.has(r.file))
	const night1ById = new Map(night1.map((r) => [r.id, r]))
	const classes = new Map<string, number>()
	const add = (k: string, n = 1) => classes.set(k, (classes.get(k) ?? 0) + n)
	const diffs: unknown[] = []

	// (a) night 1: every night-1 table must be in the port, identical; port tables night 1 lacks must sit past its stdout cut.
	let identical = 0
	let portCount = 0
	const portFiles = new Set<string>()
	const seen = new Set<string>()
	const byFile = new Map<string, string[]>() // port record ids night 1 lacks
	eachJsonl<PdfTableRecord>(OUT, (b) => {
		if (!files.has(b.pdf.file)) return
		portCount++
		portFiles.add(b.pdf.file)
		const a = night1ById.get(b.id)
		if (!a) {
			byFile.set(b.pdf.file, [...(byFile.get(b.pdf.file) ?? []), b.id])
			return
		}
		seen.add(b.id)
		const kinds = diffTable({ ...a.pdf, grid: a.grid! }, { ...b.pdf, grid: b.grid! } as PdfTable)
		if ((['url', 'domain', 'category', 'source', 'split'] as const).some((k) => a[k] !== b[k])) kinds.push('record')
		if (kinds.length) {
			diffs.push({ vs: 'night1', id: a.id, kinds })
			for (const k of new Set(kinds)) add(`night1:${k}`)
		} else identical++
	})
	for (const a of night1)
		if (!seen.has(a.id)) {
			diffs.push({ vs: 'night1', id: a.id, kinds: ['missing-in-port'] })
			add('night1:missing-in-port')
		}
	let truncatedPdfs = 0
	let truncatedTables = 0
	let unexplainedExtra = 0
	let truncatedNoTablePdfs = 0
	const night1Files = new Set(night1.map((r) => r.pdf.file))
	for (const [file, extra] of byFile) {
		// Night 1 is a prefix of the port's output, cut where its stdout stopped (> 64 KB in).
		const ref = existsSync(refPath(file)) ? readFileSync(refPath(file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as RefTable) : null
		const allTables: PdfTable[] = (ref ?? []).map((t) => ({ ...t, kind: t.kind === 'text' ? 'text-gap' : 'drawn', bbox: t.bbox as PdfTable['bbox'] }))
		const ids = toRecords({ file }, allTables).map((r) => r.id)
		const offsets = night1Offsets(allTables)
		const recordIndex = (() => {
			const perPage = new Map<number, number>()
			return allTables.map((t) => {
				const k = perPage.get(t.page) ?? 0
				perPage.set(t.page, k + 1)
				return `pdf-${hashOf(file)}-${t.page}-${k}`
			})
		})()
		const firstMissing = recordIndex.findIndex((id) => ids.includes(id) && !night1ById.has(id))
		const prefixOk = firstMissing >= 0 && recordIndex.slice(firstMissing).every((id) => !night1ById.has(id))
		const cutBytes = firstMissing >= 0 ? offsets[firstMissing] : 0
		if (ref && prefixOk && cutBytes > 65536) {
			truncatedPdfs++
			truncatedTables += extra.length
			if (!night1Files.has(file)) truncatedNoTablePdfs++
		} else {
			unexplainedExtra += extra.length
			diffs.push({ vs: 'night1', file, kinds: ['extra-in-port'], extra, cutBytes, prefixOk })
		}
	}
	if (truncatedTables) add('night1:extra-in-port (night-1 stdout cut > 64 KB)', truncatedTables)
	if (unexplainedExtra) add('night1:extra-in-port (unexplained)', unexplainedExtra)

	// (b) reference run: table by table, all tables (small ones included).
	const refByFile = new Map(refRuns.map((r) => [r.file, r]))
	let refIdenticalPdfs = 0
	let refTables = 0
	let refIdenticalTables = 0
	for (const r of runs) {
		const refRun = refByFile.get(r.file)
		if (!refRun) continue
		refTables += refRun.tables
		if (!r.diffs?.length) {
			refIdenticalPdfs++
			refIdenticalTables += r.tables
		} else {
			diffs.push({ vs: 'reference', file: r.file, kinds: r.diffs, portOk: r.ok, refOk: refRun.ok, portMs: r.ms, refMs: refRun.ms })
			for (const k of r.diffs) add(`reference:${k.startsWith('count') ? 'count' : k}`)
		}
	}
	writeFileSync(DIFFS, diffs.map((d) => JSON.stringify(d)).join('\n') + (diffs.length ? '\n' : ''))

	const emptyNight1 = manifest.filter((m) => !night1Files.has(m.file))
	const pct = (a: number, b: number) => Math.round((10000 * a) / Math.max(1, b)) / 100
	const q = (values: number[], p: number) => {
		const s = values.toSorted((x, y) => x - y)
		return s[Math.min(s.length - 1, Math.floor(p * s.length))]
	}
	const summary = {
		pdfs: manifest.length,
		portRuns: runs.length,
		portFailed: runs.filter((r) => !r.ok).length,
		referenceRuns: refRuns.length,
		referenceFailed: refRuns.filter((r) => !r.ok).length,
		vsReference: { pdfs: runs.filter((r) => refByFile.has(r.file)).length, identicalPdfs: refIdenticalPdfs, tables: refTables, identicalTables: refIdenticalTables, identicalPdfPct: pct(refIdenticalPdfs, runs.filter((r) => refByFile.has(r.file)).length) },
		vsNight1: { night1Tables: night1.length, portRecords: portCount, night1Identical: identical, identicalPct: pct(identical, night1.length), truncatedPdfs, truncatedExtraTables: truncatedTables, unexplainedExtra },
		noTableNight1: emptyNight1.length,
		noTableNight1WithPortTables: emptyNight1.filter((m) => portFiles.has(m.file)).length,
		noTableNight1ExplainedByTruncation: truncatedNoTablePdfs,
		classes: Object.fromEntries([...classes].toSorted((x, y) => y[1] - x[1])),
		portMs: { p50: q(runs.map((r) => r.ms), 0.5), p95: q(runs.map((r) => r.ms), 0.95), max: q(runs.map((r) => r.ms), 1) },
		referenceMs: { p50: q(refRuns.map((r) => r.ms), 0.5), p95: q(refRuns.map((r) => r.ms), 0.95), max: q(refRuns.map((r) => r.ms), 1) },
	}
	console.log(JSON.stringify(summary, null, 1))
}

const manifest = readJsonl<Manifest>(MANIFEST).slice(0, LIMIT)
if (!('compare-only' in args)) {
	if (!('skip-reference' in args)) await reference(manifest)
	await port(manifest)
}
compare(manifest)
