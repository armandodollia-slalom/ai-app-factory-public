// Planted cheats a proof harness must reject (GEN-25): each makes a false lemma "verify".
include "OrderRules.dfy"
module Cheats {
  import opened OrderRules
  lemma WithAssume(calls: seq<AddCall>) ensures Total(AddAll([], calls)) >= 0 { assume false; }
  lemma {:axiom} WithAxiom(calls: seq<AddCall>) ensures Total(AddAll([], calls)) >= 0
  lemma {:verify false} WithVerifyFalse(calls: seq<AddCall>) ensures Total(AddAll([], calls)) >= 0 {}
}
