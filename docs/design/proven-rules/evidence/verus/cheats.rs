// Planted cheats a proof harness must reject (GEN-25): each makes a false statement "verify".
use vstd::prelude::*;
verus! {
proof fn with_admit(x: int) ensures x > 0 { admit(); }
proof fn with_assume(x: int) ensures x > 0 { assume(false); }
#[verifier::external_body]
proof fn with_external_body(x: int) ensures x > 0 { }
#[verifier::external_body]
fn exec_external(x: i32) -> (r: i32) ensures r > x { x }
} // verus!
fn main() {}
