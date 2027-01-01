// The record of an implement run (lib/run-record.mjs): every ticket hears once how the run ended, also after a death, with a
// tracker that is down and next to another machine. The board's command is faked here; what it does is in
// scripts/board/test/flow.test.mjs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { seedTicket } from '../../pipeline/test/fixtures/tickets.mjs';
import { renderBody } from '../../board/lib/ticket-format.mjs';
import { extractTriage } from '../../review-gate/lib/triage-section.mjs';
import { batchFile, cleanDeliveredBatch, loadRun, plan, runTicket, runsDir, saveRun, sayReady } from '../lib/implement.mjs';
import { endedIn, finish, giveUp, isWorkOver, putAside, stopRecord, toSay } from '../lib/run-record.mjs';
import { stopRun } from '../lib/stop.mjs';

const DEAD_PID = 2 ** 22 + 7;
const AT = '2026-12-01T10:00:00.000Z';

// A checkout with tickets A-1 to A-4, and a board whose answers (exit codes) `exits` gives by "<command> <key>", 0 for the
// rest. `said` holds what each ticket was told.
function env(exits = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'run-record-'));
  const config = { root, stateDir: '.factory/state', board: { blockedLabel: 'needs-human', resolvedLabel: 'escalation-resolved' } };
  const inputs = [1, 2, 3, 4].map((n) => (seedTicket(root, { key: `A-${n}`, text: `# A-${n}: T\n`, number: n }), path.join(root, '.factory/state/board', `A-${n}`)));
  fs.mkdirSync(runsDir(config), { recursive: true });
  const calls = [];
  const told = [];
  const board = (cwd, key, args) => {
    calls.push(args.join(' '));
    const status = exits[`${args[0] === 'event' ? 'idle' : args[0]} ${key}`] ?? 0;
    const opt = (name) => args[args.indexOf(name) + 1];
    if (!status && args[0] === 'fail') {
      const { outcome, reason } = JSON.parse(fs.readFileSync(opt('--result'), 'utf8'));
      told.push(`${key} ${outcome}${args.includes('--waiting') ? ` <- ${opt('--waiting')}` : ''}`);
      assert.equal(typeof reason, 'string');
    } else if (!status) told.push(`${key} ${args.includes('--for') ? `waits for ${opt('--for')}` : args[0] === 'event' ? 'idle' : args[0]}`);
    return { status, stdout: '', stderr: '' };
  };
  const record = (more = {}) => ({ inputs, pr: true, epic: null, pid: DEAD_PID, startedAt: AT, finishedAt: null, ...more });
  const saved = () => JSON.parse(fs.readFileSync(batchFile(config), 'utf8'));
  return { root, config, inputs, calls, told, board, exits, record, saved, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
// What a run with these results tells its tickets, to the end.
const end = (e, results, more) => {
  const record = e.record(more);
  record.toSay = toSay(e.config, record, results);
  return finish(e.config, record, { board: e.board });
};
const stopped = (key, outcome = 'unresolved') => ({ key, outcome, reason: 'why' });
const waiting = (key, waitsFor, outcome = 'skipped') => ({ key, outcome, reason: `blocker ${waitsFor} ended`, waitsFor });

test('the end of a run: one stop that names who waits for it, and no ticket keeps a comment that says the factory works', () => {
  const e = env();
  try {
    assert.equal(end(e, [stopped('A-1'), waiting('A-2', 'A-1'), { key: 'A-3', outcome: 'done', pr: 'u' }, { key: 'A-4', outcome: 'skipped', reason: 'waits for its owner' }]), true);
    assert.deepEqual(e.told, ['A-1 unresolved <- A-2', 'A-2 waits for A-1', 'A-3 idle', 'A-4 idle']);
    assert.ok(e.saved().finishedAt);
    assert.equal(loadRun(e.config, 'A-2').waitsFor, 'A-1', 'board sync looks there');
  } finally {
    e.cleanup();
  }
});

test('nobody waits for silence: a stop its ticket does not get goes to the first ticket that waits for it', () => {
  // The ticket is in a status that belongs to people, so nobody is asked there.
  const e = env({ 'fail A-1': 3, 'idle A-2': 3, 'fail A-2': 3 });
  const nobody = (key, args) => (args.includes('A-1') || args.includes('A-2') ? 3 : 0);
  const board = (cwd, key, args) => (args[0] === 'event' && nobody(key, args.slice(3)) ? { status: 3, stderr: '' } : e.board(cwd, key, args));
  const run = (results) => {
    e.told.length = 0;
    const record = e.record();
    record.toSay = toSay(e.config, record, results);
    assert.equal(finish(e.config, record, { board }), true);
    return e.told;
  };
  try {
    assert.deepEqual(run([stopped('A-1'), waiting('A-2', 'A-1'), waiting('A-3', 'A-1'), waiting('A-4', 'A-1')]), ['A-3 held-up <- A-4', 'A-4 waits for A-3']);
    // One cause that stops every ticket is said as what it is.
    assert.deepEqual(run([stopped('A-1', 'no-disk'), waiting('A-3', 'A-1', 'no-disk'), waiting('A-4', 'A-1', 'no-disk')]), ['A-3 no-disk <- A-4', 'A-4 waits for A-3']);
  } finally {
    e.cleanup();
  }
});

test('a death between two stops, and a tracker that is down: only what was not said is said, and the record stays until then', () => {
  const e = env({ 'fail A-2': 1, 'idle A-4': 1 });
  try {
    saveRun(e.config, 'A-4', { outcome: 'done', pr: 'u', unsaid: null });
    assert.equal(end(e, [stopped('A-1'), stopped('A-2'), waiting('A-3', 'A-2'), { key: 'A-4', outcome: 'done', pr: 'u' }]), false);
    assert.deepEqual(e.told, ['A-1 unresolved'], 'who waits for A-2 is told with it');
    assert.equal(e.saved().finishedAt, null);
    assert.equal(isWorkOver(e.saved()), true, 'a resume starts no worker');
    e.told.length = 0;
    for (const k of Object.keys(e.exits)) delete e.exits[k];
    const again = e.saved();
    assert.equal(finish(e.config, again, { board: e.board }), true);
    assert.deepEqual(e.told, ['A-2 unresolved <- A-3', 'A-3 waits for A-2', 'A-4 idle']);
    const ids = e.calls.filter((c) => c.startsWith('fail A-2')).map((c) => /--id (\S+)/.exec(c)[1]);
    assert.equal(ids[0], ids[1], 'a stop that did reach the ticket is known by its id');
  } finally {
    e.cleanup();
  }
});

test('a ready its worker could not say is said at the end of the run', () => {
  const e = env();
  try {
    saveRun(e.config, 'A-1', { outcome: 'done', pr: 'u', unsaid: { root: e.root, args: ['review', 'A-1', '--pr', 'u'] } });
    assert.equal(end(e, [{ key: 'A-1', outcome: 'done', pr: 'u' }]), true);
    assert.deepEqual([e.calls, loadRun(e.config, 'A-1').unsaid], [['review A-1 --pr u'], null]);
  } finally {
    e.cleanup();
  }
});

test('a new run says first what an earlier one still has to say, keeps what it did not do, and puts it back at its end', () => {
  const e = env();
  try {
    // A-1 stopped and the tracker was down. Below it, a run that died while it worked on A-2 and A-3.
    const dead = e.record({ inputs: e.inputs.slice(1, 3) });
    const untold = e.record({ inputs: e.inputs.slice(0, 1), previous: dead, toSay: [{ key: 'A-1', says: 'stop', id: 'failed:x', outcome: 'unresolved', reason: 'why' }] });
    const now = e.record({ inputs: e.inputs.slice(1, 2), previous: untold });
    putAside(e.config, now, ['A-2'], { board: e.board });
    assert.deepEqual(e.told, ['A-1 unresolved', 'A-3 idle'], 'A-2 is the new run\'s');
    e.told.length = 0;
    now.toSay = toSay(e.config, now, [{ key: 'A-2', outcome: 'done', pr: 'u' }]);
    assert.equal(finish(e.config, now, { board: e.board }), true);
    const left = e.saved();
    assert.deepEqual([left.inputs, left.finishedAt, left.previous], [[e.inputs[2]], null, undefined], 'the dead run goes on with A-3');
  } finally {
    e.cleanup();
  }
});

test('an outage comes back after another run, without a word on its tickets; a run that is taken up whole does not', () => {
  const e = env();
  try {
    const outage = () => e.record({ inputs: e.inputs.slice(0, 2), outage: { at: AT } });
    const now = e.record({ inputs: e.inputs.slice(2), previous: outage() });
    putAside(e.config, now, ['A-3', 'A-4'], { board: e.board });
    assert.deepEqual(e.told, []);
    finish(e.config, now);
    assert.deepEqual([e.saved().inputs.length, e.saved().finishedAt, Boolean(e.saved().outage)], [2, null, true]);
    const all = e.record({ previous: outage() });
    putAside(e.config, all, ['A-1'], { over: ['A-2'], board: e.board });
    finish(e.config, all);
    assert.ok(e.saved().finishedAt, 'A-2 is done or closed');
    // A ticket the new run only skips (a check of what was not delivered) is still the old run's.
    const skips = e.record({ inputs: e.inputs.slice(0, 1), previous: outage() });
    putAside(e.config, skips, [], { board: e.board });
    finish(e.config, skips);
    assert.equal(e.saved().inputs.length, 2);
  } finally {
    e.cleanup();
  }
});

test('a run that died too often is told once, as its own: a ticket that had its result is told that one', () => {
  const e = env();
  try {
    saveRun(e.config, 'A-1', { outcome: 'unresolved', reason: 'why', finishedAt: '2026-12-01T10:30:00.000Z' });
    saveRun(e.config, 'A-2', { outcome: 'blocked', reason: 'an earlier run\'s', finishedAt: '2026-11-01T10:30:00.000Z' });
    saveRun(e.config, 'A-4', { outcome: 'done', pr: 'u', finishedAt: '2026-12-01T10:30:00.000Z' });
    const record = e.record({ resumes: 3 });
    giveUp(e.config, record);
    assert.equal(finish(e.config, record, { board: e.board }), true);
    assert.deepEqual(e.told, ['A-1 unresolved', 'A-2 error <- A-3', 'A-3 waits for A-2', 'A-4 idle']);
    assert.ok(e.calls.filter((c) => c.startsWith('fail') || c.includes('--for')).every((c) => c.includes('--own')), 'never over what another machine says');
    // In an epic a merged ticket is at no end before its unit's pull request is ready.
    e.told.length = 0;
    const epicFile = path.join(runsDir(e.config), 'epics', 'epic-9.json');
    fs.mkdirSync(path.dirname(epicFile), { recursive: true });
    const unit = { id: 'all', keys: ['A-4'], status: 'running' };
    for (const [status, want] of [['running', 'A-4 error'], ['done', 'A-4 idle']]) {
      fs.writeFileSync(epicFile, JSON.stringify({ epic: 'epic-9', units: { all: { ...unit, status } } }));
      const inEpic = e.record({ inputs: e.inputs.slice(3), epic: { key: 'epic-9' } });
      giveUp(e.config, inEpic);
      finish(e.config, inEpic, { board: e.board });
      assert.equal(e.told.at(-1), want, status);
    }
  } finally {
    e.cleanup();
  }
});

test('implement stop: its tickets no longer say that the factory works on them, what was not told stays open, and the run before it is back', () => {
  const e = env();
  const stop = () => stopRun(e.config, { runsDir: runsDir(e.config), batchFile: batchFile(e.config), kill: () => true, alive: () => false, cleanup: () => ({ daemons: 0, slots: [] }), board: e.board });
  try {
    const before = e.record({ inputs: e.inputs.slice(2, 3) });
    fs.writeFileSync(batchFile(e.config), JSON.stringify(e.record({ inputs: e.inputs.slice(0, 2), previous: before })));
    stop();
    assert.deepEqual([e.told, e.saved()], [['A-1 idle', 'A-2 idle'], before]);
    e.exits['fail A-1'] = 1;
    fs.writeFileSync(batchFile(e.config), JSON.stringify(e.record({ inputs: e.inputs.slice(0, 1), toSay: [{ key: 'A-1', says: 'stop', id: 'failed:x', outcome: 'unresolved', reason: 'why' }] })));
    stop();
    assert.equal(e.saved().finishedAt, null);
  } finally {
    e.cleanup();
  }
});

test('a stopped run tells what its tickets had come to, and leaves the others idle', () => {
  const e = env();
  const since = '2026-12-01T10:30:00.000Z';
  try {
    saveRun(e.config, 'A-1', { outcome: 'needs-decision', reason: 'which?', finishedAt: since });
    saveRun(e.config, 'A-2', { outcome: 'done', pr: 'u', finishedAt: since, unsaid: { root: e.root, args: ['review', 'A-2', '--pr', 'u'] } });
    saveRun(e.config, 'A-3', { outcome: 'stopped', finishedAt: since });
    assert.equal(stopRecord(e.config, e.record(), { board: e.board }), true);
    assert.deepEqual(e.told, ['A-1 needs-decision', 'A-2 review', 'A-3 idle', 'A-4 idle']);
    // Also one the run had not come to: nothing starts a stopped run's tickets again by itself.
    assert.deepEqual(e.calls.slice(2), ['event A-3 idle --stopped', 'event A-4 idle --stopped']);
  } finally {
    e.cleanup();
  }
});

test('a death between two tries is no end: the ticket goes on where it was, a stop leaves it idle, and after the last try it is a stop', async () => {
  const e = env();
  const config = { ...e.config, baseRef: 'main', implement: { branchPrefix: 'feat/', worktreeDir: '../{repo}-wt', worker: { maxRetries: 1, retryDelaySec: 1 } } };
  const script = path.join(e.root, 'worker.mjs');
  const story = { key: 'A-1', file: e.inputs[0], base: 'main', branch: 'feat/a-1', worktree: e.root };
  const record = e.record({ inputs: e.inputs.slice(0, 1) });
  const planned = () => plan(config, record.inputs, { checkPrState: false, endedIn: (key) => endedIn(config, record, key) })[0];
  const dies = async () => {
    throw new Error('died in the wait');
  };
  try {
    for (const outcome of ['error', 'not-delivered', 'fv-interrupted']) {
      fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(process.argv[process.argv.indexOf('--result') + 1], JSON.stringify({ key: 'A-1', outcome: '${outcome}', reason: 'why' }));`);
      await assert.rejects(runTicket(config, story, { script, wait: dies }), /died in the wait/);
      assert.equal(loadRun(config, 'A-1').outcome, outcome);
      assert.deepEqual([endedIn(config, record, 'A-1'), planned().skip, planned().resume], [null, null, true], outcome);
    }
    stopRecord(config, record, { board: e.board });
    assert.deepEqual(e.told, ['A-1 idle'], 'a person stopped the run, so nobody is asked');
    await runTicket(config, story, { script, wait: async () => {} });
    assert.equal(endedIn(config, record, 'A-1').outcome, 'fv-interrupted');
    assert.match(planned().skip, /ended fv-interrupted in this run/);
  } finally {
    e.cleanup();
  }
});

test('a full disk after a death between two tries: once answered, the ticket goes on where it was', () => {
  const e = env();
  const config = { ...e.config, baseRef: 'main', implement: { branchPrefix: 'feat/', worktreeDir: '../{repo}-wt' } };
  const meta = path.join(e.inputs[0], 'meta.json');
  const ticket = JSON.parse(fs.readFileSync(meta, 'utf8'));
  fs.writeFileSync(meta, JSON.stringify({ ...ticket, issue: { ...ticket.issue, labels: ['story', 'escalation-resolved'] } }));
  const after = (rec) => {
    saveRun(config, 'A-1', { worktree: e.root, isRetrying: true, finishedAt: AT, phase: null, ...rec });
    toSay(config, e.record(), [stopped('A-1', 'no-disk')]);
    const [s] = plan(config, e.inputs.slice(0, 1), { checkPrState: false });
    return [loadRun(config, 'A-1').outcome, loadRun(config, 'A-1').isRetrying, s.skip, s.resume];
  };
  try {
    assert.deepEqual(after({ outcome: 'error', reason: 'died' }), ['no-disk', null, null, true]);
    // The push was refused: the delivery goes on, and nothing is built again.
    assert.deepEqual(after({ outcome: 'not-delivered', phase: 'push' }), ['not-delivered', true, null, true]);
    // No agent had started there: it starts as it would have.
    assert.deepEqual(after({ outcome: 'hold-failed' }), ['hold-failed', true, null, false]);
    assert.deepEqual(after({ outcome: 'unresolved', isRetrying: null }), ['unresolved', null, null, false], 'a result that was final stays');
  } finally {
    e.cleanup();
  }
});

test('a new run takes a ticket up: one that waits for it hears nothing until that run has ended', () => {
  const e = env();
  const nobody = (cwd, key, args) => (args.includes('--for') ? { status: 3, stderr: '' } : e.board(cwd, key, args));
  try {
    const untold = e.record({ inputs: [], toSay: [{ key: 'A-1', says: 'stop', id: 'failed:x', outcome: 'unresolved', reason: 'why' }, { key: 'A-2', says: 'waiting', waitsFor: 'A-1', outcome: 'skipped', id: 'failed:x' }] });
    const now = e.record({ inputs: e.inputs.slice(0, 1), previous: untold });
    putAside(e.config, now, ['A-1'], { board: nobody });
    assert.deepEqual(e.told, [], 'A-1 is worked on, so nobody is asked about it');
    finish(e.config, now);
    const left = e.saved();
    assert.equal(finish(e.config, left, { board: e.board }), true);
    assert.deepEqual(e.told, ['A-2 waits for A-1']);
  } finally {
    e.cleanup();
  }
});

test('held up: the reason names why nobody can be asked', () => {
  const e = env();
  const board = (cwd, key, args) => (args.includes('--for') ? { status: 3, stderr: 'A-1 is in a status that belongs to people.\n' } : e.board(cwd, key, args));
  try {
    const record = e.record();
    record.toSay = toSay(e.config, record, [waiting('A-2', 'A-1')]);
    finish(e.config, record, { board });
    assert.match(record.toSay[0].reason, /^it waits for A-1, and nobody can be asked there: A-1 is in a status that belongs to people$/);
  } finally {
    e.cleanup();
  }
});

// ---------------------------------------------------------------------------------------------
// The real commands against a fake tracker that several machines share
// ---------------------------------------------------------------------------------------------

const COLUMNS = ['Backlog', 'Ready', 'In Progress', 'Testing', 'Pending Review', 'Failed', 'Done'];
const FAKE_GH = fileURLToPath(new URL('../../board/test/fixtures/fake-gh.mjs', import.meta.url));
const CLI = (stage) => fileURLToPath(new URL(`../../${stage}/${stage}.mjs`, import.meta.url));

// AB-1 to AB-3 in Ready, AB-2 blocked by AB-1. `machine(name)` is a checkout of its own: { implement, board, config }.
function shared(issues = {}, settings = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-record-e2e-'));
  const stateFile = path.join(tmp, 'gh.json');
  const ticket = (n, body = 'Text.') => ({ title: `AB-${n}: Ticket ${n}`, body, labels: ['story'], item: `I${n}`, column: 'Ready', comments: [], updatedAt: '2026-12-01T00:00:00Z' });
  const all = { 1: ticket(1), 2: ticket(2, '* **Blocked by:** AB-1\n\nText.'), 3: ticket(3) };
  for (const [n, more] of Object.entries(issues)) Object.assign((all[n] ??= ticket(n)), more);
  fs.writeFileSync(stateFile, JSON.stringify({ repo: 'acme/shop', login: 'me', options: Object.fromEntries(COLUMNS.map((name, i) => [name, `opt-${i}`])), issues: all }));
  fs.mkdirSync(path.join(tmp, 'bin'));
  fs.writeFileSync(path.join(tmp, 'bin', 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH}" "$@"\n`, { mode: 0o755 });
  const gh = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  const edit = (fn) => {
    const state = gh();
    fn(state.issues, state);
    fs.writeFileSync(stateFile, JSON.stringify(state));
  };
  const machine = (name) => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
    fs.mkdirSync(path.join(root, '.tmp'));
    fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ baseRef: 'main', tickets: { repo: 'acme/shop' }, board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1, projectTitle: 'Shop board' }, prune: { enabled: false }, ...settings }));
    fs.writeFileSync(path.join(root, '.gitignore'), '.factory/state/\n.tmp/\n');
    for (const args of [['init', '-q', '-b', 'main'], ['remote', 'add', 'origin', 'https://github.com/acme/shop.git'], ['add', '-A'], ['commit', '-qm', 'init']]) spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: root });
    const env = { ...process.env, PATH: `${path.join(tmp, 'bin')}:${process.env.PATH}`, FAKE_GH_STATE: stateFile, PIPELINE_ROOT: root, PIPELINE_BOARD_OWNER: `me@${name}`, PIPELINE_BOARD: '1', FACTORY_PRUNE: '0' };
    // The free space is checked only outside the temp folder: here the folder is another one. Nothing is pruned (enabled: false).
    const disk = { FACTORY_PRUNE: '1', TMPDIR: path.join(root, '.tmp') };
    const cli = (stage) => (args, more = {}) => spawnSync(process.execPath, [CLI(stage), ...args.split(' ')], { cwd: root, encoding: 'utf8', env: { ...env, ...more } });
    return { root, config: { root, stateDir: '.factory/state' }, implement: cli('implement'), board: cli('board'), disk };
  };
  return { gh, edit, machine, issue: (n) => gh().issues[n], body: (n) => gh().issues[n].comments.at(-1)?.body ?? '', cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

test('a full disk is one stop, which names who waits for it; its answer brings them along, on another machine too', () => {
  const answered = { labels: ['story', 'escalation-resolved'], column: 'Failed', comments: [{ id: 5, body: `The pipeline stopped.\n\n<!-- pipeline-board:${JSON.stringify({ seq: 3, owner: 'me@one', event: 'failed', column: 'failed' })} -->` }] };
  const f = shared({ 1: answered }, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    const r = one.implement('run AB-1 AB-2 AB-3', one.disk);
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(f.body(1), /^The pipeline stopped: \*\*no-disk\*\* \(only [\d.]+ GB free/);
    assert.match(f.body(1), /^These tickets wait for this one: AB-2, AB-3\.$/m);
    assert.deepEqual([1, 2, 3].map((n) => [f.issue(n).column, f.issue(n).labels.join()]), [['Failed', 'story,needs-human'], ['Ready', 'story'], ['Ready', 'story']]);
    for (const n of [2, 3]) assert.match(f.body(n), /^This ticket waits for \*\*AB-1\*\*, which needs an answer first\.$/m);
    assert.ok(JSON.parse(fs.readFileSync(batchFile(one.config), 'utf8')).finishedAt);
    const before = f.gh().issues;
    for (const _ of [1, 2]) one.board('sync');
    assert.deepEqual(f.gh().issues, before, 'a sync changes nothing on them');

    const two = f.machine('two');
    const unanswered = two.implement('run AB-1 --dry-run').stdout;
    assert.match(unanswered, /AB-1 +skip: waiting for a person/);
    assert.doesNotMatch(unanswered, /AB-2/, 'nothing comes along before the answer');
    f.edit((issues) => (issues[1].labels = ['story', 'escalation-resolved']));
    const along = two.implement('run AB-1 --dry-run');
    assert.match(along.stdout, /AB-2, AB-3 waited for AB-1 and run along with it\./, along.stdout + along.stderr);
    assert.match(along.stdout, /2\. AB-2 +feat\/ab-2 <- feat\/ab-1[\s\S]*AB-3 +feat\/ab-3 <- main/);
  } finally {
    f.cleanup();
  }
});

test('a ticket another machine works on never changes: not by a claim that is refused, nor by a run that is stopped or dies', () => {
  const f = shared();
  try {
    const one = f.machine('one');
    const two = f.machine('two');
    one.board('claim AB-1');
    const theirs = f.issue(1);
    const r = two.implement('run AB-1 AB-2');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(f.body(2), /^This ticket waits for \*\*AB-1\*\*\.$/m);
    assert.equal(f.issue(2).column, 'Ready');
    // Runs of this machine that never got to their claims.
    const dies = () => fs.writeFileSync(batchFile(two.config), JSON.stringify({ inputs: [1, 3].map((n) => path.join(two.root, '.factory/state/board', `AB-${n}`)), pid: DEAD_PID, startedAt: AT, finishedAt: null, resumes: 3 }));
    two.board('claim AB-3');
    dies();
    two.implement('resume --give-up');
    assert.match(f.body(3), /^The pipeline stopped: \*\*error\*\* \(the run died 4 times before it ended\)/, 'its own ticket is told');
    const told = f.issue(3);
    dies();
    two.implement('resume --give-up');
    dies();
    two.implement('stop');
    assert.deepEqual([f.issue(1), f.issue(3)], [theirs, told]);
  } finally {
    f.cleanup();
  }
});

test('a stop in a run of an epic that only another machine has is left to that machine', () => {
  const body = `The pipeline stopped.\n\n<!-- pipeline-board:${JSON.stringify({ seq: 3, owner: 'me@one', event: 'failed', column: 'failed', waiting: ['AB-3'], epic: 'epic-9' })} -->`;
  const f = shared({ 1: { labels: ['story', 'escalation-resolved'], comments: [{ id: 5, body }] } });
  try {
    const two = f.machine('two');
    const r = two.implement('run AB-1');
    assert.deepEqual([r.status, f.body(1)], [0, body], r.stderr);
    assert.match(r.stdout, /AB-1 is part of a run of epic-9 on another machine/);
    assert.match(two.implement('run AB-1 --standalone --dry-run').stdout, /1\. AB-1 +feat\/ab-1 <- main/);
  } finally {
    f.cleanup();
  }
});

test('a ticket of an epic whose run did not finish goes on with that run: its tickets and its PR setting, and nothing else', () => {
  const parent = 'epic-shop';
  const ofEpic = (key) => renderBody({ key, type: 'story', title: key, slug: key, source: null, parent }, `# ${key}\n`);
  const f = shared({ 1: { ...ofEpic('AB-1'), labels: ['story', 'escalation-resolved'] }, 2: ofEpic('AB-2'), 4: ofEpic('AB-4') });
  try {
    const one = f.machine('one');
    const record = { epic: parent, status: 'failed', keys: ['AB-1', 'AB-2'], pr: true, shape: { kind: 'groups', planned: true }, units: { cart: { id: 'cart', keys: ['AB-1', 'AB-2'], status: 'failed', prCheckHead: 'abc' } }, stories: { 'AB-2': { merged: true } } };
    fs.mkdirSync(path.join(runsDir(one.config), 'epics'), { recursive: true });
    const stateFile = path.join(runsDir(one.config), 'epics', `${parent}.json`);
    fs.writeFileSync(stateFile, JSON.stringify(record));
    const r = one.implement('run AB-1 AB-4 --dry-run');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /AB-4 is not in the unfinished run of /);
    assert.match(r.stdout, /Going on with the unfinished run of .*: AB-1, AB-2\n[^]*Delivery: bug groups/);
    assert.doesNotMatch(r.stdout.split('Delivery')[1], /AB-4/);
    const mixed = one.implement('run AB-1 AB-3');
    assert.deepEqual([mixed.status, /AB-3 is no part of it/.test(mixed.stderr)], [2, true], mixed.stderr);
    assert.match(one.implement('run AB-1 AB-3 --standalone --dry-run').stdout, /AB-1 +feat\/ab-1 <- main[\s\S]*AB-3 +feat\/ab-3 <- main/);
    // The run's record keeps the PR setting. It ends at the disk check here.
    fs.writeFileSync(path.join(one.root, '.factory/config.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(one.root, '.factory/config.json'), 'utf8')), prune: { enabled: false, minFreeGb: 1e9 } }));
    const full = one.implement('run AB-1', one.disk);
    assert.equal(full.status, 75, full.stdout + full.stderr);
    const { epic, pr, named } = JSON.parse(fs.readFileSync(batchFile(one.config), 'utf8'));
    assert.deepEqual([epic.key, epic.only, pr, named], [parent, null, true, ['AB-1']], 'the others are brought along, not named');
    assert.match(f.body(1), new RegExp(`"epic":"${parent}"`), 'and its stop names the epic');
    assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).units.cart.prCheckHead, undefined, 'the answer makes the unit forget its PR check');
  } finally {
    f.cleanup();
  }
});

test('an epic whose tickets are all merged, but without their pull request, is gone on with when one of them is given', () => {
  const body = (key) => renderBody({ key, type: 'story', title: key, slug: key, source: null, parent: 'epic-shop' }, `# ${key}\n`);
  const f = shared({ 1: body('AB-1'), 2: { ...body('AB-2'), state: 'CLOSED' } }, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    for (const key of ['AB-1', 'AB-2']) one.board(`fetch ${key}`);
    spawnSync('git', ['branch', 'feat/ab-1'], { cwd: one.root });
    fs.mkdirSync(path.join(runsDir(one.config), 'epics'), { recursive: true });
    saveRun(one.config, 'AB-1', { status: 'finished', outcome: 'done', branch: 'feat/ab-1' });
    fs.writeFileSync(path.join(runsDir(one.config), 'epics', 'epic-shop.json'), JSON.stringify({ epic: 'epic-shop', status: 'failed', keys: ['AB-1', 'AB-2'], pr: true, shape: { kind: 'groups', planned: true }, units: { cart: { id: 'cart', keys: ['AB-1', 'AB-2'], status: 'failed' } }, stories: { 'AB-1': { merged: true } } }));
    // The full disk is the step right before the epic runs: a run with nothing to do never gets there.
    const r = one.implement('run AB-1', one.disk);
    assert.equal(r.status, 75, r.stdout + r.stderr);
    assert.match(f.body(1), /^The pipeline stopped: \*\*no-disk\*\*/);
  } finally {
    f.cleanup();
  }
});

// What a worker of this machine left on its ticket, as the run's own process would have it.
const ended = (m, key, more) => saveRun(m.config, key, { status: 'finished', finishedAt: new Date().toISOString(), ...more });
const PR_URL = 'https://github.com/acme/shop/pull/7';
const OPEN_PR = { number: 7, url: PR_URL, title: 'x', state: 'OPEN', isDraft: false, labels: [], headRefName: 'main', baseRefName: 'main' };

test('a run that dies over several lives keeps what its tickets came to: a delivered one stays ready, a stopped one is not run again', () => {
  const f = shared({}, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    for (const key of ['AB-1', 'AB-2', 'AB-3']) one.board(`fetch ${key}`);
    one.board('claim AB-1 AB-2 AB-3');
    f.edit((issues, state) => (state.prs = [OPEN_PR]));
    const first = new Date(Date.now() - 60_000).toISOString();
    const inputs = [1, 2, 3].map((n) => path.join(one.root, '.factory/state/board', `AB-${n}`, 'story.md'));
    const died = (more = {}) => fs.writeFileSync(batchFile(one.config), JSON.stringify({ inputs, extraSources: [], base: 'main', parallel: 1, pr: true, delivery: 'story', epic: null, pid: DEAD_PID, startedAt: first, finishedAt: null, ...more }));
    ended(one, 'AB-2', { outcome: 'done', pr: PR_URL, branch: 'main' });
    ended(one, 'AB-3', { outcome: 'unresolved', reason: 'the reviewer said no', findings: [] });
    one.board(`review AB-2 --pr ${PR_URL}`);
    assert.match(f.body(2), /^## Ready for review/);
    died({ resumes: 1 });
    const again = one.implement('resume', one.disk);
    assert.equal(JSON.parse(fs.readFileSync(batchFile(one.config), 'utf8')).startedAt, first, 'one run, whatever became of its processes');
    // The full disk ends this life right before the workers. The one that had stopped is not among those that would start.
    assert.match(again.stdout, /AB-3 +skip: ended unresolved in this run/, again.stdout + again.stderr);
    assert.match(f.body(3), /^The pipeline stopped: \*\*unresolved\*\* \(the reviewer said no\)/);
    assert.match(f.body(1), /\*\*no-disk\*\*/);

    // Its next worker dies with the run.
    one.board('claim AB-1');
    saveRun(one.config, 'AB-1', { status: 'running', outcome: null, finishedAt: null });
    // The record as the resume itself wrote it.
    const lived = JSON.parse(fs.readFileSync(batchFile(one.config), 'utf8'));
    fs.writeFileSync(batchFile(one.config), JSON.stringify({ ...lived, pid: DEAD_PID, finishedAt: null, toSay: undefined, resumes: 3 }));
    const over = one.implement('resume --give-up');
    assert.match(f.body(1), /\*\*error\*\* \(the run died 4 times/, over.stdout + over.stderr);
    assert.match(f.body(2), /^## Ready for review/, 'never "waits for AB-1"');
    assert.equal(f.issue(2).column, 'Pending Review');
  } finally {
    f.cleanup();
  }
});

test('a recheck that cannot start, or keeps dying: the first is for the terminal, the second is heard in place of the ready comment', () => {
  const f = shared({}, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    f.edit((issues, state) => (state.prs = [OPEN_PR]));
    one.board('claim AB-1');
    ended(one, 'AB-1', { outcome: 'done', pr: PR_URL, branch: 'main', worktree: one.root });
    one.board(`review AB-1 --pr ${PR_URL}`);
    const delivered = f.issue(1);
    const r = one.implement('run AB-1 --recheck', one.disk);
    assert.deepEqual([r.status, /Not started: only/.test(r.stderr)], [75, true], r.stdout + r.stderr);
    assert.deepEqual([f.issue(1), loadRun(one.config, 'AB-1').outcome], [delivered, 'done']);

    const inputs = [path.join(one.root, '.factory/state/board/AB-1/story.md')];
    const dies = (more) => fs.writeFileSync(batchFile(one.config), JSON.stringify({ inputs, pr: true, epic: null, pid: DEAD_PID, startedAt: AT, finishedAt: null, resumes: 3, ...more }));
    saveRun(one.config, 'AB-1', { outcome: null, finishedAt: null, phase: 'ci-wait' });
    dies();
    const notOurs = one.implement('resume --give-up');
    assert.deepEqual(f.issue(1), delivered, 'only a recheck speaks in place of a ready comment');
    assert.match(notOurs.stdout, /Not told, something else stands there by now: AB-1/);
    dies({ recheck: true });
    const told = one.implement('resume --give-up');
    assert.match(f.body(1), /^The pipeline stopped: \*\*error\*\*/, told.stdout + told.stderr);
    assert.doesNotMatch(told.stdout, /Not told/);
  } finally {
    f.cleanup();
  }
});

test('an answered ticket that the unfinished run of its epic does not know runs on its own, also from the requeue', () => {
  const ofEpic = (key) => renderBody({ key, type: 'story', title: key, slug: key, source: null, parent: 'epic-shop' }, `# ${key}\n`);
  const f = shared({ 1: ofEpic('AB-1'), 4: { ...ofEpic('AB-4'), labels: ['story', 'escalation-resolved'], column: 'Failed' } }, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    fs.mkdirSync(path.join(runsDir(one.config), 'epics'), { recursive: true });
    fs.writeFileSync(path.join(runsDir(one.config), 'epics', 'epic-shop.json'), JSON.stringify({ epic: 'epic-shop', status: 'failed', keys: ['AB-1'], pr: true, shape: { kind: 'groups', planned: true }, units: {}, stories: {} }));
    const r = one.implement('requeue', one.disk);
    // The full disk is the step right before the workers: the ticket was taken up.
    assert.match(f.body(4), /^The pipeline stopped: \*\*no-disk\*\*/, r.stdout + r.stderr);
    assert.doesNotMatch(f.body(4), /"epic"/, 'and by no run of the epic');
  } finally {
    f.cleanup();
  }
});

test('an answered ticket with a pull request: its rejection is on the ticket before it runs, and the next requeue takes one where it could not be stored', () => {
  const f = shared({ 1: { labels: ['story', 'escalation-resolved'], column: 'Failed' } }, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const one = f.machine('one');
    f.edit((issues, state) => Object.assign(state, { prs: [OPEN_PR], refusedBodies: 3 }));
    one.board('fetch AB-1');
    ended(one, 'AB-1', { outcome: 'ci-red', pr: PR_URL, branch: 'main', worktree: one.root });
    const refused = one.implement('run AB-1 --pr', one.disk);
    assert.match(refused.stdout + refused.stderr, /the rejection of \S+ could not be recorded/);
    assert.deepEqual([f.issue(1).column, f.issue(1).labels.join()], ['Ready', 'story,escalation-resolved']);
    assert.match(f.body(1), /^The factory is not working on this ticket now\./);
    assert.doesNotMatch(f.issue(1).body, /requeue/);

    const r = one.implement('requeue', one.disk);
    // The full disk is the step right before the workers: the ticket was taken up.
    assert.match(f.body(1), /^The pipeline stopped: \*\*no-disk\*\*/, r.stdout + r.stderr);
    const [reopen, ...more] = extractTriage(f.issue(1).body).reopens;
    assert.deepEqual([reopen.source, reopen.pr, more.length], ['requeue', PR_URL, 0], 'the review gate never lets this pull request merge itself');
  } finally {
    f.cleanup();
  }
});

test('--takeover is for the ticket it was given for: one that comes along stays with the machine that has it', () => {
  const body = `The pipeline stopped.\n\n<!-- pipeline-board:${JSON.stringify({ seq: 3, owner: 'me@one', event: 'failed', column: 'failed', waiting: ['AB-3'] })} -->`;
  const f = shared({ 1: { labels: ['story', 'escalation-resolved'], comments: [{ id: 5, body }] } }, { prune: { enabled: false, minFreeGb: 1e9 } });
  try {
    const [one, two] = [f.machine('one'), f.machine('two')];
    one.board('claim AB-3');
    const theirs = f.issue(3);
    const r = two.implement('run AB-1 --takeover --force', two.disk);
    assert.match(r.stdout, /AB-3 waited for AB-1 and runs along with it/, r.stdout + r.stderr);
    assert.match(f.body(1), /\*\*no-disk\*\*/);
    assert.deepEqual(f.issue(3), theirs);
  } finally {
    f.cleanup();
  }
});

test('a ready that the tracker did not take is kept with its command, and the worktree it is told from stays', async () => {
  const e = env();
  try {
    const say = (status) => sayReady(e.config, e.root, 'A-1', ['--pr', 'u'], { board: () => ({ status, stdout: '', stderr: 'down' }) });
    const cleaned = [];
    const clean = () => cleanDeliveredBatch(e.config, [{ key: 'A-1', deps: [] }], { cleanup: async (_, __, o) => void cleaned.push(o.label) });
    saveRun(e.config, 'A-1', { outcome: 'done', pr: 'u', created: { worktree: e.root, branch: 'x' } });
    assert.match(say(1)['A-1'], /was not told: down/);
    assert.deepEqual(loadRun(e.config, 'A-1').unsaid, { root: e.root, args: ['review', 'A-1', '--pr', 'u'] });
    await clean();
    assert.deepEqual(cleaned, []);
    say(0);
    assert.equal(loadRun(e.config, 'A-1').unsaid, null);
    await clean();
    assert.deepEqual(cleaned, ['A-1']);
  } finally {
    e.cleanup();
  }
});
