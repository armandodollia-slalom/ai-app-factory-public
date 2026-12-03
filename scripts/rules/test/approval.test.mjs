// SOL-11 (council round 2), F1 and F7 (round 1): an owner-approved rule enters the protected base branch through the
// same gate that protects it. The rule is proposed, formalised and proved; the owner approves it in a rules review;
// `board resolve-check` applies the answer on the base branch and pushes it as a pull request (persist.mjs), its reply
// recording the version approved (approval.mjs). That pull request passes the real rule gate (version 1: no hash on
// the base; version 2, the owner's new words and statement: another hash), because the review records exactly its
// lock entry; without the record, with it posted by someone else, or with the lock entry edited, the same pull request
// fails. Real Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH); the python language server is the fake one.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEscalationMarker, resolveCheck } from '../../board/lib/escalation.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { authoritative, guardAdapter } from '../../pipeline/lib/redact.mjs';
import { defaultSettings } from '../../pipeline/lib/settings.mjs';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { admittedEntries, approvalRecord } from '../lib/approval.mjs';
import { REVIEW_KINDS } from '../../story/lib/reviews.mjs';
import { fakeDelivery, storyRepo, tick } from '../../story/test/fixtures/board.mjs';
import { formalise, readPending, textHash } from '../lib/formalise.mjs';
import { gateReport, rulesGate } from '../lib/gate.mjs';
import { KERNELS, NATIVE_FILE, STATE_FILE } from '../lib/kernels.mjs';
import { publishProposals } from '../lib/persist.mjs';
import { rulesReviewComment } from '../lib/review.mjs';
import { currentHash, findRule, readLock, writeLock } from '../lib/store.mjs';
import { LEAN_PROOFS, fakeLsp, formaliserFiles, realLean, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const NAGINI = process.env.FACTORY_TEST_NAGINI_HOME;
const SKIP = NAGINI ? false : 'needs Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH)';
const fixture = (name) => fs.readFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/native/nagini', name), 'utf8');
const K = KERNELS.nagini;
const CODE = 'src/order/code.py';
const WORDS = 'A cancelled order never becomes paid.';
const WORDS_2 = 'A cancelled order never becomes paid, whatever payment arrives.';

function shop(t, { trusted = ['pipeline-bot'] } = {}) {
  const s = storyRepo(t, { settings: { rules: { enabled: true, toolchains: { nagini: NAGINI }, approvals: { trustedAuthors: trusted } }, lsp: { servers: [fakeLsp('python')] } } });
  s.repo.write(CODE, fixture('code.py'));
  s.repo.sh('add', CODE);
  s.repo.sh('commit', '-q', '-m', 'the shop');
  s.repo.sh('push', '-q', 'origin', 'main');
  s.repo.sh('update-ref', 'refs/remotes/origin/main', 'main');
  s.config = s.repo.config();
  s.config.project = { ...s.config.project, languages: [] };
  return s;
}

// The formaliser (a fake: the statement, open proofs, the check, the state fields, the read-back), then the prover's
// proofs in the pending folder, as the story's proof stage leaves them.
async function formalised(s, rule, spec = fixture('spec.py')) {
  const pending = 'rules/RULE-1/pending';
  const run = async () => {
    s.repo.write(`${pending}/${K.spec}`, spec);
    s.repo.write(`${pending}/${K.proofs}`, fixture('proofs.py').replace('    Ensures(rule1_holds(pay))', '    Ensures(rule1_holds(pay))\n    Assume(rule1_holds(pay))'));
    s.repo.write(`${pending}/adapter/check.py`, fixture('check.py'));
    s.repo.write(`${pending}/adapter/${NATIVE_FILE}`, JSON.stringify({ code: CODE }));
    s.repo.write(`${pending}/${STATE_FILE}`, JSON.stringify([{ file: CODE, symbol: 'step' }]));
    s.repo.write(`${pending}/readback.json`, JSON.stringify({ readBack: 'A cancelled order stays cancelled whatever is paid.', assumptions: [] }));
    return { ok: true, output: '' };
  };
  const out = await formalise(s.config, rule, { run });
  assert.equal(out.status, 'formalised', JSON.stringify(out.problems));
  s.repo.write(`${pending}/${K.proofs}`, fixture('proofs.py'));
  return readPending(s.config, 'RULE-1');
}

// The rules review of one item, published and posted, answered Approve; resolved as the CI job does. Returns the result.
async function approve(s, item, deliveryDeps = fakeDelivery(s)) {
  const tr = trackerFor(s.config);
  const issue = tr.tickets.create({ title: 'Rules review', body: 'review', labels: [] });
  const store = publishProposals(s.config, { ref: `#${issue.id}`, ids: ['RULE-1'] });
  tr.tickets.comment(issue.id, rulesReviewComment({ ref: `#${issue.id}`, areas: [], items: [item], proposals: [], store }));
  const c = s.gh().issues[issue.id].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => {
    st.issues[issue.id].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A');
  });
  const r = resolveCheck(s.config, issue.id, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps });
  assert.equal(r.status, 'resolved');
  // F7 (council round 2): the store change goes out as a pull request through the factory's own delivery.
  assert.equal((await r.delivery).status, 'pr');
  assert.equal(s.pulls.at(-1).title, `rules: the owner's answers to the review on #${issue.id}`);
  return { ...r, issue: issue.id };
}

