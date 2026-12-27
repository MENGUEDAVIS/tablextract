// Shared contract between the parsers (HTML, PDF), the data pipeline, training and the runtime.
// Every source is reduced to a Grid; the model only ever sees Grids.

export type Align = 'l' | 'c' | 'r'

export type CellStyle = {
	th: boolean // <th> in HTML; always false for PDF
	inThead: boolean
	inTfoot: boolean
	bold: boolean // all visible text is bold (<b>, <strong>, font-weight >= 600, or a bold PDF font)
	italic: boolean
	link: boolean
	shaded: boolean // background colour set on the cell or its row
	align: Align | null
	indent: number // left indent in ems (padding/margin/text-indent, leading nbsp; PDF: x offset from column start)
	fontScale: number // font size relative to the table median; 1 when unknown
	gapAbove: number // PDF: vertical gap above the row in line heights; 0 for HTML
}

export type Cell = {
	text: string
	row: number // top-left slot in the expanded grid
	col: number
	rowSpan: number
	colSpan: number
	refs: string[] // footnote markers pulled out of the text, e.g. ["1", "a", "†"]
	nested: boolean // cell contains another <table>
	style: CellStyle
}

export type Grid = {
	source: 'html' | 'pdf'
	nRows: number
	nCols: number
	cells: Cell[] // sorted by (row, col); covered slots are not repeated
	caption: string | null
	attrs: Record<string, string> // table-level attributes kept for layout detection: class, id, role, border, width, cellpadding, summary
	depth: number // 0 for a top-level table, 1 inside another table, ...
}

export type TableKind = 'data' | 'layout'
// columns: each row is a record (crosstabs and financial statements included); rows: key-value / transposed, each column is a record
export type Orientation = 'columns' | 'rows'
// continuation: a wrapped line of the row above (PDF line wraps); the assembler merges it into that row
export type RowRole = 'header' | 'data' | 'section' | 'total' | 'note' | 'spacer' | 'continuation'
export type ColRole = 'stub' | 'data' | 'spacer'

export type Labels = {
	kind: TableKind
	orientation: Orientation
	// role null = labellers disagreed or the row was not shown; excluded from training and scoring
	rows: { role: RowRole | null; level: number }[] // level: header rows = 0-based depth from the top; other rows = nesting depth under sections/parent rows (0 = top level)
	cols: { role: ColRole | null }[]
}

export type LabelSource = 'markup' | 'hitab' | 'llm-agree' | 'human' | 'synthetic' | 'rule'

export type TableRecord = {
	id: string
	source: 'wikipedia' | 'sec' | 'context' | 'hitab' | 'pubtabnet' | 'rescuer' | 'layout' | 'pdf'
	url: string | null
	domain: string | null
	category: string | null
	split: 'train' | 'val' | 'test'
	html?: string // single <table>...</table>; absent for PDF records
	grid?: Grid // present for PDF records; HTML records are re-parsed so the parser stays the single source of truth
	labels?: Labels
	labelSource?: LabelSource
}
