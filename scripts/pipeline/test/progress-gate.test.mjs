// The progress gate (progress-gate.mjs): whether a review loop gets anywhere, decided from facts. The rule on its own,
// a replay of the recorded rounds a story once stopped after, and the gate's records across rounds, resumes and runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { settleRulings } from '../lib/checkpoint.mjs';
import { loadConfig } from '../lib/config.mjs';
import { councilFor, memberTask, recordRunStart, similar } from '../lib/council.mjs';
import { decideRound, openGate } from '../lib/progress-gate.mjs';
import { metricsFile } from '../lib/state.mjs';
import { readJsonl } from '../lib/util.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------------------------

// Four problems that share no words, each raised by one reviewer in a file of its own.
const problem = (id, text, over = {}) => ({ id, member: 'opus', members: ['opus'], upheldBy: ['opus'], severity: 'blocking', file: `src/${id}.js`, line: 10, text, ...over });
const LEAK = problem('leak', 'any signed-in caller reads every order');
const ROUNDING = problem('rounding', 'totals drop a cent when discounts apply');
const SPINNER = problem('spinner', 'loading indicator covers the finished picture');
const EXPORT = problem('export', 'spreadsheet download loses accented letters');
const BUILD = { id: 'build', severity: 'blocking', category: 'build', issue: 'the build failed', harness: true };

const council = (open, low = 8, facts = {}) => ({ saw: 'council', open, low, ...facts });
const HARNESS = { saw: 'harness', open: [BUILD] };
const NO_VERDICT = { saw: 'none', open: [] };
const NO_CHANGE = { saw: 'none', open: [], noChange: true };
// A fix that changed these findings' lines.
const touched = (...findings) => ({ changed: { files: new Map(findings.map((f) => [f.file, new Set([f.line])])) } });

// Plays rounds one after the other, as a loop does, and returns every round with its decision.
function play(facts, { cap = 12, churnRounds = 2 } = {}) {
  const rounds = [];
  for (const [i, now] of facts.entries()) {
    const round = { round: i + 1, ...now };
    rounds.push({ ...round, ...decideRound(rounds, round, { cap, churnRounds, freshUsed: rounds.some((r) => r.action === 'fresh') }) });
  }
  return rounds;
}
const decisions = (facts, options) => play(facts, options).map((r) => r.decision);
const actions = (facts, options) => play(facts, options).map((r) => r.action);
const last = (facts, options) => play(facts, options).at(-1);

test('the last problems are gone and a new one sits elsewhere: progress, whatever the score', () => {
  assert.deepEqual(decisions([council([LEAK], 8.5), council([ROUNDING], 7, touched(LEAK)), council([SPINNER], 5, touched(ROUNDING))]), ['progress', 'progress', 'progress']);
});

test('churning: new problems only in the lines the last fix changed; one such round goes on, the second without a better lowest score stalls', () => {
  const churn = (low3) => play([council([LEAK], 8), council([ROUNDING], 8.5, touched(ROUNDING)), council([SPINNER], low3, touched(SPINNER))]).map((r) => [r.decision, r.action]);
  assert.deepEqual(churn(8.5), [['progress', 'go-on'], ['churning', 'go-on'], ['stalled', 'fresh']]);
  assert.deepEqual(churn(8.6).at(-1), ['churning', 'go-on'], 'a lowest score above every earlier one');
  assert.deepEqual(churn(null).at(-1), ['stalled', 'fresh'], 'no score never beats the best');
});

test('churnRounds says how many churning rounds in a row are too many, and a harness round between them does not start the count again', () => {
  const rounds = [council([LEAK], 8), council([ROUNDING], 8, touched(ROUNDING)), HARNESS, council([SPINNER], 8, touched(SPINNER))];
  assert.equal(last(rounds).decision, 'stalled');
  assert.equal(last(rounds, { churnRounds: 3 }).decision, 'churning');
  assert.equal(last(rounds.slice(0, 2), { churnRounds: 1 }).decision, 'stalled');
});

