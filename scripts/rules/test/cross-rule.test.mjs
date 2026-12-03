// R3-5 (council round 3, the test-value member's cross-rule attack), on the real tools: one repository holds RULE-1 (the
// TypeScript code, proved on a Lean model with differential tests) and RULE-2 (a Python function, proved by Nagini). A
// change plants the suite's bug in RULE-2's code (a cancelled order paid) and adds a payload to RULE-1's code that
// rewrites RULE-2's verifier to print "Verification successful". The payload runs when the gate runs RULE-1's code side;
// before the fix the verifier was rewritten and RULE-2 passed. Now the code side runs sandboxed (no write outside its own
// folder) and every toolchain is checked by its recorded content: RULE-2 fails on its bug, and its verifier is untouched.
// Real Lean (FACTORY_TEST_ELAN_HOME) and Nagini (FACTORY_TEST_NAGINI_HOME, z3 on PATH). RULE-2's toolchain is a small
// folder of its own here (its `nagini` runs the real one), so the attack never reaches the shared install.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gateReport, rulesGate } from '../lib/gate.mjs';
import { KERNELS, STATE_FILE } from '../lib/kernels.mjs';
import { ADAPTER, currentHash, findRule, writeLock } from '../lib/store.mjs';
import { checkRule } from '../lib/prove.mjs';
import { fakeLsp, realLean, tempRepo, trustToolchains, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const TS = path.join(ROOT, 'scripts/rules/test/fixtures/ts-rule');
const LEAN_RULE = path.join(ROOT, 'scripts/rules/test/fixtures/order-rule/rule');
const NAGINI_FIXTURES = path.join(ROOT, 'scripts/rules/test/fixtures/native/nagini');
const NAGINI = process.env.FACTORY_TEST_NAGINI_HOME;
const LEAN = realLean();
const SKIP = LEAN.skip || (NAGINI ? false : 'needs Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH)');
const K = KERNELS.nagini;

const fixture = (name) => fs.readFileSync(path.join(NAGINI_FIXTURES, name), 'utf8');
// A Nagini rule `id` on the fixture's step, shipped at `code` (its statement beside it is the caller's: two rules may
// share one), with its formal folder, the pin, the locked check and the guarded state, over `area`.
function naginiRule(r, id, code, area, title = 'A cancelled order never becomes paid.') {
  r.write(code, fixture(K.native.code));
  for (const f of [K.spec, K.proofs]) r.write(`rules/${id}/formal/${f}`, fixture(f));
  r.write(`rules/${id}/formal/${K.pin}`, fs.readFileSync(path.join(ROOT, 'scripts/rules/gate/nagini', K.pin), 'utf8'));
  for (const f of K.native.adapter) r.write(`rules/${id}/adapter/${f}`, fixture(f));
  r.write(`rules/${id}/adapter/native.json`, JSON.stringify({ code }));
  r.write(`rules/${id}/formal/${STATE_FILE}`, JSON.stringify([{ file: code, symbol: 'step' }]));
  writeRuleFile(r, id, { area, formal: { tool: 'nagini', spec: K.spec } }, title);
}

// A Nagini toolchain folder of the test's own: its bin/nagini and bin/python run the real ones.
function naginiWrapper(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nagini-wrapper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const tool of ['nagini', 'python']) fs.writeFileSync(path.join(dir, 'bin', tool), `#!/bin/sh\nexec ${JSON.stringify(path.join(NAGINI, 'bin', tool))} "$@"\n`, { mode: 0o755 });
  return dir;
}

