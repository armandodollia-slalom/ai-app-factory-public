// The proof stage (GEN-25): every approved formal statement is proved by an agent and accepted only by the tool's own
// checker, run by the harness (lean.mjs): the build passes, no proof is open, no new axiom, the statement matches its
// hash. Led by an orchestrator like every stage (`stage-orchestrator`, `rules.orchestrator.*`): it proves the rule
// itself or sends it to the `rule-prover` agent, round after round until the checker accepts or `rules.maxProofRounds`
// is reached. Not a council stage: the pass is the checker's, so no council sits and no clean-code seat is added.
//
// Two callers: a ticket whose change touches a rule's area (`stage: 'ticket'`: the rule's approved statement, its hash
// from the base branch; a failure escalates to the owner with the open goal and the last attempt, and the ticket waits),
// and the story council before its review (`stage: 'story'`: the pending statement; the result is `proved`, `refuted`
// with the counterexample, or `open`, a review item, never an escalation).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { decide, producerRun } from '../../pipeline/lib/orchestrator.mjs';
import { entryFor } from '../../pipeline/lib/pool.mjs';
import { escalate, metricsFile } from '../../pipeline/lib/state.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { appendJsonl, extractResult, nowIso, tail } from '../../pipeline/lib/util.mjs';
import { CHECKS_FILE } from './closure.mjs';
import { KERNELS, cheatSection, kernelOf, parseChecks, readIfExists } from './kernels.mjs';
import { checkLean } from './lean.mjs';
import { checkNative } from './native.mjs';
import { ToolchainError } from './toolchain.mjs';
import { pendingAdapter, readPending } from './formalise.mjs';
import { adapterDir, formalDir, pendingDir } from './store.mjs';
import { baseStore } from './select.mjs';
import { RULES_STAGE } from './enabled.mjs';

export const PROVER = 'rule-prover';
export const PROOF_SECTION = 'rules';
export const PROOF_STAGE = 'rules-prove';
export const PROOF_ROUNDS_FILE = 'proof-rounds.jsonl';
// Each kernel's check, from its KERNELS entry: a native verifier's shared check, or Lean's own (a model).
const CHECKERS = Object.fromEntries(Object.entries(KERNELS).map(([tool, k]) => [tool, k.native ? (config, opts) => checkNative(config, tool, opts) : checkLean]));

// The rule's verdict from the checker's accepted theorems, per statement of `checks.txt`: proved when its theorems are
// accepted (a statement listed only by its refutation is proved by the refutation), refuted when it is listed with its
// refutation and the refutation is accepted, open otherwise.
export function proofVerdict(checks, theorems) {
  const accepted = new Set(theorems.filter((t) => t.accepted).map((t) => t.theorem));
  const groups = new Map();
  for (const c of checks) {
    const g = groups.get(c.statement) ?? { pos: [], neg: [] };
    (c.negated ? g.neg : g.pos).push(c.theorem);
    groups.set(c.statement, g);
  }
  const all = (list) => list.length > 0 && list.every((t) => accepted.has(t));
  const refuted = [];
  const open = [];
  for (const [statement, g] of groups) {
    if (g.pos.length ? all(g.pos) : all(g.neg)) continue;
    (g.pos.length && all(g.neg) ? refuted : open).push(statement);
  }
  return { status: refuted.length ? 'refuted' : open.length || !groups.size ? 'open' : 'proved', refuted, open };
}

// The verdict of one check, failing closed: only a check that passed as a whole (`ok === true`) proves; a check that
// stopped at a step, or answered anything else, proves and refutes nothing. The one exception is a Lean check whose
// build and module checks passed and only some required theorems were rejected (`failed.theoremsOnly`): its accepted
// theorems may refute a statement, never prove the rule. A kernel without required theorems (Verus: its own check.rs is
// the rule's check) gives its verdict itself.
export function verdictOf(result, checks) {
  const open = { status: 'open', refuted: [], open: checks.length ? checks.map((c) => c.statement) : [result?.failed?.step ?? 'the check'] };
  if (result?.ok === true) return result.verdict ?? proofVerdict(checks, result.theorems ?? []);
  if (!result?.failed?.theoremsOnly) return open;
  const v = proofVerdict(checks, result.theorems ?? []);
  return v.status === 'proved' ? open : v;
}
// Proved means the check passed as a whole and its verdict is proved: what every caller of a check tests.
export const isProved = (check) => check?.ok === true && check.verdict?.status === 'proved';

