// The rule gate (GEN-25, GEN-26): `factory rules gate [--base <ref>] [--seed <n>]`, the one gate CI and the implement
// run use. For every approved, formalised rule whose area the change touches: the rule's kernel checks its proofs (the
// statement's hash from the base branch, never the change's own), and where the proof is about a model, the
// differential test runs `rules.differentialTests.inputs` random cases plus the rule's boundary cases through the
// compiled model and through the application's code by its pack's adapter (`packs/<id>/rules.json` `adapter`), built
// and run from the gate's work folder outside the checkout. A change touching no rule's area runs nothing.
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runTool } from './check.mjs';
import { ToolchainError, packTooling, rulesToolchains, untrusted } from './toolchain.mjs';
import { credentialsOf, withoutCredentials } from '../../pipeline/lib/isolation.mjs';
import { SandboxError, gateSandbox } from './sandbox.mjs';
import path from 'node:path';
import { packById, repoFiles } from '../../factory/lib/detect.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { APPROVALS_FILE, READ, newerVersion } from './approval.mjs';
import { checkoutPath, writeJson } from '../../pipeline/lib/util.mjs';
import { appWideProblems, compiledFiles, foreignAreaFiles, kernelPackProblem, rulePack, uncheckedLanguageFiles } from './approach.mjs';
import { diffWords, differentialTest, readBoundary } from './diff.mjs';
import { RULES_STAGE, UNPROVED } from './enabled.mjs';
import { KERNELS, kernelOf, readNative, readState } from './kernels.mjs';
import { checkRule, isProved, proveRule } from './prove.mjs';
import { escalate } from '../../pipeline/lib/state.mjs';
import { recordGate } from './pr.mjs';
import { GateGitError, baseMissing, baseStore, changedSince, forkPoint, gateSelection, gatedRules, storeChanges } from './select.mjs';
import { ADAPTER, adapterDir, areaFiles, formalDir, readLock, storePath, storeProblems } from './store.mjs';
import { ClosureError, adapterHash } from './closure.mjs';
import { matchGlob } from '../../implement/lib/plan.mjs';
import { writeAdapter } from './adapter.mjs';
import { runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { checkoutCommit, exportOf } from './persist.mjs';
import { importProblems, nativeSurfaceProblems, surfaceProblems } from './surface.mjs';
import { loadedInstead } from './native.mjs';
import { lexicalLanguage, lexicalProblems } from './lexical.mjs';
import { toolingTs } from './loads.mjs';

const fill = (list, vars) => list.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m));

// The pack that holds a rule's adapter, tooling and checks (approach.mjs rulePack: never the change's files).
const packOf = (config, rule) => packById(config.installRoot, rulePack(config, rule));

