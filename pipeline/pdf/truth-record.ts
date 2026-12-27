import type { PdfTable } from '../../src/pdf/index.ts'
import type { TableRecord } from '../../src/types.ts'
import { structureScore, adjacencyRelations, type TruthCell } from './structure-score.ts'
import { alignTruth, type AlignStats } from './align-truth.ts'

// Shared by the annotated-PDF collectors (collect-fintabnet.ts, collect-icdar2013.ts, ...): match the port's tables to
// the truth tables of a page by box overlap, then build the TableRecord with structure score and labels from the truth.
//   const match = matchTables(portTables, truthTables) // truth index -> port index or -1 (one-to-one)
//   const rec = truthRecord({ id, url, domain, category, split }, portTables[match[i]], truthCells, { file, truthBbox })

export type Box = [number, number, number, number] // x0, y0, x1, y1; same origin on both sides (port: top-left, PDF points)
export type TruthRecord = TableRecord & {
	truth: { cells: TruthCell[] }
	pdf: { file: string; page: number; bbox: number[]; truthBbox: number[]; kind: PdfTable['kind']; turned: boolean }
	structureF1: number
	structureExact: boolean
	align: Pick<AlignStats, 'gridCoverage' | 'truthCoverage' | 'ok' | 'strict'> & { nullReasons?: AlignStats['nullReasons'] }
}
export type MissRecord = { id: string; url: string | null; domain: string | null; category: string; split: TableRecord['split']; truth: { cells: TruthCell[] }; truthRelations: number; pdf: { file: string; page: number; truthBbox: number[] }; reason: string }

const area = (b: Box) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1])
export const interArea = (a: Box, b: Box) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]))
export const iou = (a: Box, b: Box) => { const i = interArea(a, b); return i ? i / (area(a) + area(b) - i) : 0 }

// Greedy one-to-one by IoU; a pair needs the overlap to cover >= 30% of the truth box or of the port box.
export function matchTables(port: { page: number; bbox: Box }[], truth: { page: number; bbox: Box }[]): number[] {
	const pairs: [number, number, number][] = []
	truth.forEach((t, i) => port.forEach((p, j) => {
		if (p.page !== t.page) return
		const inter = interArea(p.bbox, t.bbox)
		if (inter >= 0.3 * area(t.bbox) || inter >= 0.3 * area(p.bbox)) pairs.push([iou(p.bbox, t.bbox), i, j])
	}))
	pairs.sort((a, b) => b[0] - a[0])
	const out = new Array<number>(truth.length).fill(-1)
	const used = new Set<number>()
	for (const [, i, j] of pairs) if (out[i] < 0 && !used.has(j)) { out[i] = j; used.add(j) }
	return out
}

export function truthRecord(base: { id: string; url: string | null; domain: string | null; category: string; split: TableRecord['split'] }, table: PdfTable, cells: TruthCell[], pdf: { file: string; truthBbox: number[] }): TruthRecord {
	return relabel({
		...base,
		source: 'pdf',
		grid: table.grid,
		truth: { cells },
		pdf: { file: pdf.file, page: table.page, bbox: table.bbox.map((x) => Math.round(x * 100) / 100), truthBbox: pdf.truthBbox.map((x) => Math.round(x * 100) / 100), kind: table.kind, turned: table.turned },
		structureF1: 0,
		structureExact: false,
		align: { gridCoverage: 0, truthCoverage: 0, ok: false, strict: false },
	})
}

// (Re)computes structureF1, structureExact, align and labels from the record's grid and truth cells.
export function relabel(rec: TruthRecord): TruthRecord {
	const cells = rec.truth.cells
	const s = structureScore(rec.grid!, cells)
	const { labels, stats } = alignTruth(rec.grid!, cells, { f1: s.f1 })
	const { labels: _l, labelSource: _s, ...rest } = rec
	const out: TruthRecord = {
		...rest,
		structureF1: Math.round(s.f1 * 10000) / 10000,
		structureExact: s.exact,
		align: { gridCoverage: Math.round(stats.gridCoverage * 1000) / 1000, truthCoverage: Math.round(stats.truthCoverage * 1000) / 1000, ok: stats.ok, strict: stats.strict, nullReasons: stats.nullReasons },
	}
	// a port table that shares little text with the truth is a wrong match: keep it for the structure metric only
	if (stats.matched > 0 && stats.gridCoverage >= 0.5 && labels.rows.some((r) => r.role !== null)) {
		out.labels = labels
		out.labelSource = 'markup'
	}
	return out
}

export function missRecord(base: { id: string; url: string | null; domain: string | null; category: string; split: TableRecord['split'] }, cells: TruthCell[], pdf: { file: string; page: number; truthBbox: number[] }, reason: string): MissRecord {
	return { ...base, truth: { cells }, truthRelations: adjacencyRelations(cells).length, pdf: { ...pdf, truthBbox: pdf.truthBbox.map((x) => Math.round(x * 100) / 100) }, reason }
}
