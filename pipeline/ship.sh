#!/bin/zsh
# Pack a run into the shipped model and check it, in one command:
#   pipeline/ship.sh data/runs/<run> [--labelled data/labelled.jsonl] [--features data/features-cache/<key>] [--no-sweep]
# 1. row-role transition matrix from the train labels (data/release/transitions.json)
# 2. pack without inference-time settings, sweep the R3 rules and smoothing on val (data/release/runtime-settings.json)
# 3. pack with the chosen settings -> models/cursed.bin and data/release/cursed.bin
# 4. parity vs LightGBM + every val metric with the shipped weights (data/release/parity.json, <run>/ship/)
set -e
run=${1%/}; shift
name=${run:t}
labelled=data/labelled.jsonl; features=; sweep=1
while [[ $# -gt 0 ]]; do
	case $1 in
		--labelled) labelled=$2; shift 2;;
		--features) features=$2; shift 2;;
		--no-sweep) sweep=; shift;;
		*) echo "unknown arg $1"; exit 1;;
	esac
done
if [[ -z $features ]]; then
	key=$(grep -o '(features [0-9a-f]*)' reports/train-runs/$name.md | tail -1 | cut -c11-20)
	[[ -n $key ]] || { echo "no features key in reports/train-runs/$name.md; pass --features"; exit 1; }
	features=data/features-cache/$key
fi
out=$run/ship
mkdir -p $out data/release models
node pipeline/transitions.ts --in $labelled --out data/release/transitions.json
settings=data/release/runtime-settings.json
if [[ -n $sweep ]]; then
	.venv/bin/python pipeline/pack.py --models $run/models --meta $features/meta.json --run $name --out $out/plain.bin > /dev/null
	node pipeline/parity.ts $run --bin $out/plain.bin --features $features --labelled $labelled --json $out/sweep.json --sweep $settings --transitions data/release/transitions.json 2> $out/sweep.log > /dev/null || true
	grep -E '^chosen' $out/sweep.log
else
	print -r -- '{}' > $settings
fi
.venv/bin/python pipeline/pack.py --models $run/models --meta $features/meta.json --run $name --settings $settings --out models/cursed.bin > $out/pack.json
cp models/cursed.bin data/release/cursed.bin
cp $settings $out/runtime-settings.json
set +e
node pipeline/parity.ts $run --bin models/cursed.bin --features $features --labelled $labelled --json data/release/parity.json | tee $out/parity.txt
rc=${pipestatus[1]}
cp data/release/parity.json $out/parity.json
tail -1 $out/pack.json
print -r -- "settings: $(cat $settings | head -c 200)"
print -r -- "shipped: models/cursed.bin, data/release/cursed.bin (run $name, features $features)"
exit $rc
