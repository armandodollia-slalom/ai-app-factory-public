import OrderModel.Spec
/-!
# Proofs of the rules in Spec.lean (written by the agent; accepted only by Lean's kernel)
-/
namespace OrderModel

theorem trace_length (s : Status) (ops : List Op) : (trace s ops).length = ops.length + 1 := by
  induction ops generalizing s with
  | nil => rfl
  | cons o os ih => simp [trace, ih]

/-- Every status at or after position `i` of a trace is in the trace that starts at
position `i`. -/
theorem trace_suffix (s : Status) (ops : List Op) (i j : Nat)
    (hi : i < (trace s ops).length) (hj : j < (trace s ops).length) (hij : i ≤ j) :
    (trace s ops)[j] ∈ trace (trace s ops)[i] (ops.drop i) := by
  induction ops generalizing s i j with
  | nil =>
    simp [trace] at hi hj
    subst hi; subst hj
    simp [trace]
  | cons o os ih =>
    cases i with
    | zero =>
      simp only [List.drop_zero]
      have : (trace s (o :: os))[0] = s := by simp [trace]
      rw [this]
      exact List.getElem_mem hj
    | succ i' =>
      cases j with
      | zero => omega
      | succ j' =>
        simp only [trace, List.getElem_cons_succ, List.drop_succ_cons]
        simp only [trace, List.length_cons] at hi hj
        exact ih _ i' j' (by omega) (by omega) (by omega)

/-- A set of statuses that no call can leave stays closed along a trace. -/
theorem trace_closed (P : Status → Prop) (hP : ∀ s o, P s → P (step s o).1)
    (s : Status) (ops : List Op) (hs : P s) : ∀ t ∈ trace s ops, P t := by
  induction ops generalizing s with
  | nil => intro t ht; simp [trace] at ht; subst ht; exact hs
  | cons o os ih =>
    intro t ht
    simp only [trace, List.mem_cons] at ht
    rcases ht with h | h
    · subst h; exact hs
    · exact ih _ (hP s o hs) t h

theorem rule1a : Rule1a := by
  intro s ops i j hi hj hij hc
  have hmem := trace_suffix s ops i j hi hj hij
  rw [hc] at hmem
  have hcl := trace_closed (· = Status.cancelled)
    (by intro s o h; subst h; cases o <;> rfl) .cancelled (ops.drop i) rfl _ hmem
  rw [hcl]; exact ⟨by decide, by decide⟩

theorem rule1b : Rule1b := by
  intro s ops i j hi hj hij hps
  have hmem := trace_suffix s ops i j hi hj hij
  have hcl := trace_closed (fun t => t = Status.paid ∨ t = Status.shipped)
    (by
      intro s o h
      rcases h with h | h <;> subst h <;> cases o <;> simp [step])
    _ (ops.drop i) hps _ hmem
  rcases hcl with h | h <;> rw [h] <;> decide

/-! ## RULE-2 -/

/-- The rule as stated is false: one item with unit price -1 and discount -1 is accepted
(`-1 * 1 < -1` is false) and makes the total -1. -/
theorem rule2_false : ¬ Rule2 := by
  intro h
  have := h [{ pid := 1, price := -1, disc := -1, units := 1 }]
  revert this
  decide

def ItemOk (x : Item) : Prop := 0 ≤ x.unitPrice ∧ 0 ≤ x.units

theorem total_nonneg (items : List Item) (h : ∀ x ∈ items, ItemOk x) : 0 ≤ total items := by
  induction items with
  | nil => simp [total]
  | cons x xs ih =>
    have hx := h x (by simp)
    have hxs : 0 ≤ total xs := ih (fun y hy => h y (by simp [hy]))
    simp only [total, List.map_cons, List.foldr_cons] at hxs ⊢
    have := Int.mul_nonneg hx.2 hx.1
    omega

theorem map_ok (items : List Item) (f : Item → Item) (hf : ∀ x, ItemOk x → ItemOk (f x))
    (h : ∀ x ∈ items, ItemOk x) : ∀ x ∈ items.map f, ItemOk x := by
  intro y hy
  simp only [List.mem_map] at hy
  obtain ⟨x, hx, rfl⟩ := hy
  exact hf x (h x hx)

theorem addItem_ok (items : List Item) (pid : Nat) (price disc units : Int)
    (hp : 0 ≤ price) (h : ∀ x ∈ items, ItemOk x) :
    ∀ x ∈ (addItem items pid price disc units).1, ItemOk x := by
  unfold addItem
  split
  · rename_i it hfind
    have hit : ItemOk it := h it (List.mem_of_find?_eq_some hfind)
    split
    · split
      · exact h
      · split
        · apply map_ok _ _ _ h
          intro x hx; split <;> simp_all [ItemOk]
        · apply map_ok
          · intro x hx; split <;> simp [ItemOk] at hx ⊢ <;> omega
          · apply map_ok _ _ _ h
            intro x hx; split <;> simp_all [ItemOk]
    · split
      · exact h
      · apply map_ok _ _ _ h
        intro x hx; split <;> simp [ItemOk] at hx ⊢ <;> omega
  · split
    · exact h
    · split
      · exact h
      · intro x hx
        simp only [List.mem_append, List.mem_singleton] at hx
        rcases hx with hx | hx
        · exact h x hx
        · subst hx; simp [ItemOk]; omega

theorem addAll_ok (items : List Item) (calls : List AddCall)
    (hc : ∀ c ∈ calls, 0 ≤ c.price) (h : ∀ x ∈ items, ItemOk x) :
    ∀ x ∈ addAll items calls, ItemOk x := by
  induction calls generalizing items with
  | nil => exact h
  | cons c cs ih =>
    simp only [addAll]
    exact ih _ (fun c' hc' => hc c' (by simp [hc']))
      (addItem_ok items c.pid c.price c.disc c.units (hc c (by simp)) h)

theorem rule2_nonneg_prices : Rule2NonNegPrices := by
  intro calls hc
  exact total_nonneg _ (addAll_ok [] calls hc (by simp))

end OrderModel