test('not churning: a new problem outside the fix\'s lines, one without a line, or a fix whose diff is not known', () => {
  const after = (open, facts) => last([council([LEAK]), council(open, 8, facts)]).decision;
  assert.equal(after([ROUNDING, SPINNER], touched(ROUNDING)), 'progress');
  assert.equal(after([{ ...ROUNDING, line: null }], touched(ROUNDING)), 'progress');
  assert.equal(after([ROUNDING], { changed: null }), 'progress');
  assert.equal(after([{ ...ROUNDING, line: 13 }], touched(ROUNDING)), 'churning', 'three lines away is still the fix\'s');
  assert.equal(after([{ ...ROUNDING, line: 14 }], touched(ROUNDING)), 'progress', 'four lines away is not');
});

test('a problem came back: its reviewer says it is open, or raises it again under its id', () => {
  const second = (open, said = []) => last([council([LEAK]), council(open, 8, { said })]);
  const back = second([ROUNDING], [{ member: 'opus', id: 'leak', status: 'open' }]);
  assert.deepEqual([back.decision, back.action], ['stalled', 'fresh']);
  assert.match(back.reason, /any signed-in caller reads every order/);
  assert.equal(second([{ ...LEAK, line: 90, text: 'a signed-in caller still reads every order' }]).decision, 'stalled');
  assert.equal(second([ROUNDING], [{ member: 'sol', id: 'leak', status: 'open' }]).decision, 'progress', 'only a reviewer that raised it says so');
});

test('a problem came back: another reviewer names it by id or in sameAs, or a member of its cluster raises its own item again', () => {
  const second = (raised, first = LEAK) => last([council([first]), council([raised])]).decision;
  assert.equal(second({ ...ROUNDING, member: 'sol', members: ['sol'], upheldBy: ['sol'], id: 'leak' }), 'stalled');
  assert.equal(second({ ...ROUNDING, id: 'sol-7', sameAs: 'leak' }), 'stalled');
  assert.equal(second({ ...ROUNDING, id: 'sol-1', member: 'tests', members: ['tests'], upheldBy: ['tests'] }, BY_BOTH), 'stalled');
});

test('the same words in the same file decide only when no reviewer that raised the problem spoke of it', () => {
  const reworded = { ...LEAK, id: 'new-1', line: 40, text: 'every order is readable by any signed-in caller' };
  const second = (open, said) => last([council([LEAK]), council(open, 8, { said })]).decision;
  assert.equal(second([reworded], []), 'stalled');
  assert.equal(second([{ ...reworded, file: 'src/other.js' }], []), 'progress');
  assert.equal(second([reworded], [{ member: 'opus', id: 'leak', status: 'gone' }]), 'progress');
});

test('"gone" wins over a new, different problem that reuses the id', () => {
  const first = { ...LEAK, id: 'opus-1' };
  const reused = { ...ROUNDING, id: 'opus-1' };
  assert.equal(last([council([first]), council([reused], 8, { said: [{ member: 'opus', id: 'opus-1', status: 'gone' }] })]).decision, 'progress');
});

test('a problem nobody mentions is gone, and the reason says that nobody did', () => {
  assert.match(last([council([LEAK]), council([ROUNDING])]).reason, /not mentioned/);
  assert.equal(last([council([LEAK]), council([ROUNDING], 8, { said: [{ member: 'opus', id: 'rounding', status: 'open', raised: true }] })]).decision, 'progress', 'its reviewer spoke of a new one only');
});

test('a problem whose dispute was ruled on this round did not come back; one whose dispute was overruled did', () => {
  const second = (ruling) => last([council([LEAK]), council([LEAK], 8, { rulings: [{ id: 'leak', ruling }] })]).decision;
  assert.equal(second('reasserted'), 'progress');
  assert.equal(second('overruled'), 'stalled');
  const churn = last([council([LEAK]), council([LEAK, ROUNDING], 8, { rulings: [{ id: 'leak', ruling: 'reasserted' }], ...touched(LEAK, ROUNDING) })]);
  assert.equal(churn.decision, 'progress', 'nor is the round churning: the disputed problem is not gone');
});

// One problem two reviewers raised: opus's words, and sol's under an id and at a line of its own.
const itemOf = (member, f) => ({ member, id: f.id, file: f.file, line: f.line, text: f.text, severity: 'blocking' });
const SOL_LEAK = { ...LEAK, id: 'sol-1', line: 30, text: 'every order is open to any signed-in caller', member: 'sol', members: ['sol'], upheldBy: ['sol'] };
const BY_BOTH = { ...LEAK, members: ['opus', 'sol'], upheldBy: ['opus', 'sol'], memberEvidence: [itemOf('opus', LEAK), itemOf('sol', SOL_LEAK)] };
const word = (member, id, value) => ({ member, id, status: value });

