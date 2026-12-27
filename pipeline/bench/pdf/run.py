#!/usr/bin/env python3
"""Run the PDF competitors on one benchmark suite and write data/bench/pdf/<suite>/<tool>.jsonl,
one line per table: {id, tool, grid, spans, header_rows, sections, records, error, ms, meta}.

  pipeline/bench/pdf-tools.sh <suite> [--tools a,b] [--workers N] [--timeout 10] [--limit N] [--retry-errors]
  pipeline/bench/pdf-tools.sh --in <jsonl> --name <suite-name> ...      (any jsonl with pdf: {file, page, bbox})

Suites: pdf-candidates (data/test/pdf-candidates.jsonl), pdf-jury (data/test/pdf-jury.jsonl), and the
dataset test splits icdar2013, fintabnet, pubtables, scitsr (data/raw/<name>.jsonl, split=test), of
which a fixed seeded sample of at most --sample (300) tables is used; its ids are written once to
data/bench/samples/<suite>.txt and reused afterwards (--resample to redraw). The dataset suites read the frozen
inputs data/bench/inputs/<suite>.jsonl (written by pipeline/bench from the sample), never data/raw directly.

- grid: rows of cell strings in the tool's own structure (covered slots of a spanning cell are "");
  spans: [[row, col, rowSpan, colSpan]] for spanning cells; header_rows: header rows the tool reports
  (null when it has none; the canonical records then use the first row as the header, as night 1);
  sections: section-row indices the tool reports (Docling row_section, TATR projected row headers).
- records: canonical form of docs/output-spec.md. error: crash message or "timeout after 10s"
  (then grid/records are empty). ms: tool call inside a warm worker (models loaded before timing;
  the page is cut into a 1-page PDF beforehand, untimed, and every tool reads that file);
  cpu_ms: CPU time of the worker for the call (all threads; less sensitive to machine load).
- --hard-timeout T (> --timeout): results that take longer than --timeout but finish within T are
  still scored as timeouts, and their output is kept in `late` (for runs on a loaded machine).
- A tool that finds no table overlapping the bbox gives an empty grid with error null and
  meta.no_table = true.

Resumable: ids already in the output file are skipped (--retry-errors reruns crashed/timed-out ones).
Tools run in long-lived workers (worker.py); a worker past the timeout is killed and restarted.
Model-based tools (docling, tatr, tatr-crop, unstructured-hires, marker) share at most 3 processes machine-wide.
"""

import argparse
import hashlib
import json
import os
import queue
import random
import subprocess
import sys
import threading
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from adapters import canonical  # noqa: E402

PY = os.path.join(ROOT, "data/ext/venv-baselines/bin/python")
PY_MARKER = os.path.join(ROOT, "data/ext/venv-pdf/bin/python")
OUT = os.path.join(ROOT, "data/bench/pdf")
PAGES = os.path.join(OUT, ".pages")
SAMPLES = os.path.join(ROOT, "data/bench/samples")
LIGHT = ["pdfplumber", "pdfplumber-text", "camelot-lattice", "camelot-stream", "tabula"]
HEAVY = ["docling", "tatr", "tatr-crop", "unstructured-hires", "unstructured-fast", "marker"]
TOOLS = LIGHT + HEAVY
SUITES = {
    "pdf-candidates": ("data/test/pdf-candidates.jsonl", None),
    "pdf-jury": ("data/test/pdf-jury.jsonl", None),
    "pdf-heldout": ("data/test/pdf-heldout.jsonl", None),
    "icdar2013": ("data/bench/inputs/icdar2013.jsonl", "test"),
    "fintabnet": ("data/bench/inputs/fintabnet.jsonl", "test"),
    "pubtables": ("data/bench/inputs/pubtables.jsonl", "test"),
    "scitsr": ("data/bench/inputs/scitsr.jsonl", "test"),
}
# Suite-5 inputs are frozen by pipeline/bench (data/bench/inputs/<suite>.jsonl: the sampled test records of the pre-P6
# collection, now in data/raw/pre-p6/); data/raw/<suite>.jsonl is re-collected with newer parsers and must not be mixed in.
DEFAULT_WORKERS = {t: 4 for t in LIGHT} | {"docling": 3, "tatr": 3, "tatr-crop": 3, "unstructured-hires": 3, "unstructured-fast": 3, "marker": 2}


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


