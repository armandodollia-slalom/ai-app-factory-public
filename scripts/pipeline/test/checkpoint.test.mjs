// The worth-it checkpoint (checkpoint.mjs): what may never be put off, how the judge's rulings count, when a checkpoint
// is due and when it was not held, and a replay of the problems a recorded story stopped on.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { idsOf, neverSkip, rulingsInForce, runCheckpoint, settleRulings } from '../lib/checkpoint.mjs';
import { loadConfig } from '../lib/config.mjs';
import { COUNCIL_FILE } from '../lib/council.mjs';
import { openGate } from '../lib/progress-gate.mjs';
import { metricsFile } from '../lib/state.mjs';
import { readJsonl } from '../lib/util.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const problem = (id, text, over = {}) => ({ id, member: 'opus', members: ['opus'], upheldBy: ['opus'], severity: 'blocking', category: 'correctness', file: `src/${id}.js`, line: 10, text, ...over });
const SPINNER = problem('spinner', 'the spinner covers the next picture after a rare second preview');
const TOOLTIP = problem('tooltip', 'the hint stays when the pointer leaves the window');
const ruling = (id, outcome, over = {}) => ({ id, outcome, harm: 'other', likelihood: 'a preview twice in five minutes', effect: 'reload', cost: '4 lines', reason: 'rare', sameAs: null, ...over });

// ---------------------------------------------------------------------------------------------
// What may never be put off
// ---------------------------------------------------------------------------------------------

test('never put off: a harness fact, a clean-code breach, a protected harm, what the ticket or the mockup asks for, a crash, weaker access', () => {
  const never = {
    harness: { harness: true },
    'clean code': { cleanCode: true, rule: 'CC-1' },
    'a seat\'s own clean-code item': { lens: 'clean-code', rule: 'CC-1' },
    data: { harm: 'data' },
    security: { harm: 'security' },
    crash: { harm: 'crash' },
    ticket: { harm: 'ticket' },
    'a harm in other words': { harm: 'Data loss' },
    'a list of harms': { harm: ['other', 'data'] },
    acceptance: { category: 'acceptance' },
    design: { category: 'design' },
    'a broken page': { text: 'a missing record breaks the whole page' },
    'an error answer': { text: 'saving twice returns HTTP 500' },
    'weaker access': { text: 'the list needs only an authenticated caller' },
  };
  for (const [what, over] of Object.entries(never)) assert.ok(neverSkip({ ...SPINNER, ...over }), what);
  for (const [what, over] of Object.entries({ 'another harm': { harm: ' Other ' }, 'a seat\'s lens': { lens: 'acceptance' }, 'endless loading': { text: 'the spinner spins forever' } })) assert.equal(neverSkip({ ...SPINNER, ...over }), null, what);
});

test('one reviewer\'s word is enough, also when it is not the finding\'s first', () => {
  const item = (member, over) => ({ member, id: `${member}-1`, file: SPINNER.file, line: 10, text: SPINNER.text, severity: 'blocking', ...over });
  const both = (over) => ({ ...SPINNER, members: ['opus', 'sol'], upheldBy: ['opus', 'sol'], memberEvidence: [item('opus'), item('sol', over)] });
  assert.ok(neverSkip(both({ harm: 'data' })));
  assert.equal(neverSkip(both({})), null);
});

// ---------------------------------------------------------------------------------------------
// The rulings
// ---------------------------------------------------------------------------------------------

const settle = (answer, { problems = [SPINNER], cases = [], inForce = [] } = {}) => settleRulings(problems, cases, answer, inForce, { story: 'S-1' });
const outcomes = (...args) => settle(...args).map((r) => [r.outcome, Boolean(r.forced)]);

test('a complete ruling with nobody against it counts; its record names the problem, who raised it and an id of its own', () => {
  const [r] = settle([ruling('spinner', 'follow-up')]);
  assert.deepEqual([r.outcome, r.forced, r.title, r.reason], ['follow-up', null, SPINNER.text, 'rare']);
  assert.match(r.id, /^LATER-[0-9A-F]{8}$/);
  assert.deepEqual(r.raised, [{ member: 'opus', id: 'spinner', file: 'src/spinner.js', line: 10, text: SPINNER.text }]);
  assert.deepEqual(outcomes([ruling('spinner', 'fix-now', { likelihood: '' })]), [['fix-now', false]]);
});

