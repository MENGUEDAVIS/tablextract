#!/usr/bin/env python3
"""Write reports/baselines.md: per tool and suite, crash / timeout / empty rates, latency and (for LLMs) cost,
from reports/raw/baselines/<tool>/<id>.json. No accuracy here; src/eval/score.ts does that.

  python3 pipeline/baselines/report.py
"""

import json
import os
import subprocess
from datetime import date

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
RAW = os.path.join(ROOT, "reports/raw/baselines")
OUT = os.path.join(ROOT, "reports/baselines.md")
PY = os.path.join(ROOT, "data/ext/venv-baselines/bin/python")
TOOLS = ["pandas", "html-table-rescuer", "tabulate-html", "h-rots", "tablextract", "table-header-detective", "docling", "unstructured"]
PKG = {"pandas": "pandas", "html-table-rescuer": "html-table-rescuer", "tabulate-html": "tabulate-html", "h-rots": "h-rots", "tablextract": "tablextract", "docling": "docling", "unstructured": "unstructured"}


def ids_of(path, split=None):
    out = set()
    if not os.path.exists(path):
        return out
    with open(path, encoding="utf-8") as f:
        for line in f:
            if line.strip():
                r = json.loads(line)
                if split is None or r.get("split") == split:
                    out.add(r["id"])
    return out


