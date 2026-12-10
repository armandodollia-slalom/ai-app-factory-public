// The overlay in the other worktrees the factory adds in a member (scripts/pipeline/lib/overlay.mjs copyOverlay): a UI
// bug's before checkout (baseCheckout, whose stack settings live in the member's .factory/config.json), the worktree
// test automation writes a rule's adapter in (writeAdapter) and the delivery worktree of a branch made outside any
// ticket (the retro's publish) have the member's overlay. The rule gate's export of a commit (exportOf) has none: it must
// be exactly the commit. The member's checkout is left as it was.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderWorkspace } from '../../factory/lib/workspace-render.mjs';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { PRUNE_DEFAULTS, defaultExec, listWorktrees, removeBaseCheckout } from '../../factory/lib/prune.mjs';
import { baseCheckout } from '../../pr-video/lib/bugpair.mjs';
import { publish } from '../../retro/lib/lessons.mjs';
import { writeAdapter } from '../../rules/lib/adapter.mjs';
import { exportOf } from '../../rules/lib/persist.mjs';
import { loadConfig } from '../lib/config.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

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
// of every file but the factory's own state (the worktrees and run records these functions keep) under .factory/state/
// and the metrics a delivery records under .factory/metrics/.
function checkoutOf(f, dir) {
  const { files, ...rest } = f.snapshot(dir);
  return { ...rest, files: Object.fromEntries(Object.entries(files).filter(([p]) => !/^\.factory\/(state|metrics)\//.test(p)).map(([p, b]) => [p, b.toString('base64')])) };
}

// How many worktrees the repository of the checkout `dir` has (its main checkout counts).
const worktreeCount = (f, dir) => f.git(dir, ['worktree', 'list', '--porcelain']).stdout.split('\n').filter((l) => l.startsWith('worktree ')).length;

// Each run was in a folder other than the member's checkout, and saw the overlay there.
function assertOverlaySeen(seen, member) {
  assert.ok(seen.length > 0, 'the function ran something in its worktree');
  for (const s of seen) {
    assert.notEqual(s.dir, member);
    assert.deepEqual({ pointer: s.pointer, vendored: s.vendored }, { pointer: true, vendored: true }, `the overlay in ${s.dir}`);
  }
}

test('baseCheckout: the before checkout has the member\'s settings, and the prune still removes it, leaving the member as it was', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const before = checkoutOf(f, api);
  const base = baseCheckout(api, 'origin/develop', '.factory/state', { log: () => {} });
  assertOverlaySeen([overlayIn(base.dir)], api);
  const config = JSON.parse(fs.readFileSync(path.join(base.dir, '.factory/config.json'), 'utf8'));
  assert.equal(config.sessions?.env?.PROBE_ENV, 'on', 'the member\'s own settings, from the overlay');
  assert.match(config.stack.imageTag, new RegExp(`-base-${base.sha.slice(0, 12)}$`));
  assert.equal(f.statusOf(base.dir), '', 'the copies are excluded in the before checkout too');
  // Every file the before run wrote is recorded, so the prune can tell the checkout is the factory's alone.
  const g = { root: api, main: api, wtDir: path.join(api, '.factory/state'), worktrees: listWorktrees(api), leases: [], settings: { ...PRUNE_DEFAULTS }, exec: defaultExec, docker: 'docker', now: Date.now() };
  assert.deepEqual(removeBaseCheckout(g, api, base), { removed: [base.real], kept: [] });
  assert.equal(fs.existsSync(base.dir), false);
  assert.equal(worktreeCount(f, api), 1);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('writeAdapter: test automation writes the adapter in a worktree with the overlay, which the adapter\'s change leaves out, and the member is left as it was', async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const loaded = loadConfig(null, api);
  const config = { ...loaded, project: { ...loaded.project, languages: [] } };
  const rule = { id: 'RULE-1', text: 'An order\'s status only moves forward.', data: { title: 'Order status', area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } } };
  const before = checkoutOf(f, api);
  const seen = [];
  const run = async (o) => {
    seen.push(overlayIn(o.cwd));
    return { ok: true, output: '' };
  };
  const out = await writeAdapter(config, rule, { run, trial: async () => 'the adapter does not run here' });
  assert.equal(out.status, 'not-passed');
  assertOverlaySeen(seen, api);
  assert.deepEqual([...new Set(seen.map((s) => fs.realpathSync(s.dir)))], [fs.realpathSync(out.worktree)]);
  const status = f.statusOf(out.worktree).split('\n').filter(Boolean);
  assert.ok(status.length > 0 && status.every((l) => l.startsWith('?? rules/RULE-1/adapter/')), `only the adapter is the change's:\n${status.join('\n')}`);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('exportOf: the rule gate\'s export has no overlay (it must be exactly the commit), and the member is left as it was', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const before = checkoutOf(f, api);
  const fresh = exportOf(loadConfig(null, api), f.git(api, ['rev-parse', 'HEAD']).stdout.trim());
  assert.deepEqual(overlayIn(fresh.dir), { dir: fresh.dir, pointer: false, vendored: false });
  assert.equal(fresh.drift(), null);
  fresh.remove();
  assert.equal(fs.existsSync(fresh.dir), false);
  assert.equal(worktreeCount(f, api), 1);
  assert.deepEqual(checkoutOf(f, api), before);
});

test('publish: the delivery worktree of a branch made outside any ticket has the overlay while it is delivered, and the member is left as it was', async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  f.git(api, ['branch', 'retro/lessons-test', 'HEAD']);
  const before = checkoutOf(f, api);
  const seen = [];
  const at = (dir) => seen.push(overlayIn(dir));
  const io = {
    push: ({ worktree }) => (at(worktree), { pushed: true }),
    repo: () => 'acme/api',
    gate: async () => ({ state: 'success', names: ['CI'], failing: [], pending: [], rounds: 0 }),
    analysisGate: ({ cwd }) => (at(cwd), { ok: true, results: [] }),
    analyse: async ({ worktree }) => at(worktree),
    demoVideo: async ({ worktree }) => (at(worktree), null),
    media: () => ({ notes: [] }),
    ownsPr: () => true,
    regate: () => {},
    usage: () => [],
    stateDecision: async () => {},
  };
  const open = async ({ draft }) => ({ pushed: true, url: 'https://github.com/acme/api/pull/5', draft });
  const out = await publish(loadConfig(null, api), { branch: 'retro/lessons-test', push: true, title: 'Update agent lessons', body: 'b' }, { open, io });
  assert.deepEqual([out.status, out.url], ['pr', 'https://github.com/acme/api/pull/5']);
  assertOverlaySeen(seen, api);
  for (const s of seen) assert.equal(fs.existsSync(s.dir), false, `${s.dir} is removed`);
  assert.equal(worktreeCount(f, api), 1);
  assert.deepEqual(checkoutOf(f, api), before);
});