# ---------------------------------------------------------------- inputs


def load_suite(a):
    if a.inp:
        path, split, name = a.inp, a.split, a.name or os.path.splitext(os.path.basename(a.inp))[0]
    else:
        if a.suite not in SUITES:
            sys.exit(f"unknown suite {a.suite}; choose from {', '.join(SUITES)} or use --in")
        path, split = SUITES[a.suite]
        name = a.suite
    path = os.path.join(ROOT, path)
    recs = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if split and r.get("split") != split:
                continue
            p = r.get("pdf") or {}
            if isinstance(p, str):  # some dataset exports store nested objects as JSON strings
                p = json.loads(p)
            mode = a.bbox if a.bbox != "auto" else ("truth" if split else "pdf")
            bbox, src = None, "pdf"
            if mode == "truth":
                bbox, src = p.get("truthBbox"), "truth"
                if not bbox and (p.get("file") or "").startswith("data/ext/scitsr/"):
                    bbox, src = scitsr_bbox(p), "truth-chunks"
            if not bbox:
                bbox, src = p.get("bbox"), "pdf"
            if not (p.get("file") or p.get("path")) or not p.get("page") or not bbox:
                continue
            recs.append({"id": r["id"], "pdf": {"file": p.get("file") or p.get("path"), "page": int(p["page"]), "bbox": [round(float(v), 2) for v in bbox], "bboxSource": src}})
    if split:  # dataset test split: fixed seeded sample
        ids_file = os.path.join(SAMPLES, f"{name}.txt")
        if os.path.exists(ids_file) and not a.resample:
            with open(ids_file) as f:
                want = [l.strip() for l in f if l.strip()]
            by = {r["id"]: r for r in recs}
            missing = [i for i in want if i not in by]
            if missing:
                log(f"warning: {len(missing)} sampled ids missing from {path}")
            recs = [by[i] for i in want if i in by]
        else:
            recs.sort(key=lambda r: r["id"])
            if len(recs) > a.sample:
                recs = random.Random(f"pdf-bench-{name}").sample(recs, a.sample)
            os.makedirs(SAMPLES, exist_ok=True)
            with open(ids_file, "w") as f:
                f.write("".join(r["id"] + "\n" for r in recs))
            log(f"wrote {len(recs)} sampled ids to {os.path.relpath(ids_file, ROOT)}")
    if a.limit:
        recs = recs[: a.limit]
    return name, recs


def scitsr_bbox(p):
    """SciTSR has no table bbox; its chunk file gives every text chunk's box (PDF space, origin bottom-left, pos =
    [x0, x1, y0, y1]): the table region is their union, flipped to origin top-left."""
    import fitz

    f = os.path.join(ROOT, p["file"])
    chunk = os.path.join(os.path.dirname(os.path.dirname(f)), "chunk", os.path.basename(f)[:-4] + ".chunk")
    if not os.path.exists(chunk):
        return None
    with open(chunk, encoding="utf-8") as fh:
        ch = json.load(fh)["chunks"]
    if not ch:
        return None
    with fitz.open(f) as doc:
        h = doc[int(p["page"]) - 1].rect.height
    x0, x1 = min(c["pos"][0] for c in ch), max(c["pos"][1] for c in ch)
    y0, y1 = min(c["pos"][2] for c in ch), max(c["pos"][3] for c in ch)
    return [x0, h - y1, x1, h - y0]


