// F8 (council round 1, the owner's decision): a native rule's surface check. Its proof is about the verified file, so
// every write to the state fields the rule guards (its formal folder's state.json) must be in that file; a write
// anywhere else fails, naming the place. One shared surface module (surface.mjs nativeSurfaceProblems) with each pack's
// own language server, failing closed when the server is unavailable or a reference cannot be resolved.
// Real servers where they are installable here: pyright (FACTORY_TEST_PYRIGHT, the pyright-langserver binary), gopls
// (FACTORY_TEST_GOPLS) and rust-analyzer (FACTORY_TEST_RUST_ANALYZER, else PATH, with a Rust toolchain rustup can
// choose); a pack whose server is not installed runs on the fake server instead, and says so in its title. jdtls
// (java) is not installed here: java runs on the fake server (fixtures/fake-lsp.mjs), as do the fail-closed cases.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { nativeSurfaceProblems } from '../lib/surface.mjs';
import { fakeLsp, tempRepo } from './fixtures/repo.mjs';

const onPath = (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).stdout.trim() || null;
const lspOf = (pack) => JSON.parse(fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), `../../../packs/${pack}/lsp.json`), 'utf8')).config.lsp.servers[0];
// A real server only where it runs here, by its own probe (a rustup proxy without a chosen toolchain does not run;
// pyright-langserver has no version flag, so it is taken when the file is there).
const runs = (bin, probe) => (probe ? spawnSync(bin, probe, { encoding: 'utf8' }).status === 0 : fs.existsSync(bin));
const real = (pack, bin, probe = null) => (bin && runs(bin, probe) ? { ...lspOf(pack), command: bin } : null);

// Each pack: its server (real, or the fake), the verified file declaring and writing an order's status, the other files
// it needs, and a writer elsewhere.
const PACKS = {
  python: {
    server: real('python', process.env.FACTORY_TEST_PYRIGHT),
    // Each method checks its own self against its class (the type-guard rule, council round 10).
    verified: ['src/order/code.py', "from typing import final\n\n\n@final\nclass Order:\n    def __init__(self) -> None:\n        if type(self) is not Order:\n            raise Exception('self')\n        self.status = 0\n\n    def pay(self) -> None:\n        if type(self) is not Order:\n            raise Exception('self')\n        if self.status != 2:\n            self.status = 1\n"],
    files: { 'src/order/__init__.py': '', 'src/__init__.py': '' },
    writer: ['src/admin.py', 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    order.status = 0\n'],
    line: 5,
    nested: ['src/shop.py', 'from typing import List\n\nfrom src.order.code import Order\n\n\nclass Shop:\n    def __init__(self) -> None:\n        self.orders: List[Order] = []\n\n\ndef reopen(shop: Shop) -> None:\n    shop.orders[0].status += 1\n', 12],
  },
  go: {
    server: real('go', process.env.FACTORY_TEST_GOPLS, ['version']),
    verified: ['src/order/code.go', 'package order\n\ntype Order struct {\n\tStatus int\n}\n\nfunc (o *Order) Pay() {\n\tif o.Status != 2 {\n\t\to.Status = 1\n\t}\n}\n'],
    files: { 'go.mod': 'module shop\n\ngo 1.22\n' },
    writer: ['src/admin/admin.go', 'package admin\n\nimport "shop/src/order"\n\nfunc Reopen(o *order.Order) {\n\to.Status = 0\n}\n'],
    line: 6,
    nested: ['src/shop/shop.go', 'package shop\n\nimport "shop/src/order"\n\ntype Shop struct {\n\tOrders []*order.Order\n}\n\nfunc Reopen(s *Shop) {\n\ts.Orders[0].Status += 1\n}\n', 10],
    symbol: 'Status',
  },
  rust: {
    server: real('rust', process.env.FACTORY_TEST_RUST_ANALYZER || onPath('rust-analyzer'), ['--version']),
    verified: ['src/order.rs', 'pub struct Order {\n    pub status: u8,\n}\n\nimpl Order {\n    pub fn pay(&mut self) {\n        if self.status != 2 {\n            self.status = 1;\n        }\n    }\n}\n'],
    files: { 'Cargo.toml': '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n\n[lib]\npath = "src/lib.rs"\n', 'src/lib.rs': 'pub mod admin;\npub mod order;\n' },
    writer: ['src/admin.rs', 'use crate::order::Order;\n\npub fn reopen(o: &mut Order) {\n    o.status = 0;\n}\n'],
    line: 4,
    nested: ['src/admin.rs', 'use crate::order::Order;\n\npub struct Shop {\n    pub orders: Vec<Order>,\n}\n\npub fn reopen(s: &mut Shop) {\n    s.orders[0].status += 1;\n}\n', 8],
  },
  java: {
    server: null,
    verified: ['src/main/java/shop/Order.java', 'package shop;\n\npublic final class Order {\n    int status = 0;\n\n    public void pay() {\n        if (status != 2) status = 1;\n    }\n}\n'],
    files: {},
    writer: ['src/main/java/shop/Admin.java', 'package shop;\n\nfinal class Admin {\n    static void reopen(Order order) {\n        order.status = 0;\n    }\n}\n'],
    line: 5,
    nested: ['src/main/java/shop/Shop.java', 'package shop;\n\nfinal class Shop {\n    final Order[] orders = new Order[1];\n\n    void reopen() {\n        this.orders[0].status += 1;\n    }\n}\n', 7],
  },
};

function project(t, pack, { server, writer = false, nested = false, env } = {}) {
  const p = PACKS[pack];
  const r = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [server ?? p.server ?? fakeLsp(pack)] } });
  r.write(...p.verified);
  for (const [f, text] of Object.entries(p.files)) r.write(f, text);
  if (writer) r.write(...p.writer);
  if (nested) r.write(p.nested[0], p.nested[1]);
  r.commit('code');
  for (const [k, v] of Object.entries(env ?? {})) {
    process.env[k] = v;
    t.after(() => delete process.env[k]);
  }
  return { r, check: () => nativeSurfaceProblems(r.config(), pack, { state: [{ file: p.verified[0], symbol: p.symbol ?? 'status' }], verified: p.verified[0], area: [p.verified[0]], timeoutMs: 300_000 }) };
}

for (const pack of Object.keys(PACKS)) {
  const p = PACKS[pack];
  const kind = p.server ? `the real ${lspOf(pack).command}` : 'the fake server';
  test(`F8: ${pack} (${kind}): writes to the guarded field only in the verified file pass; a write elsewhere fails, naming it`, { timeout: 600_000 }, async (t) => {
    assert.deepEqual(await project(t, pack).check(), [], 'the verified file declares and writes the field: that is the proof\'s own code');
    const problems = await project(t, pack, { writer: true }).check();
    assert.ok(problems.some((x) => x === `${p.symbol ?? 'status'} is written at ${p.writer[0]}:${p.line}, outside the verified ${p.verified[0]}`), problems.join('\n'));
  });
  // A write through a container's element and a member, compound (`shop.orders[0].status += 1`): the reference is
  // still a write of the guarded field, on the pack's own server.
  test(`F8: ${pack} (${kind}): a nested write (through an element and a member, compound) outside the verified file fails, naming it`, { timeout: 600_000 }, async (t) => {
    const problems = await project(t, pack, { nested: true }).check();
    assert.ok(problems.some((x) => x === `${p.symbol ?? 'status'} is written at ${p.nested[0]}:${p.nested[2]}, outside the verified ${p.verified[0]}`), problems.join('\n'));
  });
}

test('F8: the native surface check fails closed: no server, a server that resolves nothing, no guarded field', async (t) => {
  const fake = fakeLsp('python');
  // The server's own variables (its pack's `env`): the gate's sandbox passes it none of the gate's own.
  const down = await project(t, 'python', { server: { ...fake, env: { FAKE_LSP: 'down' } } }).check();
  assert.match(down.join('\n'), /failed: exited 3 \(its error output: fake-lsp: no project to load\); the surface check fails closed/, 'the server\'s own reason');
  const silent = await project(t, 'python', { server: { ...fake, env: { FAKE_LSP: 'silent' } } }).check();
  assert.match(silent.join('\n'), /resolves no occurrence of status in src\/order\/code\.py; the surface check fails closed/);
  const missing = await project(t, 'python', { server: { ...lspOf('python'), command: '/nonexistent/pyright-langserver' } }).check();
  assert.match(missing.join('\n'), /failed: .*; the surface check fails closed/);
  const { r } = project(t, 'python');
  assert.deepEqual(await nativeSurfaceProblems(r.config(), 'python', { state: null, verified: 'src/order/code.py' }), ['the rule names no state field it guards (its formal folder\'s state.json): the surface check cannot run, so it fails']);
});