// The pack's adapter runner for a rule: build (once) and the command that runs its cases. The code side runs the change's
// code, so it never shares a trust domain with the gate (council round 3, SOL-15): its build and its run are sandboxed
// (sandbox.mjs gateSandbox: no network, no secret in its environment, the home hidden but for the toolchains), with a copy
// of the trusted adapter in a folder of its own as the only place it writes; the gate reads its answers as data. A pack
// that names a `restore` fetches the code's packages first, the one step of the code side with the network, in a
// sandbox of its own that writes its scratch package cache (`{restored}`, the user's cache a read-only fallback) and the
// restore's outputs in the code side's folder; the offline build and run read that cache and cannot change it. Without
// it a fresh CI runner, whose cache holds none of the app's packages, could not build the adapter (dogfood c48, NU1301).
export async function adapterRunner(config, rule, { work, adapter }) {
  const p = packOf(config, rule);
  const pack = p?.id ?? rulePack(config, rule);
  const spec = p?.rules?.adapter;
  if (!spec) return { error: `the ${pack ?? 'stack'} pack has no differential-test adapter` };
  let tooling;
  try {
    tooling = packTooling(config, p);
  } catch (error) {
    if (!(error instanceof ToolchainError)) throw error;
    return { error: `the ${pack} pack's rule tooling: ${error.message}` };
  }
  const side = path.join(work, 'code-side');
  fs.mkdirSync(side, { recursive: true });
  const copy = path.join(side, ADAPTER);
  fs.cpSync(adapter, copy, { recursive: true });
  const vars = { adapter: copy, work: side, root: config.root, tooling: tooling ?? '', pack: p?.dir ?? '' };
  const fetching = path.join(work, 'code-restore');
  const restored = path.join(fetching, 'packages');
  // Made before the steps are wrapped: the offline steps' sandbox reads only folders that exist.
  fs.mkdirSync(restored, { recursive: true });
  const boxed = (list, { network = false } = {}) => {
    const [cmd, ...args] = fill(list, vars);
    // The gate's work folder (the model binary, the trusted adapter) is not the code side's to read (R3-5).
    const step = network ? { dir: fetching, shared: side, writable: [side], network } : { dir: side, readable: [restored] };
    return gateSandbox(config, cmd, args, { ...step, stepEnv: spec.env, restored, tooling, pack: p, hide: [work] });
  };
  let restore;
  let build;
  let run;
  try {
    restore = spec.restore ? boxed(spec.restore, { network: true }) : null;
    build = spec.build ? boxed(spec.build) : null;
    run = boxed(spec.run);
  } catch (error) {
    if (!(error instanceof SandboxError)) throw error;
    return { error: error.message };
  }
  const limitSec = setting(config, 'rules.differentialTests.buildTimeoutSec');
  for (const [what, step] of [['restore', restore], ['build', build]]) {
    if (!step) continue;
    const b = await runTool(step.cmd, step.args, { cwd: side, env: step.env, timeoutSec: limitSec });
    if (b.error?.code === 'ETIMEDOUT') return { error: `the ${pack} adapter's ${what} ran past rules.differentialTests.buildTimeoutSec (${limitSec} s)` };
    if (b.status !== 0) return { error: `the ${pack} adapter does not ${what}: ${`${b.stdout}${b.stderr}`.trim().split('\n').slice(-5).join(' ')}` };
  }
  return { cmd: run.cmd, args: run.args, cwd: side, env: run.env };
}

// The differential test of one rule, in the gate's work folder (the trusted tree's model binary, the trusted copy of
// the adapter).
export async function differential(config, rule, { work, modelBinary, count, seed }) {
  const adapter = path.join(work, 'trusted-adapter');
  const schemaFile = path.join(adapter, 'cases.json');
  if (!modelBinary || !fs.existsSync(schemaFile)) return { ok: false, failed: `${rule.id}'s adapter has no model binary (lean/Main.lean) or no cases.json` };
  const code = await adapterRunner(config, rule, { work, adapter });
  if (code.error) return { ok: false, failed: code.error };
  const timeoutSec = setting(config, 'rules.differentialTests.timeoutSec');
  return differentialTest({ schema: JSON.parse(fs.readFileSync(schemaFile, 'utf8')), boundary: readBoundary(path.join(adapter, 'boundary-cases.jsonl')), count, seed, model: { cmd: modelBinary, cwd: work, timeoutSec }, code: { ...code, timeoutSec } });
}

// A rule's check that also runs its differential test on the passing build (a model kernel only), in the check's work
// folder before it goes (`within`, awaited); `tested()` is the last differential result (a promise of it, or null).
function checkWithDiff({ count, seed, check = checkRule, diff = differential }) {
  let tested = null;
  const run = (config, rule, opts) => check(config, rule, { ...opts, within: (result, work) => (tested = isProved(result) && kernelOf(result.tool ?? rule.data.formal.tool).model ? diff(config, rule, { work, modelBinary: result.modelBinary, count, seed }) : null) });
  return { run, tested: () => tested };
}

