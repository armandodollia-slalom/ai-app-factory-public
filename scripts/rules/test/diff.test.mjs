// GEN-26: the differential test's shared parts: the seeded case generator, the adapter contract both sides are held to,
// and the comparison that names the first failing input.
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compare, differentialTest, diffWords, generateCases } from '../lib/diff.mjs';
import { runTool } from '../lib/check.mjs';

const SIDE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/contract/side.mjs');
const SCHEMA = { sequences: [{ weight: 3, length: [0, 6], ops: [{ op: 'pay' }, { op: 'cancel' }] }, { weight: 1, length: [1, 2], ops: [{ op: 'add', args: [{ int: [-2147483648, 2147483647] }, { pick: [1, 2] }] }] }] };
const side = (brk = '', timeoutSec = 300) => ({ cmd: process.execPath, args: [SIDE], env: { ...process.env, SIDE_BREAK: brk }, timeoutSec });

test('the generator is seeded: the same seed gives the same cases, another seed others; arguments keep to their schema, limits included', async () => {
  const a = generateCases(SCHEMA, { count: 2000, seed: 7 });
  assert.deepEqual(generateCases(SCHEMA, { count: 2000, seed: 7 }), a);
  assert.notDeepEqual(generateCases(SCHEMA, { count: 2000, seed: 8 }), a);
  const args = a.flatMap((c) => c.ops.filter((o) => o.op === 'add').map((o) => o.args));
  assert.ok(args.length > 100);
  assert.ok(args.every(([n, p]) => Number.isInteger(n) && n >= -2147483648 && n <= 2147483647 && [1, 2].includes(p)));
  assert.ok(args.some(([n]) => n === -2147483648) && args.some(([n]) => n === 2147483647), 'the type limits come up');
});

test('AC1: the code and the model agree on every one of the random inputs and the boundary cases', async () => {
  const r = await differentialTest({ schema: SCHEMA, boundary: [{ id: 'b1', ops: [{ op: 'cancel' }, { op: 'pay' }] }], count: 100000, seed: 1, model: side(), code: side() });
  assert.deepEqual([r.ok, r.cases, r.differences, r.failed], [true, 100001, 0, null]);
});

test('AC2: a disagreement fails with the number of differing cases and the first failing input', async () => {
  const r = await differentialTest({ schema: SCHEMA, count: 1000, seed: 1, model: side(), code: side('differ') });
  assert.equal(r.ok, false);
  assert.equal(r.differences, 100);
  assert.equal(r.first.case.id, 4);
  assert.equal(Number(r.first.code), Number(r.first.model) + 1, 'the answers as their exact JSON text');
});

