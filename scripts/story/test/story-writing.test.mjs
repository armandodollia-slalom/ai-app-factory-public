// GEN-28: the storyWriting stage, with the fake agent CLI and a fake gh: a request to an approved story; the format
// check; rule items through the formalising step and the proof stage; one owner review; what each answer does.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseEscalationMarker } from '../../board/lib/escalation.mjs';
import { parseBody } from '../../board/lib/ticket-format.mjs';
import { readMeta } from '../../board/lib/source.mjs';
import { COUNCIL_STAGES, STAGE_LENSES, fixedSeatProblems } from '../../pipeline/lib/council-config.mjs';
import { stageTimeoutSec } from '../../pipeline/lib/council.mjs';
import { allowedText, defaultSettings, descriptions } from '../../pipeline/lib/settings.mjs';
import { readJsonl } from '../../pipeline/lib/util.mjs';
import { findRule, readLock, readRejected, writeLock } from '../../rules/lib/store.mjs';
import { textHash } from '../../rules/lib/formalise.mjs';
import { formaliserFiles, writeRuleFile } from '../../rules/test/fixtures/repo.mjs';
import { formatProblems } from '../lib/format.mjs';
import { write } from '../story.mjs';
import { APPROVE, DRAFT, KEY, draftFiles, resolveReview, storyRepo, tick } from './fixtures/board.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const quiet = () => {};
const RULE = { action: 'new', title: 'A paid order is never cancelled', text: 'Once an order is paid it is never cancelled.', area: ['src/Order.cs'] };
const ON = { rules: { enabled: true, maxProofRounds: 1 } };
const metrics = (repo, file) => readJsonl(path.join(repo.dir, '.factory/metrics', file));
const reviews = (gh, n) => (gh().issues[n].comments ?? []).filter((c) => parseEscalationMarker(c.body)?.kind === 'story-review');
// A checker answering in turn (the last answer repeats): the proof stage's harness, scripted.
const scripted = (...verdicts) => {
  let i = 0;
  return () => ({ ok: false, failed: { step: 'rulecheck', detail: 'x' }, theorems: [], goals: '', folder: '', tool: 'lean', verdict: verdicts[Math.min(i++, verdicts.length - 1)] });
};
const REFUTED = { status: 'refuted', refuted: ['Rule.Rule1'], open: [] };
const OPEN = { status: 'open', refuted: [], open: ['Rule.Rule1'] };
// Answers a review comment: ticks, `Qn:` replies by the owner, and the Resolved box; then `board resolve-check`.
function answer(s, number, ticks, replies = {}) {
  const c = reviews(s.gh, number).at(-1);
  s.setGh((st) => {
    const it = st.issues[number];
    it.comments.find((x) => x.id === c.id).body = tick(c.body, ...ticks);
    for (const [q, text] of Object.entries(replies)) it.comments.push({ id: 9000 + it.comments.length, body: `${q}: ${text}`, author: 'shop-owner' });
  });
  return resolveReview(s, number, { actor: 'shop-owner', comment: String(c.id) });
}

