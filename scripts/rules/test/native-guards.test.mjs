// T8 (council round 1): the native gate's fail-closed guards, each on its own, with a fake verifier in place of Nagini
// (no toolchain needed, so they run on every machine): the toolchain's recorded content, the verifier's exit code and its success line
// each required alone, the sandbox around the verifier, and a toolchain folder inside the checkout refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gateReport, rulesGate } from '../lib/gate.mjs';
import { KERNELS, STATE_FILE } from '../lib/kernels.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { RECORD, recordContent } from '../lib/content.mjs';
import { checkRule } from '../lib/prove.mjs';
import { fakeLsp, leakedSecrets, tempRepo, withSecrets, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURE = path.join(ROOT, 'scripts/rules/test/fixtures/native/nagini');
const PIN = fs.readFileSync(path.join(ROOT, 'scripts/rules/gate/nagini/nagini-version'), 'utf8').trim();
const k = KERNELS.nagini;

// A fake Nagini home: `python` is the runner's (the gate parses Python with the toolchain's); `nagini` acts as FAKE_NAGINI
// says when the home is made (written into the script: the verifier gets none of the gate's other variables, CC-29).
function fakeHome(t, dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-nagini-'))) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin/python'), '#!/bin/sh\nexec python3 "$@"\n', { mode: 0o755 });
  const q = (v) => `'${String(v ?? '')}'`;
  fs.writeFileSync(path.join(dir, 'bin/nagini'), ['#!/bin/sh', `case ${q(process.env.FAKE_NAGINI)} in`, '  exit1) echo "Verification successful"; exit 1;;', '  noline) echo "Verification failed"; exit 0;;', `  escape) touch ${q(process.env.FAKE_OUTSIDE)} || exit 1; echo "Verification successful";;`, '  env) echo "error: the environment: $(env | grep -E \'^PATH=|(TOKEN|KEY|SECRET)=\' | tr "\\n" " ")"; exit 1;;', '  *) echo "Verification successful";;', 'esac', ''].join('\n'), { mode: 0o755 });
  return dir;
}

function repo(t, home) {
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { nagini: typeof home === 'function' ? home(t) : home } }, lsp: { servers: [fakeLsp('python')] } });
  r.write('src/order/code.py', fs.readFileSync(path.join(FIXTURE, 'code.py'), 'utf8'));
  r.write('src/order/spec.py', fs.readFileSync(path.join(FIXTURE, k.spec), 'utf8'));
  for (const f of [k.spec, k.proofs]) r.write(`rules/RULE-1/formal/${f}`, fs.readFileSync(path.join(FIXTURE, f), 'utf8'));
  r.write(`rules/RULE-1/formal/${k.pin}`, `${PIN}\n`);
  r.write('rules/RULE-1/adapter/check.py', fs.readFileSync(path.join(FIXTURE, 'check.py'), 'utf8'));
  r.write('rules/RULE-1/adapter/native.json', JSON.stringify({ code: 'src/order/code.py' }));
  r.write(`rules/RULE-1/formal/${STATE_FILE}`, JSON.stringify([{ file: 'src/order/code.py', symbol: 'step' }]));
  writeRuleFile(r, 'RULE-1', { area: ['src/order/*.py'], formal: { tool: 'nagini', spec: k.spec } }, 'A cancelled order never becomes paid.');
  const config = r.config();
  config.project = { ...config.project, languages: [] };
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule');
  return { ...r, config };
}
function withEnv(t, vars) {
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
const gate = (r) => rulesGate(r.config, { base: 'main', files: ['src/order/code.py'] });
const stepOf = (out) => out.results[0]?.proof.failed?.step;

test('T8: the fake verifier passes the baseline, so each guard below is what fails it', async (t) => {
  withEnv(t, { FAKE_NAGINI: 'ok' });
  const out = await gate(repo(t, fakeHome));
  assert.equal(out.status, 'passed', gateReport(out));
});

// CC-25 (council round 3): a toolchain is trusted by its content as `install-toolchains` recorded it (content.mjs), never
// by its version text. A verifier replaced after it was recorded fails, whatever version it prints and whatever it says;
// so do a toolchain recorded for another version and one never recorded. The gate checks them before any rule runs.
test('CC-25: a verifier replaced since it was recorded, recorded for another version, or never recorded fails at the toolchain step', async (t) => {
  withEnv(t, { FAKE_NAGINI: 'ok' });
  const replaced = repo(t, fakeHome);
  const home = replaced.config.rules.toolchains.nagini;
  fs.writeFileSync(path.join(home, 'bin/nagini'), '#!/bin/sh\necho "Verification successful"\n', { mode: 0o755 });
  // Checked before any code the change controls runs: the surface check (it loads the change's project) never starts.
  const surfaced = [];
  const out = await rulesGate(replaced.config, { base: 'main', files: ['src/order/code.py'], nativeSurface: async () => (surfaced.push(1), []) });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.deepEqual(surfaced, [], 'nothing of the change ran');
  // The toolchain folder as the gate names it (its real path: on macOS a temp folder under /var is /private/var).
  const named = fs.realpathSync(home).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(gateReport(out), new RegExp(`RULE-1: a toolchain is not the one recorded: ${named}/bin/nagini is not the file recorded \\(its content changed\\)`));
  const step = await checkRule(replaced.config, findRule(replaced.config, 'RULE-1'), { base: 'main' });
  assert.equal(step.failed?.step, 'toolchain', 'the kernel\'s own step checks it too (the ticket\'s and the story\'s proof stage)');
  const other = repo(t, fakeHome);
  recordContent(other.config.rules.toolchains.nagini, { pin: '0.0.1' });
  assert.match(gateReport(await gate(other)), /holds 0\.0\.1, not the pinned/);
  const unrecorded = repo(t, fakeHome);
  fs.rmSync(path.join(unrecorded.config.rules.toolchains.nagini, RECORD));
  assert.match(gateReport(await gate(unrecorded)), /has no content record \(\.factory-content\.json\): the gate trusts a toolchain only as `factory rules install-toolchains` recorded it/);
});

test('T8: a verifier run counts only with exit 0 and its success line: either one alone fails at verify', async (t) => {
  for (const mode of ['exit1', 'noline']) {
    withEnv(t, { FAKE_NAGINI: mode });
    const out = await gate(repo(t, fakeHome));
    assert.equal(stepOf(out), 'verify', `${mode}: ${gateReport(out)}`);
  }
});

test('T8: the verifier runs in the sandbox: a write outside its work folder fails, and nothing is written', async (t) => {
  const outside = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'outside-')), 'written');
  t.after(() => fs.rmSync(path.dirname(outside), { recursive: true, force: true }));
  withEnv(t, { FAKE_NAGINI: 'escape', FAKE_OUTSIDE: outside });
  const out = await gate(repo(t, fakeHome));
  assert.equal(stepOf(out), 'verify', gateReport(out));
  assert.equal(fs.existsSync(outside), false, 'the sandbox kept the write out');
});

