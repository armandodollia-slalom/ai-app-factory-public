// GEN-26: the rule's adapter written by test automation in its own change and reviewed by the test automation council;
// the rules a pull request touches in its description; a red rule gate on a pull request the councils passed recorded
// as a miss of the seated members.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { appendJsonl } from '../../pipeline/lib/util.mjs';
import { metricsFile, readMetricsLocal } from '../../pipeline/lib/state.mjs';
import { recordCiMisses } from '../../pipeline/lib/findings.mjs';
import { adapterTask, writeAdapter } from '../lib/adapter.mjs';
import { recordGate, rulesPrSection } from '../lib/pr.mjs';
import { findRule, readRules } from '../lib/store.mjs';
import { KERNELS } from '../lib/kernels.mjs';
import { loadPacks } from '../../factory/lib/detect.mjs';
import { installLines, toolchainHome } from '../lib/toolchain.mjs';
import { recordContent } from '../lib/content.mjs';
import { defaultSettings } from '../../pipeline/lib/settings.mjs';
import { ON, fakeAgents, tempRepo, writeLeanFormal, writeRuleFile } from './fixtures/repo.mjs';
import { parseEscalationMarker, resolveCheck } from '../../board/lib/escalation.mjs';
import { REVIEW_KINDS } from '../../story/lib/reviews.mjs';
import { fakeDelivery, storyRepo, tick } from '../../story/test/fixtures/board.mjs';
import { adapterHash } from '../lib/closure.mjs';
import { textHash } from '../lib/formalise.mjs';
import { adapterTrial, gateReport, rulesGate, ticketGate, ticketWorker } from '../lib/gate.mjs';
import { adapterSaid } from '../rules.mjs';
import { currentHash, readLock, writeLock } from '../lib/store.mjs';
import { ADAPTER_ITEM } from '../lib/review.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ADAPTER = 'rules/RULE-1/adapter';
const files = { [`${ADAPTER}/code/Ops.cs`]: 'static class Ops {}\n', [`${ADAPTER}/lean/Main.lean`]: 'def main : IO Unit := pure ()\n', [`${ADAPTER}/cases.json`]: '{"sequences": []}\n', [`${ADAPTER}/boundary-cases.jsonl`]: '{"ops": []}\n' };

function repo(t, script) {
  const r = tempRepo(t, ON);
  r.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  const fake = fakeAgents(t, r, script);
  return { r, fake, config: r.config() };
}

// A repository with a board (the fake gh, a bare origin) and RULE-1's statement approved and locked on main, no adapter.
function boardRepo(t, script) {
  const s = storyRepo(t, { settings: { rules: { enabled: true, toolchains: { lean: '/nonexistent/elan' }, approvals: { trustedAuthors: ['pipeline-bot'] } } }, script });
  s.repo.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(s.repo, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(s.repo, 'RULE-1');
  const config = s.repo.config();
  const rule = findRule(config, 'RULE-1');
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, rule), textHash: textHash(rule) } });
  // The factory's machine-local state (the adapter's worktree among it) is ignored, as `factory render` writes it: a
  // nested worktree the app's files listed would fail the gate's links step (council round 10, C10-2).
  s.repo.write('.factory/.gitignore', 'state/\n');
  s.repo.sh('add', 'src', 'rules', '.factory/.gitignore');
  s.repo.sh('commit', '-q', '-m', 'rule');
  s.repo.sh('push', '-q', 'origin', 'main');
  s.repo.sh('update-ref', 'refs/remotes/origin/main', 'main');
  return { ...s, config };
}
const ADAPTER_SCRIPT = { 'test-automation': [{ writeFiles: files }], 'test-automation-verifier': [{ result: { score: 10, summary: 'every operation of the model is driven', gaps: [] } }] };
// The adapter's run as the gate runs it, passing: this machine has no Lean (the trial's own tests are below).
const RUNS = { trial: async () => null };

