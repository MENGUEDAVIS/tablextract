import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { CORE_SUITES, STRUCTURE_SUITES, FILES, INPUTS_DIR, loadSuite, llmIds, type Item } from './suites.ts'
import { GOLD_DIR, RAW, log, readJson, readJsonl, writeJson, type ToolOutput } from './common.ts'
import { HTML_TOOLS, LLMS, LLM_FLAGSHIP, LLM_SMALL, collectHtmlTool, collectLlm, collectOurs, collectPdfTool, pdfTools } from './collect.ts'
import { scoreOne, scorerName, structureName, type Row } from './score.ts'
import { TRANSFORMS, SUBSETS, buildTransforms, inSubset } from './slices.ts'
import type { Gold } from './gold.ts'

// Part B benchmark, end to end, one command:
//   node pipeline/bench/run.ts                       # everything except new LLM calls (LLM outputs are collected)
//   node pipeline/bench/run.ts --llm                 # also make missing LLM calls (needs the key; budget-guarded)
//   node pipeline/bench/run.ts --suppress-ours       # dry run: ours is run and scored but its numbers are not written
//   node pipeline/bench/run.ts --steps score,report  # re-score / re-report from stored outputs
// Steps: gold, slices, ours, tools, llm, score, extras (sizes + browser check), report.
// Output: reports/benchmark.md, reports/benchmark.json (+ per-table scores in reports/raw/bench/scores/<suite>.json).

const { values: a } = parseArgs({
	options: {
		steps: { type: 'string', default: 'gold,slices,ours,tools,score,extras,report' },
		suites: { type: 'string' },
		llm: { type: 'boolean', default: false },
		'llm-budget': { type: 'string', default: '50' },
		'suppress-ours': { type: 'boolean', default: false },
		bin: { type: 'string', default: 'models/cursed.bin' },
		out: { type: 'string', default: 'reports/benchmark' },
	},
})
const steps = new Set(a.steps!.split(','))
if (a.llm) steps.add('llm')
const SLICE_SUITES = TRANSFORMS.map((t) => `html~${t}`)
const ALL = [...CORE_SUITES, ...STRUCTURE_SUITES, 'sec-xbrl', ...SLICE_SUITES]
const suites = a.suites ? a.suites.split(',') : ALL
const t0 = Date.now()
// dry runs keep their per-table scores (ours included) out of the real scores directory
const SCORES = a['suppress-ours'] ? `${a.out}-scores` : `${RAW}/scores`

// Flagship LLMs run on a fixed seeded subset per suite (the pilot showed 100 tables x 3 flagships per suite does not fit
// the $50 budget: $0.19-0.37 per table each on suite 1); small models on the full suite where affordable.
export const LLM_PLAN: Record<string, { small: number | 'all'; flagship: number }> = {
	html: { small: 'all', flagship: 30 },
	rescuer: { small: 'all', flagship: 30 },
	pdf: { small: 'all', flagship: 100 }, // hash threshold 100/200: about half of the final suite
	hitab: { small: 'all', flagship: 30 },
}

function sh(cmd: string, args: string[], opts: { env?: Record<string, string> } = {}) {
	log(`$ ${cmd} ${args.join(' ')}`)
	const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...(opts.env ?? {}) } })
	if (r.status !== 0) log(`! exit ${r.status}: ${cmd} ${args.join(' ')}`)
	return r.status === 0
}

const inputFile = (suite: string): { file: string; split?: string } | null =>
	suite === 'html' ? { file: FILES.htmlCandidates } : suite === 'hitab' ? { file: FILES.hitab, split: 'test' } : suite === 'rescuer' ? { file: FILES.rescuer } : suite.includes('~') ? { file: `data/bench/slices/${suite}.jsonl` } : suite === 'sec-xbrl' && existsSync(FILES.secXbrl) ? { file: FILES.secXbrl, split: 'test' } : null

const isHtmlSuite = (s: string) => s === 'html' || s === 'hitab' || s === 'rescuer' || s === 'sec-xbrl' || s.includes('~')

// ---------------------------------------------------------------- 1. gold
if (steps.has('gold')) {
	const gs = suites.filter((s) => !s.includes('~') && s !== 'sec-xbrl')
	sh('node', ['pipeline/bench/gold.ts', '--suites', gs.join(',')])
}
if (steps.has('slices') && suites.some((s) => s.includes('~'))) buildTransforms(await loadSuite('html'), readJsonl<Gold>(`${GOLD_DIR}/html.jsonl`))