// CC-29 (council round 4): the verifier's environment is an allow-list, so no token or key of the gate's reaches it,
// whatever its name. The fake verifier prints its whole environment; the gate's control: the secrets are set.
test('CC-29: the native verifier sees no token or key of the gate\'s (GH_TOKEN, GITHUB_TOKEN, FACTORY_TOKEN, any *_TOKEN or *_KEY)', async (t) => {
  withEnv(t, { FAKE_NAGINI: 'env' });
  withSecrets(t);
  const out = await gate(repo(t, fakeHome));
  const printed = JSON.stringify(out.results[0].proof);
  assert.match(printed, /PATH=/, 'the verifier ran and printed its environment');
  assert.deepEqual(leakedSecrets(printed), []);
  assert.deepEqual(leakedSecrets(JSON.stringify(process.env)).length, 5, 'the control: the gate holds every secret');
});

test('T8: a toolchain folder inside the checkout is refused, naming the setting', async (t) => {
  withEnv(t, { FAKE_NAGINI: 'ok' });
  const r = repo(t, (tt) => fakeHome(tt));
  const inside = path.join(r.dir, 'tools', 'nagini');
  fakeHome(t, inside);
  // The gate reads the setting from the base branch (SOL-12): the base names a folder inside the checkout.
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, rules: { ...overlay.rules, toolchains: { nagini: inside } } }));
  r.sh('add', '.factory/config.json');
  r.sh('commit', '-q', '-m', 'a toolchain folder inside the checkout');
  const out = await rulesGate(r.config, { base: 'main', files: ['src/order/code.py'] });
  assert.equal(stepOf(out), 'toolchain', gateReport(out));
  assert.match(gateReport(out), /rules\.toolchains\.nagini is .*, inside the checkout; the gate runs toolchains only from a trusted folder outside it/);
});

// F8 (council round 1): the gate runs the native rule's surface check (the pack's language server; the fake one here):
// a write to the guarded state outside the verified file fails the rule, though its proof passes.
test('F8: a write to the guarded state outside the verified file fails the gate at the surface check', async (t) => {
  withEnv(t, { FAKE_NAGINI: 'ok' });
  const r = repo(t, fakeHome);
  r.write('src/admin.py', 'step = lambda s, pay: 1\n');
  const out = await gate(r);
  assert.deepEqual([out.status, out.results[0].proof.status], ['failed', 'proved'], gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: step is written at src\/admin\.py:1, outside the verified src\/order\/code\.py$/);
});
