#!/usr/bin/env bash
# Re-runs the experiments whose logs the record links, against the current code, and checks
# each one's expected result. Any unexpected result stops the script with exit 1 and names
# the experiment. About 25 minutes (the 20-seed first-detection runs dominate).
#
# Re-runs and checks:
#   Lean:    the trusted build (model binary + rulecheck) and the prover build; rulecheck and
#            leanchecker on the prover build; the planted Lean cheats; the sorry scan; the model
#            smoke run
#   C#:      differential runs at 10,000 / 100,000 / 1,000,000 cases; the broken-model run;
#            the Dafny-backed Order run; eShop's Order unit tests on the original and the
#            Dafny-backed Order
#   Gates:   the Lean gate baseline; the 15 Lean attacks; the Verus gate and its 10 attacks
#   Planted: run-mutants.sh (17 bugs); the 1,000,000-case rates; first-detection.sh (20 seeds);
#            the 4 run-mutants self-tests
#   Dafny:   verify OrderRules.dfy, Rule2AsStated.dfy (must fail), Cheats.dfy (exit 2),
#            CheatAxiomOnly.dfy (exit 0), --allow-warnings (exit 0), audit (3 findings / 0)
#   Verus:   first-pass order_rules.rs with and without --no-cheating; cheats.rs both ways
#   Hashes:  spec-hash.py fail-closed variants
# Not re-run (results recorded once, logs kept as they were produced): the Aeneas extraction and
# proof (needs the 7.3 GB Mathlib cache, deleted); the Dafny targets other than C# (cs, js,
# py, java, go: needs node, javac, go toolchains, run once); the Verus cfg-decoupling and
# overflow-variant experiments; the Lean and Dafny first-pass round logs (history, not results).
set -euo pipefail
cd "$(dirname "$0")/.."
here=$PWD
M=build/model/.lake/build/bin/ordermodel
export ELAN_HOME=$here/tools/elan PATH=$here/tools/elan/bin:$PATH
step() { echo "$(date -u +%T) $*"; }
expect() {  # expect <experiment> <log file> <extended regex that must match>
  grep -q -E "$3" "$2" || { echo "UNEXPECTED RESULT in $1: '$3' not found in $2"; exit 1; }
  echo "   ok: $1"
}
run() {  # run <expected exit> <log> <command...>: runs, appends "exit N" to the log, checks the code
  local want=$1 log=$2; shift 2
  set +e; "$@" >>"$log" 2>&1; local code=$?; set -e
  echo "exit $code" >>"$log"
  [ "$code" = "$want" ] || { echo "UNEXPECTED EXIT in $log: $code, expected $want"; exit 1; }
}
mkdir -p log/council6 log/rerun

step build trusted tree and prover tree
scripts/build-model.sh "$here/lean" "$here/build/model" >/dev/null
scripts/build-prover.sh "$here/lean" "$here/build/prover" "$here/build/prover-build.log"
TB=$here/tools/elan/toolchains/leanprover--lean4---v4.36.0/bin