// ---------------------------------------------------------------- 2. ours (one fresh process per suite: cold start is real)
if (steps.has('ours')) for (const s of suites) if ((await loadSuite(s)).length) sh('node', ['pipeline/bench/ours.ts', '--suite', s, '--bin', a.bin!])

// ---------------------------------------------------------------- 3. HTML competitors (night-1 runner, resumable by id)
if (steps.has('tools'))
	for (const s of suites.filter(isHtmlSuite)) {
		const f = inputFile(s)
		if (!f || !existsSync(f.file)) continue
		sh('python3', ['pipeline/baselines/run.py', '--tool', 'all', '--in', f.file, ...(f.split ? ['--split', f.split] : [])])
	}

// ---------------------------------------------------------------- 4. LLMs (only with --llm; budget-guarded inside llm.ts)
if (steps.has('llm'))
	for (const s of Object.keys(LLM_PLAN).filter((x) => suites.includes(x))) {
		if (s !== 'html' && !(await goldReady(s))) { log(`llm ${s}: gold not ready, skipped`); continue }
		const p = LLM_PLAN[s]
		sh('node', ['pipeline/bench/llm.ts', '--suite', s, '--models', LLM_SMALL.join(','), '--n', String(p.small), '--budget', a['llm-budget']!])
		sh('node', ['pipeline/bench/llm.ts', '--suite', s, '--models', LLM_FLAGSHIP.join(','), '--n', String(p.flagship), '--budget', a['llm-budget']!])
	}

async function goldReady(s: string) {
	return readJsonl(`${GOLD_DIR}/${s}.jsonl`).length > 0
}

// ---------------------------------------------------------------- 5. score
type SuiteResult = {
	suite: string
	nGold: number
	nScored: number
	tools: Record<string, { rows: Row[]; coverage: number; reused?: number }>
	subsets: Record<string, string[]>
	misses?: { found: number; missed: number }
}
// Truth tables (test split) the pre-P6 parser did not find at all (data/raw/<suite>-misses.jsonl at freeze time). They have no
// input region (every tool gets the frozen table bbox), so they are not in the suite; the report states the miss rate.
// Counts recorded when the inputs were frozen (data/bench/inputs/manifest.json), from the pre-P6 collection.
function missStats(s: string) {
	const m = readJson(`${INPUTS_DIR}/manifest.json`)?.[s]
	return m ? { found: m.testFound, missed: m.testMissed } : undefined
}
const results: Record<string, SuiteResult> = {}

const bucket = new Map<string, string>()
for (const r of readJsonl(FILES.htmlCandidates)) bucket.set(r.id, r.testBucket ?? r.category ?? 'other')

