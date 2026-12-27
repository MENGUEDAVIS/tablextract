"""T5 size-aware hyper-parameter search on a fixed features cache (Optuna TPE).

.venv/bin/python pipeline/tune.py --features data/features-cache/<key> --out data/tune/<name> \
    [--row-trials 40] [--small-trials 12] [--threads 6] [--timeout-min 60] [--stages row,small,final] [--weights]
    [--final-top 5] [--final-seeds 3] [--enqueue '[{"lr": 0.25, ...}]']

Same training as pipeline/train.py (same LightGBM params, train/val selection, weights, early stopping on val, saved at
the best iteration), but the CSVs are loaded once and the binned datasets are rebuilt only when seed or min-leaf change.

Objective (T5): real-PDF val row macro F1 (over classes with >= 20 val rows, train.py's macro_f1_n20) + web val row macro F1 - 0.002 x max(0, KB - 30), KB = the real packed size
of all four models from pipeline/pack.py (pack_model on the saved boosters + the header without runtime settings).
Configs over the 50 KB hard cap score -1. The models are independent, so the search is split:
  1. row: row leaves / trees, and the shared lr, min-leaf, feature fraction (+ category weights with --weights);
     col/kind/orientation are held at the start config and only count through their size;
  2. small: col, kind and orientation leaves / trees at the chosen shared params, each maximising its own val macro F1
     (col: web + real-pdf, like the row objective) - 0.002 x its KB;
  3. final: the 5 best row configs with the best small configs, each trained with 3 seeds (T6), every val set
     reported as the seed mean, exact size, train.py flags; ranked by the mean objective;
     prune: for the winner, the features with zero gain in every model of every seed (prune.json).
Outputs in --out: trials-row.tsv, trials-small.tsv, top5.json, top5.md, prune.json, best-args.txt, tune.log.
Never touches test rows (split == "test" is dropped at load).
"""

import argparse
import warnings
import json
import math
import sys
import tempfile
import time
from pathlib import Path

import lightgbm as lgb
import numpy as np
import optuna
import pandas as pd
from sklearn.metrics import precision_recall_fscore_support

warnings.filterwarnings("ignore")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import pack  # noqa: E402

p = argparse.ArgumentParser()
p.add_argument("--features", required=True)
p.add_argument("--out", required=True)
p.add_argument("--row-trials", type=int, default=40)
p.add_argument("--small-trials", type=int, default=12)
p.add_argument("--threads", type=int, default=6)
p.add_argument("--timeout-min", type=float, default=0, help="stop the row search after this many minutes (0 = no limit)")
p.add_argument("--stages", default="row,small,final")
p.add_argument("--final-top", type=int, default=5)
p.add_argument("--final-seeds", type=int, default=3)
p.add_argument("--configs", default="", help="top5.json of an earlier tune run: stage final re-evaluates those configs (use --stages final)")
p.add_argument("--weights", action="store_true", help="also search synthetic-pdf / fintabnet / pubtables train weights")
p.add_argument("--early-stop-set", default="")
p.add_argument("--drop-train-sets", default="", help="as train.py: val-set groups removed from train for every model, e.g. synthetic-pdf")
p.add_argument("--seed", type=int, default=7)
p.add_argument("--enqueue", default="", help="JSON list of extra row configs to try first")
args = p.parse_args()

feat_dir = Path(args.features)
out_dir = Path(args.out)
out_dir.mkdir(parents=True, exist_ok=True)
meta = json.loads((feat_dir / "meta.json").read_text())
log = open(out_dir / "tune.log", "a")


def say(*a):
    msg = " ".join(str(x) for x in a)
    print(msg, flush=True)
    log.write(msg + "\n")
    log.flush()


PDF_SETS = {"fintabnet", "pubtables", "scitsr", "icdar2013", "synthetic-pdf", "doclaynet"}


def valset(df):  # identical to train.py
    src, cat, ids = df.source.astype(str), df.category.astype(str), df.id.astype(str)
    out = np.where(src.isin(["wikipedia", "sec", "context", "layout"]), "web", src)
    pdf = (src == "pdf").to_numpy()
    out = np.where(pdf & ids.str.startswith("ptnpdf-").to_numpy(), "ptn-pdf", out)
    out = np.where(pdf & cat.isin(PDF_SETS).to_numpy(), cat, out)
    out = np.where(pdf & ~ids.str.startswith("ptnpdf-").to_numpy() & ~cat.isin(PDF_SETS).to_numpy(), "real-pdf", out)
    return out


