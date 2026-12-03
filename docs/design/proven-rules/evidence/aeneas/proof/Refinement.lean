import OrderRules
import OrderModel.Proofs
/-!
The Rust code (aeneas/order_rules/src/lib.rs), translated by Aeneas into `OrderRules.lean`,
is proved equal to the Lean model's `step`; RULE-1 proved on the model then holds for the
Rust code's own traces. Nothing here is tested: it is about the translated Rust.
-/
open Aeneas Aeneas.Std Result

namespace Refinement

def toM : order_rules.Status → OrderModel.Status
  | .Submitted => .submitted | .AwaitingValidation => .awaitingValidation
  | .StockConfirmed => .stockConfirmed | .Paid => .paid | .Shipped => .shipped
  | .Cancelled => .cancelled

def opM : order_rules.Op → OrderModel.Op
  | .SetAwaitingValidation => .setAwaitingValidation | .SetStockConfirmed => .setStockConfirmed
  | .SetPaid => .setPaid | .SetShipped => .setShipped | .SetCancelled => .setCancelled
  | .SetCancelledStockRejected => .setCancelledStockRejected

/-- The Rust `step` never fails (no panic) and computes exactly the model's step. -/
theorem step_refines (s : order_rules.Status) (op : order_rules.Op) :
    ∃ r, order_rules.step s op = ok r ∧ (toM r.1, r.2) = OrderModel.step (toM s) (opM op) := by
  cases s <;> cases op <;> simp [order_rules.step, OrderModel.step, toM, opM]

/-- `RTrace s ops ts`: running the Rust `step` on `ops` from `s` returns `ok` at every call
and passes through the statuses `ts`. (Aeneas's `Result` is not an inductive type, so the
trace is a relation, not a function.) -/
inductive RTrace : order_rules.Status → List order_rules.Op → List order_rules.Status → Prop
  | nil (s) : RTrace s [] [s]
  | cons (s o os r ts) : order_rules.step s o = ok r → RTrace r.1 os ts → RTrace s (o :: os) (s :: ts)

/-- Every sequence of calls has a Rust trace (the Rust code never panics here). -/
theorem rtrace_exists (s : order_rules.Status) (ops : List order_rules.Op) : ∃ ts, RTrace s ops ts := by
  induction ops generalizing s with
  | nil => exact ⟨_, .nil s⟩
  | cons o os ih =>
    obtain ⟨r, h, _⟩ := step_refines s o
    obtain ⟨ts, hts⟩ := ih r.1
    exact ⟨_, .cons s o os r ts h hts⟩

/-- The Rust trace, mapped to the model's statuses, is the model's trace. -/
theorem rtrace_map {s ops ts} (h : RTrace s ops ts) :
    ts.map toM = OrderModel.trace (toM s) (ops.map opM) := by
  induction h with
  | nil s => rfl
  | cons s o os r ts hstep _ ih =>
    obtain ⟨r', h', hr'⟩ := step_refines s o
    rw [hstep, Result.ok.injEq] at h'
    subst h'
    have h1 : toM r.1 = (OrderModel.step (toM s) (opM o)).1 := congrArg Prod.fst hr'
    simp [OrderModel.trace, ih, h1]

/-- RULE-1a for the Rust code: once Cancelled, no later status is Paid or Shipped. -/
theorem rust_rule1a {s ops ts} (h : RTrace s ops ts) (i j : Nat)
    (hi : i < ts.length) (hj : j < ts.length) (hij : i ≤ j) (hc : ts[i] = .Cancelled) :
    ts[j] ≠ .Paid ∧ ts[j] ≠ .Shipped := by
  have hm := rtrace_map h
  have hl : (OrderModel.trace (toM s) (ops.map opM)).length = ts.length := by
    rw [← hm]; simp
  have hci : (OrderModel.trace (toM s) (ops.map opM))[i]'(by omega) = .cancelled := by
    simp only [← hm, List.getElem_map, hc]; rfl
  have hr := OrderModel.rule1a (toM s) (ops.map opM) i j (by omega) (by omega) hij hci
  simp only [← hm, List.getElem_map] at hr
  constructor
  · intro e; rw [e] at hr; exact hr.1 rfl
  · intro e; rw [e] at hr; exact hr.2 rfl

/-- `add_units` on i32: the Rust `+` is checked, so the proof needs the bound
`current + units <= I32.max` as a precondition (C# silently wraps instead). -/
theorem add_units_spec (c u : Std.I32) (hu : 0 ≤ (u : Int)) (hb : (c : Int) + u ≤ Std.I32.max)
    (hc : 0 ≤ (c : Int)) :
    order_rules.add_units c u ⦃ r => ∃ z, r = some z ∧ (z : Int) = c + u ⦄ := by
  unfold order_rules.add_units
  split
  · scalar_tac
  · step as ⟨ z, hz ⟩
    simp [hz]

end Refinement
