// The overlay in the worktrees the harness runs a member's code or tools in (scripts/pipeline/lib/overlay.mjs
// copyOverlay): the merge-base checkout of an analysis tool (baseFindings), the PR refresh checkout of `board sync`
// (refreshDirtyPrs) and the stack's baseline build (baselineVerdict) have the member's overlay while they run there.
// CI's analysis jobs before a push (runAnalysisJobs) run without it, on the tree CI has. The member's checkout is left
// as it was.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderWorkspace } from '../../factory/lib/workspace-render.mjs';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { refreshDirtyPrs } from '../../board/lib/refresh.mjs';
import { runAnalysisJobs } from '../../implement/lib/analysis-gate.mjs';
import { baselineVerdict } from '../../teststack/lib/images.mjs';
import { CI_DATA } from '../lib/analysis/ci.mjs';
import { baseFindings } from '../lib/analysis/runner.mjs';
import { loadConfig } from '../lib/config.mjs';
import { PR_MARKER } from '../lib/util.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const EMPTY_SARIF = '{"version":"2.1.0","runs":[]}';

// The fixture workspace, vendored and rendered (every member), removed after the test.
function rendered(t) {
  const f = makeWorkspace();
  t.after(() => f.cleanup());
  f.vendorNow();
  renderWorkspace(f.ws, INSTALL, {});
  return f;
}

// What a run in the folder `dir` saw of the overlay: the member's pointer and a vendored agent.
const overlayIn = (dir) => ({ dir, pointer: fs.existsSync(path.join(dir, '.factory/workspace')), vendored: fs.existsSync(path.join(dir, '.claude/agents/qa-helper.md')) });

// The member's checkout as the factory must leave it: HEAD, branch, status, stash, hooks path, exclude file and the bytes
// of every file but the factory's own state (analysis caches) under .factory/state/.
function checkoutOf(f, dir) {
  const { files, ...rest } = f.snapshot(dir);
  return { ...rest, files: Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith('.factory/state/')).map(([p, b]) => [p, b.toString('base64')])) };
}

// How many worktrees the repository of the checkout `dir` has (its main checkout counts).
const worktreeCount = (f, dir) => f.git(dir, ['worktree', 'list', '--porcelain']).stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;

// Each run was in a worktree other than the member's checkout, saw the overlay there (or, with `overlay` false, none of
// it), and that worktree is gone.
function assertOverlaySeen(f, seen, member, overlay = true) {
  assert.ok(seen.length > 0, 'the function ran something in its worktree');
  for (const s of seen) {
    assert.notEqual(s.dir, member);
    assert.deepEqual({ pointer: s.pointer, vendored: s.vendored }, { pointer: overlay, vendored: overlay }, `the overlay in ${s.dir}`);
    assert.equal(fs.existsSync(s.dir), false, `${s.dir} is removed`);
  }
  assert.equal(worktreeCount(f, member), 1);
}

test('baseFindings: the merge-base checkout has the overlay while the tool runs, and the member is left as it was', async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const before = checkoutOf(f, api);
  const seen = [];
  const exec = async (cmd, args, o) => {
    seen.push(overlayIn(o.cwd));
    return { status: 0, stdout: EMPTY_SARIF, stderr: '' };
  };
  const tool = { id: 'probe', scope: 'repo', run: ['node', '-e', '0'], parse: 'sarif', output: 'stdout', timeoutSec: 30, baseline: 'merge-base' };
  const mergeBase = f.git(api, ['rev-parse', 'HEAD']).stdout.trim();
  const findings = await baseFindings(loadConfig(null, api), tool, { cwd: api, mergeBase, files: [], exec });
  assert.deepEqual(findings, []);
  assertOverlaySeen(f, seen, api);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('runAnalysisJobs: the checkout of HEAD has no overlay (CI\'s tree has none), and the member is left as it was', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  f.commitOnDevelop(api, { [CI_DATA]: `${JSON.stringify({ jobs: [{ id: 'scan', name: 'Scan', timeoutSec: 1 }], tools: {} })}\n` });
  const before = checkoutOf(f, api);
  const seen = [];
  const run = (cmd, args, o) => {
    seen.push(overlayIn(o.cwd));
    return { status: 0, stdout: '', stderr: '' };
  };
  const results = runAnalysisJobs(api, 'origin/develop', { run, config: loadConfig(null, api), cacheDir: path.join(f.parent, 'cache') });
  assert.deepEqual(results.map((r) => [r.job, r.ok]), [['scan', true]]);
  assertOverlaySeen(f, seen, api, false);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('refreshDirtyPrs: the PR checkout has the overlay when the base is merged in, and the member is left as it was', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const config = loadConfig(null, api);
  // A pipeline PR's branch on the member's origin, fetched for real by the refresh.
  f.git(path.join(f.parent, 'origins', 'api.git'), ['branch', 'feat/fix-1', 'develop']);
  const before = checkoutOf(f, api);
  const seen = [];
  const list = () => [{ number: 1, headRefName: 'feat/fix-1', baseRefName: 'develop', mergeStateStatus: 'DIRTY' }];
  const mergeBase = (dir) => {
    seen.push(overlayIn(dir));
    return { merged: false, upToDate: true };
  };
  const refreshed = refreshDirtyPrs(config, { list, stateOf: () => 'DIRTY', mergeBase, pause: () => {}, bodyOf: () => `Implements SHOP-1 (${PR_MARKER}).` });
  assert.deepEqual(refreshed, []);
  assertOverlaySeen(f, seen, api);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('baselineVerdict: the base commit checkout has the overlay while the build runs, and the member is left as it was', async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const before = checkoutOf(f, api);
  const seen = [];
  const run = async (ctx) => {
    seen.push(overlayIn(ctx.root));
  };
  const verdict = await baselineVerdict({ root: api, stack: { build: { all: 'build-all' } } }, { base: 'origin/develop', run });
  assert.match(verdict, /^Baseline: the same build succeeds on the base commit/);
  assertOverlaySeen(f, seen, api);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('baselineVerdict: a pointer that fails its trust check gives no verdict, and runs nothing', async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  fs.writeFileSync(path.join(api, '.factory/workspace'), '{ not json');
  let ran = false;
  const verdict = await baselineVerdict({ root: api, stack: { build: { all: 'build-all' } } }, { base: 'origin/develop', run: async () => (ran = true) });
  assert.match(verdict, /^No baseline build: the overlay could not be copied into the checkout of [0-9a-f]{7} \(.*\.factory\/workspace/);
  assert.equal(ran, false);
  assert.equal(worktreeCount(f, api), 1);
});