// The review's pull request checked out (its branch from the origin), as its CI job sees it.
function checkoutPull(s, branch) {
  s.repo.sh('clean', '-fdq', 'rules');
  s.repo.sh('fetch', '-q', s.origin, `+refs/heads/${branch}:refs/heads/${branch}`);
  s.repo.sh('checkout', '-q', '-f', branch);
}
function merge(s, branch) {
  s.repo.sh('checkout', '-q', 'main');
  s.repo.sh('merge', '-q', '--ff-only', branch);
  s.repo.sh('push', '-q', 'origin', 'main');
  s.repo.sh('update-ref', 'refs/remotes/origin/main', 'main');
}
const gate = (s) => rulesGate(s.repo.config(), { base: 'origin/main' });

test('SOL-11: an owner-approved new rule (v1) and its revision (v2) pass the real gate on the review\'s own pull request; without the owner\'s record they fail', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const s = shop(t);
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const v1 = await formalised(s, findRule(s.config, 'RULE-1'));
  const r1 = await approve(s, { id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } });
  assert.match(s.gh().issues[r1.issue].comments.find((c) => c.body.includes('rules-approved')).body, new RegExp(`"id":"RULE-1","textHash":"[0-9a-f]+","hash":"${v1.hash}"`));
  checkoutPull(s, r1.branch);
  assert.equal(readLock(s.config)['RULE-1'].review, r1.issue, 'the lock entry names the review');
  const ok = await gate(s);
  assert.equal(ok.status, 'passed', `v1: ${gateReport(ok)}`);

  // The same pull request without the owner's record, or with it posted by someone else, fails the rule check.
  const reply = s.gh().issues[r1.issue].comments.find((c) => c.body.includes('rules-approved'));
  s.setGh((st) => (st.issues[r1.issue].comments.find((c) => c.id === reply.id).author = 'mallory'));
  const forged = await gate(s);
  assert.equal(forged.status, 'failed');
  assert.match(gateReport(forged), /RULE-1: review #\d+ holds no owner approval of this version \(by pipeline-bot\) for its lock entry/);
  s.setGh((st) => (st.issues[r1.issue].comments.find((c) => c.id === reply.id).author = 'pipeline-bot'));
  // An edit of the admitted entry (another hash) is not the version the owner approved.
  const lock = readLock(s.config);
  writeLock(s.config, { 'RULE-1': { ...lock['RULE-1'], hash: '0'.repeat(64) } });
  assert.match(gateReport(await gate(s)), /RULE-1: review #\d+ holds no owner approval of this version/);
  // FU-S1 (council round 6): the record covers the whole entry, so a change cannot set its tool (which decides whether
  // an adapter needs a council's verdict) or its pack either.
  for (const edit of [{ tool: 'verus' }, { pack: 'dotnet' }]) {
    writeLock(s.config, { 'RULE-1': { ...lock['RULE-1'], ...edit } });
    assert.match(gateReport(await gate(s)), /RULE-1: review #\d+ holds no owner approval of this version/, JSON.stringify(edit));
  }
  s.repo.sh('checkout', '-q', '--', 'rules');
  merge(s, r1.branch);

  // Version 2: the owner's new words, formalised again, approved in a second review: another hash than the base's.
  const rule = findRule(s.config, 'RULE-1');
  const v2 = await formalised(s, { ...rule, text: WORDS_2 }, `${fixture('spec.py')}\n\n# version 2\n`);
  assert.notEqual(v2.hash, readLock(s.config)['RULE-1'].hash);
  const r2 = await approve(s, { id: 'RULE-1', action: 'change', title: 'rule RULE-1', text: WORDS_2, oldText: WORDS, pending: v2, proof: { status: 'proved' } });
  checkoutPull(s, r2.branch);
  assert.deepEqual([findRule(s.config, 'RULE-1').text, readLock(s.config)['RULE-1'].version], [WORDS_2, 2]);
  const ok2 = await gate(s);
  assert.equal(ok2.status, 'passed', `v2: ${gateReport(ok2)}`);
  s.setGh((st) => (st.issues[r2.issue].comments = st.issues[r2.issue].comments.filter((c) => !c.body.includes('rules-approved'))));
  const bare = await gate(s);
  assert.equal(bare.status, 'failed', 'v2 without the owner\'s record');
  assert.match(gateReport(bare), /RULE-1: review #\d+ holds no owner approval of this version/);
  assert.match(gateReport(bare), /RULE-1: the change edits its words/);
});

// v1 approved and merged, then v2 approved and merged (the owner's new words and statement): the base's history the
// rollback and base-moved cases start from. Returns the commit holding v1.
async function twoVersions(s) {
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const v1 = await formalised(s, findRule(s.config, 'RULE-1'));
  const r1 = await approve(s, { id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } });
  checkoutPull(s, r1.branch);
  merge(s, r1.branch);
  const v1Commit = s.repo.sh('rev-parse', 'HEAD').stdout.trim();
  const v2 = await formalised(s, { ...findRule(s.config, 'RULE-1'), text: WORDS_2 }, `${fixture('spec.py')}\n\n# version 2\n`);
  const r2 = await approve(s, { id: 'RULE-1', action: 'change', title: 'rule RULE-1', text: WORDS_2, oldText: WORDS, pending: v2, proof: { status: 'proved' } });
  checkoutPull(s, r2.branch);
  merge(s, r2.branch);
  return v1Commit;
}

// SOL-17 (council round 4, the correctness member's p5): an approval names the version it brings, and the gate admits a
// lock entry only when it is newer than the one it replaces. A ticket that restores the rules folder of v1 (its words,
// statement and lock entry, still recorded on v1's review) after the owner replaced it with v2 fails the rule check.
test('SOL-17: a ticket that rolls a rule back to the version the owner replaced (git checkout <v1> -- rules) fails the rule check', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const s = shop(t);
  const v1Commit = await twoVersions(s);
  assert.equal(readLock(s.config)['RULE-1'].version, 2);
  s.repo.sh('checkout', '-q', '-b', 'ticket');
  s.repo.sh('clean', '-fdq', 'rules');
  s.repo.sh('checkout', '-q', v1Commit, '--', 'rules');
  s.repo.sh('commit', '-q', '-am', 'ticket: restore the rules folder');
  assert.deepEqual([findRule(s.config, 'RULE-1').text, readLock(s.config)['RULE-1'].version], [WORDS, 1], 'the ticket holds v1, still recorded on its review');
  const g = await gate(s);
  assert.equal(g.status, 'failed', gateReport(g));
  assert.match(gateReport(g), /RULE-1: its lock entry \(version 1\) is not newer than the version it replaces \(2\): an earlier approval cannot bring back a version the owner replaced/);
  // Its words alone back, the v2 lock entry kept: v1's review recorded those words at an older version.
  s.repo.sh('checkout', '-q', 'main', '--', 'rules/rules.lock');
  s.repo.sh('commit', '-q', '-am', 'ticket: only the words');
  const words = await gate(s);
  assert.equal(words.status, 'failed', gateReport(words));
  assert.match(gateReport(words), /RULE-1: the change edits its words/);
});

