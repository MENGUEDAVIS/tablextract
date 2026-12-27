// Zero-dependency runtime: cursed.bin (pipeline/pack.py) + Grid -> table kind, orientation, row and column roles.
// Works in Node, Workers and browsers (Uint8Array in, no fs/Buffer).
import { rowFeatures, colFeatures, tableFeatures, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } from '../features.ts'
import { expand } from '../html.ts'
import { fixRows, fixCols } from '../rules.ts'
import { decode, fnv, probs, argmax, usesTable, type Trees, type Header } from './model.ts'
import type { Grid, TableKind, Orientation, RowRole, ColRole, Labels } from '../types.ts'

// Inference-time rules and smoothing, chosen on val and stored in the bin header (pipeline/ship.sh).
export type Settings = {
	// fixRows reasons applied to the predicted rows ('rule-blank': no own text or rule characters -> spacer, ...)
	rows?: string[]
	// columns: 'model' | 'spacer' (rule spacers over the model) | 'model+rule' (spacers + stubColumns() on the
	// predicted data rows) | 'rule' (rule only, model ignored)
	cols?: 'model' | 'spacer' | 'model+rule' | 'rule'
	// Viterbi over row-role probabilities: score = log p(role | row) + weight * log P(role | previous role)
	smooth?: { weight: number; start: number[]; trans: number[][] }
}

export type Model = {
	run: string
	rowClasses: RowRole[]
	colClasses: ColRole[]
	kindClasses: TableKind[]
	orientationClasses: Orientation[]
	settings: Settings
	trees: Record<string, Trees>
	header: Header
}

export type Prediction = {
	kind: TableKind
	kindProb: number // P(kind)
	orientation: Orientation
	orientationProbs: number[] // over model.orientationClasses
	rows: { role: RowRole; level: number; probs: number[] }[] // probs: model output over model.rowClasses (before rules/smoothing)
	cols: { role: ColRole; probs: number[] }[] // probs over model.colClasses
}

export type PredictOptions = { rules?: boolean; smooth?: boolean; settings?: Settings }

export function loadModel(bin: Uint8Array | ArrayBuffer): Model {
	const { header, trees } = decode(bin)
	const lists = { row: ROW_FEATURES, col: COL_FEATURES, table: TABLE_FEATURES }
	for (const [k, [n, h]] of Object.entries(header.features) as [keyof typeof lists, [number, number]][])
		if (lists[k].length < n || fnv(lists[k].slice(0, n).join(',')) !== h) throw new Error(`cursed.bin was packed for a different ${k} feature list`)
	for (const name of ['row', 'col', 'kind', 'orientation']) if (!trees[name]) throw new Error(`cursed.bin: missing ${name} model`)
	return {
		run: header.run,
		rowClasses: header.rowClasses as RowRole[],
		colClasses: header.colClasses as ColRole[],
		kindClasses: header.kindClasses as TableKind[],
		orientationClasses: header.orientationClasses as Orientation[],
		settings: (header.settings ?? {}) as Settings,
		trees,
		header,
	}
}

export function predict(model: Model, grid: Grid, opts: PredictOptions = {}): Prediction {
	const settings = opts.settings ?? model.settings
	const rules = opts.rules ?? true
	const smooth = opts.smooth ?? true
	const tf = tableFeatures(grid)
	const kp = probs(model.trees.kind, tf, tf)
	const op = probs(model.trees.orientation, tf, tf)
	const rowTrees = grid.source === 'pdf' && model.trees.row_pdf ? model.trees.row_pdf : model.trees.row
	const colTrees = model.trees.col
	const rowProbs = grid.nRows && grid.nCols ? rowFeatures(grid).map((f) => probs(rowTrees, f, usesTable(rowTrees) ? tf : null)) : []
	const colProbs = grid.nRows && grid.nCols ? colFeatures(grid).map((f) => probs(colTrees, f, usesTable(colTrees) ? tf : null)) : []
	const k = argmax(kp)
	const o = argmax(op)
	const { rows, cols } = decide(model, grid, rowProbs, colProbs, rules ? settings : {}, smooth ? settings.smooth : undefined)
	let h = 0
	return {
		kind: model.kindClasses[k],
		kindProb: kp[k],
		orientation: model.orientationClasses[o],
		orientationProbs: op,
		rows: rowProbs.map((p, r) => ({ role: rows[r], level: rows[r] === 'header' ? h++ : 0, probs: p })),
		cols: colProbs.map((p, c) => ({ role: cols[c], probs: p })),
	}
}

