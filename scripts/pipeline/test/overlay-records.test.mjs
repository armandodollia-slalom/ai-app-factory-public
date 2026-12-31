// Run records in a workspace member: metrics spool to the member's main checkout (a worktree is removed after its run)
// and the sink ships them from there; a stage CLI's plans and scenarios go back to the workspace (records/<member>/,
// which a person commits); the pre-push check reads a member's plans from the file system (they are never committed
// there); nothing is committed to the team's branch; the factory guard keeps .factory/app.json the workspace's. The
// records stay under .factory/ (excluded from git), so the member's checkout and its worktrees keep a clean git status;
// a member whose record folders are elsewhere is refused.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { memberDoctor, renderWorkspace, uninstallMember } from '../../factory/lib/workspace-render.mjs';
import { commitRecords, keepOutsideGit, putBackOutsideGit } from '../../implement/lib/gitops.mjs';
import { ConfigError, loadConfig } from '../lib/config.mjs';
import { enforceProtected, protectedSnapshot } from '../lib/factory-guard.mjs';
import { addWorktree, gitReader } from '../lib/git.mjs';
import { copyOverlay, recordReader, syncRecords } from '../lib/overlay.mjs';
import { push } from '../lib/sink.mjs';
import { metricsFile } from '../lib/state.mjs';
import { appendJsonl } from '../lib/util.mjs';
import { readWorkspace } from '../lib/workspace.mjs';
import { seedTicket } from './fixtures/tickets.mjs';
import { CASES, cleanEnv, filesIn, hookDecision, preToolHook, rendered, storyText, writeJson } from './fixtures/workspace-member.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const INSTALL = path.resolve(here, '../../..');
const FACTORY = path.join(INSTALL, 'bin/factory.mjs');
const FAKE_AGENT = path.join(here, 'fixtures/fake-agent.mjs');
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const writeFile = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const STORY_TEXT = storyText('FIX-1');

// A worktree of api on a new branch at origin/develop, with the overlay, as the implement stage makes one.
function worktreeOf(f, name = 'api-fix-1', branch = 'FIX-1-work') {
  const wt = path.join(f.parent, name);
  addWorktree(f.members.api, ['-q', '-b', branch, wt, 'origin/develop']);
  copyOverlay(f.members.api, wt);
  return wt;
}

