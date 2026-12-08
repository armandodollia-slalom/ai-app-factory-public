// The demo recording runs the repository's Playwright specs: it gets the isolated environment, with the demo's own
// E2E_ variables and the harness's non-secret ones (the stack slot) on top.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { demoEnv } from '../lib/local.mjs';

const tools = { settings: { pacing: { stepDelaySec: 1, holdSec: 1, typeDelaySec: 0.1, cursorSec: 0.5 } } };
afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
  delete process.env.TESTSTACK_SLOT;
});

test('the demo recording runs without the harness credentials and keeps E2E_ variables', () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
  process.env.TESTSTACK_SLOT = '3';
  const config = { isolation: { env: { ISOLATION_PROBE_SET: 'yes' } } };
  const env = demoEnv(tools, process.env, { config });
  assert.equal(env.ISOLATION_PROBE_TOKEN, undefined);
  assert.equal(env.ISOLATION_PROBE_SET, 'yes');
  assert.equal(env.E2E_DEMO, '1');
  assert.equal(env.E2E_VIDEO_SIZE, '1280x720');
  assert.equal(env.TESTSTACK_SLOT, '3');
});
