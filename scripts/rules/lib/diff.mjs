// The differential tests of a rule proved on a model (GEN-26): the same inputs through the application's code and the
// compiled model, compared. Shared by every pack, never copied per pack: the case generator, the runner that holds
// both sides to the adapter contract, and the comparison. A pack's adapter only runs its code for the cases.
//
// The adapter contract (docs/ai-pipeline/proven-rules.md#the-adapter-contract), the same for the model binary and every
// pack's code adapter: cases as JSON lines on stdin, `{"id": <id>, "ops": [{"op": "<name>", "args": [...]}, ...]}`;
// exactly one result line per case on stdout, in order, `{"id": <id>, "out": <any JSON>}`, or `{"id": <id>, "error":
// "<why>"}` for an input it cannot run (never a dropped case). A run counts only when it exits 0 and answers every case
// exactly once without an error.
import fs from 'node:fs';
import { runTool } from './check.mjs';

export class ContractError extends Error {}

// The contract in words, for the agent that writes an adapter and for the docs.
export const CONTRACT = 'Cases come as JSON lines on stdin, `{"id": <id>, "ops": [{"op": "<name>", "args": [...]}, ...]}`. Write exactly one line per case on stdout, in the same order: `{"id": <id>, "out": <any JSON>}`, or `{"id": <id>, "error": "<why>"}` for a case it cannot run (never drop one). Exit 0. A run counts only then; the harness compares the code\'s answers with the model\'s.';

// A seeded generator (mulberry32): the same seed gives the same cases on every machine.
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const between = (next, [lo, hi]) => lo + Math.floor(next() * (hi - lo + 1));
// One argument from its schema: `{"int": [lo, hi]}` (limits included, chosen now and then), `{"pick": [values]}`.
function arg(next, spec) {
  if (spec.pick) return spec.pick[Math.floor(next() * spec.pick.length)];
  if (spec.int) return next() < 0.05 ? spec.int[Math.floor(next() * 2)] : between(next, spec.int);
  throw new ContractError(`an argument schema needs "int" or "pick": ${JSON.stringify(spec)}`);
}

// The adapter's case files as the generator and readBoundary read them: the adapter brief quotes it (adapter.mjs).
export const CASE_FILES = '`cases.json` is `{"sequences": [{"weight": <w>, "length": [<lo>, <hi>], "ops": [{"op": "<name>", "args": [<argument>, ...]}, ...]}, ...]}`, nothing else: a case picks a sequence by weight, then between `<lo>` and `<hi>` operations from its `ops`; an argument is `{"int": [<lo>, <hi>]}` (limits included) or `{"pick": [<JSON values>]}`, no other kind. `boundary-cases.jsonl` holds one case per line, `{"ops": [{"op": "<name>", "args": [<JSON values>]}, ...]}`; the harness gives it its id.';

// `count` random cases from the adapter's schema (`cases.json`, CASE_FILES); a sequence is picked by weight, then its operations.
export function generateCases(schema, { count, seed }) {
  const next = rng(seed);
  const seqs = schema.sequences ?? [];
  if (!seqs.length) throw new ContractError('cases.json lists no sequence');
  const total = seqs.reduce((n, s) => n + (s.weight ?? 1), 0);
  const pick = () => {
    let r = next() * total;
    return seqs.find((s) => (r -= s.weight ?? 1) < 0) ?? seqs.at(-1);
  };
  return Array.from({ length: count }, (_, i) => {
    const s = pick();
    const ops = Array.from({ length: between(next, s.length ?? [1, 1]) }, () => s.ops[Math.floor(next() * s.ops.length)]);
    return { id: i + 1, ops: ops.map((o) => ({ op: o.op, args: (o.args ?? []).map((a) => arg(next, a)) })) };
  });
}

// The boundary cases (JSON lines), each with its own id `b<n>`: they run with the random cases, every time.
export const readBoundary = (file) => (file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l, i) => ({ ...JSON.parse(l), id: `b${i + 1}` })) : []);

