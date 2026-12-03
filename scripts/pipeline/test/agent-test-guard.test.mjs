// No test starts a real agent CLI, however it is run (agent-test-guard.mjs): a test file run directly with `node --test`
// (or as a script), without npm test's stand-ins on PATH, that forgets its fake agent fails loudly, naming the test file
// and the agent, and the CLI never starts. A fake the test supplies (a CLI in its temp folder first on PATH) still runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { RealAgentInTestError, refuseRealAgentInTests } from '../lib/agent-test-guard.mjs';
import { AGENT_CLIS } from './temp-preload.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// A folder of CLI stubs named like the agent CLIs: each records that it ran, in `marker`, and exits 0.
function stubs(dir, marker) {
  fs.mkdirSync(dir, { recursive: true });
  for (const cli of AGENT_CLIS) fs.writeFileSync(path.join(dir, cli), `#!/bin/sh\necho "${cli} $*" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
}

// A test file that runs an agent with no fake command (as a test that forgot one would), sync and async.
function forgetfulTest(dir) {
  const file = path.join(dir, 'forgetful.test.mjs');
  fs.mkdirSync(path.join(dir, 'repo/agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'repo/agents/echo.agent.md'), '---\nname: echo\n---\nAnswer.\n');
  fs.writeFileSync(file, [
    "import { test } from 'node:test';",
    `import { loadConfig } from ${JSON.stringify(path.join(ROOT, 'scripts/pipeline/lib/config.mjs'))};`,
    `import { runAgent, runAgentAsync } from ${JSON.stringify(path.join(ROOT, 'scripts/pipeline/lib/agents.mjs'))};`,
    `const base = loadConfig(null, ${JSON.stringify(ROOT)});`,
    `const config = { ...base, root: ${JSON.stringify(path.join(dir, 'repo'))}, metricsDir: '.factory/metrics', agent: { ...base.agent, cmd: '' } };`,
    "test('a test that forgets its fake agent', () => { runAgent(config, { name: 'echo', task: 'hi' }); });",
    "test('an async test that forgets its fake agent', async () => { await runAgentAsync(config, { name: 'echo', task: 'hi' }); });",
    '',
  ].join('\n'));
  return file;
}

// The run's environment as a developer's shell has it: no npm test stand-ins, no fake command, no test context.
function plainEnv(bin) {
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, PIPELINE_AGENT_CMD: '', NODE_OPTIONS: '', FACTORY_METRICS_SPOOL: '0', FACTORY_METRICS_SHARD: '0' };
  for (const k of ['NODE_TEST_CONTEXT', 'FACTORY_TEST_FILE', 'FACTORY_TEST_AGENT_CALLS', 'FACTORY_TEST_TMP_FILE']) delete env[k];
  return env;
}

test('a test file run directly with node --test (or as a script) cannot start a real agent CLI: it fails loudly, naming the test, and the CLI never runs', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guard-')));
  // The stand-in for an installed CLI lives outside any temp folder and outside the test fixtures, as a real one does.
  const installed = path.join(ROOT, `.agent-guard-bin-${process.pid}`);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(installed, { recursive: true, force: true });
  });
  const marker = path.join(dir, 'ran.txt');
  stubs(installed, marker);
  const file = forgetfulTest(dir);
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], { cwd: dir, encoding: 'utf8', env: plainEnv(installed), timeout: 120_000 });
  const out = `${run.stdout}${run.stderr}`;
  assert.notEqual(run.status, 0, out);
  assert.match(out, /not ok 1 - a test that forgets its fake agent/);
  assert.match(out, /not ok 2 - an async test that forgets its fake agent/);
  assert.match(out, new RegExp(`a test started the real (${AGENT_CLIS.join('|')}) agent CLI \\(${installed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\w+(-\\w+)?\\) for the agent echo, in ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(fs.existsSync(marker), false, 'the CLI never started');
  // Run as a script (node:test still runs the file): the same.
  const script = spawnSync(process.execPath, [file], { cwd: dir, encoding: 'utf8', env: plainEnv(installed), timeout: 120_000 });
  assert.notEqual(script.status, 0);
  assert.match(`${script.stdout}${script.stderr}`, /the launcher refuses a real one under the test runner/);
  assert.equal(fs.existsSync(marker), false, 'the CLI never started');
});

test('a fake CLI the test supplies in its temp folder, first on PATH, still runs under the test runner', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guard-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'ran.txt');
  const fake = path.join(dir, 'bin');
  stubs(fake, marker);
  const file = forgetfulTest(dir);
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern', 'a test that forgets', file], { cwd: dir, encoding: 'utf8', env: plainEnv(fake), timeout: 120_000 });
  assert.doesNotMatch(`${run.stdout}${run.stderr}`, /the launcher refuses a real one/);
  assert.match(fs.readFileSync(marker, 'utf8'), new RegExp(`^(${AGENT_CLIS.join('|')}) `), 'the fake ran');
});

// The CLI that would start is the one on the agent's own PATH (its environment), not the test process's: a fake first on
// the test's PATH does not let a real CLI on the agent's start, and a fake on the agent's own PATH runs.
test('the guard looks the CLI up on the agent\'s own PATH, not the test process\'s', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-guard-')));
  const installed = path.join(ROOT, `.agent-guard-own-${process.pid}`);
  const saved = { path: process.env.PATH, exitCode: process.exitCode };
  t.after(() => {
    process.env.PATH = saved.path;
    process.exitCode = saved.exitCode;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(installed, { recursive: true, force: true });
  });
  const marker = path.join(dir, 'ran.txt');
  stubs(path.join(dir, 'bin'), marker);
  stubs(installed, marker);
  process.env.PATH = `${path.join(dir, 'bin')}${path.delimiter}${saved.path}`;
  const cli = AGENT_CLIS[0];
  const stderr = process.stderr.write;
  process.stderr.write = () => true;
  try {
    assert.throws(() => refuseRealAgentInTests({ cli, cmd: cli }, { PATH: installed, NODE_TEST_CONTEXT: 'child' }, 'echo'), RealAgentInTestError);
    assert.doesNotThrow(() => refuseRealAgentInTests({ cli, cmd: cli }, { PATH: path.join(dir, 'bin'), NODE_TEST_CONTEXT: 'child' }, 'echo'));
  } finally {
    process.stderr.write = stderr;
    process.exitCode = saved.exitCode;
  }
});
