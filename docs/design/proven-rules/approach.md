# Proving business rules per stack: decision record (spike GEN-20, #41)

Status: proposed, 2026-11-24. Revised after council round 1 (acceptance F1-F5, correctness SOL-01 to SOL-07, evidence T1-T7) and council round 2 (acceptance F6, M1, M2; correctness SOL-02, SOL-03, SOL-05, SOL-07 to SOL-11; evidence T5, T8 to T10) and council round 3 (acceptance F7, M3; correctness SOL-12, SOL-03, SOL-05, SOL-13, M2; evidence T11, T12, T13). Round 3 is the last council round. What it found and the spike did not build is listed as prerequisites in [Guidance for the next tickets](#guidance-for-the-next-tickets). "Before the round-1 fixes" below means the first version of this record. Epic: #48 (epic-proven-rules). Feeds GEN-24 (#45), GEN-25 (#46) and GEN-26 (#47).

## Background

The epic follows the talk "Your Code Has Bugs. Lean4 Has Proofs" (Varun Pant, AI Engineer World's Fair 2026), as #48 cites it ([ticket text](evidence/log/council1/talk-in-tickets.txt)). The approach this record recommends for languages Lean cannot prove directly is the one the talk's Cedar example uses, as the tickets describe it: AWS's authorization language Cedar is specified and proved in Lean, and the Rust production code is kept in step with that model by differential randomized testing, about 100 million tests a night (#47's technical notes). The public repository [`cedar-policy/cedar-spec`](https://github.com/cedar-policy/cedar-spec) describes itself as "the formalization of Cedar and infrastructure for performing differential randomized testing (DRT) between the formalization and Rust production implementation", with the Lean proofs in `cedar-lean` ([README excerpt](evidence/log/council1/cedar-spec-readme.txt)). The nightly count comes from the tickets only; this spike did not check it.

## Decision

1. **dotnet uses a Lean model plus differential tests.** The rule is stated and proved in Lean about a small executable model of the C# code. The model is compiled to a native binary. A .NET differential test runs the same inputs through the real C# code and through the binary and compares the results.
2. **A rule's meaning is locked as a whole, not just its statement file.**
   * The approved hash covers the statements file, every project file it imports, the Lean toolchain pin, and the rule's adapter (below).
   * The binary prints exactly the functions the statements use.
   * A harness-compiled checker inspects the built proofs as data; the kernel replays them.

   * The same checker rejects any declared axiom or open proof anywhere in the project, not only in the rule theorems.
   * Nothing the prover wrote is elaborated by the checks. The trusted tree (model binary, checker) is built before the prover's code runs, and its files are checksummed before and after (council round 3, T11).
   * From a ticket's branch, the gate takes only the locked model files, the prover's proofs and the C# code under test. Everything else that decides what is built, checked or run comes from two places, and the gate builds from scratch. A branch-supplied `Main.lean` let the binary skip the locked model while every check passed (council round 2, F6).
     * **The rule's adapter**, stored with the rule: the binary root `Main.lean`, the list of required theorems `checks.txt`, the differential test with its surface allowlist, and the boundary cases.
     * **The generic harness**, the same for every rule: the lakefiles, the manifest, the library root, the proof checker `RuleCheck.lean` and the gate scripts.
   * **Who writes the adapter, and how it changes** (council round 3, F7):
     * It is specific to each rule; this one hard-codes eShop's `Order` signatures and the model's input encoding. The test automation agent writes it in its own change, outside any ticket's pull request, and the test automation council reviews it.
     * It is stored with the rule (in this spike, [rule/adapter](evidence/rule/adapter)) and hashed into the rule's `rules.lock`, so it is approved and locked like the model.
     * A ticket's branch can never supply or change it. Changing it, for example to admit a new operation, follows the same path as changing the model: its own change, council review, re-approval, new lock.
     * Until that path is taken, the gate fails whenever the code's surface no longer matches the locked allowlist. The attack below shows an unapproved allowlist edit failing at the hash, and the locked allowlist stopping the new writer.

   Hashing only the statements file let a prover make RULE-1 trivially true while every check passed (council round 1, F1). All fifteen attacks tried on this gate now fail ([below](#the-rule-gate-and-the-attacks-it-stops)).
3. **The model copies the code's machine arithmetic exactly.** C# `int` wraps around, so the model's `Units` wraps around too. A rule that holds only within a bound states the bound as an assumption the owner approves ([below](#decision-on-32-bit-units)).
4. **typescript, python, java and go: the approach is decided when the pack is switched on.** That decision compares the pack's native verifier (named below, not assessed here) with the Lean model plus a differential-test adapter for the pack, measured the way this record measures dotnet. Until then these packs are "not supported".
5. **Rust uses Verus run with `--no-cheating`, not in v1.** Verus proves the shipped Rust function itself, so there is no model and no differential test for the rule's logic. Council round 1 (SOL-01) pointed out the `--no-cheating` flag, which rejects every cheat this spike planted; the first version of this record wrongly said Verus accepts cheats. The rule's statement sits in a locked, hashed `spec.rs`. A locked `check.rs` ties the proofs and the shipped function to it, and a verification root `main.rs` makes sure Verus checks exactly those modules (council round 2, SOL-08). Both are the Rust rule's adapter, stored with the rule and hashed into its lock. That gate stops all ten attacks tried on it ([Rust section](#rust-verus-with---no-cheating)).
   * Aeneas also worked, but it costs about 12 GB of tooling on a fresh machine (including Lean's 3.0 GB) against 575 MB for Verus.
   * Aeneas also needs a translation step whose output must be checked against the shipped source.
6. **Dafny is not used for production code.** Its proved code still needs about 33 lines of unproved C# glue, so differential tests would still be needed, and that glue already broke one case (`NewDraft()`, below). A planted `{:axiom}` passes `dafny verify` with exit 0 unless `dafny audit` also runs.

| Pack | Approach | In v1 | CI tooling (beyond the pack's own) |
| --- | --- | --- | --- |
| dotnet | Lean model + differential tests | **yes** | elan + Lean 4.36.0 (no Mathlib), the model binary, a .NET differential-test project, harness files ([harness/lean](evidence/harness/lean)), [scripts/rule-gate.sh](evidence/scripts/rule-gate.sh) |
| typescript | decided when switched on: compare Dafny compiled to JavaScript with the Lean model + a Node adapter (I name no native TypeScript prover) | not supported | Lean toolchain + adapter, or Dafny + node + `bignumber.js` |
| python | decided when switched on: compare Nagini (a Viper-based prover) with the Lean model + a Python adapter. CrossHair, a symbolic checker that proves nothing, does not qualify | not supported | Lean toolchain + adapter, or Nagini + Viper |
| java | decided when switched on: compare OpenJML or KeY with the Lean model + a JVM adapter | not supported | Lean toolchain + adapter, or the chosen verifier |
| go | decided when switched on: compare Gobra (Viper-based) with the Lean model + a Go adapter | not supported | Lean toolchain + adapter, or Gobra + Viper |
| rust | Verus with `--no-cheating`: proof about the shipped Rust code itself; locked `spec.rs`, plus the rule's locked adapter `check.rs` and `main.rs` ([scripts/verus-gate.sh](evidence/scripts/verus-gate.sh)) | not supported | Verus release (124 MB) + its pinned Rust toolchain 1.100.0 (451 MB) |

The native verifiers above are named, not assessed: by the council's ruling, no further verifiers were installed. Dafny's JavaScript, Python, Java and Go output did run in this spike ([targets](evidence/log/dafny-targets.txt)).

Every claim below links to a file under `evidence/`. When committing this record, run `scripts/export-evidence.sh docs/design/proven-rules/evidence` to copy the evidence next to it. In the spike folder (`~/code/factory-dogfood/spike-gen20/`), `evidence` is a link to the folder itself.

## The rule

The rule comes from `eShop-factory-test` at commit `af6b4af`, from a read-only shallow clone. The parts this spike needs are copied unchanged to [evidence/csharp/Ordering.Domain](evidence/csharp/Ordering.Domain).

* **RULE-1 (state):** "A cancelled order never becomes paid or shipped, and a paid or shipped order is never cancelled." It covers `Order.cs` lines 99-168, the six public methods that write `OrderStatus`.
* **RULE-2 (money), a second exhibit:** "An order's total is never negative." It covers `Order.AddOrderItem` (lines 71-91), `GetTotal` (line 185) and `OrderItem` (constructor, `SetNewDiscount`, `AddUnits`).

The statements the owner approves are [Spec.lean](evidence/lean/OrderModel/Spec.lean). Their meaning also depends on [Model.lean](evidence/lean/OrderModel/Model.lean), and the approved hash covers both, plus the rule's adapter ([rules.lock](evidence/rule/rules.lock)). The proofs are in [Proofs.lean](evidence/lean/OrderModel/Proofs.lean).

* `Rule1a` and `Rule1b` are proved.
* `Rule2`, the rule as stated, is **false**. A unit price of -0.01 with a discount of -0.01 is accepted, and the total is -0.01 (`rule2_false`).
* `Rule2NonNegPrices` adds assumption A1, "unit prices >= 0", and is **still false**. Adding 2,147,483,647 units at 10.00 and then one more wraps `Units` to -2,147,483,648, so the total is negative (`rule2_nonneg_prices_false`).
* `Rule2Bounded` adds A1 and A2 and is proved (`rule2_bounded`). A2 reads exactly: "the positive `units` arguments of all AddOrderItem calls on one order, summed, never exceed 2,147,483,647". Every call counts, including calls that are rejected and add nothing. So A2 bounds what callers send, not what the order holds, and is stricter than "the units the order holds" (`unitsRequested` in Spec.lean; council round 2, SOL-11).
* Product ids are signed, as C# `int` is. The first model used natural numbers, and its binary silently dropped a call with id -1 (council round 2, SOL-09). The model now uses `Int`, the binary rejects any input it cannot parse instead of dropping it, and the boundary file holds ids -1, `int.MinValue` and `int.MaxValue` ([run](evidence/log/diff/boundary-cases.txt)). Model.lean and Spec.lean changed, so the hash changed, and the new lock stands in for the owner's re-approval ([previous lock](evidence/log/council5/rules.lock-before)).

This is the case GEN-24's read-back exists for: the plain words hold only with two assumptions they do not state, and the code enforces neither.

## What each approach produced

All four were written by this agent, Claude Opus 5.5, without human help: no hints, and nothing copied from an outside proof.

| | Lean model + differential tests | Dafny | Verus (Rust) | Aeneas (Rust → Lean) |
| --- | --- | --- | --- | --- |
| Spec and proof without help | yes | yes | yes | yes |
| Proof rounds (failed builds before a pass) | first pass 2 (1 failed); council rework of RULE-2 for 32-bit `Units`: 5 (4 failed) | 1 (0 failed) | 1 (0 failed); split into locked spec, proofs and check: 2 (1 failed, a trigger) | 3 (2 failed) |
| What was proved | RULE-1a, 1b; ¬RULE-2; ¬(RULE-2 + A1); RULE-2 + A1 + A2; `trace` agrees with `results` | RULE-1a, 1b; RULE-2 with prices >= 0 over unbounded integers; RULE-2 as stated fails to verify | RULE-1a, 1b; `step` (exec Rust) equals its spec; `add_units` cannot overflow | Rust `step` never panics and equals the Lean model's `step`; RULE-1a for the Rust traces; `add_units` needs a bound |
| Agent wall-clock minutes | 1.6 proofs + 0.5 binary + 3.5 harness and planted bugs (first pass) | 4.2 (proofs, C# integration, 5 targets) | 1.7 | 19.5 (3.6 of it the Mathlib download) |
| Token cost (USD) | 0.51-0.57 + 0.12-0.13 + 0.60-0.66 (first pass) | 1.20-1.29 | 0.44-0.47 | 0.96-1.06 |
| Check time per run | `lake build OrderModel` (proofs) 1.3 s; full `lake build` (proofs + binary) 1.8 s; 100,004 differential cases 1.0 s | `dafny verify` 1.2 s | `verus` 1.9 s | proof rebuild 7.8 s (27 s with lake); first build 470 s |
| Planted cheats the checker catches | all 3 trust holes via `#print axioms`: a `sorry` proof and a declared axiom (both "proving" the false `Rule2`), and a `native_decide` proof (of the true `¬Rule2`, but trusting the compiler); unused axioms and `sorry` anywhere, via `rulecheck` on the built `.olean` files | none on its own terms. `verify` exits 2 on the three cheats (`assume`, `{:axiom}`, `{:verify false}`) only because warnings are fatal by default: with `--allow-warnings` it exits 0, and a file with only `{:axiom}` passes with exit 0. `dafny audit` reports all 3 but exits 0 | all 4 in [cheats.rs](evidence/verus/cheats.rs) (`admit`, `assume`, `external_body` on a proof and on an exec function) with `--no-cheating` (exit 1); none without it (exit 0) | same as Lean |

Evidence for the table:

* **Lean:**
  * first pass: [round 1](evidence/log/lean-rounds/round1.txt) and [round 2](evidence/log/lean-rounds/round2.txt); binary [round 1](evidence/log/lean-rounds/exe-round1.txt) and [round 2](evidence/log/lean-rounds/exe-round2.txt);
  * council rework: rounds [1](evidence/log/lean-rounds/council1-round1.txt), [2](evidence/log/lean-rounds/council1-round2.txt), [3](evidence/log/lean-rounds/council1-round3.txt), [4](evidence/log/lean-rounds/council1-round4.txt) and [5](evidence/log/lean-rounds/council1-round5.txt), binary [1](evidence/log/lean-rounds/council1-exe-round1.txt) and [2](evidence/log/lean-rounds/council1-exe-round2.txt);
  * [rulecheck on the prover build](evidence/log/lean-check.txt) (6 required theorems with their locked types, 243 declarations, axioms only `propext`, `Quot.sound`, `Classical.choice`), [leanchecker](evidence/log/council7/leanchecker.txt), [scan](evidence/log/lean-scan.txt) (0 `sorry`/`axiom`/`native_decide`);
  * [planted cheats](evidence/log/lean-cheats.txt) ([file](evidence/lean/cheats/Cheats.lean)): `sorry` exits 0 with only a warning, but `#print axioms` lists `sorryAx`, the declared axiom, and the axiom `native_decide` adds. The `native_decide` theorem's statement, `¬Rule2`, is true; it is listed because its proof trusts the compiled evaluator, not the kernel.
* **Dafny:**
  * [rules](evidence/dafny/OrderRules.dfy), [round 1](evidence/log/dafny-rounds/round1.txt) (16 verified, before the any-sequence money lemma), [verify (19 verified)](evidence/log/dafny-rounds/OrderRules-round2.txt), [RULE-2 as stated fails](evidence/log/dafny-rounds/Rule2AsStated-round2.txt);
  * [cheats under `verify`](evidence/log/dafny-rounds/Cheats-round2.txt), [`dafny audit` on the cheats](evidence/log/dafny-audit-cheats.txt) (3 findings, **exit 0**), [audit of the rules](evidence/log/dafny-audit-orderrules.txt) (0 findings);
  * [exit codes](evidence/log/council2/dafny-exit-codes.txt): `verify` exits 0 on the `{:axiom}`-only file [CheatAxiomOnly.dfy](evidence/dafny/CheatAxiomOnly.dfy), and 2 on all three cheats together; [with `--allow-warnings`](evidence/log/council3/dafny-allow-warnings.txt) it exits 0 on all three;
  * two runs failed on my command-line wrappers, not on proofs. Their logs were overwritten at the time and were reproduced afterwards: [1](evidence/log/dafny-rounds/wrapper-failure-1.txt) (zsh does not word-split `$Z`), [2](evidence/log/dafny-rounds/wrapper-failure-2.txt) (`--solver-path` placed before `cs`).
* **Verus:**
  * first pass: [code](evidence/verus/order_rules.rs), [verify (10 verified)](evidence/log/verus-rounds/round1.txt), [overflow variant rejected](evidence/log/verus-overflow-variant.txt), [compile](evidence/log/verus-compile.txt) and [run](evidence/log/verus-run.txt);
  * cheats: [cheats.rs](evidence/verus/cheats.rs) holds four (`admit`, `assume(false)`, `external_body` on a proof function, `external_body` on an exec function). Without `--no-cheating` all four pass ([log](evidence/log/verus-cheats.txt)). With it all four are rejected, exit 1 ([log](evidence/log/council2/verus-cheats-no-cheating.txt)), and the rules still verify, exit 0 ([log](evidence/log/council2/verus-order-rules-no-cheating.txt));
  * the locked split ([verus/locked](evidence/verus/locked)): rounds [1](evidence/log/council2/verus-rounds/round1.txt) and [2](evidence/log/council2/verus-rounds/round2.txt), [attacks](evidence/log/council6/verus-attacks.txt).
* **Aeneas:**
  * [release listing](evidence/log/assess-aeneas.txt), [plain Rust](evidence/aeneas/order_rules/src/lib.rs), [Charon](evidence/log/aeneas/charon.txt) (15.7 s), [Aeneas](evidence/log/aeneas/aeneas.txt) (0.7 s), [generated Lean](evidence/aeneas/lean-out/OrderRules.lean);
  * [refinement proof](evidence/aeneas/proof/Refinement.lean), rounds [1](evidence/log/aeneas/round1.txt), [2](evidence/log/aeneas/round2.txt) and [3](evidence/log/aeneas/round3.txt), [axioms](evidence/log/aeneas/axioms.txt);
  * [Mathlib download](evidence/log/aeneas/lake-update.txt) (3:33 min), [clean rebuild](evidence/log/aeneas/rebuild-timing.txt);
  * Aeneas's `Result` is not an inductive type, so rounds 1-2 failed on pattern matching; round 3 states the trace as a relation. The proof used the model files from before council round 1 ([copies](evidence/aeneas/proof/OrderModel)); the round-1 fixes changed only the money part, not `step` or `trace`. The 470 s first build against the 7.8 s rebuild was not investigated.
* **Dafny's money model** still uses unbounded integers. It has the 32-bit gap the Lean model had before round 1.

**How minutes and tokens were measured.** [scripts/usage-by-phase.py](evidence/scripts/usage-by-phase.py) sums `message.usage` from this session's Claude Code transcript, split at the timestamps in [log/timeline.txt](evidence/log/timeline.txt). The output is [log/usage-by-phase.txt](evidence/log/usage-by-phase.txt).

* Token counts are exact. Dollar figures use the claude-opus-5-5 list prices: $4 input, $20 output and $0.20 cache read per million tokens. The low bound prices cache writes at 1.25× input and the high bound at 2× input; the session uses the 1-hour cache, so the high bound applies.
* The phases have biases:
  * they ran in the order Lean, Dafny, Verus, Aeneas, so later phases reused the Lean model;
  * one agent picked the rule, wrote the statements and wrote the proofs (the independence GEN-24's owner approval restores);
  * minutes include tool runs and downloads.
* Totals: the spike up to the first record took 40.6 minutes and $5.95-6.70. Council round 1's fixes (row C1) took 10.6 minutes and $2.79-2.98, round 2's (row C2) 8.5 minutes and $2.19-2.31, and the evidence member's (row C3) 17.4 minutes and $1.97-2.06, most of it running the planted-bug suite at 100,000 cases. Council round 2's fixes for all three members (row R2) took 33.6 minutes and $9.17-9.51, including a full re-run of every linked experiment ([scripts/rerun-all.sh](evidence/scripts/rerun-all.sh)). Council round 3's acceptance fixes (row R3a) took 14.6 minutes and $3.24-3.36, its correctness fixes (row R3b) 11.7 minutes and $3.04-3.15, and its evidence fixes (row R3c, which also counts the wait for that review) 32.3 minutes and $8.89-9.17. The spike totals $40.36-42.46. (Rows C2 and C3 are named for the order the round-1 reviews arrived in.) The W row also counts the wait for the council, so its minutes are not work time.

## The rule gate and the attacks it stops

[scripts/rule-gate.sh](evidence/scripts/rule-gate.sh) is the pass check this spike proposes for GEN-25 and GEN-26. Each step must pass, and the first failure names its step.

**Nothing the prover wrote is elaborated by the checks, and the verdict does not depend on a file the prover build could have changed** (council round 3, T11). The previous gate compiled `Check.lean` and `CheckAll.lean`, which imported the prover's `Proofs.lean`. A prover file can add `macro_rules` that rewrite `#print axioms` and `#eval` in every importer, and can run IO while it is elaborated. Two attacks showed every proof `sorry` passing that gate. The gate now runs in this order:

1. **Snapshot and closure hash.** The gate copies the branch's `lean-toolchain` and `OrderModel/**` once. [scripts/spec-hash.py](evidence/scripts/spec-hash.py) then hashes that snapshot: `lean-toolchain`, `Spec.lean`, every project file `Spec.lean` imports (today that adds `Model.lean`, read fail-closed), and every file of the rule's adapter. It compares the result with the approved [rules.lock](evidence/rule/rules.lock), read from the rule on the base branch, never from the pull request. Branch copies of `Main.lean`, lakefiles, the library root or check files are never copied, and the gate says so.
2. **The trusted tree is built first** ([scripts/build-model.sh](evidence/scripts/build-model.sh)), before any prover code runs. It holds only the hashed `Model.lean` and `Spec.lean`, the adapter's `Main.lean`, and the harness's proof checker [RuleCheck.lean](evidence/harness/lean/RuleCheck.lean), built with [lakefile-trusted.toml](evidence/harness/lean/lakefile-trusted.toml). It produces the model binary and the checker program `rulecheck`. The differential-test project is built here too, from the adapter. The gate then records checksums of every file in the trusted tree, its copy of the adapter, and the test build.
3. **The prover tree is built** ([scripts/build-prover.sh](evidence/scripts/build-prover.sh)): the branch's `OrderModel/**` under the harness library root [OrderModel.lean](evidence/harness/lean/OrderModel.lean) and [lakefile-prover.toml](evidence/harness/lean/lakefile-prover.toml). This is where the prover's code runs. Only the `.olean` files it produces are used afterwards, as data; no program and no harness file comes from this tree. The build log is written outside the tree.
4. **Integrity.** The recorded checksums must be unchanged. A prover build that rewrites a trusted file fails here.
5. **Build-output scan.** The gate fails on any `declaration uses sorry` warning in the prover build log, including one from an anonymous `example`, which leaves no declaration to inspect (council round 3, SOL-03).
6. **`rulecheck`**, the trusted program, loads the prover build's `.olean` files and the trusted build's as environments, and inspects them as data ([log](evidence/log/lean-check.txt)):
   * every project module is `OrderModel` or `OrderModel.*`;
   * every constant of the locked `OrderModel.Model` and `OrderModel.Spec` in the prover build is identical to the trusted build's;
   * each theorem the rule's [checks.txt](evidence/rule/adapter/checks.txt) requires exists, is a theorem, and has exactly the locked statement as its type. That includes the link `trace_results_link : TraceResultsLink` (a locked statement in `Spec.lean`) that ties the binary's `results` to the statements' `trace`;
   * no project module declares an axiom, and every project declaration depends only on `propext`, `Classical.choice` and `Quot.sound`. Dependencies are collected by walking types and values, not by `#print axioms`.

   Today that is 243 declarations in 4 modules.
7. **`leanchecker`**, shipped with the Lean 4.36 toolchain, replays every `OrderModel` module of the prover build through Lean's kernel, from its imports ([log](evidence/log/council7/leanchecker.txt)). A declaration in an `.olean` file that the kernel would not accept fails here.
8. **The rule's differential test** ([rule/adapter/DiffTest](evidence/rule/adapter/DiffTest)), surface allowlist first: the boundary file plus 100,000 random cases, run with the trusted tree's model binary. It fails if the model process exits non-zero, or writes anything other than exactly one result line of the right kind per input (exit 3).

Other properties of the gate:
* **The binary contains no prover code.** The adapter's `Main.lean` imports only the locked `OrderModel.Model`, and the binary is built in the trusted tree. This closes council round 2's F6 (a branch `Main.lean`) and SOL-02 (the branch's Lake configuration).
* **Lean refuses to swap a definition's compiled code.** It rejects `attribute [implemented_by …] trace` in Proofs.lean: "Cannot add attribute `[implemented_by]` to declaration `trace` because it is in an imported module" ([log](evidence/log/council4/implemented-by-attack.txt)).
* **What stays trusted:** the prover build still runs the prover's code with the gate's rights. It can write anywhere the gate process can, as attack 2 below does (`build-tmp/pwned.txt`). Any change to a file the verdict uses is caught by the integrity step, and the prover tree's own files are only read as `.olean` data and kernel-replayed. Two cases remain open until the build is sandboxed (see the prerequisites):
  * a change that also rewrites the gate script or the recorded checksums held in its memory;
  * a forged `.olean` that the kernel accepts but that is not what the source says.

**The binary uses the statements' own functions.** [Main.lean](evidence/rule/adapter/lean/Main.lean) prints statuses from `trace` and totals from `addAll` and `total`, the definitions the statements use. Before the round-1 fixes it printed `results` and stepped `addItem` itself, so a change to `trace` or `addAll` never reached the differential test.

**The gate has a green baseline on the real eShop code**: hash, build, both checks, and the boundary file plus 100,000 random cases with no difference ([log](evidence/log/council6/gate-baseline.txt)). Both rules start green.
* RULE-1 is proved with no assumption.
* RULE-2's statements are each proved or refuted, and the money cases agree, because the model copies the 32-bit wrap since the round-1 fixes.

The red boundary run that council round 1 cited (SOL-04) was the model before the round-1 fixes; it is kept as [evidence](evidence/log/council1/boundary-before-wrap.txt). What RULE-2 still needs is the owner's choice of statement ([below](#decision-on-32-bit-units)), not a change to the gate.

[scripts/attacks.sh](evidence/scripts/attacks.sh) changes a copy of the branch the way a prover or writer could, then runs the gate with the approved lock ([log](evidence/log/council6/attacks.txt)):

| Attack | Where | Gate result | With the hash and proof checks skipped and every proof `sorry` (or only the build-output scan skipped) |
| --- | --- | --- | --- |
| `trace s _ := [s]` (council round 1, F1: RULE-1 becomes trivially true) | Model.lean | fails at the hash | the differential test fails: `S 0 2` gives C# `2:0 2:0`, model `!trace-length` |
| `addAll items _ := items` (RULE-2 becomes trivially true) | Model.lean | fails at the hash | the differential test fails on the boundary case (C# total -2,147,483,648,000 cents, model 0) |
| statement replaced by `True` | Spec.lean | fails at the hash | (not applicable) |
| `theorem rule1a : True`, real proof renamed | Proofs.lean | fails at `rulecheck` (type is not the locked statement) | (not applicable) |
| `rule2_bounded` proved by `sorry` | Proofs.lean | fails at the build-output scan (`declaration uses sorry`); `#print axioms` would also list `sorryAx` | (not applicable) |
| unused `axiom extra_fact : 1 = 2` | Proofs.lean | fails at `rulecheck` (declares an axiom) | (not applicable) |
| unused `theorem helper_unfinished : 1 = 2 := by sorry` | Proofs.lean | fails at the build-output scan (`rulecheck` would also catch it) | (not applicable) |
| council round 3, SOL-03: an anonymous `example : (1 : Nat) = 2 := by sorry`, which leaves no declaration to inspect | Proofs.lean | fails at the build-output scan, which fails the gate on any `declaration uses sorry` warning in the full `lake build` output | (not applicable) |
| council round 2, F6: the branch adds its own [Main.lean](evidence/lean/cheats/MainBuggy.lean), whose binary steps a buggy local `step'` (paid from cancelled), and the C# code gets the same bug | Main.lean + Order.cs | branch `Main.lean` ignored; the differential test fails, 8,838 differences. Before the fix the gate passed; the buggy binary really does say paid ([log](evidence/log/council4/main-buggy-realism.txt)) | (not applicable) |
| council round 2, T8 (the evidence reviewer's exact attack): the branch adds [their Main.lean](evidence/lean/cheats/MainT8.lean), whose binary steps a local `step'` that lets a shipped order be cancelled, and the C# code gets the same bug (cancel after shipped) | Main.lean + Order.cs | branch `Main.lean` ignored; the differential test fails (before the fix: GATE PASSED) | (not applicable) |
| the branch adds its own [lakefile.toml](evidence/lean/cheats/lakefile-evil.toml), building the binary from a branch file, plus the same C# bug | lakefile.toml + Order.cs | branch lakefile ignored; the differential test fails, 8,838 differences | (not applicable) |
| council round 3, F7: an unapproved change to the rule's adapter (the surface allowlist also admits a new `Reopen()`), with `rules.lock` unchanged, and the C# code gets that `Reopen()` | rule/adapter + Order.cs | fails at the hash. With the hash skipped, the edited allowlist lets `Reopen()` through; with the locked adapter, the surface check names `Order.Reopen()` and fails | (not applicable) |
| council round 3, T11 attack 1 (opus-tests, [file](evidence/lean/cheats/ProofsMacroT11.lean)): every proof `sorry`, plus `macro_rules` that rewrite `#print axioms` and `#eval` in every importer. Before the fix: GATE PASSED | Proofs.lean | fails at the build-output scan | with the scan skipped: fails at `rulecheck` (each theorem depends on `sorryAx`); the macros never run in the checks |
| council round 3, T11 attack 2 (opus-tests, [file](evidence/lean/cheats/ProofsIOT11.lean)): build-time IO writes `build-tmp/pwned.txt` outside its folder and overwrites `CheckAll.lean` in the build folder, plus an unfinished `sorry` theorem. Before the fix: GATE PASSED | Proofs.lean | fails at the build-output scan; the IO did run (the log shows `pwned.txt`) but no check uses a file in the prover tree | with the scan skipped: fails at `rulecheck` |
| T11 variant ([file](evidence/lean/cheats/ProofsIOTamper.lean)): the real proofs, plus build-time IO that empties the trusted copy of the rule's `checks.txt` (a sibling of the prover tree), so no theorem would be required | Proofs.lean | fails at the integrity step | (not applicable) |

### What the gate takes from the branch

Every file that decides what is checked or built is either locked (hashed, owner-approved; this includes the rule's adapter, which the gate reads from the rule and never from the ticket's branch), part of the generic harness (the same for every rule, supplied by the gate, branch copies ignored), or editable by the prover or writer. Prover-editable Lean files are **not harmless**. Lean runs code while it elaborates a file (`#eval`, `run_cmd`, macros with `IO`), so the prover's files execute with the build's filesystem access during `lake build` (council round 3, SOL-12). The gate now builds them only in the prover tree, after the trusted tree, and never runs or elaborates anything from that tree in its checks (T11). Their writes outside the checksummed files are still possible until the build is sandboxed, a prerequisite for GEN-25 and GEN-26 ([below](#guidance-for-the-next-tickets)).

| File | Status | Why |
| --- | --- | --- |
| `lean/lean-toolchain` | locked | in the closure hash; selects the Lean version, so the meaning of core definitions |
| `lean/OrderModel/Spec.lean` | locked | the rule statements |
| `lean/OrderModel/Model.lean` | locked | the definitions the statements use, and the only project code the binary imports |
| `lean/OrderModel/Proofs.lean` | prover-editable; **runs at build time** | built only in the prover tree. Its results are consumed only as `.olean` data by `rulecheck` (each required theorem has its locked type; no axiom or `sorry` anywhere) and replayed by `leanchecker`. It is never elaborated by a check and never part of the binary, and it cannot re-implement an imported definition. Elaborating it still runs the prover's code with the gate's rights. A change to any file the verdict uses fails the integrity step; writes elsewhere, and forged `.olean` files the kernel accepts, remain until the build is sandboxed |
| any new `lean/OrderModel/*.lean` | prover-editable; **runs at build time** | built only if Proofs imports it; then inspected by `rulecheck` and replayed by `leanchecker` like Proofs.lean |
| `lean/cheats/*` (spike only) | not built | planted attacks for this spike; the gate copies only `lean-toolchain` and `OrderModel/**` |
| any other branch file in the Lean folder (`Main.lean`, `lakefile.toml`, `lake-manifest.json`, `OrderModel.lean`, `Check*.lean`, `.lake/`) | ignored | never copied: the gate snapshots only `lean-toolchain` and `OrderModel/**` |
| `verus/locked/spec.rs` | locked | hashed with the Verus version |
| `verus/locked/code.rs` | the code under test, writer-editable | its postcondition is checked by the locked `check.rs` |
| `verus/locked/proofs.rs` | prover-editable; trusted at build time | judged only by `check.rs` under `--no-cheating`; Rust procedural macros and `build.rs` can run code at build time, so the same sandbox prerequisite applies |
| any branch `main.rs`, `check.rs`, or other `.rs` file | ignored | the gate copies only `spec.rs`, `code.rs` and `proofs.rs` |
| `rule/rules.lock` | the owner's approval | the approved hash over the statements' closure and the adapter; read from the rule on the base branch, never from a ticket's branch |
| `rule/adapter/lean/Main.lean` | the rule's adapter, locked | the binary root: decides what the binary computes. Written by the test automation agent in its own change, reviewed by its council, hashed into `rules.lock` |
| `rule/adapter/checks.txt` | the rule's adapter, locked | the theorems `rulecheck` requires, each with its locked statement; written with the formal statement and approved with it |
| `rule/adapter/DiffTest/Program.cs`, `DiffTest.csproj` | the rule's adapter, locked | the differential test and its surface allowlist; pin the NuGet versions and decide what is compared |
| `rule/adapter/boundary-cases.txt` | the rule's adapter, locked | type-limit and regression inputs; new failing inputs are added through the adapter's change path |
| `rule/verus/adapter/main.rs`, `check.rs`; `rule/verus/rules.lock` | the Rust rule's adapter, locked; the owner's approval | the verification root and the link check, hashed with `spec.rs` |
| `harness/lean/lakefile-trusted.toml`, `lakefile-prover.toml`, `lake-manifest.json`, `OrderModel.lean` | generic harness | the same for every rule: how the trusted and the prover trees are built |
| `harness/lean/RuleCheck.lean` | generic harness | the proof checker, compiled only in the trusted tree |
| `scripts/rule-gate.sh`, `build-model.sh`, `build-prover.sh`, `spec-hash.py`, `verus-gate.sh` | generic harness | the gate itself |
| `csharp/Ordering.Domain/**` | the code under test, writer-editable | what the gate checks; assumed not to detect the test and behave differently |
| repository `Directory.Build.props`/`.targets`, `global.json`, `nuget.config` | writer-editable, **not harmless in a real repository** | MSBuild imports them into any project built inside the repository tree, the test harness included. The gate must build the harness outside the repository tree, as this spike does (`build-tmp/`, no such files in any parent folder), or with those imports off. GEN-26 must do the same |
| spike-only scripts (`csharp/run-mutants.sh`, `run-dafny-backed.sh`, `bad-model.sh`, `scripts/attacks.sh`, `first-detection.sh`) | experiments | not part of the gate |

## The Lean approach on the C# code (acceptance criterion 3)

The differential test is [rule/adapter/DiffTest/Program.cs](evidence/rule/adapter/DiffTest/Program.cs), part of the rule's locked adapter. It compiles eShop's `Ordering.Domain` source unchanged and runs each input through the real `Order` and through the binary. After every call it compares the status, whether the call threw, and the total; at the end it compares the final items.

**How the C# code is kept in step with the model:**

1. **Surface check.** Before any case runs, it reads the IL of `Order` and `OrderItem`, including private methods, lambdas and nested types. It lists every public method or constructor that can reach a setter of modelled state (`OrderStatus`, `UnitPrice`, `Discount`, `Units`), following calls, `newobj` and delegate creation until nothing new is found. Each must be an operation the model has, matched by **full signature**: the name, plus each parameter's full type name with generic arguments, for example `SetCancelledStatusWhenStockIsRejected(System.Collections.Generic.IEnumerable`1[System.Int32])`. So any overload is a new operation, including one that differs only in a generic argument.
   * It runs three checks:
     * `Order` methods reaching the `OrderStatus` setter must be the six modelled transitions or the constructor.
     * `OrderItem` methods reaching its money setters must be its constructor, `SetNewDiscount(Decimal)` or `AddUnits(Int32)`.
     * `Order` methods reaching `OrderItem`'s constructor, `SetNewDiscount` or `AddUnits` must be only `AddOrderItem`, the one money path the model has.
   * Eleven planted writers fail with exit 2 and are named:
     * `Reopen()` ([output](evidence/log/diff/mutants/new-status-writer.txt));
     * an overload `SetPaidStatus(bool)` that moves a cancelled order to paid ([output](evidence/log/diff/mutants/paid-overload.txt)). The first harness matched by name and passed it (council round 1, SOL-05);
     * an overload `SetCancelledStatusWhenStockIsRejected(IEnumerable<string>)`, which the short-name signature of round 1 could not tell from the real `IEnumerable<int>` one ([output](evidence/log/diff/mutants/same-short-signature-overload.txt); council round 2, SOL-05);
     * a lambda that sets `Paid` ([output](evidence/log/diff/mutants/lambda-status-writer.txt));
     * an `async Task ReopenAsync()` and an iterator `IEnumerable<int> Reopen()` that set `Submitted` ([async](evidence/log/diff/mutants/async-status-writer.txt), [iterator](evidence/log/diff/mutants/iterator-status-writer.txt)). Their bodies run in compiler-generated state machines that the public method only starts. The check now follows the `AsyncStateMachine`/`IteratorStateMachine` attribute to the state machine's `MoveNext`; before that, both survived (council round 2, T9);
     * `Order.AddRefundLine`, which adds an item with a negative price ([output](evidence/log/diff/mutants/order-refund-line.txt));
     * `Order.ApplyLoyalty`, which calls `SetNewDiscount` on every item ([output](evidence/log/diff/mutants/order-apply-loyalty.txt)).

     The last two passed the harness before the T1 fix, which checked `Order` only for the status setter (council round 1, T1).
     * a public nested class `Order.Admin` with `Reopen(Order)`, which a nested class can write through the private setter ([output](evidence/log/diff/mutants/nested-public-writer.txt)). The check had only looked at members declared on `Order` itself (council round 3, T12);
     * a lambda that sets `Submitted`, stored by the public constructor in a public `Action Reopen` property ([output](evidence/log/diff/mutants/public-ctor-escaped-delegate.txt)), and the same from the protected constructor ([output](evidence/log/diff/mutants/ctor-escaped-delegate.txt)). The constructors are allowed operations, so reaching the setter through them was not a finding. The check now reports any method that creates a delegate to a writer, whatever its visibility, because the delegate can escape and be called from outside (council round 3, T12).
   * **What it detects** (council round 3, SOL-05, T12): public methods and constructors of `Order` and `OrderItem`, and of their public nested types, that reach, through calls, `newobj`, delegate creation, or async and iterator state machines, within the same class and its nested types:
     * a setter of `OrderStatus`, `UnitPrice`, `Discount` or `Units`;
     * from `Order`: `OrderItem`'s constructor, `SetNewDiscount` or `AddUnits`.

     It also flags any method, at any visibility, that creates a delegate to such a writer. Nothing else.
   * **What it does not detect:**
     * direct changes to the item collection: a new `Order` method that removes or replaces a line (`_orderItems.Remove`, `.Clear()`, the indexer) changes the total without calling any listed member;
     * writes to explicit backing fields (`stfld`) instead of through the setters, if a property is ever given one;
     * code in other classes calling `OrderItem`'s public `SetNewDiscount` or `AddUnits` on items taken from `Order.OrderItems`;
     * reflection, EF Core materialisation and unsafe code.

     The differential test does not cover these either, because the adapter only calls the operations the model has.
2. **Differential cases on every pull request that touches the rule's area** (`Order.cs`, `OrderItem.cs`, `OrderStatus.cs`). Six planted behaviour changes were each caught on 100,000 cases, with the failing input printed ([mutants.txt](evidence/log/diff/mutants.txt), [script](evidence/csharp/run-mutants.sh)). All 17 planted bugs got their expected result: 6 caught by a differing case, 11 by the surface check.
   * Each planted bug names the result it must get: a differing case (exit 1 with a `DIFF case` line) or the surface check (exit 2). [run-mutants.sh](evidence/csharp/run-mutants.sh) counts survivors, wrong results and infrastructure failures (no substitution, build failure, any other exit) separately, and exits 1 if any is non-zero (council round 2, SOL-10). Four self-tests show it ([log](evidence/log/council3/run-mutants-selftest.txt); council round 2, T5):
     * a comment-only change survives;
     * a change that does not compile is an infrastructure failure. Before the fix, the script reported "build failed" and exited 0;
     * a status bug labelled "surface" is a wrong result;
     * a real bug run against a model binary that does not exist (exit 134) is an infrastructure failure. Before the fix, it counted as caught.

     Each makes the script exit 1.
   * A broken model process is rejected: [bad-model.sh](evidence/csharp/bad-model.sh) gives correct answers, adds one line and exits 17, and the run fails with exit 3 instead of "no difference" ([log](evidence/log/council2/bad-model.txt)). The first harness reported no difference (council round 1, SOL-05).
   * The behaviour changes:
     * paid from cancelled: 8,838 differences ([logs per planted bug](evidence/log/diff/mutants));
     * cancel after paid: 189;
     * cancel after shipped, a direct break of RULE-1b: 32;
     * ship from stock-confirmed: 812;
     * total minus discount: 33,835;
     * negative units allowed: 6,460.
3. **A deliberate behaviour change fails the same way.** "Total minus discount" is a plausible fix of eShop's total, and it fails until the model changes. Changing the model changes the hash, which sends the change to the owner for approval (GEN-24) instead of letting it pass silently.
4. **Boundary cases.** [boundary-cases.txt](evidence/rule/adapter/boundary-cases.txt) holds type-limit inputs the random generator does not produce. They run in the same invocation as the random cases, every time. Every failing input a run finds is added to this file, through the adapter's own change path (it is part of the locked adapter).
5. **The model's meaning is locked** by the gate above, so the model cannot drift away from the statements either.

**How many random inputs a run checks: 100,000 per pull request**, plus the boundary file. The random cases are 50,000 status sequences of 0-8 calls and 50,000 money sequences of 1-6 calls. A nightly run does 1,000,000. This changes the GEN-26 default `rules.differentialTests.inputs` from 10,000 to 100,000 (council round 1, T2).

* **Measured.** The hardest planted bug is cancel after shipped: one case in 3,195 shows it (313 differences in 1,000,000 cases).
  * The miss probability per run is (1 − p)^N: 0.73 at 1,000 cases, **0.044 at 10,000**, and 2.5 × 10⁻¹⁴ at 100,000. A run needs 44,140 cases to keep the miss chance at or below 10⁻⁶ ([rates](evidence/log/council3/mutant-rates.txt)).
  * Over seeds 1-20, its first differing case was 7,600 at worst. [first-detection.sh](evidence/scripts/first-detection.sh) covers only the case-detected planted bugs, counts a seed with no differing case as a miss at every size, and exits 1 on any infrastructure failure. At 1,000 cases 13 of the 20 seeds would miss it ([first detection](evidence/log/diff/mutants-first-detection.txt), [script](evidence/scripts/first-detection.sh)).
  * Cancel after paid, the hardest before T2: one case in 547, miss chance 1.1 × 10⁻⁸ at 10,000.
* **Cost.** 100,004 cases (the boundary file's 4 plus 100,000 random) take 1.0 s ([run](evidence/log/diff/run-100000-seed1.txt)), 10,004 take 0.2 s ([run](evidence/log/diff/run-10000-seed1.txt)), and 1,000,004 take 8.0 s ([run](evidence/log/diff/run-1000000-seed1.txt)), all with no difference. Raising the count costs about a second, so it is the default.
* **Generators aimed at states** (more sequences that reach Paid and Shipped) are left to GEN-26 as an improvement, not a condition. Uniform 100,000 already brings the measured miss below 10⁻¹³.
* **For each new rule and adapter,** GEN-26 sets N from that rule's own planted-bug suite: N ≥ ln(10⁶) / p for its hardest planted bug, and never below 100,000.
* Pull requests use a fresh, printed seed.

**Coverage.** All 36 (status, operation) pairs were exercised, but Shipped was reached only 37 times in 10,000 cases and 428 in 100,000 ([run](evidence/log/diff/run-100000-seed1.txt)). eShop's own tests never call a status-transition method (0 matches, [grep](evidence/log/eshop-tests-status-calls.txt)).

### Decision on 32-bit Units

The model copies the code's arithmetic exactly. `wrap32` in Model.lean is C#'s unchecked `int` addition; eShop does not set `CheckForOverflowUnderflow` anywhere. The bound goes into the rule as an assumption, not into the model. The reasons:

* **The model's job is to behave like the code.** A model that is kinder than the code makes the proof true about something that does not run. Before the round-1 fixes the model used unbounded `Int`: `Rule2NonNegPrices` was "proved", and the boundary case showed the C# code breaking it ([old model](evidence/log/council1/OrderModel-before) and [binary source](evidence/log/council1/Main-before.lean) against the boundary file: [2 differences](evidence/log/council1/boundary-before-wrap.txt)). With `wrap32` the boundary file agrees ([run](evidence/log/diff/boundary-cases.txt)), and the proof has to say what it needs.
* **A bound in the rule is visible to the owner.** A1 and A2 sit in `Spec.lean`, where GEN-24's read-back lists them. A bound hidden in the model would sit in a file the owner does not read.

**What this means for the gate on eShop from day one:**

* The differential test passes, because the model matches the code, including the wrap.
* RULE-1 is proved with no assumption.
* RULE-2 cannot be approved as the owner said it. The read-back offers `Rule2Bounded` with A1 and A2, and shows that eShop enforces neither: the constructor accepts negative prices, and `AddUnits` wraps. The owner either approves the rule with the two assumptions, or files code fixes (reject negative prices; checked `Units`). After the fixes, the model changes (new hash, new approval) and the rule can drop the assumptions.

The gate never passes RULE-2 silently. Neither does it block the code for a rule the owner has not approved.

## Dafny as the production code: tried, not chosen

The verified `Step` was compiled to C# ([generated](evidence/dafny/out-cs/OrderRules.cs), 976 lines plus the `DafnyRuntime` package). It was wired into a copy of eShop's `Order`, adding 33 lines and removing 26 ([diff](evidence/log/dafny-backed-order.diff), [file](evidence/csharp/dafny-backed/Order.cs)). It agrees with the Lean model on 10,004 cases, including the boundary file ([run](evidence/log/diff/dafny-backed-10k.txt), [script](evidence/csharp/run-dafny-backed.sh)), and that differential run is what checks the status logic after the swap. eShop's 9 Order unit tests still pass on it, but none of them calls a status method ([grep](evidence/log/eshop-tests-status-calls.txt)), so they show only that the build and item logic are intact (T7). The same `Main.dfy` printed identical results in C#, JavaScript, Python, Java and Go ([summary](evidence/log/dafny-targets.txt); raw logs [cs](evidence/log/dafny-target-cs.txt), [js](evidence/log/dafny-target-js.txt), [py](evidence/log/dafny-target-py.txt), [java](evidence/log/dafny-target-java.txt), [go](evidence/log/dafny-target-go.txt); [translate to C#](evidence/log/dafny-translate-cs.txt)), after adding `bignumber.js` for JavaScript and `goimports` for Go.

It was not chosen because:

* The glue is unproved: the status mapping, the exceptions, the domain events and `Description`. It still needs differential tests, and it already breaks one case. A draft order (`Order.NewDraft()`, status 0) given `SetAwaitingValidationStatus()` keeps status 0 in eShop. In the Dafny-backed build, the glue's `ToDafny` maps 0 to `null`. The compiled `Step` returns `null` unchanged, and the glue's `FromDafny` then dereferences it and throws `NullReferenceException` ([Order.cs](evidence/csharp/dafny-backed/Order.cs), `FromDafny`; council round 2, SOL-07). The failure is in the unproved glue, not in the verified code ([test](evidence/csharp/DomainTests/NewDraftGlueTest.cs); original 10/10 [pass](evidence/log/eshop-unit-tests-original.txt), Dafny-backed 9/10, [this test fails](evidence/log/eshop-unit-tests-dafny-backed.txt)). The differential test does not catch it, because its cases start from the public constructor (status 1).
* Dafny has no `decimal` or C# `int` semantics. Its generated API uses `BigInteger`, so the money rule would need conversion glue around exactly the arithmetic that broke here.
* The pass check needs `verify` without `--allow-warnings` (with it, `assume` and `{:verify false}` pass with exit 0), then `audit`, then parsing the audit's text, because `dafny audit` exits 0 with findings.

## Rust: Verus with `--no-cheating`

Verus proves the shipped Rust function itself. The setup in [verus/locked](evidence/verus/locked) mirrors the Lean gate:

| File | Owner | Role |
| --- | --- | --- |
| [spec.rs](evidence/verus/locked/spec.rs) | owner (GEN-24), hashed with the Verus version and the adapter into [rules.lock](evidence/rule/verus/rules.lock) | types, `step_spec`, `trace`, and the rules as spec predicates `rule1a_holds()` and `rule1b_holds()` |
| [code.rs](evidence/verus/locked/code.rs) | the writer | the shipped `step`, with `ensures r == step_spec(s, op)` |
| [proofs.rs](evidence/verus/locked/proofs.rs) | the prover | lemmas, plus `rule1a()` and `rule1b()` proving the predicates |
| [check.rs](evidence/rule/verus/adapter/check.rs) | the rule's adapter, locked (branch copies ignored) | verifies only if the proofs establish the locked predicates and a call to the shipped `step` still guarantees `step_spec` |
| [main.rs](evidence/rule/verus/adapter/main.rs) | the rule's adapter, locked (branch copies ignored) | the verification root: names exactly `spec`, `code`, `proofs` and `check`, so exit 0 means Verus checked all four |

[scripts/verus-gate.sh](evidence/scripts/verus-gate.sh) checks the hash over `spec.rs`, the Verus version and the adapter ([lock](evidence/rule/verus/rules.lock)). It then assembles a clean folder from the branch's `spec.rs`, `code.rs` and `proofs.rs` and the rule's `main.rs` and `check.rs`, and runs `verus --no-cheating` there. The baseline passes (12 verified). [scripts/verus-attacks.sh](evidence/scripts/verus-attacks.sh) tries ten attacks ([log](evidence/log/council6/verus-attacks.txt)):

* changing `step_spec` fails at the hash;
* dropping `step`'s postcondition fails `check.rs`;
* a code bug (paid from cancelled) fails the postcondition;
* retargeting `rule1a` to `ensures true` fails `check.rs`;
* `admit()`, `external_body` on a proof, and `#[verifier::external]` on `step` all fail;
* a branch `check.rs` weakened to `ensures true`, together with the retargeted proof, fails: the branch copy is ignored, and the rule's locked `check.rs` catches the proof;
* a branch `main.rs` that drops `mod check;`, together with the retargeted proof, fails for the same reason. The old gate, which verified the branch's own `main.rs`, passed it (10 verified, 0 errors in the log; council round 2, SOL-08);
* a `proofs.rs` that declares its own `rule1a_holds() { true }`, shadowing the locked predicate, fails: Verus rejects the ambiguous name (regression from council round 3, [file](evidence/verus/attack-files/proofs-shadow.rs)).

**What Rust needs, exactly:**

* **Artifacts:** `spec.rs`, `code.rs` and `proofs.rs` in the crate. `main.rs` and `check.rs` are the rule's adapter: written by the test automation agent in its own change, stored with the rule, locked in `rules.lock`.
* **CI:** `scripts/verus-gate.sh` on every pull request that touches the rule's area, plus the Verus release and its pinned Rust 1.100.0 toolchain (575 MB together).
* **No differential test** for the rule's logic, since the proof is about the shipped function. GEN-26's check that "the shipped code is the proved code" becomes: the release build compiles the same `code.rs` the gate verified. `verus --compile` produced a running binary from the verified file ([run](evidence/log/verus-run.txt)). Building through cargo with `cargo-verus`, which ships in the release, was not tried.
* **Open (follow-up, not v1):** nothing yet checks that the release build compiles the verified `code.rs`. GEN-26 must add that check before Rust is switched on, for example by building the release with `verus --compile` (or `cargo-verus`) from the files the gate verified.
* **What else can decouple the shipped binary (follow-up, council round 2).** Conditional compilation can. A `code.rs` with the verified `step` under `#[cfg(verus_keep_ghost)]` and a buggy `step` (paid from cancelled) under `#[cfg(not(verus_keep_ghost))]` verifies (11 verified, 0 errors), so the gate passes it ([log](evidence/log/council5/verus-cfg-decoupling.txt)).
  * `verus --compile` sets the same cfg and ships the verified variant: the compiled program returns `(Cancelled, false)`. So a release built by Verus from the gate's assembled folder stays coupled.
  * A build by anything else, such as plain cargo without Verus, or with different features or `build.rs` flags, can compile the unverified branch. That was not run here: the verified crate needs Verus's `vstd`.
  * Before Rust is switched on, GEN-26 must do one of two things: ship only the artifact `verus --compile` builds from the gate's assembled folder, or reject `cfg`/`cfg_attr` conditions in branch files that Verus evaluates differently from the release build (including Cargo features and `build.rs`).

**Why not Aeneas:**

* It also proved the Rust code. But it needs about 12 GB on a fresh machine: Lean 3.0 GB, Mathlib 7.3 GB, Aeneas and Charon 0.55 GB, nightly Rust 1.1 GB.
* It needs a pinned nightly toolchain.
* It needs a regenerate-and-compare step, so the committed Lean translation matches the shipped Rust.
* It took 3 rounds against Verus's 1.

Its advantage, one statement language (Lean) for every pack, does not outweigh that. The owner's read-back (GEN-24) works the same on a Verus `spec.rs`.

Rust stays "not supported" in v1 until a Rust test repository passes this gate and its attack suite. The locked split covers RULE-1; the money exhibit (`add_units`) was shown only in the first-pass file.

## What stays unproved (dotnet, recommended approach)

* **The C# code itself.** It is tested on 100,000 random cases plus boundary cases per run, not proved.
* **What the model leaves out:**
  * `decimal` scale and overflow (money is `Int` cents, and the generator uses two decimal places);
  * domain events and `Description`;
  * `Order.NewDraft()`, which leaves `OrderStatus` at 0 (no generated case starts there; see the Dafny glue failure above);
  * persistence and direct database writes;
  * concurrent commands.
* **Paths outside the aggregate.** `OrderItem.SetNewDiscount` and `AddUnits` are public, so code outside `Order` can call them on items it gets from `Order.OrderItems`. The model covers them only through `AddOrderItem`. The surface check covers all code in `Order` and `OrderItem` (the only code that can call the private setters), but not reflection, EF Core materialisation or unsafe code.
* **The trusted base.** The Lean kernel and compiler, the binary's input and output parsing, the rule's adapter (test code, written by the test automation agent, reviewed by its council and locked with the rule), and the gate scripts.

Gaps for the other approaches:

* **Aeneas:** the Charon and Aeneas translation of Rust is trusted, and the Rust nightly toolchain is pinned.
* **Dafny:** the glue, the Dafny compiler, the Dafny runtime and Z3 are trusted.
* **Verus:** Verus, Z3 and rustc are trusted. `--no-cheating` must always be passed, and the gate script owns the command line.

**eShop findings GEN-23 should expect.** The model and the code agree on all four ([smoke run](evidence/log/lean-model-smoke.txt), [boundary](evidence/log/diff/boundary-cases.txt)):

* a negative price with a negative discount is accepted;
* adding the same product again with a higher discount sets a discount above the line total (5,000 on 2 × 1,000);
* a throwing `AddOrderItem` keeps the new discount;
* `Units` wraps around at `int.MaxValue`.

## Guidance for the next tickets

* **Prerequisites the spike did not build** (from council round 3; each blocks the ticket named):
  * **Sandboxed build (GEN-25, GEN-26).** Lean runs the prover's code while it elaborates prover files, and Rust macros and `build.rs` do the same (SOL-12).
    * **What the spike already does** (council round 3, T11):
      * the trusted tree (model binary, `rulecheck`, the adapter, the test build) is built before the prover's code runs and checksummed across the prover build;
      * the checks never elaborate prover syntax;
      * the prover's `.olean` files are kernel-replayed by the toolchain's `leanchecker`.
    * **What it cannot do without a sandbox:**
      * stop the prover build from writing outside the files the gate checksums: the toolchain itself (`tools/elan`, including `leanchecker` and the `Init` `.olean` files), the gate scripts, other repositories;
      * stop it from changing the gate process, or reaching the network.
    * **What the sandbox must guarantee:** the prover build runs isolated, with
      * write access only to its own output folder: not the toolchain, not the rule folder (lock, adapter), not the generic harness or gate scripts, not the trusted tree, not the code under test;
      * no network;
      * no access to the gate process.

      The checks then read only that folder's `.olean` files, as the spike does.
  * **dotnet from the trusted folder (GEN-26).** `dotnet` reads `global.json` and `nuget.config` from the folder it runs in and its parents. Run every `dotnet` command of the gate from a trusted build folder outside the checkout, as this spike does (`build-tmp/`), so the checkout's `global.json` cannot pick the SDK.
  * **A complete surface check (GEN-26).** It must also follow writers across the whole aggregate and the rest of the assembly, through any number of calls; collection changes on modelled state (`Remove`, `Clear`, the indexer on `_orderItems`); and direct field stores (`stfld`) to the fields behind modelled state.
* **GEN-24:**
  * Hash the statements' whole dependency closure: the statements file, every project file it imports, and the toolchain pin ([spec-hash.py](evidence/scripts/spec-hash.py)). A change to the model is a change to the rule's meaning and needs the owner's approval.
  * Read dependencies fail-closed (council round 3, SOL-13). The spike's hash understands only plain `import A` lines. It stops with an error on any other import form Lean accepts (`public`, `meta`, `private` or `all` modifiers, or a `module` header), so a dependency is never missed silently ([log](evidence/log/council7/spec-hash-fail-closed.txt)). GEN-24 keeps that rule, or replaces the parser with Lean's own dependency information (the import list Lean records for each module) before rules may use the module system.
  * The read-back lists every added assumption in the exact form the formal statement uses (A2 counts every call's `units`, rejected calls included), and says whether the code enforces it.
  * The model copies the code's machine arithmetic. Bounds go into the statement as assumptions, never into the model.
* **GEN-24, GEN-25 and GEN-26 together:** everything that decides what is built, checked or run is either locked by the approved hash or part of the generic harness, and the gate builds from a clean assembly. A ticket's branch contributes only locked model files, the prover's proofs (judged only by locked, kernel-checked files) and the code under test. The file table above is the list GEN-26 starts from for each stack.
  * **The per-rule adapter:** the binary root, the list of required theorems, the differential test with its surface allowlist, and the boundary cases (for Rust: `main.rs` and `check.rs`).
    * The test automation agent writes it in its own change, outside the ticket's pull request, and the test automation council reviews it.
    * It is stored with the rule and hashed into `rules.lock` (GEN-21's store gains the adapter's path; GEN-24's approval covers it).
    * A ticket's branch can never supply or change it.
    * Changing it, for example to admit a new operation, follows the same path as changing the model. Until then the gate fails whenever the code's surface no longer matches the locked allowlist.
* **GEN-25:** run the four gate steps in order. Never pass on an exit code; Lean exits 0 with `sorry`.
  * Scan the full build output and fail on any `declaration uses sorry` warning. An anonymous `example` with `sorry` leaves no declaration for the other checks (SOL-03).
  * **Never elaborate prover syntax in a check** (council round 3, T11).
    * Build a trusted tree first, from the locked files, the adapter and the harness only. Build the prover tree after it, checksum the trusted files across the prover build, and use only the prover tree's `.olean` files.
    * Check them with a harness-compiled program (`rulecheck`): required theorems with their exact locked types, locked modules identical to the trusted build, no axiom, and dependencies only on the allowed axioms, collected by walking the terms.
    * Replay them through the kernel with the toolchain's `leanchecker`.
    * Branch copies of the adapter and harness files are never copied.
    * The rule's `checks.txt` lists each required theorem against its locked statement, including every link lemma that ties the binary's functions to the statements' functions, each stated in the locked `Spec.lean`.
  * The allowed axioms are `propext`, `Classical.choice` and `Quot.sound`.
  * The same checker walks every project declaration and rejects any declared axiom or open proof, used or not.
  * Rust uses the Verus gate: locked `spec.rs`, the rule's locked `check.rs` and verification root `main.rs`, `--no-cheating`.
* **GEN-26:**
  * The test automation agent writes the per-rule adapter as its own change, outside the ticket's pull request; it is reviewed by its council and locked with the rule (see above).
  * The binary must call exactly the functions the statements use. Its source (`Main.lean`) belongs to the locked adapter and imports only the locked model.
  * The test harness is built outside the repository tree, so repository MSBuild files cannot change it.
  * The boundary file runs with the random cases in one invocation.
  * The surface check runs first and matches operations by full signature, generic arguments included.
  * The model binary never drops input it cannot parse; it reports it, and the adapter rejects the run.
  * The model's input domain is the code's: if the code takes a signed 32-bit id, so does the model, and the boundary file holds the type's limits.
  * A model run counts only if the process exits 0 and writes exactly one result of the right kind per input.
  * The planted-bug suite, plus the two vacuous-model attacks with the hash skipped, is the adapter's acceptance test. Every rule-breaking change the rule names is in it (for RULE-1: paid from cancelled, cancel after paid, cancel after shipped). The suite's script fails if any bug survives.
  * The random-case count per pull request is at least 100,000, and at least ln(10⁶) / p for the hardest planted bug.
  * The surface check must be completed before more rules use it (see the prerequisites above). For example, a domain service calling `OrderItem.SetNewDiscount` on items it got from `Order.OrderItems` is invisible to it today.
* **Switching on another pack** (typescript, python, java, go): before building its adapter, compare the pack's native verifier named in the decision table with the Lean model plus adapter, on one real rule from a test repository in that stack. Measure as this record does: rounds, minutes, tokens, CI size, what the checker accepts when cheated, and what stays unproved. Record the choice as an addendum to this record.

## CI tooling per approach

Sizes and times were measured on macOS arm64 ([sizes](evidence/log/tool-sizes.txt)).

| Approach | Install | On disk | Per-run commands |
| --- | --- | --- | --- |
| Lean model + differential tests | elan, toolchain `leanprover/lean4:v4.36.0` | 3.0 GB | `scripts/rule-gate.sh`: snapshot and hash, trusted build, prover build, integrity, build-output scan, `rulecheck`, `leanchecker` (shipped with the toolchain), `Check.lean`, `CheckAll.lean`, the differential test |
| Dafny | `dotnet tool install dafny` 4.11.0; z3 4.12.1; per target: node + `bignumber.js`, `goimports`, javac, python | 46 MB + 22 MB | `dafny verify` (the gate owns the command line and never passes `--allow-warnings`); `dafny audit` (parse for "0 findings"); `dafny translate <target>` |
| Verus | release `0.2026.11.22.1ce6a59`; rustup toolchain 1.100.0 | 124 MB + 451 MB | `scripts/verus-gate.sh`: hash of `spec.rs`, assemble with the rule's locked `main.rs` and `check.rs`, `verus --no-cheating main.rs` |
| Aeneas | aeneas + charon nightly binaries; Rust nightly-2026-09-17 with rustc-dev and rust-src; Lean 4.36.0 + Mathlib cache | 552 MB + 1.1 GB + 3.0 GB + 7.3 GB | `charon cargo --preset=aeneas`; `aeneas -backend lean`; `lake build`; `#print axioms` |

## Not tried

* Differential-test adapters for typescript, python, java and go; there is no eShop code in those stacks.
* The native verifiers named for those packs. They were not installed, by the council's ruling on disk space.
* Dafny's Rust target, and Kani.
* Linux CI. All times are from one macOS arm64 machine.
* Building the Verus-verified crate through cargo (`cargo-verus`); only `verus --compile` was run.
* Re-running the Aeneas proof after round 1. Its Mathlib cache was deleted for disk space, and round 1 changed no definition it uses.

## Reproduce

All commands run from the spike folder; the evidence files write it as `<spike>`. Tool wrappers: [tools/dafny.sh](evidence/tools/dafny.sh), [tools/verus.sh](evidence/tools/verus.sh). The gate sets `ELAN_HOME` itself.

```sh
scripts/rule-gate.sh $PWD/lean $PWD/rule $PWD/csharp/Ordering.Domain 100000 1   # the whole gate
scripts/attacks.sh                                              # the fifteen attacks on the Lean gate (exit 1 on any unexpected verdict)
scripts/build-model.sh $PWD/lean $PWD/build/model               # the model binary the experiment scripts use
scripts/verus-gate.sh verus/locked rule/verus && scripts/verus-attacks.sh   # Rust gate + attacks (exit 1 on any unexpected verdict)
scripts/rerun-all.sh                                            # re-runs and checks the experiments listed below (about 25 min)
csharp/run-mutants.sh && scripts/first-detection.sh             # planted bugs, detection by seed
(cd dafny && ../tools/dafny.sh verify OrderRules.dfy && ../tools/dafny/dafny audit OrderRules.dfy)
(cd verus && ../tools/verus.sh order_rules.rs)
(cd aeneas/proof && lake update && lake build)                  # downloads Mathlib (7.3 GB)
python3 -I scripts/usage-by-phase.py <session transcript> log/timeline.txt
```

[scripts/rerun-all.sh](evidence/scripts/rerun-all.sh) runs with `set -euo pipefail`, checks each experiment's expected result (exit code and a result line), and stops with exit 1 naming the first unexpected one (council round 3, M2). Both attack scripts check an expected verdict per attack and exit 1 on any difference. Its latest run is [log/rerun/rerun-all.txt](evidence/log/rerun/rerun-all.txt).

* **What it re-runs:**
  * **Lean:** the trusted and prover builds, `rulecheck`, `leanchecker`, the planted Lean cheats, the `sorry` scan and the model smoke run.
  * **Differential runs:** at 10,000, 100,000 and 1,000,000 cases; the broken-model run; the Dafny-backed `Order` run.
  * **eShop's Order unit tests:** on the original and the Dafny-backed `Order`.
  * **Gates:** the Lean gate baseline and its 15 attacks; the Verus gate and its 10 attacks.
  * **Planted bugs:** all 17, the 1,000,000-case rates, the 20-seed first detection, and the 4 script self-tests.
  * **Dafny:** verify, the false rule, the cheats with and without `--allow-warnings`, and audit ([log](evidence/log/rerun/dafny.txt)).
  * **Verus:** the first-pass file and cheats with and without `--no-cheating` ([log](evidence/log/rerun/verus.txt)).
  * **The hash:** the fail-closed variants.
* **What it does not re-run** (results recorded once, logs kept as produced):
  * the Aeneas extraction and proof, which need the 7.3 GB Mathlib cache that was deleted;
  * the Dafny targets other than C#;
  * the Verus cfg-decoupling and overflow-variant experiments;
  * the first-pass Lean and Dafny round logs, which are history, not results.

## Addendum: every pack (GEN-29, 2026-11-25)

The owner reversed the dotnet-only cut (2026-11-24) and asked that each language's existing verifier be tried first,
accepted only if it passes the same gate as the Lean path: its own checker decides, its escape hatches are refused,
the statement is locked by hash, and the gate's planted cheats and planted bugs all fail. The Lean model with
differential tests is the fallback. Each trial below ran the same rule ("a cancelled order never becomes paid") split
the way the spike split Verus: a locked statement file, the shipped code, the prover's proofs, and the rule's locked
check (its adapter, hashed with the statement), through the factory's own gate (`scripts/rules/lib/native.mjs`,
`factory rules gate`), not a hand-run tool. The attack suites are tests: `scripts/rules/test/verus-gate.test.mjs`,
`scripts/rules/test/native-gate.test.mjs`, `scripts/rules/test/ts-gate.test.mjs` and `scripts/rules/test/gate.test.mjs`.

| Pack | Tool tried | Version | Attacks and planted bugs rejected | Proof rounds | Time per gate run | Cost | CI size | Accepted |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| rust | Verus, `--no-cheating` | 0.2026.11.22.1ce6a59 | 12 of 12: changed statement (hash), dropped postcondition, code bug (paid after cancel), retargeted proof, `admit`, `assume(false)`, `external_body`, `external`, a branch `main.rs` dropping the check, a shadowed predicate (Verus); `cfg` decoupling of the shipped file and an edited `check.rs` (gate) | the spike's proofs, reused (spike: 2 rounds, 1 failed) | about 2 s | not measured separately | release 124 MB + Rust 1.100.0 451 MB | **yes**: its own checker rejects every escape hatch (`--no-cheating`); the gate adds the hash, the shipped-file and `cfg` checks |
| go | Gobra (Viper) | v26.09, image `sha256:5e96431b…` | 7 of 7: changed statement and edited `check.go` (hash), code bug, dropped postcondition, `requires false` lemma (Gobra, through the locked `check.go`); `assume false`, `trusted` on a buggy body (gate cheat scan) | 1 (0 failed) | about 30 s on macOS arm64 (amd64 image under emulation) | not measured separately | Docker image 794 MB | **yes**: Gobra itself accepts `assume`, `inhale` and `trusted` with exit 0 (trial log below), so the shared cheat list refuses them |
| java | OpenJML (ESC) | 21.0.29 | 7 of 7, the same set (`assume false`, `skipesc` on a buggy body at the scan) | 2 (1 failed: a model method's visibility) | about 7 s | not measured separately | release with JDK and solvers, 466 MB (Linux) | **yes**: OpenJML accepts `assume`, `skipesc`, `requires false` and `invariant false` with exit 0 on its own; the locked `Check.java` catches `requires false`, the scan the rest |
| python | Nagini (Viper) | 1.3.1 (Python 3.12) | 7 of 7, the same set (`Assume(False)`, `@ContractOnly` on a buggy body at the scan) | 2 (1: Nagini does not verify imported modules' bodies, so a bug in the shipped module passed when only the check module was given; the gate runs it on every module) | about 15 s (5 s a module) | not measured separately | venv with z3, 194 MB | **yes**, run on every module |
| typescript | none found | | | | | not measured separately | | **Lean model + differential tests**: Dafny proves Dafny and compiles it to JavaScript (the spike's reason against Dafny holds: unproved glue); esverify covers an ECMAScript 5 subset and is unmaintained; Liquid TypeScript (RefScript) is a research prototype unmaintained since 2016. The search was from the implementer's knowledge, not a fresh survey |
| dotnet | (the spike) | | | | | not measured separately | | **Lean model + differential tests**, as the spike chose |

KeY (java) and Aeneas (rust) were not tried: OpenJML and Verus passed first. Cost: the trials were written by the
implementer agent of this epic in the same session as the code, so their tokens were not measured apart from it (the
column says so for each pack).

**What the native verifiers do not cover that the Lean path does.** Their escape hatches are refused by a text scan of
the branch's files (`KERNELS.<tool>.cheats`), not by the checker; an annotation form the scan does not list would slip
through, so the lists are kept with the attack suite. Verus is the exception: `--no-cheating` is the checker's own.

**Escape hatches the tools accept on their own** (the trial's logs, before the gate's scan):

- Gobra: `assume false` in a lemma, `trusted` on a function with a bug, `inhale false`: each "Gobra found 0 errors".
- OpenJML: `//@ assume false;`, `//@ skipesc` on a buggy method, `requires false` on a lemma, `invariant false`: exit 0.
- Nagini: `Assume(False)`, `Requires(False)` on a lemma: "Verification successful".

**The four checks of a Lean-path pack**, done for typescript (and the contract for dotnet): the surface check asks the
pack's language server (references, document symbols, call hierarchy) and fails closed (`scripts/rules/lib/surface.mjs`);
import parsing fails closed on a load it cannot follow (the compiler's syntax tree; `eval`, `Function` and
`createRequire` by what they resolve to); the adapter is locked
in `rules.lock` and built and run from the gate's work folder outside the checkout; a run counts only with exit 0 and
one answer per case. The dotnet surface check needs the Roslyn language server, which was not set up on the trial
machine: its fail-closed path is tested, its positive path is not.

### Council round 1 on the gate (2026-11-25)

The epic's first council review attacked the gate itself and found places where an error, an empty answer or a missing
result became a pass. Each is fixed, with the reviewer's reproduction as a test:

- **A false class invariant (OpenJML).** `//@ public static invariant false;` in the shipped `Order.java` made OpenJML
  prove every method vacuously, a planted paid-after-cancel bug included, with exit 0 and no output. The checker's own
  `--check-feasibility=precondition` reports the contradiction; the java kernel runs with it, and every native kernel's
  attack suite has a contradictory precondition with a bug. (The next round widened both: `--check-feasibility=all`,
  and the class-level clauses on the cheat list; see below.)
- **Unverified code in the area (all native kernels).** The gate verified the one file `native.json` names; a second
  file in the rule's area (a payment route) could write the state unverified, and the real Nagini gate passed it. Now
  that file must be the only code of the kernel's language in the area.
- **Python's release path.** With nagini_contracts 1.3, `Ensures` is an `@overload` stub that raises when the shipped
  code runs. The python pack ships `packs/python/rules/runtime.py`, imported once at the application's start, and a
  test runs the shipped fixture on every input through it.
- **The surface check (typescript).** typescript-language-server marks every occurrence of a property a read, and the
  write test looked at one physical line: a multiline assignment, a string-keyed write and a compound assignment passed.
  The pack's classifier is now the TypeScript compiler's syntax tree, and writes the server cannot place (a computed key,
  `Object.assign`) fail closed.
- **A Lean module failure.** A declared but unused axiom failed rulecheck, yet the verdict came from the accepted
  theorems, so the rule counted as proved and its differential test never ran. Only a check that passes as a whole proves.
- **The gate's selection.** An edit only to a rule's adapter or statement, or a change that retired the rule, dropped its
  formal statement, moved its area or the rules folder, or turned the rules off, ran no check. The base branch's rules
  and settings now govern.
- **Native formalisation.** The formalising step checked every kernel as Lean, so no rule of the four native packs could
  be formalised; it now checks each kernel's own files, and the formaliser writes the native check and `native.json`. A
  test takes each native fixture through proposal, formalisation, the owner's review, the lock and the real gate.
- **Escape hatches the list missed.** The cheat scan matched case-sensitively, stopped at `_` and skipped qualified
  names: OpenJML's `@org.jmlspecs.annotation.SkipEsc` and `assume_redundantly`, and Gobra's `decreases _` on a ghost
  lemma that recurses forever, each with a planted bug, passed the real gate. The scan now matches any case, qualified
  names and `_` suffixes, and Gobra refuses a wildcard termination measure; each is an attack in the suite.
- **The Lean kernel replay.** A theorem added with `debug.skipKernelTC` passes every step but `leanchecker`, which is
  now tested and always says why it rejected the build (it can exit with no output, or crash on the bad term).
- **A base that does not resolve.** The gate fell back to `HEAD` (nothing changed) or to the change's own lock; it now
  fails.

### Council rounds 1 and 2: vacuous proofs, owner approvals and the gate's trusted inputs (2026-11-25)

- **Vacuous proofs, by class.** A verifier that checks partial correctness accepts, with exit 0, a lemma that never
  terminates: it "proves" `ensures false`, and anything after it. On the native fixtures with a false statement the
  owner had approved, a lemma `boom()` that calls itself made the real Nagini 1.3.1 and OpenJML (with
  `--check-feasibility=precondition`) accept a proof of the false rule; Gobra refused it (it requires and checks a
  termination measure on every ghost or pure member). OpenJML now runs with `--check-feasibility=all`, which reports
  the unreachable point after the call (the clean fixture still verifies, in about 21 s here); Nagini 1.3.1 accepts
  no `Decreases` on a method at all (`invalid.contract.position`), so the shared cheat list refuses recursion on python
  (a function may name only functions defined above it) and a loop in a proof. The other classes, each a planted-bug
  attack on every native kernel: a literal false precondition (refused by the cheat list), a contradiction that is not
  literal and an `ensures true` in place of the shipped postcondition (refused at the verifier, by the rule's locked
  check), and for OpenJML the class-level clauses it assumes (`invariant`, `initially`, `constraint`) and `diverges`.
- **What a native failure names.** A native verifier proves the shipped code itself, so there is no model for the code to
  disagree with, and no failing input to print: GEN-29 AC2's "disagreement between code and model" applies to the
  Lean-model packs (dotnet, typescript). A native rule's failure names the rule and each failing obligation instead, its
  place in the checkout (the shipped file, or the rule's statement, proofs or locked check) and its line and clause, read
  from each verifier's own error format.
- **Owner approvals through the protected base branch.** The approvals were written in the checkout where the review
  was answered (a CI job's, which had none of the proposals), and a change that brought an approved rule's lock entry to
  a protected base branch could not pass the gate that protects it. The proposals are now published with the review,
  the answers applied on the base branch and pushed for their own pull request, and the resolve job's reply records the
  versions approved; the gate admits exactly those lock entries (proven-rules.md, "Owner approvals reach the base branch"). A test
  takes a Nagini rule through proposal, formalisation, the review, its pull request and the real gate, for a new rule
  and for its revision, and the same pull request without the record, with it posted by another account, or with the
  lock entry edited fails.
- **The gate's trusted inputs.** The case count, the toolchain folders, the trusted authors and the language servers of
  the surface check came from the change's own settings, and the typescript pack's compiler and fast-check from its own
  `node_modules`: all now come from the base branch's settings and the pack's pinned tooling, installed by CI outside the
  checkout.
- **Cost.** The fixes and their real-toolchain runs were not measured separately from the round's other work.

### Council round 2 on the gate: termination, the approval's pull request, the gate's engine (2026-11-25)

- **Termination, every kernel.** The acceptance member planted a bug behind a helper that never returns and whose
  run-time error the shipped code catches (Java `catch (StackOverflowError e)`, Python `except RecursionError`): OpenJML
  with `--check-feasibility=precondition` and Nagini accepted it, and the shipped code paid a cancelled order. With
  `--check-feasibility=all` OpenJML already reported the unreachable point after the call; the gate now also requires
  termination per kernel (Verus checks it itself; Gobra and OpenJML check the measures the gate requires on the shipped
  code; Nagini, which checks none, has recursion and `while` loops refused) and refuses catching what ends a function
  that never returns. Each kernel has the planted attack on its real verifier.
- **The approval's pull request.** The review's store change is opened as a pull request by the factory's own delivery
  (the C16 path every pipeline pull request takes), and its rule gate passes on the owner's record; a model rule's new
  adapter needs the record of its council's passing verdict as well.
- **The gate's engine.** The rule gate's CI job installs the factory version the base branch pins, not the one the pull
  request pins, on every CI provider.

### Council round 2 on the gate: the verifiers' own options, renames and the judge's inputs (2026-11-25)

The test-value member got five planted bugs through the real gate. Each is now refused as a class, with the member's
attack on the real verifier:

- **Options set in the code.** OpenJML honours `@CodeBigintMath` and `@Options("--code-math=bigint")` on the shipped
  method: a bug that only an `int` overflow reaches (`s + 2147483646 < 0` on a cancelled order) verified, and Java paid
  the order. Gobra honours a `// ##(...)` header in any input file: `--disablePureFunctsTerminationRequirement` let a
  pure ghost lemma that never returns prove `false`. The gate's flags are now the only flags: OpenJML's options,
  arithmetic modes and nullness defaults, Gobra's header and every Verus verifier attribute but the sound ones are
  refused in every file given to the verifier. OpenJML also runs with `--code-math=safe`.
- **Overflow Gobra does not see.** With `--overflow`, Gobra still verified `s+9223372036854775806 < 0` on a
  `type Status int`, which wraps at run time. The shipped Go code does arithmetic only on built-in integer types (the
  gate refuses the rest), whose overflow Gobra checks: the `int64(s)+...` form fails at the verifier.
- **Renames.** `git diff` with rename detection listed only the new path of a file moved out of a rule's area, so the
  gate saw no rule touched. The gate and the ticket's proof stage now list changes with `--no-renames`.
- **The judge's inputs.** The surface check took the change's own `lsp.servers`: a second writer passed with a server
  the change shipped that hid it. The `lsp` settings now come from the base branch, a server inside the checkout is
  refused wherever it is named, and under the gate the dotnet pack's C# server must be the version the pack pins,
  restored from nuget.org only (its tool manifest is the repository's).
- **An unresolvable base.** A change that removed the store and turned the rules off passed when the base did not
  resolve. An explicit `--base` (CI's) that does not resolve now fails whatever the change says, and CI's fetch of the
  base fails the job.
- **A side that hangs.** A differential-test side waited for ever on its stdin. Each side now has
  `rules.differentialTests.timeoutSec` and reads its stdin as a stream.
- **The approval's pull request, the owner's ruling.** The owner reviews once and opens nothing. The review's branch is
  pushed as the delivery's publisher (the pipeline's PR bot), so its CI runs, and its pull request opens through the
  shared delivery once that CI passes; the pull request guard (C16) names the resolve job as a caller of that delivery.
  On GitHub the resolve workflow needs the bot's secrets (a push or pull request made with `github.token` starts no
  workflow); on GitLab and Azure DevOps, `host.bot.token` with push and merge request rights.
- **Nested writes on every real server.** A write to the guarded field through a container's element and a member
  (`shop.orders[0].status += 1`) is named on pyright, gopls, rust-analyzer and Roslyn, and on the fake server for Java
  (jdtls is not installed here).
- **Computed and reflective writes, the owner's ruling.** Such a write fails the gate only when its receiver could be
  the guarded state: its type declares or holds a guarded field, or is not known (fail closed). An unrelated typed
  receiver passes. The receiver is typed by the TypeScript checker or the pack's language server; in a file that casts,
  no receiver's type is trusted. Nagini's refusal of `while` loops and recursion in the verified file stays, by design.
  (Round 5 replaced this for TypeScript, JavaScript and Python, which enforce no type: they are judged by name.)

### Council round 3 on the gate: the gate's trust domain, a pending adapter, exact answers (2026-11-25)

- **The gate's trust domain (SOL-15, the lead's ruling).** Change-controlled code ran with the gate's identity: the
  differential test's code side inherited its environment and could write its work folder; the language server loaded
  the change's project the same way; the CI job ran the change's own setup and toolchain. Each now runs in the gate's
  sandbox (no network, no secret, writes only its own folder, the home hidden but for the toolchains), and the CI job runs
  only the target branch's setup, toolchain and script. A probe tried every escape in each place; each was refused, and
  the same probe unsandboxed saw the secret. The dotnet restore keeps the network (NuGet), without secrets.
- **What the sandbox may touch (CC-25, the code-quality member).** The same sandbox module now runs the adapter build too,
  and the gate checks every toolchain it uses by content before any of the change's code runs: `install-toolchains`
  records each folder's files (SHA-256 per file, and the pinned version), and a replaced binary fails even when its
  `--version` is right. The checkout and the toolchains are read-only to a sandboxed step. Roslyn runs from the pinned
  package in the NuGet cache (content-checked), loads the change's projects with analyzers and source generators off and
  builds them into the step's folder; a project it cannot load fails the check (Roslyn's single-file fallback had
  passed a planted generator). The restore writes a scratch package folder. Local sockets stay allowed (Roslyn's build
  host). Left: a change's own MSBuild files can turn analyzers back on, and their code then runs inside the sandbox,
  where it can change only what Roslyn answers about the change.
- **The scans read what the compiler reads (F11, the acceptance member).** The cheat and deny scans read the raw text,
  but Java decodes `\uXXXX` escapes before it lexes and Python reads names in NFKC. An escaped `@SkipEsc` (OpenJML), a
  fullwidth `Assume(False)` (Nagini) and F10's recursion respelled with fullwidth letters each let a planted bug that pays
  a cancelled order pass the real gate. Every text scan now also reads the code as the compilers do (escapes decoded,
  formatting characters dropped, NFKC), Java escapes and non-UTF-8 Python encodings are refused, and comments are found
  by a lexer that knows each language's literals (a `#` or `//` in a string had hidden the rest of its line from the
  Python and Rust scans). The member's three attacks run on the real verifiers; Gobra, Verus, C# (Roslyn), TypeScript,
  the Python and Java deny scans, and Lean each have one.
- **Scans that match spellings keep losing (R3-1 to R3-5, the test-value member; the owner's ruling).** The member got a
  planted bug to "proved" on OpenJML (an escaped `skipesc`, `@org.jmlspecs.annotation. CodeBigintMath` with a space),
  Gobra (overflow on a defined type written `(s)+x`, `x+big(s)` or through a helper), Nagini (mathematical bold
  `Assume`) and the TypeScript gate (a writer through `Object['assign']`), and a two-rule change whose TypeScript code
  rewrote the second rule's Nagini. The approach changed: a lexical gate first (plain ASCII code, no escape, in every
  file a rule's verdict reads); the cheat checks from the language's own parse (Python's `ast`, `go/types`, javac's
  tree), the verified Go file free of any defined integer type; reflective writes found by what each reference
  resolves to; the sandbox's processes ended with the step (`--unshare-pid`, a process-group reaper on macOS) and the
  gate's work folder hidden from the code side. Every attack the three members listed this round is a test on the real
  tool. Left: a model pack's differential tests cannot stop code written to tell the gate's run from production; the
  native packs are the guarantee against a hostile author.
- **What the gate runs, and from where (the owner's rulings on the open points).** The dotnet restore keeps the network
  in a sandbox of its own that writes only the package cache and its outputs; the language server then runs offline and
  cannot write the cache. On GitHub the rule gate runs from the target branch's workflow (`pull_request_target`), read
  only and with no secret in its job; the change is checked out as data after the toolchain, and a test reads the
  workflow for any other step. GitLab and Azure read the pipeline from the change: their definition must be protected
  with their own mechanisms. The target branch's toolchain script runs away from the change's checkout (before it exists
  on GitHub; from an empty folder elsewhere), and so do the toolchain installs. Found on the way: a change's
  `project.toolPaths` could put its own folder first on the gate's PATH (a `git` of its own); only absolute folders
  outside the checkout are added now.
- **The approval record's author (FU9).** The record was trusted when `github-actions[bot]` posted it, and every
  workflow posts as that account, some with agent-written text. The record is now a comment of its own posted as the
  PR bot, the gate trusts only the accounts the base branch names (none by default, never the shared CI account), and
  every other text the factory writes has its approval markers broken.
- **A pending adapter (SOL-11).** A new rule proved on a model could not land: its approval's pull request failed on
  the adapter test automation writes later. It now lands on its proof, its differential part pending, and application
  code in its area waits for the adapter, as tickets do.
- **The gate's inputs (SOL-02, SOL-12).** Paths git quotes (non-ASCII, spaces) are read NUL-separated, and the ticket's
  proof stage checks with the base branch's settings exactly as CI does.
- **What the surface check follows (SOL-05, SOL-06).** A recursive writer that nothing outside calls is named (the walk
  groups functions into their cycles), and imports come from the TypeScript compiler's syntax tree, with the denied
  patterns matched on the code without its comments.
- **Exact answers (SOL-13).** A lossless JSON reader: numbers by their exact decimal value (exponents included), any
  valid string, and mismatches shown as written.

### Council round 4 on the gate: what a verifier trusts, and where its model differs from the code (2026-11-26)

- **The gate's environment and sockets (CC-29, R4-1).** The Lean builds, `rulecheck`, `leanchecker` and the native
  verifiers ran with the gate's whole environment, and every sandboxed step could reach any local socket, the Docker
  daemon's included: the test-value member's change code started a container that rewrote the checkout, and a later
  rule passed on its planted bug. Every verifier run now goes through the gate's sandbox, whose environment is an
  allow-list (a kernel or pack names what its toolchain needs). Local sockets are allowed only in the step's own folder,
  plus on macOS the one path Roslyn fixes for its build host (`/tmp/<guid>`); on Linux `/run` is empty and the network
  namespace is the step's own. Each rule is read from a fresh export of the commit under test, its own.
- **The gate's settings and the owner's versions (SOL-16, SOL-17).** The tracker the approvals are read from came from
  the change's settings, so a custom tracker the change brought could answer for the owner; and an approval record
  named no version, so a ticket could restore a rule the owner had replaced. All settings now come from the base branch
  (a custom tracker's command runs from an export of it), every lock change is a version the record names, and the gate
  refuses an entry that is not newer than the one it replaces or the base's current one.
- **Outside the verified code, provable reads only (SOL-18, R4-2, CC-30; the owner's ruling).** Lists of reflective APIs
  kept missing routes (`({}).constructor.assign`, `getattr(builtins, "set" + "attr")`, `&o.Status`, an untyped `o`).
  The check now passes only what it can prove a read: an unknown receiver fails, and in the files that can reach the
  guarded type whatever reaches code the check cannot read fails (proven-rules.md, "Computed and reflective writes").

The trust audit. Each kernel accepts some code it never reads, assuming its contract. The gate refuses each in the
verified file, or beside it, and the round-4 attacks run on the real verifier:

| Kernel | What it trusts without reading | The gate |
| --- | --- | --- |
| OpenJML | a `native` method (JNI), an abstract or interface method, an override in a subclass | refuses `native` and bodyless methods and a class that is not `final` (the member's JNI attack, FU12) |
| Gobra | a function without a body (assembly, a linked symbol), `//go:linkname` and other directives, cgo | refuses a bodyless function, any `//go:` directive but `//go:build`, assembly, C and object files in the package; `import "C"` does not type-check (the member's assembly attack) |
| Nagini | `ContractOnly`, `Assume`, `Inhale`, `Exhale` (the word list), a compiled module or bytecode imported in place of the source | refuses an extension module, a package folder and a bytecode file of the verified module's name beside it |
| Verus | `external_body`, `external`, `assume_specification`, `uninterp`, `unsafe` (the word list and the attribute allow-list), a crate's build script | refuses a `build.rs` in the verified file's crate (real Verus: with the refusal mutated away, Verus proves the rule) |
| Lean | `extern`, `implemented_by`, `native_decide`, axioms (the word list; `leanchecker` replays the kernel) | a model kernel: the code is tied to the model by differential tests |

The runtime audit. Where a kernel's model of the arithmetic differs from what the code computes, a planted bug can be
proved. Each mismatch found is refused, or checked by a flag:

| Kernel | Mismatch | The gate | Evidence |
| --- | --- | --- | --- |
| Nagini | `//` and `%` by a negative number: Viper's are Euclidean, Python floors (R4-4) | refuses `//`, `%` and `divmod` by anything but a positive integer literal in the shipped code | both planted bugs on real Nagini: with the refusal mutated away, Nagini proves them |
| Nagini | true division, floats, `>>` of a negative number, `<<`, `**` | no mismatch found: Nagini rejects each planted bug itself | a planted bug for each on real Nagini, failing at `verify` |
| OpenJML | `float` and `double` (`0.1 + 0.2 != 0.3`) | no mismatch found: OpenJML rejects the planted bug itself | real OpenJML, failing at `verify` |
| OpenJML | integer overflow, division by zero | `--code-math=safe`, `--arithmetic-failure=hard` | round 2 (N1, T3) |
| Gobra | overflow on a defined integer type | refuses defined integer types in the verified file; `--overflow` checks the built-in ones | round 3 (R3-2) |
| Gobra | division and remainder | modelled as Go truncates (the member's run) | no refusal needed |
| Verus | signed `/` and `%` (truncating), `>>` of a negative number, a float comparison | no mismatch found: Verus rejects each planted bug itself (postcondition not satisfied) | a planted bug for each on real Verus, failing at `verify` |

Not covered by this audit: string and collection semantics (Python's negative indexes and slices, Java's string
identity), which no planted bug here exercised; the models of the libraries a verified file calls (Gobra's and
Nagini's stubs) are trusted as the verifiers ship them.

### The owner's rulings before round 5 (2026-11-26)

- **Pins from the base.** `install-toolchains` read the rules' pin files from the change, so a change could choose the
  version CI installs (it then failed at the hash, but the install had run). It now reads every pin from the base
  branch (the engine's own pin for a rule the base lacks), and checks each toolchain folder already there against its
  content record before any install line runs.
- **Blanket refusals everywhere.** The refusals of what reaches code the check cannot read applied only to files
  import-connected to the guarded type; a file reaching guarded objects through a global was outside them. They now
  apply to every source file of the pack's language in the app.
- **The parsers' tools.** The Go, JDK and Python the parse helpers run with were taken from PATH unverified, and the Go
  helper was cached in the temp folder. They are now verified by content records `install-toolchains` keeps in the
  parsers' folder, and the helper is built there and checked by its sha-256 on reuse.

### Council round 5 on the gate: rulings that close classes, not instances (2026-11-26)

Every earlier round fixed the reported instances and the next round found their siblings. These rulings close each class.

- **By name where types are not enforced (R5-1, SOL-21, SOL-22, R5-2).** A Python file rebound or rewrote the verified
  code (`code.f = g`, `Order.pay.__code__ = ...`), and TypeScript writes went through look-alike types, `for...of`
  targets and destructured writers; each passed because the check trusted declared types the language never enforces.
  TypeScript, JavaScript and Python are now judged by name (proven-rules.md, "Computed and reflective writes"): reserved
  names, dynamic stores, dunder attributes, the verified writers as values, and code runners by what they resolve to.
  The fixtures the old check allowed by type (`ok2.ts`, `ok1.py`, `ok2.py`) moved to the failing side.
- **Go by type, transitively (R5-2, mutant U5).** An assignment, copy, literal, append or escape whose type holds the
  guarded one at any depth fails; rows only the assignment check catches (`*o = *other`, `*o = <-ch`) are in the suite.
- **The statement as it runs (R5-4).** The verified file imports `spec` at run time from wherever the path finds one; a
  second `spec.py` with a `__eq__` that never matches made the release pay a cancelled order. The approved copy beside
  the verified file must equal the statement, and no other module of its name may exist in the app.
- **Arithmetic by a dunder call (R5-3).** `(7).__floordiv__(n)` divided as Python does while Nagini read Euclidean
  division. Every dunder attribute in the verified file is refused; the method spellings of each operator in Java and
  Rust fail at verify on the real verifiers.
- **The pack from the base (SOL-20).** A C# file added to a Nagini rule's area switched the pack that judged it. The pack
  comes from the base's lock, and a file of another language in the area fails.
- **The sandbox on macOS (R5-1, tests).** A step started an app through LaunchServices, which ran outside the sandbox
  and rewrote the next rule's export. Mach services are denied but an allow-list, with Apple events, LaunchServices and
  `open`; every process a step starts is killed when it ends, and one that left its group fails the step; each rule's
  export is hashed again from its bytes before its files are read and after its verdict.
- **Toolchains under the home (ruling I).** A Nagini venv whose base Python lives in the home (uv, pyenv) failed closed
  unless PATH happened to name the home's tools. The base Python is readable now, checked against its parser record.

### Council round 6 on the gate: what the language and the OS enforce (2026-11-27)

Round 6 found the same groups again (another rebinding of the verified Python code, an interposed object, a code runner
the lists missed, a sandbox leak), so the rulings lean on what the language or the OS enforces instead of longer lists
of bad names.

- **The surface check on every change (R6-2, C6-A).** A writer added outside the area shipped until the next change to
  it. While a native rule exists its surface check runs on every pull request, with no verifier.
- **Python by allow-list (R6-1, C6-B to C6-E, SOL-23 to SOL-25).** `gc`, `operator.attrgetter`, `timeit`, `doctest`,
  `pickle`, `sys.modules`, `sys.settrace`, an imported name rebound (`code.CANCELLED = 99`), an `int` subclass whose
  `__eq__` lies, a property subclass of the verified class: each passed the gate and paid a cancelled order. A file
  outside the verified one now imports only the standard-library modules the pack allows, the app's own modules and its
  declared dependencies (trusted like the toolchain, a known limit), with per-module attribute lists for `sys`,
  `operator` and `threading`; dunder-shaped strings, frame attributes, subclasses of the verified classes or the scalar
  types, and a class member named like a guarded field fail; the verified file's imports are reserved, and its guarded
  class is marked `@final`.
- **What Python loads (C6-D).** A package folder, bytecode or extension module of the statement's name passed. Each
  native kernel now names the files its run-time lookup could load as the verified module, the statement or the
  contract library, anywhere in the app; only the verified file and the approved copy beside it may exist.
- **TypeScript's state is `#private` (SOL-23 to SOL-25).** A Proxy over the order, a subclass, a computed name for a
  writer and a `data:` import each passed the real gate. The guarded fields and the non-entry writers are ES `#private`,
  which the runtime enforces; `extends` of the state's classes, `Proxy`, `Reflect`, and loads that are no literal
  relative, built-in or declared specifier fail.
- **Java by resolution, every listed language checked (SOL-24, SOL-26).** `var m = Order.class.getDeclaredMethod(..)`
  never named `Method`; javac now attributes the app's files and refuses reflection and method handles by type. A
  Kotlin file in the app wrote Java's package-private state unread; a rule now fails while the app holds a language its
  pack lists and no check reads.
- **The macOS sandbox denies by default (C6-F, C6-G).** cfprefsd wrote a preference into the real home and read a hidden
  one; a step read the gate's `GITHUB_TOKEN` from its parent's starting environment. The profile is now default-deny,
  and the gate's steps run from a worker no secret-holding process is above.
- **Closed before round 7: no process holds a secret while a step runs (limits 1, 2 and 6).** Round 6 kept the worker
  under the gate's process, which still held `GITHUB_TOKEN`, and the ticket stage ran its steps from the pipeline's
  process. The gate is now two commands: `factory rules approvals --out <file>` reads the owner's records with the
  token and exits, and `factory rules gate --approvals <file>` runs with every credential removed (CI `exec`s it through
  `env -u`) and refuses to start while it holds one. The ticket stage runs its checks and proofs from a credential-free
  worker; the prover agent's credentials reach the worker on standard input and only agent runs get them. A probe that
  reads every process of the user with `KERN_PROCARGS2` finds the token nowhere in either flow, and finds it in a live
  process that holds it. Model rules get the surface-only check on every change too, through the same code path; one
  whose adapter is pending says it waits for it.
- **The owner's record covers the whole lock entry (FU-S1).** Its tool and pack too: `tool` decides whether an adapter
  needs a council's verdict.

### Council round 7 on the gate: close groups, not instances (2026-11-27)

Round 7 found members of the same groups again, each passing the real gate (and, for Python and TypeScript, paying a
cancelled order at run time). The rulings close each group at its source.

- **One credential predicate (R7-CC-1).** The gate's own credential pattern missed `AZURE_DEVOPS_PAT`, the Azure Boards
  token, which redaction knew. Redaction, the gate's refusal to start, `factory rules credentials` and the ticket
  worker now ask one function (`redact.mjs` `isCredential`): redaction's names, the gate's, and every `${NAME}` the
  config's host and tracker name.
- **One TypeScript load reader (R7-CC-2).** `import vm = require('vm')` passed the surface check (its reader missed what
  the import list's read). Both read loads with `loads.mjs` `loadOf`; `require` and `module` used as values, and
  `process.mainModule`, fail.
- **Test files by the pack's test roots (R7-CC-3, SOL-30).** The gate skipped any file whose name looked like a test
  (`latest.py`, `Contest.java`, a `spec/` package), with the analysis fix loop's pattern. A file is now a test only under
  its pack's `surface.tests` roots, which do not ship; every other file is checked, and shipped code may not load a test.
- **Python attribute allow-lists (R6-1 rest, SOL-29).** `typing.get_type_hints` evaluated a string annotation,
  `string.Formatter` and `logging.config` resolved a dotted string to `__dict__` or `__globals__`, `argparse`,
  `functools.update_wrapper` and `logging.config.dictConfig` stored an attribute named by a string, and `p = sys.path`
  wrote the read-only path through an alias. Every allowed standard-library module now has an attribute allow-list
  without them, a read-only attribute is read in place only, a module attribute is never stored, and the dunder check
  also refuses the pieces a dunder name can be built from.
- **No lying values in Python (SOL-28).** An `IntEnum` and a class with no base at all lied through `__eq__` and
  `__index__`. Outside the verified file a class defines only the dunders the pack lists, and no class subclasses an
  enum or numeric type.
- **TypeScript: every member but the entry points is `#private` (SOL-27).** A writer through `const self = this`, and a
  static writer of another order, were missed by the writer list and called by a computed name. The rule no longer
  reads bodies: every member of the guarded class that can run code is `#private` unless it is an entry point.
- **No compiled code beside a native rule (SOL-31).** A sourceless `.pyc` imported as an own module, and a `.class` in
  the resources loaded by `Class.forName`, ran unread. While a native rule exists, any compiled form a pack lists
  (`surface.compiled`) fails at the `compiled` step.
- **Known limits, documented.** An app that writes its own files at run time (opus R7-1: `open(".../spec.py", "w")`)
  runs code no check read; the release ships the app's files read-only. One `spec` module per Python or Java app.

### Council round 8 on the gate: the rest of the same groups (2026-11-27)

Round 8 found members of round 7's groups that the fixes left open, each passing the real gate as proved.

- **One reader of the member a node names (R8-CC-1).** `const { constructor: F } = fn`, `fn['constr' + 'uctor']`, the
  CommonJS wrapper's `arguments[1]` (its `require`), a shorthand `{ require }` and `globalThis.process.mainModule`
  reached `Function` and the module loader past a reader of spelled accesses. Every TypeScript rule reads members with
  one function (destructurings, parameters and assignment patterns included); the pack's `process` members fail on any
  receiver; module-level `arguments` and a shorthand `{ process }` fail; and outside the state's files a member read by a
  key that is neither a literal nor a number fails (a `Map` replaces an object read by string keys).
- **Nothing carries the guarded class's `#private` access out (SOL-32).** A closure returned by an entry point, passed
  to a callback or stored on a global by a static block wrote `#status` from outside. The guarded class has no static
  block, no function made inside a member that uses a `#private` name, and no `#private` method taken as a value.
- **No class made from a dict of names (R8-1, SOL-33).** `enum.IntEnum("S", {...})`, `abc.ABCMeta(...)`,
  `[type][0](...)` and `type(int)(...)` made a lying `int` with `__eq__` keys built by `%c` or `bytes(...).decode()`.
  Two layers: the verified function checks each scalar parameter's exact type at entry (`if type(x) is not int: raise
  Exception(...)`, which Nagini proves with an `Exsures` naming exactly those cases and a link check that requires the
  exact types), and outside the verified file every class-making call fails (`type` only called on one argument and
  compared, a metaclass only as a `metaclass=` keyword, no call of an enum type).
- **The package search path is the package's own (C7-A'').** `src/__init__.py` put another folder first on its
  `__path__`. A dunder name is refused like a dunder attribute.
- **The one-place import checks run on every change (C7-A').** A module the verified import could load in its place
  passed when committed outside the rule's area; the shadow and run-time-lookup checks run on every change now, like
  the compiled-code check.
- **Java's test root and class loading (SOL-34, SOL-35).** `src/main/java/shop/src/test/` matched `**/src/test/**`
  and shipped unread, loaded through `ServiceLoader`; a `ClassLoader` subclass defined a class from a `.dat` resource.
  `src/test/` is a test root only right under a module's build file, shipped code may not name a test class, and class
  loaders, `ServiceLoader`, `Class.forName` and `newInstance` fail by resolution.
- **An import of the verified function is a read (R8-2).** pyright marks the name in `from src.order.code import step`
  a write, so a plain caller failed; Python's parse places the import and the classifier reads it as a read.

### Council round 9 on the gate: judge by form, kind and name (2026-11-27)

Round 9 found members of round 8's groups that passed the real gate as proved. The rulings close each group by what a
construct is, never by a type or a spelling the change controls.

- **A member taken by its name as a string (R9-CC-1).** `Object.getOwnPropertyDescriptor(Object.getPrototypeOf(fn),
  'constructor').value` reached `Function`, and the same on `process` reached `mainModule`. The descriptor functions,
  `getPrototypeOf`, `setPrototypeOf`, and `Object.entries` and `Object.values` but on an object literal fail by
  resolution (the pack's `blanket`, pack data).
- **A key is a number by its form (R9-CC-2).** A key the checker typed as a number (`JSON.parse`, a cast, a JSDoc type,
  a function's declared return) was `'constructor'` at run time. A computed key passes only as a numeric literal, a
  `for` loop's counter declared from one and stepped by one, or arithmetic and unary `+`, `-`, `~` over those.
- **Entry points by name and kind, and a synchronous class (SOL-36, SOL-37).** A `static pay(o)` or `static Order(o)`
  was exempt from the private rule by its name and wrote `#status` of any order; an async `cancel` wrote it after its
  first `await`, after the adapter had read the status. Every member of the guarded class is `#private` but an entry
  point of its declared kind (`static make` names a static member), and the class has no async function, generator,
  `await` or `yield`.
- **Class makers by name (R9-CC-3).** A maker an app module imported and re-exported passed a second, standard-library
  only resolver. Makers are judged by the name a name or an attribute ends in, like the scalars, and the enum types are
  stated once (`enums`).
- **Every parameter guarded, by a plain name (R9-1, SOL-40, C9-2).** `s: 'int'` and `Annotated[int, 0]` needed no guard,
  Nagini read them as `int`, and the release paid `step(uuid.UUID(int=2), True)`. Every parameter of every verified
  function has a plain-name annotation and its exact-type guard, after only the docstring and the contract calls.
- **The JDK from an allow-list (SOL-38).** `java.beans.Statement` and `Expression`, an `XMLDecoder` reading a resource,
  and `ResourceBundle.getBundle` of a built name reflected and loaded by strings. Java code uses only the JDK packages
  the pack lists, and the by-name loaders inside them fail by resolution.
- **A Java module is one the root build declares (SOL-39, C7-B'').** An empty `pom.xml` planted in `src/main/java/shop/`
  made its `src/test/` a test root again. Only the root and the modules its build declares count, never one inside a
  source tree, and none when a build file moves its source folders.
- **No symbolic link beside a rule (C9-1).** A folder link from shipped code into the test root shipped the test writer
  under a shipped path, for Python and Java, and a TypeScript import through it passed a model rule the same way. Any
  link fails closed while any rule exists (the ruling named native rules; the TypeScript row showed the group is every
  rule's).
- **CI reads the credentials of the base it gates (FU-R9-3).** The snippet passes `--base` to `rules credentials` too.

### Council round 10 on the gate: inputs, build files and gitlinks (2026-11-29)

Round 10 found three groups that still passed as proved. The rulings close each by what the gate can know without
trusting the change.

- **Java has no test root (R10-CC-3, C10-1, SOL-42).** A word list over build files decided whether `src/test/` ships:
  a `<sourceDirectory>` on a line with an `http://` (the comment strip read `//` in XML), a parent POM, Kotlin's
  `sourceDirs`, Gradle's `apply from` and `<testOutputDirectory>` each shipped a test-root writer that passed. The build
  decides what ships and nothing the gate reads can tell, so the exemption is gone: every Java file is checked, tests
  included, and a Kotlin test fails at `languages`. The cost: Java test code uses no reflection and builds guarded
  objects through their entry points. `javaPackage` reads comments as javac does (`stripCComments`).
- **No submodule beside a rule (C10-2, SOL-43).** A gitlink is one entry too, and the gate's worktree export never holds
  its files, which a recursive clone builds with the app. It fails at `links` like a symbolic link.
- **An entry point reads only what the adapter passes (SOL-41).** `pay(force)`, `arguments.length`, `other.#status`, a
  constructor argument, a setter beside the getter entry and a module `let` each paid a cancelled order while the
  adapter called `pay()`; on dotnet, `Pay(bool force = false)`. Each entry point's exact parameter list is part of
  `surface.json` (locked with the adapter); the gate refuses other parameter lists, default, optional and rest
  parameters, `arguments`, setters as entry points, `#private` access on anything but `this` (C#: a write of another
  object's guarded state), and mutable module or static state in the state's file.
- **Spread and shorthand (R10-CC-1, R10-CC-2).** `Object.entries({ ...process })` handed out `mainModule` by its string
  name: a literal with a spread is no written-out literal. A counter set by `({ i } = { i: 'constructor' })` passed the
  counter rule's own name lookup: the counter rule reads names with the file's one reader (`bindingOf`).
- **The builtin rule and the receiver (C10-3, FU-S7, FU-R10-1, FU-R10-2).** A parameter named `int` made the guard read
  it, a module `type = ...` would make every guard a no-op, `@sm` or `@builtins.staticmethod` exempted a method's first
  parameter, and a contract call ran a value's `__repr__` before the guards. The verified file binds no builtin's name,
  takes `staticmethod` only as a bare decorator, checks a method's `self` against its class, and its contract calls
  read only names, literals, comparisons, `Result()`, `Old(x)`, `type(x)` and the statement's functions.

### Council round 11 on the gate: reads, test folders and attributes (2026-11-30)

Round 11 found members of round 10's groups that still passed as proved, each because a check listed what to refuse.
The rulings list what is allowed instead, or drop the exemption.

- **What an entry point reads, by an allow-list (R11-1, SOL-44, C11-2, FU-S8).** `this.force` (never declared),
  `hook.force` on a function of the state's file, `Order.force` on the guarded class, an imported object's property, a
  C# public field and a `static readonly bool[]` each paid a cancelled order while the adapter called `pay()`. The
  per-spelling checks (TypeScript's module state and its frozen values, C#'s static rule) are gone. In the guarded
  class, and in what it calls or constructs in the state's file, a read may only be a parameter or a local, a private
  field of `this` (`#private` in TypeScript; in C# also the guarded state, a private auto-property, a property with a
  body), a constant holding a primitive literal (in C# also an enum member and a `static readonly` primitive holding a
  literal), or a call of a function (of the file, read in turn; an imported one was the model-pack limit until round 13,
  SOL-57: what the class calls in any file of the app is read in turn now). TypeScript reads it with the compiler's checker, C# with Roslyn's semantic tokens and definitions (no C# parser is in
  the toolchain, and the server already runs in the gate's sandbox). The input rule runs from one pack key,
  `surface.entries` (FU-R11-3).
- **No test root in any pack (SOL-45).** An SDK-style csproj compiles `tests/**` by default, and a `[ModuleInitializer]`
  there installed a reflective writer the gate never read; Python's packaging and Rust's `#[path]` can ship theirs the
  same way. As for Java in round 10, the build decides and the gate cannot trust it, so `surface.tests` is gone from every
  pack and every file is checked under the same rules. The cost: test code follows the rules shipped code does.
- **Git attributes (C11-1).** `export-subst` expanded `$Format:%n$` in a comment into a line of code in `git archive`'s
  copy, which GitHub's source tarballs and archive-based builds ship. While any rule exists, a file whose resolved
  attributes change its bytes on checkout or in an archive (`export-subst`, `export-ignore`, `filter`, `ident`,
  `working-tree-encoding`, an `eol` but `lf`, `text` without `eol=lf`), or a `.gitattributes` setting one of the first
  six, fails at the `attributes` step on every change.
- **Python (C11-3, N7).** A PEP 695 type parameter (`def step[int](...)`) made `int` a TypeVar inside the function;
  every type parameter of the verified file is refused by the builtin rule. A contract call's keyword argument
  (`note=print(s)`) has its own row.

### Council round 12 on the gate: what Roslyn loads, what the build compiles, plain values (2026-11-30)

Round 12 found inputs that paid a cancelled order while the gate said proved, each because a check took a missing or
partial answer, or a binding, at its word.

- **C# fails closed on what Roslyn did not load (SOL-46, C12-1).** The gate's export sat under macOS's temp folder, a
  link; Roslyn knows a project's files by their real paths, so it read the export's files as loose ones, answered no
  semantic tokens and no references, and the check saw no reader and no writer. A csproj line that moved the guarded
  file out of the solution's project did the same on any OS. Every path is resolved through its links first (the
  export, the steps' folders, the checkout the surface check reads), the server must hold every checked file in a
  project it loaded (its `_vs_getProjectContexts` answer, never the miscellaneous files), and an empty token answer fails.
- **What compiles is what is checked (SOL-46, SOL-47).** A `.inc` file and a file a build target wrote compiled into
  the app and installed a reflective writer no check read. The dotnet pack evaluates the app's projects in the gate's
  sandbox (MSBuild evaluation and preprocessing, Debug and Release, each target framework; no target runs) and fails
  unless the solution's projects compile exactly the tracked `.cs` files the checks read; a project outside the
  solution compiling app files, an analyzer from the repository, a project referenced as an analyzer, and a target or
  task declared in any file of the app the build imports each fail. After the round the lead ruled the conditions too:
  what decides the compiled files names only Configuration, TargetFramework and the project's own folders (an
  environment variable, a property function, an item or metadata there fails), and any `#if` or `#elif` in an app C#
  file fails at its line (Roslyn reads Debug's symbols, the release build compiles Release's).
- **One body per call (R12-1, C12-3).** A function or class of the TypeScript state file that the file rebinds, or
  declares twice (CommonJS), and a C# virtual method overridden in another file ran another body than the one the input
  rule read. A called function or class of the state's file, and the guarded class itself, must be declared once and
  never assigned; a C# guarded class must be `sealed` or `static` and not `partial`.
- **Plain values only (SOL-48, C12-4).** An error the class threw and kept, and an object in a private field it handed
  out, came back with a member another file had set. No member of any value but `this` is read in the guarded class
  and what it calls (a C# property pattern included), and in C# its fields, auto-properties and entry parameters are of
  a primitive type, a string or an enum; `internal` counts as not private.
- **Globals (SOL-49).** `Error = ...` in another file replaced the library error the input rule trusts. A write of a
  global binding or of a member of one fails in every TypeScript and JavaScript file; a global an app's `.d.ts`
  declares is no library global.
- **Reads by syntax and by text (R12-CC-1, C12-2).** A destructuring shorthand's default and an instantiation
  expression were skipped as non-reads, and a method named `nameof` turned `nameof(x)` into a call the C# reader
  skipped by its text. The shorthand rule has one reader again, only a heritage clause skips its expression, the C#
  reader skips `nameof` only where Roslyn classifies it as the operator, and a member named `nameof` in the guarded class
  fails.
- **The rendered launcher (the owner's open item, decided by the lead).** `.factory/bin/factory.cmd`, committed with
  `text eol=crlf`, is exempt from the export and attribute checks while it is byte for byte the factory's template.
- **Verifier steps run asynchronously (follow-up 7).** Every proof step (each Lean build, rulecheck, the kernel replay,
  a native verifier), the adapter's build and each side of the differential test run without blocking the gate, each
  within its own limit (`rules.verifierTimeoutSec`, new, 1800 s; the differential-test settings for the adapter and its
  sides). The gate's own parsers stay synchronous, held to `rules.parseTimeoutSec`.

### Council round 14 on the gate: the use case decides, and eShop passes (2026-12-01)

From round 14 the council scores only what a well-meaning agent could write by accident or as a shortcut; deliberate
evasion is a documented limit (proven-rules.md, "What proven rules protect against"). Round 14 found such changes the
gate missed, and ordinary code on eShop it refused.

- **The area holds the code the rule runs (SOL-59).** Since round 13 the input rule reads what the entry points call in
  any file, but the gate proves a rule only for a change to its area, so a later ticket that edited only such a helper
  ran the surface check alone. The surface check now fails when the code read reaches a file outside the area, naming
  it, and the owner widens the area once.
- **C# state outside the class (acceptance A).** An auto-property of another file (a static feature flag, a base
  class's) and a base class's private field read through a base method are state code the entry points never run can
  set: each fails.
- **EF Core writes a private field (R14-CC-2, C14-EF).** Its `ExecuteUpdate`/`SetProperty`, `Property(...).CurrentValue`
  and `SetValues` forms that name the guarded member or its entity's entry fail in every file; database writes in
  general are a documented limit.
- **Write-only events (C14-EV, SOL-60).** A call of the object's own method that only appends its argument to a private
  list is an output; reads of the list still fail. eShop's `Order` keeps its domain events, with two edits that keep
  what it does and the stock-rejected method taking the names as a string.
- **Build rules per project (C14-MAUI, SOL-61; acceptance B).** The MSBuild rules apply to the projects that compile or
  reference the rule's files, so eShop's MAUI projects and an unrelated test project's target no longer block;
  `DefineConstants` is judged like the other deciding properties, and `#if` fails in every file the code read reaches.
- **TypeScript packages (SOL-62, R14-CC-1, acceptance D).** The import check reads `package-lock.json` (the gate's
  export has no node_modules), workspace packages are the app's code by their real path, a package's function passes
  only when `surface.json` `trustedPackages` lists it, and Node's built-in modules are outside state.

### Council round 15 on the gate: eShop's real repository in Linux CI (2026-12-01)

Round 15 ran the dotnet gate on eShop's real repository in the gate of record's setup, a Linux container with an empty
NuGet cache, and found it could not get past its restore. It also found two C# changes an agent could write that the
gate missed.

- **The rule's projects only (SOL-64, C15-RESTORE, acceptance E).** The prepare step restored the whole solution, and
  eShop's MAUI apps need workloads no Linux runner can install. The gate now writes a solution filter of the rule's
  projects, the projects that reference them and what those reference (scope.mjs, from the project files as written),
  and restores and loads only that. The evaluation checks that no project it counts as the rule's was left out. NuGet
  MSBuild SDKs (Aspire's AppHost, MSTest) resolve from the restore's own folder, and C# no longer distrusts every
  receiver of a file that casts. `scripts/rules/test/eshop-ci.test.mjs` reruns the proof.
- **The event argument (SOL-63, acceptance F).** Only the event's data in `AddDomainEvent(...)` goes unread: a call
  there is read, so a flag in a transition helper called there fails.
- **Serializers and EF names (acceptance G, C15-EF-NAME, R15-CC-1).** A serializer attribute on the guarded state or the
  property exposing it fails; EF Core's write forms know any property whose getter returns the field, and lambdas with
  parentheses or a type.

### Council round 16 on the gate: the rest of eShop, keywords in strings (2026-12-01)

Round 16 found the gate refusing ordinary code on the apps it exists for, and one EF Core write it missed.

- **Every project's SDKs (SOL-65).** The restore takes only the rule's projects, but the evaluation reads every
  project offline, so a rule in eShop's PaymentProcessor failed on the Aspire functional tests' SDK on a fresh runner.
  The prepare step now fetches every MSBuild SDK the checkout names from NuGet. The eShop CI proof adds that rule.
- **Keywords in strings (acceptance H).** `dynamic`, `Unsafe.As` and Rust's `unsafe` were matched inside string
  literals, so a log message blocked every rule. The deny patterns now read the code without its strings, but the EF
  Core forms that name the member in one.
- **EF Core's `Member` (R16-CC-1).** `Member("_status").CurrentValue` is refused like `Property(...)`; writes that pick
  the member through EF Core's metadata are a documented limit.
- **Clean code.** One placeholder fill for the steps' variables, one scope-module loader, one project-graph walk, the
  pack's own CI install lines in the eShop proof, and a language server's own error output in its failure.

### Council round 17 on the gate: verbatim strings (2026-12-01)

Round 17 found one fail-open that round 16's string reading brought in.

- **Verbatim strings (SOL-66, acceptance H2).** `@""""`, the usual C# way to write one quote, was read as a raw
  string, so the rest of the file was blanked and an EF Core write, a reflection write and a `dynamic` after it passed.
  A string with `@` is now verbatim whatever quotes follow its first, and a string with no end stays code, so a misread
  fails closed.
- **Clean code.** One way to blank what the lexer found; the restore fetches the SDKs of the MSBuild files the
  evaluation reads, never of an ignored build output; a failed scope module is named by its file.

### Council round 18 on the gate: raw strings, and a lock two processes held (2026-12-02)

Round 18 found two more string forms the reader misread, and the cause of the gitops row that failed on one machine.

- **`$$` templates and raw strings ending in a backslash (acceptance H3).** In `$$"""class {{name}} {"""` the single
  brace was read as a field, and `"""C:\temp\"""` was read as escaping its closing quote. Each read on to the next raw
  string in the file, so an EF Core write, a reflection write and a `dynamic` between them passed. A raw string's field
  now opens at as many braces as its prefix has `$`, and a one-line raw string has no escapes (a Java text block, which
  has them, starts a line).
- **The worktree lock (the gitops race).** A lock file was created empty and then written, so a waiter that read it in
  between found no holder and took it too, and two `git worktree add` ran at once. A lock file is now created with its
  holder in it (a hard link of a written file), and one released while a waiter reads it is left to its next try.
- **Wording.** The MSBuild list holds the app's files as git lists them, tracked and untracked but not ignored.
