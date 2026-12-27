"""Train the three small tree models from data/features and write a report.

.venv/bin/python pipeline/train.py [--features data/features] [--out models] [--trees 200] [--leaves 15]

Models: row role (6 classes), column role (3), table kind (data/layout) + orientation (3).
Validation is the `val` split, which never shares a website with `train`.
"""

import argparse
import json
import os
from pathlib import Path

import lightgbm as lgb
import numpy as np
import pandas as pd
from sklearn.metrics import confusion_matrix, precision_recall_fscore_support

p = argparse.ArgumentParser()
p.add_argument("--features", default="data/features")
p.add_argument("--out", default="models")
p.add_argument("--reports", default="reports")
p.add_argument("--trees", type=int, default=100)
p.add_argument("--leaves", type=int, default=7)
p.add_argument("--lr", type=float, default=0.08)
p.add_argument("--min-leaf", type=int, default=20)
p.add_argument("--no-cursed", action="store_true", help="train on original tables only (ablation)")
p.add_argument("--row-trees", type=int, default=None, help="boosting rounds for the row model (default --trees)")
p.add_argument("--col-trees", type=int, default=None)
p.add_argument("--kind-trees", type=int, default=None)
p.add_argument("--orient-trees", type=int, default=None)
p.add_argument("--seed", type=int, default=7)
p.add_argument("--class-balance", type=float, default=0.0, help="row/col models: multiply weights by (class frequency)^-x")
p.add_argument("--kind-with-cursed", action="store_true", help="train the table-kind model on cursed variants too (they exist only for data tables, which starves the layout class)")
p.add_argument("--cursed-weight", type=float, default=1.0, help="weight multiplier for augmented (non-orig) train rows")
p.add_argument("--drop-train-source", default="", help="comma list of sources removed from train only (ablations keep the same val set)")
p.add_argument("--row-leaves", type=int, default=None, help="num_leaves for the row model (default --leaves)")
p.add_argument("--category-weight", default="", help="train weight multipliers by val set / category, e.g. synthetic-pdf=0.5,fintabnet=0.3")
p.add_argument("--drop-features", default="", help="comma list of feature names left out of every model (ablations, e.g. isPdf,t_pdf)")
p.add_argument("--drop-train-sets", default="", help="val-set groups removed from train for every model (T4 source ablations on one features export), e.g. synthetic-pdf,fintabnet")
p.add_argument("--train-sets", default="", help="row/col models: train only on these val-set groups (e.g. real-pdf,ptn-pdf,fintabnet for a separate PDF row model)")
p.add_argument("--col-leaves", type=int, default=None, help="num_leaves for the column model (default --leaves)")
p.add_argument("--kind-leaves", type=int, default=None, help="num_leaves for the table-kind model (default --leaves)")
p.add_argument("--orient-leaves", type=int, default=None, help="num_leaves for the orientation model (default --leaves)")
p.add_argument("--feature-fraction", type=float, default=0.8)
p.add_argument("--num-threads", type=int, default=0, help="LightGBM threads (0 = LightGBM default)")
p.add_argument("--early-stop-set", default="", help="val set used for early stopping (default: all val rows), e.g. real-pdf")
args = p.parse_args()

feat_dir = Path(args.features)
out_dir = Path(args.out)
rep_dir = Path(args.reports)
out_dir.mkdir(parents=True, exist_ok=True)
(rep_dir / "errors").mkdir(parents=True, exist_ok=True)
meta = json.loads((feat_dir / "meta.json").read_text())

META_COLS = {"id", "split", "source", "category", "variant", "r", "k", "label", "level", "weight", "kind", "orientation"}


def load(name):
    df = pd.read_csv(feat_dir / name, low_memory=False)
    if args.no_cursed:
        df = df[df.variant.isin(["orig", "valstrip"])]
    return df


PDF_SETS = {"fintabnet", "pubtables", "scitsr", "icdar2013", "synthetic-pdf", "doclaynet"}


def valset(df):
    """T2 validation sets: web HTML, real PDF (LLM labels), PubTabNet PDF twins, FinTabNet, PubTables-1M, synthetic PDF, HiTab, PubTabNet HTML."""
    src, cat, ids = df.source.astype(str), df.category.astype(str), df.id.astype(str)
    out = np.where(src.isin(["wikipedia", "sec", "context", "layout"]), "web", src)
    pdf = (src == "pdf").to_numpy()
    out = np.where(pdf & ids.str.startswith("ptnpdf-").to_numpy(), "ptn-pdf", out)
    out = np.where(pdf & cat.isin(PDF_SETS).to_numpy(), cat, out)
    out = np.where(pdf & ~ids.str.startswith("ptnpdf-").to_numpy() & ~cat.isin(PDF_SETS).to_numpy(), "real-pdf", out)
    return out


