// The Lean kernel's proof check, in the order the spike's gate settled on (approach.md, "The rule gate"): nothing the
// prover wrote is elaborated by a check, and the verdict depends on no file the prover's build could change.
//   1 snapshot   the formal folder's lean-toolchain, checks.txt and Rule/**; any other file there is ignored
//   2 hash       the snapshot's closure and the rule's adapter against the approved hash
//   3 trusted    the locked statement files, the harness's rulecheck (and the adapter's model binary), built first
//   4 prover     the snapshot under the harness's library root, built in the sandbox (the prover's code runs here)
//   5 integrity  the trusted files' checksums are unchanged after the prover build
//   6 scan       no `declaration uses 'sorry'` in the prover build's output (an anonymous `example` leaves nothing else)
//   7 rulecheck  the trusted program on the prover's .olean files: required theorems, locked modules, axioms
//   8 kernel     the toolchain's leanchecker replays every Rule module through Lean's kernel
// Pass is decided here, never by a model: the build and both programs' exit codes and their reports.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { sha } from '../../pipeline/lib/util.mjs';
import { hashStep, runSteps, runTool, snapshot, stopped, verifierTimeout } from './check.mjs';
import { CHECKS_FILE, treeFiles } from './closure.mjs';
import { HARNESS_DIR, KERNELS } from './kernels.mjs';
import { gateSandbox } from './sandbox.mjs';
import { leanToolchain, trustedDirs, untrusted } from './toolchain.mjs';

const LEAN = path.join(HARNESS_DIR, 'lean');
// Lean's warning for an open proof, whatever quotes the version puts around `sorry`.
const SORRY = /declaration uses .?sorry/i;
const PIN = KERNELS.lean.pin;
const BRANCH_TAKEN = [PIN, CHECKS_FILE, 'Rule'];

const copy = (from, to) => {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, filter: (src) => path.basename(src) !== '.lake' });
};
// A Lean step in the gate's sandbox (CC-29, round 4): its own folder `name` in the work folder, write access to `writable`
// only, the toolchain readable, and of the gate's environment only the allow-list and the toolchain's own variables;
// asynchronous, within rules.verifierTimeoutSec.
const run = (c, name, cmd, args, { writable = [], cwd, env = {} } = {}) => {
  const step = gateSandbox(c.config, cmd, args, { dir: path.join(c.work, `${name}-step`), writable, readable: [c.tc.home, c.work], env: { ...c.tc.env, ...env } });
  return runTool(step.cmd, step.args, { cwd, env: step.env, timeoutSec: verifierTimeout(c.config) });
};
const output = (r) => `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? `\n${r.error.message}` : ''}`;

// The sha256 of every file under `dirs` (relative to `root`, build output included), as one digest: the integrity
// step's record.
export function manifest(root, dirs) {
  const h = crypto.createHash('sha256');
  for (const d of dirs) for (const f of treeFiles(path.join(root, d), new Set())) h.update(`${d}/${f}\0${sha(fs.readFileSync(path.join(root, d, f)), 64)}\n`);
  return h.digest('hex');
}

// The goals Lean could not close, from a build log: each `unsolved goals` error with the lines that follow it.
export function openGoals(log, max = 60) {
  const lines = String(log).split('\n');
  const out = [];
  lines.forEach((l, i) => {
    if (/error: .*unsolved goals/.test(l) || SORRY.test(l)) out.push(...lines.slice(i, i + 12));
  });
  return out.slice(0, max).join('\n');
}

// rulecheck's report: { theorems: [{ theorem, accepted, why }], failed: [why] }.
export function parseRulecheck(text) {
  const theorems = [];
  const failed = [];
  for (const l of String(text).split('\n')) {
    const a = /^rulecheck: accepted (\S+)/.exec(l);
    const r = /^rulecheck: rejected (\S+): (.*)$/.exec(l);
    const f = /^rulecheck FAILED: (.*)$/.exec(l);
    if (a) theorems.push({ theorem: a[1], accepted: true, why: null });
    else if (r) theorems.push({ theorem: r[1], accepted: false, why: r[2] });
    else if (f) failed.push(f[1]);
  }
  return { theorems, failed };
}

function trustedTree(work, branch, files, adapter) {
  const trusted = path.join(work, 'trusted');
  for (const f of files) copy(path.join(branch, f), path.join(trusted, f));
  for (const f of ['lake-manifest.json', 'RuleCheck.lean']) copy(path.join(LEAN, f), path.join(trusted, f));
  let lakefile = fs.readFileSync(path.join(LEAN, 'lakefile-trusted.toml'), 'utf8');
  const main = adapter ? path.join(adapter, 'lean', 'Main.lean') : null;
  if (main && fs.existsSync(main)) {
    copy(main, path.join(trusted, 'Main.lean'));
    lakefile = lakefile.replace('defaultTargets = ["Rule", "rulecheck"]', 'defaultTargets = ["Rule", "rulecheck", "model"]') + '\n[[lean_exe]]\nname = "model"\nroot = "Main"\n';
  }
  writeText(path.join(trusted, 'lakefile.toml'), lakefile);
  if (adapter) copy(adapter, path.join(work, 'trusted-adapter'));
  return trusted;
}

function proverTree(work, branch) {
  const prover = path.join(work, 'prover');
  copy(path.join(branch, 'Rule'), path.join(prover, 'Rule'));
  copy(path.join(branch, PIN), path.join(prover, PIN));
  for (const f of ['lake-manifest.json', 'Rule.lean']) copy(path.join(LEAN, f), path.join(prover, f));
  copy(path.join(LEAN, 'lakefile-prover.toml'), path.join(prover, 'lakefile.toml'));
  return prover;
}

