// GEN-24: each approved rule is formalised with its proofs left open and read back in plain words; the owner's approval
// records the spec's path and hash; a changed statement fails the check until the owner approves it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { entryFor } from '../../pipeline/lib/pool.mjs';
import { approveFormal, formalise, formalisationProblems, needsFormalising, readBackText, readPending } from '../lib/formalise.mjs';
import { findRule, readLock, storeProblems } from '../lib/store.mjs';
import { approveRule, reviewedVersion } from '../lib/review.mjs';
import { parseEscalationMarker } from '../../board/lib/escalation.mjs';
import { storyReviewComment } from '../../story/lib/review.mjs';
import { KERNELS, harnessPin } from '../lib/kernels.mjs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
import { LEAN_SPEC, ON, fakeAgents, formaliserFiles, tempRepo, writeRuleFile } from './fixtures/repo.mjs';

const SPEC_A1 = 'import Rule.Model\n\nnamespace Rule\n\ndef A1 : Prop := True\n\ndef Rule1 : Prop := A1 → ∀ s, step s = s\n\nend Rule\n';

function ruleRepo(t, settings = ON) {
  const repo = tempRepo(t, settings);
  repo.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(repo, 'RULE-1', { area: ['src/Order.cs'] }, 'Stepping an order never changes its status.');
  return repo;
}

// A run that writes `files` as the formaliser would, and records the call.
const writer = (repo, files, calls = []) => async (o) => {
  calls.push(o);
  for (const [rel, text] of Object.entries(files)) repo.write(rel, text);
  return { ok: true, output: 'AGENT_RESULT: {"spec": "Rule/Spec.lean"}' };
};

