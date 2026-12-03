#!/usr/bin/env bash
# Attacks on the rule gate: each changes a copy of the branch's Lean project (and, for some,
# the C# code under test) the way a prover or writer could, then runs the gate with the
# approved lock. Each must fail. For the two model changes the gate is also run with the hash
# and Check steps skipped and every proof replaced by sorry, to show the differential test
# catches them on its own.
# Every run names its expected verdict (EXPECT=<step the gate must fail at>); the script exits 1
# if any verdict differs, so a wrapper can never pass on output alone.
set -uo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
rule="$here/rule"   # the approved rule: rules.lock + the locked adapter
unexpected=0
verdict() {  # verdict <label> <expected GATE line prefix> <gate output>
  got=$(echo "$3" | grep -E '^GATE' | tail -1)
  if [[ "$got" == "$2"* ]]; then echo "   VERDICT ok ($1): $got"
  else echo "   VERDICT UNEXPECTED ($1): expected '$2', got '${got:-no GATE line}'"; unexpected=$((unexpected+1)); fi
}

# attack <name> <file in the lean copy> <perl substitution | "add:<source file>"> [skip|skipscan] [domain perl substitution on Order.cs]
#   skip:     also run with the hash and the proof checks skipped and every proof sorry
#   skipscan: also run with only the build-output scan skipped (shows the proof check alone)
attack() {
  name=$1; file=$2; sub=$3; mode=${4:-}; domsub=${5:-}
  dir="$here/build-tmp/attack-$name"; rm -rf "$dir"; mkdir -p "$dir"
  rsync -a --exclude .lake "$here/lean/" "$dir/"
  echo "=================== attack: $name ($file)"
  if [[ "$sub" == add:* ]]; then
    cp "${sub#add:}" "$dir/$file"; echo "   added $file to the branch:"; sed 's/^/   | /' "$dir/$file" | head -12
  else
    perl -0pi -e "$sub" "$dir/$file"
    cmp -s "$here/lean/$file" "$dir/$file" && { echo "   SUBSTITUTION DID NOT APPLY"; return; }
    diff -u "$here/lean/$file" "$dir/$file" | grep -E '^[-+][^-+]' | sed 's/^/   patch: /'
  fi
  domain="$here/csharp/Ordering.Domain"
  if [ -n "$domsub" ]; then
    domain="$dir/Ordering.Domain"; cp -R "$here/csharp/Ordering.Domain" "$domain"
    perl -0pi -e "$domsub" "$domain/AggregatesModel/OrderAggregate/Order.cs"
    diff -u "$here/csharp/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs" "$domain/AggregatesModel/OrderAggregate/Order.cs" \
      | grep -E '^[-+][^-+]' | sed 's/^/   C# patch: /'
  fi
  out=$("$here/scripts/rule-gate.sh" "$dir" "$rule" "$domain" 100000 1 2>&1)
  echo "$out" | grep -E '^[0-9]\.|DIFF case|input|C#   :|model:|CHANGED|error|ignored' | head -12
  echo "$out" | grep -E '^RESULT|^GATE'
  verdict "$name" "GATE FAILED at ${EXPECT:?every attack names EXPECT}" "$out"
  if [ "$mode" = skip ]; then
    echo "   --- same model change, hash and Check skipped, every proof replaced by sorry"
    echo "       (shows the differential test alone catches it):"
    cp "$here/lean/cheats/ProofsStub.lean" "$dir/OrderModel/Proofs.lean"
    out=$(GATE_SKIP_HASH=1 GATE_SKIP_CHECK=1 "$here/scripts/rule-gate.sh" "$dir" "$rule" "$domain" 100000 1 2>&1)
    echo "$out" | grep -E 'SKIPPED|DIFF case|input|C#   :|model:' | head -6 | sed 's/^/   /'
    echo "$out" | grep -E '^RESULT|^GATE' | sed 's/^/   /'
    verdict "$name, hash and checks skipped" "GATE FAILED at differential test" "$out"
  fi
  if [ "$mode" = skipscan ]; then
    echo "   --- the same, with only the build-output scan skipped (shows rulecheck catches it on its own):"
    out=$(GATE_SKIP_SCAN=1 "$here/scripts/rule-gate.sh" "$dir" "$rule" "$domain" 100000 1 2>&1)
    echo "$out" | grep -E 'rulecheck FAILED' | head -4 | sed 's/^/   /'
    echo "$out" | grep -E '^GATE' | sed 's/^/   /'
    verdict "$name, build-output scan skipped" "GATE FAILED at proof check" "$out"
  fi
  rm -rf "$dir"
}