CAT_W = dict((kv.split("=")[0], float(kv.split("=")[1])) for kv in args.category_weight.split(",") if kv)


DROP_F = set(f for f in args.drop_features.split(",") if f)


def fit(df, label, classes, features, weight=None, name=""):
    features = [f for f in features if f not in DROP_F]
    train = df[(df.split == "train") & (df[label] >= 0)]
    if args.drop_train_source:
        train = train[~train.source.isin(args.drop_train_source.split(","))]
    if args.drop_train_sets:
        train = train[~np.isin(valset(train), args.drop_train_sets.split(","))]
    if args.train_sets and name in ("row", "col"):
        train = train[np.isin(valset(train), args.train_sets.split(","))]
    val = df[(df.split == "val") & (df[label] >= 0) & (df.variant == "orig")]
    params = dict(
        objective="multiclass" if len(classes) > 2 else "binary",
        num_class=len(classes) if len(classes) > 2 else 1,
        num_leaves={"row": args.row_leaves, "col": args.col_leaves, "kind": args.kind_leaves, "orientation": args.orient_leaves}.get(name) or args.leaves,
        max_depth=6,
        learning_rate=args.lr,
        min_data_in_leaf=args.min_leaf,
        feature_fraction=args.feature_fraction,
        bagging_fraction=0.8,
        bagging_freq=1,
        lambda_l2=1.0,
        max_bin=63,
        verbose=-1,
        seed=args.seed,
    )
    if args.num_threads:
        params["num_threads"] = args.num_threads
    w = train[weight].to_numpy(dtype=float).copy() if weight else np.ones(len(train))
    if args.cursed_weight != 1.0:
        w[(train.variant != "orig").to_numpy()] *= args.cursed_weight
    if CAT_W:
        vs_ = valset(train)
        for k, v in CAT_W.items():
            w[(vs_ == k)] *= v
    if args.class_balance and name in ("row", "col"):
        freq = train[label].value_counts(normalize=True)
        w *= train[label].map(lambda c: freq[c] ** -args.class_balance).to_numpy()
    dtrain = lgb.Dataset(train[features], train[label], weight=w, free_raw_data=False)
    es = val[valset(val) == args.early_stop_set] if args.early_stop_set and name in ("row", "col") else val
    if not len(es):
        es = val
    dval = lgb.Dataset(es[features], es[label], reference=dtrain) if len(es) else None
    booster = lgb.train(
        params,
        dtrain,
        num_boost_round={"row": args.row_trees, "col": args.col_trees, "kind": args.kind_trees, "orientation": args.orient_trees}.get(name) or args.trees,
        valid_sets=[dval] if dval else None,
        callbacks=[lgb.early_stopping(30, verbose=False)] if dval else None,
    )
    booster.save_model(str(out_dir / f"{name}.txt"), num_iteration=booster.best_iteration or None)
    used = booster.best_iteration or booster.current_iteration()
    trees = booster.dump_model(num_iteration=used)["tree_info"]
    leaves = sum(t["num_leaves"] for t in trees)
    # Packed like webxtract's tiny.bin: preorder, 4 bytes per split (feature + truncated float), 2 bytes per leaf.
    packed = 4 * (leaves - len(trees)) + 2 * leaves + 2
    result = {"train_n": int(len(train)), "val_n": int(len(val)), "trees": used, "tree_count": len(trees), "packed_bytes": packed}
    if len(val):
        prob = booster.predict(val[features], num_iteration=booster.best_iteration)
        pred = (prob > 0.5).astype(int) if prob.ndim == 1 else prob.argmax(1)
        y = val[label].to_numpy()
        pr, rc, f1, sup = precision_recall_fscore_support(y, pred, labels=list(range(len(classes))), zero_division=0)
        result["accuracy"] = float((pred == y).mean())
        result["per_class"] = {c: {"p": round(float(pr[i]), 3), "r": round(float(rc[i]), 3), "f1": round(float(f1[i]), 3), "n": int(sup[i])} for i, c in enumerate(classes)}
        result["macro_f1"] = round(float(np.mean([f1[i] for i in range(len(classes)) if sup[i] > 0])), 3)
        result["confusion"] = confusion_matrix(y, pred, labels=list(range(len(classes)))).tolist()
        by_source = {}
        for src, idx in val.groupby("source").groups.items():
            mask = val.index.isin(idx)
            f1s = precision_recall_fscore_support(y[mask], pred[mask], labels=list(range(len(classes))), zero_division=0)
            present = [i for i in range(len(classes)) if f1s[3][i] > 0]
            by_source[src] = {"n": int(mask.sum()), "accuracy": round(float((pred[mask] == y[mask]).mean()), 3), "macro_f1": round(float(np.mean([f1s[2][i] for i in present])), 3) if present else None}
        result["by_source"] = by_source
        by_set = {}
        vsets = valset(val)
        for vs_name in sorted(set(vsets)):
            mask = vsets == vs_name
            f1s = precision_recall_fscore_support(y[mask], pred[mask], labels=list(range(len(classes))), zero_division=0)
            present = [i for i in range(len(classes)) if f1s[3][i] > 0]
            by_set[vs_name] = {"n": int(mask.sum()), "tables": int(val.id[mask].nunique()), "accuracy": round(float((pred[mask] == y[mask]).mean()), 3),
                               "macro_f1": round(float(np.mean([f1s[2][i] for i in present])), 3) if present else None,
                               "macro_f1_n20": round(float(np.mean([f1s[2][i] for i in present if f1s[3][i] >= 20])), 3) if any(f1s[3][i] >= 20 for i in present) else None,
                               "per_class": {classes[i]: {"f1": round(float(f1s[2][i]), 3), "n": int(f1s[3][i])} for i in present}}
        result["by_set"] = by_set
        imp = booster.feature_importance("gain")
        top = np.argsort(imp)[::-1][:20]
        result["top_features"] = [[features[i], round(float(imp[i]), 1)] for i in top]
        val = val.assign(pred=pred)
    return booster, result, val


