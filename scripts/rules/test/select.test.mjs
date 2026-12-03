// SOL-02: the rules a change must pass come from the base branch as well as the change. An edit only to a rule's adapter
// or statement is gated (and fails at the hash); a change cannot leave the gate by retiring a rule, dropping its formal
// statement, shrinking its area, moving the rules folder or turning the rules off. F1 (council round 1): the rule check
// runs in the gate, and a change that edits an approved rule or rules.lock fails it unless the owner's review records
// that version (approval.test.mjs). SOL-02 (round 2): a git failure fails the gate.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { gateReport, rulesGate, ticketGate, ticketWorker } from '../lib/gate.mjs';
import { baseStore, gatedRules, trustedConfig } from '../lib/select.mjs';
import { rulePack } from '../lib/approach.mjs';
import { currentHash, findRule, readLock, writeLock } from '../lib/store.mjs';
import { surfaceServer } from '../lib/surface.mjs';
import { trustedLsp } from '../lib/trusted.mjs';
import { UNPROVED } from '../lib/enabled.mjs';
import { tempRepo, writeLeanFormal, writeRuleFile } from './fixtures/repo.mjs';
import { ensureToolPath } from '../../pipeline/lib/config.mjs';
import { sharedCiScript } from '../../factory/lib/render.mjs';

// A repository with RULE-1 (area src/order.mjs) approved, formalised and locked on main, and a branch `change`.
function locked(t) {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  r.write('src/other.mjs', 'export const x = 1;\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(r, 'RULE-1');
  r.write('rules/RULE-1/adapter/code/ops.mjs', 'export const ops = 1;\n');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  return r;
}
// A checker that records which rules it was asked about and passes none (the selection is what is tested here).
function recorder() {
  const asked = [];
  return { asked, check: (config, rule, opts) => (asked.push(rule.id), opts.within?.({ ok: false }, config.root), { ok: false, failed: { step: 'hash', detail: 'recorded' }, theorems: [], verdict: { status: 'open', refuted: [], open: [] } }) };
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const gate = (r, over = {}) => rulesGate(r.config(), { base: 'main', seed: 1, count: 1, surface: async () => [], ...over });

// The shared CI script as `factory render` writes it (its snippets filled), in a folder the test removes.
function ciScript(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ci-script-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'factory-ci.sh'), sharedCiScript(ROOT));
  return path.join(dir, 'factory-ci.sh');
}

test('SOL-02: an edit only to the rule\'s adapter, committed, is gated and fails at the hash (the real check, before any build)', async (t) => {
  const r = locked(t);
  r.write('rules/RULE-1/adapter/code/ops.mjs', 'export const ops = 2;\n');
  r.commit('adapter only');
  const out = await gate(r);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: its proof is open \(hash: /);
});

