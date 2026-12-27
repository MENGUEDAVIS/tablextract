"""Long-running worker for one PDF competitor, driven by run.py over stdin/stdout.

Protocol: prints {"ready": true} once the tool is loaded and warmed up, then for every input task
line prints {"id", "table", "error", "ms"}. Anything the tool prints goes to stderr.
Heavy (model-based) tools first take one of the HEAVY_SLOTS machine-wide slots (flock), so at most
that many such processes exist at a time across all concurrent runs.
"""

import fcntl
import json
import os
import resource
import sys
import time
import traceback

proto = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from adapters import ADAPTERS, ROOT  # noqa: E402

HEAVY = {"docling", "tatr", "tatr-crop", "unstructured-hires", "marker"}
HEAVY_SLOTS = int(os.environ.get("PDF_HEAVY_SLOTS", "3"))
LOCK_DIR = os.path.join(ROOT, "data/bench/pdf/.locks")


def send(obj):
    proto.write(json.dumps(obj, ensure_ascii=False, default=str) + "\n")
    proto.flush()


def take_slot():
    os.makedirs(LOCK_DIR, exist_ok=True)
    while True:
        for i in range(HEAVY_SLOTS):
            f = open(os.path.join(LOCK_DIR, f"heavy-{i}.lock"), "a")
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                f.write(f"{os.getpid()} {sys.argv[1]}\n")
                f.flush()
                return f  # held until the process exits
            except BlockingIOError:
                f.close()
        time.sleep(2)


def main():
    tool = sys.argv[1]
    warm = json.loads(sys.argv[2]) if len(sys.argv) > 2 else None
    slot = take_slot() if tool in HEAVY else None  # noqa: F841
    run = ADAPTERS[tool]()
    if warm:
        try:
            run(warm)
        except Exception:
            traceback.print_exc()
    send({"ready": True})
    for line in sys.stdin:
        if not line.strip():
            continue
        task = json.loads(line)
        c0 = cpu()
        t0 = time.perf_counter()
        try:
            t = run(task)
            error = None
        except BaseException as e:  # noqa: BLE001
            traceback.print_exc()
            t, error = None, f"{type(e).__name__}: {str(e)[:500]}"
        ms = (time.perf_counter() - t0) * 1000
        send({"id": task["id"], "table": t, "error": error, "ms": round(ms, 2), "cpu_ms": round((cpu() - c0) * 1000, 2)})


def cpu():
    """CPU seconds of this process (all threads) and its finished children."""
    s, c = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
    return s.ru_utime + s.ru_stime + c.ru_utime + c.ru_stime


if __name__ == "__main__":
    main()