def load(name, features):
    t = time.time()
    df = pd.read_csv(feat_dir / name, engine="pyarrow")
    df = df[df.split != "test"]
    for f in features:
        df[f] = df[f].astype(np.float64)
    say(f"loaded {name}: {len(df)} rows in {time.time() - t:.0f}s")
    return df


class Task:
    """One model's train/val data, binned once."""

    def __init__(self, name, df, label, classes, features, weight):
        self.name, self.classes, self.features = name, classes, features
        train = df[(df.split == "train") & (df[label] >= 0)]
        if args.drop_train_sets:  # as train.py: removed from train for every model
            train = train[~np.isin(valset(train), args.drop_train_sets.split(","))]
        val = df[(df.split == "val") & (df[label] >= 0) & (df.variant == "orig")]
        self.base_w = train[weight].to_numpy(dtype=float) if weight else np.ones(len(train))
        self.train_sets = valset(train)
        self.val_sets = valset(val)
        self.val_ids = val.id.to_numpy()
        self.y = val[label].to_numpy()
        self.Xv = val[features].to_numpy(dtype=np.float64)
        self.Xt, self.yt = train[features].to_numpy(dtype=np.float64), train[label].to_numpy()
        es = val[valset(val) == args.early_stop_set] if args.early_stop_set and name in ("row", "col") else val
        if not len(es):
            es = val
        self.Xes, self.yes = es[features].to_numpy(dtype=np.float64), es[label].to_numpy()
        self.seed = None
        say(f"{name}: train {len(train)}, val {len(val)}, train sets {dict(zip(*np.unique(self.train_sets, return_counts=True)))}")

    def build(self, seed, min_leaf):
        # Built with the params train.py's lgb.train constructs its dataset with (seed, min_data_in_leaf, default
        # feature_pre_filter): the bin sample depends on the seed, and leaving it out moved web row F1 by ~0.004.
        if self.seed == (seed, min_leaf):
            return
        self.dtrain = lgb.Dataset(self.Xt, self.yt, weight=self.base_w, feature_name=self.features,
                                  params={"max_bin": 63, "verbose": -1, "seed": seed, "min_data_in_leaf": min_leaf}, free_raw_data=False).construct()
        self.dval = lgb.Dataset(self.Xes, self.yes, reference=self.dtrain).construct()
        self.seed = (seed, min_leaf)

    def fit(self, leaves, trees, lr, min_leaf, ff, cat_w, seed):
        self.build(seed, min_leaf)
        w = self.base_w.copy()
        for k, v in cat_w.items():
            w[self.train_sets == k] *= v
        self.dtrain.set_weight(w)
        params = dict(objective="multiclass" if len(self.classes) > 2 else "binary", num_class=len(self.classes) if len(self.classes) > 2 else 1,
                      num_leaves=leaves, max_depth=6, learning_rate=lr, min_data_in_leaf=min_leaf, feature_fraction=ff, bagging_fraction=0.8,
                      bagging_freq=1, lambda_l2=1.0, max_bin=63, verbose=-1, seed=seed, num_threads=args.threads)
        b = lgb.train(params, self.dtrain, num_boost_round=trees, valid_sets=[self.dval], callbacks=[lgb.early_stopping(30, verbose=False)])
        return b

    def evaluate(self, b):
        prob = b.predict(self.Xv, num_iteration=b.best_iteration)
        pred = (prob > 0.5).astype(int) if prob.ndim == 1 else prob.argmax(1)
        labels = list(range(len(self.classes)))

        def macro(mask):
            f = precision_recall_fscore_support(self.y[mask], pred[mask], labels=labels, zero_division=0)
            present = [i for i in labels if f[3][i] > 0]
            big = [i for i in present if f[3][i] >= 20]  # train.py's macro_f1_n20: classes with >= 20 val rows
            big100 = [i for i in present if f[3][i] >= 100]  # runs-summary.py's "real-pdf n≥100"
            return (round(float(np.mean([f[2][i] for i in present])), 4) if present else None, {self.classes[i]: round(float(f[2][i]), 3) for i in present},
                    round(float(np.mean([f[2][i] for i in big])), 4) if big else None, round(float(np.mean([f[2][i] for i in big100])), 4) if big100 else None,
                    round(float((pred[mask] == self.y[mask]).mean()), 4))

        allm = macro(np.ones(len(pred), bool))
        res = {"macro_f1": allm[0], "accuracy": round(float((pred == self.y).mean()), 4), "per_class": allm[1], "by_set": {}}
        for s in sorted(set(self.val_sets)):
            m, pc, m20, m100, acc = macro(self.val_sets == s)
            res["by_set"][s] = {"macro_f1": m, "macro_f1_n20": m20, "macro_f1_n100": m100, "accuracy": acc, "tables": int(len(set(self.val_ids[self.val_sets == s]))), "per_class": pc}
        return res


