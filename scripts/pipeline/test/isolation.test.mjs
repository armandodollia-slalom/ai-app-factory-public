// The isolated environment of a child process: credentials, config secrets and git credential helpers are gone.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { agentChildEnv, runAgent } from '../lib/agents.mjs';
import { loadConfig } from '../lib/config.mjs';
import { isolatedEnv, repoEnv } from '../lib/isolation.mjs';

test('isolatedEnv drops credentials, config secrets and stripEnv names, keeps the rest', () => {
  const config = { host: { token: '${HOSTVAR}' }, isolation: { stripEnv: ['TESTSTACK_DB_HOST'], keepEnv: [], env: {}, keepGitCredentials: true } };
  const env = isolatedEnv(config, { PATH: '/bin', JIRA_API_TOKEN: 'a1b2c3d4e5', HOSTVAR: 'x', TESTSTACK_DB_HOST: 'db', GIT_ASKPASS: '/a', SSH_ASKPASS: '/b', TESTSTACK_SLOT: '1', SSH_AUTH_SOCK: '/s' });
  assert.deepEqual(env, { PATH: '/bin', TESTSTACK_SLOT: '1' });
});

test('keepEnv and keep put a credential back; isolation.env is added and expanded', () => {
  const config = { isolation: { stripEnv: [], keepEnv: ['HC_FEED_PAT'], env: { AZ: '~/empty', FROM: '${PATH}' }, keepGitCredentials: true } };
  const env = isolatedEnv(config, { PATH: '/bin', HC_FEED_PAT: 'f', CLAUDE_CODE_OAUTH_TOKEN: 'o' }, { keep: ['CLAUDE_CODE_OAUTH_TOKEN'] });
  assert.equal(env.HC_FEED_PAT, 'f');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'o');
  assert.equal(env.AZ, path.join(os.homedir(), 'empty'));
  assert.equal(env.FROM, '/bin');
});

test('git credential helpers are cleared by an appended GIT_CONFIG pair', () => {
  const config = { isolation: { stripEnv: [], keepEnv: [], env: {}, keepGitCredentials: false } };
  const env = isolatedEnv(config, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });
  assert.equal(env.GIT_CONFIG_COUNT, '2', 'the base pair set is a credential set and goes, so the cleared helper starts again at 0');
  assert.equal(env.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(env.GIT_CONFIG_VALUE_0, '');
  assert.equal(env.GIT_CONFIG_KEY_1, 'core.askPass', 'a developer\'s core.askPass is cleared too');
  assert.equal(env.GIT_CONFIG_VALUE_1, '');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
});

