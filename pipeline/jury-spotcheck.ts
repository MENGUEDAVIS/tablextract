import { readFileSync, writeFileSync } from 'node:fs'
import { renderGrid } from '../src/render.ts'
import { gridOf } from './label.ts'
import { JURY } from './jury.ts'

// E1: reports/jury-spotcheck.md, the 10 HTML and 10 PDF test tables with the most jury disagreement (share of rows/cols
// not agreed), each rendered with every juror's row roles side by side, for a human to look at.
// node pipeline/jury-spotcheck.ts

const slug = (m: string) => m.replace(/^.*\//, '').replace(/[^a-z0-9.]+/gi, '-')
const raw = JURY.map((m) => new Map(readFileSync(`data/labels/jury-${slug(m)}.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => { const x = JSON.parse(l); return [x.id, x] })))
const md: string[] = ['# Jury spot check (E1)', '', `Jurors: ${JURY.join(', ')}. Rows marked \`!!\` are the ones the jury did not agree on (unscored).`, '']
for (const [title, jury, cands] of [['HTML', 'data/test/jury-agreement.json', 'data/test/candidates.jsonl'], ['PDF', 'data/test/pdf-jury-night1-agreement.json', 'data/test/pdf-candidates.jsonl']]) {
	const top = JSON.parse(readFileSync(jury, 'utf8')).mostDisagreed.slice(0, 10)
	const recs = new Map(readFileSync(cands, 'utf8').split('\n').filter(Boolean).map((l) => { const r = JSON.parse(l); return [r.id, r] }))
	md.push(`## ${title}`, '')
	for (const t of top) {
		const rec = recs.get(t.id)
		const grid = gridOf(rec)!
		const ls = raw.map((m) => m.get(t.id)?.labels)
		md.push(`### ${t.id} (${rec.category}, ${t.disagree} disagreements in ${t.rows} rows)`, '', rec.url ? `Source: ${rec.url}${rec.pdf ? ` page ${rec.pdf.page}` : ''}` : '', '')
		md.push(`Kind: ${ls.map((l) => l?.kind).join(' / ')}; orientation: ${ls.map((l) => l?.orientation).join(' / ')}; columns: ${ls.map((l) => (l?.cols ?? []).map((c: any) => c.role).join(',')).join(' / ')}`, '', '```')
		const lines = renderGrid(grid, { maxRows: 80 }).split('\n')
		for (const line of lines) {
			const m = /^r(\d+):/.exec(line)
			if (!m) { md.push(line.slice(0, 200)); continue }
			const r = Number(m[1])
			const roles = ls.map((l) => l?.rows?.find((x: any) => x.r === r)?.role ?? '-')
			const agree = roles.every((x) => x === roles[0])
			md.push(`${agree ? '  ' : '!!'} ${roles.map((x) => x.padEnd(8)).join(' ')} ${line.slice(0, 160)}`)
		}
		md.push('```', '')
	}
}
writeFileSync('reports/jury-spotcheck.md', md.join('\n') + '\n')
console.log('wrote reports/jury-spotcheck.md')
