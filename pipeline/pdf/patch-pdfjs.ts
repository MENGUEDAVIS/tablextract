import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// brand-dev-server runs pdfjs-dist 5.4.296 with a small patch (Indic conjuncts, right-to-left text order; see the .patch).
// The night-1 grids were made with it, so every export applies it to node_modules/pdfjs-dist first (idempotent).
//   node pipeline/pdf/patch-pdfjs.ts

const PATCH = join(dirname(fileURLToPath(import.meta.url)), 'pdfjs-dist@5.4.296.patch')
const MARKER = 'Backport of pdf.js PR #21960'

export function ensurePatchedPdfjs(): string {
	const dir = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'))
	const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version
	if (version !== '5.4.296') throw new Error(`pdfjs-dist ${version} installed, the port needs 5.4.296`)
	if (readFileSync(join(dir, 'legacy/build/pdf.worker.mjs'), 'utf8').includes(MARKER)) return 'already patched'
	execFileSync('patch', ['-p1', '-N', '-d', dir, '-i', PATCH], { stdio: 'pipe' })
	return 'patched'
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) console.log(ensurePatchedPdfjs())
