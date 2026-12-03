// RULE-2 exactly as the owner said it ("an order's total is never negative"), with no
// assumption about prices. Expected: Dafny cannot prove it (it is false).
include "OrderRules.dfy"
module Rule2AsStated {
  import opened OrderRules
  lemma Rule2(calls: seq<AddCall>)
    ensures Total(AddAll([], calls)) >= 0
  {
    if |calls| > 0 { Rule2(calls[1..]); }
  }
  // The counterexample Lean's `rule2_false` uses, checked by Dafny.
  lemma Counterexample()
    ensures Total(AddAll([], [AddCall(1, -1, -1, 1)])) == -1
  {}
}
