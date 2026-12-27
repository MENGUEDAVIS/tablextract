import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { eachJsonl } from './run-port.ts'

// Which table ids a re-export changed: an id whose grid differs in any way (shape, texts, spans, styles) or that is gone
// is "changed"; an id only in the new export is "new". Streams both sides (the exports are GBs).
//   node pipeline/pdf/grid-diff.ts --pair <old.jsonl> <new.jsonl> [--pair …] --changed <out.txt> --new <out.txt>

const argv = process.argv.slice(2)
const pairs: [string, string][] = []
let changedOut = ''
let newOut = ''
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === '--pair') pairs.push([argv[++i], argv[++i]])
	else if (argv[i] === '--changed') changedOut = argv[++i]
	else if (argv[i] === '--new') newOut = argv[++i]
}
if (!pairs.length || !changedOut || !newOut) throw new Error('usage: grid-diff.ts --pair <old> <new> … --changed <out> --new <out>')

const gridHash = (grid: unknown) => createHash('md5').update(JSON.stringify(grid)).digest('hex')
const changed: string[] = []
const added: string[] = []
for (const [oldPath, newPath] of pairs) {
	const old = new Map<string, string>()
	eachJsonl(oldPath, (r: any) => old.set(r.id, gridHash(r.grid)))
	const seen = new Set<string>()
	let tables = 0
	let same = 0
	let nChanged = 0
	let nNew = 0
	eachJsonl(newPath, (r: any) => {
		tables++
		seen.add(r.id)
		const before = old.get(r.id)
		if (before === undefined) {
			added.push(r.id)
			nNew++
		} else if (before !== gridHash(r.grid)) {
			changed.push(r.id)
			nChanged++
		} else same++
	})
	let gone = 0
	for (const id of old.keys())
		if (!seen.has(id)) {
			changed.push(id)
			gone++
		}
	console.log(JSON.stringify({ oldFile: oldPath, newFile: newPath, oldTables: old.size, newTables: tables, unchanged: same, changed: nChanged, gone, new: nNew }))
}
writeFileSync(changedOut, changed.map((id) => id + '\n').join(''))
writeFileSync(newOut, added.map((id) => id + '\n').join(''))
