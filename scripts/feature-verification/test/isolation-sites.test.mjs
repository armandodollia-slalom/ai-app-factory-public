// The harness commands of feature verification that run a repository's code (test runners, the stack run,
// scenario validation) and the linters get the isolated environment: no credential of the harness, the config's
// isolation.env and the runner's own env on top.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { lintChanged } from '../../pipeline/lib/lint.mjs';
import { planContentSha, readPlan, stampIndex } from '../lib/plans.mjs';
import { fixFiles, lintFiles, precheckAutomation } from '../lib/workflows.mjs';

const PROBE = `const e = process.env;\nprocess.exit(e.ISOLATION_PROBE_TOKEN ? 7 : e.ISOLATION_PROBE_SET !== 'yes' ? 8 : process.argv.includes('needs-fv') && e.FV_PROBE !== 'kept' ? 9 : 0);\n`;
const temps = [];
after(() => temps.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
});
const leak = () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
};
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

// A git repository described by its .factory/config.json, a story with a verified plan, and the probe script.
function repo(featureVerification, { key = 'RS-9', files = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fv-isolation-')));
  temps.push(root);
  spawnSync('git', ['init', '-q', '-b', 'main', root]);
  const overlay = { project: { name: 'ledger', languages: [], services: [] }, isolation: { env: { ISOLATION_PROBE_SET: 'yes' } }, featureVerification: { slots: { enabled: false }, ...featureVerification } };
  write(root, '.factory/config.json', JSON.stringify(overlay, null, 2));
  write(root, 'probe.mjs', PROBE);
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  const config = loadConfig('feature-verification', root);
  const story = { key, slug: `${key}-coupons`, file: `.factory/state/board/${key}/story.md`, planDir: `${config.featureVerification.plansDir}/${key}-coupons`, scenario: key.toLowerCase() };
  write(root, story.file, `# ${key}: [BE - api] - Coupons\n\n## Acceptance Criteria\n\n- a coupon applies\n`);
  write(root, `${story.planDir}/TC-${key}-01-applies.md`, `---\nid: TC-${key}-01\ntype: happy\ncovers: AC1\nlayer: unit\n---\n\n# TC-${key}-01: applies\n\n## Why\n\nBecause.\n\n## Preconditions\n\nNone.\n\n## Steps\n\n1. Do it.\n\n## Expected result\n\nIt works.\n`);
  write(root, `${story.planDir}/_index.md`, `# Test plan\n\n- TC-${key}-01\n`);
  stampIndex(config, story, {});
  stampIndex(config, story, { 'plan-sha': planContentSha(readPlan(config, story)), 'verified-score': 10 });
  return { root, config, story };
}

const specFile = (key) => ({ [`tests/${key}.spec.ts`]: `// TC-${key}-01\n` });
const precheckOptions = { fix: false, fullProjects: false };

test('test runners build and run without the harness credentials', async () => {
  leak();
  const probe = ['node', 'probe.mjs'];
  const r = repo({ precheck: { scenarioFile: null, testRunners: [{ name: 'probe', match: ['tests/**/*.spec.ts'], build: probe, run: probe }] } }, { files: specFile('RS-9') });
  const result = await precheckAutomation(r.config, r.story, precheckOptions);
  assert.deepEqual(result.errors, []);
});

test('the whole-project run of a test runner runs without the harness credentials', async () => {
  leak();
  const probe = ['node', 'probe.mjs'];
  const r = repo({ precheck: { scenarioFile: null, testRunners: [{ name: 'probe', match: ['tests/**/*.spec.ts'], run: ['node', '-e', 'process.exit(0)'], runAll: probe }] } }, { files: specFile('RS-9') });
  spawnSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=t', 'add', '-A'], { cwd: r.root });
  spawnSync('git', ['-c', 'user.email=t@e.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'init'], { cwd: r.root });
  const result = await precheckAutomation(r.config, r.story, { fix: false, fullProjects: true });
  assert.deepEqual(result.errors, []);
});

test('scenario validation runs without the harness credentials', async () => {
  leak();
  const r = repo({ precheck: { scenarioFile: null, validateScenario: ['node', 'probe.mjs'], testRunners: [] } }, { files: specFile('RS-9') });
  const result = await precheckAutomation(r.config, r.story, precheckOptions);
  assert.deepEqual(result.errors, []);
});

test('a runner\'s own env reaches its build and run on top of the isolated environment', async () => {
  leak();
  const probe = ['node', 'probe.mjs', 'needs-fv'];
  const r = repo({ precheck: { scenarioFile: null, testRunners: [{ name: 'probe', match: ['tests/**/*.spec.ts'], env: { FV_PROBE: 'kept' }, build: probe, run: probe }] } }, { files: specFile('RS-9') });
  const result = await precheckAutomation(r.config, r.story, precheckOptions);
  assert.deepEqual(result.errors, []);
});

test('a stack runner runs without the harness credentials and still gets its own variables', async () => {
  leak();
  const r = repo({ precheck: { scenarioFile: null, requireUiEvidence: false, testRunners: [{ name: 'e2e', match: ['tests/**/*.spec.ts'], stack: true, evidence: false, env: { FV_PROBE: 'kept' }, run: ['node', 'probe.mjs', 'needs-fv'] }] } }, { files: specFile('RS-9') });
  const result = await precheckAutomation(r.config, r.story, precheckOptions);
  assert.deepEqual(result.errors, []);
});

test('the changed-line lint runs without the harness credentials', () => {
  leak();
  const r = repo({ precheck: { lint: { '.txt': ['node', 'probe.mjs', '{files}'] } } }, { files: { 'notes.txt': 'hello\n' } });
  assert.deepEqual(lintChanged(r.config, ['notes.txt']), []);
});

test('the precheck lint and fix commands run without the harness credentials', () => {
  leak();
  const probe = ['node', 'probe.mjs', '{files}'];
  const r = repo({ precheck: { lint: { '.txt': probe } } }, { files: { 'notes.txt': 'hello\n' } });
  assert.deepEqual(lintFiles(r.config, ['notes.txt']), []);
  const seen = [];
  fixFiles(loadConfig('feature-verification', r.root), ['notes.txt'], { runner: (cmd, args, opts) => (seen.push(opts.env), { status: 0 }) });
  assert.equal(seen.length, 0, 'no fixer is configured, nothing runs');
  const withFix = repo({ precheck: { fix: { '.txt': probe } } }, { files: { 'notes.txt': 'hello\n' } });
  const envs = [];
  fixFiles(withFix.config, ['notes.txt'], { runner: (cmd, args, opts) => (envs.push(opts.env), { status: 0 }) });
  assert.equal(envs.length, 1);
  assert.equal(envs[0].ISOLATION_PROBE_TOKEN, undefined);
  assert.equal(envs[0].ISOLATION_PROBE_SET, 'yes');
});
