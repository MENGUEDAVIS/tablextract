"""PDF competitor adapters: run one tool on one page of a PDF and return the table that matches the
given bbox as a grid, then convert it to the canonical form of docs/output-spec.md.

Task (from run.py): {id, file, page (1-based), bbox [x0, y0, x1, y1] (PDF points, origin top-left, as
pdf.js shows the page), page_w, page_h, page_file}. Every tool reads page_file, the page alone as a
1-page PDF (prepared once, untimed), so all tools get the same input and whole-document tools do
not pay for the rest of the file.

Each `init_<tool>()` returns `run(task) -> Table | None` (None: no table found). A Table is
{rows: [[str]] (covered slots of a spanning cell are ""), spans: [[r, c, rowSpan, colSpan]] (spanning
cells only), header_rows: int | None (None: the tool does not say), sections: [row indices], meta}.
Runs inside data/ext/venv-baselines (TATR, Docling, Unstructured, camelot, tabula, pdfplumber) or
data/ext/venv-pdf (Marker); see pipeline/bench/pdf/run.py.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Any, Callable

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
WS = re.compile(r"\s+")
PAD = float(os.environ.get("PDF_PAD", "3"))  # points of slack around the table bbox for tools that take an area

Table = dict
Runner = Callable[[dict], "Table | None"]


def clean_text(s: Any) -> str:
    return WS.sub(" ", str(s)).strip() if s is not None else ""


def clean_path(parts) -> list[str]:
    out: list[str] = []
    for p in parts:
        p = clean_text(p)
        if p and (not out or out[-1] != p):
            out.append(p)
    return out


def padded(task, pad=PAD):
    x0, y0, x1, y1 = task["bbox"]
    w, h = task.get("page_w") or 1e9, task.get("page_h") or 1e9
    return [max(0.0, x0 - pad), max(0.0, y0 - pad), min(w, x1 + pad), min(h, y1 + pad)]


def iou(a, b) -> float:
    ix = max(0.0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0.0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def pick(cands, bbox):
    """cands: [(bbox_top_left_points, payload)] -> (payload, iou) of the best overlap, or (None, 0)."""
    best, score = None, 0.0
    for bb, payload in cands:
        s = iou(bb, bbox)
        if s > score:
            best, score = payload, s
    return best, score


def table(rows, spans=None, header_rows=None, sections=None, **meta) -> Table:
    rows = [[clean_text(v) for v in r] for r in rows]
    n = max((len(r) for r in rows), default=0)
    rows = [r + [""] * (n - len(r)) for r in rows]
    return {"rows": rows, "spans": [list(s) for s in (spans or []) if s[2] > 1 or s[3] > 1], "header_rows": header_rows, "sections": sorted(sections or []), "meta": meta}


def from_cells(cells, header_rows=None, sections=None, **meta) -> Table:
    """cells: [(row, col, rowSpan, colSpan, text)] with explicit positions."""
    nr = max((r + rs for r, _, rs, _, _ in cells), default=0)
    nc = max((c + cs for _, c, _, cs, _ in cells), default=0)
    rows = [[""] * nc for _ in range(nr)]
    spans = []
    for r, c, rs, cs, text in cells:
        if rows[r][c] == "":
            rows[r][c] = clean_text(text)
        if rs > 1 or cs > 1:
            spans.append([r, c, rs, cs])
    return table(rows, spans, header_rows, sections, **meta)


def from_html(html: str, **meta) -> Table | None:
    """An HTML <table> with rowspan/colspan -> Table; header rows = leading rows in <thead> or all <th>."""
    from lxml import html as lhtml

    root = lhtml.fromstring(html)
    tabs = [root] if root.tag == "table" else root.xpath("//table")
    if not tabs:
        return None
    occupied: set = set()
    cells, heads = [], []
    for r, tr in enumerate(tabs[0].xpath(".//tr")):
        tds = tr.xpath("./th | ./td")
        heads.append(any(a.tag == "thead" for a in tr.iterancestors()) or (bool(tds) and all(c.tag == "th" for c in tds)))
        c = 0
        for td in tds:
            while (r, c) in occupied:
                c += 1
            rs = max(1, int(td.get("rowspan", "1") or 1)) if str(td.get("rowspan", "1")).isdigit() else 1
            cs = max(1, int(td.get("colspan", "1") or 1)) if str(td.get("colspan", "1")).isdigit() else 1
            for i in range(rs):
                for j in range(cs):
                    occupied.add((r + i, c + j))
            cells.append((r, c, rs, cs, td.text_content()))
            c += cs
    nh = 0
    for h in heads:
        if not h:
            break
        nh += 1
    return from_cells(cells, header_rows=nh, **meta)


# ---------------------------------------------------------------- canonical form


def canonical(t: Table | None) -> list[list[dict]]:
    """Header rows -> column paths (first row when the tool does not say), other rows -> records.
    Covered slots of spanning cells repeat the spanning text (paths and values), as night 1's
    Docling converter does."""
    if not t or not t["rows"]:
        return []
    rows = [list(r) for r in t["rows"]]
    for r, c, rs, cs in t["spans"]:
        for i in range(r, min(r + rs, len(rows))):
            for j in range(c, min(c + cs, len(rows[i]))):
                if (i, j) != (r, c):
                    rows[i][j] = rows[r][c]
    if t["header_rows"] is None:
        # first non-empty row is the header (leading empty rows are layout slivers)
        first = next((i for i, r in enumerate(rows) if any(r)), len(rows))
        rows = rows[first:]
        t = dict(t, sections=[s - first for s in t.get("sections") or [] if s >= first])
        nh = 1
    else:
        nh = t["header_rows"]
    nh = min(nh, len(rows))
    ncols = max((len(r) for r in rows), default=0)
    paths = [clean_path([row[c] for row in rows[:nh]]) for c in range(ncols)]
    sections = set(t.get("sections") or [])
    records, section = [], None
    for i in range(nh, len(rows)):
        row = rows[i]
        if i in sections:
            section = clean_text(" ".join(dict.fromkeys(v for v in row if v))) or section
            continue
        rec = [{"path": ["_section"], "value": section}] if section else []
        rec += [{"path": paths[c], "value": v} for c, v in enumerate(row) if v]
        if any(e["path"] != ["_section"] for e in rec):
            records.append(rec)
    return records


# ---------------------------------------------------------------- pdfplumber


def _pdfplumber(settings: dict | None) -> Runner:
    import pdfplumber

    def run(task):
        with pdfplumber.open(task["page_file"]) as pdf:
            page = pdf.pages[0]
            x0, y0, x1, y1 = padded(task)
            # page.bbox can start at a non-zero origin (mediabox offset); the task bbox is relative to it
            ox, oy = page.bbox[0], page.bbox[1]
            area = (ox + x0, oy + y0, min(page.bbox[2], ox + x1), min(page.bbox[3], oy + y1))
            if settings is None:
                # ruling-line mode: whole page, best overlap (a crop to a text-tight bbox cuts off the table's own
                # border lines, which this mode needs; same rule as camelot lattice)
                tabs = page.find_tables()
                t, score = pick([([b[0] - ox, b[1] - oy, b[2] - ox, b[3] - oy], t) for t in tabs for b in [t.bbox]], task["bbox"])
                if t is None:
                    return None
            else:
                crop = page.crop(area, strict=False)
                tabs = crop.find_tables(settings)
                if not tabs:
                    return None
                t = max(tabs, key=lambda t: (t.bbox[2] - t.bbox[0]) * (t.bbox[3] - t.bbox[1]))
            text = t.extract()
            cols = [c.bbox for c in t.columns]
            rws = [r.bbox for r in t.rows]
            cells = []
            for r, row in enumerate(t.rows):
                for c, bb in enumerate(row.cells):
                    if bb is None:
                        continue
                    cs = sum(1 for k, cb in enumerate(cols) if k >= c and bb[0] - 1 <= (cb[0] + cb[2]) / 2 <= bb[2] + 1)
                    rs = sum(1 for k, rb in enumerate(rws) if k >= r and bb[1] - 1 <= (rb[1] + rb[3]) / 2 <= bb[3] + 1)
                    cells.append((r, c, max(1, rs), max(1, cs), text[r][c] if c < len(text[r]) else ""))
            return from_cells(cells, n_tables=len(tabs))

    return run


def init_pdfplumber() -> Runner:
    return _pdfplumber(None)  # default settings (ruling lines)


def init_pdfplumber_text() -> Runner:
    return _pdfplumber({"vertical_strategy": "text", "horizontal_strategy": "text"})


# ---------------------------------------------------------------- camelot


def _camelot(flavor: str) -> Runner:
    import camelot

    def run(task):
        h = task["page_h"]
        if flavor == "lattice":
            # lattice finds ruled tables itself; an explicit area adds its own edges as ruling lines
            # (empty sliver rows/columns when the area is a little larger than the drawn grid)
            tabs = camelot.read_pdf(task["page_file"], pages="1", flavor=flavor, suppress_stdout=True)
            t, score = pick([([b[0], h - b[3], b[2], h - b[1]], t) for t in tabs for b in [t._bbox]], task["bbox"])
            if t is None:
                return None
        else:
            x0, y0, x1, y1 = padded(task)
            area = f"{x0},{h - y0},{x1},{h - y1}"  # left-top and right-bottom, PDF space (origin bottom-left)
            tabs = camelot.read_pdf(task["page_file"], pages="1", flavor=flavor, table_areas=[area], suppress_stdout=True)
            if not len(tabs):
                return None
            t = max(tabs, key=lambda t: t.df.shape[0] * t.df.shape[1])
            score = None
        rows = t.df.astype(str).values.tolist()
        spans = []
        if flavor == "lattice":
            # cells joined by a missing ruling line form one spanning cell (when the union is a rectangle)
            cells = t.cells
            nr, nc = len(cells), len(cells[0]) if cells else 0
            parent = {(r, c): (r, c) for r in range(nr) for c in range(nc)}

            def find(x):
                while parent[x] != x:
                    parent[x] = parent[parent[x]]
                    x = parent[x]
                return x

            for r in range(nr):
                for c in range(nc):
                    if c + 1 < nc and not cells[r][c].right and not cells[r][c + 1].left:
                        parent[find((r, c))] = find((r, c + 1))
                    if r + 1 < nr and not cells[r][c].bottom and not cells[r + 1][c].top:
                        parent[find((r, c))] = find((r + 1, c))
            groups: dict = {}
            for k in parent:
                groups.setdefault(find(k), []).append(k)
            for g in groups.values():
                if len(g) < 2:
                    continue
                rs = [r for r, _ in g]
                cs = [c for _, c in g]
                r0, c0, r1, c1 = min(rs), min(cs), max(rs), max(cs)
                if (r1 - r0 + 1) * (c1 - c0 + 1) != len(g) or r1 >= len(rows) or c1 >= len(rows[0]):
                    continue
                text = " ".join(rows[r][c] for r, c in sorted(g) if clean_text(rows[r][c]))
                for r, c in g:
                    rows[r][c] = ""
                rows[r0][c0] = text
                spans.append([r0, c0, r1 - r0 + 1, c1 - c0 + 1])
        return table(rows, spans, n_tables=len(tabs), **({"iou": round(score, 3)} if score is not None else {}))

    return run


def init_camelot_lattice() -> Runner:
    return _camelot("lattice")


def init_camelot_stream() -> Runner:
    return _camelot("stream")


# ---------------------------------------------------------------- tabula


def init_tabula() -> Runner:
    import tabula

    def run(task):
        x0, y0, x1, y1 = padded(task)
        # default extraction method (tabula decides lattice vs stream per page), area = the table bbox
        tabs = tabula.read_pdf(task["page_file"], pages=1, area=[y0, x0, y1, x1], guess=False, output_format="json", multiple_tables=True, silent=True)
        tabs = [t for t in tabs or [] if t.get("data")]
        if not tabs:
            return None
        t = max(tabs, key=lambda t: len(t["data"]) * max(len(r) for r in t["data"]))
        rows = [[c.get("text", "") for c in r] for r in t["data"]]
        return table(rows, extraction=t.get("extraction_method"), n_tables=len(tabs))

    return run


# ---------------------------------------------------------------- docling (PDF pipeline)


def init_docling() -> Runner:
    from docling.datamodel.base_models import InputFormat
    from docling.datamodel.pipeline_options import PdfPipelineOptions
    from docling.document_converter import DocumentConverter, PdfFormatOption

    # born-digital PDFs: the text layer is used, OCR off; TableFormer in its default (accurate) mode
    opts = PdfPipelineOptions(do_ocr=False, do_table_structure=True)
    conv = DocumentConverter(allowed_formats=[InputFormat.PDF], format_options={InputFormat.PDF: PdfFormatOption(pipeline_options=opts)})

    def run(task):
        doc = conv.convert(task["page_file"]).document
        cands = []
        for t in doc.tables:
            if not t.prov:
                continue
            p = t.prov[0]
            h = doc.pages[p.page_no].size.height
            bb = p.bbox.to_top_left_origin(page_height=h)
            cands.append(([bb.l, bb.t, bb.r, bb.b], t))
        t, score = pick(cands, task["bbox"])
        if t is None:
            return None
        data = t.data
        nr, nc = data.num_rows, data.num_cols
        grid = [[None] * nc for _ in range(nr)]
        cells = []
        for c in data.table_cells:
            r0, c0 = c.start_row_offset_idx, c.start_col_offset_idx
            if r0 >= nr or c0 >= nc:
                continue
            rs = max(1, min(c.end_row_offset_idx, nr) - r0)
            cs = max(1, min(c.end_col_offset_idx, nc) - c0)
            cells.append((r0, c0, rs, cs, c.text))
            for r in range(r0, r0 + rs):
                for k in range(c0, c0 + cs):
                    grid[r][k] = c
        nh = 0
        for row in grid:
            cs = [c for c in row if c is not None]
            if cs and all(c.column_header for c in cs):
                nh += 1
            else:
                break
        sections = [i for i, row in enumerate(grid) if i >= nh and [c for c in row if c] and all(c.row_section for c in row if c)]
        return from_cells(cells, header_rows=nh, sections=sections, iou=round(score, 3), n_tables=len(cands))

    return run


# ---------------------------------------------------------------- Table Transformer (TATR)

TATR_DIR = os.path.join(ROOT, "data/ext/table-transformer")
TATR_DET = "microsoft/table-transformer-detection"
TATR_STR = "microsoft/table-transformer-structure-recognition-v1.1-all"


def init_tatr(use_bbox=False) -> Runner:
    """Detection + structure recognition (Hugging Face weights of the official checkpoints) with the
    official post-processing from microsoft/table-transformer src/inference.py (objects_to_crops,
    objects_to_structures, structure_to_cells). Page rendered at 150 dpi; tokens are the PDF's words
    (PyMuPDF, as in PubTables-1M). use_bbox: skip detection and crop the given table bbox instead (structure
    recognition only, as TATR is evaluated on table-structure benchmarks)."""
    import types

    import fitz
    import torch
    from transformers import TableTransformerForObjectDetection

    # inference.py imports the repo's training code (main, detr models) at module level; the
    # functions used here do not need it
    for name in ("main", "models"):
        m = types.ModuleType(name)
        m.get_model = m.build_model = None
        sys.modules.setdefault(name, m)
    sys.path.insert(0, os.path.join(TATR_DIR, "src"))
    import inference as tatr  # noqa: E402

    torch.set_num_threads(int(os.environ.get("TATR_THREADS", "4")))
    dev = os.environ.get("TATR_DEVICE") or ("mps" if torch.backends.mps.is_available() else "cpu")
    det = TableTransformerForObjectDetection.from_pretrained(TATR_DET).to(dev).eval()
    stm = TableTransformerForObjectDetection.from_pretrained(TATR_STR).to(dev).eval()
    det_names = {v: k for k, v in tatr.get_class_map("detection").items()}
    str_names = {v: k for k, v in tatr.get_class_map("structure").items()}
    zoom = 150 / 72

    def forward(model, img, transform):
        x = transform(img).unsqueeze(0).to(dev)
        with torch.no_grad():
            out = model(pixel_values=x)
        return {"pred_logits": out.logits.float().cpu(), "pred_boxes": out.pred_boxes.float().cpu()}

    def run(task):
        from PIL import Image

        doc = fitz.open(task["page_file"])
        page = doc[0]
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
        img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        m = page.rotation_matrix * fitz.Matrix(zoom, zoom)
        tokens = []
        for i, w in enumerate(page.get_text("words")):
            r = fitz.Rect(w[:4]) * m
            tokens.append({"bbox": [r.x0, r.y0, r.x1, r.y1], "text": w[4], "block_num": w[5], "line_num": w[6], "span_num": w[7], "flags": 0})
        doc.close()
        target = [v * zoom for v in task["bbox"]]
        if use_bbox:
            objs = [{"label": "table", "score": 1.0, "bbox": target}]
        else:
            objs = tatr.outputs_to_objects(forward(det, img, tatr.detection_transform), img.size, det_names)
            objs = [o for o in objs if o["score"] >= tatr.detection_class_thresholds[o["label"]]]
        best, score = pick([(o["bbox"], o) for o in objs], target)
        if best is None:
            return None
        crop = tatr.objects_to_crops(img, [dict(t, bbox=list(t["bbox"])) for t in tokens], [best], tatr.detection_class_thresholds, padding=10)[0]
        sobjs = tatr.outputs_to_objects(forward(stm, crop["image"], tatr.structure_transform), crop["image"].size, str_names)
        structures = tatr.objects_to_structures(sobjs, crop["tokens"], tatr.structure_class_thresholds)
        if not structures:
            return None
        cells, _ = tatr.structure_to_cells(structures[0], crop["tokens"])
        if not cells:
            return None
        out, header_rows, sections = [], set(), set()
        for c in cells:
            r0, c0 = min(c["row_nums"]), min(c["column_nums"])
            out.append((r0, c0, len(c["row_nums"]), len(c["column_nums"]), c.get("cell text", "")))
            if c.get("column header"):
                header_rows.update(c["row_nums"])
            if c.get("projected row header"):
                sections.add(r0)
        nh = 0
        while nh in header_rows:
            nh += 1
        return from_cells(out, header_rows=nh, sections=sections, iou=round(score, 3), n_tables=len(objs), rotated=best["label"] == "table rotated")

    return run


# ---------------------------------------------------------------- unstructured


def _unstructured(strategy: str) -> Runner:
    os.environ.setdefault("UNSTRUCTURED_DISABLE_NOTICE", "1")
    from unstructured.partition.pdf import partition_pdf

    def run(task):
        els = partition_pdf(filename=task["page_file"], strategy=strategy, infer_table_structure=True, languages=["eng"])
        cands = []
        for e in els:
            if e.category != "Table":
                continue
            co = e.metadata.coordinates
            if co is None or not co.points:
                cands.append(([0, 0, task["page_w"], task["page_h"]], e))
                continue
            sx = task["page_w"] / co.system.width if co.system and co.system.width else 1
            sy = task["page_h"] / co.system.height if co.system and co.system.height else 1
            xs = [p[0] for p in co.points]
            ys = [p[1] for p in co.points]
            cands.append(([min(xs) * sx, min(ys) * sy, max(xs) * sx, max(ys) * sy], e))
        e, score = pick(cands, task["bbox"])
        if e is None:
            return None
        html = getattr(e.metadata, "text_as_html", None)
        if html:
            t = from_html(html, iou=round(score, 3), n_tables=len(cands))
            if t:
                return t
        # no structure: one cell per line of the element text
        return table([[l] for l in str(e).split("\n") if l.strip()], iou=round(score, 3), n_tables=len(cands), structure=False)

    return run


def init_unstructured_hires() -> Runner:
    return _unstructured("hi_res")


def init_unstructured_fast() -> Runner:
    return _unstructured("fast")


# ---------------------------------------------------------------- marker (data/ext/venv-pdf)


def init_marker() -> Runner:
    """Marker's table-only converter (TableConverter) in its default mode off CUDA ("fast": PDF text
    layer, in-process Indra ONNX layout/OCR, no LLM), JSON output; Table blocks carry HTML + bbox."""
    from marker.config.parser import ConfigParser
    from marker.converters.table import TableConverter
    from marker.models import create_model_dict

    models = create_model_dict(load_indra=True, no_server=True)
    cp = ConfigParser({"mode": "fast", "output_format": "json", "disable_tqdm": True})
    conv = TableConverter(config=cp.generate_config_dict(), artifact_dict=models, processor_list=None, renderer=cp.get_renderer())

    def blocks(node):
        if getattr(node, "block_type", None) == "Table":
            yield node
        for ch in getattr(node, "children", None) or []:
            yield from blocks(ch)

    def run(task):
        doc = conv(task["page_file"])
        cands = [(list(b.bbox), b) for b in blocks(doc)]
        b, score = pick(cands, task["bbox"])
        if b is None:
            return None
        return from_html(b.html, iou=round(score, 3), n_tables=len(cands))

    return run


ADAPTERS: dict[str, Callable[[], Runner]] = {
    "marker": init_marker,
    "pdfplumber": init_pdfplumber,
    "pdfplumber-text": init_pdfplumber_text,
    "camelot-lattice": init_camelot_lattice,
    "camelot-stream": init_camelot_stream,
    "tabula": init_tabula,
    "docling": init_docling,
    "tatr": init_tatr,
    "tatr-crop": lambda: init_tatr(use_bbox=True),
    "unstructured-fast": init_unstructured_fast,
    "unstructured-hires": init_unstructured_hires,
}