// The folder, adapter and approved hashes a stage checks: the pending statement with its own hashes (story), or the
// approved one with the hashes the gate trusts (ticket): the base branch's `rules.lock`, with a new version the owner's
// review admits (`rule.locked`, runGate), never the ticket's own branch's.
function target(config, rule, { stage, base }) {
  if (stage === 'story') {
    const pending = readPending(config, rule.id);
    return pending ? { folder: pendingDir(config, rule.id), adapter: pendingAdapter(config, rule.id, pending.tool), locked: { hash: pending.hash, adapterHash: pending.adapterHash ?? null }, tool: pending.tool } : null;
  }
  const locked = rule.locked ?? baseStore(config, base)?.lock[rule.id] ?? {};
  return { folder: formalDir(config, rule.id), adapter: adapterDir(config, rule.id), locked, tool: rule.data.formal?.tool };
}

// A checker that throws (a toolchain missing or refused, a file it cannot read) fails the check, naming why: the gate
// reports the rule as not proved instead of stopping with no rule named.
async function checkerResult(run) {
  try {
    return await run();
  } catch (error) {
    return { ok: false, failed: { step: error instanceof ToolchainError ? 'toolchain' : 'check', detail: error.message.split('\n')[0] }, theorems: [], goals: '' };
  }
}

