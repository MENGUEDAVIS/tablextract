"""Competitor adapters: run one tool on a single-table HTML string and convert its output
to the canonical form of docs/output-spec.md.

Each `init_<tool>()` returns a function `html -> (records, raw)` where `records` is a list of
records, each a list of {"path": [...], "value": "..."} entries (non-empty values only).
Runs inside data/ext/venv-baselines (see the header of pipeline/baselines/run.py).
"""

from __future__ import annotations

import io
import os
import re
from typing import Any, Callable

Entry = dict
Record = list
Adapter = Callable[[str], "tuple[list[Record], Any]"]

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
WS = re.compile(r"\s+")


def clean_text(s: Any) -> str:
    return WS.sub(" ", str(s)).strip()


def clean_path(parts) -> list[str]:
    """Strip levels, drop empty ones and collapse consecutive duplicates (colspan/rowspan repeats)."""
    out: list[str] = []
    for p in parts:
        p = clean_text(p)
        if p and (not out or out[-1] != p):
            out.append(p)
    return out


def entry(path, value) -> Entry | None:
    v = clean_text(value) if value is not None else ""
    return {"path": clean_path(path), "value": v} if v else None


def record(entries) -> Record:
    return [e for e in entries if e]


def keep(records) -> list[Record]:
    return [r for r in records if r]


def header_paths(header_rows: list[list[str]], ncols: int) -> list[list[str]]:
    """Per column, header texts top-down with duplicates from spans collapsed."""
    return [clean_path([row[c] if c < len(row) else "" for row in header_rows]) for c in range(ncols)]


# ---------------------------------------------------------------- pandas

UNNAMED = re.compile(r"^Unnamed: \d+(_level_\d+)?$")
MANGLED = re.compile(r"^(.*)\.(\d+)$")


def init_pandas() -> Adapter:
    import numpy as np
    import pandas as pd

    def level_text(level) -> str | None:
        if isinstance(level, (int, np.integer)) and not isinstance(level, bool):
            return None  # default RangeIndex label: no header
        s = str(level)
        return None if UNNAMED.match(s) else s

    def run(html: str):
        df = pd.read_html(io.StringIO(html))[0]
        cols = list(df.columns)
        colset = set(cols)
        paths = []
        for c in cols:
            levels = list(c) if isinstance(c, tuple) else [c]
            # undo read_html's de-duplication suffix ("Votes.1") when the unsuffixed column exists
            last = levels[-1]
            if isinstance(last, str):
                m = MANGLED.match(last)
                if m:
                    base = tuple(levels[:-1] + [m.group(1)]) if isinstance(c, tuple) else m.group(1)
                    if base in colset:
                        levels[-1] = m.group(1)
            paths.append(clean_path([t for t in (level_text(l) for l in levels) if t is not None]))
        records = []
        for row in df.itertuples(index=False, name=None):
            records.append(record(entry(paths[i], v) for i, v in enumerate(row) if not pd.isna(v)))
        raw = {"columns": [list(map(str, c)) if isinstance(c, tuple) else str(c) for c in cols], "data": [[None if pd.isna(v) else str(v) for v in row] for row in df.itertuples(index=False, name=None)]}
        return keep(records), raw

    return run


# ---------------------------------------------------------------- html-table-rescuer

DITO = re.compile(r"^dito \((.*)\)$", re.S)
# link text may hold one level of brackets ("[[ 56 ]](#cite)"), URLs may hold parentheses ("Ben_(album)")
MD_LINK = re.compile(r"\[((?:[^\[\]]|\[[^\[\]]*\])*)\]\((?:[^()\s]|\([^()\s]*\))*\)")
MD_BOLD = re.compile(r"\*\*(.+?)\*\*")
MD_ITALIC = re.compile(r"(?<![\w_])_(.+?)_(?![\w_])")


def unmarkdown(s: str) -> str:
    """Decode html-table-rescuer's cell markdown (default config keeps links, bold, italic)."""
    m = DITO.match(s)
    if m:  # rowspan continuation written as 'dito (<value>)' by the default fill_dito strategy
        s = m.group(1)
    s = s.replace("<br>", " ")
    for _ in range(3):  # nested links/images
        s2 = MD_LINK.sub(r"\1", s)
        if s2 == s:
            break
        s = s2
    s = MD_BOLD.sub(r"\1", s)
    s = MD_ITALIC.sub(r"\1", s)
    return clean_text(s.replace("\\|", "|"))


