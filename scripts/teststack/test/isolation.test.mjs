// `factory teststack` runs a repository's code (image builds, stack build commands, compose): its children get the
// isolated environment, and the harness's own process.env is left alone.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { main } from '../teststack.mjs';
import { EXIT } from '../lib/common.mjs';
import { fakeRunner, makeRepo } from './helpers.mjs';

// Exits 7 with a credential, 8 without the config's isolation.env, 9 without the harness's own non-secret variable.
const PROBE = `const e = process.env;\nprocess.exit(e.ISOLATION_PROBE_TOKEN ? 7 : e.ISOLATION_PROBE_SET !== 'yes' ? 8 : e.E2E_PROBE !== 'kept' ? 9 : 0);\n`;

afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
  delete process.env.E2E_PROBE;
});

test('stack.build.all runs without the harness credentials and keeps the harness variables', async () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
  process.env.E2E_PROBE = 'kept';
  const root = makeRepo(
    { isolation: { env: { ISOLATION_PROBE_SET: 'yes' } }, stack: { services: { web: { inputs: ['web/**'] } }, build: { all: 'node probe.mjs' } } },
    { 'probe.mjs': PROBE },
    { git: true },
  );
  const code = await main(['--root', root, 'build'], { cwd: root, overrides: { runner: fakeRunner() } });
  assert.equal(code, EXIT.ok);
  assert.equal(process.env.ISOLATION_PROBE_TOKEN, 'leak-1a2b3c4d', 'the harness keeps its own environment');
});

test('a store password and a stack.env override come from the shell even with a credential-shaped name; other tokens stay out', async () => {
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
  process.env.E2E_PROBE = 'kept';
  process.env.PROBE_DB_PASSWORD = 'from-shell';
  process.env.PROBE_API_KEY = 'override';
  const keep = `const e = process.env;\nprocess.exit(e.ISOLATION_PROBE_TOKEN ? 7 : e.PROBE_DB_PASSWORD !== 'from-shell' ? 8 : e.PROBE_API_KEY !== 'override' ? 9 : 0);\n`;
  const root = makeRepo(
    { stack: { env: { PROBE_API_KEY: 'default' }, services: { web: { inputs: ['web/**'] } }, build: { all: 'node probe.mjs' } }, teststack: { stores: { db: { type: 'postgres', service: 'postgres', passwordEnv: 'PROBE_DB_PASSWORD', databases: ['appdb'] } } } },
    { 'probe.mjs': keep },
    { git: true },
  );
  const code = await main(['--root', root, 'build'], { cwd: root, overrides: { runner: fakeRunner() } });
  delete process.env.PROBE_DB_PASSWORD;
  delete process.env.PROBE_API_KEY;
  assert.equal(code, EXIT.ok);
});

test('a config problem outside the stack sections is a usage error with a one-line message', async () => {
  const root = makeRepo({ stack: { services: { web: { inputs: ['web/**'] } } } }, { '.factory/app.json': JSON.stringify({ stack: { services: { web: { build: 'rm -rf /' } } } }) }, { git: true });
  const written = [];
  const stderr = process.stderr.write;
  process.stderr.write = chunk => (written.push(String(chunk)), true);
  const stdout = process.stdout.write;
  process.stdout.write = () => true;
  let code;
  try {
    code = await main(['--root', root, 'build'], { cwd: root, overrides: { runner: fakeRunner() } });
  } finally {
    process.stderr.write = stderr;
    process.stdout.write = stdout;
  }
  assert.equal(code, EXIT.usage);
  const lines = written.join('').split('\n').filter(l => l.includes('error:'));
  assert.equal(lines.length, 1, written.join(''));
  assert.match(lines[0], /not application topology/);
  assert.ok(!written.join('').includes('    at '), 'no stack trace');
});
