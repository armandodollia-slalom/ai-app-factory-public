import Lean
/-!
# rulecheck: the gate's proof check, compiled by the harness in the trusted tree

Council round 3 (T11): the checks must not elaborate anything the prover wrote. A prover file
can add `macro_rules` that rewrite `#print axioms` or `#eval` in every file that imports it,
and can run IO while it is elaborated. So this program is compiled in the trusted tree, which
contains no prover file. It loads environments from `.olean` files and inspects them as data:

  rulecheck <prover lib dir> <trusted lib dir> <checks file>

1. Modules: every non-toolchain module of the prover build is `OrderModel` or `OrderModel.*`.
2. Locked modules: every constant of `OrderModel.Model` and `OrderModel.Spec` in the prover
   build is identical (type, value, kind) to the trusted build's, which was compiled from the
   hashed files before the prover build ran. Neither side may have extra constants.
3. Required theorems (checks file, one per line, `<theorem> <Statement>` or
   `<theorem> not <Statement>`): the theorem exists, is a theorem, and its type is exactly the
   locked statement constant (or its negation).
4. Axioms: no declared axiom in any non-toolchain module, and every declaration in those
   modules depends only on `propext`, `Classical.choice` and `Quot.sound`. Dependencies are
   collected here by walking types and values, not by `#print axioms`.

That each declaration is accepted by Lean's kernel is checked separately by the toolchain's
`leanchecker`, which replays the prover modules from their imports.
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

def loadEnv (lib : System.FilePath) (root : Name) : IO Environment := do
  let sp ← getBuiltinSearchPath (← findSysroot)
  searchPathRef.set (lib :: sp)
  importModules #[{ module := root }] {}

def moduleConsts (env : Environment) (m : Name) : Option (Array Name) := do
  let idx ← env.header.moduleNames.idxOf? m
  let data ← env.header.moduleData[idx]?
  return data.constNames

def main (args : List String) : IO UInt32 := do
  let [proverLib, trustedLib, checksFile] := args
    | IO.eprintln "usage: rulecheck <prover lib dir> <trusted lib dir> <checks file>"; return 2
  let mut errors : Array String := #[]
  let envT ← loadEnv trustedLib `OrderModel.Spec
  let envP ← loadEnv proverLib `OrderModel
  -- 1. modules
  let projectMods := envP.header.moduleNames.filter (!isToolchain ·)
  for m in projectMods do
    unless (`OrderModel).isPrefixOf m do errors := errors.push s!"unexpected module {m}"
  -- 2. locked modules identical to the trusted build
  for m in [`OrderModel.Model, `OrderModel.Spec] do
    match moduleConsts envT m, moduleConsts envP m with
    | some ct, some cp =>
      if ct != cp then errors := errors.push s!"{m}: constant list differs from the trusted build"
      for n in ct do
        if envT.find? n != envP.find? n then
          errors := errors.push s!"{m}: {n} differs from the trusted build"
    | _, _ => errors := errors.push s!"{m}: missing in one of the builds"
  -- 3. required theorems
  for l in (← IO.FS.readFile checksFile).splitOn "\n" do
    let ws := ((l.replace "\r" "").splitOn " ").filter (· ≠ "")
    if ws.isEmpty || (ws.head!.startsWith "#") then continue
    let (thm, expected) ← match ws with
      | [t, s] => pure (t.toName, mkConst s.toName)
      | [t, "not", s] => pure (t.toName, mkApp (mkConst ``Not) (mkConst s.toName))
      | _ => throw <| IO.userError s!"bad checks line: {l}"
    match envP.find? thm with
    | some (.thmInfo tv) =>
      if tv.type != expected then
        errors := errors.push s!"{thm}: type is not the locked statement {expected}"
      else IO.println s!"rulecheck: {thm} : {expected}"
    | some _ => errors := errors.push s!"{thm}: not a theorem"
    | none => errors := errors.push s!"{thm}: missing"
  -- 4. axioms of every project declaration
  let mut n := 0
  for m in projectMods do
    for c in (moduleConsts envP m).getD #[] do
      n := n + 1
      if let some (.axiomInfo _) := envP.find? c then
        errors := errors.push s!"{m}: declares axiom {c}"
      let ((), (_, axs)) := (collectAx envP c).run ({}, #[])
      for a in axs do
        unless allowedAxioms.contains a do errors := errors.push s!"{m}: {c} depends on {a}"
  IO.println s!"rulecheck: {n} declarations in {projectMods.size} project modules {projectMods.toList}"
  if errors.isEmpty then
    IO.println "rulecheck: ok"; return 0
  for e in errors.toList.take 20 do IO.println s!"rulecheck FAILED: {e}"
  return 1
