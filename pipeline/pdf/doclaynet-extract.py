"""Unpack DocLayNet v1.2 parquet shards (HF docling-project/DocLayNet-v1.2, CDLA-Permissive-1.0) into single-page PDFs
and a page index with the layout boxes in PDF points (origin top-left), for pipeline/pdf/collect-doclaynet.ts.

  uv venv data/ext/venv-pq && uv pip install --python data/ext/venv-pq pyarrow
  data/ext/venv-pq/bin/python pipeline/pdf/doclaynet-extract.py data/ext/doclaynet/*.parquet

Writes data/pdf/doclaynet/<page_hash>.pdf and appends to data/ext/doclaynet/pages.jsonl (shards already listed in
data/ext/doclaynet/extracted.txt are skipped). Boxes are COCO [x, y, w, h] on the 1025 x 1025 page image, scaled
per axis by original_width / coco_width and original_height / coco_height.
"""
import json
import os
import sys

import pyarrow.parquet as pq

CATS = {1: "Caption", 2: "Footnote", 3: "Formula", 4: "List-item", 5: "Page-footer", 6: "Page-header", 7: "Picture", 8: "Section-header", 9: "Table", 10: "Text", 11: "Title"}
PDFS = "data/pdf/doclaynet"
INDEX = "data/ext/doclaynet/pages.jsonl"
DONE = "data/ext/doclaynet/extracted.txt"

os.makedirs(PDFS, exist_ok=True)
done = set(open(DONE).read().split()) if os.path.exists(DONE) else set()
for path in sys.argv[1:]:
    name = os.path.basename(path)
    if name in done:
        continue
    split = name.split("-")[0]
    split = {"validation": "val"}.get(split, split)
    f = pq.ParquetFile(path)
    n = 0
    with open(INDEX, "a") as out:
        for batch in f.iter_batches(batch_size=64, columns=["bboxes", "category_id", "metadata", "pdf"]):
            for bboxes, cats, m, pdf in zip(batch.column("bboxes").to_pylist(), batch.column("category_id").to_pylist(), batch.column("metadata").to_pylist(), batch.column("pdf").to_pylist()):
                if not pdf or not pdf.startswith(b"%PDF"):
                    continue
                sx = m["original_width"] / m["coco_width"]
                sy = m["original_height"] / m["coco_height"]
                boxes = [{"cat": CATS.get(c, str(c)), "bbox": [round(b[0] * sx, 2), round(b[1] * sy, 2), round((b[0] + b[2]) * sx, 2), round((b[1] + b[3]) * sy, 2)]} for b, c in zip(bboxes, cats)]
                file = f"{PDFS}/{m['page_hash']}.pdf"
                if not os.path.exists(file):
                    with open(file, "wb") as fh:
                        fh.write(pdf)
                out.write(json.dumps({"hash": m["page_hash"], "split": split, "shard": name, "file": file, "category": m["doc_category"], "doc": m["original_filename"], "page": m["page_no"], "width": m["original_width"], "height": m["original_height"], "boxes": boxes}) + "\n")
                n += 1
    with open(DONE, "a") as fh:
        fh.write(name + "\n")
    print(f"{name}: {n} pages", file=sys.stderr)