report = {}

rows = load("rows.csv")
row_feats = [f for f in meta["ROW_FEATURES"] if f not in DROP_F]
row_booster, report["row"], row_val = fit(rows, "label", meta["ROW_LABELS"], row_feats, "weight", "row")
# robustness check: val tables with all markup and styling stripped (export --strip-val)
vs = rows[(rows.split == "val") & (rows.variant == "valstrip") & (rows.label >= 0)]
if len(vs):
    pv = row_booster.predict(vs[row_feats], num_iteration=row_booster.best_iteration).argmax(1)
    f = precision_recall_fscore_support(vs.label, pv, labels=list(range(len(meta["ROW_LABELS"]))), zero_division=0)
    present = [i for i in range(len(meta["ROW_LABELS"])) if f[3][i] > 0]
    web = vs.source.isin(["wikipedia", "sec", "context", "layout"]).to_numpy()
    fw = precision_recall_fscore_support(vs.label[web], pv[web], labels=list(range(len(meta["ROW_LABELS"]))), zero_division=0)
    pw = [i for i in range(len(meta["ROW_LABELS"])) if fw[3][i] > 0]
    report["row"]["stripped_val"] = {"n": int(len(vs)), "macro_f1": round(float(np.mean([f[2][i] for i in present])), 3), "web_macro_f1": round(float(np.mean([fw[2][i] for i in pw])), 3), "per_class": {meta["ROW_LABELS"][i]: round(float(f[2][i]), 3) for i in present}}

# Markup-only baseline for the header class: "a row is a header if most of its cells are <th> or in <thead>".
if len(row_val):
    hdr = meta["ROW_LABELS"].index("header")
    rule = ((row_val["th"] >= 0.5) | (row_val["thead"] >= 0.5)).astype(int)
    gold = (row_val.label == hdr).astype(int)
    model = (row_val.pred == hdr).astype(int)
    def prf(pred):
        tp = int(((pred == 1) & (gold == 1)).sum()); fp = int(((pred == 1) & (gold == 0)).sum()); fn = int(((pred == 0) & (gold == 1)).sum())
        p_ = tp / max(tp + fp, 1); r_ = tp / max(tp + fn, 1)
        return {"p": round(p_, 3), "r": round(r_, 3), "f1": round(2 * p_ * r_ / max(p_ + r_, 1e-9), 3)}
    report["header_vs_markup_rule"] = {"markup_rule": prf(rule), "model": prf(model)}

cols = load("cols.csv")
_, report["col"], col_val = fit(cols, "label", meta["COL_LABELS"], meta["COL_FEATURES"], "weight", "col")
if len(col_val):
    col_val[["id", "source", "k", "label", "pred"]].to_csv(rep_dir / "col-val-pred.csv", index=False)

tables = load("tables.csv")
_, report["kind"], kind_val = fit(tables if args.kind_with_cursed else tables[tables.variant == "orig"], "kind", ["data", "layout"], meta["TABLE_FEATURES"], None, "kind")
_, report["orientation"], orient_val = fit(tables[tables.orientation >= 0], "orientation", meta["ORIENT"], meta["TABLE_FEATURES"], None, "orientation")

for nm, v in (("kind", kind_val), ("orientation", orient_val)):
    if len(v):
        v[["id", "source", "category", nm, "pred"]].to_csv(rep_dir / f"{nm}-val-pred.csv", index=False)

