import type * as PdfJsModule from 'pdfjs-dist/legacy/build/pdf.mjs'

// The port's grids are made with pdfjs-dist 5.4.296 plus a small worker patch (pipeline/pdf/pdfjs-dist@5.4.296.patch:
// Indic conjuncts, Arabic/Hebrew ligature and mark order); with a stock worker 18% of the tables in Arabic/Indic PDFs
// get different text. So the same three hunks are applied to the stock worker source when a PDF is loaded: in Node the
// patched source is evaluated in-thread (pdf.js then uses it as its worker through globalThis.pdfjsWorker); in browsers
// and Workers it is served from a Blob URL as GlobalWorkerOptions.workerSrc. A worker that already has the patch (the
// repo's node_modules) is left alone. patchWorkerSource(stock file) equals the patched file byte for byte.

export const PDFJS_PATCH_MARKER = 'Backport of pdf.js PR #21960'

// [stock, patched] hunks of legacy/build/pdf.worker.mjs, context lines included; each occurs exactly once
export const PDFJS_WORKER_HUNKS: [string, string][] = [
	[
		"  }\n  return -1;\n}\nconst SpecialCharRegExp = new RegExp(\"^(\\\\s)|(\\\\p{Mn})|(\\\\p{Cf})$\", \"u\");\nconst CategoryCache = new Map();\nfunction getCharUnicodeCategory(char) {\n  const cachedCategory = CategoryCache.get(char);",
		"  }\n  return -1;\n}\n// Upstream pdf.js anchors every alternative; unanchored, a glyph like \"न्\" that merely contains a mark counts as zero-width, so the next glyph looks like a word gap. Backport of pdf.js PR #21960 (cc14e582, in v6.5.438+); drop on upgrade.\nconst SpecialCharRegExp = /^(?:(\\s+)|(\\p{Mn}+)|(\\p{Cf}+))$/u;\nconst CategoryCache = new Map();\nfunction getCharUnicodeCategory(char) {\n  const cachedCategory = CategoryCache.get(char);",
	],
	[
		"  const e = isOdd(startLevel) ? \"R\" : \"L\";\n  const sor = e;\n  const eor = sor;\n  let lastType = sor;\n  for (i = 0; i < strLength; ++i) {\n    if (types[i] === \"NSM\") {\n      types[i] = lastType;\n    } else {\n      lastType = types[i];\n    }",
		"  const e = isOdd(startLevel) ? \"R\" : \"L\";\n  const sor = e;\n  const eor = sor;\n  const nextTypes = [];\n  let nextType = \"ON\";\n  for (i = strLength - 1; i >= 0; --i) {\n    if (types[i] !== \"NSM\") {\n      nextType = types[i];\n    }\n    nextTypes[i] = nextType;\n  }\n  let lastType = sor;\n  for (i = 0; i < strLength; ++i) {\n    if (types[i] === \"NSM\") {\n      // A pre-reversed right-to-left glyph puts its marks before their letter, so a mark after a left-to-right character takes the direction of the Arabic letter it precedes.\n      const isRtlNext = nextTypes[i] === \"R\" || nextTypes[i] === \"AL\";\n      types[i] = isRtlNext && lastType !== \"R\" && lastType !== \"AL\" ? nextTypes[i] : lastType;\n    } else {\n      lastType = types[i];\n    }",
	],
	[
		"      textContentItem.textAdvanceScale = scaleFactor;\n    }\n    function runBidiTransform(textChunk) {\n      let text = textChunk.str.join(\"\");\n      if (!disableNormalization) {\n        text = normalizeUnicode(text);\n      }\n      const bidiResult = bidi(text, -1, textChunk.vertical);\n      return {\n        str: bidiResult.str,",
		"      textContentItem.textAdvanceScale = scaleFactor;\n    }\n    function runBidiTransform(textChunk) {\n      const text = textChunk.str.map(glyphText => {\n        const normalizedText = disableNormalization ? glyphText : normalizeUnicode(glyphText);\n        // A glyph mapped to several right-to-left characters (a lam-alef ligature, a letter with its vowel mark) is already in logical order; pre-reverse it so reversing the visual run below restores it.\n        return normalizedText.length > 1 && /^(?=.*\\p{L})(?:(?!\\p{Nd})[\\p{Script=Arabic}\\p{Script=Hebrew}\\p{M}])+$/u.test(normalizedText) ? [...normalizedText].reverse().join(\"\") : normalizedText;\n      }).join(\"\");\n      const bidiResult = bidi(text, -1, textChunk.vertical);\n      return {\n        str: bidiResult.str,",
	],
]

export function patchWorkerSource(source: string): string {
	if (source.includes(PDFJS_PATCH_MARKER)) return source
	let out = source
	for (const [from, to] of PDFJS_WORKER_HUNKS) {
		const at = out.indexOf(from)
		if (at < 0 || out.indexOf(from, at + 1) >= 0) throw new Error('pdf.worker.mjs does not match pdfjs-dist 5.4.296')
		out = out.slice(0, at) + to + out.slice(at + from.length)
	}
	return out
}

type PdfJs = typeof PdfJsModule
type NodeBuiltins = (id: string) => unknown
const applied = new WeakMap<object, Promise<boolean>>()

// Makes the given pdf.js module use the patched worker; resolves to whether it did (false: another pdf.js version, a
// pdf.js worker already loaded in this thread, an already patched worker, or no worker source to read). Runs once per
// module and must come before the module's first document.
export function usePatchedPdfjsWorker(pdfjs: PdfJs, workerSrc?: string): Promise<boolean> {
	let p = applied.get(pdfjs)
	if (!p) {
		p = setup(pdfjs, workerSrc).catch(() => false)
		applied.set(pdfjs, p)
	}
	return p
}

async function setup(pdfjs: PdfJs, workerSrc?: string): Promise<boolean> {
	if (pdfjs.version !== '5.4.296') return false
	const g = globalThis as { pdfjsWorker?: unknown; process?: { getBuiltinModule?: NodeBuiltins } }
	if (g.pdfjsWorker) return false
	const builtin = g.process?.getBuiltinModule
	const src = workerSrc ?? pdfjs.GlobalWorkerOptions.workerSrc
	let source: string
	if (builtin && !/^(?:https?|blob|data):/.test(src ?? '')) {
		// Node: the worker next to pdf.mjs (pdf.js's own default) or a file path / file: URL
		const fs = builtin('node:fs') as typeof import('node:fs')
		const { createRequire } = builtin('node:module') as typeof import('node:module')
		const { fileURLToPath } = builtin('node:url') as typeof import('node:url')
		const file = !src || src === './pdf.worker.mjs' ? createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs') : src.startsWith('file:') ? fileURLToPath(src) : src
		source = fs.readFileSync(file, 'utf8')
	} else if (src) {
		source = await (await fetch(src)).text()
	} else return false
	if (source.includes(PDFJS_PATCH_MARKER)) return false
	const patched = patchWorkerSource(source)
	if (builtin) {
		const { Buffer } = builtin('node:buffer') as typeof import('node:buffer')
		await import(/* @vite-ignore */ `data:text/javascript;base64,${Buffer.from(patched).toString('base64')}`)
		return !!g.pdfjsWorker
	}
	pdfjs.GlobalWorkerOptions.workerSrc = URL.createObjectURL(new Blob([patched], { type: 'text/javascript' }))
	return true
}
