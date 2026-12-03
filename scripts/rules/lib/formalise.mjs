// The formalising step (GEN-24): an approved rule with no formal statement, or one whose plain words changed since its
// statement was approved, is written as a formal statement in its pack's proof tool, with every proof left open, plus a
// plain-words read-back that lists every assumption the statement adds. The agent (`rule-formaliser`, on its
// `models.agents` pool entry) writes only the rule's pending folder; the harness checks what it wrote. The owner approves
// the pending version as an item of the review of the step that brought the rule (the story review of GEN-28, the
// rules review of GEN-23); `approveFormal` is that approval's record: the spec's path in the rule file, its hash in
// `rules.lock`, the old statement replaced only then.
import fs from 'node:fs';
import path from 'node:path';
import { runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { nowIso, sha } from '../../pipeline/lib/util.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { CHECKS_FILE, ClosureError, closureFiles, lockMismatch, ruleHashes } from './closure.mjs';
import { proofApproach } from './approach.mjs';
import { NATIVE_FILE, STATE_FILE, cheatSection, harnessPin, kernelOf, parseChecks, readIfExists, readNative, readState, runtimeCopyOf, wordsUsed } from './kernels.mjs';
import { ADAPTER, adapterDir, areaFiles, findRule, formalDir, historyEntry, pendingDir, readLock, today, writeLock, writeRule } from './store.mjs';
import { rulesOn } from './enabled.mjs';

export const FORMALISER = 'rule-formaliser';
export const READBACK_FILE = 'readback.json';
export const PENDING_FILE = 'pending.json';
const ASSUMPTION_DEF = /^\s*def\s+(A\d+)\b/gm;
export const textHash = (rule) => sha(String(rule.text ?? '').trim(), 64);

// The adapter a formalisation is hashed with: a native kernel's own (the locked check it wrote, `pending/adapter`), or
// for a model the rule's adapter, which test automation writes in its own change.
export const pendingAdapter = (config, id, tool) => (kernelOf(tool).model ? adapterDir(config, id) : path.join(pendingDir(config, id), ADAPTER));

export const readPending = (config, id) => JSON.parse(readIfExists(path.join(pendingDir(config, id), PENDING_FILE)) ?? 'null');

// Whether a rule needs the step: rules on, its pack supported, and no approved statement of its current plain words and
// no pending one of them either.
export function needsFormalising(config, rule) {
  if (!rulesOn(config) || !proofApproach(config, rule).supported) return false;
  const words = textHash(rule);
  return readLock(config)[rule.id]?.textHash !== words && readPending(config, rule.id)?.textHash !== words;
}

export function formaliseTask(config, rule, { kernel, pending, previous }) {
  const rel = (p) => path.relative(config.root, p);
  return [
    `# Formalise ${rule.id}: ${rule.data.title}`,
    '',
    `Proof tool: ${kernel}. Write the formal statement in ${rel(pending)}/ (the pending folder) and nowhere else.`,
    `The toolchain pin \`${kernelOf(kernel).pin}\` is already there; keep it.`,
    '',
    '## The rule in plain words',
    '',
    rule.text,
    '',
    '## Its area',
    '',
    ...(rule.data.area ?? []).map((a) => `- ${a}`),
    ...(previous ? ['', `The owner approved an earlier statement of this rule in ${rel(previous)}/. The plain words changed since: state the new words, do not keep the old meaning.`] : []),
    ...(kernelOf(kernel).model ? [] : ['', '## Files (a native verifier: the proof is about the shipped code itself)', '', `- \`${kernelOf(kernel).spec}\`: the statement, using only the verifier's own library.`, `- \`${kernelOf(kernel).proofs}\`: each proof obligation left open with \`${kernelOf(kernel).open[0]}\`.`, ...kernelOf(kernel).native.adapter.map((f) => `- \`adapter/${f}\`: the rule's check, which ties the statement to the shipped code (it is locked with the statement).`), `- \`adapter/${NATIVE_FILE}\`: \`{"code": "<the shipped file the verifier checks, a file of the area>"}\`.`, `- \`${STATE_FILE}\`: \`[{"file": "<path>", "symbol": "<field>"}]\`, the state fields the rule guards: every write to them must be in the shipped file, and the gate fails on any other.`, `- \`${READBACK_FILE}\`: the read-back and every assumption, as for every tool.`]),
    ...cheatSection(kernel, 'every file you write but the open proofs'),
    '',
    'End with: AGENT_RESULT: {"spec": "<the statement path in the pending folder>", "summary": "<one sentence>"}',
  ].join('\n');
}

// The read-back's problems: present, and listing every assumption the statement declares (`def A<n>`).
function readBackProblems(readBack, specText) {
  if (!readBack || typeof readBack.readBack !== 'string' || !readBack.readBack.trim()) return [`${READBACK_FILE} must hold the read-back of the statement in plain words (\`readBack\`)`];
  const listed = Array.isArray(readBack.assumptions) ? readBack.assumptions : null;
  if (!listed || listed.some((a) => !a?.formal || !a?.text)) return [`${READBACK_FILE} must list every assumption as {"formal", "text", "enforced"}`];
  const declared = [...specText.matchAll(ASSUMPTION_DEF)].map((m) => m[1]);
  return declared.filter((a) => !listed.some((l) => l.formal === a)).map((a) => `the statement adds the assumption ${a}, which the read-back does not list`);
}

// The shared messages of both formalisation checks: an escape hatch in a file the owner approves, and proofs not left
// open for the prover.
const cheatProblems = (tool, name, text, role) => wordsUsed(tool, text, undefined, role).map((w) => `${name} uses \`${w}\`; a statement or its check may not assume or skip anything`);
const openProblem = (tool, k, proofs) => (wordsUsed(tool, proofs, k.open).length ? [] : [`${k.proofs} must leave its proofs open (\`${k.open[0]}\`): the prover proves them after the owner's approval`]);

// The Lean formalisation's own problems: the statement's closure, no cheat in it, the required theorems, open proofs.
function leanProblems(dir, k) {
  const spec = readIfExists(path.join(dir, k.spec));
  if (spec === null) return { problems: [`the statement ${k.spec} is missing`], spec: '' };
  let files;
  try {
    files = closureFiles('lean', dir, k.spec);
  } catch (error) {
    if (error instanceof ClosureError) return { problems: [error.message], spec };
    throw error;
  }
  const problems = files.filter((f) => f.endsWith('.lean')).flatMap((f) => cheatProblems('lean', f, fs.readFileSync(path.join(dir, f), 'utf8')));
  let checks = [];
  try {
    checks = parseChecks(readIfExists(path.join(dir, CHECKS_FILE)) ?? '');
  } catch (error) {
    problems.push(error.message);
  }
  if (!checks.length) problems.push(`${CHECKS_FILE} lists no required theorem`);
  const closureText = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  for (const c of checks) if (!new RegExp(`\\bdef\\s+${c.statement.split('.').at(-1)}\\b`).test(closureText)) problems.push(`${CHECKS_FILE} names the statement ${c.statement}, which the statement files do not define`);
  const proofs = readIfExists(path.join(dir, k.proofs)) ?? '';
  for (const c of checks) if (!new RegExp(`\\btheorem\\s+${c.theorem.split('.').at(-1)}\\b`).test(proofs)) problems.push(`${k.proofs} must hold the theorem ${c.theorem} with its proof left open`);
  if (checks.length) problems.push(...openProblem('lean', k, proofs));
  return { problems, spec };
}

// A native verifier's formalisation (verus, gobra, nagini, openjml): the self-contained statement, the proofs left open,
// and the rule's locked check in `adapter/` (the kernel's check files and `native.json` naming the shipped code), none of
// them using an escape hatch.
function nativeProblems(dir, tool, k) {
  const spec = readIfExists(path.join(dir, k.spec));
  if (spec === null) return { problems: [`the statement ${k.spec} is missing`], spec: '' };
  const problems = [];
  try {
    closureFiles(tool, dir, k.spec);
  } catch (error) {
    if (!(error instanceof ClosureError)) throw error;
    problems.push(error.message);
  }
  const proofs = readIfExists(path.join(dir, k.proofs));
  const adapter = k.native.adapter.map((f) => [`${ADAPTER}/${f}`, readIfExists(path.join(dir, ADAPTER, f))]);
  for (const [name, text, role] of [[k.spec, spec, 'spec'], ...adapter.map(([n, x]) => [n, x, 'check'])]) if (text !== null) problems.push(...cheatProblems(tool, name, text, role));
  for (const [name, text] of adapter) if (text === null) problems.push(`the rule's check ${name} is missing`);
  if (proofs === null) problems.push(`${k.proofs} is missing`);
  else problems.push(...openProblem(tool, k, proofs));
  if (!readNative(path.join(dir, ADAPTER))) problems.push(`${ADAPTER}/${NATIVE_FILE} must name the shipped code the verifier checks ({"code": "<path>"})`);
  const state = readState(dir);
  if (!state) problems.push(`${STATE_FILE} must list the state fields the rule guards, each {"file", "symbol"}: the surface check finds every write to them`);
  return { problems, spec };
}

// Every problem with what the formaliser wrote in `dir`.
export function formalisationProblems(dir, tool) {
  const k = kernelOf(tool);
  const { problems, spec } = k.model ? leanProblems(dir, k) : nativeProblems(dir, tool, k);
  let readBack = null;
  try {
    readBack = JSON.parse(readIfExists(path.join(dir, READBACK_FILE)) ?? 'null');
  } catch {
    problems.push(`${READBACK_FILE} is not JSON`);
  }
  return [...problems, ...readBackProblems(readBack, spec)];
}

// A native formalisation's shipped code and state: the code a file of the checkout in the rule's area (the gate verifies
// that file only), each state field's file a file of the checkout.
function shippedProblems(config, rule, dir, kernel) {
  if (kernelOf(kernel).model) return [];
  const code = readNative(path.join(dir, ADAPTER));
  const problems = code && !areaFiles(config, rule.data.area).files.includes(code) ? [`${ADAPTER}/${NATIVE_FILE} names ${code}, which is not a file of the rule's area (${(rule.data.area ?? []).join(', ')})`] : [];
  for (const s of readState(dir) ?? []) if (!fs.existsSync(path.join(config.root, s.file))) problems.push(`${STATE_FILE} names ${s.file}, which is not a file of the checkout`);
  return problems;
}

// Runs the step for one rule. Returns { status: 'off' | 'not-supported' | 'invalid' | 'formalised', ... }; `run` is the
// agent runner (a fake in tests).
export async function formalise(config, rule, { run = (o) => runAgentAsync(config, o) } = {}) {
  if (!rulesOn(config)) return { status: 'off' };
  const approach = proofApproach(config, rule);
  if (!approach.supported) return { status: 'not-supported', reason: approach.reason };
  const kernel = approach.kernel;
  const dir = pendingDir(config, rule.id);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(harnessPin(kernel), path.join(dir, kernelOf(kernel).pin));
  const previous = readLock(config)[rule.id] ? formalDir(config, rule.id) : null;
  const res = await run({ name: FORMALISER, task: formaliseTask(config, rule, { kernel, pending: dir, previous }), mode: 'write', usage: { stage: 'rules-formalise', story: rule.data.source?.ref ?? rule.id, step: rule.id } });
  const problems = [...formalisationProblems(dir, kernel), ...shippedProblems(config, rule, dir, kernel)];
  if (problems.length) return { status: 'invalid', problems, agentOk: Boolean(res?.ok) };
  const readBack = JSON.parse(fs.readFileSync(path.join(dir, READBACK_FILE), 'utf8'));
  const k = kernelOf(kernel);
  const { hash, files, adapterHash } = ruleHashes({ tool: kernel, formalDir: dir, spec: k.spec, adapterDir: pendingAdapter(config, rule.id, kernel) });
  const pending = { rule: rule.id, tool: kernel, spec: k.spec, hash, adapterHash, files, ...(k.model ? {} : { state: readState(dir) }), textHash: textHash(rule), readBack: readBack.readBack, assumptions: readBack.assumptions, at: nowIso() };
  writeText(path.join(dir, PENDING_FILE), `${JSON.stringify(pending, null, 2)}\n`);
  return { status: 'formalised', pending };
}

// The owner's approval of a rule's pending formal statement, given in its review: the pending files replace the
// statement in the rule's formal folder (the prover's proofs there are kept), the rule file names the spec, `rules.lock`
// holds the approved hash, and the history says who approved which version. `hash` is the pending hash the owner
// reviewed: refused when the statement waiting is another (a later draft needs its own approval), when it was written for
// other words than the rule's, or when its files changed since the formalisation was checked.
// Why the pending statement of `id` cannot be approved as the version reviewed (`hash`, and a native kernel's check
// `adapterHash`), or null.
function approvalProblem(config, id, { rule, pending, hash, adapterHash }) {
  const short = (h) => String(h ?? 'none').slice(0, 12);
  if (!rule || !pending) return `${id} has no formal statement waiting for approval`;
  if (pending.hash !== hash) return `${id}: the formal statement waiting (${short(pending.hash)}) is not the one reviewed (${short(hash)}); it needs its own approval`;
  if (!kernelOf(pending.tool).model && (pending.adapterHash ?? null) !== adapterHash) return `${id}: the check waiting with the statement (${short(pending.adapterHash)}) is not the one reviewed (${short(adapterHash)}); it needs its own approval`;
  if (pending.textHash !== textHash(rule)) return `${id}: the formal statement waiting was written for other words than the rule's; formalise it again`;
  const changed = lockMismatch(ruleHashes({ tool: pending.tool, formalDir: pendingDir(config, id), spec: pending.spec, adapterDir: pendingAdapter(config, id, pending.tool) }), pending);
  return changed ? `${id}: the pending formal statement changed after it was checked (${changed}); formalise it again` : null;
}

export function approveFormal(config, id, { by, at = today(), hash, adapterHash = null, review = null }) {
  const rule = findRule(config, id);
  const pending = readPending(config, id);
  const problem = approvalProblem(config, id, { rule, pending, hash, adapterHash });
  if (problem) throw new Error(problem);
  const dir = pendingDir(config, id);
  const target = formalDir(config, id);
  const proofs = path.join(target, kernelOf(pending.tool).proofs);
  const keep = readIfExists(proofs);
  const ownAdapter = !kernelOf(pending.tool).model && path.join(dir, ADAPTER);
  fs.cpSync(dir, target, { recursive: true, filter: (src) => ![PENDING_FILE, READBACK_FILE].includes(path.basename(src)) && src !== ownAdapter });
  if (keep !== null) writeText(proofs, keep);
  // A native kernel's locked check replaces the rule's adapter: it is part of the hash the owner approved.
  if (ownAdapter) {
    fs.rmSync(adapterDir(config, id), { recursive: true, force: true });
    fs.cpSync(ownAdapter, adapterDir(config, id), { recursive: true });
  }
  const lock = readLock(config);
  const version = (lock[id]?.version ?? 0) + 1;
  // A native kernel's check is approved with the statement; a model's adapter keeps the version the owner approved for
  // it (its own review, adapter.mjs).
  const locked = kernelOf(pending.tool).model ? (lock[id]?.adapterHash ?? null) : pending.adapterHash;
  lock[id] = { version, tool: pending.tool, pack: proofApproach(config, rule).pack, hash: pending.hash, adapterHash: locked, files: pending.files, textHash: pending.textHash, approvedBy: by, approvedAt: at, ...(review ? { review } : {}) };
  writeLock(config, lock);
  // The shipped code's run-time copy of the statement, the approved one (native.mjs `runtime`): in the same change.
  const copy = runtimeCopy(config, id, pending.tool);
  if (copy) writeText(path.join(config.root, copy), fs.readFileSync(path.join(target, kernelOf(pending.tool).spec), 'utf8'));
  rule.data.formal = { tool: pending.tool, spec: pending.spec };
  rule.data.history = [...(rule.data.history ?? []), historyEntry(by, `approved formal statement version ${version} (${pending.hash.slice(0, 12)})`, at)];
  writeRule(config, rule);
  fs.rmSync(dir, { recursive: true, force: true });
  return lock[id];
}

// Where a native rule's shipped code loads its statement from when it runs (kernels.mjs runtimeCopyOf), a checkout
// path, or null for a model rule or a rule naming no shipped code.
export function runtimeCopy(config, id, tool) {
  const code = !kernelOf(tool).model && readNative(adapterDir(config, id));
  return code ? runtimeCopyOf(code, tool) : null;
}

// The read-back of a pending statement for the owner's review: what it says, and every assumption it adds.
export function readBackText(pending) {
  const assumptions = pending.assumptions?.length ? pending.assumptions.map((a) => `- **${a.formal}**: ${a.text}${a.enforced ? ` (enforced by the code: ${a.enforced})` : ''}`) : ['- none'];
  const guards = pending.state?.length ? ['', `It guards ${pending.state.map((s) => `\`${s.file}\` \`${s.symbol}\``).join(', ')}: every write to them must be in the verified code.`] : [];
  return [`Formal statement (${pending.tool}, \`${pending.spec}\`, hash \`${pending.hash.slice(0, 12)}\`) reads: ${pending.readBack}`, '', 'Assumptions it adds that the plain words do not state:', '', ...assumptions, ...guards].join('\n');
}
