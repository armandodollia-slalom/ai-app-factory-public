// The factory's own comments on a ticket (lib/own-comments.mjs): which ones are its own, what happens to one that no longer
// holds, and what a person wrote or ticked on them. Against a fake Jira, whose comments a person can reply to.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { extractDecisions, nextRound, normalizeQuestions, renderEscalationComment, renderReviewComment, resolveCheck, upsertDecisions } from '../lib/escalation.mjs';
import { amend, encodeMarker, flowDir, isOwn, readFlow, remember, saveFlow, sweep } from '../lib/own-comments.mjs';
import { tidyComments } from '../lib/sync.mjs';
import { trackerFor } from '../lib/trackers/index.mjs';
import { startFakeTracker } from './fixtures/fake-tracker.mjs';

const USER = 'me@example.com';
const [QUESTION] = normalizeQuestions({ questions: [{ title: 'Which total?', options: [{ text: 'The catalog price' }, { text: 'The cached price' }] }] });
let fake;
before(async () => {
  fake = await startFakeTracker('jira-cloud', { auth: `Basic ${Buffer.from(`${USER}:secret`).toString('base64')}` });
});
const temps = [];
after(() => {
  fake.close();
  for (const dir of temps) fs.rmSync(dir, { recursive: true, force: true });
});

// One machine: a repository with its own flow files.
function machine() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'own-comments-')));
  temps.push(root);
  spawnSync('git', ['init', '-q', root]);
  return { root, stateDir: '.factory/state', board: { columns: { ready: 'Ready' }, blockedLabel: 'needs-human' }, tracker: { type: 'jira', deployment: 'cloud', url: fake.url, project: 'A', auth: { user: USER, token: 'secret' }, retries: 0 } };
}

let tickets = 0;
async function world() {
  const config = machine();
  const key = `A-${++tickets}`;
  await fake.seed({ issues: { [key]: { key, id: String(tickets), fields: { summary: 'Totals', description: null, issuetype: { name: 'Story' }, labels: [], status: { id: '2', name: 'Ready', statusCategory: { key: 'new' } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } } } });
  const api = trackerFor(config).tickets;
  const comments = () => api.comments(key);
  const logs = [];
  return {
    config,
    key,
    api,
    comments,
    logs,
    bodies: () => comments().map((c) => c.body),
    say: (body) => {
      const { id } = api.comment(key, body);
      return comments().find((c) => c.id === id);
    },
    // A person changes a comment in the tracker: its hidden markers stay as they are.
    person: (c, change) => api.editComment(key, c.id, change(comments().find((x) => x.id === c.id).body)),
    ticket: (on = config) => ({ config: on, key, number: key }),
    sweep(keep, { read = comments(), on = config } = {}) {
      sweep(this.ticket(on), keep.id, read, { log: (m) => logs.push(m) });
    },
    removed: () => {
      const file = path.join(flowDir(config), `${key}.removed.jsonl`);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l).body) : [];
    },
  };
}

const own = (text, marker = {}) => `${text}\n\n${encodeMarker({ seq: 1, event: 'claim', ...marker })}`;
const stop = (key, { round = 1, questions = [QUESTION], outcome = 'needs-decision' } = {}) => own(renderEscalationComment({ board: { columns: {} } }, { key, round, questions, result: { outcome } }), { seq: round + 1, event: 'failed' });
const tick = (body, box) => body.replace(new RegExp(`\\[ \\] \\*\\*${box}`), `[x] **${box}`);