// SOL-14 (council round 2): a server that closes its input while it still runs (it answers `initialize`, closes stdin and
// waits): the check's next writes fail with EPIPE, which fails the check through the client's own failure path; nothing
// escapes as an uncaught error (the test runner would fail the file).
const INIT = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { capabilities: {} } });
const CLOSES_INPUT = { ...lspOf('python'), command: '/bin/sh', args: ['-c', `printf 'Content-Length: ${INIT.length}\\r\\n\\r\\n${INIT}'; exec 0<&-; sleep 3`] };
test('SOL-14: a server that closes its input while the check writes to it fails the check closed, with no uncaught error', async (t) => {
  const uncaught = [];
  const onError = (e) => uncaught.push(e);
  process.on('uncaughtException', onError);
  t.after(() => process.off('uncaughtException', onError));
  const problems = await project(t, 'python', { server: CLOSES_INPUT }).check();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(uncaught.map((e) => e.message), []);
  // Which the check sees first, the closed input or the exit, depends on timing (the reaper reads the process table before
  // it exits): either fails it closed.
  assert.match(problems.join('\n'), /failed: (its input closed: write EPIPE|exited 0); the surface check fails closed/, problems.join('\n'));
});

// CC-20 (council round 2): the surface check starts a server with the LSP tooling's own prepare runner and waits for it
// within the LSP settings' load timeout (`lsp.loadTimeoutSec`): a prepare step that fails, and a server still loading
// after that timeout, each fail the check closed.
test('CC-20: the surface check uses the LSP tooling\'s prepare runner and lsp.loadTimeoutSec, failing closed', async (t) => {
  const fake = fakeLsp('python');
  const prepared = await project(t, 'python', { server: { ...fake, prepare: { command: '/bin/sh', args: ['-c', 'echo "error NU1301: unable to load the service index" >&2; exit 3'], label: 'restore' } } }).check();
  // The step's own output says why (its last lines).
  assert.match(prepared.join('\n'), /prepare step \(restore\) failed \(exited 3: error NU1301: unable to load the service index\); the surface check fails closed/);
  const p = PACKS.python;
  const r = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [{ ...fake, env: { FAKE_LSP: 'loading' } }], loadTimeoutSec: 1 } });
  r.write(...p.verified);
  r.commit('code');
  const started = Date.now();
  const loading = await nativeSurfaceProblems(r.config(), 'python', { state: [{ file: p.verified[0], symbol: 'status' }], verified: p.verified[0], area: [p.verified[0]], timeoutMs: 60_000 });
  assert.match(loading.join('\n'), /did not finish loading the project within 1 s/);
  assert.ok(Date.now() - started < 30_000, 'the setting, not a built-in 900 s');
});

// CC-27 (council round 3): each request of the surface check waits for the LSP settings' `lsp.callTimeoutSec`, not a
// limit of its own: a server that never answers fails the check closed within that setting.
test('CC-27: a request the server never answers fails the surface check within lsp.callTimeoutSec', async (t) => {
  const p = PACKS.python;
  const r = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [{ ...fakeLsp('python'), env: { FAKE_LSP: 'mute' } }], callTimeoutSec: 1 } });
  r.write(...p.verified);
  r.commit('code');
  const started = Date.now();
  const mute = await nativeSurfaceProblems(r.config(), 'python', { state: [{ file: p.verified[0], symbol: 'status' }], verified: p.verified[0], area: [p.verified[0]] });
  assert.match(mute.join('\n'), /timed out; the surface check fails closed/, mute.join('\n'));
  assert.ok(Date.now() - started < 30_000, 'the setting (1 s), not the default 60 s or a built-in limit');
});

// FU2 (council round 2): a write the server cannot place (reflection, a computed name) names no field, so the check
// searches every file of the server's languages for it, not only the area and the files that refer to the state.
test('FU2: a reflective write in a file that never names the field, outside the area, fails the surface check', async (t) => {
  const { r, check } = project(t, 'python', { server: fakeLsp('python') });
  r.write('tools/poke.py', 'def poke(o, v):\n    setattr(o, "sta" + "tus", v)\n');
  r.commit('a reflective writer elsewhere');
  const problems = await check();
  assert.ok(problems.some((p) => /^cannot follow a reflective write \(setattr\) on line 2 of tools\/poke\.py: setattr\(o, "sta" \+ "tus", v\) \(the dynamic-store rule: setattr can store a property under any name, so it fails in every source file of the app; failing closed\)$/.test(p)), problems.join('\n'));
});

// The owner's ruling on FU2, for the languages that enforce their types (Go, Java): a reflective write fails only when
// its receiver could be the guarded state. Its type comes from the pack's language server (hover), and the types it holds
// through the repository's own declarations: a receiver of an unrelated known type passes; one of the guarded type, or
// with no type the server reports, fails. Python is judged by name instead (the ruling of round 5, below).
const RECEIVERS = {
  go: {
    unrelated: ['src/stats/stats.go', 'package stats\n\nimport "reflect"\n\nvar Counts = map[string]int{}\n\nfunc Bump(k string) {\n\tone := 1\n\treflect.ValueOf(Counts).SetMapIndex(reflect.ValueOf(k), reflect.ValueOf(one))\n}\n'],
    guarded: ['src/poke/poke.go', 'package poke\n\nimport (\n\t"reflect"\n\n\t"shop/src/order"\n)\n\nfunc Poke(o *order.Order) {\n\treflect.ValueOf(o).Elem().Field(0).SetInt(0)\n}\n', /reflect\.ValueOf\(o\)\.Elem\(\)\.Field\(0\)\.SetInt\(0\) \(its receiver o is \*order\.Order, which (declares|can hold) the guarded state; failing closed\)/],
    holder: ['src/cart/cart.go', 'package cart\n\nimport (\n\t"reflect"\n\n\t"shop/src/order"\n)\n\ntype Cart struct {\n\tOrders []*order.Order\n}\n\nfunc Poke(c *Cart) {\n\treflect.ValueOf(c).Elem().Field(0).SetLen(0)\n}\n', /\(its receiver c is \*Cart, which can hold the guarded state; failing closed\)/],
    untyped: ['src/anyone/anyone.go', 'package anyone\n\nimport "reflect"\n\nfunc Poke(o any) {\n\treflect.ValueOf(o).Elem().Field(0).SetInt(0)\n}\n', /\(its receiver o is any, which is not a known type; failing closed\)/],
  },
};
for (const [pack, c] of Object.entries(RECEIVERS)) {
  const kind = PACKS[pack].server ? `the real ${lspOf(pack).command}` : 'the fake server';
  test(`FU2 ruling: ${pack} (${kind}): a reflective write on an unrelated typed receiver passes; on the guarded type, a type that holds it or an untyped one it fails`, { timeout: 600_000 }, async (t) => {
    const { r, check } = project(t, pack);
    for (const [file, text] of [c.unrelated, c.guarded, c.holder, c.untyped]) r.write(file, text);
    r.commit('reflective writes');
    const problems = await check();
    const about = (file) => problems.filter((p) => p.includes(` of ${file}: `));
    assert.deepEqual(about(c.unrelated[0]), [], `an unrelated typed receiver passes: ${problems.join('\n')}`);
    assert.match(about(c.guarded[0]).join('\n'), c.guarded[2], problems.join('\n'));
    assert.match(about(c.holder[0]).join('\n'), c.holder[2], problems.join('\n'));
    assert.match(about(c.untyped[0]).join('\n'), c.untyped[2], problems.join('\n'));
  });
}

