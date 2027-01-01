// `pipeline implement requeue` (lib/requeue.mjs) with fake board and implement runners, and the launchd
// plist of requeue-schedule.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { batchesFor, blockedReason, lastRequeue, requeue } from '../lib/requeue.mjs';
import { renderPlist } from '../requeue-schedule.mjs';

function env({ resolved = [], requeued = resolved, reopened = [], tickets = {}, epicRuns = {}, exit = () => 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'requeue-'));
  const config = { root, stateDir: '.factory/state', implement: {} };
  const calls = { board: [], runs: [], logs: [] };
  const deps = {
    log: (m) => calls.logs.push(m),
    board: (args) => {
      calls.board.push(args);
      return { status: 0, stdout: `Board synced.\n${JSON.stringify({ resolved, requeued: args[0] === 'sync' ? requeued : [], reopened })}\n` };
    },
    ticketOf: (key) => tickets[key] ?? { key, epic: null },
    epicRunOf: (epic) => epicRuns[epic] ?? null,
    runImplement: async (args) => {
      calls.runs.push(args);
      return exit(args);
    },
  };
  const runs = path.join(root, '.factory/state', 'implement');
  fs.mkdirSync(runs, { recursive: true });
  return { root, config, deps, calls, runs, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('nothing resolved: a no-op that exits 0 and starts nothing', async () => {
  const e = env();
  try {
    const r = await requeue(e.config, {}, e.deps);
    assert.deepEqual([r.status, r.exit], ['nothing', 0]);
    assert.deepEqual(e.calls.board, [['sync', '--json']]);
    assert.deepEqual(e.calls.runs, []);
    assert.equal(lastRequeue(e.config).last.status, 'nothing');
  } finally {
    e.cleanup();
  }
});

test('several resolved tickets run in one batch with the usual flags', async () => {
  const e = env({ resolved: ['BUG-1', 'BUG-3', 'SHOP-2'] });
  try {
    const r = await requeue(e.config, {}, e.deps);
    assert.equal(r.status, 'ran');
    assert.deepEqual(e.calls.runs, [['run', 'BUG-1', 'BUG-3', 'SHOP-2', '--parallel', 'auto', '--pr']]);
    assert.ok(e.calls.logs.some((l) => /Moved to Ready: BUG-1, BUG-3, SHOP-2/.test(l)));
    assert.equal(fs.existsSync(path.join(e.runs, 'requeue.lock')), false, 'the lock is released');
  } finally {
    e.cleanup();
  }
});

test('bug fixes reopened after the review gate run again with --force, apart from the resolved tickets', async () => {
  const e = env({ resolved: ['BUG-1'], reopened: ['BUG-7', 'BUG-1'], tickets: { 'BUG-7': { key: 'BUG-7', epic: 'epic-64' } }, epicRuns: { 'epic-64': { status: 'delivered', units: { g: { id: 'g', keys: ['BUG-7'], branch: 'bugfix/x/g' } } } } });
  try {
    const r = await requeue(e.config, {}, e.deps);
    assert.equal(r.status, 'ran');
    assert.deepEqual(e.calls.runs, [['run', 'BUG-1', '--parallel', 'auto', '--pr'], ['run', 'BUG-7', '--parallel', 'auto', '--pr', '--force']]);
    assert.ok(e.calls.logs.some((l) => /Reopened by a human after the review gate: BUG-7/.test(l)));
  } finally {
    e.cleanup();
  }
});

test('the tickets of an unfinished epic run go together, whatever their group; reopened fixes go per group', () => {
  const epicRuns = { 'epic-64': { status: 'running', units: { g1: { id: 'g1', keys: ['BUG-1', 'BUG-2'], branch: 'fix/g1' }, g2: { id: 'g2', keys: ['BUG-5'], branch: 'fix/g2' } } }, 'epic-9': { status: 'done', units: { a: { id: 'a', keys: ['BUG-9'] } } } };
  const tickets = { 'BUG-1': { epic: 'epic-64' }, 'BUG-2': { epic: 'epic-64' }, 'BUG-5': { epic: 'epic-64' }, 'BUG-9': { epic: 'epic-9' }, 'SHOP-2': { epic: null } };
  const split = (more) => batchesFor(['BUG-1', 'BUG-2', 'BUG-5', 'BUG-9', 'SHOP-2'], { ticketOf: (k) => tickets[k], epicRunOf: (k) => epicRuns[k], ...more });
  for (const status of ['running', 'failed', 'waiting', 'interrupted']) {
    epicRuns['epic-64'].status = status;
    assert.deepEqual(split().map((b) => [b.epic, b.unit, b.keys]), [[null, null, ['BUG-9', 'SHOP-2']], ['epic-64', null, ['BUG-1', 'BUG-2', 'BUG-5']]], status);
  }
  // One that run does not know (added to the epic since) runs on its own.
  epicRuns['epic-64'].keys = ['BUG-1', 'BUG-2'];
  assert.deepEqual(split().map((b) => [b.epic, b.keys, Boolean(b.isStandalone)]), [[null, ['BUG-9', 'SHOP-2'], false], ['epic-64', ['BUG-1', 'BUG-2'], false], [null, ['BUG-5'], true]]);
  delete epicRuns['epic-64'].keys;
  const batches = split({ isReopened: true });
  assert.deepEqual(
    batches.map((b) => [b.epic, b.unit, b.keys]),
    [
      [null, null, ['SHOP-2']],
      ['epic-64', 'g1', ['BUG-1', 'BUG-2']],
      ['epic-64', 'g2', ['BUG-5']],
      ['epic-9', 'a', ['BUG-9']],
    ],
  );
});

test('an active run or a provider outage here: skipped without touching the board', async () => {
  const e = env({ resolved: ['BUG-1'] });
  try {
    fs.writeFileSync(path.join(e.runs, 'batch.json'), JSON.stringify({ pid: process.pid, startedAt: 'now', finishedAt: null }));
    let r = await requeue(e.config, {}, e.deps);
    assert.equal(r.status, 'skipped');
    assert.match(r.reason, /an implement run is active/);
    assert.deepEqual([e.calls.board, e.calls.runs], [[], []]);

    fs.writeFileSync(path.join(e.runs, 'batch.json'), JSON.stringify({ pid: 999999, outage: { at: 'then' }, finishedAt: null }));
    fs.writeFileSync(path.join(e.runs, 'agent-outage.json'), JSON.stringify({ cli: 'claude', reason: 'usage limit', at: new Date().toISOString() }));
    r = await requeue(e.config, {}, e.deps);
    assert.match(r.reason, /agent provider is unavailable \(claude: usage limit/);
    fs.writeFileSync(path.join(e.runs, 'agent-outage.json'), JSON.stringify({ cli: 'claude', reason: 'usage limit', at: '2020-01-01T00:00:00Z' }));
    assert.equal(blockedReason(e.config), null, 'an old outage no longer blocks');
  } finally {
    e.cleanup();
  }
});

// One pass over a record nobody works on: what it starts for it, before the tickets a person resolved.
test('a run that died is resumed by the timer, recovery.maxRetries times at most, then its tickets are told', async () => {
  const e = env({ resolved: ['BUG-1'] });
  e.config.recovery = { maxRetries: 2 };
  const file = path.join(e.runs, 'batch.json');
  const record = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const dies = (more) => fs.writeFileSync(file, JSON.stringify({ pid: 999999, startedAt: 'then', finishedAt: null, ...more }));
  const pass = async () => {
    e.calls.runs.length = 0;
    await requeue(e.config, {}, e.deps);
    return e.calls.runs.map((a) => a.slice(0, 2).join(' '));
  };
  try {
    dies();
    for (const n of [1, 2]) assert.deepEqual([await pass(), record().resumes], [['resume', 'run BUG-1'], n]);
    assert.deepEqual(await pass(), ['resume --give-up', 'run BUG-1']);
    // An outage, and a run that only has something to tell, are no death.
    for (const more of [{ outage: { at: 'then' } }, { toSay: [] }]) {
      dies({ resumes: 2, ...more });
      assert.deepEqual([await pass(), record().resumes], [['resume', 'run BUG-1'], 2], Object.keys(more)[0]);
    }
    dies();
    await requeue(e.config, { dryRun: true }, e.deps);
    assert.deepEqual([e.calls.runs.length, record().resumes], [2, undefined], 'a dry run starts nothing');
    assert.ok(e.calls.logs.some((l) => l === 'Would run: implement resume (the last run did not finish)'));
  } finally {
    e.cleanup();
  }
});

test('a resume that meets the outage again starts no batch', async () => {
  const e = env({ resolved: ['BUG-1'], exit: () => 75 });
  try {
    fs.writeFileSync(path.join(e.runs, 'batch.json'), JSON.stringify({ pid: 999999, outage: { at: 'then' }, finishedAt: null }));
    const r = await requeue(e.config, {}, e.deps);
    assert.deepEqual([r.exit, e.calls.runs, e.calls.board], [75, [['resume']], []]);
  } finally {
    e.cleanup();
  }
});

test('a run stopped by a provider outage (exit 75) starts no further batch', async () => {
  const tickets = { 'BUG-1': { epic: 'epic-64' } };
  const epicRuns = { 'epic-64': { status: 'running', units: { g1: { id: 'g1', keys: ['BUG-1'] } } } };
  const e = env({ resolved: ['SHOP-2', 'BUG-1'], tickets, epicRuns, exit: () => 75 });
  try {
    const r = await requeue(e.config, {}, e.deps);
    assert.equal(r.exit, 75);
    assert.equal(e.calls.runs.length, 1);
  } finally {
    e.cleanup();
  }
});

test('--requeue-only moves the cards and starts nothing; --dry-run only lists', async () => {
  const e = env({ resolved: ['BUG-1', 'BUG-2'] });
  try {
    const r = await requeue(e.config, { requeueOnly: true }, e.deps);
    assert.deepEqual([r.status, r.keys], ['requeued', ['BUG-1', 'BUG-2']]);
    assert.deepEqual(e.calls.board, [['sync', '--json']]);
    assert.deepEqual(e.calls.runs, []);
    assert.ok(e.calls.logs.some((l) => l === 'Would run: implement run BUG-1 BUG-2 --parallel auto --pr'));

    e.calls.board.length = 0;
    fs.rmSync(path.join(e.runs, 'requeue-last.json'));
    const d = await requeue(e.config, { dryRun: true, parallel: 2, pr: false }, e.deps);
    assert.equal(d.status, 'dry-run');
    assert.deepEqual(e.calls.board, [['resolved', '--json']], 'a dry run moves no card');
    assert.deepEqual(e.calls.runs, []);
    assert.ok(e.calls.logs.some((l) => l === 'Would run: implement run BUG-1 BUG-2 --parallel 2'));
    assert.equal(lastRequeue(e.config).last, null, 'a dry run records nothing');
  } finally {
    e.cleanup();
  }
});

test('the launchd plist runs implement requeue from the main checkout on the interval, with the given env', () => {
  const plist = renderPlist({ node: '/usr/local/bin/node', checkout: '/Users/me/code/shop', intervalMin: 30, env: { PATH: '/a:/b', PIPELINE_AGENT_CLI: 'claude', EMPTY: '' }, logFile: '/Users/me/code/shop/.factory/state/logs/requeue-launchd.log' });
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>\s*<string>\/Users\/me\/code\/shop\/scripts\/pipeline\/pipeline\.mjs<\/string>\s*<string>implement<\/string>\s*<string>requeue<\/string>/);
  assert.match(plist, /<key>StartInterval<\/key>\s*<integer>1800<\/integer>/);
  assert.match(plist, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/me\/code\/shop<\/string>/);
  assert.match(plist, /<key>PIPELINE_AGENT_CLI<\/key>\s*<string>claude<\/string>/);
  assert.doesNotMatch(plist, /EMPTY/);
});
