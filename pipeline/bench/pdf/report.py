#!/usr/bin/env python3
"""Summarise the PDF competitor runs: per suite and tool, crash / timeout / empty rates and latency, plus
the exact versions and model sizes on disk. Writes data/bench/pdf/versions.json (tool -> version string,
read by pipeline/bench/extras.ts) and data/bench/pdf/summary.json, and prints markdown tables.

  data/ext/venv-baselines/bin/python pipeline/bench/pdf/report.py [suite ...]
"""

import glob
import json
import os
import subprocess
import sys
from importlib import metadata

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
OUT = os.path.join(ROOT, "data/bench/pdf")
HF = os.path.expanduser("~/.cache/huggingface/hub")
PY_MARKER = os.path.join(ROOT, "data/ext/venv-pdf/bin/python")
ORDER = ["pdfplumber", "pdfplumber-text", "camelot-lattice", "camelot-stream", "tabula", "docling", "tatr", "tatr-crop", "unstructured-fast", "unstructured-hires", "marker"]


def pct(xs, q):
    if not xs:
        return None
    xs = sorted(xs)
    k = (len(xs) - 1) * q
    f = int(k)
    return xs[f] + (xs[min(f + 1, len(xs) - 1)] - xs[f]) * (k - f)


def stats(path):
    rows = [json.loads(l) for l in open(path, encoding="utf-8") if l.strip()]
    n = len(rows)
    to = [r for r in rows if (r["error"] or "").startswith("timeout")]
    crash = [r for r in rows if r["error"] and not r["error"].startswith("timeout")]
    empty = [r for r in rows if not r["error"] and not r["records"]]
    notab = [r for r in rows if not r["error"] and r.get("meta", {}).get("no_table")]
    late = [r for r in to if r.get("late") is not None]
    ms = [r["ms"] for r in rows]
    cpu = [r["cpu_ms"] for r in rows if r.get("cpu_ms") is not None]
    return {
        "n": n,
        "crash": len(crash),
        "timeout": len(to),
        "timeout_late_result": len(late),
        "empty": len(empty),
        "no_table": len(notab),
        "p50_ms": pct(ms, 0.5),
        "p95_ms": pct(ms, 0.95),
        "p99_ms": pct(ms, 0.99),
        "p50_cpu_ms": pct(cpu, 0.5),
        "crash_examples": sorted({(r["error"] or "")[:120] for r in crash})[:5],
    }


def ver(pkg):
    try:
        return metadata.version(pkg)
    except metadata.PackageNotFoundError:
        return None


def marker_versions():
    if not os.path.exists(PY_MARKER):
        return {}
    code = "import json;from importlib import metadata as m;print(json.dumps({p: m.version(p) for p in ['marker-pdf','surya-ocr','indra-ocr','onnxruntime','pdftext']}))"
    try:
        return json.loads(subprocess.check_output([PY_MARKER, "-c", code], text=True))
    except Exception:  # noqa: BLE001
        return {}


def du(paths):
    seen, total = set(), 0
    for p in paths:
        for root, _, files in os.walk(p, followlinks=True):
            for f in files:
                fp = os.path.realpath(os.path.join(root, f))
                if fp in seen or not os.path.isfile(fp):
                    continue
                seen.add(fp)
                total += os.path.getsize(fp)
    return total


def hf(*repos):
    return [os.path.join(HF, "models--" + r.replace("/", "--"), "snapshots") for r in repos]


def java_version():
    try:
        out = subprocess.run([os.path.expanduser("~/.homebrew/opt/openjdk/bin/java"), "-version"], capture_output=True, text=True).stderr
        return out.splitlines()[0]
    except Exception:  # noqa: BLE001
        return None


def tatr_commit():
    try:
        return subprocess.check_output(["git", "-C", os.path.join(ROOT, "data/ext/table-transformer"), "rev-parse", "--short", "HEAD"], text=True).strip()
    except Exception:  # noqa: BLE001
        return None


