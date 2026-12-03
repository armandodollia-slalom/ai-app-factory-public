// GEN-23: `factory rules discover`: the important areas with reasons, proposed rules with their code and test
// evidence, disagreements with both places, `--area`, and the owner's one-by-one review reaching the store.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseEscalationMarker, resolveCheck } from '../../board/lib/escalation.mjs';
import { REVIEW_KINDS } from '../../story/lib/reviews.mjs';
import { readAreas, findRule, readRejected } from '../lib/store.mjs';
import { discover } from '../lib/discover.mjs';
import { deliverReview } from '../lib/persist.mjs';
import { fakeDelivery, resolveReview, storyRepo, tick } from '../../story/test/fixtures/board.mjs';

const quiet = () => {};
const ON = { rules: { enabled: true, maxProofRounds: 1, discover: { maxRulesPerArea: 2 } } };
// The discoverer's answer on the fixture: a planted rule (no negative price) and a planted disagreement (enforced in the
// constructor, not in SetPrice; and a test that expects the opposite), plus an area outside `--area`.
const FOUND = {
  areas: [
    {
      path: 'src/Order.cs',
      why: 'order totals are money',
      rules: [
        { title: 'A unit price is never negative', text: 'No order line has a negative unit price.', evidence: { code: ['src/Order.cs:12'], tests: ['tests/OrderTests.cs:30'] }, disagreements: [{ kind: 'unenforced', where: ['src/Order.cs:12', 'src/Order.cs:40'], detail: 'the constructor rejects a negative price, SetPrice does not' }, { kind: 'tests-disagree', where: ['src/Order.cs:40', 'tests/OrderTests.cs:55'], detail: 'the test expects SetPrice(-1) to throw' }] },
        { title: 'An order total is the sum of its lines', text: 'The total is the sum of every line.', evidence: { code: ['src/Order.cs:80'], tests: [] } },
        { title: 'A third rule', text: 'Over the limit per area.', evidence: { code: ['src/Order.cs:90'], tests: [] } },
      ],
    },
    { path: 'src/Basket.cs', why: 'basket contents must not be lost', rules: [{ title: 'A basket is never emptied by a read', text: 'Reading a basket never changes it.', evidence: { code: ['src/Basket.cs:5'], tests: [] } }] },
  ],
};

function repo(t, answers = [FOUND]) {
  return storyRepo(t, { settings: ON, script: { 'rule-discoverer': answers.map((r) => ({ result: r, search: ['lsp_find_references', 'lsp_find_implementations'] })) } });
}
const review = (s, n) => s.gh().issues[n].comments.find((c) => parseEscalationMarker(c.body)?.kind === 'rules-review');

