import { loadPdfLayout, type LoadedPdfLayout, type PdfFontInfo, type PdfJsOptions, type PdfLayoutPage } from './pdfLayout.ts'
import { collectLayoutTables, collectPdfTables, type PdfPageTurn, type PdfTableSegment } from './pdfPositionalMarkdown.ts'
import { segmentToTable, type PdfTable } from './grid.ts'
import { joinSideBySideTables, splitSideBySideTables } from './join.ts'

// PDF entry point, separate from the HTML path so HTML users never load PDF code. pdfjs-dist (5.4.296) is an optional
// peer dependency, imported only when pdfTables runs.

export type { PdfTable, PdfTableKind } from './grid.ts'
export type { LoadedPdfLayout, PdfFontInfo, PdfJsOptions, PdfLayoutItem, PdfLayoutPage, PdfLayoutRule, PdfLayoutVerticalRule } from './pdfLayout.ts'
export { extractPdf, type PdfExtractOptions, type PdfResult } from './extract.ts'

export type PdfTablesOptions = PdfJsOptions & {
	maxPages?: number // read pages 1..maxPages (default: all)
	onError?: (error: unknown) => void // a page or table that failed; tables found before it are still returned
}

const toTables = (segments: PdfTableSegment[], fonts: Map<string, PdfFontInfo>, turns: Map<number, PdfPageTurn>, pageHeight: (page: number) => number, onError?: (error: unknown) => void) => {
	const tables: PdfTable[] = []
	for (const segment of joinSideBySideTables(splitSideBySideTables(segments.filter((s) => s.meta)))) {
		try {
			const table = segmentToTable(segment, { fonts, turns, pageHeight })
			if (table) tables.push(table)
		} catch (error) {
			onError?.(error)
		}
	}
	return tables
}

// Every table the parser finds in a PDF, in page order. Rejects only when the document cannot be opened.
export async function pdfTables(data: Uint8Array | ArrayBuffer, opts: PdfTablesOptions = {}): Promise<PdfTable[]> {
	const doc = await loadPdfLayout(data, opts)
	try {
		return await tablesFromLayoutDoc(doc, opts)
	} finally {
		await doc.destroy().catch(() => undefined)
	}
}

// pdfTables on an already loaded document (callers that replay cached pdf.js reads).
export async function tablesFromLayoutDoc(doc: LoadedPdfLayout, opts: PdfTablesOptions = {}): Promise<PdfTable[]> {
	const segments: PdfTableSegment[] = []
	const turns = new Map<number, PdfPageTurn>()
	const end = opts.maxPages === undefined ? undefined : Math.max(0, Math.floor(opts.maxPages))
	const result = await collectPdfTables(doc, (segment) => segments.push(segment), { start: 1, end }, turns)
	if (!result.ok) opts.onError?.(result.error)
	return toTables(segments, doc.fonts, turns, (page) => doc.pageSizes.get(page)?.height ?? 0, opts.onError)
}

// The same tables for pages that already carry positioned items (PDF coordinates: origin bottom-left, y up, baseline at y,
// height = font size), e.g. from another PDF reader. Rules (`horizontalRules`, `verticalRules`) enable drawn grids;
// `fonts` (by item fontName) enables bold / italic.
export function layoutTables(pages: PdfLayoutPage[], opts: { fonts?: Map<string, PdfFontInfo>; onError?: (error: unknown) => void } = {}): PdfTable[] {
	const segments: PdfTableSegment[] = []
	const turns = new Map<number, PdfPageTurn>()
	collectLayoutTables(pages, (segment) => segments.push(segment), turns)
	const heights = new Map(pages.map((p) => [p.pageNumber, p.height]))
	return toTables(segments, opts.fonts ?? new Map(), turns, (page) => heights.get(page) ?? 0, opts.onError)
}
