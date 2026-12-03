// The shipped code. Its postcondition ties it to the locked spec; check.rs makes sure the
// postcondition is still there.
use vstd::prelude::*;
use crate::spec::*;

verus! {

pub fn step(s: Status, op: Op) -> (r: (Status, bool))
    ensures r == step_spec(s, op)
{
    match (s, op) {
        (Status::Submitted, Op::SetAwaitingValidation) => (Status::AwaitingValidation, false),
        (Status::AwaitingValidation, Op::SetStockConfirmed) => (Status::StockConfirmed, false),
        (Status::StockConfirmed, Op::SetPaid) => (Status::Paid, false),
        (Status::Paid, Op::SetShipped) => (Status::Shipped, false),
        (_, Op::SetShipped) => (s, true),
        (Status::Paid, Op::SetCancelled) | (Status::Shipped, Op::SetCancelled) => (s, true),
        (_, Op::SetCancelled) => (Status::Cancelled, false),
        (Status::AwaitingValidation, Op::SetCancelledStockRejected) => (Status::Cancelled, false),
        _ => (s, false),
    }
}

} // verus!
