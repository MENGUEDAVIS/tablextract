import { parseTables } from './html.ts'
import { loadModel, predict } from './runtime/index.ts'
import type { Model, Prediction, PredictOptions } from './runtime/index.ts'
import { assemble, mirrorGrid } from './assemble.ts'
import type { Table } from './assemble.ts'
import type { Grid } from './types.ts'

// Public API (HTML). PDF lives in the separate entry point `@context-dot-dev/tablextract/pdf` (src/pdf/index.ts).
//
//   import { extract } from '@context-dot-dev/tablextract'
//   const tables = extract(html)                      // every <table> on the page, nested ones included, in source order
//
// Model: pass the bytes of cursed.bin as `opts.model`, or call setModel(bytes) once. Without either, Node reads
// models/cursed.bin next to the package (via process.getBuiltinModule, so browser and Worker bundles never pull in
// node:fs); browsers and Workers must call setModel(await (await fetch(url)).arrayBuffer()) first.

export type { Table, DataTable, DataRecord } from './assemble.ts'
export type { Grid, Cell, Labels } from './types.ts'
export type { Model, Prediction } from './runtime/index.ts'
export { parseTables } from './html.ts'
export { assemble, toCanonical } from './assemble.ts'
export { loadModel, predict } from './runtime/index.ts'

export type ExtractOptions = {
	model?: Uint8Array | ArrayBuffer | Model // cursed.bin bytes (or an already loaded model)
	predict?: PredictOptions // runtime switches (rules / smoothing), mainly for evaluation
}

let defaultModel: Model | null = null
const loaded = new WeakMap<object, Model>()

export function setModel(bin: Uint8Array | ArrayBuffer | Model): void {
	defaultModel = isModel(bin) ? bin : loadModel(bin)
}

const isModel = (x: unknown): x is Model => !!x && typeof x === 'object' && 'trees' in x && 'rowClasses' in x

export function getModel(opts: ExtractOptions = {}): Model {
	const m = opts.model
	if (m) {
		if (isModel(m)) return m
		let model = loaded.get(m)
		if (!model) loaded.set(m, (model = loadModel(m)))
		return model
	}
	if (defaultModel) return defaultModel
	const fs = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process?.getBuiltinModule?.('node:fs') as typeof import('node:fs') | undefined
	if (!fs) throw new Error('tablextract: no model loaded. Call setModel(bytes of cursed.bin) or pass { model } (browsers and Workers cannot read models/cursed.bin).')
	// models/cursed.bin at the package root: one level up from src/ and dist/, two from a dist/ chunk directory.
	// Built at run time, not a string literal, so bundlers do not try to inline the file as an asset.
	const candidates = ['..', '../..'].map((up) => new URL([up, 'models', 'cursed.bin'].join('/'), import.meta.url))
	const file = candidates.find((u) => fs.existsSync(u))
	if (!file) throw new Error(`tablextract: models/cursed.bin not found next to the package (looked at ${candidates.map((u) => u.pathname).join(', ')}); call setModel(bytes) or pass { model }.`)
	defaultModel = loadModel(fs.readFileSync(file))
	return defaultModel
}

// Grid -> model prediction -> records. Nesting levels are inferred from sections, indentation and styling.
export function extractTable(grid: Grid, opts: ExtractOptions = {}): Table {
	return analyze(grid, opts).table
}

// The same, also returning the model's prediction (row/column roles with probabilities).
export function analyze(grid: Grid, opts: ExtractOptions = {}): { table: Table; prediction: Prediction } {
	// right-to-left grids come in visual column order; the model reads them in logical (reading) order, like the
	// training tables. The returned prediction is mapped back to the input grid's columns.
	if (grid.attrs?.dir === 'rtl') {
		const { dir: _, ...attrs } = grid.attrs
		const { table, prediction } = analyze({ ...mirrorGrid(grid), attrs }, opts)
		return { table, prediction: { ...prediction, cols: prediction.cols.toReversed() } }
	}
	const prediction = predict(getModel(opts), grid, opts.predict)
	if (!grid.nRows || !grid.nCols) return { table: { kind: 'layout' }, prediction }
	return { table: assemble(grid, prediction, { inferLevels: true, repairSpacers: true }), prediction }
}

export function extract(html: string, opts: ExtractOptions = {}): Table[] {
	const model = getModel(opts)
	return parseTables(html).map((g) => extractTable(g, { ...opts, model }))
}
