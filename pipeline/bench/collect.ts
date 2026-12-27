import { existsSync, readdirSync } from 'node:fs'
import { RAW, readJson, readJsonl, toolDir, type ToolOutput } from './common.ts'

// Gathers every tool's canonical outputs for one suite into ToolOutput lists (no scoring here).
//   ours        reports/raw/bench/out/<suite>/ours.jsonl (pipeline/bench/ours.ts)
//   HTML tools  reports/raw/baselines/<tool>/<id>.json   (night-1 runner pipeline/baselines/run.py, 10 s timeout)
//   LLMs        reports/raw/bench/llm/<model>/<id>.json, else night-1 reports/raw/baselines/<model>/<id>.json
//               (same model id and prompt; a night-1 answer that took longer than 120 s counts as a timeout)
//   PDF tools   data/bench/pdf/<suite>/<tool>.jsonl      (pdf-tools runs, canonical form)

export const HTML_TOOLS = ['pandas', 'html-table-rescuer', 'tabulate-html', 'h-rots', 'tablextract', 'table-header-detective', 'docling', 'unstructured']
export const LLM_SMALL = ['anthropic/claude-haiku-5.5', 'openai/gpt-6-luna', 'google/gemini-helium']
export const LLM_FLAGSHIP = ['anthropic/claude-opus-5.6', 'openai/gpt-6.3-astra', 'google/gemini-4-argon']
export const LLMS = [...LLM_SMALL, ...LLM_FLAGSHIP]
export const LLM_TIMEOUT_MS = 120_000

const NIGHT1 = 'reports/raw/baselines'

function fromFile(o: any, tool: string, id: string, llm: boolean): ToolOutput {
	const err: string | null = o.error ?? null
	let timedOut = !!o.timedOut || (!!err && /^timeout/.test(err))
	let records = Array.isArray(o.records) ? o.records : []
	let error = err
	if (llm && typeof o.ms === 'number' && o.ms > LLM_TIMEOUT_MS) {
		timedOut = true
		records = []
		error = `timeout: answer took ${(o.ms / 1000).toFixed(0)} s (> 120 s)`
	}
	const kind = o.kind ?? (llm && o.raw && typeof o.raw === 'object' && o.raw.kind === 'layout' ? 'layout' : undefined)
	return { id, tool, records, error, ms: typeof o.ms === 'number' ? o.ms : null, timedOut, cost: o.cost ?? 0, kind: kind ?? (records.length ? 'data' : 'layout'), tokens: o.tokens } as ToolOutput
}

export function collectHtmlTool(tool: string, ids: string[]): Map<string, ToolOutput> {
	const out = new Map<string, ToolOutput>()
	const dir = `${NIGHT1}/${tool}`
	if (!existsSync(dir)) return out
	for (const id of ids) {
		const o = readJson(`${dir}/${id}.json`)
		if (o) out.set(id, fromFile(o, tool, id, false))
	}
	return out
}

export function collectLlm(model: string, ids: string[], format: 'html' | 'pdf'): Map<string, ToolOutput> {
	const out = new Map<string, ToolOutput>()
	for (const id of ids) {
		let o = readJson(`${RAW}/llm/${toolDir(model)}/${id}.json`)
		let reused = false
		if (!o && format === 'html') { o = readJson(`${NIGHT1}/${toolDir(model)}/${id}.json`); reused = !!o }
		if (o) out.set(id, { ...fromFile(o, model, id, true), ...(reused ? { reused: true } : {}) } as ToolOutput)
	}
	return out
}

export function collectOurs(suite: string, tool = 'ours'): Map<string, ToolOutput> {
	return new Map(readJsonl<ToolOutput>(`${RAW}/out/${suite}/${tool}.jsonl`).map((o) => [o.id, o]))
}

// pdf-tools suite directories: suite 4 ("pdf") = pdf-jury (preferred) + pdf-candidates + pdf-heldout
const pdfDirs = (suite: string) => (suite === 'pdf' ? ['pdf-jury', 'pdf-candidates', 'pdf-heldout'] : [suite]).map((d) => `data/bench/pdf/${d}`).filter((d) => existsSync(d))

export function pdfTools(suite: string): string[] {
	return [...new Set(pdfDirs(suite).flatMap((d) => readdirSync(d).filter((f) => f.endsWith('.jsonl')).map((f) => f.replace(/\.jsonl$/, ''))))].sort()
}

// pdf-tools grid (rows of strings, covered slots "", spans [[row, col, rowSpan, colSpan]]) -> span cells for the structure metric
export function spanCells(grid: string[][] | undefined, spans: number[][] | undefined) {
	if (!Array.isArray(grid)) return undefined
	const origin = new Map<string, number[]>()
	const covered = new Set<string>()
	for (const [r, c, rs, cs] of spans ?? []) {
		origin.set(`${r},${c}`, [rs, cs])
		for (let i = r; i < r + rs; i++) for (let j = c; j < c + cs; j++) if (i !== r || j !== c) covered.add(`${i},${j}`)
	}
	const cells: { text: string; row: number; col: number; rowSpan: number; colSpan: number }[] = []
	grid.forEach((row, r) => row.forEach((text, c) => {
		if (covered.has(`${r},${c}`)) return
		const sp = origin.get(`${r},${c}`) ?? [1, 1]
		cells.push({ text: String(text ?? ''), row: r, col: c, rowSpan: sp[0], colSpan: sp[1] })
	}))
	return cells
}

export function collectPdfTool(suite: string, tool: string): Map<string, ToolOutput> {
	const out = new Map<string, ToolOutput>()
	for (const d of pdfDirs(suite))
		for (const o of readJsonl(`${d}/${tool}.jsonl`)) {
			if (out.has(o.id)) continue
			const t = fromFile(o, tool, o.id, false)
			if (o.meta?.no_table && !t.error) t.kind = 'layout'
			out.set(o.id, { ...t, grid: spanCells(o.grid, o.spans) } as ToolOutput)
		}
	return out
}
