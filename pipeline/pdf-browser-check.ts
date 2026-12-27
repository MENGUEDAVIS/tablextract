import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { pdfTables } from '../src/pdf/index.ts'
import { extractPdf } from '../src/pdf/extract.ts'

// Runs pdfTables + extractPdf on one PDF in headless Chrome (main thread and a module Worker), with pdfjs-dist passed
// in as a module plus worker / cmap / standard-font URLs, and compares the output with Node's.
//   node pipeline/pdf-browser-check.ts [file.pdf] [--max-pages 5] [--pdfjs-dir dir]
// The browser gets the repo's (patched) node_modules/pdfjs-dist, or --pdfjs-dir (e.g. a stock install, which
// src/pdf/pdfjsPatch.ts patches at load time); Node always uses the repo's. models/cursed.bin; esbuild via npx.

const CHROME = process.env.CHROME_BIN ?? (existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome') ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : '/usr/bin/google-chrome')
const args = process.argv.slice(2)
const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args.splice(i, 2)[1] }
const maxPages = Number(flag('--max-pages') ?? 5)
const pdfFile = realpathSync(resolve(args[0] ?? 'data/pdf/pubtables/PMC6021235.pdf'))
const pdfjsDir = resolve(flag('--pdfjs-dir') ?? 'node_modules/pdfjs-dist')
const dir = join(process.env.TMPDIR ?? tmpdir(), `pdf-browser-check-${process.pid}`)
mkdirSync(dir, { recursive: true })

writeFileSync(join(dir, 'driver.ts'), `import { setModel } from '${resolve('src/index.ts')}'
import { pdfTables, extractPdf } from '${resolve('src/pdf/index.ts')}'
import { usePatchedPdfjsWorker } from '${resolve('src/pdf/pdfjsPatch.ts')}'
export async function run(pdfjs: any, base: string) {
	setModel(new Uint8Array(await (await fetch(base + 'model.bin')).arrayBuffer()))
	const data = new Uint8Array(await (await fetch(base + 'doc.pdf')).arrayBuffer())
	const opts = { pdfjs, workerSrc: base + 'pdfjs/build/pdf.worker.mjs', cMapUrl: base + 'pdfjs/cmaps/', standardFontDataUrl: base + 'pdfjs/standard_fonts/', maxPages: ${maxPages} }
	const tables = await pdfTables(data.slice(), opts)
	const extracted = await extractPdf(data.slice(), opts)
	return { tables, extracted, patchedAtLoad: await usePatchedPdfjsWorker(pdfjs), workerSrc: String(pdfjs.GlobalWorkerOptions.workerSrc).slice(0, 60) }
}
`)
execFileSync('npx', ['-y', 'esbuild@0.28.2', join(dir, 'driver.ts'), '--bundle', '--format=esm', '--platform=browser', '--target=es2022', '--external:pdfjs-dist', '--external:pdfjs-dist/*', `--outfile=${join(dir, 'driver.js')}`, '--log-level=warning'], { stdio: 'inherit' })
const page = `<!doctype html><meta charset="utf-8"><script type="module">
const post = (body) => fetch('/result', { method: 'POST', body: JSON.stringify(body) })
const fail = (where) => (e) => post({ [where]: { error: String(e && e.stack || e) } })
try {
	const pdfjs = await import('/pdfjs/build/pdf.mjs')
	const { run } = await import('/driver.js')
	const main = await run(pdfjs, location.origin + '/')
	const worker = await new Promise((ok, no) => {
		const w = new Worker(URL.createObjectURL(new Blob(['const base = ' + JSON.stringify(location.origin + '/') + '; import(base + "pdfjs/build/pdf.mjs").then(async (pdfjs) => { const { run } = await import(base + "driver.js"); postMessage(await run(pdfjs, base)) }).catch((e) => postMessage({ error: String(e && e.stack || e) }))'], { type: 'text/javascript' })), { type: 'module' })
		// pdf.js's worker code, when it runs inside this Worker, announces itself on self ({ sourceName, action: 'ready' })
		w.onmessage = (e) => { if (!(e.data && e.data.sourceName)) ok(e.data) }
		w.onerror = (e) => no(e.message)
	})
	await post({ main, worker })
} catch (e) { await fail('page')(e) }
</script>`
writeFileSync(join(dir, 'index.html'), page)