LISTS = pack.feature_lists()
SPACE = {"row": "row", "col": "col", "kind": "table", "orientation": "table"}


def packed_bytes(name, booster):
    with tempfile.TemporaryDirectory() as d:
        path = Path(d) / f"{name}.txt"
        booster.save_model(str(path), num_iteration=booster.best_iteration or None)
        b, _ = pack.pack_model(path, SPACE[name], LISTS, {})
        return len(b)


def header_bytes():
    m = {"v": 1, "run": "tune-xxxxxxxx", "models": ["row", "col", "kind", "orientation"], "rowClasses": meta["ROW_LABELS"], "colClasses": pack.COL_LABELS,
         "kindClasses": pack.KIND, "orientationClasses": pack.ORIENT, "features": {k: [len(v), pack.fnv(",".join(v))] for k, v in LISTS.items()}, "settings": {}}
    return 6 + len(json.dumps(m, separators=(",", ":")).encode())


HEADER = header_bytes()
STAGES = set(args.stages.split(","))
f1 = lambda r, s: (r["by_set"].get(s, {}).get("macro_f1") or 0.0)
f1n20 = lambda r, s: (r["by_set"].get(s, {}).get("macro_f1_n20") or 0.0)
REAL = lambda r: f1n20(r, "real-pdf")  # real-PDF val has a 3-row spacer class that makes plain macro F1 jumpy

# ---------- data ----------
rows = load("rows.csv", meta["ROW_FEATURES"])
T = {"row": Task("row", rows, "label", meta["ROW_LABELS"], meta["ROW_FEATURES"], "weight")}
del rows
cols = load("cols.csv", meta["COL_FEATURES"])
T["col"] = Task("col", cols, "label", meta["COL_LABELS"], meta["COL_FEATURES"], "weight")
del cols
tables = load("tables.csv", meta["TABLE_FEATURES"])
T["kind"] = Task("kind", tables[tables.variant == "orig"], "kind", ["data", "layout"], meta["TABLE_FEATURES"], None)
T["orientation"] = Task("orientation", tables[tables.orientation >= 0], "orientation", meta["ORIENT"], meta["TABLE_FEATURES"], None)
del tables
WEIGHT_SETS = [s for s in ("synthetic-pdf", "fintabnet", "pubtables") if (T["row"].train_sets == s).any()]
say(f"pack header {HEADER} B; weight-searchable train sets: {WEIGHT_SETS}")

# start config = the current best run (33-mirror / 40 flags)
START = {"lr": 0.25, "min_leaf": 20, "ff": 0.8, "row_leaves": 5, "row_trees": 100, "col_leaves": 5, "col_trees": 60, "kind_leaves": 5, "kind_trees": 100,
         "orientation_leaves": 5, "orientation_trees": 50}
state_path = out_dir / "state.json"
state = json.loads(state_path.read_text()) if state_path.exists() else {}


def cat_w(c):
    return {s: c[f"w_{s}"] for s in WEIGHT_SETS if f"w_{s}" in c}


def small_fit(name, c, seed=args.seed):
    b = T[name].fit(c[f"{name}_leaves"], c[f"{name}_trees"], c["lr"], c["min_leaf"], c["ff"], cat_w(c), seed)
    return b, T[name].evaluate(b), packed_bytes(name, b)


def small_score(name, r, nbytes):
    f = (f1(r, "web") + f1n20(r, "real-pdf")) if name == "col" and "real-pdf" in r["by_set"] else r["macro_f1"]
    return f - 0.002 * nbytes / 1024