test('AC1, AC5, AC12: a request becomes a ticket in Backlog under its epic, one review comment asks the owner, and the stage is logged like every council stage', async (t) => {
  const note = { ...APPROVE, findings: [{ severity: 'minor', file: 'story.md', line: 9, issue: 'the 409 body is not named', resolves: 'records', lens: 'acceptance', evidence: 'story.md:9' }] };
  const s = storyRepo(t, { script: { 'story-writer': [{ writeFiles: draftFiles({ questions: [{ title: 'Refund to the card or as credit?', options: [{ text: 'card', recommended: true }, { text: 'credit' }] }] }), result: { summary: 'added the paid-order case the request implies' } }], 'story-verifier': [{ result: note }] } });
  const out = await write(s.config, { input: s.request, epic: 'epic-orders', log: quiet });
  const issue = s.gh().issues[out.number];
  assert.equal(readMeta(s.config, KEY).parent, 'epic-orders', 'created under the epic, as `board new --epic` does');
  assert.equal(issue.column, 'Backlog');
  assert.ok(issue.labels.includes('needs-human'));
  assert.equal(issue.comments.length, 1, 'the owner is asked exactly once, in one comment');
  const marker = parseEscalationMarker(issue.comments[0].body);
  assert.equal(marker.kind, 'story-review');
  assert.match(issue.comments[0].body, /### Q1\. The story[\s\S]*added the paid-order case[\s\S]*story-draft:begin[\s\S]*### Q2\. Refund to the card or as credit\?[\s\S]*score 9\.5, passed[\s\S]*- \[ \] \*\*Resolved\*\*/);
  const decisions = metrics(s.repo, 'decisions.jsonl').filter((d) => d.stage === 'storyWriting-orchestrator');
  assert.deepEqual(decisions.map((d) => [d.decision, d.reason]), [['delegate', "a story with two criteria, the writer's work"]]);
  const rounds = metrics(s.repo, 'council-rounds.jsonl').filter((r) => r.stage === 'storyWriting');
  assert.equal(rounds.length, 1);
  assert.deepEqual(rounds[0].members.map((m) => m.lens).sort(), ['all', 'clean-code'], 'the clean-code seat sits beside the counted seat');
  assert.ok(fs.existsSync(path.join(s.repo.dir, '.factory/metrics/council-selections.jsonl')), 'council.selection');
  assert.ok(metrics(s.repo, 'token-usage.jsonl').some((u) => u.stage === 'storyWriting'), 'usage');
  assert.ok(metrics(s.repo, 'council-findings.jsonl').some((r) => r.stage === 'storyWriting'), 'council-findings.jsonl');
  assert.equal(formatProblems(DRAFT, KEY).length, 0);
});

test('AC2: a draft missing a required section, or with a criterion that is not Given/When/Then, has a blocking finding whatever the members scored', async (t) => {
  assert.deepEqual(formatProblems(DRAFT.replace(/## Outputs[\s\S]*?(?=## Acceptance)/, ''), KEY), ['the required section "## Outputs" is missing']);
  assert.deepEqual(formatProblems(DRAFT.replace('**Given** a paid order **When** the shopper cancels it **Then**', 'A paid order cannot be cancelled:'), KEY), ['acceptance criterion 2 is not a Given / When / Then: "A paid order cannot be cancelled: the API returns `409` and the order stays paid"']);
  assert.deepEqual(formatProblems(DRAFT.replace('[BE - Orders] ', ''), KEY), ['the title must say [FE ...] or [BE ...]']);
  assert.deepEqual(formatProblems(DRAFT.replace(' (answer: to the card, recommended)', ''), KEY), ['the open question "Refund to the card or as store credit?" has no answer with a recommendation ("(answer: ...)")']);
  assert.deepEqual(formatProblems(DRAFT.replace('## User Story', '* **Blocked by:** soon\n\n## User Story'), KEY), ['the **Blocked by:** line names no ticket key (write keys such as SHOP-1, SHOP-2, or None)']);
  const s = storyRepo(t, { script: { 'story-writer': [{ writeFiles: draftFiles({ story: DRAFT.replace(/## Outputs[\s\S]*?(?=## Acceptance)/, '') }) }], 'story-verifier': [{ result: { ...APPROVE, score: 10 } }] } });
  const out = await write(s.config, { input: s.request, log: quiet });
  assert.equal(out.result.council.passed, false, 'the members scored 10, the format check blocks');
  assert.match(out.body, /did not pass[\s\S]*format check: the required section "## Outputs" is missing/);
});

test('AC3, AC4: a new rule is proposed with the story as its source, formalised, read back and run through the proof stage; a refuted rule shows its counterexample and the card stays out of Failed', async (t) => {
  const s = storyRepo(t, {
    settings: ON,
    script: {
      'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }],
      'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1', { readBack: 'No step ever moves a paid order to cancelled.' }) }],
      'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'the writer drafts it', guidance: [] } }, { result: { decision: 'delegate', reason: 'the prover proves it' } }],
      'rule-prover': [{ result: { counterexample: 'an order paid and then cancelled by the stock check stays cancelled' } }],
    },
  });
  const out = await write(s.config, { input: s.request, log: quiet, check: scripted(OPEN, REFUTED) });
  const rule = findRule(s.config, 'RULE-1');
  assert.deepEqual([rule.data.status, rule.data.source], ['proposed', { kind: 'story-writing', ref: KEY }]);
  assert.match(out.body, /### Q2\. RULE-1 \(new\): A paid order is never cancelled[\s\S]*Once an order is paid it is never cancelled\.[\s\S]*reads: No step ever moves a paid order to cancelled\.[\s\S]*Proof: refuted: the checker accepted a counterexample\. an order paid and then cancelled by the stock check stays cancelled/);
  const issue = s.gh().issues[out.number];
  assert.equal(issue.column, 'Backlog', 'not Failed');
  assert.deepEqual(s.fake.calls()['rule-formaliser'], 1);
});

test('AC6: the owner approves everything and ticks Resolved: the story is published, its rules approved and locked, the answers recorded and the card in Ready', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  const r = await answer(s, out.number, ['Q1-A', 'Q2-A']);
  assert.deepEqual([r.status, r.outcome], ['resolved', 'approved']);
  const issue = s.gh().issues[out.number];
  assert.equal(parseBody(issue.body).content, DRAFT, 'the story is the issue body between the source markers');
  assert.match(issue.body, /## Decisions[\s\S]*Q1\. The story\*\* A\. Approve/);
  assert.equal(issue.column, 'Ready');
  assert.ok(!issue.labels.includes('needs-human'));
  const rule = findRule(s.config, 'RULE-1');
  assert.deepEqual([rule.data.status, rule.data.approvedBy, rule.data.approvedAt], ['approved', 'shop-owner', '2026-11-25']);
  assert.equal(readLock(s.config)['RULE-1'].approvedBy, 'shop-owner', 'its formal statement is locked by hash');
  assert.match(readLock(s.config)['RULE-1'].hash, /^[0-9a-f]{64}$/);
});

test('AC7: a Change answer runs the stage again with the answers as binding decisions; round 2 asks only what changed and what is unanswered', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const proved = () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: proved });
  const r = await answer(s, out.number, ['Q1-A', 'Q2-B'], { Q2: 'Once an order is paid or shipped it is never cancelled.' });
  assert.deepEqual([r.outcome, s.gh().issues[out.number].labels.includes('escalation-resolved')], ['changed', true]);
  assert.equal(findRule(s.config, 'RULE-1').text, 'Once an order is paid or shipped it is never cancelled.', "the owner's words");
  const misses = metrics(s.repo, 'council-findings.jsonl').filter((m) => m.kind === 'miss');
  assert.ok(misses.length && misses.every((m) => m.stage === 'storyWriting' && m.lowWeight && m.source === 'story-review'), 'a lower-weight miss against the story council');
  const second = await write(s.config, { input: KEY, log: quiet, check: proved });
  assert.match(s.fake.prompts(), /=== story-writer #2[\s\S]*## Human decisions \(binding requirements\)[\s\S]*Once an order is paid or shipped it is never cancelled\./);
  assert.doesNotMatch(second.body, /### Q\d\. The story/, 'the approved, unchanged story is not asked again');
  assert.match(second.body, /Approved in an earlier round and unchanged, so not asked again: the story/);
  assert.match(second.body, /### Q1\. RULE-1 \(new\)/);
  assert.equal(parseEscalationMarker(second.body).round, 2);
});

test('SOL-08: mixed answers keep every approval: a rule approved in round 1 while another is changed is carried, not asked again, and approved and locked with the final approval', async (t) => {
  const RULE2 = { action: 'new', title: 'A refund never exceeds the total', text: 'A refund is never larger than the order total.', area: ['src/Order.cs'] };
  const NEW_WORDS = 'A refund is never larger than what was paid.';
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE, RULE2] }) }, { writeFiles: draftFiles({ rules: [RULE, { ...RULE2, text: NEW_WORDS }] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }, { writeFiles: formaliserFiles('RULE-2') }, { writeFiles: formaliserFiles('RULE-2') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const proved = () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: proved });
  assert.deepEqual(parseEscalationMarker(out.body).rules.map((r) => r.id), ['RULE-1', 'RULE-2']);
  assert.equal((await answer(s, out.number, ['Q1-A', 'Q2-A', 'Q3-B'], { Q3: NEW_WORDS })).outcome, 'changed');
  const second = await write(s.config, { input: KEY, log: quiet, check: proved });
  assert.match(second.body, /Approved in an earlier round and unchanged, so not asked again: the story, RULE-1/);
  assert.match(second.body, /### Q1\. RULE-2 \(new\)/);
  assert.doesNotMatch(second.body, /### Q\d\. RULE-1/);
  assert.deepEqual(parseEscalationMarker(second.body).rules.map((r) => [r.id, r.q, Boolean(r.carried)]), [['RULE-2', 'Q1', false], ['RULE-1', null, true]]);
  assert.equal(s.fake.calls()['rule-formaliser'], 3, 'RULE-1 keeps the statement the owner approved; only RULE-2 is formalised again');
  assert.equal((await answer(s, second.number, ['Q1-A'])).outcome, 'approved');
  assert.equal(s.gh().issues[out.number].column, 'Ready');
  for (const id of ['RULE-1', 'RULE-2']) {
    assert.equal(findRule(s.config, id).data.status, 'approved', id);
    assert.equal(readLock(s.config)[id]?.approvedBy, 'shop-owner', `${id} is locked`);
  }
});

// SOL-03: an approval binds to the version reviewed. The stage publishes the reviewed files (persist.mjs), so a later
// edit of the checkout's pending statement is not what is approved; a review whose marker no longer matches the
// published statement applies nothing and the next round asks again.
test('SOL-03: the approval applies the published version reviewed, not a later edit of the checkout; a marker that no longer matches it applies nothing', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  const pending = path.join(s.repo.dir, 'rules/RULE-1/pending/pending.json');
  const reviewed = JSON.parse(fs.readFileSync(pending, 'utf8'));
  fs.writeFileSync(pending, JSON.stringify({ ...reviewed, hash: 'f'.repeat(64) }));
  const r = await answer(s, out.number, ['Q1-A', 'Q2-A']);
  assert.equal(r.outcome, 'approved');
  assert.equal(readLock(s.config)['RULE-1'].hash, reviewed.hash, 'the reviewed hash is locked, not the checkout\'s later one');

  const s2 = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const out2 = await write(s2.config, { input: s2.request, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  const c = reviews(s2.gh, out2.number).at(-1);
  s2.setGh((st) => (st.issues[out2.number].comments.find((x) => x.id === c.id).body = c.body.replace(/"hash":"[0-9a-f]{64}"/, `"hash":"${'f'.repeat(64)}"`)));
  const stale = await answer(s2, out2.number, ['Q1-A', 'Q2-A']);
  assert.equal(stale.outcome, 'changed');
  assert.match(s2.gh().issues[out2.number].comments.at(-1).body, /nothing is applied[\s\S]*RULE-1: the formal statement waiting \([0-9a-f]{12}\) is not the one reviewed \(ffffffffffff\)/);
  assert.notEqual(s2.gh().issues[out2.number].column, 'Ready');
});

test('AC8: the owner rejects the story: the issue is closed as not planned, its proposed rules are recorded as rejected, no statement is locked', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: scripted(OPEN) });
  const r = await answer(s, out.number, ['Q1-C', 'Q2-A']);
  assert.equal(r.outcome, 'rejected');
  const issue = s.gh().issues[out.number];
  assert.deepEqual([issue.state, issue.stateReason], ['CLOSED', 'not planned']);
  assert.equal(findRule(s.config, 'RULE-1'), null);
  assert.deepEqual(readRejected(s.config).map((x) => [x.id, x.title, x.by]), [['RULE-1', RULE.title, 'shop-owner']]);
  assert.deepEqual(readLock(s.config), {});
});

test('AC9: with the rules off, or on a stack with no proof kernel, no formalising or proof agent runs; off, the review has no rule item', async (t) => {
  const off = storyRepo(t, { script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }] } });
  const a = await write(off.config, { input: off.request, log: quiet });
  assert.doesNotMatch(a.body, /RULE-/);
  assert.equal(fs.existsSync(path.join(off.repo.dir, 'rules')), false, 'no rule file is written');
  assert.deepEqual(Object.keys(off.fake.calls()).filter((k) => k.startsWith('rule-')), []);
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [{ ...RULE, area: ['db/orders.sql'] }] }) }] } });
  const b = await write(s.config, { input: s.request, log: quiet });
  assert.match(b.body, /RULE-1 \(new\)[\s\S]*Reviewed in plain words only: proven rules not supported for this stack/);
  assert.match(b.body, /Some rules are reviewed in plain words only \(proven rules not supported for this stack\)/);
  assert.deepEqual(Object.keys(s.fake.calls()).filter((k) => k.startsWith('rule-')), []);
});

