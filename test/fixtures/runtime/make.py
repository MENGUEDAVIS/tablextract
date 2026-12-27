"""Builds the runtime test fixture: tiny LightGBM models on synthetic features, packed with pipeline/pack.py, plus
LightGBM's own predictions on held-out vectors (test/runtime.test.ts checks the runtime reproduces them).

.venv/bin/python test/fixtures/runtime/make.py
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

import lightgbm as lgb
import numpy as np

here = Path(__file__).resolve().parent
root = here.parent.parent.parent
sys.path.insert(0, str(root / "pipeline"))
from pack import feature_lists  # noqa: E402

lists = feature_lists()
rng = np.random.default_rng(3)
tmp = tempfile.mkdtemp()


def data(names, n):
    x = rng.random((n, len(names)))
    x[:, ::3] = (x[:, ::3] < 0.5) * x[:, ::3]  # many exact zeros: thresholds at +-1e-35
    x[:, 1::4] = np.floor(x[:, 1::4] * 300)  # integer-valued counts
    x[:, 2::5] -= 0.5  # negative values
    return np.round(x, 4)


def train(names, n_class, tag, used=12):
    names = names[:used]
    x = data(names, 3000)
    score = x[:, 0] * 3 + (x[:, 1] > 150) + np.sin(x[:, 2] * 6) - x[:, 3] * 2 + rng.normal(0, 0.3, len(x))
    y = np.clip(np.digitize(score, np.quantile(score, np.linspace(0, 1, n_class + 1)[1:-1])), 0, n_class - 1)
    params = dict(objective="multiclass" if n_class > 2 else "binary", num_class=n_class if n_class > 2 else 1, num_leaves=7, learning_rate=0.3, min_data_in_leaf=10, max_bin=63, verbose=-1, seed=1)
    b = lgb.train(params, lgb.Dataset(x, y, feature_name=names), num_boost_round=15)
    b.save_model(f"{tmp}/{tag}.txt")
    xt = data(names, 80)
    p = b.predict(xt)
    p = np.stack([1 - p, p], 1) if p.ndim == 1 else p
    return {"names": names, "x": xt.tolist(), "p": np.round(p, 7).tolist()}


cases = {"row": train(lists["row"], 7, "row"), "col": train(lists["col"], 3, "col"), "kind": train(lists["table"], 2, "kind"), "orientation": train(lists["table"], 2, "orientation")}
(here / "expected.json").write_text(json.dumps(cases))
(here / "settings.json").write_text(json.dumps({"cols": "spacer"}))
subprocess.run([sys.executable, str(root / "pipeline/pack.py"), "--models", tmp, "--out", str(here / "tiny.bin"), "--run", "fixture", "--settings", str(here / "settings.json")], check=True, stdout=subprocess.DEVNULL)
print("wrote", here / "tiny.bin")
