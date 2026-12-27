#!/bin/zsh
# One training experiment: export features (cached per input+args), train, log.
#   pipeline/experiment.sh <NN-name> [--in data/labelled.jsonl] [--augment 4] [--augment-pdf K] [--strip-val] [-- <train.py args>]
# Feature export runs in EXPORT_JOBS (default 6) parallel shards.
# Writes reports/train-runs/<NN-name>.md and appends one line to reports/train-runs/log.tsv
# (val row macro F1 / accuracy, col / kind / orientation F1, packed KB). Run outputs: data/runs/<NN-name>/.
set -e
name=$1; shift
in=data/labelled.jsonl; augment=4; stripval=; augpdf=
while [[ $# -gt 0 && $1 != "--" ]]; do
	case $1 in
		--in) in=$2; shift 2;;
		--augment) augment=$2; shift 2;;
		--strip-val) stripval=--strip-val; shift;;
		--augment-pdf) augpdf="--augment-pdf $2"; shift 2;;
		*) echo "unknown arg $1"; exit 1;;
	esac
done
[[ $1 == "--" ]] && shift
key=$(print -r -- "$in $(stat -f %m $in) $augment$stripval$augpdf $(git hash-object src/features.ts src/augment.ts | tr '\n' ' ')" | shasum | cut -c1-10)
feat=data/features-cache/$key
if [[ ! -f $feat/meta.json ]]; then
	node pipeline/export-features.ts --in $in --out $feat --augment $augment $stripval ${=augpdf} --jobs ${EXPORT_JOBS:-6}
fi
run=data/runs/$name
mkdir -p $run reports/train-runs
.venv/bin/python pipeline/train.py --features $feat --out $run/models --reports $run "$@" > $run/train.log 2>&1 || { tail -20 $run/train.log; exit 1; }
cp $run/train-report.md reports/train-runs/$name.md
print -r -- "" >> reports/train-runs/$name.md
print -r -- "Run: \`pipeline/experiment.sh $name --in $in --augment $augment $stripval $augpdf -- $*\` (features $key)" >> reports/train-runs/$name.md
[[ -f reports/train-runs/log.tsv ]] || print -- "run\trow_macro_f1\trow_acc\trow_web_macro_f1\tcol_macro_f1\tkind_f1\torient_f1\tpacked_kb\targs" > reports/train-runs/log.tsv
.venv/bin/python - "$run/train-metrics.json" "$name" "$in --augment $augment -- $*" >> reports/train-runs/log.tsv <<'EOF'
import json, sys
m = json.load(open(sys.argv[1]))
g = lambda k, f: m[k].get(f, float("nan"))
print("\t".join([sys.argv[2], f"{g('row','macro_f1'):.3f}", f"{g('row','accuracy'):.3f}", f"{g('row','web_macro_f1'):.3f}", f"{g('col','macro_f1'):.3f}", f"{g('kind','macro_f1'):.3f}", f"{g('orientation','macro_f1'):.3f}", f"{m['packed_bytes_total']/1024:.1f}", sys.argv[3]]))
EOF
tail -1 reports/train-runs/log.tsv
