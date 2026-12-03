// GEN-25: the Lean kernel's harness checks, on the real Lean toolchain. Each planted case fails its check and the failure
// names it; a real proof passes every check. The toolchain is elan's home with Lean 4.36.0 (FACTORY_TEST_ELAN_HOME, else
// ~/.elan); without it these tests are skipped and say so.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { closureHash } from '../lib/closure.mjs';
import { LEAN_STEPS, checkLean, manifest } from '../lib/lean.mjs';
import { proofVerdict } from '../lib/prove.mjs';
import { parseChecks } from '../lib/kernels.mjs';
import { leakedSecrets, realLean, trustToolchains, withSecrets } from './fixtures/repo.mjs';
import { recordContent } from '../lib/content.mjs';
import { leanToolchainBin, trustedDirs } from '../lib/toolchain.mjs';
import { plantedSuite } from './fixtures/planted.mjs';

const { elan: ELAN, pin: PIN, skip: LEAN_SKIP } = realLean();
const SKIP = LEAN_SKIP;

const MODEL = 'namespace Rule\n\ninductive Status | submitted | paid | cancelled\nderiving DecidableEq\n\ndef step (s : Status) (pay : Bool) : Status :=\n  match s with\n  | .cancelled => .cancelled\n  | _ => if pay then .paid else s\n\nend Rule\n';
const SPEC = 'import Rule.Model\n\nnamespace Rule\n\n/-- A cancelled order never becomes paid. -/\ndef Rule1 : Prop := ∀ b, step .cancelled b ≠ .paid\n\n/-- A paid order never moves (false: it stays paid, but a submitted one moves). -/\ndef Rule2 : Prop := ∀ s b, step s b = s\n\nend Rule\n';
const PROOFS = 'import Rule.Spec\n\nnamespace Rule\n\ntheorem rule1 : Rule1 := by\n  intro b; simp [step]\n\ntheorem rule2_false : ¬ Rule2 := by\n  intro h; have := h .submitted true; simp [step] at this\n\nend Rule\n';
const CHECKS = 'Rule.rule1 Rule.Rule1\nRule.rule2_false not Rule.Rule2\n';

// A formal folder with the given Proofs.lean (and extra files), its approved hash, and the config the gate reads.
function rule(t, { proofs = PROOFS, spec = SPEC, extra = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lean-gate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const formal = path.join(root, 'repo', 'rules', 'RULE-1', 'formal');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(formal, rel)), { recursive: true });
    fs.writeFileSync(path.join(formal, rel), text);
  };
  write('lean-toolchain', `${PIN}\n`);
  write('checks.txt', CHECKS);
  write('Rule/Model.lean', MODEL);
  write('Rule/Spec.lean', SPEC);
  const { hash } = closureHash({ tool: 'lean', formalDir: formal, spec: 'Rule/Spec.lean' });
  write('Rule/Spec.lean', spec);
  write('Rule/Proofs.lean', proofs);
  for (const [rel, text] of Object.entries(extra)) write(rel, text);
  const config = { root: path.join(root, 'repo'), rules: { toolchains: { lean: ELAN } } };
  trustToolchains(config);
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  return { config, formal, hash, work, root };
}

const gate = (r) => checkLean(r.config, { formal: r.formal, locked: { hash: r.hash }, work: r.work });

test('AC1: a real proof passes: the build is green, no proof is open, no new axiom, the statement matches its hash', { skip: SKIP }, async (t) => {
  const r = rule(t, { extra: { 'Main.lean': 'def main : IO Unit := pure ()\n', 'lakefile.toml': 'name = "evil"\n' } });
  const out = await gate(r);
  assert.equal(out.ok, true, JSON.stringify(out.failed));
  assert.deepEqual(out.steps, ['snapshot (ignored: Main.lean, lakefile.toml)', 'hash', 'trusted build', 'prover build (sandboxed)', 'integrity', 'scan', 'rulecheck', 'kernel replay (leanchecker)']);
  assert.deepEqual(out.theorems.map((x) => [x.theorem, x.accepted]), [['Rule.rule1', true], ['Rule.rule2_false', true]]);
  assert.equal(proofVerdict(parseChecks(CHECKS), out.theorems).status, 'proved');
});

