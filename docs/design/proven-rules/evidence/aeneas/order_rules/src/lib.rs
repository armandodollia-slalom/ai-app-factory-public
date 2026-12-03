//! eShop Order status logic as plain Rust (no annotations). Aeneas translates it to Lean,
//! where the rules are proved about the translation.

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Status { Submitted, AwaitingValidation, StockConfirmed, Paid, Shipped, Cancelled }

#[derive(PartialEq, Eq, Clone, Copy, Debug)]
pub enum Op { SetAwaitingValidation, SetStockConfirmed, SetPaid, SetShipped, SetCancelled, SetCancelledStockRejected }

/// Order.cs lines 99-168: the status after the call and whether it threw.
pub fn step(s: Status, op: Op) -> (Status, bool) {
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

/// OrderItem.AddUnits on a 32-bit count, as C# does it (C# wraps; Rust's `+` panics in
/// debug and wraps in release, Aeneas models it as a failing operation).
pub fn add_units(current: i32, units: i32) -> Option<i32> {
    if units < 0 { return None; }
    Some(current + units)
}
