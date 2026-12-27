import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { assemble, toCanonical } from '../src/assemble.ts'
import type { Canonical, Entry } from '../src/assemble.ts'
import { goldCanonical, gridOf, resolveGold } from '../src/eval/gold.ts'
import { aggregate, normText, pathSimilarity, roleScores, scoreSuite, scoreTable } from '../src/eval/score.ts'
import type { TableRecord } from '../src/types.ts'

// 20 hand-picked val tables (varied categories, a layout table, rows orientation, sections, spacers, multi-level headers)
const fixtures = readFileSync(new URL('./fixtures/score/val-tables.jsonl', import.meta.url), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TableRecord)

const canon = (id: string, records: Entry[][], extra: Partial<Canonical> = {}): Canonical => ({ id, tool: 't', records, error: null, ...extra })

test('fixture: 20 val tables', () => {
	assert.equal(fixtures.length, 20)
	assert.ok(fixtures.every((r) => r.split === 'val'))
})

test('round trip: gold labels -> assemble -> canonical scored against itself is F1 1 on every table', () => {
	const gold = fixtures.map((r) => goldCanonical(r)!)
	const res = scoreSuite(gold, new Map(gold.map((g) => [g.id, structuredClone(g)])), 'category')
	for (const t of res.tables) assert.equal(t.f1, 1, t.id)
	assert.equal(res.all.exact, 1)
	assert.equal(res.all.micro.f1, 1)
	assert.ok(res.all.micro.f1 === 1 && gold.reduce((s, g) => s + g.records.length, 0) > 200)
})

// The LLM baselines' converter (pipeline/baselines/llm.ts): record paths -> _section entries, keys split on " > ", no stub flags.
const llmStyle = (rec: TableRecord): Canonical => {
	const t = assemble(gridOf(rec)!, resolveGold(rec.labels!, gridOf(rec)!))
	const records: Entry[][] = []
	if (t.kind === 'data')
		for (const r of t.records) {
			if (r.unscored) continue
			const e: Entry[] = r.path.map((s) => ({ path: ['_section'], value: s }))
			for (const [k, v] of Object.entries(r.cells)) e.push({ path: k === '' ? [] : k.split(' > '), value: v })
			records.push(e)
		}
	return canon(rec.id, records)
}

test('our JSON read back by the competitor converters scores F1 1 against gold', () => {
	for (const rec of fixtures) assert.equal(scoreTable(goldCanonical(rec)!, llmStyle(rec)).f1, 1, rec.id)
})

test('normalisation: NFKC, case, whitespace, minus and hyphen', () => {
	assert.equal(normText('  \uFF21bc\u00a0 \u2212 5\u2009% '), 'abc - 5 %')
	assert.equal(normText('\u2013'), normText('-'))
	const gold = canon('a', [[{ path: ['Change'], value: '\u221212.5' }]])
	assert.equal(scoreTable(gold, canon('a', [[{ path: ['CHANGE'], value: '-12.5' }]])).f1, 1)
})

test('column paths match on token overlap', () => {
	assert.ok(pathSimilarity(['Biden/Harris', 'Votes'], ['Biden/Harris Votes']) === 1)
	assert.ok(pathSimilarity(['Biden/Harris', 'Votes'], ['Votes']) >= 0.5)
	assert.ok(pathSimilarity(['2017'], ['2016']) < 0.5)
	assert.ok(pathSimilarity(['Votes'], []) < 0.5)
	assert.equal(pathSimilarity([], ['anything']), 1)
	assert.equal(pathSimilarity(['_section'], ['Region']), 1)
	// the best-matching column wins when the same value appears twice
	const gold = canon('a', [[{ path: [], value: 'Ann', stub: true }, { path: ['2017'], value: '5' }, { path: ['2016'], value: '5' }]])
	assert.equal(scoreTable(gold, canon('a', [[{ path: ['Name'], value: 'Ann' }, { path: ['2016'], value: '5' }, { path: ['2017'], value: '5' }]])).f1, 1)
})