test('to put a problem off takes a complete ruling and nobody against it; anything else is fix now', () => {
  assert.deepEqual(outcomes([ruling('spinner', 'drop', { harm: 'data' })]), [['fix-now', true]], 'the judge names a protected harm');
  for (const harm of ['crash', 'Data loss', ['ticket']]) assert.deepEqual(outcomes([ruling('spinner', 'drop')], { cases: [{ id: 'spinner', harm }] }), [['fix-now', true]], `the implementer names ${harm}`);
  assert.deepEqual(outcomes([ruling('spinner', 'drop')], { cases: [{ id: 'spinner', harm: 'other' }] }), [['drop', false]]);
  for (const field of ['harm', 'likelihood', 'effect', 'cost', 'reason']) assert.deepEqual(outcomes([ruling('spinner', 'follow-up', { [field]: '' })]), [['fix-now', true]], `no ${field}`);
  assert.deepEqual(outcomes([]), [['fix-now', true]], 'no ruling');
  assert.deepEqual(outcomes([ruling('spinner', 'drop'), ruling('spinner', 'drop')]), [['fix-now', true]], 'two');
  assert.deepEqual(outcomes([ruling('spinner', 'later')]), [['fix-now', true]], 'no known outcome');
  assert.deepEqual(outcomes([ruling('spinner', 'drop', { harm: 'mild' })]), [['fix-now', true]], 'no known harm');
});

test('sameAs makes one group with one id and the strictest outcome; a target that is not there changes nothing', () => {
  const two = (first, second, options) => settle([ruling('spinner', first, { sameAs: 'tooltip' }), ruling('tooltip', second, options)], { problems: [SPINNER, TOOLTIP] });
  const named = two('follow-up', 'follow-up', { sameAs: 'spinner' });
  assert.deepEqual([named.length, named[0].outcome, named[0].problems, named[0].raised.length], [1, 'follow-up', ['spinner', 'tooltip'], 2]);
  assert.deepEqual(two('drop', 'follow-up').map((r) => r.outcome), ['follow-up']);
  assert.deepEqual(two('follow-up', 'fix-now').map((r) => r.outcome), ['fix-now']);
  for (const sameAs of ['spinner', 'nowhere']) assert.deepEqual(outcomes([ruling('spinner', 'drop', { sameAs })]), [['drop', false]], sameAs);
});

test('a problem that is a ruling in force takes its id, and the stricter outcome of the two', () => {
  const was = (text) => ({ member: 'sol', id: 'sol-1', file: 'src/spinner.js', line: 3, text });
  const inForce = [{ id: 'LATER-0000000A', outcome: 'follow-up', title: 'the spinner', raised: [was('a loading sign on top')], harm: 'other', reason: 'waits' }];
  const [r] = settle([ruling('spinner', 'drop', { sameAs: 'LATER-0000000A' })], { inForce });
  assert.deepEqual([r.id, r.outcome], ['LATER-0000000A', 'follow-up']);
  // The reviewers named it, and the judge forgot to: still one ruling, for both problems.
  const naming = (p, sameAs = 'LATER-0000000A') => ({ ...p, sameAs });
  const forgot = settle([ruling('spinner', 'drop'), ruling('tooltip', 'follow-up')], { problems: [naming(SPINNER), naming(TOOLTIP)], inForce });
  assert.deepEqual(forgot.map((x) => [x.id, x.problems.sort()]), [['LATER-0000000A', ['spinner', 'tooltip']]]);
  // Two rulings that turn out to be one problem: the second no longer holds.
  const other = { ...inForce[0], id: 'LATER-0000000B', raised: [was('an overlay that stays')] };
  const [joined, ...more] = settle([ruling('spinner', 'drop', { sameAs: 'LATER-0000000B' })], { problems: [naming(SPINNER)], inForce: [...inForce, other] });
  assert.equal(more.length, 0);
  assert.deepEqual(rulingsInForce([{ kind: 'checkpoint', round: 2, rulings: [...inForce, other] }, { kind: 'checkpoint', round: 4, rulings: [joined] }]).map((x) => x.id), ['LATER-0000000A']);
  // What the earlier ones were raised as is still known, and so are their ids, also after the next ruling on it.
  assert.deepEqual(joined.raised.map((x) => x.text), [SPINNER.text, 'a loading sign on top', 'an overlay that stays']);
  const [again] = settle([ruling('spinner', 'drop')], { problems: [naming(SPINNER)], inForce: [joined] });
  assert.deepEqual([idsOf(again), again.raised.length], [['LATER-0000000A', 'LATER-0000000B'], 3]);
});

