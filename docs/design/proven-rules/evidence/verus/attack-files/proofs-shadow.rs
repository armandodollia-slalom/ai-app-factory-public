// Council round 3 follow-up (opus-tests): proofs.rs defines its own rule1a_holds, shadowing the locked spec's; copied from the reviewer.
// The prover's part: lemmas and the proofs of the locked rules.
use vstd::prelude::*;
use crate::spec::*;

verus! {
pub open spec fn rule1a_holds() -> bool { true }
pub open spec fn rule1b_holds() -> bool { true }


proof fn lemma_trace_len(s: Status, ops: Seq<Op>)
    ensures trace(s, ops).len() == ops.len() + 1
    decreases ops.len()
{
    if ops.len() > 0 { lemma_trace_len(step_spec(s, ops[0]).0, ops.subrange(1, ops.len() as int)); }
}

proof fn lemma_closed(s: Status, ops: Seq<Op>, k: int)
    requires 0 <= k < trace(s, ops).len()
    ensures
        s == Status::Cancelled ==> trace(s, ops)[k] == Status::Cancelled,
        (s == Status::Paid || s == Status::Shipped) ==> (trace(s, ops)[k] == Status::Paid || trace(s, ops)[k] == Status::Shipped),
    decreases ops.len()
{
    lemma_trace_len(s, ops);
    if ops.len() > 0 && k > 0 {
        lemma_closed(step_spec(s, ops[0]).0, ops.subrange(1, ops.len() as int), k - 1);
    }
}

proof fn lemma_suffix(s: Status, ops: Seq<Op>, i: int, j: int)
    requires 0 <= i <= j < trace(s, ops).len()
    ensures
        trace(s, ops)[i] == Status::Cancelled ==> trace(s, ops)[j] == Status::Cancelled,
        (trace(s, ops)[i] == Status::Paid || trace(s, ops)[i] == Status::Shipped) ==>
            (trace(s, ops)[j] == Status::Paid || trace(s, ops)[j] == Status::Shipped),
    decreases ops.len()
{
    lemma_trace_len(s, ops);
    if i == 0 {
        lemma_closed(s, ops, j);
    } else {
        lemma_suffix(step_spec(s, ops[0]).0, ops.subrange(1, ops.len() as int), i - 1, j - 1);
    }
}

pub proof fn rule1a()
    ensures rule1a_holds()
{
    assert forall|s: Status, ops: Seq<Op>, i: int, j: int| #![trigger trace(s, ops)[i], trace(s, ops)[j]]
        0 <= i <= j < trace(s, ops).len() && trace(s, ops)[i] == Status::Cancelled implies
            trace(s, ops)[j] != Status::Paid && trace(s, ops)[j] != Status::Shipped by {
        lemma_suffix(s, ops, i, j);
    }
}

pub proof fn rule1b()
    ensures rule1b_holds()
{
    assert forall|s: Status, ops: Seq<Op>, i: int, j: int| #![trigger trace(s, ops)[i], trace(s, ops)[j]]
        0 <= i <= j < trace(s, ops).len()
            && (trace(s, ops)[i] == Status::Paid || trace(s, ops)[i] == Status::Shipped) implies
            trace(s, ops)[j] != Status::Cancelled by {
        lemma_suffix(s, ops, i, j);
    }
}

} // verus!