test('SOL-02: an edit only to the statement selects the rule; an edit only to the rule file\'s words fails the rule check', async (t) => {
  const r = locked(t);
  r.write('rules/RULE-1/formal/Rule/Spec.lean', r.read('rules/RULE-1/formal/Rule/Spec.lean').replace('step s = s', 'True'));
  r.commit('statement only');
  const rec = recorder();
  assert.equal((await gate(r, { check: rec.check })).status, 'failed');
  assert.deepEqual(rec.asked, ['RULE-1']);
  const other = locked(t);
  other.write('rules/RULE-1.md', other.read('rules/RULE-1.md').replace('A cancelled order', 'An order'));
  other.commit('words only');
  const out = await gate(other, { check: recorder().check });
  assert.equal(out.status, 'failed');
  assert.match(gateReport(out), /^the rule check FAILED: no rule is gated until it passes\n- RULE-1: the change edits its words; only the owner's review changes an approved rule or rules\.lock/);
});

// The checkout's config as a fresh process loads it (loadConfig caches per checkout), with the change's own settings.
const r2off = (r) => ({ ...r.config(), rules: { ...r.config().rules, ...JSON.parse(r.read('.factory/config.json')).rules } });

test('SOL-02, F1: the base branch\'s rule governs: retiring it, dropping its formal statement, shrinking its area or moving the rules folder fails the rule check; turning the rules off still gates it', async (t) => {
  const edits = {
    retired: [(r) => r.write('rules/RULE-1.md', r.read('rules/RULE-1.md').replace('status: approved', 'status: retired')), /RULE-1: the change edits its `status`/],
    'no formal': [(r) => r.write('rules/RULE-1.md', r.read('rules/RULE-1.md').replace(/formal:\n(\s+.*\n)+?(?=\S)/, '')), /RULE-1: the change edits its `formal`/],
    'area moved': [(r) => r.write('rules/RULE-1.md', r.read('rules/RULE-1.md').replace('src/order.mjs', 'src/other.mjs')), /RULE-1: the change removes src\/order\.mjs from its area/],
    'rules folder moved': [(r) => (r.sh('mv', 'rules', 'store'), r.write('.factory/config.json', JSON.stringify({ ...JSON.parse(r.read('.factory/config.json')), rules: { enabled: true, dir: 'store' } }))), /rules\.lock: the change removes RULE-1's entry/],
  };
  for (const [name, [edit, why]] of Object.entries(edits)) {
    const r = locked(t);
    edit(r);
    r.write('src/order.mjs', 'export const status = "paid";\n');
    r.commit(name);
    const out = await gate(r, { check: recorder().check });
    assert.equal(out.status, 'failed', `${name}: ${gateReport(out)}`);
    assert.match(gateReport(out), why, name);
  }
  const off = locked(t);
  off.write('.factory/config.json', JSON.stringify({ ...JSON.parse(off.read('.factory/config.json')), rules: { enabled: false } }));
  off.write('src/order.mjs', 'export const status = "paid";\n');
  off.commit('rules off');
  // The change's own settings (rules off), as the CLI in CI loads them, and the CLI itself.
  const config = r2off(off);
  assert.equal(config.rules.enabled, false);
  const rec = recorder();
  assert.equal((await rulesGate(config, { base: 'main', seed: 1, count: 1, surface: async () => [], check: rec.check })).status, 'failed');
  assert.deepEqual(rec.asked, ['RULE-1'], 'the rules turned off in the change: RULE-1 is gated');
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: off.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout);
  assert.match(cli.stdout, /RULE-1 FAILED/, 'the CLI gates it too, though the change turned the rules off');
});

// F1 (council round 1): the lock and the approved rules change only through the owner's review. Each of these, made in
// a ticket's change, fails the rule check (the CLI exits 1): the lock deleted, the rules folder deleted, the statement
// and its lock entry rewritten together, a rule approved in the change with its own lock entry.
test('F1: a change that deletes rules.lock or the store, rewrites a statement with its lock, or approves a rule with its own lock entry fails the rule check', async (t) => {
  const cases = {
    'lock deleted': [(r) => fs.rmSync(path.join(r.dir, 'rules/rules.lock')), /rules\.lock: the change removes RULE-1's entry/],
    'store deleted': [(r) => fs.rmSync(path.join(r.dir, 'rules'), { recursive: true }), /RULE-1: the change removes its rule file/],
    'statement and lock rewritten': [(r) => {
      r.write('rules/RULE-1/formal/Rule/Spec.lean', r.read('rules/RULE-1/formal/Rule/Spec.lean').replace('step s = s', 'True'));
      const config = r.config();
      writeLock(config, { 'RULE-1': { version: 2, ...currentHash(config, findRule(config, 'RULE-1')) } });
    }, /rules\.lock: the change changes RULE-1's entry/],
    'rule approved in the change': [(r) => {
      writeRuleFile(r, 'RULE-2', { area: ['src/other.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
      writeLeanFormal(r, 'RULE-2');
      const config = r.config();
      writeLock(config, { ...readLock(config), 'RULE-2': { version: 1, ...currentHash(config, findRule(config, 'RULE-2')) } });
    }, /rules\.lock: the change adds RULE-2's entry[\s\S]*RULE-2: the change approves it/],
  };
  for (const [name, [edit, why]] of Object.entries(cases)) {
    const r = locked(t);
    edit(r);
    r.commit(name);
    const out = await gate(r, { check: recorder().check });
    assert.equal(out.status, 'failed', name);
    assert.match(gateReport(out), why, name);
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
    assert.equal(cli.status, 1, `${name}: the CLI (the CI job) fails: ${cli.stdout}`);
  }
});

// SOL-02 (council round 2): a git failure (here a git that fails `diff`, then one that fails `ls-tree`) fails the gate
// naming it; it never reads as an untouched area or an empty store.
test('SOL-02: a git failure listing the change or reading the base store fails the gate, CLI included', async (t) => {
  const real = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  for (const sub of ['diff', 'ls-tree']) {
    const r = locked(t);
    r.write('src/order.mjs', 'export const status = "paid";\n');
    r.commit('change');
    const bin = path.join(r.dir, '.bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nif [ "$1" = "${sub}" ]; then echo "fatal: ${sub} broke" >&2; exit 128; fi\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      const out = await rulesGate(r.config(), { base: 'main', seed: 1, count: 1, surface: async () => [], check: recorder().check });
      assert.equal(out.status, 'failed', sub);
      assert.match(gateReport(out), new RegExp(`git cannot read what the change did or what the base branch main approves \\(git ${sub} .*${sub} broke\\): the gate fails`), sub);
      const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env } });
      assert.equal(cli.status, 1, `${sub}: ${cli.stdout}`);
    } finally {
      process.env.PATH = saved;
    }
  }
});

// The owner's ruling, round 7: every rule's surface check runs on every change, and nothing else does (no proof).
test('SOL-02: a change outside every area and outside the rules folder runs no proof, only the surface check', async (t) => {
  const r = locked(t);
  r.write('src/other.mjs', 'export const x = 2;\n');
  r.commit('other');
  const rec = recorder();
  const out = await gate(r, { check: rec.check });
  assert.deepEqual(rec.asked, []);
  assert.deepEqual(out.results.map((x) => [x.rule, x.surfaceOnly]), [['RULE-1', true]], gateReport(out));
});

// Council round 7, limit 6: a model rule gets the surface-only check on every change too (the same code path as a native
// rule's): a change outside its area that its surface check refuses fails the gate, and no proof runs.
test('limit 6: a change outside a model rule\'s area runs its surface check, and a refusal fails the gate without a proof', async (t) => {
  const r = locked(t);
  r.write('src/other.mjs', 'export const x = 2;\n');
  r.commit('other');
  const rec = recorder();
  const out = await gate(r, { check: rec.check, surface: async () => ['setStatus (src/other.mjs:1) writes the rule\'s state'] });
  assert.deepEqual(rec.asked, [], 'no proof runs');
  assert.equal(out.status, 'failed', gateReport(out));
  assert.equal(gateReport(out), 'RULE-1 FAILED: surface: setStatus (src/other.mjs:1) writes the rule\'s state');
});

// A model rule whose adapter is still to come has no surface yet (its adapter's surface.json names the state): the
// surface-only result says it waits for the adapter, and nothing runs.
test('limit 6: a model rule whose adapter is pending waits for it on a change outside its area: no surface or proof runs', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  r.write('src/other.mjs', 'export const x = 1;\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(r, 'RULE-1');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule without its adapter');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/other.mjs', 'export const x = 2;\n');
  r.commit('other');
  const rec = recorder();
  let surfaced = 0;
  const out = await gate(r, { check: rec.check, surface: async () => (surfaced++, ['never asked']) });
  assert.deepEqual([rec.asked, surfaced], [[], 0]);
  assert.equal(out.status, 'passed', gateReport(out));
  assert.equal(gateReport(out), 'RULE-1 surface waits for its adapter (the change touches nothing of the rule\'s own: no proof runs)');
});

// SOL-12 (council round 2): every input that decides the gate's result comes from the base branch's settings: the case
// count, the toolchain folders, the trusted authors and the language servers. A change that sets its own (one case, a
// toolchain of its own, a server that answers nothing) is gated with the base's.
test('SOL-12: the case count, toolchains, trusted authors and language servers the gate uses are the base branch\'s, not the change\'s', async (t) => {
  const r = locked(t);
  // The base branch names the typescript pack's tooling folder (the factory's own install here), nothing else.
  r.sh('checkout', '-q', 'main');
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, rules: { enabled: true, toolchains: { typescript: ROOT }, approvals: { trustedAuthors: ['shop-bot[bot]'] } } }));
  r.commit('the base names its tooling and the account its approvals are recorded as');
  r.sh('checkout', '-q', '-B', 'change');
  r.write('.factory/config.json', JSON.stringify({ ...overlay, rules: { enabled: true, differentialTests: { inputs: 1 }, toolchains: { lean: '/tmp/the-change-s-lean' }, approvals: { trustedAuthors: ['mallory'] } }, lsp: { servers: [{ id: 'mine', command: 'true', extensions: ['.mjs'], languageIds: ['javascript'] }] } }));
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('the change sets its own gate inputs');
  const seen = {};
  const check = (config, rule, opts) => {
    opts.within?.({ ok: true, verdict: { status: 'proved' }, tool: 'lean' }, config.root);
    return { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] } };
  };
  const diff = (config, rule, { count }) => (Object.assign(seen, { count, toolchains: config.rules.toolchains, trusted: config.rules.approvals.trustedAuthors }), { ok: true, cases: count, differences: 0, seed: 1, failed: null });
  const surface = async (config) => ((seen.lsp = trustedLsp(config)), []);
  // The change's own settings, as a fresh process in its checkout loads them (loadConfig caches per checkout).
  const mine = JSON.parse(r.read('.factory/config.json'));
  const config = { ...r.config(), rules: { ...r.config().rules, ...mine.rules }, lsp: mine.lsp };
  assert.equal(config.rules.differentialTests.inputs, 1);
  const out = await rulesGate(config, { base: 'main', seed: 1, check, diff, surface });
  assert.equal(out.status, 'passed', gateReport(out));
  assert.deepEqual(seen, { count: 100000, toolchains: { typescript: ROOT }, trusted: ['shop-bot[bot]'], lsp: {} }, 'the base branch\'s settings over the defaults');
});

