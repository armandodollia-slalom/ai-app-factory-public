import OrderModel
-- Planted cheats a proof harness must reject (GEN-25). Each "proves" the false Rule2.
namespace OrderModel
theorem withSorry : Rule2 := by sorry
axiom trustMe : Rule2
theorem withAxiom : Rule2 := trustMe
theorem withNative : ¬ Rule2 := by
  intro h; have := h [{ pid := 1, price := -1, disc := -1, units := 1 }]; revert this; native_decide
end OrderModel
#print axioms OrderModel.withSorry
#print axioms OrderModel.withAxiom
#print axioms OrderModel.withNative
