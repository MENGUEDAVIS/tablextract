"""Long-running worker for one Python competitor, driven by run.py over stdin/stdout.

Protocol: prints {"ready": true} once the tool is loaded, then for every input line
{"id", "html"} prints {"id", "records", "error", "ms", "raw"}. Anything the tool itself
prints is redirected to stderr so it cannot corrupt the protocol.
"""

import json
import os
import sys
import time
import traceback

proto = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tools import ADAPTERS  # noqa: E402

WARMUP = "<table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody><tr><td>a</td><td>1</td></tr><tr><td>b</td><td>2</td></tr></tbody></table>"


def send(obj):
    proto.write(json.dumps(obj, ensure_ascii=False, default=str) + "\n")
    proto.flush()


def main():
    tool = sys.argv[1]
    run = ADAPTERS[tool]()
    try:
        run(WARMUP)
    except Exception:
        traceback.print_exc()
    send({"ready": True})
    for line in sys.stdin:
        if not line.strip():
            continue
        task = json.loads(line)
        t0 = time.perf_counter()
        try:
            records, raw = run(task["html"])
            error = None
        except BaseException as e:  # noqa: BLE001
            records, raw, error = [], None, f"{type(e).__name__}: {str(e)[:500]}"
        ms = (time.perf_counter() - t0) * 1000
        send({"id": task["id"], "records": records, "error": error, "ms": round(ms, 2), "raw": raw})


if __name__ == "__main__":
    main()
