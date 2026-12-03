// GEN-22: the question round before a ticket in a rule's area is implemented: the storyWriting stage in review mode, one
// owner review (keep or change each rule of the area, new rules proposed), answers into the rule store, the ticket
// waiting meanwhile, and the area's rules handed to the writers and the verifiers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { parseEscalationMarker } from '../../board/lib/escalation.mjs';
import { readMeta, ticketFile } from '../../board/lib/source.mjs';
import { decisionsBlock, readDecisions } from '../../pipeline/lib/human-decisions.mjs';
import { sha } from '../../pipeline/lib/util.mjs';
import { codeVerifierTask, pairImplementerTask, planTask } from '../../implement/lib/tasks.mjs';
import { needsFormalising } from '../../rules/lib/formalise.mjs';
import { findRule, writeAreas, writeLock } from '../../rules/lib/store.mjs';
import { writeRuleFile } from '../../rules/test/fixtures/repo.mjs';
import { questionRound } from '../lib/question-round.mjs';
import { write } from '../story.mjs';
import { DRAFT, KEY, draftFiles, resolveReview, storyRepo, tick } from './fixtures/board.mjs';

const quiet = () => {};
const ON = { rules: { enabled: true, maxProofRounds: 1 } };
const STORY = DRAFT.replace('## Outputs', '## Technical Notes\n\n* The status lives in `src/Order.cs:99`.\n\n## Outputs');
const NEW = { action: 'new', title: 'A refund never exceeds the total', text: 'A refund is never larger than the order total.', area: ['src/Order.cs'] };