// Row and column roles from the model's probabilities, then rules and smoothing per settings.
export function decide(model: Model, grid: Grid, rowProbs: number[][], colProbs: number[][], rules: Settings, smooth?: Settings['smooth']): { rows: RowRole[]; cols: ColRole[] } {
	const rc = model.rowClasses
	const m = rules.rows?.length || (rules.cols && rules.cols !== 'model') ? expand(grid) : null
	let rowIdx = rowProbs.map(argmax)
	// rows that are certain spacers (no own text, or rule characters only) are pinned before smoothing
	const spacer = rc.indexOf('spacer')
	const all = new Set(rowProbs.map((_, r) => r))
	let pinned: number[] | null = null
	if (m && rules.rows?.includes('rule-blank')) {
		pinned = rowProbs.map(() => -1)
		const blank = fixRows(grid, m, rowProbs.map(() => ({ role: 'data', level: 0 })), all, false).get('rule-blank') ?? []
		for (const f of blank) pinned[f.r] = spacer
	}
	if (smooth && smooth.weight > 0 && rowProbs.length) rowIdx = viterbi(rowProbs, smooth, pinned)
	else if (pinned) rowIdx = rowIdx.map((i, r) => (pinned[r] >= 0 ? pinned[r] : i))
	let rows = rowIdx.map((i) => rc[i])
	if (m && rules.rows?.length) {
		const labels: Labels['rows'] = rows.map((role) => ({ role, level: 0 }))
		const fixes = fixRows(grid, m, labels, all, false)
		rows = rows.slice()
		for (const reason of rules.rows) for (const f of fixes.get(reason) ?? []) if (rc.includes(f.role)) rows[f.r] = f.role
	}
	let cols = colProbs.map((p) => model.colClasses[argmax(p)])
	if (m && rules.cols && rules.cols !== 'model' && cols.length) {
		const start: Labels['cols'] = (rules.cols === 'rule' ? cols.map(() => 'data' as ColRole) : cols).map((role) => ({ role }))
		const fixes = fixCols(grid, m, rows.map((role) => ({ role, level: 0 })), start, rules.cols !== 'spacer')
		cols = start.map((c) => c.role!)
		for (const fs of fixes.values()) for (const f of fs) cols[f.c] = f.role
	}
	return { rows, cols }
}

// Most likely role sequence: sum of log model probabilities + weight * log transition probabilities.
// pinned[r] >= 0 forces row r to that class.
export function viterbi(p: number[][], s: NonNullable<Settings['smooth']>, pinned: number[] | null): number[] {
	const n = p.length, K = p[0].length
	const lt = s.trans.map((row) => row.map((x) => s.weight * Math.log(Math.max(x, 1e-6))))
	const emit = (r: number, j: number) => (pinned && pinned[r] >= 0 ? (pinned[r] === j ? 0 : -1e9) : Math.log(Math.max(p[r][j], 1e-12)))
	let score = Array.from({ length: K }, (_, j) => emit(0, j) + s.weight * Math.log(Math.max(s.start[j] ?? 1e-6, 1e-6)))
	const back: Int8Array[] = []
	for (let r = 1; r < n; r++) {
		const bp = new Int8Array(K)
		const next = new Array<number>(K)
		for (let j = 0; j < K; j++) {
			let best = -Infinity, bi = 0
			for (let i = 0; i < K; i++) {
				const v = score[i] + (lt[i]?.[j] ?? 0)
				if (v > best) { best = v; bi = i }
			}
			next[j] = best + emit(r, j)
			bp[j] = bi
		}
		back.push(bp)
		score = next
	}
	const out = new Array<number>(n)
	out[n - 1] = argmax(score)
	for (let r = n - 1; r > 0; r--) out[r - 1] = back[r - 1][out[r]]
	return out
}
