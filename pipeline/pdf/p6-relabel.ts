import { createReadStream, existsSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { createHash } from 'node:crypto'

// After the parser fixes (p6) every real-PDF grid that changed loses its LLM labels: labels are tied to a grid.
// 1. Moves the raw labeller answers and tie-break answers of changed ids to data/labels/pre-p6-<name>.jsonl.
// 2. Writes data/select/p6-relabel-ids.txt: changed ids that were labelled before + new ids (val: all, train: <= 1 per PDF).
// Test-split tables are never sent to the open labellers.
// node pipeline/pdf/p6-relabel.ts --tables data/raw/realpdf.jsonl

const args = Object.fromEntries(process.argv.slice(2).reduce<[string, string][]>((acc, a, i, xs) => (a.startsWith('--') ? [...acc, [a.slice(2), xs[i + 1]]] : acc), []))
const ids = (p: string) => new Set(readFileSync(p, 'utf8').split('\n').filter(Boolean))
const changed = ids('data/select/p6-changed-ids.txt')
const fresh = ids('data/select/p6-new-ids.txt')
const relabel = new Set<string>()
for (const name of ['gptoss', 'qwen', 'tiebreak']) {
	const p = `data/labels/${name}.jsonl`
	if (!existsSync(p)) continue
	const keep: string[] = [], old: string[] = []
	for (const l of readFileSync(p, 'utf8').split('\n')) {
		if (!l) continue
		const id = /"id":"([^"]+)"/.exec(l)![1]
		if (changed.has(id)) { old.push(l); if (name !== 'tiebreak') relabel.add(id) } else keep.push(l)
	}
	if (old.length) appendFileSync(`data/labels/pre-p6-${name}.jsonl`, old.join('\n') + '\n')
	writeFileSync(p + '.tmp', keep.join('\n') + '\n')
	renameSync(p + '.tmp', p)
	console.log(`${name}: moved ${old.length} answers of changed grids`)
}
const h = (s: string) => createHash('sha1').update(s).digest('hex')
const perPdf = new Map<string, string[]>()
const split = new Map<string, string>()
for await (const line of createInterface({ input: createReadStream(args.tables ?? 'data/raw/realpdf.jsonl') })) {
	if (!line) continue
	const id = /"id":"([^"]+)"/.exec(line)![1]
	if (!fresh.has(id) && !relabel.has(id)) continue
	const s = /"split":"(train|val|test)"/.exec(line)![1]
	split.set(id, s)
	if (s === 'test') { relabel.delete(id); continue }
	if (!fresh.has(id)) continue
	if (s === 'val') relabel.add(id)
	else { const f = id.split('-')[1]; (perPdf.get(f) ?? perPdf.set(f, []).get(f)!).push(id) }
}
for (const xs of perPdf.values()) relabel.add(xs.sort((a, b) => h(a).localeCompare(h(b)))[0])
// ids that no longer exist in the new export (disappeared tables) cannot be labelled
const out = [...relabel].filter((id) => split.has(id))
writeFileSync('data/select/p6-relabel-ids.txt', out.join('\n') + '\n')
console.log(JSON.stringify({ changed: changed.size, fresh: fresh.size, relabel: out.length, val: out.filter((id) => split.get(id) === 'val').length }))