// A ticket on the board whose story names src/Order.cs (an approved rule's area); `writer` is the story-writer's step.
async function ticket(t, { story = STORY, writer = {}, rules = true, settings = ON } = {}) {
  const s = storyRepo(t, { settings, script: { 'story-writer': [{ writeFiles: draftFiles({ story, rules: [{ action: 'keep', id: 'RULE-1' }], ...writer }) }] } });
  if (rules) writeRuleFile(s.repo, 'RULE-1', { area: ['src/Order.cs'], enforcedAt: ['src/Order.cs:120'] }, 'A cancelled order is never paid.');
  fs.writeFileSync(path.join(s.repo.dir, 'request.md'), story);
  await write(s.config, { input: s.request, log: quiet });
  const number = readMeta(s.config, KEY).issue.number;
  s.setGh((st) => {
    st.issues[number].comments = [];
    st.issues[number].labels = st.issues[number].labels.filter((l) => l !== 'needs-human');
    st.issues[number].column = 'Ready';
  });
  return { ...s, number, file: ticketFile(s.config, KEY) };
}
const round = (s) => questionRound(s.config, { key: KEY, file: s.file, log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
const reviews = (s) => s.gh().issues[s.number].comments.filter((c) => parseEscalationMarker(c.body)?.kind === 'story-review');
function answer(s, ticks, replies = {}) {
  const c = reviews(s).at(-1);
  s.setGh((st) => {
    const it = st.issues[s.number];
    it.comments.find((x) => x.id === c.id).body = tick(c.body, ...ticks);
    for (const [q, text] of Object.entries(replies)) it.comments.push({ id: 9000 + it.comments.length, body: `${q}: ${text}`, author: 'shop-owner' });
  });
  return resolveReview(s, s.number, { actor: 'shop-owner', comment: String(c.id) });
}

test('AC1: a ticket whose files touch no rule area and no important area runs no question round', async (t) => {
  const s = await ticket(t, { story: DRAFT });
  const calls = JSON.stringify(s.fake.calls());
  assert.equal(await round(s), null);
  assert.equal(JSON.stringify(s.fake.calls()), calls, 'no agent ran');
  assert.equal(reviews(s).length, 0);
});

test('AC2, AC5: a ticket in an approved rule\'s area runs the story stage in review mode; its one review asks keep or change; the ticket waits, unanswered, and is not asked twice', async (t) => {
  const s = await ticket(t);
  const r = await round(s);
  assert.deepEqual([r.outcome, r.reason], ['skipped', `waits for its owner's review of the rules of its area (RULE-1) on #${s.number}`]);
  assert.match(s.fake.prompts(), /=== story-writer #2[\s\S]*# Work out the rules of SHOP-12[\s\S]*story\.md is not yours to change[\s\S]*list it as `keep` or `change`: RULE-1/);
  const [review] = reviews(s);
  assert.equal(parseEscalationMarker(review.body).mode, 'review');
  assert.match(review.body, /### Q2\. RULE-1 \(keep\)[\s\S]*A cancelled order is never paid\.[\s\S]*\*\*A\.\*\* Approve[\s\S]*\*\*B\.\*\* Change/);
  const issue = s.gh().issues[s.number];
  assert.deepEqual([issue.column, issue.labels.includes('needs-human')], ['Backlog', true], 'implementation waits in Backlog with needs-human');
  const again = await round(s);
  assert.equal(again.outcome, 'skipped', 'no answer: still waiting, not implemented');
  assert.equal(reviews(s).length, 1, 'the owner is not asked again while the review waits');
});

test('AC3: the owner changes a rule: it gets a new version with the owner\'s words, and its formal statement is marked for redoing', async (t) => {
  const s = await ticket(t);
  writeLock(s.config, { 'RULE-1': { version: 1, hash: '0'.repeat(64), textHash: sha('A cancelled order is never paid.', 64) } });
  assert.equal(needsFormalising(s.config, findRule(s.config, 'RULE-1')), false);
  await round(s);
  assert.equal((await answer(s, ['Q1-A', 'Q2-B'], { Q2: 'A cancelled order is never paid or shipped.' })).outcome, 'changed');
  const rule = findRule(s.config, 'RULE-1');
  assert.equal(rule.text, 'A cancelled order is never paid or shipped.');
  assert.deepEqual([rule.data.history.at(-1).by, rule.data.history.at(-1).change], ['shop-owner', `new words in the review of ${KEY}: its formal statement is redone`]);
  assert.equal(needsFormalising(s.config, rule), true, 'the formalising step redoes its statement');
});

test('AC4: the owner accepts a proposed new rule: it is in the store as approved, with the ticket as its source', async (t) => {
  const s = await ticket(t, { writer: { rules: [{ action: 'keep', id: 'RULE-1' }, NEW] } });
  await round(s);
  const review = reviews(s)[0].body;
  assert.match(review, /RULE-2 \(new\): A refund never exceeds the total/);
  assert.equal((await answer(s, ['Q1-A', 'Q2-A', 'Q3-A'])).outcome, 'approved');
  const rule = findRule(s.config, 'RULE-2');
  assert.deepEqual([rule.data.status, rule.data.source, rule.data.approvedBy], ['approved', { kind: 'question-round', ref: KEY }, 'shop-owner']);
  assert.equal(await round(s), null, 'an approved review of this text: the ticket is implemented now');
});

test('the question round proposes at most rules.questionRound.maxQuestions new rules', async (t) => {
  const many = [1, 2, 3].map((n) => ({ ...NEW, title: `new rule ${n}` }));
  const s = await ticket(t, { settings: { rules: { ...ON.rules, questionRound: { maxQuestions: 1 } } }, writer: { rules: [{ action: 'keep', id: 'RULE-1' }, ...many] } });
  await round(s);
  assert.equal((reviews(s)[0].body.match(/\(new\):/g) ?? []).length, 1);
});

test('an area the codebase pass marked important starts the round even with no rule in it', async (t) => {
  const s = await ticket(t, { rules: false });
  writeAreas(s.config, [{ path: 'src/Order.cs', why: 'order states' }]);
  const r = await round(s);
  assert.match(r.reason, /src\/Order\.cs/);
});

test('AC6: the area\'s rules, with where they are enforced, reach the orchestrator\'s plan, every writer\'s task and every verifier\'s task; breaking one is a blocking acceptance finding', async (t) => {
  const s = await ticket(t);
  await round(s);
  const decisions = readDecisions(s.file);
  assert.match(decisions, /\*\*RULE-1\*\* rule RULE-1: A cancelled order is never paid\. \(area: src\/Order\.cs; enforced at src\/Order\.cs:120\)/);
  assert.match(decisions, /a change that breaks one is a blocking acceptance finding/);
  const st = { id: 'S1', goal: 'g', acceptance: ['a'], owns: ['src/Order.cs'], verify: 'code' };
  const tasks = [planTask({ key: KEY, storyFile: s.file, worktree: s.repo.dir, uiStory: false, limits: {}, decisions }), pairImplementerTask({ key: KEY, storyFile: s.file, st, worktree: s.repo.dir, branch: 'b', base: 'main', round: 1, maxRounds: 3, findings: [], decisions }), codeVerifierTask({ key: KEY, st, round: 1, maxRounds: 3, diff: '', checks: [], diagnostics: '', decisions })];
  for (const task of tasks) assert.match(task, /RULE-1[\s\S]*enforced at src\/Order\.cs:120/);
  assert.match(decisionsBlock(decisions, 'verify').join('\n'), /code that contradicts a decision is a blocking finding/);
});

// F9 (council round 1): the round reads the files the ticket will touch from its plan's `owns` as well as the paths its
// text names; a ticket whose text names no file but whose plan touches a rule's area waits too.
test('F9: a ticket whose text names no file runs the round when its plan\'s owns touch an approved rule\'s area', async (t) => {
  const s = await ticket(t, { story: DRAFT });
  assert.equal(await round(s), null, 'the text alone names no file of the area');
  const r = await questionRound(s.config, { key: KEY, file: s.file, owns: ['src/**'], log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  assert.equal(r?.outcome, 'skipped');
  assert.match(r.reason, /waits for its owner's review of the rules of its area \(RULE-1\)/);
});

// F9 (council round 1): files that are unknown fail closed. Before the plan, the round waits for it (nothing asked);
// a plan that names no file either counts every approved rule as the ticket's.
test('F9: a ticket whose text and plan name no file runs the round over every approved rule (fail closed)', async (t) => {
  const s = await ticket(t, { story: DRAFT });
  assert.equal(await round(s), null, 'before the plan: the plan\'s owns decide');
  const r = await questionRound(s.config, { key: KEY, file: s.file, owns: [], log: quiet, check: () => ({ ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] } }) });
  assert.equal(r?.outcome, 'skipped');
  assert.match(r.reason, /\(RULE-1\) on #\d+; its files are unknown \(no path in its text, no owns in its plan\), so every rule counts/);
});
