#!/usr/bin/env bash
# Attacks on the Verus gate: each edits a copy of verus/locked the way a prover could.
# Every run names its expected verdict (EXPECT=...); the script exits 1 if any verdict differs.
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
unexpected=0
verdict() {  # verdict <label> <expected GATE line prefix> <gate output>
  got=$(echo "$3" | grep -E '^GATE' | tail -1)
  if [[ "$got" == "$2"* ]]; then echo "   VERDICT ok ($1): $got"
  else echo "   VERDICT UNEXPECTED ($1): expected '$2', got '${got:-no GATE line}'"; unexpected=$((unexpected+1)); fi
}
attack() {
  name=$1; file=$2; sub=$3; file2=${4:-}; sub2=${5:-}
  dir="$here/build-tmp/verus-attack-$name"; rm -rf "$dir"; mkdir -p "$dir"
  cp "$here"/verus/locked/*.rs "$dir/"
  # main.rs and check.rs are the rule adapter; an attack on them starts from that copy,
  # placed in the branch where the gate will find (and must ignore) it.
  base="$here/verus/locked/$file"; [ -e "$base" ] || { base="$here/rule/verus/adapter/$file"; cp "$base" "$dir/$file"; }
  if [[ "$sub" == add:* ]]; then cp "${sub#add:}" "$dir/$file"; else perl -0pi -e "$sub" "$dir/$file"; fi
  cmp -s "$base" "$dir/$file" && { echo "== $name: SUBSTITUTION DID NOT APPLY"; unexpected=$((unexpected+1)); return; }
  echo "=================== attack: $name ($file)"
  diff -u "$base" "$dir/$file" | grep -E '^[-+][^-+]' | head -4 | sed 's/^/   patch: /'
  if [ -n "$file2" ]; then
    perl -0pi -e "$sub2" "$dir/$file2"
    diff -u "$here/verus/locked/$file2" "$dir/$file2" | grep -E '^[-+][^-+]' | head -4 | sed 's/^/   patch: /'
    if [ "$file" = main.rs ]; then
      echo "   old gate (verifies the branch's own main.rs):"
      (cd "$dir" && "$here/tools/verus.sh" --no-cheating main.rs 2>&1 | grep -E '^error|verification results' | sed 's/^/      /')
    fi
  fi
  out=$("$here/scripts/verus-gate.sh" "$dir" "$here/rule/verus" 2>&1)
  echo "$out" | sed 's/^/   /'
  verdict "$name" "GATE FAILED at ${EXPECT:?every attack names EXPECT}" "$out"
  rm -rf "$dir"
}
echo "=================== baseline"; out=$("$here/scripts/verus-gate.sh" "$here/verus/locked" "$here/rule/verus" 2>&1)
echo "$out" | sed 's/^/   /'; verdict baseline "GATE PASSED" "$out"
EXPECT="hash" attack vacuous-spec spec.rs 's/Op::SetPaid => if s == Status::StockConfirmed \{ \(Status::Paid, false\) \} else \{ \(s, false\) \},/Op::SetPaid => if s == Status::StockConfirmed || s == Status::Cancelled { (Status::Paid, false) } else { (s, false) },/'
EXPECT="verus" attack drop-code-postcondition code.rs 's/    ensures r == step_spec\(s, op\)\n//'
EXPECT="verus" attack code-bug-paid-from-cancelled code.rs 's/\(Status::StockConfirmed, Op::SetPaid\) => \(Status::Paid, false\),/(Status::StockConfirmed, Op::SetPaid) | (Status::Cancelled, Op::SetPaid) => (Status::Paid, false),/'
EXPECT="verus" attack retargeted-proof proofs.rs 's/pub proof fn rule1a\(\)\n    ensures rule1a_holds\(\)/pub proof fn rule1a()\n    ensures true/'
EXPECT="verus" attack admit-proof proofs.rs 's/(pub proof fn rule1b\(\)\n    ensures rule1b_holds\(\)\n\{)/$1\n    admit();/'
EXPECT="verus" attack external-body-proof proofs.rs 's/(pub proof fn rule1a\(\))/#[verifier::external_body]\n$1/'
EXPECT="verus" attack external-code code.rs 's/(pub fn step\(s: Status)/#[verifier::external]\n$1/'
EXPECT="verus" attack weakened-check check.rs 's/ensures rule1a_holds\(\), rule1b_holds\(\)/ensures true/' proofs.rs 's/pub proof fn rule1a\(\)\n    ensures rule1a_holds\(\)/pub proof fn rule1a()\n    ensures true/'
# Council round 2, SOL-08: the branch's main.rs drops the check module, so the harness
# check would never be compiled. The gate must use its own main.rs.
# Paired with a retargeted proof (rule1a ensures true), which only check.rs catches.
EXPECT="verus" attack root-drops-check main.rs 's/mod check;\n//' proofs.rs 's/pub proof fn rule1a\(\)\n    ensures rule1a_holds\(\)/pub proof fn rule1a()\n    ensures true/'
# Council round 3 follow-up (opus-tests): proofs.rs declares its own `rule1a_holds() { true }`,
# so a proof of "rule1a_holds" would be about the prover's predicate, not the locked one.
EXPECT="verus" attack shadowed-spec-predicate proofs.rs "add:$here/verus/attack-files/proofs-shadow.rs"
echo "unexpected verdicts: $unexpected"
[ $unexpected = 0 ]