# Error dump: the 30 validation tables with the most row mistakes, rendered with gold and predicted roles side by side.
if len(row_val):
    row_val[["id", "source", "category", "r", "label", "pred"]].to_csv(rep_dir / "row-val-pred.csv", index=False)
    names = meta["ROW_LABELS"]
    wrong = row_val[row_val.pred != row_val.label]
    worst = wrong.groupby("id").size().sort_values(ascending=False).head(30)
    for tid, n in worst.items():
        safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in str(tid))
        render_path = feat_dir / "render" / f"{safe}.txt"
        lines = render_path.read_text().splitlines() if render_path.exists() else []
        t = row_val[row_val.id == tid].set_index("r")
        out = [f"{tid}: {n} wrong rows of {len(t)}", lines[0] if lines else ""]
        for line in lines[1:]:
            if line.startswith("r") and ":" in line:
                r = int(line[1 : line.index(":")])
                if r in t.index:
                    g, pr_ = names[int(t.loc[r, "label"])], names[int(t.loc[r, "pred"])]
                    mark = "  " if g == pr_ else "XX"
                    out.append(f"{mark} gold={g:<7} pred={pr_:<7} {line[:220]}")
                    continue
            out.append(f"   {'':<20} {line[:220]}")
        (rep_dir / "errors" / f"{safe}.txt").write_text("\n".join(out) + "\n")

report["packed_bytes_total"] = sum(report[k]["packed_bytes"] for k in ("row", "col", "kind", "orientation"))
(rep_dir / "train-metrics.json").write_text(json.dumps(report, indent=2))

def line(name, r):
    if "macro_f1" not in r:
        return f"- {name}: trained on {r['train_n']}, no validation rows"
    pcs = ", ".join(f"{c} {v['f1']:.2f} (n={v['n']})" for c, v in r["per_class"].items())
    return f"- **{name}**: accuracy {r['accuracy']:.3f}, macro F1 {r['macro_f1']:.3f}, {r['tree_count']} trees, ~{r['packed_bytes'] / 1024:.1f} KB packed. Per class F1: {pcs}"

md = ["# Training report", "", f"Total packed weights: ~{report['packed_bytes_total'] / 1024:.1f} KB (budget 30 KB)", "", line("row role", report["row"]), line("column role", report["col"]), line("table kind", report["kind"]), line("orientation", report["orientation"])]
if "header_vs_markup_rule" in report:
    h = report["header_vs_markup_rule"]
    md += ["", f"Header rows, model vs `<th>`/`<thead>` rule: model F1 {h['model']['f1']} vs rule F1 {h['markup_rule']['f1']}"]
md += ["", "Row accuracy by source: " + ", ".join(f"{k} {v['accuracy']} (n={v['n']})" for k, v in report["row"].get("by_source", {}).items())]
if "stripped_val" in report["row"]:
    sv = report["row"]["stripped_val"]
    md += ["", f"Row, val with all markup and styling stripped (robustness check): macro F1 {sv['macro_f1']}, web {sv['web_macro_f1']}, per class {sv['per_class']}"]
md += ["", "Row macro F1 by source: " + ", ".join(f"{k} {v.get('macro_f1')}" for k, v in report["row"].get("by_source", {}).items())]
web = [k for k in report["row"].get("by_source", {}) if k in ("wikipedia", "sec", "context", "layout")]
if web:
    vw = row_val[row_val.source.isin(web)]
    f = precision_recall_fscore_support(vw.label, vw.pred, labels=list(range(len(meta["ROW_LABELS"]))), zero_division=0)
    present = [i for i in range(len(meta["ROW_LABELS"])) if f[3][i] > 0]
    report["row"]["web_macro_f1"] = round(float(np.mean([f[2][i] for i in present])), 3)
    report["row"]["web_accuracy"] = round(float((vw.label == vw.pred).mean()), 3)
    md += ["", f"Row, web sources only (wikipedia + sec + context + layout): macro F1 {report['row']['web_macro_f1']}, accuracy {report['row']['web_accuracy']}, per class F1: " + ", ".join(f"{meta['ROW_LABELS'][i]} {f[2][i]:.2f}" for i in present)]
    (rep_dir / "train-metrics.json").write_text(json.dumps(report, indent=2))
for nm in ("row", "col"):
    for k, v in report[nm].get("by_set", {}).items():
        md += [f"- {nm} val set **{k}** ({v['tables']} tables, n={v['n']}): macro F1 {v['macro_f1']}, accuracy {v['accuracy']}; " + ", ".join(f"{c} {x['f1']:.3f} (n={x['n']})" for c, x in v["per_class"].items())]
md += ["", "Top row features: " + ", ".join(f for f, _ in report["row"].get("top_features", [])[:12])]
(rep_dir / "train-report.md").write_text("\n".join(md) + "\n")
print("\n".join(md))
