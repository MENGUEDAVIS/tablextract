#!/usr/bin/env python3
"""Commercial document-parsing APIs as PDF competitors: same 1-page inputs, same bbox pick and same
canonical form as the local tools in adapters.py, written to data/bench/pdf/<suite>/<vendor>.jsonl.

  python pipeline/bench/pdf/vendors.py --suites pdf-jury,icdar2013 --vendors extend,llamaparse,datalab,textract

Inputs: data/bench/vendors/<suite>.tasks.jsonl (run.py's prepared tasks, paths relative to the repo).
Every page is sent once per vendor; the raw response is cached in data/bench/vendors/raw/<vendor>/ and
every table on that page is picked from it. ms is the wall time of the whole API round trip (upload,
parse, polling). Each vendor runs in its most accurate documented table mode.
Keys: EXTEND_API_KEY, LLAMA_CLOUD_API_KEY, DATALAB_API_KEY, MISTRAL_API_KEY, AWS_* (Textract),
AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT/_KEY, UNSTRUCTURED_API_KEY/_URL.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from adapters import ROOT, from_cells, from_html, pick  # noqa: E402
from run import result_line  # noqa: E402

VDIR = os.path.join(ROOT, "data/bench/vendors")
OUT = os.path.join(ROOT, "data/bench/pdf")
TIMEOUT = 600


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


def http(method, url, retries=4, **kw):
    kw.setdefault("timeout", 180)
    for i in range(retries + 1):
        try:
            r = requests.request(method, url, **kw)
        except requests.RequestException:
            if i == retries:
                raise
            time.sleep(5 * 2**i)
            continue
        if r.status_code in (429, 500, 502, 503, 504) and i < retries:
            time.sleep(float(r.headers.get("retry-after") or 5 * 2**i))
            continue
        if r.status_code >= 400:
            raise RuntimeError(f"HTTP {r.status_code}: {r.text[:300]}")
        return r


def read(path):
    """Upload bodies as bytes: a retried request must not resend an already-consumed file handle."""
    with open(path, "rb") as f:
        return f.read()


def deadline_poll(fn, every=2.0):
    end = time.time() + TIMEOUT
    while time.time() < end:
        out = fn()
        if out is not None:
            return out
        time.sleep(every)
    raise TimeoutError(f"no result after {TIMEOUT}s")


# ---------------------------------------------------------------- API calls (page file -> raw JSON)


def call_extend(pf):
    h = {"Authorization": f"Bearer {os.environ['EXTEND_API_KEY']}", "x-extend-api-version": "2026-02-09"}
    fid = http("POST", "https://api.extend.ai/files/upload", headers=h, files={"file": ("page.pdf", read(pf), "application/pdf")}).json()["id"]
    return http("POST", "https://api.extend.ai/parse", headers=h, json={"file": {"id": fid}}, timeout=TIMEOUT).json()


def call_llamaparse(pf):
    h = {"Authorization": f"Bearer {os.environ['LLAMA_CLOUD_API_KEY']}", "Accept": "application/json"}
    base = "https://api.cloud.llamaindex.ai"
    fid = http("POST", f"{base}/api/v1/beta/files", headers=h, files={"file": ("page.pdf", read(pf), "application/pdf")}, data={"purpose": "parse"}).json()["id"]
    jid = http("POST", f"{base}/api/v2/parse", headers=h, json={"file_id": fid, "tier": "agentic_plus", "version": "latest"}).json()["id"]

    def done():
        s = http("GET", f"{base}/api/v2/parse/{jid}?expand=items", headers=h).json()
        st = str((s.get("job") or s).get("status", "")).upper()
        if st in ("PENDING", "RUNNING", ""):
            return None
        if st != "COMPLETED":
            raise RuntimeError(f"llamaparse {st}: {(s.get('job') or {}).get('error_message')}")
        return s

    return deadline_poll(done)


def call_datalab(pf):
    h = {"X-API-Key": os.environ["DATALAB_API_KEY"]}
    url = http("POST", "https://www.datalab.to/api/v1/convert", headers=h, files={"file": ("page.pdf", read(pf), "application/pdf")}, data={"output_format": "json", "mode": "accurate"}).json()["request_check_url"]

    def done():
        q = http("GET", url + "?wait=8", headers=h, timeout=60).json()
        if q.get("status") == "processing":
            return None
        if not q.get("success"):
            raise RuntimeError(f"datalab: {q.get('error')}")
        if q.get("json") is None and q.get("result_url"):
            q = dict(q, json=http("GET", q["result_url"]).json().get("json"))
        return q

    return deadline_poll(done, every=1.0)


_tx = threading.local()


def call_textract(pf):
    if not hasattr(_tx, "c"):
        import boto3

        _tx.c = boto3.client("textract", region_name=os.environ.get("AWS_REGION", "us-east-1"))
    with open(pf, "rb") as f:
        return _tx.c.analyze_document(Document={"Bytes": f.read()}, FeatureTypes=["TABLES"])


def call_mistral(pf):
    with open(pf, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    return http("POST", "https://api.mistral.ai/v1/ocr", headers={"Authorization": f"Bearer {os.environ['MISTRAL_API_KEY']}"}, json={"model": "mistral-ocr-latest", "document": {"type": "document_url", "document_url": "data:application/pdf;base64," + b64}, "table_format": "html"}, timeout=TIMEOUT).json()


def call_azure(pf):
    ep = os.environ["AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT"].rstrip("/")
    h = {"Ocp-Apim-Subscription-Key": os.environ["AZURE_DOCUMENT_INTELLIGENCE_KEY"], "Content-Type": "application/pdf"}
    with open(pf, "rb") as f:
        r = http("POST", f"{ep}/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30", headers=h, data=f.read())
    loc = r.headers["operation-location"]

    def done():
        s = http("GET", loc, headers={"Ocp-Apim-Subscription-Key": h["Ocp-Apim-Subscription-Key"]}).json()
        if s.get("status") in ("notStarted", "running"):
            return None
        if s.get("status") != "succeeded":
            raise RuntimeError(f"azure: {s.get('error')}")
        return s

    return deadline_poll(done)


def call_unstructured(pf):
    return http("POST", os.environ["UNSTRUCTURED_API_URL"], headers={"unstructured-api-key": os.environ["UNSTRUCTURED_API_KEY"], "accept": "application/json"}, files={"files": ("page.pdf", read(pf), "application/pdf")}, data={"strategy": "hi_res", "pdf_infer_table_structure": "true", "output_format": "application/json"}, timeout=TIMEOUT).json()


# ---------------------------------------------------------------- raw JSON -> candidate tables [(bbox points top-left, Table)]


def tables_extend(raw, task):
    out = []
    for ch in raw["output"]["chunks"]:
        for b in ch.get("blocks") or []:
            if b.get("type") != "table":
                continue
            pg = (b.get("metadata") or {}).get("page") or {}
            sx, sy = task["page_w"] / (pg.get("width") or task["page_w"]), task["page_h"] / (pg.get("height") or task["page_h"])
            bb = b["boundingBox"]
            out.append(([bb["left"] * sx, bb["top"] * sy, bb["right"] * sx, bb["bottom"] * sy], b["content"]))
    return [(bb, t) for bb, html in out if (t := from_html(html))]


def tables_llamaparse(raw, task):
    out = []
    for pg in (raw.get("items") or {}).get("pages") or []:
        sx = task["page_w"] / (pg.get("page_width") or task["page_w"])
        sy = task["page_h"] / (pg.get("page_height") or task["page_h"])
        for it in pg.get("items") or []:
            if it.get("type") != "table" or not it.get("html"):
                continue
            boxes = it.get("bbox") or []
            if boxes:
                bb = [min(b["x"] for b in boxes) * sx, min(b["y"] for b in boxes) * sy, max(b["x"] + b["w"] for b in boxes) * sx, max(b["y"] + b["h"] for b in boxes) * sy]
            else:
                bb = [0, 0, task["page_w"], task["page_h"]]
            if t := from_html(it["html"]):
                out.append((bb, t))
    return out


def tables_datalab(raw, task):
    out = []

    def walk(n, sx, sy):
        if n.get("block_type") == "Table" and n.get("html"):
            b = n.get("bbox") or [0, 0, 0, 0]
            if t := from_html(n["html"]):
                out.append(([b[0] * sx, b[1] * sy, b[2] * sx, b[3] * sy], t))
            return
        for c in n.get("children") or []:
            walk(c, sx, sy)

    for page in (raw.get("json") or {}).get("children") or []:
        pb = page.get("bbox") or [0, 0, task["page_w"], task["page_h"]]
        walk(page, task["page_w"] / (pb[2] or task["page_w"]), task["page_h"] / (pb[3] or task["page_h"]))
    return out


def tables_textract(raw, task):
    by = {b["Id"]: b for b in raw["Blocks"]}

    def kids(b, kind="CHILD"):
        return [by[i] for r in b.get("Relationships") or [] if r["Type"] == kind for i in r["Ids"] if i in by]

    def text(b):
        return " ".join(k["Text"] for k in kids(b) if k["BlockType"] == "WORD")

    out = []
    for tb in (b for b in raw["Blocks"] if b["BlockType"] == "TABLE"):
        cells = [k for k in kids(tb) if k["BlockType"] == "CELL"]
        merged = [k for k in kids(tb, "MERGED_CELL") if k["BlockType"] == "MERGED_CELL"] or [k for k in kids(tb) if k["BlockType"] == "MERGED_CELL"]
        covered, items = set(), []
        for m in merged:
            parts = sorted(kids(m), key=lambda c: (c["RowIndex"], c["ColumnIndex"]))
            covered.update(c["Id"] for c in parts)
            items.append((m["RowIndex"] - 1, m["ColumnIndex"] - 1, m["RowSpan"], m["ColumnSpan"], " ".join(x for x in (text(c) for c in parts) if x), set(sum((c.get("EntityTypes") or [] for c in parts), []))))
        for c in cells:
            if c["Id"] not in covered:
                items.append((c["RowIndex"] - 1, c["ColumnIndex"] - 1, c["RowSpan"], c["ColumnSpan"], text(c), set(c.get("EntityTypes") or [])))
        rows: dict[int, list] = {}
        for it in items:
            for r in range(it[0], it[0] + it[2]):
                rows.setdefault(r, []).append(it[5])
        nh = 0
        while nh in rows and all("COLUMN_HEADER" in e for e in rows[nh]):
            nh += 1
        sections = [r for r, es in rows.items() if r >= nh and all("TABLE_SECTION_TITLE" in e for e in es)]
        g = tb["Geometry"]["BoundingBox"]
        bb = [g["Left"] * task["page_w"], g["Top"] * task["page_h"], (g["Left"] + g["Width"]) * task["page_w"], (g["Top"] + g["Height"]) * task["page_h"]]
        out.append((bb, from_cells([i[:5] for i in items], header_rows=nh, sections=sections)))
    return out


def tables_mistral(raw, task):
    out = []
    for pg in raw.get("pages") or []:
        for t in pg.get("tables") or []:
            if tb := from_html(t.get("content") or ""):
                out.append(([0, 0, task["page_w"], task["page_h"]], tb))  # no table boxes: picked by text overlap
    return out


def tables_azure(raw, task):
    res = raw.get("analyzeResult") or {}
    pages = {p["pageNumber"]: p for p in res.get("pages") or []}
    out = []
    for t in res.get("tables") or []:
        br = (t.get("boundingRegions") or [{}])[0]
        pg = pages.get(br.get("pageNumber"), {})
        poly = br.get("polygon") or []
        sx, sy = task["page_w"] / (pg.get("width") or task["page_w"]), task["page_h"] / (pg.get("height") or task["page_h"])
        bb = [min(poly[0::2]) * sx, min(poly[1::2]) * sy, max(poly[0::2]) * sx, max(poly[1::2]) * sy] if poly else [0, 0, task["page_w"], task["page_h"]]
        cells = [(c["rowIndex"], c["columnIndex"], c.get("rowSpan", 1), c.get("columnSpan", 1), c.get("content", "")) for c in t["cells"]]
        heads: dict[int, bool] = {}
        for c in t["cells"]:
            heads[c["rowIndex"]] = heads.get(c["rowIndex"], True) and c.get("kind") == "columnHeader"
        nh = 0
        while heads.get(nh):
            nh += 1
        out.append((bb, from_cells(cells, header_rows=nh)))
    return out


def tables_unstructured(raw, task):
    out = []
    for e in raw if isinstance(raw, list) else []:
        if e.get("type") != "Table" or not (e.get("metadata") or {}).get("text_as_html"):
            continue
        co = e["metadata"].get("coordinates") or {}
        pts = co.get("points") or []
        if pts:
            sx, sy = task["page_w"] / (co.get("layout_width") or task["page_w"]), task["page_h"] / (co.get("layout_height") or task["page_h"])
            bb = [min(p[0] for p in pts) * sx, min(p[1] for p in pts) * sy, max(p[0] for p in pts) * sx, max(p[1] for p in pts) * sy]
        else:
            bb = [0, 0, task["page_w"], task["page_h"]]
        if t := from_html(e["metadata"]["text_as_html"]):
            out.append((bb, t))
    return out


VENDORS = {
    "extend": (call_extend, tables_extend),
    "llamaparse": (call_llamaparse, tables_llamaparse),
    "datalab": (call_datalab, tables_datalab),
    "textract": (call_textract, tables_textract),
    "mistral-ocr": (call_mistral, tables_mistral),
    "azure-di": (call_azure, tables_azure),
    "unstructured-api": (call_unstructured, tables_unstructured),
}


# ---------------------------------------------------------------- pick the table that matches the task


def region_words(task):
    import fitz

    with fitz.open(os.path.join(ROOT, task["page_file"])) as d:
        x0, y0, x1, y1 = task["bbox"]
        return {w[4].lower() for w in d[0].get_text("words") if w[0] >= x0 - 3 and w[2] <= x1 + 3 and w[1] >= y0 - 3 and w[3] <= y1 + 3}


def choose(cands, task):
    """Best bbox overlap; when no candidate has a usable box, the one sharing the most words with the region."""
    if not cands:
        return None, 0.0
    t, score = pick(cands, task["bbox"])
    if t is not None:
        return t, score
    words = region_words(task)
    best, bs = None, 0.0
    for _, t in cands:
        tw = {w.lower() for r in t["rows"] for v in r for w in v.split()}
        s = len(tw & words) / max(len(tw | words), 1)
        if s > bs:
            best, bs = t, s
    return best, bs


# ---------------------------------------------------------------- runner


def run_vendor(vendor, suites, workers):
    call, parse = VENDORS[vendor]
    raw_dir = os.path.join(VDIR, "raw", vendor)
    os.makedirs(raw_dir, exist_ok=True)
    for suite in suites:
        tasks = [json.loads(l) for l in open(os.path.join(VDIR, f"{suite}.tasks.jsonl"))]
        path = os.path.join(OUT, suite, f"{vendor}.jsonl")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        done = set()
        if os.path.exists(path):
            done = {json.loads(l)["id"] for l in open(path) if l.strip() and not json.loads(l).get("error")}
            keep = [l for l in open(path) if l.strip() and json.loads(l)["id"] in done]
            open(path, "w").write("".join(keep))
        pages: dict[str, list] = {}
        for t in tasks:
            if t["id"] not in done:
                pages.setdefault(t["page_file"], []).append(t)
        log(f"[{suite}/{vendor}] {len(tasks)} tables, {len(done)} done, {len(pages)} pages to call")
        lock, n = threading.Lock(), [0, 0]
        out = open(path, "a", encoding="utf-8")

        def one(item):
            pf, ts = item
            cache = os.path.join(raw_dir, hashlib.sha1(pf.encode()).hexdigest()[:16] + ".json")
            err, raw, ms = None, None, None
            if os.path.exists(cache):
                c = json.load(open(cache))
                raw, ms = c["raw"], c["ms"]
            else:
                t0 = time.perf_counter()
                try:
                    raw = call(os.path.join(ROOT, pf))
                    ms = round((time.perf_counter() - t0) * 1000, 1)
                    json.dump({"ms": ms, "raw": raw}, open(cache, "w"), default=str)
                except Exception as e:  # noqa: BLE001
                    ms, err = round((time.perf_counter() - t0) * 1000, 1), f"{type(e).__name__}: {e}"[:500]
            lines = []
            for t in ts:
                table = None
                e = err
                if raw is not None:
                    try:
                        cands = parse(raw, t)
                        table, score = choose(cands, t)
                        if table is not None:
                            table["meta"].update(iou=round(score, 3), n_tables=len(cands))
                    except Exception as ex:  # noqa: BLE001
                        e = f"convert: {type(ex).__name__}: {ex}"[:500]
                res = {"id": t["id"], "table": table, "error": e, "ms": ms, "input": {"file": t["file"], "page": t["page"], "bbox": t["bbox"], "bboxSource": t["bbox_source"]}}
                lines.append(result_line(vendor, res))
            with lock:
                for l in lines:
                    out.write(json.dumps(l, ensure_ascii=False) + "\n")
                out.flush()
                n[0] += 1
                n[1] += bool(err)
                if n[0] % 20 == 0 or n[0] == len(pages):
                    log(f"[{suite}/{vendor}] {n[0]}/{len(pages)} pages, {n[1]} errors")

        with ThreadPoolExecutor(workers) as ex:
            list(ex.map(one, pages.items()))
        out.close()


def inside(bb, region):
    ix = max(0.0, min(bb[2], region[2]) - max(bb[0], region[0]))
    iy = max(0.0, min(bb[3], region[3]) - max(bb[1], region[1]))
    area = (bb[2] - bb[0]) * (bb[3] - bb[1])
    return ix * iy / area if area > 0 else 0.0


def write_merged(vendor, suite):
    """<vendor>-merged: when the vendor splits the task region into several tables (our parser's region can hold
    stacked statements the vendor treats as separate tables), the records of every vendor table lying mostly
    (>= 50% of its area) inside the region, in reading order. Falls back to the single best pick."""
    from adapters import canonical

    parse = VENDORS[vendor][1]
    raw_dir = os.path.join(VDIR, "raw", vendor)
    src = {json.loads(l)["id"]: json.loads(l) for l in open(os.path.join(OUT, suite, f"{vendor}.jsonl"))}
    lines, merged = [], 0
    for l in open(os.path.join(VDIR, f"{suite}.tasks.jsonl")):
        t = json.loads(l)
        row = dict(src[t["id"]], tool=f"{vendor}-merged")
        cache = os.path.join(raw_dir, hashlib.sha1(t["page_file"].encode()).hexdigest()[:16] + ".json")
        if os.path.exists(cache) and not row["error"]:
            cands = sorted(((bb, tb) for bb, tb in parse(json.load(open(cache))["raw"], t) if inside(bb, t["bbox"]) >= 0.5), key=lambda c: (c[0][1], c[0][0]))
            if len(cands) > 1:
                row["records"] = [r for _, tb in cands for r in canonical(tb)]
                row["meta"] = dict(row["meta"], merged=len(cands))
                merged += 1
        lines.append(json.dumps(row, ensure_ascii=False) + "\n")
    open(os.path.join(OUT, suite, f"{vendor}-merged.jsonl"), "w").write("".join(lines))
    log(f"[{suite}/{vendor}-merged] {merged} of {len(lines)} tables merged from several vendor tables")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--suites", default="pdf-jury,icdar2013")
    ap.add_argument("--vendors", default="extend,llamaparse,datalab,textract")
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--limit-pages", type=int, default=0, help="smoke test: only the first N tasks of each suite")
    ap.add_argument("--merged", action="store_true", help="only write the <vendor>-merged variants from the cached responses")
    a = ap.parse_args()
    suites = a.suites.split(",")
    if a.merged:
        for v in a.vendors.split(","):
            for s in suites:
                write_merged(v, s)
        return
    if a.limit_pages:
        global VDIR
        src = VDIR
        VDIR = os.path.join(src, "smoke")
        os.makedirs(VDIR, exist_ok=True)
        for s in suites:
            ls = open(os.path.join(src, f"{s}.tasks.jsonl")).readlines()[: a.limit_pages]
            open(os.path.join(VDIR, f"{s}.tasks.jsonl"), "w").write("".join(ls))
        global OUT
        OUT = os.path.join(VDIR, "out")
    threads = [threading.Thread(target=run_vendor, args=(v, suites, a.workers)) for v in a.vendors.split(",")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    log("all done")


if __name__ == "__main__":
    main()
