// The board's state machine against a fake gh (test/fixtures/fake-gh.mjs): transitions, sequence numbers,
// claims, epic lanes and evidence, `board sync`, the interactive hooks and the removed `board pick`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listItems, resetMemo, setup } from '../lib/board.mjs';
import { mergeEpicEvidence, parseEpicEvidence, renderEpicEvidence, upsertEpicEvidence } from '../lib/epics.mjs';
import { TRANSITIONS, allocateSeq, applyEvent, eventsForState, latestMarker, nextLane, waitingFor } from '../lib/flow.mjs';
import { amend, encodeMarker, flowDir, parseMarker, readFlow, saveFlow } from '../lib/own-comments.mjs';
import { extractDecisions, normalizeQuestions, renderEscalationComment, renderReviewComment, resolveCheck, upsertDecisions } from '../lib/escalation.mjs';
import { syncGate } from '../../review-gate/lib/sync.mjs';
import { videoFromPrBody } from '../lib/evidence.mjs';
import { releaseWaiting, syncBoard } from '../lib/sync.mjs';
import { renderSection } from '../../pr-video/lib/pr-video.mjs';
import { failedResults, notTold, skipRefused } from '../../implement/lib/board-events.mjs';
import { seedTicket } from '../../pipeline/test/fixtures/tickets.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const BOARD_CLI = path.resolve(here, '..', 'board.mjs');
const COLUMNS = { backlog: 'Backlog', ready: 'Ready', inProgress: 'In Progress', testing: 'Testing', review: 'Pending Review', failed: 'Failed', done: 'Done' };
const OPTIONS = Object.fromEntries(Object.values(COLUMNS).map((name, i) => [name, `opt-${i}`]));

