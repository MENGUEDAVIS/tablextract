"""Pack the LightGBM models of a run into one binary for the zero-dependency runtime (src/runtime/).

.venv/bin/python pipeline/pack.py --models data/runs/<run>/models --out models/cursed.bin [--settings data/release/runtime-settings.json]

Layout (little-endian):
  "CTB1", u16 n, n bytes of JSON metadata (class lists, feature-list sizes and hashes, model order, runtime settings
  incl. the row-role transition matrix), then one block per model:
    u8 objective (0 softmax multiclass, 1 binary sigmoid), u8 trees per iteration, u16 tree count, f32 sigmoid,
    f32 (unused, 1), u8 used-feature count U, U x u16 feature ref (index into ROW/COL/TABLE_FEATURES; bit 15 =
    TABLE_FEATURES), U x threshold table, u8 split width (2 or 3), then the trees.
  Threshold tables: features are rounded to 1e-4 (export-features.ts and the runtime alike), so a threshold t is stored
  as the integer k = max{k : k / 1e4 <= t} and the runtime tests round(x * 1e4) <= k, which is exact. Per feature:
  varint n, zigzag varint of the first k, then varint deltas (sorted ascending, unique).
  Trees in LightGBM order (tree i adds to class i % trees-per-iteration), each an i8 leaf exponent e then the tree in
  preorder (leaf value = q * 2^e, e chosen per tree from its largest leaf: rare classes such as continuation grow leaves
  of 100+ while most trees stay below 2, so one scale per model would cost precision):
    split (width 2): u8 local feature, u8 [bit7 left is leaf, bit6 right is leaf, bits 0-5 threshold index]
    split (width 3): u8 local feature, u16 [bit15 left leaf, bit14 right leaf, bits 0-13 threshold index]
    leaf: i16 q; a split's leaf children follow it inline in preorder.
    A tree that is a single leaf is written as local feature 0xFF followed by its i16.
  Features are referenced by index into the src/features.ts lists, resolved by name from each model's feature_names
  at pack time; the lists are append-only, so the header stores each list's length and a hash of it and the runtime
  checks that its lists start with the same names.
  Decision: go left iff x <= threshold (the runtime maps non-finite features to -1 like export-features.ts, so the
  missing-value branch is never taken; numerical splits only).
"""

import argparse
import gzip
import json
import math
import struct
import subprocess
from pathlib import Path

import lightgbm as lgb
import numpy as np

ROW_LABELS = ["header", "data", "section", "total", "note", "spacer", "continuation"]
COL_LABELS = ["stub", "data", "spacer"]
KIND = ["data", "layout"]
ORIENT = ["columns", "rows"]
# model name -> (file stem, feature space); an optional separate PDF row model is used for grids with source "pdf"
MODELS = [("row", "row"), ("col", "col"), ("kind", "table"), ("orientation", "table"), ("row_pdf", "row")]


def fnv(s: str) -> int:
    h = 0x811C9DC5
    for b in s.encode():
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h


def feature_lists():
    js = "import('./src/features.ts').then(m=>console.log(JSON.stringify({row:m.ROW_FEATURES,col:m.COL_FEATURES,table:m.TABLE_FEATURES})))"
    root = Path(__file__).resolve().parent.parent
    return json.loads(subprocess.run(["node", "-e", js], cwd=root, check=True, capture_output=True, text=True).stdout)


def grid_k(t: float) -> int:
    """Largest integer k with k / 1e4 <= t (k / 1e4 rounds exactly like Math.round(v * 1e4) / 1e4 in JS)."""
    k = int(np.floor(t * 1e4))
    while (k + 1) / 1e4 <= t:
        k += 1
    while k / 1e4 > t:
        k -= 1
    return k


def varint(n: int) -> bytes:
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def zigzag(n: int) -> int:
    return n * 2 if n >= 0 else -n * 2 - 1