def pct(sorted_vals, q):
    if not sorted_vals:
        return None
    k = max(0, min(len(sorted_vals) - 1, int(-(-q * len(sorted_vals) // 1)) - 1))  # nearest rank
    return sorted_vals[k]


def fmt_ms(v):
    if v is None:
        return "–"
    return f"{v:,.0f}" if v >= 100 else f"{v:.1f}"


def versions():
    v = {}
    if os.path.exists(PY):
        code = "import json,importlib.metadata as m\nout={}\nfor p in %r:\n    try: out[p]=m.version(p)\n    except Exception: out[p]='?'\nprint(json.dumps(out))" % list(PKG.values())
        try:
            v = json.loads(subprocess.check_output([PY, "-c", code], text=True, stderr=subprocess.DEVNULL))
        except Exception:
            pass
    try:
        with open(os.path.join(ROOT, "data/ext/table-header-detective/package.json")) as f:
            v["table-header-detective"] = json.load(f)["version"]
    except Exception:
        pass
    return v


def load_tool(tool):
    d = os.path.join(RAW, tool)
    out = {}
    for f in os.listdir(d):
        if f.endswith(".json"):
            with open(os.path.join(d, f), encoding="utf-8") as fh:
                o = json.load(fh)
            out[o["id"]] = o
    return out


def main():
    suites = [
        ("rescuer", ids_of(os.path.join(ROOT, "data/bench/rescuer.jsonl"))),
        ("hitab-test", ids_of(os.path.join(ROOT, "data/raw/hitab.jsonl"), "test")),
        ("candidates", ids_of(os.path.join(ROOT, "data/test/candidates.jsonl"))),
    ]
    suites = [(n, s) for n, s in suites if s]
    dirs = sorted(d for d in os.listdir(RAW) if os.path.isdir(os.path.join(RAW, d))) if os.path.isdir(RAW) else []
    tools = [t for t in TOOLS if t in dirs] + [d for d in dirs if d not in TOOLS]
    data = {t: load_tool(t) for t in tools}
    llm = {t for t in tools if any("cost" in o for o in data[t].values())}
    ver = versions()

    L = [
        "# Competitor baselines: crash rates, latency and cost",
        "",
        f"Generated {date.today().isoformat()} by `pipeline/baselines/report.py` from `reports/raw/baselines/<tool>/<id>.json` "
        "(canonical form of `docs/output-spec.md`). Accuracy is not computed here; the scorer (`src/eval/score.ts`) does that.",
        "",
        "- **crash**: the tool raised, the worker died, or (LLMs) the request failed or the output was not valid JSON in the prompt's format.",
        "- **timeout**: no result within 10 s per table (non-LLM tools; the worker is killed). LLM requests get 600 s.",
        "- **empty**: no error but zero records (e.g. no table detected, or an LLM answered `{\"kind\": \"layout\"}`).",
        "- Latency is the tool call only, measured inside a warm worker (imports and model loading excluded); 8 workers in parallel on an 18-core Mac "
        "(4 for tablextract). Timeouts count as their wall time. LLM latency is the successful HTTP request.",
        "",
    ]
    for name, ids in suites:
        L += [f"## {name} ({len(ids)} tables)", "", "| tool | n | crash | timeout | empty | median ms | p95 ms | total $ | $ / table |", "|---|---:|---:|---:|---:|---:|---:|---:|---:|"]
        for t in tools:
            rows = [o for i, o in data[t].items() if i in ids]
            if not rows:
                continue
            n = len(rows)
            to = sum(1 for o in rows if (o.get("error") or "").startswith("timeout"))
            cr = sum(1 for o in rows if o.get("error") and not o["error"].startswith("timeout"))
            em = sum(1 for o in rows if not o.get("error") and not o["records"])
            ms = sorted(float(o.get("ms") or 0) for o in rows)
            cost = sum(float(o.get("cost") or 0) for o in rows)
            label = f"{t.replace('_', '/', 1)} (LLM)" if t in llm else t
            c1, c2 = (f"{cost:.3f}", f"{cost / n:.4f}") if t in llm else ("", "")
            L.append(f"| {label} | {n} | {100 * cr / n:.1f}% | {100 * to / n:.1f}% | {100 * em / n:.1f}% | {fmt_ms(pct(ms, 0.5))} | {fmt_ms(pct(ms, 0.95))} | {c1} | {c2} |")
        L.append("")

    L += [
        "## Tools and settings",
        "",
        "| tool | version | how it is run | conversion to canonical records |",
        "|---|---|---|---|",
        f"| pandas | {ver.get('pandas', '?')} | `read_html` with defaults, first DataFrame | MultiIndex levels → path levels; `Unnamed: N[_level_M]` and integer (no-header) labels dropped; `read_html` dedupe suffixes (`Votes.1`) undone when the base column exists. Values as pandas returns them (default number parsing, e.g. `1,234` → `1234`). |",
        f"| html-table-rescuer | {ver.get('html-table-rescuer', '?')} | `TableParser(html).parse()[0]`, default `ParseConfig` | headers split on `\" - \"`; generated `Column N` headers → no path. Its cell markdown is decoded: `dito (x)` (default rowspan fill) → `x`, `[t](url)` → `t`, `**b**`/`_i_` → text, `\\|` → `|`, `<br>` → space. |",
        f"| tabulate-html | {ver.get('tabulate-html', '?')} | `TableParser(strategy=STRIP_TAGS).parse(html, header_rows=…)`; `header_rows` = leading rows whose cells are all `<th>`, else `[0]` | keys split on `_`; `column_N` → no path. STRIP_TAGS instead of the default TEXT_AND_LINKS, which appends link URLs to cell values. |",
        f"| h-rots | {ver.get('h-rots', '?')} | `h_rots.parse(html)` (FullPath records) | keys split on `.`; `…Section` keys → `_section`; `…Footnote` entries dropped (notes); `COL_N` placeholders dropped; nested values flattened. H-ROTS puts anonymous row labels into the key path (`R.A`), so those labels end up in `path`, not as values. |",
        f"| tablextract | {ver.get('tablextract', '?')} | `tablextract.tables('file://…')` on the table saved as a page; run only (CC-BY-SA, no code copied) | keys split on `·`; `attribute_N` → no path; `matrix` records (one per cell) → row label + value under the column header. Its Selenium/Firefox driver uses an API removed in Selenium 4 and headless Firefox does not start here, so the driver is swapped for headless Chrome (same `add_render.js`). Latency includes the browser render and its built-in 0.5 s wait. |",
        f"| table-header-detective | {ver.get('table-header-detective', '?')} | `detectHeaderRows(rows, {{}}, DEFAULT_HEURISTICS)` on row texts from our grid (`parseTables` + `expand`, covered slots repeat the spanning text) | detected header rows → per-column paths (top-down, duplicates collapsed); every other row → a record. Latency excludes our HTML parse. |",
        f"| docling | {ver.get('docling', '?')} | `DocumentConverter(allowed_formats=[HTML])`, HTML backend, first table | leading rows whose cells are all `column_header` → paths; later rows → records (covered slots repeat, as in its grid); `row_section` rows → `_section`. |",
        f"| unstructured | {ver.get('unstructured', '?')} | `partition_html(text=html)`, first `Table` element's `metadata.text_as_html` | read back by position (its HTML has no spans): leading rows in `<thead>` or made of `<th>` → paths, other rows → records. |",
        "| Schematron V2 Small | – | **not run**: `INFERENCE_API_KEY` is not available | – |",
        "",
        "All Python tools run in `data/ext/venv-baselines` (uv, Python 3.12) from the checkouts in `data/ext/`.",
        "",
    ]

    proj_path = os.path.join(ROOT, "data/baselines/projection.json")
    if llm:
        L += [
            "## LLMs",
            "",
            "OpenRouter, `prompts/baseline-llm.md` with the table HTML, temperature 0 (ignored by the OpenAI reasoning models, which do not accept it), "
            "`response_format: json_object`, max 32,000 output tokens, provider-default reasoning. Output keys are split on `\" > \"`, `path` entries become "
            "`_section` values, `notes` and `total` are not scored; a top-level JSON array is unwrapped. Spend is logged per call with purpose `baseline:<model>`.",
            "",
            "All three providers (Google, Anthropic, OpenAI) are routed through BYOK keys on this account: OpenRouter reports `usage.cost = 0` and the provider bills the upstream cost, so `llm.ts` records "
            "the list-price cost (input × prompt price + output incl. reasoning × completion price; matches `cost_details.upstream_inference_cost`) and appends a correction line to the spend log.",
            "",
        ]
        if os.path.exists(proj_path):
            with open(proj_path) as f:
                proj = json.load(f)
            sk = list(proj["suites"].keys())
            L += [
                f"### Cost pilot ({len(proj['pilotIds'])} rescuer tables: {', '.join(proj['pilotIds'])}) and projection",
                "",
                "| model | $/M in | $/M out | pilot $ | pilot $/table | pilot out tok (reasoning) | median ms | " + " | ".join(f"proj. {k} $" for k in sk) + " |",
                "|---|---:|---:|---:|---:|---:|---:|" + "---:|" * len(sk),
            ]
            for m, v in proj["models"].items():
                p = v["pilot"]
                L.append(f"| {m} | {v['price']['inPerM']:.2f} | {v['price']['outPerM']:.2f} | {p['cost']:.3f} | {p['meanCost']:.4f} | {p['outTokens']:,} ({p['reasoningTokens']:,}) | {p['medianMs']:,} | " + " | ".join(f"{v['projectedUSD'][k]:.2f}" for k in sk) + " |")
            L += [
                "",
                "Projection: input tokens scale with HTML length (pilot tokens per char); output tokens (incl. reasoning) = a + b × J, fitted on the pilot, "
                "where J ≈ the size of the expected JSON (each body cell's text + its column header + 6). Only 5 tables, so treat it as ±2×; "
                "reasoning-heavy models (Gemini) vary most. Suites: " + "; ".join(f"{k} = {v['source']}" for k, v in proj["suites"].items()) + ".",
                "",
                "Pilot note: the first `google/gemini-3.8-flash` request for rescuer-10-08e6a4 was aborted at a 300 s timeout (cost unknown; a worst case of "
                "32k output tokens, $0.132, was added to the spend log). The retry with a 600 s limit took 168 s and used 28k output tokens (22k reasoning).",
                "",
            ]
    with open(OUT, "w", encoding="utf-8") as f:
        f.write("\n".join(L).rstrip() + "\n")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
