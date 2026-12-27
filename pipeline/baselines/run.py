#!/usr/bin/env python3
"""Run competitor baselines on a JSONL of TableRecords and write
reports/raw/baselines/<tool>/<id>.json in the canonical form of docs/output-spec.md.

  python3 pipeline/baselines/run.py --tool <name|all|llm> --in <jsonl> [--split test] [--limit N] [--ids file]
                                    [--workers N] [--timeout 10]
  LLMs:  ... --tool llm --models a/b,c/d [--budget 2] [--concurrency 4] [--llm-timeout 600]   (delegates to llm.ts;
         load the OpenRouter key into the environment first)

Resumable: ids whose output file already exists are skipped. Each tool runs in long-lived worker
processes (Python tools in data/ext/venv-baselines, table-header-detective in node); a worker that
exceeds the per-table timeout is killed and restarted, and the table is recorded as a timeout.

Setup (once):
  uv venv data/ext/venv-baselines --python 3.12
  uv pip install --python data/ext/venv-baselines/bin/python pandas lxml html5lib beautifulsoup4 docling unstructured \
      date-extractor nltk scikit-learn selenium regex requests \
      -e data/ext/html-table-rescuer -e data/ext/tabulate-html -e data/ext/H-ROTS
  uv pip install --python data/ext/venv-baselines/bin/python --no-deps -e data/ext/tablextract
  (cd data/ext/table-header-detective && npm install --ignore-scripts && npm run build)
  NLTK data for tablextract in data/ext/nltk_data (stopwords, punkt, punkt_tab, averaged_perceptron_tagger[_eng]).
"""

import argparse
import json
import os
import queue
import subprocess
import sys
import threading
import time

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
PY = os.path.join(ROOT, "data/ext/venv-baselines/bin/python")
OUT = os.path.join(ROOT, "reports/raw/baselines")
TOOLS = ["pandas", "html-table-rescuer", "tabulate-html", "h-rots", "tablextract", "table-header-detective", "docling", "unstructured"]
RAW_LIMIT = 50_000
# browser-backed tablextract is memory heavy
DEFAULT_WORKERS = {"tablextract": 4}


def truncate_raw(raw):
    if raw is None:
        return None
    s = json.dumps(raw, ensure_ascii=False, default=str)
    return raw if len(s) <= RAW_LIMIT else {"truncated": True, "json": s[:RAW_LIMIT]}


def write_result(tool, res):
    d = os.path.join(OUT, tool)
    os.makedirs(d, exist_ok=True)
    out = {"id": res["id"], "tool": tool, "records": res["records"], "error": res["error"], "ms": res["ms"], "raw": truncate_raw(res.get("raw"))}
    tmp = os.path.join(d, res["id"] + ".json.tmp")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(out, f, ensure_ascii=False)
    os.replace(tmp, os.path.join(d, res["id"] + ".json"))


class Worker:
    def __init__(self, tool):
        self.tool = tool
        self.proc = None
        self.lines: queue.Queue = queue.Queue()

    def cmd(self):
        if self.tool == "table-header-detective":
            return ["node", os.path.join(ROOT, "pipeline/baselines/thd-worker.ts")]
        return [PY, os.path.join(ROOT, "pipeline/baselines/worker.py"), self.tool]

    def start(self):
        env = dict(os.environ, NLTK_DATA=os.path.join(ROOT, "data/ext/nltk_data"), UNSTRUCTURED_DISABLE_NOTICE="1", PYTHONWARNINGS="ignore", TOKENIZERS_PARALLELISM="false")
        log = open(os.path.join(ROOT, "data/logs", f"baseline-{self.tool}.stderr.log"), "a")
        self.proc = subprocess.Popen(self.cmd(), cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True, encoding="utf-8", bufsize=1, start_new_session=True, env=env)
        self.lines = queue.Queue()
        q, out = self.lines, self.proc.stdout

        def pump():
            for line in out:
                q.put(line)
            q.put(None)

        threading.Thread(target=pump, daemon=True).start()
        msg = q.get(timeout=600)
        if msg is None or not json.loads(msg).get("ready"):
            raise RuntimeError(f"{self.tool} worker failed to start (see data/logs/baseline-{self.tool}.stderr.log)")

    def kill(self):
        if self.proc and self.proc.poll() is None:
            try:
                os.killpg(self.proc.pid, 9)  # also kills browser children (tablextract)
            except ProcessLookupError:
                pass
            self.proc.wait()
        self.proc = None

    def run(self, rec, timeout):
        if self.proc is None or self.proc.poll() is not None:
            self.start()
        self.proc.stdin.write(json.dumps({"id": rec["id"], "html": rec["html"]}) + "\n")
        self.proc.stdin.flush()
        t0 = time.perf_counter()
        try:
            line = self.lines.get(timeout=timeout)
        except queue.Empty:
            self.kill()
            return {"id": rec["id"], "records": [], "error": f"timeout after {timeout:g}s", "ms": round((time.perf_counter() - t0) * 1000, 2), "raw": None}
        if line is None:
            self.kill()
            return {"id": rec["id"], "records": [], "error": "worker process died", "ms": round((time.perf_counter() - t0) * 1000, 2), "raw": None}
        return json.loads(line)


