import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { parseTables } from '../../src/html.ts'
import { renderGrid } from '../../src/render.ts'
import type { Grid } from '../../src/types.ts'
import { GOLD_DIR, RAW, quantile, readJson, readJsonl, sha } from './common.ts'
import { HTML_TOOLS, LLMS, LLM_FLAGSHIP, LLM_SMALL, collectHtmlTool, collectLlm, collectOurs, collectPdfTool } from './collect.ts'
import { cellF1, pairedBootstrap, summarize, type Summary } from './stats.ts'
import { SUBSETS, TRANSFORMS } from './slices.ts'
import type { Row } from './score.ts'
import type { Gold } from './gold.ts'

// reports/benchmark.md + reports/benchmark.json from per-table scores. With suppressOurs, our rows, paired tests and
// worked examples are left out entirely (dry runs before the freeze).

type SuiteResult = { suite: string; nGold: number; nScored: number; tools: Record<string, { rows: Row[]; coverage: number; reused?: number }>; subsets: Record<string, string[]>; misses?: { found: number; missed: number } }
type Args = { results: Record<string, SuiteResult>; extras: any; suppressOurs: boolean; out: string; scorer: string; structure: string | null; llmPlan: Record<string, { small: number | 'all'; flagship: number }>; seconds: number }

const SUITE_TITLE: Record<string, string> = {
	html: 'Suite 1: HTML test set (jury labels)',
	hitab: 'Suite 2: HiTab test split',
	rescuer: 'Suite 3: html-table-rescuer benchmark',
	pdf: 'Suite 4: PDF test set (jury labels)',
	icdar2013: 'Suite 5a: ICDAR 2013',
	fintabnet: 'Suite 5b: FinTabNet test',
	pubtables: 'Suite 5c: PubTables-1M test',
	scitsr: 'Suite 5d: SciTSR test',
	'sec-xbrl': 'Suite 6: SEC end-to-end from XBRL facts',
}

const f3 = (x: number | null | undefined) => (x === null || x === undefined || Number.isNaN(x) ? '–' : x.toFixed(3))
const pct = (x: number | null | undefined) => (x === null || x === undefined ? '–' : `${(100 * x).toFixed(1)}%`)
const ms = (x: number | null | undefined) => (x === null || x === undefined ? '–' : x < 10 ? x.toFixed(2) : x < 1000 ? x.toFixed(0) : x.toLocaleString('en-US', { maximumFractionDigits: 0 }))
const usd = (x: number | null | undefined) => (x === null || x === undefined ? '–' : x === 0 ? '0' : x < 1 ? x.toFixed(3) : x.toFixed(2))
const ci = (c: [number, number] | null | undefined) => (c ? ` [${c[0].toFixed(3)}, ${c[1].toFixed(3)}]` : '')

function versions(extras: any): Record<string, string> {
	const v: Record<string, string> = { ...(extras?.versions ?? {}) }
	for (const m of LLMS) v[m] = `${m} via OpenRouter (model id is the version), prompt sha ${sha(readFileSync('prompts/baseline-llm.md', 'utf8'), 8)} / pdf ${existsSync('prompts/baseline-llm-pdf.md') ? sha(readFileSync('prompts/baseline-llm-pdf.md', 'utf8'), 8) : '–'}`
	return v
}

type Col = { name: string; get: (s: Summary) => number | null | undefined; fmt: (x: number | null | undefined, s: Summary) => string; better: 'max' | 'min' }
const COLS: Col[] = [
	{ name: 'n', get: () => null, fmt: (_, s) => String(s.n), better: 'max' },
	{ name: 'cell P', get: (s) => s.cellP, fmt: f3, better: 'max' },
	{ name: 'cell R', get: (s) => s.cellR, fmt: f3, better: 'max' },
	{ name: 'cell F1 [95% CI]', get: (s) => s.cellF1, fmt: (x, s) => `${f3(x)}${ci(s.cellF1CI)}`, better: 'max' },
	{ name: 'mean table F1', get: (s) => s.meanTableF1, fmt: f3, better: 'max' },
	{ name: 'exact', get: (s) => s.exact, fmt: pct, better: 'max' },
	{ name: 'header-path acc', get: (s) => s.headerPathAcc, fmt: f3, better: 'max' },
	{ name: 'row-role F1', get: (s) => s.rowRoleF1?.macro, fmt: (x, s) => `${f3(x)}${s.rowRoleF1 && s.rolesN < s.n ? ` (${s.rolesN} tables)` : ''}`, better: 'max' },
	{ name: 'col-role F1', get: (s) => s.colRoleF1?.macro, fmt: f3, better: 'max' },
	{ name: 'crash', get: (s) => s.crash, fmt: pct, better: 'min' },
	{ name: 'timeout', get: (s) => s.timeout, fmt: pct, better: 'min' },
	{ name: 'p50 ms', get: (s) => s.ms.p50, fmt: ms, better: 'min' },
	{ name: 'p95 ms', get: (s) => s.ms.p95, fmt: ms, better: 'min' },
	{ name: '$ / 1k tables', get: (s) => s.costPer1k, fmt: usd, better: 'min' },
]
const STRUCT_COLS: Col[] = [
	{ name: 'n', get: () => null, fmt: (_, s) => String(s.structure?.n ?? 0), better: 'max' },
	{ name: 'adjacency F1 [95% CI]', get: (s) => s.structure?.f1, fmt: (x, s) => `${f3(x)}${ci(s.structure?.f1CI)}`, better: 'max' },
	{ name: 'exact structure', get: (s) => s.structure?.exact, fmt: pct, better: 'max' },
	{ name: 'crash', get: (s) => s.crash, fmt: pct, better: 'min' },
	{ name: 'timeout', get: (s) => s.timeout, fmt: pct, better: 'min' },
	{ name: 'p50 ms', get: (s) => s.ms.p50, fmt: ms, better: 'min' },
]

