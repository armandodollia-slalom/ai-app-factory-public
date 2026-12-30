// What a demo recording starts from: the test stack with the repository's own environment, and the main page's video.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { INSTALL_ROOT } from '../../pipeline/lib/settings.mjs';
import { makeRepo, needsYaml } from '../../teststack/test/helpers.mjs';
import { demoVideoArgs } from '../../implement/lib/implement.mjs';
import { renderSection } from '../lib/pr-video.mjs';
import { fitVideos, ownTests, runStack } from '../lib/local.mjs';

// A repository's store adapter runs inside the teststack command. It once saw the shell's environment only here, so the
// recording could not start a stack whose store reads a variable of isolation.env.
test('the recording starts the stack with isolation.env and the slot, and without the harness\'s tokens', needsYaml, (t) => {
  const store = `export const normalize = (c) => c;\nexport const probe = () => ({});\nexport const count = () => 1;\nexport const parseSection = () => {\n  const { KIT_DIR, TESTSTACK_SLOT, JIRA_API_TOKEN } = process.env;\n  if (KIT_DIR !== '/kit' || TESTSTACK_SLOT !== '2' || JIRA_API_TOKEN) throw new Error('the wrong environment');\n  return {};\n};\n`;
  const root = makeRepo(
    { isolation: { env: { KIT_DIR: '/kit' } }, teststack: { stores: { kit: { type: './.factory/stores/kit.mjs', service: 'kit' } } } },
    { '.factory/stores/kit.mjs': store, '.factory/stack/scenarios/_base/scenario.yaml': '{}\n', '.factory/stack/scenarios/a/scenario.yaml': 'kit: {}\n' },
  );
  const before = process.env.JIRA_API_TOKEN;
  process.env.JIRA_API_TOKEN = 'not-for-the-stack';
  t.after(() => (before === undefined ? delete process.env.JIRA_API_TOKEN : (process.env.JIRA_API_TOKEN = before)));
  const config = JSON.parse(fs.readFileSync(path.join(root, '.factory/config.json'), 'utf8'));
  assert.equal(runStack(config, root, 2, ['validate', 'a']), 0);
});

// Playwright names a test's videos in the order their pages opened, and attaches each one when it has finished saving.
test('the main page\'s video comes first in the manifest, also when a tab the test opened was saved before it', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reporter-')));
  const require = createRequire(path.join(INSTALL_ROOT, 'package.json'));
  const source = fs.readFileSync(path.join(INSTALL_ROOT, 'templates/e2e/video-reporter.ts'), 'utf8');
  fs.mkdirSync(path.join(dir, 'e2e'));
  fs.writeFileSync(path.join(dir, 'e2e/reporter.cjs'), require('typescript').transpileModule(source, { compilerOptions: { module: 'CommonJS', target: 'ES2022', esModuleInterop: true } }).outputText);
  const keep = process.env.E2E_KEEP_VIDEOS;
  process.env.E2E_KEEP_VIDEOS = '1';
  try {
    const { default: Reporter } = require(path.join(dir, 'e2e/reporter.cjs'));
    const video = (name) => {
      fs.writeFileSync(path.join(dir, name), name);
      return { name: 'video', path: path.join(dir, name), contentType: 'video/webm' };
    };
    const reporter = new Reporter();
    reporter.onBegin({ rootDir: dir, configFile: path.join(dir, 'playwright.config.ts') }, {});
    reporter.onTestEnd(
      { title: 'TC-A-1-01 opening a file', titlePath: () => ['a'], location: { file: path.join(dir, 'a.spec.ts'), line: 1 }, parent: { project: () => ({ name: 'e2e' }) }, expectedStatus: 'passed' },
      { status: 'passed', retry: 0, duration: 1, errors: [], attachments: [video('video-1.webm'), video('video-10.webm'), video('video.webm'), { name: 'demo-steps', body: Buffer.from('{}') }] },
    );
    reporter.onEnd();
    const out = path.join(dir, 'artifacts/e2e-videos');
    const [entry] = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')).tests;
    assert.deepEqual(entry.videos.map((v) => fs.readFileSync(path.join(out, v), 'utf8')), ['video.webm', 'video-1.webm', 'video-10.webm']);
    assert.equal(entry.steps, entry.videos[0].replace(/\.webm$/, '.steps.json'));
  } finally {
    if (keep === undefined) delete process.env.E2E_KEEP_VIDEOS;
    else process.env.E2E_KEEP_VIDEOS = keep;
  }
});

