// The trace bundle at the Code Review handoff (G9): `board review` attaches the ticket's redacted bundle when its card
// moves into Pending Review, and the epic's rollup when its last story gets there. Run against the fake Jira
// (fixtures/fake-tracker-server.mjs on a worker thread, so a spawnSync of the board CLI still reaches it).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { attachTraceBundle, readBundle } from '../../pipeline/lib/trace-bundle.mjs';
import { seedTicket } from '../../pipeline/test/fixtures/tickets.mjs';
import { startFakeTracker } from './fixtures/fake-tracker.mjs';

const BOARD_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'board.mjs');
const AUTH = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
const MB = 1024 * 1024;
// Built at run time, so this file holds no literal credential.
const TOKEN = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');

const temps = [];
let fake;
beforeEach(async () => {
  process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
  process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
  fake = await startFakeTracker('jira-cloud', { auth: AUTH });
});
afterEach(() => {
  fake.close();
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

const issue = (key, status, { labels = [], parent = null } = {}) => ({ key, id: key.replace(/\D/g, ''), fields: { summary: `Story ${key}`, description: null, issuetype: { name: labels.includes('epic') ? 'Epic' : 'Story' }, labels, status: { id: '3', name: status, statusCategory: { key: 'indeterminate' } }, parent: parent ? { key: parent } : null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } });

const DECISIONS = [
  { ts: '1', stage: 'plan', story: 'SHOP-1', note: 'SHOP-1 plan' },
  { ts: '2', stage: 'review', story: 'SHOP-1', note: `pushed with ${TOKEN}` },
  { ts: '3', stage: 'plan', story: 'SHOP-2', note: 'SHOP-2 plan' },
  { ts: '4', stage: 'plan', epic: 'SHOP-20', note: 'the epic plan' },
];

// A checkout on the fake Jira with SHOP-1 and SHOP-2 cached and their records in its metrics.
function repo({ enabled = true, handsOff } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'board-bundle-')));
  temps.push(root);
  spawnSync('git', ['init', '-q', '-b', 'feat/x', root]);
  fs.mkdirSync(path.join(root, '.factory/metrics'), { recursive: true });
  // The fake's workflow has no transition to Failed: the failed lane is In Progress with a label.
  const tracker = { type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' }, lanes: { failed: { label: 'factory-failed', status: 'In Progress' } }, ...(handsOff ? { handsOff } : {}) };
  fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ tracker, metrics: { ticketBundles: { enabled } } }));
  fs.writeFileSync(path.join(root, '.factory/metrics/decisions.jsonl'), DECISIONS.map((r) => `${JSON.stringify(r)}\n`).join(''));
  for (const key of ['SHOP-1', 'SHOP-2']) seedTicket(root, { key, text: `# ${key}: Story\n\nText.\n` });
  return root;
}
const board = (root, args, env) => spawnSync(process.execPath, [BOARD_CLI, ...args], { cwd: root, env: { ...process.env, PIPELINE_ROOT: root, PIPELINE_HEADLESS: '', PIPELINE_BOARD: '1', FACTORY_METRICS_SPOOL: '0', ...env }, input: '{}', encoding: 'utf8' });
const cli = (root, ...args) => board(root, args, { PIPELINE_BOARD_OWNER: 'me@box' });
// As a developer runs it: the owner comes from the tracker's account, not from PIPELINE_BOARD_OWNER.
const asDeveloper = (root, ...args) => board(root, args, { PIPELINE_BOARD_OWNER: '' });
const ok = (r) => {
  assert.equal(r.status, 0, r.stderr);
  return r;
};
// The bundles stored on a ticket of the fake, each read back.
async function bundlesOn(key) {
  return ((await fake.state()).attachments[key] ?? []).map((a) => ({ name: a.filename, data: Buffer.from(a.data, 'base64') }));
}
const notes = (bundle, key) => readBundle(bundle.data, { key, maxBytes: MB }).records.map((r) => r.record.note);

