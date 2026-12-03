// The rule's locked verification root (rule/verus/adapter, hashed into rules.lock; never taken
// from a ticket's branch): it names exactly the modules Verus must check, check.rs included.
use vstd::prelude::*;
mod spec;
mod code;
mod proofs;
mod check;

verus! {
fn main() {}
} // verus!
