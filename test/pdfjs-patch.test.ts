import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { PDFJS_PATCH_MARKER, PDFJS_WORKER_HUNKS, patchWorkerSource } from '../src/pdf/pdfjsPatch.ts'

const file = new URL('../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url)
const skip = !existsSync(file) && 'pdfjs-dist not installed'

test('the runtime patch turns the stock pdf.js worker into the patched one, byte for byte', { skip }, () => {
	const patched = readFileSync(file, 'utf8')
	assert.ok(patched.includes(PDFJS_PATCH_MARKER), 'run node pipeline/pdf/patch-pdfjs.ts first')
	// the stock source is the patched one with every hunk reverted
	let stock = patched
	for (const [from, to] of PDFJS_WORKER_HUNKS) stock = stock.replace(to, () => from)
	assert.ok(!stock.includes(PDFJS_PATCH_MARKER))
	assert.equal(patchWorkerSource(stock), patched)
	assert.equal(patchWorkerSource(patched), patched)
	assert.throws(() => patchWorkerSource('export const x = 1'), /does not match pdfjs-dist 5\.4\.296/)
})
