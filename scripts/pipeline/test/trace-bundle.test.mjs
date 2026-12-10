// The trace bundle (G9): one ticket's records, redacted, hashed and gzipped for its tracker attachment.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { BUNDLE_NAME, buildBundles, epicRecords, nextRun, readBundle, ticketRecords } from '../lib/trace-bundle.mjs';

const MB = 1024 * 1024;
const TOKEN = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;

function fixture(sink = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bundle-')));
  const config = { root, stateDir: '.factory/state', metricsDir: '.factory/metrics', project: { name: 'shop' }, metrics: { sink } };
  fs.mkdirSync(path.join(root, config.metricsDir), { recursive: true });
  return config;
}
const append = (config, rel, records) => {
  const file = path.join(config.root, config.metricsDir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
const build = (records, extra = {}) => buildBundles({ key: 'SHOP-1', run: 1, members: ['api'], factoryVersion: '0.2.121', records, maxBytes: MB, now: new Date('2026-12-10T00:00:00Z'), ...extra });
const gunzip = (data) => zlib.gunzipSync(data).toString('utf8');
// A gzip of `text` with a manifest whose hash matches, for forging bundles by hand.
const forge = (manifest, lines) => {
  const body = lines.map((l) => `${l}\n`).join('');
  const sha256 = crypto.createHash('sha256').update(body).digest('hex');
  return zlib.gzipSync(`${JSON.stringify({ ...manifest, sha256 })}\n${body}`);
};

test('a bundle round trips and holds only the key records', () => {
  const config = fixture({ streams: ['custom.jsonl'] });
  append(config, 'decisions.jsonl', [
    { ts: '1', stage: 'plan', story: 'SHOP-1', note: 'own' },
    { ts: '2', stage: 'plan', story: 'SHOP-2', note: 'other' },
    { ts: '3', stage: 'plan', story: 'SHOP-10', note: 'a longer key' },
  ]);
  // The same line on two branches' shards is one record.
  append(config, 'decisions.jsonl.d/feat__a.jsonl', [{ ts: '4', stage: 'review', ticket: 'SHOP-1' }]);
  append(config, 'decisions.jsonl.d/feat__b.jsonl', [{ ts: '4', stage: 'review', ticket: 'SHOP-1' }]);
  append(config, 'council-rounds.jsonl', [{ ts: '5', stories: ['SHOP-2', 'SHOP-1'] }, { ts: '6', stories: ['SHOP-2'] }]);
  append(config, 'custom.jsonl', [{ ts: '7', story: 'SHOP-1' }]);
  // Local-only and unknown streams are never shipped, so never bundled.
  append(config, 'calls.jsonl', [{ ts: '8', story: 'SHOP-1' }]);
  append(config, 'probe.jsonl', [{ ts: '9', story: 'SHOP-1' }]);

  const records = ticketRecords(config, 'SHOP-1');
  assert.deepEqual(records.map((r) => `${r.stream}:${r.record.ts}`).sort(), ['council-rounds.jsonl:5', 'custom.jsonl:7', 'decisions.jsonl:1', 'decisions.jsonl:4']);
  const own = records.find((r) => r.record.ts === '1');
  assert.equal(own.record._id, crypto.createHash('sha256').update(JSON.stringify({ ts: '1', stage: 'plan', story: 'SHOP-1', note: 'own' })).digest('hex').slice(0, 20), 'the sink _id');
  assert.equal(own.record._project, 'shop');
  assert.equal(own.record._stream, 'decisions');

  const bundles = build(records);
  assert.equal(bundles.length, 1);
  const [b] = bundles;
  assert.equal(b.name, 'factory-trace-SHOP-1-run1.jsonl.gz');
  assert.match(b.name, BUNDLE_NAME);
  assert.equal(b.records, 4);
  assert.equal(b.dropped, 0);
  const read = readBundle(b.data, { key: 'SHOP-1', maxBytes: MB });
  assert.deepEqual(read.records, records);
  const { sha256, ...manifest } = read.manifest;
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(manifest, { kind: 'factory-trace', version: 1, key: 'SHOP-1', run: 1, part: 1, parts: 1, members: ['api'], factoryVersion: '0.2.121', at: '2026-12-10T00:00:00.000Z', records: 4, dropped: 0 });
});

test('a record holding a token is redacted, one the gate still refuses is dropped and counted', () => {
  const records = [
    { stream: 'decisions.jsonl', record: { _id: 'a', story: 'SHOP-1', note: `pushed with ${TOKEN}` } },
    // Keys are kept by the redaction, so the token in a key is still there for the scan: refused.
    { stream: 'decisions.jsonl', record: { _id: 'b', story: 'SHOP-1', [TOKEN]: 'x' } },
    { stream: 'decisions.jsonl', record: { _id: 'c', story: 'SHOP-1', note: 'clean' } },
  ];
  const [b] = build(records);
  const text = gunzip(b.data);
  assert.ok(!text.includes(TOKEN), 'the gunzipped bytes never hold the raw token');
  assert.match(text, /\[redacted:/);
  assert.equal(b.records, 2);
  assert.equal(b.dropped, 1);
  const read = readBundle(b.data, { key: 'SHOP-1', maxBytes: MB });
  assert.equal(read.manifest.dropped, 1);
  assert.deepEqual(read.records.map((r) => r.record._id), ['a', 'c']);
  // The manifest names no environment: only its own fields.
  assert.deepEqual(Object.keys(read.manifest).sort(), ['at', 'dropped', 'factoryVersion', 'key', 'kind', 'members', 'part', 'parts', 'records', 'run', 'sha256', 'version']);
});

test('a tampered line or another key is refused', () => {
  const records = [{ stream: 'decisions.jsonl', record: { _id: 'a', story: 'SHOP-1', verdict: 'approve' } }];
  const [b] = build(records);
  const text = gunzip(b.data);
  const tampered = zlib.gzipSync(text.replace('approve', 'reject_'));
  assert.throws(() => readBundle(tampered, { key: 'SHOP-1', maxBytes: MB }), /hash/);
  assert.throws(() => readBundle(b.data, { key: 'SHOP-2', maxBytes: MB }), /SHOP-2/);
  const manifest = JSON.parse(text.split('\n')[0]);
  const line = text.split('\n')[1];
  assert.throws(() => readBundle(forge({ ...manifest, kind: 'other' }, [line]), { key: 'SHOP-1', maxBytes: MB }), /kind/);
  assert.throws(() => readBundle(forge({ ...manifest, version: 2 }, [line]), { key: 'SHOP-1', maxBytes: MB }), /version/);
  assert.throws(() => readBundle(forge({ ...manifest, records: 2 }, [line]), { key: 'SHOP-1', maxBytes: MB }), /records/);
  // A stream name that could leave the cache folder it is written to.
  assert.throws(() => readBundle(forge(manifest, [JSON.stringify({ stream: '../../x.jsonl', record: {} })]), { key: 'SHOP-1', maxBytes: MB }), /stream/);
  assert.throws(() => readBundle(Buffer.from('not a gzip'), { key: 'SHOP-1', maxBytes: MB }), /gzip/);
  // The forging helper itself makes a bundle the reader accepts.
  assert.equal(readBundle(forge(manifest, [line]), { key: 'SHOP-1', maxBytes: MB }).records.length, 1);
});

test('a gzip that inflates past the cap is refused', () => {
  const maxBytes = 1024;
  const bomb = zlib.gzipSync(Buffer.alloc(20 * maxBytes + 1, 'a'));
  assert.ok(bomb.length < maxBytes, 'the bomb itself is small');
  assert.throws(() => readBundle(bomb, { key: 'SHOP-1', maxBytes }), /inflates past/);
  assert.throws(() => readBundle(Buffer.alloc(maxBytes + 1), { key: 'SHOP-1', maxBytes }), /larger than/);
});

test('a small maxBytes splits the bundle into parts, each readable alone', () => {
  const records = Array.from({ length: 30 }, (_, i) => ({ stream: 'decisions.jsonl', record: { _id: `r${i}`, story: 'SHOP-1', note: crypto.randomBytes(300).toString('hex') } }));
  records.push({ stream: 'decisions.jsonl', record: { _id: 'huge', story: 'SHOP-1', note: crypto.randomBytes(8192).toString('base64') } });
  const maxBytes = 4096;
  const bundles = build(records, { maxBytes, run: 3 });
  assert.ok(bundles.length > 1, `split into ${bundles.length}`);
  assert.deepEqual(bundles.map((b) => b.name), bundles.map((_, i) => `factory-trace-SHOP-1-run3-part${i + 1}.jsonl.gz`));
  const seen = [];
  for (const [i, b] of bundles.entries()) {
    assert.ok(b.data.length <= maxBytes, `part ${i + 1} is ${b.data.length} bytes`);
    assert.match(b.name, BUNDLE_NAME);
    const read = readBundle(b.data, { key: 'SHOP-1', maxBytes });
    assert.equal(read.manifest.part, i + 1);
    assert.equal(read.manifest.parts, bundles.length);
    assert.equal(read.manifest.records, read.records.length);
    assert.equal(read.manifest.dropped, 1, 'the record over the limit alone is dropped and counted');
    seen.push(...read.records.map((r) => r.record._id));
  }
  assert.deepEqual(seen, records.slice(0, 30).map((r) => r.record._id));
});

test('nextRun counts a run with parts once', () => {
  assert.equal(nextRun([], 'SHOP-1'), 1);
  const attachments = [
    { name: 'factory-trace-SHOP-1-run1.jsonl.gz' },
    { name: 'factory-trace-SHOP-1-run2-part1.jsonl.gz' },
    { name: 'factory-trace-SHOP-1-run2-part2.jsonl.gz' },
    { name: 'factory-trace-SHOP-10-run7.jsonl.gz' },
    { name: 'factory-trace-SHOP-1-run9.txt' },
    { name: 'screenshot.png' },
  ];
  assert.equal(nextRun(attachments, 'SHOP-1'), 3);
  assert.equal(nextRun(attachments, 'SHOP-10'), 8);
});

test('epic records are the epic own decisions, never its stories', () => {
  const config = fixture();
  append(config, 'decisions.jsonl', [
    { ts: '1', story: 'SHOP-5', note: 'the epic as a story' },
    { ts: '2', epic: 'SHOP-5', stage: 'plan', note: 'the epic plan' },
    { ts: '3', epic: 'SHOP-5', story: 'SHOP-6', note: 'a story of the epic' },
    { ts: '4', epic: 'SHOP-9', note: 'another epic' },
  ]);
  assert.deepEqual(epicRecords(config, 'SHOP-5').map((r) => r.record.ts).sort(), ['1', '2']);
  assert.deepEqual(ticketRecords(config, 'SHOP-6').map((r) => r.record.ts), ['3']);
});

test('the bundle copy leaves out the host, the home folder and raw tool output, and keeps the sink _id', () => {
  const config = fixture();
  const home = os.homedir();
  const original = { ts: '1', story: 'SHOP-1', cwd: `${home}/code/shop`, note: `ran in ${home}/code/shop/api`, sibling: `${home}x/data`, stderrTail: 'Error at secret-page-text', nested: { errors: ['bad name Jane'], step: { stdoutTail: 'page text' } } };
  append(config, 'precheck-failures.jsonl', [original]);
  const records = ticketRecords(config, 'SHOP-1');
  assert.equal(records.length, 1);
  assert.ok(!('_host' in records[0].record), 'the envelope host is dropped');
  const [b] = build(records);
  const text = gunzip(b.data);
  for (const value of [`${home}/`, 'secret-page-text', 'bad name Jane', 'page text', '"_host"']) assert.ok(!text.includes(value), `the bundle holds ${value}`);
  const [{ record }] = readBundle(b.data, { key: 'SHOP-1', maxBytes: MB }).records;
  assert.equal(record._id, crypto.createHash('sha256').update(JSON.stringify(original)).digest('hex').slice(0, 20), 'the _id is the original line hash');
  assert.equal(record.cwd, '~/code/shop');
  assert.equal(record.note, 'ran in ~/code/shop/api');
  assert.equal(record.sibling, `${home}x/data`, 'a folder that only starts with the home name is not the home');
  assert.equal(record.stderrTailDropped, true);
  assert.ok(!('stderrTail' in record));
  assert.deepEqual(record.nested, { errorsDropped: true, step: { stdoutTailDropped: true } });
});

test('the home folder at the end of a sentence and in an object key is ~ too', () => {
  const config = fixture();
  const home = os.homedir();
  const original = { ts: '1', story: 'SHOP-1', note: `ran in ${home}.`, other: `${home}.old/x`, files: { [`${home}/code/shop/a.txt`]: 'changed' } };
  append(config, 'decisions.jsonl', [original]);
  const [b] = build(ticketRecords(config, 'SHOP-1'));
  const [{ record }] = readBundle(b.data, { key: 'SHOP-1', maxBytes: MB }).records;
  assert.equal(record.note, 'ran in ~.');
  assert.equal(record.other, `${home}.old/x`, 'a folder whose name only starts with the home name and a dot is not the home');
  assert.deepEqual(record.files, { '~/code/shop/a.txt': 'changed' });
});

test('a record over the limit in the middle is dropped without closing the part', () => {
  const small = (id) => ({ stream: 'decisions.jsonl', record: { _id: id, story: 'SHOP-1' } });
  const huge = { stream: 'decisions.jsonl', record: { _id: 'huge', story: 'SHOP-1', note: crypto.randomBytes(8192).toString('base64') } };
  const bundles = build([small('a'), huge, small('b')], { maxBytes: 4096 });
  assert.equal(bundles.length, 1);
  assert.equal(bundles[0].name, 'factory-trace-SHOP-1-run1.jsonl.gz');
  assert.equal(bundles[0].dropped, 1);
  assert.deepEqual(readBundle(bundles[0].data, { key: 'SHOP-1', maxBytes: 4096 }).records.map((r) => r.record._id), ['a', 'b']);
});

test('a record whose stream is not a stream file name is skipped with a log line and counted', () => {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => lines.push(String(chunk)) && true;
  let bundles;
  try {
    bundles = build([{ stream: '../../x.jsonl', record: { _id: 'a' } }, { stream: '../../x.jsonl', record: { _id: 'b' } }, { stream: 'decisions.jsonl', record: { _id: 'c' } }]);
  } finally {
    process.stderr.write = write;
  }
  assert.equal(bundles[0].dropped, 2);
  assert.deepEqual(readBundle(bundles[0].data, { key: 'SHOP-1', maxBytes: MB }).records.map((r) => r.record._id), ['c']);
  assert.equal(lines.filter((l) => l.includes('../../x.jsonl')).length, 1, 'one line per stream');
});