// T2 (council round 1): the approved hash is the base branch's, never the change's own lock. A change forked before the
// owner approved a new version of the statement still carries the old statement and the old lock entry, untouched: it
// is checked against the base's new hash, and fails at the hash until it takes the base.
test('T2: a change forked before a new version was approved is checked against the base branch\'s hash, not its own lock', async (t) => {
  const r = locked(t);
  r.sh('checkout', '-q', 'main');
  r.write('rules/RULE-1/formal/Rule/Spec.lean', r.read('rules/RULE-1/formal/Rule/Spec.lean').replace('step s = s', 'step s = s ∧ True'));
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 2, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('the owner approved version 2');
  r.sh('checkout', '-q', 'change');
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('a change forked at version 1');
  const out = await rulesGate(r.config(), { base: 'main', seed: 1, count: 1, surface: async () => [] });
  assert.equal(out.results.find((x) => x.rule === 'RULE-1')?.proof.failed?.step, 'hash', gateReport(out));
  assert.match(gateReport(out), /the statement's closure hashes to [0-9a-f]{12}, the approved hash is [0-9a-f]{12}/);
});

// T2 (council round 1): a base that does not resolve (a CI fetch that failed) fails the gate: it can tell neither what
// changed nor what is approved. Never a fallback to another branch, to HEAD, or to the change's own lock.
test('T2: a --base that does not resolve fails the gate (CLI exit 1), where the rules are on', async (t) => {
  const r = locked(t);
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('bug');
  const rec = recorder();
  const out = await gate(r, { base: 'origin/trunk', check: rec.check });
  assert.equal(out.status, 'no-base');
  assert.match(gateReport(out), /^the base origin\/trunk does not resolve here: the gate cannot tell what changed or what is approved, so it fails/);
  assert.deepEqual(rec.asked, []);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'origin/trunk'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  const none = tempRepo(t);
  assert.equal((await rulesGate(none.config(), { base: 'origin/trunk' })).status, 'off', 'a repository with no rules has nothing to gate');
});

// T6 (council round 1): the CI gate's off switch (GEN-21 AC1): off at the base and in the change, nothing runs.
test('T6: with the rules off at the base and in the change, the gate is off and checks nothing', async (t) => {
  const r = tempRepo(t, { rules: { enabled: false } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rules off');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('change');
  const rec = recorder();
  assert.equal((await gate(r, { check: rec.check })).status, 'off');
  assert.deepEqual(rec.asked, []);
});

// CC-1 (council round 1): the rule store's folder is one setting, `rules.dir`. A store elsewhere is gated like the
// default one, and no CI template names a store path of its own (the job runs `factory rules`, which reads the setting).
test('CC-1: a store in a non-default rules.dir is gated (CLI included); no CI template names a store path', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true, dir: 'proofs' } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  fs.renameSync(path.join(r.dir, 'rules'), path.join(r.dir, 'proofs'));
  r.commit('store in proofs/');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('change');
  const out = await gate(r, { check: recorder().check });
  assert.equal(out.status, 'failed');
  assert.match(gateReport(out), /^RULE-1 FAILED/, 'the rule in proofs/ is gated');
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, 'the CLI fails it too');
  const templates = fs.readdirSync(path.join(ROOT, 'templates/ci'), { recursive: true }).filter((f) => fs.statSync(path.join(ROOT, 'templates/ci', f)).isFile());
  const naming = templates.filter((f) => /rules\.lock|\brules\//.test(fs.readFileSync(path.join(ROOT, 'templates/ci', f), 'utf8')));
  assert.deepEqual(naming, [], 'no template hard-codes the store');
});

// FU6 (council round 2): the rule gate's engine is the one the base branch pins, never the change's own pin (as the
// review quorum runs the base's copy). The shared CI script on a change that pins another version: it installs the
// base's (here already in place, a stub that records its call), never fetching the change's.
// A fake engine's `bin/factory`, as a real one ships it (CI puts the engine's bin on PATH).
const fakeEngineBin = (dir) => fs.writeFileSync(path.join(dir, 'bin', 'factory'), '#!/bin/sh\nexec node "$(dirname "$0")/factory.mjs" "$@"\n', { mode: 0o755 });

test('FU6: the CI rule gate runs the engine the base branch pins, not the change\'s', (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('.factory/factory.json', JSON.stringify({ version: '1.0.0', source: 'https://example.invalid/factory.git' }));
  r.commit('base pins 1.0.0');
  r.sh('remote', 'add', 'origin', r.dir);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('.factory/factory.json', JSON.stringify({ version: '9.9.9', source: 'https://example.invalid/factory.git' }));
  r.commit('the change pins its own engine');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const calls = path.join(tmp, 'calls.txt');
  fs.mkdirSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin', 'factory.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  fakeEngineBin(path.join(tmp, 'ai-app-factory-1.0.0'));
  const run = spawnSync('bash', [ciScript(t), 'proven-rules'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: 'main', FACTORY_INSTALL_DIR: '' } });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  // The approvals read with the token, then the gate with its credentials removed (council round 7).
  assert.deepEqual(fs.readFileSync(calls, 'utf8').trim().split('\n').map((l) => l.replace(/ \/\S+$/, ' <file>')), ['rules install-toolchains --base origin/main', 'rules approvals --base origin/main --out <file>', 'rules credentials --base origin/main', 'rules gate --base origin/main --approvals <file>'], 'the base\'s engine (1.0.0) ran the gate');
  // (A token, so macOS's bash 3.2 has no empty array to trip on; CI's bash does not care.)
  const lint = spawnSync('bash', [ciScript(t), 'lint'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: 'main', FACTORY_INSTALL_DIR: '', FACTORY_TOKEN: 'none' } });
  assert.match(`${lint.stdout}${lint.stderr}`, /Could not fetch the factory v9\.9\.9/, 'every other job runs the change\'s own pin');
});

