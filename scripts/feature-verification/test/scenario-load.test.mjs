// featureVerification.scenarioLoad: with `harness`, the harness loads the story's scenario (`teststack load`) before
// each stack run, for test suites that never call the factory's scenario loader, and the precheck no longer asks a
// stack test to load it. With the default `tests`, the stack tests load it themselves, as before.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { settingsProblems } from '../../pipeline/lib/settings.mjs';
import { fixerStackLines } from '../../pr-check/lib/loop.mjs';
import { planContentSha, readPlan, stampIndex } from '../lib/plans.mjs';
import { holdStorySlot } from '../lib/slots.mjs';
import { automationTask, precheckAutomation, stackErrors } from '../lib/workflows.mjs';

const temps = [];
after(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
};

// The probe runner writes `runner <slot>` to the shared log when it starts; the teststack stub writes each command.
const PROBE = "require('node:fs').appendFileSync(process.env.SCENARIO_LOG, `runner ${process.env.TESTSTACK_SLOT ?? ''}\\n`);\n";

// A git repository with one story (verified plan, one stack spec that never names the scenario) and a stack runner.
function repo(featureVerification = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fv-scenario-load-')));
  temps.push(root);
  spawnSync('git', ['init', '-q', '-b', 'main', root]);
  const log = path.join(root, 'calls.log');
  const runner = { name: 'e2e', match: ['e2e/**/*.spec.ts'], stack: true, evidence: false, env: { SCENARIO_LOG: log }, run: ['node', 'probe.cjs'] };
  const overlay = { project: { name: 'ledger', languages: [], services: [] }, featureVerification: { slots: { enabled: false }, ...featureVerification, precheck: { scenarioFile: null, requireUiEvidence: false, testRunners: [runner] } } };
  write(root, '.factory/config.json', JSON.stringify(overlay, null, 2));
  write(root, 'probe.cjs', PROBE);
  write(root, 'e2e/rs-9-coupons.spec.ts', "test('TC-RS-9-01 a coupon applies', () => {});\n");
  const config = loadConfig('feature-verification', root);
  const story = { key: 'RS-9', slug: 'RS-9-coupons', file: '.factory/state/board/RS-9/story.md', planDir: `${config.featureVerification.plansDir}/RS-9-coupons`, scenario: 'rs-9' };
  write(root, story.file, '# RS-9: [BE - api] - Coupons\n\n## Acceptance Criteria\n\n- a coupon applies\n');
  write(root, `${story.planDir}/TC-RS-9-01-applies.md`, '---\nid: TC-RS-9-01\ntype: happy\ncovers: AC1\nlayer: e2e\n---\n\n# TC-RS-9-01: applies\n\n## Why\n\nBecause.\n\n## Preconditions\n\nNone.\n\n## Steps\n\n1. Do it.\n\n## Expected result\n\nIt works.\n');
  write(root, `${story.planDir}/_index.md`, '# Test plan\n\n- TC-RS-9-01\n');
  stampIndex(config, story, {});
  stampIndex(config, story, { 'plan-sha': planContentSha(readPlan(config, story)), 'verified-score': 10 });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
  const teststack = (loadResult = { status: 0, stdout: '', stderr: '' }) => async (root_, slot, args) => {
    fs.appendFileSync(log, `${[args[0], String(slot), ...args.slice(1)].join(' ')}\n`);
    return args[0] === 'load' ? loadResult : { status: 0, stdout: '', stderr: '' };
  };
  return { root, config, story, calls, teststack, scenarioPath: path.join(root, '.factory/stack/scenarios/rs-9') };
}

const precheckOptions = { fix: false, fullProjects: false };
const plan = (layer) => ({ cases: [{ data: { layer } }] });
const tests = (...files) => new Map(files.map((f) => [f, new Set()]));
const stackRunners = [{ name: 'dotnet', match: ['tests/**/*.cs'] }, { name: 'playwright', match: ['e2e/**/*.spec.ts'], stack: true }];

function ruleRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-scenario-rule-'));
  temps.push(root);
  write(root, 'tests/Api.Tests/OrderTests.cs', '// TC-B-1-01\n');
  write(root, 'e2e/b-1-other.spec.ts', '// TC-B-1-02, no scenario\n');
  return root;
}