if (steps.has('score')) {
	for (const s of suites) {
		const gold = readJsonl<Gold>(`${GOLD_DIR}/${s}.jsonl`)
		const items = await loadSuite(s).catch(() => [] as Item[])
		const truth = new Map(items.filter((x) => x.truth).map((x) => [x.id, x.truth!]))
		const structure = STRUCTURE_SUITES.includes(s)
		// structure suites: every item with truth is scored for structure; records only where gold has a kind
		const scored = gold.filter((g) => g.kind || structure)
		if (!scored.length) { log(`score ${s}: no gold yet`); continue }
		const ids = scored.map((g) => g.id)
		const outputs: Record<string, Map<string, ToolOutput>> = { ours: collectOurs(s) }
		if (isHtmlSuite(s)) for (const t of HTML_TOOLS) outputs[t] = collectHtmlTool(t, ids)
		else for (const t of pdfTools(s)) outputs[t] = collectPdfTool(s, t)
		if (CORE_SUITES.includes(s)) for (const m of LLMS) outputs[m] = collectLlm(m, ids, isHtmlSuite(s) ? 'html' : 'pdf')
		const res: SuiteResult = { suite: s, nGold: gold.length, nScored: scored.length, tools: {}, subsets: {} }
		for (const [tool, outs] of Object.entries(outputs)) {
			if (!outs.size) continue
			const rows = scored.filter((g) => outs.has(g.id)).map((g) => {
				const row = scoreOne(g.kind ? g : { ...g, records: [], ignore: [] }, outs.get(g.id), structure ? truth.get(g.id) : null)
				row.tool = tool
				if (s === 'html' || s.startsWith('html~')) row.category = bucket.get(g.id.split('~')[0]) ?? row.category
				return row
			})
			res.tools[tool] = { rows, coverage: rows.length / scored.length, reused: [...outs.values()].filter((o: any) => o.reused).length }
		}
		if (CORE_SUITES.includes(s)) {
			const inGold = items.filter((x) => ids.includes(x.id))
			res.subsets.flagship = llmIds(s, inGold, LLM_PLAN[s]?.flagship ?? 30)
			const small = llmIds(s, inGold, 'all')
			if (small.length < inGold.length) res.subsets.llmSmall = small // HiTab: the LLMs see only the plain variant
		}
		// subset slices (suite 7) from gold + input text
		if (s === 'html' || s === 'pdf') {
			const text = new Map(items.map((x) => [x.id, x.html ? x.html.replace(/<[^>]+>/g, ' ') : (x.grid?.cells ?? []).map((c) => c.text).join(' ')]))
			for (const sub of SUBSETS) res.subsets[sub] = scored.filter((g) => inSubset(sub, g, text.get(g.id) ?? '')).map((g) => g.id)
		}
		if (structure) res.misses = missStats(s)
		results[s] = res
		writeJson(`${SCORES}/${s}.json`, { suite: s, scorer: scorerName, tools: Object.fromEntries(Object.entries(res.tools).map(([k, v]) => [k, v.rows])) })
		log(`score ${s}: ${scored.length} gold tables, tools ${Object.entries(res.tools).map(([k, v]) => `${k}(${v.rows.length})`).join(' ')}`)
	}
}

// ---------------------------------------------------------------- 6. extras: sizes, browser check
let extras: any = readJson(`${RAW}/extras.json`) ?? {}
if (steps.has('extras')) {
	const r = spawnSync('node', ['pipeline/bench/extras.ts', '--bin', a.bin!], { stdio: 'inherit' })
	if (r.status !== 0) log('! extras failed')
	extras = readJson(`${RAW}/extras.json`) ?? {}
}

// ---------------------------------------------------------------- 7. report
if (steps.has('report')) {
	if (!Object.keys(results).length) {
		for (const s of suites) {
			const j = readJson(`${SCORES}/${s}.json`)
			if (!j) continue
			const gold = readJsonl<Gold>(`${GOLD_DIR}/${s}.jsonl`)
			const items = await loadSuite(s).catch(() => [] as Item[])
			const scored = gold.filter((g) => g.kind || STRUCTURE_SUITES.includes(s))
			const res: SuiteResult = { suite: s, nGold: gold.length, nScored: scored.length, tools: {}, subsets: {} }
			for (const [k, rows] of Object.entries(j.tools as Record<string, Row[]>)) res.tools[k] = { rows, coverage: rows.length / Math.max(1, scored.length) }
			if (CORE_SUITES.includes(s)) {
				const inGold = items.filter((x) => scored.some((g) => g.id === x.id))
				res.subsets.flagship = llmIds(s, inGold, LLM_PLAN[s]?.flagship ?? 30)
				const small = llmIds(s, inGold, 'all')
				if (small.length < inGold.length) res.subsets.llmSmall = small
			}
			if (s === 'html' || s === 'pdf') {
				const text = new Map(items.map((x) => [x.id, x.html ? x.html.replace(/<[^>]+>/g, ' ') : (x.grid?.cells ?? []).map((c) => c.text).join(' ')]))
				for (const sub of SUBSETS) res.subsets[sub] = scored.filter((g) => inSubset(sub, g, text.get(g.id) ?? '')).map((g) => g.id)
			}
			if (STRUCTURE_SUITES.includes(s)) res.misses = missStats(s)
			results[s] = res
		}
	}
	const { writeReport } = await import('./report.ts')
	writeReport({ results, extras, suppressOurs: a['suppress-ours']!, out: a.out!, scorer: scorerName, structure: structureName, llmPlan: LLM_PLAN, seconds: (Date.now() - t0) / 1000 })
}
log(`bench done in ${((Date.now() - t0) / 1000).toFixed(0)} s`)