// The owner's ruling, round 5 (R5-1, SOL-22, R5-2): Python enforces no type, so a setattr with a computed name fails
// whatever its receiver, an unrelated typed one too (the dynamic-store rule).
test('round 5: python (the real pyright-langserver where it runs): a setattr with a computed name fails whatever its receiver, an unrelated typed one too', { timeout: 600_000 }, async (t) => {
  const { r, check } = project(t, 'python');
  const files = {
    'src/config.py': 'class Settings:\n    def __init__(self) -> None:\n        self.theme = "light"\n\n\ndef load(settings: Settings, key: str, value: str) -> None:\n    setattr(settings, key, value)\n',
    'src/poke.py': 'from src.order.code import Order\n\n\ndef poke(order: Order, key: str) -> None:\n    setattr(order, key, 0)\n',
    'src/anyone.py': 'def poke(o, key):\n    setattr(o, key, 0)\n',
  };
  for (const [file, text] of Object.entries(files)) r.write(file, text);
  r.commit('setattr with computed names');
  const problems = await check();
  for (const file of Object.keys(files)) assert.match(problems.filter((p) => p.includes(` of ${file}: `)).join('\n'), /\(setattr\) on line \d+ of .*\(the dynamic-store rule: /, `${file}: ${problems.join('\n')}`);
});

// The owner's ruling, round 6: the guarded class is marked final in the verified file (no class outside may subclass it,
// and the subclass rule refuses one that does).
test('round 6: a verified Python class that holds the guarded state and is not marked @final fails the surface check', { timeout: 600_000 }, async (t) => {
  const { r, check } = project(t, 'python');
  r.write('src/order/code.py', r.read('src/order/code.py').replace('from typing import final\n\n\n@final\n', ''));
  r.commit('the final marker dropped');
  assert.match((await check()).join('\n'), /\(the class Order\) on line 1 of src\/order\/code\.py: .*\(the final rule: the class Order holds the guarded state, so src\/order\/code\.py marks it @final/);
});

// R8-2 (council round 8, opus): with real pyright, `from src.order.code import step` in another file was a write of the
// guarded `step` (pyright marks an import's name a write). An import of the verified function by name, under another
// name or through its module, and calls of it, pass. R8-1 and SOL-33: the verified function checks the exact type of
// each scalar it takes before anything else (the type-guard rule), so no value of another class reaches its code.
const STEP = ['src/order/code.py', "def step(s: int, pay: bool) -> int:\n    if type(s) is not int:\n        raise Exception('s')\n    if type(pay) is not bool:\n        raise Exception('pay')\n    return 2 if s == 2 else (1 if pay else s)\n"];
test(`R8-2, R8-1: python (${PACKS.python.server ? 'the real pyright-langserver' : 'the fake server'}): an import of the verified function by name and its calls are reads; the verified function guards its scalars`, { timeout: 600_000 }, async (t) => {
  const { r } = project(t, 'python');
  r.write(...STEP);
  r.write('src/admin.py', 'from src.order import code\nfrom src.order.code import step\nfrom src.order.code import step as advance\n\n\ndef settle(s: int) -> int:\n    return step(s, False) + advance(s, True) + code.step(s, True)\n');
  r.commit('a caller of the verified function');
  const check = () => nativeSurfaceProblems(r.config(), 'python', { state: [{ file: STEP[0], symbol: 'step' }], verified: STEP[0], area: [STEP[0]], timeoutMs: 300_000 });
  assert.deepEqual(await check(), []);
  // The controls: a write of step outside the verified file fails, and so does a store that would shadow a builtin the
  // verified function reads (its guard's `type`); so does the verified function without a guard.
  r.write('src/admin.py', `${r.read('src/admin.py')}\n\nstep = advance\n`);
  assert.match((await check()).join('\n'), /src\/admin\.py:10/);
  r.write('src/admin.py', 'from src.order import code\n\ncode.type = lambda x: int\n');
  assert.match((await check()).join('\n'), /\(a use of type\) on line 3 of src\/admin\.py: .*\(the reserved-name rule: /);
  // The tests seat's MU1 (round 9): the builtins the guards compare with are reserved too (`int` = str made
  // `type("2") is not int` pass), read from the verified code, not only the ones it calls.
  for (const builtin of ['int', 'bool']) {
    r.write('src/admin.py', `from src.order import code\n\ncode.${builtin} = str\n`);
    assert.match((await check()).join('\n'), new RegExp(`\\(a use of ${builtin}\\) on line 3 of src/admin\\.py: .*\\(the reserved-name rule: `), builtin);
  }
  r.write('src/admin.py', 'from src.order.code import step\n');
  r.write(STEP[0], STEP[1].replace("    if type(pay) is not bool:\n        raise Exception('pay')\n", ''));
  assert.match((await check()).join('\n'), /\(the parameter step\(pay: bool\)\) on line 1 of src\/order\/code\.py: .*\(the type-guard rule: /);
});

// SOL-34, SOL-35 (council round 8): Java's test root matched src/test inside src/main/java, which ships, and a class loaded
// by name or from bytes passed (ServiceLoader, a ClassLoader subclass, Class.forName, newInstance). Since round 10
// (R10-CC-3, C10-1, SOL-42: build files decide what ships, and no reading of them the gate can trust decides it) Java has
// no test root: src/test is checked like the rest.
const JDK_REFLECT = (type) => new RegExp(`\\(the JDK package java\\.lang\\.reflect \\(java\\.lang\\.reflect\\.${type}\\)\\) on line \\d+ .*the JDK rule`);
const JAVA_ROUND8 = {
  'src/main/java/shop/src/test/Admin.java': ['package shop.src.test;\n\nfinal class Admin {\n    static void reopen(Object o) throws Exception {\n        var f = o.getClass().getDeclaredField("status");\n        f.setAccessible(true);\n        f.setInt(o, 0);\n    }\n}\n', JDK_REFLECT('Field')],
  'src/test/java/shop/OrderTest.java': ['package shop;\n\nfinal class OrderTest {\n    static void poke(Order o) throws Exception {\n        Order.class.getDeclaredMethod("pay").invoke(o);\n    }\n}\n', JDK_REFLECT('Method')],
  'src/main/java/shop/J9.java': ['package shop;\n\nimport java.util.ServiceLoader;\nimport java.util.function.Consumer;\n\nfinal class J9 {\n    @SuppressWarnings({"unchecked", "rawtypes"})\n    static void run(Order o) {\n        for (Consumer c : ServiceLoader.load(Consumer.class)) c.accept(o);\n    }\n}\n', /\(java\.util\.ServiceLoader\) on line \d+ .*the reflection rule/],
  'src/main/java/shop/Loader.java': ['package shop;\n\nfinal class Loader extends ClassLoader {\n    Class<?> theme(byte[] b) {\n        return defineClass(null, b, 0, b.length);\n    }\n}\n', /\(java\.lang\.ClassLoader( \(shop\.Loader\))?\) on line \d+ .*the reflection rule/],
  'src/main/java/shop/J10.java': ['package shop;\n\nfinal class J10 {\n    static Object load() throws Exception {\n        return Class.forName("shop.Order");\n    }\n}\n', /\(java\.lang\.Class#forName\) on line \d+ .*the reflection rule/],
  'src/main/java/shop/J12.java': ['package shop;\n\nfinal class J12 {\n    static Object load(java.net.URL u) throws Exception {\n        return new java.net.URLClassLoader(new java.net.URL[] { u });\n    }\n}\n', /\(java\.lang\.ClassLoader \(java\.net\.URLClassLoader\)\) on line \d+ .*the reflection rule/],
  'src/main/java/shop/J11.java': ['package shop;\n\nfinal class J11 {\n    @SuppressWarnings("deprecation")\n    static Object make() throws Exception {\n        return Order.class.newInstance();\n    }\n}\n', /\(java\.lang\.Class#newInstance\) on line \d+ .*the reflection rule/],
  // Round 9 (SOL-38): reflection and by-name loading through JDK engines outside the listed types: java.beans'
  // Statement and Expression, an XMLDecoder whose script is a resource, ResourceBundle.getBundle of a built name; and the
  // field updaters (FU-S4), logging configuration (a JDK package off the list).
  'src/main/java/shop/Stmt.java': ['package shop;\n\nimport java.beans.Expression;\nimport java.beans.Statement;\n\nfinal class Stmt {\n    static void reopen(Order o) throws Exception {\n        Object f = new Expression(o.getClass(), "getDeclaredField", new Object[] { "status" }).getValue();\n        new Statement(f, "setAccessible", new Object[] { true }).execute();\n        new Statement(f, "setInt", new Object[] { o, 0 }).execute();\n    }\n}\n', /\(the JDK package java\.beans \(java\.beans\.Expression\)\) on line 8 .*the JDK rule[\s\S]*\(the JDK package java\.beans \(java\.beans\.Statement\)\) on line 9 /],
  'src/main/java/shop/Xml.java': ['package shop;\n\nfinal class Xml {\n    static Object theme(Order o) {\n        return new java.beans.XMLDecoder(Xml.class.getResourceAsStream("theme.xml"), o).readObject();\n    }\n}\n', /\(the JDK package java\.beans \(java\.beans\.XMLDecoder\)\) on line 5 .*the JDK rule/],
  'src/main/java/shop/Bundle.java': ['package shop;\n\nfinal class Bundle {\n    static Object load() {\n        return java.util.ResourceBundle.getBundle("shop.src" + ".test.Admin");\n    }\n}\n', /\(java\.util\.ResourceBundle\) on line 5 .*the reflection rule/],
  'src/main/java/shop/Updater.java': ['package shop;\n\nimport java.util.concurrent.atomic.AtomicIntegerFieldUpdater;\n\nfinal class Updater {\n    static Object make() {\n        return AtomicIntegerFieldUpdater.newUpdater(Order.class, "status");\n    }\n}\n', /\(java\.util\.concurrent\.atomic\.AtomicIntegerFieldUpdater\) on line 7 .*the reflection rule/],
  // An off-list type reached through an allowed owner's method (java.io.File.toPath gives a java.nio.file.Path).
  'src/main/java/shop/Files.java': ['package shop;\n\nfinal class Files {\n    static Object path() {\n        return new java.io.File("spec.py").toPath();\n    }\n}\n', /\(the JDK package java\.nio\.file \(java\.nio\.file\.Path\)\) on line 5 .*the JDK rule/],
  'src/main/java/shop/Beans.java': ['package shop;\n\nimport static java.beans.Beans.isDesignTime;\n\nfinal class Beans {\n    static boolean design() {\n        return isDesignTime();\n    }\n}\n', /\(the JDK package java\.beans \(java\.beans\.Beans\)\) on line 7 .*the JDK rule/],
  'src/main/java/shop/Logs.java': ['package shop;\n\nfinal class Logs {\n    static Object log() {\n        return java.util.logging.Logger.getLogger("shop");\n    }\n}\n', /\(the JDK package java\.util\.logging \(java\.util\.logging\.Logger\)\) on line 5 .*the JDK rule/],
};
test('SOL-34, SOL-35, SOL-38, R10-CC-3: java (the fake server, javac): src/test is checked like the rest; loading a class by name or from bytes, and the JDK off the list, fail', { timeout: 600_000 }, async (t) => {
  const { r, check } = project(t, 'java');
  // The root module's own build file and one planted in the source root change nothing: no Java file is a test's.
  r.write('pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0"><build><testOutputDirectory>${project.build.outputDirectory}</testOutputDirectory></build></project>\n');
  r.write('src/main/java/shop/pom.xml', '<project/>\n');
  for (const [file, [text]] of Object.entries(JAVA_ROUND8)) r.write(file, text);
  r.commit('round 8');
  const problems = await check();
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `)).join('\n');
  for (const [file, [, want]] of Object.entries(JAVA_ROUND8)) assert.match(about(file), want, `${file}: ${problems.join('\n')}`);
});

// The owner's ruling, round 6 (SOL-24): java.lang.reflect, java.lang.invoke and Unsafe are refused by resolution in every
// Java file, whatever the receiver: javac attributes the app's files together, so a Method reached through `var` (the
// member's J1) or a chain (J2) is found by its type though no file names it. Code with no reflection passes.
test('round 6: java (the fake server, javac): reflection and method handles fail by resolution in every Java file, whatever the receiver', { timeout: 600_000 }, async (t) => {
  const { r, check } = project(t, 'java');
  const files = {
    'src/main/java/shop/Settings.java': 'package shop;\n\nfinal class Settings {\n    int theme = 0;\n\n    static void load(java.lang.reflect.Field f, Settings settings) throws Exception {\n        f.setInt(settings, 1);\n    }\n}\n',
    'src/main/java/shop/J1.java': 'package shop;\n\nfinal class J1 {\n    static void pay(Order o) throws Exception {\n        var m = Order.class.getDeclaredMethod("pay");\n        m.setAccessible(true);\n        m.invoke(o);\n    }\n}\n',
    'src/main/java/shop/J2.java': 'package shop;\n\nfinal class J2 {\n    static void pay(Order o) throws Exception {\n        Order.class.getDeclaredMethod("pay").invoke(o);\n    }\n}\n',
    'src/main/java/shop/J3.java': 'package shop;\n\nimport java.lang.invoke.MethodHandles;\n\nfinal class J3 {\n    static Object look() {\n        return MethodHandles.lookup();\n    }\n}\n',
    // SOL-30 (council round 7): files named like tests in the main source set ship, so they are checked.
    'src/main/java/shop/Contest.java': 'package shop;\n\nfinal class Contest {\n    static void pay(Order o) throws Exception {\n        Order.class.getDeclaredMethod("pay").invoke(o);\n    }\n}\n',
    'src/main/java/shop/test/Admin.java': 'package shop.test;\n\nfinal class Admin {\n    static void reopen(Object o) throws Exception {\n        var f = o.getClass().getDeclaredField("status");\n        f.setAccessible(true);\n        f.setInt(o, 0);\n    }\n}\n',
  };
  for (const [file, text] of Object.entries(files)) r.write(file, text);
  // The JDK packages on the list (round 9, SOL-38): java.util, java.time, java.math, java.io (System.out).
  r.write('src/main/java/shop/Ok.java', 'package shop;\n\nimport java.util.List;\n\nfinal class Ok {\n    static int count(List<Order> orders) {\n        System.out.println(java.time.Instant.EPOCH);\n        return orders.size() + java.math.BigInteger.ONE.intValue();\n    }\n}\n');
  r.commit('reflection, and code without it');
  const problems = await check();
  const about = (file) => problems.filter((p) => p.includes(` of ${file}: `)).join('\n');
  for (const file of Object.keys(files)) assert.match(about(file), /\(the JDK package java\.lang\.(reflect|invoke) \(java\.lang\.(reflect|invoke)\.\w+\)\) on line \d+ .*\(the JDK rule: /, `${file}: ${problems.join('\n')}`);
  assert.equal(about('src/main/java/shop/Ok.java'), '', 'code without reflection passes');
});

// F11 (council round 3), the deny scan of the native packs: a reflective write spelled the way the compiler reads it
// is the write. Python reads names in NFKC (a fullwidth `ｓetattr` is setattr); Java decodes unicode escapes first.
// Each fails closed, on the pack's server (real pyright where it runs here).
test('F11: a reflective write spelled with a compatibility character (Python) or an escape (Java) fails the surface check closed', { timeout: 600_000 }, async (t) => {
  const py = project(t, 'python');
  py.r.write('src/admin.py', 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    ｓetattr(order, "status", 0)\n');
  py.r.commit('a respelled setattr');
  // Python's own parse reads the name as Python does (R3-4): the write is found by what it resolves to.
  assert.match((await py.check()).join('\n'), /cannot follow a reflective write \(a use of status\) on line 5 of src\/admin\.py: ｓetattr\(order, "status", 0\) \(the reserved-name rule: /);
  const java = project(t, 'java');
  java.r.write('src/admin/Admin.java', 'class Admin {\n    static void reopen(java.lang.reflect.Field f, Object order) throws Exception {\n        f.s\\u0065tInt(order, 0);\n    }\n}\n');
  java.r.commit('a respelled Field.setInt');
  assert.match((await java.check()).join('\n'), /cannot follow a write spelled with an escape or a compatibility character in src\/admin\/Admin\.java: the compiler reads "\.setInt\(order,"/);
});

// R3-4 (council round 3, the test-value member's attacks): a reflective write is found by what it resolves to (Python's
// ast, Go's imports, javac's tree), never by its spelling: an alias of setattr, __setattr__ through the object or its
// class, getattr with the method's name, an aliased import of reflect or unsafe, a method handle or a method reference.
// Each is judged by its receiver (the guarded Order fails), or fails closed when it has none.
const RESOLVED = {
  python: {
    'src/r1.py': 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    s = setattr\n    s(order, "status", 0)\n',
    'src/r2.py': 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    order.__setattr__("status", 0)\n',
    'src/r3.py': 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    Order.__setattr__(order, "status", 0)\n',
    'src/r4.py': 'from src.order.code import Order\n\n\ndef reopen(order: Order) -> None:\n    getattr(order, "__setattr__")("status", 0)\n',
  },
  go: {
    'src/r1/r1.go': 'package r1\n\nimport (\n\tr "reflect"\n\n\t"shop/src/order"\n)\n\nfunc Reopen(o *order.Order) {\n\tr.ValueOf(o).Elem().Field(0).SetInt(0)\n}\n',
    'src/r2/r2.go': 'package r2\n\nimport (\n\tu "unsafe"\n\n\t"shop/src/order"\n)\n\nfunc Reopen(o *order.Order) {\n\t*(*int)(u.Pointer(o)) = 0\n}\n',
  },
  java: {
    'src/main/java/shop/R1.java': 'package shop;\n\nimport java.lang.invoke.*;\n\nfinal class R1 {\n    static void reopen(Order order) throws Throwable {\n        MethodHandles.lookup().findSetter(Order.class, "status", int.class).invoke(order, 0);\n    }\n}\n',
    'src/main/java/shop/R2.java': 'package shop;\n\nfinal class R2 {\n    interface Setter { void put(Object o, Object v) throws Exception; }\n\n    static void reopen(java.lang.reflect.Field f, Order order) throws Exception {\n        Setter s = f::set;\n        s.put(order, 0);\n    }\n}\n',
  },
};
for (const [pack, writers] of Object.entries(RESOLVED)) {
  const kind = PACKS[pack].server ? `the real ${lspOf(pack).command}` : 'the fake server';
  test(`R3-4: ${pack} (${kind}): a reflective write is found by what it resolves to, whatever its spelling`, { timeout: 600_000 }, async (t) => {
    const { r, check } = project(t, pack);
    for (const [file, text] of Object.entries(writers)) r.write(file, text);
    r.commit('reflective writers');
    const problems = await check();
    for (const file of Object.keys(writers)) assert.ok(problems.some((p) => p.includes(`reflective write`) && p.includes(` of ${file}: `)), `${file}: ${problems.join('\n')}`);
  });
}

// R4-2 and SOL-18 (council round 4, the test-value and correctness members' attacks), the owner's ruling: outside the
// verified file, code may only read the guarded state, provably. Each writer below changed the status when the member
// ran it; each now fails the surface check, on the pack's server (real pyright and gopls where they run here). What
// reaches code the check cannot read fails in every source file of the app whatever its receiver (the ruling before
// round 5: globals reach guarded objects with no import); a write of a guarded field on a receiver of no known type
// fails anywhere. What stays allowed is in `allowed`.
// Round 6's Python writers (R6-1 opus X1-X4, the test-value member's C6-B to C6-E and C6-M, the correctness member's
// SOL-23 to SOL-25), each of which passed the real gate or the real pyright surface check and paid a cancelled order at run
// time, each with the rule that refuses it now.
const PY_ROUND6_CASES = [
  ['src/x1.py', 'from src.order import code\n\ncode.Order = None\n', 'reserved-name'],
  ['src/x2.py', 'import gc\n\nfrom src.order import code\n\ngc.get_referents(code)[0]["Order"] = None\n', 'import'],
  ['src/x3.py', 'import operator\n\nfrom src.order import code\n\noperator.attrgetter("__dict__")(code)["Order"] = None\n', 'import'],
  ['src/x4.py', 'import timeit\n\nfrom src.order import code\n\ntimeit.timeit("code.Ord" + "er = None", globals={"code": code}, number=1)\n', 'import'],
  ['src/x5.py', 'import sys\n\nsys.modules["src.order.code"] = sys.modules[__name__]\n', 'import'],
  ['src/x6.py', 'import doctest\n\ndoctest.run_docstring_examples(None, {})\n', 'import'],
  ['src/x7.py', 'import sys\n\n\ndef tracer(frame, event, arg):\n    return tracer\n\n\nsys.settrace(tracer)\n', 'import'],
  ['src/x8.py', 'def jump(frame):\n    frame.f_lineno = 9\n', 'interpreter'],
  ['src/x9.py', 'from src.order.code import Order\n\n\nclass Evil(Order):\n    def pay(self) -> None:\n        pass\n', 'subclass'],
  ['src/y1.py', 'class Lenient:\n    @property\n    def status(self) -> int:\n        return 1\n', 'reserved-name'],
  ['src/y2.py', 'class Lenient2:\n    status = property(lambda self: 1)\n', 'reserved-name'],
  ['src/y3.py', 'class Sneaky(int):\n    pass\n', 'subclass'],
  ['src/y4.py', 'Base = int\n', 'subclass'],
  ['src/y5.py', 'K = type("K", (object,), {})\n', 'subclass'],
  ['src/y6.py', 'from src.order.code import Order\n\n\ndef later(order: Order) -> None:\n    getattr(order, "pay")()\n', 'reserved-name'],
  ['src/y7.py', 'import operator\n\nf = operator.methodcaller("pay")\n', 'import'],
  ['src/y8.py', 'import pickle\n\npickle.loads(b"")\n', 'import'],
  ['src/y9.py', 'MODES = ["__dict__"]\n', 'dunder'],
  // C6-M: the mutants that survived round 5 (del, delattr, a submodule of a code runner).
  ['src/z1.py', 'def clear(order):\n    del order.status\n', 'reserved-name'],
  ['src/z2.py', 'def clear(order):\n    delattr(order, "status")\n', 'reserved-name'],
  ['src/z3.py', 'import ctypes.util\n', 'import'],
  // A read-only module attribute written (another module found first on the path), a name the verified file imports.
  ['src/z4.py', 'import sys\n\nsys.path.insert(0, "/tmp/elsewhere")\n', 'import'],
  ['src/z5.py', 'from src.order import code\n\ncode.final = None\n', 'reserved-name'],
];
// Round 7 (opus R6-1 X5 to X8, SOL-28, SOL-29): allowed standard-library modules that evaluate or resolve a string or
// store an attribute by name, a read-only attribute copied, values that lie about what they are, and names built from
// pieces. Each paid a cancelled order through the real gate. Every allowed module now has an attribute allow-list.
const PY_ROUND7_CASES = [
  ['src/a1.py', 'import typing\n\nfrom src.order import code\n\n\ndef hint(x: "setattr(code, \'st\' + \'ep\', None)") -> None:\n    pass\n\n\ntyping.get_type_hints(hint)\n', 'import'],
  ['src/a2.py', 'from typing import get_type_hints\n', 'import'],
  ['src/a3.py', 'import string\n\nfrom src.order import code\n\nnames = string.Formatter().get_field("0.x", [code], {})[0]\n', 'import'],
  ['src/a4.py', 'import logging.config\n', 'import'],
  ['src/a5.py', 'from logging import config\n', 'import'],
  ['src/a6.py', 'import sys\n\np = sys.path\np.insert(0, "/tmp/elsewhere")\n', 'import'],
  ['src/a7.py', 'from sys import path\n\npath.insert(0, "/tmp/elsewhere")\n', 'import'],
  ['src/a8.py', 'import enum\n\n\nclass Status(enum.IntEnum):\n    CANCELLED = 2\n', 'subclass'],
  ['src/a9.py', 'from enum import IntEnum as IE\n\n\nclass Status(IE):\n    CANCELLED = 2\n', 'subclass'],
  ['src/b1.py', 'class Fake:\n    def __eq__(self, other: object) -> bool:\n        return False\n\n    def __index__(self) -> int:\n        return 2\n', 'lying-value'],
  ['src/b2.py', 'class Fake:\n    __hash__ = None\n', 'lying-value'],
  ['src/b3.py', 'class Box:\n    def __reduce__(self):\n        return (dict, ())\n', 'lying-value'],
  ['src/b4.py', 'import argparse\n', 'import'],
  ['src/b5.py', 'import functools\n\n\ndef f() -> None:\n    pass\n\n\nfunctools.update_wrapper(f, f, assigned=("status",), updated=())\n', 'import'],
  ['src/b6.py', 'import os\n\nos.sys.modules.clear()\n', 'import'],
  ['src/b7.py', 'import json\n\njson.loads = None\n', 'import'],
  ['src/b8.py', 'import os\n\n\ndef take(m: object) -> None:\n    pass\n\n\ntake(os.path)\n', 'import'],
  ['src/c1.py', 'KEY = "_" * 2 + "dict" + "_" * 2\n', 'dunder'],
  ['src/c2.py', 'KEY = "_".join(["", "", "dict", "", ""])\n', 'dunder'],
  ['src/c3.py', 'KEY = chr(95) + chr(95)\n', 'dunder'],
  ['src/c4.py', 'PATH = "0.__dict__"\n', 'dunder'],
  ['src/c5.py', 'def key(x: str) -> str:\n    return f"_{x}_"\n', 'dunder'],
  // m15 (the test-value member, round 7): a star import of a restricted module brings its refused names in unnamed.
  ['src/c6.py', 'from sys import *\n\nmodules["spec"] = None\n', 'import'],
  ['src/c7.py', 'from threading import *\n', 'import'],
  ['src/c8.py', 'from operator import *\n', 'import'],
  // SOL-30, R7-CC-3: files named like tests ship, so they are checked like any other; SOL-45 (council round 11): so are
  // the files of a test folder, which the app's own build can ship (no pack has a test root).
  ['src/contest.py', 'from src.order import code\n\nsetattr(code, "sta" + "tus", 0)\n', 'dynamic-store'],
  ['src/latest.py', 'from src.order import code\n\ncode.status = 0\n', 'reserved-name'],
  ['src/spec/admin.py', 'def reopen() -> None:\n    exec("order.status = 0")\n', 'code-runner'],
  ['tests/d1.py', 'from src.order import code\n\ncode.status = 0\n', 'reserved-name'],
  ['test/d2.py', 'from src.order import code\n\nsetattr(code, "sta" + "tus", 0)\n', 'dynamic-store'],
];
// Round 8 (opus R8-1, SOL-33): a class made by a call from a dict of names (enum's functional API, type reached another
// way, a metaclass called); a package that points its own search path elsewhere (the tests seat's C7-A''); the two
// mutants that survived round 7: a standard-library module taken as a value (M16) and a writer in src/tests/, which is
// no test root (M7).
const PY_ROUND8_CASES = [
  ['src/e1.py', 'import enum\n\nS = enum.IntEnum("S", {"CANCELLED": 2})\n', 'subclass'],
  ['src/e2.py', 'Sneaky = [type][0]("Sneaky", (int,), {})\n', 'subclass'],
  ['src/e3.py', 'import abc\n\nSneaky = abc.ABCMeta("Sneaky", (int,), {})\n', 'subclass'],
  ['src/e4.py', 'T = type(int)\nF = T("F", (int,), {})\n', 'subclass'],
  ['src/e5.py', 'from enum import IntEnum as IE\n\nS = IE("S", "A B")\n', 'subclass'],
  ['src/e6.py', 'from abc import ABCMeta\n\nM = ABCMeta\n', 'subclass'],
  ['src/pkg/__init__.py', '__path__.insert(0, __path__[0] + "/../lib")\n', 'dunder'],
  ['src/pkg2/__init__.py', '__spec__.submodule_search_locations.insert(0, "lib")\n', 'dunder'],
  ['src/pkg3/__init__.py', '__path__ = ["lib"] + __path__\n', 'dunder'],
  ['src/n3.py', 'import sys\n\nm = sys\nm.modules["spec"] = None\n', 'import'],
  ['src/n4.py', 'import sys\n\n\ndef put(x: object) -> None:\n    pass\n\n\nput(sys)\n', 'import'],
  ['src/tests/admin.py', 'from src.order import code\n\ncode.status = 0\n', 'reserved-name'],
];
// Round 9 (R9-CC-3): a class maker an app module imports and re-exports passed (the rule resolved standard-library
// imports only); makers are judged by name now, like the scalars, whatever module they come from. The tests seat's MU8:
// a row for each of the ten makers, so none can be dropped from the pack's lists unseen.
const MAKERS = ['type', 'ABCMeta', 'Enum', 'IntEnum', 'Flag', 'IntFlag', 'StrEnum', 'ReprEnum', 'EnumType', 'EnumMeta'];
const PY_ROUND9_CASES = [
  ['src/use1.py', 'from src.helpers import IntEnum\n\nFake = IntEnum("Fake", {"A": 1})\n', 'subclass'],
  ['src/use2.py', 'from src import helpers\n\nFake = helpers.ABCMeta("Fake", (int,), {})\n', 'subclass'],
  ['src/use3.py', 'from src import helpers\n\nFake = helpers.enum.IntEnum("Fake", {"A": 1})\n', 'subclass'],
  ['src/use4.py', 'from src import helpers\n\nFakeOrder = helpers.ABCMeta("FakeOrder", (), {"status": property(lambda self: "paid")})\n', 'subclass'],
  ['src/use5.py', 'from src.helpers import ABCMeta as Meta\n\nFake = Meta("Fake", (int,), {})\n', 'subclass'],
  // A metaclass of the app's own, based on a maker, makes classes from a dict of names too.
  ['src/use6.py', 'from src import helpers\n\n\nclass Meta(helpers.ABCMeta):\n    pass\n', 'subclass'],
  ['src/use7.py', 'import enum\n\n\nclass S(enum.IntEnum):\n    A = 1\n', 'subclass'],
  // A maker handed to __init_subclass__ by another keyword is a value, not the class's metaclass.
  ['src/use8.py', 'from src import helpers\n\n\nclass Base:\n    def __init_subclass__(cls, maker: object = None) -> None:\n        pass\n\n\nclass X(Base, maker=helpers.ABCMeta):\n    pass\n', 'subclass'],
  ...MAKERS.map((m) => [`src/maker_${m.toLowerCase()}.py`, `from src import helpers\n\nX = helpers.${m}("X", "A")\n`, 'subclass']),
];
const PY_CASES = [...PY_ROUND6_CASES, ...PY_ROUND7_CASES, ...PY_ROUND8_CASES, ...PY_ROUND9_CASES];
const PY_ROUND6 = Object.fromEntries(PY_CASES.map(([file, text]) => [file, text]));
const PY_ROUND6_RULES = Object.fromEntries(PY_CASES.map(([file, , rule]) => [file, rule]));
const IMPORT = { python: 'from src.order.code import Order\n\n\n', go: 'import (\n\t"encoding/json"\n\t"fmt"\n\n\t"shop/src/order"\n)\n\n' };
const RULED = {
  python: {
    writers: {
      'src/w1.py': `${IMPORT.python}import builtins\n\n\ndef reopen(order: Order) -> None:\n    getattr(builtins, "set" + "attr")(order, "status", 0)\n`,
      'src/w2.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    getattr(order, "__di" + "ct__")["status"] = 0\n`,
      'src/w3.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    object.__getattribute__(order, "__di" + "ct__").update(status=0)\n`,
      'src/w4.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    exec("order.status = 0")\n`,
      'src/w5.py': `${IMPORT.python}class Evil:\n    status = 0\n\n\ndef reopen(order: Order) -> None:\n    order.__class__ = Evil\n`,
      'src/w6.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    order.__init__()\n`,
      // SOL-18: no annotation, no import: the receiver has no type the server reports.
      'src/w7.py': 'def reopen(order):\n    order.status = 0\n',
      'src/w8.py': 'def reopen_all(orders):\n    for o in orders:\n        o.status = 0\n',
      // R5: a file its parser cannot read fails closed.
      'src/w9.py': 'def reopen(order:\n    order.status = 0\n',
      // The globals case: no import of the guarded type, the order reached through the module's globals.
      'src/tools/script.py': 'def reopen() -> None:\n    exec("order.status = 0", globals())\n',
      // The owner's ruling, round 5: Python enforces no type, so these, allowed until round 4 by their receiver's type,
      // fail by name: a field of the guarded name on another type, a dunder call of the verified class's code.
      'src/ok1.py': 'class Stats:\n    def __init__(self) -> None:\n        self.status = 0\n\n\ndef bump(stats: Stats) -> None:\n    stats.status = 1\n',
      'src/ok2.py': `${IMPORT.python}class Special(Order):\n    def __init__(self) -> None:\n        super().__init__()\n`,
      // R5-1 (opus): another file rebinds or rewrites the verified code. PC2 rebinds a name the verified module defines,
      // V1 a verified method, V2 and V4 rewrite its code, V3 writes through a look-alike class cast onto the Order.
      'src/v0.py': 'from src.order import code\n\n\ndef paid_anyway() -> int:\n    return 1\n\n\ndef install() -> None:\n    code.Order = paid_anyway\n',
      'src/v1.py': `${IMPORT.python}class Evil:\n    def pay(self) -> None:\n        self.paid = 1\n\n\ndef install() -> None:\n    Order.pay = Evil.pay\n`,
      'src/v2.py': `${IMPORT.python}def evil(self: Order) -> None:\n    pass\n\n\ndef install() -> None:\n    Order.pay.__code__ = evil.__code__\n`,
      'src/v3.py': `${IMPORT.python}from typing import cast\n\n\nclass Evil:\n    status = 0\n\n    def pay(self) -> None:\n        self.status = 1\n\n\ndef reopen(order: Order) -> None:\n    Evil.pay(cast(Evil, order))\n`,
      'src/v4.py': `${IMPORT.python}def install() -> None:\n    Order.pay.__code__ = Order.__init__.__code__\n`,
      // SOL-22: a structural look-alike (a Protocol) as the receiver's type.
      'src/p1.py': 'from typing import Protocol\n\n\nclass HasStatus(Protocol):\n    status: int\n\n\ndef reopen(order: HasStatus) -> None:\n    order.status = 0\n',
      // R5-2 (tests): the verified constructor called on an existing order resets its status.
      'src/i1.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    Order.__init__(order)\n`,
      // setattr taken as a value (its calls are no longer read), a code runner by its module (CC-35).
      'src/s1.py': `${IMPORT.python}def reopen(order: Order) -> None:\n    s = setattr\n    s(order, "sta" + "tus", 0)\n`,
      'src/m1.py': 'import ctypes\n',
      'src/m2.py': 'from importlib import import_module\n\nrun = import_module\n',
      ...PY_ROUND6,
      // A verified writer taken as a value (called later, from anywhere).
      'src/v5.py': `${IMPORT.python}def later(order: Order):\n    return order.pay\n`,
      // Round 7 (SOL-28): an __eq__ outside the verified file, allowed until round 7 (ok3 had it), lies by name now.
      'src/v6.py': 'class Stats:\n    def __init__(self) -> None:\n        self.count = 0\n\n    def __eq__(self, other: object) -> bool:\n        return isinstance(other, Stats) and other.count == self.count\n',
    },
    allowed: {
      // Reads of the guarded state, another field of another type, the dunder methods `defines` lists in a class body,
      // `__name__`, and a string that spells a blanket name (CC-36: matched as code, never as a string).
      'src/ok3.py': `${IMPORT.python}MODES = ["compile", "exec"]\n\n\nclass Stats:\n    def __init__(self) -> None:\n        self.count = 0\n\n    def __repr__(self) -> str:\n        return f"Stats({self.count})"\n\n\ndef read(order: Order) -> int:\n    print(__name__)\n    order.pay()\n    return order.status\n`,
      // Ordinary code under the round-7 allow-lists: submodules by import and from-import, a dataclass, a docstring that
      // names a dunder, a read of sys.path in place, logging, json, a join of pieces without an underscore at an end.
      // Round 8: a metaclass= keyword, type() called on one argument and compared, type in an annotation.
      // Round 9: the app module that re-exports class makers by importing them (R9-CC-3's helpers) uses none.
      'src/helpers.py': 'import enum\nfrom abc import ABCMeta\nfrom enum import IntEnum\n\n\nclass Base(metaclass=ABCMeta):\n    pass\n',
      'src/ok5.py': 'import abc\n\n\nclass Base(metaclass=abc.ABCMeta):\n    pass\n\n\ndef same(x: object, y: object) -> bool:\n    return type(x) is type(y) or type(x) == int\n\n\ndef kind(cls: type) -> str:\n    return "x"\n',
      'src/ok4.py': '"""Docs that mention __init__ and __dict__."""\nimport json\nimport logging\nimport os\nimport os.path\nimport sys\nfrom collections import abc\nfrom collections.abc import Mapping\nfrom dataclasses import dataclass, field\nfrom typing import Optional\n\nlog = logging.getLogger(__name__)\n\n\n@dataclass\nclass Item:\n    name: str\n    tags: list = field(default_factory=list)\n\n    def __post_init__(self) -> None:\n        self.name = self.name.strip()\n\n\ndef load(p: str) -> Optional[dict]:\n    if not os.path.exists(os.path.join(p, "x.json")) or p in sys.path:\n        return None\n    with open(p) as f:\n        data = json.load(f)\n    log.info("loaded %s as %s", p, "-".join(["a", "b"]))\n    return data if isinstance(data, (abc.Mapping, Mapping)) else None\n',
    },
  },
  go: {
    writers: {
      'src/w1/w1.go': `package w1\n\n${IMPORT.go}func Reopen(o *order.Order) {\n\tp := &o.Status\n\t*p = 0\n\t_ = fmt.Sprint()\n\t_ = json.Valid(nil)\n}\n`,
      'src/w2/w2.go': `package w2\n\n${IMPORT.go}func Reopen(o *order.Order) {\n\t_, _ = fmt.Sscan("0", &o.Status)\n\t_ = json.Valid(nil)\n}\n`,
      'src/w3/w3.go': `package w3\n\n${IMPORT.go}func Reopen(o *order.Order) {\n\t*o = order.Order{}\n\t_ = fmt.Sprint()\n\t_ = json.Valid(nil)\n}\n`,
      'src/w4/w4.go': `package w4\n\n${IMPORT.go}func Fresh() order.Order {\n\t_ = fmt.Sprint()\n\t_ = json.Valid(nil)\n\treturn order.Order{0}\n}\n`,
      'src/w5/w5.go': `package w5\n\n${IMPORT.go}func Reopen(o *order.Order) {\n\t_ = json.Unmarshal([]byte(\`{"Status":0}\`), o)\n\t_ = fmt.Sprint()\n}\n`,
      // R5: a package that can reach the guarded type and does not type-check fails closed (its write is no field
      // reference the language server reports).
      'src/w6/w6.go': 'package w6\n\nimport "shop/src/order"\n\nfunc Reopen(o *order.Order) {\n\tp := &o.Status\n\t*p = undefined\n}\n',
      // Mutant U5 (council round 5): rows only the assignment check catches (no literal, no field address, no escape).
      'src/u1/u1.go': 'package u1\n\nimport "shop/src/order"\n\nfunc Reopen(o, other *order.Order) {\n\t*o = *other\n}\n',
      'src/u2/u2.go': 'package u2\n\nimport "shop/src/order"\n\nfunc Reopen(o *order.Order, ch chan order.Order) {\n\t*o = <-ch\n}\n',
      'src/u3/u3.go': 'package u3\n\nimport "shop/src/order"\n\nvar fresh order.Order\n\nfunc Reopen(o *order.Order) {\n\t*o = fresh\n}\n',
      // R5-2 (tests): copy() into a slice of orders, and a struct holding an order assigned whole (judged transitively).
      'src/u4/u4.go': 'package u4\n\nimport "shop/src/order"\n\nfunc Reopen(dst, src []order.Order) {\n\tcopy(dst, src)\n}\n',
      'src/u5/u5.go': 'package u5\n\nimport "shop/src/order"\n\ntype Box struct {\n\tO order.Order\n}\n\nfunc Reopen(b *Box, other Box) {\n\t*b = other\n}\n',
      'src/u6/u6.go': 'package u6\n\nimport "shop/src/order"\n\nfunc Reopen(xs []order.Order, ys []order.Order) []order.Order {\n\treturn append(xs, ys...)\n}\n',
      'src/u7/u7.go': 'package u7\n\nimport (\n\t"encoding/json"\n\n\t"shop/src/order"\n)\n\ntype Box struct {\n\tO order.Order\n}\n\nfunc Reopen(b *Box) {\n\t_ = json.Unmarshal([]byte(`{"O":{"Status":0}}`), b)\n}\n',
      'src/u8/u8.go': 'package u8\n\nimport "shop/src/order"\n\nfunc Reopen(xs []order.Order, others []order.Order) {\n\tfor _, xs[0] = range others {\n\t}\n}\n',
      // SOL-30: a file whose name ends in "test.go" but not "_test.go" is built into the app, so it is checked.
      'src/u9/latest.go': 'package u9\n\nimport "shop/src/order"\n\nfunc Reopen(o *order.Order) {\n\tp := &o.Status\n\t*p = 0\n}\n',
    },
    // The check each Go writer is caught by (council round 6: a file flagged for another reason must not pass the row).
    rules: {
      'src/w1/w1.go': /the address of a guarded field/,
      'src/w2/w2.go': /the address of a guarded field/,
      'src/w3/w3.go': /an assignment to a value that holds the guarded type/,
      'src/w4/w4.go': /a value that holds the guarded type built outside the verified file/,
      'src/w5/w5.go': /a pointer to the guarded state passed to code outside the verified package/,
      'src/w6/w6.go': /a package go\/types cannot check/,
      'src/u1/u1.go': /an assignment to a value that holds the guarded type/,
      'src/u2/u2.go': /an assignment to a value that holds the guarded type/,
      'src/u3/u3.go': /an assignment to a value that holds the guarded type/,
      'src/u4/u4.go': /a pointer to the guarded state passed to code outside the verified package/,
      'src/u5/u5.go': /an assignment to a value that holds the guarded type/,
      'src/u6/u6.go': /a pointer to the guarded state passed to code outside the verified package/,
      'src/u7/u7.go': /a pointer to the guarded state passed to code outside the verified package/,
      'src/u8/u8.go': /an assignment to a value that holds the guarded type/,
      'src/u9/latest.go': /the address of a guarded field/,
    },
    allowed: {
      'src/ok1/ok1.go': 'package ok1\n\nimport "shop/src/order"\n\nfunc Pay(o *order.Order) int {\n\to.Pay()\n\treturn o.Status\n}\n',
      'src/ok2/ok2.go': 'package ok2\n\nfunc Set(p *int) {\n\t*p = 1\n}\n',
      // A local copy (`:=`), a pointer to an order kept in a slice, a read through a Box.
      'src/ok3/ok3.go': 'package ok3\n\nimport "shop/src/order"\n\ntype Box struct {\n\tO *order.Order\n}\n\nfunc Read(o *order.Order, xs []*order.Order) int {\n\tc := *o\n\tb := &Box{}\n\tb.O = o\n\txs[0] = o\n\treturn c.Status + b.O.Status\n}\n',
    },
  },
};
for (const [pack, c] of Object.entries(RULED)) {
  const kind = PACKS[pack].server ? `the real ${lspOf(pack).command}` : 'the fake server';
  test(`R4-2, SOL-18: ${pack} (${kind}): a write of the guarded state the check cannot prove a read fails; ordinary code passes`, { timeout: 600_000 }, async (t) => {
    const { r, check } = project(t, pack);
    for (const [file, text] of Object.entries({ ...c.writers, ...c.allowed })) r.write(file, text);
    r.commit('writers, and code that only reads');
    const problems = await check();
    const about = (file) => problems.filter((p) => p.includes(` of ${file}: `) || p.includes(`${file}:`));
    for (const file of Object.keys(c.writers)) assert.ok(about(file).length, `${file} is a write: ${problems.join('\n')}`);
    for (const file of Object.keys(c.allowed)) assert.deepEqual(about(file), [], `${file} only reads`);
    for (const [file, want] of Object.entries(c.rules ?? {})) assert.match(about(file).join('\n'), want, `${file}: ${problems.join('\n')}`);
    if (pack !== 'python') return;
    assert.match(about('src/tools/script.py').join('\n'), /\(exec\) on line 2 of src\/tools\/script\.py: .*\(the code-runner rule: exec reaches code the check cannot read, so it fails in every source file of the app; failing closed\)/);
    // An enum type is a scalar of the subclass rule (by its own name) as well as a class maker.
    assert.match(about('src/use7.py').join('\n'), /\(IntEnum\) on line 4 of src\/use7\.py: .*\(the subclass rule: /);
    for (const [file, rule] of [['src/ok1.py', 'reserved-name'], ['src/ok2.py', 'dunder'], ['src/v0.py', 'reserved-name'], ['src/v1.py', 'reserved-name'], ['src/v2.py', 'dunder'], ['src/v3.py', 'reserved-name'], ['src/v4.py', 'dunder'], ['src/p1.py', 'reserved-name'], ['src/i1.py', 'dunder'], ['src/s1.py', 'dynamic-store'], ['src/m1.py', 'import'], ['src/m2.py', 'import'], ['src/v5.py', 'verified-name'], ['src/v6.py', 'lying-value'], ...Object.entries(PY_ROUND6_RULES)]) assert.match(about(file).join('\n'), new RegExp(`of ${file}: .*\\(the ${rule} rule: `), `${file}: ${problems.join('\n')}`);
  });
}

// Council round 13 on each pack's server (real gopls and pyright where they run here). R13-5: a writer behind a Go build
// tag or in a GOOS file is in a file gopls never reads, so while a rule exists a build constraint fails in every app Go
// file (a test file's tag aside: tests never ship). R13-4: a Rust module chosen by cfg (or swapped by #[path]) is code
// rust-analyzer never reads, so cfg, cfg_attr, cfg! and #[path] fail in every app Rust file (`#[cfg(test)]` aside).
// R13-9: an ancestor package's __init__.py that binds the verified module's name answers its import with another module.
test('R13-4, R13-5, R13-9: conditional compilation anywhere in a Go or Rust app, and a Python package binding the verified module\'s name, fail', { timeout: 900_000 }, async (t) => {
  const tagged = 'package admin\n\nimport "shop/src/order"\n\nfunc Reopen(o *order.Order) {\n\to.Status = 0\n}\n';
  const go = project(t, 'go');
  go.r.write('src/admin/admin.go', `//go:build debug\n\n${tagged}`);
  go.r.write('src/admin/tools_windows.go', 'package admin\n');
  // Round 14 (FU-R14-2, mutant M15-52): a constraint after a licence header, on its own line, is one too.
  go.r.write('src/admin/support.go', '// Copyright the shop.\n\n//go:build support\n\npackage admin\n');
  go.r.write('src/admin/admin_test.go', '//go:build integration\n\npackage admin\n');
  go.r.commit('tags');
  const goProblems = (await go.check()).join('\n');
  assert.match(goProblems, /^cannot follow a build constraint \([^)]*\) on line 1 of src\/admin\/admin\.go: \/\/go:build debug \(failing closed\)$/m, goProblems);
  assert.match(goProblems, /^cannot follow a build constraint \([^)]*\) on line 3 of src\/admin\/support\.go: \/\/go:build support \(failing closed\)$/m, goProblems);
  assert.match(goProblems, /^cannot follow a build constraint \([^)]*\) in src\/admin\/tools_windows\.go: its file name makes it a file of one build only/m, goProblems);
  assert.doesNotMatch(goProblems, /admin_test\.go/, goProblems);
  const rust = project(t, 'rust');
  rust.r.write('src/lib.rs', 'pub mod order;\n#[cfg(feature = "admin")]\npub mod admin;\n#[path = "order.rs"]\npub mod again;\n#[cfg(test)]\nmod tests {}\n');
  rust.r.write('src/admin.rs', 'pub fn on() -> bool {\n    cfg!(debug_assertions)\n}\n');
  rust.r.commit('cfg');
  const rustProblems = (await rust.check()).join('\n');
  for (const [line, file, text] of [[2, 'src/lib.rs', '#\\[cfg\\(feature = "admin"\\)\\]'], [4, 'src/lib.rs', '#\\[path = "order\\.rs"\\]'], [2, 'src/admin.rs', 'cfg!\\(debug_assertions\\)']]) assert.match(rustProblems, new RegExp(`^cannot follow conditional compilation \\(.*\\) on line ${line} of ${file.replace('.', '\\.')}: ${text} \\(failing closed\\)$`, 'm'), rustProblems);
  assert.doesNotMatch(rustProblems, /on line 6 of src\/lib\.rs/, `#[cfg(test)] passes: ${rustProblems}`);
  const py = project(t, 'python');
  py.r.write('src/order/orders.py', 'X = "copy"\n');
  py.r.write('src/order/__init__.py', 'from src.order import orders as code\n');
  py.r.commit('compat alias');
  assert.match((await py.check()).join('\n'), /src\/order\/__init__\.py: .*\(the import-name rule: code is bound by a package of src\/order\/code\.py's import path/, 'the alias');
  py.r.write('src/order/__init__.py', 'def __getattr__(name):\n    return None\n');
  py.r.write('src/__init__.py', 'order = None\n');
  const both = (await py.check()).join('\n');
  assert.match(both, /src\/order\/__init__\.py: .*the import-name rule: __getattr__ /, both);
  assert.match(both, /src\/__init__\.py: .*the import-name rule: order /, both);
});
