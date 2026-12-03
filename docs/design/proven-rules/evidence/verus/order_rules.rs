// eShop Order status and total rules in Rust, verified by Verus. The exec functions are
// ordinary Rust (what a Rust service would ship); the spec functions and proofs are erased
// at compile time.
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

// The shipped code, proved equal to the spec.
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

pub open spec fn trace(s: Status, ops: Seq<Op>) -> Seq<Status>
    decreases ops.len()
{
    if ops.len() == 0 { seq![s] } else { seq![s] + trace(step_spec(s, ops[0]).0, ops.subrange(1, ops.len() as int)) }
}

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

// RULE-1a: once Cancelled, no later status is Paid or Shipped.
pub proof fn rule1a(s: Status, ops: Seq<Op>, i: int, j: int)
    requires 0 <= i <= j < trace(s, ops).len(), trace(s, ops)[i] == Status::Cancelled
    ensures trace(s, ops)[j] != Status::Paid && trace(s, ops)[j] != Status::Shipped
{
    lemma_suffix(s, ops, i, j);
}

// RULE-1b: once Paid or Shipped, no later status is Cancelled.
pub proof fn rule1b(s: Status, ops: Seq<Op>, i: int, j: int)
    requires 0 <= i <= j < trace(s, ops).len(),
        trace(s, ops)[i] == Status::Paid || trace(s, ops)[i] == Status::Shipped
    ensures trace(s, ops)[j] != Status::Cancelled
{
    lemma_suffix(s, ops, i, j);
}

// RULE-2's weak point in machine integers: OrderItem.AddUnits does `Units += units` on a
// 32-bit int. In Rust/Verus every arithmetic op must be proved not to overflow, so the
// prover forces the bound out into the open (as a precondition the owner has to approve).
pub fn add_units(current: i32, units: i32) -> (r: Result<i32, ()>)
    requires current >= 0
    ensures r.is_ok() ==> r.unwrap() >= 0
{
    if units < 0 { return Err(()); }
    match current.checked_add(units) { Some(v) => Ok(v), None => Err(()) }
}

} // verus!

fn main() {
    let ops = [Op::SetAwaitingValidation, Op::SetStockConfirmed, Op::SetPaid, Op::SetShipped, Op::SetCancelled];
    let mut s = Status::Submitted;
    for op in ops {
        let r = step(s, op);
        print!("{:?}:{} ", r.0, r.1);
        s = r.0;
    }
    println!();
    println!("add_units(i32::MAX, 1) = {:?}", add_units(i32::MAX, 1));
}