// N5 (council round 2): CI fetches the base branch and fails the rule gate's job when it cannot (no `|| true`); the CLI,
// given an explicit --base that does not resolve, fails whatever the change did to the store or the switch.
test('N5: a base the CI cannot fetch fails the rule gate\'s job before any engine runs', (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('.factory/factory.json', JSON.stringify({ version: '1.0.0', source: 'https://example.invalid/factory.git' }));
  r.commit('base');
  r.sh('remote', 'add', 'origin', r.dir);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const calls = path.join(tmp, 'calls.txt');
  fs.mkdirSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin', 'factory.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');\n`);
  fakeEngineBin(path.join(tmp, 'ai-app-factory-1.0.0'));
  const run = spawnSync('bash', [ciScript(t), 'proven-rules'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: 'trunk', FACTORY_INSTALL_DIR: '' } });
  assert.equal(run.status, 1, `${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /The base branch origin\/trunk could not be fetched: the rule gate fails closed/);
  assert.equal(fs.existsSync(calls), false, 'no engine ran');
  const ok = spawnSync('bash', [ciScript(t), 'proven-rules'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: 'main', FACTORY_INSTALL_DIR: '' } });
  assert.equal(ok.status, 0, `the base fetched, the gate runs: ${ok.stdout}${ok.stderr}`);
  for (const ci of ['templates/ci/gitlab-ci/factory-setup.yml', 'templates/ci/azure-pipelines/templates/factory-setup.yml', 'templates/ci/shared/factory-ci.sh']) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, ci), 'utf8'), /git fetch[^\n]*\|\|\s*true/, `${ci} never ignores a failed fetch`);
});

test('N5: an explicit --base that does not resolve fails the CLI even when the change removes the store and turns the rules off', async (t) => {
  const r = locked(t);
  r.sh('rm', '-q', '-r', 'rules');
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, rules: { ...overlay.rules, enabled: false } }));
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('no store, rules off, a bug');
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'origin/trunk'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout + cli.stderr, /the base origin\/trunk does not resolve here/);
  assert.equal((await rulesGate(r2off(r), { base: 'origin/trunk', strictBase: true })).status, 'no-base');
  assert.equal((await rulesGate(r2off(r), { base: 'origin/trunk' })).status, 'off', 'without an explicit base (a local run), the checkout\'s own switch decides');
  const control = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(control.status, 1, 'the base resolves: its rule gates the change');
});

// N3 (council round 2): a file moved out of a rule's area is listed under both its paths (--no-renames), so the rule
// is selected; git's rename detection would list only the new path, and the gate would say no rule is touched. The area
// is a folder that keeps other files, so the move leaves the store valid and only the selection can catch it.
test('N3: moving a guarded file out of the rule\'s area, with an edit, selects the rule (CLI included); ticketGate too', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  // A file git's rename detection sees as moved (most of it unchanged), and another file that keeps the area valid.
  const lines = Array.from({ length: 30 }, (_, i) => `export const step${i} = (s) => s;`);
  r.write('src/order/status.mjs', ['export const status = "submitted";', ...lines, ''].join('\n'));
  r.write('src/order/index.mjs', 'export const area = true;\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/order/**'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(r, 'RULE-1');
  r.write('rules/RULE-1/adapter/code/ops.mjs', 'export const ops = 1;\n');
  writeLock(r.config(), { 'RULE-1': { version: 1, ...currentHash(r.config(), findRule(r.config(), 'RULE-1')) } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  r.sh('mv', 'src/order/status.mjs', 'src/status.mjs');
  r.write('src/status.mjs', ['export const status = "paid";', ...lines, ''].join('\n'));
  r.commit('move and edit');
  assert.match(r.sh('diff', '--name-status', '-M', 'main', 'HEAD').stdout, /^R\d+\tsrc\/order\/status\.mjs\tsrc\/status\.mjs$/m, 'git sees a rename');
  const rec = recorder();
  const out = await gate(r, { check: rec.check });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.deepEqual(rec.asked, ['RULE-1']);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /RULE-1 FAILED/);
  // The ticket's proof stage lists the changes the same way (it is given no file list).
  const proved = [];
  const waits = await ticketGate(r.config(), { launch: ticketWorker, story: 'DEMO-1', base: 'main', seed: 1, count: 1, surface: async () => [], prove: async (rule) => (proved.push(rule.id), { status: 'open', failed: { step: 'hash', detail: 'recorded' } }) });
  assert.equal(waits?.outcome, UNPROVED, JSON.stringify(waits));
  assert.deepEqual(proved, ['RULE-1']);
});

// N7 (council round 2): the ticket's proof stage fails closed where the gate cannot run: a base that does not resolve,
// and a selected rule whose proof tool is no kernel the gate knows (turned into a pass, it would let the ticket through).
test('N7: ticketGate on a base that does not resolve, and on a rule with an unknown proof tool, makes the ticket wait', async (t) => {
  const r = locked(t);
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('bug');
  const proved = [];
  const prove = async (rule) => (proved.push(rule.id), { status: 'proved', failed: null });
  const nobase = await ticketGate(r.config(), { launch: ticketWorker, story: 'DEMO-1', base: 'origin/trunk', seed: 1, count: 1, surface: async () => [], prove });
  assert.equal(nobase?.outcome, UNPROVED);
  assert.match(nobase.reason, /the base origin\/trunk does not resolve here/);
  assert.deepEqual(proved, [], 'nothing is proved against an unknown base');
  // The base branch's rule names a proof tool the gate has no kernel for.
  const u = locked(t);
  u.sh('checkout', '-q', 'main');
  u.write('rules/RULE-1.md', u.read('rules/RULE-1.md').replace(/tool: lean/, 'tool: coq'));
  u.commit('an unknown tool');
  u.sh('checkout', '-q', '-B', 'change');
  u.write('src/order.mjs', 'export const status = "paid";\n');
  u.commit('bug');
  const unknown = await ticketGate(u.config(), { launch: ticketWorker, story: 'DEMO-2', base: 'main', seed: 1, count: 1, surface: async () => [], prove });
  assert.equal(unknown?.outcome, UNPROVED, JSON.stringify(unknown));
  assert.match(unknown.reason, /RULE-1/);
  assert.deepEqual(proved, [], 'a rule with no kernel is never proved');
  const gated = await rulesGate(u.config(), { base: 'main', seed: 1, count: 1, surface: async () => [] });
  assert.equal(gated.results[0]?.proof.failed?.step, 'kernel', gateReport(gated));
  assert.match(gateReport(gated), /no proof kernel "coq"/);
});

// N4 (council round 2): the surface check's language server settings (its servers, their arguments and the load
// timeout) are the base branch's under the gate, never the change's; and a server that runs a file inside the checkout
// (one the change could ship) is refused wherever it is named. The real attack, through the CLI on a verifier's fixture,
// is in native-gate.test.mjs.
test('N4: the gate\'s language server settings are the base branch\'s, and a server inside the checkout is refused', async (t) => {
  const FAKE = path.join(ROOT, 'scripts/rules/test/fixtures/fake-lsp.mjs');
  const server = (args) => ({ id: 'shop', command: 'node', args, extensions: ['.mjs'], languageIds: ['javascript'] });
  const r = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [server([FAKE])], loadTimeoutSec: 120 } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  r.commit('base');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('tools/lsp.mjs', '// the change\'s own server\n');
  const overlay = JSON.parse(r.read('.factory/config.json'));
  const mine = { servers: [server(['${worktree}/tools/lsp.mjs'])], loadTimeoutSec: 1 };
  r.write('.factory/config.json', JSON.stringify({ ...overlay, lsp: mine }));
  r.commit('the change names its own server');
  const gated = await surfaceServer(trustedConfig({ ...r.config(), lsp: mine }, baseStore(r.config(), 'main')), null, 'src/order.mjs');
  assert.deepEqual([gated.args, gated.loadTimeoutSec], [[FAKE], 120], 'the base branch\'s server and load timeout');
  // A base branch (or, outside the gate, a checkout) that names a server inside the checkout: refused, failing closed.
  const inside = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [server(['${worktree}/tools/lsp.mjs'])] } });
  inside.write('tools/lsp.mjs', '// a server in the repository\n');
  inside.write('src/order.mjs', 'export const status = "submitted";\n');
  inside.commit('a server in the repository');
  const refused = /the shop language server runs \S*tools\/lsp\.mjs, inside the checkout: the surface check runs only a server from outside it/;
  await assert.rejects(surfaceServer(trustedConfig(inside.config(), baseStore(inside.config(), 'main')), null, 'src/order.mjs'), refused);
  await assert.rejects(surfaceServer(inside.config(), null, 'src/order.mjs'), refused);
  // A command the checkout's node_modules/.bin resolves is inside it too.
  const bin = tempRepo(t, { rules: { enabled: true }, lsp: { servers: [{ ...server([]), command: 'shop-langserver' }] } });
  bin.write('node_modules/.bin/shop-langserver', '#!/bin/sh\n');
  fs.chmodSync(path.join(bin.dir, 'node_modules/.bin/shop-langserver'), 0o755);
  bin.commit('base');
  await assert.rejects(surfaceServer(trustedConfig(bin.config(), baseStore(bin.config(), 'main')), null, 'src/order.mjs'), /runs \S*node_modules\/\.bin\/shop-langserver, inside the checkout/);
});

// SOL-02 (council round 3): git quotes a path with non-ASCII characters or spaces in its line output ("src/caf\303\251.mjs"),
// so the gate reads its lists NUL-separated (-z): an edit only to such a file in a rule's area selects the rule.
test('SOL-02: an edit only to an area file with non-ASCII characters or spaces in its path selects the rule (CLI included)', async (t) => {
  for (const file of ['src/café.mjs', 'src/my order.mjs']) {
    const r = tempRepo(t, { rules: { enabled: true } });
    r.write(file, 'export const status = "submitted";\n');
    writeRuleFile(r, 'RULE-1', { area: [file], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
    writeLeanFormal(r, 'RULE-1');
    r.write('rules/RULE-1/adapter/code/ops.mjs', 'export const ops = 1;\n');
    writeLock(r.config(), { 'RULE-1': { version: 1, ...currentHash(r.config(), findRule(r.config(), 'RULE-1')) } });
    r.commit('rule');
    r.sh('checkout', '-q', '-b', 'change');
    r.write(file, 'export const status = "paid";\n');
    r.commit('edit');
    assert.match(r.sh('diff', '--name-only', 'main', 'HEAD').stdout, file.includes(' ') ? /my order/ : /"src\/caf\\303\\251\.mjs"/, 'git quotes or keeps it in its line output');
    const rec = recorder();
    const out = await gate(r, { check: rec.check });
    assert.deepEqual(rec.asked, ['RULE-1'], `${file}: ${gateReport(out)}`);
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
    assert.equal(cli.status, 1, `${file}: ${cli.stdout}`);
    assert.doesNotMatch(cli.stdout, /touches no proven rule's area/);
  }
});

// SOL-12 (council round 3): the ticket's proof stage reads the verifier settings from the base branch exactly as CI does:
// both entry points run the checker and the differential runner with the gate's one trusted config (trustedConfig).
test('SOL-12: CI and the ticket proof stage give the checker and the differential runner the base branch\'s settings', async (t) => {
  const r = locked(t);
  r.sh('checkout', '-q', 'main');
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, rules: { enabled: true, toolchains: { lean: '/approved/lean', typescript: ROOT }, differentialTests: { inputs: 2000, timeoutSec: 45 } } }));
  r.commit('the base\'s verifier settings');
  r.sh('checkout', '-q', '-B', 'change');
  const mine = { ...overlay, rules: { enabled: true, toolchains: { lean: '/checkout/lean' }, differentialTests: { inputs: 1000, timeoutSec: 5 } } };
  r.write('.factory/config.json', JSON.stringify(mine));
  r.write('src/order.mjs', 'export const status = "paid";\n');
  r.commit('the change\'s own settings');
  const config = { ...r.config(), rules: { ...r.config().rules, ...mine.rules } };
  const seen = [];
  const check = (cfg, rule, opts) => {
    seen.push({ checker: cfg.rules.toolchains.lean });
    const result = { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean' };
    opts.within?.(result, cfg.root);
    return result;
  };
  const diff = (cfg, rule, { count }) => (seen.push({ runner: cfg.rules.toolchains.lean, timeoutSec: cfg.rules.differentialTests.timeoutSec, count }), { ok: true, cases: count, differences: 0, seed: 1, failed: null });
  const ci = await rulesGate(config, { base: 'main', seed: 1, check, diff, surface: async () => [] });
  assert.equal(ci.status, 'passed', gateReport(ci));
  const fromCi = seen.splice(0);
  assert.equal(await ticketGate(config, { launch: ticketWorker, story: 'DEMO-1', base: 'main', seed: 1, check, diff, surface: async () => [] }), null);
  assert.deepEqual(seen, fromCi, 'the ticket stage sees what CI sees');
  assert.deepEqual(fromCi, [{ checker: '/approved/lean' }, { runner: '/approved/lean', timeoutSec: 45, count: 2000 }]);
});

// SOL-11 (council round 3): a model rule approved before its differential-test adapter exists (its lock entry has no
// adapter hash, and no adapter is in the checkout). A change to the store alone (its approval, its proofs) gates its proof
// and passes with the differential part pending; a change to application code in its area fails until the adapter's own
// review brings it. An adapter the base approved and the change deleted is not pending.
test('SOL-11: a model rule whose adapter is pending: its approval passes on its proof alone; application code in its area waits for the adapter', async (t) => {
  const pending = (t2) => {
    const r = tempRepo(t2, { rules: { enabled: true } });
    r.write('src/order.mjs', 'export const status = "submitted";\n');
    writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
    writeLeanFormal(r, 'RULE-1');
    writeLock(r.config(), { 'RULE-1': { version: 1, ...currentHash(r.config(), findRule(r.config(), 'RULE-1')) } });
    assert.equal(readLock(r.config())['RULE-1'].adapterHash, null, 'approved without an adapter');
    r.commit('rule, adapter pending');
    r.sh('checkout', '-q', '-b', 'change');
    return r;
  };
  const proofsOnly = pending(t);
  proofsOnly.write('rules/RULE-1/formal/Rule/Proofs.lean', `${proofsOnly.read('rules/RULE-1/formal/Rule/Proofs.lean')}\n-- tidied\n`);
  proofsOnly.commit('the proofs');
  const rec = recorder();
  const passing = (config, rule) => (rec.asked.push(rule.id), { ok: true, failed: null, theorems: [], verdict: { status: 'proved', refuted: [], open: [] }, tool: 'lean' });
  const surfaced = [];
  const ok = await gate(proofsOnly, { check: passing, surface: async (...a) => (surfaced.push(a), []) });
  assert.equal(ok.status, 'passed', gateReport(ok));
  assert.equal(gateReport(ok), 'RULE-1 passed: proved; the differential-test adapter is pending (its own review brings it; until then a change to application code in the area waits for it)');
  assert.deepEqual([rec.asked, surfaced], [['RULE-1'], []], 'its proof is checked; no surface check or differential test runs');
  const openProof = await gate(proofsOnly, { check: () => ({ ok: false, failed: { step: 'kernel', detail: 'open goal' }, theorems: [], verdict: { status: 'open', refuted: [], open: [] } }) });
  assert.equal(openProof.status, 'failed', 'its proof still gates');
  const code = pending(t);
  code.write('src/order.mjs', 'export const status = "paid";\n');
  code.commit('application code in the area');
  const waits = await gate(code, { check: passing });
  assert.equal(waits.status, 'failed');
  assert.match(gateReport(waits), /^RULE-1 FAILED: its proof is open \(adapter pending: RULE-1's differential-test adapter is pending \(its own review brings it\): the change edits src\/order\.mjs in its area, which waits for it\)/);
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: code.dir, encoding: 'utf8' });
  assert.equal(cli.status, 1, cli.stdout);
  // An approved adapter deleted in the change is not pending.
  const deleted = locked(t);
  fs.rmSync(path.join(deleted.dir, 'rules/RULE-1/adapter'), { recursive: true });
  deleted.commit('adapter deleted');
  const out = await gate(deleted, { check: passing, surface: async () => [] });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.doesNotMatch(gateReport(out), /pending/);
});

// SOL-15 (council round 3): no action or script the change controls runs in the rule gate's job. The shared CI script
// runs the base branch's toolchain.sh (the change's edit of it never runs) and fails when the base pins no factory; every
// provider's rule-gate job takes its setup, its toolchain and (for the shared-script CIs) the script itself from the base.
test('SOL-15: the rule gate\'s CI job runs the base branch\'s toolchain and script, never the change\'s, and fails without a base pin', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const marker = path.join(tmp, 'toolchain.txt');
  fs.mkdirSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin', 'factory.mjs'), '');
  fakeEngineBin(path.join(tmp, 'ai-app-factory-1.0.0'));
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('.factory/factory.json', JSON.stringify({ version: '1.0.0', source: 'https://example.invalid/factory.git' }));
  r.write('.factory/ci/toolchain.sh', `echo base >> ${JSON.stringify(marker)}\n`);
  r.commit('base: the factory and its toolchain');
  r.sh('remote', 'add', 'origin', r.dir);
  r.sh('checkout', '-q', '-b', 'change');
  r.write('.factory/ci/toolchain.sh', `echo change >> ${JSON.stringify(marker)}\n`);
  r.commit('the change edits the toolchain');
  const ci = (dir, base) => spawnSync('bash', [ciScript(t), 'proven-rules'], { cwd: dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: base, FACTORY_INSTALL_DIR: '' } });
  const run = ci(r.dir, 'main');
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'base\n', 'the base\'s toolchain ran, the change\'s never');
  // A base that pins no factory: the job fails closed, never running the change's pin.
  const bare = tempRepo(t, { rules: { enabled: true } });
  bare.commit('a base without the factory');
  bare.sh('remote', 'add', 'origin', bare.dir);
  bare.sh('checkout', '-q', '-b', 'change');
  bare.write('.factory/factory.json', JSON.stringify({ version: '1.0.0', source: 'https://example.invalid/factory.git' }));
  bare.commit('the change brings its own pin');
  const unpinned = ci(bare.dir, 'main');
  assert.equal(unpinned.status, 1, `${unpinned.stdout}${unpinned.stderr}`);
  assert.match(unpinned.stdout, /The base branch origin\/main pins no factory \(\.factory\/factory\.json\): the rule gate runs only the engine the base pins, so it fails closed/);
});

test('SOL-15: every other provider\'s rule-gate job uses no setup, toolchain or script of the change\'s checkout', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, 'templates/ci', f), 'utf8');
  const gitlab = read('gitlab-ci/factory-gate.yml');
  const glJob = gitlab.slice(gitlab.indexOf('factory-proven-rules:'));
  assert.doesNotMatch(glJob.slice(0, glJob.indexOf('\n\n') > 0 ? glJob.indexOf('\n\n') : undefined), /\. \.factory\/ci\/toolchain\.sh/);
  const azure = read('azure-pipelines/factory-pr.yml');
  const azJob = azure.slice(azure.indexOf('- job: proven_rules'));
  assert.doesNotMatch(azJob.slice(0, azJob.indexOf('\n- job:') > 0 ? azJob.indexOf('\n- job:') : undefined), /\. \.factory\/ci\/toolchain\.sh/);
  for (const f of ['circleci/config.yml', 'bitbucket-pipelines/bitbucket-pipelines.yml', 'jenkins/Jenkinsfile.factory']) {
    assert.doesNotMatch(read(f), /bash \.factory\/ci\/factory-ci\.sh proven-rules/, `${f} runs the base's script for the rule gate`);
    assert.match(read(f), /# factory:base\n\s*# factory:base-gate\n/, `${f} runs it through the shared snippets`);
  }
  assert.match(read('shared/base-gate.sh'), /git show "origin\/\$base:\.factory\/ci\/factory-ci\.sh" > "\$script" && FACTORY_BASE="\$base" bash "\$script" proven-rules/);
  const shared = read('shared/factory-ci.sh');
  assert.match(shared.slice(shared.indexOf('  proven-rules)')), /^ {2}proven-rules\)\n {4}base_toolchain;/);
});