// ---------------------------------------------------------------------------------------------
// When, and when not held
// ---------------------------------------------------------------------------------------------

function checkout(t, checkpoint = { firstRound: 3, everyRounds: 2 }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.mkdirSync(path.join(dir, '.factory'));
  fs.writeFileSync(path.join(dir, '.gitignore'), '.factory/state/\n');
  fs.writeFileSync(path.join(dir, '.factory/config.json'), JSON.stringify({ council: { checkpoint } }));
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('checkout', '-qb', 'feat/s-1');
  const config = loadConfig(null, dir);
  const open = (over = {}) => openGate(config, { stage: 'pairVerify', story: 'S-1', step: 'api', cwd: dir, cap: 50, ...over });
  return { dir, git, config, open };
}
const council = (open) => ({ council: { members: [{ name: 'opus', blocking: true, status: 'ok', score: 8 }], earlierStatus: [] }, open });
// A round's own problem, so no round is a stall.
const fresh = (n) => council([problem(`p${n}`, `problem number${n} about thing${n} in place${n}`)]);

test('a checkpoint is due at the firstRound-th council round, then at every everyRounds-th after one; other rounds do not count', (t) => {
  // Which of the first `n` council rounds are due, with a checkpoint held at each.
  const due = (checkpoint, n, between = () => {}) => {
    const gate = checkout(t, checkpoint).open();
    const at = [];
    for (let i = 1; i <= n; i++) {
      if (gate.checkpointDue()) {
        at.push(i);
        gate.recordRulings({ round: gate.nextRound(), rulings: [] });
      }
      gate.after(fresh(i));
      between(gate);
    }
    return at;
  };
  assert.deepEqual(due({ firstRound: 3, everyRounds: 2 }, 8), [3, 5, 7]);
  assert.deepEqual(due({ firstRound: 1, everyRounds: 3 }, 8), [1, 4, 7]);
  assert.deepEqual(due({ firstRound: 0, everyRounds: 1 }, 5), []);
  const harness = { open: [{ id: 'build', severity: 'blocking', issue: 'the build failed', harness: true }] };
  // The build failed; a council passed and the build did not; a round gave no verdict.
  const others = (gate) => [harness, council(harness.open), {}].forEach((round) => gate.after(round));
  assert.deepEqual(due({ firstRound: 3, everyRounds: 2 }, 5, others), [3, 5]);
});

test('a restart counts anew, and a round judged again after its checkpoint holds no second one', (t) => {
  const { open } = checkout(t, { firstRound: 2, everyRounds: 1 });
  const gate = open();
  gate.after(fresh(1));
  assert.equal(gate.checkpointDue(), true);
  gate.recordRulings({ round: 2, rulings: [] });
  assert.equal(open().checkpointDue(), false);
  assert.equal(open({ restart: true }).checkpointDue(), false);
});

const held = async (t, { open: problems = [SPINNER, TOOLTIP], judge, onRun = () => {} } = {}) => {
  const at = checkout(t);
  const roles = [];
  const gate = at.open();
  const run = async ({ role, task }) => {
    roles.push([role, task]);
    onRun(at, role);
    return { output: role === 'case' ? 'AGENT_RESULT: {"cases": []}' : judge(role), entry: 'opus' };
  };
  const out = await runCheckpoint(at.config, { gate, stage: 'pairVerify', story: 'S-1', round: 3, open: problems, ticket: '- it works', diff: '+x', cwd: at.dir, run, log: () => {} });
  return { ...out, roles, ...at, gate, records: readJsonl(metricsFile(at.config, COUNCIL_FILE)).filter((r) => r.kind === 'checkpoint') };
};
const answer = (...rulings) => () => `AGENT_RESULT: ${JSON.stringify({ rulings })}`;