test('AC10, AC11: the stage is an entry of COUNCIL_STAGES with the rules lens; its seven settings are described with their defaults and allowed values; the clean-code seat cannot be removed', () => {
  assert.deepEqual(COUNCIL_STAGES.storyWriting, { agent: 'story-verifier', section: 'storyWriting', mode: 'read', title: 'Story council' });
  assert.deepEqual(STAGE_LENSES.storyWriting, ['acceptance', 'correctness', 'security', 'rewrite', 'rules']);
  const names = descriptions().filter((d) => d.name.startsWith('storyWriting.')).map((d) => d.name).sort();
  assert.deepEqual(names, ['storyWriting.councilIntercom', 'storyWriting.councilMembers', 'storyWriting.councilPassScore', 'storyWriting.maxCouncilRounds', 'storyWriting.orchestrator.effort', 'storyWriting.orchestrator.model', 'storyWriting.timeoutSec']);
  const reference = fs.readFileSync(path.join(ROOT, 'docs/configuration.md'), 'utf8');
  const defaults = defaultSettings().storyWriting;
  assert.deepEqual([defaults.maxCouncilRounds, defaults.councilPassScore, defaults.timeoutSec], [3, 9, 1200]);
  // CC-8 (council round 1): the stage runs its rounds through the shared council entry, as the council command does;
  // neither composes a round by hand.
  for (const file of ['scripts/story/lib/stage.mjs', 'scripts/council/council.mjs']) {
    const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.match(source, /\bcouncil(Round|Merge)\(config,/, file);
    assert.doesNotMatch(source, /\b(runCouncil|runIntercomDiscussion|nameFindings)\(/, `${file} composes a council round by hand`);
  }
  // CC-10 (council round 1): the story council's members have their own time limit, not the PR check's.
  assert.equal(stageTimeoutSec({ storyWriting: { timeoutSec: 77 }, prCheck: { timeoutSec: 999 } }, 'storyWriting'), 77);
  for (const d of descriptions().filter((x) => x.name.startsWith('storyWriting.'))) assert.ok(reference.includes(`| \`${d.name}\` |`) && reference.includes(allowedText(d)), d.name);
  assert.match(fixedSeatProblems({ storyWriting: { councilMembers: 0 } }).join('\n'), /storyWriting\.councilMembers is 0: the clean-code seat is fixed/);
});

test('a rule the store already has is kept or changed, never proposed again; a kept rule is not formalised again', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [{ action: 'keep', id: 'RULE-3' }] }) }] } });
  writeRuleFile(s.repo, 'RULE-3', { area: ['src/Order.cs'] }, 'A cancelled order is never paid.');
  writeLock(s.config, { 'RULE-3': { version: 1, hash: '0'.repeat(64), textHash: textHash({ text: 'A cancelled order is never paid.' }) } });
  const out = await write(s.config, { input: s.request, log: quiet });
  assert.match(out.body, /### Q2\. RULE-3 \(keep\): rule RULE-3[\s\S]*A cancelled order is never paid\./);
  assert.equal(s.fake.calls()['rule-formaliser'], undefined);
});