// The adapter's trial run (dogfood c48): the rule's check on a checkout holding the adapter, its own hash admitted, then
// the differential test on the model binary that check builds, as the gate runs them. The adapter stage runs it after
// each of the writer's rounds, so a model binary the pinned toolchain does not build, or a code side that does not
// answer, goes back to the writer instead of reaching the owner's review and failing only in CI. null when the cases
// agree, else why not.
export async function adapterTrial(config, rule, { check = checkRule, diff = differential } = {}) {
  let hash;
  try {
    hash = adapterHash(adapterDir(config, rule.id)).hash;
  } catch (error) {
    if (!(error instanceof ClosureError)) throw error;
    return `the adapter cannot be hashed: ${error.message}`;
  }
  const c = checkWithDiff({ count: setting(config, 'rules.differentialTests.inputs'), seed: Date.now() % 2147483647, check, diff });
  const proof = await c.run(config, { ...rule, locked: { ...(readLock(config)[rule.id] ?? {}), adapterHash: hash } }, { stage: 'ticket' });
  if (!isProved(proof)) return `the rule's check fails with this adapter (${proof.failed ? `${proof.failed.step}: ${proof.failed.detail}` : `its proof is ${proof.verdict?.status ?? 'open'}`})`;
  const tested = await c.tested();
  return tested?.ok ? null : diffWords(tested ?? { failed: 'the differential test did not run' });
}
// A rule passes only when its proof is proved and, for a model kernel, its differential test ran and agreed: a missing
// differential result is a failure, never a pass.
function ruleResult(rule, { status, failed }, tested, surface = null) {
  const model = kernelOf(rule.data.formal.tool).model;
  const diff = model && !tested && status === 'proved' && !surface ? { ok: false, failed: 'the differential test did not run' } : tested;
  return { rule: rule.id, title: rule.data.title, ok: status === 'proved' && !surface && (!model || diff?.ok === true), proof: { status, failed: failed ?? null }, diff, surface };
}

// A rule's surface checks (surface.mjs): for a model, the writers of its state reached only through its adapter's entry
// points and nothing loaded that the parser cannot follow; for a native verifier, every write to the state fields it
// guards in the verified file only. The problems, or null when they pass.
export async function surfaceChecks(config, rule, { surface = surfaceProblems, nativeSurface = nativeSurfaceProblems } = {}) {
  const pack = rulePack(config, rule);
  const area = rule.data.area;
  const problems = kernelOf(rule.data.formal.tool).model
    ? [...importProblems(config, pack, { adapter: adapterDir(config, rule.id), area }), ...(await surface(config, pack, adapterDir(config, rule.id), { area }))]
    : await nativeSurface(config, pack, { state: readState(formalDir(config, rule.id)), verified: readNative(adapterDir(config, rule.id)) });
  return problems.length ? problems : null;
}

// A rule (native or model) the change does not touch: its surface check alone (no verifier runs), its result `surfaceOnly`.
async function surfaceOnlyRule(config, rule, opts) {
  const cannot = unchecked(config, rule);
  if (cannot) return { ...cannot, surfaceOnly: true };
  // A model rule whose adapter is still to come has no surface to check yet (its adapter's surface.json names it).
  if (adapterPending(config, rule)) return { rule: rule.id, title: rule.data.title, ok: true, proof: { status: 'not run', failed: null }, diff: null, surface: null, surfaceOnly: true, adapterPending: true };
  const surface = await surfaceChecks(config, rule, opts);
  return { rule: rule.id, title: rule.data.title, ok: !surface, proof: { status: 'not run', failed: null }, diff: null, surface, surfaceOnly: true };
}

// A rule's failed result at `step`, with why (`detail`).
const failedRule = (rule, step, detail, extra = {}) => ({ rule: rule.id, title: rule.data.title, ok: false, proof: { status: 'open', failed: { step, detail } }, diff: null, ...extra });

// A rule the gate cannot check at all (no formal statement, a proof tool no kernel has, a native kernel not named by
// exactly one pack), whose area holds code of another language than its pack's (SOL-20), whose pack's languages the
// app holds in a form no check reads (SOL-26; for a pack that evaluates its build, only where the rule's projects build
// it, judged by the surface check), while the app holds a symbolic link (round 9, C9-1) or a file a git
// attribute ships as other bytes than the gate reads (round 11, C11-1), or a native rule
// while the app holds compiled code (SOL-31) or a file that could be built or loaded in place of its verified code
// (round 8, the owner's ruling: on every change): a failure, never a skip.
function unchecked(config, rule) {
  const tool = rule.data.formal?.tool;
  if (!(tool && Object.hasOwn(KERNELS, tool))) return failedRule(rule, 'kernel', tool ? `no proof kernel "${tool}"` : 'the rule has no formal statement on the base branch or in the change');
  const kernel = kernelPackProblem(config, tool);
  if (kernel) return failedRule(rule, 'kernel', kernel);
  const pack = rulePack(config, rule);
  const foreign = foreignAreaFiles(config, rule, pack);
  if (foreign) return failedRule(rule, 'area', foreign);
  const files = repoFiles(config.root);
  // A pack that evaluates its build judges these per project, in its surface check (projects.mjs unreadProblems).
  const unread = !packById(config.installRoot, pack)?.rules?.surface?.evaluate && uncheckedLanguageFiles(config, pack, files);
  if (unread) return failedRule(rule, 'languages', unread);
  const [appWide] = appWideProblems(config, files);
  if (appWide) return failedRule(rule, appWide.step, appWide.detail);
  if (!KERNELS[tool].native) return null;
  const compiled = compiledFiles(config, files);
  if (compiled) return failedRule(rule, 'compiled', compiled);
  const code = readNative(adapterDir(config, rule.id));
  const instead = code && loadedInstead(config, tool, code);
  return instead ? failedRule(rule, 'shipped', instead) : null;
}

