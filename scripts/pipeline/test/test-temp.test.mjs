// Test hygiene: a test run removes every temp directory its tests and their processes create, passed or failed
// (run.mjs, temp-preload.mjs). The suites used to leave about 65,000 directories in $TMPDIR.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENT_CLIS } from './temp-preload.mjs';
import { POOL_CLIS } from '../lib/pool.mjs';
import { AGENT_CLIS as INTERVIEW_CLIS } from '../../factory/lib/interview.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

test('under npm test, this file\'s temp directory is its own and registered with the run, and every child uses it', { skip: process.env.FACTORY_TEST_TMP_FILE ? false : 'run directly with node --test, not through npm test' }, () => {
  assert.equal(os.tmpdir(), process.env.FACTORY_TEST_TMP_FILE);
  assert.match(fs.readFileSync(path.join(process.env.FACTORY_TEST_TMP_REGISTRY, path.basename(os.tmpdir())), 'utf8'), /test-temp\.test\.mjs/);
  const child = spawnSync(process.execPath, ['-e', 'console.log(require("os").tmpdir())'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(child, os.tmpdir());
});

test('npm test uses the runner, so every suite\'s temp files go with the run', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '../../../package.json'), 'utf8'));
  for (const script of ['test', 'test:pipeline']) assert.match(pkg.scripts[script], /node scripts\/pipeline\/test\/run\.mjs scripts\/\*\/test\/\*\.test\.mjs/);
});