const firstErrors = (text) => text.split('\n').filter((l) => /error/.test(l)).slice(0, 8).join('\n');
// Why a build failed: the step's own end (it ran past its limit, it could not start), else the build's first errors.
const buildFailure = (r, log) => r.error?.message ?? firstErrors(log);
const libOf = (tree) => path.join(tree, '.lake', 'build', 'lib', 'lean');

// The steps after the snapshot, each on the check's state `c`: null when it passes, else [step, detail, extra]. Exported for
// the tests of a single step.
export const LEAN_STEPS = [
  hashStep,
  async function trustedBuild(c) {
    const pin = fs.readFileSync(path.join(c.branch, PIN), 'utf8');
    c.tc = leanToolchain(c.config, pin);
    // The toolchain as installed and recorded (content.mjs), never its own word for its version (CC-25, round 3).
    const problem = untrusted(trustedDirs(c.config, { kernel: 'lean', pin: pin.trim() }));
    if (problem) return ['toolchain', `the Lean toolchain is not the one recorded: ${problem}`];
    c.trusted = trustedTree(c.work, c.branch, c.files.filter((f) => f !== CHECKS_FILE), c.adapter);
    const tb = await run(c, 'trusted', c.tc.lake, ['build'], { writable: [c.trusted], cwd: c.trusted });
    if (tb.status !== 0) return ['trusted build', buildFailure(tb, output(tb))];
    copy(path.join(c.branch, CHECKS_FILE), path.join(c.work, 'trusted-checks', CHECKS_FILE));
    c.guarded = ['trusted', 'trusted-checks', ...(c.adapter ? ['trusted-adapter'] : [])];
    c.before = manifest(c.work, c.guarded);
    return null;
  },
  async function proverBuild(c) {
    c.prover = proverTree(c.work, c.branch);
    const pb = await run(c, 'prover', c.tc.lake, ['build'], { writable: [c.prover], cwd: c.prover });
    c.log = output(pb);
    writeText(path.join(c.work, 'prover-build.log'), c.log);
    return pb.status === 0 ? null : ['prover build', buildFailure(pb, c.log), { goals: openGoals(c.log) }];
  },
  function integrityAndScan(c) {
    if (manifest(c.work, c.guarded) !== c.before) return ['integrity', 'a trusted file changed during the prover build'];
    return SORRY.test(c.log) ? ['scan', 'the prover build declares `sorry` (an open proof)', { goals: openGoals(c.log) }] : null;
  },
  async function rulecheck(c) {
    const rc = await run(c, 'rulecheck', path.join(c.trusted, '.lake', 'build', 'bin', 'rulecheck'), [libOf(c.prover), libOf(c.trusted), path.join(c.work, 'trusted-checks', CHECKS_FILE)]);
    c.report = parseRulecheck(rc.stdout);
    // A whole-check failure: a module, locked-module or axiom check failed, or rulecheck exited non-zero (or was killed)
    // with no rejected theorem to explain it. Only rejected theorems are left to the verdict (theoremsOnly below).
    const broken = c.report.failed.length || (rc.status !== 0 && !c.report.theorems.some((t) => !t.accepted));
    return broken ? ['rulecheck', [...c.report.failed, ...(c.report.theorems.length ? [] : [output(rc).slice(0, 2000)])].join('\n'), { theorems: c.report.theorems }] : null;
  },
  async function kernel(c) {
    const kc = await run(c, 'kernel', path.join(c.tc.bin, 'leanchecker'), ['--verbose', 'Rule'], { env: { LEAN_PATH: libOf(c.prover) } });
    // Never an empty reason: leanchecker can exit without a word.
    return kc.status === 0 ? null : ['kernel', `Lean's kernel replay (leanchecker) rejected the prover's build (exit ${kc.status ?? kc.signal})${output(kc).trim() ? `: ${output(kc).trim().slice(-2000)}` : ''}`, { theorems: c.report.theorems }];
  },
];
const STEP_NAMES = { trustedBuild: 'trusted build', proverBuild: 'prover build (sandboxed)', integrityAndScan: 'integrity, scan', rulecheck: 'rulecheck', kernel: 'kernel replay (leanchecker)', hashStep: 'hash' };

// The proof check of one rule. `formal`: the formal folder to check (a ticket branch's); `adapter`: the rule's adapter
// folder or null; `locked`: the approved { hash, adapterHash }, null to skip the comparison only when the caller is the
// attack suite. Returns { ok, failed: { step, detail } | null, theorems, goals, modelBinary, steps }.
export async function checkLean(config, { formal, adapter = null, locked, work, spec = KERNELS.lean.spec }) {
  const { branch, ignored } = snapshot(formal, work, BRANCH_TAKEN);
  const c = { config, tool: 'lean', adapter, locked, work, spec, branch, steps: [`snapshot (ignored: ${ignored.join(', ') || 'nothing'})`] };
  const stop = await runSteps(LEAN_STEPS, c, STEP_NAMES);
  if (stop) return stopped(stop, c);
  const rejected = c.report.theorems.filter((t) => !t.accepted);
  const modelBinary = path.join(c.trusted, '.lake', 'build', 'bin', 'model');
  return { ok: !rejected.length, failed: rejected.length ? { step: 'rulecheck', detail: rejected.map((t) => `${t.theorem}: ${t.why}`).join('\n'), theoremsOnly: true } : null, theorems: c.report.theorems, goals: '', steps: c.steps, modelBinary: fs.existsSync(modelBinary) ? modelBinary : null };
}