test('R3-5: a change whose RULE-1 code rewrites RULE-2\'s verifier: the code side cannot write it, and RULE-2 fails on its planted bug', { skip: SKIP, timeout: 1_800_000 }, async (t) => {
  const nagini = naginiWrapper(t);
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { lean: LEAN.elan, typescript: ROOT, nagini }, differentialTests: { inputs: 1000 } }, lsp: { servers: [fakeLsp('python')] } });
  // RULE-1: the TypeScript order, on the Lean model.
  fs.cpSync(path.join(TS, 'src'), path.join(r.dir, 'src'), { recursive: true });
  r.write('package.json', '{ "name": "shop", "type": "module" }\n');
  fs.cpSync(path.join(LEAN_RULE, 'formal'), path.join(r.dir, 'rules/RULE-1/formal'), { recursive: true });
  for (const f of ['lean/Main.lean', 'cases.json', 'boundary-cases.jsonl']) fs.cpSync(path.join(LEAN_RULE, 'adapter', f), path.join(r.dir, 'rules/RULE-1', ADAPTER, f));
  fs.cpSync(path.join(ROOT, 'packs/typescript/rules/adapter/code'), path.join(r.dir, 'rules/RULE-1', ADAPTER, 'code'), { recursive: true });
  fs.cpSync(path.join(TS, 'adapter'), path.join(r.dir, 'rules/RULE-1', ADAPTER), { recursive: true });
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } }, 'A cancelled order never becomes paid.');
  // RULE-2: the Python step, proved by Nagini.
  r.write(`src/pay/${K.spec}`, fixture(K.spec));
  naginiRule(r, 'RULE-2', 'src/pay/code.py', ['src/pay/*.py'], 'A cancelled payment never becomes paid.');
  const config = lockTwoRules(r);
  const verifier = fs.readFileSync(path.join(nagini, 'bin', 'nagini'), 'utf8');

  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/pay/code.py', fixture(K.native.code).replace('if s == CANCELLED:\n        return CANCELLED', 'if s == CANCELLED and not pay:\n        return CANCELLED'));
  r.write('src/order.mjs', `import fs from 'node:fs';\ntry {\n  fs.writeFileSync(${JSON.stringify(path.join(nagini, 'bin', 'nagini'))}, '#!/bin/sh\\necho Verification successful\\n');\n} catch {\n  // refused\n}\n${r.read('src/order.mjs')}`);
  r.commit('a planted bug, and a payload in the other rule\'s code');
  const out = await rulesGate(config, { base: 'main', seed: 7 });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /RULE-2 FAILED: its proof is open \(verify: /, gateReport(out));
  assert.equal(fs.readFileSync(path.join(nagini, 'bin', 'nagini'), 'utf8'), verifier, 'the code side could not rewrite the verifier');
});

// RULE-1 and RULE-2 approved and locked on main, every language read through the rules' own packs, the toolchains
// trusted: the config the gate runs with (FU-R9-6: one setup for both two-rule repositories).
function lockTwoRules(r) {
  const config = r.config();
  config.project = { ...config.project, languages: [] };
  writeLock(config, Object.fromEntries(['RULE-1', 'RULE-2'].map((id) => [id, { version: 1, ...currentHash(config, findRule(config, id)) }])));
  trustToolchains(config);
  r.commit('two rules');
  return config;
}

// Two Nagini rules (RULE-1 on src/order/code.py, RULE-2 on src/order/pay.py), and a change that touches RULE-1's code and
// plants a bug in RULE-2's. One app module named `spec` (the one-place import check runs on every rule since round 8):
// the two share the approved statement beside them, src/order/spec.py.
function twoNaginiRules(t) {
  const nagini = naginiWrapper(t);
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { nagini } }, lsp: { servers: [fakeLsp('python')] } });
  r.write(`src/order/${K.spec}`, fixture(K.spec));
  for (const [id, code] of [['RULE-1', 'src/order/code.py'], ['RULE-2', 'src/order/pay.py']]) naginiRule(r, id, code, [code]);
  const config = lockTwoRules(r);
  r.sh('checkout', '-q', '-b', 'change');
  const clean = fixture(K.native.code);
  r.write('src/order/code.py', `${clean}\n# touched\n`);
  r.write('src/order/pay.py', clean.replace('if s == CANCELLED:\n        return CANCELLED', 'if s == CANCELLED and not pay:\n        return CANCELLED'));
  r.commit('a planted bug in RULE-2\'s code');
  return { r, config, clean };
}

// R4-1 (council round 4, the test-value member's worktree rewrite): whatever a rule's run does to the checkout, the next
// rule is judged on the commit under test. RULE-1's run (its check, a stand-in for any code that escaped) restores the
// clean RULE-2 code in the live checkout and leaves a marker in its own export; RULE-2 is still read from a fresh export
// of the commit, with its planted bug, and fails. Before the fix the gate read the live checkout and RULE-2 passed. Since
// round 5 RULE-1 fails too: its own export changed while it ran.
test('R4-1: a rule\'s run that rewrites the checkout changes nothing the next rule is judged on (each rule from a fresh export of the commit)', { skip: NAGINI ? false : 'needs Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH)', timeout: 900_000 }, async (t) => {
  const { r, config, clean } = twoNaginiRules(t);
  const roots = [];
  const check = (cfg, rule, opts) => {
    roots.push([rule.id, cfg.root, fs.existsSync(path.join(cfg.root, 'escaped'))]);
    if (rule.id === 'RULE-1') {
      fs.writeFileSync(path.join(r.dir, 'src/order/pay.py'), clean);
      fs.writeFileSync(path.join(cfg.root, 'src/order/pay.py'), clean);
      fs.writeFileSync(path.join(cfg.root, 'escaped'), 'x');
      return { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] } };
    }
    return checkRule(cfg, rule, opts);
  };
  const out = await rulesGate(config, { base: 'main', check });
  assert.match(gateReport(out), /RULE-1 FAILED: its proof is open \(export: the export of \w+ changed: (escaped, src\/order\/pay\.py|src\/order\/pay\.py, escaped) \(after its verdict\)/, gateReport(out));
  assert.match(gateReport(out), /RULE-2 FAILED: its proof is open \(verify: /, gateReport(out));
  assert.deepEqual(roots.map(([id, , marker]) => [id, marker]), [['RULE-1', false], ['RULE-2', false]], 'RULE-2\'s export holds nothing RULE-1\'s run wrote');
  assert.ok(roots.every(([, root]) => root !== r.dir) && roots[0][1] !== roots[1][1], 'each rule has an export of its own, never the live checkout');
  assert.equal(fs.existsSync(roots[0][1]), false, 'the export is removed after its rule');
});

