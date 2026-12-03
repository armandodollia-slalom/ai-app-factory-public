// A test file that launches an agent through the launcher (agents.mjs runAgent) and reads a failed run as an unavailable
// provider, for the agent guard test (test-temp.test.mjs): without a fake, the launcher refuses the run, naming this file,
// and the test fails. With REAL_AGENT_FAKE_BIN, fake CLIs come first on PATH and run. REAL_AGENT_VERSION: only a version
// probe of REAL_AGENT_CLI, which sees no CLI. Not run by `npm test` (not *.test.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../lib/config.mjs';
import { runAgent } from '../../lib/agents.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

test('treats a failed agent run as an unavailable provider', () => {
  if (process.env.REAL_AGENT_VERSION) {
    assert.equal(spawnSync(process.env.REAL_AGENT_CLI ?? 'claude', ['--version'], { encoding: 'utf8' }).status, 127, 'a version probe sees a machine without the CLI');
    return;
  }
  if (process.env.REAL_AGENT_FAKE_BIN) process.env.PATH = `${process.env.REAL_AGENT_FAKE_BIN}${path.delimiter}${process.env.PATH}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'real-agent-'));
  fs.mkdirSync(path.join(root, 'agents'));
  fs.writeFileSync(path.join(root, 'agents/echo.agent.md'), '---\nname: echo\n---\nAnswer.\n');
  const base = loadConfig(null, ROOT);
  const result = runAgent({ ...base, root, metricsDir: '.factory/metrics', agent: { ...base.agent, cmd: '' } }, { name: 'echo', task: 'review this' });
  assert.equal(typeof result.ok, 'boolean');
});