step lean checks
echo '$ build/model/.lake/build/bin/rulecheck build/prover/.lake/build/lib/lean build/model/.lake/build/lib/lean rule/adapter/checks.txt' > log/lean-check.txt
run 0 log/lean-check.txt env PATH=$TB:$PATH build/model/.lake/build/bin/rulecheck build/prover/.lake/build/lib/lean build/model/.lake/build/lib/lean rule/adapter/checks.txt
expect rulecheck log/lean-check.txt "^rulecheck: ok"
echo '$ LEAN_PATH=build/prover/.lake/build/lib/lean leanchecker --verbose OrderModel' > log/council7/leanchecker.txt
run 0 log/council7/leanchecker.txt env LEAN_PATH=$here/build/prover/.lake/build/lib/lean PATH=$TB:$PATH $TB/leanchecker --verbose OrderModel
expect leanchecker log/council7/leanchecker.txt "replaying OrderModel.Proofs"
echo '$ (in the prover build, a spike demo: this elaborates the cheat file) lake env lean <spike>/lean/cheats/Cheats.lean' > log/lean-cheats.txt
(cd build/prover && run 0 ../../log/lean-cheats.txt lake env lean ../../lean/cheats/Cheats.lean)
expect "Lean cheats" log/lean-cheats.txt "withSorry' depends on axioms: \[sorryAx\]"
expect "Lean cheats" log/lean-cheats.txt "withAxiom' depends on axioms: \[OrderModel.trustMe\]"
{ echo '$ grep -c -E "\bsorry\b|^axiom|native_decide" lean/OrderModel/*.lean'; grep -c -E '\bsorry\b|^axiom|native_decide' lean/OrderModel/*.lean || true; } > log/lean-scan.txt
expect "sorry scan" log/lean-scan.txt "Proofs.lean:0"
{ echo '$ printf "S 0 1 2 3 4\nS 4 2 3\nM 1,-1,-1,1\nM 1,1000,0,1 1,1000,5000,1\nM 1,1000,0,1 1,1000,500,-1\nM 1,1000,0,2147483647 1,1000,0,1\nM -1,100,0,1\n" | build/model/.lake/build/bin/ordermodel'
  printf 'S 0 1 2 3 4\nS 4 2 3\nM 1,-1,-1,1\nM 1,1000,0,1 1,1000,5000,1\nM 1,1000,0,1 1,1000,500,-1\nM 1,1000,0,2147483647 1,1000,0,1\nM -1,100,0,1\n' | $M; } > log/lean-model-smoke.txt
expect "model smoke" log/lean-model-smoke.txt "^M 0:2147483647000 0:-2147483648000"

step differential runs
rm -rf build/difftest; mkdir -p build/difftest && cp rule/adapter/DiffTest/* build/difftest/
dotnet build build/difftest/DiffTest.csproj -c Release -nologo -v q -o build/difftest/bin -p:DomainDir=$here/csharp/Ordering.Domain >/dev/null
B=build/difftest/bin/DiffTest.dll
for n in 10000 100000 1000000; do
  echo "\$ dotnet DiffTest.dll --model build/model/.../ordermodel --cases $n --seed 1 --cases-file rule/adapter/boundary-cases.txt" > log/diff/run-$n-seed1.txt
  run 0 log/diff/run-$n-seed1.txt /usr/bin/time -p dotnet $B --model $M --cases $n --seed 1 --cases-file rule/adapter/boundary-cases.txt
  expect "differential run $n" log/diff/run-$n-seed1.txt "^RESULT: no difference"
done
echo '$ dotnet DiffTest.dll --model csharp/bad-model.sh --cases 10000 --seed 1 --cases-file rule/adapter/boundary-cases.txt' > log/council2/bad-model.txt
run 3 log/council2/bad-model.txt dotnet $B --model csharp/bad-model.sh --cases 10000 --seed 1 --cases-file rule/adapter/boundary-cases.txt
expect "broken model process" log/council2/bad-model.txt "^MODEL PROCESS FAILED"
: > log/diff/dafny-backed-10k.txt; run 0 log/diff/dafny-backed-10k.txt csharp/run-dafny-backed.sh 10000
expect "Dafny-backed Order" log/diff/dafny-backed-10k.txt "^RESULT: no difference"

step eShop Order unit tests, original and Dafny-backed
rm -rf build/dt && mkdir -p build/dt/dafny/dom && cp -R csharp/Ordering.Domain/. build/dt/dafny/dom/ && cp csharp/dafny-backed/Order.cs build/dt/dafny/dom/AggregatesModel/OrderAggregate/Order.cs
(cd csharp/DomainTests && rm -rf obj bin && dotnet build -nologo -v q -o $here/build/dt/orig >/dev/null && rm -rf obj bin \
  && dotnet build -nologo -v q -o $here/build/dt/dafny/bin -p:DomainDir=$here/build/dt/dafny/dom -p:DafnyCs=$here/dafny/out-cs/OrderRules.cs >/dev/null && rm -rf obj bin)
: > log/eshop-unit-tests-original.txt; run 0 log/eshop-unit-tests-original.txt dotnet build/dt/orig/DomainTests.dll
expect "eShop tests, original" log/eshop-unit-tests-original.txt "succeeded: 10"
: > log/eshop-unit-tests-dafny-backed.txt; run 2 log/eshop-unit-tests-dafny-backed.txt dotnet build/dt/dafny/bin/DomainTests.dll
expect "eShop tests, Dafny-backed" log/eshop-unit-tests-dafny-backed.txt "failed Draft_order_SetAwaitingValidationStatus_keeps_status_0"
expect "eShop tests, Dafny-backed" log/eshop-unit-tests-dafny-backed.txt "succeeded: 9"

step gate and attacks
: > log/council6/gate-baseline.txt; run 0 log/council6/gate-baseline.txt scripts/rule-gate.sh $here/lean $here/rule $here/csharp/Ordering.Domain 100000 1
expect "Lean gate baseline" log/council6/gate-baseline.txt "^GATE PASSED"
: > log/council6/attacks.txt; run 0 log/council6/attacks.txt scripts/attacks.sh
expect "Lean attacks" log/council6/attacks.txt "^unexpected verdicts: 0"
: > log/council6/verus-attacks.txt; run 0 log/council6/verus-attacks.txt scripts/verus-attacks.sh
expect "Verus attacks" log/council6/verus-attacks.txt "^unexpected verdicts: 0"

step planted bugs
: > log/diff/mutants.txt; run 0 log/diff/mutants.txt csharp/run-mutants.sh
expect "planted bugs" log/diff/mutants.txt "planted bugs: 17, caught as expected: 17, survived: 0, wrong result: 0, infrastructure failures: 0"
rm -f log/diff/mutants/*.txt; for d in build-tmp/mutants/*/; do cp $d/run.txt log/diff/mutants/$(basename $d).txt; done

step rates
: > log/council3/mutant-rates.txt
for n in cancel-after-shipped cancel-after-paid; do
  echo "\$ <$n>/DiffTest.dll --cases 1000000 --seed 1" >> log/council3/mutant-rates.txt
  set +e; dotnet build-tmp/mutants/$n/bin/DiffTest.dll --model $M --cases 1000000 --seed 1 | grep -E 'RESULT|cases:' >> log/council3/mutant-rates.txt; set -e
done
python3 -I - >> log/council3/mutant-rates.txt <<'PY'
import math, re
t = open("log/council3/mutant-rates.txt").read()
d = dict(re.findall(r"<([a-z-]+)>/DiffTest.dll[^\n]*\n[^\n]*\nRESULT: (\d+) differences", t))
print("\n# miss probability per run = (1 - p)^N, p = differences / cases on 1,000,000 cases (seed 1)")
for name in ("cancel-after-shipped", "cancel-after-paid"):
    p = int(d[name]) / 1e6
    row = ", ".join(f"N={N:,}: {(1-p)**N:.2g}" for N in (1000, 10000, 100000))
    print(f"{name}: p={p:.3g}; {row}; N for miss <= 1e-6: {math.ceil(math.log(1e6)/p):,}")
PY
expect "rates" log/council3/mutant-rates.txt "^cancel-after-shipped: p="

step first detection
: > log/diff/mutants-first-detection.txt; run 0 log/diff/mutants-first-detection.txt scripts/first-detection.sh 100000
expect "first detection" log/diff/mutants-first-detection.txt "^infrastructure failures: 0"

step self-tests
: > log/council3/run-mutants-selftest.txt
for t in 1 2 3 4; do
  echo "\$ RUN_MUTANTS_SELFTEST=$t csharp/run-mutants.sh" >> log/council3/run-mutants-selftest.txt
  run 1 log/council3/run-mutants-selftest.txt env RUN_MUTANTS_SELFTEST=$t csharp/run-mutants.sh
done
[ "$(grep -c '^exit 1$' log/council3/run-mutants-selftest.txt)" = 4 ] || { echo "UNEXPECTED: self-tests"; exit 1; }
echo "   ok: self-tests"

step dafny
D() { (cd dafny && "$here/tools/dafny.sh" "$@"); }
: > log/rerun/dafny.txt
echo '$ dafny verify OrderRules.dfy' >> log/rerun/dafny.txt; run 0 log/rerun/dafny.txt D verify OrderRules.dfy
expect "Dafny rules" log/rerun/dafny.txt "19 verified, 0 errors"
echo '$ dafny verify Rule2AsStated.dfy' >> log/rerun/dafny.txt; run 4 log/rerun/dafny.txt D verify Rule2AsStated.dfy
echo '$ dafny verify Cheats.dfy' >> log/rerun/dafny.txt; run 2 log/rerun/dafny.txt D verify Cheats.dfy
echo '$ dafny verify CheatAxiomOnly.dfy' >> log/rerun/dafny.txt; run 0 log/rerun/dafny.txt D verify CheatAxiomOnly.dfy
echo '$ dafny verify --allow-warnings Cheats.dfy' >> log/rerun/dafny.txt; run 0 log/rerun/dafny.txt D verify --allow-warnings Cheats.dfy
echo '$ dafny audit Cheats.dfy' >> log/rerun/dafny.txt; run 0 log/rerun/dafny.txt bash -c 'cd dafny && ../tools/dafny/dafny audit Cheats.dfy'
expect "Dafny audit of cheats" log/rerun/dafny.txt "WithAxiom: Declaration has explicit"
echo '$ dafny audit OrderRules.dfy' >> log/rerun/dafny.txt; run 0 log/rerun/dafny.txt bash -c 'cd dafny && ../tools/dafny/dafny audit OrderRules.dfy'
expect "Dafny audit of rules" log/rerun/dafny.txt "completed with 0 findings"

step verus first pass
V() { (cd verus && "$here/tools/verus.sh" "$@"); }
: > log/rerun/verus.txt
echo '$ verus order_rules.rs' >> log/rerun/verus.txt; run 0 log/rerun/verus.txt V order_rules.rs
echo '$ verus --no-cheating order_rules.rs' >> log/rerun/verus.txt; run 0 log/rerun/verus.txt V --no-cheating order_rules.rs
echo '$ verus cheats.rs' >> log/rerun/verus.txt; run 0 log/rerun/verus.txt V cheats.rs
echo '$ verus --no-cheating cheats.rs' >> log/rerun/verus.txt; run 1 log/rerun/verus.txt V --no-cheating cheats.rs
expect "Verus" log/rerun/verus.txt "10 verified, 0 errors"

step spec-hash fail-closed variants
: > log/council7/spec-hash-fail-closed.txt
for v in 'public import OrderModel.Model' 'import all OrderModel.Model' 'meta import OrderModel.Model' 'module'; do
  rm -rf build-tmp/sh; mkdir -p build-tmp/sh && rsync -a --exclude .lake lean/ build-tmp/sh/
  python3 -I - "$v" <<'PY'
import sys
p = 'build-tmp/sh/OrderModel/Spec.lean'
s = open(p).read(); v = sys.argv[1]
s = s.replace('import OrderModel.Model\n', (v + '\n') if v != 'module' else 'module\nimport OrderModel.Model\n', 1)
open(p, 'w').write(s)
PY
  echo "\$ (Spec.lean header: $v) spec-hash.py" >> log/council7/spec-hash-fail-closed.txt
  run 1 log/council7/spec-hash-fail-closed.txt python3 -I scripts/spec-hash.py build-tmp/sh OrderModel.Spec --adapter rule/adapter
done
[ "$(grep -c 'failing closed' log/council7/spec-hash-fail-closed.txt)" = 4 ] || { echo "UNEXPECTED: spec-hash variants"; exit 1; }
echo "   ok: spec-hash fails closed on all 4 variants"

rm -rf build-tmp build/dt build/difftest build/prover build/prover-build.log
step "done: every experiment gave its expected result"