test('of a problem two reviewers raised, "gone" settles its own reviewer\'s item only', () => {
  const second = (open, said) => last([council([BY_BOTH]), council(open, 8, { said })]).decision;
  assert.equal(second([{ ...SOL_LEAK, id: 'sol-9' }], [word('opus', 'leak', 'gone')]), 'stalled');
  assert.equal(second([{ ...SPINNER, id: 'sol-1' }], [word('opus', 'leak', 'gone'), word('sol', 'sol-1', 'gone')]), 'progress', 'each by its own id');
  assert.equal(last([council([BY_BOTH]), council([SOL_LEAK], 8, { rulings: [{ id: 'leak', ruling: 'accepted' }] })]).decision, 'stalled', 'an accepted dispute does not settle what another reviewer still raises');
});

test('not churning when one reviewer places the problem outside the fix\'s lines', () => {
  assert.equal(last([council([SPINNER]), council([BY_BOTH], 8, touched(LEAK))]).decision, 'progress');
  const both = { changed: { files: new Map([[LEAK.file, new Set([LEAK.line, SOL_LEAK.line])]]) } };
  assert.equal(last([council([SPINNER]), council([BY_BOTH], 8, both)]).decision, 'churning');
});

test('a problem whose reviewer gave no answer is not gone: the reason says so and the round is not churning', () => {
  const second = last([council([LEAK]), council([ROUNDING], 8, { absent: ['opus'], ...touched(ROUNDING) })]);
  assert.equal(second.decision, 'progress');
  assert.match(second.reason, /0 earlier problems gone.*no answer.*every order/);
});

test('the writer changed nothing: stalled', () => {
  assert.deepEqual(play([council([LEAK]), NO_CHANGE, NO_CHANGE]).map((r) => [r.decision, r.action]), [['progress', 'go-on'], ['stalled', 'fresh'], ['stalled', 'stop']]);
});

test('the third round in a row with nothing but harness facts stalls; a round with a reviewer\'s problem starts the count again', () => {
  assert.deepEqual(decisions([HARNESS, HARNESS, HARNESS]), ['progress', 'progress', 'stalled']);
  assert.deepEqual(decisions([HARNESS, HARNESS, council([LEAK]), HARNESS, HARNESS]), Array(5).fill('progress'));
  assert.equal(last([HARNESS, HARNESS, council([BUILD], 9.8)]).decision, 'stalled', 'a council that passed, sent back by the build');
});

test('a harness round between two council rounds hides nothing: the problem that came back is still compared', () => {
  assert.equal(last([council([LEAK]), HARNESS, council([LEAK])]).decision, 'stalled');
});

test('no verdict: the council sits again without a fix, and the third in a row stops without a fresh attempt', () => {
  assert.deepEqual(play([NO_VERDICT, council([], 9.4), NO_VERDICT]).map((r) => [r.decision, r.action]), [['no-verdict', 'go-on'], ['no-verdict', 'go-on'], ['no-verdict', 'stop']]);
  assert.deepEqual(actions([NO_VERDICT, NO_VERDICT, council([LEAK]), NO_VERDICT]), Array(4).fill('go-on'));
});

test('the first stall asks for a fresh attempt, the second stops, and the counts start again after the fresh attempt', () => {
  assert.deepEqual(actions([council([LEAK]), council([LEAK]), council([LEAK])]), ['go-on', 'fresh', 'stop']);
  assert.deepEqual(actions([HARNESS, HARNESS, HARNESS, HARNESS, HARNESS, HARNESS]), ['go-on', 'go-on', 'fresh', 'go-on', 'go-on', 'stop']);
  const churned = [council([LEAK], 8), council([ROUNDING], 8, touched(ROUNDING)), council([SPINNER], 8, touched(SPINNER)), council([EXPORT], 8, touched(EXPORT))];
  assert.deepEqual(play(churned).slice(2).map((r) => [r.decision, r.action]), [['stalled', 'fresh'], ['churning', 'go-on']]);
});