test('AC1, AC3: the pass lists the important areas with reasons, proposed rules with their code and test evidence, and each disagreement with both places', async (t) => {
  const s = repo(t);
  s.repo.write('src/Basket.cs', 'class Basket {}\n');
  const out = await discover(s.config, { log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  assert.equal(out.status, 'review');
  assert.match(s.fake.prompts(), /=== rule-discoverer #1[\s\S]*graphify[\s\S]*lsp_find_references[\s\S]*Look at the whole repository\.[\s\S]*At most 2 rules per area/);
  assert.equal(out.searches, 2, 'it searched with the language-server tools');
  const body = review(s, out.issue).body;
  assert.match(body, /`src\/Order\.cs`: order totals are money[\s\S]*`src\/Basket\.cs`: basket contents must not be lost/);
  assert.match(body, /RULE-1 \(proposed\): A unit price is never negative[\s\S]*describes what the code does, not what it should do[\s\S]*Enforced by: `src\/Order\.cs:12`\. Checked by: `tests\/OrderTests\.cs:30`\./);
  assert.match(body, /\*\*Enforced in one place but not another\*\*: `src\/Order\.cs:12`, `src\/Order\.cs:40`\. the constructor rejects a negative price, SetPrice does not/);
  assert.match(body, /\*\*The code and its tests disagree\*\*: `src\/Order\.cs:40`, `tests\/OrderTests\.cs:55`\./);
  assert.doesNotMatch(body, /A third rule/, 'at most rules.discover.maxRulesPerArea per area');
  assert.deepEqual(readAreas(s.config).map((a) => a.path), ['src/Order.cs', 'src/Basket.cs'], 'the areas are marked important for the question round');
  assert.deepEqual(findRule(s.config, 'RULE-1').data.source, { kind: 'codebase-pass', ref: `#${out.issue}` });
  assert.deepEqual(findRule(s.config, 'RULE-1').data.enforcedAt, ['src/Order.cs:12']);
});

test('AC4: with --area the pass looks only there', async (t) => {
  const s = repo(t);
  const out = await discover(s.config, { area: 'src/Basket.cs', log: quiet });
  assert.match(s.fake.prompts(), /Look only in src\/Basket\.cs\./);
  assert.deepEqual(out.areas.map((a) => a.path), ['src/Basket.cs'], 'an area outside it is dropped');
  assert.doesNotMatch(review(s, out.issue).body, /src\/Order\.cs/);
});

test('AC2: the owner approves, edits or rejects each rule: the store records it with the owner and date, and a rejected rule is not proposed again', async (t) => {
  const s = repo(t, [FOUND, FOUND]);
  const out = await discover(s.config, { log: quiet });
  const c = review(s, out.issue);
  s.setGh((st) => {
    const it = st.issues[out.issue];
    it.comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-C', 'Q2-B', 'Q3-A');
    it.comments.push({ id: 9999, body: 'Q2: The total is the sum of every line, minus the discount.', author: 'shop-owner' });
  });
  const r = await resolveReview(s, out.issue, { actor: 'shop-owner', comment: String(c.id) });
  assert.equal(r.status, 'resolved');
  assert.equal(findRule(s.config, 'RULE-1'), null);
  assert.deepEqual(readRejected(s.config).map((x) => [x.title, x.by, x.at]), [['A unit price is never negative', 'shop-owner', '2026-11-25T10:00:00Z']]);
  const edited = findRule(s.config, 'RULE-2');
  assert.deepEqual([edited.data.status, edited.text, edited.data.approvedBy, edited.data.approvedAt], ['approved', 'The total is the sum of every line, minus the discount.', 'shop-owner', '2026-11-25']);
  assert.equal(findRule(s.config, 'RULE-3').data.status, 'approved');
  assert.equal(s.gh().issues[out.issue].state, 'CLOSED');
  const again = await discover(s.config, { log: quiet });
  assert.doesNotMatch(review(s, again.issue)?.body ?? '', /A unit price is never negative/, 'the rejected rule is not proposed again');
  assert.doesNotMatch(review(s, again.issue)?.body ?? '', /An order total is the sum/, 'nor one already in the store');
});

test('with the rules off the pass runs no agent', async (t) => {
  const s = storyRepo(t, { script: { 'rule-discoverer': [{ result: FOUND }] } });
  assert.deepEqual(await discover(s.config, { log: quiet }), { status: 'off' });
  assert.equal(s.fake.calls()['rule-discoverer'], undefined);
});

// F7 (council round 1): the owner's answers are committed where CI finds them. The pass publishes its proposals
// (rules/proposals/...); a resolve job whose checkout is the base branch (a clone of the origin, no proposal in it)
// applies the answers there and pushes them to a branch for their pull request (rules/review/...), with the approval
// record in its reply;
// nothing is reported approved, and the review stays open, when the push fails.
test('F7: a rules review answered in a CI checkout of the base branch is committed and pushed for its pull request; a refused push records nothing', async (t) => {
  const s = repo(t, [FOUND]);
  const out = await discover(s.config, { log: quiet });
  const c = review(s, out.issue);
  assert.match(parseEscalationMarker(c.body).store.branch, /^rules\/proposals\//, 'the review names the published proposals');
  s.setGh((st) => {
    const it = st.issues[out.issue];
    it.comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A', 'Q2-A', 'Q3-A');
  });
  // The CI checkout: a clone of the origin's main, without the proposals or the pass's local files.
  const ci = `${s.repo.dir}-ci`;
  t.after(() => fs.rmSync(ci, { recursive: true, force: true }));
  spawnSync('git', ['clone', '-q', s.origin, ci]);
  fs.cpSync(path.join(s.repo.dir, '.factory/config.json'), path.join(ci, '.factory/config.json'));
  const ciConfig = { ...s.config, root: ci };
  assert.equal(fs.existsSync(path.join(ci, 'rules')), false, 'the CI checkout has no proposal');
  // A refused push records nothing, and the review stays open.
  spawnSync('git', ['-C', ci, 'remote', 'set-url', 'origin', '/nonexistent/origin.git']);
  spawnSync('git', ['-C', ci, 'fetch', '-q', s.origin, 'rules/proposals/101:refs/remotes/x']);
  const refused = resolveCheck(ciConfig, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s) });
  assert.equal(refused.status, 'not-applied');
  assert.notEqual(s.gh().issues[out.issue].state, 'CLOSED', 'the review stays open');
  assert.match(s.gh().issues[out.issue].comments.at(-1).body, /Review not applied here: .*nothing was recorded/);
  assert.doesNotMatch(s.gh().issues[out.issue].comments.at(-1).body, /approved RULE/);
  spawnSync('git', ['-C', ci, 'remote', 'set-url', 'origin', s.origin]);
  const r = resolveCheck(ciConfig, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s) });
  const delivered = await r.delivery;
  assert.deepEqual([delivered.status, s.pulls.length], ['pr', 1], 'the factory\'s delivery opens the store change\'s pull request');
  assert.match(s.pulls[0].title, /the owner's answers to the review on #\d+/);
  assert.equal(r.status, 'resolved');
  assert.equal(fs.existsSync(path.join(ci, 'rules')), false, 'the CI checkout itself is untouched');
  assert.match(s.gh().issues[out.issue].comments.find((x) => x.body.includes('Review resolved')).body, new RegExp(`on the branch \`${r.branch}\`; the factory opens its pull request to \`main\``), 'the reply names the branch of its pull request');
  const show = (f) => spawnSync('git', ['--git-dir', s.origin, 'show', `${r.branch}:${f}`], { encoding: 'utf8' }).stdout;
  assert.match(show('rules/RULE-1.md'), /status: approved/);
  assert.match(show('rules/RULE-1.md'), /review: 101/);
  const reply = s.gh().issues[out.issue].comments.find((x) => x.body.includes('rules-approved'));
  assert.match(reply.body, /"id":"RULE-1"/, 'the reply records the version approved');
  assert.equal(s.gh().issues[out.issue].state, 'CLOSED');
});

// C16 (council round 2, the owner's ruling): the owner reviews once; the factory opens the review's pull request, and
// only through the shared delivery once the branch's CI passes. The branch is pushed as the delivery's publisher (the
// pipeline's PR bot where it is set up, so the push itself starts the branch's CI); a red branch opens no pull request.
test('C16: the review\'s branch is pushed as the delivery\'s publisher, and its pull request opens only once the branch\'s CI passes', async (t) => {
  const s = repo(t, [FOUND]);
  const out = await discover(s.config, { log: quiet });
  const c = review(s, out.issue);
  s.setGh((st) => {
    st.issues[out.issue].comments.find((x) => x.id === c.id).body = tick(c.body, 'Q1-A', 'Q2-A', 'Q3-A');
  });
  const ci = `${s.repo.dir}-ci`;
  t.after(() => fs.rmSync(ci, { recursive: true, force: true }));
  spawnSync('git', ['clone', '-q', s.origin, ci]);
  fs.cpSync(path.join(s.repo.dir, '.factory/config.json'), path.join(ci, '.factory/config.json'));
  const ciConfig = { ...s.config, root: ci };
  const pushed = [];
  // As prPublisher pushes: a plain push, forced only on the lease it is given. A run that pushed the branch and stopped
  // before its pull request left it on the origin; resolving again replaces it.
  const marker = parseEscalationMarker(c.body);
  const stale = `rules/review/${String(marker.key ?? out.issue).replace(/^#/, '')}-r${marker.round ?? 1}`;
  const left = spawnSync('git', ['-C', ci, '-c', 'user.name=ci', '-c', 'user.email=ci@example.com', 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'an earlier run'], { encoding: 'utf8' }).stdout.trim();
  spawnSync('git', ['-C', ci, 'push', '-q', s.origin, `${left}:refs/heads/${stale}`]);
  const publisher = { bot: 'dev-bot-shop', push: (cwd, branch, { lease } = {}) => (pushed.push(branch), spawnSync('git', ['-C', cwd, 'push', '-q', ...(lease ? [`--force-with-lease=refs/heads/${branch}:${lease}`] : []), s.origin, `refs/heads/${branch}:refs/heads/${branch}`], { encoding: 'utf8' })) };
  const red = fakeDelivery(s);
  const checks = [];
  red.io.gate = async (opts) => (checks.push(opts.fixRounds), { state: 'failure', names: ['CI'], failing: ['CI'], pending: [], rounds: 0 });
  const r = resolveCheck(ciConfig, out.issue, { actor: 'shop-owner', comment: String(c.id), now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: { ...red, publisher } });
  assert.equal(r.status, 'resolved');
  assert.deepEqual(pushed, [r.branch], 'the review\'s branch is pushed by the delivery\'s publisher');
  assert.equal(r.branch, stale, 'over the branch an earlier run left');
  assert.match(spawnSync('git', ['--git-dir', s.origin, 'show', `${r.branch}:rules/RULE-1.md`], { encoding: 'utf8' }).stdout, /status: approved/);
  const failed = await r.delivery;
  assert.equal(failed.status, 'not-delivered', JSON.stringify(failed));
  assert.deepEqual([s.pulls.length, checks], [0, [0]], 'the branch CI was checked, with no fixing round, and no pull request opened');
  assert.doesNotMatch(s.gh().issues[out.issue].comments.map((x) => x.body).join('\n'), /open (the|its) pull request yourself|a person opens/, 'the owner is never asked to open it');
  // Green: the same delivery opens it, once.
  const green = await deliverReview(ciConfig, { branch: r.branch, issue: { number: out.issue } }, { ...fakeDelivery(s), publisher });
  assert.deepEqual([green.status, s.pulls.length], ['pr', 1], JSON.stringify(green));
  assert.match(s.pulls[0].title, /the owner's answers to the review on #\d+/);
});
