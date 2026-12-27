import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseNumber } from '../src/features.ts'

test('parseNumber: US, European and accounting formats', () => {
	const cases: [string, number | null][] = [
		['1,234', 1234], ['1,234.56', 1234.56], ['(1,234)', -1234], ['$ 30,306', 30306], ['−3.81', -3.81], ['+7.11', 7.11], ['12.5%', 12.5],
		['860 324', 860324], ['1\u00a0234\u00a0567', 1234567], ["1'234.5", 1234.5], ['51,4', 51.4], ['1.234.567', 1234567], ['1.234,56', 1234.56], ['€ 1.234,56', 1234.56],
		['2019', null], ['—', null], ['abc', null], ['1,2,3', null],
	]
	for (const [s, v] of cases) assert.equal(parseNumber(s), v, s)
})

test('pdf and wrapped-line features', async () => {
	const { rowFeatures, colFeatures, tableFeatures, ROW_FEATURES, COL_FEATURES, TABLE_FEATURES } = await import('../src/features.ts')
	const { parseTables } = await import('../src/html.ts')
	const html = parseTables('<table><tr><td>Item</td><td>2024</td></tr><tr><td>Revenue from contracts</td><td>1,234</td></tr><tr><td>with customers</td><td></td></tr></table>')[0]
	const pdf = { ...html, source: 'pdf' as const }
	const at = (name: string) => ROW_FEATURES.indexOf(name)
	const rf = rowFeatures(pdf)
	assert.equal(rf[0].length, ROW_FEATURES.length)
	assert.equal(colFeatures(pdf)[0].length, COL_FEATURES.length)
	assert.equal(tableFeatures(pdf).length, TABLE_FEATURES.length)
	assert.equal(rf[2][at('isPdf')], 1)
	assert.equal(rowFeatures(html)[2][at('isPdf')], 0)
	assert.equal(rf[2][at('contLower')], 1)
	assert.equal(rf[1][at('contLower')], 0)
	assert.equal(rf[2][at('contFewer')], 1)
	assert.equal(rf[2][at('contTextUnderNums')], 1)
	assert.equal(tableFeatures(pdf)[TABLE_FEATURES.indexOf('t_pdf')], 1)
	assert.equal(colFeatures(pdf)[0][COL_FEATURES.indexOf('isPdf')], 1)
})

test('parseNumber: trailing minus, CR/DR, arrows, scientific notation, magnitudes (H2)', async () => {
	const { parseNumber } = await import('../src/features.ts')
	const cases: [string, number | null][] = [
		['1.234,56-', -1234.56], ['1,234-', -1234], ['1,234 CR', 1234], ['1,234 DR', -1234], ['1,234CR', 1234],
		['\u25b2 3.2%', 3.2], ['\u25bc 1.5', -1.5], ['3.2\u25bc', -3.2], ['-1.5 \u25bc', -1.5],
		['1.2e-5', 1.2e-5], ['1.2E+05', 120000], ['1.2\u00d710\u207b\u2075', 1.2e-5], ['1.2 x 10^-5', 1.2e-5],
		['1.2bn', 1.2e9], ['$1.2 billion', 1.2e9], ['3 mio', 3e6], ['\u20ac2m', 2e6], ['$3.4k', 3400],
		// not summable: pairs, ranges, distances, year spans, multiples
		['12.3 \u00b1 0.4', null], ['12.3 (10.1\u201314.5)', null], ['10\u201320', null], ['1500 m', null], ['2001-', null], ['2.5x', null],
	]
	for (const [s, v] of cases) assert.equal(parseNumber(s), v, s)
})

test('cellType: pairs and ranges are numeric, check marks and yes/no are bool, age bands stay text (H2)', async () => {
	const { cellType, legacyType } = await import('../src/features.ts')
	for (const s of ['12.3 \u00b1 0.4', '12.3 (10.1\u201314.5)', '0.45 (0.12)', '8,215,000 (32.4%)', '10\u201320', '10 \u2014 20', '1.2e-5', '1.2\u00d710\u207b\u2075', '1.2bn', '\u20ac2m', '1,234 DR', '\u25b2 3.2%']) assert.equal(cellType(s), 'num', s)
	for (const s of ['\u2713', '\u2714', '\u2717', '\u2718', '\u25cf', '\u25cb', 'Yes', 'no', 'Ja', 'Oui', '\u0414\u0430', '\u662f', '\uc608']) assert.equal(cellType(s), 'bool', s)
	assert.equal(legacyType('\u2713'), 'text')
	for (const s of ['20 to 24', 'Credit', 'x']) assert.notEqual(cellType(s), 'num', s)
	assert.equal(cellType('x'), 'nullish')
})

