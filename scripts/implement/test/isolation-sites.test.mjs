// The harness commands that run a repository's code (checks, prepare, the app stack, language-server setup, the
// experiment's e2e test) get the isolated environment: no credential of the harness, the config's isolation.env on top.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { lspAdapter } from '../lib/lsp.mjs';
import { openWorktree, runChecks } from '../lib/orchestrate.mjs';
import { stackAdapter } from '../lib/stack.mjs';
import { defaultExperimentDeps } from '../../pipeline/lib/experiment.mjs';

const PROBE_JS = `process.exit(process.env.ISOLATION_PROBE_TOKEN ? 7 : process.env.ISOLATION_PROBE_SET === 'yes' ? 0 : 8)`;
const PROBE = `node -e "${PROBE_JS}"`;
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-sites-')));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
  delete process.env.HC_PROBE_PAT;
  delete process.env.PROBE_DB_PASSWORD;
});
const leak = () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
};
const probeScript = (name) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, `${PROBE_JS};\n`);
  return file;
};

const isolation = { env: { ISOLATION_PROBE_SET: 'yes' } };
const baseConfig = (over = {}) => ({ root: tmp, isolation, implement: { ui: { teststackCmd: null } }, project: { services: [] }, ...over });
const ctxWith = (s, config = baseConfig()) => ({ s: { timeoutsSec: { checks: 30 }, ...s }, config, abort: new AbortController(), log: () => {} });

test('implement.checks and unit tests run without the harness credentials', async () => {
  leak();
  const r = await runChecks(ctxWith({ checks: [{ name: 'probe', cmd: PROBE }] }), tmp, []);
  assert.equal(r.ok, true, r.output);
});

test('prepareCmd runs without the harness credentials', async () => {
  leak();
  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(path.join(repo, 'ticket'), { recursive: true });
  const sh = (...args) => assert.equal(spawnSync('git', args, { cwd: repo }).status, 0);
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 't@e.com');
  sh('config', 'user.name', 'T');
  fs.writeFileSync(path.join(repo, 'ticket', 'story.md'), '# story\n');
  sh('add', '-A');
  sh('commit', '-qm', 'init');
  const logs = [];
  const ctx = { ...ctxWith({ branchPrefix: 'sub', prepareCmd: PROBE }), worktree: repo, key: 'K-1', storyFile: path.join(repo, 'ticket', 'story.md'), deps: { lsp: { start: async () => {} } }, subtasks: new Map(), progress: () => {}, log: (m) => logs.push(m) };
  const wt = await openWorktree(ctx, { id: 'a', owns: [] });
  assert.ok(fs.existsSync(wt.path));
  assert.deepEqual(logs.filter((m) => m.includes('prepareCmd failed')), []);
});

test('isolation.keepEnv brings the feed PAT back for a build', async () => {
  process.env.HC_PROBE_PAT = 'feed-1a2b3c4d';
  const cmd = `node -e "process.exit(process.env.HC_PROBE_PAT === 'feed-1a2b3c4d' ? 0 : 9)"`;
  const dropped = await runChecks(ctxWith({ checks: [{ name: 'feed', cmd }] }), tmp, []);
  assert.equal(dropped.ok, false, 'without keepEnv the PAT is stripped');
  const kept = await runChecks(ctxWith({ checks: [{ name: 'feed', cmd }] }, baseConfig({ isolation: { keepEnv: ['HC_PROBE_PAT'] } })), tmp, []);
  assert.equal(kept.ok, true, kept.output);
});

test('the app stack command runs without the harness credentials', async () => {
  leak();
  const config = baseConfig({ implement: { ui: { teststackCmd: [process.execPath, probeScript('probe-stack.mjs')] } } });
  const r = await stackAdapter(config, { mainRoot: tmp, log: () => {} }).teststack(tmp, 1, []);
  assert.equal(r.status, 0, r.stderr);
});

test('the app stack command keeps a store password the shell sets, even with a credential-shaped name', async () => {
  leak();
  process.env.PROBE_DB_PASSWORD = 'from-shell';
  const probe = path.join(tmp, 'probe-password.mjs');
  fs.writeFileSync(probe, `process.exit(process.env.ISOLATION_PROBE_TOKEN ? 7 : process.env.PROBE_DB_PASSWORD === 'from-shell' ? 0 : 8);\n`);
  const config = baseConfig({ teststack: { stores: { db: { type: 'postgres', passwordEnv: 'PROBE_DB_PASSWORD' } } }, implement: { ui: { teststackCmd: [process.execPath, probe] } } });
  const r = await stackAdapter(config, { mainRoot: tmp, log: () => {} }).teststack(tmp, 1, []);
  delete process.env.PROBE_DB_PASSWORD;
  assert.equal(r.status, 0, `exit ${r.status}`);
});

test('the language-server setup command runs without the harness credentials', async () => {
  leak();
  const lspd = path.join(tmp, 'fake-lspd.mjs');
  fs.writeFileSync(lspd, `console.log(JSON.stringify({ ok: true, leased: 'running', servers: {} }));\n`);
  const logs = [];
  const config = { ...baseConfig(), lsp: { client: { enabled: true, lspdCmd: [process.execPath, lspd], setupCmd: [process.execPath, probeScript('probe-setup.mjs')], timeoutSec: 30 } } };
  await lspAdapter(config, { mainRoot: tmp, log: (m) => logs.push(m) }).start(tmp);
  assert.deepEqual(logs.filter((m) => m.includes('setup reported a problem')), []);
});

test('experiment.testCmd runs without the harness credentials', () => {
  leak();
  const config = baseConfig({ experiment: { testCmd: `${PROBE} # {file}`, testTimeoutSec: 30 } });
  assert.equal(defaultExperimentDeps.runTest(config, { worktree: tmp }, 'spec.ts'), true);
});

test('the language-server daemon starts without the harness credentials', async () => {
  leak();
  const lspd = path.join(tmp, 'probe-lspd.mjs');
  fs.writeFileSync(lspd, `const leaked = Boolean(process.env.ISOLATION_PROBE_TOKEN);\nconsole.log(JSON.stringify({ ok: !leaked, reason: leaked ? 'daemon holds the token' : null, servers: {} }));\n`);
  const config = { ...baseConfig(), lsp: { client: { enabled: true, lspdCmd: [process.execPath, lspd], timeoutSec: 30 } } };
  const started = await lspAdapter(config, { mainRoot: tmp, log: () => {} }).start(tmp);
  assert.equal(started.ok, true, started.reason);
});
