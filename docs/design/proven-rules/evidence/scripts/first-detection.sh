#!/usr/bin/env bash
# For each planted bug that csharp/run-mutants.sh expects a differential case to catch
# ("diff" mutants; surface-check mutants are caught before any case runs and are skipped):
# the index of the first differing case for seeds 1..20, and how many of the 20 seeds would
# miss it at 1,000 / 10,000 / 100,000 cases. A seed with no differing case at all counts as a
# miss at every size; a run that ends any other way than exit 0/1 is an infrastructure failure
# and makes the script exit 1.
#   scripts/first-detection.sh [cases per run, default 100000]
here=$(cd "$(dirname "$0")/.." && pwd)
cases=${1:-100000}
model="$here/build/model/.lake/build/bin/ordermodel"
diff_mutants=$(grep -E '^  "[a-z-]+\|diff\|' "$here/csharp/run-mutants.sh" | sed -E 's/^  "([a-z-]+)\|.*/\1/')
infra=0
for n in $diff_mutants; do
  d="$here/build-tmp/mutants/$n"
  [ -f "$d/bin/DiffTest.dll" ] || { echo "$n: INFRA, not built (run csharp/run-mutants.sh first)"; infra=$((infra+1)); continue; }
  firsts=""; m1k=0; m10k=0; m100k=0
  for s in $(seq 1 20); do
    out=$(dotnet "$d/bin/DiffTest.dll" --model "$model" --cases "$cases" --seed "$s"); code=$?
    f=$(echo "$out" | grep -m1 '^DIFF case' | awk '{print $3}')
    if [ -z "$f" ]; then
      if [ $code = 0 ]; then firsts="$firsts MISSED"; m1k=$((m1k+1)); m10k=$((m10k+1)); m100k=$((m100k+1))
      else firsts="$firsts INFRA(exit $code)"; infra=$((infra+1)); fi
      continue
    fi
    firsts="$firsts $f"
    [ "$f" -ge 1000 ] && m1k=$((m1k+1)); [ "$f" -ge 10000 ] && m10k=$((m10k+1)); [ "$f" -ge 100000 ] && m100k=$((m100k+1))
  done
  echo "$n: first differing case, seeds 1..20 at $cases cases:$firsts"
  echo "   seeds missing it at 1,000: $m1k/20, at 10,000: $m10k/20, at 100,000: $m100k/20"
done
echo "infrastructure failures: $infra"
[ $infra = 0 ]