// A git repo, a fake gh first on PATH and its state: epic #10 with stories #12 (DEMO-1) and #13 (DEMO-2).
function fixture({ issues = {}, origin = null, prs = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'board-flow-'));
  spawnSync('git', ['init', '-q', root]);
  if (origin) spawnSync('git', ['-C', root, 'remote', 'add', 'origin', origin]);
  const bin = path.join(root, '.bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fixtures', 'fake-gh.mjs')}" "$@"\n`, { mode: 0o755 });
  const stateFile = path.join(root, '.gh.json');
  const base = {
    10: { title: 'Epic: Demo', labels: ['epic'], item: 'I10', column: 'Backlog', comments: [] },
    12: { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column: 'Ready', parent: 10, comments: [] },
    13: { title: 'DEMO-2: Second', labels: ['story'], item: 'I13', column: 'Backlog', parent: 10, comments: [] },
  };
  fs.writeFileSync(stateFile, JSON.stringify({ repo: 'acme/shop', login: 'me', options: OPTIONS, issues: { ...base, ...issues }, prs }));
  const env = { PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_STATE: stateFile, PIPELINE_BOARD_OWNER: 'me@box' };
  Object.assign(process.env, env);
  resetMemo();
  const config = {
    root,
    stateDir: '.factory/state',
    metricsDir: '.factory/metrics',
    tickets: { dir: '.factory/state/board', repo: 'acme/shop' },
    board: { repo: 'acme/shop', owner: 'acme', ownerType: 'user', projectNumber: 1, statusField: 'Status', columns: COLUMNS, storyLabel: 'story', blockedLabel: 'needs-human', epicLabel: 'epic' },
  };
  const gh = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const edit = (fn) => {
    const s = gh();
    fn(s);
    fs.writeFileSync(stateFile, JSON.stringify(s));
  };
  return { root, config, gh, edit, env, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('the transition table: Testing goes back to In Progress only on a product bug', () => {
  assert.equal(nextLane('ready', 'claim'), 'inProgress');
  assert.equal(nextLane('failed', 'claim'), 'inProgress');
  assert.equal(nextLane('inProgress', 'testing'), 'testing');
  assert.equal(nextLane('testing', 'product-bug'), 'inProgress');
  assert.equal(nextLane('testing', 'verified'), 'review');
  assert.equal(nextLane('inProgress', 'verified'), 'review', 'a missed Testing event does not strand the card');
  assert.equal(nextLane('testing', 'failed'), 'failed');
  assert.equal(nextLane('review', 'closed'), 'done');
  for (const [event, t] of Object.entries(TRANSITIONS)) if (event !== 'product-bug') assert.ok(!(t.from.includes('testing') && t.to === 'inProgress'), `${event} must not move Testing back`);
  assert.equal(nextLane('testing', 'claim'), null);
  assert.equal(nextLane('testing', 'claim', { force: true }), 'inProgress');
  assert.equal(nextLane('review', 'claim'), null);
  assert.equal(nextLane('review', 'claim', { force: true }), 'inProgress');
  assert.equal(nextLane('review', 'testing'), null);
  assert.equal(nextLane('failed', 'testing'), null);
  assert.equal(nextLane('done', 'failed'), null);
  assert.equal(nextLane('ready', 'nope'), null);
});

test('sequence numbers: markers round-trip, replays keep their number, the latest marker wins', () => {
  const m = { seq: 3, owner: 'a@b', event: 'claim', column: 'inProgress', note: 'x -- y' };
  assert.ok(!encodeMarker(m).slice(4, -3).includes('--'), 'no -- inside the HTML comment');
  assert.deepEqual(parseMarker(`text\n\n${encodeMarker(m)}`), m);
  assert.equal(latestMarker([{ body: encodeMarker({ seq: 1 }) }, { body: 'plain' }, { body: encodeMarker({ seq: 4 }) }]).seq, 4);
  const flow = { allocated: 2, ids: {} };
  assert.equal(allocateSeq(flow, 'testing:h1', 5), 6, 'next after the last applied anywhere');
  assert.equal(allocateSeq(flow, 'testing:h1', 9), 6, 'a replay keeps its number');
  assert.equal(allocateSeq(flow, null, 0), 7);
});

// The ticket's comments, and every comment ever posted on it.
const said = (f, n = 12) => f.gh().issues[n].comments;
const posted = (f, n = 12) => f.gh().calls.filter((c) => c.startsWith(`issue comment ${n} `)).length;
const WORKING = /^The factory is working on this ticket\. Its result comes here as a new comment\.$/m;
const IDLE = /^The factory is not working on this ticket now\.$/m;
const PR = 'https://github.com/acme/shop/pull/7';
const ready = (id = PR, body = '## Ready for review') => ({ type: 'verified', id, body });
const failed = (id = 'stop:1', body = 'The pipeline stopped: **unresolved**.') => ({ type: 'failed', id, body });
const claim = (id = 'claim:1') => ({ type: 'claim', id });
// One of the board's own steps, in the order they come.
const steps = (f, ...events) => events.map((e) => applyEvent(f.config, 'DEMO-1', e).status);
const story = (column, comments = [], more = {}) => ({ 12: { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column, parent: 10, comments, ...more } });

test('a whole run moves the card, shows one comment and posts two: that it works, and the result', () => {
  const f = fixture();
  try {
    const col = (n) => f.gh().issues[n].column;
    const apply = (type, id) => applyEvent(f.config, 'DEMO-1', { type, id });
    assert.equal(apply('claim', 'claim:1').status, 'applied');
    assert.equal(col(12), 'In Progress');
    assert.equal(col(10), 'In Progress', 'the epic follows its stories');
    assert.match(said(f)[0].body, WORKING);
    assert.equal(apply('testing', 'testing:h1').to, 'testing');
    assert.equal(col(10), 'Testing');
    const bug = apply('product-bug', 'bug:t1');
    assert.deepEqual([bug.from, bug.to], ['testing', 'inProgress']);
    assert.equal(apply('testing', 'testing:h2').to, 'testing');
    assert.deepEqual([said(f).length, posted(f)], [1, 1], 'progress is for the card and the log');
    // The review gate reads a card moved back as a reopen: the run goes on.
    f.edit((st) => (st.issues[12].column = 'In Progress'));
    apply('reopened', 'reopen:1');
    assert.match(said(f)[0].body, WORKING);
    apply('testing', 'testing:h3');
    const done = applyEvent(f.config, 'DEMO-1', ready());
    assert.equal(done.to, 'review');
    assert.equal(col(12), 'Pending Review');
    assert.equal(col(10), 'In Progress', 'DEMO-2 still waits in Backlog');

    const [only, ...more] = said(f);
    assert.deepEqual([more.length, posted(f)], [0, 2]);
    assert.match(only.body, /^## Ready for review/);
    const { seq, owner, event, column, id } = parseMarker(only.body);
    assert.deepEqual([seq, owner, event, column, id], [7, 'me@box', 'verified', 'review', PR]);
    assert.equal(done.commentUrl.endsWith(`-${only.id}`), true);
    assert.equal(readFlow(f.config, 'DEMO-1').applied, 7);
    assert.ok(flowDir(f.config).startsWith(fs.realpathSync(path.join(f.root, '.git'))) || flowDir(f.config).startsWith(path.join(f.root, '.git')), 'kept under the git common dir');
  } finally {
    f.cleanup();
  }
});

test('a claim edits what stands there into the working comment, and loses no answer and no check a person made', () => {
  const [q] = normalizeQuestions({ questions: [{ title: 'Which total?', options: ['The catalog price', 'The cached price'] }] });
  const stop = { id: 5, body: `${renderEscalationComment({ board: { columns: {} } }, { key: 'DEMO-1', questions: [q], result: { outcome: 'needs-decision' } }).replace('[ ] **B.', '[x] **B.')}\n${encodeMarker({ seq: 4, owner: 'me@box', event: 'failed', column: 'failed' })}` };
  const checked = { id: 5, body: `## Ready for review\n\n### Check by hand\n\n- [x] Print one\n- [ ] Scan one\n\n${encodeMarker({ seq: 4, owner: 'me@box', event: 'verified', column: 'review' })}` };
  const old = { id: 5, body: `Claimed by @me on \`box\`.\n\n${encodeMarker({ seq: 4, owner: 'me@box', event: 'claim', column: 'inProgress' })}` };
  for (const [column, comment, expected] of [['Failed', stop, WORKING], ['Pending Review', checked, /### Checked by hand before this change\n\n- Print one\n/], ['In Progress', old, WORKING]]) {
    const f = fixture({ issues: story(column, [comment], { body: 'Text.' }) });
    try {
      assert.equal(applyEvent(f.config, 'DEMO-1', { ...claim(), force: true }).status, 'applied');
      assert.deepEqual([said(f).map((c) => c.id), posted(f)], [[5], 0], column);
      assert.match(said(f)[0].body, WORKING);
      assert.match(said(f)[0].body, expected);
      assert.doesNotMatch(said(f)[0].body, /Scan one|\[x\]/);
      if (comment === stop) assert.match(extractDecisions(f.gh().issues[12].body), /B\. The cached price \(ticked, not confirmed with Resolved\)/);
      // What a person checked by hand is still there with the next result, whose own list starts unticked.
      steps(f, ready(PR, '## Ready for review\n\n### Check by hand\n\n- [ ] Print one'));
      if (comment === checked) assert.match(said(f)[0].body, /- \[ \] Print one\n\n### Checked by hand before this change\n\n- Print one\n/);
    } finally {
      f.cleanup();
    }
  }
});

// One stop with one question, answered by a person in the tracker.
const [WHICH] = normalizeQuestions({ questions: [{ title: 'Which total?', options: ['The catalog price', 'The cached price'] }] });
const asking = (id = 'stop:1') => failed(id, renderEscalationComment({ board: { columns: {} } }, { key: 'DEMO-1', questions: [WHICH], result: { outcome: 'needs-decision' } }));
const edit = (f, id, change) => f.edit((st) => {
  const c = st.issues[12].comments.find((x) => x.id === id);
  c.body = change(c.body);
});
const tick = (body, ...boxes) => boxes.reduce((b, box) => b.replace(`[ ] **${box}`, `[x] **${box}`), body);

test('what Resolved confirmed is a person\'s: a claim and a result never change it', () => {
  const f = fixture({ issues: story('Testing', [], { body: 'Text.' }) });
  const text = () => f.gh().issues[12].body;
  try {
    // Other needs a reply: the first Resolved is answered, the second one counts.
    steps(f, asking());
    const [{ id }] = said(f);
    edit(f, id, (b) => tick(b, 'Other', 'Resolved'));
    assert.equal(resolveCheck(f.config, 12, { actor: 'dana' }).status, 'incomplete');
    f.edit((st) => st.issues[12].comments.push({ id: 90, author: 'dana', body: 'Q1: blue, like the logo' }));
    edit(f, id, (b) => tick(b, 'Resolved'));
    assert.equal(resolveCheck(f.config, 12, { actor: 'dana' }).status, 'resolved');
    let confirmed = text();
    assert.match(confirmed, /\(resolved by @dana,[^]*Other: blue, like the logo/);
    steps(f, claim(), ready());
    assert.equal(text(), confirmed);
    assert.deepEqual(said(f).map((c) => c.id).slice(0, -1), [90], 'the stop and the reply under it are gone');
    // They narrow their answer in the ticket itself.
    f.edit((st) => (st.issues[12].column = 'Testing'));
    steps(f, asking('stop:2'));
    edit(f, said(f).at(-1).id, (b) => tick(b, 'B.', 'Resolved'));
    resolveCheck(f.config, 12, { actor: 'dana' });
    f.edit((st) => (st.issues[12].body = st.issues[12].body.replace('B. The cached price', 'B. The cached price, but only for members')));
    confirmed = text();
    steps(f, claim('claim:2'), ready('https://github.com/acme/shop/pull/8'));
    assert.equal(text(), confirmed);
  } finally {
    f.cleanup();
  }
});

test('how a browser or an editor stores a tick is not writing in the comment; a changed word is', () => {
  for (const [change, left] of [
    [(b) => b.replace(/\n/g, '\r\n'), 1],
    [(b) => b.replace(/\n/g, '  \n').replace('\n  \n', '\n\n\n\n'), 1],
    [(b) => b.replace(/^- \[/gm, '* ['), 1],
    [(b) => b.replace('The cached price', 'The cached prices'), 2],
  ]) {
    const f = fixture({ issues: story('Testing', [], { body: 'Text.' }) });
    try {
      steps(f, asking());
      edit(f, said(f)[0].id, (b) => change(tick(b, 'B.', 'Resolved')));
      assert.equal(resolveCheck(f.config, 12, { actor: 'dana' }).status, 'resolved', String(change));
      steps(f, claim(), ready());
      assert.equal(said(f).length, left, String(change));
      assert.match(said(f).at(-1).body, /^## Ready for review/);
    } finally {
      f.cleanup();
    }
  }
});

test('a result is decided on the ticket as it is once its text is written', () => {
  const during = (change) => {
    const f = fixture();
    try {
      steps(f, claim());
      let written = 0;
      const { status } = applyEvent(f.config, 'DEMO-1', { type: 'failed', id: 'stop:1', body: () => (written++, f.edit(change), 'The pipeline stopped.') });
      return { status, written, column: f.gh().issues[12].column, texts: said(f).map((c) => c.body.split('\n')[0]) };
    } finally {
      f.cleanup();
    }
  };
  assert.deepEqual(during((st) => (st.issues[12].column = 'Done')), { status: 'applied', written: 1, column: 'Done', texts: ['The factory is not working on this ticket now.'] });
  const other = { id: 90, body: `Another machine works.\n\n${encodeMarker({ seq: 9, owner: 'other@far', event: 'claim', column: 'inProgress' })}` };
  assert.deepEqual(during((st) => (st.issues[12].comments = [other])), { status: 'not-owner', written: 1, column: 'In Progress', texts: ['Another machine works.'] });
});

test('a stop whose findings leave a code block open is known by its marker: said once, and it can be answered', () => {
  const f = fixture({ issues: story('Testing', [], { body: 'Text.' }) });
  try {
    const findings = ['The change drops this block:\n```ts\nconst total = 1;', { file: 'a.ts', issue: '```\nnever closed' }];
    const stop = failed('stop:1', renderEscalationComment({ board: { columns: {} } }, { key: 'DEMO-1', questions: [WHICH], result: { outcome: 'needs-decision', reason: 'it says\n```\nx', findings } }));
    assert.deepEqual(steps(f, claim('claim:0'), stop, stop), ['applied', 'applied', 'said']);
    assert.equal(said(f).length, 1);
    edit(f, said(f)[0].id, (b) => tick(b, 'B.', 'Resolved'));
    assert.equal(resolveCheck(f.config, 12, { actor: 'dana' }).status, 'resolved');
    // A person's own open block above the marker hides it as little.
    edit(f, said(f)[0].id, (b) => b.replace('The pipeline stopped', '```\nlog\n\nThe pipeline stopped'));
    assert.equal(applyEvent(f.config, 'DEMO-1', stop).status, 'said');
  } finally {
    f.cleanup();
  }
});

test('a stop gets the label it is missing when it is said again, unless somebody answered it', () => {
  const f = fixture();
  try {
    f.edit((st) => (st.refusedLabels = 9));
    const first = applyEvent(f.config, 'DEMO-1', asking());
    assert.deepEqual([first.status, first.isUnlabelled], ['applied', true]);
    const again = applyEvent(f.config, 'DEMO-1', asking());
    assert.deepEqual([again.status, again.isUnlabelled], ['said', true]);
    f.edit((st) => (st.refusedLabels = 0));
    assert.deepEqual([applyEvent(f.config, 'DEMO-1', asking()).isUnlabelled, f.gh().issues[12].labels], [undefined, ['story', 'needs-human']]);
    edit(f, said(f)[0].id, (b) => tick(b, 'Resolved'));
    f.edit((st) => (st.issues[12].labels = ['story']));
    steps(f, asking());
    assert.deepEqual(f.gh().issues[12].labels, ['story']);
  } finally {
    f.cleanup();
  }
});

test('a result is said once: again for the same pull request only after something else was said', () => {
  const f = fixture();
  try {
    assert.deepEqual(steps(f, claim(), ready(), ready()), ['applied', 'applied', 'said']);
    assert.equal(posted(f), 2);
    // The PR checked again stops, its owner answers, and the same code is delivered again.
    const stop = failed('stop:1', 'The pipeline stopped.\n\n- [ ] **Resolved**');
    assert.deepEqual(steps(f, stop), ['applied']);
    f.edit((st) => {
      Object.assign(st.issues[12], { column: 'Ready', labels: ['story', 'escalation-resolved'] });
      st.issues[12].comments[0].body = st.issues[12].comments[0].body.replace('[ ]', '[x]');
    });
    assert.deepEqual(steps(f, stop), ['said'], 'the same stop, after the person answered it: silence');
    assert.equal(f.gh().issues[12].column, 'Ready');
    assert.deepEqual(steps(f, claim('claim:2'), ready()), ['applied', 'applied']);
    assert.equal(posted(f), 4);
    assert.match(said(f).at(-1).body, /^## Ready for review/);
  } finally {
    f.cleanup();
  }
});

test('a ready comment of an engine from before the ids is known by its pull request, and brought up to date without a new one', () => {
  const at = '2026-11-01T00:00:00Z';
  const f = fixture({ issues: story('Pending Review', [{ id: 4, body: `Claimed by @me.\n\n${encodeMarker({ seq: 1, owner: 'me@box', event: 'claim', column: 'inProgress' })}` }, { id: 5, body: `## Ready for review\n\nPull request: ${PR}\n\n_Pending: the video._\n\nAnn: page two is cut off!\n\n${encodeMarker({ seq: 2, owner: 'me@box', event: 'verified', column: 'review', at })}` }]) });
  try {
    assert.deepEqual(steps(f, ready(PR, 'The video is there.')), ['said']);
    const [only, ...more] = said(f);
    assert.deepEqual([more.length, posted(f), only.id], [0, 0, 5]);
    assert.match(only.body, /^The video is there\./);
    // Nobody can tell what a person typed into such a comment, so the log has all of it.
    assert.match(fs.readFileSync(path.join(flowDir(f.config), 'DEMO-1.removed.jsonl'), 'utf8'), /Ann: page two is cut off!/);
    assert.deepEqual([parseMarker(only.body).id, parseMarker(only.body).at], [PR, at]);
    assert.deepEqual(steps(f, ready('https://github.com/acme/shop/pull/8')), ['applied'], 'another pull request is another result');
  } finally {
    f.cleanup();
  }
});

// A run can die after any write. The same event later finishes what it left, and says it exactly once.
test('a run that dies between two writes: the same event later finishes the rest', () => {
  for (const [event, label] of [[ready(), 'ready'], [failed(), 'stop']]) {
    // The writes of an outcome on the ticket: the card, the label (a stop's), the comment, the comment it overtakes.
    for (const [at, isDone, again] of [['project item-edit', true, 'applied'], ['issue edit', true, 'applied'], ['issue comment', true, 'said'], ['api -X DELETE', false, 'said'], ['api -X DELETE', true, 'said']]) {
      if (label === 'ready' && at === 'issue edit') continue;
      const f = fixture();
      const file = path.join(flowDir(f.config), 'DEMO-1.json');
      try {
        steps(f, claim());
        const flow = fs.readFileSync(file);
        f.edit((st) => (st.dies = { at, isDone }));
        try {
          steps(f, event);
        } catch {
          // Only the process that dies would not go on from here.
        }
        fs.writeFileSync(file, flow);
        f.edit((st) => {
          assert.equal(st.isDead, true, `${label}: ${at}`);
          delete st.dies;
          delete st.isDead;
        });
        assert.deepEqual(steps(f, event), [again], `${label}: ${at}`);
        assert.equal(posted(f), 2, `${label}: ${at}: heard once`);
        assert.deepEqual(said(f).map((c) => parseMarker(c.body).event), [event.type]);
        assert.equal(f.gh().issues[12].column, label === 'ready' ? 'Pending Review' : 'Failed');
        assert.equal(f.gh().issues[12].labels.includes('needs-human'), label === 'stop');
        assert.ok(fs.readFileSync(path.join(flowDir(f.config), 'DEMO-1.removed.jsonl'), 'utf8').includes('is working on this ticket'));
      } finally {
        f.cleanup();
      }
    }
  }
});

test('a person who drags the card while the factory works still hears the result, and that is no reopen', () => {
  const gate = (f) => {
    const lanes = Object.fromEntries(Object.entries(COLUMNS).map(([lane, name]) => [name, lane]));
    const { column, title, labels } = f.gh().issues[12];
    const read = (fn) => (n) => fn(f.gh().issues[n].comments);
    return syncGate({ ...f.config, implement: { reviewGate: {} } }, { gh: () => ({ status: 1, stdout: '', stderr: 'no pull requests here' }), items: [{ key: 'BUG-1', number: 12, url: 'u', title, labels, column: lanes[column], state: 'OPEN', severity: 'Low' }], markerOf: read(latestMarker), commentsOf: read((c) => c), metricsConfig: f.config }).reopens;
  };
  for (const column of [...Object.values(COLUMNS), null]) {
    for (const event of [ready(), failed()]) {
      const f = fixture();
      try {
        steps(f, claim());
        f.edit((st) => (st.issues[12].column = column));
        assert.deepEqual(steps(f, event), ['applied'], `${event.type} in ${column}`);
        const [only, ...more] = said(f);
        const after = f.gh().issues[12];
        assert.equal(more.length, 0);
        assert.equal(COLUMNS[parseMarker(only.body).column] ?? null, after.column, `${event.type} in ${column}: the marker names the lane the card is in`);
        assert.deepEqual(gate(f), [], `${event.type} in ${column}`);
        if (column !== 'Done') continue;
        // Nobody needs a ping about a ticket that is done.
        assert.equal(posted(f), 1);
        assert.match(only.body, event.type === 'verified' ? /^## Ready for review/ : IDLE);
        assert.ok(!after.labels.includes('needs-human'));
      } finally {
        f.cleanup();
      }
    }
  }
});

test('stale and replayed events are ignored', () => {
  const f = fixture();
  try {
    assert.deepEqual(steps(f, claim(), { type: 'testing', id: 'testing:h1' }, { type: 'testing', id: 'testing:h1' }), ['applied', 'applied', 'stale']);

    // An event numbered before another machine's later event (seen in the card's marker) is stale.
    const flow = readFlow(f.config, 'DEMO-1');
    saveFlow(f.config, 'DEMO-1', { ids: { ...flow.ids, 'bug:old': 3 } });
    f.edit((s) => s.issues[12].comments.push({ id: 7, body: encodeMarker({ seq: 6, owner: 'me@box', event: 'testing', column: 'testing' }) }));
    const old = applyEvent(f.config, 'DEMO-1', { type: 'product-bug', id: 'bug:old' });
    assert.deepEqual([old.status, old.seq, old.last], ['stale', 3, 6]);
    assert.equal(f.gh().issues[12].column, 'Testing');
    // A new event is numbered after the remote marker.
    assert.equal(applyEvent(f.config, 'DEMO-1', ready('pr:1')).seq, 7);
    // An event the table does not allow from the current lane changes nothing.
    assert.equal(applyEvent(f.config, 'DEMO-1', { type: 'testing', id: 'testing:h9' }).status, 'not-allowed');
    assert.equal(f.gh().issues[12].column, 'Pending Review');
    // A story that failed in one run and is verified by a later one leaves Failed for Pending Review.
    // Review -> Failed is allowed: a PR check that ends with a question for the ticket's owner (council C6).
    assert.equal(applyEvent(f.config, 'DEMO-1', failed()).to, 'failed');
    const later = applyEvent(f.config, 'DEMO-1', ready('pr:2'));
    assert.equal(later.status, 'applied');
    assert.equal(f.gh().issues[12].column, 'Pending Review');
  } finally {
    f.cleanup();
  }
});

test("a card another machine holds is not claimed without --force, and that machine's events then stop applying", () => {
  const held = { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column: 'Testing', parent: 10, comments: [{ id: 1, body: `Claimed\n\n${encodeMarker({ seq: 4, owner: 'other@far', event: 'testing', column: 'testing' })}` }] };
  const f = fixture({ issues: { 12: held } });
  try {
    const refused = applyEvent(f.config, 'DEMO-1', claim('claim:a'));
    assert.deepEqual([refused.status, refused.owner], ['refused', 'other@far']);
    assert.deepEqual(steps(f, ready(), failed()), ['not-owner', 'not-owner'], 'a machine that never claimed it');
    assert.equal(f.gh().issues[12].column, 'Testing');

    const notTaken = applyEvent(f.config, 'DEMO-1', { ...claim('claim:f'), force: true });
    assert.equal(notTaken.status, 'refused', '--force alone does not take a card another machine holds');
    const forced = applyEvent(f.config, 'DEMO-1', { ...claim('claim:b'), takeover: true });
    assert.deepEqual([forced.status, forced.from, forced.to], ['applied', 'testing', 'inProgress']);
    assert.equal(parseMarker(f.gh().issues[12].comments.at(-1).body).owner, 'me@box');
    // The rest of its run; a claim taken over later is still one it had.
    assert.deepEqual(steps(f, { type: 'testing', id: 'testing:mine' }), ['applied']);
    // The other machine (a later event of its own) is now the one locked out.
    process.env.PIPELINE_BOARD_OWNER = 'other@far';
    assert.equal(applyEvent(f.config, 'DEMO-1', { type: 'testing', id: 'testing:late' }).status, 'not-owner');
    // So is this one, in every lane, once the other takes its claim over.
    process.env.PIPELINE_BOARD_OWNER = 'me@box';
    f.edit((s) => (s.issues[12].comments = [{ id: 9, body: `Claimed\n\n${encodeMarker({ seq: 9, owner: 'other@far', event: 'claim', column: 'inProgress' })}` }]));
    for (const column of Object.values(COLUMNS)) {
      f.edit((s) => (s.issues[12].column = column));
      assert.deepEqual(steps(f, ready(), failed(), { type: 'idle' }), Array(3).fill('not-owner'), column);
    }
    assert.deepEqual([said(f).map((c) => c.id), f.gh().issues[12].column], [[9], 'Done']);
  } finally {
    process.env.PIPELINE_BOARD_OWNER = 'me@box';
    f.cleanup();
  }
});

test('a failed story goes to Failed with the comment and the needs-human label', () => {
  const f = fixture();
  try {
    steps(f, claim());
    f.edit((st) => st.issues[12].labels.push('escalation-resolved'));
    assert.equal(applyEvent(f.config, 'DEMO-1', failed()).to, 'failed');
    const it = f.gh().issues[12];
    assert.equal(it.column, 'Failed');
    assert.deepEqual(it.labels, ['story', 'needs-human'], 'a new stop is never answered already');
    assert.match(it.comments.at(-1).body, /unresolved/);
    // DEMO-2 sits in Backlog, which cannot move on its own: the epic shows Failed.
    assert.equal(f.gh().issues[10].column, 'Failed');
  } finally {
    f.cleanup();
  }
});

test("an epic's lane follows its stories with the new lanes' precedence", async () => {
  const { epicColumn } = await import('../lib/board.mjs');
  assert.equal(epicColumn([]), 'backlog');
  assert.equal(epicColumn(['done', 'done']), 'done');
  assert.equal(epicColumn(['review', 'done']), 'review');
  assert.equal(epicColumn(['inProgress', 'testing', 'failed']), 'inProgress');
  assert.equal(epicColumn(['testing', 'failed', 'ready']), 'testing');
  assert.equal(epicColumn(['failed', 'backlog', 'done']), 'failed');
  assert.equal(epicColumn(['failed', 'ready']), 'ready', 'a ready story can still move');
  assert.equal(epicColumn(['ready', 'backlog']), 'ready');
  assert.equal(epicColumn(['review', 'backlog']), 'inProgress', 'partly delivered');
  assert.equal(epicColumn(['backlog', null]), 'backlog');
});

test('board sync moves closed stories to Done, records their late outcome and syncs the epic', () => {
  const f = fixture({ issues: { 13: { title: 'DEMO-2: Second', labels: ['story'], item: 'I13', column: 'Testing', state: 'CLOSED', parent: 10, comments: [] }, 12: { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column: 'Done', state: 'CLOSED', parent: 10, comments: [] } } });
  try {
    fs.mkdirSync(path.join(f.root, '.factory/state/implement'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/state/implement/DEMO-2.json'), JSON.stringify({ key: 'DEMO-2', branch: 'feat/demo-2', decisionId: 'd-1' }));
    const r = syncBoard(f.config, { listStories: () => [] });
    assert.deepEqual(r.done, ['DEMO-2']);
    assert.deepEqual(r.outcomes, ['DEMO-2']);
    assert.equal(f.gh().issues[13].column, 'Done');
    assert.equal(f.gh().issues[10].column, 'Done');
    const late = fs.readFileSync(path.join(f.root, '.factory/metrics/decision-outcomes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(late[0].type, 'late');
    assert.equal(late[0].story ?? late[0].key, 'DEMO-2');
    const evidence = parseEpicEvidence(f.gh().issues[10].comments[0].body);
    assert.equal(evidence.stories['DEMO-2'].status, 'done');
    // A second sync finds nothing to do.
    assert.deepEqual(syncBoard(f.config, { listStories: () => [] }).done, []);
  } finally {
    f.cleanup();
  }
});

// Dogfood C2: BUG-16's group PR #49 was auto-merged, but its late outcome said "PR not merged": the lookup only
// searched PRs whose head is the story's own branch.
test('a ticket delivered in a group PR gets that PR\'s merge in its late outcome', () => {
  const f = fixture({
    issues: { 13: { title: 'DEMO-2: Second', labels: ['story'], item: 'I13', column: 'Pending Review', state: 'CLOSED', parent: 10, comments: [] } },
    prs: [{ head: 'bugfix/demo/group-a', number: 49, state: 'MERGED', url: 'https://github.com/acme/shop/pull/49', commits: [] }],
  });
  try {
    fs.mkdirSync(path.join(f.root, '.factory/state/implement'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/state/implement/DEMO-2.json'), JSON.stringify({ key: 'DEMO-2', branch: 'feat/demo-2', base: 'bugfix/demo/group-a', decisionId: 'd-1' }));
    syncBoard(f.config, { listStories: () => [] });
    const late = fs.readFileSync(path.join(f.root, '.factory/metrics/decision-outcomes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).find((r) => r.type === 'late');
    assert.equal(late.pr, 'https://github.com/acme/shop/pull/49');
    assert.equal(late.prMerged ?? late.pr_merged, true);
  } finally {
    f.cleanup();
  }
});

test('the epic keeps one evidence comment, edited in place, with a section per story and the epic PR', () => {
  const f = fixture();
  try {
    upsertEpicEvidence(f.config, { storyNumber: 12, key: 'DEMO-1', story: { status: 'review', pr: 'https://github.com/acme/shop/pull/5', video: 'https://v/1.webm', apiEvidence: 'https://github.com/acme/shop/issues/12#issuecomment-9' } });
    upsertEpicEvidence(f.config, { storyNumber: 13, key: 'DEMO-2', story: { status: 'failed', branch: 'feat/demo-2' } });
    upsertEpicEvidence(f.config, { epicNumber: 10, epic: { pr: 'https://github.com/acme/shop/pull/9', video: 'https://v/epic.webm' } });
    upsertEpicEvidence(f.config, { storyNumber: 12, key: 'DEMO-1', story: { status: 'done' } });
    const comments = f.gh().issues[10].comments;
    assert.equal(comments.length, 1, 'one rolling comment');
    const body = comments[0].body;
    assert.match(body, /\*\*Epic delivery:\*\* \[pull request\]\(https:\/\/github\.com\/acme\/shop\/pull\/9\) · \[video\]\(https:\/\/v\/epic\.webm\)/);
    assert.match(body, /### DEMO-1 \(#12\): Done\n\n- PR: https:\/\/github\.com\/acme\/shop\/pull\/5\n- Feature video: https:\/\/v\/1\.webm/, 'a status update keeps the links');
    assert.doesNotMatch(body.split('<!--')[0], /issuecomment/, 'a comment of the factory goes with the next result: nothing links to it');
    assert.match(body, /### DEMO-2 \(#13\): Failed\n\n- Branch: `feat\/demo-2`/);
  } finally {
    f.cleanup();
  }
});

test('the epic evidence comment shrinks to one line per story over the size limit', () => {
  let data = { epic: {}, stories: {} };
  for (let i = 1; i <= 40; i++) data = mergeEpicEvidence(data, { key: `X-${i}`, story: { status: 'review', pr: `https://github.com/a/b/pull/${i}`, screenshots: Array.from({ length: 10 }, (_, j) => `https://img/${i}/${j}.png`) } });
  const config = { board: { columns: COLUMNS } };
  const full = renderEpicEvidence(config, data);
  const small = renderEpicEvidence(config, data, { maxChars: 8000 });
  assert.ok(full.includes('Screenshots:'));
  assert.ok(!small.includes('Screenshots:'));
  assert.match(small, /- \*\*X-40\*\*: Pending Review · \[PR\]\(https:\/\/github\.com\/a\/b\/pull\/40\)/);
  assert.equal(Object.keys(parseEpicEvidence(small).stories).length, 40, 'the data survives the compact form');
});

test('interactive sessions: story-start claims, the stop hook moves the card to Testing, back, to Testing and to Pending Review, and says nothing', () => {
  // The engine's board defaults name no repository: the checkout says which board is its own.
  const f = fixture({ origin: 'https://github.com/acme/shop.git' });
  try {
    fs.mkdirSync(path.join(f.root, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
    seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
    const env = { ...process.env, ...f.env, PIPELINE_ROOT: f.root, PIPELINE_HEADLESS: '' };
    const cli = (args, extra = {}) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: f.root, env: { ...env, ...extra }, input: '{}', encoding: 'utf8' });
    const stateFile = path.join(f.root, '.factory/state/stories/DEMO-1.json');
    const setState = (patch) => {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      fs.writeFileSync(stateFile, JSON.stringify({ ...s, ...patch, review: { ...s.review, ...patch.review }, automation: { ...s.automation, ...patch.automation } }));
    };
    const col = () => f.gh().issues[12].column;

    const start = cli(['hook', 'story-start', 'DEMO-1']);
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /DEMO-1 \(#12\) moved to In Progress/);
    fs.writeFileSync(path.join(f.root, '.factory/state/active-story'), 'DEMO-1\n');

    setState({ done: { hash: 'h1' }, review: { lastVerdict: 'APPROVED', approvedHash: 'h1' }, automation: { status: 'starting', workingHash: 'h1' } });
    cli(['hook', 'stop']);
    assert.equal(col(), 'Testing');
    cli(['hook', 'stop']);
    assert.equal(readFlow(f.config, 'DEMO-1').applied, 2, 'a repeated stop reports nothing new');

    setState({ automation: { status: 'product-bug', bugs: [{ case: 'TC-DEMO-1-01', actual: '500' }], finishedAt: 't1' } });
    cli(['hook', 'stop']);
    assert.equal(col(), 'In Progress');

    setState({ review: { approvedHash: 'h2' }, automation: { status: 'starting', workingHash: 'h2' } });
    cli(['hook', 'stop']);
    assert.equal(col(), 'Testing');

    // Headless runs report from the runner, so the hooks leave the card alone.
    setState({ automation: { status: 'verified', verifiedHash: 'h2', requestedHash: null } });
    cli(['hook', 'stop'], { PIPELINE_HEADLESS: '1' });
    assert.equal(col(), 'Testing');
    cli(['hook', 'stop']);
    assert.equal(col(), 'Pending Review');
    assert.equal(parseEpicEvidence(f.gh().issues[10].comments[0].body).stories['DEMO-1'].status, 'review');
    // The person of the session has the result in front of them; the ticket is told with `board review`.
    assert.equal(posted(f), 1);
    assert.match(said(f)[0].body, IDLE);
    assert.equal(latestMarker(said(f)).column, 'review');
    assert.equal(cli(['review', 'DEMO-1']).status, 0);
    assert.match(said(f)[0].body, /^## Ready for review/);
    assert.deepEqual([said(f).length, posted(f)], [1, 2]);
  } finally {
    f.cleanup();
  }
});

test('the stop hook derives the events from the pipeline state in order', () => {
  assert.deepEqual(eventsForState({ review: {}, automation: { status: 'idle' } }), []);
  assert.deepEqual(eventsForState({ review: { lastVerdict: 'APPROVED', approvedHash: 'h' }, automation: { status: 'running', workingHash: 'h' } }).map((e) => e.id), ['testing:h']);
  assert.deepEqual(eventsForState({ review: { lastVerdict: 'APPROVED', approvedHash: 'h2' }, automation: { status: 'starting', workingHash: 'h2', bugs: ['b'], finishedAt: 't' } }).map((e) => e.id), ['bug:t', 'testing:h2'], 'the bug, then the fix under test');
  assert.deepEqual(eventsForState({ done: { hash: 'h' }, review: {}, automation: { status: 'verified', verifiedHash: 'h' } }).map((e) => e.type), ['verified']);
  assert.deepEqual(eventsForState({ done: null, review: {}, automation: { status: 'verified', verifiedHash: 'h' } }), [], 'not before the line of work is done');
});

test('board pick is gone', () => {
  const r = spawnSync(process.execPath, [BOARD_CLI, 'pick', '--once'], { encoding: 'utf8', env: { ...process.env, PIPELINE_BOARD: '0' } });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /`board pick` was removed[\s\S]*implement run <KEY>/);
  assert.doesNotMatch(spawnSync(process.execPath, [BOARD_CLI, 'help'], { encoding: 'utf8' }).stdout, /^\s+pick /m);
});

test('implement run skips stories another machine holds (and stories stacked on them) and fails the unfinished ones', () => {
  const stories = [{ key: 'A-1', deps: [] }, { key: 'A-2', deps: ['A-1'] }, { key: 'A-3', deps: [] }, { key: 'A-4', deps: [], skip: 'already implemented' }];
  const claims = new Map([['A-1', { key: 'A-1', status: 'refused', owner: 'x@y', from: 'testing' }], ['A-3', { key: 'A-3', status: 'applied' }]]);
  assert.deepEqual(skipRefused(stories, claims), ['A-1', 'A-2']);
  assert.match(stories[0].skip, /claimed by x@y/);
  assert.match(stories[1].skip, /blocker A-1/);
  assert.equal(stories[1].waitsFor, 'A-1');
  assert.equal(stories[2].skip, undefined);
  // A run resumed at its CI wait goes on also where an earlier engine moved the card to review already, not where another
  // machine holds it.
  const resumed = [{ key: 'A-1', deps: [], ciResume: 'u' }, { key: 'A-3', deps: [], ciResume: 'u' }];
  assert.deepEqual(skipRefused(resumed, new Map([['A-1', claims.get('A-1')], ['A-3', { key: 'A-3', status: 'not-allowed', from: 'review' }]])), ['A-1']);
  // A ticket in a status that belongs to people is built only for the person who named it, and so is what builds on it.
  const handsOff = () => [{ key: 'A-1', deps: [] }, { key: 'A-2', deps: ['A-1'] }, { key: 'A-3', deps: [] }];
  const people = new Map([['A-1', { key: 'A-1', status: 'hands-off' }], ['A-3', { key: 'A-3', status: 'hands-off' }]]);
  const along = handsOff();
  assert.deepEqual(skipRefused(along, people, { named: ['A-3'] }), ['A-1', 'A-2']);
  assert.match(along[0].skip, /a status that belongs to people/);
  assert.deepEqual(skipRefused(handsOff(), people), [], 'every ticket was named');
  // One that is merged here already, and that another machine has taken, is that one's.
  const merged = [{ key: 'A-1', deps: [], skip: 'done in a previous run', doneBefore: true }, { key: 'A-3', deps: [], skip: 'done in a previous run', doneBefore: true }];
  assert.deepEqual(skipRefused(merged, new Map([['A-1', claims.get('A-1')], ['A-3', { key: 'A-3', status: 'not-allowed', from: 'review' }]])), ['A-1']);
  assert.deepEqual(merged.map((m) => m.doneBefore), [false, true]);
  const results = [
    { key: 'A-1', outcome: 'skipped', reason: 'claimed by x@y on the board' },
    { key: 'A-2', outcome: 'skipped', reason: 'blocker A-5 ended unresolved', waitsFor: 'A-5' },
    { key: 'A-3', outcome: 'done', pr: 'u' },
    { key: 'A-4', outcome: 'done', pr: null },
    { key: 'A-5', outcome: 'unresolved' },
  ];
  assert.deepEqual(failedResults(results, { pr: true }).map((r) => r.key), ['A-4', 'A-5']);
  assert.deepEqual(failedResults(results, { pr: false }).map((r) => r.key), ['A-5']);
});

test('the feature video comes from the PR demo video section; notes without a recording are not videos', () => {
  const section = (inner) => `Intro\n\n<!-- pr-demo-video:start -->\n## Demo video\n\n${inner}\n\n<sub>Updated by \`.github/workflows/pr-demo-video.yml\` on every push; edits inside this section are overwritten.</sub>\n<!-- pr-demo-video:end -->\n\nCloses #12`;
  const url = 'https://github.com/acme/shop/blob/pr-videos/pr-7/cart.webm';
  const v = videoFromPrBody(section(`Recorded on the test stack.\n\n### ✅ Cart\n\n[![Cart](https://github.com/acme/shop/blob/pr-videos/pr-7/cart.gif?raw=true)](${url})\n\n[Full video (WebM)](${url}) · \`cart.webm\``));
  assert.equal(v.url, url);
  assert.match(v.markdown, /### ✅ Cart/);
  assert.doesNotMatch(v.markdown, /## Demo video|Updated by/);
  assert.equal(videoFromPrBody(section('No frontend changes; no video recorded (commit abc1234).')), null);
  assert.equal(videoFromPrBody('no section here'), null);
  assert.equal(videoFromPrBody(null), null);
});

// Jira shows a collapsed block in full: one ticket got a 64,000-character comment, almost all of it evidence videos.
test('the ticket gets the headline demo; the evidence videos are counted and stay in the PR', () => {
  const video = (name, headline) => ({ title: name, file: 'a.spec.ts', ok: true, headline, video: `${name}.webm`, vtt: `${name}.vtt`, durationSec: 5 });
  const body = (videos) => `<!-- pr-demo-video:start -->\n${renderSection({ repo: 'acme/shop', branch: 'pr-videos', pr: 7, specs: ['a.spec.ts'], videos, footer: 'Recorded on a machine' })}\n<!-- pr-demo-video:end -->`;
  const v = videoFromPrBody(body([video('main', true), video('second', false), video('third', false)]));
  assert.match(v.markdown, /### ✅ main[^]*main\.webm[^]*\n2 more test videos are in the pull request\.$/);
  assert.doesNotMatch(v.markdown, /second|third|<details>|<sub>/);
  assert.match(v.url, /main\.webm$/);
  const none = videoFromPrBody(body([video('only', false)]));
  assert.match(none.markdown, /\n1 more test video is in the pull request\.$/);
  assert.match(none.url, /only\.webm$/, 'a PR with evidence videos only still has its video');
});

// Three tickets nobody asked for were filed in a shared Jira project.
test('a PR\'s follow-ups are listed with the command that files them, and filed at once only when the setting says so', () => {
  const pr = 'https://github.com/acme/shop/pull/7';
  const review = (settings) => {
    const inTesting = { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column: 'Testing', parent: 10, comments: [] };
    const f = fixture({ issues: { 12: inTesting }, origin: 'https://github.com/acme/shop.git', prs: [{ number: 7, url: pr, state: 'OPEN', headRefName: 'feat/demo-1', body: '## Check by hand\n\nThe factory could not check these.\n\n- [ ] Print one in TEST\n\n## Follow-ups (not in this PR)\n\n- Log levels (too noisy)\n' }] });
    try {
      seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
      fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board', ...settings } }));
      const board = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
      const titles = () => Object.values(f.gh().issues).map((x) => x.title).filter((x) => /^Follow-up/.test(x));
      const r = board('review', 'DEMO-1', '--pr', pr);
      assert.equal(r.status, 0, r.stderr);
      const atReview = titles();
      const filed = board('follow-ups', 'DEMO-1', '--pr', pr);
      return { comment: f.gh().issues[12].comments.map((c) => c.body).join('\n'), atReview, filed, after: titles() };
    } finally {
      f.cleanup();
    }
  };
  const ask = review({});
  assert.match(ask.comment, /- Log levels \(too noisy\)[^]*No ticket was filed for them\. To file them: `factory board follow-ups DEMO-1 --pr https:\/\/github\.com\/acme\/shop\/pull\/7`/);
  assert.match(ask.comment, /### Check by hand\n\nThe factory could not check these\.[^\n]*\n\n- \[ \] Print one in TEST\n/);
  assert.deepEqual(ask.atReview, []);
  assert.equal(ask.filed.status, 0, ask.filed.stderr);
  assert.deepEqual(ask.after, ['Follow-up: Log levels']);
  const always = review({ fileFollowUps: 'always' });
  assert.deepEqual(always.atReview, ['Follow-up: Log levels']);
  assert.match(always.comment, /Filed as tickets:/);
});

test('board link ties an open pull request to its ticket and says nothing there; a repository without a board is no ticket that was told', () => {
  const pr = { number: 7, url: PR, state: 'OPEN', headRefName: 'fix/demo-1', body: 'Implements DEMO-1.' };
  const f = fixture({ origin: 'https://github.com/acme/shop.git', issues: story('Testing'), prs: [pr] });
  const cli = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
  try {
    seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
    const none = cli('review', 'DEMO-1');
    fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
    const unknown = cli('review', 'DEMO-77');
    assert.deepEqual([notTold('DEMO-1', none), Object.keys(notTold('DEMO-77', unknown))], [{}, ['DEMO-77']], `${none.status} ${unknown.status}`);
    const r = cli('link', 'DEMO-1', '--pr', PR);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([f.gh().prs[0].body, posted(f)], ['Implements DEMO-1.\n\nCloses #12\n', 0]);
  } finally {
    f.cleanup();
  }
});

test('the ready comment holds the video and the reproduction there are; the one of a merged pull request asks for nothing', () => {
  const pr = 'https://github.com/acme/shop/pull/7';
  const url = 'https://github.com/acme/shop/blob/pr-videos/pr-7/cart.webm';
  const video = `<!-- pr-demo-video:start -->\n## Demo video\n\n[Full video (WebM)](${url})\n<!-- pr-demo-video:end -->\n\n`;
  const rest = '## Check by hand\n\n- [ ] Print one\n\n## Follow-ups (not in this PR)\n\n- Log levels (too noisy)\n';
  const inTesting = { title: 'DEMO-1: First', labels: ['story'], item: 'I12', column: 'Testing', parent: 10, comments: [] };
  const f = fixture({ issues: { 12: inTesting }, origin: 'https://github.com/acme/shop.git', prs: [{ number: 7, url: pr, state: 'OPEN', headRefName: 'fix/demo-1', body: rest }] });
  try {
    seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
    fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
    for (const args of [['checkout', '-qb', 'fix/demo-1'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x', '--allow-empty']]) spawnSync('git', ['-C', f.root, ...args]);
    const board = (...args) => {
      const r = spawnSync(process.execPath, [BOARD_CLI, ...args, '--pr', pr], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
      assert.equal(r.status, 0, r.stderr);
    };
    const said = () => {
      f.edit((s) => ((s.issues[12].column = 'Testing'), (s.issues[12].comments = [])));
      fs.rmSync(path.join(f.root, '.git/ai-pipeline/board/DEMO-1.json'), { force: true });
      board('review', 'DEMO-1');
      return f.gh().issues[12].comments.at(-1).body;
    };
    const plain = said();
    assert.match(plain, /^## Ready for review/);
    assert.match(plain, /There is no demo video of this change\./);
    assert.doesNotMatch(plain, /Reproduction|Pending/);

    const folder = path.join(f.root, '.factory/state/demo-videos/branch-fix-demo-1');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'DEMO-1.reproduction.md'), '### Reproduction\n\n1. Sign in.\n');
    f.edit((s) => (s.prs[0].body = video + rest));
    const full = said();
    assert.match(full, /cart\.webm/);
    assert.match(full, /### Reproduction\n\n1\. Sign in\./);
    assert.match(full, /- \[ \] Print one/);

    f.edit((s) => (s.prs[0].state = 'MERGED'));
    const merged = said();
    assert.match(merged, /^## Merged\n\nPull request: /);
    assert.match(merged, /- Log levels \(too noisy\)/);
    assert.doesNotMatch(merged, /Ready for review|Check by hand|Print one|To file them/);

    board('epic-pr', '10');
    assert.equal(parseEpicEvidence(f.gh().issues[10].comments.at(-1).body).epic.video, url);
  } finally {
    f.cleanup();
  }
});

test('board setup on a project other repositories share: only this repository\'s cards change; columns and views stay', () => {
  const f = fixture({
    issues: {
      20: { title: 'BUG-1: theirs, no lane', labels: ['story'], item: 'I20', column: null, repo: 'acme/other', comments: [] },
      21: { title: 'Epic: theirs', labels: ['epic'], item: 'I21', column: 'Done', repo: 'acme/other', comments: [] },
      22: { title: 'BUG-2: theirs, open', labels: ['story'], item: 'I22', column: 'Backlog', parent: 21, repo: 'acme/other', comments: [] },
      30: { title: 'DEMO-3: ours, no lane', labels: ['story'], item: 'I30', column: null, comments: [] },
    },
  });
  try {
    f.edit((s) => {
      delete s.options.Failed;
      s.views = [{ id: 'V1', name: 'Their view', filter: '' }];
    });
    const logs = [];
    setup(f.config, { log: (m) => logs.push(m), writeProjectNumber: () => {} });
    const after = f.gh();
    assert.deepEqual(after.mutations ?? [], [], 'no field, option or view mutation on a shared project');
    assert.equal(after.issues['20'].column, null, "another repository's column-less card is not placed");
    assert.equal(after.issues['21'].column, 'Done', "another repository's epic is not moved");
    assert.equal(after.issues['30'].column, 'Backlog', "this repository's column-less card gets a lane");
    assert.ok(logs.some((l) => /shared/.test(l)) && logs.some((l) => /missing columns: Failed/.test(l)), logs.join('\n'));
  } finally {
    f.cleanup();
  }
});

test('board setup --dry-run on a shared project: prints the changes it would make and makes none', () => {
  const f = fixture({
    issues: {
      21: { title: 'Epic: theirs', labels: ['epic'], item: 'I21', column: 'Done', repo: 'acme/other', comments: [] },
      22: { title: 'BUG-2: theirs, open', labels: ['story'], item: 'I22', column: null, parent: 21, repo: 'acme/other', comments: [] },
      30: { title: 'DEMO-3: ours, no lane', labels: ['story'], item: 'I30', column: null, comments: [] },
    },
  });
  try {
    const before = f.gh();
    const logs = [];
    setup(f.config, { log: (m) => logs.push(m), writeProjectNumber: () => {}, dryRun: true });
    const after = f.gh();
    assert.deepEqual(after.mutations ?? [], [], 'no field, option or view mutation');
    assert.deepEqual(after.writes ?? [], [], 'no repository change');
    assert.equal((after.linked ?? []).length, (before.linked ?? []).length, 'not linked');
    for (const n of ['21', '22', '30']) assert.equal(after.issues[n].column, before.issues[n].column, `#${n} untouched`);
    assert.ok(!after.calls.some((c) => /^(label create|project item-edit|project link|repo edit)/.test(c)), after.calls.join('\n'));
    const text = logs.join('\n');
    assert.match(text, /would enable issues/);
    assert.match(text, /would link project #1/);
    assert.match(text, /would put .*#30 .* in Backlog/);
    assert.doesNotMatch(text, /#22/, "another repository's card is not even proposed");
    assert.match(text, /dry run: \d+ change\(s\) above; none made/);
  } finally {
    f.cleanup();
  }
});


test('board sync on a shared project touches only this repository\'s cards: another repository\'s closed story stays where it is (dogfood step 5)', () => {
  const f = fixture({
    issues: {
      38: { title: 'BUG-16: theirs, closed', labels: ['story'], item: 'I38', column: 'Pending Review', state: 'CLOSED', parent: 64, repo: 'acme/other', comments: [] },
      64: { title: 'Epic: theirs', labels: ['epic'], item: 'I64', column: 'Pending Review', repo: 'acme/other', comments: [] },
      30: { title: 'DEMO-3: ours, closed', labels: ['story'], item: 'I30', column: 'Pending Review', state: 'CLOSED', comments: [] },
    },
  });
  try {
    const r = syncBoard(f.config, { listStories: () => [], gate: () => ({ reopens: [], regated: [], reopenedLabel: 'reopened' }) });
    const after = f.gh();
    assert.equal(after.issues['38'].column, 'Pending Review', "another repository's closed card is not moved");
    assert.equal(after.issues['64'].column, 'Pending Review', "another repository's epic is not moved");
    assert.equal(after.issues['30'].column, 'Done', "this repository's closed card moves to Done");
    assert.deepEqual(r.done, ['DEMO-3']);
    assert.ok(listItems(f.config).every((i) => i.repo === 'acme/shop'), 'listItems returns this repository only');
    assert.equal(listItems(f.config, { all: true }).filter((i) => i.repo === 'acme/other').length, 2, 'unless all is asked for');
  } finally {
    f.cleanup();
  }
});

test('a card claimed again out of Failed loses the needs-human label of the earlier failure (dogfood step 5)', () => {
  const f = fixture({ issues: { 12: { title: 'DEMO-1: First', labels: ['story', 'needs-human'], item: 'I12', column: 'Failed', parent: 10, comments: [] } } });
  try {
    const r = applyEvent(f.config, 'DEMO-1', { ...claim('claim:again'), force: true });
    assert.equal(r.status, 'applied');
    assert.equal(f.gh().issues['12'].column, 'In Progress');
    assert.deepEqual(f.gh().issues['12'].labels, ['story']);
  } finally {
    f.cleanup();
  }
});

// Council C3 (Sol 6): the gate's own merge closed the ticket, but the card stayed in Pending Review until another sync.
test('board sync moves a card to Done in the same sync when the gate\'s merge closed its issue', () => {
  const f = fixture({ issues: { 14: { title: 'DEMO-3: Third', labels: ['story'], item: 'I14', column: 'Pending Review', state: 'OPEN', parent: 10, comments: [] } } });
  try {
    const gate = () => {
      f.edit((st) => { st.issues[14].state = 'CLOSED'; });
      return { reopens: [], regated: ['https://github.com/acme/shop/pull/9'], reopenedLabel: 'reopened' };
    };
    const r = syncBoard(f.config, { listStories: () => [], gate });
    assert.deepEqual(r.done, ['DEMO-3']);
    assert.equal(f.gh().issues[14].column, 'Done');
  } finally {
    f.cleanup();
  }
});

// Council C6: a PR check that ends with a question for the ticket's owner moves a card in review to Failed.
test('an owner decision moves a card in review to Failed', async () => {
  const { nextLane } = await import('../lib/flow.mjs');
  assert.equal(nextLane('review', 'failed'), 'failed');
  assert.equal(nextLane('done', 'failed'), null);
});

// Council r1 (T1): board sync is what records a later bug ticket against the councils that passed the ticket it names.
test('board sync records a bug ticket that names a delivered ticket as a lower-weight miss of the councils that passed it, once', () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, '.factory/metrics'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: 't', stage: 'architectureReview', story: 'DEMO-1', round: 1, pass: true, members: [{ name: 'verifier', entry: 'sonnet', lens: 'all' }] })}\n`);
    fs.writeFileSync(path.join(f.root, 'demo-1.md'), '# DEMO-1: First\n');
    fs.writeFileSync(path.join(f.root, 'bug-9.md'), '# BUG-9: DEMO-1 shows the wrong total\n');
    const stories = () => [{ key: 'DEMO-1', file: 'demo-1.md' }, { key: 'BUG-9', file: 'bug-9.md' }];
    syncBoard(f.config, { listStories: stories });
    syncBoard(f.config, { listStories: stories });
    const misses = fs.readFileSync(path.join(f.root, '.factory/metrics/council-findings.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => r.kind === 'miss');
    assert.deepEqual(misses.map((m) => [m.story, m.stage, m.seat, m.source, m.finding, m.lowWeight]), [['DEMO-1', 'architectureReview', 'verifier', 'bug-ticket', 'BUG-9', true]]);
  } finally {
    f.cleanup();
  }
});

test('a forced run over an open owner review keeps needs-human, and resolve-check still finds the review', () => {
  const review = renderReviewComment({ key: 'DEMO-1', kind: 'story-review', intro: ['Review the story.'], questions: normalizeQuestions({ questions: [{ title: 'The story', options: ['Approve', 'Reject'] }] }) });
  const f = fixture({ issues: story('Failed', [{ id: 5, body: review }], { labels: ['story', 'needs-human'], body: upsertDecisions('Text.', { round: 1, at: 't', answers: [], note: 'x' }) }) });
  try {
    assert.deepEqual(steps(f, claim(), ready()), ['applied', 'applied']);
    assert.deepEqual(f.gh().issues[12].labels, ['story', 'needs-human']);
    assert.equal(said(f)[0].body, review, 'never touched');
    assert.equal(resolveCheck(f.config, 12, {}).status, 'not-ticked');
    f.edit((st) => (st.issues[12].comments[0].body = review.replace('[ ] **A.', '[x] **A.').replace('[ ] **Resolved', '[x] **Resolved')));
    const applied = [];
    const reviews = { 'story-review': (_config, { answers }) => (applied.push(answers[0].choice), { outcome: 'approved', note: 'approved.' }) };
    assert.equal(resolveCheck(f.config, 12, { reviews }).status, 'resolved');
    // The label a sync adds for another reason does not apply the approved review again.
    f.edit((st) => st.issues[12].labels.push('escalation-resolved'));
    const before = f.gh().issues[12].body;
    assert.equal(resolveCheck(f.config, 12, { viaLabel: true, reviews }).status, 'already-resolved');
    assert.deepEqual([applied, f.gh().issues[12].body], [['A'], before]);
  } finally {
    f.cleanup();
  }
});

test('a comment a person wrote in is left to them: the next one stands beside it', () => {
  const f = fixture();
  try {
    steps(f, claim());
    f.edit((st) => (st.issues[12].comments[0].body = `Ann takes the design.\n\n${st.issues[12].comments[0].body}`));
    assert.deepEqual(steps(f, ready(), claim('claim:2'), { type: 'idle' }), ['applied', 'not-allowed', 'applied'], 'a claim of a delivered ticket needs --force');
    const [theirs, ours, ...more] = said(f);
    assert.match(theirs.body, /^Ann takes the design\.\n\nThe factory is working/);
    assert.match(ours.body, /^## Ready for review/);
    assert.equal(more.length, 0);
    // Neither does a claim that is allowed: it posts its own.
    edit(f, ours.id, (b) => b.replace('Ready for review', 'Ready for review, says Ann'));
    assert.deepEqual(steps(f, { ...claim('claim:3'), force: true }), ['applied']);
    assert.deepEqual(said(f).map((c) => c.body.split('\n')[0]), ['Ann takes the design.', '## Ready for review, says Ann', 'The factory is working on this ticket. Its result comes here as a new comment.']);
  } finally {
    f.cleanup();
  }
});

test('what a person says under a ready comment is the reason of the reopen, also when the factory corrected the comment since', () => {
  const f = fixture({ issues: story('Testing') });
  try {
    steps(f, ready(PR, '## Ready for review\n\n### Check by hand\n\n- [ ] Open Two'));
    f.edit((st) => {
      st.issues[12].comments[0].createdAt = '2026-11-01T00:00:00Z';
      st.issues[12].comments.push({ id: 90, author: 'dana', body: 'Still broken.', createdAt: '2999-01-01T00:00:00Z' }, { id: 91, body: 'Not resolved yet.\n\n<!-- pipeline-reply -->', createdAt: '2999-01-01T00:00:01Z' });
    });
    const at = parseMarker(said(f)[0].body).at;
    amend({ config: f.config, key: 'DEMO-1', number: 12 }, said(f)[0], said(f)[0].body.replace('Open Two', 'Open One'));
    assert.equal(parseMarker(said(f)[0].body).at, at);
    const bodies = [];
    const gh = (args, o) => {
      if (o?.input) bodies.push(o.input);
      return { status: 0, stdout: args.includes('--json') ? JSON.stringify({ body: 'Text.' }) : '', stderr: '' };
    };
    syncGate({ ...f.config, implement: { reviewGate: {} } }, { gh, items: [{ key: 'BUG-1', number: 12, url: 'u', labels: [], column: 'inProgress', state: 'OPEN', severity: 'Low' }], markerOf: () => latestMarker(said(f)), commentsOf: () => said(f), metricsConfig: f.config });
    assert.match(bodies.join('\n'), /Human reopen \([^)]*\): @dana: Still broken\./);
    assert.doesNotMatch(bodies.join('\n'), /Not resolved yet/);
  } finally {
    f.cleanup();
  }
});

// A ticket as releases before this one left it.
const HISTORY = [...Array(5).fill('claim'), 'verified', ...Array(3).fill('failed'), ...Array(5).fill('testing'), 'product-bug', 'product-bug', 'claim', 'claim'];
const OLD_TEXTS = { claim: 'Claimed by @me on `box`.', verified: `## Ready for review\n\nPull request: ${PR}`, failed: 'The pipeline stopped: **ci-red**.\n\nNo decision is needed from you.', testing: 'Architecture review approved.', 'product-bug': 'Feature verification found 1 product bug(s).' };
const history = (events) => events.map((event, i) => ({ id: i + 1, body: `${OLD_TEXTS[event]}\n\n${encodeMarker({ seq: i + 1, owner: 'me@box', event, column: { claim: 'inProgress', verified: 'review', failed: 'failed', testing: 'testing', 'product-bug': 'inProgress' }[event] })}` }));

test('board sync cleans a ticket with a history from before this release, once', () => {
  const stopped = HISTORY.slice(0, 9);
  for (const [column, events, labels, keeps, column2 = column] of [
    ['Pending Review', HISTORY, ['story'], 'verified'],
    ['Ready', stopped, ['story'], 'failed'],
    ['Failed', stopped, ['story', 'needs-human'], 'failed'],
  ]) {
    const f = fixture({ issues: story(column, history(events), { labels }) });
    try {
      const sync = () => syncBoard(f.config, { listStories: () => [] });
      sync();
      assert.equal(said(f).length, events.length, 'not a ticket this machine ran');
      saveFlow(f.config, 'DEMO-1', { applied: events.length });
      const result = sync();
      const [only, ...more] = said(f);
      assert.deepEqual([more.length, parseMarker(only.body).event], [0, keeps], column);
      assert.equal(fs.readFileSync(path.join(flowDir(f.config), 'DEMO-1.removed.jsonl'), 'utf8').trim().split('\n').length, events.length - 1);
      assert.deepEqual([result.reopened, f.gh().issues[12].column], [[], column2]);
      const reads = () => f.gh().calls.filter((c) => c.startsWith('issue view 12')).length;
      const before = reads();
      sync();
      assert.equal(reads(), before, 'a second sync does not read them again');
    } finally {
      f.cleanup();
    }
  }
});

test('board sync keeps an open stop that a release before this one posted without the board\'s marker', () => {
  const stop = { id: 9, body: renderEscalationComment({ board: { columns: {} } }, { key: 'DEMO-1', questions: [WHICH], result: { outcome: 'needs-decision' } }) };
  const f = fixture({ issues: story('Failed', [...history(['claim', 'testing']), stop], { labels: ['story', 'needs-human'] }) });
  try {
    saveFlow(f.config, 'DEMO-1', { applied: 2 });
    syncBoard(f.config, { listStories: () => [] });
    assert.deepEqual(said(f).map((c) => c.id), [9]);
  } finally {
    f.cleanup();
  }
});

test('board sync leaves a ticket a run works on, and takes the working comment off one that was closed', () => {
  const f = fixture();
  try {
    steps(f, claim());
    syncBoard(f.config, { listStories: () => [] });
    assert.match(said(f)[0].body, WORKING);
    f.edit((st) => (st.issues[12].state = 'CLOSED'));
    syncBoard(f.config, { listStories: () => [] });
    assert.match(said(f)[0].body, IDLE);
    assert.equal(posted(f), 1);
    // Another machine took it over before it was closed: that is read once.
    const theirs = `Claimed\n\n${encodeMarker({ seq: 99, owner: 'other@far', event: 'claim', column: 'inProgress' })}`;
    f.edit((st) => (st.issues[12].comments = [{ id: 9, body: theirs }]));
    saveFlow(f.config, 'DEMO-1', { column: 'inProgress' });
    syncBoard(f.config, { listStories: () => [] });
    const reads = () => f.gh().calls.filter((c) => c.startsWith('issue view 12')).length;
    const before = reads();
    syncBoard(f.config, { listStories: () => [] });
    assert.deepEqual([reads(), said(f)[0].body], [before, theirs]);
  } finally {
    f.cleanup();
  }
});

// An engine from before this release may share the board: what it reads, as it was in 0.2.129.
test('an engine from before this release reads owner, number and round from what this one leaves', () => {
  const OLD_MARKER = /<!-- pipeline-board:(\{.*?\}) -->/;
  const OLD_ESCALATION = /<!-- pipeline-escalation:(\{.*?\}) -->/;
  const parse = (re) => (c) => (re.test(c.body) ? JSON.parse(re.exec(c.body)[1]) : null);
  const oldLatest = (comments) => comments.map(parse(OLD_MARKER)).filter(Boolean).at(-1);
  const oldRound = (comments) => Math.max(0, ...comments.map((c) => parse(OLD_ESCALATION)(c)?.round ?? 0)) + 1;
  const [q] = normalizeQuestions({ questions: [{ title: 'Which total?', options: ['a', 'b'] }] });
  const f = fixture();
  try {
    const stop = (round) => failed(`stop:${round}`, renderEscalationComment({ board: { columns: {} } }, { key: 'DEMO-1', round, questions: [q], result: { outcome: 'needs-decision' } }));
    steps(f, claim());
    assert.deepEqual([oldLatest(said(f)).owner, oldLatest(said(f)).seq, oldLatest(said(f)).column], ['me@box', 1, 'inProgress']);
    assert.equal(oldRound(said(f)), 1);
    steps(f, stop(1));
    f.edit((st) => (st.issues[12].comments[0].body = st.issues[12].comments[0].body.replace('[ ] **A.', '[x] **A.').replace('[ ] **Resolved', '[x] **Resolved')));
    assert.equal(resolveCheck(f.config, 12, { actor: 'dana' }).status, 'resolved');
    steps(f, claim('claim:2'));
    assert.ok(oldRound(said(f)) > 1, 'it replaces a whole round of answers, so it must not take one that has some');
    assert.equal(resolveCheck(f.config, 12, {}).status, 'not-ticked');
    steps(f, ready());
    assert.ok(oldRound(said(f)) > 1);
    assert.equal(oldLatest(said(f)).event, 'verified');
  } finally {
    f.cleanup();
  }
});

test('board fail holds an open pull request for a person: its labels and the decision at its top, and no comment there', () => {
  const run = (pr) => {
    const f = fixture({ origin: 'https://github.com/acme/shop.git', issues: story('Testing'), prs: [{ number: 7, url: PR, state: 'OPEN', headRefName: 'feat/demo-1', labels: [{ name: 'approvals:0' }], body: 'Implements DEMO-1.', ...pr }] });
    try {
      fs.mkdirSync(path.join(f.root, '.factory/state/implement'), { recursive: true });
      fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
      fs.writeFileSync(path.join(f.root, '.factory/state/implement/DEMO-1.json'), JSON.stringify({ outcome: 'error', reason: 'the worker died', pr: PR }));
      seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
      const r = spawnSync(process.execPath, [BOARD_CLI, 'fail', 'DEMO-1'], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(!f.gh().calls.some((c) => c.startsWith('pr comment')));
      const [after] = f.gh().prs;
      return [after.labels.map((l) => l.name), after.body];
    } finally {
      f.cleanup();
    }
  };
  const [labels, body] = run({});
  assert.deepEqual(labels, ['needs-human', 'approvals:1']);
  assert.match(body, /^<!-- pipeline-decision:start -->\n> \*\*Needs a person's decision: not delivered\.\*\* DEMO-1: the worker died\. The options are on the ticket \(#12\)\. Do not merge until a person decides\.\n[^]*Implements DEMO-1\./);
  const said = '<!-- pipeline-decision:start -->\n> More detail: the worker died.\n<!-- pipeline-decision:end -->\n\nImplements DEMO-1.';
  assert.deepEqual(run({ body: said, labels: [{ name: 'approvals:2' }] }), [['approvals:2', 'needs-human'], said], 'the PR check wrote it before');
  const [, renewed] = run({ body: said.replace('the worker died', 'CI is red') });
  assert.match(renewed, /DEMO-1: the worker died\./);
  assert.doesNotMatch(renewed, /CI is red/, 'the decision of an earlier stop');
  assert.deepEqual(run({ state: 'MERGED' }), [['approvals:0'], 'Implements DEMO-1.']);
});

test('board review and board fail exit 3 when the ticket was not told, and say why', () => {
  const f = fixture({ origin: 'https://github.com/acme/shop.git', issues: story('Testing', [{ id: 1, body: `Working.\n\n${encodeMarker({ seq: 4, owner: 'other@far', event: 'claim', column: 'inProgress' })}` }]) });
  try {
    fs.mkdirSync(path.join(f.root, '.factory/state/implement'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
    fs.writeFileSync(path.join(f.root, '.factory/state/implement/DEMO-1.json'), JSON.stringify({ outcome: 'error', reason: 'x' }));
    seedTicket(f.root, { key: 'DEMO-1', slug: 'DEMO-1-first', text: '# DEMO-1: First\n\nText.\n' });
    const cli = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
    for (const command of ['review', 'fail']) {
      const r = cli(command, 'DEMO-1');
      assert.deepEqual([r.status, r.stdout], [3, ''], r.stderr);
      assert.match(r.stderr, /DEMO-1: \w+ ignored: other@far holds the card in Testing\./);
    }
    f.edit((st) => (st.issues[12].comments = []));
    for (const _ of ['said', 'said already']) assert.equal(cli('fail', 'DEMO-1', '--id', 'stop:1').status, 0);
    assert.equal(posted(f), 1);
    // Without its label nobody's answer is seen: it is set again at the end, and the command says when that fails too.
    f.edit((st) => ((st.refusedLabels = 1), (st.issues[12].labels = ['story']), (st.issues[12].column = 'Testing')));
    assert.equal(cli('fail', 'DEMO-1', '--id', 'stop:label').status, 0);
    assert.ok(f.gh().issues[12].labels.includes('needs-human'));
    f.edit((st) => ((st.refusedLabels = 2), (st.issues[12].labels = ['story'])));
    const unlabelled = cli('fail', 'DEMO-1', '--id', 'stop:no-label');
    assert.deepEqual([unlabelled.status, posted(f)], [1, 3], unlabelled.stderr);
    assert.match(unlabelled.stderr, /the label needs-human could not be set/);
    f.edit((st) => (st.dies = { at: 'issue view' }));
    assert.equal(cli('fail', 'DEMO-1', '--id', 'stop:2').status, 1, 'a board that fails is not a ticket that is left alone');
  } finally {
    f.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// Tickets that wait for another one's answer
// ---------------------------------------------------------------------------------------------

// DEMO-1 (#12) stopped, with what waits for it, and DEMO-2 (#13) as this machine claimed it.
const waits = (key = 'DEMO-1') => ({ type: 'idle', waitsFor: key });
const second = (f, event) => applyEvent(f.config, 'DEMO-2', event).status;
const asMachine = (name, run) => {
  const was = process.env.PIPELINE_BOARD_OWNER;
  process.env.PIPELINE_BOARD_OWNER = name;
  try {
    return run();
  } finally {
    process.env.PIPELINE_BOARD_OWNER = was;
  }
};

test('a ticket waits for a stopped one: back in Ready with who it waits for, and the stop names it', () => {
  const f = fixture();
  try {
    steps(f, claim(), { ...failed(), waiting: ['DEMO-3'], epic: 'epic-10' });
    assert.match(said(f)[0].body, /^These tickets wait for this one: DEMO-3\.$/m);
    assert.deepEqual([parseMarker(said(f)[0].body).waiting, parseMarker(said(f)[0].body).epic], [['DEMO-3'], 'epic-10']);
    assert.deepEqual([second(f, claim()), second(f, waits())], ['applied', 'applied']);
    assert.match(said(f, 13)[0].body, /^This ticket waits for \*\*DEMO-1\*\*, which needs an answer first\.$/m);
    assert.deepEqual([f.gh().issues[13].column, said(f, 13).length, posted(f, 13)], ['Ready', 1, 1]);
    // The stop learns of it, and can still be answered.
    const [stop] = said(f);
    assert.match(stop.body, /^These tickets wait for this one: DEMO-3, DEMO-2\.$/m);
    assert.deepEqual([said(f).length, posted(f), parseMarker(stop.body).waiting, parseMarker(stop.body).id], [1, 2, ['DEMO-3', 'DEMO-2'], 'stop:1']);
    assert.equal(second(f, waits()), 'applied');
    assert.deepEqual([said(f)[0].body, steps(f, failed())], [stop.body, ['said']], 'named once, and the stop stays said');
    // That nobody works on it now is no news for a ticket that waits.
    second(f, { type: 'idle' });
    assert.equal(parseMarker(said(f, 13)[0].body).waitsFor, 'DEMO-1');
  } finally {
    f.cleanup();
  }
});

test('a ticket waits only where somebody is asked or another machine works, and never over its own open stop', () => {
  const f = fixture();
  try {
    steps(f, claim());
    second(f, claim());
    assert.equal(second(f, waits()), 'nobody-asked');
    assert.match(said(f, 13)[0].body, WORKING);
    f.edit((st) => (st.issues[12].labels = ['story', 'needs-human']));
    assert.equal(second(f, waits()), 'applied', 'an owner review is an open question too');
    f.edit((st) => Object.assign(st.issues[12], { labels: ['story'], comments: [{ id: 5, body: `x\n\n${encodeMarker({ seq: 9, owner: 'other@far', event: 'claim', column: 'inProgress' })}` }] }));
    assert.equal(second(f, waits()), 'applied');
    assert.match(said(f, 13)[0].body, /^This ticket waits for \*\*DEMO-1\*\*\.$/m);
    f.edit((st) => (st.issues[12].column = 'Pending Review'));
    assert.equal(second(f, waits()), 'applied', 'the next sync lets it go');
    second(f, claim('claim:2'));
    second(f, failed('stop:9'));
    assert.equal(second(f, waits()), 'not-waiting');
    assert.equal(parseMarker(said(f, 13)[0].body).event, 'failed');
  } finally {
    f.cleanup();
  }
});

test('a run that ends leaves a ticket whose answer it did not take to the next one; one a person stopped stays where it is', () => {
  for (const [isStopped, column] of [[false, 'Ready'], [true, 'In Progress']]) {
    const f = fixture();
    try {
      steps(f, claim());
      f.edit((st) => st.issues[12].labels.push('escalation-resolved'));
      assert.deepEqual(steps(f, { type: 'idle', isStopped }), ['applied']);
      assert.equal(f.gh().issues[12].column, column);
      assert.match(said(f)[0].body, IDLE);
    } finally {
      f.cleanup();
    }
  }
});

test('what a dead run says needs its own working comment; idle never changes another machine\'s', () => {
  const dead = (pr) => ({ ...failed('stop:dead'), isOwnOnly: true, pr });
  const f = fixture();
  try {
    assert.deepEqual(steps(f, dead()), ['not-own'], 'it died before its claim');
    asMachine('other@far', () => steps(f, claim('claim:far')));
    const theirs = said(f)[0].body;
    f.edit((st) => (st.issues[12].column = 'Ready'));
    assert.deepEqual(steps(f, dead(), { type: 'idle' }), ['not-own', 'not-owner']);
    assert.equal(said(f)[0].body, theirs);
    steps(f, claim(), { type: 'idle' });
    assert.deepEqual(steps(f, dead()), ['applied'], 'also in place of its idle comment');
    assert.deepEqual(steps(f, { ...dead(), id: 'stop:dead2' }), ['not-own'], 'never over an open stop');
    steps(f, claim('claim:3'), ready());
    assert.deepEqual(steps(f, { ...dead(), id: 'stop:dead3' }, { ...dead(PR), id: 'stop:dead3' }), ['not-own', 'applied'], 'a check of its pull request');
  } finally {
    f.cleanup();
  }
});

test('board fail names who waits, board event idle --for says when nobody is asked, and board waiting lists who can come along', () => {
  const f = fixture({
    origin: 'https://github.com/acme/shop.git',
    issues: {
      14: { title: 'DEMO-3: Third', labels: ['story', 'needs-human'], item: 'I14', column: 'Failed', parent: 10, comments: [] },
      15: { title: 'DEMO-4: Fourth', labels: ['story'], state: 'CLOSED', item: 'I15', column: 'Done', parent: 10, comments: [] },
    },
  });
  try {
    fs.mkdirSync(path.join(f.root, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(f.root, '.factory/config.json'), JSON.stringify({ tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' } }));
    for (const [key, name] of [['DEMO-1', 'First'], ['DEMO-2', 'Second']]) seedTicket(f.root, { key, slug: `${key}-${name.toLowerCase()}`, text: `# ${key}: ${name}\n\nText.\n` });
    const cli = (...args) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: f.root, encoding: 'utf8', env: { ...process.env, ...f.env, PIPELINE_ROOT: f.root } });
    const result = path.join(f.root, 'stop.json');
    fs.writeFileSync(result, JSON.stringify({ outcome: 'error', reason: 'x' }));
    cli('claim', 'DEMO-1', 'DEMO-2');
    assert.equal(cli('event', 'DEMO-2', 'idle', '--for', 'DEMO-1').status, 3);
    const stop = cli('fail', 'DEMO-1', '--id', 'stop:1', '--result', result, '--waiting', 'DEMO-2,DEMO-3,DEMO-4', '--epic', 'epic-10');
    assert.equal(stop.status, 0, stop.stderr);
    assert.equal(cli('event', 'DEMO-2', 'idle', '--for', 'DEMO-1').status, 0);
    const waiting = cli('waiting', 'DEMO-1', 'DEMO-2', '--json');
    assert.equal(waiting.status, 0, waiting.stderr);
    assert.deepEqual(waiting.stdout.trim().split('\n').map((l) => JSON.parse(l)), [{ key: 'DEMO-1', epic: 'epic-10', waiting: ['DEMO-2'] }]);
    const dead = cli('fail', 'DEMO-2', '--id', 'stop:2', '--result', result, '--own');
    assert.deepEqual([dead.status, f.gh().issues[13].column], [3, 'Ready'], dead.stderr);
  } finally {
    f.cleanup();
  }
});

// DEMO-2 waits for DEMO-1 on this machine: its card, its comment and its run record.
function waitingFixture(record = {}, prs = []) {
  const f = fixture({ prs });
  steps(f, claim(), failed());
  second(f, claim());
  second(f, waits());
  fs.mkdirSync(path.join(f.root, '.factory/state/implement'), { recursive: true });
  fs.writeFileSync(path.join(f.root, '.factory/state/implement/DEMO-2.json'), JSON.stringify({ key: 'DEMO-2', waitsFor: 'DEMO-1', ...record }));
  return f;
}
const closeByHand = (f) => f.edit((st) => ((st.issues[12].state = 'CLOSED'), (st.issues[12].labels = ['story'])));
const sync = (f) => syncBoard(f.config, { listStories: () => [] });

test('board sync lets a ticket go that waits for one that went another way', () => {
  for (const [what, prs, act] of [
    ['closed by hand', [], closeByHand],
    ['closed, and its card is off the board', [], (f) => (closeByHand(f), f.edit((st) => delete st.issues[12].item))],
    ['in review', [], (f) => f.edit((st) => Object.assign(st.issues[12], { column: 'Pending Review', labels: ['story'] }))],
    ['its unit\'s pull request is on hold', [{ number: 9, url: 'https://github.com/acme/shop/pull/9', state: 'OPEN', isDraft: true }], closeByHand],
  ]) {
    const f = waitingFixture(prs.length ? { unitPr: prs[0].url } : {}, prs);
    try {
      assert.deepEqual(sync(f).resolved, [], `${what}: not before`);
      act(f);
      assert.deepEqual(sync(f).resolved, ['DEMO-2'], what);
      const { column, labels } = f.gh().issues[13];
      assert.deepEqual([column, labels.includes('escalation-resolved')], ['Ready', true], what);
      assert.match(said(f, 13)[0].body, IDLE, what);
      const edits = said(f, 13)[0].body;
      f.edit((st) => (st.issues[13].labels = ['story']));
      assert.deepEqual([sync(f).resolved, said(f, 13)[0].body], [[], edits], `${what}: once`);
    } finally {
      f.cleanup();
    }
  }
});

test('board sync leaves a waiting ticket that is another machine\'s, has its own stop, is delivered, or while a run is active here', () => {
  const pr = (more) => [{ number: 9, url: 'https://github.com/acme/shop/pull/9', isDraft: false, ...more }];
  const unitPr = 'https://github.com/acme/shop/pull/9';
  for (const [what, record, prs, how] of [
    ['another machine builds it', {}, [], 'claim'],
    ['another machine delivered it', {}, [], 'deliver'],
    ['its own stop', {}, [], 'stop'],
    ['its unit\'s pull request is merged', { unitPr }, pr({ state: 'MERGED' }), null],
    ['its pull request is ready', { pr: unitPr }, pr({ state: 'OPEN' }), null],
    ['a run is active here', {}, [], 'active'],
  ]) {
    const f = waitingFixture(record, prs);
    try {
      if (how === 'claim' || how === 'deliver') asMachine('other@far', () => [second(f, claim('claim:far')), how === 'deliver' && second(f, ready())]);
      if (how === 'stop') for (const event of [claim('claim:2'), failed('stop:2')]) second(f, event);
      if (how === 'active') fs.writeFileSync(path.join(f.root, '.factory/state/implement/batch.json'), JSON.stringify({ pid: process.pid, finishedAt: null }));
      closeByHand(f);
      const before = f.gh().issues[13];
      assert.deepEqual(sync(f).resolved, [], what);
      assert.deepEqual(f.gh().issues[13], before, what);
    } finally {
      f.cleanup();
    }
  }
});

test('a release that dies between its writes is finished by the next sync', () => {
  const f = waitingFixture();
  try {
    closeByHand(f);
    for (const at of ['issue edit 13', 'api -X PATCH']) {
      f.edit((st) => (st.dies = { at, isDone: false }));
      sync(f);
      f.edit((st) => (delete st.dies, delete st.isDead));
    }
    const { resolved } = sync(f);
    assert.deepEqual([resolved, f.gh().issues[13].column, f.gh().issues[13].labels.includes('escalation-resolved')], [['DEMO-2'], 'Ready', true]);
  } finally {
    f.cleanup();
  }
});

test('a dead run\'s "waits for" replaces only its own working or idle comment', () => {
  const f = fixture();
  try {
    steps(f, claim(), failed());
    second(f, claim());
    second(f, ready());
    const delivered = said(f, 13)[0].body;
    assert.equal(second(f, { ...waits(), isOwnOnly: true }), 'not-own');
    assert.equal(said(f, 13)[0].body, delivered);
    assert.equal(second(f, { ...waits(), isOwnOnly: true, pr: PR }), 'applied', 'but for a check of its pull request');
  } finally {
    f.cleanup();
  }
});

test('nobody is asked on the ticket: why, in words a person understands', () => {
  const f = fixture();
  try {
    second(f, claim());
    assert.match(applyEvent(f.config, 'DEMO-2', waits()).why, /^DEMO-1 is in Ready, with no question open and nobody at work$/);
    assert.match(applyEvent(f.config, 'DEMO-2', waits('NONE-9')).why, /^NONE-9 is not on the board$/);
  } finally {
    f.cleanup();
  }
});

test('a merged ticket that waited is taken up again, and its card stays in Pending Review once the pull request is ready', () => {
  const f = waitingFixture();
  try {
    steps(f, claim('claim:2'));
    assert.deepEqual([second(f, claim('claim:2')), f.gh().issues[13].column], ['applied', 'In Progress']);
    for (const apply of [(e) => steps(f, e), (e) => second(f, e)]) apply(ready());
    sync(f);
    assert.deepEqual([12, 13].map((n) => f.gh().issues[n].column), ['Pending Review', 'Pending Review']);
    assert.match(said(f, 13)[0].body, /^## Ready for review/);
  } finally {
    f.cleanup();
  }
});

test('what waits for a ticket of an epic keeps the epic\'s name, also once it is let go: another machine leaves it to the one that has the epic', () => {
  const f = waitingFixture();
  const epicOf = () => waitingFor(f.config, ['DEMO-2'], listItems(f.config))[0]?.epic;
  try {
    assert.equal(epicOf(), undefined);
    assert.equal(second(f, { ...waits(), epic: 'epic-10' }), 'applied');
    assert.equal(epicOf(), 'epic-10');
    closeByHand(f);
    assert.deepEqual(sync(f).resolved, ['DEMO-2']);
    assert.match(said(f, 13)[0].body, IDLE);
    assert.equal(epicOf(), 'epic-10');
  } finally {
    f.cleanup();
  }
});

test('board sync releases no ticket in a status that belongs to people', () => {
  const f = waitingFixture();
  try {
    closeByHand(f);
    const items = listItems(f.config).map((i) => (i.key === 'DEMO-2' ? { ...i, handsOff: true } : i));
    const before = f.gh().issues[13];
    releaseWaiting(f.config, items);
    assert.deepEqual(f.gh().issues[13], before);
  } finally {
    f.cleanup();
  }
});
