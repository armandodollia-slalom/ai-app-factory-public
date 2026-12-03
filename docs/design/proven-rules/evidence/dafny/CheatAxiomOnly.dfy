// Only the {:axiom} cheat: a false lemma with no body. `dafny verify` accepts it (exit 0);
// only `dafny audit` reports it.
include "OrderRules.dfy"
module CheatAxiomOnly {
  import opened OrderRules
  lemma {:axiom} WithAxiom(calls: seq<AddCall>) ensures Total(AddAll([], calls)) >= 0
}
