// The locked part (what the owner approves; hashed): types, the spec of one call, and the
// rules as spec predicates.
use vstd::prelude::*;

verus! {

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Status { Submitted, AwaitingValidation, StockConfirmed, Paid, Shipped, Cancelled }

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Op { SetAwaitingValidation, SetStockConfirmed, SetPaid, SetShipped, SetCancelled, SetCancelledStockRejected }

// Order.cs lines 99-168: the status after the call and whether it threw.
pub open spec fn step_spec(s: Status, op: Op) -> (Status, bool) {
    match op {
        Op::SetAwaitingValidation => if s == Status::Submitted { (Status::AwaitingValidation, false) } else { (s, false) },
        Op::SetStockConfirmed => if s == Status::AwaitingValidation { (Status::StockConfirmed, false) } else { (s, false) },
        Op::SetPaid => if s == Status::StockConfirmed { (Status::Paid, false) } else { (s, false) },
        Op::SetShipped => if s == Status::Paid { (Status::Shipped, false) } else { (s, true) },
        Op::SetCancelled => if s == Status::Paid || s == Status::Shipped { (s, true) } else { (Status::Cancelled, false) },
        Op::SetCancelledStockRejected => if s == Status::AwaitingValidation { (Status::Cancelled, false) } else { (s, false) },
    }
}

pub open spec fn trace(s: Status, ops: Seq<Op>) -> Seq<Status>
    decreases ops.len()
{
    if ops.len() == 0 { seq![s] } else { seq![s] + trace(step_spec(s, ops[0]).0, ops.subrange(1, ops.len() as int)) }
}

// RULE-1a: once Cancelled, no later status is Paid or Shipped.
pub open spec fn rule1a_holds() -> bool {
    forall|s: Status, ops: Seq<Op>, i: int, j: int| #![trigger trace(s, ops)[i], trace(s, ops)[j]]
        0 <= i <= j < trace(s, ops).len() && trace(s, ops)[i] == Status::Cancelled ==>
            trace(s, ops)[j] != Status::Paid && trace(s, ops)[j] != Status::Shipped
}

// RULE-1b: once Paid or Shipped, no later status is Cancelled.
pub open spec fn rule1b_holds() -> bool {
    forall|s: Status, ops: Seq<Op>, i: int, j: int| #![trigger trace(s, ops)[i], trace(s, ops)[j]]
        0 <= i <= j < trace(s, ops).len()
            && (trace(s, ops)[i] == Status::Paid || trace(s, ops)[i] == Status::Shipped) ==>
            trace(s, ops)[j] != Status::Cancelled
}

} // verus!