// `factory <args>` at `root` with the fake agent playing `script`.
function factory(f, root, args, { script = {}, input = '' } = {}) {
  const scriptFile = path.join(f.parent, `agent-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  return spawnSync(process.execPath, [FACTORY, ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    timeout: 300_000,
    env: { ...cleanEnv(), PIPELINE_ROOT: root, PIPELINE_AGENT_CMD: `"${process.execPath}" "${FAKE_AGENT}"`, PIPELINE_FAKE_SCRIPT: scriptFile },
  });
}

// `factory feature-verification plan FIX-1` at `root`: the planner writes two cases and the verifier passes them.
function planFix1(f, root) {
  seedTicket(root, { key: 'FIX-1', text: STORY_TEXT });
  const r = factory(f, root, ['feature-verification', 'plan', 'FIX-1'], { script: { 'test-planner': [{ writePlan: CASES, result: { status: 'done', cases: 2 } }], 'test-plan-verifier': [{ result: { score: 10, summary: 'complete', gaps: [] } }] } });
  assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
  return r;
}

test('metrics written in a worktree of a member land in the member spool, and git status stays clean', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const wt = worktreeOf(f);
  const before = { api: f.statusOf(api), wt: f.statusOf(wt) };
  const config = loadConfig(null, wt);
  const file = metricsFile(config, 'decisions.jsonl');
  assert.equal(file, path.join(api, '.factory/state/metrics-spool/decisions.jsonl'), 'the main checkout\'s spool, whatever FACTORY_METRICS_SPOOL says');
  appendJsonl(file, { ts: '2026-12-09T00:00:00Z', story: 'FIX-1', decision: 'probe' });
  assert.equal(exists(wt, '.factory/metrics/decisions.jsonl'), false);
  assert.equal(read(api, '.factory/state/metrics-spool/decisions.jsonl').includes('"decision":"probe"'), true);
  assert.equal(metricsFile(loadConfig(null, api), 'decisions.jsonl'), file, 'the main checkout spools to the same file');
  // A metrics file in the worktree (an older run's) is never committed to the team's branch.
  writeFile(wt, '.factory/metrics/decisions.jsonl', '{"old":true}\n');
  const head = f.git(wt, ['rev-parse', 'HEAD']).stdout;
  assert.equal(commitRecords(wt, 'Pipeline records'), false);
  assert.equal(f.git(wt, ['rev-parse', 'HEAD']).stdout, head);
  assert.deepEqual({ api: f.statusOf(api), wt: f.statusOf(wt) }, before);
  assert.equal(before.api, '?? notes.txt\n', 'only the developer\'s own file');
  assert.equal(before.wt, '');
});

test('a directory sink ships the spooled records', async (t) => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'sink-store-'));
  t.after(() => fs.rmSync(store, { recursive: true, force: true }));
  const f = rendered(t, { metrics: { sink: { type: 'directory', path: store } } });
  const api = f.members.api;
  const wt = worktreeOf(f);
  const config = loadConfig(null, wt);
  appendJsonl(metricsFile(config, 'decisions.jsonl'), { ts: '2026-12-09T00:00:00Z', story: 'FIX-1', decision: 'from-the-worktree' });
  const result = await push(config);
  assert.equal(result.shipped, 1, JSON.stringify(result));
  const shipped = filesIn(path.join(store, 'api', 'decisions'));
  assert.equal(shipped.length, 1);
  assert.match(read(path.join(store, 'api', 'decisions'), shipped[0]), /"decision":"from-the-worktree"/);
  // The cursors live beside the spool, in the main checkout: a push from there ships nothing twice.
  assert.equal(exists(api, '.factory/state/sink/cursors.json'), true);
  assert.equal(exists(wt, '.factory/state/sink/cursors.json'), false);
  assert.equal((await push(loadConfig(null, api))).shipped, 0);
  assert.equal(f.statusOf(wt), '');
});

test('a stage CLI ending in a worktree copies its plans and scenarios to the workspace', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const wt = worktreeOf(f);
  const before = f.statusOf(api);
  writeFile(wt, '.factory/stack/scenarios/fix-1/scenario.json', '{ "steps": [] }\n');
  planFix1(f, wt);
  const plans = path.join(f.ws, 'records/api/plans');
  assert.deepEqual(filesIn(plans), ['FIX-1/TC-FIX-1-01-case.md', 'FIX-1/TC-FIX-1-02-case.md', 'FIX-1/_index.md']);
  for (const p of filesIn(plans)) assert.equal(read(plans, p), read(wt, `.factory/plans/${p}`), p);
  assert.equal(read(f.ws, 'records/api/scenarios/fix-1/scenario.json'), '{ "steps": [] }\n');
  assert.equal(f.statusOf(wt), '');
  assert.equal(f.statusOf(api), before);
  // A changed record is written again; an unchanged one is not.
  writeFile(wt, '.factory/stack/scenarios/fix-1/scenario.json', '{ "steps": [1] }\n');
  assert.deepEqual(syncRecords(wt).copied, ['records/api/scenarios/fix-1/scenario.json']);
  assert.equal(read(f.ws, 'records/api/scenarios/fix-1/scenario.json'), '{ "steps": [1] }\n');
  assert.deepEqual(syncRecords(wt).copied, []);
  // The records are the workspace's to commit: they show there as new files, never committed by the engine.
  assert.match(f.statusOf(f.ws), /^\?\? records\/api\/plans\/FIX-1\/_index\.md$/m);
  // A plain repository syncs nothing.
  assert.deepEqual(syncRecords(f.vendorRepo), { copied: [] });
});

test('what a fix changed outside git is put back in the workspace\'s copy too, and a case it added does not come back', (t) => {
  const f = rendered(t);
  const wt = worktreeOf(f);
  const plan = '.factory/plans/FIX-1';
  const copy = 'records/api/plans/FIX-1';
  const story = '.factory/state/board/FIX-1/story.md';
  const texts = () => [read(wt, `${plan}/_index.md`), read(f.ws, `${copy}/_index.md`), read(wt, story)];
  writeFile(wt, `${plan}/_index.md`, 'verified\n');
  writeFile(wt, story, 'notes\n');
  syncRecords(wt);
  keepOutsideGit(wt, [story, plan, '.factory/stack/scenarios/fix-1']);
  for (const file of [`${plan}/_index.md`, `${plan}/TC-FIX-1-02.md`, '.factory/stack/scenarios/fix-1/scenario.json', story]) writeFile(wt, file, 'of the fix\n');
  syncRecords(wt);
  assert.ok(exists(f.ws, `${copy}/TC-FIX-1-02.md`));
  putBackOutsideGit(wt);
  copyOverlay(f.members.api, wt);
  assert.deepEqual(texts(), ['verified\n', 'verified\n', 'notes\n']);
  assert.deepEqual([[wt, `${plan}/TC-FIX-1-02.md`], [wt, '.factory/stack/scenarios/fix-1'], [f.ws, `${copy}/TC-FIX-1-02.md`], [f.ws, 'records/api/scenarios/fix-1']].filter(([dir, file]) => exists(dir, file)), []);
  assert.deepEqual(syncRecords(wt).copied, []);
  // Only once.
  writeFile(wt, story, 'later\n');
  putBackOutsideGit(wt);
  assert.equal(read(wt, story), 'later\n');
  // Stopped while the copies were being deleted (a file of them cannot be): what is left of them is not put back.
  keepOutsideGit(wt, [story, plan]);
  const kept = path.join(wt, '.factory/state/pr-check/.kept');
  fs.chmodSync(path.join(kept, '1'), 0o555);
  assert.throws(() => keepOutsideGit(wt, []), /EACCES|EPERM/);
  fs.chmodSync(path.join(kept, '1'), 0o755);
  putBackOutsideGit(wt);
  assert.deepEqual(texts(), ['verified\n', 'verified\n', 'later\n']);
});

test('a member whose plans or scenarios are outside .factory/ is refused by loading, render and doctor, and uninstall still works', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  // The developer's local settings, read by loading and by render alike.
  writeJson(path.join(f.ws, 'factory-workspace.local.json'), { members: { fakes: { folder: '../elsewhere/fakes-clone' } }, settings: { featureVerification: { plansDir: 'docs/plans' } } });
  const refusal = /featureVerification\.plansDir is "docs\/plans", and a workspace member keeps its run records under \.factory\/ \(excluded from git as a whole\)/;
  assert.throws(() => loadConfig(null, api), (e) => e instanceof ConfigError && refusal.test(e.message));
  const before = f.snapshot(api);
  assert.throws(() => renderWorkspace(f.ws, INSTALL, { member: 'api' }), (e) => e instanceof ConfigError && /^members\/api: /.test(e.message) && refusal.test(e.message));
  assert.deepEqual(f.snapshot(api), before, 'the refused render wrote nothing');
  const row = memberDoctor(readWorkspace(f.ws), 'api', INSTALL).rows.find(([what]) => what === 'the overlay in step with the workspace');
  assert.equal(row[1], false);
  assert.match(row[2], refusal);
  // The default folders and any folder below .factory/ load.
  writeJson(path.join(f.ws, 'factory-workspace.local.json'), { members: { fakes: { folder: '../elsewhere/fakes-clone' } }, settings: { teststack: { scenariosDir: './.factory/scenarios/' } } });
  assert.equal(loadConfig('feature-verification', api).teststack.scenariosDir, './.factory/scenarios/');
  writeJson(path.join(f.ws, 'factory-workspace.local.json'), { members: { fakes: { folder: '../elsewhere/fakes-clone' } }, settings: { teststack: { scenariosDir: '.factory' } } });
  assert.throws(() => loadConfig('teststack', api), /teststack\.scenariosDir is "\.factory"/);
  assert.ok(uninstallMember(readWorkspace(f.ws), 'api', INSTALL, { all: true }).removed.length > 0, 'uninstall takes the overlay out all the same');
});

test('a sync during a workspace-root agent run survives the guard', (t) => {
  const f = rendered(t);
  const wt = worktreeOf(f);
  writeFile(wt, '.factory/plans/FIX-1/_index.md', '# Test plan: FIX-1\n');
  const snapshot = protectedSnapshot(loadConfig(null, f.ws), f.ws, 'implementer');
  assert.ok(snapshot, 'the guard applies to the agent');
  assert.deepEqual(syncRecords(wt).copied, ['records/api/plans/FIX-1/_index.md']);
  assert.deepEqual(enforceProtected(snapshot), []);
  assert.equal(read(f.ws, 'records/api/plans/FIX-1/_index.md'), '# Test plan: FIX-1\n');
  // The agent itself still may not write there.
  const write = { tool_name: 'Write', tool_input: { file_path: path.join(f.ws, 'records/api/plans/FIX-1/_index.md'), content: 'x' } };
  assert.match(hookDecision(preToolHook(f.ws, write, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: f.ws }))?.deny ?? '', /^Factory guard: records\/api\/plans\/FIX-1\/_index\.md belongs to the factory/);
});

test('the pre-push check reads a plan from the file system in a member', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  planFix1(f, api);
  const head = f.git(api, ['rev-parse', 'HEAD']).stdout.trim();
  const prePush = () => factory(f, api, ['feature-verification', 'check', '--pre-push'], { input: `refs/heads/FIX-1-work ${head} refs/heads/FIX-1-work ${'0'.repeat(40)}\n` });
  const config = loadConfig('feature-verification', api);
  assert.match(recordReader(config, head).read('.factory/plans/FIX-1/_index.md') ?? '', /verified-score/, 'a plan is read from the file system');
  assert.equal(recordReader(config, head).read('src/app.mjs'), 'export const answer = () => 42;\n', 'the rest from git');
  assert.equal(recordReader(config, head).read('notes.txt'), null, 'an untracked file outside the records is not at the revision');
  const verified = prePush();
  assert.equal(verified.status, 0, `${verified.stdout}\n${verified.stderr}`);
  assert.match(verified.stdout, /ok +FIX-1 +plan=verified/);
  seedTicket(api, { key: 'FIX-1', text: `${STORY_TEXT}\nRule: a coupon is used once.\n` });
  const stale = prePush();
  assert.equal(stale.status, 1, `${stale.stdout}\n${stale.stderr}`);
  assert.match(stale.stdout, /FAIL FIX-1 +plan=stale/);
  // Outside a member the reader is git's.
  const plain = { root: f.vendorRepo, featureVerification: { plansDir: '.factory/plans' }, teststack: { scenariosDir: '.factory/stack/scenarios' } };
  assert.deepEqual(Object.keys(recordReader(plain, 'HEAD')), Object.keys(gitReader(f.vendorRepo, 'HEAD')));
  assert.equal(recordReader(plain, 'HEAD').read('.claude/agents/qa-helper.md'), gitReader(f.vendorRepo, 'HEAD').read('.claude/agents/qa-helper.md'));
});

test('an agent write to .factory/app.json is denied in a member, allowed in a plain repository', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const app = JSON.stringify({ project: { services: [] } });
  const write = (root) => hookDecision(preToolHook(root, { tool_name: 'Write', tool_input: { file_path: path.join(root, '.factory/app.json'), content: app } }, { PIPELINE_CHILD: '1' }));
  const reason = 'Factory guard: in a workspace member .factory/app.json comes from the workspace (members/<name>/.factory/app.json), where a person changes it.';
  assert.deepEqual(write(api), { deny: reason });
  const wt = worktreeOf(f);
  assert.deepEqual(write(wt), { deny: reason }, 'in a worktree of the member too');
  assert.deepEqual(hookDecision(preToolHook(wt, { tool_name: 'Bash', tool_input: { command: `echo '${app}' > .factory/app.json` } }, { PIPELINE_CHILD: '1' })), { deny: reason });
  // A write the guard did not see (a script) is put back after the run.
  const config = loadConfig(null, wt);
  const snapshot = protectedSnapshot(config, wt, 'implementer');
  writeFile(wt, '.factory/app.json', `${app}\n`);
  // From the worktree, the main checkout's app.json too.
  writeFile(api, '.factory/app.json', `${app}\n`);
  assert.deepEqual(enforceProtected(snapshot), ['.factory/app.json (in a workspace member .factory/app.json comes from the workspace (members/<name>/.factory/app.json), where a person changes it)', path.join(api, '.factory/app.json')]);
  assert.equal(exists(wt, '.factory/app.json'), false);
  assert.equal(exists(api, '.factory/app.json'), false);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'plain-app-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: plain });
  writeJson(path.join(plain, '.factory/config.json'), {});
  assert.equal(write(plain), null);
});
