// The rule's locked check (rule/verus/adapter, hashed into rules.lock); the prover may not edit it: verifies only if the proofs prove the
// locked rules and the shipped `step` still guarantees the locked spec.
use vstd::prelude::*;
use crate::spec::*;
use crate::code::*;
use crate::proofs::*;

verus! {

proof fn check_rules()
    ensures rule1a_holds(), rule1b_holds()
{
    rule1a();
    rule1b();
}

fn check_step_link(s: Status, op: Op) {
    let r = step(s, op);
    assert(r == step_spec(s, op));
}

} // verus!