// The lexical gate (lexical.mjs) on every file the rule's verdict reads: its area, its formal folder (statement, proofs)
// and its adapter (the locked check, the shipped file's name), before anything reads them. A failed rule result, or null.
function lexicalCheck(config, rule) {
  const own = [formalDir(config, rule.id), adapterDir(config, rule.id)].flatMap((dir) => walkFiles(dir)).map((f) => checkoutPath(config.root, f));
  const files = [...new Set([...areaFiles(config, rule.data.area).files, ...own])].filter(lexicalLanguage);
  const problems = lexicalProblems(config.root, files, { ts: files.some((f) => lexicalLanguage(f) === 'ts') ? lexicalTs(config) : null });
  return problems.length ? failedRule(rule, 'lexical', problems.join('; ')) : null;
}
const walkFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walkFiles(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
// The TypeScript compiler the lexical gate reads JavaScript and TypeScript with: the typescript pack's rule tooling, or
// null (those files then fail closed).
function lexicalTs(config) {
  try {
    return toolingTs(packTooling(config, packById(config.installRoot, 'typescript')));
  } catch {
    return null;
  }
}

// A model rule whose differential-test adapter is still to come (SOL-11, round 3): no adapter in the checkout and none
// approved (its lock entry, the base branch's or the owner's record, holds no adapter hash). An adapter the base approved
// and the change deleted is not pending: it fails at the hash.
const adapterPending = (config, rule) => kernelOf(rule.data.formal.tool).model && !fs.existsSync(adapterDir(config, rule.id)) && rule.locked?.adapterHash == null;

// A rule whose adapter is pending: its proof is checked (and, on a ticket, proved), and its differential part waits for
// the adapter's own review. The approval that brings the rule lands so; a change that edits application code in its area
// fails, waiting for the adapter (as a ticket does, F5).
async function pendingRule(config, rule, { base, count, seed, check, prove, changed }) {
  const store = storePath(config);
  const code = changed.filter((f) => !f.startsWith(`${store}/`) && (rule.data.area ?? []).some((g) => matchGlob(f, g)));
  if (code.length) return failedRule(rule, 'adapter pending', `${rule.id}'s differential-test adapter is pending (its own review brings it): the change edits ${code.join(', ')} in its area, which waits for it`, { waiting: 'adapter' });
  const c = checkWithDiff({ count, seed, check, diff: () => null });
  const proof = prove ? await prove(rule, c.run, config) : await c.run(config, rule, { stage: 'ticket', base });
  const status = prove ? proof.status : isProved(proof) ? 'proved' : proof.verdict?.status === 'refuted' ? 'refuted' : 'open';
  return { rule: rule.id, title: rule.data.title, ok: status === 'proved', proof: { status, failed: proof.failed ?? null }, diff: { ok: true, pending: true }, surface: null };
}

// One rule through the gate: its surface checks, its proof check, then (for a model kernel) its differential test.
// `prove(rule, check, config)`: the ticket's proof stage around the check (the prover runs when the proof no longer
// passes), given the gate's own config (the base branch's settings, as CI's: round 3, SOL-12); without it, the check
// alone (CI).
export async function gateRule(config, rule, { base, count, seed, check, diff, surface, nativeSurface, prove = null, changed = [] }) {
  if (rule.surfaceOnly) return surfaceOnlyRule(config, rule, { surface, nativeSurface });
  const cannot = unchecked(config, rule) ?? lexicalCheck(config, rule);
  if (cannot) return cannot;
  if (adapterPending(config, rule)) return pendingRule(config, rule, { base, count, seed, check, prove, changed });
  const blocked = await surfaceChecks(config, rule, { surface, nativeSurface });
  const c = checkWithDiff({ count, seed, check, diff: blocked ? () => null : diff });
  if (prove) {
    const proof = await prove(rule, c.run, config);
    return ruleResult(rule, { status: proof.status, failed: proof.failed }, await c.tested(), blocked);
  }
  const proof = await c.run(config, rule, { stage: 'ticket', base });
  return ruleResult(rule, { status: isProved(proof) ? 'proved' : proof.verdict?.status === 'refuted' ? 'refuted' : 'open', failed: proof.failed }, await c.tested(), blocked);
}

// The rule check of a change (GEN-21, council round 1 F1), before any rule is gated: the store's own check
// (storeProblems: the schema and every area naming a file; each gated rule's hash is its own step, against the lock the
// gate trusts) and what the change
// did to the approved rules and the lock since its fork point (storeChanges, which admits a new version only with the
// owner's approval record). Returns { problems, lock }: the problems, and the lock the gate checks hashes against (the
// base branch's, with the entries the owner's review admits). An admitted entry older than the base's current version,
// or another entry at that version, is refused: the base moved on since the change forked (SOL-17, round 4).
function ruleCheck(config, { base, store }) {
  const changes = storeChanges(config, baseStore(config, forkPoint(config, base)), { trusted: setting(config, 'rules.approvals.trustedAuthors') });
  const current = store?.lock ?? {};
  const outdated = Object.entries(changes.admitted).filter(([id, e]) => current[id] && JSON.stringify(current[id]) !== JSON.stringify(e) && !newerVersion(e, current[id])).map(([id, e]) => `${id}: the change brings version ${e.version}, but the base branch has approved version ${current[id].version} since: take the base's`);
  return { problems: [...changes.problems, ...outdated, ...storeProblems(config, { on: true, hashes: false })], lock: { ...current, ...changes.admitted } };
}

// Why a toolchain the rules need is not the one recorded (content.mjs), checked before any code the change controls runs;
// that code runs sandboxed, unable to touch them (council round 3, CC-25).
const toolchainProblems = (config, rules) => rulesToolchains(config, rules, (r) => packOf(config, r)).flatMap((d) => {
  const problem = untrusted([d]);
  return problem ? [`${d.rule}: a toolchain is not the one recorded: ${problem}`] : [];
});

// Each rule's result: `before(rule)`'s when it gives one, else the rule through gateRule.
// Each rule is read from a fresh export of the commit under test (`commit`, taken before any of the change's code ran),
// its own, never from the live checkout: nothing a rule's run did reaches the files the next rule is judged on (council
// round 4, R4-1). The export is the checkout for that rule's run; the live one still bounds its toolchains (`checkout`).
// The export is compared with the commit right before the rule's files are read and again after its verdict: a
// difference fails the rule (council round 5, R5-1: a process outside the sandbox rewrote the next rule's export).
// The ticket's proof stage (no `commit`) runs on its own checkout: its prover writes the proofs it finds there.
async function gateEach(config, rules, before, { commit, ...opts }) {
  const results = [];
  for (const rule of rules) {
    const early = rule.surfaceOnly ? null : await before?.(rule);
    if (early) {
      results.push(early);
      continue;
    }
    const fresh = commit ? exportOf(config, commit) : null;
    try {
      const drifted = (when) => {
        const why = fresh?.drift();
        return why && failedRule(rule, 'export', `${why} (${when}): what the rule is judged on is not the commit under test, so it fails`);
      };
      const early = drifted('before its files were read');
      const result = early ?? (await gateRule(fresh ? { ...config, root: fresh.dir, checkout: config.checkout ?? config.root } : config, rule, opts));
      results.push(early ?? drifted('after its verdict') ?? result);
    } finally {
      fresh?.remove();
    }
  }
  return results;
}

// What the gate checks: the base's selection (gateSelection) and its rule check, or `result`, the gate's result when it
// ends there (off, no base, a git failure, the rule check failing).
// `exports`: the fresh exports the gate made, removed when it ends.
function selectForGate(config, base, changed, exports) {
  try {
    const { off, store, files, trusted } = gateSelection(config, base, changed);
    if (off) return { result: { status: 'off', results: [] } };
    if (!files) return { result: { status: 'no-base', results: [], base } };
    const check = ruleCheck(baseTracker(trusted, base, exports), { base, store });
    if (check.problems.length) return { result: { status: 'failed', results: [], problems: check.problems } };
    return { store, files, check, trusted };
  } catch (error) {
    if (error instanceof GateGitError) return { result: { status: 'failed', results: [], problems: [`git cannot read what the change did or what the base branch ${base} approves (${error.message}): the gate fails`] } };
    throw error;
  }
}

// The gate's config with its custom tracker (the base's setting) run from a fresh export of the base: the owner's
// approvals are read by the base's tracker command, never by a script the change brings (council round 4, SOL-16).
function baseTracker(trusted, base, exports) {
  if (trusted.tracker?.type !== 'custom') return trusted;
  const fresh = exportOf(trusted, base, 'rules-tracker-');
  exports.push(fresh);
  return { ...trusted, tracker: { ...trusted.tracker, root: fresh.dir } };
}

// The rules a change must pass, each through gateRule (unless `opts.before(rule)`, when given, returns the rule's result
// itself), as one gate result:
// { status: 'off' | 'none' | 'passed' | 'failed' | 'no-base', results, problems, seed, count }. The rule check failing
// fails the gate with its problems, whatever rule the change touches; so does a git failure reading the base branch.
// Every input that decides the result (the case count, the toolchains, the language servers, the tracker and its trusted
// authors) is read from the base branch's settings (trustedConfig).
async function runGate(config, { base = config.baseRef, strictBase = false, ...opts }) {
  if (baseMissing(config, base, { strict: strictBase })) return { status: 'no-base', results: [], base };
  const exports = [];
  try {
    return await gateSelected(config, { base, exports, ...opts });
  } finally {
    for (const e of exports) e.remove();
  }
}

// The gate after its base resolves (runGate), `exports` collecting the fresh exports it makes.
async function gateSelected(config, { base, exports, changed, seed = Date.now() % 2147483647, count = null, before = null, approvalsOnly = false, prepareOnly = false, ...opts }) {
  const selected = selectForGate(config, base, changed, exports);
  // The approvals process (rules.mjs) stops here: the owner's records it read are all the gate's worker needs of the
  // tracker.
  if (approvalsOnly) return { status: 'approvals', results: [] };
  if (selected.result) return selected.result;
  const { store, files, check, trusted } = selected;
  const rules = gatedRules(trusted, { changed: files, store }).map((r) => ({ ...r, locked: check.lock[r.id] ?? {} }));
  if (!rules.length) return { status: 'none', results: [] };
  // The ticket stage's first part (ticketGate): each touched rule's own work that needs the tracker (a missing adapter
  // written and put up for review), done before its worker runs the rest.
  if (prepareOnly) return { status: 'prepared', early: await holds(rules, before) };
  const tampered = toolchainProblems(trusted, rules);
  if (tampered.length) return { status: 'failed', results: [], problems: tampered };
  const n = count ?? setting(trusted, 'rules.differentialTests.inputs');
  const commit = opts.prove ? null : checkoutCommit(trusted);
  const results = await gateEach(trusted, rules, before, { base, count: n, seed, changed: files, commit, ...opts });
  return { status: results.every((r) => r.ok) ? 'passed' : 'failed', results, seed, count: n };
}

// The gate on a change (CI, `factory rules gate`): the files changed since `base`, or `files`.
export const rulesGate = (config, { base = config.baseRef, files = null, ...opts } = {}) => runGate(config, { base, changed: () => files ?? changedSince(config, base), ...opts });

// A model rule with no adapter in the ticket's checkout: test automation writes it and the owner reviews it (adapter.mjs);
// until its pull request merges, the rule waits for it (council round 2, F5), which is not a disagreement. The gate's
// `before` hook: the rule's early result, or null.
const adapterHold = (config, { run, trial }) => async (rule) => {
  if (!(rule.data.formal && Object.hasOwn(KERNELS, rule.data.formal.tool) && kernelOf(rule.data.formal.tool).model && !fs.existsSync(adapterDir(config, rule.id)))) return null;
  const out = await writeAdapter(config, rule, { run, trial });
  // A stack with no adapter at all: the rule goes through the gate, which says what it lacks.
  if (out.status === 'not-supported') return null;
  const notPassed = out.reason ? `the adapter test automation wrote does not run as the gate runs it: ${out.reason} (${out.branch})` : `test automation's council did not pass the adapter it wrote (${out.branch})`;
  const why = { review: `its review is #${out.issue} (the adapter is on ${out.branch}; its pull request opens once the owner approves it)`, waiting: `its review is #${out.issue} (the adapter is on ${out.branch})`, 'not-passed': notPassed }[out.status];
  return failedRule(rule, 'no adapter', `${rule.id}'s differential-test adapter is missing: ${why}`, { waiting: 'adapter' });
};

// The ticket's proof: the prover runs when the check no longer passes. `run`: the agent runner (a fake in tests);
// without one, agent runs get `agentEnv` (the worker's credentials, held in its memory only).
const withAgentEnv = (trusted, agentEnv) => (o) => runAgentAsync(trusted, { ...o, extraEnv: { ...agentEnv, ...o.extraEnv } });
const ticketProof = (story, run, base, agentEnv = {}) => (rule, check, trusted) => proveRule(trusted, rule, { stage: 'ticket', story, run: run ?? withAgentEnv(trusted, agentEnv), check, base });

// Each touched rule's early result from `before`: { id: result }.
async function holds(rules, before) {
  const early = {};
  for (const rule of rules.filter((r) => !r.surfaceOnly)) {
    const result = await before?.(rule);
    if (result) early[rule.id] = result;
  }
  return early;
}

const RULES_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rules.mjs');

// The ticket stage's gate (council round 7: the pipeline's proof steps never run under a process holding a token). This
// process (the pipeline's, which talks to the tracker) reads the owner's approval records and does each rule's
// tracker work (a missing adapter put up for review); then the worker (`launch`) runs every check, proof and step and
// hands back the gate's result. One path (council round 7, F9): the pipeline's worker is a process with no credential in
// its environment (workerProcess); the tests run the same worker, ticketWorker, in their own process.
async function ticketInWorker(config, { story, base, changed, before, launch, opts }) {
  const prepared = await runGate(config, { base, changed, before, prepareOnly: true });
  if (prepared.status !== 'prepared') return prepared;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-ticket-'));
  try {
    const [approvals, early, out] = ['approvals.json', 'early.json', 'gate.json'].map((f) => path.join(dir, f));
    writeJson(approvals, Object.fromEntries(READ));
    writeJson(early, prepared.early);
    return await launch(config, { story, base, approvals, early, out, ...opts });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The worker as a process of its own (rules.mjs ticket-worker) with no credential in its environment: the credentials
// the prover agent may need reach it on its standard input, live in its memory and go to agent runs only (no step runs
// while an agent does), never to its environment, a step, git or a language server. The change's files, the seed and
// the case count go on its command line; the gate's result comes back at `out`.
export async function workerProcess(config, { story, base, approvals, early, out, files = null, seed, count }) {
  const listed = files ? path.join(path.dirname(out), 'files.json') : null;
  if (listed) writeJson(listed, files);
  const args = [RULES_CLI, 'ticket-worker', '--story', story, '--base', base, '--approvals', approvals, '--early', early, '--out', out, ...(listed ? ['--files', listed] : []), ...(seed !== undefined ? ['--seed', String(seed)] : []), ...(count != null ? ['--count', String(count)] : [])];
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: config.root, env: withoutCredentials(process.env), stdio: ['pipe', 'inherit', 'inherit'] });
    child.on('exit', (c, signal) => resolve(c ?? (signal ? 1 : 0)));
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(credentialsOf(process.env)));
  });
  if (code !== 0 || !fs.existsSync(out)) return { status: 'failed', results: [], problems: [`the ticket stage's proof worker ended without a result (exit ${code}): the gate fails`] };
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

