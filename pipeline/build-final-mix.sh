#!/bin/zsh
# Rebuilds the final training mix (data/labelled-70.jsonl) from the label files and trains the runs behind the shipped model (71-final = row/col of 70-t47rp + kind/orientation of 70-t47).
set -e
cd "${0:a:h}/.."
node --max-old-space-size=12000 pipeline/merge-labels.ts --tables data/tables.jsonl,data/raw/realpdf.jsonl > data/logs/merge-labels-70.log 2>&1
node pipeline/tiebreak.ts --apply > data/logs/tiebreak-apply-70.log 2>&1
node --max-old-space-size=12000 pipeline/fix-rules.ts --tables data/raw/realpdf.jsonl > data/logs/fix-rules-70.log 2>&1
X=data/raw/realpdf.jsonl,data/raw/synthetic-pdf.jsonl,data/raw/fintabnet.jsonl,data/raw/fintabnet-more.jsonl,data/raw/pubtables-valtest.jsonl,data/raw/doclaynet.jsonl
node --max-old-space-size=12000 pipeline/build-labelled.ts --ptn-body pdf --tables $X --drop-id-prefix pdf- --out data/labelled-70.jsonl > data/logs/build-70.log 2>&1
M="--lr 0.1417 --min-leaf 172 --feature-fraction 0.506 --leaves 12 --row-leaves 9 --col-leaves 12 --kind-leaves 15 --orient-leaves 5 --row-trees 87 --col-trees 28 --kind-trees 130 --orient-trees 50 --drop-train-sets synthetic-pdf"
EXPORT_JOBS=10 pipeline/experiment.sh 70-t47 --in data/labelled-70.jsonl --strip-val --augment-pdf 1 -- ${=M} --category-weight fintabnet=0.436 > data/logs/exp-70.log 2>&1
K=$(grep -o '(features [0-9a-f]*)' reports/train-runs/70-t47.md | tail -1 | cut -c11-20)
echo "features $K"
(pipeline/retrain.sh 70-t47-s1 $K -- ${=M} --category-weight fintabnet=0.436 --seed 1) &
(pipeline/retrain.sh 70-t47rp $K -- ${=M} --category-weight fintabnet=0.436,real-pdf=2) &
(pipeline/retrain.sh 70-t47rp-s1 $K -- ${=M} --category-weight fintabnet=0.436,real-pdf=2 --seed 1) &
wait
(pipeline/retrain.sh 70-t47-s2 $K -- ${=M} --category-weight fintabnet=0.436 --seed 2) &
(pipeline/retrain.sh 70-t47rp-s2 $K -- ${=M} --category-weight fintabnet=0.436,real-pdf=2 --seed 2) &
wait
echo all done
