// featureVerification.scenarioLoad "harness" in demo recordings: the test suite never loads a scenario, so the harness
// loads each ticket's scenario (the branch checkout's folder, by absolute path) on the stack before recording that
// ticket's specs, the bug's before-the-fix run on the base stack included. With the default "tests" nothing changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { produceLocal } from '../lib/local.mjs';

const SCENARIOS = '.factory/stack/scenarios';
const VIDEOS = 'artifacts/e2e-videos';
const BASE = '/base-checkout';
const temps = [];
after(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const caseOf = (id, plan) => ({ id, plan, type: 'happy', layer: 'e2e', priority: 'P1', covers: '["AC1"]', coversCount: 1, firstAc: 1, demo: '', title: id, why: '', file: null });

// A checkout with the given specs (each naming its case ids) and plan cases.
function checkout(specs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-video-scenario-'));
  temps.push(root);
  for (const [file, ids] of Object.entries(specs)) write(root, file, `${ids.map((id) => `test('${id} works', async () => { await reproduction(); });`).join('\n')}\n`);
  const cases = Object.values(specs).flat().map((id) => caseOf(id, /^TC-(.+)-\d+$/.exec(id)[1]));
  return { root, cases };
}

// Runs the local step with stubbed stack, recorder and loader. The recorder acts like the e2e reporter: it replaces the
// videos folder on every run and lists each spec's test, failed, with its kept video (kept and listed, never rendered).
async function deliver({ root, cases, specs, key = 'feat/x', tickets = null, plans = [], scope = { video: true, api: false }, scenarioLoad, loadError = () => null, defaultLoader = false, env = process.env }) {
  const calls = [];
  const logs = [];
  const published = [];
  const tag = (dir) => (dir === BASE ? 'base' : dir === root ? 'branch' : String(dir));
  const deps = {
    tools: { ffmpeg: '/bin/true', narration: null, narrationWhyOff: 'narration is off', settings: { pacing: { stepDelaySec: 0.01, holdSec: 0.01, typeDelaySec: 0.01, cursorSec: 0.01 } } },
    publish: (o) => published.push(fs.readFileSync(path.join(o.stageDir, 'section.md'), 'utf8')),
    scope,
    specs,
    cases,
    baseCheckout: () => ({ dir: BASE, sha: 'abc1234def5678', created: false }),
    stackUp: async (dir) => (calls.push(`up ${tag(dir)}`), 0),
    stackHealthy: () => true,
    stackDown: (dir) => calls.push(`down ${tag(dir)}`),
    ...(defaultLoader ? {} : {
      loadScenario: async (stackRoot, file) => {
        calls.push(`load ${tag(stackRoot)} ${file}`);
        return loadError(tag(stackRoot), path.basename(file));
      },
    }),
    sh: (cmd, env) => {
      const files = [...cmd.matchAll(/"([^"]+\.spec\.ts)"/g)].map((m) => m[1]);
      const grep = / --grep "([^"]+)"/.exec(cmd)?.[1];
      calls.push(`record ${env.TESTSTACK_ROOT ? tag(env.TESTSTACK_ROOT) : 'branch'} ${files.join(' ')}${grep ? ` --grep ${grep}` : ''}`);
      const dir = path.join(root, VIDEOS);
      fs.rmSync(dir, { recursive: true, force: true });
      const tests = files.map((f) => {
        const video = `p/${path.basename(f, '.spec.ts')}.webm`;
        write(dir, video, 'webm');
        write(dir, `${video}.png`, 'png');
        return { title: `${path.basename(f)} test`, titlePath: ['', 'p', f, `${path.basename(f)} test`], file: f, project: 'p', ok: false, retry: 0, videos: [video], keyframes: [{ label: 'failure', path: `${video}.png` }] };
      });
      write(dir, 'manifest.json', JSON.stringify({ tests }));
      return 1;
    },
    runAgent: () => {
      throw new Error('no agent in this test');
    },
    postComment: () => {
      throw new Error('no comment in this test');
    },
  };
  const config = { prVideo: { specPatterns: ['e2e/*.spec.ts'], recordCmd: 'record {specs}' }, ...(scenarioLoad ? { featureVerification: { scenarioLoad } } : {}) };
  const r = await produceLocal({ root, config, base: 'main', key, tickets, plans, headSha: 'f00dfeed', host: { repo: 'acme/shop', fileUrl: (f, b) => `https://host/${b}/${f}` }, deps, log: (m) => logs.push(m), env });
  return { r, calls, logs, section: published.at(-1) };
}