test('a kept GIT_CONFIG pair set gets the helper pair appended after it', () => {
  const config = { isolation: { stripEnv: [], keepEnv: ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'], env: {}, keepGitCredentials: false } };
  const env = isolatedEnv(config, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.autocrlf', GIT_CONFIG_VALUE_0: 'false' });
  assert.equal(env.GIT_CONFIG_COUNT, '3');
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.autocrlf');
  assert.equal(env.GIT_CONFIG_KEY_1, 'credential.helper');
  assert.equal(env.GIT_CONFIG_VALUE_1, '');
  assert.equal(env.GIT_CONFIG_KEY_2, 'core.askPass');
  assert.equal(env.GIT_CONFIG_VALUE_2, '');
});

test('repoEnv is the isolated environment with the extra variables on top', () => {
  const env = repoEnv({ isolation: { stripEnv: [], keepEnv: [], env: {}, keepGitCredentials: true } }, { SLOT: '2' });
  assert.equal(env.SLOT, '2');
  assert.equal(env.SSH_AUTH_SOCK, undefined);
});

test('a git child run with the isolated env has no credential helper', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-'));
  const gitconfig = path.join(dir, 'gitconfig');
  const askpass = path.join(dir, 'askpass.sh');
  fs.writeFileSync(askpass, '#!/bin/sh\necho leak-askpass\n', { mode: 0o755 });
  fs.writeFileSync(gitconfig, `[credential]\n\thelper = "!f() { echo username=u; echo password=leak; }; f"\n[core]\n\taskPass = ${askpass}\n`);
  const leak = '!f() { echo username=u; echo password=leak; }; f';
  const base = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_PARAMETERS: `'credential.helper'='${leak}'` };
  const fill = (keepGitCredentials) => {
    const config = { isolation: { stripEnv: [], keepEnv: [], env: {}, keepGitCredentials } };
    const run = spawnSync('git', ['credential', 'fill'], { env: isolatedEnv(config, base), input: 'protocol=https\nhost=example.com\n\n', encoding: 'utf8' });
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  };
  try {
    assert.match(fill(true).out, /password=leak/, 'the setup has a working helper');
    const cleared = fill(false);
    assert.doesNotMatch(cleared.out, /password=leak/, 'neither the global helper nor the one in GIT_CONFIG_PARAMETERS runs');
    assert.doesNotMatch(cleared.out, /leak-askpass/, 'the developer\'s core.askPass does not run either');
    assert.notEqual(cleared.status, 0);
    assert.match(cleared.out, /terminal prompts disabled/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The environment a fake agent (config.agent.cmd, run as cli custom) sees: it writes its process.env to a file.
function agentSetup(t, probes) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-agent-')));
  const out = path.join(root, 'env.json');
  const script = path.join(root, 'dump.mjs');
  fs.writeFileSync(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); console.log('AGENT_RESULT: {}');\n`);
  const saved = { cmd: process.env.PIPELINE_AGENT_CMD, ...Object.fromEntries(Object.keys(probes).map((k) => [k, process.env[k]])) };
  Object.assign(process.env, probes, { PIPELINE_AGENT_CMD: `"${process.execPath}" "${script}"` });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });
  const config = { ...loadConfig(null, root), root };
  return (extra = {}) => {
    runAgent(config, { name: 'implementer', task: 't', cwd: root, ...extra });
    return JSON.parse(fs.readFileSync(out, 'utf8'));
  };
}
const bare = { isolation: { stripEnv: [], keepEnv: [], env: {}, keepGitCredentials: true } };

test('an agent gets no credential of the harness', (t) => {
  const envOfAgent = agentSetup(t, { ISOLATION_PROBE_TOKEN: 'leak-1a2b3c4d' });
  const seen = envOfAgent();
  assert.equal(seen.ISOLATION_PROBE_TOKEN, undefined);
  assert.equal(seen.PIPELINE_CHILD, '1');
});

test('a Claude agent keeps its CLI login, no other CLI gets it', (t) => {
  const envOfAgent = agentSetup(t, { CLAUDE_CODE_OAUTH_TOKEN: 'oauth-1a2b3c4d' });
  assert.equal(agentChildEnv(bare, 'claude').CLAUDE_CODE_OAUTH_TOKEN, 'oauth-1a2b3c4d');
  assert.equal(agentChildEnv(bare, 'codex').CLAUDE_CODE_OAUTH_TOKEN, undefined);
  assert.equal(envOfAgent().CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the fake runs as cli custom');
});

test('a copilot agent keeps COPILOT_GITHUB_TOKEN, GH_TOKEN and GITHUB_TOKEN, no other CLI gets them', (t) => {
  agentSetup(t, { COPILOT_GITHUB_TOKEN: 'copilot-1a2b3c4d', GH_TOKEN: 'gh-1a2b3c4d', GITHUB_TOKEN: 'ghub-1a2b3c4d' });
  const copilot = agentChildEnv(bare, 'copilot');
  assert.deepEqual([copilot.COPILOT_GITHUB_TOKEN, copilot.GH_TOKEN, copilot.GITHUB_TOKEN], ['copilot-1a2b3c4d', 'gh-1a2b3c4d', 'ghub-1a2b3c4d']);
  const codex = agentChildEnv(bare, 'codex');
  assert.deepEqual([codex.COPILOT_GITHUB_TOKEN, codex.GH_TOKEN, codex.GITHUB_TOKEN], [undefined, undefined, undefined]);
});

test('the intercom token the harness hands a council member arrives', (t) => {
  const envOfAgent = agentSetup(t, {});
  const seen = envOfAgent({ intercom: { url: 'http://127.0.0.1:1', token: 'room-1a2b3c4d' } });
  assert.equal(seen.FACTORY_INTERCOM_TOKEN, 'room-1a2b3c4d');
});
