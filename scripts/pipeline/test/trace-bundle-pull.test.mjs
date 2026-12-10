// Pulling the trace bundles back (G9): `factory sink pull --tickets` reads the bundles on the board's tickets into a
// cache of its own, only from the accounts in metrics.ticketBundles.authors and the reader's own, and the retro reads
// them next to the local records and the sink's. Run against the fake Jira (fake-tracker-server.mjs on a worker thread,
// so a spawnSync of the sink CLI still reaches it), Cloud and Data Center.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { startFakeTracker } from '../../board/test/fixtures/fake-tracker.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { lessonsCommand } from '../../retro/lib/lessons.mjs';
import { loadConfig } from '../lib/config.mjs';
import { bundleCacheFile, bundlesStateFile, cacheFile, envelope } from '../lib/sink.mjs';
import { readMetrics } from '../lib/state.mjs';
import { buildBundles, pullTicketBundles } from '../lib/trace-bundle.mjs';

const SINK_CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'factory', 'sink.mjs');
const CLOUD_AUTH = `Basic ${Buffer.from('me@example.com:jira-secret').toString('base64')}`;
const MAX = 64 * 1024;
const DECISIONS = 'decisions.jsonl';
// The accounts: the reader (acc-1, the fake's default), a teammate listed in authors, and one who is not.
const ME = { accountId: 'acc-1', key: 'JIRAUSER1', name: 'jdoe' };
const ANN = { accountId: 'acc-ann', key: 'JIRAUSER2', name: 'ann' };
const MALLORY = { accountId: 'acc-mallory', key: 'JIRAUSER3', name: 'mallory' };

const temps = [];
let fake;
afterEach(() => {
  fake?.close();
  fake = null;
  delete process.env.FACTORY_METRICS_MERGED;
  for (const t of temps.splice(0)) fs.rmSync(t, { recursive: true, force: true });
});

async function startJira(kind = 'jira-cloud') {
  process.env.TRACKER_TEST_JIRA_USER = 'me@example.com';
  process.env.TRACKER_TEST_JIRA_TOKEN = 'jira-secret';
  process.env.TRACKER_TEST_JIRA_PAT = 'dc-pat';
  fake = kind === 'jira-cloud' ? await startFakeTracker(kind, { auth: CLOUD_AUTH }) : await startFakeTracker(kind, { prefix: '/jira', auth: 'Bearer dc-pat' });
  await fake.seed({ me: ME });
}

const issue = (key) => ({ key, id: key.replace(/\D/g, ''), fields: { summary: `Story ${key}`, description: null, issuetype: { name: 'Story' }, labels: [], status: { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } }, parent: null, updated: '2026-12-01T00:00:00Z', issuelinks: [], assignee: null } });
const seedIssues = (...keys) => fake.seed({ issues: Object.fromEntries(keys.map((k) => [k, issue(k)])) });

// A checkout on the fake Jira with trace bundles on.
function repo({ dc = false, authors = [ANN.accountId], records = [], enabled = true, sink = null } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-pull-')));
  temps.push(root);
  spawnSync('git', ['init', '-q', '-b', 'main', root]);
  fs.mkdirSync(path.join(root, '.factory/metrics'), { recursive: true });
  const tracker = dc ? { type: 'jira', url: fake.url, project: 'SHOP', auth: { token: '${TRACKER_TEST_JIRA_PAT}' } } : { type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${TRACKER_TEST_JIRA_USER}', token: '${TRACKER_TEST_JIRA_TOKEN}' } };
  fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ project: { name: 'shop' }, tracker, metrics: { ticketBundles: { enabled, maxBytes: MAX, authors }, ...(sink ? { sink } : {}) } }));
  fs.writeFileSync(path.join(root, '.factory/metrics', DECISIONS), records.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return root;
}

// A record as the sink and a bundle carry it (envelope, without the host).
const shipped = (raw) => {
  const { _host, ...record } = envelope({ project: 'shop' }, DECISIONS, JSON.stringify(raw));
  return record;
};
const bundleOf = (key, raws, { run = 1 } = {}) => buildBundles({ key, run, factoryVersion: 'test', records: raws.map((raw) => ({ stream: DECISIONS, record: shipped(raw) })), maxBytes: MAX });