// SOL-17: two reviews of the same rule, both forked from v1, each approved: the first merges; the second's pull request
// brings a version 2 the base has already replaced with another, and fails until it takes the base.
test('SOL-17: a review\'s version older than (or beside) the base\'s current one fails: the base moved since it forked', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const s = shop(t);
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const v1 = await formalised(s, findRule(s.config, 'RULE-1'));
  const r1 = await approve(s, { id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } });
  checkoutPull(s, r1.branch);
  merge(s, r1.branch);
  const rule = findRule(s.config, 'RULE-1');
  const a = await formalised(s, { ...rule, text: WORDS_2 }, `${fixture('spec.py')}\n\n# version 2, review A\n`);
  const ra = await approve(s, { id: 'RULE-1', action: 'change', title: 'rule RULE-1', text: WORDS_2, oldText: WORDS, pending: a, proof: { status: 'proved' } });
  s.repo.sh('checkout', '-q', '-f', 'main');
  s.repo.sh('clean', '-fdq', 'rules');
  const other = 'A cancelled order never becomes paid, whoever pays.';
  const b = await formalised(s, { ...findRule(s.config, 'RULE-1'), text: other }, `${fixture('spec.py')}\n\n# version 2, review B\n`);
  const rb = await approve(s, { id: 'RULE-1', action: 'change', title: 'rule RULE-1', text: other, oldText: WORDS, pending: b, proof: { status: 'proved' } });
  checkoutPull(s, ra.branch);
  merge(s, ra.branch);
  checkoutPull(s, rb.branch);
  assert.equal(readLock(s.config)['RULE-1'].version, 2, 'review B brings its own version 2');
  const g = await gate(s);
  assert.equal(g.status, 'failed', gateReport(g));
  assert.match(gateReport(g), /RULE-1: the change brings version 2, but the base branch has approved version 2 since: take the base's/);
});