# sizes of the small models at the start config (they count in the row objective until stage 2 replaces them)
if "small_bytes" not in state and "row" in STAGES:
    state["small_bytes"] = {}
    for n in ("col", "kind", "orientation"):
        _, r, nb = small_fit(n, START)
        state["small_bytes"][n] = nb
        say(f"start {n}: {nb} B, macro F1 {r['macro_f1']}, by set " + ", ".join(f"{k} {v['macro_f1']}" for k, v in r["by_set"].items()))
    state_path.write_text(json.dumps(state, indent=1))


def objective_of(row_res, total_bytes):
    kb = total_bytes / 1024
    if kb > 50:
        return -1.0
    return REAL(row_res) + f1(row_res, "web") - 0.002 * max(0.0, kb - 30)


# ---------- stage 1: row ----------
row_tsv = out_dir / "trials-row.tsv"
if "row" in STAGES:
    study = optuna.create_study(direction="maximize", sampler=optuna.samplers.TPESampler(seed=args.seed, n_startup_trials=8, multivariate=True),
                                study_name="row", storage=f"sqlite:///{out_dir}/optuna.db", load_if_exists=True)
    if not len(study.trials):
        study.enqueue_trial({k: START[k] for k in ("lr", "min_leaf", "ff", "row_leaves", "row_trees")} | {f"w_{s}": 1.0 for s in WEIGHT_SETS if args.weights})
        for extra in json.loads(args.enqueue or "[]"):
            study.enqueue_trial(extra)
    if not row_tsv.exists():
        row_tsv.write_text("trial\tobjective\tbest\treal_pdf\tweb\tkb\trow_kb\trow_trees_used\tparams\tsecs\n")

    def obj(trial):
        c = {"lr": trial.suggest_float("lr", 0.05, 0.4, log=True), "min_leaf": trial.suggest_int("min_leaf", 5, 300, log=True),
             "ff": trial.suggest_float("ff", 0.4, 1.0), "row_leaves": trial.suggest_int("row_leaves", 3, 15), "row_trees": trial.suggest_int("row_trees", 30, 300, log=True)}
        if args.weights:
            for s in WEIGHT_SETS:
                c[f"w_{s}"] = trial.suggest_float(f"w_{s}", 0.1, 1.5, log=True)
        t = time.time()
        b = T["row"].fit(c["row_leaves"], c["row_trees"], c["lr"], c["min_leaf"], c["ff"], cat_w(c), args.seed)
        r = T["row"].evaluate(b)
        nb = packed_bytes("row", b)
        total = nb + sum(state["small_bytes"].values()) + HEADER
        o = objective_of(r, total)
        for k, v in (("real_pdf", REAL(r)), ("web", f1(r, "web")), ("kb", total / 1024), ("row_kb", nb / 1024), ("trees", b.best_iteration or b.current_iteration())):
            trial.set_user_attr(k, v)
        trial.set_user_attr("by_set", {k: v["macro_f1"] for k, v in r["by_set"].items()})
        best = max([o] + [x.value for x in study.trials if x.value is not None])
        with open(row_tsv, "a") as fh:
            fh.write(f"{trial.number}\t{o:.4f}\t{best:.4f}\t{REAL(r):.4f}\t{f1(r, 'web'):.4f}\t{total / 1024:.1f}\t{nb / 1024:.1f}\t{b.best_iteration or b.current_iteration()}\t{json.dumps(c)}\t{time.time() - t:.0f}\n")
        say(f"row trial {trial.number}: obj {o:.4f} real-pdf n20 {REAL(r):.4f} (all {f1(r, 'real-pdf'):.4f}) web {f1(r, 'web'):.4f} {total / 1024:.1f} KB ({time.time() - t:.0f}s) {c}")
        return o

    done = len([x for x in study.trials if x.state == optuna.trial.TrialState.COMPLETE])
    study.optimize(obj, n_trials=max(0, args.row_trials - done), timeout=args.timeout_min * 60 or None)

study = optuna.load_study(study_name="row", storage=f"sqlite:///{out_dir}/optuna.db") if (out_dir / "optuna.db").exists() else None
complete = sorted([x for x in study.trials if x.value is not None], key=lambda x: -x.value) if study else []
best_row = dict(complete[0].params) if complete else {k: START[k] for k in ("lr", "min_leaf", "ff", "row_leaves", "row_trees")}
say(f"best row config: {best_row}" + (f" objective {complete[0].value:.4f}" if complete else ""))

