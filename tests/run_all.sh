#!/bin/sh
# Local dev check: run main.ts over all 13 public examples through the
# kit checker, twice per case (determinism), and time each run.
# Usage: sh tests/run_all.sh
set -u
KIT="$HOME/workspace/tools/makefun/u-janzen-madsen-2-undervisited-radar-rank-the-next-3384a9d4-kit"
REPO="$HOME/workspace/tools/makefun/undervisited-radar"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
total=0
passes=0
for id in ex1 p01 p02 p03 p04 p05 p06 p07 p08 p09 p10 p11 p12; do
  in="$KIT/examples/input/$id.in"
  ref="$KIT/examples/reference/$id.out"
  out1="$WORK/$id.1.out"
  out2="$WORK/$id.2.out"
  t0=$(date +%s%N)
  node "$REPO/main.ts" "$in" "$out1" || { echo "$id RUN-FAIL"; continue; }
  t1=$(date +%s%N)
  node "$REPO/main.ts" "$in" "$out2" || { echo "$id RUN-FAIL-2"; continue; }
  ms=$(( (t1 - t0) / 1000000 ))
  if cmp -s "$out1" "$out2"; then det="det-ok"; else det="DET-FAIL"; fi
  res=$(node "$KIT/examples/reference/checker/pack/main.ts" "$in" "$ref" "$out1" 2>&1)
  code=$?
  echo "$id ${ms}ms $det $res"
  score=$(printf '%s' "$res" | sed -n 's/^score \([0-9.]*\),.*/\1/p')
  total=$(awk "BEGIN{print $total + ${score:-0}}")
  if [ "$code" -eq 0 ]; then passes=$((passes + 1)); fi
done
echo "dev total score: $total / 13.0, passes: $passes / 13"