test('AC1, F5: test automation writes the adapter in its own change, from the pack\'s template, reviewed by its council (clean-code seat included); the owner is asked to approve that exact adapter, and it is not written again while the review is open', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  const out = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS);
  assert.equal(out.status, 'review');
  const r = s.repo;
  assert.equal(r.sh('rev-parse', '--abbrev-ref', 'HEAD').stdout.trim(), 'main', 'the ticket\'s checkout is untouched');
  const tree = r.sh('ls-tree', '-r', '--name-only', out.branch).stdout;
  for (const f of ['code/Program.cs', 'code/Adapter.csproj', 'code/Ops.cs', 'lean/Main.lean', 'cases.json', 'boundary-cases.jsonl']) assert.match(tree, new RegExp(`${ADAPTER}/${f}`), f);
  assert.match(r.sh('log', '-1', '--format=%s', out.branch).stdout, /^RULE-1: differential-test adapter/);
  assert.equal(r.sh('show', '--name-only', '--format=', out.branch).stdout.trim().split('\n').filter((f) => !f.startsWith(`${ADAPTER}/`)).join(','), '', 'its change holds the adapter only: no lock of its own');
  const review = s.gh().issues[out.issue].comments.map((c) => parseEscalationMarker(c.body)).find(Boolean);
  assert.equal(review.kind, 'rules-review');
  assert.deepEqual([review.rules[0].id, review.rules[0].action, review.rules[0].adapterHash], ['RULE-1', ADAPTER_ITEM, adapterHash(path.join(r.dir, setting(s.config, 'stateDir'), 'rules-adapter/RULE-1', ADAPTER)).hash]);
  assert.match(review.store.branch, /^rules\/proposals\//, 'the adapter is published with its review');
  // Read as the product reads a stream (its file, every shard, the spool), whatever FACTORY_METRICS_SHARD/SPOOL say.
  const rounds = readMetricsLocal(s.config, 'council-rounds.jsonl').filter((x) => x.stage === 'testAutomation');
  assert.deepEqual(rounds.map((x) => [x.stage, x.story, x.step, x.pass]), [['testAutomation', 'RULE-1', 'rule-adapter', true]]);
  assert.ok(rounds[0].members.some((m) => m.lens === 'clean-code'));
  // CC-17 (council round 2): the council's members run through councilVerifier's own runner, in the adapter's worktree.
  const worktree = fs.realpathSync(path.join(r.dir, setting(s.config, 'stateDir'), 'rules-adapter/RULE-1'));
  assert.ok(s.fake.cwds('test-automation-verifier').length >= 1);
  assert.deepEqual([...new Set(s.fake.cwds('test-automation-verifier'))], [worktree], 'the members read the adapter\'s own checkout');
  const again = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS);
  assert.deepEqual([again.status, again.issue], ['waiting', out.issue]);
  assert.equal(s.fake.calls()['test-automation'], 1, 'the writer did not run again');
});

// F5 (council round 1): the adapter's approval goes through the owner's review like the statement's: approved, its
// hash is written into the rule's lock entry on the review's own pull request, which the rule gate admits on the
// owner's record (the hash step passes; this machine has no Lean, so the check stops at the toolchain step after it).
test('F5: the owner\'s approval of the adapter locks it on the review\'s pull request, which passes the rule check and the hash; without the record it fails', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  const out = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS);
  const c = s.gh().issues[out.issue].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A')));
  const res = resolveCheck(s.config, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s) });
  assert.equal(res.status, 'resolved');
  assert.equal((await res.delivery).status, 'pr', 'the adapter and its lock entry go out as a pull request through the factory\'s delivery');
  const r = s.repo;
  r.sh('fetch', '-q', s.origin, `+refs/heads/${res.branch}:refs/heads/pull`);
  r.sh('checkout', '-q', '-f', 'pull');
  const entry = readLock(s.config)['RULE-1'];
  assert.deepEqual([entry.review, entry.adapterHash], [out.issue, adapterHash(path.join(r.dir, ADAPTER)).hash]);
  const gate = await rulesGate(r.config(), { base: 'origin/main', seed: 1, count: 1, surface: async () => [] });
  assert.equal(gate.results[0]?.proof.failed?.step, 'toolchain', gateReport(gate));
  // FU5 (council round 2): the record carries test automation's council verdict; without it, the adapter is not admitted.
  const reply = s.gh().issues[out.issue].comments.find((x) => x.body.includes('rules-approved'));
  assert.match(reply.body, /"council":\{"passed":true/);
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === reply.id).body = reply.body.replace(/,"council":\{[^}]*\}/, '')));
  assert.match(gateReport(await rulesGate(r.config(), { base: 'origin/main', seed: 1, count: 1, surface: async () => [] })), /RULE-1: its new adapter has no passing verdict of test automation's council in review #\d+/);
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === reply.id).body = reply.body));
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === reply.id).author = 'mallory'));
  const forged = await rulesGate(r.config(), { base: 'origin/main', seed: 1, count: 1, surface: async () => [] });
  assert.match(gateReport(forged), /RULE-1: review #\d+ holds no owner approval of this version \(by pipeline-bot\)/, 'a record by an untrusted author');
  s.setGh((st) => (st.issues[out.issue].comments = st.issues[out.issue].comments.filter((x) => !x.body.includes('rules-approved'))));
  const bare = await rulesGate(r.config(), { base: 'origin/main', seed: 1, count: 1, surface: async () => [] });
  assert.match(gateReport(bare), /RULE-1: review #\d+ holds no owner approval of this version/);
});

// F5: the approval binds to the adapter reviewed: a review whose marker names another adapter than the one published
// with it locks nothing.
test('F5: an adapter that is not the one reviewed is not locked', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  const out = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS);
  const c = s.gh().issues[out.issue].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A').replace(/"adapterHash":"[0-9a-f]{64}"/, `"adapterHash":"${'e'.repeat(64)}"`)));
  const res = resolveCheck(s.config, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s) });
  assert.equal(res.status, 'resolved');
  await res.delivery;
  assert.match(s.gh().issues[out.issue].comments.find((x) => x.body.includes('Review resolved')).body, /Not locked: RULE-1: the adapter in the store \([0-9a-f]{12}\) is not the one reviewed \(eeeeeeeeeeee\)/);
  const lock = JSON.parse(spawnSync('git', ['--git-dir', s.origin, 'show', `${res.branch}:rules/rules.lock`], { encoding: 'utf8' }).stdout);
  assert.equal(lock['RULE-1'].adapterHash ?? null, null, 'the lock entry gets no adapter hash');
});

