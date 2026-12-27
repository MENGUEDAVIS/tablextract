import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { FILES } from './suites.ts'
import { RAW, log, readJson, readJsonl, writeJson } from './common.ts'

// Sizes, versions and the browser check for the benchmark.
// - cursed.bin raw + gzip (level 9)
// - JS bundles (esbuild via npx, minified ESM, browser platform; pdfjs-dist external) for the HTML entry (src/index.ts)
//   and the PDF entry (src/pdf/index.ts), raw + gzip
// - headless Chrome: a page with the HTML bundle and the bin inlined runs extract() on one suite-1 table
// - versions of every competitor (Python venv distributions, table-header-detective) and package sizes on disk
// Writes reports/raw/bench/extras.json.
//   node pipeline/bench/extras.ts [--bin models/cursed.bin]

const { values: a } = parseArgs({ options: { bin: { type: 'string', default: 'models/cursed.bin' } } })
const TMP = resolve(process.env.BENCH_TMP ?? '/private/var/folders/qc/wbktfnrj4qv4y5fw_5d75qbm0000gn/T/opencode/bench-extras')
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
mkdirSync(TMP, { recursive: true })
const out: any = { ours: {}, versions: {}, sizes: {}, notRun: {} }

const gz = (b: Buffer | Uint8Array) => gzipSync(b, { level: 9 }).length

// ---------------------------------------------------------------- model
if (existsSync(a.bin!)) {
	const b = readFileSync(a.bin!)
	out.ours.bin = { path: a.bin, raw: b.length, gzip: gz(b), sha256: createHash('sha256').update(b).digest('hex') }
}

// ---------------------------------------------------------------- bundles
function esbuild(entry: string, outfile: string, extra: string[] = []): { min: number; gzip: number } | { error: string } {
	try {
		execFileSync('npx', ['-y', 'esbuild@0.28.2', entry, '--bundle', '--minify', '--format=esm', '--platform=browser', '--target=es2022', '--external:pdfjs-dist', '--external:pdfjs-dist/*', `--outfile=${outfile}`, ...extra], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 })
		const b = readFileSync(outfile)
		return { min: b.length, gzip: gz(b) }
	} catch (e) {
		return { error: String((e as any).stderr ?? (e as Error).message).slice(0, 500) }
	}
}
const htmlEntry = existsSync('src/index.ts') ? 'src/index.ts' : null
let htmlEntryFile = htmlEntry
if (!htmlEntryFile) {
	// until src/index.ts lands: the same modules extract() is made of
	htmlEntryFile = `${TMP}/entry-html.ts`
	writeFileSync(htmlEntryFile, `export { parseTables } from '${resolve('src/html.ts')}'\nexport { loadModel, predict } from '${resolve('src/runtime/index.ts')}'\nexport { assemble, toCanonical } from '${resolve('src/assemble.ts')}'\n`)
}
// the package's own size report: `npm run build` (pipeline/build.ts) writes dist/sizes.json (each entry bundled alone,
// minified; HTML entry for the browser, PDF entry for Node; pdfjs-dist external)
let built: any = null
try {
	execFileSync('npm', ['run', 'build'], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 300000 })
	built = readJson('dist/sizes.json')
} catch (e) { log('npm run build failed', String((e as Error).message).slice(0, 200)) }
// the optional PDF peer, as installed (what a PDF user adds on disk)
const dirBytes = (d: string): number => readdirSync(d, { withFileTypes: true }).reduce((n, e) => n + (e.isDirectory() ? dirBytes(`${d}/${e.name}`) : e.isFile() ? statSync(`${d}/${e.name}`).size : 0), 0)
if (existsSync('node_modules/pdfjs-dist')) out.ours.pdfjs = { version: readJson('node_modules/pdfjs-dist/package.json')?.version, bytes: dirBytes('node_modules/pdfjs-dist') }
out.ours.bundle = built
	? { source: 'npm run build (dist/sizes.json)', html: { entry: 'src/index.ts', min: built.html.minified, gzip: built.html.gzip }, pdf: { entry: 'src/pdf/index.ts', min: built.pdf.minified, gzip: built.pdf.gzip } }
	: {
	html: { entry: htmlEntry ?? 'fallback: src/html.ts + src/runtime + src/assemble.ts', ...esbuild(htmlEntryFile, `${TMP}/html.min.js`) },
	// the PDF entry has Node-only branches (node:fs etc. behind dynamic imports): mark node:* external
	pdf: existsSync('src/pdf/index.ts') ? { entry: 'src/pdf/index.ts', ...esbuild('src/pdf/index.ts', `${TMP}/pdf.min.js`, ['--external:node:*']) } : { error: 'src/pdf/index.ts missing' },
}
out.versions.esbuild = '0.28.2 (npx, bundle size only)'