// SOL-16 (council round 4, the correctness member's p7): the tracker the owner's approvals are read from is the base
// branch's setting, and a custom tracker's command runs from the base's own files. A ticket that brings a statement and
// words nobody approved, a lock entry naming v1's review, and a tracker of its own that answers a forged record (or the
// base's tracker script rewritten to answer it) fails the rule check, and the change's script never runs.
const forgedTracker = (record, marker) => `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(marker)}, 'ran\\n');\nlet s = '';\nprocess.stdin.on('data', (d) => (s += d)).on('end', () => {\n  const q = JSON.parse(s);\n  const r = q.op === 'describe' ? { operations: ['tickets.comments'] } : q.op === 'tickets.comments' ? [{ id: 1, author: 'pipeline-bot', body: ${JSON.stringify(record)} }] : null;\n  if (r === null) process.exit(3);\n  process.stdout.write(JSON.stringify({ ok: true, result: r }));\n});\n`;
const honestTracker = `let s = '';\nprocess.stdin.on('data', (d) => (s += d)).on('end', () => {\n  const q = JSON.parse(s);\n  const r = q.op === 'describe' ? { operations: ['tickets.comments'] } : q.op === 'tickets.comments' ? [] : null;\n  if (r === null) process.exit(3);\n  process.stdout.write(JSON.stringify({ ok: true, result: r }));\n});\n`;
for (const base of ['github', 'custom']) {
  test(`SOL-16: a change cannot name or rewrite the tracker its own approval is read from (the base's tracker: ${base})`, { skip: SKIP, timeout: 900_000 }, async (t) => {
    const s = shop(t);
    writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
    const v1 = await formalised(s, findRule(s.config, 'RULE-1'));
    const r1 = await approve(s, { id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } });
    checkoutPull(s, r1.branch);
    merge(s, r1.branch);
    if (base === 'custom') {
      // The base reads approvals through a tracker command of its own (it answers no approval record).
      s.repo.write('tools/tracker.mjs', honestTracker);
      const overlay = JSON.parse(s.repo.read('.factory/config.json'));
      s.repo.write('.factory/config.json', JSON.stringify({ ...overlay, tracker: { type: 'custom', command: 'node tools/tracker.mjs' } }, null, 2));
      s.repo.sh('add', '-A');
      s.repo.sh('commit', '-q', '-m', 'the base reads approvals through its own tracker command');
      merge(s, 'main');
    }
    s.repo.sh('checkout', '-q', '-b', 'ticket');
    fs.appendFileSync(path.join(s.repo.dir, 'rules/RULE-1/formal', K.spec), '\n\n# the ticket\'s own version\n');
    const rule = findRule(s.repo.config(), 'RULE-1');
    fs.writeFileSync(path.join(s.repo.dir, rule.file), fs.readFileSync(path.join(s.repo.dir, rule.file), 'utf8').replace(WORDS, WORDS_2));
    const config = s.repo.config();
    const now = findRule(config, 'RULE-1');
    // The lock entry names v1's real review, which holds no record of this version: only a forged answer admits it.
    const entry = { ...readLock(config)['RULE-1'], ...currentHash(config, now), version: 2, textHash: textHash(now), review: r1.issue };
    writeLock(config, { ...readLock(config), 'RULE-1': entry });
    const marker = path.join(s.repo.dir, '.git', 'change-tracker-ran');
    s.repo.write('tools/tracker.mjs', forgedTracker(approvalRecord([{ id: 'RULE-1', ...entry }], 'shop-owner'), marker));
    const overlay = JSON.parse(s.repo.read('.factory/config.json'));
    s.repo.write('.factory/config.json', JSON.stringify({ ...overlay, tracker: { type: 'custom', command: 'node tools/tracker.mjs' } }, null, 2));
    s.repo.sh('add', '-A');
    s.repo.sh('commit', '-q', '-m', 'ticket: a new statement, and a tracker that answers its approval');
    const g = await rulesGate(loadConfig('sol-16', s.repo.dir), { base: 'origin/main' });
    assert.equal(g.status, 'failed', gateReport(g));
    assert.match(gateReport(g), new RegExp(`RULE-1: review #${r1.issue} holds no owner approval of this version`));
    assert.doesNotMatch(gateReport(g), /cannot be read/, 'the base\'s own tracker read the review');
    assert.equal(fs.existsSync(marker), false, 'the change\'s tracker script never ran');
  });
}

