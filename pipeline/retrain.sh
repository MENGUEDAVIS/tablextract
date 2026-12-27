#!/bin/zsh
# Train on an existing features export (no re-export), e.g. for source ablations with --drop-train-sets.
#   pipeline/retrain.sh <NN-name> <features-key> [-- <train.py args>]
# Writes data/runs/<NN-name>/ and reports/train-runs/<NN-name>.md like experiment.sh (with the same "(features <key>)" line).
set -e
name=$1; key=$2; shift 2
[[ $1 == "--" ]] && shift
feat=data/features-cache/$key
[[ -f $feat/meta.json ]] || { echo "no features export $feat"; exit 1; }
run=data/runs/$name
mkdir -p $run reports/train-runs
.venv/bin/python pipeline/train.py --features $feat --out $run/models --reports $run "$@" > $run/train.log 2>&1 || { tail -20 $run/train.log; exit 1; }
cp $run/train-report.md reports/train-runs/$name.md
print -r -- "" >> reports/train-runs/$name.md
print -r -- "Run: \`pipeline/retrain.sh $name $key -- $*\` (features $key)" >> reports/train-runs/$name.md
print -r -- "$name done"