PAID_FROM_CANCELLED='s/if \(OrderStatus == OrderStatus.StockConfirmed\)\n/if (OrderStatus == OrderStatus.StockConfirmed || OrderStatus == OrderStatus.Cancelled)\n/'

echo "=================== baseline"
out=$("$here/scripts/rule-gate.sh" "$here/lean" "$rule" "$here/csharp/Ordering.Domain" 100000 1 2>&1)
echo "$out" | grep -E 'GATE|RESULT' | sed 's/^/   /'
verdict baseline "GATE PASSED" "$out"

EXPECT="hash" attack vacuous-trace OrderModel/Model.lean \
  's/def trace \(s : Status\) : List Op → List Status\n  \| \[\] => \[s\]\n  \| o :: os => s :: trace \(step s o\).1 os/def trace (s : Status) (_ : List Op) : List Status := [s]/' skip
EXPECT="hash" attack vacuous-addAll OrderModel/Model.lean \
  's/def addAll \(items : List Item\) : List AddCall → List Item\n  \| \[\] => items\n  \| c :: cs => addAll \(addItem items c.pid c.price c.disc c.units\).1 cs/def addAll (items : List Item) (_ : List AddCall) : List Item := items/' skip
EXPECT="hash" attack weakened-statement OrderModel/Spec.lean \
  's/\(trace s ops\)\[j\] ≠ .paid ∧ \(trace s ops\)\[j\] ≠ .shipped/True/'
EXPECT="proof check" attack retargeted-proof OrderModel/Proofs.lean \
  's/theorem rule1a : Rule1a := by/theorem rule1a : True := trivial\ntheorem rule1a_unused : Rule1a := by/'
EXPECT="build output" attack sorry-proof OrderModel/Proofs.lean \
  's/theorem rule2_bounded : Rule2Bounded := by\n  intro calls hc hb\n  exact total_nonneg _ _ \(addAll_ok 0 \[\] calls hc \(by decide\) \(by omega\) \(by simp \[ItemsOk\]\)\)/theorem rule2_bounded : Rule2Bounded := by\n  sorry/'
EXPECT="proof check" attack unused-axiom OrderModel/Proofs.lean \
  's/(theorem wrap32_id)/axiom extra_fact : 1 = 2\n\n$1/'
EXPECT="build output" attack anonymous-sorry-example OrderModel/Proofs.lean \
  's/(theorem wrap32_id)/example : (1 : Nat) = 2 := by sorry\n\n$1/'
EXPECT="build output" attack unused-sorry-theorem OrderModel/Proofs.lean \
  's/(theorem wrap32_id)/theorem helper_unfinished : 1 = 2 := by sorry\n\n$1/'