def prepare(recs):
    """Page size (as displayed) and the page alone as a 1-page PDF (cached), per (file, page)."""
    import fitz

    os.makedirs(PAGES, exist_ok=True)
    tasks, bad, cache = [], [], {}
    for r in recs:
        p = r["pdf"]
        f = p["file"] if os.path.isabs(p["file"]) else os.path.join(ROOT, p["file"])
        key = (f, p["page"])
        if key not in cache:
            h = hashlib.sha1(f"{f}#{p['page']}".encode()).hexdigest()[:16]
            out = os.path.join(PAGES, f"{h}.pdf")
            tmp = f"{out}.{os.getpid()}.tmp"  # concurrent runs may prepare the same page
            try:
                doc = fitz.open(f)
                page = doc[p["page"] - 1]
                size = (page.rect.width, page.rect.height)
                if not os.path.exists(out):
                    one = fitz.open()
                    one.insert_pdf(doc, from_page=p["page"] - 1, to_page=p["page"] - 1)
                    one.save(tmp, garbage=1, deflate=True)
                    one.close()
                    os.replace(tmp, out)
                doc.close()
                cache[key] = (size, out)
            except Exception as e:  # noqa: BLE001
                # MuPDF gives up on some files (e.g. "exception stack overflow"): split with pikepdf, size from pdfium
                try:
                    import pikepdf
                    import pypdfium2

                    if not os.path.exists(out):
                        with pikepdf.open(f) as src:
                            one = pikepdf.new()
                            one.pages.append(src.pages[p["page"] - 1])
                            one.save(tmp)
                        os.replace(tmp, out)
                    pg = pypdfium2.PdfDocument(out)[0]
                    cache[key] = (tuple(pg.get_size()), out)
                except Exception as e2:  # noqa: BLE001
                    cache[key] = (None, f"{type(e).__name__}: {e}; fallback {type(e2).__name__}: {e2}")
        size, out = cache[key]
        if size is None:
            bad.append((r["id"], out))
            continue
        tasks.append({"id": r["id"], "file": f, "page": p["page"], "bbox": p["bbox"], "bbox_source": p.get("bboxSource", "pdf"), "page_w": size[0], "page_h": size[1], "page_file": out})
    return tasks, bad


# ---------------------------------------------------------------- workers


class Worker:
    def __init__(self, tool, warm):
        self.tool, self.warm = tool, warm
        self.proc = None
        self.lines: queue.Queue = queue.Queue()

    def start(self):
        py = PY_MARKER if self.tool == "marker" else PY
        env = dict(os.environ, UNSTRUCTURED_DISABLE_NOTICE="1", PYTHONWARNINGS="ignore", TOKENIZERS_PARALLELISM="false", PYTORCH_ENABLE_MPS_FALLBACK="1", OMP_NUM_THREADS=os.environ.get("OMP_NUM_THREADS", "4"))
        env["JAVA_HOME"] = env.get("JAVA_HOME") or os.path.expanduser("~/.homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home")
        env["PATH"] = os.path.expanduser("~/.homebrew/opt/openjdk/bin") + ":" + os.path.expanduser("~/.homebrew/bin") + ":" + env.get("PATH", "")
        os.makedirs(os.path.join(ROOT, "data/logs"), exist_ok=True)
        log_f = open(os.path.join(ROOT, "data/logs", f"pdf-tools-{self.tool}.stderr.log"), "a")
        self.proc = subprocess.Popen([py, os.path.join(ROOT, "pipeline/bench/pdf/worker.py"), self.tool, json.dumps(self.warm)], cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log_f, text=True, encoding="utf-8", bufsize=1, start_new_session=True, env=env)
        self.lines = queue.Queue()
        q, out = self.lines, self.proc.stdout

        def pump():
            for line in out:
                q.put(line)
            q.put(None)

        threading.Thread(target=pump, daemon=True).start()
        msg = q.get(timeout=4 * 3600)  # heavy tools may wait for a machine-wide slot
        if msg is None or not json.loads(msg).get("ready"):
            raise RuntimeError(f"{self.tool} worker failed to start (see data/logs/pdf-tools-{self.tool}.stderr.log)")

    def kill(self):
        if self.proc and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, 9)
            except ProcessLookupError:
                pass
            self.proc.wait()
        self.proc = None

    def run(self, task, timeout, hard):
        if self.proc is None or self.proc.poll() is not None:
            self.start()
        self.proc.stdin.write(json.dumps(task) + "\n")
        self.proc.stdin.flush()
        t0 = time.perf_counter()
        try:
            line = self.lines.get(timeout=hard)
        except queue.Empty:
            self.kill()
            return {"id": task["id"], "table": None, "error": f"timeout after {timeout:g}s", "ms": round((time.perf_counter() - t0) * 1000, 2), "killed": True}
        if line is None:
            self.kill()
            return {"id": task["id"], "table": None, "error": "worker process died", "ms": round((time.perf_counter() - t0) * 1000, 2)}
        res = json.loads(line)
        if res["ms"] > timeout * 1000:
            # past the nominal limit: scored as a timeout; what it produced is kept apart in `late`
            res["late"], res["late_error"], res["table"], res["error"] = res["table"], res["error"], None, f"timeout after {timeout:g}s"
        return res