function table(rows: [string, Summary][], cols: Col[]): string {
	const best = cols.map((c) => {
		const vals = rows.map(([, s]) => c.get(s)).filter((x): x is number => typeof x === 'number' && !Number.isNaN(x))
		if (!vals.length || c.name === 'n') return null
		return c.better === 'max' ? Math.max(...vals) : Math.min(...vals)
	})
	const head = `| tool | ${cols.map((c) => c.name).join(' | ')} |\n|---|${cols.map(() => '---:').join('|')}|`
	const body = rows.map(([tool, s]) => `| ${tool} | ${cols.map((c, i) => { const v = c.get(s); const t = c.fmt(v, s); return best[i] !== null && typeof v === 'number' && Math.abs(v - best[i]!) < 1e-12 && rows.length > 1 ? `**${t}**` : t }).join(' | ')} |`)
	return [head, ...body].join('\n')
}

// pdf-tools variants share one package: camelot-lattice / camelot-stream -> camelot, unstructured-fast -> unstructured, ...
const alias = (t: string) => t.replace(/-(lattice|stream|fast|hires|text)$/, '')

const label = (t: string) => (t === 'ours' ? '**ours (cursed.bin)**' : LLMS.includes(t) ? `${t} (LLM${LLM_FLAGSHIP.includes(t) ? ', flagship' : ', small'})` : t)