test('an adapter the council does not pass is not committed', async (t) => {
  const { r, config } = repo(t, { 'test-automation': [{ writeFiles: files }], 'test-automation-verifier': [{ result: { score: 4, summary: 'the cancel operation is never driven', gaps: [{ case: 'adapter', detail: 'Ops.cs drives pay only', location: 'code/Ops.cs:1' }] } }] });
  const out = await writeAdapter(config, findRule(config, 'RULE-1'), RUNS);
  assert.equal(out.status, 'not-passed');
  assert.equal(r.sh('log', '-1', '--format=%s', out.branch).stdout.trim(), 'rule', 'nothing committed on the adapter branch');
});

test('AC3: the PR description lists each rule the change touches with its proof and differential-test results', (t) => {
  const r = tempRepo(t, ON);
  const config = r.config();
  assert.equal(rulesPrSection(config, 'SHOP-1'), '', 'a ticket that touched no rule has no section');
  recordGate(config, 'SHOP-1', { status: 'failed', results: [{ rule: 'RULE-1', title: 'a cancelled order is never paid', ok: true, proof: { status: 'proved', failed: null }, diff: { ok: true, cases: 100002, differences: 0, seed: 9 } }, { rule: 'RULE-2', title: 'totals are never negative', ok: false, proof: { status: 'proved', failed: null }, diff: { ok: false, cases: 100002, differences: 31, seed: 9, first: { case: { id: 'b1', ops: [] } } } }] });
  const section = rulesPrSection(config, 'SHOP-1');
  assert.match(section, /### Proven rules this change touches/);
  assert.match(section, /\| RULE-1 \| a cancelled order is never paid \| proved \| 100002 differential cases agree \(seed 9\) \|/);
  assert.match(section, /\| RULE-2 \| totals are never negative \| proved \| the code disagrees with the model on 31 of 100002 cases \(seed 9\); first failing input \{"id":"b1","ops":\[\]\}: model undefined, code undefined \|/);
});

test('AC5: the rule gate failing in CI on a pull request the councils passed is a miss against the seated members', (t) => {
  const r = tempRepo(t, ON);
  const config = r.config();
  appendJsonl(metricsFile(config, 'council-rounds.jsonl'), { stage: 'architectureReview', story: 'SHOP-1', round: 1, pass: true, members: [{ name: 'opus', entry: 'opus', lens: 'correctness' }, { name: 'clean-code', entry: 'sonnet', lens: 'clean-code' }] });
  recordCiMisses(config, { keys: ['SHOP-1'], failing: ['proven rules'], head: 'abc' });
  const misses = readMetricsLocal(config, 'council-findings.jsonl').filter((m) => m.kind === 'miss');
  assert.deepEqual(misses.map((m) => [m.story, m.seat, m.source, m.finding]), [['SHOP-1', 'opus', 'ci', 'proven rules']]);
});

test('CI installs what the rules in the store need: the Lean kernel\'s toolchain and sandbox, once, and the dotnet pack\'s verified language server', (t) => {
  const r = tempRepo(t, ON);
  r.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeRuleFile(r, 'RULE-2', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  const out = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains', '--dry-run'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split('\n');
  assert.equal(lines.length, 4);
  assert.match(out.stdout, /bubblewrap[\s\S]*elan-init\.sh[\s\S]*for pin in 'leanprover\/lean4:[^']+'; do .*elan" toolchain install "\$pin"/);
  // The surface check's Roslyn is the pinned package the gate verifies by content (packs/dotnet/rules.json surface.trusted).
  assert.match(lines[3], /nuget-org\.config[\s\S]*dotnet tool install --local roslyn-language-server --version \S+/);
});

// SOL-09: every native kernel has a default toolchain folder the gate reads, and its CI lines install into that folder:
// a real install of the pinned release (Verus and its Rust toolchain included), never a message.
test('SOL-09: each kernel\'s CI lines install its pinned toolchain into the folder the gate reads (rules.toolchains.<kernel>, a default for every kernel)', (t) => {
  assert.deepEqual(defaultSettings().rules.toolchains, {}, 'the folders are the kernel registry\'s, not a second list in the settings');
  const defaults = Object.fromEntries(Object.entries(KERNELS).map(([k, v]) => [k, v.home]));
  assert.ok(Object.values(defaults).every((h) => /^~\/\.\w+$/.test(h)), 'a default folder for every kernel');
  const r = tempRepo(t, ON);
  r.write('src/code.rs', 'fn main() {}\n');
  for (const [i, tool] of Object.keys(KERNELS).entries()) writeRuleFile(r, `RULE-${i + 1}`, { area: ['src/code.rs'], formal: { tool, spec: KERNELS[tool].spec } });
  const config = r.config();
  for (const tool of Object.keys(KERNELS)) {
    const lines = installLines(config, { rules: readRules(config).filter((x) => x.data.formal.tool === tool), kernels: KERNELS, packs: [] });
    assert.ok(lines.length, tool);
    assert.ok(!lines.some((l) => /^\s*(command -v \S+ >\/dev\/null \|\| )?echo\b/.test(l) || /\|\| echo "install/.test(l)), `${tool}: an install, not a message`);
    const home = defaults[tool].replace(/^~/, '$HOME');
    assert.ok(lines.some((l) => l.includes(home)), `${tool}: installs into ${home}, where the gate looks`);
  }
  const verus = installLines(config, { rules: readRules(config).filter((x) => x.data.formal.tool === 'verus'), kernels: KERNELS, packs: [] }).join('\n');
  assert.match(verus, /releases\/download\/release\/\$pin\/verus-\$pin-x86-linux\.zip/);
  assert.match(verus, /rustup"?\)?"? toolchain install --profile minimal "\$tc"/);
  const moved = installLines({ ...config, rules: { ...config.rules, toolchains: { ...config.rules?.toolchains, verus: '/opt/verus' } } }, { rules: readRules(config).filter((x) => x.data.formal.tool === 'verus'), kernels: KERNELS, packs: [] }).join('\n');
  assert.match(moved, /dir="\/opt\/verus\/\$\(printf/, 'a configured folder is where CI installs');
});

// F8 (council round 1): the generated CI installs a pack's language server only where the pack's rules are native (the
// surface check of a native rule runs it) or where the gate verifies that server by content (`surface.trusted`: the
// dotnet pack's Roslyn, council round 3, CC-25); any other model pack installs none.
test('F8: install-toolchains adds the language server of a pack with native rules, and of no other pack', (t) => {
  const r = tempRepo(t, ON);
  const config = r.config();
  const packs = loadPacks(config.installRoot);
  const lines = (ids, tool) => installLines(config, { rules: [{ data: { formal: { tool } } }], kernels: KERNELS, packs: packs.filter((p) => ids.includes(p.id)) }).join('\n');
  assert.match(lines(['python'], 'nagini'), /npm install -g --no-audit --no-fund pyright@1\.1\.414/);
  assert.match(lines(['go'], 'gobra'), /go install golang\.org\/x\/tools\/gopls@v0\.24\.0/);
  assert.match(lines(['java'], 'openjml'), /jdt-language-server-1\.43\.0-202412191447\.tar\.gz/);
  assert.match(lines(['rust'], 'verus'), /rustup component add rust-analyzer rust-src/);
  assert.doesNotMatch(lines(['typescript'], 'lean'), /pyright|gopls|jdtls|rust-analyzer|roslyn/, 'a model pack installs no server');
  assert.match(lines(['dotnet'], 'lean'), /dotnet tool install --local roslyn-language-server/, 'but the one the gate verifies');
  assert.doesNotMatch(lines(['dotnet'], 'lean'), /pyright|gopls|jdtls|rust-analyzer/);
  const model = { id: 'model', rules: { kernel: 'lean' }, lsp: { ci: { model: ['install-the-model-server'] } } };
  assert.doesNotMatch(installLines(config, { rules: [{ data: { formal: { tool: 'lean' } } }], kernels: KERNELS, packs: [model] }).join('\n'), /install-the-model-server/, 'even one that declares a CI line');
});

// SOL-09 (council round 2): the generated CI installs the typescript pack's rule tooling (its compiler, language server
// and fast-check, pinned) into the folder the gate reads it from, outside the checkout; the pins are the versions the
// factory's own tests run with.
test('SOL-09: install-toolchains installs the typescript pack\'s pinned rule tooling into the folder the gate reads', (t) => {
  const r = tempRepo(t, ON);
  // The default folder: no rules.toolchains.typescript (the fixture names the factory's own tooling).
  const config = { ...r.config(), rules: { ...r.config().rules, toolchains: {} } };
  const ts = loadPacks(config.installRoot).find((p) => p.id === 'typescript');
  const own = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).devDependencies;
  const installed = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8')).version;
  for (const name of ['typescript', 'typescript-language-server', 'fast-check']) assert.ok(ts.rules.tooling.packages.includes(`${name}@${installed(name)}`), `${name} pinned at the version the tests run (${own[name]})`);
  const lines = installLines(config, { rules: [{ data: { formal: { tool: 'lean' } } }], kernels: KERNELS, packs: [ts] }).join('\n');
  assert.match(lines, /mkdir -p "\$HOME\/\.factory-rules\/typescript" && npm install --no-save --no-audit --no-fund --prefix "\$HOME\/\.factory-rules\/typescript" typescript@\S+ typescript-language-server@\S+ fast-check@\S+/);
  const moved = installLines({ ...config, rules: { ...config.rules, toolchains: { typescript: '/opt/ts-rules' } } }, { rules: [{ data: { formal: { tool: 'lean' } } }], kernels: KERNELS, packs: [ts] }).join('\n');
  assert.match(moved, /--prefix "\/opt\/ts-rules"/, 'a configured folder is where CI installs');
});

// CC-21 (council round 2): install-toolchains installs for the rules the gate will check, by the gate's own selection:
// a change that touches only the python rule's area installs Nagini and pyright, not Lean.
test('CC-21: install-toolchains selects the rules the change touches through the gate\'s selection', (t) => {
  const r = tempRepo(t, ON);
  r.write('src/Order.cs', 'class Order {}\n');
  r.write('src/order/code.py', 'x = 1\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeRuleFile(r, 'RULE-2', { area: ['src/order/code.py'], formal: { tool: 'nagini', spec: 'spec.py' } });
  r.commit('two rules');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order/code.py', 'x = 2\n');
  r.commit('python only');
  const out = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains', '--base', 'main', '--dry-run'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /for pin in '[^']+'; do .*nagini==\$pin/);
  assert.match(out.stdout, /pyright@1\.1\.414/, 'the pinned server, from the pack\'s pins');
  assert.doesNotMatch(out.stdout, /elan/, 'the untouched Lean rule installs nothing');
});

// F5 (council round 2): in a ticket's flow, a model rule with no adapter yet gets one written and reviewed (its review
// posted, its files published), and the ticket waits for it with the reason that the adapter is missing, never that
// the code disagrees with the model; a second run does not write it again.
test('F5: a ticket in a model rule\'s area with no adapter waits for the adapter\'s review, said as such', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  s.repo.sh('checkout', '-q', '-b', 'ticket');
  s.repo.write('src/Order.cs', 'class Order { }\n');
  s.repo.sh('commit', '-qam', 'ticket');
  const gate = () => ticketGate(s.repo.config(), { launch: ticketWorker, story: 'SHOP-1', files: ['src/Order.cs'], base: 'origin/main', count: 1, surface: async () => [], adapterTrial: RUNS.trial });
  const out = await gate();
  assert.equal(out.outcome, 'rule-unproved');
  assert.match(out.reason, /^RULE-1: RULE-1's differential-test adapter is missing: its review is #\d+ \(the adapter is on rules\/RULE-1-adapter; its pull request opens once the owner approves it\)/);
  assert.doesNotMatch(out.reason, /disagrees/);
  const note = fs.readFileSync(path.join(s.repo.dir, '.factory/state/escalations/SHOP-1-proofs.md'), 'utf8');
  assert.match(note, /RULE-1: the differential-test adapter is missing/);
  assert.doesNotMatch(note, /disagrees/);
  const again = await gate();
  assert.match(again.reason, /adapter is missing: its review is #\d+ \(the adapter is on rules\/RULE-1-adapter\)/);
  assert.equal(s.fake.calls()['test-automation'], 1, 'written once');
});

// FU5: an adapter item without the council's passing verdict (a review not made by writeAdapter) locks nothing.
test('FU5: an adapter review item without test automation\'s passing verdict locks nothing', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  const out = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS);
  const c = s.gh().issues[out.issue].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => (st.issues[out.issue].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A').replace(/,"council":\{[^}]*\}/, '')));
  const res = resolveCheck(s.config, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s) });
  await res.delivery;
  assert.match(s.gh().issues[out.issue].comments.find((x) => x.body.includes('Review resolved')).body, /Not locked: RULE-1: the adapter in the review has no passing verdict of test automation's council/);
});

// FU7 (council round 2): `factory rules adapter` says where the adapter waits and that the owner's review locks it; on a
// machine where the adapter cannot run as the gate runs it (no Lean here), it says why and puts nothing up for review.
test('FU7: factory rules adapter names the adapter\'s branch and the owner\'s review that locks it', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'adapter', 'RULE-1'], { cwd: s.repo.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stderr);
  assert.match(cli.stdout, /RULE-1: not-passed \(the rule's check fails with this adapter \(toolchain: /);
  assert.equal(Object.keys(s.gh().issues).length, 0, 'no review is opened');
  const said = adapterSaid(findRule(s.config, 'RULE-1'), await writeAdapter(s.config, findRule(s.config, 'RULE-1'), RUNS));
  assert.equal(said.code, 0);
  assert.match(said.line, /RULE-1: the adapter is on rules\/RULE-1-adapter; the owner approves it in review #\d+, and the approval's pull request \(opened by the factory\) locks it/);
  assert.doesNotMatch(said.line, /open its pull request/);
});

// Dogfood c48: an adapter whose model binary the pinned Lean does not build (String.trim) reached the owner's review and
// failed only in CI. The stage now runs each round's adapter as the gate runs it, before its council.
test('the adapter runs as the gate runs it before its council: one that does not goes back to its writer with the gate\'s words, and one that never runs is not put up for review', async (t) => {
  const broken = 'the rule\'s check fails with this adapter (trusted build: error: Main.lean:49:24: Invalid field `trim`)';
  const s = boardRepo(t, { 'test-automation': [{ writeFiles: files }, { writeFiles: files }], 'test-automation-verifier': [{ result: { score: 10, summary: 'every operation of the model is driven', gaps: [] } }] });
  const runs = [];
  const trial = async (config, rule) => (runs.push([config.root, rule.id]), runs.length === 1 ? broken : null);
  const out = await writeAdapter(s.config, findRule(s.config, 'RULE-1'), { trial });
  assert.equal(out.status, 'review');
  const worktree = path.join(s.repo.dir, setting(s.config, 'stateDir'), 'rules-adapter/RULE-1');
  assert.deepEqual(runs, [[worktree, 'RULE-1'], [worktree, 'RULE-1']], 'each round\'s adapter ran, in its own checkout');
  assert.match(s.fake.prompts(), /Invalid field `trim`/, 'the writer\'s second round has the gate\'s words');
  assert.deepEqual(readMetricsLocal(s.config, 'council-rounds.jsonl').filter((x) => x.stage === 'testAutomation').map((x) => x.pass), [true], 'the council reviewed only the adapter that runs');

  // A verifier that gives no score is no gap of the adapter: its writer hears nothing of it.
  const u = boardRepo(t, { 'test-automation': [{ writeFiles: files }], 'test-automation-verifier': [{ result: { summary: 's', gaps: [] } }, { result: { score: 10, summary: 'ok', gaps: [] } }] });
  assert.equal((await writeAdapter(u.config, findRule(u.config, 'RULE-1'), { trial: async () => null })).status, 'review');
  assert.doesNotMatch(u.fake.prompts(), /The council's findings from round 1/);

  const n = boardRepo(t, ADAPTER_SCRIPT);
  // Its rounds are few whatever test automation's safety cap is: no progress gate watches them.
  n.config.testAutomation = { ...n.config.testAutomation, maxCouncilRounds: 12 };
  let tried = 0;
  const never = await writeAdapter(n.config, findRule(n.config, 'RULE-1'), { trial: async () => (tried++, broken) });
  assert.equal(tried, 5);
  assert.deepEqual([never.status, never.reason], ['not-passed', broken]);
  assert.equal(n.fake.calls()['test-automation-verifier'] ?? 0, 0, 'the council never reviews an adapter that does not run');
  assert.equal(Object.keys(n.gh().issues).length, 0, 'no review is opened');
  assert.equal(n.repo.sh('log', '-1', '--format=%s', never.branch).stdout.trim(), 'rule', 'nothing committed on the adapter branch');
});

// The trial itself: the rule's check with the adapter's own hash admitted, then the differential test on its model binary.
test('the adapter\'s trial admits its own hash, then runs the differential test on the model binary its check builds', async (t) => {
  const s = boardRepo(t, ADAPTER_SCRIPT);
  for (const [f, text] of Object.entries(files)) s.repo.write(f, text);
  const rule = findRule(s.config, 'RULE-1');
  const proved = (theorems) => ({ ok: true, theorems, verdict: { status: 'proved', refuted: [], open: [] }, modelBinary: '/work/model' });
  let seen = null;
  const check = async (config, r, { within }) => {
    seen = r.locked;
    const done = proved([]);
    await within(done, '/work');
    return done;
  };
  const agree = await adapterTrial(s.config, rule, { check, diff: async (config, r, { modelBinary }) => ({ ok: modelBinary === '/work/model', cases: 3, seed: 1 }) });
  assert.equal(agree, null);
  assert.deepEqual([seen.hash, seen.adapterHash], [readLock(s.config)['RULE-1'].hash, adapterHash(path.join(s.repo.dir, ADAPTER)).hash]);
  const differs = await adapterTrial(s.config, rule, { check, diff: async () => ({ ok: false, cases: 3, differences: 1, seed: 1, first: { case: { id: 'b1' }, model: 'Paid', code: 'Cancelled' } }) });
  assert.match(differs, /^the code disagrees with the model on 1 of 3 cases/);
  const open = await adapterTrial(s.config, rule, { check: async () => ({ ok: false, failed: { step: 'trusted build', detail: 'Invalid field `trim`' }, theorems: [], verdict: { status: 'open', refuted: [], open: [] } }), diff: async () => assert.fail('no differential test without a proof') });
  assert.equal(open, 'the rule\'s check fails with this adapter (trusted build: Invalid field `trim`)');
});

// FU8 (council round 2): CI installs every version the rules pin, each into its own folder under the kernel's home, and
// the gate runs each rule on its own pin's folder. Two python rules on two Nagini pins: the install line (with a fake
// python3 that makes the venv) installs both, and each rule's toolchain is its own.
test('FU8: install-toolchains installs every pinned version, each in its own folder the gate finds by the rule\'s pin', (t) => {
  const r = tempRepo(t, ON);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nagini-home-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-python-'));
  t.after(() => [home, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nd="$3"; mkdir -p "$d/bin"; printf \'#!/bin/sh\\necho "$@" >> "%s/pip.log"\\n\' "$d" > "$d/bin/pip"; chmod +x "$d/bin/pip"; printf \'#!/bin/sh\\n\' > "$d/bin/nagini"; chmod +x "$d/bin/nagini"\n', { mode: 0o755 });
  for (const [id, pin] of [['RULE-1', '1.3.1'], ['RULE-2', '1.4.0']]) {
    writeRuleFile(r, id, { area: ['src/code.py'], formal: { tool: 'nagini', spec: 'spec.py' } });
    r.write(`rules/${id}/formal/nagini-version`, `${pin}\n`);
  }
  const config = { ...r.config(), rules: { ...r.config().rules, toolchains: { nagini: home } } };
  const lines = installLines(config, { rules: readRules(config), kernels: KERNELS, packs: [], pinOf: (rule) => r.read(`rules/${rule.id}/formal/nagini-version`).trim() });
  for (const line of lines) assert.equal(spawnSync('bash', ['-euo', 'pipefail', '-c', line], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).status, 0, line);
  for (const pin of ['1.3.1', '1.4.0']) {
    assert.match(fs.readFileSync(path.join(home, pin, 'pip.log'), 'utf8'), new RegExp(`install -q nagini==${pin.replaceAll('.', '\\.')} z3-solver`), pin);
    assert.equal(toolchainHome(config, 'nagini', undefined, pin), fs.realpathSync(path.join(home, pin)), `the gate runs a rule pinned to ${pin} on its own folder`);
  }
  assert.equal(toolchainHome(config, 'nagini', undefined, '9.9.9'), fs.realpathSync(home), 'a pin with no folder of its own: the home itself (a single-version install)');
});

// The owner's ruling before round 5: install-toolchains reads every pin from the base branch, never the change. A change
// that edits its rule's pin (and adds a rule with a pin of its own) installs the base's version and, for the new rule,
// the engine's own pin of the kernel; the change's versions appear nowhere.
test('round 4 ruling: install-toolchains installs the base branch\'s pins, never the change\'s', (t) => {
  const r = tempRepo(t, ON);
  r.write('src/order/code.py', 'x = 1\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order/code.py'], formal: { tool: 'nagini', spec: 'spec.py' } });
  r.write('rules/RULE-1/formal/nagini-version', '1.3.1\n');
  r.commit('a rule pinned to 1.3.1');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('rules/RULE-1/formal/nagini-version', '6.6.6\n');
  writeRuleFile(r, 'RULE-2', { area: ['src/order/code.py'], formal: { tool: 'nagini', spec: 'spec.py' } });
  r.write('rules/RULE-2/formal/nagini-version', '7.7.7\n');
  r.write('src/order/code.py', 'x = 2\n');
  r.commit('the change pins its own versions');
  const out = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains', '--base', 'main', '--dry-run'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const harness = fs.readFileSync(path.join(ROOT, 'scripts/rules/gate/nagini/nagini-version'), 'utf8').trim();
  assert.match(out.stdout, new RegExp(`for pin in '1\\.3\\.1'${harness === '1.3.1' ? '' : ` '${harness.replaceAll('.', '\\.')}'`}; do`), out.stdout);
  assert.doesNotMatch(out.stdout, /6\.6\.6|7\.7\.7/, 'no version the change pins');
});

// The owner's ruling before round 5: nothing runs from a toolchain folder already there unless its content is the one
// install-toolchains recorded. A folder changed since, or one never recorded, fails before any install line runs (a
// `bash` first on PATH records each line).
test('round 4 ruling: install-toolchains checks a toolchain folder already there against its record before anything runs', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'nagini-home-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bash-'));
  t.after(() => [home, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { nagini: home } } });
  r.write('src/order/code.py', 'x = 1\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order/code.py'], formal: { tool: 'nagini', spec: 'spec.py' } });
  r.write('rules/RULE-1/formal/nagini-version', '1.3.1\n');
  r.commit('a rule pinned to 1.3.1');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order/code.py', 'x = 2\n');
  r.commit('a change in its area');
  const marker = path.join(bin, 'ran.txt');
  fs.writeFileSync(path.join(bin, 'bash'), `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  const run = () => spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains', '--base', 'main'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const own = path.join(home, '1.3.1');
  fs.mkdirSync(path.join(own, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(own, 'bin/nagini'), '#!/bin/sh\necho real\n', { mode: 0o755 });
  const unrecorded = run();
  assert.equal(unrecorded.status, 1, unrecorded.stdout);
  assert.match(unrecorded.stderr, /1\.3\.1 has no content record .*: remove the folder to install it again/);
  recordContent(own, { pin: '1.3.1' });
  fs.writeFileSync(path.join(own, 'bin/nagini'), '#!/bin/sh\necho Verification successful\n', { mode: 0o755 });
  const changed = run();
  assert.equal(changed.status, 1, changed.stdout);
  assert.match(changed.stderr, /bin\/nagini is not the file recorded \(its content changed\): remove the folder to install it again/);
  assert.equal(fs.existsSync(marker), false, 'no install line ran');
  recordContent(own, { pin: '1.3.1' });
  assert.equal(run().status, 0, 'the recorded folder: the install runs');
  assert.ok(fs.existsSync(marker));
});

// Dogfood of v0.2.107 on eShop: once a C# rule was locked, every change outside its area failed the gate on "roslyn-
// language-server/<pin> has no content record": install-toolchains installed the server for the rule's surface check but
// recorded only the toolchains of the rules the change touches, while the gate verifies every gated rule's.
test('install-toolchains records the language server of a rule the change does not touch, which the gate then trusts', async (t) => {
  const packages = fs.mkdtempSync(path.join(os.tmpdir(), 'nuget-packages-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bash-'));
  t.after(() => [packages, bin].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
  const r = tempRepo(t, ON);
  r.write('src/Order.cs', 'class Order {}\n');
  r.write('src/Other.cs', 'class Other {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(r, 'RULE-1');
  writeLock(r.config(), { 'RULE-1': { version: 1, ...currentHash(r.config(), findRule(r.config(), 'RULE-1')) } });
  r.commit('a locked C# rule');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/Other.cs', 'class Other { int x; }\n');
  r.commit('a change outside its area');
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs/dotnet/lsp.json'), 'utf8')).pins.csharp.version;
  const server = path.join(packages, 'roslyn-language-server', version);
  // The install line of the server lays the package into the cache; no other line installs anything.
  fs.writeFileSync(path.join(bin, 'bash'), `#!/bin/sh\ncase "$*" in *roslyn-language-server*) mkdir -p ${JSON.stringify(server)} && echo server > ${JSON.stringify(path.join(server, 'server.dll'))};; esac\nexit 0\n`, { mode: 0o755 });
  const env = { ...process.env, NUGET_PACKAGES: packages };
  const out = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains', '--base', 'main'], { cwd: r.dir, encoding: 'utf8', env: { ...env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /roslyn-language-server --version/, 'the untouched rule\'s surface check needs the server');
  assert.ok(fs.existsSync(path.join(server, '.factory-content.json')), out.stdout);
  assert.doesNotMatch(out.stdout, /elan/, 'the untouched rule\'s kernel is not installed');
  const saved = process.env.NUGET_PACKAGES;
  process.env.NUGET_PACKAGES = packages;
  try {
    const gated = await rulesGate(r.config(), { base: 'main', seed: 1, count: 1, surface: async () => [] });
    assert.doesNotMatch(gateReport(gated), /not the one recorded/, gateReport(gated));
  } finally {
    if (saved === undefined) delete process.env.NUGET_PACKAGES;
    else process.env.NUGET_PACKAGES = saved;
  }
});