def init_rescuer() -> Adapter:
    from html_table_rescuer import TableParser

    def run(html: str):
        tables = TableParser(html).parse()
        tables = [t for t in tables if t is not None]
        if not tables:
            return [], None
        t = tables[0]
        generated = all(h == f"Column {i + 1}" for i, h in enumerate(t.headers))
        paths = [[] if generated else clean_path(unmarkdown(p) for p in h.split(" - ")) for h in t.headers]
        records = [record(entry(paths[i] if i < len(paths) else [], unmarkdown(v)) for i, v in enumerate(row)) for row in t.rows]
        return keep(records), {"headers": t.headers, "rows": t.rows, "caption": t.caption}

    return run


# ---------------------------------------------------------------- tabulate-html

def init_tabulate() -> Adapter:
    from lxml import html as lhtml
    from tabulate_html import ParseStrategy, TableParser

    parser = TableParser(strategy=ParseStrategy.STRIP_TAGS)

    def leading_th_rows(html: str) -> list[int]:
        # same row enumeration as tabulate-html (.//tr of the first table, ./td|./th cells)
        root = lhtml.fromstring(html)
        tables = root.xpath("//table") if root.tag != "table" else [root]
        if not tables:
            return [0]
        out = []
        for i, tr in enumerate(tables[0].xpath(".//tr")):
            cells = tr.xpath("./td | ./th")
            if cells and all(c.tag == "th" for c in cells):
                out.append(i)
            else:
                break
        return out or [0]

    def run(html: str):
        hr = leading_th_rows(html)
        rows = parser.parse(html, header_rows=hr)
        records = []
        for row in rows:
            records.append(record(entry([] if re.fullmatch(r"column_\d+", k) else k.split("_"), v) for k, v in row.items()))
        return keep(records), {"header_rows": hr, "rows": rows}

    return run


# ---------------------------------------------------------------- h-rots

def init_hrots() -> Adapter:
    from h_rots import parse

    def flatten(prefix: list[str], key: str, value, out: list):
        parts = [p for p in key.split(".") if not re.fullmatch(r"COL_\d+", p)]
        if parts and parts[-1] == "Footnote" and (key == "Table.Footnote" or key.endswith(".Footnote")):
            return  # table notes, not record values
        if parts and parts[-1] == "Section":
            out.append(entry(["_section"], value))
            return
        path = prefix + parts
        if isinstance(value, dict):
            for k, v in value.items():
                flatten(path, str(k), v, out)
        elif isinstance(value, list):
            for v in value:
                if isinstance(v, dict):
                    for k, vv in v.items():
                        flatten(path, str(k), vv, out)
                else:
                    out.append(entry(path, v))
        else:
            out.append(entry(path, value))

    def run(html: str):
        recs = parse(html)
        records = []
        for r in recs:
            out: list = []
            for k, v in r.items():
                flatten([], str(k), v, out)
            records.append(record(out))
        return keep(records), recs

    return run


# ---------------------------------------------------------------- tablextract (run only; CC-BY-SA, nothing copied)

def init_tablextract() -> Adapter:
    os.environ.setdefault("NLTK_DATA", os.path.join(ROOT, "data/ext/nltk_data"))
    from selenium.webdriver import Chrome
    from selenium.webdriver.chrome.options import Options

    import tablextract
    import tablextract.table_processing as tp
    import tablextract.utils as tu

    state: dict = {}

    # tablextract drives a Selenium Firefox through an API removed in Selenium 4, and headless
    # Firefox does not start in this environment, so the same rendering script runs in headless Chrome.
    def get_driver(headless=True, disable_images=True, open_links_same_tab=False):
        if "d" not in state:
            o = Options()
            o.add_argument("--headless=new")
            o.add_argument("--blink-settings=imagesEnabled=false")
            d = Chrome(options=o)
            d.set_page_load_timeout(15)
            state["d"] = d
        return state["d"]

    tu.get_driver = get_driver
    tp.cache = lambda target, args, identifier=None, cache_life=0: target(*args)  # no on-disk page cache

    tmpdir = os.path.join(ROOT, "data/ext/tmp-tablextract")
    os.makedirs(tmpdir, exist_ok=True)
    path = os.path.join(tmpdir, f"{os.getpid()}.html")

    def split(k: str) -> list[str]:
        return [] if re.fullmatch(r"attribute_\d+", k) else k.split("·")

    def run(html: str):
        with open(path, "w", encoding="utf-8") as f:
            f.write('<!doctype html><html><head><meta charset="utf-8"></head><body>' + html + "</body></html>")
        ts = tablextract.tables("file://" + path)
        if not ts:
            return [], None
        t = ts[0]
        if t.error:
            raise RuntimeError("tablextract: " + t.error.strip().splitlines()[-1])
        records = []
        for r in t.record or []:
            if t.kind == "matrix":
                # one record per data cell: {row-header-key: row label, attribute_0: column header, attribute_1: value}
                rk = next((k for k in r if k not in ("attribute_0", "attribute_1")), None)
                records.append(record([entry(split(rk), r[rk]) if rk is not None else None, entry(split(str(r.get("attribute_0", ""))), r.get("attribute_1"))]))
            else:
                records.append(record(entry(split(k), v) for k, v in r.items()))
        return keep(records), {"kind": t.kind, "score": t.score, "texts": t.texts, "functions": t.functions, "record": t.record}

    return run


