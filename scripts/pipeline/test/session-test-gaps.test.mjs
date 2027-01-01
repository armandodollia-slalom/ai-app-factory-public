// An interactive session whose PR check finds only test gaps, through the dispatcher's Stop hook in a plain repository
// on the fake Jira Cloud (the board CLI's own fake, on a worker thread). The gaps become required cases, the next Stop
// runs test automation again with them, the tests are verified, and the card moves to Pending Review. No
// PIPELINE_BOARD_OWNER: the board's owner comes from the tracker account, as on a developer's machine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { startFakeTracker } from '../../board/test/fixtures/fake-tracker.mjs';
import { seedTicket } from './fixtures/tickets.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..', '..', '..');
const fakeAgent = path.join(here, 'fixtures', 'fake-agent.mjs');
const KEY = 'SHOP-1';
const STORY_TEXT = `# ${KEY} Apply coupon\n\nAC 1: a valid coupon gives 10% off. AC 2: an expired coupon is rejected with 400.\n`;
const AUTH = { user: 'dev@example.com', token: 'session-jira-secret' };
let repo;
let scriptFile;
let fake;

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8' });
  assert.equal(r.status, 0, `${cmd} ${args.join(' ')}:\n${r.stdout}\n${r.stderr}`);
  return r;
};
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const stateOf = () => JSON.parse(fs.readFileSync(path.join(repo, `.factory/state/stories/${KEY}.json`), 'utf8'));
const calls = () => (fs.existsSync(`${scriptFile}.calls.json`) ? JSON.parse(fs.readFileSync(`${scriptFile}.calls.json`, 'utf8')) : {});

