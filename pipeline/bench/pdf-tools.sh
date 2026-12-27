#!/bin/sh
# Run the PDF competitors on one suite: pipeline/bench/pdf-tools.sh <suite> [options]
# (see pipeline/bench/pdf/run.py; setup in pipeline/bench/pdf/setup.sh)
cd "$(dirname "$0")/../.." || exit 1
exec data/ext/venv-baselines/bin/python pipeline/bench/pdf/run.py "$@"