test('a value counts only if the same predicted record holds the row labels', () => {
	const gold = canon('a', [
		[{ path: ['_section'], value: 'Net sales' }, { path: [], value: 'Products', stub: true }, { path: ['2024'], value: '$294,866' }],
	])
	// no section propagation: the section sits in a record of its own
	const flat = canon('a', [[{ path: [], value: 'Net sales' }], [{ path: [], value: 'Products' }, { path: ['2024'], value: '$294,866' }]])
	const s = scoreTable(gold, flat)
	assert.equal(s.tp, 0)
	assert.equal(s.f1, 0)
	// section as an ordinary column of the record is fine
	const withSection = canon('a', [[{ path: ['Segment'], value: 'Net sales' }, { path: [], value: 'Products' }, { path: ['2024'], value: '$294,866' }]])
	assert.equal(scoreTable(gold, withSection).f1, 1)
	// values must sit under a matching column
	const wrongCol = canon('a', [[{ path: ['_section'], value: 'Net sales' }, { path: [], value: 'Products' }, { path: ['2023'], value: '$294,866' }]])
	assert.equal(scoreTable(gold, wrongCol).tp, 2)
})

test('matching is one-to-one: repeated predicted values cost precision', () => {
	const gold = canon('a', [[{ path: ['A'], value: 'x' }]])
	const s = scoreTable(gold, canon('a', [[{ path: ['A'], value: 'x' }], [{ path: ['A'], value: 'x' }]]))
	assert.equal(s.recall, 1)
	assert.equal(s.precision, 0.5)
	assert.equal(s.exact, false)
})

test('crashes and missing predictions score 0; layout gold with empty prediction is exact', () => {
	const gold = canon('a', [[{ path: ['A'], value: 'x' }]])
	assert.equal(scoreTable(gold, { ...canon('a', []), error: 'timeout after 10s' }).crash, true)
	assert.equal(scoreTable(gold, undefined).f1, 0)
	const layout = canon('l', [])
	assert.equal(scoreTable(layout, canon('l', [])).exact, true)
	assert.equal(scoreTable(layout, canon('l', [[{ path: [], value: 'Home' }]])).f1, 0)
	assert.equal(scoreTable(layout, { ...canon('l', []), error: 'boom' }).f1, 0)
})

test('predictions matching unscored gold rows are neither right nor wrong', () => {
	const gold = canon('a', [[{ path: [], value: 'A', stub: true }, { path: ['v'], value: '1' }]], { ignore: [[{ path: [], value: 'B', stub: true }, { path: ['v'], value: '2' }]] })
	const s = scoreTable(gold, canon('a', [[{ path: [], value: 'A' }, { path: ['v'], value: '1' }], [{ path: [], value: 'B' }, { path: ['v'], value: '2' }]]))
	assert.equal(s.nPred, 2)
	assert.equal(s.f1, 1)
})

test('suite aggregates: micro, macro, exact, crash, latency percentiles', () => {
	const gold = [canon('a', [[{ path: ['A'], value: 'x' }, { path: ['B'], value: 'y' }]], { category: 'c1' }), canon('b', [[{ path: ['A'], value: 'z' }]], { category: 'c2' })]
	const pred = new Map([
		['a', canon('a', [[{ path: ['A'], value: 'x' }]], { ms: 10 })],
		['b', { ...canon('b', []), error: 'crash', ms: 30 }],
	])
	const r = scoreSuite(gold, pred, 'category')
	assert.equal(r.all.n, 2)
	assert.equal(r.all.micro.precision, 1)
	assert.equal(r.all.micro.recall, 1 / 3)
	assert.equal(r.all.macro.f1, (2 / 3 + 0) / 2)
	assert.equal(r.all.crash, 0.5)
	assert.equal(r.all.exact, 0)
	assert.deepEqual(r.all.latencyMs, { median: 20, p95: 29, p99: 29.8 })
	assert.deepEqual(Object.keys(r.by!), ['c1', 'c2'])
	assert.equal(aggregate([]).n, 0)
})

test('role scores: macro F1 over gold classes, gold nulls skipped, layout tables excluded', () => {
	const gold = new Map([
		['a', { kind: 'data', rows: [{ role: 'header' }, { role: 'data' }, { role: 'data' }, { role: null }], cols: [{ role: 'stub' }, { role: 'data' }] }],
		['l', { kind: 'layout', rows: [{ role: 'data' }], cols: [{ role: 'data' }] }],
	] as const as any)
	const pred = new Map([['a', { rows: [{ role: 'header' }, { role: 'data' }, { role: 'total' }, { role: 'data' }], cols: [{ role: 'stub' }, { role: 'data' }] }]] as any)
	const s = roleScores(gold, pred)
	assert.equal(s.tables, 1)
	assert.equal(s.rows.n, 3)
	assert.equal(s.rows.perClass.header.f1, 1)
	assert.equal(s.rows.perClass.data.recall, 0.5)
	assert.equal(s.rows.macroF1, (1 + 2 / 3) / 2)
	assert.equal(s.cols.macroF1, 1)
})