def load(path, split, limit, ids_file):
    want = None
    if ids_file:
        with open(ids_file) as f:
            want = {l.strip() for l in f if l.strip()}
    recs = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if split and r.get("split") != split:
                continue
            if want is not None and r["id"] not in want:
                continue
            if not r.get("html"):
                continue
            recs.append(r)
            if limit and len(recs) >= limit:
                break
    return recs


def run_tool(tool, recs, workers, timeout):
    todo = [r for r in recs if not os.path.exists(os.path.join(OUT, tool, r["id"] + ".json"))]
    print(f"[{tool}] {len(recs)} tables, {len(recs) - len(todo)} done, {len(todo)} to run, {workers} workers", flush=True)
    if not todo:
        return
    q: queue.Queue = queue.Queue()
    for r in todo:
        q.put(r)
    lock = threading.Lock()
    stats = {"n": 0, "err": 0, "timeout": 0}
    t_start = time.time()

    def loop():
        w = Worker(tool)
        try:
            while True:
                try:
                    r = q.get_nowait()
                except queue.Empty:
                    return
                res = w.run(r, timeout)
                write_result(tool, res)
                with lock:
                    stats["n"] += 1
                    if res["error"]:
                        stats["timeout" if res["error"].startswith("timeout") else "err"] += 1
                    if stats["n"] % 100 == 0 or stats["n"] == len(todo):
                        print(f"[{tool}] {stats['n']}/{len(todo)} errors={stats['err']} timeouts={stats['timeout']} {time.time() - t_start:.0f}s", flush=True)
        finally:
            w.kill()

    threads = [threading.Thread(target=loop) for _ in range(min(workers, len(todo)))]
    for t in threads:
        t.start()
    for t in threads:
        t.join()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--tool", required=True)
    ap.add_argument("--in", dest="inp", required=True)
    ap.add_argument("--split", default=None, help="keep only records with this split (e.g. test for HiTab)")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--ids", default=None)
    ap.add_argument("--workers", type=int, default=0)
    ap.add_argument("--timeout", type=float, default=10.0)
    ap.add_argument("--models", default=None)
    ap.add_argument("--budget", type=float, default=2.0)
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--llm-timeout", type=float, default=600, help="seconds per LLM request (the 10 s tool timeout is not realistic for LLMs)")
    a = ap.parse_args()
    os.makedirs(os.path.join(ROOT, "data/logs"), exist_ok=True)

    if a.tool == "llm":
        cmd = ["node", os.path.join(ROOT, "pipeline/baselines/llm.ts"), "--in", a.inp, "--budget", str(a.budget), "--concurrency", str(a.concurrency), "--timeout", str(a.llm_timeout)]
        if a.models:
            cmd += ["--models", a.models]
        if a.split:
            cmd += ["--split", a.split]
        if a.limit:
            cmd += ["--limit", str(a.limit)]
        if a.ids:
            cmd += ["--ids", a.ids]
        sys.exit(subprocess.call(cmd, cwd=ROOT))

    tools = TOOLS if a.tool == "all" else a.tool.split(",")
    for t in tools:
        if t not in TOOLS:
            sys.exit(f"unknown tool {t}; choose from {', '.join(TOOLS)}, all, llm")
    recs = load(a.inp, a.split, a.limit, a.ids)
    for t in tools:
        run_tool(t, recs, a.workers or DEFAULT_WORKERS.get(t, 8), a.timeout)


if __name__ == "__main__":
    main()
