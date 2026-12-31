// End-to-end runs of the pipeline (dispatcher, review and feature verification stages) in a throwaway git repo, with a
// scripted fake agent CLI standing in for Claude/Copilot/Codex (PIPELINE_AGENT_CMD).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CACHE, seedTicket } from './fixtures/tickets.mjs';
import { fsReader } from '../lib/git.mjs';
import { planContentSha, readPlan } from '../../feature-verification/lib/plans.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..', '..', '..');
const fakeAgent = path.join(here, 'fixtures', 'fake-agent.mjs');
const fakePolicy = path.join(here, 'fixtures', 'fake-policy.mjs');
let repo;
let scriptFile;

const sh = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r;
};
const gitc = (...args) => sh('git', args);
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const read = (rel) => fs.readFileSync(path.join(repo, rel), 'utf8');
const jsonl = (name) => {
  const file = path.join(repo, '.factory/metrics', name);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
};
const stateOf = (key) => JSON.parse(read(`.factory/state/stories/${key}.json`));

function agentScript(script) {
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  for (const suffix of ['.calls.json', '.prompts.log']) fs.rmSync(scriptFile + suffix, { force: true });
}
const calls = () => (fs.existsSync(`${scriptFile}.calls.json`) ? JSON.parse(fs.readFileSync(`${scriptFile}.calls.json`, 'utf8')) : {});
const prompts = () => fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');

function cli(script, args, { input = '', env = {} } = {}) {
  const base = { ...process.env };
  delete base.PIPELINE_CHILD;
  delete base.PIPELINE_DISABLE;
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    input,
    encoding: 'utf8',
    env: { ...base, PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main', ...env },
  });
}
const FIXTURE_SETTINGS = { implExclude: ['.factory', 'graphify-out', 'tests', 'e2e'] };
const fv = (args, opts) => cli('scripts/feature-verification/feature-verification.mjs', args, opts);
const retro = (args, opts) => cli('scripts/retro/retro.mjs', args, opts);
const pipeline = (args, opts) => cli('scripts/pipeline/pipeline.mjs', args, opts);

// A ceiling, not an expectation: a background run that is slow on a loaded machine (a full suite run, other stacks)
// makes the test slower, never fails it. 30 s timed out under load in full runs (0.2.88 release, and again at 0.2.90).
async function waitFor(predicate, timeoutMs = 600_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting for background run');
}

// The story is a board ticket: its cached copy, as `board fetch` writes it (no GitHub in these tests).
const STORY = `${CACHE}/DEMO-1/story.md`;
const STORY_TEXT = '# DEMO-1 Apply coupon\n\nRule: a valid coupon gives 10% off; an expired coupon is rejected with 400.\n';
const PLAN = '.factory/plans/DEMO-1-apply-coupon';
const happySad = [{ title: 'Valid coupon applies', type: 'happy' }, { title: 'Expired coupon rejected', type: 'sad' }];

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'fv-e2e-'));
  scriptFile = path.join(repo, '..', `${path.basename(repo)}-agent.json`);
  for (const dir of ['scripts/pipeline', 'scripts/review', 'scripts/feature-verification', 'scripts/implement', 'scripts/pr-check', 'scripts/board', 'scripts/models', 'scripts/pr-video', 'scripts/review-gate', 'scripts/retro', 'scripts/factory', 'scripts/stack', 'scripts/teststack', 'scripts/rules', 'scripts/lsp/lib', 'scripts/story'].filter((d) => fs.existsSync(path.join(source, d)))) {
    fs.cpSync(path.join(source, dir), path.join(repo, dir), { recursive: true, filter: (p) => !p.startsWith(path.join(source, dir, 'test')) });
  }
  // Every section's defaults and descriptions: a stage reads the others' (scripts/pipeline/lib/settings.mjs).
  for (const d of fs.readdirSync(path.join(source, 'scripts'))) for (const f of ['config.json', 'settings.json']) if (fs.existsSync(path.join(source, 'scripts', d, f)) && !fs.existsSync(path.join(repo, 'scripts', d, f))) {
    fs.mkdirSync(path.join(repo, 'scripts', d), { recursive: true });
    fs.copyFileSync(path.join(source, 'scripts', d, f), path.join(repo, 'scripts', d, f));
  }
  fs.cpSync(path.join(source, 'agents'), path.join(repo, 'agents'), { recursive: true });
  // The clean-code skill the writers' and orchestrators' prompts are built from (it includes the council skill's lists).
  for (const skill of ['clean-code', 'council']) fs.cpSync(path.join(source, 'skills', skill), path.join(repo, 'skills', skill), { recursive: true });
  // The fixture app keeps its tests under tests/ and e2e/: its own settings say so, as an app repository's would.
  fs.mkdirSync(path.join(repo, '.factory'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.factory/config.json'), `${JSON.stringify(FIXTURE_SETTINGS, null, 2)}\n`);
  const config = JSON.parse(read('scripts/feature-verification/config.json'));
  config.featureVerification.precheck.runTests = false;
  write('scripts/feature-verification/config.json', JSON.stringify(config, null, 2));
  // The PR check's own hook flow is covered in scripts/pr-check/test.
  const prCheckConfig = JSON.parse(read('scripts/pr-check/config.json'));
  prCheckConfig.prCheck.hook.enabled = false;
  write('scripts/pr-check/config.json', JSON.stringify(prCheckConfig, null, 2));
  write('.gitignore', '.factory/state/\n');
  seedTicket(repo, { key: 'DEMO-1', slug: 'DEMO-1-apply-coupon', text: STORY_TEXT });
  write('src/Basket/Coupons.cs', '// coupons\n');
  gitc('init', '-q', '-b', 'main');
  gitc('config', 'user.email', 'fv@example.com');
  gitc('config', 'user.name', 'Feature verification Test');
  gitc('add', '-A');
  gitc('commit', '-qm', 'init');
});

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  for (const suffix of ['', '.calls.json', '.prompts.log']) fs.rmSync(scriptFile + suffix, { force: true });
});

