import OrderModel.Model
/-!
# The rules as formal statements (what the owner approves; GEN-24 locks this file by hash)

RULE-1 (plain words): "A cancelled order never becomes paid or shipped, and a paid or
shipped order is never cancelled."

RULE-2 (plain words): "An order's total is never negative."
It is false as stated (a negative unit price is accepted), and still false with
non-negative prices only (C# `int` units wrap around). It holds with two assumptions
the plain words do not state, both listed for the owner's read-back:
  A1. every unit price passed to AddOrderItem is >= 0;
  A2. the positive `units` arguments of all AddOrderItem calls on one order, summed,
      never exceed 2,147,483,647. Every call counts, including calls that are rejected
      (throw) and add nothing, so this bounds what callers send, not what the order holds.

The meaning of every statement here also depends on the definitions it uses
(`trace`, `step`, `addAll`, `addItem`, `total`, `wrap32` in Model.lean), so the approved
hash covers this file, Model.lean and lean-toolchain (scripts/spec-hash.py).
-/
namespace OrderModel

/-- RULE-1a: once an order's status is Cancelled, no later status in any sequence of calls
is Paid or Shipped. -/
def Rule1a : Prop :=
  ∀ (s : Status) (ops : List Op) (i j : Nat) (hi : i < (trace s ops).length)
    (hj : j < (trace s ops).length),
    i ≤ j → (trace s ops)[i] = .cancelled →
      (trace s ops)[j] ≠ .paid ∧ (trace s ops)[j] ≠ .shipped

/-- RULE-1b: once an order is Paid or Shipped, no later status is Cancelled. -/
def Rule1b : Prop :=
  ∀ (s : Status) (ops : List Op) (i j : Nat) (hi : i < (trace s ops).length)
    (hj : j < (trace s ops).length),
    i ≤ j → ((trace s ops)[i] = .paid ∨ (trace s ops)[i] = .shipped) →
      (trace s ops)[j] ≠ .cancelled

/-- RULE-2 as stated: from an empty order, any sequence of AddOrderItem calls gives a
total >= 0. (False: see `rule2_false` in Proofs.lean.) -/
def Rule2 : Prop :=
  ∀ (calls : List AddCall), 0 ≤ total (addAll [] calls)

/-- RULE-2 with assumption A1 only. (False: see `rule2_nonneg_prices_false`.) -/
def Rule2NonNegPrices : Prop :=
  ∀ (calls : List AddCall), (∀ c ∈ calls, 0 ≤ c.price) → 0 ≤ total (addAll [] calls)

/-- The units an order's calls request: the sum of every call's `units` argument, counting
negative arguments as 0. Calls that throw are counted too. -/
def unitsRequested (calls : List AddCall) : Int :=
  (calls.map (fun c => max c.units 0)).foldr (· + ·) 0

/-- RULE-2 with assumptions A1 and A2. -/
def Rule2Bounded : Prop :=
  ∀ (calls : List AddCall), (∀ c ∈ calls, 0 ≤ c.price) → unitsRequested calls ≤ 2147483647 →
    0 ≤ total (addAll [] calls)

/-- Not a business rule: the link the differential test relies on. The model binary prints
statuses from `trace` and throw flags from `results`; this says they agree on statuses. -/
def TraceResultsLink : Prop :=
  ∀ (s : Status) (ops : List Op), trace s ops = s :: (results s ops).map Prod.fst

end OrderModel