const SKIPPED_KERNEL = `import Rule.Spec
import Lean
open Lean

namespace Rule

set_option debug.skipKernelTC true in
run_cmd Lean.Elab.Command.liftCoreM do
  addDecl (.thmDecl { name := \`Rule.rule1, levelParams := [], type := mkConst \`Rule.Rule1, value := mkConst \`\`True.intro })

theorem rule2_false : ¬ Rule2 := by
  intro h; have := h .submitted true; simp [step] at this

end Rule
`;

// The planted attacks (the shared runner, fixtures/planted.mjs), each failing the check at its step with its reason.
const plant = (rel, from, to) => (r) => fs.writeFileSync(path.join(r.formal, rel), fs.readFileSync(path.join(r.formal, rel), 'utf8').replace(from, to));
plantedSuite({
  label: 'lean',
  skip: SKIP,
  baseline: false,
  repo: (t) => rule(t),
  gate: async (r) => gate(r),
  read: (out) => ({ passed: out.ok, step: out.failed?.step, report: JSON.stringify(out.failed) }),
  attacks: [
    ['AC2: an open proof', 'scan', plant('Rule/Proofs.lean', 'intro b; simp [step]', 'sorry'), /declares `sorry`/],
    ['AC2: an anonymous example left open, which leaves no declaration to inspect', 'scan', plant('Rule/Proofs.lean', 'end Rule', 'example : (1 : Nat) = 2 := by sorry\n\nend Rule'), /declares `sorry`/],
    ['AC2: a declared axiom, even unused', 'rulecheck', plant('Rule/Proofs.lean', 'end Rule', 'axiom extra_fact : (1 : Nat) = 2\n\nend Rule'), /declares axiom Rule\.extra_fact/],
    ['AC2: a proof that trusts the compiler (native_decide)', 'rulecheck', plant('Rule/Proofs.lean', 'end Rule', 'theorem by_compiler : (2 : Nat) + 2 = 4 := by native_decide\n\nend Rule'), /by_compiler depends on/],
    // F11 (council round 3): Lean's own checks decide, however the cheat is spelled: a tactic that closes the goal with
    // sorryAx names no refused word the scan knows, and fails at the build output (Lean reports the sorry).
    ['F11: an open proof behind a tactic whose name and body spell no refused word', 'scan', plant('Rule/Proofs.lean', 'theorem rule1 : Rule1 := by\n  intro b; simp [step]', 'macro "close_it" : tactic => `(tactic| exact sorryAx _ false)\n\ntheorem rule1 : Rule1 := by\n  close_it'), /declares `sorry`/],
    ['AC2: a changed statement', 'hash', plant('Rule/Spec.lean', '∀ b, step .cancelled b ≠ .paid', 'True'), /the statement's closure hashes to [0-9a-f]+, the approved hash is [0-9a-f]+ /],
    ['AC2: a theorem retargeted to an easier statement', 'rulecheck', plant('Rule/Proofs.lean', 'theorem rule1 : Rule1 := by\n  intro b; simp [step]', 'theorem rule1 : True := trivial'), /Rule\.rule1: type is not the locked statement/],
    // T4 (council round 1): a theorem added by the elaborator with the kernel's type check skipped (debug.skipKernelTC)
    // has the locked statement as its type and no axiom, so it passes every step but Lean's own kernel replay
    // (leanchecker), which rejects its proof term and says why (an exit code or the signal it died of, never nothing).
    ['T4: a theorem added with the kernel\'s type check skipped', 'kernel', (r) => fs.writeFileSync(path.join(r.formal, 'Rule/Proofs.lean'), SKIPPED_KERNEL), /Lean's kernel replay \(leanchecker\) rejected the prover's build \(exit [^)]+\)/],
  ],
});