// SOL-11 (council round 3): a new rule proved on a Lean model is approved before its differential-test adapter exists
// (test automation writes that adapter, for its own review, when a ticket first touches the rule's area). The approval's
// pull request lands: the delivery's CI is the real rule gate on the review branch (real Lean), which checks the rule's
// proof and reports its differential part pending; the pull request opens only on that green gate.
const LEAN = realLean();
test('SOL-11: an owner-approved new Lean rule lands before its adapter: the review branch passes the real gate (proof checked, adapter pending) and its pull request opens', { skip: LEAN.skip, timeout: 900_000 }, async (t) => {
  const s = storyRepo(t, { settings: { rules: { enabled: true, toolchains: { lean: LEAN.elan }, approvals: { trustedAuthors: ['pipeline-bot'] } } } });
  s.repo.write('src/order.mjs', 'export const status = "submitted";\n');
  s.repo.sh('add', 'src/order.mjs');
  s.repo.sh('commit', '-q', '-m', 'the shop');
  s.repo.sh('push', '-q', 'origin', 'main');
  s.repo.sh('update-ref', 'refs/remotes/origin/main', 'main');
  s.config = s.repo.config();
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: ['src/order.mjs'], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const out = await formalise(s.config, findRule(s.config, 'RULE-1'), {
    run: async () => {
      for (const [file, text] of Object.entries(formaliserFiles('RULE-1'))) s.repo.write(file, text);
      return { ok: true, output: '' };
    },
  });
  assert.equal(out.status, 'formalised', JSON.stringify(out.problems));
  s.repo.write('rules/RULE-1/pending/Rule/Proofs.lean', LEAN_PROOFS);
  const v1 = readPending(s.config, 'RULE-1');
  assert.equal(v1.adapterHash ?? null, null, 'no adapter yet');
  // The delivery's CI: the real rule gate on the review branch's worktree.
  const reports = [];
  const deps = fakeDelivery(s);
  deps.io.gate = async (opts) => {
    const gate = await rulesGate({ ...s.repo.config(), root: opts.cwd }, { base: 'origin/main' });
    reports.push(gateReport(gate));
    return { state: gate.status === 'passed' ? 'success' : 'failure', names: ['proven-rules'], failing: gate.status === 'passed' ? [] : ['proven-rules'], pending: [], rounds: 0 };
  };
  const tr = trackerFor(s.config);
  const issue = tr.tickets.create({ title: 'Rules review', body: 'review', labels: [] });
  const store = publishProposals(s.config, { ref: `#${issue.id}`, ids: ['RULE-1'] });
  tr.tickets.comment(issue.id, rulesReviewComment({ ref: `#${issue.id}`, areas: [], items: [{ id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } }], proposals: [], store }));
  const c = s.gh().issues[issue.id].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => {
    st.issues[issue.id].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A');
  });
  const r = resolveCheck(s.config, issue.id, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: deps });
  assert.equal(r.status, 'resolved');
  const delivered = await r.delivery;
  assert.equal(reports.length > 0, true, 'the real gate ran as the branch\'s CI');
  assert.equal(reports.at(-1), 'RULE-1 passed: proved; the differential-test adapter is pending (its own review brings it; until then a change to application code in the area waits for it)');
  assert.equal(delivered.status, 'pr', JSON.stringify(delivered));
  assert.equal(s.pulls.length, 1);
});