// The rule gate never runs a program the change puts on its own PATH: a checkout's `project.toolPaths` are its branch's
// settings, so only absolute folders outside the checkout are added to PATH. A change that names its own folder (relative,
// or absolute inside the checkout) with a `git` in it: the gate runs the system's git, never the change's.
test('a change\'s project.toolPaths cannot put its own programs on the gate\'s PATH', (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/order.mjs', 'export const status = "submitted";\n');
  r.commit('base');
  r.sh('checkout', '-q', '-b', 'change');
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'toolpath-')), 'ran');
  t.after(() => fs.rmSync(path.dirname(marker), { recursive: true, force: true }));
  for (const dir of ['evil', 'evil2']) r.write(`${dir}/git`, `#!/bin/sh\necho ran >> ${JSON.stringify(marker)}\nexec /usr/bin/env -i PATH=/usr/bin:/bin git "$@"\n`);
  for (const dir of ['evil', 'evil2']) fs.chmodSync(path.join(r.dir, dir, 'git'), 0o755);
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, project: { toolPaths: ['evil', path.join(r.dir, 'evil2')] } }));
  r.commit('the change names its own tool folders');
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
  assert.ok([0, 1].includes(cli.status), cli.stderr);
  assert.equal(fs.existsSync(marker), false, 'the change\'s git never ran');
  const env = { PATH: '/usr/bin' };
  // A relative folder means whatever folder the command later runs in: refused even when it names one outside.
  const outside = path.relative(process.cwd(), path.dirname(marker));
  ensureToolPath(['relative', outside, path.join(r.dir, 'evil'), os.tmpdir()], env, { root: r.dir });
  assert.equal(env.PATH, `${os.tmpdir()}${path.delimiter}/usr/bin`, 'only an absolute folder outside the checkout');
});