test('AC1: an approved rule with no formal spec gets a statement with its proofs open and a read-back listing every added assumption (fake formaliser CLI)', async (t) => {
  const repo = ruleRepo(t);
  const fake = fakeAgents(t, repo, { 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1', { spec: SPEC_A1, assumptions: [{ formal: 'A1', text: 'orders are never empty', enforced: 'no' }] }), result: { spec: 'Rule/Spec.lean' } }] });
  const config = repo.config();
  assert.equal(needsFormalising(config, findRule(config, 'RULE-1')), true);
  const out = await formalise(config, findRule(config, 'RULE-1'));
  assert.equal(out.status, 'formalised', JSON.stringify(out));
  assert.match(fake.prompts(), /=== rule-formaliser #1[\s\S]*# Formalise RULE-1[\s\S]*rules\/RULE-1\/pending\/[\s\S]*Stepping an order never changes its status\./);
  assert.equal(entryFor(config, { name: 'rule-formaliser' }).name, 'opus', 'the formaliser runs on its models.agents pool entry');
  const pending = readPending(config, 'RULE-1');
  assert.equal(pending.spec, 'Rule/Spec.lean');
  assert.deepEqual(pending.assumptions, [{ formal: 'A1', text: 'orders are never empty', enforced: 'no' }]);
  assert.equal(repo.read('rules/RULE-1/pending/lean-toolchain'), fs.readFileSync(harnessPin('lean'), 'utf8'), 'the harness pins the toolchain');
  assert.match(readBackText(pending), /reads: Stepping never changes a status\.[\s\S]*\*\*A1\*\*: orders are never empty \(enforced by the code: no\)/);
  assert.equal(needsFormalising(config, findRule(config, 'RULE-1')), false, 'a pending statement of the same words is not formalised again');
});

test('AC1: the harness rejects a formalisation whose read-back leaves out an assumption, whose statement cheats, or whose proofs are not open', (t) => {
  const repo = ruleRepo(t);
  const dir = path.join(repo.dir, 'rules/RULE-1/pending');
  const write = (files) => {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const [rel, text] of Object.entries(files)) repo.write(rel, text);
    repo.write('rules/RULE-1/pending/lean-toolchain', 'leanprover/lean4:v4.36.0\n');
  };
  write(formaliserFiles('RULE-1', { spec: SPEC_A1 }));
  assert.deepEqual(formalisationProblems(dir, 'lean'), ['the statement adds the assumption A1, which the read-back does not list']);
  write(formaliserFiles('RULE-1', { spec: LEAN_SPEC.replace('∀ s, step s = s', 'sorry') }));
  assert.deepEqual(formalisationProblems(dir, 'lean'), ['Rule/Spec.lean uses `sorry`; a statement or its check may not assume or skip anything']);
  write(formaliserFiles('RULE-1', { spec: `${LEAN_SPEC}\naxiom cheat : False\n` }));
  assert.match(formalisationProblems(dir, 'lean').join('\n'), /Rule\/Spec\.lean uses `axiom`/);
  write(formaliserFiles('RULE-1', { proofs: 'import Rule.Spec\n\nnamespace Rule\n\ntheorem rule1 : Rule1 := fun _ => rfl\n\nend Rule\n' }));
  assert.deepEqual(formalisationProblems(dir, 'lean'), ['Rule/Proofs.lean must leave its proofs open (`sorry`): the prover proves them after the owner\'s approval']);
  write(formaliserFiles('RULE-1', { spec: LEAN_SPEC.replace('import Rule.Model', 'public import Rule.Model') }));
  assert.match(formalisationProblems(dir, 'lean').join('\n'), /cannot read the dependency on line 1 of Rule\/Spec\.lean/);
});

test('AC2: the owner\'s approval records the spec\'s path in the rule and its hash in rules.lock, with who approved it', async (t) => {
  const repo = ruleRepo(t);
  const config = repo.config();
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1')) });
  const pending = readPending(config, 'RULE-1');
  const locked = approveFormal(config, 'RULE-1', { by: 'shop-owner', at: '2026-11-25', hash: pending.hash });
  const rule = findRule(config, 'RULE-1');
  assert.deepEqual(rule.data.formal, { tool: 'lean', spec: 'Rule/Spec.lean' });
  assert.deepEqual(readLock(config)['RULE-1'], locked);
  assert.equal(locked.hash, pending.hash);
  assert.deepEqual([locked.version, locked.approvedBy, locked.approvedAt], [1, 'shop-owner', '2026-11-25']);
  assert.match(rule.data.history.at(-1).change, /^approved formal statement version 1 \([0-9a-f]{12}\)$/);
  assert.equal(rule.data.history.at(-1).by, 'shop-owner');
  assert.equal(fs.existsSync(path.join(repo.dir, 'rules/RULE-1/pending')), false);
  assert.ok(fs.existsSync(path.join(repo.dir, 'rules/RULE-1/formal/Rule/Proofs.lean')));
  assert.deepEqual(storeProblems(config), []);
});

test('AC3: an agent changing an approved statement fails the rule check, naming the rule, until the owner approves the change', async (t) => {
  const repo = ruleRepo(t);
  const config = repo.config();
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1')) });
  approveFormal(config, 'RULE-1', { by: 'owner', hash: readPending(config, 'RULE-1')?.hash });
  repo.write('rules/RULE-1/formal/Rule/Spec.lean', LEAN_SPEC.replace('∀ s, step s = s', 'True'));
  assert.match(storeProblems(config).join('\n'), /rules\/RULE-1\.md: RULE-1: its formal statement no longer matches its approved hash/);
  repo.write('rules/RULE-1/formal/Rule/Proofs.lean', 'import Rule.Spec\n\ntheorem helper : True := trivial\n');
  repo.write('rules/RULE-1/formal/Rule/Spec.lean', LEAN_SPEC);
  assert.deepEqual(storeProblems(config), [], 'proofs and helper lemmas may change; the statement may not');
  assert.throws(() => approveFormal(config, 'RULE-1', { by: 'owner', hash: readPending(config, 'RULE-1')?.hash }), /RULE-1 has no formal statement waiting for approval/, 'nothing to approve: no agent records an approval on its own');
});

test('AC3: a pending statement edited after its check is not approved', async (t) => {
  const repo = ruleRepo(t);
  const config = repo.config();
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1')) });
  repo.write('rules/RULE-1/pending/Rule/Spec.lean', LEAN_SPEC.replace('∀ s, step s = s', 'True'));
  assert.throws(() => approveFormal(config, 'RULE-1', { by: 'owner', hash: readPending(config, 'RULE-1')?.hash }), /changed after it was checked/);
});

test('AC4: when the plain words change, the step runs again and the old statement is replaced only when the owner approves the new one', async (t) => {
  const repo = ruleRepo(t);
  const config = repo.config();
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1')) });
  const v1 = approveFormal(config, 'RULE-1', { by: 'owner', hash: readPending(config, 'RULE-1')?.hash });
  assert.equal(needsFormalising(config, findRule(config, 'RULE-1')), false);
  writeRuleFile(repo, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } }, 'Stepping an order never changes its status, unless it is cancelled.');
  assert.equal(needsFormalising(config, findRule(config, 'RULE-1')), true, 'new words, new statement');
  const out = await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1', { spec: SPEC_A1, assumptions: [{ formal: 'A1', text: 'x' }] })) });
  assert.equal(out.status, 'formalised');
  assert.equal(readLock(config)['RULE-1'].hash, v1.hash, 'the approved version stays locked while the new one waits');
  assert.equal(repo.read('rules/RULE-1/formal/Rule/Spec.lean'), LEAN_SPEC, 'the old statement stays in place');
  assert.deepEqual(storeProblems(config), [], 'the store still checks against the approved version');
  const v2 = approveFormal(config, 'RULE-1', { by: 'owner', hash: readPending(config, 'RULE-1')?.hash });
  assert.equal(v2.version, 2);
  assert.equal(repo.read('rules/RULE-1/formal/Rule/Spec.lean'), SPEC_A1, 'replaced on approval');
  assert.deepEqual(storeProblems(config), []);
});