// The ticket stage's worker: the gate on the ticket's change (`files`, else what changed since `base`) with the records
// `approvals` and the early results `early` the pipeline's process prepared, the prover running when a proof no longer
// passes, its agent runs given `agentEnv` (the credentials read on standard input). `run` and `prove`, and the gate's
// own options (`check`, `diff`, `surface`, `seed`, `count`), are the tests' when they run it in their process.
export async function ticketWorker(config, { story, base, approvals, early, agentEnv = {}, files = null, run, prove, ...opts }) {
  const saved = process.env[APPROVALS_FILE];
  process.env[APPROVALS_FILE] = approvals;
  try {
    const held = JSON.parse(fs.readFileSync(early, 'utf8'));
    return await runGate(config, { base, changed: () => files ?? changedSince(config, base), before: async (rule) => held[rule.id] ?? null, prove: prove ?? ticketProof(story, run, base, agentEnv), ...opts });
  } finally {
    if (saved === undefined) delete process.env[APPROVALS_FILE];
    else process.env[APPROVALS_FILE] = saved;
  }
}

// The proof stage of a ticket (GEN-25) with the gate's differential tests (GEN-26): every rule the ticket's changed files
// touch is rebuilt (the prover runs when its proof no longer passes) and its code is compared with its model; a model
// rule without an adapter first gets one written by test automation, in its own change (adapter.mjs). The results go
// to the ticket's state for the PR description. Returns null when every rule passes (or none is touched, or the rules
// are off), else { outcome, reason }: the ticket waits for the owner. `launch`: how the worker runs (workerProcess).
export async function ticketGate(config, { story, files = null, run, adapterTrial: trial, base = config.baseRef, launch = workerProcess, ...opts }) {
  const changed = () => files ?? changedSince(config, base);
  const gate = await ticketInWorker(config, { story, base, changed, before: adapterHold(config, { run, trial }), launch, opts: { files, run, ...opts } });
  if (gate.status === 'off' || gate.status === 'none') return null;
  if (gate.status === 'no-base') return { outcome: UNPROVED, reason: gateReport(gate) };
  recordGate(config, story, gate);
  if (gate.problems?.length) return { outcome: UNPROVED, reason: `the rule check fails: ${gate.problems.join('; ')}` };
  const failing = gate.results.filter((r) => !r.ok);
  if (!failing.length) return null;
  const differs = failing.filter((r) => r.proof.status === 'proved');
  if (differs.length) escalate(config, { key: story }, RULES_STAGE, `the code disagrees with ${differs.map((r) => r.rule).join(', ')}`, gateReport({ ...gate, results: differs }));
  const waiting = failing.filter((r) => r.waiting);
  if (waiting.length) escalate(config, { key: story }, RULES_STAGE, `${waiting.map((r) => r.rule).join(', ')}: the differential-test adapter is missing`, waiting.map((r) => r.proof.failed.detail).join('\n'));
  const why = (r) => (r.waiting ? r.proof.failed.detail : r.surfaceOnly ? `its surface check fails (${(r.surface ?? [r.proof.failed?.detail]).join('; ')})` : r.proof.status === 'proved' ? 'the code disagrees with its model' : 'not proved by the checker after rules.maxProofRounds rounds');
  return { outcome: UNPROVED, reason: `${failing.map((r) => r.rule).join(', ')}: ${failing.map(why).join('; ')}; the owner is asked (escalation note: proofs)` };
}