test('harness mode loads the branch scenario before the before run and before the branch run', async () => {
  const { root, cases } = checkout({ 'e2e/bug-7.spec.ts': ['TC-BUG-7-01'] });
  const scenario = path.join(root, SCENARIOS, 'bug-7');
  const ui = await deliver({ root, cases, specs: ['e2e/bug-7.spec.ts'], key: 'fix/bug-7', scenarioLoad: 'harness' });
  // The base stack gets the branch's scenario folder (absolute), loaded after the stack is up and before the recording.
  assert.deepEqual(ui.calls, [
    'up base',
    `load base ${scenario}`,
    'record base e2e/bug-7.spec.ts --grep TC-BUG-7-01',
    'down base',
    'up branch',
    `load branch ${scenario}`,
    'record branch e2e/bug-7.spec.ts',
    'down branch',
  ]);
  // Both runs' recordings are still read: the before run's from its own folder, the branch's listed with their paths.
  assert.ok(fs.existsSync(path.join(root, `${VIDEOS}-before`, 'manifest.json')));
  const failed = ui.r.entries.find((e) => e.file === 'e2e/bug-7.spec.ts' && e.failed);
  assert.ok(failed && fs.existsSync(failed.kept), JSON.stringify(ui.r.entries));

  // A backend bug (no video): its reproduction cases on the base and on the branch, each after the scenario loads.
  const backend = await deliver({ root, cases, specs: ['e2e/bug-7.spec.ts'], key: 'fix/bug-7', scope: { video: false, api: true }, scenarioLoad: 'harness' });
  assert.deepEqual(backend.calls, [
    'up base',
    `load base ${scenario}`,
    'record base e2e/bug-7.spec.ts --grep TC-BUG-7-01',
    'down base',
    'up branch',
    `load branch ${scenario}`,
    'record branch e2e/bug-7.spec.ts --grep TC-BUG-7-01',
    'down branch',
  ]);
});