test('a failing test file that leaves temp directories (its own and a child process\'s) leaves nothing after the run', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-')));
  const report = path.join(parent, 'report.json');
  try {
    const env = { ...process.env, FACTORY_TEST_TMP_PARENT: parent, LEAKY_REPORT: report };
    delete env.FACTORY_TEST_KEEP_TMP;
    const r = spawnSync(process.execPath, [path.join(here, 'run.mjs'), path.join(here, 'fixtures', 'leaky.fixture.mjs')], { encoding: 'utf8', env, timeout: 120_000 });
    assert.notEqual(r.status, 0, 'the fixture fails');
    const { tmp } = JSON.parse(fs.readFileSync(report, 'utf8'));
    assert.equal(path.dirname(tmp), parent, `the test file's temp dir ${tmp} was its own, in the run's temp folder`);
    assert.deepEqual(fs.readdirSync(parent), ['report.json'], 'the run removed the test file\'s directory, with what the test and its child left, and its registry');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// No test starts a paid agent (council round 3, CC-24: one enforcement, the launcher's guard). Under the runner, a test
// that launches an agent without a fake is refused by the launcher, loudly, naming its file: the file and the run fail,
// though the test reads a failed run as an unavailable provider. A fake CLI first on PATH is what tests use, and passes.
// The runner's stand-ins only answer a version probe (not installed, exit 127), the same on every machine.
test('a test file that launches a real agent fails, naming the file; a fake first on PATH passes; a version probe sees no CLI', { skip: process.platform === 'win32' ? 'the stand-ins are shell scripts' : false }, () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-agent-')));
  const fixture = path.join(here, 'fixtures', 'real-agent.fixture.mjs');
  const run = (extra = {}) => {
    const env = { ...process.env, FACTORY_TEST_TMP_PARENT: parent, PIPELINE_AGENT_CMD: '', ...extra };
    for (const k of ['FACTORY_TEST_KEEP_TMP', 'FACTORY_TEST_FILE', 'FACTORY_TEST_STANDINS']) delete env[k];
    return spawnSync(process.execPath, [path.join(here, 'run.mjs'), fixture], { encoding: 'utf8', env, timeout: 120_000 });
  };
  try {
    const real = run();
    assert.equal(real.status, 1, real.stdout + real.stderr);
    const out = real.stdout + real.stderr;
    assert.match(out, /# pass 0\n# fail 1/);
    assert.match(out, new RegExp(`a test started the real (${AGENT_CLIS.join('|')}) agent CLI \\([^)]*ftrun-nohost-[^)]*\\) for the agent echo, in [^\\n]*real-agent\\.fixture\\.mjs`));
    const bin = fs.mkdtempSync(path.join(parent, 'fake-bin-'));
    for (const cli of AGENT_CLIS) fs.writeFileSync(path.join(bin, cli), '#!/bin/sh\necho fake\n', { mode: 0o755 });
    const fake = run({ REAL_AGENT_FAKE_BIN: bin });
    assert.equal(fake.status, 0, fake.stdout + fake.stderr);
    assert.doesNotMatch(fake.stdout + fake.stderr, /real .* agent CLI/);
    // Every CLI the factory runs (models.pool) or probes (the interview) has its stand-in; a version probe sees none.
    const product = [...new Set([...POOL_CLIS.filter((c) => c !== 'custom'), ...INTERVIEW_CLIS])];
    assert.deepEqual(product.filter((c) => !AGENT_CLIS.includes(c)), [], 'a stand-in for each');
    for (const cli of product) {
      const probe = run({ REAL_AGENT_VERSION: '1', REAL_AGENT_CLI: cli });
      assert.equal(probe.status, 0, `${cli}: ${probe.stdout}${probe.stderr}`);
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// Three files of tests that block back to back were ended on a loaded machine, each time with nothing stuck.
test('the stall limit counts for one test: a file of tests that each block for less than it is not ended', () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-busy-')));
  try {
    const env = { ...process.env, FACTORY_TEST_TMP_PARENT: parent, FACTORY_TEST_STALL_SECONDS: '5' };
    const r = spawnSync(process.execPath, [path.join(here, 'run.mjs'), path.join(here, 'fixtures', 'busy.fixture.mjs')], { encoding: 'utf8', env, timeout: 90_000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /# pass 4\n/);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// FU-R10-3 (council round 10): a test file whose event loop stays blocked runs past its tests' timeouts and the run's
// SIGTERM. The run's watchdog (temp-preload.mjs) ends it after FACTORY_TEST_STALL_SECONDS, naming the file and the
// processes it started, which it kills too; the run fails instead of hanging.
test('a test file whose event loop stays blocked fails within the stall limit, naming the file and killing what it started', { skip: process.platform === 'win32' ? 'ps and sleep' : false }, () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-stall-')));
  try {
    const env = { ...process.env, FACTORY_TEST_TMP_PARENT: parent, FACTORY_TEST_STALL_SECONDS: '3' };
    delete env.FACTORY_TEST_KEEP_TMP;
    const started = Date.now();
    const r = spawnSync(process.execPath, [path.join(here, 'run.mjs'), path.join(here, 'fixtures', 'stall.fixture.mjs')], { encoding: 'utf8', env, timeout: 90_000 });
    const out = r.stdout + r.stderr;
    assert.equal(r.error, undefined, out);
    assert.notEqual(r.status, 0, out);
    assert.ok(Date.now() - started < 60_000, `ended in ${Date.now() - started} ms: ${out}`);
    assert.match(out, /stall\.fixture\.mjs: the test process's event loop has been blocked for \d+ s .*no test timeout can fire; the process is stopped/);
    const sleeper = Number(/^#\s+(\d+) \d+ \S+ sleep 600$/m.exec(out)?.[1]);
    assert.ok(sleeper, `the processes it had started are named: ${out}`);
    assert.doesNotMatch(out, /ps -axo/, 'the watchdog\'s own read is not one of them');
    assert.throws(() => process.kill(sleeper, 0), { code: 'ESRCH' }, 'and killed');
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

// FU-R10-3: a run told to stop (`timeout`'s SIGTERM) whose test file is blocked stops anyway, with every process it
// started: the runner's whole process group is killed after the grace period.
test('a run told to stop while a test file is blocked ends within the grace period, with every process of the run', { skip: process.platform === 'win32' ? 'process groups' : false, timeout: 120_000 }, async () => {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'guard-stop-')));
  const pids = path.join(parent, 'pids');
  try {
    const env = { ...process.env, FACTORY_TEST_TMP_PARENT: parent, FACTORY_TEST_STALL_SECONDS: '600', FACTORY_TEST_STOP_GRACE_MS: '3000', STALL_PIDS: pids };
    delete env.FACTORY_TEST_KEEP_TMP;
    const run = spawn(process.execPath, [path.join(here, 'run.mjs'), path.join(here, 'fixtures', 'stall.fixture.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    run.stdout.on('data', (d) => (out += d));
    run.stderr.on('data', (d) => (out += d));
    for (let i = 0; i < 100 && !fs.existsSync(pids); i++) await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(fs.existsSync(pids), 'the blocked test started');
    const stopped = Date.now();
    run.kill('SIGTERM');
    const code = await new Promise((resolve) => run.on('close', (c, signal) => resolve(c ?? signal)));
    assert.notEqual(code, 0, out);
    assert.ok(Date.now() - stopped < 30_000, `stopped in ${Date.now() - stopped} ms: ${out}`);
    for (const pid of fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number)) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `${pid} is gone: ${out}`);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});