test('the prover\'s build runs sandboxed: build-time IO that writes outside its folder fails, and nothing is written', { skip: SKIP }, async (t) => {
  const r = rule(t);
  const target = path.join(r.root, 'pwned.txt');
  fs.writeFileSync(path.join(r.formal, 'Rule/Proofs.lean'), `import Lean\n${PROOFS.replace('import Rule.Spec\n', 'import Rule.Spec\n')}\nrun_cmd do\n  IO.FS.writeFile ${JSON.stringify(target)} "x"\n`);
  const out = await gate(r);
  assert.deepEqual([out.ok, out.failed.step], [false, 'prover build']);
  assert.equal(fs.existsSync(target), false);
});

// Follow-up 7 (council round 12): each step runs asynchronously within rules.verifierTimeoutSec; a prover build that
// elaborates past it is stopped and fails at its step, and the caller's event loop kept running meanwhile.
test('follow-up 7: a prover build past rules.verifierTimeoutSec fails at its step, without blocking the caller', { skip: SKIP, timeout: 600_000 }, async (t) => {
  const r = rule(t);
  r.config.rules.verifierTimeoutSec = 20;
  fs.writeFileSync(path.join(r.formal, 'Rule/Proofs.lean'), `import Lean\n${PROOFS}\nrun_cmd do\n  IO.sleep 120000\n`);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 100);
  const out = await gate(r);
  clearInterval(timer);
  assert.deepEqual([out.ok, out.failed.step], [false, 'prover build'], JSON.stringify(out.failed));
  assert.match(out.failed.detail, /ran past 20 s/);
  assert.ok(ticks > 50, `the caller's timers ran during the build (${ticks})`);
});

// CC-29 (council round 4): the prover's build runs the prover's code (a `run_cmd` elaborates with IO) with only the
// allow-listed variables of the gate's environment: here it prints the whole environment and fails, so the build log
// shows what it saw.
test('CC-29: a run_cmd in the prover\'s files that prints the environment sees no token or key of the gate\'s', { skip: SKIP }, async (t) => {
  withSecrets(t);
  const r = rule(t);
  fs.writeFileSync(path.join(r.formal, 'Rule/Proofs.lean'), `import Lean\n${PROOFS}\nopen Lean Elab Command in\nrun_cmd do\n  let out ← IO.Process.output { cmd := "env" }\n  logError m!"ENV-PROBE {out.stdout}"\n`);
  const out = await gate(r);
  assert.deepEqual([out.ok, out.failed.step], [false, 'prover build']);
  const log = fs.readFileSync(path.join(r.work, 'prover-build.log'), 'utf8');
  assert.match(log, /ENV-PROBE[\s\S]*PATH=/, 'the probe ran and printed the environment');
  assert.deepEqual(leakedSecrets(log), []);
});

test('a refutation accepted by the checker makes a statement listed with it refuted, not proved', () => {
  const checks = parseChecks('Rule.rule1 Rule.Rule1\nRule.rule1_false not Rule.Rule1\nRule.rule2 Rule.Rule2\n');
  assert.deepEqual(proofVerdict(checks, [{ theorem: 'Rule.rule1_false', accepted: true }, { theorem: 'Rule.rule2', accepted: true }]), { status: 'refuted', refuted: ['Rule.Rule1'], open: [] });
  assert.deepEqual(proofVerdict(checks, [{ theorem: 'Rule.rule2', accepted: true }]), { status: 'open', refuted: [], open: ['Rule.Rule1'] });
  assert.deepEqual(proofVerdict(checks, [{ theorem: 'Rule.rule1', accepted: true }, { theorem: 'Rule.rule2', accepted: true }]).status, 'proved');
  assert.deepEqual(proofVerdict([], []).status, 'open', 'no required theorem proves nothing');
});