describe('the trace bundle at the Code Review handoff', () => {
  it('the handoff to review attaches factory-trace-SHOP-1-run1.jsonl.gz with only SHOP-1 records', async () => {
    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'In Progress'), 'SHOP-2': issue('SHOP-2', 'In Progress') } });
    const root = repo();
    const r = ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:1'));
    assert.match(r.stdout, /SHOP-1 \(#SHOP-1\) moved to Pending Review/);
    const [b, ...more] = await bundlesOn('SHOP-1');
    assert.equal(b.name, 'factory-trace-SHOP-1-run1.jsonl.gz');
    assert.deepEqual(more, []);
    const read = readBundle(b.data, { key: 'SHOP-1', maxBytes: MB });
    assert.deepEqual(read.records.map((x) => x.record.story), ['SHOP-1', 'SHOP-1']);
    assert.equal(read.records[0].record.note, 'SHOP-1 plan');
    assert.equal(read.manifest.run, 1);
    assert.equal(read.manifest.factoryVersion, JSON.parse(fs.readFileSync(path.join(BOARD_CLI, '../../../package.json'), 'utf8')).version);
    assert.deepEqual(read.manifest.members, []);
    assert.deepEqual(await bundlesOn('SHOP-2'), [], 'another ticket gets nothing');
    assert.match(r.stderr, /SHOP-1: trace bundle factory-trace-SHOP-1-run1\.jsonl\.gz attached \(2 records\)/);
  });

  it('a later handoff after a failure attaches run2; review to review attaches nothing', async () => {
    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'In Progress') } });
    const root = repo();
    ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:1'));
    ok(cli(root, 'event', 'SHOP-1', 'failed', '--id', 'failed:1'));
    ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:2'));
    assert.deepEqual((await bundlesOn('SHOP-1')).map((b) => b.name), ['factory-trace-SHOP-1-run1.jsonl.gz', 'factory-trace-SHOP-1-run2.jsonl.gz']);
    const before = (await fake.state()).requests.length;
    const again = ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:3'));
    assert.match(again.stdout, /verified ignored: not allowed from Pending Review/);
    assert.equal((await bundlesOn('SHOP-1')).length, 2, 'nothing is attached after the review lane');
    assert.ok(!(await fake.state()).requests.slice(before).some((x) => /attachment/.test(`${x.path}${x.search}`)), 'not even read');
  });

  it('an upload failure is logged, the move stands, the command exits 0', async () => {
    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'In Progress') } });
    await fake.fail({ path: '/issue/SHOP-1/attachments$', status: 500, times: 5 });
    const root = repo();
    const r = ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:1'));
    assert.match(r.stdout, /SHOP-1 \(#SHOP-1\) moved to Pending Review/);
    assert.match(r.stderr, /SHOP-1: trace bundle not attached: /);
    assert.equal((await fake.state()).issues['SHOP-1'].fields.status.name, 'Pending Review');
    assert.deepEqual(await bundlesOn('SHOP-1'), []);
  });

  it('a tracker without attachments skips with one line; disabled is silent and sends no request', async () => {
    const config = { root: repo(), stateDir: '.factory/state', metricsDir: '.factory/metrics', project: { name: 'shop' }, metrics: { sink: {}, ticketBundles: { enabled: true, maxBytes: MB, authors: [] } } };
    const untouchable = new Proxy({}, { get: (_, name) => () => assert.fail(`tickets.${String(name)} was called`) });
    const logs = [];
    const linked = attachTraceBundle(config, 'SHOP-1', { tracker: { type: 'gitlab', capabilities: { attachments: 'partial' }, tickets: untouchable }, log: (m) => logs.push(m) });
    assert.deepEqual(linked, { attached: null, skipped: 'unsupported' });
    assert.deepEqual(logs, ['SHOP-1: gitlab has no ticket attachments: trace bundles skipped']);

    logs.length = 0;
    const off = attachTraceBundle({ ...config, metrics: { ...config.metrics, ticketBundles: { ...config.metrics.ticketBundles, enabled: false } } }, 'SHOP-1', { tracker: { type: 'jira', capabilities: { attachments: true }, tickets: untouchable }, log: (m) => logs.push(m) });
    assert.deepEqual(off, { attached: null, skipped: 'disabled' });
    assert.deepEqual(logs, [], 'bundles off (the default) says nothing, as before bundles existed');

    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'In Progress') } });
    const r = ok(cli(repo({ enabled: false }), 'review', 'SHOP-1', '--id', 'verified:1'));
    assert.match(r.stdout, /moved to Pending Review/);
    assert.equal(r.stderr.split('\n').filter((l) => /trace bundle/.test(l)).length, 0, r.stderr);
    assert.ok(!(await fake.state()).requests.some((x) => /attachment/.test(`${x.path}${x.search}`)), 'no attachment is read or sent');
  });

  it('a hands-off story gets no attachment request', async () => {
    await fake.seed({ issues: { 'SHOP-1': { ...issue('SHOP-1', 'QA'), fields: { ...issue('SHOP-1', 'QA').fields, status: { id: '8', name: 'QA', statusCategory: { key: 'indeterminate' } } } } } });
    const root = repo({ handsOff: ['QA'] });
    const r = ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:1'));
    assert.match(r.stdout, /SHOP-1: in a hands-off status/);
    const st = await fake.state();
    assert.equal(st.issues['SHOP-1'].fields.status.name, 'QA');
    assert.ok(!st.requests.some((x) => /attachment/.test(`${x.path}${x.search}`)), 'no attachment is read or sent');
  });

  it('the uploaded bytes never hold a raw secret', async () => {
    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'In Progress') } });
    ok(cli(repo(), 'review', 'SHOP-1', '--id', 'verified:1'));
    const [b] = await bundlesOn('SHOP-1');
    const text = zlib.gunzipSync(b.data).toString('utf8');
    assert.ok(!text.includes(TOKEN), 'the raw token never reaches the tracker');
    assert.match(text, /\[redacted:/);
    const raw = JSON.stringify((await fake.state()).requests);
    assert.ok(!raw.includes(TOKEN), 'nor any request the fake saw');
  });

  it('the epic gets a rollup bundle when its last story reaches review', async () => {
    await fake.seed({ issues: { 'SHOP-20': issue('SHOP-20', 'In Progress', { labels: ['epic'] }), 'SHOP-1': issue('SHOP-1', 'In Progress', { parent: 'SHOP-20' }), 'SHOP-2': issue('SHOP-2', 'In Progress', { parent: 'SHOP-20' }) } });
    const root = repo();
    ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:1'));
    assert.deepEqual(await bundlesOn('SHOP-20'), [], 'the epic still has a story in progress');
    ok(cli(root, 'review', 'SHOP-2', '--id', 'verified:1'));
    assert.equal((await fake.state()).issues['SHOP-20'].fields.status.name, 'Pending Review');
    const [rollup, ...more] = await bundlesOn('SHOP-20');
    assert.equal(rollup.name, 'factory-trace-SHOP-20-run1.jsonl.gz');
    assert.deepEqual(more, []);
    assert.deepEqual(notes(rollup, 'SHOP-20'), ['the epic plan'], 'the epic\'s own records, never its stories\'');
    assert.deepEqual(notes((await bundlesOn('SHOP-2'))[0], 'SHOP-2'), ['SHOP-2 plan']);

    // A story back in review once the epic carries its rollup: the story gets its run2, the epic nothing more.
    ok(cli(root, 'event', 'SHOP-1', 'failed', '--id', 'failed:1'));
    ok(cli(root, 'review', 'SHOP-1', '--id', 'verified:2'));
    assert.deepEqual((await bundlesOn('SHOP-1')).map((b) => b.name), ['factory-trace-SHOP-1-run1.jsonl.gz', 'factory-trace-SHOP-1-run2.jsonl.gz']);
    assert.equal((await bundlesOn('SHOP-20')).length, 1);
  });
});