test('boolFrac: row and column share of check-mark cells; other type fractions unchanged (H2)', async () => {
	const { rowFeatures, colFeatures, ROW_FEATURES, COL_FEATURES } = await import('../src/features.ts')
	const { parseTables } = await import('../src/html.ts')
	const g = parseTables('<table><tr><th>Feature</th><th>A</th><th>B</th></tr><tr><td>Search</td><td>\u2713</td><td>\u2717</td></tr><tr><td>Export</td><td>\u2713</td><td>12</td></tr></table>')[0]
	const rf = rowFeatures(g), cf = colFeatures(g)
	assert.equal(rf[1][ROW_FEATURES.indexOf('boolFrac')], 2 / 3)
	assert.equal(rf[1][ROW_FEATURES.indexOf('textFrac')], 1)
	assert.equal(rf[0][ROW_FEATURES.indexOf('boolFrac')], 0)
	// body rows start at row 0 here (short table), so the header cells count too
	assert.equal(cf[1][COL_FEATURES.indexOf('boolFrac')], 2 / 3)
	assert.equal(cf[2][COL_FEATURES.indexOf('boolFrac')], 1 / 3)
	assert.equal(cf[0][COL_FEATURES.indexOf('boolFrac')], 0)
})

test('multilingual total, note, unit and header words; CJK and RTL (H2)', async () => {
	const { EXPLICIT_TOTAL, rowFeatures, ROW_FEATURES } = await import('../src/features.ts')
	const { parseTables } = await import('../src/html.ts')
	const totals = ['Gesamt', 'Summe Aktiva', 'Insgesamt', 'Umsatz gesamt', 'Totale', 'Totaal', 'Totalt', 'Aktiver i alt', 'Varat yhteens\u00e4', 'Aktywa razem', 'Og\u00f3\u0142em', 'Celkem', '\u0418\u0442\u043e\u0433\u043e', '\u0418\u0422\u041e\u0413\u041e:', '\u0412\u0441\u0435\u0433\u043e', '\u0412\u0441\u044c\u043e\u0433\u043e', 'Toplam', 'Genel toplam', '\u0627\u0644\u0625\u062c\u0645\u0627\u0644\u064a', '\u0625\u062c\u0645\u0627\u0644\u064a \u0627\u0644\u0623\u0635\u0648\u0644', '\u05e1\u05d4\u05f4\u05db', '\u05e1\u05d4"\u05db \u05e0\u05db\u05e1\u05d9\u05dd', '\u5408\u8a08', '\u8cc7\u7523\u5408\u8a08', '\u603b\u8ba1', '\u8d44\u4ea7\u603b\u8ba1', '\ud569\uacc4', '\uc790\uc0b0\ucd1d\uacc4', '\u0915\u0941\u0932', 'Moyenne', 'Durchschnitt', '\u5e73\u5747', 'Total', 'Subtotal', 'Average age']
	for (const s of totals) assert.ok(EXPLICIT_TOTAL.test(s), s)
	for (const s of ['Totalitarian', 'Gesamtschule Nord', 'Summer', 'Ensemble cast', 'Media type', '\u8a08\u753b', '\u8a2d\u8a08', 'Somalia', 'Network']) assert.ok(!EXPLICIT_TOTAL.test(s), s)
	const row = (html: string, f: string) => rowFeatures(parseTables(`<table><tr><td>${html}</td><td>1</td></tr><tr><td>a</td><td>2</td></tr></table>`)[0])[0][ROW_FEATURES.indexOf(f)]
	for (const s of ['Quelle: Destatis', 'Fuente: INE', 'Anmerkung: vorl\u00e4ufig', '\u0418\u0441\u0442\u043e\u0447\u043d\u0438\u043a: \u0420\u043e\u0441\u0441\u0442\u0430\u0442', 'Not: tahmini', '\u6ce8\uff1a\u7a0e\u8fbc', '\u51fa\u5178\uff1a\u7dcf\u52d9\u7701', '\u203b \u901f\u5831\u5024', '\u05de\u05e7\u05d5\u05e8: \u05d4\u05dc\u05de"\u05e1', '\u0627\u0644\u0645\u0635\u062f\u0631: \u0627\u0644\u0628\u0646\u0643']) assert.equal(row(s, 'noteWord'), 1, s)
	for (const s of ['Not applicable', 'Notation', '\u6ce8\u76ee\u306e\u9280\u67c4']) assert.equal(row(s, 'noteWord'), 0, s)
	for (const s of ['Gesamt', 'Totaal', '\u0418\u0442\u043e\u0433\u043e', '\u5408\u8a08']) assert.equal(row(s, 'totalWord'), 1, s)
	for (const s of ['in Tausend EUR', 'Mio. \u20ac', 'en millions d\u2019euros', '\u0442\u044b\u0441. \u0440\u0443\u0431.', '\u5358\u4f4d\uff1a\u767e\u4e07\u5186', '\u91d1\u989d\uff08\u5143\uff09', '\ub2e8\uc704: \ubc31\ub9cc\uc6d0']) assert.equal(row(s, 'unitWord'), 1, s)
	for (const s of ['Jahr', 'Ann\u00e9e', 'A\u00f1o', '\u0413\u043e\u0434', '\u5e74\u5ea6', '\u0627\u0644\u0633\u0646\u0629', '\u05e9\u05e0\u05d4', '\uc5f0\ub3c4', '\u0935\u0930\u094d\u0937']) assert.equal(row(s, 'headerWordFrac'), 0.5, s)
})