def versions():
    mk = marker_versions()
    tabula_jar = [os.path.basename(p) for p in glob.glob(os.path.join(ROOT, "data/ext/venv-baselines/lib/python3.12/site-packages/tabula/*.jar"))]
    v = {
        "pdfplumber": f"pdfplumber {ver('pdfplumber')} (pdfminer.six {ver('pdfminer.six')}), default table settings (ruling lines), whole page, best-overlapping table",
        "pdfplumber-text": f"pdfplumber {ver('pdfplumber')}, vertical/horizontal strategy = text",
        "camelot-lattice": f"camelot-py {ver('camelot-py')} lattice (pdfium backend)",
        "camelot-stream": f"camelot-py {ver('camelot-py')} stream, table_areas = bbox",
        "tabula": f"tabula-py {ver('tabula-py')} ({', '.join(tabula_jar)}; {java_version()}; jpype1 {ver('jpype1')}), area = bbox, default method",
        "docling": f"docling {ver('docling')} (docling-ibm-models {ver('docling-ibm-models')}, docling-parse {ver('docling-parse')}), PDF pipeline, OCR off, TableFormer accurate",
        "tatr": f"Table Transformer: {', '.join(r.split('/')[1] for r in ('microsoft/table-transformer-detection', 'microsoft/table-transformer-structure-recognition-v1.1-all'))} via transformers {ver('transformers')} (torch {ver('torch')}, timm {ver('timm')}); post-processing from microsoft/table-transformer@{tatr_commit()}; words from PyMuPDF {ver('pymupdf')}",
        "tatr-crop": f"Table Transformer structure recognition only (table-transformer-structure-recognition-v1.1-all) on the given bbox (+10 px), same post-processing",
        "unstructured-hires": f"unstructured {ver('unstructured')} (unstructured-inference {ver('unstructured-inference')}), partition_pdf hi_res + infer_table_structure",
        "unstructured-fast": f"unstructured {ver('unstructured')}, partition_pdf fast + infer_table_structure",
    }
    if mk:
        v["marker"] = f"marker-pdf {mk.get('marker-pdf')} (surya-ocr {mk.get('surya-ocr')}, indra-ocr {mk.get('indra-ocr')}, onnxruntime {mk.get('onnxruntime')}), TableConverter, mode fast, no LLM"
    return v


def sizes():
    tatr = hf("microsoft/table-transformer-detection", "microsoft/table-transformer-structure-recognition-v1.1-all")
    docling = hf("docling-project/docling-layout-heron", "docling-project/docling-models", "ds4sd/docling-models", "ds4sd/docling-layout-old")
    unst = hf("unstructuredio/yolo_x_layout", "microsoft/table-transformer-structure-recognition", "timm/resnet18.a1_in1k")
    marker = hf("datalab-to/indra-ocr") + [os.path.expanduser("~/.cache/datalab")]
    return {k: du(v) for k, v in {"tatr": tatr, "tatr-crop": hf("microsoft/table-transformer-structure-recognition-v1.1-all"), "docling": docling, "unstructured-hires": unst, "marker": marker}.items()}


def main():
    suites = sys.argv[1:] or sorted(d for d in os.listdir(OUT) if os.path.isdir(os.path.join(OUT, d)) and not d.startswith("."))
    summary = {}
    for s in suites:
        summary[s] = {}
        for t in ORDER:
            p = os.path.join(OUT, s, f"{t}.jsonl")
            if os.path.exists(p):
                summary[s][t] = stats(p)
    v = versions()
    sz = sizes()
    with open(os.path.join(OUT, "versions.json"), "w") as f:
        json.dump(v, f, indent=1)
    with open(os.path.join(OUT, "summary.json"), "w") as f:
        json.dump({"suites": summary, "versions": v, "model_bytes": sz}, f, indent=1)

    fmt = lambda x: "" if x is None else f"{x:,.0f}" if x >= 100 else f"{x:.1f}"  # noqa: E731
    for s, tools in summary.items():
        print(f"\n### {s}\n")
        print("| tool | n | crash | timeout (late result) | empty (no table) | p50 ms | p95 ms | p99 ms | p50 cpu ms |")
        print("|---|---:|---:|---:|---:|---:|---:|---:|---:|")
        for t, st in tools.items():
            print(f"| {t} | {st['n']} | {st['crash']} | {st['timeout']} ({st['timeout_late_result']}) | {st['empty']} ({st['no_table']}) | {fmt(st['p50_ms'])} | {fmt(st['p95_ms'])} | {fmt(st['p99_ms'])} | {fmt(st['p50_cpu_ms'])} |")
        for t, st in tools.items():
            if st["crash_examples"]:
                print(f"\n- {t} crashes: " + "; ".join(f"`{e}`" for e in st["crash_examples"]))
    print("\n### versions\n")
    for t, x in v.items():
        print(f"- {t}: {x}")
    print("\n### model weights on disk\n")
    for t, b in sz.items():
        print(f"- {t}: {b / 1048576:.1f} MB")


if __name__ == "__main__":
    main()