test('SOL-03: an approval locks exactly the statement the owner reviewed; a later draft of the same rule needs its own approval', async (t) => {
  const repo = ruleRepo(t);
  const config = repo.config();
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1')) });
  const reviewed = readPending(config, 'RULE-1');
  const rule = findRule(config, 'RULE-1');
  const body = storyReviewComment({ key: 'SHOP-1', round: 1, draft: '# SHOP-1: x\n', summary: 'none', items: [{ id: 'RULE-1', action: 'new', title: rule.data.title, text: rule.text, pending: reviewed, proof: { status: 'proved' } }], questions: [], council: { passed: true, score: 10, rounds: 1, members: [], findings: [] } });
  assert.match(body, new RegExp(`hash \`${reviewed.hash.slice(0, 12)}\``), 'the review shows the hash it binds to');
  const item = parseEscalationMarker(body).rules[0];
  assert.deepEqual([item.hash, item.textHash], [reviewed.hash, reviewedVersion({ text: rule.text }).textHash]);
  // A second draft replaces the pending statement before the approval is processed.
  await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, formaliserFiles('RULE-1', { spec: LEAN_SPEC.replace('∀ s, step s = s', 'True') })) });
  assert.notEqual(readPending(config, 'RULE-1').hash, reviewed.hash);
  assert.match(approveRule(config, item, { by: 'owner', at: '2026-11-25T10:00:00Z', ref: 'SHOP-1' }), /RULE-1: the formal statement waiting \([0-9a-f]{12}\) is not the one reviewed/);
  assert.deepEqual(readLock(config), {}, 'nothing is locked');
  assert.equal(fs.existsSync(path.join(repo.dir, 'rules/RULE-1/formal')), false, 'nothing is copied into the approved folder');
  assert.throws(() => approveFormal(config, 'RULE-1', { by: 'owner', hash: reviewed.hash }), /is not the one reviewed/);
  assert.throws(() => approveFormal(config, 'RULE-1', { by: 'owner' }), /is not the one reviewed/, 'an approval names the hash it approves');
  // The words changed after the review: refused too.
  const words = { ...item, hash: readPending(config, 'RULE-1').hash };
  repo.write('rules/RULE-1.md', repo.read('rules/RULE-1.md').replace('never changes', 'rarely changes'));
  assert.match(approveRule(config, words, { by: 'owner', at: '2026-11-25T10:00:00Z', ref: 'SHOP-1' }), /RULE-1: its words are not the ones reviewed/);
  assert.deepEqual(readLock(config), {});
});

test('the step runs no agent while the rules are off, or for a rule whose stack has no proof kernel', async (t) => {
  const calls = [];
  const off = ruleRepo(t, {});
  assert.deepEqual(await formalise(off.config(), findRule({ ...off.config(), rules: { enabled: true, dir: 'rules' } }, 'RULE-1'), { run: writer(off, {}, calls) }), { status: 'off' });
  const repo = tempRepo(t, ON);
  repo.write('db/schema.sql', 'create table x();\n');
  writeRuleFile(repo, 'RULE-1', { area: ['db/schema.sql'] });
  const config = repo.config();
  const out = await formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, {}, calls) });
  assert.equal(out.status, 'not-supported');
  assert.match(out.reason, /^proven rules not supported for this stack/);
  assert.equal(calls.length, 0);
});

