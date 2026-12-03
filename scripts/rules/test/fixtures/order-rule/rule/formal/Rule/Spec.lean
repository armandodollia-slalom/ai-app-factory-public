import Rule.Model

namespace Rule

/-- RULE-1: a cancelled order never becomes paid. -/
def Rule1 : Prop := ∀ (o : Op), step .cancelled o ≠ .paid

end Rule