// On Jira Cloud `auth.user` names the account's e-mail (`${TRACKER_TEST_JIRA_USER}`, me@example.com here), which the
// config loader registers as a secret: the owner marker must still match this developer on the next event.
describe('the board on Jira Cloud without PIPELINE_BOARD_OWNER', () => {
  const HOST = os.hostname();
  // Every marker the fake holds, parsed.
  const markers = async () => Object.values((await fake.state()).commentProps).flatMap((p) => p['factory.markers']?.markers ?? []);
  const comment = (id) => ({ id, body: 'Claimed', author: { accountId: 'acc-9' }, created: '2026-11-01T00:00:00Z' });
  const held = (id, owner) => ({ [id]: { 'factory.markers': { markers: [`<!-- pipeline-board:${JSON.stringify({ seq: 1, owner, event: 'claim', column: 'inProgress', at: '2026-11-01T00:00:00Z' })} -->`] } } });

  it('claim, testing, verified and review all apply, and no marker holds a redacted value', async () => {
    await fake.seed({ issues: { 'SHOP-1': issue('SHOP-1', 'Ready'), 'SHOP-2': issue('SHOP-2', 'Ready') } });
    const root = repo();
    assert.match(ok(asDeveloper(root, 'claim', 'SHOP-1')).stdout, /SHOP-1: claimed \(applied\)/);
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-1', 'testing', '--id', 'testing:1')).stdout, /SHOP-1 \(#SHOP-1\) moved to Testing/);
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-1', 'verified', '--id', 'verified:1')).stdout, /SHOP-1 \(#SHOP-1\) moved to Pending Review/);
    assert.match(ok(asDeveloper(root, 'claim', 'SHOP-2')).stdout, /SHOP-2: claimed \(applied\)/);
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-2', 'testing', '--id', 'testing:2')).stdout, /SHOP-2 \(#SHOP-2\) moved to Testing/);
    assert.match(ok(asDeveloper(root, 'review', 'SHOP-2', '--id', 'verified:2')).stdout, /SHOP-2 \(#SHOP-2\) moved to Pending Review/);
    const all = await markers();
    assert.equal(all.length, 6);
    assert.ok(all.every((m) => !m.includes('[redacted')), all.join('\n'));
    assert.deepEqual([...new Set(all.map((m) => JSON.parse(/pipeline-board:(\{.*\})/.exec(m)[1]).owner))], [`acc-1@${HOST}`], 'the account id, which is no secret');
  });

  it("a 0.2.120 marker of this developer's (the e-mail, redacted or not) is still theirs; another host's is not", async () => {
    await fake.seed({
      issues: { 'SHOP-1': issue('SHOP-1', 'In Progress'), 'SHOP-2': issue('SHOP-2', 'In Progress'), 'SHOP-3': issue('SHOP-3', 'In Progress') },
      comments: { 'SHOP-1': [comment('7001')], 'SHOP-2': [comment('7002')], 'SHOP-3': [comment('7003')] },
      commentProps: { ...held('7001', `[redacted:env]@${HOST}`), ...held('7002', `me@example.com@${HOST}`), ...held('7003', '[redacted:env]@elsewhere') },
    });
    const root = repo();
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-1', 'testing', '--id', 'testing:1')).stdout, /SHOP-1 \(#SHOP-1\) moved to Testing/);
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-2', 'testing', '--id', 'testing:2')).stdout, /SHOP-2 \(#SHOP-2\) moved to Testing/);
    assert.match(ok(asDeveloper(root, 'event', 'SHOP-3', 'testing', '--id', 'testing:3')).stdout, /SHOP-3: testing ignored: \[redacted:env\]@elsewhere holds the card in In Progress\./);
    // Only --takeover takes a held card; --force claims a card again out of Pending Review or Done.
    assert.match(ok(asDeveloper(root, 'claim', 'SHOP-3')).stdout, /^SHOP-3: not claimed: \[redacted:env\]@elsewhere holds it in In Progress \(--takeover to take it over\)\.$/m);
    await fake.seed({ issues: { 'SHOP-4': issue('SHOP-4', 'Pending Review') } });
    assert.match(ok(asDeveloper(root, 'claim', 'SHOP-4')).stdout, /^SHOP-4: not claimed: the card is in Pending Review \(--force to run it again\)\.$/m);
  });
});