# ---------------------------------------------------------------- docling (HTML backend)

def init_docling() -> Adapter:
    from docling.datamodel.base_models import DocumentStream, InputFormat
    from docling.document_converter import DocumentConverter

    conv = DocumentConverter(allowed_formats=[InputFormat.HTML])

    def run(html: str):
        res = conv.convert(DocumentStream(name="table.html", stream=io.BytesIO(html.encode("utf-8"))))
        doc = res.document
        if not doc.tables:
            return [], None
        data = doc.tables[0].data
        nr, nc = data.num_rows, data.num_cols
        grid = [[None] * nc for _ in range(nr)]
        for c in data.table_cells:
            for r in range(c.start_row_offset_idx, min(c.end_row_offset_idx, nr)):
                for k in range(c.start_col_offset_idx, min(c.end_col_offset_idx, nc)):
                    grid[r][k] = c
        # header rows: leading rows whose cells are all flagged column_header
        nh = 0
        for row in grid:
            cells = [c for c in row if c is not None]
            if cells and all(c.column_header for c in cells):
                nh += 1
            else:
                break
        paths = header_paths([[c.text if c else "" for c in row] for row in grid[:nh]], nc)
        records, section = [], None
        for row in grid[nh:]:
            cells = [c for c in row if c is not None]
            if cells and all(c.row_section for c in cells):
                section = clean_text(" ".join(dict.fromkeys(c.text for c in cells)))
                continue
            rec = [entry(["_section"], section)] if section else []
            rec += [entry(paths[k], c.text) for k, c in enumerate(row) if c is not None]
            records.append(record(rec))
        raw = {"num_rows": nr, "num_cols": nc, "cells": [{"r": [c.start_row_offset_idx, c.end_row_offset_idx], "c": [c.start_col_offset_idx, c.end_col_offset_idx], "column_header": c.column_header, "row_header": c.row_header, "row_section": c.row_section, "text": c.text} for c in data.table_cells]}
        return keep(records), raw

    return run


# ---------------------------------------------------------------- unstructured partition_html

def init_unstructured() -> Adapter:
    os.environ.setdefault("UNSTRUCTURED_DISABLE_NOTICE", "1")
    from lxml import html as lhtml
    from unstructured.partition.html import partition_html

    def run(html: str):
        els = partition_html(text=html)
        tables = [e for e in els if e.category == "Table" and getattr(e.metadata, "text_as_html", None)]
        if not tables:
            return [], [str(e) for e in els]
        out_html = tables[0].metadata.text_as_html
        # read back its own structure: header rows are the leading rows in <thead> or made of <th>
        root = lhtml.fromstring(out_html)
        table = root if root.tag == "table" else root.xpath("//table")[0]
        rows = []
        for tr in table.xpath(".//tr"):
            cells = tr.xpath("./th | ./td")
            in_head = any(a.tag == "thead" for a in tr.iterancestors())
            rows.append((in_head or (cells and all(c.tag == "th" for c in cells)), [clean_text(c.text_content()) for c in cells]))
        nh = 0
        for is_head, _ in rows:
            if not is_head:
                break
            nh += 1
        ncols = max((len(r) for _, r in rows), default=0)
        paths = header_paths([r for _, r in rows[:nh]], ncols)
        records = [record(entry(paths[i], v) for i, v in enumerate(r)) for _, r in rows[nh:]]
        return keep(records), out_html

    return run


ADAPTERS: dict[str, Callable[[], Adapter]] = {
    "pandas": init_pandas,
    "html-table-rescuer": init_rescuer,
    "tabulate-html": init_tabulate,
    "h-rots": init_hrots,
    "tablextract": init_tablextract,
    "docling": init_docling,
    "unstructured": init_unstructured,
}
