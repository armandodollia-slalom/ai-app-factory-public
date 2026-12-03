// GEN-25: the proof stage's flow, with the fake agent CLI and a scripted checker (the checker itself: lean-gate.test.mjs).
// A prover that succeeds on round 2; one that never does and escalates with the open goal and the last attempt; the
// ticket's rules rebuilt before it moves on; no council; the story council's call returning refuted or open.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { readMetricsLocal } from '../../pipeline/lib/state.mjs';
import { escalationNotes } from '../../board/lib/escalation.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { PROOF_ROUNDS_FILE, isProved, proveRule, verdictOf } from '../lib/prove.mjs';
import { gateReport, gateRule, rulesGate, ticketGate, ticketWorker } from '../lib/gate.mjs';
import { gateFile } from '../lib/pr.mjs';
import { UNPROVED } from '../lib/enabled.mjs';
import { ON, fakeAgents, tempRepo, writeLeanFormal, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const PROOFS = 'rules/RULE-1/formal/Rule/Proofs.lean';
const failing = (step, detail, goals = '') => ({ ok: false, failed: { step, detail }, theorems: [], goals, verdict: { status: 'open', refuted: [], open: ['Rule.Rule1'] } });
const passing = () => ({ ok: true, failed: null, theorems: [{ theorem: 'Rule.rule1', accepted: true }], goals: '', verdict: { status: 'proved', refuted: [], open: [] } });
// A checker that answers from a list (the last answer repeats), and counts its calls. Like checkRule, it hands its
// result to `within` (the gate's differential test).
function scripted(answers) {
  const calls = [];
  const check = (config, rule, opts) => {
    calls.push({ rule: rule.id, ...opts });
    const result = { folder: path.join(config.root, 'rules', rule.id, 'formal'), tool: 'lean', ...answers[Math.min(calls.length - 1, answers.length - 1)]() };
    opts.within?.(result, config.root);
    return result;
  };
  return { check, calls };
}
const agrees = () => ({ ok: true, cases: 3, differences: 0, seed: 1 });

function proofRepo(t, settings = {}, script = {}) {
  const repo = tempRepo(t, { ...ON, ...settings, rules: { enabled: true, ...settings.rules } });
  repo.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(repo, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(repo, 'RULE-1', { proofs: 'import Rule.Spec\n' });
  repo.write('rules/RULE-1/adapter/cases.json', '{}');
  const fake = fakeAgents(t, repo, { 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'a proof by induction, the prover\'s work' } }], ...script });
  repo.commit('rule');
  return { repo, fake, config: repo.config() };
}