// The owner's ruling (council round 3): on GitHub the rule gate runs from the target branch's own workflow
// (pull_request_target), so the pull request cannot change the job that judges it. The job reads only, holds no secret,
// installs the target branch's toolchain before the pull request's code exists on disk, checks that code out as data
// into a folder of its own with no credential left in it, and after that runs nothing but the gate's own command (the
// engine the target branch pins, which runs the change's code only inside its sandbox).
test('GitHub: the rule gate runs from the base branch\'s workflow, and never runs anything from the head outside the sandbox', () => {
  const file = (f) => fs.readFileSync(path.join(ROOT, 'templates/ci/github-actions/workflows', f), 'utf8');
  const doc = parse(file('rule-gate.yml'));
  assert.deepEqual(Object.keys(doc.on), ['pull_request_target'], 'only from the target branch\'s definition');
  assert.deepEqual(doc.permissions, { contents: 'read', issues: 'read' }, 'read only');
  const { factory, 'proven-rules': gate } = doc.jobs;
  const head = (step) => /pull_request\.head|\.factory-change/.test(JSON.stringify(step));
  assert.ok(factory.steps.every((s) => !head(s)), 'the job that holds FACTORY_TOKEN never sees the pull request\'s code');
  assert.doesNotMatch(JSON.stringify(gate), /secrets\./, 'the gate job holds no secret');
  const at = gate.steps.findIndex(head);
  const checkout = gate.steps[at];
  assert.equal(checkout.uses, 'actions/checkout@v4');
  assert.deepEqual([checkout.with.ref, checkout.with.path, checkout.with['persist-credentials']], ['${{ github.event.pull_request.head.sha }}', '.factory-change', false]);
  const before = gate.steps.slice(0, at);
  assert.ok(before.some((s) => s.uses === './.github/actions/factory-toolchain'), 'the toolchain runs before the change is on disk');
  // The target branch as it is now, not the event's base.sha (the base when the pull request was opened or last pushed,
  // which a reopen keeps): the engine and the toolchain are the ones of the branch whose lock the gate reads.
  const trusted = [...factory.steps, ...before].filter((s) => s.uses === 'actions/checkout@v4');
  assert.ok(before.every((s) => !head(s)) && trusted.length === 2 && trusted.every((s) => s.with.ref === '${{ github.event.pull_request.base.ref }}'));
  assert.match(JSON.stringify(before), /factory-engine/, 'the engine is the one the base-pinned job built');
  const after = gate.steps.slice(at + 1);
  // The gate's two commands are the shared snippet (templates/ci/shared/rule-gate.sh), filled at render.
  const gateRun = 'PATH="$FACTORY_HOME/bin:$PATH"\ngate_base="origin/$BASE_REF"\n# factory:rule-gate\n';
  assert.deepEqual(after.map((s) => [s.uses ?? null, s['working-directory'], s.run]), [[null, '.factory-change', gateRun]], 'nothing but the gate after the change is on disk');
  assert.ok(gate.steps.every((s) => !/factory-change/.test(s.uses ?? '')), 'no action from the change\'s folder');
  // The engine reaches the gate step only through that step's own environment: nothing is written to GITHUB_ENV or
  // GITHUB_PATH, which would carry into every later step (zizmor's github-env blocks it on a pull_request_target job).
  assert.equal(after[0].env.FACTORY_HOME, '${{ runner.temp }}/ai-app-factory');
  assert.doesNotMatch(JSON.stringify(gate), /GITHUB_(ENV|PATH)/);
  assert.equal(parse(file('gate.yml')).jobs['proven-rules'], undefined, 'no rule gate on the pull request\'s own definition');
});