test('own is a comment with one of the factory\'s markers on a line of its own; an owner review, a quoted copy and a person\'s words are not', () => {
  const escalation = '<!-- pipeline-escalation:{"key":"A-1","round":1,"questions":[]} -->';
  for (const marker of [encodeMarker({ seq: 1 }), '<!-- pipeline-reply -->', '<!-- factory:reproduction:A-1 -->', escalation]) {
    assert.equal(isOwn(`Text.\n\n${marker}`), true, marker);
    assert.equal(isOwn(`I got this:\n\n> Text.\n>\n> ${marker}`), false, 'quoted');
    assert.equal(isOwn(`I got this:\n\n\`\`\`\`\nText.\n\`\`\`\n${marker}\n\`\`\`\`\n`), false, 'in a code block, one that has a fence in it');
    assert.equal(isOwn(`See ${marker}`), false, 'in a line');
    assert.equal(isOwn(`A person pastes this:\n\`\`\`\nlog\n\nText.\n\n${marker}\n`), true, 'at its very end, below a block that was never closed');
  }
  assert.equal(isOwn('## Ready for review\n\nLooks good to me.'), false, 'a person\'s comment with the same heading');
  const review = renderReviewComment({ key: 'A-1', kind: 'story-review', intro: ['Review the story.'], questions: [QUESTION] });
  assert.equal(isOwn(review), false);
  assert.equal(isOwn(`${escalation}\n${review}`), false, 'its draft shows a stop\'s marker, which some trackers give back outside the code block');
  for (const other of ['<!-- pipeline-epic-evidence:{"a":1} -->', '<!-- factory-link:https://x/pr/1 -->', '']) assert.equal(isOwn(`Text.\n\n${other}`), false, other);
});

test('what was overtaken goes, oldest first, and stays whole in the removed log; what people wrote stays', async () => {
  const w = await world();
  const [claimed, , ready] = [own('Claimed by a machine.'), 'A person asks.', own('Ready.', { seq: 3 })].map(w.say);
  w.say('A person answers.');
  w.sweep(ready);
  assert.deepEqual(w.bodies(), ['A person asks.', ready.body, 'A person answers.']);
  assert.deepEqual(w.removed(), [claimed.body]);
  assert.ok(w.logs.some((l) => l.includes(claimed.url)), w.logs.join('\n'));
  w.sweep(ready);
  assert.equal(w.removed().length, 1, 'a second time there is nothing to do');
});

test('a reply to an open stop stays with it, and goes with it', async () => {
  const w = await world();
  const reply = 'Not resolved yet.\n\n<!-- pipeline-reply -->';
  const open = w.say(stop(w.key));
  w.say(reply);
  w.sweep(open);
  assert.deepEqual(w.bodies(), [open.body, reply]);
  const later = w.say(own('Ready.', { seq: 3 }));
  w.sweep(later);
  assert.deepEqual(w.bodies(), [later.body]);
});

test('a comment the tracker does not delete is cut to one line; when it takes no edit either, it stays', async () => {
  const w = await world();
  const [first, second] = [own('First.'), own('Second.', { seq: 2 })].map(w.say);
  // What Jira Cloud answers without Delete own comments.
  await fake.fail({ path: `/comment/${first.id}$`, method: 'DELETE', status: 400, times: 1 });
  w.sweep(second);
  assert.deepEqual(w.removed(), [first.body], 'the log has it before the tracker is asked');
  assert.deepEqual(w.bodies(), ['Overtaken by a later comment of the factory.', second.body]);
  const third = w.say(own('Third.', { seq: 3 }));
  for (const method of ['DELETE', 'PUT']) await fake.fail({ path: `/comment/${second.id}$`, method, status: 405, times: 1 });
  w.sweep(third);
  assert.deepEqual(w.bodies().slice(1), [second.body, third.body]);
  assert.match(w.logs.at(-1), /stays/);
  w.sweep(third);
  assert.deepEqual(w.bodies().slice(1), [third.body], 'the next pass tries again');
});