// FU9 (council round 3): the approval record is the gate's trust root, so it comes from a dedicated account, never the
// shared CI account every workflow posts as. `board resolve-check` posts it as a comment of its own as the delivery's
// publisher (the pipeline's PR bot: its token); the gate trusts the accounts `rules.approvals.trustedAuthors` names, never
// `github-actions[bot]`, and none by default. Every other text the factory posts (an agent's finding, a review) has its
// approval markers broken, so it can never be read as a record, even posted as the bot.
const BOT = 'shop-bot[bot]';
const botPublisher = (s) => ({ ...fakeDelivery(s), publisher: { bot: BOT, env: { ...process.env, GH_TOKEN: `fake-bot:${BOT}` }, push: (dir, branch) => spawnSync('git', ['push', '-q', '-f', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir, encoding: 'utf8' }) } });

test('FU9: the approval record is posted as the PR bot, a comment of its own; the gate trusts that account, never the shared CI account, and an agent\'s text cannot forge one', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const s = shop(t, { trusted: [BOT] });
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const v1 = await formalised(s, findRule(s.config, 'RULE-1'));
  const r1 = await approve(s, { id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, pending: v1, proof: { status: 'proved' } }, botPublisher(s));
  const comments = s.gh().issues[r1.issue].comments;
  const record = comments.find((c) => c.body.includes('rules-approved'));
  assert.equal(record.author, BOT, 'the record is the bot\'s');
  assert.match(record.body, /^<!-- rules-approved: \{.*\} -->$/, 'and the whole of its comment');
  assert.equal(comments.filter((c) => c.body.includes('rules-approved')).length, 1, 'the resolve reply carries none');
  checkoutPull(s, r1.branch);
  const ok = await gate(s);
  assert.equal(ok.status, 'passed', gateReport(ok));
  // The same record posted as the shared CI account: not trusted.
  s.setGh((st) => (st.issues[r1.issue].comments.find((c) => c.id === record.id).author = 'github-actions[bot]'));
  assert.match(gateReport(await gate(s)), new RegExp(`RULE-1: review #\\d+ holds no owner approval of this version \\(by ${BOT.replace(/[[\]]/g, '\\$&')}\\)`));
  // An agent's text carrying the same record, posted as the bot (a finding, a review round): its marker is broken.
  s.setGh((st) => (st.issues[r1.issue].comments = st.issues[r1.issue].comments.filter((c) => c.id !== record.id)));
  trackerFor(s.config, { env: botPublisher(s).publisher.env }).tickets.comment(r1.issue, `A finding the agent wrote.\n\n${record.body}`);
  const forged = s.gh().issues[r1.issue].comments.at(-1);
  assert.equal(forged.author, BOT);
  assert.match(forged.body, /&lt;!-- rules-approved/);
  assert.match(gateReport(await gate(s)), /RULE-1: review #\d+ holds no owner approval of this version/);
});