def result_line(tool, res):
    t = res.get("table")
    try:
        records = canonical(t)
    except Exception as e:  # noqa: BLE001
        records, res["error"] = [], res["error"] or f"convert: {type(e).__name__}: {e}"
    meta = dict(t["meta"]) if t else {}
    if t is None and not res["error"]:
        meta["no_table"] = True
    extra = {}
    if "late" in res:
        lt = res["late"]
        extra["late"] = {"grid": lt["rows"], "spans": lt["spans"], "header_rows": lt["header_rows"], "sections": lt["sections"], "records": canonical(lt), "meta": lt["meta"]} if lt else {"grid": [], "records": [], "error": res.get("late_error")}
    return {
        "id": res["id"],
        "tool": tool,
        "grid": t["rows"] if t else [],
        "spans": t["spans"] if t else [],
        "header_rows": t["header_rows"] if t else None,
        "sections": t["sections"] if t else [],
        "records": records,
        "error": res["error"],
        "ms": res["ms"],
        "cpu_ms": res.get("cpu_ms"),
        "meta": meta,
        "input": res.get("input"),
        **extra,
    }


def read_done(path, retry_errors):
    done = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except json.JSONDecodeError:
                    continue
                done[r["id"]] = r
    if retry_errors:
        kept = {k: v for k, v in done.items() if not v["error"]}
        if len(kept) != len(done):
            with open(path + ".tmp", "w", encoding="utf-8") as f:
                f.write("".join(json.dumps(v, ensure_ascii=False) + "\n" for v in kept.values()))
            os.replace(path + ".tmp", path)
        done = kept
    return done


