import { createReadStream, existsSync, openSync, readSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import type { TableRecord } from '../src/types.ts'
import { renderGrid } from '../src/render.ts'
import { gridOf } from './label.ts'

// Look up records in data/tables.jsonl by id (byte-offset index in data/tables.idx.json, rebuilt when stale)
// and print them with the labels of each labeller side by side.
// node pipeline/show.ts <id|@file> [...] [--labels gptoss,qwen] [--rows 40]

const TABLES = 'data/tables.jsonl'
const IDX = 'data/tables.idx.json'

export async function index(): Promise<Record<string, [number, number]>> {
	const mt = statSync(TABLES).mtimeMs
	if (existsSync(IDX)) {
		const x = JSON.parse(readFileSync(IDX, 'utf8'))
		if (x.mtime === mt) return x.idx
	}
	const idx: Record<string, [number, number]> = {}
	let off = 0
	let buf = ''
	for await (const chunk of createReadStream(TABLES, { encoding: 'latin1' })) {
		buf += chunk
		let nl
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl)
			const m = /"id":"([^"]+)"/.exec(line.slice(0, 200))
			if (m) idx[m[1]] = [off, nl]
			off += nl + 1
			buf = buf.slice(nl + 1)
		}
	}
	writeFileSync(IDX, JSON.stringify({ mtime: mt, idx }))
	return idx
}

export async function lookup(ids: string[]): Promise<Map<string, TableRecord>> {
	const idx = await index()
	const fd = openSync(TABLES, 'r')
	const out = new Map<string, TableRecord>()
	for (const id of ids) {
		const p = idx[id]
		if (!p) continue
		const b = Buffer.alloc(p[1])
		readSync(fd, b, 0, p[1], p[0])
		out.set(id, JSON.parse(b.toString('utf8')))
	}
	return out
}

export function loadLabels(name: string): Map<string, any> {
	const m = new Map<string, any>()
	const p = name.endsWith('.jsonl') ? name : `data/labels/${name}.jsonl`
	if (!existsSync(p)) return m
	for (const l of readFileSync(p, 'utf8').split('\n')) if (l) { const x = JSON.parse(l); m.set(x.id, x) }
	return m
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const argv = process.argv.slice(2)
	const opt = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv.splice(i, 2)[1] : d }
	const names = opt('labels', 'gptoss,qwen').split(',')
	const maxRows = Number(opt('rows', '40'))
	const ids = argv.flatMap((a) => (a.startsWith('@') ? readFileSync(a.slice(1), 'utf8').split('\n').filter(Boolean) : [a]))
	const L = names.map(loadLabels)
	const recs = await lookup(ids)
	for (const id of ids) {
		const r = recs.get(id)
		if (!r) { console.log(`== ${id}: not found`); continue }
		const g = gridOf(r)!
		const rowsOf = (x: any) => new Map<number, any>((x?.labels?.rows ?? []).map((y: any) => [y.r, y]))
		const per = L.map((m) => rowsOf(m.get(id)))
		const kinds = L.map((m) => { const x = m.get(id); return x ? (x.ok === false ? 'FAIL' : `${x.labels.kind}/${x.labels.orientation}`) : '-' })
		console.log(`== ${id} ${r.url ?? ''} [${r.category}] ${names.map((n, i) => `${n}=${kinds[i]}`).join(' ')}`)
		const lines = renderGrid(g, { maxRows: 200 }).split('\n')
		console.log(lines[0])
		for (const line of lines.slice(1, maxRows + 1)) {
			const rr = /^r(\d+):/.exec(line)
			const tags = rr ? per.map((p) => { const x = p.get(Number(rr[1])); return x ? `${x.role}${x.level ?? ''}` : '-' }) : per.map(() => '')
			console.log(`${tags.map((t) => t.padEnd(9)).join('')}${line.slice(0, 170)}`)
		}
		const colsOf = (m: Map<string, any>) => (m.get(id)?.labels?.cols ?? []).map((c: any) => c.role[0]).join('')
		console.log(`cols: ${names.map((n, i) => `${n}=${colsOf(L[i])}`).join(' ')}`)
	}
}