// ---------------------------------------------------------------- browser check
function browserCheck(): any {
	if (!existsSync(CHROME)) return { ok: false, error: 'Chrome not found' }
	if (!existsSync(a.bin!)) return { ok: false, error: 'no bin' }
	const sample = readJsonl(FILES.htmlCandidates).find((r: any) => r.source === 'wikipedia')?.html ?? '<table><tr><th>a</th><th>b</th></tr><tr><td>x</td><td>1</td></tr></table>'
	const page = `${TMP}/browser`
	mkdirSync(page, { recursive: true })
	// a tiny driver bundled for the browser: real extract() when src/index.ts exists, else runtime + assemble
	const driver = `${page}/driver.ts`
	const bin64 = readFileSync(a.bin!).toString('base64')
	writeFileSync(`${page}/bin.ts`, `export const BIN = ${JSON.stringify(bin64)}\n`)
	writeFileSync(`${page}/sample.ts`, `export const HTML = ${JSON.stringify(sample)}\n`)
	writeFileSync(driver, htmlEntry
		? `import { setModel, extract } from '${resolve('src/index.ts')}'\nimport { BIN } from './bin.ts'\nimport { HTML } from './sample.ts'\nconst t0 = performance.now()\nsetModel(Uint8Array.from(atob(BIN), (c) => c.charCodeAt(0)))\nconst tables = extract(HTML)\ndocument.getElementById('out')!.textContent = JSON.stringify({ ok: true, tables: tables.length, records: tables[0] && tables[0].kind === 'data' ? tables[0].records.length : 0, ms: performance.now() - t0 })\n`
		: `import { parseTables } from '${resolve('src/html.ts')}'\nimport { loadModel, predict } from '${resolve('src/runtime/index.ts')}'\nimport { assemble } from '${resolve('src/assemble.ts')}'\nimport { BIN } from './bin.ts'\nimport { HTML } from './sample.ts'\nconst t0 = performance.now()\nconst model = loadModel(Uint8Array.from(atob(BIN), (c) => c.charCodeAt(0)))\nconst tables = parseTables(HTML).map((g) => { const p = predict(model, g); return assemble(g, { kind: p.kind, orientation: p.orientation, rows: p.rows.map((r) => ({ role: r.role })), cols: p.cols }) })\ndocument.getElementById('out')!.textContent = JSON.stringify({ ok: true, tables: tables.length, ms: performance.now() - t0, first: tables[0] })\n`)
	const b = esbuild(driver, `${page}/driver.js`)
	if ('error' in b) return { ok: false, error: `bundle: ${b.error}` }
	writeFileSync(`${page}/index.html`, `<!doctype html><meta charset="utf-8"><pre id="out">not run</pre><script>window.onerror = (m) => { document.getElementById('out').textContent = JSON.stringify({ ok: false, error: String(m) }) }</script><script type="module" src="driver.js"></script>`)
	// file:// module scripts are blocked by CORS in Chrome: serve the directory over a throwaway local HTTP server
	const server = spawnSync('node', ['-e', `
const http = require('http'), fs = require('fs'), path = require('path')
const root = ${JSON.stringify(page)}
const s = http.createServer((q, r) => { const f = path.join(root, q.url === '/' ? 'index.html' : q.url); if (!fs.existsSync(f)) { r.statusCode = 404; return r.end() } r.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); r.end(fs.readFileSync(f)) })
s.listen(0, '127.0.0.1', () => {
  const port = s.address().port
  const cp = require('child_process')
  const p = cp.spawn(${JSON.stringify(CHROME)}, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--user-data-dir=' + ${JSON.stringify(page + '/profile')}, '--virtual-time-budget=10000', '--dump-dom', 'http://127.0.0.1:' + port + '/'], { stdio: ['ignore', 'pipe', 'ignore'] })
  let dom = ''
  p.stdout.on('data', (d) => dom += d)
  const kill = setTimeout(() => { p.kill('SIGKILL') }, 60000)
  p.on('close', () => { clearTimeout(kill); process.stdout.write(dom); s.close(); process.exit(0) })
})`], { encoding: 'utf8', timeout: 90000 })
	const m = /<pre id="out">([\s\S]*?)<\/pre>/.exec(server.stdout ?? '')
	const text = m ? m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : ''
	try {
		const r = JSON.parse(text)
		return { ...r, first: undefined, chrome: execFileSync(CHROME, ['--version'], { encoding: 'utf8' }).trim(), api: htmlEntry ? 'src/index.ts' : 'fallback' }
	} catch {
		return { ok: false, error: `no result from the page: ${text.slice(0, 200) || (server.stderr ?? '').slice(0, 200)}` }
	} finally {
		rmSync(`${page}/profile`, { recursive: true, force: true })
	}
}
out.ours.browser = browserCheck()
log('browser check', JSON.stringify(out.ours.browser).slice(0, 200))