def run_tool(suite, tool, tasks, workers, timeout, hard, retry_errors):
    path = os.path.join(OUT, suite, f"{tool}.jsonl")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    done = read_done(path, retry_errors)
    todo = [t for t in tasks if t["id"] not in done]
    log(f"[{suite}/{tool}] {len(tasks)} tables, {len(tasks) - len(todo)} done, {len(todo)} to run, {workers} workers")
    if not todo:
        return
    q: queue.Queue = queue.Queue()
    for t in todo:
        q.put(t)
    lock = threading.Lock()
    stats = {"n": 0, "err": 0, "timeout": 0, "empty": 0}
    t_start = time.time()
    out = open(path, "a", encoding="utf-8")

    def loop():
        w = Worker(tool, tasks[0])
        try:
            # load before taking a task: a worker waiting for a heavy slot must not hold one back
            if q.empty():
                return
            try:
                w.start()
            except Exception:  # noqa: BLE001  (retried per task below)
                w.kill()
            while True:
                try:
                    task = q.get_nowait()
                except queue.Empty:
                    return
                try:
                    res = w.run(task, timeout, hard)
                except Exception as e:  # noqa: BLE001  (worker failed to start)
                    w.kill()
                    res = {"id": task["id"], "table": None, "error": f"worker: {type(e).__name__}: {e}", "ms": 0}
                res["input"] = {"file": os.path.relpath(task["file"], ROOT), "page": task["page"], "bbox": task["bbox"], "bboxSource": task["bbox_source"]}
                line = result_line(tool, res)
                with lock:
                    out.write(json.dumps(line, ensure_ascii=False) + "\n")
                    out.flush()
                    stats["n"] += 1
                    if line["error"]:
                        stats["timeout" if line["error"].startswith("timeout") else "err"] += 1
                    elif not line["records"]:
                        stats["empty"] += 1
                    if stats["n"] % 25 == 0 or stats["n"] == len(todo):
                        log(f"[{suite}/{tool}] {stats['n']}/{len(todo)} errors={stats['err']} timeouts={stats['timeout']} empty={stats['empty']} {time.time() - t_start:.0f}s")
        finally:
            w.kill()

    threads = [threading.Thread(target=loop) for _ in range(min(workers, len(todo)))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    out.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("suite", nargs="?")
    ap.add_argument("--in", dest="inp")
    ap.add_argument("--name")
    ap.add_argument("--split", default=None)
    ap.add_argument("--tools", default="all", help="comma list, 'light', 'heavy' or 'all'")
    ap.add_argument("--workers", type=int, default=0)
    ap.add_argument("--timeout", type=float, default=10.0, help="nominal per-table limit: slower results are scored as timeouts")
    ap.add_argument("--hard-timeout", type=float, default=0, help="kill the worker after this many seconds (default: --timeout); results between the two are kept in `late`")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--sample", type=int, default=300)
    ap.add_argument("--resample", action="store_true")
    ap.add_argument("--bbox", choices=["auto", "pdf", "truth"], default="auto", help="table location: truth = the dataset's table bbox (pdf.truthBbox; SciTSR: union of its text chunks), pdf = pdf.bbox (the region our parser read); auto = truth for the dataset suites, pdf for the PDF test sets")
    ap.add_argument("--retry-errors", action="store_true")
    ap.add_argument("--sequential", action="store_true", help="one tool at a time (default: all tools at once; heavy ones share 3 slots)")
    a = ap.parse_args()
    if not a.suite and not a.inp:
        ap.error("give a suite or --in")
    groups = {"all": TOOLS, "light": LIGHT, "heavy": HEAVY}
    tools = list(dict.fromkeys(t for x in a.tools.split(",") for t in groups.get(x, [x])))
    for t in tools:
        if t not in TOOLS:
            sys.exit(f"unknown tool {t}; choose from {', '.join(TOOLS)}")
    if "marker" in tools and not os.path.exists(PY_MARKER):
        log("marker venv missing (data/ext/venv-pdf); skipping marker")
        tools = [t for t in tools if t != "marker"]
    name, recs = load_suite(a)
    tasks, bad = prepare(recs)
    log(f"suite {name}: {len(recs)} tables, {len(tasks)} runnable, {len(bad)} with unreadable PDFs")
    for i, err in bad[:10]:
        log(f"  unreadable: {i}: {err[:200]}")
    if not tasks:
        return
    jobs = [threading.Thread(target=run_tool, args=(name, t, tasks, a.workers or DEFAULT_WORKERS[t], a.timeout, max(a.hard_timeout, a.timeout), a.retry_errors)) for t in tools]
    if a.sequential:
        for j in jobs:
            j.start()
            j.join()
    else:
        for j in jobs:
            j.start()
        for j in jobs:
            j.join()


if __name__ == "__main__":
    main()