// Answers are compared as JSON values that lose nothing (SOL-13, rounds 2 and 3): object keys in any order, arrays in
// order, any valid JSON string (every escape, \u0000 included), and every number by its exact decimal value: 1, 1.0 and
// 10e-1 are one value, and no two distinct numbers are, however many digits or however large an exponent they have
// (9007199254740993 is not 9007199254740992, nor 1e9007199254740993 1e9007199254740992). A number keeps the text it was
// written in, which is what a mismatch reports. A repeated key keeps its last value, as JSON.parse does.
class Num {
  constructor(text) {
    this.text = text;
    this.value = exactNumber(text);
  }
}
// A number's exact value: `<sign><digits>e<exponent>`, its digits without leading or trailing zeros, the exponent a BigInt.
function exactNumber(token) {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  let digits = `${m[2]}${m[3] ?? ''}`.replace(/^0+/, '');
  let exp = BigInt(m[4] ?? 0) - BigInt(m[3]?.length ?? 0);
  if (!digits) return '0';
  while (digits.endsWith('0')) {
    digits = digits.slice(0, -1);
    exp += 1n;
  }
  return `${m[1]}${digits}e${exp}`;
}
const WS = /[ \t\n\r]*/y;
// A JSON string literal: any character from U+0020 but `"` and `\`, or a valid escape.
const STR = /"(?:[\u0020\u0021\u0023-\u005b\u005d-\uffff]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const NUM = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const LIT = /true|false|null/y;
// One answer line as a JSON value: numbers as Num, objects without a prototype (any key is data). Throws SyntaxError
// for a line that is not one JSON value.
export function parseExact(line) {
  let i = 0;
  const fail = (what) => {
    throw new SyntaxError(`expected ${what} at character ${i}`);
  };
  const take = (re) => {
    re.lastIndex = i;
    const m = re.exec(line);
    if (!m) return null;
    i = re.lastIndex;
    return m[0];
  };
  const ws = () => take(WS);
  const items = (close, item) => {
    ws();
    if (line[i] === close) return void i++;
    for (;;) {
      item();
      ws();
      const c = line[i++];
      if (c === close) return;
      if (c !== ',') fail(`',' or '${close}'`);
    }
  };
  const value = () => {
    ws();
    const ch = line[i];
    if (ch === '{') {
      i++;
      const obj = Object.create(null);
      items('}', () => {
        ws();
        const key = take(STR) ?? fail('a key');
        ws();
        if (line[i++] !== ':') fail("':'");
        obj[JSON.parse(key)] = value();
      });
      return obj;
    }
    if (ch === '[') {
      i++;
      const list = [];
      items(']', () => list.push(value()));
      return list;
    }
    if (ch === '"') return JSON.parse(take(STR) ?? fail('a string'));
    const num = take(NUM);
    if (num !== null) return new Num(num);
    return JSON.parse(take(LIT) ?? fail('a value'));
  };
  const v = value();
  ws();
  if (i !== line.length) fail('the end of the line');
  return v;
}
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Num);
// An answer's id as the cases hold it (a small whole number, or a boundary case's string).
const idOf = (v) => (v instanceof Num ? Number(v.text) : v);
// The canonical text of a parsed value: keys sorted, numbers by their exact value (never confused with a string).
export const canonical = (v) => (v instanceof Num ? `n:${v.value}` : Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : isObject(v) ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
// A parsed value as JSON text, each number exactly as it was written (the report's display).
export const shown = (v) => (v instanceof Num ? v.text : Array.isArray(v) ? `[${v.map(shown).join(',')}]` : isObject(v) ? `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${shown(v[k])}`).join(',')}}` : JSON.stringify(v));

// Runs one side on the cases and holds it to the contract. Returns Map id -> out; throws ContractError naming the
// breach (a crash, a missing, extra, reordered or failed answer, or no answer within `timeoutSec`). The cases go to its
// stdin, which is closed after them; a side that does not finish in time is killed and the run does not count.
export async function runSide(name, { cmd, args = [], cwd, env, timeoutSec }, cases) {
  if (!(timeoutSec > 0)) throw new ContractError(`${name} has no time limit (rules.differentialTests.timeoutSec); the run does not count`);
  const input = `${cases.map((c) => JSON.stringify(c)).join('\n')}\n`;
  const r = await runTool(cmd, args, { cwd, env, input, maxBuffer: 1024 * 1024 * 1024, timeoutSec, killSignal: 'SIGKILL' });
  if (r.error?.code === 'ETIMEDOUT') throw new ContractError(`${name} did not answer within ${timeoutSec} s (rules.differentialTests.timeoutSec); the run does not count`);
  if (r.status !== 0) throw new ContractError(`${name} exited ${r.status ?? r.signal ?? r.error?.message}: ${String(r.stderr ?? '').trim().split('\n').slice(-3).join(' ')}`);
  const lines = String(r.stdout).split('\n').filter((l) => l.trim());
  if (lines.length !== cases.length) throw new ContractError(`${name} answered ${lines.length} line(s) for ${cases.length} case(s); the run does not count`);
  const out = new Map();
  lines.forEach((line, i) => {
    let res;
    try {
      res = parseExact(line);
    } catch (error) {
      if (error instanceof ContractError) throw error;
      throw new ContractError(`${name} wrote a line that is not JSON for case ${cases[i].id}: ${line.slice(0, 120)}`);
    }
    if (!isObject(res)) throw new ContractError(`${name} wrote a line that is not an answer object for case ${cases[i].id}: ${line.slice(0, 120)}`);
    if (idOf(res.id) !== cases[i].id) throw new ContractError(`${name} answered case ${shown(res.id)} where case ${cases[i].id} was due`);
    if (res.error !== undefined) throw new ContractError(`${name} could not run case ${cases[i].id}: ${typeof res.error === 'string' ? res.error : shown(res.error)}`);
    // Every answer has its own `out` (JSON null is an answer): a missing one never agrees with another missing one.
    if (!Object.hasOwn(res, 'out')) throw new ContractError(`${name} answered case ${cases[i].id} without an \`out\`; the run does not count`);
    out.set(idOf(res.id), res.out);
  });
  return out;
}