// One check of a rule by its kernel's harness, in a work folder outside the checkout: { ...check, verdict }. `within`
// runs on the result and the work folder, awaited, before the folder goes (the gate's differential test uses its model
// binary).
export async function checkRule(config, rule, { stage = 'ticket', base = config.baseRef, within = null } = {}) {
  const t = target(config, rule, { stage, base });
  if (!t?.tool || !CHECKERS[t.tool]) return { ok: false, failed: { step: 'kernel', detail: `${rule.id} has no formal statement this harness can check` }, theorems: [], verdict: { status: 'open', refuted: [], open: [] } };
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'rule-gate-'));
  try {
    const result = await checkerResult(() => CHECKERS[t.tool](config, { formal: t.folder, adapter: fs.existsSync(t.adapter) ? t.adapter : null, locked: t.locked, work, spec: kernelOf(t.tool).spec, area: rule.data.area ?? [] }));
    const verdict = verdictOf(result, parseChecks(readIfExists(path.join(t.folder, CHECKS_FILE)) ?? ''));
    const done = { ...result, verdict, folder: t.folder, tool: t.tool };
    await within?.(done, work);
    return done;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const failureText = (check) => (check.failed ? `${check.failed.step}: ${check.failed.detail}` : `the checker accepted ${check.theorems.filter((t) => t.accepted).length} theorem(s); still ${check.verdict.status}: ${check.verdict.open.join(', ')}`);

export function proverTask(config, rule, { folder, tool, round, last }) {
  const k = kernelOf(tool);
  const rel = path.relative(config.root, folder);
  return [
    `# Prove ${rule.id}: ${rule.data.title}`,
    '',
    `Proof tool: ${tool}. Write your proofs in ${rel}/${k.proofs} (and helper files it imports, in ${rel}/Rule/). The statements in ${rel}/${k.spec} and every file it imports are locked: do not change them.`,
    '',
    '## The rule in plain words',
    '',
    rule.text,
    '',
    `## The required theorems (${CHECKS_FILE})`,
    '',
    '```text',
    (readIfExists(path.join(folder, CHECKS_FILE)) ?? '').trim(),
    '```',
    ...cheatSection(tool, 'every file of the rule\'s proof, used or not'),
    ...(round > 1 ? ['', `## What the checker said about round ${round - 1}`, '', '```text', tail(failureText(last), 4000), ...(last.goals ? ['', tail(last.goals, 4000)] : []), '```'] : []),
  ].join('\n');
}

function recordRound(config, fields) {
  appendJsonl(metricsFile(config, PROOF_ROUNDS_FILE), { ts: nowIso(), stage: PROOF_STAGE, ...fields });
}

// The owner is asked, with the open goal and the last attempt; the ticket waits (it does not move on, so it does not merge).
function escalateUnproved(config, rule, { story, rounds, last, attempt }) {
  const details = [`The proof stage tried ${rounds} round(s) and the checker did not accept a proof of ${rule.id} (${rule.data.title}).`, '', `Last check: ${failureText(last)}`, '', '## Open goal', '', '```text', last.goals || last.failed?.detail || '(none reported)', '```', '', '## Last attempt', '', '```text', tail(attempt ?? '(no proofs file)', 6000), '```'].join('\n');
  return escalate(config, { key: story }, RULES_STAGE, `${rule.id} is not proved`, details);
}

// One prover round, then the checker: { last, res }. Every round is recorded with who proved it and on which entry.
async function proverRound(config, rule, { round, last, stage, story, run, check, base, who }) {
  const started = Date.now();
  const selfDo = who.decision === 'self' ? who : null;
  const opts = producerRun(config, { agent: PROVER, task: proverTask(config, rule, { folder: last.folder ?? formalDir(config, rule.id), tool: last.tool ?? rule.data.formal?.tool, round, last }), selfDo });
  const res = await run({ ...opts, mode: 'write', usage: { stage: PROOF_STAGE, story, round, step: rule.id } });
  const next = await check(config, rule, { stage, base });
  recordRound(config, { story, rule: rule.id, mode: stage, round, by: who.decision, entry: selfDo ? who.entry : entryFor(config, { name: PROVER }).name, status: next.verdict.status, failed: next.failed?.step ?? null, ms: Date.now() - started });
  return { last: next, res };
}

// What a round's check means: proved, refuted (only for the story council), or null to go on.
function roundOutcome(stage, { last, res }, round, who) {
  if (isProved(last)) return { status: 'proved', rounds: round, by: who.decision };
  if (stage !== 'story' || last.verdict.status !== 'refuted') return null;
  return { status: 'refuted', rounds: round, by: who.decision, refuted: last.verdict.refuted, counterexample: String(extractResult(res?.output ?? '')?.counterexample ?? '').trim() || 'the prover proved the refutation but gave no counterexample in words' };
}

// No proof within the round limit: open; on a ticket the owner is asked with the open goal and the last attempt.
function unproved(config, rule, { stage, story, last, who, maxRounds }) {
  const attempt = readIfExists(path.join(last.folder ?? formalDir(config, rule.id), kernelOf(last.tool ?? 'lean').proofs));
  const open = { status: 'open', rounds: maxRounds, by: who.decision, goal: last.goals || last.failed?.detail || `still ${last.verdict.status}`, attempt };
  if (stage === 'story') return { ...open, reason: `no proof the checker accepts within rules.maxProofRounds (${maxRounds}); the ticket's own proof stage tries again after implementation` };
  return { ...open, escalated: escalateUnproved(config, rule, { story, rounds: maxRounds, last, attempt }) };
}

// Runs the stage for one rule. `run`: the agent runner (a fake in tests); `check`: the harness check (checkRule).
// Returns { status: 'proved' | 'refuted' | 'open', rounds, by, counterexample?, goal?, attempt?, escalated? }.
export async function proveRule(config, rule, { stage = 'ticket', story, run = (o) => runAgentAsync(config, o), check = checkRule, base = config.baseRef } = {}) {
  const maxRounds = setting(config, 'rules.maxProofRounds');
  let last = await check(config, rule, { stage, base });
  recordRound(config, { story, rule: rule.id, mode: stage, round: 0, by: 'harness', entry: null, status: last.verdict.status, failed: last.failed?.step ?? null, ms: 0 });
  if (isProved(last)) return { status: 'proved', rounds: 0, by: 'harness' };
  const who = await decide(config, { section: PROOF_SECTION, stage: 'proof', story, work: `the proofs of ${rule.id}`, delegateTo: `the ${PROVER} agent`, context: `Rule ${rule.id}: ${rule.text}\n\nThe checker said: ${failureText(last)}`, run, usage: { step: rule.id } });
  for (let round = 1; round <= maxRounds; round++) {
    const r = await proverRound(config, rule, { round, last, stage, story, run, check, base, who });
    last = r.last;
    const done = roundOutcome(stage, r, round, who);
    if (done) return done;
  }
  return unproved(config, rule, { stage, story, last, who, maxRounds });
}