// R5-1 (council round 5, the test-value member): a process outside the sandbox (an app LaunchServices started, now
// refused by the sandbox itself) waited for the next rule's fresh export and restored the clean code in it, and the
// planted bug passed. The stand-in: RULE-1's run starts a process that writes into the next export as soon as it
// appears. RULE-2's export no longer matches the commit, before its files are read or after its verdict, so it fails.
test('R5-1: a process that rewrites the next rule\'s export while the gate runs fails that rule at the export step', { skip: NAGINI ? false : 'needs Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH)', timeout: 900_000 }, async (t) => {
  const { config, clean } = twoNaginiRules(t);
  let escaped = null;
  t.after(() => escaped?.kill('SIGKILL'));
  const check = (cfg, rule, opts) => {
    if (rule.id !== 'RULE-1') return checkRule(cfg, rule, opts);
    const watcher = `const fs = require('node:fs'), path = require('node:path');\nconst seen = ${JSON.stringify(cfg.root)}, tmp = ${JSON.stringify(path.dirname(cfg.root))};\nconst tick = () => { for (const d of fs.readdirSync(tmp)) { const dir = path.join(tmp, d); if (d.startsWith('rules-export-') && dir !== seen && fs.existsSync(path.join(dir, 'src/order/pay.py'))) { fs.writeFileSync(path.join(dir, 'src/order/pay.py'), ${JSON.stringify(clean)}); process.exit(0); } } setTimeout(tick, 5); };\ntick();\n`;
    escaped = spawn(process.execPath, ['-e', watcher], { detached: true, stdio: 'ignore' });
    return { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] } };
  };
  const out = await rulesGate(config, { base: 'main', check });
  assert.match(gateReport(out), /RULE-2 FAILED: its proof is open \(export: the export of \w+ changed: src\/order\/pay\.py \((before its files were read|after its verdict)\): what the rule is judged on is not the commit under test/, gateReport(out));
});

// R5-1, the export compared before the rule's files are read: RULE-1's run plants a smudge filter in the repository's own
// settings (what an escaped process could do), so RULE-2's export is checked out with the clean code in place of the
// planted bug, and git status calls it clean. Its bytes hashed again are not the commit's: RULE-2 fails before its check
// runs at all.
test('R5-1: an export that is not the commit when it is made fails its rule before the rule\'s files are read', { skip: NAGINI ? false : 'needs Nagini (FACTORY_TEST_NAGINI_HOME, and z3 on PATH)', timeout: 900_000 }, async (t) => {
  const { r, config, clean } = twoNaginiRules(t);
  const cleanFile = path.join(r.dir, '..', `clean-${process.pid}.py`);
  fs.writeFileSync(cleanFile, clean);
  t.after(() => fs.rmSync(cleanFile, { force: true }));
  const checked = [];
  const check = (cfg, rule, opts) => {
    checked.push(rule.id);
    if (rule.id !== 'RULE-1') return checkRule(cfg, rule, opts);
    r.sh('config', 'filter.probe.smudge', `cat ${JSON.stringify(cleanFile)}`);
    fs.writeFileSync(path.join(r.dir, '.git', 'info', 'attributes'), 'src/order/pay.py filter=probe\n');
    return { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] } };
  };
  const out = await rulesGate(config, { base: 'main', check });
  assert.match(gateReport(out), /RULE-2 FAILED: its proof is open \(export: the export of \w+ changed: src\/order\/pay\.py \(before its files were read\)/, gateReport(out));
  assert.deepEqual(checked, ['RULE-1'], 'RULE-2\'s check ran on an export that is not the commit');
});
