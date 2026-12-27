// SCRATCH: run the positional PDF parser on one PDF and print one cursed-tables Grid per detected table (JSONL on stdout).
//   FB_PROJECT_ID=context-dev-development node_modules/.bin/tsx scripts/export-grids.ts file.pdf [--max-pages 40]
// Each line: { page, kind: 'text' | 'drawn', bbox: [x0, y0, x1, y1] (PDF points, origin top-left), grid }
import { readFileSync } from 'node:fs';
import Module from 'node:module';

// The logger ships logs to Axiom on import; stub it so nothing leaves the machine.
const noop: any = new Proxy(function () {}, {
	get: (_t, k) => (k === 'then' ? undefined : noop),
	apply: () => noop,
});
const loggerPath = require.resolve('../src/utility/observability/logger');
const stub = new (Module as any)(loggerPath);
stub.loaded = true;
stub.exports = {
	requestContext: { getStore: () => undefined, run: (_s: any, f: any) => f() },
	runWithLogSuppression: (f: any) => f(),
	MASTER_LOGGER: noop,
};
(require.cache as any)[loggerPath] = stub;

type Item = { text: string; x: number; y: number; width: number; height: number; fontName: string };
type FontInfo = { name: string; bold: boolean; black: boolean; italic: boolean };
type Align = 'l' | 'c' | 'r';
type Box = { r0: number; c0: number; r1: number; c1: number; text: string; items: Item[] };

const collected: any[] = [];
const hook = {
	fonts: new Map<string, FontInfo>(),
	turns: new Map<number, { cos: number; sin: number; offsetX: number; offsetY: number }>(),
	pageSizes: new Map<number, { width: number; height: number }>(),
	onTable: (t: any) => collected.push(t),
};
(globalThis as any).__pdfGridExport = hook;

const { parsePdfBufferToPositionalMarkdown } = require('../src/implementation/parse/pdfPositionalMarkdown');

const visible = (items: Item[]) => items.filter((i) => i.text.trim() !== '');
const chars = (i: Item) => i.text.replace(/\s+/g, '').length;
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

