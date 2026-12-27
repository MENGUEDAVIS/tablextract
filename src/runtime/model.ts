// Decoder and evaluator for cursed.bin (format: pipeline/pack.py). Zero dependencies, no Node APIs.

export type Trees = {
	binary: boolean
	perIter: number // trees per boosting iteration = number of raw outputs
	sigmoid: number
	feats: Int32Array // local feature -> index into the model's feature vector; >= TABLE_BIT: TABLE_FEATURES index
	roots: Int32Array // per tree: node index, or ~leaf for a single-leaf tree
	feat: Uint8Array // per split node
	thr: Float64Array // per split node: go left iff round(x * 1e4) <= thr
	left: Int32Array // child node index, or ~leaf
	right: Int32Array
	leaf: Float64Array
}

export const TABLE_BIT = 0x8000

export type Header = {
	v: number
	run: string
	models: string[]
	rowClasses: string[]
	colClasses: string[]
	kindClasses: string[]
	orientationClasses: string[]
	features: Record<'row' | 'col' | 'table', [number, number]>
	settings: Record<string, unknown>
}

class Reader {
	o = 0
	b: Uint8Array
	v: DataView
	constructor(b: Uint8Array) {
		this.b = b
		this.v = new DataView(b.buffer, b.byteOffset, b.byteLength)
	}
	u8() { return this.v.getUint8(this.o++) }
	u16() { const x = this.v.getUint16(this.o, true); this.o += 2; return x }
	i16() { const x = this.v.getInt16(this.o, true); this.o += 2; return x }
	f32() { const x = this.v.getFloat32(this.o, true); this.o += 4; return x }
	varint() {
		let x = 0, mul = 1, b
		do { b = this.u8(); x += (b & 0x7f) * mul; mul *= 128 } while (b & 0x80)
		return x
	}
}

export function fnv(s: string): number {
	let h = 0x811c9dc5
	for (const b of new TextEncoder().encode(s)) h = Math.imul(h ^ b, 0x01000193) >>> 0
	return h
}

export function decode(bin: Uint8Array | ArrayBuffer): { header: Header; trees: Record<string, Trees> } {
	const b = bin instanceof Uint8Array ? bin : new Uint8Array(bin)
	if (String.fromCharCode(b[0], b[1], b[2], b[3]) !== 'CTB1') throw new Error('not a cursed.bin model')
	const rd = new Reader(b)
	rd.o = 4
	const n = rd.u16()
	const header = JSON.parse(new TextDecoder().decode(b.subarray(rd.o, rd.o + n))) as Header
	rd.o += n
	const trees: Record<string, Trees> = {}
	if (header.v !== 1 && header.v !== 2) throw new Error(`cursed.bin format v${header.v} is not supported`)
	for (const name of header.models) trees[name] = readTrees(rd, header.v)
	if (rd.o !== b.length) throw new Error(`cursed.bin: ${b.length - rd.o} trailing bytes`)
	return { header, trees }
}

// v1: one leaf scale per model (the f32 after sigmoid); v2: an i8 exponent before each tree, leaf = q * 2^e
function readTrees(rd: Reader, v: number): Trees {
	const binary = rd.u8() === 1
	const perIter = rd.u8()
	const nTrees = rd.u16()
	const sigmoid = rd.f32()
	const modelScale = rd.f32()
	let scale = modelScale
	const nUsed = rd.u8()
	const feats = new Int32Array(nUsed)
	for (let i = 0; i < nUsed; i++) feats[i] = rd.u16()
	const tables: number[][] = []
	for (let i = 0; i < nUsed; i++) {
		const n = rd.varint()
		const z = rd.varint()
		const ks = [z % 2 ? -(z + 1) / 2 : z / 2]
		for (let j = 1; j < n; j++) ks.push(ks[j - 1] + rd.varint())
		tables.push(ks)
	}
	const width = rd.u8()
	const feat: number[] = [], thr: number[] = [], left: number[] = [], right: number[] = [], leaf: number[] = []
	const roots = new Int32Array(nTrees)
	const readLeaf = () => { leaf.push(rd.i16() * scale); return ~(leaf.length - 1) }
	const node = (): number => {
		const f = rd.u8()
		let ll: boolean, rl: boolean, ti: number
		if (width === 2) { const x = rd.u8(); ll = !!(x & 0x80); rl = !!(x & 0x40); ti = x & 0x3f }
		else { const x = rd.u16(); ll = !!(x & 0x8000); rl = !!(x & 0x4000); ti = x & 0x3fff }
		const id = feat.length
		feat.push(f); thr.push(tables[f][ti]); left.push(0); right.push(0)
		left[id] = ll ? readLeaf() : node()
		right[id] = rl ? readLeaf() : node()
		return id
	}
	for (let t = 0; t < nTrees; t++) {
		if (v >= 2) scale = 2 ** rd.v.getInt8(rd.o++)
		if (rd.b[rd.o] === 0xff) { rd.o++; roots[t] = readLeaf() }
		else roots[t] = node()
	}
	return {
		binary, perIter, sigmoid, feats, roots,
		feat: Uint8Array.from(feat), thr: Float64Array.from(thr), left: Int32Array.from(left), right: Int32Array.from(right), leaf: Float64Array.from(leaf),
	}
}

// Features exactly as export-features.ts writes them: rounded to 1e-4, non-finite -> -1. Kept as integers (x * 1e4).
export const quantize = (v: number) => (Number.isFinite(v) ? Math.round(v * 1e4) : -10000)

// Raw scores (one per class for multiclass, one for binary). own: the model's feature vector; table: TABLE_FEATURES.
export function raw(m: Trees, own: number[], table: number[] | null): Float64Array {
	const x = new Float64Array(m.feats.length)
	for (let i = 0; i < m.feats.length; i++) {
		const f = m.feats[i]
		x[i] = quantize(f & TABLE_BIT ? table![f & ~TABLE_BIT] : own[f])
	}
	const out = new Float64Array(m.perIter)
	for (let t = 0; t < m.roots.length; t++) {
		let n = m.roots[t]
		while (n >= 0) n = x[m.feat[n]] <= m.thr[n] ? m.left[n] : m.right[n]
		out[t % m.perIter] += m.leaf[~n]
	}
	return out
}

// Class probabilities: softmax for multiclass, [1 - p, p] for binary.
export function probs(m: Trees, own: number[], table: number[] | null): number[] {
	const s = raw(m, own, table)
	if (m.binary) {
		const p = 1 / (1 + Math.exp(-m.sigmoid * s[0]))
		return [1 - p, p]
	}
	let max = -Infinity
	for (const v of s) max = Math.max(max, v)
	let sum = 0
	const e = Array.from(s, (v) => { const x = Math.exp(v - max); sum += x; return x })
	return e.map((x) => x / sum)
}

export const argmax = (xs: ArrayLike<number>) => {
	let best = 0
	for (let i = 1; i < xs.length; i++) if (xs[i] > xs[best]) best = i
	return best
}

export const usesTable = (m: Trees) => m.feats.some((f) => (f & TABLE_BIT) !== 0)