// Uploads through the Jira adapter as `who` (the fake stores the account that sent the upload).
async function upload(root, who, key, files) {
  await fake.seed({ me: who });
  const tracker = trackerFor(loadConfig(null, root));
  for (const { name, data } of files) tracker.tickets.attach(key, { name, data });
  await fake.seed({ me: ME });
}
const downloads = async () => (await fake.state()).requests.filter((r) => r.method === 'GET' && /\/secure\/attachment\//.test(r.path));
const cached = (root) => {
  const file = bundleCacheFile(loadConfig(null, root), DECISIONS);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const pullIn = (root, { config = loadConfig(null, root), since = null } = {}) => {
  const logs = [];
  const result = pullTicketBundles(config, { since, log: (line) => logs.push(line) });
  return { ...result, logs };
};
const stateOf = (root) => JSON.parse(fs.readFileSync(bundlesStateFile(loadConfig(null, root)), 'utf8'));
// The JQL time a pull searched from, as the Jira adapter writes it.
const jqlTime = (iso) => new Date(iso).toISOString().slice(0, 16).replace('T', ' ');
// A decision the retro digest lists among its plan stories.
const plan = (story, reason, ts = new Date().toISOString()) => ({ ts, stage: 'plan', story, decision: 'plan-written', reason, items: [] });

describe('pulling the trace bundles back', () => {
  it("pull --tickets brings a listed developer's bundle into the cache; readMetrics sees each record once", async () => {
    await startJira();
    await seedIssues('SHOP-1', 'SHOP-2');
    const local = { ts: '2026-12-01T00:00:01Z', stage: 'plan', story: 'SHOP-1', note: 'local' };
    const root = repo({ records: [local] });
    const config = loadConfig(null, root);
    // The last sink pull's cache holds one of the teammate's records too.
    const fromSink = { ts: '2026-12-01T00:00:02Z', stage: 'plan', story: 'SHOP-1', note: 'sink' };
    fs.mkdirSync(path.dirname(cacheFile(config, DECISIONS)), { recursive: true });
    fs.writeFileSync(cacheFile(config, DECISIONS), `${JSON.stringify({ ...shipped(fromSink), _host: 'anns-mac' })}\n`);
    const onlyInBundle = { ts: '2026-12-01T00:00:03Z', stage: 'plan', story: 'SHOP-1', note: 'bundle' };
    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [local, fromSink, onlyInBundle]));
    const mine = { ts: '2026-12-01T00:00:04Z', stage: 'plan', story: 'SHOP-2', note: 'mine, from another machine' };
    await upload(root, ME, 'SHOP-2', bundleOf('SHOP-2', [mine]));

    const r = spawnSync(process.execPath, [SINK_CLI, 'pull', '--tickets'], { cwd: root, env: { ...process.env, PIPELINE_ROOT: root, FACTORY_METRICS_SPOOL: '0' }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Pulled 4 record\(s\) from 2 trace bundle\(s\) on 2 ticket\(s\)/);

    const rows = cached(root);
    assert.deepEqual(rows.map((x) => [x.note, x._bundleAuthor]), [['local', ANN.accountId], ['sink', ANN.accountId], ['bundle', ANN.accountId], ['mine, from another machine', ME.accountId]]);
    assert.equal(rows[0]._id, shipped(local)._id, 'the record keeps the sink _id');
    process.env.FACTORY_METRICS_MERGED = '1';
    assert.deepEqual(readMetrics(config, DECISIONS).map((x) => x.note), ['local', 'sink', 'bundle', 'mine, from another machine']);
  });

  it('a bundle from an account outside metrics.ticketBundles.authors, or with no author, is rejected', async () => {
    await startJira();
    await seedIssues('SHOP-1', 'SHOP-2');
    const root = repo();
    await upload(root, MALLORY, 'SHOP-1', bundleOf('SHOP-1', [{ ts: '1', story: 'SHOP-1', note: 'forged lesson' }]));
    const [nobody] = bundleOf('SHOP-2', [{ ts: '2', story: 'SHOP-2', note: 'no author' }]);
    await fake.seed({ attachments: { 'SHOP-2': [{ id: '900', filename: nobody.name, size: nobody.data.length, data: nobody.data.toString('base64') }] } });

    const r = pullIn(root);
    assert.equal(r.rejected, 2);
    assert.equal(r.bundles, 0);
    assert.equal(r.records, 0);
    assert.deepEqual(await downloads(), [], 'a bundle from an unknown account is never downloaded');
    assert.deepEqual(cached(root), []);
    assert.ok(r.logs.some((l) => /SHOP-1: trace bundle factory-trace-SHOP-1-run1\.jsonl\.gz rejected: uploaded by acc-mallory, who is not in metrics\.ticketBundles\.authors/.test(l)), r.logs.join('\n'));
    assert.ok(r.logs.some((l) => /SHOP-2: trace bundle factory-trace-SHOP-2-run1\.jsonl\.gz rejected: the tracker names no uploader/.test(l)), r.logs.join('\n'));
    assert.deepEqual(stateOf(root).rejected, {}, 'who uploaded a bundle is checked again on every pull');
    const again = pullIn(root);
    assert.equal(again.rejected, 2);
    assert.deepEqual(await downloads(), []);
  });

  it('a bundle rejected for an unlisted author is pulled once metrics.ticketBundles.authors lists the account', async () => {
    await startJira();
    await seedIssues('SHOP-1');
    const root = repo({ authors: [] });
    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [{ ts: '1', story: 'SHOP-1', note: "ann's run" }]));
    const config = loadConfig(null, root);
    const first = pullIn(root, { config });
    assert.deepEqual([first.rejected, first.bundles], [1, 0]);
    // The team adds Ann to the list.
    const fixed = { ...config, metrics: { ...config.metrics, ticketBundles: { ...config.metrics.ticketBundles, authors: [ANN.accountId] } } };
    const second = pullIn(root, { config: fixed });
    assert.deepEqual([second.rejected, second.bundles, second.records], [0, 1, 1], second.logs.join('\n'));
    assert.deepEqual(cached(root).map((x) => [x.note, x._bundleAuthor]), [["ann's run", ANN.accountId]]);
  });

  it('a tampered or oversized bundle is rejected and not downloaded again', async () => {
    await startJira();
    await seedIssues('SHOP-1');
    const root = repo();
    const raw = { ts: '1', story: 'SHOP-1', note: 'the original' };
    const [good] = bundleOf('SHOP-1', [raw]);
    // A changed line under the original manifest: the hash no longer matches.
    const text = zlib.gunzipSync(good.data).toString('utf8').replace('the original', 'a changed one');
    const changed = zlib.gzipSync(text);
    // Another ticket's bundle under this ticket's name: the manifest's key is not the ticket's.
    const [other] = bundleOf('SHOP-2', [{ ts: '1', story: 'SHOP-2', note: 'x' }]);
    // A run 1 bundle named run 3: the name and the manifest disagree.
    const [renamed] = bundleOf('SHOP-1', [raw]);
    // A few hundred bytes that inflate past 20 times maxBytes.
    const bomb = zlib.gzipSync(Buffer.alloc(20 * MAX + 1));
    // Bytes that do not compress, over maxBytes.
    const big = crypto.randomBytes(MAX + 1);
    const [fine] = bundleOf('SHOP-1', [{ ts: '2', story: 'SHOP-1', note: 'fine' }], { run: 6 });
    await upload(root, ANN, 'SHOP-1', [
      { name: 'factory-trace-SHOP-1-run1.jsonl.gz', data: changed },
      { name: 'factory-trace-SHOP-1-run2.jsonl.gz', data: other.data },
      { name: 'factory-trace-SHOP-1-run3.jsonl.gz', data: renamed.data },
      { name: 'factory-trace-SHOP-1-run4.jsonl.gz', data: bomb },
      { name: 'factory-trace-SHOP-1-run5.jsonl.gz', data: big },
      fine,
    ]);

    const first = pullIn(root);
    assert.equal(first.rejected, 5, first.logs.join('\n'));
    assert.equal(first.bundles, 1);
    assert.deepEqual(cached(root).map((x) => x.note), ['fine']);
    const reasons = first.logs.join('\n');
    assert.match(reasons, /run1\.jsonl\.gz rejected: the bundle's hash does not match its lines/);
    assert.match(reasons, /run2\.jsonl\.gz rejected: the bundle is for "SHOP-2", not SHOP-1/);
    assert.match(reasons, /run3\.jsonl\.gz rejected: the name says run 3 part 1 of 1, the manifest run 1 part 1 of 1/);
    assert.match(reasons, /run4\.jsonl\.gz rejected: the bundle inflates past 1310720 bytes/);
    assert.match(reasons, /run5\.jsonl\.gz rejected: 65537 bytes, over metrics\.ticketBundles\.maxBytes \(65536\)/);
    assert.equal((await downloads()).length, 5, 'the oversized one is not downloaded');
    assert.deepEqual(Object.values(stateOf(root).rejected).map((x) => x.name).sort(), [1, 2, 3, 4].map((n) => `factory-trace-SHOP-1-run${n}.jsonl.gz`), 'a refusal about the bytes is remembered; the size is checked again');

    const before = (await downloads()).length;
    const second = pullIn(root);
    assert.deepEqual([second.rejected, second.bundles, second.records], [1, 0, 0], 'only the oversized one, again without a download');
    assert.equal((await downloads()).length, before, 'nothing rejected is downloaded again');
  });

  it('an attachment without an id is tracked by its url', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-url-')));
    temps.push(root);
    spawnSync('git', ['init', '-q', '-b', 'main', root]);
    fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ project: { name: 'shop' }, metrics: { ticketBundles: { enabled: true, maxBytes: MAX, authors: ['ann'] } } }));
    const [b] = buildBundles({ key: 'SHOP-1', run: 1, factoryVersion: 'test', maxBytes: MAX, records: [{ stream: DECISIONS, record: shipped({ ts: '1', story: 'SHOP-1', note: 'by url' }) }, { stream: 'calls.jsonl', record: { _id: 'c1', story: 'SHOP-1' } }, { stream: 'calls.jsonl', record: { _id: 'c2', story: 'SHOP-1' } }] });
    const url = 'https://tracker.example/files/abc';
    const fetched = [];
    const tracker = {
      type: 'stub',
      capabilities: { attachments: true },
      identity: () => ({ id: 'me' }),
      tickets: {
        list: () => [{ id: '1', key: 'SHOP-1' }],
        attachments: () => [{ name: b.name, url, size: b.data.length, author: 'ann' }],
        download: (a) => (fetched.push(a.url), b.data),
      },
    };
    const config = loadConfig(null, root);
    const logs = [];
    const first = pullTicketBundles(config, { tracker, log: (line) => logs.push(line) });
    const second = pullTicketBundles(config, { tracker, log: (line) => logs.push(line) });
    assert.deepEqual(logs, ['SHOP-1: trace bundle factory-trace-SHOP-1-run1.jsonl.gz: records of the stream "calls.jsonl" left out (not a shipped stream)'], 'a local-only stream is left out, once per stream');
    assert.deepEqual([first.bundles, first.records, second.bundles, second.records], [1, 1, 0, 0]);
    assert.deepEqual(fetched, [url]);
    assert.ok(url in JSON.parse(fs.readFileSync(bundlesStateFile(config), 'utf8')).seen);
  });

  it('a corrupt lastPull is logged and the pull starts retro.windowDays ago', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-cursor-')));
    temps.push(root);
    spawnSync('git', ['init', '-q', '-b', 'main', root]);
    fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
    fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ project: { name: 'shop' }, retro: { windowDays: 7 }, metrics: { ticketBundles: { enabled: true, maxBytes: MAX, authors: [] } } }));
    const config = loadConfig(null, root);
    fs.mkdirSync(path.dirname(bundlesStateFile(config)), { recursive: true });
    fs.writeFileSync(bundlesStateFile(config), JSON.stringify({ lastPull: 'not a time', seen: {}, rejected: {} }));
    const searched = [];
    const tracker = { type: 'stub', capabilities: { attachments: true }, identity: () => ({ id: 'me' }), tickets: { list: ({ updatedSince }) => (searched.push(updatedSince), []), attachments: () => [], download: () => null } };
    const logs = [];
    for (const since of [null, '2026-12-01T00:00:00.000Z']) pullTicketBundles(config, { tracker, since, log: (line) => logs.push(line) });
    assert.ok(Math.abs(Date.parse(searched[0]) - (Date.now() - 7 * 86_400_000)) < 60_000, searched[0]);
    assert.equal(searched[1], '2026-12-01T00:00:00.000Z');
    assert.match(logs[0], /the last pull time in .*bundles\.json is "not a time", not an ISO date: pulling from retro\.windowDays \(7\) ago/);
    assert.ok(Date.parse(stateOf(root).lastPull) <= Date.now(), 'a good pull writes a good cursor');
  });

  it('the retro drops an inherited FACTORY_METRICS_MERGED before its pulls', async () => {
    await startJira();
    const root = repo({ enabled: false });
    process.env.FACTORY_METRICS_MERGED = 'sink,bundles';
    await lessonsCommand(loadConfig('feature-verification', root), { dryRun: true });
    assert.equal(process.env.FACTORY_METRICS_MERGED, undefined);
  });

  it('a Data Center author (key or name, no accountId) is matched', async () => {
    await startJira('jira-dc');
    const meDc = { accountId: null, key: 'JIRAUSER1', name: 'jdoe' };
    await fake.seed({ me: meDc });
    await seedIssues('SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4');
    const root = repo({ dc: true, authors: ['JIRAUSER2', 'bob'] });
    const dcUpload = async (who, key) => {
      await fake.seed({ me: who });
      const tracker = trackerFor(loadConfig(null, root));
      for (const { name, data } of bundleOf(key, [{ ts: '1', story: key, note: key }])) tracker.tickets.attach(key, { name, data });
      await fake.seed({ me: meDc });
    };
    await dcUpload({ ...ANN, accountId: null }, 'SHOP-1');
    await dcUpload({ accountId: null, key: null, name: 'bob' }, 'SHOP-2');
    await dcUpload({ ...MALLORY, accountId: null }, 'SHOP-3');
    await dcUpload(meDc, 'SHOP-4');
    const tracker = trackerFor(loadConfig(null, root));
    assert.equal(tracker.tickets.attachments('SHOP-1')[0].author, 'JIRAUSER2');
    assert.equal(tracker.tickets.attachments('SHOP-2')[0].author, 'bob');

    const r = pullIn(root);
    assert.equal(r.rejected, 1, r.logs.join('\n'));
    assert.deepEqual(cached(root).map((x) => [x.note, x._bundleAuthor]), [['SHOP-1', 'JIRAUSER2'], ['SHOP-2', 'bob'], ['SHOP-4', 'JIRAUSER1']]);
    assert.ok(r.logs.some((l) => /SHOP-3: .* rejected: uploaded by JIRAUSER3/.test(l)), r.logs.join('\n'));
  });

  it('a second pull downloads nothing new', async () => {
    await startJira();
    await seedIssues('SHOP-1');
    const root = repo();
    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [{ ts: '1', story: 'SHOP-1', note: 'run 1' }]));
    const first = pullIn(root);
    assert.deepEqual([first.bundles, first.records], [1, 1]);
    const { lastPull } = stateOf(root);
    assert.ok(Date.parse(lastPull) <= Date.now());

    const before = (await fake.state()).requests.length;
    const second = pullIn(root);
    assert.deepEqual([second.tickets, second.bundles, second.records, second.rejected], [1, 0, 0, 0]);
    const requests = (await fake.state()).requests.slice(before);
    assert.ok(!requests.some((x) => /\/secure\/attachment\//.test(x.path)), 'nothing downloaded');
    const search = requests.find((x) => /\/search/.test(x.path));
    assert.match(search.body.jql, new RegExp(`updated >= "${jqlTime(Date.parse(lastPull) - 86_400_000)}"`), 'the second pull starts a day before the first (JQL times are in the user\'s time zone)');
    const cursor = stateOf(root).lastPull;
    assert.ok(Date.parse(cursor) >= Date.parse(lastPull));

    // A --since later than the cursor would start leaves the tickets in between unread: the cursor stays.
    pullIn(root, { since: new Date(Date.now() + 3_600_000).toISOString() });
    assert.equal(stateOf(root).lastPull, cursor);

    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [{ ts: '2', story: 'SHOP-1', note: 'run 2' }], { run: 2 }));
    const third = pullIn(root);
    assert.deepEqual([third.bundles, third.records], [1, 1]);
    assert.deepEqual(cached(root).map((x) => x.note), ['run 1', 'run 2']);
  });

  it('the retro pulls the bundles before it reads', async () => {
    await startJira();
    await seedIssues('SHOP-1');
    const root = repo();
    const ts = new Date().toISOString();
    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [plan('SHOP-1', 'the teammate wrote three cases', ts)]));
    const result = await lessonsCommand(loadConfig('feature-verification', root), { dryRun: true });
    assert.equal(result.status, 'dry-run');
    assert.equal(process.env.FACTORY_METRICS_MERGED, 'bundles');
    assert.deepEqual(result.digest.plans.stories.map((s) => [s.story, s.summary]), [['SHOP-1', 'the teammate wrote three cases']]);
  });

  it('a failed sink pull leaves out the stale sink cache, and the retro still reads the bundles', async () => {
    await startJira();
    await seedIssues('SHOP-1');
    const root = repo({ sink: { type: 'command', push: 'true', pull: 'exit 3' } });
    const config = loadConfig('feature-verification', root);
    fs.mkdirSync(path.dirname(cacheFile(config, DECISIONS)), { recursive: true });
    fs.writeFileSync(cacheFile(config, DECISIONS), `${JSON.stringify(shipped(plan('SHOP-9', 'from an older sink pull')))}\n`);
    await upload(root, ANN, 'SHOP-1', bundleOf('SHOP-1', [plan('SHOP-1', 'from a bundle')]));
    const result = await lessonsCommand(config, { dryRun: true });
    assert.equal(process.env.FACTORY_METRICS_MERGED, 'bundles');
    assert.deepEqual(result.digest.plans.stories.map((s) => s.story), ['SHOP-1']);
  });

  it('with bundles off the retro reads no bundle records, and merges the sink after a good pull', async () => {
    const store = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-store-')));
    temps.push(store);
    fs.mkdirSync(path.join(store, 'shop', 'decisions'), { recursive: true });
    fs.writeFileSync(path.join(store, 'shop', 'decisions', 'ci.jsonl'), `${JSON.stringify(shipped(plan('SHOP-2', 'from the store')))}\n`);
    await startJira();
    const root = repo({ enabled: false, sink: { type: 'directory', path: store } });
    const config = loadConfig('feature-verification', root);
    // Bundles pulled while they were on.
    fs.mkdirSync(path.dirname(bundleCacheFile(config, DECISIONS)), { recursive: true });
    fs.writeFileSync(bundleCacheFile(config, DECISIONS), `${JSON.stringify({ ...shipped(plan('SHOP-1', 'from a bundle')), _bundleAuthor: ANN.accountId })}\n`);
    const before = (await fake.state()).requests.length;
    const result = await lessonsCommand(config, { dryRun: true });
    assert.equal(process.env.FACTORY_METRICS_MERGED, 'sink');
    assert.deepEqual(result.digest.plans.stories.map((s) => s.story), ['SHOP-2']);
    assert.equal((await fake.state()).requests.length, before, 'bundles off asks the tracker nothing');
  });
});
