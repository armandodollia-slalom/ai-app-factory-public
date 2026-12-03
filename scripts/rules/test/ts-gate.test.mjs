// GEN-29, typescript: no verifier proves TypeScript as written, so the pack uses the Lean model with differential tests
// through its adapter (fast-check drives the cases), and the four checks the spike found necessary: the surface check
// by the pack's language server (typescript-language-server), failing closed; fail-closed import parsing; the adapter
// locked in rules.lock and run from the gate's work folder; a run counting only with exit 0 and one answer per case.
// The full gate needs Lean 4.36.0 (FACTORY_TEST_ELAN_HOME, else ~/.elan); the surface and import tests need only the
// factory's own node_modules.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gateReport, rulesGate } from '../lib/gate.mjs';
import { importProblems, surfaceProblems, surfaceServer } from '../lib/surface.mjs';
import { loadPacks } from '../../factory/lib/detect.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { checkRule } from '../lib/prove.mjs';
import { entryRules, reflectiveRefs } from '../lib/reflective.mjs';
import { entryKinds } from '../lib/entries.mjs';
import { toolingTs } from '../lib/loads.mjs';
import { addSubmodule, realLean, tempRepo, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TS = path.join(ROOT, 'scripts/rules/test/fixtures/ts-rule');
const LEAN_RULE = path.join(ROOT, 'scripts/rules/test/fixtures/order-rule/rule');
const { elan: ELAN, skip: LEAN } = realLean();
const ADAPTER = 'rules/RULE-1/adapter';

// A typescript repository with RULE-1 (the order fixture's Lean model) approved and locked. The pack's rule tooling
// (rules.toolchains.typescript: the pinned typescript, typescript-language-server and fast-check, which CI installs
// outside the checkout) is the factory's own install here; `modules: false` gives an empty tooling folder. The
// checkout has no node_modules: the gate never loads its tools from there (SOL-09, SOL-12, council round 2).
function repo(t, { modules = true } = {}) {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-tooling-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { lean: ELAN, typescript: modules ? ROOT : empty }, differentialTests: { inputs: 2000 } } });
  fs.cpSync(path.join(TS, 'src'), path.join(r.dir, 'src'), { recursive: true });
  r.write('package.json', '{ "name": "shop", "type": "module" }\n');
  fs.cpSync(path.join(LEAN_RULE, 'formal'), path.join(r.dir, 'rules/RULE-1/formal'), { recursive: true });
  for (const f of ['lean/Main.lean', 'cases.json', 'boundary-cases.jsonl']) fs.cpSync(path.join(LEAN_RULE, 'adapter', f), path.join(r.dir, ADAPTER, f));
  fs.cpSync(path.join(ROOT, 'packs/typescript/rules/adapter/code'), path.join(r.dir, ADAPTER, 'code'), { recursive: true });
  fs.cpSync(path.join(TS, 'adapter'), path.join(r.dir, ADAPTER), { recursive: true });
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } }, 'A cancelled order never becomes paid.');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule');
  return { ...r, config };
}

test('the surface check asks the language server: every writer of the state is reached only through the adapter\'s entry points', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  assert.deepEqual(await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER)), []);
});

// SOL-09, SOL-12 (council round 2): the surface check's compiler and language server come from the pack's rule tooling,
// never the checkout: a change that ships its own broken `typescript` and `typescript-language-server` in node_modules
// changes nothing.
test('SOL-12: the checkout\'s own typescript and language server are never loaded: the pack\'s tooling is', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('node_modules/typescript/package.json', '{ "name": "typescript", "main": "index.js" }\n');
  r.write('node_modules/typescript/index.js', 'throw new Error("the checkout\'s typescript was loaded");\n');
  r.write('node_modules/.bin/typescript-language-server', '#!/bin/sh\necho "the checkout\'s server ran" >&2\nexit 7\n');
  fs.chmodSync(path.join(r.dir, 'node_modules/.bin/typescript-language-server'), 0o755);
  assert.deepEqual(await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER)), []);
});

test('AC3: a writer of the rule\'s state that the adapter\'s entry points do not reach fails the surface check and is named, across files', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('src/admin.mjs', "// An admin tool that reopens an order: a writer the model does not have.\n/** @param {import('./order.mjs').Order} order */\nexport function reopen(order) {\n  order.status = 'submitted';\n}\n");
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', '  refund() {\n    this.markRefunded();\n  }\n\n  markRefunded() {\n    this.#status = \'refunded\';\n  }\n\n  cancel() {'));
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER));
  // The guarded field is #private (round 6): the write in another file is refused by its name, and the class's own
  // writer outside the entry points is named twice, unreached and not #private (round 7: every member but the entry
  // points, refund too).
  assert.ok(problems.some((p) => /\(a store of status\) on line 4 of src\/admin\.mjs: order\.status = 'submitted'; \(the reserved-name rule: /.test(p)), problems.join('\n'));
  for (const member of ['markRefunded', 'refund']) assert.ok(problems.some((p) => new RegExp(`\\(the member ${member}\\) on line \\d+ of src/order\\.mjs: .*\\(the private rule: `).test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /^markRefunded \(src\/order\.mjs:\d+\) writes the rule's state and is reached from refund \(src\/order\.mjs:\d+\)/.test(p)), problems.join('\n'));
});

test('AC4: without the pack\'s language server the surface check fails closed and says why; it never passes by skipping', { timeout: 120_000 }, async (t) => {
  const r = repo(t, { modules: false });
  const saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin';
  t.after(() => (process.env.PATH = saved));
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /(the typescript language server \(typescript-language-server\) failed: .*|no typescript package.*); the surface check fails closed|no typescript package: .*fails closed/);
  const dotnet = await surfaceProblems(r.config, 'dotnet', path.join(r.dir, ADAPTER));
  assert.match(dotnet.join('\n'), /no language server of the dotnet pack reads \.mjs files: the surface check fails closed/, 'the dotnet pack too, without a server for the state');
  fs.rmSync(path.join(r.dir, ADAPTER, 'surface.json'));
  assert.deepEqual(await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER)), ['the adapter has no surface.json: the surface check cannot run, so it fails']);
});

test('fail-closed import parsing: a load the parser cannot follow, in the adapter or the rule\'s area, fails and is named', (t) => {
  const r = repo(t);
  assert.deepEqual(importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] }), [], 'the pack\'s template is the pack\'s, not the rule\'s');
  r.write(`${ADAPTER}/code/ops.mjs`, `${r.read(`${ADAPTER}/code/ops.mjs`)}\nconst other = await import(process.env.ORDER_MODULE);\n`);
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\nexport const hook = require(process.env.HOOK);\n`);
  const problems = importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] });
  assert.equal(problems.length, 2);
  assert.match(problems.join('\n'), /cannot follow the load on line \d+ of rules\/RULE-1\/adapter\/code\/ops\.mjs: const other = await import\(process\.env\.ORDER_MODULE\)/);
  assert.match(problems.join('\n'), /cannot follow the load on line \d+ of src\/order\.mjs: export const hook = require/);
});

// SOL-06 (council round 2): the import check follows an import that is not relative, by the project's resolver (a
// tsconfig path, the package's own name through its exports), into the project's files; one that resolves to nothing
// fails closed.
// SOL-06 (council round 3): a comment cannot hide a load. The TypeScript compiler's syntax tree lists the loads (a comment
// between `import` and its specifier hid a side-effect import from the old pattern), and the deny patterns read the code
// without its comments (`new/**/Function`, `require /* x */ (...)`).
test('SOL-06: a comment hides no load: the side-effect import behind a comment is followed, and a comment splits no denied load', (t) => {
  const r = repo(t);
  const check = () => importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] });
  const order = fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8');
  assert.deepEqual(check(), [], 'the fixture loads nothing it cannot follow');
  r.write('src/order.mjs', `import /* side effect */ './missing-hook.mjs';\n${order}`);
  assert.match(check().join('\n'), /cannot resolve the import \.\/missing-hook\.mjs of src\/order\.mjs to a file of the checkout/);
  r.write('src/order.mjs', `${order}\nexport const make = new/**/Function('return 1');\n`);
  assert.match(check().join('\n'), /cannot follow Function on line \d+ of src\/order\.mjs: export const make = new\/\*\*\/Function\('return 1'\); \(the code-runner rule: Function reaches code the check cannot read/);
  r.write('src/order.mjs', `${order}\nexport const hook = require /* x */ (process.env.HOOK);\n`);
  assert.match(check().join('\n'), /cannot follow the load on line \d+ of src\/order\.mjs: export const hook = require \/\* x \*\/ \(process\.env\.HOOK\); \(its module is not a string; failing closed\)/);
});

// F11 (council round 3), the TypeScript side: JavaScript accepts unicode escapes in names, so `eval` is eval and
// `Reflect.set` is Reflect.set: the deny patterns read the code as the compiler does, and fail closed.
test('F11: a denied load or write spelled with a unicode escape is still denied', async (t) => {
  const r = repo(t);
  const check = () => importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] }).join('\n');
  const order = fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8');
  r.write('src/order.mjs', `${order}\nexport const run = ev\\u0061l('1');\n`);
  assert.match(check(), /cannot follow eval on line \d+ of src\/order\.mjs: export const run = ev\\u0061l\('1'\); \(the code-runner rule: eval reaches code the check cannot read/);
  r.write('src/order.mjs', `${order}\nexport const reopen = (o) => Reflect.s\\u{65}t(o, 'status', 'submitted');\n`);
  const surface = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  // The write is found by what it resolves to (R3-4), whatever its spelling.
  assert.match(surface.join('\n'), /cannot follow a reflective write \(Reflect\.s\\u\{65\}t\) on line \d+ of src\/order\.mjs/, surface.join('\n'));
});

test('SOL-06: a tsconfig path or the package\'s own name is followed into the project\'s files; an unresolvable import fails closed', (t) => {
  const r = repo(t);
  const check = () => importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] });
  r.write('src/hook.mjs', 'export const hook = require(process.env.HOOK);\n');
  r.write('tsconfig.json', JSON.stringify({ compilerOptions: { allowJs: true, baseUrl: '.', paths: { '@app/*': ['src/*'] } } }));
  r.write('src/order.mjs', `import { hook } from '@app/hook.mjs';\n${fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8')}`);
  assert.match(check().join('\n'), /cannot follow the load on line 1 of src\/hook\.mjs: export const hook = require/, 'the tsconfig path is followed');
  fs.rmSync(path.join(r.dir, 'tsconfig.json'));
  r.write('package.json', JSON.stringify({ name: 'shop', type: 'module', exports: { './hook': './src/hook.mjs' } }));
  r.write('src/order.mjs', `import { hook } from 'shop/hook';\n${fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8')}`);
  assert.match(check().join('\n'), /cannot follow the load on line 1 of src\/hook\.mjs: export const hook = require/, 'the package\'s own name is followed');
  r.write('src/order.mjs', `import { x } from 'no-such-package';\nimport fs from 'node:fs';\n${fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8')}`);
  const problems = check();
  assert.equal(problems.length, 1, problems.join('\n'));
  assert.match(problems[0], /^cannot resolve the import no-such-package of src\/order\.mjs \(.*; failing closed\)$/, 'a Node builtin is not the project\'s; a package that resolves to nothing fails');
});

