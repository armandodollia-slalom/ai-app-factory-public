// The API evidence replay runs the repository's Playwright specs: without the harness credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { captureApiEvidence } from '../lib/evidence.mjs';
import { loadConfig } from '../../pipeline/lib/config.mjs';

// Writes the report only when the credential is gone and the config's isolation.env is there.
const PROBE = `const e = process.env;\nif (e.ISOLATION_PROBE_TOKEN || e.ISOLATION_PROBE_SET !== 'yes') process.exit(7);\nrequire('node:fs').writeFileSync(e.PLAYWRIGHT_JSON_OUTPUT_NAME, '{"suites":[]}');\n`;
let root;
afterEach(() => {
  delete process.env.ISOLATION_PROBE_TOKEN;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

test('the evidence replay runs without the harness credentials', () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-isolation-')));
  spawnSync('git', ['init', '-q', '-b', 'main', root]);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write('.factory/config.json', JSON.stringify({ project: { name: 'ledger', languages: [], services: [], testRoots: ['e2e'] }, isolation: { env: { ISOLATION_PROBE_SET: 'yes' } }, board: { evidence: { playwright: ['node', 'probe.cjs'], extensions: ['.ts'] } } }));
  write('probe.cjs', PROBE);
  write('e2e/RS-9.spec.ts', '// TC-RS-9-01\n');
  process.env.ISOLATION_PROBE_TOKEN = 'leak-1a2b3c4d';
  const config = loadConfig('board', root);
  captureApiEvidence(config, { key: 'RS-9' });
  assert.ok(fs.existsSync(path.join(root, config.stateDir, 'evidence/RS-9/report.json')));
});