test('a side counts only with exit 0 and exactly one answer per case, in order, none an error', async () => {
  for (const [brk, why] of [['crash', /the code's adapter exited 3/], ['short', /answered 999 line\(s\) for 1000 case\(s\); the run does not count/], ['extra', /answered 1001 line\(s\)/], ['error', /could not run case 1: unknown operation/], ['order', /answered case 2 where case 1 was due/]]) {
    const r = await differentialTest({ schema: SCHEMA, count: 1000, seed: 1, model: side(), code: side(brk) });
    assert.equal(r.ok, false, brk);
    assert.match(r.failed, why, brk);
  }
});

// The stdin hang (council round 2): a side that never answers is killed at its time limit and the run does not count;
// a side with no time limit does not run at all.
test('a side that does not answer within rules.differentialTests.timeoutSec is killed and fails the test; a side with no limit does not run', async () => {
  const started = Date.now();
  const r = await differentialTest({ schema: SCHEMA, count: 1000, seed: 1, model: side(), code: side('hang', 2) });
  assert.equal(r.ok, false);
  assert.match(r.failed, /^the code's adapter did not answer within 2 s \(rules\.differentialTests\.timeoutSec\); the run does not count/);
  assert.ok(Date.now() - started < 60_000, 'killed at its limit');
  assert.match((await differentialTest({ schema: SCHEMA, count: 10, seed: 1, model: { ...side(), timeoutSec: undefined }, code: side() })).failed, /^the model has no time limit/);
});

test('compare names the first differing case with both answers', async () => {
  const cases = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(compare(cases, new Map([[1, 'a'], [2, 'b']]), new Map([[1, 'a'], [2, 'c']])), { cases: 2, differences: 1, first: { case: { id: 2 }, model: '"b"', code: '"c"' } });
});

test('SOL-10: an answer without its own out never agrees, even with another missing one; JSON null is an answer; no case at all fails', async () => {
  const schema = { sequences: [{ ops: [{ op: 'pay' }, { op: 'cancel' }], length: [1, 3] }] };
  const missing = await differentialTest({ schema, count: 2, seed: 1, model: side('noout'), code: side('noout') });
  assert.deepEqual([missing.ok, missing.failed], [false, "the model answered case 1 without an `out`; the run does not count"]);
  assert.equal((await differentialTest({ schema, count: 2, seed: 1, model: side('null'), code: side('null') })).ok, true, 'null is a real answer');
  assert.match((await differentialTest({ schema, count: 2, seed: 1, model: side(), code: side('array') })).failed, /^the code's adapter wrote a line that is not an answer object for case 1/);
  assert.deepEqual([(await differentialTest({ schema, count: 0, seed: 1, model: side(), code: side() })).ok, (await differentialTest({ schema, count: 0, seed: 1, model: side(), code: side() })).failed], [false, 'no random case to run (rules.differentialTests.inputs is 0); the boundary cases alone do not count']);
});

// SOL-13 (council round 2): answers are JSON values. The same object with its keys in another order, and the same number
// written another way (1 and 1.0), agree; two integers JSON.parse would make equal (beyond 2^53) differ.
test('SOL-13: answers compare as JSON values: key order and number spelling do not matter, and every digit of a number does', async () => {
  const run = (a, b) => differentialTest({ schema: SCHEMA, count: 50, seed: 3, model: side(a), code: side(b) });
  const same = await run('object', 'reorder');
  assert.deepEqual([same.ok, same.differences], [true, 0], JSON.stringify(same.first));
  const big = await run('big', 'big2');
  assert.deepEqual([big.ok, big.differences], [false, 50]);
  assert.equal((await run('big', 'big')).ok, true);
});

// SOL-12 (council round 2): random cases every time (GEN-26 AC1); the boundary cases alone never count.
test('SOL-12: a run with no random case fails, whatever boundary cases it has', async () => {
  const out = await differentialTest({ schema: SCHEMA, boundary: [{ id: 'b1', ops: [] }], count: 0, seed: 1, model: side(), code: side() });
  assert.equal(out.ok, false);
  assert.match(out.failed, /no random case to run \(rules\.differentialTests\.inputs is 0\); the boundary cases alone do not count/);
});

// SOL-13 (council round 3): no precision is lost anywhere. Two numbers with adjacent exponents beyond 2^53 differ; two equal
// strings with an escaped NUL (any valid JSON string) agree; and a mismatch reports both answers as written.
test('SOL-13: exponents beyond 2^53 compare exactly, any valid JSON string is an answer, and a mismatch shows the exact values', async () => {
  const run = (a, b) => differentialTest({ schema: SCHEMA, count: 5, seed: 3, model: side(a), code: side(b) });
  const exp = await run('exp', 'exp2');
  assert.deepEqual([exp.ok, exp.differences], [false, 5]);
  assert.equal((await run('exp', 'exp')).ok, true);
  const nul = await run('nul', 'nul');
  assert.deepEqual([nul.ok, nul.failed], [true, null], 'an escaped NUL is a valid string');
  const big = await run('big', 'big2');
  assert.deepEqual([big.first.model, big.first.code], ['9007199254740993', '9007199254740992']);
  assert.match(diffWords(big), /: model 9007199254740993, code 9007199254740992$/);
  assert.match(diffWords(exp), /: model 1e9007199254740993, code 1e9007199254740992$/);
});

// Follow-up 7 (council round 12): the gate's tools run asynchronously, so a slow step blocks nothing beside it (a timer
// keeps firing while one runs), each within the limit it is given: past it, it is ended and answers ETIMEDOUT; past its
// output buffer, ENOBUFS; with no limit it does not start.
test('follow-up 7: a tool runs without blocking its caller, within its own limit and buffer, and never without a limit', async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 50);
  const slow = await runTool(process.execPath, ['-e', 'setTimeout(() => console.log("done"), 1500)'], { timeoutSec: 30 });
  clearInterval(timer);
  assert.deepEqual([slow.status, slow.stdout.trim()], [0, 'done']);
  assert.ok(ticks >= 10, `the caller's timers ran while the tool did (${ticks} ticks)`);
  const started = Date.now();
  const hung = await runTool(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutSec: 1 });
  assert.deepEqual([hung.status, hung.error?.code], [null, 'ETIMEDOUT']);
  assert.ok(Date.now() - started < 20_000, 'ended at its limit');
  const loud = await runTool(process.execPath, ['-e', 'process.stdout.write("x".repeat(4096))'], { timeoutSec: 30, maxBuffer: 1024 });
  assert.equal(loud.error?.code, 'ENOBUFS');
  const echoed = await runTool(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { timeoutSec: 30, input: 'in' });
  assert.equal(echoed.stdout, 'in');
  assert.throws(() => runTool(process.execPath, ['-e', '0'], {}), /needs a time limit/);
});
