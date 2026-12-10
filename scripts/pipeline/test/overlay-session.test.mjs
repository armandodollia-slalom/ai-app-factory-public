// An interactive session in a workspace member, end to end: the developer's agent runs `factory start`, changes code and
// runs `factory done`, and the member's Stop hook (from render's untracked .claude/settings.json, through the shim
// render wrote, the engine from FACTORY_HOME) runs the review and the feature verification stages in the member's main
// checkout. The plan goes back to the workspace (records/<member>/), metrics spool in the member, and the member's git
// status shows only the session's change and the tests the agent wrote. The factory's pre-push git hook runs in a member
// whose core.hooksPath render pointed at the overlay.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { seedTicket } from './fixtures/tickets.mjs';
import { CASES, cleanEnv, filesIn, rendered, storyText } from './fixtures/workspace-member.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const INSTALL = path.resolve(here, '../../..');
const FAKE_AGENT = path.join(here, 'fixtures/fake-agent.mjs');
const SHIM = '.factory/bin/factory.mjs';
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const jsonLines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// A person's environment: none of the pipeline's own variables, the engine at FACTORY_HOME (the shim finds it there),
// and the fake agent playing `script` (written to a file in the fixture's folder), recording each call's
// FACTORY_WORKSPACE (<script>.env.jsonl) beside its cwd (<script>.cwd.jsonl).
function sessionEnv(f, script) {
  const scriptFile = path.join(f.parent, 'agent-script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  return { ...cleanEnv(), FACTORY_HOME: INSTALL, PIPELINE_AGENT_CMD: `"${process.execPath}" "${FAKE_AGENT}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_FAKE_RECORD_ENV: 'FACTORY_WORKSPACE' };
}

// `node .factory/bin/factory.mjs <args>` in `dir`, as the member's hooks and a person's `factory` command run it.
function shim(dir, env, args, input = '') {
  const r = spawnSync(process.execPath, [SHIM, ...args], { cwd: dir, env, input, encoding: 'utf8', timeout: 300_000 });
  assert.equal(r.status, 0, `factory ${args.join(' ')}:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
}

// A ceiling, not an expectation: the background run is slower on a loaded machine.
async function waitFor(predicate, timeoutMs = 600_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting for the background run');
}

// The paths outside .factory/ whose bytes differ between two snapshots' files (added, removed or changed).
function changedOutsideFactory(before, after) {
  const paths = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  return [...paths].filter((p) => !p.startsWith('.factory/') && !(before.files[p] && after.files[p]?.equals(before.files[p]))).sort();
}

test('start, a change, done and the stop hook run the stages in a member, and only the change shows in git status', async (t) => {
  // A member gets no `factory init`, which drafts implExclude from a plain repository's test folders, so api lists its
  // e2e/ by hand (doctor --workspace fails a member that does not). The tests are not run, and the PR check's own hook
  // flow is covered elsewhere.
  const f = rendered(t, { sessions: { env: { PROBE_ENV: 'on' } }, implExclude: ['.factory', 'graphify-out', 'e2e'], featureVerification: { precheck: { runTests: false } }, prCheck: { hook: { enabled: false } } });
  const api = f.members.api;
  seedTicket(api, { key: 'FIX-1', text: storyText('FIX-1') });
  const before = f.snapshot(api);
  const wsBefore = f.statusOf(f.ws).split('\n').filter(Boolean);
  const env = sessionEnv(f, {
    'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    'test-planner': [{ writePlan: CASES, result: { status: 'done', cases: 2 } }],
    'test-plan-verifier': [{ result: { score: 10, summary: 'complete', gaps: [] } }],
    'test-automation': [{ writeTests: [1, 2], result: { status: 'done' } }],
    'test-automation-verifier': [{ result: { score: 10, gaps: [] } }],
  });

  // The session's settings are render's: the factory's hooks through the shim, and the member's sessions.env pins.
  const settings = JSON.parse(read(api, '.claude/settings.json'));
  assert.equal(settings.env.PROBE_ENV, 'on');
  assert.equal(settings.hooks.Stop[0].hooks[0].command, `node ${SHIM} hook stop`);
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, `node ${SHIM} hook session-start`);

  assert.match(shim(api, env, ['start', 'FIX-1']), /^Active story: FIX-1\. Story: \.factory\/state\/board\/FIX-1\/story\.md\.\nTest plan for FIX-1: missing/);
  const context = JSON.parse(shim(api, env, ['hook', 'session-start'])).additionalContext;
  assert.match(context, /active story FIX-1[\s\S]*Architecture review for FIX-1: not run[\s\S]*Keep src\/app\.mjs free of side effects[\s\S]*Feature verification for FIX-1: plan missing/, 'the member\'s lessons from the workspace too');
  fs.writeFileSync(path.join(api, 'src/app.mjs'), 'export const answer = () => 43;\n');
  assert.match(shim(api, env, ['done']), /^FIX-1 marked complete/);

  // The Stop hook, as Claude Code calls it at the end of the turn.
  const stopPayload = { session_id: 'session-1', transcript_path: path.join(f.parent, 'transcript.jsonl'), cwd: api, hook_event_name: 'Stop', stop_hook_active: false };
  const stop = JSON.parse(shim(api, env, ['hook', 'stop'], JSON.stringify(stopPayload)));
  assert.match(stop.systemMessage, /architecture review approved FIX-1 \(round 1\)\.\nFeature verification: test automation for FIX-1 started in the background/);
  const state = () => JSON.parse(read(api, '.factory/state/stories/FIX-1.json'));
  await waitFor(() => !['starting', 'running'].includes(state().automation.status));
  assert.equal(state().automation.status, 'verified', read(api, state().automation.log));
  assert.match(shim(api, env, ['status', 'FIX-1']), /\[review\]\nFIX-1 +review=APPROVED[\s\S]*\[feature-verification]\nFIX-1 +plan=verified .*automation=verified\/verified/);
  assert.equal(shim(api, env, ['hook', 'stop'], JSON.stringify(stopPayload)), '', 'approved and verified: nothing left to do');

  // Every agent of the stages ran in api's checkout with the workspace handed to it.
  const envs = jsonLines(`${env.PIPELINE_FAKE_SCRIPT}.env.jsonl`);
  const cwds = jsonLines(`${env.PIPELINE_FAKE_SCRIPT}.cwd.jsonl`);
  const stageAgents = ['architecture-reviewer', 'test-planner', 'test-plan-verifier', 'test-automation', 'test-automation-verifier'];
  for (const agent of stageAgents) {
    assert.ok(envs.some((e) => e.agent === agent), `${agent} ran`);
    assert.deepEqual([...new Set(envs.filter((e) => e.agent === agent).map((e) => e.FACTORY_WORKSPACE))], [f.ws], agent);
    assert.deepEqual([...new Set(cwds.filter((c) => c.agent === agent).map((c) => c.cwd))], [api], agent);
  }

  // The plan and the scenario went back to the workspace, which a person commits; nothing else changed there.
  const plans = path.join(f.ws, 'records/api/plans');
  assert.deepEqual(filesIn(plans), ['FIX-1/TC-FIX-1-01-case.md', 'FIX-1/TC-FIX-1-02-case.md', 'FIX-1/_index.md']);
  for (const p of filesIn(plans)) assert.equal(read(plans, p), read(api, `.factory/plans/${p}`), p);
  const records = ['plans/FIX-1/TC-FIX-1-01-case.md', 'plans/FIX-1/TC-FIX-1-02-case.md', 'plans/FIX-1/_index.md', 'scenarios/fix-1/scenario.yaml'];
  assert.deepEqual(f.statusOf(f.ws).split('\n').filter(Boolean).filter((l) => !wsBefore.includes(l)), records.map((p) => `?? records/api/${p}`));
  // Metrics spool in the member's main checkout.
  assert.match(read(api, '.factory/state/metrics-spool/decisions.jsonl'), /"story":"FIX-1"/);
  assert.equal(fs.existsSync(path.join(api, '.factory/metrics')), false);

  // The member's git status: the session's change and the tests the agent wrote, beside the developer's own file.
  assert.equal(f.statusOf(api), ' M src/app.mjs\n?? e2e/teststack/fix-1.spec.ts\n?? notes.txt\n');
  const after = f.snapshot(api);
  assert.deepEqual([after.head, after.branch, after.stash, after.hooksPath, after.exclude], [before.head, before.branch, before.stash, before.hooksPath, before.exclude]);
  assert.deepEqual(changedOutsideFactory(before, after), ['e2e/teststack/fix-1.spec.ts', 'src/app.mjs'], 'no overlay file changed, no tracked file but the session\'s');

  // A new session still finds the active story.
  assert.match(JSON.parse(shim(api, env, ['hook', 'session-start'])).additionalContext, /active story FIX-1[\s\S]*Architecture review for FIX-1: APPROVED[\s\S]*Feature verification for FIX-1: plan verified, test automation verified/);
});

test('the pre-push git hook runs in a member whose hooks path is the overlay', (t) => {
  const f = rendered(t);
  // fakes: a feature branch with a local change, and no hooks of its own, so render pointed core.hooksPath at the overlay.
  const fakes = f.members.fakes;
  assert.equal(f.git(fakes, ['config', 'core.hooksPath']).stdout.trim(), '.factory/githooks');
  const env = sessionEnv(f, { 'test-planner': [{ writePlan: CASES, result: { status: 'done', cases: 2 } }], 'test-plan-verifier': [{ result: { score: 10, summary: 'complete', gaps: [] } }] });
  seedTicket(fakes, { key: 'FIX-7', text: storyText('FIX-7') });
  assert.match(shim(fakes, env, ['feature-verification', 'plan', 'FIX-7']), /FIX-7: verified/);
  // The story changed after the plan: the plan is stale, and the branch (xy/FIX-7-work) names the story.
  seedTicket(fakes, { key: 'FIX-7', text: `${storyText('FIX-7')}\nRule: a coupon is used once.\n` });
  const before = f.snapshot(fakes);
  const push = (extra = {}) => spawnSync('git', ['push', 'origin', 'xy/FIX-7-work'], { cwd: fakes, env: { ...env, ...extra }, encoding: 'utf8', timeout: 300_000 });
  const remoteBranch = () => f.git(fakes, ['ls-remote', '--heads', 'origin', 'xy/FIX-7-work']).stdout.trim();

  const blocked = push();
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(`${blocked.stdout}${blocked.stderr}`, /FAIL FIX-7 +plan=stale[\s\S]*Feature verification: push blocked/);
  assert.equal(remoteBranch(), '', 'the hook stopped the push');
  const skipped = push({ FV_SKIP: '1' });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.notEqual(remoteBranch(), '');
  assert.deepEqual(f.snapshot(fakes), before, 'the hook changed nothing in the checkout');
});
