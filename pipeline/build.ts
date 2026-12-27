import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

// npm run build → dist/: ESM bundles for the two entry points (`.` = src/index.ts, `./pdf` = src/pdf/index.ts) with a
// shared chunk (one module state, so setModel() is seen by extractPdf too), .d.ts declarations, and the size report
// (each entry bundled alone, minified, browser platform for the HTML entry; pdfjs-dist external).
// Build tools are resolved from devDependencies, so Dependabot updates need no duplicated versions here.
const require = createRequire(import.meta.url)
const ESBUILD = require.resolve('esbuild/bin/esbuild')
const TSC = 'tsc'
const run = (bin: string, args: string[]) => execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'inherit'] }).toString()

rmSync('dist', { recursive: true, force: true })
mkdirSync('dist', { recursive: true })

run(ESBUILD, [ 'src/index.ts', 'src/pdf/index.ts', '--bundle', '--splitting', '--format=esm', '--platform=neutral', '--target=es2022',
	'--external:pdfjs-dist', '--external:pdfjs-dist/*', '--external:node:*', '--outbase=src', '--outdir=dist', '--chunk-names=[name]-[hash]', '--log-level=warning'])

run(TSC, [ 'src/index.ts', 'src/pdf/index.ts', '--declaration', '--emitDeclarationOnly', '--outDir', 'dist', '--rootDir', 'src',
	'--target', 'es2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--allowImportingTsExtensions', '--rewriteRelativeImportExtensions',
	'--skipLibCheck', '--noCheck'])

// declarations keep the sources' ".ts" specifiers; point them at the emitted ".js"/".d.ts" pair instead
for (const f of readdirSync('dist', { recursive: true }) as string[]) {
	if (!f.endsWith('.d.ts')) continue
	const p = `dist/${f}`
	writeFileSync(p, readFileSync(p, 'utf8').replace(/(from\s+|import\()(['"])(\.\.?\/[^'"]+)\.ts\2/g, '$1$2$3.js$2'))
}

const sizes: Record<string, { minified: number; gzip: number }> = {}
for (const [name, entry, extra] of [['html', 'src/index.ts', ['--platform=browser']], ['pdf', 'src/pdf/index.ts', ['--platform=node']]] as const) {
	const out = `dist/.size-${name}.js`
	run(ESBUILD, [ entry, '--bundle', '--minify', '--format=esm', '--target=es2022', '--external:pdfjs-dist', '--external:pdfjs-dist/*', '--external:node:*', `--outfile=${out}`, '--log-level=warning', ...extra])
	const buf = readFileSync(out)
	sizes[name] = { minified: statSync(out).size, gzip: gzipSync(buf, { level: 9 }).length }
	rmSync(out)
}
run(ESBUILD, [ 'src/cli.ts', '--bundle', '--format=esm', '--platform=node', '--target=es2022', '--external:pdfjs-dist', '--external:pdfjs-dist/*', '--outfile=dist/cli.js', '--banner:js=#!/usr/bin/env node', '--log-level=warning'])
writeFileSync('dist/sizes.json', JSON.stringify(sizes, null, 2) + '\n')
console.log(`dist/ built; minified + gzip (cursed.bin not included): ${Object.entries(sizes).map(([k, v]) => `${k} ${v.minified} B / ${v.gzip} B`).join(', ')}`)
