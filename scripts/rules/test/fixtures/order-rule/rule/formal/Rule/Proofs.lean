import Rule.Spec

namespace Rule

theorem rule1 : Rule1 := by
  intro o
  cases o <;> simp [step]

end Rule