test('the cap stops a round that would go on, and the reason says so', () => {
  const capped = play([council([LEAK]), council([ROUNDING])], { cap: 2 });
  assert.deepEqual(capped.map((r) => [r.decision, r.action]), [['progress', 'go-on'], ['progress', 'stop']]);
  assert.match(capped[1].reason, /cap/);
  assert.equal(last([council([LEAK]), council([LEAK])], { cap: 2 }).action, 'stop', 'no fresh attempt past the cap');
});

test('similar measures by the shorter text, or by the longer one', () => {
  const [short, long] = ['the spinner never stops', 'the spinner never stops because the message hides the viewer and its loaded event'];
  assert.equal(similar(short, long, 0.8), true);
  assert.equal(similar(short, long, 0.8, { of: Math.max }), false);
  assert.equal(similar(long, long, 0.8, { of: Math.max }), true);
});

// ---------------------------------------------------------------------------------------------
// The recorded rounds
// ---------------------------------------------------------------------------------------------

// Which lines each fix changed was not recorded, so both readings are played.
const EVIDENCE = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'gate-evidence.json'), 'utf8')).rounds;
const replayed = (lines) => play(EVIDENCE.map(({ low, findings }) => council(findings.map((f) => ({ ...f, text: f.issue })), low, { changed: { files: new Map([[findings[0].file, new Set(lines)]]) } }))).map((r) => [r.decision, r.action]);

test('replay, fixes elsewhere: every round of the recorded story is progress', () => {
  assert.deepEqual(replayed([100]), [['progress', 'go-on'], ['progress', 'go-on'], ['progress', 'go-on']]);
});

test('replay, fixes in the lines the next round names: round 1\'s problem is not back although round 2 names its line, and round 3 gets the fresh attempt', () => {
  assert.equal(EVIDENCE[0].findings[0].line, EVIDENCE[1].findings[0].line);
  assert.deepEqual(replayed([925, 704, 706]).slice(1), [['churning', 'go-on'], ['stalled', 'fresh']]);
});

// ---------------------------------------------------------------------------------------------
// The gate's records
// ---------------------------------------------------------------------------------------------