test('a comment that could not be taken away for now stays as it is, and board sync takes it later, also from a closed ticket', async () => {
  for (const state of ['OPEN', 'CLOSED']) {
    const w = await world();
    const [working, ready] = [own('Working.'), own('Ready.', { seq: 2, event: 'verified' })].map(w.say);
    const sync = () => tidyComments(w.config, [{ key: w.key, number: w.key, state, column: state === 'OPEN' ? 'review' : 'done', labels: [] }], { log: (m) => w.logs.push(m) });
    await fake.fail({ path: `/comment/${working.id}$`, method: 'DELETE', status: 503, times: 1 });
    w.sweep(ready);
    assert.deepEqual(w.bodies(), [working.body, ready.body], 'not cut to a line that nobody takes away');
    sync();
    assert.deepEqual(w.bodies(), [ready.body], state);
    const { requests } = await fake.state();
    sync();
    assert.equal((await fake.state()).requests.length, requests.length, 'then it is not read again');
  }
});

test('in a status that belongs to people board sync keeps the ready comment, not what came after it', async () => {
  const w = await world();
  const [ready] = [own('Ready.', { event: 'verified' }), own('Working.', { seq: 2 })].map(w.say);
  saveFlow(w.config, w.key, { applied: 2 });
  tidyComments(w.config, [{ key: w.key, number: w.key, state: 'OPEN', column: null, handsOff: true, labels: [] }], { log: (m) => w.logs.push(m) });
  assert.deepEqual(w.bodies(), [ready.body]);
  assert.equal(readFlow(w.config, w.key).tidy, true);
});

test('a question with code in its title is known again as the tracker gives it back', async () => {
  const w = await world();
  const [question] = normalizeQuestions({ questions: [{ title: 'Keep `foo_bar` in *both* files?', options: ['Yes', 'No'] }] });
  const open = w.say(stop(w.key, { questions: [question] }));
  w.person(open, (b) => tick(tick(b, 'A'), 'Resolved'));
  assert.equal(resolveCheck(w.config, w.key, { actor: 'ann' }).status, 'resolved');
  // Somebody edits the description: from then on it is read as Jira converts it.
  const issue = (await fake.state()).issues[w.key];
  issue.fields.description.content.push({ type: 'paragraph', content: [{ type: 'text', text: 'One more line.' }] });
  await fake.seed({ issues: { [w.key]: issue } });
  const confirmed = w.api.get(w.key).body;
  assert.match(confirmed, /resolved by @ann[^]*Keep \*\*`foo_bar`[^]*One more line/);
  w.sweep(w.say(own('Working.', { seq: 9 })));
  assert.equal(w.comments().length, 1);
  assert.equal(w.api.get(w.key).body, confirmed);
});

test('a comment a person replied to is cut to one line, so the reply keeps its place', async () => {
  const w = await world();
  const [first, second] = [own('First.'), own('Second.', { seq: 2 })].map(w.say);
  const { comments } = await fake.state();
  await fake.seed({ comments: { [w.key]: [...comments[w.key], { ...comments[w.key][0], id: '9001', parentId: Number(first.id), body: 'Why?' }] } });
  w.sweep(second);
  assert.deepEqual(w.bodies().map((b) => b.trim()), ['Overtaken by a later comment of the factory.', second.body, 'Why?']);
});