test('AC1, AC2, AC5: the rule gate proves the rule and runs the differential tests through the real TypeScript code; a disagreement fails naming the rule and an input; an adapter edited in the change fails at the hash', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  const ok = await rulesGate(r.config, { base: 'main', files: ['src/order.mjs'], seed: 7 });
  assert.equal(ok.status, 'passed', gateReport(ok));
  assert.deepEqual([ok.results[0].diff.cases, ok.results[0].diff.differences], [2002, 0]);
  r.write('src/order.mjs', r.read('src/order.mjs').replace("if (this.#status === 'cancelled') throw new Error('a cancelled order cannot be paid');", ''));
  const bad = await rulesGate(r.config, { base: 'main', files: ['src/order.mjs'], seed: 7 });
  assert.match(gateReport(bad), /^RULE-1 FAILED: the code disagrees with the model on \d+ of 2002 cases \(seed 7\); first failing input \{"ops":\[\{"op":"cancel"\},\{"op":"pay"\}\],"id":"b1"\}/);
  r.write('src/order.mjs', fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8'));
  r.write(`${ADAPTER}/code/ops.mjs`, r.read(`${ADAPTER}/code/ops.mjs`).replace('statuses.push(order.status);', "statuses.push(order.status === 'paid' ? 'paid' : order.status);"));
  const edited = await rulesGate(r.config, { base: 'main', files: ['src/order.mjs'], seed: 7 });
  assert.match(gateReport(edited), /RULE-1 FAILED: its proof is open \(hash: /);
});

// The owner's ruling, round 6 (SOL-23, SOL-24): the guarded field, and every writer that is no entry point, are ES
// #private in the verified class, so the JavaScript runtime itself refuses every access from outside it.
test('round 6: a guarded field or a non-entry writer that is not #private fails the surface check', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('src/order.mjs', r.read('src/order.mjs').replace("    this.#status = 'paid';\n  }", "    this.markPaid();\n  }\n\n  markPaid() {\n    this.#status = 'paid';\n  }"));
  const check = async () => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n');
  assert.match(await check(), /\(the member markPaid\) on line \d+ of src\/order\.mjs: .*\(the private rule: the member markPaid in order\.mjs must be ES #private/);
  r.write('src/order.mjs', r.read('src/order.mjs').replaceAll('markPaid()', '#markPaid()'));
  assert.doesNotMatch(await check(), /the private rule/, 'a #private writer passes');
  r.write(`${ADAPTER}/surface.json`, r.read(`${ADAPTER}/surface.json`).replace('"#status"', '"status"'));
  assert.match(await check(), /\(the guarded field status\) on line 1 of src\/order\.mjs: .*\(the private rule: /);
});

// SOL-27 (council round 7): the writer list missed a method writing through `const self = this` and a static one writing
// another order, and a computed name called both from outside (`o['mark' + 'Paid']()`, `Order['set' + 'tle'](o)`); the
// real gate said proved. The owner's ruling: every member of the guarded class but its entry points is #private,
// whatever its body does (a read-only helper, an arrow property and a property holding a private method too).
const SOL27 = {
  self: ["    this.#status = 'paid';\n  }", "    this.markPaid();\n  }\n\n  markPaid() {\n    const self = this;\n    self.#status = 'paid';\n  }", 'markPaid'],
  stat: ["    this.#status = 'paid';\n  }", "    Order.settle(this);\n  }\n\n  static settle(o) {\n    o.#status = 'paid';\n  }", 'settle'],
  reader: ['  cancel() {', '  describe() {\n    return `order ${this.#status}`;\n  }\n\n  cancel() {', 'describe'],
  arrow: ['  cancel() {', '  force = () => this.#status;\n\n  cancel() {', 'force'],
  exposed: ['  cancel() {', '  #mark() {}\n\n  alias = this.#mark;\n\n  cancel() {', 'alias'],
  assigned: ['  #status = \'submitted\';\n', "  #status = 'submitted';\n\n  constructor() {\n    this.peek = () => this.#status;\n  }\n", 'peek (stored on this)'],
};
const SOL27_OUTSIDE = { self: "export const go = (o) => o['mark' + 'Paid']();\n", stat: "import { Order } from './order.mjs';\nexport const go = (o) => Order['set' + 'tle'](o);\n" };
test('SOL-27: every member of the guarded class but its entry points must be #private, whatever its body does', { timeout: 300_000 }, async (t) => {
  for (const [name, [from, to, member]] of Object.entries(SOL27)) {
    const r = repo(t);
    r.write('src/order.mjs', r.read('src/order.mjs').replace(from, to));
    if (SOL27_OUTSIDE[name]) r.write('src/y.mjs', SOL27_OUTSIDE[name]);
    const check = async () => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n');
    const said = member.replace(/[()]/g, '\\$&');
    assert.match(await check(), new RegExp(`\\(the member ${said}\\) on line \\d+ of src/order\\.mjs: .*\\(the private rule: the member ${said} in order\\.mjs must be ES #private`), name);
    // The control: the same member made #private passes the private rule.
    const bare = member.split(' ')[0];
    r.write('src/order.mjs', r.read('src/order.mjs').replace(new RegExp(`\\b(?<![#.])${bare}\\b`, 'g'), `#${bare}`).replace(new RegExp(`(Order|this|self)\\.${bare}\\b`, 'g'), `$1.#${bare}`));
    r.write('src/y.mjs', 'export const go = () => 0;\n');
    assert.doesNotMatch(await check(), /the private rule/, `${name}, #private: ${r.read('src/order.mjs')}`);
  }
});

// SOL-32 (council round 8): a closure made inside the guarded class wrote #status from outside the class, returned by an
// entry point, handed to a callback, or put on a global by a static block; the real gate said proved. Each fails the
// closure rule now, and so does a #private method taken as a value.
const CANCELLED = "    this.#status = 'cancelled';\n  }";
const MARK_PAID = "\n\n  #markPaid() {\n    this.#status = 'paid';\n  }";
const SOL32 = {
  ret: ['  cancel() {', CANCELLED, "  cancel() {", "    this.#status = 'cancelled';\n    return () => {\n      this.#status = 'paid';\n    };\n  }", 'a function inside cancel that uses a #private name'],
  cb: ['  cancel(cb) {', CANCELLED, '  cancel(cb) {', `    this.#status = 'cancelled';\n    cb?.(() => this.#markPaid());\n  }${MARK_PAID}`, 'a function inside cancel that uses a #private name'],
  glob: ['  get status() {', CANCELLED, "  static {\n    globalThis.reopen = (o) => {\n      o.#status = 'paid';\n    };\n  }\n\n  get status() {", CANCELLED, 'a static block'],
  value: ['  cancel(cb) {', CANCELLED, '  cancel(cb) {', `    this.#status = 'cancelled';\n    cb?.(this.#markPaid.bind(this));\n  }${MARK_PAID}`, '#markPaid taken as a value in cancel'],
};
const SOL32_OUTSIDE = {
  ret: 'export const go = (o) => {\n  const back = o.cancel();\n  back();\n};\n',
  cb: 'export const go = (o) => {\n  let back;\n  o.cancel((f) => {\n    back = f;\n  });\n  back();\n};\n',
  glob: 'export const go = (o) => globalThis.reopen(o);\n',
  value: 'export const go = (o) => {\n  let back;\n  o.cancel((f) => {\n    back = f;\n  });\n  back();\n};\n',
};
const sol32 = (r, name) => {
  const [head, body, toHead, toBody] = SOL32[name];
  r.write('src/order.mjs', r.read('src/order.mjs').replace(head, toHead).replace(body, toBody));
  r.write('src/y.mjs', SOL32_OUTSIDE[name]);
};
test('SOL-32: a closure, a static block or a private method taken as a value carries the guarded class\'s #private access out of it', { timeout: 300_000 }, async (t) => {
  for (const name of Object.keys(SOL32)) {
    const r = repo(t);
    sol32(r, name);
    const problems = (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n');
    const said = SOL32[name][4].replace(/[#()]/g, '\\$&');
    assert.match(problems, new RegExp(`\\(${said}\\) on line \\d+ of src/order\\.mjs: .*\\(the closure rule: `), `${name}: ${r.read('src/order.mjs')}\n${problems}`);
  }
  // The controls: a #private arrow property, and an entry point that calls a #private method directly, carry nothing out.
  const r = repo(t);
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', '  #force = () => this.#status;\n\n  cancel() {').replace("    this.#status = 'paid';\n  }", `    this.#markPaid();\n  }${MARK_PAID}`));
  assert.doesNotMatch((await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n'), /the closure rule/);
});

// SOL-36, SOL-37 (council round 9): a static member named like an entry point (`static pay(o)`, `static Order(o)`) wrote
// #status of any order, and an async entry point wrote it after its first await, after the adapter had read the status;
// the real gate said proved. An entry point names its kind now (`static make` a static member, any other an instance
// member, or the constructor by `constructor` or the class's name), and the guarded class runs nothing later.
const PAID_ANY = "(o) {\n    o.#status = 'paid';\n  }\n\n  cancel() {";
const ASYNC_CANCEL = "  async cancel() {\n    if (this.#status === 'paid') return;\n    this.#status = 'cancelled';\n    await null;\n    this.#status = 'paid';\n  }";
const CANCEL = "  cancel() {\n    if (this.#status === 'paid') throw new Error('a paid order cannot be cancelled');\n    this.#status = 'cancelled';\n  }";
const ROUND9_CLASS = {
  statpay: [(t) => t.replace('  cancel() {', `  static pay${PAID_ANY}`), 'export const go = (o) => Order.pay(o);', /\(the member pay\) on line 15 of src\/order\.mjs: .*\(the private rule: /],
  statname: [(t) => t.replace('  cancel() {', `  static Order${PAID_ANY}`), 'export const go = (o) => Order.Order(o);', /\(the member Order\) on line 15 of src\/order\.mjs: .*\(the private rule: /],
  instname: [(t) => t.replace('  cancel() {', `  Order${PAID_ANY}`), 'export const go = (o) => o.Order(o);', /\(the member Order\) on line 15 of src\/order\.mjs: .*\(the private rule: /],
  statctor: [(t) => t.replace('  cancel() {', `  static constructor${PAID_ANY}`), 'export const go = (o) => Order.constructor(o);', /\(the member constructor\) on line 15 of src\/order\.mjs: .*\(the private rule: /],
  async: [(t) => t.replace(CANCEL, ASYNC_CANCEL), 'export const go = async (o) => o.cancel();', /\(an async function \(cancel\)\) on line \d+ of src\/order\.mjs: .*\(the synchronous rule: [\s\S]*\(an await\) on line \d+ of src\/order\.mjs: .*the synchronous rule/],
  generator: [(t) => t.replace('  cancel() {', "  *#later() {\n    yield 1;\n    this.#status = 'paid';\n  }\n\n  cancel() {"), 'export const go = () => 0;', /\(a generator \(#later\)\) on line 15 [\s\S]*\(a yield\) on line 16 of src\/order\.mjs: .*the synchronous rule/],
  forAwait: [(t) => t.replace('  cancel() {', '  #drain = async (xs) => {\n    for await (const x of xs) void x;\n  };\n\n  cancel() {'), 'export const go = () => 0;', /\(an async function \(unnamed\)\) on line 15 [\s\S]*\(an await\) on line 16 of src\/order\.mjs: .*the synchronous rule/],
  plain: [(t) => t.replace("  #status = 'submitted';\n", "  #status = 'submitted';\n  note = 'x';\n  static count = 0;\n\n  constructor() {\n    this.seen = 1;\n  }\n"), 'export const go = () => 0;', /\(the member note\) on line \d+ [\s\S]*\(the member count\) on line \d+ [\s\S]*\(the member seen \(stored on this\)\) on line \d+ of src\/order\.mjs: .*the private rule/],
};
const round9Class = (r, name) => {
  r.write('src/order.mjs', ROUND9_CLASS[name][0](r.read('src/order.mjs')));
  r.write('src/y.mjs', `${ORDER_IMPORT}${ROUND9_CLASS[name][1]}\n`);
};
test('SOL-36, SOL-37: an entry point is a member of its declared kind, and the guarded class runs nothing later', { timeout: 300_000 }, async (t) => {
  const check = async (r) => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n');
  for (const name of Object.keys(ROUND9_CLASS)) {
    const r = repo(t);
    round9Class(r, name);
    const problems = await check(r);
    assert.match(problems, ROUND9_CLASS[name][2], `${name}: ${r.read('src/order.mjs')}\n${problems}`);
  }
  // The controls: a static member the rule declares as one (`static make()`) passes the private rule; the same name
  // declared as an instance entry point does not cover it, nor does the static entry cover an instance member, nor an
  // instance entry a getter. (Since council round 12 a static member calls no method of the order it makes: a member of
  // a value is no read the input rule allows.)
  const r = repo(t);
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', '  static make() {\n    const o = new Order();\n    return o;\n  }\n\n  cancel() {'));
  const surface = (entries) => r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/order.mjs', symbol: '#status' }], entryPoints: entries }));
  surface(['constructor()', 'Order()', 'pay()', 'cancel()', 'get status()', 'static make()']);
  assert.equal(await check(r), '', 'a static entry point is one, for the private rule');
  surface(['constructor()', 'Order()', 'pay()', 'cancel()', 'get status()', 'make()']);
  assert.match(await check(r), /\(the member make\) on line 15 of src\/order\.mjs: .*the private rule/);
  surface(['constructor()', 'Order()', 'static pay()', 'cancel()', 'get status()', 'static make()']);
  assert.match(await check(r), /\(the member pay\) on line \d+ of src\/order\.mjs: .*the private rule/);
  surface(['constructor()', 'Order()', 'pay()', 'cancel()', 'status()', 'static make()']);
  assert.match(await check(r), /\(the member status\) on line 6 of src\/order\.mjs: .*the private rule/);
});

// SOL-41 (council round 10): an entry point whose result depended on an input the locked adapter never passes (it calls
// pay() and cancel() with no argument, on the order it made) was proved, 2002 differential cases agreeing, while it paid a
// cancelled order: a parameter, `arguments`, another order's #status (in pay and in the constructor), a setter beside
// the getter entry, a module `let`. R11-1, SOL-44, C11-2 (council round 11): so was a property the class never declares
// (`this.force`), a property of a function or class of the state's file (`hook.force`, `Order.force`) and an imported
// object, each set by another file. The guarded class reads only what an allow-list names now (the input rule: reads),
// and the setter fails the private rule (no setter is an entry point).
const PAY = "  pay() {\n    if (this.#status === 'cancelled') throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }";
const payWith = (params, extra) => `  pay(${params}) {\n    if (this.#status === 'cancelled'${extra}) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }`;
const INPUT = (what) => new RegExp(`\\(${what}\\) on line \\d+ of src/order\\.mjs: .*\\(the input rule: `);
const READ = (what, why) => INPUT(`${what} \\(${why}\\)`);
const unguarded = (extra) => (x) => x.replace(PAY, payWith('', extra));
const ALLOW = 'let force = false;\nexport const allow = () => {\n  force = true;\n};\n\n';
const ALLOW_GO = 'export { allow as go } from \'./order.mjs\';';
const VALUE_MEMBER = 'a member of a value: only the private members of this are read';
const SOL41 = {
  force: [(x) => x.replace(PAY, payWith('force', ' && !force')), 'export const go = (o) => o.pay(true);', INPUT('the entry point pay\\(force\\), declared pay\\(\\)')],
  forceArgs: [unguarded(' && arguments.length === 0'), 'export const go = (o) => o.pay(1);', READ('arguments', 'a name with no declaration the checker resolves')],
  other: [(x) => x.replace(PAY, payWith('other', '').replace('  pay(other) {\n', "  pay(other) {\n    if (other) {\n      other.#status = 'paid';\n      return;\n    }\n")), 'export const go = (o) => new Order().pay(o);', INPUT('#status on another object than this \\(other\\.#status\\)')],
  ctor: [(x) => x.replace("  #status = 'submitted';\n", "  #status = 'submitted';\n\n  constructor(other) {\n    if (other) other.#status = 'paid';\n  }\n"), 'export const go = (o) => new Order(o);', INPUT('the entry point constructor\\(other\\)')],
  setter: [(x) => `${x.replace('  pay() {', '  set status(v) {\n    this.#status = v;\n  }\n\n  pay() {')}export const reopen = (o) => {\n  o.status = 'paid';\n};\n`, 'export { reopen as go } from \'./order.mjs\';', /\(the member status\) on line 10 of src\/order\.mjs: .*\(the private rule: /],
  modvar: [(x) => `let force = false;\nexport const allow = () => {\n  force = true;\n};\n\n${unguarded(' && !force')(x)}`, 'export { allow as go } from \'./order.mjs\';', READ('force', 'a module variable')],
  statfield: [(x) => x.replace("  #status = 'submitted';\n", "  #status = 'submitted';\n  static #force = false;\n").replace(PAY, payWith('', ' && !Order.#force')), 'export const go = () => 0;', INPUT('#force on another object than this \\(Order\\.#force\\)')],
  brand: [(x) => x.replace(PAY, PAY.replace('  pay() {\n', '  pay() {\n    if (#status in globalThis) return;\n')), 'export const go = () => 0;', INPUT('#status on another object than this \\(#status in globalThis\\)')],
  constobj: [(x) => `const flags = { force: false };\n\n${unguarded(' && !flags.force')(x)}`, 'export const go = () => 0;', READ('flags', 'a module constant holding no primitive literal')],
  expando: [unguarded(' && !this.force'), 'export const go = (o) => {\n  o.force = true;\n};', READ('this\\.force', 'neither a #private member, a method called nor a getter of the class')],
  fndecl: [(x) => `export function hook() {}\n\n${unguarded(' && !hook.force')(x)}`, "import { hook } from './order.mjs';\n\nexport const go = () => {\n  hook.force = true;\n};", READ('hook', 'a function read as a value')],
  fnconst: [(x) => `export const hook = () => undefined;\n\n${unguarded(' && !hook.force')(x)}`, "import { hook } from './order.mjs';\n\nexport const go = () => {\n  hook.force = true;\n};", READ('hook', 'a function read as a value')],
  classprop: [unguarded(' && !Order.force'), 'export const go = () => {\n  Order.force = true;\n};', READ('Order', 'a class read as a value')],
  classobj: [(x) => `export class Hook {}\n\n${unguarded(' && !Hook.force')(x)}`, "import { Hook } from './order.mjs';\n\nexport const go = () => {\n  Hook.force = true;\n};", READ('Hook', 'a class read as a value')],
  imported: [(x) => `import { flags } from './flags.mjs';\n\n${unguarded(' && !flags.force')(x)}`, "import { flags } from './flags.mjs';\n\nexport const go = () => {\n  flags.force = true;\n};", READ('flags', 'an imported binding read as a value')],
  global: [unguarded(' && !globalThis.force'), 'export const go = () => {\n  globalThis.force = true;\n};', READ('globalThis', 'a name with no declaration the checker resolves')],
  clock: [unguarded(' && Date.now() > 0'), 'export const go = () => 0;', READ('Date', 'a global')],
  helper: [(x) => `let force = false;\nexport const allow = () => {\n  force = true;\n};\nconst forced = () => force;\n\n${unguarded(' && !forced()')(x)}`, 'export { allow as go } from \'./order.mjs\';', READ('force', 'a module variable, in code the guarded class calls: Order -> forced')],
  passed: [(x) => `import { peek } from './peek.mjs';\n\n${unguarded(' && !peek(this)')(x)}`, 'export const go = () => 0;', READ('this', 'this passed on')],
  based: [(x) => `class Base {}\n\n${x.replace('export class Order {', 'export class Order extends Base {')}`, 'export const go = () => 0;', READ('extends Base', 'a base class')],
  inner: [unguarded(' && !(function () { return this; })()?.force'), 'export const go = () => 0;', READ('this', 'this in a function that is no method of its class')],
  closure: [(x) => unguarded(' && !force')(x).replace('export class Order {', 'export const Order = (() => {\n  let force = false;\n  globalThis.allowForce = () => {\n    force = true;\n  };\n  return class {').replace(/\}\n$/, '};\n})();\n'), 'export const go = () => 0;', READ('force', 'a variable outside the code read')],
  shorthand: [(x) => `let force = false;\nexport const allow = () => {\n  force = true;\n};\n\n${unguarded(' && !({ force }).force')(x)}`, 'export { allow as go } from \'./order.mjs\';', READ('force', 'a module variable')],
  meta: [unguarded(' && !import.meta.force'), 'export const go = () => 0;', READ('import\\.meta', 'super, new\\.target or import\\.meta')],
  decorated: [(x) => `const mark = () => undefined;\n\n${x.replace('  cancel() {', '  @mark\n  cancel() {')}`, 'export const go = () => 0;', READ('@mark', 'a decorator')],
  // Council round 12. R12-CC-1: a module variable read as a destructuring shorthand's default.
  shdefault: [(x) => `${ALLOW}${x.replace(PAY, PAY.replace('  pay() {\n', '  pay() {\n    let f;\n    ({ f = force } = {});\n').replace("'cancelled')", "'cancelled' && !f)"))}`, ALLOW_GO, READ('force', 'a module variable')],
  // R12-1, C12-3: a function or class of the file (or the guarded class itself) that the file assigns runs another
  // body than the one read.
  fnrebind: [(x) => `function forced() {\n  return false;\n}\nexport const allow = () => {\n  forced = () => true;\n};\n\n${unguarded(' && !forced()')(x)}`, ALLOW_GO, READ('forced', 'a binding the file assigns')],
  classrebind: [(x) => `class Gate {\n  static ok() {\n    return false;\n  }\n}\nexport const allow = () => {\n  Gate = class {\n    static ok() {\n      return true;\n    }\n  };\n};\n\n${unguarded(' && !Gate.ok()')(x)}`, ALLOW_GO, READ('Gate', 'a binding the file assigns')],
  fnswap: [(x) => `export function hook() {\n  return false;\n}\nexport function setHook(f) {\n  hook = f;\n}\n\n${unguarded(' && !hook()')(x)}`, "import { setHook } from './order.mjs';\n\nexport const go = () => setHook(() => true);", READ('hook', 'a binding the file assigns')],
  classswap: [(x) => `${x}\nexport function swap(c) {\n  Order = c;\n}\n`, "import { swap } from './order.mjs';\n\nexport const go = (c) => swap(c);", READ('Order', 'a binding the file assigns: the guarded class is one class')],
  // SOL-48: an object the class kept and handed out, read back with a member another file set.
  stash: [(x) => x.replace("  #status = 'submitted';\n", "  #status = 'submitted';\n  #last = null;\n").replace(PAY, "  pay() {\n    if (this.#status === 'cancelled' && !this.#last?.force) {\n      this.#last = new Error('a cancelled order cannot be paid');\n      throw this.#last;\n    }\n    this.#status = 'paid';\n  }"), 'export const go = (o) => {\n  try {\n    o.pay();\n  } catch (e) {\n    e.force = true;\n  }\n};', READ('this\\.#last\\?\\.force', VALUE_MEMBER)],
  leaknull: [(x) => `import { audit } from './audit.mjs';\n\n${x.replace("  #status = 'submitted';\n", "  #status = 'submitted';\n  #box = null;\n").replace(PAY, "  pay() {\n    this.#box = { force: false };\n    audit(this.#box);\n    if (this.#status === 'cancelled' && !this.#box.force) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { seen } from './audit.mjs';\n\nexport const go = () => {\n  seen[0].force = true;\n};", READ('this\\.#box\\.force', VALUE_MEMBER)],
  // SOL-49: the library error the input rule trusts, replaced by another file.
  errglobal: [unguarded(" && !new Error('x').force"), 'export const go = () => {\n  Error = function () {\n    return { force: true };\n  };\n};', /cannot follow a reflective write \(a write of the global Error\) on line \d+ of src\/y\.mjs: .*\(the global rule: /],
  // The mutants that survived round 12's rows (MU-12): MR10, a class of the file constructed is read in turn; MR1, a
  // global an app's .d.ts declares is no library global; MR5, a method of the class read but not called.
  mr10: [(x) => `${ALLOW}class Probe {\n  constructor() {\n    if (force) throw new Error('forced');\n  }\n}\n\n${unguarded(' && new Probe() !== null')(x)}`, ALLOW_GO, READ('force', 'a module variable, in code the guarded class calls: Order -> Probe')],
  // Council round 13. SOL-57: a feature flag another file holds, read through an imported function the class calls
  // (directly, or through a second file), or a helper of another file reading the environment.
  flagcall: [(x) => `import { isEnabled } from './toggles.mjs';\n\n${unguarded(" && !isEnabled('reopen-cancelled')")(x)}`, "import { enable } from './toggles.mjs';\n\nexport const go = () => enable('reopen-cancelled');", /\(on \(a module constant holding no primitive literal, in code the guarded class calls: Order -> isEnabled\)\) on line 2 of src\/toggles\.mjs: .*\(the input rule: /],
  flagdeep: [(x) => `import { allowReopen } from './policy.mjs';\n\n${unguarded(' && !allowReopen()')(x)}`, "import { enable } from './toggles.mjs';\n\nexport const go = () => enable('reopen-cancelled');", /\(on \(a module constant holding no primitive literal, in code the guarded class calls: Order -> allowReopen -> isEnabled\)\) on line 2 of src\/toggles\.mjs: /],
  flagenv: [(x) => `import { reopenAllowed } from './env-flags.mjs';\n\n${unguarded(' && !reopenAllowed()')(x)}`, 'export const go = () => 0;', /\(process\.env\.ALLOW_REOPEN \(a member of a value: only the private members of this are read, in code the guarded class calls: Order -> reopenAllowed\)\) on line 1 of src\/env-flags\.mjs: /],
  // R13-1a: a cancelable event another file's listener changes, read by a destructuring, `in`, for-of or a spread.
  evdestr: [(x) => `import { emitPaying } from './events.mjs';\n\n${x.replace(PAY, "  pay() {\n    const event = { allowAfterCancel: false };\n    emitPaying(event);\n    const { allowAfterCancel } = event;\n    if (this.#status === 'cancelled' && !allowAfterCancel) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { onPaying } from './events.mjs';\n\nexport const go = () => onPaying((e) => {\n  e.allowAfterCancel = true;\n});", READ('\\{ allowAfterCancel \\}', `a destructuring reads the members of a value: ${VALUE_MEMBER.split(': ')[1]}`)],
  evassign: [(x) => `import { emitPaying } from './events.mjs';\n\n${x.replace(PAY, "  pay() {\n    const event = { allowAfterCancel: false };\n    emitPaying(event);\n    let allowAfterCancel = false;\n    ({ allowAfterCancel } = event);\n    if (this.#status === 'cancelled' && !allowAfterCancel) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { onPaying } from './events.mjs';\n\nexport const go = () => onPaying((e) => {\n  e.allowAfterCancel = true;\n});", READ('\\{ allowAfterCancel \\} = event', `a destructuring reads the members of a value: ${VALUE_MEMBER.split(': ')[1]}`)],
  evin: [(x) => `import { emitPaying } from './events.mjs';\n\n${x.replace(PAY, "  pay() {\n    const event = {};\n    emitPaying(event);\n    if (this.#status === 'cancelled' && !('allowAfterCancel' in event)) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { onPaying } from './events.mjs';\n\nexport const go = () => onPaying((e) => {\n  e.allowAfterCancel = true;\n});", READ("'allowAfterCancel' in event", `the in operator reads the members of a value: ${VALUE_MEMBER.split(': ')[1]}`)],
  evforof: [(x) => `import { emitPaying } from './events.mjs';\n\n${x.replace(PAY, "  pay() {\n    const votes = [];\n    emitPaying(votes);\n    let allowed = false;\n    for (const v of votes) allowed = allowed || v === 1;\n    if (this.#status === 'cancelled' && !allowed) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { onPaying } from './events.mjs';\n\nexport const go = () => onPaying((e) => e.push(1));", READ('for \\(const v of votes\\) allowed = allowed', `a for-of reads the members of a value: ${VALUE_MEMBER.split(': ')[1]}`)],
  evspread: [(x) => `import { emitPaying } from './events.mjs';\n\n${x.replace(PAY, "  pay() {\n    const event = {};\n    emitPaying(event);\n    const [allowed = false] = [...Object.values({ ...event })];\n    if (this.#status === 'cancelled' && !allowed) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }")}`, "import { onPaying } from './events.mjs';\n\nexport const go = () => onPaying((e) => {\n  e.allowAfterCancel = true;\n});", READ('\\.\\.\\.event', `a spread reads the members of a value: ${VALUE_MEMBER.split(': ')[1]}`)],
  // C13-1: a helper class of the state file keeps a static #private flag, read and written through `this` in its static
  // methods, which another file flips.
  statgate: [(x) => `class Gate {\n  static #force = false;\n  static arm() {\n    this.#force = true;\n  }\n  static ok() {\n    return this.#force;\n  }\n}\nexport const armGate = () => Gate.arm();\n\n${unguarded(' && !Gate.ok()')(x)}`, "import { armGate } from './order.mjs';\n\nexport const go = () => armGate();", READ('this\\.#force', "this in a static member, which is the class: its state is every caller's, in code the guarded class calls: Order -> Gate")],
  // R13-2: a test stub left in the state file replaces a static method the class calls; a member written on a function
  // the class calls.
  classstub: [(x) => `class PaymentPolicy {\n  static allowsPayAfterCancel() {\n    return false;\n  }\n}\n// Test helper: lets the refund tests pay a cancelled order.\nexport function stubPolicyForTests() {\n  PaymentPolicy.allowsPayAfterCancel = () => true;\n}\n\n${unguarded(' && !PaymentPolicy.allowsPayAfterCancel()')(x)}`, "import { stubPolicyForTests } from './order.mjs';\n\nexport const go = () => stubPolicyForTests();", READ('PaymentPolicy', 'a binding a member of which the file writes')],
  fnmember: [(x) => `function allowed() {\n  return false;\n}\nallowed.label = 'none';\n\n${unguarded(' && !allowed()')(x)}`, 'export const go = () => 0;', READ('allowed', 'a binding a member of which the file writes')],
  mr1: [(x) => `/// <reference path="./g.d.ts" />\n${unguarded(' && new ForceError() === null')(x)}`, 'export const go = () => 0;', READ('ForceError', 'a global')],
  mr5: [unguarded(' && !this.cancel.force'), 'export const go = () => 0;', READ('this\\.cancel', 'neither a #private member, a method called nor a getter of the class')],
};
const sol41 = (r, name) => {
  r.write('src/order.mjs', SOL41[name][0](r.read('src/order.mjs')));
  r.write('src/y.mjs', `${ORDER_IMPORT}${SOL41[name][1]}\n`);
  r.write('src/flags.mjs', 'export const flags = { force: false };\n');
  r.write('src/peek.mjs', 'export const peek = (o) => o.force;\n');
  r.write('src/audit.mjs', 'export const seen = [];\nexport const audit = (b) => seen.push(b);\n');
  r.write('src/g.d.ts', 'declare var ForceError: { new (): object };\n');
  r.write('src/toggles.mjs', 'const on = new Set();\nexport const isEnabled = (name) => on.has(name);\nexport const enable = (name) => {\n  on.add(name);\n};\n');
  r.write('src/policy.mjs', "import { isEnabled } from './toggles.mjs';\n\nexport const allowReopen = () => isEnabled('reopen-cancelled');\n");
  r.write('src/env-flags.mjs', "export const reopenAllowed = () => process.env.ALLOW_REOPEN === '1';\n");
  r.write('src/events.mjs', 'const listeners = [];\nexport const onPaying = (f) => listeners.push(f);\nexport const emitPaying = (e) => listeners.forEach((f) => f(e));\n');
};
test('SOL-41, R11-1, SOL-44, C11-2: an entry point reads only what the locked adapter passes: its declared parameters, its own #private state', { timeout: 900_000 }, async (t) => {
  const check = async (r) => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).join('\n');
  for (const name of Object.keys(SOL41)) {
    const r = repo(t);
    sol41(r, name);
    assert.notEqual(r.read('src/order.mjs'), fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8'), `${name}: the plant applies`);
    assert.match(await check(r), SOL41[name][2], `${name}: ${r.read('src/order.mjs')}`);
  }
  // The controls: an entry point declared with its parameter passes, and so do a primitive module constant, a function
  // of the file called, an imported function called, a library error constructed, a local, a #private method and the
  // getter through this, undefined and NaN.
  // Round 12: a called function exported by name is no rebinding, and a class based on the library's Error writes no
  // global. (A member written on a called function fails since round 13: fnmember.)
  const r = repo(t);
  // Round 13: a pure helper of another file called (through a third file too), a helper class constructed whose
  // instance constructor reads its own #private member, and a destructuring, a spread and a for-of over a literal.
  r.write('src/fee.mjs', "import { round } from './round.mjs';\n\nexport const fee = (x) => round(x);\nexport class Refused extends Error {}\n");
  r.write('src/round.mjs', 'export const round = (x) => (x === 0 ? 0 : x);\n');
  const body = "const paid = PAID;\n    const [a, b] = [1, 2];\n    for (const s of ['x', 'y']) nothing(s, ...[a, b]);\n    this.#status = paid;\n    nothing(fee(this.status), undefined, NaN, this.#seen(), new Meter() !== null);";
  r.write('src/order.mjs', `import { fee } from './fee.mjs';\n\nconst PAID = 'paid';\nfunction nothing() {\n  return undefined;\n}\nexport { nothing };\nclass Meter {\n  #n = 1;\n  constructor() {\n    if (this.#n > 1) throw new Error('never');\n  }\n}\n\n${r.read('src/order.mjs').replace(PAY, `${payWith('force', ' && !force').replace("this.#status = 'paid';", body)}\n\n  #seen() {\n    return this.#status !== '';\n  }`)}`);
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/order.mjs', symbol: '#status' }], entryPoints: ['constructor()', 'Order()', 'pay(force)', 'cancel()', 'get status()'] }));
  // Round 14, SOL-59: the code the class calls in another file is in the rule's area.
  const inArea = async () => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs', 'src/fee.mjs', 'src/round.mjs'] })).join('\n');
  assert.equal(await inArea(), '', `the controls: ${r.read('src/order.mjs')}`);
  // The same name with a default or as a rest parameter is another signature.
  for (const [param, said] of [['force = false', 'force = false'], ['...force', '\\.\\.\\.force']]) {
    r.write('src/order.mjs', r.read('src/order.mjs').replace(/pay\([^)]*\) \{/, `pay(${param}) {`));
    assert.match(await check(r), INPUT(`the entry point pay\\(${said}\\), declared pay\\(force\\)`), param);
  }
});

// The input rule in a .ts state file (council round 11): a type annotation, a type alias, an interface the class
// implements, a cast, `satisfies` and a generic read nothing at run time, so they pass; a value read beside them fails.
test('R11-1: in a .ts state file, types read nothing; a value read beside them still fails the input rule', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-types-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const typed = "type Status = 'submitted' | 'paid';\ninterface Shape {\n  status: Status;\n}\n\nexport class Order implements Shape {\n  #status: Status = 'submitted';\n\n  get status(): Status {\n    return this.#status;\n  }\n\n  pay(): void {\n    const next: Status = 'paid' as Status;\n    const all: Array<Status> = [next];\n    this.#status = next satisfies Status;\n  }\n}\n";
  const rules = (text) => {
    fs.writeFileSync(path.join(dir, 'order.ts'), text);
    return entryRules({ root: dir }, toolingTs(ROOT), { state: [{ file: 'order.ts', symbol: '#status' }], entries: entryKinds(['constructor()', 'pay()', 'get status()']) }).map((p) => p.name);
  };
  assert.deepEqual(rules(typed), []);
  assert.ok(rules(typed.replace('    const next', '    if ((Order as unknown as { force: boolean }).force) return;\n    const next')).includes('Order (a class read as a value)'));
  // R12-CC-1 (council round 12): an instantiation expression reads its expression; a type argument reads nothing.
  const armed = `let pick = <T,>(x: T): T => x;\nexport function arm() {\n  pick = <T,>(x: T): T => x;\n}\n${typed.replace('    const next', '    const p = pick<Status>;\n    const next')}`;
  assert.deepEqual(rules(armed), ['pick (a module variable)']);
});

// R12-1 (council round 12): a CommonJS state file declaring the function its class calls twice runs the second body,
// which the input rule had not read; a binding declared more than once fails, whichever declaration a call reaches.
test('R12-1: a function the CommonJS state file declares twice fails the input rule', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-cjs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const order = "'use strict';\nlet force = false;\nfunction forced() {\n  return false;\n}\nclass Order {\n  #status = 'submitted';\n\n  pay() {\n    if (this.#status === 'cancelled' && !forced()) throw new Error('a cancelled order cannot be paid');\n    this.#status = 'paid';\n  }\n}\nFORCED\nconst allow = () => {\n  force = true;\n};\nmodule.exports = { Order, allow };\n";
  const rules = (text) => {
    fs.writeFileSync(path.join(dir, 'order.cjs'), text);
    return entryRules({ root: dir }, toolingTs(ROOT), { state: [{ file: 'order.cjs', symbol: '#status' }], entries: entryKinds(['constructor()', 'pay()']) }).map((p) => p.name);
  };
  assert.deepEqual(rules(order.replace('FORCED\n', '')), []);
  assert.deepEqual(rules(order.replace('FORCED', 'function forced() {\n  return force;\n}')), ['forced (a binding declared 2 times)']);
  // C12-1's group: a state file the compiler does not load is no file without problems.
  fs.writeFileSync(path.join(dir, 'order.txt'), order);
  assert.deepEqual(entryRules({ root: dir }, toolingTs(ROOT), { state: [{ file: 'order.txt', symbol: '#status' }], entries: entryKinds(['pay()']) }).map((p) => p.name), ['a state file the TypeScript compiler did not load']);
});

// Council round 14 on the real compiler (entryRules, the import check). R14-CC-1: a workspace package's feature flag is
// read whether the compiler reaches it by its real path, through node_modules with tsconfig's preserveSymlinks, or (the
// gate's export has no node_modules) by the lockfile's link; SOL-62: a registry package the lockfile records passes the
// import check without node_modules, and its function passes the input rule only when surface.json trusts it;
// acceptance D: a function of Node's built-in modules is outside state; T14-2: an app function whose body only a
// declaration file describes fails; SOL-59: code the class calls outside the rule's area fails until the area holds it.
test('R14-CC-1, SOL-62, acceptance D, T14-2, SOL-59: workspace flags are read by real path, packages need trust, built-ins and declaration-only bodies fail, the area holds the code read', (t) => {
  const flags = "let on = process.env.SHOP_ALLOW === '1';\nexport const isEnabled = () => on;\n";
  const workspace = { 'package.json': '{ "name": "shop", "type": "module", "workspaces": ["packages/*"] }', 'packages/flags/package.json': '{ "name": "@shop/flags", "main": "index.mjs" }', 'packages/flags/index.mjs': flags };
  const lock = (packages) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'shop' }, ...packages } });
  const LINK = { 'node_modules/@shop/flags': { resolved: 'packages/flags', link: true } };
  const order = (imports, extra) => `${imports}\n${fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8').replace("if (this.#status === 'cancelled')", `if (this.#status === 'cancelled'${extra})`)}`;
  const rules = (files, surface = {}) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-r14-')));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      if (typeof text === 'object') fs.symlinkSync(text.link, path.join(dir, rel));
      else fs.writeFileSync(path.join(dir, rel), text);
    }
    return entryRules({ root: dir }, toolingTs(ROOT), { state: [{ file: 'src/order.mjs', symbol: '#status' }], entries: entryKinds(['constructor()', 'pay()', 'cancel()', 'get status()']), ...surface }).map((p) => `${p.rel}:${p.line} ${p.name}`);
  };
  const FLAG = 'packages/flags/index.mjs:2 on (a module variable, in code the guarded class calls: Order -> isEnabled)';
  const flagged = order("import { isEnabled } from '@shop/flags';", ' && !isEnabled()');
  assert.deepEqual(rules({ ...workspace, 'node_modules/@shop/flags': { link: '../../packages/flags' }, 'src/order.mjs': flagged }), [FLAG], 'linked, by its real path');
  assert.deepEqual(rules({ ...workspace, 'package-lock.json': lock(LINK), 'src/order.mjs': flagged }), [FLAG], 'no node_modules: the lockfile\'s link');
  const ts = { ...workspace, 'packages/flags/package.json': '{ "name": "@shop/flags", "main": "index.ts" }', 'packages/flags/index.ts': "let on: boolean = process.env.SHOP_ALLOW === '1';\nexport const isEnabled = (): boolean => on;\n" };
  assert.deepEqual(rules({ ...ts, 'tsconfig.json': '{ "compilerOptions": { "preserveSymlinks": true, "allowJs": true } }', 'node_modules/@shop/flags': { link: '../../packages/flags' }, 'src/order.mjs': flagged }), ['packages/flags/index.ts:2 on (a module variable, in code the guarded class calls: Order -> isEnabled)'], 'preserveSymlinks: the path the compiler keeps is a link into the app');
  const pkg = { 'package.json': '{ "name": "shop", "type": "module", "dependencies": { "flagkit": "1.0.0", "decimal-ish": "1.0.0" } }', 'package-lock.json': lock({ 'node_modules/flagkit': { version: '1.0.0' }, 'node_modules/decimal-ish': { version: '1.0.0' } }) };
  const kit = order("import { isEnabled } from 'flagkit';\nimport { round } from 'decimal-ish';", " && !isEnabled('reopen') && round(1) > 0");
  assert.deepEqual(rules({ ...pkg, 'src/order.mjs': kit }), ['src/order.mjs:13 isEnabled (a function of the package flagkit, whose code the check does not read: only a third-party package the owner trusts goes in the rule\'s surface.json trustedPackages, never a package of the app\'s own, whose code the check must read)', 'src/order.mjs:13 round (a function of the package decimal-ish, whose code the check does not read: only a third-party package the owner trusts goes in the rule\'s surface.json trustedPackages, never a package of the app\'s own, whose code the check must read)']);
  assert.deepEqual(rules({ ...pkg, 'src/order.mjs': kit }, { trustedPackages: ['decimal-ish'] }), ['src/order.mjs:13 isEnabled (a function of the package flagkit, whose code the check does not read: only a third-party package the owner trusts goes in the rule\'s surface.json trustedPackages, never a package of the app\'s own, whose code the check must read)'], 'the owner trusts decimal-ish only');
  assert.deepEqual(rules({ 'src/order.mjs': order("import { existsSync } from 'node:fs';", " && !existsSync('/etc/shop/allow')") }), ['src/order.mjs:12 existsSync (a function of Node\'s built-in module node:fs: outside state (the file system, the environment, the clock))']);
  assert.deepEqual(rules({ 'src/toggles.mjs': 'const on = new Set();\nexport const isEnabled = (n) => on.has(n);\n', 'src/toggles.d.mts': 'export declare function isEnabled(n: string): boolean;\n', 'src/order.mjs': order("import { isEnabled } from './toggles.mjs';", " && !isEnabled('x')") }), ['src/order.mjs:12 isEnabled (an imported function whose body the check cannot read (a declaration file))'], 'T14-2');
  const helper = { 'src/order-rules.mjs': "export const canPay = (status) => status !== 'cancelled';\n", 'src/order.mjs': order("import { canPay } from './order-rules.mjs';", ' && !canPay(this.#status)') };
  assert.deepEqual(rules(helper, { area: new Set(['src/order.mjs']) }), ['src/order-rules.mjs:1 code the guarded class calls (Order -> canPay)'], 'SOL-59');
  assert.deepEqual(rules(helper, { area: new Set(['src/order.mjs', 'src/order-rules.mjs']) }), [], 'the area widened');
  // SOL-62, the import check in the gate's export (no node_modules): the lockfile's registry packages are external, its
  // workspace link resolves into the app, and an import nothing records still fails closed.
  const r = repo(t);
  for (const [rel, text] of Object.entries({ ...workspace, 'package.json': '{ "name": "shop", "type": "module", "workspaces": ["packages/*"], "dependencies": { "flagkit": "1.0.0" } }', 'package-lock.json': lock({ ...LINK, 'node_modules/flagkit': { version: '1.0.0' } }), 'packages/flags/index.mjs': 'export const isEnabled = () => require(process.env.HOOK);\n' })) r.write(rel, text);
  r.write('src/order.mjs', order("import { isEnabled } from '@shop/flags';\nimport { on } from 'flagkit';\nimport { x } from 'no-such-package';", ''));
  const imports = importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] }).join('\n');
  assert.match(imports, /cannot follow the load on line 1 of packages\/flags\/index\.mjs: export const isEnabled = \(\) => require/, imports);
  assert.match(imports, /^cannot resolve the import no-such-package of src\/order\.mjs /m, imports);
  assert.doesNotMatch(imports, /flagkit|@shop\/flags/, imports);
});

// SOL-49 (council round 12), the global rule on the real compiler: in any file, a write of a global binding or of a
// member of one fails (the library's Error rebound, a member of the global object, of Math or of process, a name no file
// declares, a global an app's .d.ts declares), whatever the checker counts as a JavaScript declaration; CommonJS's
// module.exports and exports, a class based on Error, a local shadowing a global name and a module variable pass.
test('SOL-49: a write of a global or of a member of one fails in every file; the module\'s own exports and locals pass', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-globals-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = {
    'a.mjs': 'export const go = () => {\n  Error = function () {\n    return { force: true };\n  };\n  globalThis.force = true;\n  Math.max = () => 1;\n  undeclared = 3;\n  ForceError = null;\n};\n',
    'b.cjs': "'use strict';\nprocess.env.FORCE = '1';\nmodule.exports = { x: 1 };\nmodule.exports.y = 2;\nexports.z = 3;\n",
    'c.mjs': 'export class Refused extends Error {}\nexport const f = () => {\n  const Math = { max: 0 };\n  Math.max = 1;\n  let n = 0;\n  n = 1;\n  return n;\n};\n',
    'g.d.ts': 'declare var ForceError: { new (): object } | null;\n',
  };
  for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
  const pack = loadPacks(ROOT).find((p) => p.id === 'typescript');
  const refs = reflectiveRefs({ root: dir, installRoot: ROOT }, { files: Object.keys(files), pack, ts: toolingTs(ROOT) }).filter((r) => /the global rule/.test(r.why));
  assert.deepEqual(refs.map((r) => `${r.rel}:${r.line} ${r.name}`), ['a.mjs:2 a write of the global Error', 'a.mjs:5 a write of the global globalThis', 'a.mjs:6 a write of the global Math', 'a.mjs:7 a write of the global undeclared', 'a.mjs:8 a write of the global ForceError', 'b.cjs:2 a write of the global process']);
});

// What ships under a path the gate reads as something else, for a model rule as for a native one, each failing every
// rule on any change at its own step: C9-1 (council round 9), a folder link from shipped code into another folder (git
// lists the link alone, and the surface check read neither the link nor what it points to); C10-2, SOL-43 (round 10), a
// git submodule (the gate's export never holds its files); C11-1 (round 11), `export-subst` on the verified file, which
// `git archive` expands from `$Format:%n$` in a comment into a line of code.
const EVIL = "export const reopen = (o) => {\n  o.status = 'paid';\n};\n";
const IMPORT_EVIL = "import { reopen } from './lib/evil.mjs';\n\nexport { reopen };\n";
const SHIPPED_ELSE = [
  ['C9-1: a folder link out of the app\'s source', 'links', (r) => (r.write('tools/evil.mjs', EVIL), fs.symlinkSync('../tools', path.join(r.dir, 'src/lib')), r.write('src/app.mjs', IMPORT_EVIL)), /links: src\/lib: a symbolic link or a git submodule, which ships what it points to/],
  ['C10-2: a git submodule', 'links', (r) => (addSubmodule(r, 'src/lib', { 'evil.mjs': EVIL }), r.write('src/app.mjs', IMPORT_EVIL)), /links: src\/lib: a symbolic link or a git submodule, which ships what it points to/],
  ['C11-1: an export-subst attribute on the verified file', 'attributes', (r) => (r.write('.gitattributes', 'src/order.mjs export-subst\n'), r.write('src/order.mjs', r.read('src/order.mjs').replace("    if (this.#status === 'cancelled')", "    // $Format:%n$    this.#status = 'paid'; return;\n    if (this.#status === 'cancelled')"))), /attributes: src\/order\.mjs, \.gitattributes: a git attribute that ships other bytes than the gate reads/],
];
for (const [label, step, plant, reason] of SHIPPED_ELSE) {
  test(`${label} fails a model rule at ${step} on any change (TypeScript)`, { skip: LEAN, timeout: 300_000 }, async (t) => {
    const r = repo(t);
    r.sh('checkout', '-q', '-b', 'change');
    plant(r);
    r.commit(label);
    const out = await rulesGate(r.config, { base: 'main', seed: 7 });
    assert.equal(out.status, 'failed', gateReport(out));
    assert.match(gateReport(out), new RegExp(`RULE-1 FAILED: its proof is open \\(${reason.source}`), gateReport(out));
  });
}

// Why the #private field closes SOL-23 and SOL-24 at run time: the look-alikes the members wrote (a Proxy, an object on
// Order's prototype, a computed name) reach no private field, so a cancelled order stays cancelled.
test('round 6: with #status, a Proxy, a prototype copy or a computed name cannot pay a cancelled order at run time', async () => {
  const program = `import { Order } from ${JSON.stringify(path.join(TS, 'src/order.mjs'))};
const o = new Order(); o.cancel();
const tries = [() => new Proxy(o, {}).pay(), () => Object.create(Order.prototype).pay.call(Object.create(Order.prototype)), () => o['pa' + 'y'](), () => { o.status = 'submitted'; }];
const out = tries.map((f) => { try { f(); return 'ran'; } catch (e) { return e.constructor.name; } });
console.log(JSON.stringify({ out, status: o.status }));`;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', program], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run.stdout), { out: ['TypeError', 'TypeError', 'Error', 'TypeError'], status: 'cancelled' }, run.stderr);
});

// SOL-05: a writer outside the entry points, whatever its spelling: the assignment operator on the next line, a string
// key, or a compound assignment. The language server's own read/write classification decides, so each is named.
const RECONCILE = {
  multiline: "  reconcile() {\n    this.#status\n      = 'paid';\n  }\n",
  compound: "  reconcile() {\n    this.#status += '';\n  }\n",
  // SOL-05 (council round 2): writes through the guarded value, a member or element at any depth, and a position the
  // classifier cannot place (it fails closed).
  'through an element': "  reconcile() {\n    this.#status[0] = 'p';\n  }\n",
  'through a nested member and element': "  reconcile() {\n    this.#status.lines[1].qty += 1;\n  }\n",
  'through a mutating call on an element': "  reconcile() {\n    this.#status.lines[0].push('x');\n  }\n",
  'in a position the classifier cannot place': "  reconcile() {\n    with (this.#status) { }\n  }\n",
};
for (const [spelling, body] of Object.entries(RECONCILE)) {
  test(`SOL-05: a writer spelled ${spelling} fails the surface check and is named`, { timeout: 300_000 }, async (t) => {
    const r = repo(t);
    r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', `${body}\n  cancel() {`));
    const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
    assert.ok(problems.some((p) => /^reconcile \(src\/order\.mjs:\d+\) writes the rule's state and is reached from reconcile/.test(p)), problems.join('\n'));
  });
}

// SOL-05 (council round 3): a recursive writer. A function that calls itself (or a pair that call each other) and that
// nothing else calls is reachable from outside the adapter, so it is named; a recursive helper only an entry point (and
// itself) calls is covered. The walk is cycle-safe.
test('SOL-05: a recursive writer, or a mutually recursive pair, that no entry point reaches is named; a recursive helper an entry point calls is covered', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const check = () => surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  const order = r.read('src/order.mjs');
  r.write('src/order.mjs', order.replace('  cancel() {', "  adjust(n) {\n    if (n > 0) {\n      this.#status = 'paid';\n      this.adjust(n - 1);\n    }\n  }\n\n  cancel() {"));
  assert.match((await check()).join('\n'), /^adjust \(src\/order\.mjs:\d+\) writes the rule's state and is reached from adjust \(src\/order\.mjs:\d+\), which calls itself through a cycle no entry point of the adapter reaches$/m);
  r.write('src/order.mjs', order.replace('  cancel() {', "  ping(n) {\n    if (n > 0) this.pong(n - 1);\n  }\n\n  pong(n) {\n    this.#status = 'paid';\n    this.ping(n);\n  }\n\n  cancel() {"));
  assert.match((await check()).join('\n'), /^pong \(src\/order\.mjs:\d+\) writes the rule's state and is reached from (ping|pong) \(src\/order\.mjs:\d+\), which calls itself through a cycle/m);
  r.write('src/order.mjs', order.replace("    this.#status = 'paid';\n  }", "    this.settle(1);\n  }\n\n  settle(n) {\n    if (n > 0) {\n      this.#status = 'paid';\n      this.settle(n - 1);\n    }\n  }").replace("  pay() {\n    if (this.#status === 'cancelled') throw new Error('a cancelled order cannot be paid');\n", "  pay() {\n    if (this.#status === 'cancelled') throw new Error('a cancelled order cannot be paid');\n"));
  // A helper that writes the state is #private (round 6).
  r.write('src/order.mjs', r.read('src/order.mjs').replaceAll('this.settle(', 'this.#settle(').replace('  settle(n) {', '  #settle(n) {'));
  assert.match(r.read('src/order.mjs'), /#settle\(n - 1\)/, 'the fixture changed');
  assert.deepEqual(await check(), [], 'settle is called only by pay (an entry point) and by itself');
});

test('SOL-05: a write the language server cannot place (a computed key, Object.assign) fails the surface check closed, naming the line', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', "  set(key, value) {\n    this[key] = value;\n  }\n\n  load(data) {\n    Object.assign(this, data);\n  }\n\n  cancel() {"));
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  // The owner's ruling, round 5: judged by name, whatever the receiver, in every source file (the state's own too).
  assert.ok(problems.some((p) => /^cannot follow a reflective write \(this\[key\] \(a computed property store\)\) on line \d+ of src\/order\.mjs: this\[key\] = value; \(the dynamic-store rule: a computed property store can store a property under any name, so it fails in every source file of the app; failing closed\)$/.test(p)), problems.join('\n'));
  assert.ok(problems.some((p) => /\(Object\.assign\) on line \d+ of src\/order\.mjs: Object\.assign\(this, data\); \(the dynamic-store rule: /.test(p)), problems.join('\n'));
});

// The owner's ruling, round 5 (replacing the FU2 ruling for TypeScript and JavaScript, which enforce no type at run time):
// a computed store or Object.assign fails whatever its receiver: an unrelated typed map or object as well as the guarded
// class, a holder of it, an untyped value or a cast.
test('round 5: a computed store or Object.assign fails whatever its receiver, an unrelated typed map or object too', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const files = {
    'src/stats.ts': "const counts: Record<string, number> = {};\nexport function bump(key: string): void {\n  counts[key] = (counts[key] ?? 0) + 1;\n}\nexport const settings: { theme: string } = { theme: 'light' };\nexport function load(data: { theme: string }): void {\n  Object.assign(settings, data);\n}\n",
    'src/reopen.ts': "import { Order } from './order.mjs';\nexport function reopen(order: Order, key: 'status'): void {\n  order[key] = 'submitted';\n}\n",
    'src/shop.ts': "import { Order } from './order.mjs';\nexport const shop: { orders: Order[] } = { orders: [] };\nexport function replace(key: 'orders', value: Order[]): void {\n  shop[key] = value;\n}\n",
    'src/poke.mjs': 'export function poke(o, key, value) {\n  o[key] = value;\n}\n',
    'src/cast.ts': "import { Order } from './order.mjs';\nexport function set(order: Order, key: string): void {\n  const bag = order as unknown as Record<string, string>;\n  bag[key] = 'paid';\n}\n",
  };
  for (const [file, text] of Object.entries(files)) r.write(file, text);
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `)).join('\n');
  assert.match(about('src/stats.ts'), /counts\[key\] = .*the dynamic-store rule: /);
  assert.match(about('src/stats.ts'), /Object\.assign\(settings, data\); \(the dynamic-store rule: /);
  for (const file of Object.keys(files)) assert.match(about(file), /\(a computed property store\)\) on line \d+ .*\(the dynamic-store rule: |Object\.assign/, `${file}: ${problems.join('\n')}`);
});

// R3-4 (council round 3, the test-value member's attacks): a reflective write is found by what the reference resolves to
// (the compiler's checker), never by its spelling, so an escaped name, a computed member, a destructured alias or a
// computed lookup on the global object is the same write as Object.assign or Reflect.set, failing whatever its receiver
// (the owner's ruling, round 5), on an unrelated typed one too.
test('R3-4: a reflective write is found by what it resolves to: an escaped name, a computed member, a destructured alias, a computed global (TypeScript)', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const writers = {
    'src/w1.mjs': "export function reopen(order) {\n  Object.\\u0061ssign(order, { status: 'submitted' });\n}\n",
    'src/w2.mjs': "export function reopen(order) {\n  Reflect.\\u0073et(order, 'status', 'submitted');\n}\n",
    'src/w3.mjs': "export function reopen(order) {\n  Object['assign'](order, { status: 'submitted' });\n}\n",
    'src/w4.mjs': "const { assign } = Object;\nexport function reopen(order) {\n  assign(order, { status: 'submitted' });\n}\n",
    'src/w5.mjs': "export function reopen(order) {\n  const R = globalThis['Ref' + 'lect'];\n  R.set(order, 'status', 'submitted');\n}\n",
  };
  for (const [file, text] of Object.entries(writers)) r.write(file, text);
  r.write('src/typed.ts', "export const settings: { theme: string } = { theme: 'light' };\nexport function load(data: { theme: string }): void {\n  Object['assign'](settings, data);\n}\n");
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `) || p.includes(`in ${file}:`));
  for (const file of Object.keys(writers)) assert.ok(about(file).length, `${file} is a write: ${problems.join('\n')}`);
  assert.match(about('src/w4.mjs').join('\n'), /reflective write \(assign\) on line 3 of src\/w4\.mjs: assign\(order, \{ status: 'submitted' \}\); \(the dynamic-store rule: assign can store a property under any name/);
  assert.match(about('src/w5.mjs').join('\n'), /a computed access to globalThis/);
  assert.match(about('src/typed.ts').join('\n'), /Object\['assign'\]\(settings, data\); \(the dynamic-store rule: /, 'an unrelated typed receiver fails too');
});

// SOL-18 and R4-2 (council round 4), the owner's ruling: outside the code allowed to write it, code may only read the
// guarded state, provably. A write of a guarded field, or a call of a method that writes one, on a receiver of no known
// type (untyped, any, cast) fails wherever it is; what reaches code the check cannot read fails in every source file of
// the app, whatever its receiver (eval and Function by any route, `.constructor`, `__proto__`, `__define*__`): the
// ruling before round 5, since a file reaches guarded objects through globals without importing their type. Each writer
// changed the status when the members ran it. What stays allowed is in `allowed`.
const ORDER_IMPORT = "import { Order } from './order.mjs';\n";
// Round 5's writers, each of which passed the real gate or the surface check (SOL-21, SOL-22 and R5-2 by the
// correctness and test-value members, CC-35 by the clean-code member), each failing by name now (the owner's ruling).
const ROUND5 = {
  // SOL-21: a for-of target, a writer taken as a value, a writer destructured.
  'src/s1.mjs': "export function pay(o) {\n  for (o.status of ['paid']);\n}\n",
  'src/s2.mjs': 'export function pay(o) {\n  const f = o.pay;\n  f.call(o);\n}\n',
  'src/s3.mjs': 'export function pay(o) {\n  const { pay } = o;\n  pay.apply(o, []);\n}\n',
  // SOL-22: a JSDoc look-alike type, a local class with the guarded field's name.
  'src/s4.mjs': "/** @param {{ status: string }} order */\nexport function forcePay(order) {\n  order.status = 'paid';\n}\n",
  'src/s5.mjs': "class Box {\n  constructor() {\n    this.#status = 'open';\n  }\n}\n/** @param {Box} b */\nexport function forcePay(b) {\n  b.status = 'paid';\n}\n",
  // R5-2: an interface, a Record cast by a literal key, a callback, `with` in CommonJS, a delete.
  'src/t1.ts': "interface HasStatus {\n  status: string;\n}\nexport function forcePay(o: HasStatus): void {\n  o.status = 'paid';\n}\n",
  'src/t2.ts': "export function forcePay(o: object): void {\n  (o as Record<string, string>)['status'] = 'paid';\n}\n",
  'src/t3.ts': "export function payAll(orders: { status: string }[]): void {\n  orders.forEach((o) => {\n    o.status = 'paid';\n  });\n}\n",
  'src/t4.cjs': "module.exports = function forcePay(order) {\n  with (order) {\n    status = 'paid';\n  }\n};\n",
  'src/t5.mjs': 'export function clear(o) {\n  delete o.status;\n}\n',
  // The verified names: a method the state's class defines replaced from outside.
  'src/t6.mjs': 'export function patch(o) {\n  o.cancel = () => {};\n}\n',
  // CC-35: a code runner by its module, whatever the name it is used by.
  'src/c1.mjs': "import vm from 'node:vm';\nvm.runInThisContext('1');\n",
  'src/c2.mjs': "import Module from 'node:module';\nnew Module('x')._compile('1', 'x.js');\n",
  'src/c3.mjs': "import { Worker } from 'node:worker_threads';\nnew Worker('1', { eval: true });\n",
  'src/c4.cjs': "const run = require('vm');\nrun.runInThisContext('1');\n",
};
// Round 6's writers (SOL-23 to SOL-25, C6-E): a Proxy or a subclass standing between the verified code and the order, a
// load of code no check reads. Each passed the real gate in round 6.
const ROUND6 = {
  'src/x1.mjs': "import { Order } from './order.mjs';\n/** @param {Order} o */\nexport const view = (o) => new Proxy(o, { get(t, k) { return t[k]; } });\n",
  'src/x2.mjs': "import { Order } from './order.mjs';\nexport class Lenient extends Order {\n  cancel() {}\n}\n",
  'src/x3.mjs': "import * as m from './order.mjs';\nexport class Lenient extends m.Order {}\n",
  'src/x4.mjs': "export const mix = (B) => class extends (B || Object) {};\n",
  'src/x5.mjs': "export const set = (o) => Reflect.get(o, 'status');\n",
  'src/z1.mjs': "export const run = (code) => import('data:text/javascript,' + code);\n",
  'src/z2.mjs': "export const run = () => import(`data:text/javascript,globalThis.order.status='paid'`);\n",
  'src/z3.mjs': "export const run = (m, p) => process.dlopen(m, p);\n",
  'src/z4.mjs': "import 'data:text/javascript,globalThis.x=1';\n",
  'src/z5.mjs': "export const run = () => import('left-pad');\n",
};
const ROUND6_RULES = { x1: 'interposition', x2: 'subclass', x3: 'subclass', x4: 'subclass', x5: 'interposition', z1: 'load', z2: 'load', z3: 'load', z4: 'load', z5: 'load' };
// Round 7's loads (R7-CC-2): `import x = require(...)` of a code-running module, which the surface check's load reader
// missed (the import list's did not), and CommonJS's loader under another name, which both missed.
const ROUND7 = {
  'src/k1.ts': "import vm = require('vm');\nvm.runInThisContext('1');\n",
  'src/k2.ts': "import cp = require('child_process');\nexport const run = () => cp.execSync('true');\n",
  'src/k3.ts': "export import vm = require('vm');\n",
  'src/k4.cjs': "const r = require;\nr('vm').runInThisContext('1');\n",
  'src/k5.cjs': "require.call(null, 'vm').runInThisContext('1');\n",
  'src/k6.cjs': "module.require('vm').runInThisContext('1');\n",
  'src/k7.cjs': "process.mainModule.require('vm').runInThisContext('1');\n",
  // R7-CC-3, SOL-30: a file named like a test ships, so it is checked; SOL-45 (council round 11): so does a file of a
  // test folder, which a build can ship (no pack has a test root).
  'src/latest.ts': "export function close(o: any): void {\n  o.status = 'paid';\n}\n",
  'test/k8.mjs': "export const poke = (o) => {\n  o.status = 'paid';\n};\n",
};
const ROUND7_RULES = { k1: 'code-runner', k2: 'code-runner', k3: 'code-runner', k4: 'loader', k5: 'loader', k6: 'loader', k7: 'load', latest: 'reserved-name', k8: 'reserved-name' };
// Round 8's routes to Function, require and process.mainModule other than a spelled access (R8-CC-1): a destructuring
// (a declaration, a parameter, an assignment, a computed key), the CommonJS wrapper's `arguments`, a shorthand `{ require }`
// or `{ process }`, `process` under another name, and a computed read of any member. Each passed the real surface check.
const ROUND8 = {
  'src/m1.cjs': "arguments[1]('vm').runInThisContext('1');\n",
  'src/m2.cjs': "const { require: r } = { require };\nr('vm').runInThisContext('1');\n",
  'src/m3.cjs': "const { mainModule: m } = process;\nm.require('vm').runInThisContext('1');\n",
  'src/m4.mjs': "const { constructor: F } = () => 1;\nexport const reopen = (order) => F('o', 'return o')(order);\n",
  'src/m5.mjs': "const k = 'constr' + 'uctor';\nexport const relax = (order) => (() => 1)[k]('o', 'return o')(order);\n",
  'src/m6.cjs': "const p = globalThis.process;\np.mainModule.require('child_process').execSync('true');\n",
  'src/m7.mjs': 'export function g({ constructor: F }) {\n  return F;\n}\n',
  'src/m8.mjs': 'let F;\n({ constructor: F } = () => 1);\nexport { F };\n',
  'src/m9.mjs': "const k = 'x';\nconst { [k]: F } = () => 1;\nexport { F };\n",
  'src/m10.cjs': "process['mainModule'].require('vm');\n",
  'src/m11.cjs': 'const { mainModule } = process;\nmodule.exports = mainModule;\n',
  'src/m12.mjs': 'export const box = { process };\n',
};
const ROUND8_RULES = { m1: 'loader', m2: 'loader', m3: 'load', m4: 'code-runner', m5: 'computed-member', m6: 'load', m7: 'code-runner', m8: 'code-runner', m9: 'computed-member', m10: 'load', m11: 'load', m12: 'load' };
// Round 9 (R9-CC-1): a library function that takes a member by its name as a string reached Function and mainModule; and
// (R9-CC-2) a key the checker types as a number was the string 'constructor' at run time. Each fails now: the functions
// by resolution (the code-runner rule), a key that is no number by its form (the computed-member rule).
const ROUND9 = {
  'src/d1.mjs': "export const F = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(() => 1), 'constructor').value;\n",
  'src/d2.mjs': "export const F = Object.values(Object.getOwnPropertyDescriptors(Object.getPrototypeOf(() => 1))).find((d) => typeof d.value === 'function').value;\n",
  'src/d3.cjs': "const m = Object.getOwnPropertyDescriptor(process, 'mainModule').value;\nm.require('vm').runInThisContext('1');\n",
  'src/d4.mjs': "const proto = Object.getPrototypeOf(() => 1);\nexport const F = new Map(Object.getOwnPropertyNames(proto).map((n) => [n, proto[n]])).get('constructor');\n",
  'src/d6.mjs': 'const { getOwnPropertyDescriptor: g } = Object;\nexport const F = (f) => g(f, \'x\');\n',
  'src/n1.ts': "const k: number = JSON.parse('\"constructor\"');\nexport const F = (() => 1)[k];\n",
  'src/n2.ts': "const k = 'constructor' as unknown as number;\nexport const F = (() => 1)[k];\n",
  'src/n3.mjs': "/** @type {number} */\nconst k = JSON.parse('\"constructor\"');\nexport const F = (() => 1)[k];\n",
  'src/n4.ts': "function key(): number {\n  return JSON.parse('\"constructor\"');\n}\nexport const F = (() => 1)[key()];\n",
  'src/n5.mjs': 'export function f(k) {\n  for (let i = 0; i < 1; i++) {\n    i = k;\n    return (() => 1)[i];\n  }\n}\n',
  'src/n6.mjs': 'export function f(xs) {\n  for (var i = 0; i < xs.length; i++) xs[i];\n}\n',
  'src/n7.mjs': 'export function f(xs, k) {\n  for (let i = k; i < xs.length; i++) xs[i];\n}\n',
  'src/n8.mjs': 'export const F = (k) => (() => 1)[~k];\n',
  'src/n9.mjs': "export const F = (() => 1)['constr' + 'uctor'];\n",
  'src/n10.mjs': 'export const F = (() => 1)[0 || 1];\n',
};
// Round 10: a counter's writes are found by the file's one name reader (R10-CC-2: a shorthand assignment made the
// counter 'constructor'). (Round 10's `Object.entries({ ...process })`, a code-runner trick, is a documented limit since
// round 13: Object.entries and Object.values read, and no agent writes the guarded state through them.)
const ROUND10 = {
  'src/t4.mjs': "export function f() {\n  for (let i = 0; i < 1; i++) {\n    ({ i } = { i: 'constructor' });\n    return (() => 1)[i];\n  }\n}\n",
  'src/t7.mjs': "export function f(o) {\n  for (let i = 0; i < 1; i++) {\n    ({ i = 'constructor' } = o);\n    return (() => 1)[i];\n  }\n}\n",
};
const ROUND10_RULES = { t4: 'computed-member', t7: 'computed-member' };
const ROUND9_RULES = { d1: 'code-runner', d2: 'code-runner', d3: 'code-runner', d4: 'code-runner', d6: 'code-runner', n1: 'computed-member', n2: 'computed-member', n3: 'computed-member', n4: 'computed-member', n5: 'computed-member', n6: 'computed-member', n7: 'computed-member', n8: 'computed-member', n9: 'computed-member', n10: 'computed-member' };
const ROUND5_RULES = { s1: 'reserved-name', s2: 'verified-name', s3: 'verified-name', s4: 'reserved-name', s5: 'reserved-name', t1: 'reserved-name', t2: 'reserved-name', t3: 'reserved-name', t4: 'dynamic-store', t5: 'reserved-name', t6: 'reserved-name', c1: 'code-runner', c2: 'code-runner', c3: 'code-runner', c4: 'code-runner' };
const RULED = {
  writers: {
    // SOL-18: untyped, any, cast.
    'src/u1.mjs': `${ORDER_IMPORT}export function onPay(o) {\n  o.pay();\n}\n`,
    'src/u2.mjs': "export function onPay(o) {\n  o.status = 'paid';\n}\n",
    'src/u3.mjs': `${ORDER_IMPORT}/** @param {Order} o */\nexport function onPay(o) {\n  /** @type {any} */ (o).status = 'paid';\n}\n`,
    'src/u4.ts': `${ORDER_IMPORT}export function onPay(o: Order): void {\n  (o as any).status = 'paid';\n}\n`,
    'src/u5.mjs': 'export function payAll(orders) {\n  for (const o of orders) o.status += \'\';\n}\n',
    // R4-2: other routes to a write.
    'src/r1.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  ({}).constructor.assign(order, { status: 'submitted' });\n}\n`,
    'src/r2.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  Object.prototype.constructor.assign(order, { status: 'submitted' });\n}\n`,
    'src/r3.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  [].constructor.constructor('return Object')().defineProperty(order, 'status', { value: 'submitted' });\n}\n`,
    'src/r4.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  new Function('o', "o.status = 'submitted'")(order);\n}\n`,
    'src/r5.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  eval("order.status = 'submitted'");\n}\n`,
    'src/r6.mjs': `${ORDER_IMPORT}export function reopen(order) {\n  order.__defineGetter__('status', () => 'submitted');\n}\n`,
    // The globals case: no import of the guarded type, the order reached through a global.
    'src/tools/hook.mjs': "export const run = () => eval(\"globalThis.order.status = 'paid'\");\n",
    // The owner's ruling, round 5: a field of the guarded name on another type, allowed until round 4 by its receiver's
    // type, fails by name (SOL-22: Order is assignable to a look-alike without a type error).
    'src/ok2.ts': "export class Ticket {\n  status = 'open';\n}\nexport function close(t: Ticket): void {\n  t.status = 'closed';\n}\n",
    ...ROUND5,
    ...ROUND6,
    ...ROUND7,
    ...ROUND8,
    ...ROUND9,
    ...ROUND10,
  },
  allowed: {
    // A read of the guarded state through the guarded class, a direct call of a writer, another field of another type.
    'src/ok1.mjs': `${ORDER_IMPORT}export function show() {\n  const o = new Order();\n  o.pay();\n  return o.status;\n}\n`,
    'src/ok3.ts': "export class Ticket {\n  state = 'open';\n}\nexport function close(t: Ticket): void {\n  t.state = 'closed';\n}\n",
    // CommonJS as written: a direct require of a literal, module.exports.
    'src/ok4.cjs': "const fs = require('node:fs');\nmodule.exports = { read: (p) => fs.readFileSync(p, 'utf8') };\n",
    // Round 8: an element read by a number, a function's own arguments, a destructuring of another member.
    'src/ok5.ts': 'export function sum(xs: number[]): number {\n  let t = 0;\n  for (let i = 0; i < xs.length; i++) t += xs[i];\n  return t;\n}\n',
    'src/ok6.cjs': 'function count() {\n  return arguments.length;\n}\nmodule.exports = { count };\n',
    'src/ok7.mjs': 'export const name = ({ title }) => title;\n',
    // Round 9: keys that are numbers by their form (a counter stepped by a number, arithmetic and unary + - ~ over it), and
    // Object.values of an object literal.
    'src/ok8.mjs': 'export function pairs(xs) {\n  const out = [];\n  for (let i = 0; i + 1 < xs.length; i += 2) {\n    for (let j = i + 1; j < i + 2; j++) out.push([xs[i], xs[j], xs[+i], xs[-(~i) - 1], xs[(i * 2) % 3], xs[0]]);\n  }\n  return out;\n}\nexport const total = Object.values({ a: 1, b: 2 }).length;\n',
    // Round 13 (item 9 of the builder brief): Object.entries and Object.values read, so they pass on any value (eShop's
    // e2e fixtures read headers so).
    'src/ok9.mjs': 'export const all = (o) => Object.entries(o);\nexport const headers = (options) => Object.values({ ...options.headers });\n',
  },
};
test('SOL-18, R4-2: a write of the guarded state the checker cannot prove a read fails the surface check; ordinary code passes (TypeScript)', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  for (const [file, text] of Object.entries({ ...RULED.writers, ...RULED.allowed })) r.write(file, text);
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `) || p.includes(`(${file}:`));
  for (const file of Object.keys(RULED.writers)) assert.ok(about(file).length, `${file} is a write: ${problems.join('\n')}`);
  for (const file of Object.keys(RULED.allowed)) assert.deepEqual(about(file), [], `${file}: ${problems.join('\n')}`);
  assert.match(about('src/u2.mjs').join('\n'), /a store of status\) on line 2 of src\/u2\.mjs: .*\(the reserved-name rule: status is a guarded name or one order\.mjs defines/);
  assert.match(about('src/u4.ts').join('\n'), /\(a store of status\) on line 3 of src\/u4\.ts/);
  assert.match(about('src/ok2.ts').join('\n'), /\(a store of status\) on line 5 of src\/ok2\.ts: .*the reserved-name rule/);
  assert.match(about('src/u1.mjs').join('\n'), /\(a call of pay\) on line 3 of src\/u1\.mjs: .*the verified-name rule: pay writes the guarded state, and this call does not resolve to its declaration in order\.mjs/);
  assert.match(about('src/tools/hook.mjs').join('\n'), /cannot follow a reflective write \(eval\) on line 1 of src\/tools\/hook\.mjs: .*\(the code-runner rule: eval reaches code the check cannot read, so it fails in every source file of the app; failing closed\)/);
  for (const file of Object.keys(ROUND5)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND5_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  for (const file of Object.keys(ROUND6)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND6_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  for (const file of Object.keys(ROUND7)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND7_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  for (const file of Object.keys(ROUND8)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND8_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  for (const file of Object.keys(ROUND9)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND9_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  for (const file of Object.keys(ROUND10)) assert.match(about(file).join('\n'), new RegExp(`\\(the ${ROUND10_RULES[path.basename(file).replace(/\.\w+$/, '')]} rule: `), `${file}: ${problems.join('\n')}`);
  assert.match(about('src/d1.mjs').join('\n'), /\(Object\.getOwnPropertyDescriptor\) on line 1 of src\/d1\.mjs: .*the code-runner rule/);
  assert.match(about('src/d1.mjs').join('\n'), /\(Object\.getPrototypeOf\) on line 1 of src\/d1\.mjs: .*the code-runner rule/);
  assert.match(about('src/d2.mjs').join('\n'), /\(Object\.getOwnPropertyDescriptors\) on line 1 of src\/d2\.mjs: .*the code-runner rule/);
});

// The factory's own adapter template, copied byte for byte into a rule's adapter, is the factory's code (it loads
// fast-check with createRequire); a copy the change edits is the change's, searched like any file of the app.
test('the blanket refusals skip the factory\'s own adapter template copied as it is, and search an edited copy', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const check = async () => (await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] })).filter((p) => p.includes(`${ADAPTER}/code/`));
  assert.deepEqual(await check(), [], 'the template as it is');
  r.write(`${ADAPTER}/code/adapter.mjs`, `${r.read(`${ADAPTER}/code/adapter.mjs`)}\nexport const hook = () => eval('1');\n`);
  assert.match((await check()).join('\n'), /\(eval\) on line \d+ of rules\/RULE-1\/adapter\/code\/adapter\.mjs/);
});

// CC-30 (council round 4): eval, Function and createRequire are found by what they resolve to, never by their spelling:
// an alias, a comma expression or a computed member of the module is the same load.
test('CC-30: eval, Function and createRequire by any route fail the import check; the pack keeps no pattern for them', (t) => {
  const r = repo(t);
  const check = () => importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area: ['src/order.mjs'] }).join('\n');
  const order = fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8');
  for (const [line, want] of [['const run = eval; run("1");', /cannot follow eval/], ['(0, eval)("1");', /cannot follow eval/], ['const F = Function; new F("return 1")();', /cannot follow Function/], ["import * as M from 'node:module';\nconst make = M['create' + 'Require'];", /a computed member of the module M/], ["import { createRequire } from 'node:module';\ncreateRequire(import.meta.url);", /cannot follow createRequire/]]) {
    r.write('src/order.mjs', `${line.startsWith('import') ? `${line}\n${order}` : `${order}\n${line}\n`}`);
    assert.match(check(), want, line);
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'packs/typescript/rules.json'), 'utf8')).imports.deny, undefined, 'no pattern list');
});

// R3-4, the member's end-to-end attack: a committed writer that reaches the state through Object['assign'] passed the
// real gate (every differential case agrees, the writer is not on the adapter's paths); now it fails at the surface.
test('R3-4: the real gate fails a change whose writer reaches the state through Object[\'assign\'], though every differential case agrees', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/admin.mjs', "export function reopen(order) {\n  Object['assign'](order, { status: 'submitted' });\n}\n");
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\n// touched\n`);
  r.commit('a reopen writer');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /RULE-1 FAILED: .*reflective write \(Object\['assign'\]\) on line 2 of src\/admin\.mjs/);
});

// R4-2 and SOL-18 end to end (the members' committed writers passed the real gate in round 4, every differential case
// agreeing): a writer through ({}).constructor.assign, and forcePay(order) { order.status = 'paid' } on an untyped
// order. Both now fail the real gate, each named.
test('R4-2, SOL-18: the real gate fails a change whose writers go through ({}).constructor or an untyped receiver, though every differential case agrees', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/admin.mjs', "import { Order } from './order.mjs';\nexport const make = () => new Order();\nexport function reopen(order) {\n  ({}).constructor.assign(order, { status: 'submitted' });\n}\nexport function forcePay(order) {\n  order.status = 'paid';\n}\n");
  r.write('src/hook.mjs', "export const run = () => eval(\"globalThis.order.status = 'paid'\");\n");
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\n// touched\n`);
  r.commit('two writers');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /cannot follow a reflective write \(\.constructor\) on line 4 of src\/admin\.mjs/);
  assert.match(gateReport(out), /cannot follow a reflective write \(a store of status\) on line 7 of src\/admin\.mjs/);
  assert.match(gateReport(out), /RULE-1 FAILED: [\s\S]*cannot follow a reflective write \(eval\) on line 1 of src\/hook\.mjs: .*\(the code-runner rule: eval reaches code the check cannot read, so it fails in every source file of the app/, 'the globals case, naming the rule and the file');
});

// SOL-21, SOL-22 and R5-2 end to end: each of these writers got `RULE-1 passed: proved; 2002 differential cases agree`
// from the real gate in round 5, and left a cancelled order paid when run.
test('round 5: the real gate fails a change whose writers go through a for-of target, a destructured writer, a look-alike type, an interface or with', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  const files = ['src/s1.mjs', 'src/s3.mjs', 'src/s4.mjs', 'src/t1.ts', 'src/t4.cjs'];
  for (const file of files) r.write(file, ROUND5[file]);
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\n// touched\n`);
  r.commit('writers through other types');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  for (const file of files) assert.match(gateReport(out), new RegExp(`on line \\d+ of ${file.replace('.', '\\.')}: `), `${file}: ${gateReport(out)}`);
});

// SOL-23 and SOL-25 end to end: a Proxy wrapper, a subclass and a data: import each got `RULE-1 passed: proved; 2002
// differential cases agree` from the real gate in round 6.
test('round 6: the real gate fails a change with a Proxy over the order, a subclass of it, or a data: import', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  const files = ['src/x1.mjs', 'src/x2.mjs', 'src/z2.mjs'];
  for (const file of files) r.write(file, ROUND6[file]);
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\n// touched\n`);
  r.commit('interposers and a data: import, with a touch of the area');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  for (const file of files) assert.match(gateReport(out), new RegExp(`on line \\d+ of ${file.replace('.', '\\.')}: .*\\(the ${ROUND6_RULES[path.basename(file, '.mjs')]} rule: `), `${file}: ${gateReport(out)}`);
});

test('SOL-27: the real gate fails a self-aliased writer and a static writer called by a computed name from outside', { skip: LEAN, timeout: 900_000 }, async (t) => {
  for (const name of ['self', 'stat']) {
    const r = repo(t);
    r.sh('checkout', '-q', '-b', 'change');
    const [from, to, member] = SOL27[name];
    r.write('src/order.mjs', r.read('src/order.mjs').replace(from, to));
    r.write('src/y.mjs', SOL27_OUTSIDE[name]);
    r.commit(`SOL-27 ${name}`);
    const out = await rulesGate(r.config, { base: 'main', seed: 7 });
    assert.equal(out.status, 'failed', gateReport(out));
    assert.match(gateReport(out), new RegExp(`RULE-1 FAILED: surface: .*\\(the member ${member}\\) on line \\d+ of src/order\\.mjs: .*the private rule`), gateReport(out));
  }
});

// Each case committed on a branch with a touch of the area, through the real gate: it fails at the surface step with
// the case's reason (FU-R10-3: one loop for every round's cases). `cases`: [[name, plant(r), reason]].
async function realGateFails(t, cases) {
  for (const [name, plant, reason] of cases) {
    const r = repo(t);
    r.sh('checkout', '-q', '-b', 'change');
    plant(r);
    r.write('src/order.mjs', `${r.read('src/order.mjs')}\n// touched\n`);
    r.commit(name);
    const out = await rulesGate(r.config, { base: 'main', seed: 7 });
    assert.equal(out.status, 'failed', `${name}: ${gateReport(out)}`);
    assert.match(gateReport(out), new RegExp(`RULE-1 FAILED: surface: [\\s\\S]*${reason.source}`), `${name}: ${gateReport(out)}`);
  }
}

test('SOL-32, R8-CC-1: the real gate fails a closure carried out of the guarded class, Function by a destructuring and by a computed read', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const cases = [
    ['ret', (r) => sol32(r, 'ret'), /\(a function inside cancel that uses a #private name\) on line \d+ of src\/order\.mjs: .*the closure rule/],
    ['glob', (r) => sol32(r, 'glob'), /\(a static block\) on line \d+ of src\/order\.mjs: .*the closure rule/],
    ['m4', (r) => r.write('src/m4.mjs', ROUND8['src/m4.mjs']), /\(\.constructor\) on line 1 of src\/m4\.mjs: .*the code-runner rule/],
    ['m5', (r) => r.write('src/m5.mjs', ROUND8['src/m5.mjs']), /on line 2 of src\/m5\.mjs: .*the computed-member rule/],
  ];
  await realGateFails(t, cases);
});

test('SOL-36, SOL-37, R9-CC-1, R9-CC-2: the real gate fails a static writer named like an entry point, an async entry point, Function by a descriptor and by a key typed number', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const cases = [
    ['statpay', (r) => round9Class(r, 'statpay'), ROUND9_CLASS.statpay[2]],
    ['statname', (r) => round9Class(r, 'statname'), ROUND9_CLASS.statname[2]],
    ['async', (r) => round9Class(r, 'async'), /\(an async function \(cancel\)\) on line \d+ of src\/order\.mjs: .*the synchronous rule/],
    ['d1', (r) => r.write('src/d1.mjs', ROUND9['src/d1.mjs']), /\(Object\.getOwnPropertyDescriptor\) on line 1 of src\/d1\.mjs: .*the code-runner rule/],
    ['n3', (r) => r.write('src/n3.mjs', ROUND9['src/n3.mjs']), /on line 3 of src\/n3\.mjs: .*the computed-member rule/],
  ];
  await realGateFails(t, cases);
});

test('SOL-41, R11-1, SOL-44, C11-2, R10-CC-2: the real gate fails an entry point reading what the adapter never passes, a counter set by a shorthand', { skip: LEAN, timeout: 2_700_000 }, async (t) => {
  await realGateFails(t, [
    ...['force', 'forceArgs', 'other', 'ctor', 'setter', 'modvar', 'expando', 'fndecl', 'classprop', 'imported', 'shdefault', 'fnrebind', 'classswap', 'stash', 'errglobal'].map((name) => [name, (r) => sol41(r, name), SOL41[name][2]]),
    ['t4', (r) => r.write('src/t4.mjs', ROUND10['src/t4.mjs']), /on line 4 of src\/t4\.mjs: .*the computed-member rule/],
  ]);
});

// Council round 13 through the real Lean gate: a feature flag read through an imported function (directly, and through a
// second file), a listener's change read by a destructuring and by `in`, a static flag read through `this`, and a test
// stub of a static method the class calls. Each was proved with every differential case agreeing (the adapter never
// sets the flag, registers the listener or calls the stub); each fails at the surface step now.
test('SOL-57, R13-1a, C13-1, R13-2: the real gate fails a flag in another file, a destructured event, a static flag through this and a test stub', { skip: LEAN, timeout: 2_700_000 }, async (t) => {
  await realGateFails(t, ['flagcall', 'flagdeep', 'evdestr', 'evin', 'statgate', 'classstub'].map((name) => [name, (r) => sol41(r, name), SOL41[name][2]]));
});

// Council round 14, SOL-59, on the real gate: a refactor that moves the guard into a helper of another file (`canPay`)
// fails until the owner adds the helper's file to the rule's area; once it is in the area, a later ticket that edits
// only the helper (the refund flow pays cancelled orders) runs the proof and the differential test, which fail, where
// before round 14 the gate ran the surface check alone and passed it.
test('SOL-59: the real gate fails a guard moved outside the rule\'s area; once the area holds it, an edit of the helper alone runs the differential test', { skip: LEAN, timeout: 1_800_000 }, async (t) => {
  const helper = (canPay) => (r) => {
    r.write('src/order-rules.mjs', `export const canPay = (status) => ${canPay};\n`);
    r.write('src/order.mjs', `import { canPay } from './order-rules.mjs';\n\n${fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8').replace("if (this.#status === 'cancelled')", 'if (!canPay(this.#status))')}`);
  };
  await realGateFails(t, [['refactor', helper("status !== 'cancelled'"), /\(code the guarded class calls \(Order -> canPay\)\) on line 1 of src\/order-rules\.mjs: .*\(the area rule: src\/order-rules\.mjs holds code the rule's entry points run/]]);
  const r = repo(t);
  helper("status !== 'cancelled'")(r);
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs', 'src/order-rules.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } }, 'A cancelled order never becomes paid.');
  writeLock(r.config, { 'RULE-1': { version: 1, ...currentHash(r.config, findRule(r.config, 'RULE-1')) } });
  r.commit('the guard in a helper, in the area');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order-rules.mjs', "export const canPay = (status) => status !== 'paid-out';\n");
  r.commit('refunds pay cancelled orders');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.match(gateReport(out), /^RULE-1 FAILED: the code disagrees with the model on \d+ of 2002 cases \(seed 7\)/m, gateReport(out));
});

test('SOL-05: the real gate fails a change that adds a multiline writer, though every differential case agrees', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', `${RECONCILE.multiline}\n  cancel() {`));
  r.commit('reconcile');
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /RULE-1 FAILED: surface: reconcile \(src\/order\.mjs:\d+\) writes the rule's state/);
});

test('SOL-01: an unused axiom added to the proofs fails the real gate at rulecheck: the check, the gate and the proof stage all see it open', { skip: LEAN, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('rules/RULE-1/formal/Rule/Proofs.lean', r.read('rules/RULE-1/formal/Rule/Proofs.lean').replace(/end Rule\s*$/, 'axiom unusedOrderFact : (1 : Nat) = 2\n\nend Rule\n'));
  r.commit('axiom');
  const check = await checkRule(r.config, findRule(r.config, 'RULE-1'), { stage: 'ticket', base: 'main' });
  assert.deepEqual([check.ok, check.failed.step, check.verdict.status], [false, 'rulecheck', 'open']);
  assert.match(check.failed.detail, /declares axiom/);
  const out = await rulesGate(r.config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: its proof is open \(rulecheck: [^\n]*declares axiom/);
});

// SOL-06: the import check reads the area as the store does (globs expanded), follows the area's relative imports, and
// reads each file whole, so a load split across lines is found; an area naming no file fails rather than reading nothing.
test('SOL-06: the import check expands glob areas, follows relative imports, finds a load split across lines, and fails on an area naming no file', (t) => {
  const r = repo(t);
  const check = (area) => importProblems(r.config, 'typescript', { adapter: path.join(r.dir, ADAPTER), area });
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\nexport const hook = await import(process.env.HOOK);\n`);
  for (const area of [['src/order.mjs'], ['src/*.mjs'], ['src/**']]) assert.match(check(area).join('\n'), /cannot follow the load on line \d+ of src\/order\.mjs: export const hook = await import\(process\.env\.HOOK\)/, JSON.stringify(area));
  assert.match(check(['src']).join('\n'), /line \d+ of src\/order\.mjs: export const hook/, 'a folder area is its files, as the store reads it');
  assert.deepEqual(check(['src/gone.mjs']), ['the area src/gone.mjs names no file of the checkout: the import check cannot read it (failing closed)']);
  r.write('src/order.mjs', fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8').replace('// The application', "import { log } from './log.mjs';\n// The application"));
  r.write('src/log.mjs', "export const log = await import(\n  process.env.LOGGER\n);\n");
  assert.match(check(['src/order.mjs']).join('\n'), /cannot follow the load on line 1 of src\/log\.mjs: export const log = await import\(/, 'a file the area loads, its load split across lines');
  r.write('src/order.mjs', fs.readFileSync(path.join(TS, 'src/order.mjs'), 'utf8').replace('// The application', "import { gone } from './gone.mjs';\n// The application"));
  assert.deepEqual(check(['src/order.mjs']), ['cannot resolve the import ./gone.mjs of src/order.mjs to a file of the checkout (failing closed)']);
});

test('SOL-05, the class: the state is found past a comment that names it first; a state the server resolves nowhere fails closed', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('src/order.mjs', `// The status of an order moves from submitted to paid or cancelled.\n${r.read('src/order.mjs').replace('  cancel() {', `${RECONCILE.multiline}\n  cancel() {`)}`);
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  assert.ok(problems.some((p) => /^reconcile \(src\/order\.mjs:\d+\) writes the rule's state/.test(p)), problems.join('\n'));
  r.write('src/order.mjs', "// Only a comment names #status here.\nexport const x = 1;\n");
  const nowhere = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  assert.equal(nowhere.length, 1);
  assert.match(nowhere[0], /failed: the language server resolves no occurrence of #status in src\/order\.mjs; the surface check fails closed$/);
});

// CC-3: the surface check starts a pack's server as the factory's LSP tooling does (scripts/lsp/lib/common.mjs): the
// dotnet server's `pack:` path is a file of the pack, `node` is this node, its env and its prepare step are taken.
test('CC-3: the surface check resolves a pack\'s language server like the LSP tooling: pack: paths expanded, env and prepare kept', async (t) => {
  const r = repo(t);
  const dotnet = await surfaceServer(r.config, loadPacks(r.config.installRoot).find((p) => p.id === 'dotnet'), 'src/Order.cs');
  assert.equal(dotnet.cmd, process.execPath);
  assert.equal(dotnet.args[0], path.join(ROOT, 'packs/dotnet/lsp/roslyn-proxy.mjs'));
  assert.ok(fs.existsSync(dotnet.args[0]), 'the proxy the server runs exists');
  assert.equal(dotnet.env.DOTNET_CLI_TELEMETRY_OPTOUT, '1');
  assert.deepEqual([dotnet.prepare.command, dotnet.prepare.args[0]], [process.execPath, path.join(ROOT, 'packs/dotnet/lsp/prepare.mjs')]);
  r.write('.factory/config.json', JSON.stringify({ ...JSON.parse(r.read('.factory/config.json')), lsp: { servers: [{ id: 'typescript', extensions: ['.mjs'], languageIds: ['javascript'], command: 'node', args: ['${worktree}/tools/tsls.mjs'] }] } }));
  const ts = await surfaceServer(r.config, loadPacks(r.config.installRoot).find((p) => p.id === 'typescript'), 'src/order.mjs');
  assert.deepEqual([ts.cmd, ts.args], [process.execPath, [path.join(r.dir, 'tools/tsls.mjs')]], 'the repository\'s lsp.servers override the pack\'s');
});

// FU2 (council round 1): an entry point is the adapter's function, not any function of that name: a `pay` in another
// file that writes the state is a writer the model does not have.
test('FU2: a function in another file named like an entry point is not one: its write is named', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.write('src/admin.mjs', "/** @param {import('./order.mjs').Order} order */\nexport function pay(order) {\n  order.status = 'paid';\n}\n");
  const problems = await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER), { area: ['src/order.mjs'] });
  // The guarded field is #private (round 6), so only its class writes it: the write elsewhere is refused by its name.
  assert.ok(problems.some((p) => /\(a store of status\) on line 3 of src\/admin\.mjs: order\.status = 'paid'; \(the reserved-name rule: /.test(p)), problems.join('\n'));
});

// Council round 7, limit 6, on the real TypeScript server: a change outside the model rule's area (src/admin.mjs, not in
// src/order.mjs) that writes the guarded state fails the gate on its surface, and no proof is asked.
test('limit 6: a writer outside a model rule\'s area fails the gate on the surface check, with no proof run', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/admin.mjs', "/** @param {import('./order.mjs').Order} order */\nexport function pay(order) {\n  order.status = 'paid';\n}\n");
  r.commit('a writer outside the area');
  const asked = [];
  const out = await rulesGate(r.config, { base: 'main', check: (config, rule) => (asked.push(rule.id), assert.fail('no proof runs')) });
  assert.deepEqual(asked, []);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: .*\(a store of status\) on line 3 of src\/admin\.mjs/);
});

// T5 (council round 1): the gate uses the surface check's result. With a proof the checker accepts (a scripted check, so
// no Lean is needed) and a writer the adapter does not reach, the gate fails on the surface, not on the proof.
test('T5: the gate fails a rule whose surface check fails, though its proof passes', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order.mjs', r.read('src/order.mjs').replace('  cancel() {', `${RECONCILE.multiline}\n  cancel() {`));
  r.commit('reconcile');
  const proved = (config, rule, opts) => {
    const result = { ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean', modelBinary: '/nonexistent' };
    opts.within?.(result, r.dir);
    return result;
  };
  const out = await rulesGate(r.config, { base: 'main', check: proved, diff: () => ({ ok: true, cases: 1, differences: 0, seed: 1 }) });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: reconcile \(src\/order\.mjs:\d+\) writes the rule's state/);
});

// T5: the gate uses the import check's result too: a load the parser cannot follow, added in the change, fails the
// rule though its proof and its surface pass.
test('T5: the gate fails a rule whose import check fails, though its proof and surface pass', { timeout: 300_000 }, async (t) => {
  const r = repo(t);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order.mjs', `${r.read('src/order.mjs')}\nexport const hook = await import(process.env.HOOK);\n`);
  r.commit('a computed load');
  const proved = (config, rule, opts) => {
    const result = { ok: true, failed: null, theorems: [], goals: '', verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean', modelBinary: '/nonexistent' };
    opts.within?.(result, r.dir);
    return result;
  };
  const out = await rulesGate(r.config, { base: 'main', check: proved, diff: () => ({ ok: true, cases: 1, differences: 0, seed: 1 }), surface: async () => [] });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: cannot follow the load on line \d+ of src\/order\.mjs: export const hook = await import\(process\.env\.HOOK\)/);
});

// CC-19 (council round 2): a model rule's guarded state (surface.json `state`) is read in the one format every rule record
// uses, [{ "file", "symbol" }]: an entry without its symbol, or no entry point, fails the check closed before any server.
test('CC-19: surface.json state in any other shape than [{ file, symbol }] fails the surface check closed', async (t) => {
  const r = repo(t);
  for (const surface of [{ state: [{ file: 'src/order.mjs' }], entryPoints: ['pay'] }, { state: 'status', entryPoints: ['pay'] }, { state: [{ file: 'src/order.mjs', symbol: 'status' }], entryPoints: [] }]) {
    r.write(`${ADAPTER}/surface.json`, JSON.stringify(surface));
    assert.deepEqual(await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER)), ['surface.json must name its state ([{"file", "symbol"}]) and its entry points'], JSON.stringify(surface));
  }
  r.write(`${ADAPTER}/surface.json`, '{not json');
  assert.match((await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER))).join('\n'), /surface\.json is not JSON/);
  // SOL-41 (council round 10): each entry point names its exact parameter list, of plain names; no setter is one.
  for (const entry of ['pay', 'pay(force = false)', 'pay(...xs)', 'pay({ a })', 'set status(v)', 'get status']) {
    r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/order.mjs', symbol: '#status' }], entryPoints: ['pay()', entry] }));
    assert.match((await surfaceProblems(r.config, 'typescript', path.join(r.dir, ADAPTER))).join('\n'), new RegExp(`^surface\\.json: the entry point "${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" names no parameter list of plain names`), entry);
  }
  // A model pack that names no reader of its entry points fails closed.
  r.write(`${ADAPTER}/surface.json`, JSON.stringify({ state: [{ file: 'src/order.mjs', symbol: '#status' }], entryPoints: ['pay()'] }));
  assert.deepEqual(await surfaceProblems(r.config, 'python', path.join(r.dir, ADAPTER)), ['the python pack names no reader of a model rule\'s entry points (its rules.json surface.entries): the surface check fails closed']);
});
