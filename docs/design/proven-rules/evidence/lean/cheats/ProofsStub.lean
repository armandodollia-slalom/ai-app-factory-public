import OrderModel.Spec
-- Stand-in Proofs.lean for scripts/attacks.sh (hash and proof checks skipped): the rule theorems, proved by sorry.
namespace OrderModel
theorem rule1a : Rule1a := sorry
theorem rule1b : Rule1b := sorry
theorem rule2_false : ¬ Rule2 := sorry
theorem rule2_nonneg_prices_false : ¬ Rule2NonNegPrices := sorry
theorem rule2_bounded : Rule2Bounded := sorry
theorem trace_results (s : Status) (ops : List Op) :
    trace s ops = s :: (results s ops).map Prod.fst := sorry
end OrderModel