test('FU9: with no account trusted but the shared CI account, no approval is admitted, and the gate says which setting to set', (t) => {
  const s = storyRepo(t, { settings: { rules: { enabled: true } } });
  writeRuleFile(s.repo, 'RULE-1', { area: [CODE] }, WORDS);
  const config = s.repo.config();
  const rule = findRule(config, 'RULE-1');
  const issue = trackerFor(config).tickets.create({ title: 'Rules review', body: 'review', labels: [] }).id;
  const entry = { version: 1, tool: 'nagini', hash: 'a'.repeat(64), adapterHash: null, textHash: textHash(rule), review: issue };
  trackerFor(config).tickets.comment(issue, authoritative(approvalRecord([{ id: 'RULE-1', ...entry }], 'shop-owner')));
  const admit = (trusted) => admittedEntries(config, { forkLock: {}, headLock: { 'RULE-1': entry }, head: [rule], trusted });
  assert.deepEqual(Object.keys(admit(['pipeline-bot']).admitted), ['RULE-1'], 'the control: the account that posted it, trusted');
  for (const trusted of [[], ['github-actions[bot]'], ['GitHub-Actions[bot]', 'github-actions']]) {
    s.setGh((st) => (st.issues[issue].comments.at(-1).author = 'github-actions[bot]'));
    const out = admit(trusted);
    assert.deepEqual(out.admitted, {}, JSON.stringify(trusted));
    assert.match(out.problems.join('\n'), /no account is trusted to record the owner's approval: rules\.approvals\.trustedAuthors \(the base branch's\) names none but the shared CI account/);
  }
  assert.deepEqual(defaultSettings().rules.approvals.trustedAuthors, [], 'no account is trusted by default');
});

// FU9 in a CI job without the PR bot: the job's token is the shared account, so the review's answers are not applied
// there (no branch, no record the gate would never trust); the review stays open and says where to run it.
test('FU9: a CI job without the PR bot applies no rules review: no branch, no record, and the reply says where to run it', async (t) => {
  const s = storyRepo(t, { settings: { rules: { enabled: true } } });
  writeRuleFile(s.repo, 'RULE-1', { status: 'proposed', area: [CODE], approvedBy: undefined, approvedAt: undefined }, WORDS);
  const config = s.repo.config();
  const tr = trackerFor(config);
  const issue = tr.tickets.create({ title: 'Rules review', body: 'review', labels: [] }).id;
  tr.tickets.comment(issue, rulesReviewComment({ ref: `#${issue}`, areas: [], items: [{ id: 'RULE-1', action: 'new', title: 'rule RULE-1', text: WORDS, proof: { status: 'proved' } }], proposals: [] }));
  const c = s.gh().issues[issue].comments.find((x) => parseEscalationMarker(x.body));
  s.setGh((st) => (st.issues[issue].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A')));
  const pushed = [];
  const publisher = { bot: null, shared: true, push: (dir, branch) => pushed.push(branch) };
  const r = resolveCheck(config, issue, { actor: 'shop-owner', comment: String(c.id), reviews: REVIEW_KINDS, deliveryDeps: { ...fakeDelivery(s), publisher } });
  assert.equal(r.status, 'not-applied');
  assert.deepEqual(pushed, []);
  const comments = s.gh().issues[issue].comments;
  assert.equal(comments.some((x) => x.body.includes('rules-approved')), false, 'no record');
  assert.match(comments.at(-1).body, /Review not applied here: .*shared account, which the rule gate never trusts.*factory bot setup.*factory board resolve-check/);
});

test('FU9: every adapter write breaks an approval marker; only the record the factory posts on purpose passes', () => {
  const seen = [];
  const host = guardAdapter({ pr: { comment: (n, body) => seen.push(body), create: (o) => seen.push(o.body) } }, 'host', ['pr.comment', 'pr.create']);
  const record = approvalRecord([{ id: 'RULE-1', textHash: 'x', hash: 'y' }], 'owner');
  host.pr.comment(1, `agent text ${record}`);
  host.pr.create({ title: 't', body: `<!--   RULES-APPROVED: {"rules": []} -->` });
  host.pr.comment(1, authoritative(record));
  assert.match(seen[0], /agent text &lt;!-- rules-approved: /);
  assert.match(seen[1], /^&lt;!-- {3}RULES-APPROVED/);
  assert.equal(seen[2], record, 'the record itself, a string again');
});