function pipeline(args, input = '') {
  const env = { ...process.env, PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main', PIPELINE_BOARD: '1', SESSION_TEST_JIRA_USER: AUTH.user, SESSION_TEST_JIRA_TOKEN: AUTH.token };
  for (const name of ['PIPELINE_CHILD', 'PIPELINE_DISABLE', 'PIPELINE_HEADLESS', 'PIPELINE_BOARD_OWNER', 'PIPELINE_TICKETS_OFFLINE', 'PR_CHECK_SKIP']) delete env[name];
  const r = spawnSync(process.execPath, ['scripts/pipeline/pipeline.mjs', ...args], { cwd: repo, input, encoding: 'utf8', env });
  assert.equal(r.status, 0, `pipeline ${args.join(' ')}:\n${r.stdout}\n${r.stderr}`);
  return r;
}
const stop = () => {
  const r = pipeline(['hook', 'stop'], '{}');
  return { message: r.stdout ? JSON.parse(r.stdout).systemMessage ?? '' : '', log: r.stderr };
};

// A ceiling, not an expectation: background runs are slower on a loaded machine.
async function waitFor(predicate, what, timeoutMs = 600_000) {
  for (const start = Date.now(); Date.now() - start < timeoutMs; ) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(stateOf())}`);
}
const lane = async () => (await fake.state()).issues[KEY].fields.status.name;

before(async () => {
  fake = await startFakeTracker('jira-cloud', { auth: `Basic ${Buffer.from(`${AUTH.user}:${AUTH.token}`).toString('base64')}` });
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-gaps-')));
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
  for (const skill of ['clean-code', 'council']) fs.cpSync(path.join(source, 'skills', skill), path.join(repo, 'skills', skill), { recursive: true });
  // The fake's workflow has no transition to Failed: the failed lane is In Progress with a label.
  const tracker = { type: 'jira', deployment: 'cloud', url: fake.url, project: 'SHOP', auth: { user: '${SESSION_TEST_JIRA_USER}', token: '${SESSION_TEST_JIRA_TOKEN}' }, lanes: { failed: { label: 'factory-failed', status: 'In Progress' } } };
  write('.factory/config.json', `${JSON.stringify({ implExclude: ['.factory', 'graphify-out', 'tests', 'e2e'], tracker, featureVerification: { precheck: { runTests: false } }, prCheck: { hook: { enabled: true, pollSec: 1 } } }, null, 2)}\n`);
  write('.gitignore', '.factory/state/\n.factory/metrics/\n');
  seedTicket(repo, { key: KEY, slug: `${KEY}-apply-coupon`, text: STORY_TEXT });
  write('src/Basket/Coupons.cs', '// coupons\n');
  sh('git', ['init', '-q', '-b', 'main']);
  sh('git', ['config', 'user.email', 'dev@example.com']);
  sh('git', ['config', 'user.name', 'Session Test']);
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'init']);
});

after(() => {
  fake?.close();
  if (repo) fs.rmSync(repo, { recursive: true, force: true });
  for (const suffix of ['', '.calls.json', '.prompts.log']) if (scriptFile) fs.rmSync(scriptFile + suffix, { force: true });
});

test('a PR check whose findings are all test gaps: the next Stop runs test automation with them, then the card moves to review', async () => {
  const cases = [{ title: 'Valid coupon applies', type: 'happy' }, { title: 'Expired coupon rejected', type: 'sad' }];
  const rows = [{ ref: 'AC 1: a valid coupon gives 10% off', status: 'met', evidence: 'src/Basket/Coupons.cs:1' }, { ref: 'AC 2: an expired coupon is rejected with 400', status: 'met', evidence: 'src/Basket/Coupons.cs:1' }];
  const clean = (lens) => ({ result: { lens, score: 10, summary: 'ok', coverage: lens === 'acceptance' ? rows : [], findings: [] } });
  // One test to change, one to remove: neither is about the production code.
  const gaps = [
    { severity: 'blocking', title: 'The expired-coupon test asserts only the status', detail: 'AC 2 says 400 with a reason', evidence: 'e2e/teststack/shop-1.spec.ts:2', file: 'e2e/teststack/shop-1.spec.ts', requirement: 'AC 2', fix: 'assert the reason in the body too', resolves: ['tests'] },
    { severity: 'blocking', title: 'A duplicate test of the valid coupon', detail: 'two tests cover AC 1 the same way', evidence: 'e2e/teststack/shop-1.spec.ts:1', file: 'e2e/teststack/shop-1.spec.ts', requirement: 'AC 1', fix: 'delete the duplicate test', resolves: ['tests'] },
  ];
  fs.writeFileSync(scriptFile, JSON.stringify({
    'architecture-reviewer': [{ result: { score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] } }],
    // The second plan names the PR check's findings: a required case is met only by a case that names its id.
    'test-planner': [{ writePlan: cases, result: { status: 'done', cases: 2 } }, { writePlan: [{ ...cases[0], title: 'Valid coupon applies (ACC-1-2)' }, { ...cases[1], title: 'Expired coupon rejected with its reason (ACC-1-1)' }], result: { status: 'done', cases: 2 } }],
    'test-plan-verifier': [{ result: { score: 10, summary: 'complete', gaps: [] } }],
    'test-automation': [{ writeTests: [1, 2], result: { status: 'done' } }],
    'test-automation-verifier': [{ result: { score: 10, gaps: [] } }],
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'the tests', coverage: rows, findings: gaps } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }, { id: 'ACC-1-2', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [{ result: { score: 6, lensScores: { acceptance: 6 }, summary: 'test gaps', rulings: [{ id: 'ACC-1-1', ruling: 'upheld', severity: 'blocking', reason: 'conceded' }, { id: 'ACC-1-2', ruling: 'upheld', severity: 'blocking', reason: 'conceded' }] } }],
  }));
  await fake.seed({ issues: { [KEY]: { key: KEY, id: '1', fields: { summary: 'Apply coupon', description: null, issuetype: { name: 'Story' }, labels: [], status: { id: '2', name: 'Ready', statusCategory: { key: 'new' } }, parent: null, updated: '2026-11-01T00:00:00Z', issuelinks: [], assignee: null } } } });

  assert.match(pipeline(['start', KEY]).stdout, new RegExp(`Board: ${KEY} \\(#${KEY}\\) moved to In Progress \\(claim, event #1\\)`));
  write('src/Basket/Coupons.cs', '// coupons, with the expiry check\n');
  pipeline(['done']);

  // Stop 1: the review approves, test automation starts, the PR check waits for it, the card moves to Testing.
  const first = stop();
  assert.match(first.message, /Feature verification: test automation for SHOP-1 started in the background[\s\S]*PR check: SHOP-1 will be checked/);
  assert.match(first.log, /SHOP-1 \(#SHOP-1\) moved to Testing/);
  await waitFor(() => stateOf().prCheck.status === 'done', 'the PR check');
  assert.deepEqual([stateOf().automation.status, stateOf().prCheck.verdict, stateOf().prCheck.score], ['verified', 'FAIL', 6]);

  // Stop 2: the result is delivered. Both findings are test gaps: they become required cases, and nothing blocks the agent.
  const second = stop();
  assert.match(second.message, /PR check: SHOP-1 scored 6\/10; its open findings are not about the production code\./);
  assert.match(second.message, /Not for you \(ACC-1-1, ACC-1-2\): feature verification takes them as required cases: its next test automation run updates the test plan and the tests to cover each one \(adding, changing or removing tests as the finding asks\)\./);
  assert.doesNotMatch(second.message, /adds the missing tests/);
  assert.deepEqual(stateOf().required.map((r) => r.id), ['ACC-1-1', 'ACC-1-2']);
  assert.equal(await lane(), 'Testing', 'the tests verified without the required cases are not the ones the card moves on');
  const context = JSON.parse(pipeline(['hook', 'session-start']).stdout).additionalContext;
  assert.match(context, /PR check for SHOP-1: FAIL 6\/10/);
  assert.doesNotMatch(context, /Open findings to fix/, 'no finding of the code agent\'s, so no empty list');

  // Stop 3: feature verification runs test automation again, with the required cases.
  assert.match(stop().message, /Feature verification: test automation for SHOP-1 started in the background/);
  await waitFor(() => !['starting', 'running'].includes(stateOf().automation.status), 'the second automation run');
  assert.equal(stateOf().automation.status, 'verified', fs.readFileSync(path.join(repo, stateOf().automation.log), 'utf8'));
  assert.deepEqual([calls()['test-automation'], calls()['test-planner']], [2, 2], 'the plan names the required cases, then the tests cover them');

  // Stop 4: the verified event fires and the card moves to Pending Review. The PR check repeats nothing: it gave the
  // agent no finding to fix.
  const fourth = stop();
  assert.match(fourth.log, /SHOP-1 \(#SHOP-1\) moved to Pending Review \(verified, event #3\)/);
  assert.equal(fourth.message, '');
  assert.equal(await lane(), 'Pending Review');
  assert.equal(stop().message, '');
  const markers = Object.values((await fake.state()).commentProps).flatMap((p) => p['factory.markers']?.markers ?? []);
  assert.deepEqual(markers.map((m) => JSON.parse(/pipeline-board:(\{.*\})/.exec(m)[1]).event), ['idle'], 'one comment, which says that the factory is not at work any more');
  assert.ok(markers.every((m) => !m.includes('[redacted')), markers.join('\n'));
});
