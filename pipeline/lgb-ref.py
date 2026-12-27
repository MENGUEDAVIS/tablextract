"""LightGBM reference predictions for the runtime parity check (pipeline/parity.ts).

.venv/bin/python pipeline/lgb-ref.py --models data/runs/<run>/models --features data/features-cache/<key> --out <dir>

Writes <dir>/{rows,cols,tables}.csv: the val rows of the feature cache (orig and valstrip variants) with
Booster.predict probabilities appended as lgb_<model>_<class> columns. pandas parses floats exactly, so
they are the same doubles the JS runtime computes.
"""

import argparse
import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd

p = argparse.ArgumentParser()
p.add_argument("--models", required=True)
p.add_argument("--features", required=True)
p.add_argument("--out", required=True)
args = p.parse_args()
feat, mdir, out = Path(args.features), Path(args.models), Path(args.out)
out.mkdir(parents=True, exist_ok=True)
meta = json.loads((feat / "meta.json").read_text())


def val(name):
    parts = [c[c.split == "val"] for c in pd.read_csv(feat / name, low_memory=False, chunksize=200_000)]
    return pd.concat(parts, ignore_index=True)


def add(df, model, tag):
    b = lgb.Booster(model_file=str(mdir / f"{model}.txt"))
    pr = b.predict(df[b.feature_name()])
    pr = np.stack([1 - pr, pr], 1) if pr.ndim == 1 else pr
    return pd.concat([df, pd.DataFrame(pr, index=df.index, columns=[f"lgb_{tag}_{i}" for i in range(pr.shape[1])])], axis=1)


rows = add(val("rows.csv"), "row", "row")
if (mdir / "row_pdf.txt").exists():
    rows = add(rows, "row_pdf", "rowpdf")
rows.to_csv(out / "rows.csv", index=False, float_format="%.17g")
cols = add(val("cols.csv"), "col", "col")
cols.to_csv(out / "cols.csv", index=False, float_format="%.17g")
tables = add(add(val("tables.csv"), "kind", "kind"), "orientation", "orientation")
tables.to_csv(out / "tables.csv", index=False, float_format="%.17g")
print(json.dumps({"rows": len(rows), "cols": len(cols), "tables": len(tables), "row_classes": meta["ROW_LABELS"]}))