test('a checkpoint asks the implementer, then the judge, and parts the problems', async (t) => {
  const data = problem('lost', 'the text is gone after a second save', { harm: 'data' });
  // A finding two reviewers raised, and a harness fact with the id of one that may be put off.
  const item = (member, text) => ({ member, id: 'spinner', file: SPINNER.file, line: 10, text, severity: 'blocking' });
  const spinner = { ...SPINNER, members: ['opus', 'sol'], upheldBy: ['opus', 'sol'], memberEvidence: [item('opus', SPINNER.text), { ...item('sol', 'a second preview leaves a spinner on top'), newEvidence: 'seen on every upload' }] };
  const build = { id: 'spinner', severity: 'blocking', issue: 'missing ;', harness: true };
  const { fixNow, putOff, roles, records } = await held(t, { open: [data, build, spinner, TOOLTIP], judge: answer(ruling('spinner', 'follow-up'), ruling('tooltip', 'fix-now')) });
  assert.deepEqual([fixNow.map((f) => f.id), putOff.map((f) => f.id)], [['lost', 'spinner', 'tooltip'], ['spinner']]);
  assert.ok(fixNow.includes(build), 'the harness fact is fixed now');
  assert.match(roles[1][1], /a second preview leaves a spinner on top[^\n]*seen on every upload/, 'the judge reads every reviewer');
  assert.deepEqual(roles.map(([role]) => role), ['case', 'judge']);
  assert.match(roles[1][1], /the implementer made no case/);
  assert.ok(roles.every(([, task]) => /spinner covers/.test(task) && !/text is gone/.test(task)), 'what may never be put off is not asked about');
  assert.deepEqual([records[0].judge, records[0].rulings.map((r) => r.outcome)], [{ entry: 'opus', model: 'claude-opus-5-5' }, ['follow-up', 'fix-now']]);
});

test('not held: no readable answer, a changed file or a commit; everything is fixed now, nothing is undone, and the record says why', async (t) => {
  const writes = ({ dir }, role) => role === 'case' && fs.writeFileSync(path.join(dir, 'edit.js'), 'x');
  const commits = ({ git }, role) => role === 'judge' && git('commit', '-q', '--allow-empty', '-m', 'x');
  const putAllOff = answer(ruling('spinner', 'drop'), ruling('tooltip', 'drop'));
  for (const [options, why] of [[{ judge: () => 'no result' }, /no readable answer/], [{ judge: putAllOff, onRun: writes }, /changed the checkout/], [{ judge: putAllOff, onRun: commits }, /changed the checkout/]]) {
    const { fixNow, putOff, records, dir, gate } = await held(t, options);
    assert.deepEqual([fixNow.length, putOff.length], [2, 0]);
    assert.match(records[0].failed, why);
    assert.deepEqual(gate.rulings(), []);
    if (options.onRun === writes) assert.ok(fs.existsSync(path.join(dir, 'edit.js')));
  }
});

test('rulings that cannot be written do not hold', async (t) => {
  const blockFile = ({ config }, role) => role === 'judge' && fs.mkdirSync(metricsFile(config, COUNCIL_FILE), { recursive: true });
  const at = checkout(t);
  const gate = at.open();
  const out = await runCheckpoint(at.config, { gate, stage: 'pairVerify', story: 'S-1', round: 3, open: [SPINNER], ticket: '', diff: '', cwd: at.dir, log: () => {}, run: async ({ role }) => (blockFile(at, role), { output: role === 'judge' ? answer(ruling('spinner', 'drop'))() : '', entry: 'opus' }) });
  assert.deepEqual([out.putOff, gate.rulings()], [[], []]);
});

test('when nothing may be put off nobody is asked, and the checkpoint stays due', async (t) => {
  const { fixNow, roles, records } = await held(t, { open: [{ ...SPINNER, harm: 'crash' }], judge: () => assert.fail('nobody is asked') });
  assert.deepEqual([fixNow.length, roles, records], [1, [], []]);
});

// ---------------------------------------------------------------------------------------------
// The recorded problems
// ---------------------------------------------------------------------------------------------

test('replay: the rulings the owner was shown for the recorded problems', () => {
  // The evidence is older than `harm` and the judge: both are added here.
  const [[lost], spinners, [picture]] = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/gate-evidence.json'), 'utf8')).rounds.map((r) => r.findings.map((f) => ({ ...f, text: f.issue, members: [f.member] })));
  assert.ok(neverSkip(lost), 'the lost message is an acceptance line: no judge is asked');
  const [a, b] = spinners;
  for (const text of [a.text, 'the spinner spins forever']) {
    const one = settleRulings([{ ...a, text }, b], [], [ruling(a.id, 'follow-up', { sameAs: b.id }), ruling(b.id, 'follow-up')], [], { story: 'S-1' });
    assert.deepEqual(one.map((r) => [r.outcome, r.raised.length]), [['follow-up', 2]], 'two reports of the spinner are one follow-up');
  }
  assert.ok(neverSkip({ ...picture, harm: 'data' }), 'the wrong picture, once its reviewer names the harm');
  assert.deepEqual(settleRulings([picture], [], [ruling(picture.id, 'drop', { harm: 'data' })], [], { story: 'S-1' }).map((r) => r.outcome), ['fix-now'], 'or once only the judge does');
});