export function writeReport(a: Args) {
	const { results, suppressOurs } = a
	const json: any = { generatedAt: new Date().toISOString(), dryRun: suppressOurs, scorer: a.scorer, structureScorer: a.structure, runSeconds: a.seconds, llmPlan: a.llmPlan, versions: versions(a.extras), extras: suppressOurs ? { ...a.extras, ours: undefined } : a.extras, suites: {} }
	const md: string[] = []
	md.push('# Benchmark (Part B)')
	md.push('')
	if (suppressOurs) md.push('> **DRY RUN.** Our model was run and scored but its numbers are suppressed (not written anywhere). Competitor numbers on suites whose gold is final are real.\n')
	md.push(`Generated ${json.generatedAt} by \`node pipeline/bench/run.ts\` (${a.seconds.toFixed(0)} s). Scorer: ${a.scorer}. Structure metric: ${a.structure ?? 'not available'}. Every suite is reported on its own; F1 CIs are 95% bootstrap intervals over tables (1,000 resamples); "cell F1" pools cells over the suite, "mean table F1" averages per-table F1. Crashes and timeouts score 0 on that table. Best value per column in bold (among the rows of that table). The p50 / p95 ms columns of the per-suite tables come from the scoring runs (competitors on the loaded night machine, ours on the idle machine); latency measured under the same conditions is in \"Speed, size and cost\".`)
	md.push('')
	md.push('Gold: gold labels → `src/assemble.ts` → canonical records (docs/output-spec.md). Rows the jury disagreed on are not scored (predicted records that match them are dropped, not counted as errors); tables with no agreed kind are left out. Test labels were not edited after any tool output was seen. Metric (docs/output-spec.md, src/eval/score.ts): a gold value is found only when one predicted record holds it under a matching header path (token Dice ≥ 0.5) *and* holds that row\'s labels (stub values, section names) after text normalisation (NFKC, case, whitespace, dashes). A tool that rewrites a row label (e.g. "1Claude" → "1 Claude") or drops a section name loses every value in that row; this is strict on LLMs that tidy text (first worked example) and on tools that miss sections (sixth).')
	md.push('')
	md.push(`LLMs: \`prompts/baseline-llm.md\` (HTML) / \`prompts/baseline-llm-pdf.md\` (PDF: page crop at 144 dpi + text of the region), identical for every model, temperature 0, JSON mode, 120 s limit, one attempt (a timeout scores 0). Small models (${LLM_SMALL.join(', ')}) on the full suite where affordable; flagship models (${LLM_FLAGSHIP.join(', ')}) on a fixed seeded subset of ${Object.entries(a.llmPlan).map(([s, p]) => `${p.flagship} (${s})`).join(', ')} tables, ids in benchmark.json. **Caveat:** the three flagship models are also the E1 jury that labelled the suite-1, suite-3 (html-table-rescuer ships no expected output, so its 30 tables were labelled by the same jury) and suite-4 test sets, so their scores there are biased upward; HiTab (suite 2) and the suite-5 datasets have independent gold.`)
	md.push('')

	const examples: any[] = []
	// headline per suite and the places we lose, spliced in as a summary before the suite tables
	const summaryAt = md.length
	const headline: string[] = []
	const lose: string[] = []
	const beats = (who: string, theirs: number, ours: number, what: string) => lose.push(`${what}: ${label(who)} ${f3(theirs)} vs ours ${f3(ours)}`)
	for (const [s, res] of Object.entries(results)) {
		const tools = Object.entries(res.tools).filter(([t]) => !(suppressOurs && t.startsWith('ours')))
		const full = tools.filter(([, v]) => v.coverage >= 0.9)
		const structure = ['icdar2013', 'fintabnet', 'pubtables', 'scitsr'].includes(s)
		const sums: Record<string, Summary> = {}
		for (const [t, v] of tools) sums[t] = summarize(structure ? v.rows : v.rows.filter((r) => r.goldKind), 11)
		const sj: any = { title: SUITE_TITLE[s] ?? s, nGold: res.nGold, nScored: res.nScored, tools: {}, subsets: {}, paired: {}, byCategory: {} }
		for (const [t, v] of tools) sj.tools[t] = { coverage: v.coverage, reusedNight1: v.reused ?? 0, ...sums[t] }
		const isSlice = s.includes('~')
		if (isSlice) { json.suites[s] = sj; continue }
		md.push(`## ${SUITE_TITLE[s] ?? s}`)
		md.push('')
		md.push(`${res.nScored} scored tables (${res.nGold} with gold).`)
		md.push('')
		if (structure) {
			md.push(table(full.map(([t]) => [label(t), sums[t]]), STRUCT_COLS))
			md.push('')
			{
				const region = s === 'scitsr' ? 'SciTSR has no table boxes, so the region is the table box our pre-P6 parser found (frozen; the same for every tool)' : `the dataset's annotated table box (truthBbox), the same page + box for every tool`
				const oursRows = res.tools.ours?.rows ?? []
				const misses = oursRows.filter((r) => r.miss).length
				sj.region = s === 'scitsr' ? 'parser bbox (no truth bbox)' : 'truthBbox'
				if (!suppressOurs && res.tools.ours) sj.oursMisses = misses
				md.push(`Input region: ${region}. Ours re-parses the page with the shipped parser and takes the table that overlaps the region most; a miss (no table of ours overlaps it) scores 0${!suppressOurs && res.tools.ours ? ` (ours missed ${misses} of ${oursRows.length})` : ''}. How each competitor uses the region (area tools read only it, whole-page tools keep their table overlapping it most): reports/notes-pdf-tools.md.`)
				if (res.misses) {
					const m = res.misses, rate = m.missed / Math.max(1, m.found + m.missed)
					sj.misses = { ...m, rate }
					md.push('')
					md.push(`Caveat: the seeded sample was drawn from the test tables our pre-P6 parser had matched to a truth table; the ${m.missed} of ${m.found + m.missed} (${pct(rate)}) it found nothing for are not in the suite, which favours us.${!suppressOurs && sums.ours?.structure ? ` Counting them as 0, our adjacency F1 would be ≈ ${f3(sums.ours.structure.f1 * (1 - rate))}.` : ''}`)
				}
				md.push('')
			}

			const rec = full.filter(([, v]) => v.rows.some((r) => r.goldKind))
			if (rec.length) {
				md.push('Records (tables with header annotations only):')
				md.push('')
				const recSums = rec.map(([t, v]) => [t, summarize(v.rows.filter((r) => r.goldKind), 13)] as [string, Summary])
				md.push(table(recSums.map(([t, x]) => [label(t), x]), COLS))
				const o = recSums.find(([t]) => t === 'ours')?.[1]
				if (o && !suppressOurs) for (const [k, name] of [['cellF1', 'cell F1'], ['headerPathAcc', 'header-path accuracy']] as const) {
					const top = recSums.filter(([t]) => t !== 'ours').sort((x, y) => (y[1][k] ?? 0) - (x[1][k] ?? 0))[0]
					if (top && (top[1][k] ?? 0) > (o[k] ?? 0)) beats(top[0], top[1][k] ?? 0, o[k] ?? 0, `${SUITE_TITLE[s] ?? s}, records (${o.n} tables), ${name}`)
				}
				md.push('')
			}
		} else {
			md.push(table(full.map(([t]) => [label(t), sums[t]]), COLS))
			md.push('')
			if (s === 'pdf' && !suppressOurs && res.tools.ours) {
				const oursRows = res.tools.ours.rows.filter((r) => r.goldKind)
				md.push(`Input region: the table box in the jury files (the region the jury labelled), the same page + box for every tool. Ours re-parses the page with the shipped parser and takes the table that overlaps the box most; no overlapping table = a miss, scored 0 and counted as a crash (ours missed ${oursRows.filter((r) => r.miss).length} of ${oursRows.length}).`)
				md.push('')
			}
		}
		// best competitor + paired bootstrap (pooled cell F1)
		const comp = full.filter(([t]) => !t.startsWith('ours'))
		const stat = structure ? (rs: Row[]) => rs.reduce((x, r) => x + (r.structure?.f1 ?? 0), 0) / Math.max(1, rs.length) : (rs: Row[]) => cellF1(rs).f1
		const metric = (t: string) => (structure ? sums[t].structure?.f1 ?? 0 : sums[t].cellF1)
		const best = comp.sort((x, y) => metric(y[0]) - metric(x[0]))[0]?.[0]
		sj.bestCompetitor = best ?? null
		if (best && !suppressOurs && res.tools.ours) {
			const pb = pairedBootstrap(res.tools.ours.rows.filter((r) => structure || r.goldKind), res.tools[best].rows.filter((r) => structure || r.goldKind), stat)
			sj.paired[best] = pb
			if (pb) md.push(`Paired bootstrap, ours − ${best} (${structure ? 'adjacency' : 'cell'} F1, ${pb.n} tables): ${pbText(pb)}. ${verdict(pb, best, 'on this suite')}`)
			if (pb) {
				const v = (t: string) => (structure ? `${f3(sums[t].structure?.f1)}${ci(sums[t].structure?.f1CI)}` : `${f3(sums[t].cellF1)}${ci(sums[t].cellF1CI)}`)
				headline.push(`| ${SUITE_TITLE[s] ?? s} | ${structure ? 'adjacency F1' : 'cell F1'} | ${pb.n} | ${v('ours')} | ${label(best)} ${v(best)} | ${pbText(pb)} | ${pb.diff < 0 ? (pb.p < 0.05 ? '**loss**' : 'behind, n.s.') : pb.p < 0.05 ? 'win' : 'ahead, n.s.'} |`)
				if (pb.diff < 0) lose.push(`${SUITE_TITLE[s] ?? s}, ${structure ? 'adjacency' : 'cell'} F1: ${label(best)} ahead (ours − it ${pbText(pb)})`)
			}
			md.push('')
		}
		// tables the small LLMs saw, when that is not the whole suite (HiTab: plain variant only, as night 1)
		const smallIds = res.subsets.llmSmall
		if (smallIds?.length) {
			const ids = new Set(smallIds)
			const subSums = tools.map(([t, v]) => [t, v.rows.filter((r) => ids.has(r.id) && r.goldKind)] as const).filter(([, rs]) => rs.length >= 0.9 * ids.size).map(([t, rs]) => [t, summarize(rs, 19)] as [string, Summary])
			sj.subsets.llmSmall = { ids: smallIds, tools: Object.fromEntries(subSums) }
			md.push(`Tables the LLMs saw (${ids.size}; ${s === 'hitab' ? 'the plain variant of every HiTab table' : 'subset'}), every tool on the same tables:`)
			md.push('')
			md.push(table(subSums.map(([t, x]) => [label(t), x]), COLS))
			md.push('')
			if (!suppressOurs && res.tools.ours) {
				const bestSub = subSums.filter(([t]) => t !== 'ours').sort((x, y) => y[1].cellF1 - x[1].cellF1)[0]?.[0]
				const pb = bestSub ? pairedBootstrap(res.tools.ours.rows.filter((r) => ids.has(r.id) && r.goldKind), res.tools[bestSub].rows.filter((r) => ids.has(r.id) && r.goldKind), stat) : null
				if (pb && pb.diff < 0) lose.push(`${SUITE_TITLE[s] ?? s}, tables the LLMs saw: ${label(bestSub!)} ahead (ours − it ${pbText(pb)})`)
				if (pb) { sj.subsets.llmSmall.paired = { [bestSub!]: pb }; md.push(`Paired bootstrap on these tables, ours − ${bestSub}: ${pbText(pb)}. ${verdict(pb, bestSub!, 'on these tables')}`); md.push('') }
			}
		}
		// flagship subset: every tool restricted to the same seeded tables
		const sub = res.subsets.flagship
		if (sub?.length && sub.length < res.nScored && tools.some(([t]) => LLM_FLAGSHIP.includes(t))) {
			// tables of the subset that every subset LLM answered (a budget stop can leave the last few tables unrun)
			const subLlms = tools.filter(([t, v]) => LLMS.includes(t) && v.rows.some((r) => sub.includes(r.id))).map(([, v]) => new Set(v.rows.map((r) => r.id)))
			const ids = new Set(sub.filter((id) => subLlms.every((x) => x.has(id))))
			sj.subsets.flagshipPlanned = sub.length
			const scoredIds = new Set(tools.flatMap(([, v]) => v.rows.filter((r) => r.goldKind && ids.has(r.id)).map((r) => r.id)))
			const rowsOn = tools.map(([t, v]) => [t, v.rows.filter((r) => ids.has(r.id) && r.goldKind)] as const).filter(([, rs]) => rs.length > 0 && rs.length >= 0.9 * scoredIds.size)
			const subSums = rowsOn.map(([t, rs]) => [t, summarize(rs, 17)] as [string, Summary])
			sj.subsets.flagship = { ids: [...ids], planned: sub.length, tools: Object.fromEntries(subSums) }
			md.push(`Seeded LLM subset (${ids.size} tables${ids.size < sub.length ? ` of ${sub.length} planned; the LLM budget ran out before the last ${sub.length - ids.size}` : ''}; every tool on the same tables):`)
			md.push('')
			md.push(table(subSums.map(([t, x]) => [label(t), x]), COLS))
			md.push('')
			if (!suppressOurs && res.tools.ours) {
				const bestSub = subSums.filter(([t]) => t !== 'ours').sort((x, y) => y[1].cellF1 - x[1].cellF1)[0]?.[0]
				if (bestSub) {
					const pb = pairedBootstrap(res.tools.ours.rows.filter((r) => ids.has(r.id) && r.goldKind), res.tools[bestSub].rows.filter((r) => ids.has(r.id) && r.goldKind), stat)
					sj.subsets.flagship.paired = { [bestSub]: pb }
					if (pb) md.push(`Paired bootstrap on the subset, ours − ${bestSub}: ${pbText(pb)}. ${verdict(pb, bestSub, 'on the subset')}`)
					if (pb) headline.push(`| ${SUITE_TITLE[s] ?? s}, seeded LLM subset | cell F1 | ${pb.n} | ${f3(subSums.find(([t]) => t === 'ours')?.[1].cellF1)}${ci(subSums.find(([t]) => t === 'ours')?.[1].cellF1CI)} | ${label(bestSub)} ${f3(subSums.find(([t]) => t === bestSub)?.[1].cellF1)}${ci(subSums.find(([t]) => t === bestSub)?.[1].cellF1CI)} | ${pbText(pb)} | ${pb.diff < 0 ? (pb.p < 0.05 ? '**loss**' : 'behind, n.s.') : pb.p < 0.05 ? 'win' : 'ahead, n.s.'} |`)
					if (pb && pb.diff < 0) lose.push(`${SUITE_TITLE[s] ?? s}, seeded LLM subset (${pb.n} tables): ${label(bestSub)} ahead (ours − it ${pbText(pb)})`)
					md.push('')
				}
			}
		}
		// by category (suite 1: test bucket; others: dataset category)
		if (!structure) {
			const cats = [...new Set(full.flatMap(([, v]) => v.rows.map((r) => r.category)))].sort()
			if (cats.length > 1) {
				const tl = full.map(([t]) => t)
				md.push('By category (cell F1, n):')
				md.push('')
				md.push(`| category | n | ${tl.map(label).join(' | ')} |\n|---|---:|${tl.map(() => '---:').join('|')}|`)
				for (const c of cats) {
					const vals = tl.map((t) => cellF1(res.tools[t].rows.filter((r) => r.category === c && r.goldKind)).f1)
					const n = res.tools[tl[0]].rows.filter((r) => r.category === c && r.goldKind).length
					const mx = Math.max(...vals)
					md.push(`| ${c} | ${n} | ${vals.map((v) => (v === mx ? `**${f3(v)}**` : f3(v))).join(' | ')} |`)
					const oi = tl.indexOf('ours')
					if (oi >= 0 && n >= 5 && mx > vals[oi] + 0.02) beats(tl[vals.indexOf(mx)], mx, vals[oi], `${SUITE_TITLE[s] ?? s}, category ${c} (${n} tables), cell F1`)
					sj.byCategory[c] = Object.fromEntries(tl.map((t, i) => [t, { n, cellF1: vals[i] }]))
				}
				md.push('')
			}
		}
		json.suites[s] = sj
		if (!suppressOurs && best && res.tools.ours && (s === 'html' || s === 'pdf')) examples.push(pickExamples(s, res, best))
	}

	// robustness
	md.push('## Suite 7: robustness slices')
	md.push('')
	const rob: any = {}
	const htmlRes = results.html
	const robTools = htmlRes ? Object.entries(htmlRes.tools).filter(([t, v]) => v.coverage >= 0.9 && !(suppressOurs && t === 'ours')).map(([t]) => t) : []
	if (htmlRes && robTools.length) {
		md.push('Cell F1 per slice (n tables). Transformed slices (`~`) re-run every tool on modified copies of the suite-1 tables; Δ is the change against the same tables unmodified.')
		md.push('')
		md.push(`| slice | n | ${robTools.map(label).join(' | ')} |\n|---|---:|${robTools.map(() => '---:').join('|')}|`)
		for (const t of TRANSFORMS) {
			const r = results[`html~${t}`]
			if (!r) continue
			const vals = robTools.map((tool) => {
				const rs = r.tools[tool]?.rows.filter((x) => x.goldKind) ?? []
				if (!rs.length) return null
				const base = new Set(rs.map((x) => x.id.split('~')[0]))
				const before = cellF1(htmlRes.tools[tool].rows.filter((x) => base.has(x.id) && x.goldKind)).f1
				return { f1: cellF1(rs).f1, delta: cellF1(rs).f1 - before, n: rs.length }
			})
			rob[`html~${t}`] = Object.fromEntries(robTools.map((tool, i) => [tool, vals[i]]))
			const mx = Math.max(...vals.map((v) => v?.f1 ?? -1))
			const oi = robTools.indexOf('ours')
			if (oi >= 0 && vals[oi] && mx > vals[oi]!.f1 + 0.02) beats(robTools[vals.findIndex((v) => v?.f1 === mx)], mx, vals[oi]!.f1, `slice html~${t}, cell F1`)
			md.push(`| html~${t} | ${r.nScored} | ${vals.map((v) => (v ? `${v.f1 === mx ? '**' : ''}${f3(v.f1)}${v.f1 === mx ? '**' : ''} (Δ ${v.delta >= 0 ? '+' : ''}${v.delta.toFixed(3)})` : '–')).join(' | ')} |`)
		}
		for (const suite of ['html', 'pdf']) {
			const r = results[suite]
			if (!r) continue
			const tl = suite === 'html' ? robTools : Object.entries(r.tools).filter(([t, v]) => v.coverage >= 0.9 && !(suppressOurs && t === 'ours')).map(([t]) => t)
			for (const sub of SUBSETS) {
				const ids = new Set(r.subsets[sub] ?? [])
				if (!ids.size) { if (suite === 'html') md.push(`| ${suite}: ${sub} | 0 | ${tl.map(() => '–').join(' | ')} |`); continue }
				const vals = tl.map((t) => (r.tools[t] ? cellF1(r.tools[t].rows.filter((x) => ids.has(x.id) && x.goldKind)).f1 : null))
				const mx = Math.max(...vals.map((v) => v ?? -1))
				rob[`${suite}:${sub}`] = { n: ids.size, ids: [...ids], tools: Object.fromEntries(tl.map((t, i) => [t, vals[i]])) }
				const oi = tl.indexOf('ours')
				if (oi >= 0 && ids.size >= 3 && mx > (vals[oi] ?? 0) + 0.02) beats(tl[vals.indexOf(mx)], mx, vals[oi] ?? 0, `slice ${suite}: ${sub} (${ids.size} tables), cell F1`)
				if (suite === 'html') md.push(`| ${suite}: ${sub} | ${ids.size} | ${vals.map((v) => (v === null ? '–' : v === mx ? `**${f3(v)}**` : f3(v))).join(' | ')} |`)
			}
		}
		md.push('')
		if (results.pdf) {
			const r = results.pdf
			const tl = Object.entries(r.tools).filter(([t, v]) => v.coverage >= 0.9 && !(suppressOurs && t === 'ours')).map(([t]) => t)
			md.push(`PDF slices (suite 4):\n\n| slice | n | ${tl.map(label).join(' | ')} |\n|---|---:|${tl.map(() => '---:').join('|')}|`)
			for (const sub of SUBSETS) {
				const x = rob[`pdf:${sub}`]
				md.push(`| pdf: ${sub} | ${x?.n ?? 0} | ${tl.map((t) => f3(x?.tools?.[t])).join(' | ')} |`)
			}
			md.push('')
		}
		// layout vs data
		md.push('Layout vs data (kind detection; a tool with no records counts as "layout"):')
		md.push('')
		md.push('| suite | tool | n | layout tables | accuracy | layout P | layout R | layout F1 |\n|---|---|---:|---:|---:|---:|---:|---:|')
		for (const suite of ['html', 'pdf']) {
			const r = json.suites[suite]
			if (!r) continue
			for (const [t, s] of Object.entries(r.tools as Record<string, any>)) {
				if (s.coverage < 0.9) continue
				md.push(`| ${suite} | ${label(t)} | ${s.kind.n} | ${s.kind.nLayout} | ${f3(s.kind.accuracy)} | ${f3(s.kind.layoutP)} | ${f3(s.kind.layoutR)} | ${f3(s.kind.layoutF1)} |`)
				rob[`${suite}:layout-vs-data:${t}`] = s.kind
			}
			const ok = (r.tools as any).ours?.kind
			if (ok && !suppressOurs) {
				const top = Object.entries(r.tools as Record<string, any>).filter(([t, x]) => t !== 'ours' && x.coverage >= 0.9).sort((x, y) => (y[1].kind.layoutF1 ?? 0) - (x[1].kind.layoutF1 ?? 0))[0]
				if (top && (top[1].kind.layoutF1 ?? 0) > (ok.layoutF1 ?? 0)) beats(top[0], top[1].kind.layoutF1, ok.layoutF1 ?? 0, `${SUITE_TITLE[suite] ?? suite}, layout-table detection F1 (ours: layout recall ${f3(ok.layoutR)})`)
			}
		}
		md.push('')
	} else md.push('Not run yet (needs suite-1 gold).\n')
	json.robustness = rob

	// speed / size / cost
	md.push('## Speed, size and cost')
	md.push('')
	const ex = a.extras ?? {}
	if (!suppressOurs && ex.ours) {
		const o = ex.ours
		md.push(`Ours: \`cursed.bin\` ${o.bin?.raw?.toLocaleString('en-US')} bytes (${o.bin?.gzip?.toLocaleString('en-US')} gzip), sha256 \`${o.bin?.sha256}\`. JS bundle (${o.bundle?.source ?? 'esbuild'}), minified (gzip): HTML entry ${o.bundle?.html?.min?.toLocaleString('en-US') ?? '–'} B (${o.bundle?.html?.gzip?.toLocaleString('en-US') ?? '–'}), PDF entry ${o.bundle?.pdf?.min?.toLocaleString('en-US') ?? '–'} B (${o.bundle?.pdf?.gzip?.toLocaleString('en-US') ?? '–'}) excluding the optional pdfjs-dist peer. Browser check (headless Chrome): ${o.browser?.ok ? `ok, ${o.browser.tables} tables extracted, ${ms(o.browser.ms)} ms` : `not ok (${o.browser?.error ?? 'not run'})`}.`)
		md.push('')
		const loads = Object.keys(results).map((s) => readJson(`${RAW}/out/${s}/ours.timing.json`)).filter((t) => t?.load)
		if (loads.length) {
			const ls = loads.flatMap((t) => [t.load.start, t.load.end]), at = loads.map((t) => t.measuredAt).sort()
			const hm = (x: string) => new Date(x).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
			md.push(`Ours, measured ${at[0].slice(0, 10)} ${hm(at[0])}–${hm(at.at(-1))} local (${at[0].slice(11, 16)}–${at.at(-1).slice(11, 16)} UTC) on an otherwise idle machine (1-min load average ${Math.min(...ls).toFixed(1)}–${Math.max(...ls).toFixed(1)} during the timed passes), one process, one thread, every table timed:`)
			md.push('')
		}
		md.push('| suite | api | n | module import ms | model load ms | cold ms (load + first table) | warm p50 ms | warm p95 ms | warm p99 ms | tables / s (1 thread) | load |\n|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
		for (const s of Object.keys(results)) {
			const t = readJson(`${RAW}/out/${s}/ours.timing.json`)
			if (!t) continue
			md.push(`| ${s} | ${t.api} | ${t.n}${t.nTimed && t.nTimed < t.n ? ` (${t.nTimed} timed)` : ''} | ${ms(t.importMs)} | ${ms(t.loadMs)} | ${ms(t.coldMs)} | ${ms(t.warm.p50)} | ${ms(t.warm.p95)} | ${ms(t.warm.p99)} | ${t.throughput ? Math.round(t.throughput).toLocaleString('en-US') : '–'} | ${t.load ? `${t.load.start.toFixed(1)}–${t.load.end.toFixed(1)}` : '–'} |`)
			;(json.timing ??= {})[s] = t
		}
		md.push('')
	}
	// PDF competitors on suite 4: latency + crash / timeout from pdf-tools' clean latency pass (accuracy stays from pdf-jury/)
	const cleanPdf = (t: string) => {
		const f = `${CLEAN_PDF.dir}/${t}.jsonl`
		if (!existsSync(f)) return null
		const rs = readJsonl<any>(f), msv = rs.map((r) => r.ms).filter((x: unknown): x is number => typeof x === 'number')
		const to = rs.filter((r) => String(r.error ?? '').startsWith('timeout')).length, cr = rs.filter((r) => r.error && !String(r.error).startsWith('timeout')).length
		return { n: rs.length, p50: quantile(msv, 0.5), p95: quantile(msv, 0.95), p99: quantile(msv, 0.99), crash: cr / rs.length, timeout: to / rs.length }
	}
	md.push(`Per tool on suites 1–4: cost measured per call (LLMs) or 0 (local), package size on disk. Latency source per row: **ours**: the idle-machine pass above (warm, one thread, PDF including parsing; the public API reads a PDF from page 1, so for a table on page p ours parses pages 1..p, median p = ${pdfMedianPage() ?? '?'} on suite 4, while the competitors open page p only); **PDF competitors on suite 4**: ${CLEAN_PDF.label} (latency and crash/timeout columns only; their accuracy tables above come from the scored night outputs, whose timeouts were mostly load: Docling 17.4% there vs ${pct(cleanPdf('docling')?.timeout ?? null)} here); **HTML competitors**: their runner, warm worker, 8 workers in parallel on the loaded night machine (load 20–80), so slower than idle; **LLMs**: the HTTP request.`)
	md.push('')
	md.push('| tool | suite | n | p50 ms | p95 ms | p99 ms | crash + timeout | $ / 1k tables | size on disk | latency source |\n|---|---|---:|---:|---:|---:|---:|---:|---|---|')
	for (const suite of ['html', 'pdf', 'rescuer', 'hitab']) {
		const r = json.suites[suite]
		if (!r) continue
		for (const [t, s] of Object.entries(r.tools as Record<string, any>)) {
			const size = t === 'ours' ? (ex.ours ? `${(ex.ours.bin.raw / 1024).toFixed(1)} KB model + ${(((suite === 'pdf' ? ex.ours.bundle?.pdf?.min : ex.ours.bundle?.html?.min) ?? 0) / 1024).toFixed(1)} KB JS${suite === 'pdf' ? ` + pdfjs-dist${ex.ours.pdfjs ? ` ${ex.ours.pdfjs.version} (${(ex.ours.pdfjs.bytes / 1048576).toFixed(1)} MB package)` : ''}` : ''}` : '–') : ex.sizes?.[t] ?? ex.sizes?.[alias(t)] ?? (LLMS.includes(t) ? 'hosted' : '–')
			const tm = t === 'ours' ? readJson(`${RAW}/out/${suite}/ours.timing.json`) : null
			const cp = suite === 'pdf' && t !== 'ours' && !LLMS.includes(t) ? cleanPdf(t) : null
			const lat = tm ? { n: tm.nTimed ?? tm.n, p50: tm.warm.p50, p95: tm.warm.p95, p99: tm.warm.p99, fail: (s.crash ?? 0) + (s.timeout ?? 0), src: `idle pass, load ${tm.load ? tm.load.start.toFixed(1) : '?'}` }
				: cp ? { n: cp.n, p50: cp.p50, p95: cp.p95, p99: cp.p99, fail: cp.crash + cp.timeout, src: CLEAN_PDF.short }
				: { n: s.n, p50: s.ms.p50, p95: s.ms.p95, p99: s.ms.p99, fail: (s.crash ?? 0) + (s.timeout ?? 0), src: LLMS.includes(t) ? 'HTTP request' : suite === 'pdf' ? 'scoring run (night, loaded)' : 'runner, 8 parallel (night, loaded)' }
			;((json.speed ??= {})[suite] ??= {})[t] = lat
			md.push(`| ${label(t)} | ${suite} | ${lat.n} | ${ms(lat.p50)} | ${ms(lat.p95)} | ${ms(lat.p99)} | ${pct(lat.fail)} | ${usd(s.costPer1k)} | ${size} | ${lat.src} |`)
		}
	}
	md.push('')
	// median latency losses: the speed table's figures where it has them (same conditions for ours and the PDF tools), else the
	// scoring runs (competitors loaded, ours idle: favours ours)
	if (!suppressOurs) for (const [suite, r] of Object.entries(json.suites as Record<string, any>)) {
		if (suite.includes('~') || !r.tools.ours) continue
		const sp = json.speed?.[suite] as Record<string, any> | undefined
		const p50 = (t: string, x: any) => (sp?.[t] ? sp[t].p50 : x.ms?.p50)
		const o = p50('ours', r.tools.ours)
		const top = Object.entries(r.tools as Record<string, any>).filter(([t, x]) => t !== 'ours' && x.coverage >= 0.9 && typeof p50(t, x) === 'number').sort((x, y) => p50(x[0], x[1]) - p50(y[0], y[1]))[0]
		if (top && typeof o === 'number' && p50(top[0], top[1]) < o) lose.push(`latency, ${SUITE_TITLE[suite] ?? suite}: ${label(top[0])} p50 ${ms(p50(top[0], top[1]))} ms vs ours ${ms(o)} ms (${sp?.[top[0]] ? `competitor: ${sp[top[0]].src}` : 'competitor: scoring run on the loaded night machine'}; ours: idle, one thread${['pdf', 'icdar2013', 'fintabnet', 'pubtables', 'scitsr'].includes(suite) ? ', including PDF parsing' : ''})`)
	}

	// worked examples
	if (examples.length) {
		// 10 in all: wins alternate suite 1, suite 4, suite 1, ... and losses suite 4, suite 1, ..., each taking that suite's
		// next-largest margin against its best full-suite competitor
		const take = (lists: any[][], n: number) => {
			const out: any[] = [], idx = lists.map(() => 0)
			for (let k = 0; out.length < n && lists.some((l, i) => idx[i] < l.length); k++) {
				const i = k % lists.length
				if (idx[i] < lists[i].length) out.push(lists[i][idx[i]++])
			}
			return out
		}
		const wins = take(examples.map((e) => e.filter((x: any) => x.win)), 5)
		const losses = take([...examples].reverse().map((e) => e.filter((x: any) => !x.win)), 5)
		const clip = (t: string) => t.split('\n').map((l) => (l.length > 300 ? l.slice(0, 299) + '…' : l)).join('\n')
		md.push('## Worked examples')
		md.push('')
		md.push(`Picked mechanically from suites 1 and 4 (tables with gold kind "data"): per suite, tables ranked by our table F1 minus the best full-suite competitor's (ties broken by a fixed hash); the 5 wins alternate suite 1 / suite 4 starting with suite 1, the 5 losses alternate starting with suite 4. Records are shown one per line (\`header path = value\`, the row's stub cell marked \`*\`), first 5 only.`)
		md.push('')
		for (const e of [...wins, ...losses]) {
			md.push(`### ${e.win ? 'Win' : 'Loss'}: suite ${e.suite === 'html' ? 1 : 4} / ${e.id} (${e.category}), ours F1 ${f3(e.oursF1)} vs ${label(e.competitor)} ${f3(e.compF1)}`)
			md.push('')
			md.push('```text\n' + clip(e.table) + '\n```')
			md.push('')
			md.push('Gold:\n\n```text\n' + e.gold + '\n```')
			md.push('')
			md.push('Ours:\n\n```text\n' + e.ours + '\n```')
			md.push('')
			md.push(`${label(e.competitor)}:\n\n\`\`\`text\n` + e.comp + '\n```')
			md.push('')
		}
		json.examples = [...wins, ...losses]
	}

	md.push('## Versions')
	md.push('')
	md.push('| tool | version |\n|---|---|')
	for (const [t, v] of Object.entries(json.versions)) md.push(`| ${t} | ${v} |`)
	md.push('')
	if (a.extras?.notRun) {
		md.push('## Not run')
		md.push('')
		for (const [k, v] of Object.entries(a.extras.notRun)) md.push(`- ${k}: ${v}`)
		md.push('')
	}
	if (!suppressOurs && headline.length) {
		const sm = ['## Summary', '', 'Headline per suite: ours against the best competitor that ran on the whole suite (and, where the flagship LLMs ran only on a seeded subset, against the best tool on that subset). CIs are 95% bootstrap intervals; the difference is a paired bootstrap over the same tables (1,000 resamples). Suite 6 was not run (see "Not run").', '']
		sm.push('| suite | metric | n | ours [95% CI] | best competitor [95% CI] | ours − best [95% CI], p | result |\n|---|---|---:|---:|---:|---:|---|')
		sm.push(...headline, '')
		sm.push('Where we lose (every place in this report where some competitor beats ours: suite headlines and subsets, categories and slices with at least 5 / 3 tables and a margin over 0.02, records and header paths on suite 5, layout detection, median latency):', '')
		sm.push(...(lose.length ? lose.map((x) => `- ${x}`) : ['- nowhere']), '')
		md.splice(summaryAt, 0, ...sm)
		json.summary = { headline, lose }
	}
	writeFileSync(`${a.out}.md`, md.join('\n'))
	writeFileSync(`${a.out}.json`, JSON.stringify(json, null, 1))
}

const pdfMedianPage = () => {
	const ps = readJsonl<any>('data/test/pdf-jury.jsonl').map((r) => Number((typeof r.pdf === 'string' ? JSON.parse(r.pdf) : r.pdf)?.page)).filter((x) => x > 0)
	return quantile(ps, 0.5)
}
const CLEAN_PDF = {
	dir: 'data/bench/pdf/pdf-jury-latency',
	label: "pdf-tools' clean latency pass on all 200 suite-4 tables (09:35–09:50 local, idle machine, load 1.5–2.0, one tool at a time, 1 worker, warmed up, 10 s timeout; data/bench/pdf/pdf-jury-latency/, reports/notes-pdf-tools.md \"Clean latency pass\")",
	short: 'clean pass (idle, 1 worker)',
}
const pv = (p: number) => (p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`)
const pbText = (pb: { diff: number; ci: number[]; p: number }) => `${pb.diff >= 0 ? '+' : ''}${pb.diff.toFixed(3)} [${pb.ci[0].toFixed(3)}, ${pb.ci[1].toFixed(3)}], ${pv(pb.p)}`
const verdict = (pb: { diff: number; p: number }, who: string, where: string) =>
	pb.diff < 0 ? `**We lose to ${who} ${where}${pb.p < 0.05 ? ' (significant)' : ' (not significant)'}.**` : pb.p < 0.05 ? 'We win (significant).' : 'We are ahead, not significant.'

function pickExamples(suite: string, res: SuiteResult, best: string) {
	const ours = new Map(res.tools.ours.rows.filter((r) => r.goldKind === 'data').map((r) => [r.id, r]))
	const comp = new Map(res.tools[best].rows.map((r) => [r.id, r]))
	const d = [...ours.values()].filter((r) => comp.has(r.id)).map((r) => ({ id: r.id, category: r.category, o: r.f1, c: comp.get(r.id)!.f1, h: sha(r.id, 8) }))
	const wins = d.filter((x) => x.o > x.c).sort((x, y) => y.o - y.c - (x.o - x.c) || (x.h < y.h ? -1 : 1)).slice(0, 5)
	const losses = d.filter((x) => x.o < x.c).sort((x, y) => x.o - x.c - (y.o - y.c) || (x.h < y.h ? -1 : 1)).slice(0, 5)
	const ids = [...wins, ...losses].map((x) => x.id)
	const oursOut = collectOurs(suite)
	const compOut = HTML_TOOLS.includes(best) ? collectHtmlTool(best, ids) : LLMS.includes(best) ? collectLlm(best, ids, suite === 'pdf' ? 'pdf' : 'html') : collectPdfTool(suite, best)
	const gold = new Map(readJsonl<Gold>(`${GOLD_DIR}/${suite}.jsonl`).map((g) => [g.id, g]))
	const pdfGrids = suite === 'pdf' ? new Map([...readJsonl('data/test/pdf-jury-night1.jsonl'), ...readJsonl('data/test/pdf-jury.jsonl')].map((r: any) => [r.id, (typeof r.grid === 'string' ? JSON.parse(r.grid) : r.grid) as Grid])) : null
	// one line per record (path › path = value; the stub cell marked *), first 5 records
	const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
	const show = (recs: any[] | undefined) => {
		const r = recs ?? []
		if (!r.length) return '(no records)'
		const line = (rec: any) => cut((Array.isArray(rec) ? rec : []).map((c: any) => `${c.stub ? '*' : ''}${(c.path ?? []).map((p: string) => cut(String(p), 30)).join(' › ') || '·'} = ${cut(String(c.value ?? ''), 30)}`).join(' | '), 400)
		return r.slice(0, 5).map(line).join('\n') + (r.length > 5 ? `\n… ${r.length - 5} more records (${r.length} in all)` : '')
	}
	return [...wins.map((x) => ({ ...x, win: true })), ...losses.map((x) => ({ ...x, win: false }))].map((x) => {
		const g = gold.get(x.id)
		const grid = g?.html ? parseTables(g.html).find((t) => t.depth === 0) : pdfGrids?.get(x.id)
		return { suite, id: x.id, category: x.category, win: x.win, oursF1: x.o, compF1: x.c, competitor: best, table: grid ? renderGrid(grid, { maxRows: 15, maxCell: 24 }) : '(no grid)', gold: show(g?.records as any[]), ours: show(oursOut.get(x.id)?.records), comp: show(compOut.get(x.id)?.records) }
	})
}