test('two tickets in one PR are recorded one after the other, each after its own scenario', async () => {
  const { root, cases } = checkout({ 'e2e/brand-2.spec.ts': ['TC-BRAND-2-01'], 'e2e/cart-3.spec.ts': ['TC-CART-3-01'], 'e2e/smoke.spec.ts': [] });
  const specs = ['e2e/brand-2.spec.ts', 'e2e/cart-3.spec.ts', 'e2e/smoke.spec.ts'];
  const { r, calls } = await deliver({ root, cases, specs, key: 'feat/cart-3-checkout', scenarioLoad: 'harness' });
  // The spec with no ticket's case goes under the PR's own ticket (the key in the branch name).
  assert.deepEqual(calls, [
    'up branch',
    `load branch ${path.join(root, SCENARIOS, 'brand-2')}`,
    'record branch e2e/brand-2.spec.ts',
    `load branch ${path.join(root, SCENARIOS, 'cart-3')}`,
    'record branch e2e/cart-3.spec.ts e2e/smoke.spec.ts',
    'down branch',
  ]);
  // Every group's recordings survive the next group's run: one manifest lists them all, with paths that resolve.
  const manifest = JSON.parse(fs.readFileSync(path.join(root, VIDEOS, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.tests.map((t) => t.file), specs);
  for (const t of manifest.tests) for (const p of [...t.videos, ...t.keyframes.map((k) => k.path)]) assert.ok(fs.existsSync(path.join(root, VIDEOS, p)), p);
  assert.deepEqual(r.entries.filter((e) => e.failed).map((e) => [e.file, fs.existsSync(e.kept)]), specs.map((s) => [s, true]));
});

test('a failed load marks the video failed and says why', async () => {
  const { root, cases } = checkout({ 'e2e/brand-2.spec.ts': ['TC-BRAND-2-01'], 'e2e/cart-3.spec.ts': ['TC-CART-3-01'] });
  const why = (name) => `The harness could not load the scenario ${name} (teststack load exit 3): seed failed\n{"ok":false}`;
  const { r, calls, section } = await deliver({ root, cases, specs: ['e2e/brand-2.spec.ts', 'e2e/cart-3.spec.ts'], key: 'feat/cart-3', scenarioLoad: 'harness', loadError: (_, name) => (name === 'brand-2' ? why(name) : null) });
  // The ticket whose scenario did not load is not recorded; the next ticket still is.
  assert.deepEqual(calls.filter((c) => c.startsWith('record')), ['record branch e2e/cart-3.spec.ts']);
  const entry = r.entries.find((e) => e.file === 'e2e/brand-2.spec.ts');
  assert.deepEqual({ ok: entry.ok, failed: entry.failed }, { ok: false, failed: true });
  assert.match(entry.blocked, /^The harness could not load the scenario brand-2 \(teststack load exit 3\): seed failed/);
  assert.match(section, /❌ \(failed\)[^\n]*\n\nNot published: The harness could not load the scenario brand-2 \(teststack load exit 3\)/);

  // When no ticket's scenario loads, nothing is recorded, and an earlier run's recordings are not read as this run's.
  write(root, `${VIDEOS}/manifest.json`, JSON.stringify({ tests: [{ title: 'stale', titlePath: ['', 'p', 'e2e/stale.spec.ts', 'stale'], file: 'e2e/stale.spec.ts', project: 'p', ok: false, retry: 0, videos: ['p/stale.webm'], keyframes: [] }] }));
  const none = await deliver({ root, cases, specs: ['e2e/brand-2.spec.ts', 'e2e/cart-3.spec.ts'], key: 'feat/cart-3', scenarioLoad: 'harness', loadError: (_, name) => why(name) });
  assert.deepEqual(none.calls.filter((c) => c.startsWith('record')), []);
  assert.deepEqual(none.r.entries.map((e) => [e.file, e.blocked.split(' (')[0]]), [['e2e/brand-2.spec.ts', 'The harness could not load the scenario brand-2'], ['e2e/cart-3.spec.ts', 'The harness could not load the scenario cart-3']]);

  // A bug whose scenario does not load on the base: its before video is missing, saying why; the branch run still records.
  const bug = checkout({ 'e2e/bug-7.spec.ts': ['TC-BUG-7-01'] });
  const before = await deliver({ ...bug, specs: ['e2e/bug-7.spec.ts'], key: 'fix/bug-7', scenarioLoad: 'harness', loadError: (side, name) => (side === 'base' ? why(name) : null) });
  assert.deepEqual(before.calls.filter((c) => c.startsWith('record')), ['record branch e2e/bug-7.spec.ts']);
  const missing = before.r.entries.find((e) => e.pair?.key === 'BUG-7' && e.pair.side === 'before');
  assert.match(missing.missing, /^the before run could not be made: The harness could not load the scenario bug-7 \(teststack load exit 3\)/);
});

test('tests mode loads nothing', async () => {
  const { root, cases } = checkout({ 'e2e/bug-7.spec.ts': ['TC-BUG-7-01'], 'e2e/brand-2.spec.ts': ['TC-BRAND-2-01'] });
  const specs = ['e2e/bug-7.spec.ts', 'e2e/brand-2.spec.ts'];
  for (const scenarioLoad of [undefined, 'tests']) {
    const { calls } = await deliver({ root, cases, specs, key: 'fix/bug-7', scenarioLoad });
    // As at 0.2.120: one before run with every reproduction case, one branch run with every changed spec, no load.
    assert.deepEqual(calls, ['up base', 'record base e2e/bug-7.spec.ts --grep TC-BUG-7-01', 'down base', 'up branch', 'record branch e2e/bug-7.spec.ts e2e/brand-2.spec.ts', 'down branch'], String(scenarioLoad));
    assert.ok(!fs.existsSync(path.join(root, `${VIDEOS}-tickets`)));
  }
});

// Review I1: the plan cases cover every ticket in the repository, sorted by folder; a spec the PR changed that also holds an
// older ticket's case still goes to the PR's ticket.
test('a spec goes to the PR\'s ticket before an older ticket whose case it also names', async () => {
  const { root, cases } = checkout({ 'e2e/cart.spec.ts': ['TC-CART-1-01', 'TC-CART-3-01'], 'e2e/old.spec.ts': ['TC-CART-1-02'] });
  const loads = (calls) => calls.filter((c) => /^(load|record)/.test(c)).map((c) => c.replace(`${path.join(root, SCENARIOS)}/`, ''));
  const specs = ['e2e/cart.spec.ts', 'e2e/old.spec.ts'];
  // A manual run's ticket comes from the branch name: every changed spec is filmed, and one that names only an older
  // ticket's cases goes to that ticket.
  const manual = await deliver({ root, cases, specs, scenarioLoad: 'harness', key: 'feat/cart-3-checkout' });
  assert.deepEqual(loads(manual.calls), ['load branch cart-3', 'record branch e2e/cart.spec.ts', 'load branch cart-1', 'record branch e2e/old.spec.ts']);
  // A delivery films its own tickets' cases only.
  const delivery = await deliver({ root, cases, specs, scenarioLoad: 'harness', tickets: ['CART-3'], key: 'feat/shop--g1' });
  assert.deepEqual(loads(delivery.calls), ['load branch cart-3', 'record branch e2e/cart.spec.ts --grep TC-CART-3-01']);
  assert.ok(delivery.logs.some((m) => /not filmed, no case of CART-3 in them: e2e\/old\.spec\.ts/.test(m)), delivery.logs.join('\n'));
  // A spec that names the cases of two of the PR's tickets is recorded once, after the first one's scenario, and says so.
  const two = checkout({ 'e2e/both.spec.ts': ['TC-CART-3-01', 'TC-CART-4-01'] });
  const { calls, logs } = await deliver({ ...two, specs: ['e2e/both.spec.ts'], tickets: ['CART-4', 'CART-3'], key: 'feat/shop--g1', scenarioLoad: 'harness' });
  assert.deepEqual(loads(calls).map((c) => c.replace(`${path.join(two.root, SCENARIOS)}/`, '')), ['load branch cart-4', 'record branch e2e/both.spec.ts --grep TC-CART-3-01|TC-CART-4-01']);
  assert.ok(logs.some((m) => /e2e\/both\.spec\.ts names cases of CART-4, CART-3: it is recorded once, after the scenario of CART-4/.test(m)), logs.join('\n'));
});

test('an epic\'s journeys are filmed with its tickets\' own cases', async () => {
  const { root, cases } = checkout({ 'e2e/cart.spec.ts': ['TC-CART-3-01'], 'e2e/journey.spec.ts': ['TC-EPIC-5-01'], 'e2e/old.spec.ts': ['TC-CART-1-01'] });
  const { calls } = await deliver({ root, cases, specs: ['e2e/cart.spec.ts', 'e2e/journey.spec.ts', 'e2e/old.spec.ts'], tickets: ['CART-3'], plans: ['EPIC-5'], key: 'epic/shop' });
  assert.deepEqual(calls, ['up branch', 'record branch e2e/cart.spec.ts e2e/journey.spec.ts --grep TC-CART-3-01|TC-EPIC-5-01', 'down branch']);
});

test('a delivery that only touched another bug\'s spec makes no before run for that bug', async () => {
  const { root, cases } = checkout({ 'e2e/cart.spec.ts': ['TC-CART-3-01'], 'e2e/bug-7.spec.ts': ['TC-BUG-7-01'] });
  const { calls } = await deliver({ root, cases, specs: ['e2e/cart.spec.ts', 'e2e/bug-7.spec.ts'], tickets: ['CART-3'], key: 'feat/cart-3' });
  assert.deepEqual(calls, ['up branch', 'record branch e2e/cart.spec.ts --grep TC-CART-3-01', 'down branch']);
});

// Review I2: an epic group's branch (feat/<epic slug>--<id>) names the epic, not its tickets; the delivery passes them.
test('on an epic group branch the PR\'s tickets come from the delivery, not the branch name', async () => {
  const { root, cases } = checkout({ 'e2e/smoke.spec.ts': [] });
  const one = await deliver({ root, cases, specs: ['e2e/smoke.spec.ts'], tickets: ['CART-3'], key: 'feat/epic-9--g1', scenarioLoad: 'harness' });
  assert.deepEqual(one.calls.filter((c) => c.startsWith('load')), [`load branch ${path.join(root, SCENARIOS, 'cart-3')}`]);
  // Several tickets: a spec that names no case has no single owner, so it is not recorded, saying why.
  const several = await deliver({ root, cases, specs: ['e2e/smoke.spec.ts'], tickets: ['CART-3', 'CART-4'], key: 'feat/epic-9--g1', scenarioLoad: 'harness' });
  assert.deepEqual(several.calls.filter((c) => /^(load|record)/.test(c)), []);
  assert.match(several.r.entries[0].blocked, /these specs have no ticket \(they name no plan case, and the PR has no single ticket\)/);
});

// Review minor 3: the default loader loads on the slot the step leased; with none it never falls back to slot 0.
test('the default loader without a leased slot loads nothing and says why', async () => {
  const { root, cases } = checkout({ 'e2e/cart.spec.ts': ['TC-CART-3-01'] });
  const env = { ...process.env };
  delete env.TESTSTACK_SLOT;
  const { r, calls } = await deliver({ root, cases, specs: ['e2e/cart.spec.ts'], tickets: ['CART-3'], scenarioLoad: 'harness', defaultLoader: true, env });
  assert.deepEqual(calls, ['up branch', 'down branch']);
  assert.equal(r.entries[0].blocked, 'The harness could not load the scenario cart-3: this step holds no test-stack slot (TESTSTACK_SLOT is not set)');
});
