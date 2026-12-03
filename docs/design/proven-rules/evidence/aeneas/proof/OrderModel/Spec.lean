import OrderModel.Model
/-!
# The rules as formal statements (what the owner approves; GEN-24 locks this file by hash)

RULE-1 (plain words): "A cancelled order never becomes paid or shipped, and a paid or
shipped order is never cancelled."

RULE-2 (plain words): "An order's total is never negative."
Assumption the plain words do not state, needed for it to hold (see Proofs.lean):
every unit price passed to AddOrderItem is >= 0. Without it the rule is false.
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

/-- RULE-2 with the added assumption: unit prices are never negative. -/
def Rule2NonNegPrices : Prop :=
  ∀ (calls : List AddCall), (∀ c ∈ calls, 0 ≤ c.price) → 0 ≤ total (addAll [] calls)

end OrderModel