// SOL-04: the formalising step for a native verifier (verus, gobra, nagini, openjml), without the verifier: the
// committed trial fixtures are accepted as a formalisation (statement, open proofs, the rule's check, native.json), and
// each part the harness requires is refused when missing or cheating. The real verifiers run the same chain in
// native-gate.test.mjs and verus-gate.test.mjs.
const NATIVE = {
  verus: { dir: path.join(ROOT, 'docs/design/proven-rules/evidence'), code: ['src/code.rs', 'verus/locked/code.rs'], spec: 'verus/locked/spec.rs', proofs: 'verus/locked/proofs.rs', adapter: (f) => `rule/verus/adapter/${f}`, open: (t) => `${t}\nverus! {\nproof fn rule_open() { admit(); }\n}\n` },
  gobra: { dir: path.join(ROOT, 'scripts/rules/test/fixtures/native/gobra'), code: ['src/order/code.go', 'code.go'], spec: 'spec.go', proofs: 'proofs.go', adapter: (f) => f, open: (t) => t.replace('func Rule1(pay bool) {}', 'func Rule1(pay bool) {\n\tassume rule1Holds(pay)\n}') },
  nagini: { dir: path.join(ROOT, 'scripts/rules/test/fixtures/native/nagini'), code: ['src/order/code.py', 'code.py'], spec: 'spec.py', proofs: 'proofs.py', adapter: (f) => f, open: (t) => t.replace('    Ensures(rule1_holds(pay))', '    Ensures(rule1_holds(pay))\n    Assume(rule1_holds(pay))') },
  openjml: { dir: path.join(ROOT, 'scripts/rules/test/fixtures/native/openjml'), code: ['src/main/java/Order.java', 'Order.java'], spec: 'Spec.java', proofs: 'Proofs.java', adapter: (f) => f, open: (t) => t.replace('public static void rule1(boolean pay) {}', 'public static void rule1(boolean pay) {\n        //@ assume Spec.rule1Holds(pay);\n    }') },
};
for (const [tool, n] of Object.entries(NATIVE)) {
  test(`SOL-04: ${tool}: the formalising step accepts the native statement, open proofs, check and native.json, and refuses each missing or cheating part`, async (t) => {
    const k = KERNELS[tool];
    const read = (rel) => fs.readFileSync(path.join(n.dir, rel), 'utf8');
    const files = (over = {}) => ({ [k.spec]: read(n.spec), [k.proofs]: n.open(read(n.proofs)), ...Object.fromEntries(k.native.adapter.map((f) => [`adapter/${f}`, read(n.adapter(f))])), 'adapter/native.json': JSON.stringify({ code: n.code[0] }), 'state.json': JSON.stringify([{ file: n.code[0], symbol: 'step' }]), 'readback.json': JSON.stringify({ readBack: 'A cancelled order never becomes paid.', assumptions: [] }), ...over });
    const attempt = async (over) => {
      const repo = tempRepo(t, ON);
      repo.write(n.code[0], read(n.code[1]));
      writeRuleFile(repo, 'RULE-1', { area: [`${path.posix.dirname(n.code[0])}/*${path.extname(n.code[0])}`] }, 'A cancelled order never becomes paid.');
      const config = repo.config();
      const pending = Object.fromEntries(Object.entries(files(over)).filter(([, v]) => v !== null).map(([f, v]) => [`rules/RULE-1/pending/${f}`, v]));
      return formalise(config, findRule(config, 'RULE-1'), { run: writer(repo, pending) });
    };
    const ok = await attempt();
    assert.deepEqual([ok.status, ok.problems], ['formalised', undefined]);
    assert.match(ok.pending.adapterHash, /^[0-9a-f]{64}$/, 'the rule\'s check is hashed with the statement the owner approves');
    const check = `adapter/${k.native.adapter.at(-1)}`;
    const refused = {
      'no check': [{ [check]: null }, new RegExp(`the rule's check ${check} is missing`)],
      'a cheat in the check': [{ [check]: `${read(n.adapter(k.native.adapter.at(-1)))}\n${tool === 'verus' ? 'verus! { proof fn x() { assume(false); } }' : tool === 'nagini' ? 'Assume(False)' : tool === 'gobra' ? '// @ assume false' : '//@ assume false;'}\n` }, new RegExp(`${check} uses \`${tool === 'nagini' ? 'Assume' : 'assume'}\``)],
      'proofs not open': [{ [k.proofs]: read(n.proofs) }, /must leave its proofs open/],
      'native.json outside the area': [{ 'adapter/native.json': JSON.stringify({ code: 'README.md' }) }, /names README\.md, which is not a file of the rule's area/],
      // CC-16 (council round 2): a malformed native.json is an invalid formalisation, never a crash of the step.
      'native.json not JSON': [{ 'adapter/native.json': '{not json' }, /adapter\/native\.json must name the shipped code/],
      'no guarded state': [{ 'state.json': null }, /state\.json must list the state fields the rule guards/],
      'guarded state in no file': [{ 'state.json': JSON.stringify([{ file: 'src/gone.x', symbol: 'step' }]) }, /state\.json names src\/gone\.x, which is not a file of the checkout/],
      'a dependency split across lines': [{ [k.spec]: `${tool === 'verus' ? 'use\n    crate::code::*;\n' : tool === 'nagini' ? 'from\\\n os import path\n' : 'import\n  "fmt"\n'}${read(n.spec)}` }, /cannot read the dependency/],
    };
    for (const [name, [over, problem]] of Object.entries(refused)) {
      if (name === 'a dependency split across lines' && tool === 'openjml') continue;
      const out = await attempt(over);
      assert.equal(out.status, 'invalid', name);
      assert.match(out.problems.join('\n'), problem, name);
    }
  });
}
