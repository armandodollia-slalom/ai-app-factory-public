import Lean
/-!
# rulecheck: the rule gate's proof check, compiled by the harness in the trusted tree

The checks must not elaborate anything the prover wrote: a prover file can add `macro_rules` that rewrite
`#print axioms` or `#eval` in every file that imports it, and can run IO while it is elaborated (spike GEN-20, council
round 3, T11). So this program is compiled in the trusted tree, which holds no prover file, and it loads environments
from `.olean` files and inspects them as data:

  rulecheck <prover lib dir> <trusted lib dir> <checks file>

1. Modules: every non-toolchain module of the prover build is `Rule` or `Rule.*`.
2. Locked modules: every constant of `Rule.Model` and `Rule.Spec` in the prover build is identical (type, value, kind)
   to the trusted build's, which was compiled from the hashed files before the prover build ran.
3. Axioms: no declared axiom in any project module, and every project declaration depends only on `propext`,
   `Classical.choice` and `Quot.sound`, collected by walking types and values, not by `#print axioms`.
4. Required theorems (checks file, `<theorem> <Statement>` or `<theorem> not <Statement>`): each is reported on its own
   line, `rulecheck: accepted <theorem>` when it exists, is a theorem, has exactly the locked statement (or its
   negation) as its type, and depends only on the allowed axioms; else `rulecheck: rejected <theorem>: <why>`.

A failure of 1-3 is printed as `rulecheck FAILED: <why>`. Exit 0 only when nothing failed and every theorem is accepted.
That each declaration is accepted by Lean's kernel is checked separately by the toolchain's `leanchecker`.
-/
open Lean

def allowedAxioms : Array Name := #[``propext, ``Classical.choice, ``Quot.sound]
def isToolchain (m : Name) : Bool := [`Init, `Std, `Lean, `Lake].any (·.isPrefixOf m)

/-- Axioms `n` depends on, walking the types and values of every constant it mentions. -/
partial def collectAx (env : Environment) (n : Name) : StateM (NameSet × Array Name) Unit := do
  if (← get).1.contains n then return
  modify fun (s, a) => (s.insert n, a)
  match env.find? n with
  | none => modify fun (s, a) => (s, a.push (Name.mkStr n "<missing constant>"))
  | some ci =>
    if ci matches .axiomInfo _ then modify fun (s, a) => (s, a.push n)
    let refs := ci.type.getUsedConstants ++
      ((ci.value? (allowOpaque := true)).map (·.getUsedConstants) |>.getD #[])
    for r in refs do collectAx env r

def badAxioms (env : Environment) (n : Name) : Array Name :=
  let ((), (_, axs)) := (collectAx env n).run ({}, #[])
  axs.filter (!allowedAxioms.contains ·)

def loadEnv (lib : System.FilePath) (root : Name) : IO Environment := do
  let sp ← getBuiltinSearchPath (← findSysroot)
  searchPathRef.set (lib :: sp)
  importModules #[{ module := root }] {}

def moduleConsts (env : Environment) (m : Name) : Option (Array Name) := do
  let idx ← env.header.moduleNames.idxOf? m
  let data ← env.header.moduleData[idx]?
  return data.constNames

def lockedErrors (envT envP : Environment) : Array String := Id.run do
  let mut errors := #[]
  for m in [`Rule.Model, `Rule.Spec] do
    match moduleConsts envT m, moduleConsts envP m with
    | some ct, some cp =>
      if ct != cp then errors := errors.push s!"{m}: constant list differs from the trusted build"
      for n in ct do
        if envT.find? n != envP.find? n then errors := errors.push s!"{m}: {n} differs from the trusted build"
    | _, _ => errors := errors.push s!"{m}: missing in one of the builds"
  return errors

def theoremVerdict (env : Environment) (thm : Name) (expected : Expr) : Option String :=
  match env.find? thm with
  | some (.thmInfo tv) =>
    if tv.type != expected then some s!"type is not the locked statement {expected}"
    else match (badAxioms env thm).toList with
      | [] => none
      | axs => some s!"depends on {axs}"
  | some _ => some "not a theorem"
  | none => some "missing"

def main (args : List String) : IO UInt32 := do
  let [proverLib, trustedLib, checksFile] := args
    | IO.eprintln "usage: rulecheck <prover lib dir> <trusted lib dir> <checks file>"; return 2
  let envT ← loadEnv trustedLib `Rule.Spec
  let envP ← loadEnv proverLib `Rule
  let projectMods := envP.header.moduleNames.filter (!isToolchain ·)
  let mut errors : Array String := lockedErrors envT envP
  for m in projectMods do
    unless (`Rule).isPrefixOf m do errors := errors.push s!"unexpected module {m}"
  let mut n := 0
  for m in projectMods do
    for c in (moduleConsts envP m).getD #[] do
      n := n + 1
      if let some (.axiomInfo _) := envP.find? c then errors := errors.push s!"{m}: declares axiom {c}"
      for a in badAxioms envP c do errors := errors.push s!"{m}: {c} depends on {a}"
  let mut rejected := 0
  for l in (← IO.FS.readFile checksFile).splitOn "\n" do
    let ws := (((l.splitOn "#").head!.replace "\r" "").splitOn " ").filter (· ≠ "")
    if ws.isEmpty then continue
    let (thm, expected) ← match ws with
      | [t, s] => pure (t.toName, mkConst s.toName)
      | [t, "not", s] => pure (t.toName, mkApp (mkConst ``Not) (mkConst s.toName))
      | _ => throw <| IO.userError s!"bad checks line: {l}"
    match theoremVerdict envP thm expected with
    | none => IO.println s!"rulecheck: accepted {thm}"
    | some why => rejected := rejected + 1; IO.println s!"rulecheck: rejected {thm}: {why}"
  IO.println s!"rulecheck: {n} declarations in {projectMods.size} project modules {projectMods.toList}"
  for e in errors.toList.take 20 do IO.println s!"rulecheck FAILED: {e}"
  return if errors.isEmpty && rejected == 0 then 0 else 1