# ---------- stage 2: col / kind / orientation ----------
small_tsv = out_dir / "trials-small.tsv"
if "small" in STAGES:
    if not small_tsv.exists():
        small_tsv.write_text("model\ttrial\tscore\tmacro_f1\tkb\tparams\n")
    state["small_best"] = state.get("small_best", {})
    for n in ("col", "kind", "orientation"):
        if n in state["small_best"]:
            continue
        st = optuna.create_study(direction="maximize", sampler=optuna.samplers.TPESampler(seed=args.seed, n_startup_trials=5))
        st.enqueue_trial({"leaves": START[f"{n}_leaves"], "trees": START[f"{n}_trees"]})

        def sobj(trial, n=n):
            c = dict(best_row) | {f"{n}_leaves": trial.suggest_int("leaves", 2, 15), f"{n}_trees": trial.suggest_int("trees", 10, 250, log=True)}
            _, r, nb = small_fit(n, c)
            s = small_score(n, r, nb)
            with open(small_tsv, "a") as fh:
                fh.write(f"{n}\t{trial.number}\t{s:.4f}\t{r['macro_f1']}\t{nb / 1024:.2f}\t{json.dumps(trial.params)}\n")
            say(f"{n} trial {trial.number}: score {s:.4f} macro {r['macro_f1']} by set {[(k, v['macro_f1']) for k, v in r['by_set'].items()]} {nb / 1024:.2f} KB {trial.params}")
            return s

        st.optimize(sobj, n_trials=args.small_trials)
        state["small_best"][n] = st.best_params
        state_path.write_text(json.dumps(state, indent=1))


def full_config(row_params):
    c = dict(START) | dict(row_params)
    for n, bp in state.get("small_best", {}).items():
        c[f"{n}_leaves"], c[f"{n}_trees"] = bp["leaves"], bp["trees"]
    return c


def train_args(c):
    a = f"--lr {c['lr']:.4g} --min-leaf {c['min_leaf']} --feature-fraction {c['ff']:.3g} --leaves {c['col_leaves']} --row-leaves {c['row_leaves']} --col-leaves {c['col_leaves']} " \
        f"--kind-leaves {c['kind_leaves']} --orient-leaves {c['orientation_leaves']} --row-trees {c['row_trees']} --col-trees {c['col_trees']} --kind-trees {c['kind_trees']} --orient-trees {c['orientation_trees']}"
    if args.drop_train_sets:
        a += f" --drop-train-sets {args.drop_train_sets}"
    w = cat_w(c)
    if w:
        a += " --category-weight " + ",".join(f"{k}={v:.3g}" for k, v in w.items())
    return a


def train_all(c, seed):
    out = {}
    for n in ("row", "col", "kind", "orientation"):
        b = T[n].fit(c[f"{n}_leaves"], c[f"{n}_trees"], c["lr"], c["min_leaf"], c["ff"], cat_w(c), seed)
        out[n] = (b, T[n].evaluate(b), packed_bytes(n, b))
    return out


