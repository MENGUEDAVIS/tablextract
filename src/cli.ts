import { readFileSync } from 'node:fs'
import { parseTables } from './html.ts'
import { renderGrid } from './render.ts'

// node src/cli.ts json   [file|-]   -> JSON array of tables (HTML page or PDF; PDFs detected by the %PDF header)
// node src/cli.ts grid   [file|-]   -> one Grid JSON per line (HTML)
// node src/cli.ts render [file|-]   -> text view of every table (HTML)
// json options: --model <cursed.bin>  --max-pages N (PDF)

const args = process.argv.slice(2)
const opt = (k: string) => { const i = args.indexOf(k); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v }
const modelPath = opt('--model')
const maxPages = opt('--max-pages')
const [cmd, file = '-'] = args
const bytes = readFileSync(file === '-' ? 0 : file)

if (cmd === 'json') {
	const model = modelPath ? readFileSync(modelPath) : undefined
	const isPdf = bytes.subarray(0, 1024).toString('latin1').includes('%PDF-')
	let tables: unknown[]
	if (isPdf) {
		const { extractPdf } = await import('./pdf/index.ts')
		tables = await extractPdf(new Uint8Array(bytes), { model, maxPages: maxPages ? Number(maxPages) : undefined, onError: (e) => process.stderr.write(`warning: ${String((e as Error)?.message ?? e)}\n`) })
	} else {
		const { extract } = await import('./index.ts')
		tables = extract(bytes.toString('utf8'), { model })
	}
	process.stdout.write(JSON.stringify(tables, null, 2) + '\n')
} else if (cmd === 'grid' || cmd === 'render') {
	const grids = parseTables(bytes.toString('utf8'))
	if (cmd === 'grid') for (const g of grids) process.stdout.write(JSON.stringify(g) + '\n')
	else process.stdout.write(grids.map((g, i) => `#${i}\n${renderGrid(g)}`).join('\n\n') + '\n')
} else {
	process.stderr.write('usage: node src/cli.ts <json|grid|render> [file|-] [--model cursed.bin] [--max-pages N]\n')
	process.exit(1)
}