test('workflow 1: plan loops with a fresh verifier until 10/10, logs denials, and goes stale when the story changes', () => {
  agentScript({
    'test-planner': [{ writePlan: [happySad[0]] }, { writePlan: happySad.map((c, i) => ({ ...c, why: `protects rule ${i}` })), result: { status: 'done', cases: 2, summary: 'one case per outcome', excluded: [{ item: 'rate limits', why: 'out of scope' }] } }, { writePlan: happySad.map((c, i) => ({ ...c, why: `protects rule ${i}, signed in or not` })) }],
    'test-plan-verifier': [
      { result: { score: 7, summary: 'no auth case', gaps: [{ case: null, category: 'missing-sad-path', subtype: 'auth', detail: 'no unauthenticated case' }] } },
      { result: { score: 10, summary: 'complete', gaps: [] } },
    ],
  });
  const result = fv(['plan', 'DEMO-1']);
  assert.equal(result.status, 0, result.stderr);

  // Round 1: deterministic precheck (no sad case) fails before any verifier call.
  // Round 2: verifier denies 7/10. Round 3: verifier passes 10/10, and one pass verifies the plan (GEN-8: nothing asks for a
  // repeated pass on unchanged work).
  // The stage's orchestrator decided first; unscripted, it gave no readable decision and the stage delegated as usual.
  assert.deepEqual(calls(), { 'stage-orchestrator': 1, 'test-planner': 3, 'test-plan-verifier': 2 });
  assert.match(jsonl('precheck-failures.jsonl')[0].errors.join('\n'), /no sad-path case/);
  const denials = jsonl('verifier-denials.jsonl');
  assert.equal(denials.length, 1);
  assert.deepEqual([denials[0].category, denials[0].subtype, denials[0].attributed_agent, denials[0].round], ['missing-sad-path', 'auth', 'test-planner', 2]);
  assert.deepEqual(jsonl('verifier-runs.jsonl').map((r) => [r.score, r.passed]), [[7, false], [10, true]]);
  assert.match(prompts(), /Fix every gap:\n1\. (`[^`]+` )?\[missing-sad-path\/auth\] \(plan-wide\): no unauthenticated case/);
  // Decision log: why the plan has these cases (each round past the precheck), and why the verifier ruled as it did.
  // The orchestrator's decision (GEN-10), then the stage's own records (the council's round records sit beside them
  // as council-testPlan).
  assert.deepEqual(jsonl('decisions.jsonl').filter((d) => d.stage === 'testPlan-orchestrator').map((d) => [d.agent, d.decision, d.subject]), [['stage-orchestrator', 'delegate', 'testPlan']]);
  const decisions = jsonl('decisions.jsonl').filter((d) => !d.stage.startsWith('council-') && !d.stage.endsWith('-orchestrator'));
  assert.deepEqual(decisions.map((d) => [d.stage, d.round, d.decision]), [['plan', 2, 'plan-written'], ['plan-verify', 2, 'denied'], ['plan', 3, 'plan-written'], ['plan-verify', 3, 'approved']]);
  assert.deepEqual([decisions[0].reason, decisions[0].excluded], ['one case per outcome', [{ item: 'rate limits', reason: 'out of scope' }]]);
  assert.deepEqual(decisions[0].items.map((i) => [i.case, i.type, i.reason]), [['TC-DEMO-1-01', 'happy', 'protects rule 0'], ['TC-DEMO-1-02', 'sad', 'protects rule 1']]);
  assert.deepEqual([decisions[1].agent, decisions[1].subject, decisions[1].reason, decisions[1].score], ['test-plan-verifier', 'test-planner', 'no auth case', 7]);
  assert.deepEqual(decisions[1].items.map(({ id: _id, ...i }) => i), [{ case: null, category: 'missing-sad-path', subtype: 'auth', location: null, root_stage: 'plan', reason: 'no unauthenticated case', subject: 'test-planner' }]);
  // Every agent call is a separate child process flagged so hooks inside it stay quiet.
  assert.doesNotMatch(prompts(), /child=undefined/);

  const index = read(`${PLAN}/_index.md`);
  assert.match(index, /verified-score: 10/);
  assert.match(fv(['check', '--all']).stdout, /ok +DEMO-1 +plan=verified/);

  gitc('add', '-A');
  gitc('commit', '-qm', 'plan');
  gitc('checkout', '-qb', 'feature/DEMO-1');
  // The issue changed and was fetched again; the push carries only code, and is found through its branch.
  seedTicket(repo, { key: 'DEMO-1', slug: 'DEMO-1-apply-coupon', text: `${read(STORY)}\nRule: coupons cannot be combined (409).\n` });
  write('src/Basket/Coupons.cs', '// coupons v2\n');
  gitc('commit', '-qam', 'code change');

  const check = fv(['check', '--changed-from', 'main']);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /FAIL DEMO-1 +plan=stale/);
  const prePush = pipeline(['git-hook', 'pre-push'], { input: `refs/heads/feature/DEMO-1 ${gitc('rev-parse', 'HEAD').stdout.trim()} refs/heads/feature/DEMO-1 0000000000000000000000000000000000000000\n` });
  assert.equal(prePush.status, 1);
  assert.equal(pipeline(['git-hook', 'pre-push'], { input: 'x', env: { FV_SKIP: '1' } }).status, 0);

  // Update in place: the agent gets the story diff.
  agentScript({ 'test-planner': [{ writePlan: [...happySad, { title: 'Combined coupons rejected', type: 'sad' }] }], 'test-plan-verifier': [{ result: { score: 10, gaps: [] } }] });
  assert.equal(fv(['plan', '--stale']).status, 0);
  assert.match(prompts(), /Mode: update \(story changed since the plan was written\)/);
  assert.match(prompts(), /\+Rule: coupons cannot be combined \(409\)\./);
  gitc('add', '-A');
  gitc('commit', '-qm', 'replan');
  assert.equal(fv(['check', '--changed-from', 'main']).status, 0);
});

test('workflow 2: the dispatcher runs the review stage first, then automation loops to 10/10 and routes plan-level gaps back to the plan agent', async () => {
  const blocking = { verdict: 'CHANGES_REQUESTED', summary: 'bypasses ownership check', findings: [{ severity: 'blocking', category: 'security', file: 'src/Basket/Coupons.cs', line: 1, issue: 'no owner check', fix: 'check buyer id' }] };
  agentScript({
    'architecture-reviewer': [{ result: blocking }, { result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    'test-automation': [{ writeTests: [1], result: { status: 'done' } }, { writeTests: [1, 2, 3], result: { status: 'done' } }],
    'test-automation-verifier': [
      { result: { score: 6, gaps: [{ case: 'TC-DEMO-1-02', category: 'missing-assertion', detail: 'status only', location: 'e2e/teststack/demo-1.spec.ts:2' }, { case: 'TC-DEMO-1-03', category: 'tests-different-path', root_stage: 'plan', detail: 'case does not say which coupons' }] } },
      { result: { score: 10, gaps: [] } },
    ],
    'test-planner': [{ writePlan: [...happySad, { title: 'Combined coupons rejected', type: 'sad', expected: '409 with code COUPON_COMBINE' }] }],
    'test-plan-verifier': [{ result: { score: 10, gaps: [] } }],
    // The review's orchestrator, then the tests' (round 1), then the tests' guidance for round 2 (council r2, sol-07: a
    // later round's gaps get guidance of their own); the plan's re-plan asks for none.
    'stage-orchestrator': [
      { result: { decision: 'delegate', reason: 'r', guidance: [{ what: 'the buyer id check', where: 'src/Basket/Owner.cs:4', do: 'reuse' }] } },
      { result: { decision: 'delegate', reason: 'r', guidance: [{ what: 'the coupon scenario seed', where: 'e2e/teststack/coupons.ts:2', do: 'reuse' }] } },
      { result: { guidance: [{ what: 'the status assertion helper', where: 'e2e/teststack/assert.ts:5', do: 'reuse' }] } },
    ],
  });
  const stop = (payload = {}, env) => {
    const r = pipeline(['hook', 'stop'], { input: JSON.stringify(payload), env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };

  const start = pipeline(['start', 'DEMO-1']);
  assert.equal(start.status, 0, start.stderr);
  assert.match(start.stdout, /Active story: DEMO-1\. Story: \.factory\/state\/board\/DEMO-1\/story\.md\.\nTest plan for DEMO-1: verified/, 'stages report on story-start');
  const context = JSON.parse(pipeline(['hook', 'session-start']).stdout);
  assert.match(context.additionalContext, /active story DEMO-1[\s\S]*Architecture review for DEMO-1: not run[\s\S]*Feature verification for DEMO-1: plan verified/, 'Copilot reads only the top-level key; every stage contributes');
  assert.equal(context.hookSpecificOutput.additionalContext, context.additionalContext);
  assert.deepEqual(Object.keys(JSON.parse(pipeline(['hook', 'session-start', '--nested']).stdout)), ['hookSpecificOutput'], 'Codex rejects unknown keys');
  write('src/Basket/Coupons.cs', '// coupons v2\n');
  assert.equal(stop(), null, 'no review until the agent declares the work done');
  assert.equal(stop({}, { PIPELINE_CHILD: '1' }), null);
  assert.equal(pipeline(['done']).status, 0);
  assert.equal(stop({}, { PIPELINE_CHILD: '1' }), null, 'pipeline child agents never trigger the hook');

  const first = stop();
  assert.equal(first.decision, 'block');
  assert.equal(stateOf('DEMO-1').automation.status, 'idle', 'a blocking review stops the dispatcher before the feature verification stage');
  assert.match(first.reason, /round 1\/12 .*requested changes[\s\S]*no owner check[\s\S]*Fix: check buyer id/);
  assert.equal(stop().decision, 'block', 'blocks once more if nothing changed');
  assert.match(stop().systemMessage, /still has unresolved architecture findings/);
  assert.equal(calls()['architecture-reviewer'], 1, 'cached verdict, no re-review for the same code');

  write('src/Basket/Coupons.cs', '// coupons v3 with owner check\n');
  const approved = stop({ stop_hook_active: true });
  assert.match(approved.systemMessage, /approved DEMO-1 \(round 2\)\.\nFeature verification: test automation for DEMO-1 started in the background/);
  await waitFor(() => !['starting', 'running'].includes(stateOf('DEMO-1').automation.status));

  const state = stateOf('DEMO-1');
  assert.ok(state.automation.log, 'automation log path is recorded');
  assert.equal(state.automation.status, 'verified', read(state.automation.log));
  // Three orchestrator decisions, each delegating: the review's (who fixes round 1), the tests', and the plan's re-plan;
  // and the tests' guidance asked again for round 2 and for the round after the re-plan.
  assert.deepEqual(calls(), { 'architecture-reviewer': 2, 'stage-orchestrator': 5, 'test-automation': 3, 'test-automation-verifier': 2, 'test-planner': 1, 'test-plan-verifier': 1 });
  // Council r1 (opus F2): each stage's reviewers check the change against the guidance its writer had: the review's
  // second sitting, and the test automation verifier of every round the orchestrator's writer wrote.
  const section = (agent, n) => prompts().split(/^=== /m).find((p) => p.startsWith(`${agent} #${n}`)) ?? '';
  const guided = (what) => new RegExp(`worked to this guidance[\\s\\S]*reuse: ${what}`);
  assert.match(section('architecture-reviewer', 2), guided('the buyer id check'));
  assert.doesNotMatch(section('architecture-reviewer', 1), guided('the buyer id check'), 'no writer before the first sitting');
  // Round 1's writer has the decision's guidance; round 1 fails its precheck (a case without a test), so round 2 addresses
  // that: its writer, and the verifier that judges its tests, have round 2's guidance, not round 1's.
  assert.match(section('test-automation', 1), /reuse: the coupon scenario seed/);
  assert.match(section('test-automation', 2), /reuse: the status assertion helper/);
  assert.doesNotMatch(section('test-automation', 2), /the coupon scenario seed/);
  assert.match(section('test-automation-verifier', 1), guided('the status assertion helper'), 'the verifier of round 2');
  assert.match(jsonl('precheck-failures.jsonl').at(-1).errors.join('\n'), /TC-DEMO-1-02 has no automated test/);

  const autoDenials = jsonl('verifier-denials.jsonl').filter((d) => d.stage === 'automation');
  assert.deepEqual(autoDenials.map((d) => [d.case, d.attributed_agent, d.root_stage]), [
    ['TC-DEMO-1-02', 'test-automation', 'automation'],
    ['TC-DEMO-1-03', 'test-planner', 'plan'],
  ]);
  assert.match(prompts(), /traced these problems to the test cases themselves:\n1\. (`[^`]+` )?\[tests-different-path\] TC-DEMO-1-03/);
  assert.deepEqual(jsonl('arch-reviews.jsonl').map((r) => r.verdict), ['CHANGES_REQUESTED', 'APPROVED']);
  const reviews = jsonl('decisions.jsonl').filter((d) => d.stage === 'review');
  assert.deepEqual(reviews.map((d) => [d.agent, d.subject, d.decision, d.reason]), [['architecture-reviewer', 'implementer', 'changes-requested', 'bypasses ownership check'], ['architecture-reviewer', 'implementer', 'approved', 'ok']]);
  assert.deepEqual([reviews[0].items[0].reason, reviews[0].items[0].fix], ['no owner check', 'check buyer id']);
  const autoVerify = jsonl('decisions.jsonl').filter((d) => d.stage === 'automation-verify');
  assert.deepEqual(autoVerify.map((d) => d.decision), ['denied', 'approved']);
  assert.deepEqual(autoVerify[0].items.map((i) => [i.case, i.subject]), [['TC-DEMO-1-02', 'test-automation'], ['TC-DEMO-1-03', 'test-planner']]);

  assert.match(read(`${PLAN}/_index.md`), /automation-score: 10\nautomation-bar: 9\n/, 'the tests are stamped with the bar they passed at');
  assert.match(pipeline(['status', 'DEMO-1']).stdout, /\[review\]\nDEMO-1 +review=APPROVED[\s\S]*\[feature-verification]\nDEMO-1 +plan=verified .*tests=1 +automation=verified\/verified/);
  assert.equal(stop(), null, 'approved and verified: nothing left to do');

  // A plan and tests verified with compact table delimiter rows (markdownlint MD060) are tidied and stay verified.
  write(`${PLAN}/_index.md`, `${read(`${PLAN}/_index.md`).trimEnd()}\n\n| ID | Title |\n|----|:------|\n| TC-DEMO-1-01 | Valid coupon applies |\n`);
  const compactSha = planContentSha(readPlan({}, { planDir: PLAN }, fsReader(repo)));
  write(`${PLAN}/_index.md`, read(`${PLAN}/_index.md`).replace(/^(plan-sha|automation-plan-sha): .*$/gm, `$1: ${compactSha}`));
  const verifiedStatus = /DEMO-1 +plan=verified .*automation=verified\/verified/;
  assert.match(fv(['status', 'DEMO-1']).stdout, verifiedStatus);
  assert.match(fv(['tidy', 'DEMO-1']).stdout, /DEMO-1: plan markdown tidied/);
  assert.match(read(`${PLAN}/_index.md`), /^\| ---- \| :------ \|$/m);
  assert.match(fv(['status', 'DEMO-1']).stdout, verifiedStatus);

  // Editing a verified test invalidates the stamp so CI and pre-push catch it.
  write('e2e/teststack/demo-1.spec.ts', `${read('e2e/teststack/demo-1.spec.ts')}// tweak\n`);
  assert.match(fv(['check', '--all']).stdout, /FAIL DEMO-1 .*tests or scenario edited after verification/);

  const metrics = JSON.parse(pipeline(['metrics', '--json']).stdout);
  assert.equal(metrics['feature-verification'].crossStage.automationDenialsCausedByPlan, 1);
  assert.equal(metrics['feature-verification'].stages.automation.verifierRounds, 2);
  assert.deepEqual([metrics.review.rounds, metrics.review.approvals, metrics.review.findingsByCategory.security], [2, 1, 1]);
});

// Cost (dogfood C2): re-verification after the PR check's fixer edited tests began with an automation agent run.
test('verify-first: tests edited after verification are checked as they are; no automation agent run when they pass', () => {
  agentScript({
    'test-automation': [{ result: { status: 'done' } }],
    'test-automation-verifier': [{ result: { score: 10, summary: 'still faithful', gaps: [] } }],
  });
  const r = fv(['automate', 'DEMO-1', '--skip-tests', '--verify-first']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(calls()['test-automation'] ?? 0, 0, 'no automation agent run');
  assert.equal(calls()['test-automation-verifier'], 1);
  assert.match(fv(['check', '--all']).stdout, /ok +DEMO-1/);
});

test('verify-first: tests that fail the deterministic checks as they are are logged (round 0), then fixed by the automation agent', () => {
  agentScript({
    'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }],
    'test-automation-verifier': [{ result: { score: 10, summary: 'faithful again', gaps: [] } }],
  });
  const spec = read('e2e/teststack/demo-1.spec.ts');
  write('e2e/teststack/demo-1.spec.ts', spec.split('\n').filter((l) => !/TC-DEMO-1-0[23]/.test(l)).join('\n'));
  const r = fv(['automate', 'DEMO-1', '--skip-tests', '--verify-first']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /fail the deterministic checks as they are/);
  const failure = jsonl('precheck-failures.jsonl').at(-1);
  assert.deepEqual([failure.round, failure.story], [0, 'DEMO-1']);
  assert.match(failure.errors.join('\n'), /has no automated test/);
  assert.equal(calls()['test-automation'], 1);
});

test('a crashed automation run resumes from its last round, is retried, then escalated, and --force restarts it', async () => {
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The runner sits on the killed state with its recorded process gone.
  const crashed = () => waitFor(() => stateOf('DEMO-1').automation.status === 'running' && !alive(stateOf('DEMO-1').automation.pid));
  const stop = () => {
    const r = pipeline(['hook', 'stop'], { input: '{}' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const pipelineConfig = read('scripts/pipeline/config.json');
  const config = JSON.parse(pipelineConfig);
  config.recovery = { maxRetries: 1, retryDelaySec: 0, startingGraceSec: 120 };
  write('scripts/pipeline/config.json', JSON.stringify(config, null, 2));
  try {
    agentScript({
      'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
      // Round 1 leaves two cases untested (precheck fails); the runner dies in round 2.
      'test-automation': [{ writeTests: [1], result: { status: 'done' } }, { killRunner: 'automation' }, { writeTests: [1, 2, 3], result: { status: 'done' } }],
      'test-automation-verifier': [{ result: { score: 10, gaps: [] } }],
    });
    assert.equal(pipeline(['start', 'DEMO-1']).status, 0);
    assert.equal(pipeline(['done']).status, 0);
    write('src/Basket/Coupons.cs', '// coupons v3 survives a crash\n');
    assert.match(stop().systemMessage, /test automation for DEMO-1 started in the background/);
    await crashed();
    assert.equal(stop()?.systemMessage.includes('resumed the interrupted test automation run for DEMO-1 at round 2 (attempt 1'), true, 'the Stop hook resumes it');
    await waitFor(() => !['starting', 'running'].includes(stateOf('DEMO-1').automation.status));
    const state = stateOf('DEMO-1');
    assert.equal(state.automation.status, 'verified', read(state.automation.log));
    assert.deepEqual([state.automation.recoveries, state.automation.progress], [0, null]);
    assert.equal(calls()['test-automation'], 3, 'round 1 is not redone');
    assert.match(prompts().split('=== test-automation #3')[1], /previous test automation run was interrupted[\s\S]*TC-DEMO-1-02 has no automated test/, 'the resumed round keeps its feedback');

    // A run that keeps crashing is escalated once its attempts are used up, and not restarted by itself.
    agentScript({ 'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }], 'test-automation': [{ killRunner: 'automation' }] });
    write('src/Basket/Coupons.cs', '// coupons v3 crashes the runner\n');
    assert.match(stop().systemMessage, /started in the background/);
    await crashed();
    assert.match(pipeline(['resume', 'DEMO-1']).stdout, /resumed the interrupted test automation run for DEMO-1 at round 1 \(attempt 1/);
    await crashed();
    assert.match(fv(['resume']).stdout, /kept crashing and was escalated/);
    assert.equal(stateOf('DEMO-1').automation.status, 'crashed');
    assert.match(read('.factory/state/escalations/DEMO-1-automation.md'), /automation run crashed 2 times[\s\S]*resume DEMO-1 --force/);
    assert.equal(stop(), null, 'a crashed run waits for a person');
    assert.match(fv(['resume']).stdout, /No interrupted feature verification runs/);

    agentScript({ 'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }], 'test-automation-verifier': [{ result: { score: 10, gaps: [] } }] });
    assert.match(pipeline(['resume', 'DEMO-1', '--force']).stdout, /resumed the interrupted test automation run/);
    await waitFor(() => !['starting', 'running'].includes(stateOf('DEMO-1').automation.status));
    assert.equal(stateOf('DEMO-1').automation.status, 'verified');
  } finally {
    write('scripts/pipeline/config.json', pipelineConfig);
  }
});

test('the Architecture Policy Pack gates each review round for code agents and loops until satisfied', async () => {
  const policyFile = path.join(repo, '..', `${path.basename(repo)}-policy.json`);
  const item = (outcome, rule) => ({ finding_id: `${rule}-abc`, rule_id: rule, rule_title: 'Rule title', category: 'security', outcome, file: 'src/Basket/Coupons.cs', line: 1, message: 'violation', fix: 'apply the pattern', patterns: ['PAT-X'], repeat_mistake: outcome === 'BLOCK' });
  fs.writeFileSync(policyFile, JSON.stringify([
    { decision: 'BLOCK', review_id: 'r1', summary: 'BLOCK: 1 blocking', action_items: [item('BLOCK', 'SEC-001')] },
    { decision: 'WARN', review_id: 'r2', summary: 'WARN: 1 warning', action_items: [item('WARN', 'OBS-001')] },
  ]));
  const config = JSON.parse(read('scripts/review/config.json'));
  config.architectureReview.policy.agent = 'scripts/review/review.mjs';
  config.architectureReview.policy.command = [process.execPath, fakePolicy];
  config.architectureReview.policy.lessonsCommand = [process.execPath, fakePolicy, 'get_lessons'];
  write('scripts/review/config.json', JSON.stringify(config, null, 2));
  agentScript({
    'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }],
    'test-automation-verifier': [{ result: { score: 10, gaps: [] } }],
  });
  const env = { PIPELINE_FAKE_POLICY: policyFile, PIPELINE_FAKE_LESSONS: 'L1: read secrets from configuration (PAT-X).' };
  const stop = (payload = {}) => {
    const r = pipeline(['hook', 'stop'], { input: JSON.stringify(payload), env });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout) : null;
  };
  const requests = () => fs.readFileSync(`${policyFile}.requests.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

  try {
    assert.equal(pipeline(['start', 'DEMO-1']).status, 0);
    assert.equal(pipeline(['done']).status, 0);
    write('src/Basket/Coupons.cs', '// coupons v4 logs the coupon code\n');
    assert.equal(stop({ hook_event_name: 'SubagentStop', agent_type: 'Explore' }), null, 'non-code subagents are not reviewed');
    assert.equal(fs.existsSync(`${policyFile}.requests.jsonl`), false);

    const first = stop({ hook_event_name: 'SubagentStop', agent_type: 'implementer' });
    assert.equal(first.decision, 'block');
    assert.match(first.reason, /round 1\/12 [\s\S]*Architecture Policy Pack: BLOCK[\s\S]*SEC-001 Rule title: violation \(repeat mistake[\s\S]*Approved pattern\(s\): PAT-X/);
    assert.match(first.reason, /denied for these rules before[\s\S]*L1: read secrets from configuration \(PAT-X\)\./, 'a repeat mistake hands the agent its lessons');
    assert.deepEqual(JSON.parse(fs.readFileSync(`${policyFile}.lessons.jsonl`, 'utf8')), { agent: 'implementer', limit: 5 });
    assert.deepEqual(jsonl('arch-reviews.jsonl').at(-1).findings, [{ severity: 'blocking', category: 'security', rule: 'SEC-001', file: 'src/Basket/Coupons.cs', line: 1, issue: 'SEC-001 Rule title: violation (repeat mistake: this agent was denied for this rule before)' }]);
    assert.equal(calls()['architecture-reviewer'], undefined, 'a policy BLOCK ends the round without an LLM review');
    assert.deepEqual([requests()[0].requester, requests()[0].checkpoint], [{ agent: 'implementer', task_id: 'DEMO-1', iteration: 1 }, 'code_review']);
    // With git status against the base (dogfood C5: a plain list made every file "modified").
    assert.equal(requests()[0].changed_files['src/Basket/Coupons.cs'], 'M');

    write('src/Basket/Coupons.cs', '// coupons v5 logs a masked id\n');
    const approved = stop();
    assert.match(approved.systemMessage, /approved DEMO-1 \(round 2\)[\s\S]*Non-blocking notes:\n1\. \[minor\] src\/Basket\/Coupons\.cs:1 OBS-001/);
    assert.equal(requests()[1].previous_review_id, 'r1', 'the fix is re-reviewed as an iteration of the first review');
    assert.equal(calls()['architecture-reviewer'], 1);
    assert.deepEqual(jsonl('arch-reviews.jsonl').slice(-2).map((r) => [r.reviewer ?? 'architecture-reviewer', r.verdict]), [['arch-review-agent', 'CHANGES_REQUESTED'], ['architecture-reviewer', 'APPROVED']]);
    const policyDecisions = jsonl('decisions.jsonl').filter((d) => d.agent === 'arch-review-agent').slice(-2);
    assert.deepEqual(policyDecisions.map((d) => [d.decision, d.policy_decision, d.items[0].rule, d.items[0].repeat]), [['changes-requested', 'BLOCK', 'SEC-001', true], ['approved', 'WARN', 'OBS-001', false]], 'policy passes are logged too');
    await waitFor(() => !['starting', 'running'].includes(stateOf('DEMO-1').automation.status));

    write('.factory/lessons/implementer.md', '## L1: Read secrets from configuration\n');
    assert.match(JSON.parse(pipeline(['hook', 'session-start']).stdout).additionalContext, /Architecture lessons from earlier review denials[\s\S]*L1: Read secrets from configuration/, 'the main session gets the implementer lessons');
  } finally {
    for (const suffix of ['', '.requests.jsonl', '.lessons.jsonl']) fs.rmSync(policyFile + suffix, { force: true });
    fs.rmSync(path.join(repo, '.factory/lessons/implementer.md'), { force: true });
  }
});

test('product bugs found by the integration tests are logged with their reasons and handed to the implementer', () => {
  agentScript({
    'test-automation': [{ result: { status: 'product-bug', summary: 'coupon expiry is not checked', bugs: [{ case: 'TC-DEMO-1-02', expected: '400', actual: '200', location: 'src/Basket/Coupons.cs:1', why: 'no expiry check' }] } }],
  });
  const result = fv(['automate', 'DEMO-1', '--skip-tests']);
  assert.equal(result.status, 1, result.stderr);
  const bug = jsonl('decisions.jsonl').at(-1);
  assert.deepEqual([bug.stage, bug.agent, bug.subject, bug.decision, bug.reason], ['automation', 'test-automation', 'implementer', 'product-bug', 'coupon expiry is not checked']);
  assert.deepEqual(bug.items, [{ case: 'TC-DEMO-1-02', expected: '400', actual: '200', location: 'src/Basket/Coupons.cs:1', reason: 'no expiry check' }]);
  assert.match(JSON.parse(pipeline(['hook', 'session-start']).stdout).additionalContext, /Feature verification found implementation bugs:\n- TC-DEMO-1-02: expected 400, got 200 \(no expiry check\) at src\/Basket\/Coupons\.cs:1/);
});

test('the lessons run holds a factory retro over the decision log and keeps only edits to allowed paths', () => {
  // This fixture is the factory working on itself (install root = repository), so its docs are a path the
  // retro may edit; an app repository allows only its own .factory/ folders.
  write('.factory/config.json', `${JSON.stringify({ ...FIXTURE_SETTINGS, retro: { allowedPaths: ['docs/', '.factory/agents/'] } }, null, 2)}\n`);
  gitc('add', '-f', '.factory/config.json');
  gitc('commit', '-qm', 'factory settings');
  agentScript({
    'retro': [{
      writeFiles: { 'docs/ai-pipeline/feature-verification.md': '# feature verification\n\nState the expiry rule.\n', 'src/Basket/Coupons.cs': '// not allowed\n' },
      result: { status: 'done', proposals: [{ file: 'docs/ai-pipeline/feature-verification.md', why: 'TC-DEMO-1-02 caught a missing expiry check' }] },
    }],
  });
  const result = retro(['run', '--no-push']);
  assert.equal(result.status, 0, result.stderr);
  const { status, branch } = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.equal(status, 'committed');
  assert.match(prompts(), /## Factory retro[\s\S]*"casesThatCaughtBugs": \[\s*\{\s*"story": "DEMO-1",\s*"case": "TC-DEMO-1-02"/);
  // The harness writes the council scorecard beside the lessons (the earlier tests' councils: every row still unknown, one
  // seat each); the agent's edit outside the allowed paths is gone.
  // Council r1 (opus F10): the writer-rule log rows go into the retro's own PR with the set they explain (here the
  // evidence is insufficient: one row says so, and no set file is written).
  assert.deepEqual(gitc('show', '--name-only', '--format=', branch).stdout.trim().split('\n'), ['.factory/lessons/scorecard.json', '.factory/metrics/writer-rules.jsonl', 'docs/ai-pipeline/feature-verification.md']);
  assert.deepEqual(gitc('show', `${branch}:.factory/metrics/writer-rules.jsonl`).stdout.trim().split('\n').map((l) => JSON.parse(l).event), ['writer-rules.insufficient']);
  const card = JSON.parse(gitc('show', `${branch}:.factory/lessons/scorecard.json`).stdout);
  assert.ok(card.rows.length && card.rows.every((r) => r.unknown && r.score === null), JSON.stringify(card.rows));
  assert.match(gitc('log', '-1', '--format=%B', branch).stdout, /Proposed factory changes \(needs human review\)[\s\S]*`docs\/ai-pipeline\/feature-verification\.md`: TC-DEMO-1-02 caught a missing expiry check/);
  gitc('branch', '-D', branch);
});

// Council C2: a merged lesson told the style critic not to report formatter-only hunks, against its definition.
test('the retro checks every lessons rule against its agent\'s definition and removes the rules that contradict it', () => {
  write('.factory/lessons/pr-check-style.md', '# Lessons: pr-check-style\n\nRules learned from reviews.\n\n## L1: Cite the rule\n<!-- category: dismissed-finding; subtype: ; added: 2026-11-14 -->\n\nCite the written rule.\n\n## L2: Never report formatter-only hunks\n<!-- category: dismissed-finding; subtype: ; added: 2026-11-14 -->\n\nDo not file whitespace-only edits.\n');
  gitc('add', '-f', '.factory/lessons/pr-check-style.md');
  gitc('commit', '-qm', 'lessons');
  agentScript({
    'retro': [{ result: { status: 'done', proposals: [] } }],
    'lessons-check': [{ result: { contradictions: [{ agent: 'pr-check-style', rule: 'L2', definition: 'Whitespace-only or formatting edits to lines the change does not otherwise touch are unrelated changes: report them', why: 'it forbids reporting what the definition requires' }, { agent: 'pr-check-style', rule: 'L9', definition: 'x', why: 'no such rule' }] } }],
  });
  // The lessons above are committed on this branch; the retro's worktree starts from it.
  const result = retro(['run', '--no-push'], { env: { PIPELINE_BASE_REF: 'HEAD' } });
  assert.equal(result.status, 0, result.stderr);
  const { status, branch, contradicting } = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.equal(status, 'committed', result.stderr.slice(-1500));
  assert.deepEqual(contradicting.map((c) => [c.agent, c.rule]), [['pr-check-style', 'L2']], 'a rule the file does not have is ignored');
  assert.match(prompts(), /## pr-check-style\n\n### Definition[\s\S]*report them \(`minor`\)[\s\S]*### Lessons file[\s\S]*## L2: Never report formatter-only hunks/);
  const after = gitc('show', `${branch}:.factory/lessons/pr-check-style.md`).stdout;
  assert.match(after, /## L1: Cite the rule/);
  assert.doesNotMatch(after, /L2|formatter-only/);
  assert.match(gitc('log', '-1', '--format=%B', branch).stdout, /Lessons removed: they contradicted their agent's definition\n\n- \*\*pr-check-style\*\* L2: it forbids reporting/);
  gitc('branch', '-D', branch);
  gitc('rm', '-q', '-f', '.factory/lessons/pr-check-style.md');
  gitc('commit', '-qm', 'drop lessons');
});

// Council C2: hold the retro once over the whole history in the store, not only since the last lessons commit.
test('retro run --since all reads the whole history; a date opens the window there', () => {
  const all = JSON.parse(retro(['run', '--dry-run', '--since', 'all']).stdout.replace(/^[^{]*/, ''));
  assert.equal(all.digest.since, '1970-01-01T00:00:00.000Z');
  assert.ok(all.digest.counts && Object.values(all.digest.counts).some((n) => n > 0), 'the earlier tests\' decisions are in the window');
  const late = JSON.parse(retro(['run', '--dry-run', '--since', '2999-01-01']).stdout.replace(/^[^{]*/, ''));
  assert.equal(late.digest, null, 'nothing after the date: no digest');
});

test('the factory retro proposes approvals policy changes from the review gate\'s pr-review records, as a PR', () => {
  const now = new Date().toISOString();
  const prs = Array.from({ length: 5 }, (_, i) => ({ ts: now, type: 'pr-review', pr: `https://github.com/acme/shop/pull/${70 + i}`, class: 'High', severity: 'High', stories: [`BUG-${70 + i}`], merged: true, approvals: 1, gate: { autoMerged: false }, reviewers: [{ order: 1, foundNew: true }, { order: 2, foundNew: true }], timeToFirstReviewMin: 30, timeToMergeMin: 300, mergedAt: now }));
  write('.factory/metrics/decision-outcomes.jsonl', `${prs.map((r) => JSON.stringify(r)).join('\n')}\n`);
  agentScript({ 'retro': [{ writeFiles: { 'scripts/implement/config.json': '{"agent tried": true}\n' }, result: { status: 'done', proposals: [] } }] });
  const result = fv(['lessons', '--no-push']);
  assert.equal(result.status, 0, result.stderr);
  const { branch } = JSON.parse(result.stdout.slice(result.stdout.indexOf('{')));
  assert.match(prompts(), /"reviews": \{[\s\S]*"class": "High"[\s\S]*"secondReviewerFound"/);
  // The agent's own edit of the policy file is discarded; the harness applies its guarded proposal.
  const table = JSON.parse(gitc('show', `${branch}:.factory/config.json`).stdout).implement.reviewGate.approvals;
  assert.match(gitc('show', `${branch}:scripts/implement/config.json`).stdout, /"implement"/, 'the engine default is left alone');
  assert.equal(table.High, 2);
  assert.equal(table.default, 1);
  assert.match(gitc('log', '-1', '--format=%B', branch).stdout, /Proposed approvals policy changes \(needs human review\)[\s\S]*`High`: 1 → 2 approval\(s\): in 5 High PRs with 2\+ reviewers, reviewer 2 found something/);
  gitc('branch', '-D', branch);
  fs.rmSync(path.join(repo, '.factory/metrics/decision-outcomes.jsonl'));
});

test('a lessons run killed mid-retro is resumed from the start, then escalated after repeated crashes', async () => {
  const runFile = path.join(repo, '.factory/state/lessons-run.json');
  const runOf = () => JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const lastTs = () => JSON.parse(read('.factory/state/lessons-last.json')).ts;
  const before = lastTs();
  agentScript({
    'retro': [
      { writeFiles: { 'docs/ai-pipeline/feature-verification.md': '# feature verification\n\nfirst attempt\n' }, killPidIn: runFile },
      { writeFiles: { 'docs/ai-pipeline/feature-verification.md': '# feature verification\n\nsecond attempt\n' }, result: { status: 'done', proposals: [] } },
    ],
  });
  const killed = fv(['lessons', '--no-push']);
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const killedRun = runOf();
  assert.deepEqual([killedRun.status, killedRun.phase, fs.existsSync(killedRun.worktree)], ['running', 'agent', true]);
  // The branch name is stamped to the minute: give the killed run one from another minute, so the rerun must
  // resume that branch whatever the minute it starts in.
  const dead = { ...killedRun, branch: 'retro/lessons-2001-02-03-04-05' };
  assert.equal(gitc('branch', '-m', killedRun.branch, dead.branch).status, 0);
  fs.writeFileSync(runFile, JSON.stringify(dead));
  assert.equal(lastTs(), before, 'a crashed run must stay due');
  // Not skipped as "not due": the crashed run is started over, its leftover worktree and branch removed.
  const rerun = fv(['lessons', '--if-due']);
  assert.match(rerun.stderr, /interrupted; starting it over/);
  assert.equal(runOf().status, 'done');
  assert.equal(calls()['retro'], 2);
  assert.equal(fs.existsSync(dead.worktree), false);
  assert.match(gitc('show', `${dead.branch}:docs/ai-pipeline/feature-verification.md`).stdout, /second attempt/);
  assert.notEqual(lastTs(), before);
  gitc('branch', '-D', dead.branch);

  fs.writeFileSync(runFile, JSON.stringify({ ...dead, status: 'running', pid: 999999, boot: null, recoveries: 3, retryAt: null }));
  assert.match(retro(['resume']).stdout, /lessons and factory retro run kept crashing and was escalated/);
  assert.equal(runOf().status, 'crashed');
  assert.ok(fs.existsSync(path.join(repo, '.factory/state/escalations/lessons-retro.md')));
  assert.match(retro(['resume']).stdout, /No interrupted retro run/);
  agentScript({ 'retro': [{ writeFiles: { 'docs/ai-pipeline/feature-verification.md': '# feature verification\n\nforced\n' }, result: { status: 'done', proposals: [] } }] });
  assert.match(retro(['resume', '--force']).stdout, /resumed the interrupted lessons and factory retro run \(attempt 1/);
  await waitFor(() => runOf().status === 'done');
  assert.equal(fs.existsSync(path.join(repo, '.factory/state/escalations/lessons-retro.md')), false);
  assert.equal(calls()['retro'], 1);
  gitc('branch', '-D', runOf().branch);
});

test('pipeline start resets the review rounds even when hooks are disabled', () => {
  const file = `.factory/state/stories/DEMO-1.json`;
  const state = stateOf('DEMO-1');
  Object.assign(state.review, { rounds: 4, lastVerdict: 'CHANGES_REQUESTED' });
  write(file, JSON.stringify(state));
  const r = pipeline(['start', 'DEMO-1'], { env: { PIPELINE_DISABLE: '1' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual([stateOf('DEMO-1').review.rounds, stateOf('DEMO-1').review.lastVerdict], [0, null]);
});

test('an interrupted review round runs again on the next stop, escalates after repeated crashes, and resume --force retries it', () => {
  const review = (args, input = '{}') => {
    const r = cli('scripts/review/review.mjs', args, { input });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const stop = () => {
    const out = review(['hook', 'stop']);
    return out ? JSON.parse(out) : null;
  };
  const implHash = () => spawnSync(process.execPath, ['--input-type=module', '-e', "import { loadConfig } from './scripts/pipeline/lib/config.mjs'; import { implChanges } from './scripts/pipeline/lib/git.mjs'; console.log(implChanges(loadConfig('review')).hash);"], { cwd: repo, encoding: 'utf8' }).stdout.trim();
  // What a review round leaves behind when its process dies mid-run.
  const crashed = (recoveries = 0) => {
    const state = stateOf('DEMO-1');
    Object.assign(state.review, { recoveries, inProgress: { hash: implHash(), round: state.review.rounds + 1, pid: 999999, boot: null, startedAt: new Date().toISOString() } });
    write('.factory/state/stories/DEMO-1.json', JSON.stringify(state));
  };
  const config = JSON.parse(read('scripts/review/config.json'));
  config.architectureReview.policy.enabled = false;
  write('scripts/review/config.json', JSON.stringify(config, null, 2));
  agentScript({ 'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }] });
  assert.equal(pipeline(['start', 'DEMO-1']).status, 0);
  assert.equal(pipeline(['done']).status, 0);

  write('src/Basket/Coupons.cs', '// coupons v6\n');
  crashed();
  assert.match(review(['resume']), /DEMO-1: architecture review round 1 was interrupted; it runs again when the code agent finishes its turn/);
  assert.match(review(['hook', 'session-start']), /round 1 was interrupted/);
  assert.match(pipeline(['resume']).stdout, /\[review\]\nDEMO-1: architecture review round 1 was interrupted/);
  assert.match(stop().systemMessage, /approved DEMO-1 \(round 1\)/);
  assert.deepEqual([stateOf('DEMO-1').review.inProgress, stateOf('DEMO-1').review.recoveries, calls()['architecture-reviewer']], [null, 0, 1]);

  write('src/Basket/Coupons.cs', '// coupons v7\n');
  crashed(3);
  assert.match(stop().systemMessage, /architecture review of DEMO-1 crashed 3 times/);
  assert.equal(stateOf('DEMO-1').review.lastVerdict, 'CRASHED');
  assert.match(read('.factory/state/escalations/DEMO-1-review.md'), /review round crashed 3 times/);
  assert.equal(stop(), null, 'a crashed review waits for a human');
  assert.equal(calls()['architecture-reviewer'], 1);
  assert.match(review(['resume', 'DEMO-1']), /crashed 3 times; run `node scripts\/review\/review.mjs resume DEMO-1 --force`/);

  assert.match(review(['resume', 'DEMO-1', '--force']), /review reset/);
  assert.equal(fs.existsSync(path.join(repo, '.factory/state/escalations/DEMO-1-review.md')), false);
  assert.match(stop().systemMessage, /approved DEMO-1/);
  assert.equal(calls()['architecture-reviewer'], 2);
});

test('commits and merges start no agent (stories are board issues, not files), and a story with no plan yet can be pushed', async () => {
  const branch = gitc('branch', '--show-current').stdout.trim();
  gitc('add', '-A');
  gitc('commit', '-qm', 'wip', '--allow-empty');
  gitc('checkout', '-qb', 'feature/DEMO-9');
  try {
    agentScript({ 'test-planner': [{ writePlan: happySad }], 'test-plan-verifier': [{ result: { score: 10, gaps: [] } }] });
    seedTicket(repo, { key: 'DEMO-9', slug: 'DEMO-9-gift-cards', text: '# DEMO-9 Gift cards\n\nRule: a gift card pays for the basket.\n' });
    write('src/Basket/GiftCards.cs', '// gift cards\n');
    gitc('add', '-A');
    gitc('commit', '-qm', 'DEMO-9: gift cards');

    assert.equal(pipeline(['git-hook', 'post-commit']).status, 0);
    assert.equal(pipeline(['git-hook', 'post-merge']).status, 0);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(calls(), {}, 'no agent runs on commit or merge by default');

    const head = gitc('rev-parse', 'HEAD').stdout.trim();
    const prePush = pipeline(['git-hook', 'pre-push'], { input: `refs/heads/feature/DEMO-9 ${head} refs/heads/feature/DEMO-9 ${'0'.repeat(40)}\n` });
    assert.equal(prePush.status, 0, prePush.stdout + prePush.stderr);
    assert.equal(fv(['check', '--changed-from', 'main']).status, 0);

    // Even with fv.autoPlan a commit plans nothing: `board fetch` (changed stories) or `fv plan` does.
    gitc('config', 'fv.autoPlan', 'true');
    assert.equal(pipeline(['git-hook', 'post-commit']).status, 0);
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(calls(), {});
    assert.equal(fv(['plan', 'DEMO-9']).status, 0);
    assert.equal(calls()['test-plan-verifier'], 1);
  } finally {
    gitc('config', '--unset', 'fv.autoPlan');
    gitc('checkout', '-qf', branch);
  }
});

test('story guard: agents see only the tickets handed to the pipeline', () => {
  const epic = seedTicket(repo, { key: 'epic-coupons', type: 'epic', text: '# Epic: Coupons\n' });
  const other = seedTicket(repo, { key: 'DEMO-2', text: '# DEMO-2 Gift wrap\n', mockups: { 'DEMO-2-wrap/Main.png': 'png' } });
  seedTicket(repo, { key: 'DEMO-1', slug: 'DEMO-1-apply-coupon', text: read(STORY), mockups: { 'DEMO-1-coupon/Main.dc.html': '<html></html>' } });
  const guard = (tool_name, tool_input, env = {}) => {
    const r = pipeline(['hook', 'pre-tool'], { input: JSON.stringify({ tool_name, tool_input, cwd: repo }), env: { PIPELINE_CHILD: '1', ...env } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : 'allow';
  };
  try {
    fs.rmSync(path.join(repo, '.factory/state/active-story'), { force: true });
    assert.equal(guard('Read', { file_path: STORY }), 'deny', 'nothing handed over yet');

    assert.equal(pipeline(['start', 'DEMO-1']).status, 0);
    assert.equal(guard('Read', { file_path: path.join(repo, STORY) }), 'allow', 'the active story');
    assert.equal(guard('Edit', { file_path: STORY }), 'allow');
    assert.equal(guard('Read', { file_path: `${CACHE}/DEMO-1/mockups/DEMO-1-coupon/Main.dc.html` }), 'allow', "the active story's own mockups");
    assert.equal(guard('Read', { file_path: other }), 'deny');
    assert.equal(guard('Read', { file_path: `${CACHE}/DEMO-2/mockups/DEMO-2-wrap/Main.png` }), 'deny', "another story's mockups");
    assert.equal(guard('Read', { file_path: epic }), 'deny');
    assert.equal(guard('Glob', { pattern: `${CACHE}/**/*.md` }), 'deny');
    assert.equal(guard('Grep', { pattern: 'coupon', path: CACHE }), 'deny');
    assert.equal(guard('Grep', { pattern: CACHE, path: 'src' }), 'allow', 'a grep regex is not a path');
    assert.equal(guard('Bash', { command: `cat ${STORY}` }), 'allow');
    assert.equal(guard('Bash', { command: `cat ${STORY} ./${epic} | head` }), 'deny');
    assert.equal(guard('Bash', { command: 'ls src' }), 'allow');
    assert.equal(guard('read_many_files', { paths: ['src/Basket/Coupons.cs', other] }), 'deny');

    // implement run hands over ticket folders (or keys); nothing else in the cache opens up.
    assert.equal(guard('Read', { file_path: other }, { PIPELINE_STORY_SOURCES: path.join(repo, CACHE, 'DEMO-2') }), 'allow', 'a ticket folder given to implement run');
    assert.equal(guard('Read', { file_path: other }, { PIPELINE_STORY_SOURCES: 'DEMO-2' }), 'allow', 'a ticket key given to implement run');
    assert.equal(guard('Read', { file_path: epic }, { PIPELINE_STORY_SOURCES: 'DEMO-2' }), 'deny');
    assert.equal(guard('Read', { file_path: other }, { PIPELINE_DISABLE: '1' }), 'allow');
  } finally {
    fs.rmSync(path.join(repo, '.factory/state/active-story'), { force: true });
  }
});

test('a configured policy that cannot run blocks the review instead of being skipped', async () => {
  const { reviewRound } = await import('../../review/lib/review.mjs');
  const { loadConfig } = await import('../lib/config.mjs');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-broken-')));
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  fs.mkdirSync(path.join(dir, '.factory/policy'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.factory/policy/policy.yaml'), 'kind: PolicyManifest\n');
  const config = loadConfig('review', dir);
  // No interpreter can run the engine.
  const saved = process.env.FACTORY_PYTHON;
  const savedPath = process.env.PATH;
  process.env.FACTORY_PYTHON = '/nonexistent/python3';
  try {
    const { policyReview } = await import('../../review/lib/review.mjs');
    const r = policyReview(config, { key: 'X-1', file: 'x.md' }, 1, { files: ['a.cs'], base: 'HEAD' });
    assert.equal(r.verdict, 'ERROR');
    assert.match(r.summary, /no Python with pyyaml and jsonschema/);
  } finally {
    process.env.PATH = savedPath;
    if (saved !== undefined) process.env.FACTORY_PYTHON = saved;
    else delete process.env.FACTORY_PYTHON;
  }
  assert.ok(reviewRound, 'reviewRound turns ERROR into a blocking finding (see review.mjs)');
});

// Council r2 (sol-07): who fixes is decided once per ticket, but every handoff gets guidance for its own findings. The
// member's reproducer: round 1 is about the note length limit; after a fix, round 2 asks for the configured tax rate.
// The second stop must not hand the writer the note guidance again; its council checks the fix against what it had.
test('sol-07 r2: a later review round hands the writer fresh guidance for its own findings', () => {
  const config = JSON.parse(read('scripts/review/config.json'));
  config.architectureReview.policy.enabled = false;
  write('scripts/review/config.json', JSON.stringify(config, null, 2));
  seedTicket(repo, { key: 'DEMO-6', slug: 'DEMO-6-tax', text: '# DEMO-6 Tax\n\nRule: a note of up to 200 characters is printed; tax uses the configured rate.\n' });
  const finding = (issue, fix) => ({ verdict: 'CHANGES_REQUESTED', summary: issue, findings: [{ severity: 'blocking', category: 'correctness', file: 'src/Basket/Coupons.cs', line: 1, issue, fix, evidence: 'src/Basket/Coupons.cs:1' }] });
  agentScript({
    'architecture-reviewer': [{ result: finding('a 300-character note is accepted', 'reject notes over 200 characters') }, { result: finding('the tax is rounded by hand', 'use the configured tax rate') }, { result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    'stage-orchestrator': [
      { result: { decision: 'delegate', reason: 'the code agent has the context', guidance: [{ what: 'the note length limit', where: 'src/Basket/NoteOptions.cs:4', do: 'reuse' }] } },
      { result: { guidance: [{ what: 'the configured tax rate', where: 'src/Basket/TaxOptions.cs:7', do: 'reuse' }] } },
    ],
  });
  assert.equal(pipeline(['start', 'DEMO-6']).status, 0);
  write('src/Basket/Coupons.cs', '// notes and tax\n');
  assert.equal(pipeline(['done']).status, 0);
  const stop = () => JSON.parse(cli('scripts/review/review.mjs', ['hook', 'stop'], { input: '{}' }).stdout);
  const first = stop();
  assert.match(first.reason, /reuse: the note length limit/);
  write('src/Basket/Coupons.cs', '// notes checked, tax rounded by hand\n');
  const second = stop();
  assert.equal(second.decision, 'block');
  assert.match(second.reason, /the tax is rounded by hand[\s\S]*reuse: the configured tax rate \(`src\/Basket\/TaxOptions\.cs:7`\)/);
  assert.doesNotMatch(second.reason, /the note length limit/, 'no stale guidance');
  assert.equal(calls()['stage-orchestrator'], 2, 'the decision is kept; the guidance is asked again');
  const section = (agent, n) => prompts().split(/^=== /m).find((x) => x.startsWith(`${agent} #${n}`)) ?? '';
  assert.match(section('architecture-reviewer', 2), /worked to this guidance[\s\S]*the note length limit/, 'round 2 checks the round-1 fix against its guidance');
  write('src/Basket/Coupons.cs', '// notes checked, tax from settings\n');
  assert.match(section('stage-orchestrator', 2), /# Guide the writer of the architecture review work[\s\S]*the tax is rounded by hand/);
  assert.match(stop().systemMessage ?? '', /approved DEMO-6/);
  assert.match(section('architecture-reviewer', 3), /reuse: the configured tax rate \(`src\/Basket\/TaxOptions\.cs:7`\)/, 'round 3 checks the round-2 fix against its own guidance');
  assert.doesNotMatch(section('architecture-reviewer', 3), /reuse: the note length limit/, 'not the round-1 guidance');
  const led = jsonl('decisions.jsonl').filter((d) => d.stage === 'architectureReview-orchestrator' && d.story === 'DEMO-6');
  assert.deepEqual(led.map((d) => d.decision), ['delegate', 'guided']);
});

// GEN-10: the test plan's orchestrator decides to write the plan itself: the test planner never starts, the decision
// and its reason are in the decision log, and the stage's council still verifies the plan.
test('a stage orchestrator that does the work itself: no test planner runs, the decision is logged, the verifier still sits', () => {
  seedTicket(repo, { key: 'DEMO-3', slug: 'DEMO-3-gift-note', text: '# DEMO-3 Gift note\n\nRule: a note of up to 200 characters is printed on the slip; a longer one is rejected with 400.\n' });
  agentScript({
    'stage-orchestrator': [
      { result: { decision: 'self', reason: 'two cases on one endpoint: one pass' } },
      { writePlan: [{ title: 'Short note printed', type: 'happy' }, { title: 'Long note rejected', type: 'sad' }], result: { status: 'done', cases: 2, summary: 'one case per outcome' } },
    ],
    'test-plan-verifier': [{ result: { score: 10, summary: 'complete', gaps: [] } }],
  });
  const r = fv(['plan', 'DEMO-3']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /DEMO-3: verified/);
  assert.deepEqual(calls(), { 'stage-orchestrator': 2, 'test-plan-verifier': 1 }, 'the orchestrator decided, then wrote the plan; the planner never ran');
  assert.match(prompts(), /=== stage-orchestrator #2[\s\S]*# You are doing the test-planner work yourself[\s\S]*# Test planner/);
  const led = jsonl('decisions.jsonl').filter((d) => d.stage === 'testPlan-orchestrator' && d.story === 'DEMO-3');
  assert.deepEqual(led.map((d) => [d.agent, d.decision, d.reason, d.entry]), [['stage-orchestrator', 'self', 'two cases on one endpoint: one pass', 'opus']]);
});

// GEN-10: the architecture review's orchestrator fixes the council's findings itself; the review sits again at once,
// with the same council (not the orchestrator) ruling, and approves.
test('the architecture review\'s orchestrator fixes the findings itself, and the council reviews again at once', () => {
  const config = JSON.parse(read('scripts/review/config.json'));
  config.architectureReview.policy.enabled = false;
  write('scripts/review/config.json', JSON.stringify(config, null, 2));
  const blocking = { verdict: 'CHANGES_REQUESTED', summary: 'no length check', findings: [{ severity: 'blocking', category: 'correctness', file: 'src/Basket/Coupons.cs', line: 1, issue: 'a 300-character note is accepted', fix: 'reject notes over 200 characters', evidence: 'src/Basket/Coupons.cs:1' }] };
  agentScript({
    'architecture-reviewer': [{ result: blocking }, { result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    'stage-orchestrator': [{ result: { decision: 'self', reason: 'one line to change' } }, { writeImpl: 'src/Basket/Coupons.cs', result: { status: 'done', reason: 'length checked' } }],
  });
  assert.equal(pipeline(['start', 'DEMO-3']).status, 0);
  write('src/Basket/Coupons.cs', '// coupons with gift notes\n');
  assert.equal(pipeline(['done']).status, 0);
  const r = cli('scripts/review/review.mjs', ['hook', 'stop'], { input: '{}' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.systemMessage, /approved DEMO-3 \(round 2\)/, 'no stop was blocked: the orchestrator fixed round 1 and round 2 approved');
  assert.deepEqual(calls(), { 'architecture-reviewer': 2, 'stage-orchestrator': 2 });
  assert.match(prompts(), /=== stage-orchestrator #2[\s\S]*# You are doing the implementer work yourself[\s\S]*a 300-character note is accepted/);
  const led = jsonl('decisions.jsonl').filter((d) => d.stage === 'architectureReview-orchestrator' && d.story === 'DEMO-3');
  assert.deepEqual(led.map((d) => [d.decision, d.reason]), [['self', 'one line to change']]);
});

// Council r1 (sol-07, GEN-15 AC6): the architecture review's orchestrator is asked where the fix goes and what to reuse,
// and its guidance reaches whoever writes the fix: the code agent's blocked stop, or the orchestrator's own fix run.
test('the architecture review\'s orchestrator gives the fix writer guidance, delegated or done itself', () => {
  const config = JSON.parse(read('scripts/review/config.json'));
  config.architectureReview.policy.enabled = false;
  write('scripts/review/config.json', JSON.stringify(config, null, 2));
  const blocking = { verdict: 'CHANGES_REQUESTED', summary: 'no length check', findings: [{ severity: 'blocking', category: 'correctness', file: 'src/Basket/Coupons.cs', line: 1, issue: 'a 300-character note is accepted', fix: 'reject notes over 200 characters', evidence: 'src/Basket/Coupons.cs:1' }] };
  const guidance = [{ what: 'the note length limit', where: 'src/Basket/NoteOptions.cs:4', do: 'reuse' }];
  const reuse = /Where to change and what to reuse[\s\S]*reuse: the note length limit \(`src\/Basket\/NoteOptions\.cs:4`\)/;
  for (const [key, decision] of [['DEMO-4', 'delegate'], ['DEMO-5', 'self']]) {
    seedTicket(repo, { key, slug: `${key}-gift-note`, text: `# ${key} Gift note\n\nRule: a note of up to 200 characters is printed on the slip.\n` });
    agentScript({
      'architecture-reviewer': [{ result: blocking }, { result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
      'stage-orchestrator': [{ result: { decision, reason: 'r', guidance } }, { writeImpl: 'src/Basket/Coupons.cs', result: { status: 'done', reason: 'length checked' } }],
    });
    assert.equal(pipeline(['start', key]).status, 0);
    write('src/Basket/Coupons.cs', `// coupons with gift notes (${decision})\n`);
    assert.equal(pipeline(['done']).status, 0);
    const out = JSON.parse(cli('scripts/review/review.mjs', ['hook', 'stop'], { input: '{}' }).stdout);
    assert.match(prompts(), /=== stage-orchestrator #1[\s\S]*## Guidance for the writer[\s\S]*"guidance": \[/, `${decision}: the orchestrator is asked for guidance`);
    if (decision === 'delegate') {
      assert.equal(out.decision, 'block');
      assert.match(out.reason, reuse, 'the code agent\'s blocked stop carries the guidance');
    } else {
      assert.match(out.systemMessage, new RegExp(`approved ${key} \\(round 2\\)`));
      assert.match(prompts(), new RegExp(`=== stage-orchestrator #2[\\s\\S]*# You are doing the implementer work yourself[\\s\\S]*${reuse.source}`), 'the orchestrator\'s own fix run carries it');
    }
  }
});

// A council passes with a low score whose gaps were all outvoted. The plan was stamped with that score, read as below the
// bar, and every round of the tests failed on "plan has not passed the verifier", which no test writer can fix.
test('a plan its council passed over an outvoted low score is verified, and is not once the bar is raised', () => {
  const settings = (over) => write('.factory/config.json', `${JSON.stringify({ ...FIXTURE_SETTINGS, ...over }, null, 2)}\n`);
  const three = { council: { members: 3, blockQuorum: 'majority' } };
  settings(three);
  seedTicket(repo, { key: 'DEMO-6', slug: 'DEMO-6-gift-wrap', text: '# DEMO-6 Gift wrap\n\nRule: a wrapped order costs 2 more; a wrap for an empty cart is rejected with 400.\n' });
  const script = {
    'test-planner': [{ writePlan: happySad }],
    'test-plan-verifier': [{ result: { score: 7, summary: 'one gap', gaps: [{ case: 'TC-DEMO-6-01', category: 'vague-expected', detail: 'the amount is not named', resolves: 'plan' }] } }, { result: { score: 10, summary: 'complete', gaps: [] } }],
  };
  agentScript(script);
  const planned = fv(['plan', 'DEMO-6']);
  assert.equal(planned.status, 0, planned.stderr);
  assert.match(read('.factory/plans/DEMO-6-gift-wrap/_index.md'), /verified-score: 7\n/, 'the stamp keeps the lowest score');
  assert.match(fv(['status', 'DEMO-6']).stdout, /plan=verified/);
  settings({ testPlan: { councilPassScore: 10 } });
  assert.match(fv(['status', 'DEMO-6']).stdout, /plan=unverified/);
  // The stamp an earlier version left: the council judges the plan as it is, and no planner writes again.
  settings(three);
  agentScript(script);
  const index = '.factory/plans/DEMO-6-gift-wrap/_index.md';
  write(index, read(index).replace(/verified-bar: .*\n/, ''));
  assert.match(fv(['status', 'DEMO-6']).stdout, /plan=unverified/);
  assert.equal(fv(['plan', 'DEMO-6', '--verify-first']).status, 0);
  assert.equal(calls()['test-planner'], undefined);
  assert.match(fv(['status', 'DEMO-6']).stdout, /plan=verified/);
  settings({});
});

// The progress gate of the test loops (progress-gate.mjs). `versions(n)`: n plans that differ, as a planner that answers
// each round writes them.
const versions = (n, cases = happySad) => Array.from({ length: n }, (_, i) => ({ writePlan: cases.map((c) => ({ ...c, why: `version ${i} of the rule` })) }));
const NO_AUTH = { id: 'PV-1', case: null, category: 'missing-sad-path', subtype: 'auth', detail: 'no unauthenticated case', resolves: 'plan' };
const planned = (key, text = `# ${key} Gift note\n\nRule: a note of up to 200 characters is printed; a longer one is rejected with 400.\n`) => seedTicket(repo, { key, slug: `${key}-gift-note`, text });
const section = (agent, n) => prompts().split(/^=== /m).find((p) => p.startsWith(`${agent} #${n} `)) ?? '';
const gateRecords = (stage, story) => jsonl('council-rounds.jsonl').filter((r) => r.kind === 'gate' && r.stage === stage && r.story === story);
const verifierSays = (score, ...gaps) => ({ result: { ...(score == null ? {} : { score }), summary: 's', gaps } });

test('a plan gap that comes back gives the planner the rounds so far, and a third time a person, with one line a round', () => {
  planned('DEMO-7');
  agentScript({ 'test-planner': versions(4), 'test-plan-verifier': [verifierSays(7, NO_AUTH)], 'stage-orchestrator': [{ result: { decision: 'self', reason: 'small' } }, ...versions(4)] });
  assert.match(fv(['plan', 'DEMO-7']).stdout, /DEMO-7: escalated/);
  assert.deepEqual([calls()['test-plan-verifier'], calls()['stage-orchestrator'], calls()['test-planner']], [3, 3, 1], 'the orchestrator wrote rounds 1 and 2, the planner makes the fresh attempt');
  assert.match(section('test-planner', 1), /### Fresh attempt[\s\S]*Round 1[\s\S]*no unauthenticated case[\s\S]*Round 2[\s\S]*no unauthenticated case/);
  assert.match(read('.factory/state/escalations/DEMO-7-plan.md'), /Round 1, lowest score 7\/10: [^\n]*\nRound 2, [^\n]*came back[^\n]*\nRound 3, [^\n]*already used[\s\S]*no unauthenticated case/);
});

test('three plans in a row that fail the harness\'s checks get the fresh attempt, and one that changes nothing is not verified again', () => {
  planned('DEMO-8');
  agentScript({ 'test-planner': [...versions(3, [happySad[0]]), ...versions(1), { result: { status: 'done', summary: 'it is complete' } }], 'test-plan-verifier': [verifierSays(7, NO_AUTH)] });
  assert.match(fv(['plan', 'DEMO-8']).stdout, /DEMO-8: escalated/);
  assert.match(section('test-planner', 4), /### Fresh attempt[\s\S]*no sad-path case/);
  assert.deepEqual([calls()['test-planner'], calls()['test-plan-verifier']], [5, 1]);
  assert.match(read('.factory/state/escalations/DEMO-8-plan.md'), /changed nothing: "it is complete"/);
});

test('a verifier that gives no score, or a low one without a gap, is asked again, and nobody writes in between', () => {
  planned('DEMO-9');
  for (const [first, asked] of [[verifierSays(null), /### Your last score[\s\S]*no score/], [verifierSays(7), /7 without a finding that blocks/]]) {
    agentScript({ 'test-planner': versions(2), 'test-plan-verifier': [first, verifierSays(10)] });
    assert.match(fv(['plan', 'DEMO-9', '--force']).stdout, /DEMO-9: verified/);
    assert.deepEqual([calls()['test-planner'], calls()['test-plan-verifier']], [1, 2]);
    assert.match(section('test-plan-verifier', 2), asked);
  }
});

test('a gap a worth-it checkpoint put off is no gap of the plan, and not among the planner\'s notes', () => {
  planned('DEMO-10');
  const rare = { ...NO_AUTH, id: 'PV-2', detail: 'no case for a note typed while the printer restarts' };
  write('.factory/metrics/council-rounds.jsonl', `${jsonl('council-rounds.jsonl').map((r) => `${JSON.stringify(r)}\n`).join('')}${JSON.stringify({ ts: new Date().toISOString(), kind: 'checkpoint', stage: 'pairVerify', step: 'self', story: 'DEMO-10', round: 2, rulings: [{ id: 'LATER-0000000A', title: rare.detail, outcome: 'drop', reason: 'nobody does', raised: [{ member: 'x', id: 'x', file: null, line: null, text: rare.detail }], problems: [] }] })}\n`);
  agentScript({ 'test-planner': versions(3), 'test-plan-verifier': [verifierSays(6, rare, NO_AUTH), verifierSays(8, rare)] });
  assert.match(fv(['plan', 'DEMO-10']).stdout, /DEMO-10: verified/);
  assert.match(section('test-planner', 2), /no unauthenticated case/);
  assert.doesNotMatch(section('test-planner', 2), /printer restarts/);
});

test('a plan written and only not passed is judged first when its run resumes; the planner hears of gaps, not of an interruption', () => {
  const index = '.factory/plans/DEMO-9-gift-note/_index.md';
  for (const [verdicts, plannerRuns] of [[[verifierSays(10)], undefined], [[verifierSays(7, NO_AUTH), verifierSays(10)], 1]]) {
    // A stamp under the bar: the plan is as its verifier saw it, and only the verdict is in doubt.
    write(index, read(index).replace(/verified-bar: .*\n/, '').replace(/verified-score: .*/, 'verified-score: 7'));
    agentScript({ 'test-planner': versions(2).slice(1), 'test-plan-verifier': verdicts });
    assert.match(fv(['plan', 'DEMO-9', '--resume']).stdout, /DEMO-9: verified/);
    assert.equal(calls()['test-planner'], plannerRuns);
    if (plannerRuns) assert.match(section('test-planner', 1), /no unauthenticated case/);
    if (plannerRuns) assert.doesNotMatch(section('test-planner', 1), /was interrupted/);
  }
});

test('test automation: a round without a verdict asks the verifier alone, new code starts a new loop, and a resumed writer no longer hears of a plan that has passed', () => {
  const automate = (code, script, ...flags) => {
    write('src/Basket/Coupons.cs', code);
    agentScript({ 'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }], ...script });
    return fv(['automate', 'DEMO-1', '--skip-tests', ...flags]);
  };
  const weak = { id: 'AV-1', case: 'TC-DEMO-1-02', category: 'missing-assertion', detail: 'status only' };
  const first = automate('// coupons gate 1\n', { 'test-automation-verifier': [verifierSays(7), verifierSays(6, weak), verifierSays(10)], 'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }, { writeTests: [1, 2, 3], writeFiles: { 'e2e/teststack/demo-1-more.spec.ts': "test('TC-DEMO-1-02 answers with the code', async () => {});\n" }, result: { status: 'done' } }] });
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual([calls()['test-automation'], calls()['test-automation-verifier']], [2, 3]);
  const hash = stateOf('DEMO-1').automation.verifiedHash;
  assert.equal(automate('// coupons gate 2\n', { 'test-automation-verifier': [verifierSays(10)] }).status, 0);
  const steps = [...new Set(gateRecords('testAutomation', 'DEMO-1').map((r) => r.step))];
  assert.ok(steps.length >= 2 && steps.includes(hash), JSON.stringify(steps));

  const state = stateOf('DEMO-1');
  const saved = 'Deterministic checks failed:\n- Plan for DEMO-1 is unverified: plan has not passed the verifier.\n- TC-DEMO-1-02 has no automated test';
  for (const [feedback, told] of [[saved, /TC-DEMO-1-02 has no automated test/], [saved.split('\n').slice(0, 2).join('\n'), /interrupted/]]) {
    state.automation.progress = { hash: state.automation.verifiedHash, round: 2, feedback };
    write('.factory/state/stories/DEMO-1.json', JSON.stringify(state));
    assert.equal(automate('// coupons gate 2\n', { 'test-automation-verifier': [verifierSays(10)] }, '--resume').status, 0);
    assert.match(section('test-automation', 1), told);
    assert.doesNotMatch(section('test-automation', 1), /has not passed the verifier|Deterministic checks failed:\n\n/);
  }
});

test('a resumed plan its council has judged as it is goes to the planner; no resume judges it again, or counts a planner that never wrote', () => {
  const index = '.factory/plans/DEMO-9-gift-note/_index.md';
  write(index, read(index).replace(/verified-bar: .*\n/, '').replace(/verified-score: .*/, 'verified-score: 7'));
  for (const sat of [1, undefined, undefined]) {
    agentScript({ 'test-planner': [{ killRunner: 'plan' }], 'test-plan-verifier': [verifierSays(7, NO_AUTH)] });
    fv(['plan', 'DEMO-9', '--resume']);
    assert.equal(calls()['test-plan-verifier'], sat);
    assert.match(section('test-planner', 1), /no unauthenticated case/);
    assert.doesNotMatch(section('test-planner', 1), /### Fresh attempt/);
  }
  agentScript({ 'test-planner': versions(1), 'test-plan-verifier': [verifierSays(10)] });
  assert.match(fv(['plan', 'DEMO-9', '--resume']).stdout, /DEMO-9: verified/);
});

test('test automation: failed checks count across a kill, the fresh attempt is the agent\'s own, and a writer that then changes nothing ends it', () => {
  write('src/Basket/Coupons.cs', '// coupons gate 3\n');
  fs.rmSync(path.join(repo, 'e2e/teststack/demo-1-more.spec.ts'), { force: true });
  const before = gateRecords('testAutomation', 'DEMO-1').length;
  const [guided, partly] = [{ result: { guidance: [] } }, { writeTests: [1], result: { status: 'done' } }];
  agentScript({ 'stage-orchestrator': [{ result: { decision: 'self', reason: 'small' } }, partly, guided, partly, guided, { killRunner: 'automation' }] });
  assert.equal(fv(['automate', 'DEMO-1', '--skip-tests']).signal, 'SIGKILL');
  agentScript({
    'stage-orchestrator': [guided, partly, guided, guided, { result: { status: 'done', summary: 'nothing\nto add' } }],
    'test-automation': [{ writeTests: [1, 2, 3], result: { status: 'done' } }],
    'test-automation-verifier': [verifierSays(6, { id: 'AV-1', case: 'TC-DEMO-1-02', category: 'missing-assertion', detail: 'status only' })],
  });
  assert.match(fv(['automate', 'DEMO-1', '--skip-tests', '--resume']).stdout, /DEMO-1: escalated/);
  assert.deepEqual([calls()['test-automation'], calls()['test-automation-verifier']], [1, 1]);
  assert.match(section('test-automation', 1), /### Fresh attempt[\s\S]*Round 1[\s\S]*Round 2[\s\S]*Round 3/);
  assert.match(read('.factory/state/escalations/DEMO-1-automation.md'), /Round 5: the writer changed nothing: "nothing to add"/);
  assert.deepEqual(gateRecords('testAutomation', 'DEMO-1').slice(before).map((r) => `${r.round} ${r.action}`), ['1 go-on', '2 go-on', '3 fresh', '4 go-on', '5 stop']);
});
