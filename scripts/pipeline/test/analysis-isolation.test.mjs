// The harness commands of static analysis that run a repository's code (a tool that builds it, the coverage run, a
// linter, a fixer) get the isolated environment: no credential of the harness, the config's isolation.env on top, and a
// tool's own env (a scanner's token) on top of that.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { CI_DATA } from '../lib/analysis/ci.mjs';
import { gateStaged } from '../lib/analysis/commit-gate.mjs';
import { coverageFor } from '../lib/analysis/coverage.mjs';
import { autoFix, runTool } from '../lib/analysis/runner.mjs';
import { runAnalysisJobs } from '../../implement/lib/analysis-gate.mjs';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'analysis-isolation-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
  delete process.env.SCANNER_PROBE_TOKEN;
});
const leak = () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
};

const EMPTY_SARIF = '{"version":"2.1.0","runs":[]}';
const PROBE_JS = `process.stdout.write(${JSON.stringify(EMPTY_SARIF)}); const e = process.env; process.exit(e.ISOLATION_PROBE_TOKEN ? 7 : e.ISOLATION_PROBE_SET !== 'yes' ? 8 : process.argv.includes('needs-scanner') && e.SCANNER_PROBE === undefined ? 9 : 0)`;
const config = { root: tmp, isolation: { env: { ISOLATION_PROBE_SET: 'yes' } }, analysis: {} };
const tool = (over = {}) => ({ id: 'probe', scope: 'repo', run: ['node', '-e', PROBE_JS], parse: 'sarif', output: 'stdout', okExit: [0], timeoutSec: 30, ...over });
const outDir = () => fs.mkdtempSync(path.join(tmp, 'out-'));

test('an analysis tool that builds the code runs without the harness credentials', async () => {
  leak();
  const result = await runTool(config, tool(), { cwd: tmp, outDir: outDir() });
  assert.equal(result.status, 'ok', result.error);
});

test('the secrets a tool is configured with still reach it', async () => {
  leak();
  process.env.SCANNER_PROBE_TOKEN = 'scanner-1a2b3c4d';
  const seen = [];
  const exec = async (cmd, args, o) => {
    seen.push(o.env);
    return { status: 0, stdout: EMPTY_SARIF, stderr: '' };
  };
  const result = await runTool(config, tool({ env: { SCANNER_PROBE: '${SCANNER_PROBE_TOKEN}' } }), { cwd: tmp, outDir: outDir(), exec });
  assert.equal(result.status, 'ok', result.error);
  assert.equal(seen[0].SCANNER_PROBE, 'scanner-1a2b3c4d');
  assert.equal(seen[0].SCANNER_PROBE_TOKEN, undefined);
  assert.equal(seen[0].ISOLATION_PROBE_TOKEN, undefined);
});

test('the coverage run runs without the harness credentials', async () => {
  leak();
  const out = outDir();
  const run = ['node', '-e', `const e = process.env; if (e.ISOLATION_PROBE_TOKEN || e.ISOLATION_PROBE_SET !== 'yes') process.exit(7); require('fs').writeFileSync('{out}', '')`];
  const result = await coverageFor(config, { run, format: 'lcov', timeoutSec: 30 }, { cwd: tmp, base: 'HEAD', outDir: out });
  assert.ok(fs.existsSync(path.join(out, 'coverage.info')), 'the coverage command ran isolated and wrote its report');
  assert.ok(result === null || result.text !== undefined);
});

test('a tool fixer runs without the harness credentials', async () => {
  leak();
  const seen = [];
  const exec = async (cmd, args, o) => {
    seen.push(o.env);
    return { status: 0, stdout: '', stderr: '' };
  };
  const resolved = { tools: new Map([['probe', tool({ fix: ['node', '-e', '0'], env: { OWN: 'mine' } })]]) };
  await autoFix(config, ['probe'], { cwd: tmp, files: [], exec, resolved });
  assert.equal(seen[0].ISOLATION_PROBE_TOKEN, undefined);
  assert.equal(seen[0].ISOLATION_PROBE_SET, 'yes');
  assert.equal(seen[0].OWN, 'mine');
});

test('the CI analysis jobs run without the harness credentials', () => {
  leak();
  const root = path.join(tmp, 'jobs-repo');
  fs.mkdirSync(path.join(root, '.factory/bin/analysis'), { recursive: true });
  fs.writeFileSync(path.join(root, CI_DATA), JSON.stringify({ jobs: [{ id: 'a', name: 'a', timeoutSec: 1, timeoutMin: 1 }], tools: { scanner: { env: { SCANNER_PROBE: '${SCANNER_PROBE_TOKEN}' } } } }));
  const sh = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@e.com');
  sh('config', 'user.name', 'T');
  sh('add', '-A');
  sh('commit', '-qm', 'init');
  const seen = [];
  const run = (cmd, args, o) => {
    seen.push(o.env);
    return { status: 0, stdout: '', stderr: '' };
  };
  process.env.SCANNER_PROBE_TOKEN = 'scanner-1a2b3c4d';
  runAnalysisJobs(root, 'main', { run, config, cacheDir: tmp });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].SCANNER_PROBE_TOKEN, 'scanner-1a2b3c4d', 'the token a job tool references reaches the job script');
  assert.equal(seen[0].ISOLATION_PROBE_TOKEN, undefined);
  assert.equal(seen[0].ISOLATION_PROBE_SET, 'yes');
  assert.equal(seen[0].FACTORY_CACHE_DIR, tmp);
});

test('the commit gate wrapper keeps the environment its scanners read their tokens from', () => {
  leak();
  const root = path.join(tmp, 'gate-repo');
  fs.mkdirSync(path.join(root, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(root, '.factory/config.json'), JSON.stringify({ project: { name: 'x', languages: [], services: [] }, isolation: config.isolation, analysis: { tools: {} } }));
  const sh = (...args) => assert.equal(spawnSync('git', args, { cwd: root }).status, 0);
  sh('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(root, 'a.txt'), 'x\n');
  sh('add', '-A');
  const seen = [];
  gateStaged(root, { spawn: (cmd, args, o) => (seen.push(o.env), { status: 0, stdout: '{}' }) });
  assert.equal(seen[0].ISOLATION_PROBE_TOKEN, 'leak-1a2b3c4d');
  assert.equal(seen[0].PIPELINE_DISABLE, '1');
});
