namespace Rule

inductive Status | submitted | paid | cancelled
deriving DecidableEq, Repr

inductive Op | pay | cancel

/-- Order.Pay and Order.Cancel: a call that throws leaves the status as it was. -/
def step : Status → Op → Status
  | .cancelled, .pay => .cancelled
  | _, .pay => .paid
  | .paid, .cancel => .paid
  | _, .cancel => .cancelled

/-- The status after each call of a sequence. -/
def trace (s : Status) : List Op → List Status
  | [] => []
  | o :: os => step s o :: trace (step s o) os

end Rule