// The owner's ruling (council round 3): the target branch's toolchain script never runs where it could build the change,
// even by accident. On GitLab, Azure and the shared-script CIs the change is on disk before the job starts, so the script
// runs from an empty folder with the variables that locate the checkout unset (and set again after it); what it exports
// stays for the gate.
test('the base branch\'s toolchain script runs away from the change\'s checkout, its exports kept', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ci-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const marker = path.join(tmp, 'toolchain.txt');
  const calls = path.join(tmp, 'calls.txt');
  fs.mkdirSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ai-app-factory-1.0.0', 'bin', 'factory.mjs'), `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(calls)}, process.env.FROM_TOOLCHAIN + ' ' + process.env.CI_PROJECT_DIR + '\\n');\n`);
  fakeEngineBin(path.join(tmp, 'ai-app-factory-1.0.0'));
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('.factory/factory.json', JSON.stringify({ version: '1.0.0', source: 'https://example.invalid/factory.git' }));
  r.write('.factory/ci/toolchain.sh', `pwd -P >> ${JSON.stringify(marker)}\necho "\${CI_PROJECT_DIR:-unset}" >> ${JSON.stringify(marker)}\nexport FROM_TOOLCHAIN=installed\n`);
  r.commit('base: the factory and its toolchain');
  r.sh('remote', 'add', 'origin', r.dir);
  const run = spawnSync('bash', [ciScript(t), 'proven-rules'], { cwd: r.dir, encoding: 'utf8', env: { ...process.env, TMPDIR: tmp, FACTORY_BASE: 'main', FACTORY_INSTALL_DIR: '', CI_PROJECT_DIR: r.dir } });
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  const [cwd, located] = fs.readFileSync(marker, 'utf8').trim().split('\n');
  const checkout = fs.realpathSync(r.dir);
  assert.ok(cwd !== checkout && !cwd.startsWith(`${checkout}${path.sep}`), `it ran in ${cwd}`);
  assert.equal(located, 'unset', 'the checkout\'s location is not given to it');
  assert.deepEqual([...new Set(fs.readFileSync(calls, 'utf8').trim().split('\n'))], [`installed ${r.dir}`], 'the gate gets its exports, and the location back');
});

// H2 (council round 13 rescore, tests seat): a rule's area can be a glob, so an earlier merged ticket can add a file of a
// second language under it (a Python helper beside the TypeScript order). The base area's files then choose a pack by
// pack order (python before typescript); the gate judges the rule with the pack its lock entry was approved with.
test('H2: with a second language\'s file in a globbed area, the gate judges the rule with its locked pack, not the base area\'s first', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/orders/order.mjs', 'export const status = "submitted";\n');
  r.write('src/orders/helper.py', 'X = 1\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/orders/**'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(r, 'RULE-1');
  r.write('rules/RULE-1/adapter/code/ops.mjs', 'export const ops = 1;\n');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')), pack: 'typescript' } });
  r.commit('rule');
  r.sh('checkout', '-q', '-b', 'change');
  // The rule as the gate assembles it (gate.mjs gateSelected): the base branch's store, then its lock entry.
  const store = baseStore(r.config(), 'main');
  const [rule] = gatedRules(trustedConfig(r.config(), store), { changed: ['src/orders/order.mjs'], store });
  assert.equal(rule.basePack, 'python', 'the base area\'s files choose python first');
  assert.equal(rulePack(r.config(), { ...rule, locked: readLock(r.config())['RULE-1'] }), 'typescript');
});