const median = (values: number[]) => {
	const s = values.filter(Number.isFinite).toSorted((a, b) => a - b);
	if (!s.length) return NaN;
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const weightedMedian = (pairs: [number, number][]) => {
	const s = pairs.filter(([v, w]) => Number.isFinite(v) && w > 0).toSorted((a, b) => a[0] - b[0]);
	const total = s.reduce((t, [, w]) => t + w, 0);
	let acc = 0;
	for (const [v, w] of s) {
		acc += w;
		if (acc >= total / 2) return v;
	}
	return NaN;
};

const BOLD_NAME = /bold|black|heavy|semibold|demibold|demi\b|extrabold|ultrabold|[-,]bd\b|w[6-9]\b/i;
const ITALIC_NAME = /italic|oblique|[-,]it\b|[-,]ital\b|slanted/i;
const fontOf = (item: Item) => hook.fonts.get(item.fontName);
const isBold = (item: Item) => {
	const f = fontOf(item);
	return f ? f.bold || f.black || BOLD_NAME.test(f.name.replace(/^[A-Z]{6}\+/, '')) : false;
};
const isItalic = (item: Item) => {
	const f = fontOf(item);
	return f ? f.italic || ITALIC_NAME.test(f.name.replace(/^[A-Z]{6}\+/, '')) : false;
};
const share = (items: Item[], test: (i: Item) => boolean) => {
	const total = items.reduce((t, i) => t + chars(i), 0);
	return total ? items.filter(test).reduce((t, i) => t + chars(i), 0) / total : 0;
};

// ---- text-gap tables: header lines expanded into levels, body rows as the parser built them ----
function textBoxes(t: any): Box[] {
	const { rows, rowCells, normalizeCell } = t;
	const boxes: Box[] = [];
	let r = 0;
	rows.forEach((row: string[], rowIndex: number) => {
		const entries = rowCells[rowIndex] as { columns: number[]; cell: any; lineIndex: number }[];
		if (!entries.length) return;
		const isHeader = entries.some((e) => e.lineIndex >= 0);
		if (!isHeader) {
			const byColumn = new Map<number, Item[]>();
			for (const e of entries) byColumn.set(e.columns[0], [...(byColumn.get(e.columns[0]) ?? []), ...e.cell.items]);
			for (const [column, items] of byColumn) {
				const text = normalizeCell(row[column] ?? '');
				boxes.push({ r0: r, r1: r, c0: column, c1: column, text, items });
			}
			r++;
			return;
		}
		// Header: one row per group-label line (a line with a cell spanning 2+ columns); other lines merge into the level they wrap in.
		const lineCount = Math.max(...entries.map((e) => e.lineIndex)) + 1;
		const lineEntries = Array.from({ length: lineCount }, (_, i) => entries.filter((e) => e.lineIndex === i && e.columns.length));
		const spanKey = (es: typeof entries) => es.filter((e) => e.columns.length >= 2).map((e) => e.columns.join(',')).join(';');
		const levels: (typeof entries)[] = [];
		let current: typeof entries = [];
		let previousGroupKey = '';
		for (const es of lineEntries) {
			if (!es.length) continue;
			const key = spanKey(es);
			if (key) {
				if (key === previousGroupKey && levels.length && !current.length) {
					levels[levels.length - 1].push(...es);
					continue;
				}
				if (current.length) levels.push(current);
				current = [];
				levels.push([...es]);
				previousGroupKey = key;
			} else {
				current.push(...es);
				previousGroupKey = '';
			}
		}
		if (current.length) levels.push(current);
		for (const level of levels) {
			const levelBoxes: { c0: number; c1: number; entries: typeof entries }[] = [];
			for (const e of level) {
				const c0 = Math.min(...e.columns);
				const c1 = Math.max(...e.columns);
				const overlapping = levelBoxes.filter((b) => b.c0 <= c1 && c0 <= b.c1);
				const merged = { c0: Math.min(c0, ...overlapping.map((b) => b.c0)), c1: Math.max(c1, ...overlapping.map((b) => b.c1)), entries: [...overlapping.flatMap((b) => b.entries), e] };
				for (const b of overlapping) levelBoxes.splice(levelBoxes.indexOf(b), 1);
				levelBoxes.push(merged);
			}
			for (const b of levelBoxes) {
				const ordered = b.entries.toSorted((a, z) => a.lineIndex - z.lineIndex || a.cell.startX - z.cell.startX);
				boxes.push({ r0: r, r1: r, c0: b.c0, c1: b.c1, text: normalizeCell(ordered.map((e) => e.cell.text).join(' ')), items: ordered.flatMap((e) => e.cell.items) });
			}
			r++;
		}
	});
	return boxes;
}

// ---- drawn grids: one row per ruled band, spans where a rule is missing ----
function drawnBoxes(t: any): Box[] {
	const { grid, cellItems } = t.meta;
	const { xs, ys, horizontals, verticals } = grid;
	const nRows = ys.length - 1;
	const nCols = xs.length - 1;
	const TOL = 4;
	const rowMiddle = (r: number) => (ys[r] + ys[r + 1]) / 2;
	const colMiddle = (c: number) => (xs[c] + xs[c + 1]) / 2;
	const hasV = (k: number, r: number) => verticals.some((v: any) => Math.abs(v.x - xs[k]) <= TOL && v.y <= rowMiddle(r) && v.y + v.height >= rowMiddle(r));
	const hasH = (r: number, c: number) => horizontals.some((h: any) => Math.abs(h.y - ys[r + 1]) <= TOL && h.x <= colMiddle(c) && h.x + h.width >= colMiddle(c));
	const covered = Array.from({ length: nRows }, () => Array<boolean>(nCols).fill(false));
	const boxes: Box[] = [];
	for (let r = 0; r < nRows; r++)
		for (let c = 0; c < nCols; c++) {
			if (covered[r][c]) continue;
			let c1 = c;
			while (c1 + 1 < nCols && !covered[r][c1 + 1] && !hasV(c1 + 1, r)) c1++;
			let r1 = r;
			const canGrow = (rr: number) => {
				for (let k = c; k <= c1; k++) if (covered[rr + 1][k] || hasH(rr, k)) return false;
				for (let k = c + 1; k <= c1; k++) if (hasV(k, rr + 1)) return false;
				if (c > 0 && !hasV(c, rr + 1) && !covered[rr + 1][c - 1]) return false;
				if (c1 + 1 < nCols && !hasV(c1 + 1, rr + 1)) return false;
				return true;
			};
			while (r1 + 1 < nRows && canGrow(r1)) r1++;
			const items: Item[] = [];
			for (let rr = r; rr <= r1; rr++) for (let k = c; k <= c1; k++) { covered[rr][k] = true; items.push(...cellItems[rr][k]); }
			boxes.push({ r0: r, r1, c0: c, c1, text: t.normalizeCell(items.length ? t.renderItems(items) : ''), items });
		}
	return boxes;
}

function toGrid(t: any) {
	const boxes = t.meta.kind === 'drawn' ? drawnBoxes(t) : textBoxes(t);
	if (!boxes.length) return null;
	// Compact away rows and columns with no text at all.
	const nR = Math.max(...boxes.map((b) => b.r1)) + 1;
	const nC = Math.max(...boxes.map((b) => b.c1)) + 1;
	const rowHasText = Array<boolean>(nR).fill(false);
	const colHasText = Array<boolean>(nC).fill(false);
	for (const b of boxes) if (b.text) {
		rowHasText[b.r0] = true;
		colHasText[b.c0] = true;
	}
	const remap = (keep: boolean[]) => { let k = 0; return keep.map((x) => (x ? k++ : -1)); };
	const rowMap = remap(rowHasText);
	const colMap = remap(colHasText);
	const nRows = rowHasText.filter(Boolean).length;
	const nCols = colHasText.filter(Boolean).length;
	if (!nRows || !nCols) return null;
	type Placed = Box & { row: number; col: number; rowSpan: number; colSpan: number };
	const placed: Placed[] = [];
	for (const b of boxes) {
		const rows = rowMap.slice(b.r0, b.r1 + 1).filter((x) => x >= 0);
		const cols = colMap.slice(b.c0, b.c1 + 1).filter((x) => x >= 0);
		if (!rows.length || !cols.length) continue;
		placed.push({ ...b, row: rows[0], col: cols[0], rowSpan: rows.length, colSpan: cols.length });
	}
	const slots = Array.from({ length: nRows }, () => Array<Placed | null>(nCols).fill(null));
	const kept: Placed[] = [];
	for (const p of placed.toSorted((a, b) => a.row - b.row || a.col - b.col)) {
		let free = true;
		for (let r = p.row; r < p.row + p.rowSpan; r++) for (let c = p.col; c < p.col + p.colSpan; c++) if (slots[r][c]) free = false;
		if (!free) {
			// Should not happen; fold the text into whoever holds the anchor slot.
			const holder = slots[p.row][p.col];
			if (holder && p.text) { holder.text = `${holder.text} ${p.text}`.trim(); holder.items.push(...p.items); }
			continue;
		}
		for (let r = p.row; r < p.row + p.rowSpan; r++) for (let c = p.col; c < p.col + p.colSpan; c++) slots[r][c] = p;
		kept.push(p);
	}
	for (let r = 0; r < nRows; r++) for (let c = 0; c < nCols; c++) if (!slots[r][c]) {
		const p: Placed = { r0: r, r1: r, c0: c, c1: c, row: r, col: c, rowSpan: 1, colSpan: 1, text: '', items: [] };
		slots[r][c] = p;
		kept.push(p);
	}
	kept.sort((a, b) => a.row - b.row || a.col - b.col);

	// Geometry. Items are in PDF space (y up, baseline at y, glyph height = font size).
	const all = kept.flatMap((p) => visible(p.items));
	const fontSize = weightedMedian(all.map((i) => [i.height, chars(i)])) || 10;
	const lineHeight = median((t.meta.lines ?? []).map((l: any) => l.baseHeight)) || fontSize;
	// Ink edges: pdf.js runs often carry leading/trailing spaces inside their width.
	const charWidth = (i: Item) => (i.text.length ? i.width / i.text.length : 0);
	const inkX0 = (i: Item) => i.x + (i.text.length - i.text.trimStart().length) * charWidth(i);
	const inkX1 = (i: Item) => i.x + i.width - (i.text.length - i.text.trimEnd().length) * charWidth(i);
	const x0 = (items: Item[]) => Math.min(...items.map(inkX0));
	const x1 = (items: Item[]) => Math.max(...items.map(inkX1));
	const em = fontSize;
	const near = (a: number, b: number) => Math.abs(a - b) <= 0.3 * em;
	// Per column, the left edges, right edges and centers of its single-column cells. A cell is left-, right- or
	// center-aligned when that edge (or center) lines up with other cells of the column; ties go to the column's majority.
	const colEdges = Array.from({ length: nCols }, () => ({ l: [] as number[], c: [] as number[], r: [] as number[] }));
	const edgesOf = (items: Item[]) => ({ l: x0(items), r: x1(items), c: (x0(items) + x1(items)) / 2 });
	for (const p of kept) {
		const its = visible(p.items);
		if (!its.length || p.colSpan > 1) continue;
		const e = edgesOf(its);
		for (const k of ['l', 'c', 'r'] as Align[]) colEdges[p.col][k].push(e[k]);
	}
	const candidates = (p: Placed): Align[] => {
		const its = visible(p.items);
		if (!its.length) return [];
		const e = edgesOf(its);
		if (p.colSpan > 1) {
			const lo = Math.min(...colEdges[p.col].l);
			const hi = Math.max(...colEdges[p.col + p.colSpan - 1].r);
			if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [];
			const out: Align[] = [];
			if (near(e.l, lo)) out.push('l');
			if (Math.abs(e.c - (lo + hi) / 2) <= 0.5 * em) out.push('c');
			if (near(e.r, hi)) out.push('r');
			return out;
		}
		const edges = colEdges[p.col];
		if (edges.l.length < 2) return [];
		const aligned = (['l', 'c', 'r'] as Align[]).filter((k) => colModes[p.col][k] !== null && near(e[k], colModes[p.col][k]!));
		if (aligned.length) return aligned;
		// A lone cell (often a header) set centered in the column's full extent.
		const lo = Math.min(...edges.l);
		const hi = Math.max(...edges.r);
		return Math.abs(e.c - (lo + hi) / 2) <= 0.5 * em && e.l - lo >= em && hi - e.r >= em ? ['c'] : [];
	};
	// Column alignment: the edge (left, center, right) that most cells share; a tie (equal-width cells) stays unknown.
	const modeOf = (values: number[]) => {
		let best: { v: number; n: number } = { v: NaN, n: 0 };
		for (const v of values) {
			const n = values.filter((w) => near(v, w)).length;
			if (n > best.n) best = { v, n };
		}
		return best;
	};
	const colModes = colEdges.map((edges) => {
		const m = { l: modeOf(edges.l), c: modeOf(edges.c), r: modeOf(edges.r) };
		return { l: m.l.n >= 2 ? m.l.v : null, c: m.c.n >= 2 ? m.c.v : null, r: m.r.n >= 2 ? m.r.v : null, counts: { l: m.l.n, c: m.c.n, r: m.r.n } };
	});
	// Among edges most cells share, the one they share most tightly wins; equal-width columns (all tight) stay unknown.
	const colDominant = colModes.map((m, col) => {
		const n = colEdges[col].l.length;
		if (n < 2) return null;
		const spread = (k: Align) => colEdges[col][k].reduce((t, v) => t + Math.min(Math.abs(v - (m[k] ?? v)), em), 0) / n;
		const ranked = (['l', 'c', 'r'] as Align[])
			.filter((k) => m[k] !== null && m.counts[k] >= Math.max(2, 0.5 * n))
			.map((k) => ({ k, s: spread(k) }))
			.toSorted((a, b) => a.s - b.s);
		if (!ranked.length) return null;
		if (ranked.length > 1 && ranked[1].s - ranked[0].s < 0.05 * em) return null;
		return ranked[0].k;
	});
	const alignOf = (p: Placed): Align | null => {
		const cand = candidates(p);
		if (p.colSpan === 1 && colDominant[p.col] && cand.includes(colDominant[p.col]!)) return colDominant[p.col];
		return cand.length === 1 ? cand[0] : null;
	};
	const aligns = new Map(kept.map((p) => [p, alignOf(p)]));
	// Indent is measured in left-aligned columns only, from the leftmost left-aligned (or unaligned) cell.
	const colMin = Array<number>(nCols).fill(Infinity);
	for (const p of kept) {
		const its = visible(p.items);
		const a = aligns.get(p);
		if (!its.length || p.colSpan > 1 || a === 'r' || a === 'c') continue;
		colMin[p.col] = Math.min(colMin[p.col], x0(its));
	}
	const rowTop = Array<number>(nRows).fill(NaN);
	const rowBottom = Array<number>(nRows).fill(NaN);
	for (const p of kept) {
		if (p.rowSpan > 1) continue;
		for (const i of visible(p.items)) {
			rowTop[p.row] = Number.isNaN(rowTop[p.row]) ? i.y + i.height : Math.max(rowTop[p.row], i.y + i.height);
			rowBottom[p.row] = Number.isNaN(rowBottom[p.row]) ? i.y : Math.min(rowBottom[p.row], i.y);
		}
	}
	const gapAbove = rowTop.map((top, r) => {
		let prev = r - 1;
		while (prev >= 0 && Number.isNaN(rowBottom[prev])) prev--;
		if (prev < 0 || Number.isNaN(top)) return 0;
		return round(Math.max(0, (rowBottom[prev] - top) / lineHeight));
	});

	const cells = kept.map((p) => {
		const its = visible(p.items);
		const align = aligns.get(p) ?? null;
		const dominant = colDominant[p.col];
		const leftAligned = align !== 'r' && align !== 'c' && dominant !== 'r' && dominant !== 'c';
		const indent = its.length && leftAligned && Number.isFinite(colMin[p.col]) ? Math.max(0, (x0(its) - colMin[p.col]) / em) : 0;
		const size = its.length ? its.reduce((s, i) => s + i.height * chars(i), 0) / its.reduce((s, i) => s + chars(i), 0) : em;
		return {
			text: p.text,
			row: p.row,
			col: p.col,
			rowSpan: p.rowSpan,
			colSpan: p.colSpan,
			refs: [],
			nested: false,
			style: {
				th: false,
				inThead: false,
				inTfoot: false,
				bold: its.length > 0 && share(its, isBold) >= 0.9,
				italic: its.length > 0 && share(its, isItalic) >= 0.9,
				link: false,
				shaded: false,
				align,
				indent: round(indent),
				fontScale: its.length ? round(size / em) : 1,
				gapAbove: gapAbove[p.row],
			},
		};
	});

	// Table bbox in the page's displayed orientation, origin top-left.
	let bx0 = Math.min(...all.map((i) => i.x));
	let bx1 = Math.max(...all.map((i) => i.x + i.width));
	let byTop = Math.max(...all.map((i) => i.y + i.height));
	let byBot = Math.min(...all.map((i) => i.y - 0.25 * i.height));
	if (t.meta.kind === 'drawn') {
		const { xs, ys } = t.meta.grid;
		bx0 = Math.min(bx0, xs[0]); bx1 = Math.max(bx1, xs.at(-1));
		byTop = Math.max(byTop, ys[0]); byBot = Math.min(byBot, ys.at(-1));
	}
	const turn = hook.turns.get(t.pageNumber);
	const unturn = (x: number, y: number) => {
		if (!turn) return { x, y };
		const u = x - turn.offsetX;
		const v = y - turn.offsetY;
		return { x: u * turn.cos - v * turn.sin, y: u * turn.sin + v * turn.cos };
	};
	const corners = [unturn(bx0, byTop), unturn(bx1, byBot), unturn(bx0, byBot), unturn(bx1, byTop)];
	const H = hook.pageSizes.get(t.pageNumber)?.height ?? 0;
	const bbox = [
		Math.min(...corners.map((c) => c.x)),
		H - Math.max(...corners.map((c) => c.y)),
		Math.max(...corners.map((c) => c.x)),
		H - Math.min(...corners.map((c) => c.y)),
	].map((n) => round(n, 1));

	return {
		page: t.pageNumber,
		kind: t.meta.kind,
		turned: Boolean(turn),
		bbox,
		grid: { source: 'pdf', nRows, nCols, cells, caption: null, attrs: {}, depth: 0 },
	};
}

(async () => {
	const args = process.argv.slice(2);
	const file = args[0];
	const maxPagesAt = args.indexOf('--max-pages');
	const maxPages = maxPagesAt >= 0 ? Number(args[maxPagesAt + 1]) : 40;
	await parsePdfBufferToPositionalMarkdown(readFileSync(file), { start: 1, end: maxPages });
	const out: string[] = [];
	for (const t of collected) {
		if (!t.meta) continue;
		try {
			const g = toGrid(t);
			if (g) out.push(JSON.stringify(g));
		} catch (e) {
			process.stderr.write(`table on page ${t.pageNumber} failed: ${String(e).slice(0, 200)}\n`);
		}
	}
	process.stdout.write(out.length ? out.join('\n') + '\n' : '');
	process.exit(0);
})();