def pack_model(path: Path, space: str, lists, stats):
    d = lgb.Booster(model_file=str(path)).dump_model()
    names = d["feature_names"]
    obj = d["objective"].split()
    binary = obj[0] == "binary"
    if not binary and obj[0] not in ("multiclass", "softmax"):
        raise SystemExit(f"{path}: unsupported objective {d['objective']}")
    sigmoid = float(next((o.split(":")[1] for o in obj[1:] if o.startswith("sigmoid:")), 1.0))
    per_iter = d["num_tree_per_iteration"]
    trees = [t["tree_structure"] for t in d["tree_info"]]

    used, thr = {}, {}  # feature index in the model -> local index; feature -> set of thresholds
    leaves = []

    def walk(n):
        if "leaf_value" in n:
            leaves.append(n["leaf_value"])
            return
        if n["decision_type"] != "<=":
            raise SystemExit(f"{path}: unsupported decision {n['decision_type']} (categorical splits are not packed)")
        if n.get("missing_type", "None") not in ("None", "NaN"):
            raise SystemExit(f"{path}: missing_type {n['missing_type']} not supported")
        f = n["split_feature"]
        used.setdefault(f, len(used))
        thr.setdefault(f, set()).add(grid_k(n["threshold"]))
        walk(n["left_child"])
        walk(n["right_child"])

    for t in trees:
        walk(t)
    order = sorted(used, key=lambda f: used[f])
    if len(order) > 255:
        raise SystemExit(f"{path}: more than 255 used features")
    tables = {f: sorted(thr[f]) for f in order}
    width = 2 if max((len(v) for v in tables.values()), default=0) <= 64 else 3

    out = bytearray()
    out += struct.pack("<BBHff", 1 if binary else 0, per_iter, len(trees), sigmoid, 1.0)
    out += struct.pack("<B", len(order))
    for f in order:
        nm = names[f]
        if nm in lists[space]:
            out += struct.pack("<H", lists[space].index(nm))
        elif nm in lists["table"]:
            out += struct.pack("<H", 0x8000 | lists["table"].index(nm))
        else:
            raise SystemExit(f"{path}: feature {nm} not in src/features.ts")
    for f in order:
        ks = tables[f]
        out += varint(len(ks)) + varint(zigzag(ks[0])) + b"".join(varint(b - a) for a, b in zip(ks, ks[1:]))
    out += struct.pack("<B", width)
    max_err = 0.0

    scale = 1.0

    def leaf(v):
        nonlocal max_err
        q = int(round(v / scale))
        max_err = max(max_err, abs(q * scale - v))
        return struct.pack("<h", q)

    def emit(n):
        if "leaf_value" in n:
            return b""
        f = n["split_feature"]
        i = tables[f].index(grid_k(n["threshold"]))
        ll, rl = "leaf_value" in n["left_child"], "leaf_value" in n["right_child"]
        if width == 2:
            b = struct.pack("<BB", used[f], (ll << 7) | (rl << 6) | i)
        else:
            b = struct.pack("<BH", used[f], (ll << 15) | (rl << 14) | i)
        b += leaf(n["left_child"]["leaf_value"]) if ll else emit(n["left_child"])
        b += leaf(n["right_child"]["leaf_value"]) if rl else emit(n["right_child"])
        return b

    def tree_leaves(n):
        return [n["leaf_value"]] if "leaf_value" in n else tree_leaves(n["left_child"]) + tree_leaves(n["right_child"])

    for t in trees:
        m = max(abs(v) for v in tree_leaves(t))
        e = max(-60, math.ceil(math.log2(m / 32767))) if m > 0 else -60
        scale = 2.0 ** e
        out += struct.pack("<b", e)
        out += struct.pack("<B", 0xFF) + leaf(t["leaf_value"]) if "leaf_value" in t else emit(t)
    n_leaves = len(leaves)
    stats.update(trees=len(trees), leaves=n_leaves, splits=n_leaves - len(trees), used=len(order), thresholds=sum(len(v) for v in tables.values()),
                 bytes=len(out), estimate=4 * (n_leaves - len(trees)) + 2 * n_leaves + 2, max_leaf_err=max_err, num_class=d["num_class"])
    return bytes(out), d["num_class"]


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--models", required=True, help="directory with row.txt col.txt kind.txt orientation.txt [row_pdf.txt]")
    p.add_argument("--out", required=True)
    p.add_argument("--settings", default=None, help="runtime settings JSON (rules, smoothing weight, transition matrix)")
    p.add_argument("--meta", default=None, help="features meta.json of the run (class lists); default: export-features.ts order cut to num_class")
    p.add_argument("--run", default=None, help="run name recorded in the header")
    args = p.parse_args()
    lists = feature_lists()
    mdir = Path(args.models)
    blocks, names, report, row_classes = [], [], {}, None
    for name, space in MODELS:
        path = mdir / f"{name}.txt"
        if not path.exists():
            path = mdir / f"{name.replace('_', '-')}.txt"
        if not path.exists():
            if name == "row_pdf":
                continue
            raise SystemExit(f"missing {mdir / name}.txt")
        st = {}
        b, nc = pack_model(path, space, lists, st)
        if name == "row":
            row_classes = ROW_LABELS[:nc]
            if args.meta:
                row_classes = json.loads(Path(args.meta).read_text())["ROW_LABELS"]
                if len(row_classes) != nc:
                    raise SystemExit(f"{args.meta}: {len(row_classes)} row classes but the row model has {nc}")
        blocks.append(b)
        names.append(name)
        report[name] = st
    settings = json.loads(Path(args.settings).read_text()) if args.settings else {}
    meta = {
        "v": 2,
        "run": args.run or mdir.parent.name,
        "models": names,
        "rowClasses": row_classes,
        "colClasses": COL_LABELS,
        "kindClasses": KIND,
        "orientationClasses": ORIENT,
        "features": {k: [len(v), fnv(",".join(v))] for k, v in lists.items()},
        "settings": settings,
    }
    mj = json.dumps(meta, separators=(",", ":")).encode()
    data = b"CTB1" + struct.pack("<H", len(mj)) + mj + b"".join(blocks)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(data)
    gz = len(gzip.compress(data, 9))
    est = sum(r["estimate"] for r in report.values())
    summary = {"bytes": len(data), "gzip": gz, "header_json": len(mj), "train_py_estimate": est, "models": report}
    print(json.dumps(summary, indent=1))
    print(f"packed {out}: {len(data)} B ({len(data) / 1024:.1f} KB), gzip {gz} B ({gz / 1024:.1f} KB); train.py estimate {est / 1024:.1f} KB")


if __name__ == "__main__":
    main()
