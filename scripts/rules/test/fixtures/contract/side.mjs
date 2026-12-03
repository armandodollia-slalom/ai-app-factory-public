#!/usr/bin/env node
// A side of a differential test under the adapter contract, for the tests: each case's answer is the number of `pay`
// operations after the last `cancel`, unless SIDE_BREAK names a way to break the contract or the model:
//   differ   one case in ten answers one more   crash   exits 3          short   drops the last answer
//   extra    writes one more line               error   the first case is an error   order   swaps two answers
//   noout    every answer without its out       null    every answer is JSON null    array   every answer is a list
//   object   each answer as { count, kind }     reorder the same, keys in the other order, the count as `n.0`
//   big      9007199254740993 for every answer  big2    9007199254740992 for every answer
//   hang     reads the cases, then never answers
//   exp      1e9007199254740993 for every answer  exp2    1e9007199254740992 for every answer
//   nul      the string "a\u0000b" (an escaped NUL) for every answer
// Stdin is read as a stream (cli.mjs readStdin): fs.readFileSync(0) on the socket a parent's spawn gives can wait for ever.
import { readStdin } from '../../../../pipeline/lib/cli.mjs';

const cases = (await readStdin()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const brk = process.env.SIDE_BREAK ?? '';
if (brk === 'hang') await new Promise(() => setInterval(() => {}, 1000));
const answer = (c) => {
  const after = c.ops.map((o) => o.op).join(' ').split('cancel').at(-1);
  return (after.match(/pay/g) ?? []).length;
};
let out = cases.map((c, i) => ({ id: c.id, out: answer(c) + (brk === 'differ' && i % 10 === 3 ? 1 : 0) }));
if (brk === 'error') out[0] = { id: out[0].id, error: 'unknown operation' };
if (brk === 'short') out = out.slice(0, -1);
if (brk === 'extra') out.push({ id: 'x', out: 0 });
if (brk === 'order') [out[0], out[1]] = [out[1], out[0]];
if (brk === 'noout') out = out.map(({ id }) => ({ id }));
if (brk === 'null') out = out.map(({ id }) => ({ id, out: null }));
if (brk === 'array') out = out.map(() => []);
if (brk === 'object') out = out.map(({ id, out: n }) => ({ id, out: { count: n, kind: 'pays' } }));
const line = (o) => {
  if (brk === 'reorder') return `{"out": {"kind": "pays", "count": ${o.out}.0}, "id": ${JSON.stringify(o.id)}}`;
  if (brk === 'big' || brk === 'big2') return `{"id": ${JSON.stringify(o.id)}, "out": ${brk === 'big' ? '9007199254740993' : '9007199254740992'}}`;
  if (brk === 'exp' || brk === 'exp2') return `{"id": ${JSON.stringify(o.id)}, "out": ${brk === 'exp' ? '1e9007199254740993' : '1e9007199254740992'}}`;
  if (brk === 'nul') return `{"id": ${JSON.stringify(o.id)}, "out": "a\\u0000b"}`;
  return JSON.stringify(o);
};
process.stdout.write(`${out.map(line).join('\n')}\n`);
process.exitCode = brk === 'crash' ? 3 : 0;
