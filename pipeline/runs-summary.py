"""T2 summary: one line per run with row macro F1 per val set, column / kind / orientation F1 and packed size.

.venv/bin/python pipeline/runs-summary.py data/runs/40-a data/runs/41-b ...
"""

import json
import sys
from pathlib import Path

SETS = ["web", "real-pdf", "fintabnet", "pubtables", "synthetic-pdf", "ptn-pdf", "hitab", "pubtabnet"]

if sys.argv[1] == "--short":
    # Decision view: real-PDF row macro F1 over classes with >= 100 val rows (rarer classes swing by +-0.15 between seeds).
    print("| run | row web | real-pdf n≥100 | real-pdf acc | real-pdf cont. | fintabnet | synthetic | col web | col real-pdf | kind | kind real-pdf | KB |")
    print("|---" * 12 + "|")
    for run in sys.argv[2:]:
        p = Path(run) / "train-metrics.json"
        if not p.exists():
            continue
        m = json.loads(p.read_text())
        bs, cs = m["row"].get("by_set", {}), m["col"].get("by_set", {})
        rp = bs.get("real-pdf", {})
        pc = rp.get("per_class", {})
        big = [v["f1"] for v in pc.values() if v.get("n", 0) >= 100 and v.get("f1") is not None]
        n100 = f"{sum(big) / len(big):.4f}" if big else "–"
        f = lambda d, s: f"{d[s]['macro_f1']:.3f}" if s in d and d[s].get("macro_f1") is not None else "–"
        kr = m["kind"].get("by_set", {}).get("real-pdf", {}).get("macro_f1")
        print(f"| {Path(run).name} | {f(bs, 'web')} | {n100} | {rp.get('accuracy', '–')} | {pc.get('continuation', {}).get('f1', '–')} | {f(bs, 'fintabnet')} | {f(bs, 'synthetic-pdf')}"
              + f" | {f(cs, 'web')} | {f(cs, 'real-pdf')} | {m['kind'].get('macro_f1', float('nan')):.3f} | {kr if kr is not None else '–'} | {m['packed_bytes_total'] / 1024:.1f} |")
    sys.exit(0)

print("| run | " + " | ".join(f"row {s}" for s in SETS) + " | real-pdf (classes n≥20) | real-pdf cont. F1 | stripped web | col web | col real-pdf | kind | orient | KB |")
print("|---" * (len(SETS) + 9) + "|")
for run in sys.argv[1:]:
    p = Path(run) / "train-metrics.json"
    if not p.exists():
        continue
    m = json.loads(p.read_text())
    bs = m["row"].get("by_set", {})
    cs = m["col"].get("by_set", {})
    cell = lambda d, s: f"{d[s]['macro_f1']:.3f}" if s in d and d[s].get("macro_f1") is not None else "–"
    cont = bs.get("real-pdf", {}).get("per_class", {}).get("continuation", {}).get("f1")
    sv = m["row"].get("stripped_val", {}).get("web_macro_f1")
    print(f"| {Path(run).name} | " + " | ".join(cell(bs, s) for s in SETS)
          + f" | {bs.get('real-pdf', {}).get('macro_f1_n20', '–')} | {cont if cont is not None else '–'} | {sv if sv is not None else '–'} | {cell(cs, 'web')} | {cell(cs, 'real-pdf')}"
          + f" | {m['kind'].get('macro_f1', float('nan')):.3f} | {m['orientation'].get('macro_f1', float('nan')):.3f} | {m['packed_bytes_total'] / 1024:.1f} |")