// The comparison: every case's answers, the number that differ, and the first one with its input.
export function compare(cases, model, code) {
  const differing = cases.filter((c) => canonical(model.get(c.id)) !== canonical(code.get(c.id)));
  const first = differing[0];
  return { cases: cases.length, differences: differing.length, first: first ? { case: first, model: shown(model.get(first.id)), code: shown(code.get(first.id)) } : null };
}

// One differential test of a rule: the boundary cases and `count` random cases from `seed`, through the model and the
// code. Returns { ok, cases, differences, first, seed, failed }.
export async function differentialTest({ schema, boundary = [], count, seed, model, code }) {
  try {
    // GEN-26 AC1: random cases every time; boundary cases alone never count (SOL-12, round 2).
    if (!(Number.isInteger(count) && count >= 1)) throw new ContractError(`no random case to run (rules.differentialTests.inputs is ${count}); the boundary cases alone do not count`);
    const cases = [...boundary, ...generateCases(schema, { count, seed })];
    const result = compare(cases, await runSide('the model', model, cases), await runSide("the code's adapter", code, cases));
    return { ok: result.differences === 0, seed, ...result, failed: null };
  } catch (error) {
    if (!(error instanceof ContractError)) throw error;
    return { ok: false, seed, cases: 0, differences: null, first: null, failed: error.message };
  }
}

// A differential test's result in words, the one wording of the gate's report and the pull request's table: the cases
// that agree, the first failing input with both answers, or why it did not run.
export function diffWords(d) {
  if (d.pending) return 'the differential-test adapter is pending (its own review brings it; until then a change to application code in the area waits for it)';
  if (d.ok) return `${d.cases} differential cases agree (seed ${d.seed})`;
  if (d.first) return `the code disagrees with the model on ${d.differences} of ${d.cases} cases (seed ${d.seed}); first failing input ${JSON.stringify(d.first.case)}: model ${d.first.model}, code ${d.first.code}`;
  return `the differential test did not run: ${d.failed}`;
}
