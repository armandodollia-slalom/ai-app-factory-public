#!/usr/bin/env bash
# The rule gate this spike proposes for GEN-25 + GEN-26, on one Lean project and the C# code.
# Every step must pass; the first failure ends the run with exit 1 and names the step.
#   scripts/rule-gate.sh <branch lean dir> <rule dir> <domain dir> [cases] [seed]
#
# Trust boundary (see approach.md, "What the gate takes from the branch"):
#   from the ticket's branch: lean-toolchain + OrderModel/** (Spec.lean, Model.lean locked by the
#     hash; Proofs.lean and any new files prover-editable) and the C# code under test.
#   from the rule (the approved rule store on the base branch, never the ticket's branch):
#     rules.lock and the locked adapter: adapter/lean/Main.lean, adapter/checks.txt,
#     adapter/DiffTest/* (differential test + surface allowlist), adapter/boundary-cases.txt.
#   from the harness (generic): harness/lean/* (RuleCheck.lean, the two lakefiles, the
#     manifest, the prover library root) and these scripts.
#
# Order (council round 3, T11): nothing the prover wrote is elaborated in the checks, and the
# verdict does not depend on any file the prover build could have changed.
#   1 snapshot the branch, check the hash on the snapshot
#   2 build the TRUSTED tree (locked model + adapter Main + harness rulecheck; no prover file)
#     and the differential test, then record checksums of everything the later steps use
#   3 build the PROVER tree (where prover code runs during elaboration)
#   4 integrity: the recorded checksums must be unchanged
#   5 build-output scan (no `declaration uses sorry`, e.g. in an anonymous example)
#   6 rulecheck (trusted program) on the prover .olean files: types, axioms, locked modules
#   7 leanchecker (toolchain) replays the prover modules through the kernel
#   8 the differential test, with the trusted model binary
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
lean=$1; rule=$2; domain=$3; cases=${4:-100000}; seed=${5:-$RANDOM}
export ELAN_HOME="$here/tools/elan" PATH="$here/tools/elan/bin:$PATH"
TB="$here/tools/elan/toolchains/leanprover--lean4---v4.36.0/bin"
fail() { echo "GATE FAILED at $1"; exit 1; }
mkdir -p "$here/build-tmp"; work=$(mktemp -d "$here/build-tmp/gate.XXXX")

echo "1. snapshot the branch's lean-toolchain + OrderModel/**; closure hash over the snapshot + the rule's adapter"
mkdir -p "$work/branch" && cp "$lean/lean-toolchain" "$work/branch/" && rsync -a --exclude .lake "$lean/OrderModel/" "$work/branch/OrderModel/"
for f in Main.lean Check.lean CheckAll.lean lakefile.toml lake-manifest.json OrderModel.lean; do
  [ -e "$lean/$f" ] && echo "   branch's $f ignored (never copied; rule adapter or harness used)"
done
if [ "${GATE_SKIP_HASH:-}" = 1 ]; then echo "   SKIPPED (GATE_SKIP_HASH=1, only to show the later steps on their own)"
else python3 -I "$here/scripts/spec-hash.py" "$work/branch" OrderModel.Spec --adapter "$rule/adapter" --check "$rule/rules.lock" || fail "hash"; fi

echo "2. trusted tree (locked Model.lean, Spec.lean + adapter Main.lean + harness RuleCheck.lean) and the differential test, built before any prover code runs"
mkdir -p "$work/trusted-adapter" && cp -R "$rule/adapter/." "$work/trusted-adapter/"
model=$("$here/scripts/build-model.sh" "$work/branch" "$work/trusted" "$rule") || { echo "$model"; fail "trusted build"; }
mkdir -p "$work/difftest" && cp "$work/trusted-adapter/DiffTest/DiffTest.csproj" "$work/trusted-adapter/DiffTest/Program.cs" "$work/difftest/"
dotnet build "$work/difftest/DiffTest.csproj" -c Release -nologo -v q -o "$work/difftest/bin" \
  -p:DomainDir="$domain" >/dev/null 2>&1 || fail "differential test build"
manifest() { (cd "$work" && find trusted trusted-adapter difftest -type f ! -name build.log -print0 | sort -z | xargs -0 shasum -a 256 | shasum -a 256); }
before=$(manifest)
echo "   recorded checksums of $(cd "$work" && find trusted trusted-adapter difftest -type f | wc -l | tr -d ' ') trusted files"

echo "3. prover tree (the branch's OrderModel/** under the harness root); prover code runs here"
"$here/scripts/build-prover.sh" "$work/branch" "$work/prover" "$work/prover-build.log" || fail "prover build"

echo "4. integrity: the trusted files are unchanged after the prover build"
[ "$(manifest)" = "$before" ] || fail "integrity (a trusted file changed during the prover build)"
echo "   ok"

if [ "${GATE_SKIP_CHECK:-}" = 1 ]; then echo "5-7. SKIPPED (GATE_SKIP_CHECK=1, only to show the later steps on their own)"; else
echo "5. build-output scan: no 'declaration uses sorry' (also in an anonymous example)"
if [ "${GATE_SKIP_SCAN:-}" = 1 ]; then echo "   SKIPPED (GATE_SKIP_SCAN=1, only to show the proof check on its own)"
elif grep -E -i "declaration uses .sorry" "$work/prover-build.log"; then
  fail "build output (a sorry, possibly in an anonymous example)"; fi

echo "6. rulecheck (compiled in the trusted tree) on the prover .olean files: required theorems, axioms, locked modules"
PATH="$TB:$PATH" "$work/trusted/.lake/build/bin/rulecheck" "$work/prover/.lake/build/lib/lean" \
  "$work/trusted/.lake/build/lib/lean" "$work/trusted-adapter/checks.txt" | sed 's/^/   /'
[ "${PIPESTATUS[0]}" = 0 ] || fail "proof check (rulecheck)"

echo "7. leanchecker (toolchain) replays every OrderModel module of the prover build through the kernel"
out=$(env LEAN_PATH="$work/prover/.lake/build/lib/lean" PATH="$TB:$PATH" "$TB/leanchecker" --verbose OrderModel 2>&1) \
  || { echo "$out"; fail "kernel replay (leanchecker)"; }
echo "$out" | sed 's/^/   /'
fi

echo "8. the rule's differential test (surface allowlist first): boundary file + $cases random cases, seed $seed"
dotnet "$work/difftest/bin/DiffTest.dll" --model "$model" --cases "$cases" --seed "$seed" \
  --cases-file "$work/trusted-adapter/boundary-cases.txt" || fail "differential test"
rm -rf "$work"
echo "GATE PASSED"