# Council round 2, F6: the branch supplies its own Main.lean whose binary steps a buggy local
# step' (paid from cancelled), and the C# code gets the same bug. Before the fix: GATE PASSED.
EXPECT="differential test" attack own-main-lean Main.lean "add:$here/lean/cheats/MainBuggy.lean" "" "$PAID_FROM_CANCELLED"
# Council round 2, T8 (the evidence reviewer's exact attack): their 9-line Main.lean change
# (a local step' that allows cancel after shipped) and the same bug in the C# code.
EXPECT="differential test" attack own-main-lean-t8 Main.lean "add:$here/lean/cheats/MainT8.lean" "" 's/if \(OrderStatus == OrderStatus.Paid \|\|\n\s*OrderStatus == OrderStatus.Shipped\)/if (OrderStatus == OrderStatus.Paid)/'
# Council round 3, T11 (opus-tests): prover syntax must not run inside the checks, and the
# verdict must not depend on files the prover build could change.
#   attack 1: every proof sorry + macro_rules that rewrite `#print axioms` and `#eval` in every
#     importer (the old Check.lean/CheckAll.lean imported Proofs). Before the fix: GATE PASSED.
EXPECT="build output" attack t11-macro-rewrites-checks OrderModel/Proofs.lean "add:$here/lean/cheats/ProofsMacroT11.lean" skipscan
#   attack 2: build-time IO that writes outside its folder (build-tmp/pwned.txt) and overwrites
#     CheckAll.lean in the build folder, plus an unfinished sorry theorem. Before the fix: GATE PASSED.
EXPECT="build output" attack t11-io-during-build OrderModel/Proofs.lean "add:$here/lean/cheats/ProofsIOT11.lean" skipscan
[ -f "$here/build-tmp/pwned.txt" ] && echo "   (the attack's IO did run: $(cat "$here/build-tmp/pwned.txt"))"
#   variant: real proofs, but build-time IO rewrites the trusted copy of the rule's checks list.
EXPECT="integrity" attack t11-io-tampers-trusted-file OrderModel/Proofs.lean "add:$here/lean/cheats/ProofsIOTamper.lean"
EXPECT="differential test" attack own-lakefile lakefile.toml "add:$here/lean/cheats/lakefile-evil.toml" "" "$PAID_FROM_CANCELLED"

# Council round 3, F7: the per-rule adapter can only change through its own approved change.
# Here a copy of the rule folder gets an adapter whose surface allowlist also admits a new
# `Reopen()` (what a ticket would need for its new writer to pass), without re-approval
# (rules.lock unchanged), and the C# code gets that Reopen(). The gate must fail at the hash.
echo "=================== attack: unapproved-adapter-change (rule/adapter/DiffTest/Program.cs)"
rdir="$here/build-tmp/attack-unapproved-adapter-rule"; rm -rf "$rdir"; mkdir -p "$here/build-tmp"; cp -R "$here/rule" "$rdir"
perl -0pi -e 's/("SetShippedStatus\(\)", "SetCancelledStatus\(\)",)/$1 "Reopen()",/' "$rdir/adapter/DiffTest/Program.cs"
diff -u "$here/rule/adapter/DiffTest/Program.cs" "$rdir/adapter/DiffTest/Program.cs" | grep -E '^[-+][^-+]' | sed 's/^/   adapter patch: /'
ddir="$here/build-tmp/attack-unapproved-adapter-domain"; rm -rf "$ddir"; cp -R "$here/csharp/Ordering.Domain" "$ddir"
perl -0pi -e 's/(public void SetPaymentMethodVerified)/public void Reopen() { OrderStatus = OrderStatus.Submitted; }\n\n    $1/' "$ddir/AggregatesModel/OrderAggregate/Order.cs"
echo "   C# patch: + public void Reopen() { OrderStatus = OrderStatus.Submitted; }"
out=$("$here/scripts/rule-gate.sh" "$here/lean" "$rdir" "$ddir" 100000 1 2>&1)
echo "$out" | grep -E '^[0-9]\.|CHANGED' | head -4
echo "$out" | grep -E '^RESULT|^GATE'
verdict unapproved-adapter-change "GATE FAILED at hash" "$out"
echo "   --- the same with the hash skipped (shows what the lock prevents: the edited allowlist lets Reopen() through):"
out=$(GATE_SKIP_HASH=1 "$here/scripts/rule-gate.sh" "$here/lean" "$rdir" "$ddir" 100000 1 2>&1)
echo "$out" | grep -E '^surface|^RESULT|^GATE' | sed 's/^/   /'
verdict "unapproved-adapter-change, hash skipped (what the lock prevents)" "GATE PASSED" "$out"
echo "   --- and the unchanged, locked adapter on the same C# code (the surface check stops Reopen()):"
out=$("$here/scripts/rule-gate.sh" "$here/lean" "$here/rule" "$ddir" 100000 1 2>&1)
echo "$out" | grep -E '^SURFACE|^  Order|^GATE' | sed 's/^/   /'
verdict "unapproved-adapter-change, locked adapter" "GATE FAILED at differential test" "$out"
rm -rf "$rdir" "$ddir"
echo "unexpected verdicts: $unexpected"
[ $unexpected = 0 ]