# ---------- stage 3 + 4: top configs x seeds, every val set; zero-gain features of the winner ----------
if "final" in STAGES:
    # picks: (label, search objective, full config); --configs re-evaluates the configs of another run's top5.json
    picks, seen = [], set()
    if args.configs:
        for x in json.loads(Path(args.configs).read_text())[: args.final_top]:
            picks.append((x["trial"], x.get("search_objective", float("nan")), x["config"]))
    else:
        for t in complete:
            key = json.dumps(t.params, sort_keys=True)
            if key not in seen and t.value > 0:
                seen.add(key)
                picks.append((t.number, t.value, full_config(t.params)))
            if len(picks) == args.final_top:
                break
    seeds = [args.seed + i for i in range(args.final_seeds)]
    runs = {t: [] for t, _, _ in picks}
    gains = {t: {} for t, _, _ in picks}
    for sd in seeds:  # seed outer: datasets are re-binned once per seed
        for tn, _, c in picks:
            res = train_all(c, sd)
            total = sum(x[2] for x in res.values()) + HEADER
            o = objective_of(res["row"][1], total)
            runs[tn].append({"seed": sd, "objective": o, "kb": total / 1024, "bytes": {n: x[2] for n, x in res.items()} | {"header": HEADER},
                                   "row": {k: v["macro_f1"] for k, v in res["row"][1]["by_set"].items()} | {"all": res["row"][1]["macro_f1"], "real-pdf-n20": REAL(res["row"][1])},
                                   "row_real_pdf": res["row"][1]["by_set"].get("real-pdf"), "col_real_pdf": res["col"][1]["by_set"].get("real-pdf"),
                                   "kind_by_set": {k: v["macro_f1"] for k, v in res["kind"][1]["by_set"].items()},
                                   "row_cont_real_pdf": res["row"][1]["by_set"].get("real-pdf", {}).get("per_class", {}).get("continuation"),
                                   "col": {k: v["macro_f1"] for k, v in res["col"][1]["by_set"].items()} | {"all": res["col"][1]["macro_f1"]},
                                   "kind": res["kind"][1]["macro_f1"], "orientation": res["orientation"][1]["macro_f1"]})
            for n, (b, _, _) in res.items():
                g = b.feature_importance("gain", iteration=b.best_iteration or None)
                for f, v in zip(b.feature_name(), g):
                    gains[tn].setdefault(SPACE[n], {}).setdefault(f, 0.0)
                    gains[tn][SPACE[n]][f] += float(v)
            say(f"final trial {tn} seed {sd}: objective {o:.4f} {total / 1024:.1f} KB row {runs[tn][-1]['row']}")

    def mean_of(rs, get):
        xs = [get(r) for r in rs if get(r) is not None]
        return round(float(np.mean(xs)), 4) if xs else None

    tops = []
    for tn, sobj, c in picks:
        rs = runs[tn]
        objs = [r["objective"] for r in rs]
        sets_r = sorted({k for r in rs for k in r["row"]})
        sets_c = sorted({k for r in rs for k in r["col"]})
        tops.append({"trial": tn, "search_objective": round(sobj, 4), "objective_mean": round(float(np.mean(objs)), 4), "objective_spread": round(float(np.max(objs) - np.min(objs)), 4),
                     "kb": round(float(np.mean([r["kb"] for r in rs])), 2), "config": c, "train_args": train_args(c),
                     "row": {k: mean_of(rs, lambda r, k=k: r["row"].get(k)) for k in sets_r}, "row_cont_real_pdf": mean_of(rs, lambda r: r["row_cont_real_pdf"]),
                     "col": {k: mean_of(rs, lambda r, k=k: r["col"].get(k)) for k in sets_c},
                     "kind": mean_of(rs, lambda r: r["kind"]), "orientation": mean_of(rs, lambda r: r["orientation"]), "seeds": rs})
    tops.sort(key=lambda x: -x["objective_mean"])
    (out_dir / "top5.json").write_text(json.dumps(tops, indent=1))
    (out_dir / "gains.json").write_text(json.dumps({str(k): v for k, v in gains.items()}))
    sets = sorted({k for t in tops for k in t["row"]})
    md = [f"Means over seeds {seeds}.", "", "| trial | objective (mean ± spread) | search obj | KB | " + " | ".join(f"row {s}" for s in sets) + " | real-pdf cont. | col web | col real-pdf | kind | orient | train.py args |",
          "|---" * (len(sets) + 10) + "|"]
    for t in tops:
        md.append(f"| {t['trial']} | {t['objective_mean']:.4f} ± {t['objective_spread']:.4f} | {t['search_objective']:.4f} | {t['kb']:.1f} | " + " | ".join(str(t["row"].get(s, "–")) for s in sets)
                  + f" | {t['row_cont_real_pdf']} | {t['col'].get('web')} | {t['col'].get('real-pdf')} | {t['kind']} | {t['orientation']} | `{t['train_args']}` |")
    (out_dir / "top5.md").write_text("\n".join(md) + "\n")
    say("\n".join(md))
    if tops:
        (out_dir / "best-args.txt").write_text(tops[0]["train_args"] + "\n")
        g = gains[tops[0]["trial"]]
        zero = {space: sorted(f for f, v in gg.items() if v == 0.0) for space, gg in g.items()}
        prune = {"trial": tops[0]["trial"], "seeds": seeds, "config": tops[0]["config"], "zero_gain": zero, "zero_gain_counts": {k: f"{len(v)} of {len(g[k])}" for k, v in zero.items()},
                 "gain_totals": {space: dict(sorted(((f, round(v, 1)) for f, v in gg.items()), key=lambda x: -x[1])) for space, gg in g.items()}}
        (out_dir / "prune.json").write_text(json.dumps(prune, indent=1))
        say(f"zero-gain features of the best config over {len(seeds)} seeds: " + json.dumps(prune["zero_gain_counts"]))
