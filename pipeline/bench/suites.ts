import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import type { Grid, Labels } from '../../src/types.ts'
import { readJsonl, SEED, seededSubset, sha } from './common.ts'

// Part B suites. Each suite is scored and reported on its own; they are never merged into one number.
//   1 html        data/test/candidates.jsonl (200), gold: data/test/jury.jsonl (E1 jury, llm-agree)
//   2 hitab       data/raw/hitab.jsonl split=test (538 tables x {marked, plain} = 1,076 records, as night 1), gold: HiTab labels
//   3 rescuer     data/bench/rescuer.jsonl (30), gold: data/bench/rescuer-jury.jsonl when it exists (the corpus has no expected output)
//   4 pdf         data/test/pdf-candidates.jsonl (100) + data/test/pdf-heldout.jsonl, gold: data/test/pdf-jury.jsonl
//   5 icdar2013 / fintabnet / pubtables / scitsr   data/bench/inputs/<name>.jsonl: the seeded test sample (data/bench/samples/<name>.txt)
//                frozen from data/raw/<name>.jsonl before the final parser re-collection (id, pdf {file, page, bbox, truthBbox}, truth)
//   6 sec-xbrl    tables with XBRL facts (only if they exist)
//   7 slices      robustness slices of 1 (and 4), built by slices.ts

export type PdfRef = { file: string; page: number; bbox: number[] | null; kind?: string; turned?: boolean; region?: 'truth' | 'parser' }

export type Item = {
	suite: string
	id: string
	format: 'html' | 'pdf'
	category: string
	source: string
	html?: string
	grid?: Grid // PDF: the grid the gold labels index into
	pdf?: PdfRef
	labels?: Labels // gold labels when the input file carries them (HiTab, jury files)
	truth?: { cells: { text: string; row: number; col: number; rowSpan: number; colSpan: number; header?: boolean; projectedRowHeader?: boolean }[] }
	base?: string // slices: id of the suite-1/4 table this variant was made from
}

export const STRUCTURE_SUITES = ['icdar2013', 'fintabnet', 'pubtables', 'scitsr']
export const INPUTS_DIR = 'data/bench/inputs'
export const CORE_SUITES = ['html', 'hitab', 'rescuer', 'pdf']

export const FILES = {
	htmlCandidates: 'data/test/candidates.jsonl',
	htmlJury: process.env.BENCH_HTML_JURY ?? 'data/test/jury.jsonl',
	hitab: 'data/raw/hitab.jsonl',
	hitabGold: 'data/labelled.jsonl',
	rescuer: 'data/bench/rescuer.jsonl',
	rescuerJury: 'data/bench/rescuer-jury.jsonl',
	pdfCandidates: 'data/test/pdf-candidates.jsonl',
	pdfHeldout: 'data/test/pdf-heldout.jsonl',
	pdfJury: process.env.BENCH_PDF_JURY ?? 'data/test/pdf-jury.jsonl',
	pdfJuryNight1: 'data/test/pdf-jury-night1.jsonl', // the 100 night-1 candidates; pdf-jury.jsonl (final) supersedes it per id
	secXbrl: 'data/raw/sec-xbrl.jsonl',
}


// Night-1 stored some records with stringified fields in a few files; accept both.
const obj = <T>(x: unknown): T | undefined => (x == null ? undefined : typeof x === 'string' ? (JSON.parse(x) as T) : (x as T))

// truth = true: the dataset's annotated table box (suite 5) when it has one; SciTSR has none, so there (as in the pdf-tools
// runner) the frozen pre-P6 parser box stays the region
function pdfRef(r: any, truth = false): PdfRef | undefined {
	const p = obj<any>(r.pdf)
	if (!p) return undefined
	const useTruth = truth && Array.isArray(p.truthBbox) && p.truthBbox.length === 4
	return { file: p.path ?? p.file, page: Number(p.page), bbox: (useTruth ? p.truthBbox : p.bbox) ?? null, kind: p.kind, turned: p.turned, region: useTruth ? 'truth' : 'parser' }
}

async function* lines(path: string) {
	for await (const l of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) if (l) yield l
}

export async function loadSuite(suite: string): Promise<Item[]> {
	if (suite === 'html')
		return readJsonl(FILES.htmlCandidates).map((r) => ({ suite, id: r.id, format: 'html' as const, category: r.category ?? 'other', source: r.source, html: r.html }))
	if (suite === 'hitab') {
		const out: Item[] = []
		for await (const l of lines(FILES.hitab)) {
			const r = JSON.parse(l)
			if (r.split !== 'test' || !r.html) continue
			out.push({ suite, id: r.id, format: 'html', category: r.category ?? 'hitab', source: 'hitab', html: r.html })
		}
		return out
	}
	if (suite === 'rescuer') return readJsonl(FILES.rescuer).map((r) => ({ suite, id: r.id, format: 'html' as const, category: 'rescuer', source: 'rescuer', html: r.html }))
	if (suite === 'pdf') {
		const seen = new Set<string>()
		const out: Item[] = []
		for (const f of [FILES.pdfJury, FILES.pdfJuryNight1, FILES.pdfCandidates, FILES.pdfHeldout])
			for (const r of readJsonl(f)) {
				if (seen.has(r.id)) continue
				seen.add(r.id)
				out.push({ suite, id: r.id, format: 'pdf', category: r.category ?? 'other', source: r.source ?? 'pdf', grid: obj<Grid>(r.grid), pdf: pdfRef(r) })
			}
		return out
	}
	if (STRUCTURE_SUITES.includes(suite)) {
		// frozen inputs (data/bench/inputs/<suite>.jsonl: the seeded test sample, copied from the pre-P6 collection), so every
		// tool sees the same page + region even after data/raw is re-collected; region = the annotated table box (truthBbox)
		const path = `${INPUTS_DIR}/${suite}.jsonl`
		return readJsonl(path).map((r) => ({ suite, id: r.id, format: 'pdf' as const, category: r.category ?? suite, source: r.source ?? 'pdf', pdf: pdfRef(r, true), truth: obj(r.truth) }))
	}
	if (suite.includes('~'))
		return readJsonl(`data/bench/slices/${suite}.jsonl`).map((r) => ({ suite, id: r.id, format: 'html' as const, category: r.category ?? 'other', source: r.source, html: r.html, base: r.base }))
	if (suite === 'sec-xbrl') return readJsonl(FILES.secXbrl).filter((r) => r.split === 'test' && r.xbrl).map((r) => ({ suite, id: r.id, format: 'html' as const, category: r.category ?? 'sec', source: 'sec', html: r.html }))
	throw new Error(`unknown suite ${suite}`)
}

// LLM subsets: small models run on the full suite, flagship models on a fixed seeded 100-table subset.
// HiTab: LLMs see only the plain variant (as night 1); the subset is drawn from those.
export function llmIds(suite: string, items: Item[], n: number | 'all'): string[] {
	let ids = items.map((x) => x.id)
	if (suite === 'hitab') ids = ids.filter((id) => id.endsWith('-plain'))
	if (n === 'all') return ids
	// suite 4 grows during the night (night-1 100 now, ~100 held-out tables later): membership by hash threshold, so the
	// tables already run stay in the subset and new tables join at the same rate (n of an expected 200)
	if (suite === 'pdf') return ids.filter((id) => parseInt(sha(`${SEED}llm:pdf${id}`, 8), 16) / 0x100000000 < n / 200)
	if (ids.length <= n) return ids
	return seededSubset(ids, n, `llm:${suite}`)
}