const e2eCase = (plan, n) => ({ id: `TC-${plan}-0${n}`, plan, layer: 'e2e' });
const specFiles = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-tests-'));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return root;
};

// A shared helper moved out of three older spec files, and all their tests were filmed with the ticket's own four.
test('a delivery films its tickets\' own cases, not the other tests of the specs it touched', () => {
  const root = specFiles({ 'new.spec.ts': "test('TC-APP-1-01 a'); test('TC-APP-1-02 b'); test('SB-01 c');", 'old.spec.ts': "test('SB-09 d'); test('TC-APP-9-01 e');" });
  const specs = ['new.spec.ts', 'old.spec.ts'];
  const cases = [e2eCase('APP-1', 1), e2eCase('APP-1', 2), e2eCase('APP-9', 1), { ...e2eCase('APP-1', 3), layer: 'unit' }];
  assert.deepEqual(ownTests(root, specs, cases, ['APP-1']), { specs: ['new.spec.ts'], grep: 'TC-APP-1-01|TC-APP-1-02', skipped: ['old.spec.ts'] });
  assert.deepEqual(ownTests(root, specs, cases, ['APP-1', 'APP-9']).specs, specs, 'every ticket of a group PR');
  assert.deepEqual(ownTests(root, specs, [...cases, { id: 'TC-APP-9-01', plan: 'EPIC-5', layer: 'e2e' }], ['APP-1', 'EPIC-5']).skipped, [], 'an epic\'s journeys belong to its own plan');
  assert.deepEqual(demoVideoArgs({ base: 'main', branch: 'b', head: 'h', keys: ['APP-1'], plans: ['EPIC-5'], resultFile: 'r' }).slice(-4), ['--tickets', 'APP-1', '--plans', 'EPIC-5']);
  const whole = { specs, grep: null, skipped: [] };
  assert.deepEqual(ownTests(root, specs, cases, ['APP-5']), whole, 'no spec names a case of the ticket');
  assert.deepEqual(ownTests(root, specs, cases, null), whole, 'a manual run names no ticket');
});

test('over the size limit the last evidence videos are left out, never a headline demo', () => {
  const dir = specFiles({});
  const entry = (name, headline) => {
    for (const ext of ['webm', 'vtt']) fs.writeFileSync(path.join(dir, `${name}.${ext}`), '');
    fs.truncateSync(path.join(dir, `${name}.webm`), 600 * 1024);
    return { title: name, file: 'a.spec.ts', ok: true, headline, video: `${name}.webm`, vtt: `${name}.vtt`, preview: null };
  };
  const entries = [entry('main', true), entry('first', false), entry('last', false)];
  assert.deepEqual(fitVideos(entries, dir, 2), [], 'under the limit');
  assert.deepEqual(fitVideos(entries, dir, 1).map((e) => e.title), ['last', 'first']);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['main.vtt', 'main.webm']);
  assert.match(entries[2].blocked, /under 1 MB \(prVideo\.maxTotalMb\)/);
  assert.deepEqual(fitVideos([entries[0]], dir, 0), [], 'the headline demo stays, whatever its size');
  const section = renderSection({ repo: 'o/r', branch: 'pr-videos', pr: 7, videos: entries });
  assert.match(section, /^- ✅ last: not published: /m);
  assert.doesNotMatch(section, /last\.webm/);
});