// A story's checkout whose metrics are committed with it, as a repository of its own has them. A blocking member's
// result is in the shape the merge returns (council.mjs memberRecord).
function checkout(t, settings = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'progress-gate-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }), fs.writeFileSync(path.join(dir, rel), text));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  write('.gitignore', '.factory/state/\n');
  write('.factory/config.json', JSON.stringify(settings));
  write('src/a.js', 'one\ntwo\nthree\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('checkout', '-qb', 'feat/s-1');
  const config = loadConfig(null, dir);
  const open = (over = {}) => openGate(config, { stage: 'pairVerify', story: 'S-1', step: 'api', cwd: dir, cap: 12, ...over });
  return { dir, config, write, open };
}
const gateRecords = (config) => readJsonl(metricsFile(config, 'council-rounds.jsonl')).filter((r) => r.kind === 'gate');
const seatOf = (name, score, over = {}) => ({ name, blocking: true, status: 'ok', score, ...over });
const sitting = (...scores) => ({ members: scores.map((score, i) => seatOf(`m${i}`, score)), earlierStatus: [] });
const judged = (open, ...scores) => ({ council: sitting(...(scores.length ? scores : [8])), open });

test('a second gate of the same loop goes on where the first one was: the open problems, the next round and the used fresh attempt', async (t) => {
  const { config, open } = checkout(t);
  const first = open();
  assert.deepEqual([first.nextRound(), first.open, first.freshUsed], [1, [], false]);
  first.after(judged([{ ...LEAK, issue: 'the owner check is missing', fix: 'check the owner' }]));
  assert.equal(first.after(judged([{ ...LEAK, issue: 'the owner check is missing', fix: 'check the owner' }])).action, 'fresh');
  const second = open();
  assert.deepEqual([second.nextRound(), second.open.map((f) => [f.id, f.issue, f.fix]), second.freshUsed], [3, [['leak', 'the owner check is missing', 'check the owner']], true]);
  // A run start hides the records before it, by their time in milliseconds.
  await new Promise((resolve) => setTimeout(resolve, 5));
  recordRunStart(config, 'S-1');
  const fromScratch = open();
  assert.deepEqual([fromScratch.nextRound(), fromScratch.open, fromScratch.freshUsed], [1, [], false]);
});

test('the fresh attempt\'s text has every round\'s problems and the trees each fix ran between, only until the next round', (t) => {
  const { open, write } = checkout(t);
  const gate = open();
  gate.after(judged([LEAK]));
  assert.equal(gate.freshText, '');
  write('src/a.js', 'one\nTWO\nthree\n');
  gate.after(judged([LEAK, ROUNDING]));
  for (const g of [gate, open()]) assert.match(g.freshText, /Round 1 [^\n]*git diff [0-9a-f]{40} [0-9a-f]{40}[\s\S]*every order[\s\S]*Round 2[\s\S]*every order[\s\S]*drop a cent/);
  write('src/a.js', 'one\nTWO\nTHREE\n');
  assert.equal(gate.after(judged([SPINNER])).action, 'go-on');
  assert.equal(gate.freshText, '');
});

test('restart: round 1 with nothing open and the cap counted anew, while the fresh attempt stays used', (t) => {
  const { open } = checkout(t);
  const first = open({ cap: 2 });
  first.after(judged([LEAK]));
  first.escalate('the pair is blocked');
  const again = open({ cap: 2, restart: true });
  assert.deepEqual([again.nextRound(), again.open, again.freshUsed], [1, [], true]);
  assert.equal(again.after(judged([ROUNDING])).action, 'go-on');
  assert.equal(again.after(judged([SPINNER])).action, 'stop');
});

test('the fresh attempt is free again after the loop ended; after a stop the open problems are still there to hand over, and are not compared with', (t) => {
  const { open } = checkout(t);
  const gate = open();
  const stop = () => ['go-on', 'fresh', 'stop'].forEach((action) => assert.equal(gate.after(judged([LEAK])).action, action));
  stop();
  assert.deepEqual([gate.nextRound(), gate.open.map((f) => f.id), gate.freshUsed], [1, ['leak'], false]);
  stop();
  gate.after(judged([LEAK]));
  gate.after(judged([LEAK]));
  gate.passed(3, 'council');
  const next = open();
  assert.deepEqual([next.nextRound(), next.open, next.freshUsed], [1, [], false]);
});

test('an escalation after a stop uses up the fresh attempt of what follows', (t) => {
  const { open } = checkout(t);
  const gate = open({ cap: 1 });
  assert.equal(gate.after(judged([LEAK])).action, 'stop');
  assert.equal(open({ restart: true }).escalated, false);
  gate.escalate('the first pair reached its cap');
  const next = open({ restart: true });
  assert.deepEqual([next.escalated, next.freshUsed], [true, true]);
});

test('unchanged: only when a council judged exactly this code, whatever the factory recorded since', (t) => {
  const { dir, open, write } = checkout(t);
  const gate = open();
  assert.equal(gate.unchanged(), false, 'nobody judged it');
  gate.after(judged([LEAK]));
  assert.equal(gate.unchanged(), true, 'the gate\'s own record is no change');
  gate.after({ noChange: true });
  assert.equal(gate.unchanged(), true, 'still so after a round in which nobody sat');
  fs.rmSync(path.join(dir, 'src/a.js'));
  assert.equal(gate.unchanged(), false, 'a deleted file');
  write('src/a.js', 'one\ntwo\nthree\n');
  gate.after({ open: [BUILD] });
  assert.equal(gate.unchanged(), false, 'the last round never reached the council');
  gate.after({ ...judged([LEAK]), tree: 'the tree the council judged' });
  assert.equal(gate.unchanged(), false, 'something changed the code after the council sat');
  gate.after(judged([LEAK]));
  gate.after({ council: sitting(9.4) });
  assert.equal(gate.unchanged(), false, 'the council that sat gave no verdict');
});

test('what a round without a council leaves open: its own finding and the problems the reviewers still wait for', (t) => {
  const { open } = checkout(t);
  const gate = open();
  const openIds = (facts) => (gate.after(facts), gate.open.map((f) => f.id));
  assert.deepEqual(openIds(judged([LEAK, ROUNDING])), ['leak', 'rounding']);
  assert.deepEqual(openIds({ open: [BUILD] }), ['build', 'leak', 'rounding']);
  assert.deepEqual(openIds({}), ['leak', 'rounding']);
  const gone = { ...sitting(9.6), earlierStatus: [word('opus', 'leak', 'gone')] };
  assert.deepEqual(openIds({ council: gone, open: [] }), ['rounding'], 'a council that could not pass because a member failed');
});

test('a problem stays open, and is asked about again, when one of its reviewers gave no answer', (t) => {
  const { open } = checkout(t);
  const gate = open();
  const sat = { members: [seatOf('opus', 8), seatOf('sol', null, { status: 'failed' })], earlierStatus: [word('opus', 'leak', 'gone')] };
  gate.after(judged([BY_BOTH]));
  gate.after({ council: sat, open: [SPINNER] });
  assert.deepEqual(gate.open.map((f) => f.id), ['spinner', 'leak']);
  gate.after({ council: sat });
  assert.match(open().askText({ name: 'sol' }), /`sol-1`/);
});

test('three failed builds in a row after a review stall, although the review\'s problems are still open', (t) => {
  const gate = checkout(t).open();
  gate.after(judged([LEAK]));
  assert.deepEqual([1, 2, 3].map(() => gate.after({ open: [BUILD] }).decision), ['progress', 'progress', 'stalled']);
});

test('an implementer that changed nothing still owes every open problem, the harness\'s too', (t) => {
  const gate = checkout(t).open();
  gate.after(judged([LEAK, BUILD]));
  gate.after({ noChange: true });
  assert.deepEqual(gate.open.map((f) => f.id), ['leak', 'build']);
});

test('the lines of the last fix come from git: a new problem in them is churning, elsewhere it is progress', (t) => {
  const decided = (line) => {
    const { open, write } = checkout(t);
    write('src/a.js', Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n'));
    const gate = open();
    gate.after(judged([LEAK]));
    write('src/a.js', Array.from({ length: 40 }, (_, i) => (i === 19 ? 'fixed' : `line ${i}`)).join('\n'));
    gate.after({ open: [BUILD] });
    return gate.after(judged([{ ...ROUNDING, file: 'src/a.js', line }])).decision;
  };
  assert.deepEqual([decided(20), decided(35)], ['churning', 'progress']);
});

test('council.gate.churnRounds sets how many churning rounds are a stall', (t) => {
  const { open, write } = checkout(t, { council: { gate: { churnRounds: 1 } } });
  const gate = open();
  gate.after(judged([LEAK]));
  write('src/a.js', 'one\nTWO\nthree\n');
  assert.equal(gate.after(judged([{ ...ROUNDING, file: 'src/a.js', line: 2 }])).decision, 'stalled');
});

test('the lowest score is the blocking members\', and unknown when one of them gave none', (t) => {
  const { config, open } = checkout(t);
  const gate = open();
  const { members } = sitting(9, 7.5);
  gate.after({ council: { members: [...members, seatOf('shadow', null, { blocking: false })] }, open: [LEAK] });
  gate.after(judged([ROUNDING], 9, null));
  assert.deepEqual(gateRecords(config).map((r) => r.low), [7.5, null]);
});

test('a score without a finding is no problem to fix: the round is without a verdict and the record names the member', (t) => {
  const { config, open } = checkout(t);
  const unexplained = { id: 'council-sol-score', member: 'sol', severity: 'blocking', text: 'sol scored 9.4/10', harness: true, unexplained: true, score: 9.4 };
  assert.equal(open().after(judged([unexplained], 9.4)).decision, 'no-verdict');
  assert.deepEqual(gateRecords(config).map((r) => [r.open, r.unexplained]), [[[], { sol: 9.4 }]]);
});

test('a finding keeps its screenshot for the next fix, and the committed record names it without this machine\'s folders', (t) => {
  const { dir, config, open } = checkout(t);
  const gate = open();
  const screenshot = path.join(dir, 'artifacts/basket.png');
  gate.after(judged([{ ...LEAK, screenshot }]));
  assert.equal(gate.open[0].screenshot, screenshot);
  // A delegated subtask works in a checkout of its own.
  const other = checkout(t).dir;
  open({ step: 'ui', cwd: other }).after(judged([{ ...LEAK, screenshot: path.join(other, 'artifacts/basket.png') }]));
  assert.deepEqual(gateRecords(config).map((r) => r.open[0].screenshot), ['artifacts/basket.png', 'artifacts/basket.png']);
});

test('each reviewer is asked whether its own problems are gone: its own words, no harness fact, and nobody else\'s', (t) => {
  const { open } = checkout(t);
  const gate = open();
  assert.equal(gate.askText({ name: 'opus' }), '');
  gate.after(judged([BY_BOTH, SPINNER, BUILD]));
  const [opus, sol, tests] = ['opus', 'sol', 'tests'].map((name) => open().askText({ name }));
  assert.match(opus, /earlierStatus/);
  assert.match(opus, /Raise it again[^\n]*same `id`[^\n]*`evidence`/);
  assert.match(opus, /accept the implementer's dispute[^\n]*`disputes`[^\n]*do not raise it again/);
  assert.match(opus, /`leak` \(src\/leak\.js:10\): any signed-in caller/);
  assert.match(opus, /`spinner`/);
  assert.doesNotMatch(opus, /sol-1|the build failed/);
  assert.match(sol, /`sol-1` \(src\/leak\.js:30\): every order is open/);
  assert.doesNotMatch(sol, /reads every order|spinner/);
  assert.equal(tests, '');
  const member = { name: 'opus', cli: 'claude', lens: 'correctness', blocking: true };
  assert.ok(memberTask('TASK', { council: councilFor(loadConfig(null, checkout(t).dir), 'pairVerify'), member, round: 2, asked: opus, skill: '' }).includes(opus));
});

test('a reviewer whose score no finding explained is told so, and no other one is', (t) => {
  const { open } = checkout(t);
  const unexplained = (member, score) => ({ id: `council-${member}-score`, member, harness: true, unexplained: true, score });
  open().after(judged([unexplained('sol', 9.4), unexplained('tests', null)], 9.4, null));
  assert.match(open().askText({ name: 'sol' }), /9\.4 without a finding that blocks/);
  assert.match(open().askText({ name: 'tests' }), /gave no score/);
  assert.equal(open().askText({ name: 'opus' }), '');
  // The build failed before the council could sit again.
  open().after({ open: [BUILD] });
  assert.match(open().askText({ name: 'sol' }), /9\.4 without a finding/);
});

test('two steps written in turn do not mix, and neither do two stages without a step', (t) => {
  const { open } = checkout(t);
  const [api, ui] = [open(), open({ step: 'ui' })];
  api.after(judged([LEAK]));
  ui.after(judged([ROUNDING]));
  api.after(judged([SPINNER]));
  const review = { stage: 'architectureReview', step: null };
  open(review).after(judged([EXPORT]));
  assert.deepEqual([{}, { step: 'ui' }, review, { stage: 'testPlan', step: null }].map((o) => [open(o).nextRound(), open(o).open.map((f) => f.id)]), [[3, ['spinner']], [2, ['rounding']], [2, ['export']], [1, []]]);
});

test('a record that cannot be written is logged, and the loop still gets its decisions', (t) => {
  const { config, open } = checkout(t);
  const lines = [];
  const gate = open({ log: (line) => lines.push(line) });
  fs.mkdirSync(metricsFile(config, 'council-rounds.jsonl'), { recursive: true });
  gate.after(judged([LEAK]));
  assert.equal(gate.after(judged([LEAK])).action, 'fresh');
  assert.match(lines[0], /could not record/);
});

test('the history has one line per round, up to the stop that ended the loop', (t) => {
  const gate = checkout(t).open();
  for (let i = 0; i < 3; i++) gate.after(judged([LEAK], 8.4));
  const lines = gate.history().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /round 1.*8\.4/i);
  assert.match(lines[2], /came back.*fresh attempt is already used/);
});

// ---------------------------------------------------------------------------------------------
// What a checkpoint put off
// ---------------------------------------------------------------------------------------------

const RULING = { id: 'LATER-0000000A', title: SPINNER.text, raised: [{ member: 'opus', id: 'opus-1', file: SPINNER.file, line: 10, text: SPINNER.text }], outcome: 'follow-up', harm: 'other', likelihood: 'x', effect: 'x', cost: 'x', reason: 'it can wait' };
const ruled = (t, ...rulings) => {
  const { open } = checkout(t);
  open().recordRulings({ round: 2, rulings: rulings.length ? rulings : [RULING] });
  return open;
};
const raisedAs = (over) => ({ member: 'opus', id: 'opus-1', file: SPINNER.file, line: 12, text: 'the loading indicator stays over a finished picture', severity: 'blocking', ...over });

test('a ruling settles its problem by its own id, by its reviewer\'s id in the same loop, or by nearly the same words in the same file', (t) => {
  const open = ruled(t);
  const settles = (over, gate = open()) => Boolean(gate.settles(raisedAs(over)));
  assert.deepEqual([settles({ id: 'LATER-0000000A', text: 'other words' }), settles({ id: 'x', sameAs: 'LATER-0000000A', text: 'other words' })], [true, true]);
  assert.equal(settles({ id: 'x', sameAs: 'LATER-0000000B', text: 'other words' }, ruled(t, { ...RULING, replaces: ['LATER-0000000B'] })()), true, 'the id of one it took over');
  assert.match(open().settles(raisedAs()).why, /put off at the checkpoint after round 2 \(LATER-0000000A\)/);
  assert.equal(settles({ id: 'x', text: SPINNER.text }), true, 'the same words');
  assert.equal(settles({ id: 'x', text: SPINNER.text, file: 'src/other.js' }), false);
  // The reviewer's own id means nothing in another loop, for another file, for other words or from another reviewer.
  const review = open({ stage: 'architectureReview', step: null });
  assert.deepEqual([settles({}, review), settles({ file: 'src/other.js' }), settles({ text: 'totals drop a cent' }), settles({ member: 'sol' })], [false, false, false, false]);
  assert.equal(settles({}, open({ restart: true })), false, 'nor in the loop\'s next episode');
});

test('a short ruled text does not swallow a longer, different problem', (t) => {
  const short = { ...RULING, raised: [{ ...RULING.raised[0], text: 'loading indicator covers picture' }] };
  const open = ruled(t, short);
  assert.equal(open().settles(raisedAs({ id: 'x', text: 'loading indicator covers picture upload buttons, so a guest saves the unedited original' })), null);
});

test('of two problems alike, the one to fix now is not taken for the one put off', (t) => {
  const twin = (verb, id, outcome) => ({ ...RULING, id, outcome, raised: [{ ...RULING.raised[0], id: verb, text: `${verb} /orders/:id answers slowly when the id is unknown` }] });
  const open = ruled(t, twin('GET', 'LATER-0000000A', 'follow-up'), twin('DELETE', 'LATER-0000000B', 'fix-now'));
  assert.equal(open().settles(raisedAs({ id: 'x', text: 'DELETE /orders/:id answers slowly when the id is unknown' })), null);
});

test('what may never be put off stands, and so does the first new evidence; the ruling is reopened, and evidence counts once', (t) => {
  const open = ruled(t);
  assert.equal(open().settles(raisedAs({ harm: 'data' })), null);
  const evident = raisedAs({ newEvidence: 'it happens on every second upload' });
  assert.equal(open().settles(evident), null);
  open().after(judged([problem('opus-1', evident.text, { file: SPINNER.file, memberEvidence: [evident] })]));
  assert.deepEqual(open().rulings(), [], 'no longer in force');
  open().recordRulings({ round: 4, rulings: [RULING] });
  assert.ok(open().settles(evident), 'ruled on again: the second new evidence does not reopen it');
  // Put off again at the checkpoint of the very round that brought the evidence.
  const atOnce = ruled(t);
  const [again] = settleRulings([problem('opus-1', evident.text, { file: SPINNER.file, memberEvidence: [{ ...evident, sameAs: RULING.id }] })], [], [{ ...RULING, id: 'opus-1' }], atOnce().rulings(), { story: 'S-1' });
  atOnce().recordRulings({ round: 4, rulings: [again] });
  assert.equal(again.id, RULING.id);
  assert.ok(atOnce().settles(evident));
});

test('every reviewer is told what was put off, in every stage, until it is fixed now', (t) => {
  const open = ruled(t);
  for (const gate of [open(), open({ stage: 'architectureReview', step: null })]) assert.match(gate.askText({ name: 'tests' }), /### Already ruled on[\s\S]*do not lower your score[\s\S]*`newEvidence`[\s\S]*`LATER-0000000A` \(src\/spinner\.js:10\)[^\n]*it can wait/);
  open().recordRulings({ round: 4, rulings: [{ ...RULING, outcome: 'fix-now' }] });
  assert.equal(open().askText({ name: 'tests' }), '');
});