test('harness mode: a stack test that never names the scenario passes the precheck rules', () => {
  const root = ruleRepo();
  const config = { root, featureVerification: { precheck: {}, scenarioLoad: 'harness' } };
  const story = { key: 'B-1', scenario: 'b-1' };
  assert.deepEqual(stackErrors(config, story, plan('e2e'), tests('e2e/b-1-other.spec.ts'), stackRunners, true), []);
  const none = stackErrors(config, story, plan('functional'), tests('tests/Api.Tests/OrderTests.cs'), stackRunners, true);
  assert.equal(none.length, 1, 'a story with no stack test still fails');
  assert.match(none[0], /None of the story's tests runs on the test stack/);
  assert.doesNotMatch(none[0], /load the scenario/, 'the harness loads it, so the message does not ask the tests to');
});

test('harness mode: load runs before the runner, on the leased slot and on slot 0', async () => {
  const r = repo({ scenarioLoad: 'harness' });
  const teststack = r.teststack();
  const config = { ...r.config, featureVerification: { ...r.config.featureVerification, slots: { enabled: true } } };
  const leased = await withEnv({ FV_USE_SLOTS: '1' }, () => holdStorySlot(config, r.story.key, () => precheckAutomation(config, r.story, { ...precheckOptions, teststack }), {
    lease: async () => ({ ok: true, slot: 3, baseUrl: 'http://localhost:21080' }),
    release: () => {},
    teststack,
  }));
  assert.deepEqual(leased.errors, []);
  assert.deepEqual(r.calls(), ['up 3', `load 3 ${r.scenarioPath}`, 'runner 3', 'down 3']);

  fs.rmSync(path.join(r.root, 'calls.log'));
  const shared = await withEnv({ FV_USE_SLOTS: '0' }, () => precheckAutomation(r.config, r.story, { ...precheckOptions, teststack }));
  assert.deepEqual(shared.errors, []);
  assert.deepEqual(r.calls(), [`load 0 ${r.scenarioPath}`, 'runner'], 'the shared stack is slot 0');
});

test('a failed load stops the stack run with the reason; the runner does not run', async () => {
  const r = repo({ scenarioLoad: 'harness' });
  // The CLI writes its progress to stderr and its JSON result, with the error, to stdout.
  const progress = Array.from({ length: 40 }, (_, i) => `progress ${i + 1}`).join('\n');
  const teststack = r.teststack({ status: 4, stdout: '{"ok":false,"error":"scenario rs-9: table coupons does not exist"}\n', stderr: progress });
  const result = await withEnv({ FV_USE_SLOTS: '0' }, () => precheckAutomation(r.config, r.story, { ...precheckOptions, teststack }));
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /^The harness could not load the scenario rs-9 \(teststack load exit 4\): /);
  assert.match(result.errors[0], /progress 40\n\{"ok":false,"error":"scenario rs-9: table coupons does not exist"\}$/);
  assert.doesNotMatch(result.errors[0], /progress 1\n/, 'only the last lines');
  assert.deepEqual(r.calls(), [`load 0 ${r.scenarioPath}`]);
});

test('tests mode is unchanged', async () => {
  const root = ruleRepo();
  write(root, 'e2e/b-1-orders.spec.ts', "loadScenario('b-1'); // TC-B-1-02\n");
  const story = { key: 'B-1', scenario: 'b-1' };
  for (const featureVerification of [{ precheck: {} }, { precheck: {}, scenarioLoad: 'tests' }]) {
    const config = { root, featureVerification };
    assert.match(stackErrors(config, story, plan('e2e'), tests('e2e/b-1-other.spec.ts'), stackRunners, true)[0], /No stack test loads the story's scenario `b-1`/);
    assert.match(stackErrors(config, story, plan('functional'), tests('tests/Api.Tests/OrderTests.cs'), stackRunners, true)[0], /stack tests \(e2e\/\*\*\/\*\.spec\.ts\) that load the scenario `b-1`/);
    assert.deepEqual(stackErrors(config, story, plan('e2e'), tests('e2e/b-1-orders.spec.ts'), stackRunners, true), []);
  }

  const r = repo();
  assert.equal(r.config.featureVerification.scenarioLoad, 'tests', 'the default');
  const result = await withEnv({ FV_USE_SLOTS: '0' }, () => precheckAutomation(r.config, r.story, { ...precheckOptions, teststack: r.teststack() }));
  assert.deepEqual(result.errors, []);
  assert.deepEqual(r.calls(), ['runner'], 'the harness loads nothing');
});

test('the automation task names the harness load only in harness mode; settings refuse another value', () => {
  const line = 'The harness loads the scenario rs-9 before every stack run: your tests must not load it. When you run stack tests yourself, run `factory teststack load .factory/stack/scenarios/rs-9` after `factory teststack up` and before each stack run.';
  const harness = repo({ scenarioLoad: 'harness' });
  assert.ok(automationTask(harness.config, harness.story, { mode: 'create', implFiles: [] }).split('\n').includes(line));
  const tests = repo();
  assert.doesNotMatch(automationTask(tests.config, tests.story, { mode: 'create', implFiles: [] }), /The harness loads the scenario/);

  const env = { TESTSTACK_SLOT: '2', TESTSTACK_URL: 'http://localhost:20080' };
  assert.deepEqual(fixerStackLines(harness.config, harness.story, env), ['', 'Your test stack is slot 2 (TESTSTACK_SLOT, http://localhost:20080); `factory teststack up` and the e2e specs use it. Run `factory teststack load .factory/stack/scenarios/rs-9` after `factory teststack up` and before each run of the e2e specs.']);
  assert.deepEqual(fixerStackLines(tests.config, tests.story, env), ['', 'Your test stack is slot 2 (TESTSTACK_SLOT, http://localhost:20080); `factory teststack up` and the e2e specs use it.']);
  // Slots off (the fixture's featureVerification.slots.enabled): no slot line, and in harness mode still the load line.
  assert.deepEqual(fixerStackLines(harness.config, harness.story, {}), ['', 'Run `factory teststack load .factory/stack/scenarios/rs-9` after `factory teststack up` and before each run of the e2e specs.']);
  assert.deepEqual(fixerStackLines(tests.config, tests.story, {}), []);
  assert.deepEqual(fixerStackLines(harness.config, { ...harness.story, scenario: null }, {}), []);

  assert.deepEqual(settingsProblems({ featureVerification: { scenarioLoad: 'harness' } }), []);
  assert.ok(settingsProblems({ featureVerification: { scenarioLoad: 'both' } }).some((p) => /featureVerification\.scenarioLoad/.test(p)));
});
