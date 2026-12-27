import { pdfTables } from './index.ts'
import type { PdfTablesOptions } from './index.ts'
import { extractTable, getModel } from '../index.ts'
import type { ExtractOptions, Table } from '../index.ts'

// PDF -> tables (every table the PDF parser finds, in page order) -> records, with the page and bounding box
// (PDF points, origin top-left) of each table.

export type PdfExtractOptions = ExtractOptions & PdfTablesOptions

export type PdfResult = Table & { page: number; bbox: [number, number, number, number] }

export async function extractPdf(data: Uint8Array | ArrayBuffer, opts: PdfExtractOptions = {}): Promise<PdfResult[]> {
	const model = getModel(opts)
	const tables = await pdfTables(data, opts)
	return tables.map((t) => ({ ...extractTable(t.grid, { ...opts, model }), page: t.page, bbox: t.bbox }))
}
