"""A6/B3 source: stream PubTabNet rows (structure tokens, cell tokens, cell bboxes) anonymously from the HF
datasets-server rows API, without the 11 GB image archive. Writes data/raw/pubtabnet-src.jsonl.

python3 pipeline/download_pubtabnet.py [--train-pages 180] [--val-pages 20]

Pages are 100 consecutive rows at random offsets, so the sample spans the whole dataset. Backs off and retries on
rate limits (no HF token is available).
"""

import argparse
import ast
import json
import os
import random
import time
import urllib.error
import urllib.request

p = argparse.ArgumentParser()
p.add_argument("--train-pages", type=int, default=180)
p.add_argument("--val-pages", type=int, default=20)
p.add_argument("--out", default="data/raw/pubtabnet-src.jsonl")
args = p.parse_args()

DS = "apoidea/pubtabnet-html"
TOTAL = {"train": 500777, "validation": 9115}
UA = "cursed-tables research (aadithyanr@users.noreply.github.com)"


def fetch(split, offset):
    url = f"https://datasets-server.huggingface.co/rows?dataset={DS}&config=default&split={split}&offset={offset}&length=100"
    for attempt in range(12):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            wait = min(300, 5 * 2**attempt) if e.code in (429, 500, 502, 503, 504) else None
            if wait is None:
                raise
            print(f"HTTP {e.code} at {split}/{offset}, waiting {wait}s", flush=True)
            time.sleep(wait)
        except Exception as e:  # network hiccup
            print(f"error {e} at {split}/{offset}, retrying", flush=True)
            time.sleep(min(120, 5 * 2**attempt))
    raise RuntimeError(f"gave up on {split}/{offset}")


done = set()
if os.path.exists(args.out):
    for line in open(args.out):
        x = json.loads(line)
        done.add((x["hf_split"], x["page"]))

rng = random.Random(7)
plan = [("train", o) for o in sorted(rng.sample(range(0, TOTAL["train"] - 100, 100), args.train_pages))]
plan += [("validation", o) for o in sorted(rng.sample(range(0, TOTAL["validation"] - 100, 100), args.val_pages))]

with open(args.out, "a") as out:
    for i, (split, offset) in enumerate(plan):
        if (split, offset) in done:
            continue
        d = fetch(split, offset)
        n = 0
        for row in d.get("rows", []):
            r = row["row"]
            h = r["html"]
            h = h if isinstance(h, dict) else ast.literal_eval(h)
            img = r.get("image") or {}
            out.write(json.dumps({
                "hf_split": split, "page": offset, "imgid": int(r["imgid"]), "orig_split": r.get("split"),
                "structure": h["structure"]["tokens"], "cells": h["cells"],
                "width": img.get("width"), "height": img.get("height"),
            }) + "\n")
            n += 1
        out.flush()
        print(f"{i + 1}/{len(plan)} {split}@{offset}: {n} rows", flush=True)
        time.sleep(0.5)