test('F3 (council round 1): a kept rule with no formal statement of its words is formalised now, and its review shows the statement to approve', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [{ action: 'keep', id: 'RULE-3' }] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-3') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  writeRuleFile(s.repo, 'RULE-3', { area: ['src/Order.cs'] }, 'A cancelled order is never paid.');
  const out = await write(s.config, { input: s.request, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  assert.equal(s.fake.calls()['rule-formaliser'], 1);
  assert.match(out.body, /### Q2\. RULE-3 \(keep\)[\s\S]*Formal statement \(lean/);
  assert.match(parseEscalationMarker(out.body).rules[0].hash, /^[0-9a-f]{64}$/);
  assert.equal((await answer(s, out.number, ['Q1-A', 'Q2-A'])).outcome, 'approved');
  assert.equal(readLock(s.config)['RULE-3'].approvedBy, 'shop-owner', 'approving the kept rule locks its new statement');
});

test('implement requeue runs the next story round for a Backlog card whose review was answered with a change, and implements nothing for it', async (t) => {
  const { storyRounds } = await import('../../board/lib/sync.mjs');
  const { requeue } = await import('../../implement/lib/requeue.mjs');
  const config = { board: { blockedLabel: 'needs-human', resolvedLabel: 'escalation-resolved' } };
  const items = [
    { key: 'SHOP-12', column: 'backlog', labels: ['story', 'escalation-resolved'], state: 'OPEN' },
    { key: 'SHOP-13', column: 'backlog', labels: ['story', 'escalation-resolved', 'needs-human'], state: 'OPEN' },
    { key: 'SHOP-14', column: 'failed', labels: ['story', 'escalation-resolved'], state: 'OPEN' },
  ];
  assert.deepEqual(storyRounds(config, items), ['SHOP-12'], 'a card still waiting for its owner, or in Failed, is not a story round');
  const s = storyRepo(t);
  const ran = { stories: [], implement: [] };
  const deps = { log: quiet, board: () => ({ status: 0, stdout: JSON.stringify({ resolved: [], reopened: [], storyRounds: ['SHOP-12'] }) }), runStory: async (key) => (ran.stories.push(key), 0), runImplement: async (args) => (ran.implement.push(args), 0), ticketOf: () => null, epicRunOf: () => null };
  const r = await requeue(s.config, {}, deps);
  assert.deepEqual([ran.stories, ran.implement, r.status], [['SHOP-12'], [], 'nothing']);
});

// F7 (council round 1): the story review's rules are published with the review (rules/proposals/...), so it is applied
// where the checkout has none of them (a CI job): its answers are committed on the base branch as a pull request, with
// the approval record in the reply.
test('F7: a story review answered where the checkout has none of its rules is applied from the published proposals, pushed for its pull request', async (t) => {
  const s = storyRepo(t, { settings: ON, script: { 'story-writer': [{ writeFiles: draftFiles({ rules: [RULE] }) }], 'rule-formaliser': [{ writeFiles: formaliserFiles('RULE-1') }], 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'r', guidance: [] } }] } });
  const out = await write(s.config, { input: s.request, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  fs.rmSync(path.join(s.repo.dir, 'rules'), { recursive: true, force: true });
  const r = await answer(s, out.number, ['Q1-A', 'Q2-A']);
  assert.equal(r.status, 'resolved');
  const issue = s.gh().issues[out.number];
  assert.equal(issue.column, 'Ready');
  assert.match(issue.comments.find((c) => c.body.includes('rules-approved')).body, /"id":"RULE-1"/);
  assert.match(issue.comments.find((c) => c.body.includes('Review resolved')).body, new RegExp(`on the branch \`${r.branch}\`; the factory opens its pull request to \`main\``));
  assert.deepEqual([r.delivered.status, s.pulls.length], ['pr', 1], 'opened by the factory\'s delivery');
  assert.equal(findRule(s.config, 'RULE-1').data.status, 'approved', 'the pull request\'s store, landed');
});