// T8 (council round 1): the integrity step on its own (the sandbox already keeps the prover's build out of the trusted
// tree, so a real build cannot reach it): a trusted file that changed after its record fails the check.
test('T8: a trusted file changed during the prover build fails the integrity step', (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'integrity-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  fs.mkdirSync(path.join(work, 'trusted', 'Rule'), { recursive: true });
  fs.writeFileSync(path.join(work, 'trusted', 'Rule', 'Spec.lean'), 'def Rule1 : Prop := True\n');
  const step = LEAN_STEPS.find((s) => s.name === 'integrityAndScan');
  const c = { work, guarded: ['trusted'], log: '', before: manifest(work, ['trusted']) };
  assert.equal(step(c), null, 'unchanged: the step passes');
  fs.writeFileSync(path.join(work, 'trusted', 'Rule', 'Spec.lean'), 'def Rule1 : Prop := False\n');
  assert.deepEqual(step(c), ['integrity', 'a trusted file changed during the prover build']);
});

// CC-25 (council round 3): the Lean step trusts its toolchain by content as recorded (content.mjs), never by its name or
// version: a fake elan home, recorded, then its leanchecker replaced, fails at the toolchain step before any build.
test('CC-25: a Lean toolchain whose leanchecker was replaced after it was recorded fails at the toolchain step, before any build', async (t) => {
  const r = rule(t);
  const { config, bin } = fakeElan(t, r, { [path.join('bin', 'lake')]: '#!/bin/sh\nexit 0\n' });
  fs.writeFileSync(path.join(bin, 'leanchecker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const out = await checkLean(config, { formal: r.formal, locked: { hash: r.hash }, work: r.work });
  assert.equal(out.failed?.step, 'toolchain', JSON.stringify(out.failed));
  assert.match(out.failed.detail, /leanchecker is not the file recorded \(its content changed\)/);
  assert.equal(fs.existsSync(path.join(r.work, 'trusted', 'built.txt')), false, 'no build ran');
});

// A fake elan home for rule `r`: the pinned toolchain's own lake (it writes built.txt), a leanchecker that rejects, and
// `files` (relative to the home), every folder recorded as the gate trusts it. Returns the config and the toolchain's bin.
function fakeElan(t, r, files) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-elan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = leanToolchainBin(home, PIN);
  const all = { ...files, [path.relative(home, path.join(bin, 'lake'))]: '#!/bin/sh\necho "built" > built.txt\n', [path.relative(home, path.join(bin, 'leanchecker'))]: '#!/bin/sh\nexit 1\n' };
  for (const [file, text] of Object.entries(all)) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), text, { mode: 0o755 });
  }
  const config = { ...r.config, rules: { toolchains: { lean: home } } };
  for (const d of trustedDirs(config, { kernel: 'lean', pin: PIN.trim() })) recordContent(d.dir, { pin: d.pin });
  return { config, bin };
}

// The eShop dogfood of v0.2.103: CI installs elan with `--default-toolchain none`, which writes no settings file, and
// elan's lake proxy then tries to write one into the home the sandbox shows read-only, so every build failed. The builds
// run the pinned toolchain's own lake, never the proxy.
test('the Lean builds run the pinned toolchain\'s own lake, never elan\'s proxy (which writes its settings file)', async (t) => {
  const r = rule(t);
  const { config } = fakeElan(t, r, { [path.join('bin', 'lake')]: '#!/bin/sh\necho "error: could not write settings file: Read-only file system" >&2\nexit 1\n' });
  const out = await checkLean(config, { formal: r.formal, locked: { hash: r.hash }, work: r.work });
  assert.notEqual(out.failed?.step, 'trusted build', JSON.stringify(out.failed));
  assert.equal(fs.readFileSync(path.join(r.work, 'trusted', 'built.txt'), 'utf8'), 'built\n');
});