test('toCanonical output of a predicted table scores against gold', () => {
	const rec = fixtures.find((r) => r.labels?.kind === 'data' && r.labels.orientation !== 'rows')!
	const gold = goldCanonical(rec)!
	const pred = toCanonical(assemble(gridOf(rec)!, { ...resolveGold(rec.labels!), cols: rec.labels!.cols.map(() => ({ role: 'data' as const })) }), rec.id, 'x')
	const s = scoreTable(gold, pred)
	assert.ok(s.recall > 0.5 && s.recall <= 1)
})

test('gold: null roles in the header block become header rows, null columns become spacer or data by content', () => {
	const g = gridOf({ html: `<table><tr><th></th><th colspan=2>2017</th></tr><tr><th></th><th colspan=2>(in thousands)</th></tr><tr><td>Cash</td><td>$</td><td>5</td></tr><tr><td>Debt</td><td></td><td>7</td></tr></table>` } as TableRecord)!
	const l = resolveGold({ kind: 'data', orientation: 'columns', rows: [{ role: 'header', level: 0 }, { role: null, level: 0 }, { role: 'data', level: 0 }, { role: null, level: 0 }], cols: [{ role: 'stub' }, { role: null }, { role: null }] }, g)
	assert.deepEqual(l.rows.map((r) => [r.role, r.level]), [['header', 0], ['header', 1], ['data', 0], [null, 0]])
	assert.deepEqual(l.cols.map((c) => c.role), ['stub', 'spacer', 'data'])
	const c = toCanonical(assemble(g, l), 'x', 'gold')
	assert.deepEqual(c.records, [[{ path: [], value: 'Cash', stub: true }, { path: ['2017', '(in thousands)'], value: '$5' }]])
	assert.equal(c.ignore?.length, 1)
	// a null row after the header that looks like data stays unscored
	const d = gridOf({ html: `<table><tr><th>Budget</th><th>2020</th></tr><tr><td>Revenue</td><td>A$64.99 m</td></tr><tr><td>Balance</td><td>A$8.38 m</td></tr></table>` } as TableRecord)!
	const ld = resolveGold({ kind: 'data', orientation: 'columns', rows: [{ role: 'header', level: 0 }, { role: null, level: 0 }, { role: 'data', level: 0 }], cols: [{ role: 'stub' }, { role: 'data' }] }, d)
	assert.deepEqual(ld.rows.map((r) => r.role), ['header', null, 'data'])
})

test('rows-orientation tables are also scored transposed (key-value rows read as records count)', () => {
	const g = gridOf({ html: `<table><tr><th>Spec</th><th>Model A</th><th>Model B</th></tr><tr><td>Weight</td><td>171 g</td><td>170 g</td></tr><tr><td>Colour</td><td>red</td><td>blue</td></tr></table>` } as TableRecord)!
	const gold = toCanonical(assemble(g, { kind: 'data', orientation: 'rows', rows: [{ role: 'header', level: 0 }, { role: 'data', level: 0 }, { role: 'data', level: 0 }], cols: [{ role: 'stub' }, { role: 'data' }, { role: 'data' }] }), 'kv', 'gold')
	assert.equal(gold.orientation, 'rows')
	// a tool that reads it as ordinary rows
	const rowsAsRecords = canon('kv', [
		[{ path: ['Spec'], value: 'Weight' }, { path: ['Model A'], value: '171 g' }, { path: ['Model B'], value: '170 g' }],
		[{ path: ['Spec'], value: 'Colour' }, { path: ['Model A'], value: 'red' }, { path: ['Model B'], value: 'blue' }],
	])
	assert.equal(scoreTable(gold, rowsAsRecords).f1, 1)
	assert.equal(scoreTable(gold, structuredClone(gold)).f1, 1)
	// and a rows-orientation prediction of a columns gold table: every value is found; the stub column's own header
	// ("Spec") is not represented in rows form, so the attribute names miss their column path
	const colsGold = canon('kv', [[{ path: ['Spec'], value: 'Weight', stub: true }, { path: ['Model A'], value: '171 g' }, { path: ['Model B'], value: '170 g' }], [{ path: ['Spec'], value: 'Colour', stub: true }, { path: ['Model A'], value: 'red' }, { path: ['Model B'], value: 'blue' }]])
	assert.equal(scoreTable(colsGold, { ...gold, tool: 'ours' }).tp, 6 - 2)
})
