import { createReadStream, renameSync, writeFileSync, appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { relabel, type TruthRecord } from './truth-record.ts'
import { jsonLine } from '../lib.ts'

// Recompute structure scores and labels of annotated-PDF records from their stored grid + truth (after a change to
// align-truth.ts or src/rules.ts), without re-parsing the PDFs. Rewrites the files in place.
//   node pipeline/pdf/relabel-truth.ts data/raw/fintabnet.jsonl [data/raw/icdar2013.jsonl ...]

for (const file of process.argv.slice(2)) {
	const tmp = `${file}.tmp`
	writeFileSync(tmp, '')
	let buf: string[] = [], n = 0, labelled = 0
	for await (const line of createInterface({ input: createReadStream(file) })) {
		if (!line.trim()) continue
		const rec = relabel(JSON.parse(line) as TruthRecord)
		n++
		if (rec.labels) labelled++
		buf.push(jsonLine(rec))
		if (buf.length >= 2000) { appendFileSync(tmp, buf.join('\n') + '\n'); buf = [] }
	}
	if (buf.length) appendFileSync(tmp, buf.join('\n') + '\n')
	renameSync(tmp, file)
	console.log(file, { records: n, labelled })
}