// ---------------------------------------------------------------- versions + package sizes of competitors
const PY = 'data/ext/venv-baselines/bin/python'
const DISTS: Record<string, string[]> = {
	pandas: ['pandas'], 'html-table-rescuer': ['html-table-rescuer'], 'tabulate-html': ['tabulate-html'], 'h-rots': ['h-rots'], tablextract: ['tablextract'],
	docling: ['docling', 'docling-core', 'docling-parse', 'docling-ibm-models'], unstructured: ['unstructured', 'unstructured-inference'],
	camelot: ['camelot-py'], tabula: ['tabula-py'], pdfplumber: ['pdfplumber'], marker: ['marker-pdf'], tatr: ['transformers', 'torch'],
}
if (existsSync(PY)) {
	const code = `
import json, importlib.metadata as m, importlib.util as u, os
want = ${JSON.stringify(DISTS)}
mods = {"html-table-rescuer": "html_table_rescuer", "tabulate-html": "tabulate_html", "h-rots": "h_rots", "tablextract": "tablextract"}
res = {}
for tool, ds in want.items():
    vs, size = [], 0
    for d in ds:
        try:
            dist = m.distribution(d)
        except Exception:
            continue
        vs.append(f"{d} {dist.version}")
        for f in dist.files or []:
            try: size += os.path.getsize(dist.locate_file(f))
            except Exception: pass
    if size < 100000 and tool in mods:
        # editable install (checkout in data/ext): measure the package directory without importing it
        spec = u.find_spec(mods[tool])
        for d in (spec.submodule_search_locations or []) if spec else []:
            size = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(d) for f in fs if not f.endswith(".pyc"))
    if vs: res[tool] = {"version": ", ".join(vs), "bytes": size}
print(json.dumps(res))`
	try {
		const r = JSON.parse(execFileSync(PY, ['-c', code], { encoding: 'utf8', timeout: 120000 }))
		for (const [t, v] of Object.entries(r as Record<string, { version: string; bytes: number }>)) {
			out.versions[t] = v.version
			out.sizes[t] = `${v.bytes < 1048576 ? `${(v.bytes / 1024).toFixed(0)} KB` : `${(v.bytes / 1048576).toFixed(1)} MB`} package${['docling', 'unstructured', 'tatr', 'marker'].includes(t) ? ' (+ downloaded model weights)' : ''}`
		}
	} catch (e) { out.versions._error = String((e as Error).message).slice(0, 200) }
}
const thd = 'data/ext/table-header-detective/package.json'
if (existsSync(thd)) {
	out.versions['table-header-detective'] = JSON.parse(readFileSync(thd, 'utf8')).version
	const kb = Number(execFileSync('du', ['-sk', 'data/ext/table-header-detective/dist'], { encoding: 'utf8' }).split(/\s/)[0])
	if (kb) out.sizes['table-header-detective'] = `${kb} KB package (dist)`
}
const pdfVersions = readJson('data/bench/pdf/versions.json')
if (pdfVersions) for (const [k, v] of Object.entries(pdfVersions)) out.versions[k in out.versions ? `${k} (pdf)` : k] = v
out.versions.ours = `${a.bin} (run ${(() => { try { return execFileSync('node', ['-e', `import('${resolve('src/runtime/index.ts')}').then(m => console.log(m.loadModel(require('fs').readFileSync('${a.bin}')).run))`], { encoding: 'utf8' }).trim() } catch { return '?' } })()}), git ${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim()}, node ${process.version}`

// ---------------------------------------------------------------- suites not run
if (!existsSync(FILES.secXbrl)) out.notRun['suite 6 (SEC end-to-end from XBRL facts)'] = 'no XBRL facts were collected (H3 was cut), so there is nothing to compare values against'
out.notRun['Schematron V2 Small'] = 'no Inference.net key (as night 1)'
writeJson(`${RAW}/extras.json`, out)
log('extras written')