test('a stop a person ticks while the factory cleans stays for the next pass, which records the answer first', async () => {
  const w = await world();
  const open = w.say(stop(w.key));
  const next = w.say(own('Working.', { seq: 3 }));
  const read = w.comments();
  w.person(open, (b) => tick(b, 'B'));
  w.sweep(next, { read });
  assert.equal(w.comments().length, 2);
  await fake.fail({ path: `/issue/${w.key}$`, method: 'PUT', status: 400, times: 1 });
  w.sweep(next);
  assert.equal(w.comments().length, 2, 'an answer that cannot be recorded keeps its comment');
  w.sweep(next);
  assert.deepEqual(w.bodies(), [next.body]);
  assert.match(extractDecisions(w.api.get(w.key).body), /### Round 1 \(not resolved[^]*\*\*Q1\. Which total\?\*\* B\. The cached price \(ticked, not confirmed with Resolved\)/);
});

test('a comment a person wrote in is never touched again, also after the factory corrected it itself', async () => {
  for (const isCorrected of [false, true]) {
    const w = await world();
    const first = w.say(own('- [ ] Print one'));
    remember(w.config, w.key, first, w.comments());
    w.person(first, (b) => b.replace('[ ]', '[x]'));
    if (isCorrected) amend(w.ticket(), w.comments()[0], w.comments()[0].body.replace('Print one', 'Print two'));
    w.person(first, (b) => b.replace(/(Print \w+)/, '$1, but not on Mondays'));
    assert.throws(() => amend(w.ticket(), w.comments()[0], own('Mine.')), /a person wrote in it/);
    const second = w.say(own('Second.', { seq: 2 }));
    remember(w.config, w.key, second, w.comments());
    w.sweep(second);
    assert.match(w.bodies()[0], /\[x\] Print \w+, but not on Mondays/);
    assert.equal(w.comments().length, 2, 'the later comment stands beside it');
  }
});

test('a tick alone is not writing in it, and neither is what another machine made of the comment', async () => {
  const w = await world();
  const first = w.say(own('- [ ] Print one'));
  remember(w.config, w.key, first, w.comments());
  w.person(first, (b) => b.replace('[ ]', '[x]'));
  const other = machine();
  amend(w.ticket(other), w.comments()[0], own('Another machine wrote this.'));
  assert.equal(w.comments()[0].body.includes('"edited":"'), true, 'an edit without an event says when it was, and leaves the event\'s time');
  const second = w.say(own('Second.', { seq: 2 }));
  w.sweep(second);
  assert.deepEqual(w.bodies(), [second.body]);
});

test('Decisions never lose a line: an answer replaces only the same question\'s, and an unconfirmed one no confirmed one', () => {
  const answer = (choice, title = 'Which total?', id = 'Q1') => ({ id, title, choice, text: `The ${choice} price`, other: false });
  const lines = (body) => extractDecisions(body).split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
  const at = '2026-11-01';
  let body = upsertDecisions('Text.', { round: 1, answers: [answer('A')], at, confirmed: false });
  body = upsertDecisions(body, { round: 2, by: 'dana', answers: [answer('B')], at });
  assert.deepEqual(lines(body), ['**Q1. Which total?** A. The A price (ticked, not confirmed with Resolved)', '**Q1. Which total?** B. The B price'], 'the later answer stands last');
  // The review gate numbers its notes by itself, so both can write in one round.
  body = upsertDecisions(body, { round: 2, by: 'review-gate', answers: [], at, note: 'Human reopen (Card moved back): too slow' });
  body = upsertDecisions(body, { round: 2, by: 'lee', answers: [answer('C', 'Whose discount?', 'Q2')], at });
  assert.deepEqual(lines(body).slice(1), ['**Q1. Which total?** B. The B price', 'Human reopen (Card moved back): too slow', '**Q2. Whose discount?** C. The C price']);
  assert.equal(upsertDecisions(body, { round: 2, answers: [answer('A')], at, confirmed: false }), body);
  // Who confirmed a round stays with it: a note, and what a clean-up finds ticked, are not a confirmation.
  const confirmed = upsertDecisions('Text.', { round: 1, by: 'dana', answers: [answer('A')], at });
  assert.match(upsertDecisions(confirmed, { round: 1, by: 'lee', answers: [], at: '2027', note: 'Reopened' }), /### Round 1 \(resolved by @dana, 2026-11-01\)[^]*- Reopened/);
  assert.match(upsertDecisions(confirmed, { round: 1, answers: [answer('C', 'Whose discount?', 'Q2')], at: '2027', confirmed: false }), /### Round 1 \(resolved by @dana, 2026-11-01\)[^]*Whose discount/);
  assert.match(upsertDecisions(body, { round: 1, by: 'dana', answers: [answer('B')], at }), /### Round 1 \(resolved by @dana, 2026-11-01\)\n\n- \*\*Q1\. Which total\?\*\* B\. The B price\n/);
  assert.equal(nextRound([{ body: stop('A-1', { round: 1 }) }], body), 3, 'the rounds of the answers count when their comments are gone');
});