const trusted = new Map<string, string>()
const addTrusted = (url: string, file: string) => {
	const stat = lstatSync(file, { throwIfNoEntry: false })
	if (stat?.isFile() && !stat.isSymbolicLink()) trusted.set(url, file)
}
const addTree = (base: string, urlBase: string) => {
	if (!lstatSync(base).isDirectory() || lstatSync(base).isSymbolicLink()) return
	for (const entry of readdirSync(base, { withFileTypes: true })) {
		const file = join(base, entry.name), url = `${urlBase}/${entry.name}`
		if (entry.isDirectory()) addTree(file, url)
		else if (entry.isFile() && !entry.isSymbolicLink()) trusted.set(url, file)
	}
}
addTrusted('/', join(dir, 'index.html'))
addTrusted('/driver.js', join(dir, 'driver.js'))
addTrusted('/model.bin', resolve('models/cursed.bin'))
addTrusted('/doc.pdf', pdfFile)
for (const [subtree, urlBase] of [['legacy/build', '/pdfjs/build'], ['cmaps', '/pdfjs/cmaps'], ['standard_fonts', '/pdfjs/standard_fonts'], ['wasm', '/pdfjs/wasm']] as const) {
	const base = join(pdfjsDir, subtree)
	if (existsSync(base)) addTree(base, urlBase)
}

const types: Record<string, string> = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html' }
const result = await new Promise<any>((done) => {
	const server = createServer((q, r) => {
		if (q.method === 'POST') {
			const chunks: Buffer[] = [] // decode once: a chunk boundary can split a UTF-8 character
			q.on('data', (d: Buffer) => chunks.push(d))
			q.on('end', () => { r.end(); done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); chrome.kill('SIGKILL'); server.close() })
			return
		}
		let url: string
		try { url = decodeURIComponent((q.url ?? '/').split('?')[0]) } catch { r.statusCode = 400; return r.end() }
		const file = trusted.get(url)
		if (!file) { r.statusCode = 404; return r.end() }
		r.setHeader('content-type', types[extname(file)] ?? 'application/octet-stream')
		r.end(readFileSync(file))
	})
	let chrome: ReturnType<typeof spawn>
	server.listen(0, '127.0.0.1', () => {
		const port = (server.address() as { port: number }).port
		chrome = spawn(CHROME, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(dir, 'profile')}`, `http://127.0.0.1:${port}/`], { stdio: 'ignore' })
		setTimeout(() => { done({ page: { error: 'timeout' } }); chrome.kill('SIGKILL'); server.close() }, 120000).unref()
	})
})

const { setModel } = await import('../src/index.ts')
setModel(readFileSync('models/cursed.bin'))
const data = new Uint8Array(readFileSync(pdfFile))
const node = JSON.parse(JSON.stringify({ tables: await pdfTables(data.slice(), { maxPages }), extracted: await extractPdf(data.slice(), { maxPages }) }))
const same = (x: any) => !!x && !x.error && JSON.stringify({ tables: x.tables, extracted: x.extracted }) === JSON.stringify(node)
const report = {
	pdf: pdfFile, maxPages, browserPdfjs: pdfjsDir, browserWorkerPatched: readFileSync(join(pdfjsDir, 'legacy/build/pdf.worker.mjs'), 'utf8').includes('Backport of pdf.js PR #21960'), chrome: execFileSync(CHROME, ['--version'], { encoding: 'utf8' }).trim(),
	nodeTables: node.tables.length, nodeCells: node.tables.reduce((s: number, t: any) => s + t.grid.cells.length, 0),
	main: result.main ? { tables: result.main.tables?.length, identical: same(result.main), patchedAtLoad: result.main.patchedAtLoad, workerSrc: result.main.workerSrc, error: result.main.error } : undefined,
	worker: result.worker ? { tables: result.worker.tables?.length, identical: same(result.worker), patchedAtLoad: result.worker.patchedAtLoad, workerSrc: result.worker.workerSrc, error: result.worker.error ?? (result.worker.tables ? undefined : JSON.stringify(result.worker).slice(0, 300)) } : undefined,
	page: result.page,
}
writeFileSync(join(dir, 'result.json'), JSON.stringify({ node, ...result }))
console.log(JSON.stringify({ ...report, saved: join(dir, 'result.json') }, null, 1))
process.exitCode = report.main?.identical && report.worker?.identical ? 0 : 1