test('wrapped-line and caption features: gapRatio, contJoin, captionLike (T7)', async () => {
	const { rowFeatures, ROW_FEATURES } = await import('../src/features.ts')
	const { parseTables } = await import('../src/html.ts')
	const g = parseTables('<table><tr><td>TABLE 1. Dosage</td><td></td></tr><tr><td>Assist insurance companies</td><td>1 to many</td></tr><tr><td>in identifying insured</td><td></td></tr><tr><td>Establish fact of death to</td><td>Selected</td></tr><tr><td>terminate payments or</td><td>deaths</td></tr></table>')[0]
	const pdf = { ...g, source: 'pdf' as const, cells: g.cells.map((c) => ({ ...c, style: { ...c.style, gapAbove: [0, 1.1, 0.2, 1.2, 0.2][c.row] } })) }
	const at = (rows: number[][], f: string) => rows.map((x) => x[ROW_FEATURES.indexOf(f)])
	const f = rowFeatures(pdf), h = rowFeatures(g)
	assert.deepEqual(at(f, 'gapRatio').map((x) => Math.round(x * 100) / 100), [0, 0.92, 0.17, 1, 0.17])
	assert.deepEqual(at(h, 'gapRatio'), [-1, -1, -1, -1, -1])
	assert.deepEqual(at(f, 'contJoin'), [0, 0, 1, 0, 1])
	assert.deepEqual(at(f, 'captionLike'), [1, 0, 0, 0, 0])
	const cap = (s: string) => rowFeatures(parseTables(`<table><tr><td>${s}</td></tr><tr><td>1</td></tr></table>`)[0])[0][ROW_FEATURES.indexOf('captionLike')]
	for (const s of ['Table 5:', 'TABLE 1.', 'Exhibit 3 \u2013 Revenue', 'Tabelle 2', '\u8868 1', 'Table A-1.']) assert.equal(cap(s), 1, s)
	for (const s of ['Tablespoons', 'Schedule', 'Figures in millions', 'Tables in this report', 'Table in A']) assert.equal(cap(s), 0, s)
})

test('parseNumber arrow and currency trimming preserves supported forms', () => {
	for (const [text, value] of [[' ▲ 3.2 ', 3.2], ['3.2 ▼ ', -3.2], [' € $ (1,234)% ', 1234], ['+$ 7 ', 7]] as [string, number][]) assert.equal(parseNumber(text), value, text)
})

test('parseNumber trims all JavaScript whitespace around accounting values', () => {
	assert.equal(parseNumber('\t(\u2009123\u2009)\n'), -123)
})