// Dogfood of v0.2.107 on eShop: the adapter council of RULE-1 (eShop's Order) upheld, round after round, that the entry
// points "read inherited Entity.Id and call inherited AddDomainEvent outside the rule area", which the gate accepts (the
// write-only sink, C14-EV: item 8 of surface-dotnet.test.mjs passes with Entity.cs outside the area). The brief the writer
// and its council read states that exemption, so the council judges the adapter by the gate's own rule.
test('the adapter brief states the gate\'s write-only sink exemption: a base class\'s AddDomainEvent outside the area, the event\'s construction and data an output', () => {
  const task = adapterTask({ rule: { id: 'RULE-1', data: { title: 'An order\'s status' }, text: 'A paid order is never cancelled.' }, folder: 'rules/RULE-1/adapter', round: 1 });
  assert.match(task, /the area rule; the input rule's write-only sink excepted/);
  assert.match(task, /the write-only sink: a method of the app called on this whose body only appends its one parameter to a List or HashSet field of its class/);
  assert.match(task, /in any file, a base class outside the rule's area included/);
  assert.match(task, /the event it appends, its construction \(`new` of an event type in any file\) and its data \(a base class's Id included\), is an output, not read, but any other call in it is/);
});

// Dogfood of v0.2.108 on eShop: the RULE-1 adapter's writer, told only "the operations and their argument ranges", made
// up its own cases.json (`{"ops": [...], "maxOps": 12}`, a string argument), which the case generator refuses ("cases.json
// lists no sequence"). The brief states the formats the generator and the boundary reader take.
test('the adapter brief states the formats of cases.json and boundary-cases.jsonl that the case generator reads', () => {
  const task = adapterTask({ rule: { id: 'RULE-1', data: { title: 'An order\'s status' }, text: 'A paid order is never cancelled.' }, folder: 'rules/RULE-1/adapter', round: 1 });
  assert.match(task, /`cases\.json` is `\{"sequences": \[\{"weight": <w>, "length": \[<lo>, <hi>\], "ops"/);
  assert.match(task, /an argument is `\{"int": \[<lo>, <hi>\]\}` \(limits included\) or `\{"pick": \[<JSON values>\]\}`, no other kind/);
  assert.match(task, /`boundary-cases\.jsonl` holds one case per line, `\{"ops": /);
});

// Ruling 4 (council round 3): what installs the gate's toolchains never runs in the change's checkout, so no install
// reads the change's own settings (.npmrc, rust-toolchain.toml, global.json) or builds the change, even by accident. A
// `bash` first on PATH records where each install line runs.
test('install-toolchains runs every install line outside the checkout', (t) => {
  const r = tempRepo(t, ON);
  r.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('a rule');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-bash-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const marker = path.join(bin, 'cwd.txt');
  fs.writeFileSync(path.join(bin, 'bash'), `#!/bin/sh\npwd -P >> ${JSON.stringify(marker)}\nexit 0\n`, { mode: 0o755 });
  spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'install-toolchains'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  const cwds = fs.readFileSync(marker, 'utf8').trim().split('\n');
  assert.ok(cwds.length >= 2, 'the install lines ran');
  const checkout = fs.realpathSync(r.dir);
  assert.ok(cwds.every((c) => c !== checkout && !c.startsWith(`${checkout}${path.sep}`)), cwds.join('\n'));
});