// The gate's report, each rule's result in words: the failing step, or the first differing input.
export function gateReport(gate) {
  if (gate.status === 'off') return 'rules.enabled is false: the rule gate has nothing to run';
  if (gate.status === 'none') return 'the change touches no proven rule\'s area: no proof or differential test runs';
  if (gate.status === 'no-base') return `the base ${gate.base ?? '(none)'} does not resolve here: the gate cannot tell what changed or what is approved, so it fails (fetch the base branch, or name one that exists)`;
  if (gate.problems?.length) return ['the rule check FAILED: no rule is gated until it passes', ...gate.problems.map((p) => `- ${p}`)].join('\n');
  const line = (r) => {
    if (r.surfaceOnly && r.adapterPending) return `${r.rule} surface waits for its adapter (the change touches nothing of the rule's own: no proof runs)`;
    if (r.surfaceOnly && r.proof.status === 'not run') return r.surface ? `${r.rule} FAILED: surface: ${r.surface.join('; ')}` : `${r.rule} surface passed (the change touches nothing of the rule's own: no proof runs)`;
    if (r.proof.status !== 'proved') return `${r.rule} FAILED: its proof is ${r.proof.status}${r.proof.failed ? ` (${r.proof.failed.step}: ${r.proof.failed.detail})` : ''}${r.surface ? `; surface: ${r.surface.join('; ')}` : ''}`;
    if (r.surface) return `${r.rule} FAILED: surface: ${r.surface.join('; ')}`;
    if (r.diff && !r.diff.ok) return `${r.rule} FAILED: ${diffWords(r.diff)}`;
    return `${r.rule} passed: proved${r.diff ? `; ${diffWords(r.diff)}` : ''}`;
  };
  return gate.results.map(line).join('\n');
}