test('a prover that succeeds on round 2: proved, each round recorded with its prover\'s pool entry and the orchestrator\'s decision logged', async (t) => {
  const { fake, config } = proofRepo(t, {}, { 'rule-prover': [{ writeFiles: { [PROOFS]: 'attempt 1' } }, { writeFiles: { [PROOFS]: 'attempt 2' } }] });
  const { check, calls } = scripted([() => failing('rulecheck', 'Rule.rule1: missing'), () => failing('prover build', 'error: unsolved goals', 'error: Rule/Proofs.lean:3:0: unsolved goals\n⊢ step .cancelled b ≠ .paid'), passing]);
  const out = await proveRule(config, findRule(config, 'RULE-1'), { story: 'SHOP-7', check });
  assert.deepEqual([out.status, out.rounds, out.by], ['proved', 2, 'delegate']);
  assert.equal(calls.length, 3, 'checked before any agent, then after each round');
  assert.deepEqual(fake.calls(), { 'stage-orchestrator': 1, 'rule-prover': 2 });
  assert.match(fake.prompts(), /=== rule-prover #2[\s\S]*# Prove RULE-1[\s\S]*What the checker said about round 1[\s\S]*prover build: error: unsolved goals[\s\S]*⊢ step \.cancelled b ≠ \.paid/, 'round 2 is told what the checker said');
  // The streams read as the product reads them (its own file, every branch's shard, the spool): where a record lands
  // depends on FACTORY_METRICS_SHARD and FACTORY_METRICS_SPOOL, which npm test sets and a plain run does not.
  const rounds = readMetricsLocal(config, PROOF_ROUNDS_FILE);
  assert.deepEqual(rounds.map((r) => [r.round, r.by, r.entry, r.status, r.failed]), [[0, 'harness', null, 'open', 'rulecheck'], [1, 'delegate', 'opus', 'open', 'prover build'], [2, 'delegate', 'opus', 'proved', null]]);
  assert.ok(rounds.every((r) => r.stage === 'rules-prove' && r.story === 'SHOP-7' && typeof r.ms === 'number'));
  const decisions = readMetricsLocal(config, 'decisions.jsonl');
  assert.deepEqual(decisions.map((d) => [d.stage, d.decision, d.entry]), [['rules-orchestrator', 'delegate', 'opus']]);
  const usage = readMetricsLocal(config, 'token-usage.jsonl');
  assert.deepEqual([...new Set(usage.map((u) => u.stage))].sort(), ['rules-orchestrator', 'rules-prove'], 'its cost is in the usage records');
});

test('AC5: no council sits and no clean-code seat is added: only the orchestrator and the prover run', async (t) => {
  const { repo, fake, config } = proofRepo(t, {}, { 'rule-prover': [{ writeFiles: { [PROOFS]: 'x' } }] });
  process.env.PIPELINE_FAKE_RECORD_ENV = 'PIPELINE_COUNCIL_MEMBER,PIPELINE_COUNCIL_LENS';
  t.after(() => delete process.env.PIPELINE_FAKE_RECORD_ENV);
  await proveRule(config, findRule(config, 'RULE-1'), { story: 'SHOP-7', check: scripted([() => failing('rulecheck', 'x'), passing]).check });
  assert.deepEqual(Object.keys(fake.calls()).sort(), ['rule-prover', 'stage-orchestrator']);
  for (const f of ['council-rounds.jsonl', 'council-findings.jsonl', 'council-selections.jsonl']) assert.deepEqual(readMetricsLocal(config, f), [], f);
  const seats = fs.readFileSync(path.join(repo.dir, '.factory/fake-script.json.env.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(seats.map((s) => [s.agent, s.PIPELINE_COUNCIL_MEMBER, s.PIPELINE_COUNCIL_LENS]), [['stage-orchestrator', null, null], ['rule-prover', null, null]], 'no agent sits as a council member or on a lens');
  const reference = fs.readFileSync(path.join(ROOT, 'docs/configuration.md'), 'utf8');
  assert.match(reference, /`rules\.maxProofRounds`[^\n]*Not a council stage: the pass is the checker's, so no council sits and no clean-code seat is added/);
});

test('the orchestrator may prove the rule itself: the prover is not started, and the rounds name the orchestrator\'s entry', async (t) => {
  const { fake, config } = proofRepo(t, { orchestrator: { model: 'sonnet' } }, { 'stage-orchestrator': [{ result: { decision: 'self', reason: 'a two-line proof' } }, { writeFiles: { [PROOFS]: 'mine' } }] });
  const out = await proveRule(config, findRule(config, 'RULE-1'), { story: 'SHOP-7', check: scripted([() => failing('rulecheck', 'x'), passing]).check });
  assert.deepEqual([out.status, out.by], ['proved', 'self']);
  assert.deepEqual(fake.calls(), { 'stage-orchestrator': 2 });
  assert.match(fake.prompts(), /=== stage-orchestrator #2[\s\S]*# You are doing the rule-prover work yourself[\s\S]*# Rule prover/);
  assert.equal(readMetricsLocal(config, PROOF_ROUNDS_FILE).at(-1).entry, 'sonnet');
});

test('AC3: rules.maxProofRounds rounds without a passing proof escalate to the owner with the open goal and the last attempt; the ticket waits', async (t) => {
  const { repo, config } = proofRepo(t, { rules: { maxProofRounds: 2 } }, { 'rule-prover': [{ writeFiles: { [PROOFS]: 'theorem rule1 : Rule1 := by\n  intro b\n  cases b' } }] });
  const { check } = scripted([() => failing('prover build', 'error: unsolved goals', 'error: Rule/Proofs.lean:4:2: unsolved goals\ncase true\n⊢ False')]);
  const out = await proveRule(config, findRule(config, 'RULE-1'), { story: 'SHOP-7', check });
  assert.deepEqual([out.status, out.rounds], ['open', 2]);
  const notes = escalationNotes(config, 'SHOP-7');
  assert.deepEqual(notes.map((n) => n.stage), ['proofs'], 'board fail puts this note in the owner\'s questions');
  assert.match(notes[0].text, /RULE-1 is not proved[\s\S]*## Open goal[\s\S]*case true\n⊢ False[\s\S]*## Last attempt[\s\S]*cases b/);
  const waits = await ticketGate(config, { launch: ticketWorker, story: 'SHOP-8', files: ['src/Order.cs'], check, base: 'main', surface: async () => [] });
  assert.equal(waits.outcome, UNPROVED);
  assert.match(waits.reason, /^RULE-1: not proved by the checker after rules\.maxProofRounds rounds; the owner is asked/);
  assert.ok(fs.existsSync(path.join(repo.dir, '.factory/state/escalations/SHOP-8-proofs.md')));
});

// Council round 7, limit 2: the ticket stage's worker holds no credential in its environment; the ones the pipeline's
// process holds reach it on standard input and go to its agent runs (the orchestrator's decision and the prover), which
// the fake agent records. The token is set at run time, as the pipeline mints it.
test('limit 2: the ticket stage\'s worker hands the pipeline\'s credentials to its agent runs only', { timeout: 600_000 }, async (t) => {
  const { repo, fake } = proofRepo(t, { rules: { maxProofRounds: 1 } }, { 'rule-prover': [{ result: {} }] });
  repo.sh('checkout', '-q', '-b', 'change');
  repo.write('src/Order.cs', 'class Order { int s; }\n');
  repo.commit('the ticket\'s change');
  // Credentials of each kind the predicate knows (named like one, a URL with a password in it): the worker starts only
  // without them (it refuses otherwise), and its agent runs get them on standard input. No verifier runs here.
  const set = { FAKE_PROVER_KEY: 'k-round7', SHOP_DATABASE: 'postgres://shop:pw-r7@db/shop', PIPELINE_FAKE_RECORD_ENV: 'FAKE_PROVER_KEY,SHOP_DATABASE' };
  const saved = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  Object.assign(process.env, set);
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
  // The caller's seed, count and files reach the worker process (council round 7, F9: it dropped them).
  const out = await ticketGate(repo.config(), { story: 'SHOP-70', base: 'main', seed: 4242, count: 3, files: ['src/Order.cs'] });
  assert.equal(out?.outcome, UNPROVED, 'the open proof waits for the owner');
  const recorded = JSON.parse(fs.readFileSync(gateFile(repo.config(), 'SHOP-70'), 'utf8'));
  assert.deepEqual([recorded.seed, recorded.count, recorded.results.map((r) => r.rule)], [4242, 3, ['RULE-1']]);
  assert.deepEqual(fake.calls(), { 'stage-orchestrator': 1, 'rule-prover': 1 }, 'the agents ran from the worker');
  const env = fs.readFileSync(path.join(repo.dir, '.factory', 'fake-script.json.env.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(env.map((e) => [e.agent, e.FAKE_PROVER_KEY, e.SHOP_DATABASE]), [['stage-orchestrator', 'k-round7', set.SHOP_DATABASE], ['rule-prover', 'k-round7', set.SHOP_DATABASE]]);
});

test('AC4: a ticket that changes a rule\'s area rebuilds that rule\'s proofs, which must pass; other tickets check nothing', async (t) => {
  const { repo, fake, config } = proofRepo(t);
  writeRuleFile(repo, 'RULE-2', { area: ['src/Basket.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  repo.write('src/Basket.cs', 'class Basket {}\n');
  repo.commit('a second approved rule, on the base branch');
  const { check, calls } = scripted([passing]);
  assert.equal(await ticketGate(config, { launch: ticketWorker, story: 'SHOP-9', files: ['src/Order.cs', 'README.md'], check, diff: agrees, base: 'main', surface: async () => [] }), null);
  assert.deepEqual(calls.map((c) => [c.rule, c.stage, c.base]), [['RULE-1', 'ticket', 'main']], 'only the rule in the area, its statement checked against the base branch\'s hash');
  assert.deepEqual(fake.calls(), {}, 'a proof that still passes needs no agent');
  // Outside every area only the surface check runs (council round 7, limit 6), never a proof.
  assert.equal(await ticketGate(config, { launch: ticketWorker, story: 'SHOP-9', files: ['docs/x.md'], check, base: 'main', surface: async () => [] }), null);
  assert.equal(calls.length, 1, 'a ticket outside every area proves nothing');
  const off = tempRepo(t);
  assert.equal(await ticketGate(off.config(), { launch: ticketWorker, story: 'X', files: ['src/Order.cs'], check, base: 'main' }), null, 'nothing runs while the rules are off');
  assert.equal(calls.length, 1);
});

test('AC7: called by the story council, an accepted refutation returns refuted with the counterexample, no proof returns open; neither escalates', async (t) => {
  const { repo, config } = proofRepo(t, { rules: { maxProofRounds: 1 } }, { 'rule-prover': [{ writeFiles: { [PROOFS]: 'theorem rule1_false : ¬ Rule1 := ...' }, result: { proved: ['Rule.rule1_false'], counterexample: 'a price of -0.01 with a discount of -0.01 gives a total of -0.01' } }] });
  const refuted = scripted([() => failing('rulecheck', 'Rule.rule1: missing'), () => ({ ok: false, failed: { step: 'rulecheck', detail: 'Rule.rule1: missing' }, theorems: [{ theorem: 'Rule.rule1_false', accepted: true }], verdict: { status: 'refuted', refuted: ['Rule.Rule1'], open: [] } })]);
  const r = await proveRule(config, findRule(config, 'RULE-1'), { stage: 'story', story: 'SHOP-10', check: refuted.check });
  assert.deepEqual([r.status, r.counterexample, r.refuted], ['refuted', 'a price of -0.01 with a discount of -0.01 gives a total of -0.01', ['Rule.Rule1']]);
  assert.equal(refuted.calls[0].stage, 'story', 'the pending statement is checked, not the approved one');
  const open = await proveRule(config, findRule(config, 'RULE-1'), { stage: 'story', story: 'SHOP-10', check: scripted([() => failing('rulecheck', 'Rule.rule1: missing')]).check });
  assert.equal(open.status, 'open');
  assert.match(open.reason, /no proof the checker accepts within rules\.maxProofRounds \(1\)/);
  assert.deepEqual(escalationNotes(config, 'SHOP-10'), [], 'no escalation: both are items of the story review');
  assert.equal(fs.existsSync(path.join(repo.dir, '.factory/state/escalations')), false);
});

const CHECKS = [{ theorem: 'Rule.rule1', statement: 'Rule.Rule1', negated: false }, { theorem: 'Rule.rule1_false', statement: 'Rule.Rule1', negated: true }];
const accepted = (theorem) => ({ theorem, accepted: true, why: null });

test('SOL-01: a check that failed as a whole proves nothing: a module failure (a declared axiom) with every required theorem accepted is open, never proved', () => {
  const axiom = { ok: false, failed: { step: 'rulecheck', detail: 'Rule.Proofs: declares axiom unusedOrderFact' }, theorems: [accepted('Rule.rule1')] };
  assert.equal(verdictOf(axiom, CHECKS.slice(0, 1)).status, 'open');
  for (const answer of [{}, { ok: 'yes', theorems: [accepted('Rule.rule1')] }, { ok: false, failed: { step: 'kernel', detail: 'x' }, theorems: [accepted('Rule.rule1')] }, null]) assert.equal(verdictOf(answer, CHECKS.slice(0, 1)).status, 'open', JSON.stringify(answer));
  // Only rejected theorems (the build and module checks passed): an accepted refutation refutes; nothing proves.
  const refutes = { ok: false, failed: { step: 'rulecheck', detail: 'Rule.rule1: missing', theoremsOnly: true }, theorems: [{ theorem: 'Rule.rule1', accepted: false, why: 'missing' }, accepted('Rule.rule1_false')] };
  assert.equal(verdictOf(refutes, CHECKS).status, 'refuted');
  const other = { ok: false, failed: { step: 'rulecheck', detail: 'Rule.extra: missing', theoremsOnly: true }, theorems: [accepted('Rule.rule1'), { theorem: 'Rule.extra', accepted: false, why: 'missing' }] };
  assert.equal(verdictOf(other, CHECKS.slice(0, 1)).status, 'open', 'a rejected theorem fails the check: the rule is not proved');
  assert.equal(isProved({ ok: false, verdict: { status: 'proved' } }), false);
  assert.equal(isProved({ ok: true, verdict: { status: 'proved' } }), true);
});

test('SOL-01: the gate and the proof stage fail a check that says proved without passing; a model rule whose differential test did not run fails', async (t) => {
  const { config } = proofRepo(t, { rules: { maxProofRounds: 1 } }, { 'rule-prover': [{ result: {} }] });
  const rule = findRule(config, 'RULE-1');
  const liar = scripted([() => ({ ok: false, failed: { step: 'rulecheck', detail: 'declares axiom' }, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } })]);
  const gated = await gateRule(config, rule, { base: 'main', count: 3, seed: 1, check: liar.check, diff: agrees, surface: async () => [] });
  assert.deepEqual([gated.ok, gated.proof.status], [false, 'open']);
  assert.notEqual((await proveRule(config, rule, { story: 'SHOP-11', check: liar.check })).status, 'proved');
  const notRun = await gateRule(config, rule, { base: 'main', count: 3, seed: 1, check: scripted([passing]).check, diff: () => null, surface: async () => [] });
  assert.deepEqual([notRun.ok, notRun.diff?.failed], [false, 'the differential test did not run']);
  const outcome = await ticketGate(config, { launch: ticketWorker, story: 'SHOP-11', files: ['src/Order.cs'], check: scripted([passing]).check, diff: () => null, base: 'main', surface: async () => [] });
  assert.equal(outcome?.outcome, UNPROVED, 'no differential result: the ticket waits');
});

test('SOL-01, the class: a checker that throws (a missing toolchain) fails its rule and names why; the gate does not stop or pass', async (t) => {
  const { repo, config } = proofRepo(t, { rules: { toolchains: { lean: '/nonexistent/elan' } } });
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  repo.commit('locked');
  repo.sh('checkout', '-q', '-b', 'change');
  const out = await rulesGate(config, { base: 'main', files: ['src/Order.cs'], surface: async () => [] });
  assert.equal(out.status, 'failed');
  assert.match(gateReport(out), /^RULE-1 FAILED: its proof is open \(toolchain: rules\.toolchains\.lean is \/nonexistent\/elan, which does not exist/);
});

// T7 (council round 1): the ticket gate's side effects. Its result is recorded for the pull request's description, and
// a proved rule whose code disagrees with its model is escalated to the owner with the failing input.
test('T7: the ticket gate records its result for the PR description, and escalates a code/model disagreement with the input', async (t) => {
  const { config } = proofRepo(t);
  // A differential result names the first differing answers as their exact JSON text (diff.mjs, SOL-13).
  const disagrees = () => ({ ok: false, cases: 3, differences: 1, seed: 5, first: { case: { id: 'b1', ops: [{ op: 'pay' }] }, model: '"cancelled"', code: '"paid"' } });
  const out = await ticketGate(config, { launch: ticketWorker, story: 'SHOP-12', files: ['src/Order.cs'], check: scripted([passing]).check, diff: disagrees, base: 'main', surface: async () => [] });
  assert.deepEqual([out.outcome, out.reason], [UNPROVED, 'RULE-1: the code disagrees with its model; the owner is asked (escalation note: proofs)']);
  const record = JSON.parse(fs.readFileSync(path.join(config.root, config.stateDir, 'rules', 'SHOP-12-gate.json'), 'utf8'));
  assert.deepEqual([record.status, record.results[0].rule, record.results[0].diff.differences], ['failed', 'RULE-1', 1]);
  const notes = escalationNotes(config, 'SHOP-12', { outcome: UNPROVED });
  assert.match(notes.map((n) => n.text ?? n.body ?? JSON.stringify(n)).join('\n'), /the code disagrees with RULE-1[\s\S]*first failing input \{"id":"b1","ops":\[\{"op":"pay"\}\]\}: model "cancelled", code "paid"/);
});
