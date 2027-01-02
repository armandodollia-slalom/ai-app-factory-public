// PR check: deterministic scoring, and end-to-end runs of the adversarial loop in a throwaway git repo
// with the scripted fake agent standing in for the critics, defender, judge and fixer.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { seedTicket, seedVerifiedCase } from '../../pipeline/test/fixtures/tickets.mjs';
import { videoLinks } from '../lib/github.mjs';
import { scoreRound } from '../lib/loop.mjs';
import { leftToPeople } from '../../pipeline/lib/set-aside.mjs';
import { subtitlesUrl, videoExtension } from '../lib/video.mjs';
import { handChecksFromPrBody } from '../../board/lib/pr-lists.mjs';
import { automationSha, hasPassed, stampIndex } from '../../feature-verification/lib/plans.mjs';
import { refreshLeftToPeople } from '../../implement/lib/follow-ups.mjs';
import { removeUnpushed } from '../../implement/lib/gitops.mjs';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { listStories } from '../../pipeline/lib/stories.mjs';
import { trackedStreamFiles } from '../../pipeline/lib/state.mjs';
import { sha } from '../../pipeline/lib/util.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(here, '..', '..', '..');
const fakeAgent = path.join(source, 'scripts', 'pipeline', 'test', 'fixtures', 'fake-agent.mjs');
let repo;
let scriptFile;

const finding = (id, lens, severity, status = 'open') => ({ id, lens, severity, status, title: id, detail: '', evidence: '', requirement: '', fix: 'fix it', thread: [] });

test('scoreRound: nothing upheld scores 10; each upheld severity caps its lens and the PR takes the lowest lens', () => {
  const lenses = ['acceptance', 'flow', 'style'];
  assert.equal(scoreRound({ lenses, findings: [] }).score, 10);
  const r = scoreRound({
    lenses,
    findings: [finding('ACC-1-1', 'acceptance', 'major'), finding('STY-1-1', 'style', 'minor'), finding('FLOW-1-1', 'flow', 'blocking')],
    rulings: [
      { id: 'ACC-1-1', ruling: 'upheld', severity: 'major' },
      { id: 'STY-1-1', ruling: 'upheld', severity: 'minor' },
      { id: 'FLOW-1-1', ruling: 'dismissed' },
    ],
    judgeLensScores: { acceptance: 10, style: 7 },
  });
  assert.deepEqual(r.lensScores, { acceptance: 8, flow: 10, style: 7 });
  assert.equal(r.score, 7);
  assert.deepEqual(r.upheld.map((f) => f.id), ['ACC-1-1', 'STY-1-1']);
});

test('scoreRound: unruled findings stand unless withdrawn, judge coverage gaps count, failed critics score 0', () => {
  const r = scoreRound({
    lenses: ['acceptance', 'flow', 'design'],
    findings: [finding('ACC-1-1', 'acceptance', 'minor'), finding('FLOW-1-1', 'flow', 'blocking', 'withdrawn')],
    rulings: [{ id: 'flow-coverage-1', ruling: 'upheld', severity: 'major', reason: 'AC 2 unverified', fix: 'add it' }],
    failedLenses: ['design'],
  });
  assert.deepEqual(r.lensScores, { acceptance: 9, flow: 8, design: 0 });
  assert.deepEqual(r.upheld.map((f) => [f.id, f.lens]), [['ACC-1-1', 'acceptance'], ['flow-coverage-1', 'flow']]);
});

test('videoLinks finds direct video links and GitHub attachments, once each', () => {
  const body = 'Demo: https://example.com/a/run.webm and ![x](https://github.com/user-attachments/assets/1234-abcd) again https://example.com/a/run.webm. Docs: https://example.com/readme.md';
  assert.deepEqual(videoLinks(body, ['.webm', '.mp4']), ['https://example.com/a/run.webm', 'https://github.com/user-attachments/assets/1234-abcd']);
  const inQuery = 'https://dev.azure.com/o/P/_git/r?path=%2Fpr-1%2Fv.webm&version=GBpr-videos';
  assert.deepEqual(videoLinks(`[video](${inQuery})`, ['.webm']), [inQuery], 'a host that names the file in the query');
  assert.deepEqual(videoLinks(`See ${inQuery}. Then`, ['.webm']), [inQuery], 'at the end of a sentence');
});

const sh = (cmd, args) => {
  const r = spawnSync(cmd, args, { cwd: repo, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed:\n${r.stdout}\n${r.stderr}`);
  return r.stdout;
};
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const calls = () => JSON.parse(fs.readFileSync(`${scriptFile}.calls.json`, 'utf8'));
const prCheck = (args, script, extraEnv = {}) => {
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  for (const suffix of ['.calls.json', '.prompts.log', '.env.jsonl']) fs.rmSync(scriptFile + suffix, { force: true });
  // The default metrics path (per-branch shards, council C6) is the one under test.
  const env = { ...process.env, FACTORY_METRICS_SHARD: '1', PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main', ...extraEnv };
  delete env.PIPELINE_CHILD;
  delete env.PIPELINE_DISABLE;
  for (const [k, v] of Object.entries(extraEnv)) if (v === undefined) delete env[k];
  return spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'run', '--story', 'DEMO-1', ...args], { cwd: repo, encoding: 'utf8', env });
};

// Every PR check record of the fixture repo, from the stream's own file and its branch shards.
const readChecks = () => trackedStreamFiles(path.join(repo, '.factory/metrics'), 'pr-checks.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
// The acceptance critic rates every ticket line (council C7: a check with no rated line cannot pass).
const rowsMet = [{ ref: 'AC 1: a valid coupon gives 10% off', status: 'met', evidence: 'src/Basket/Coupons.cs:1' }, { ref: 'AC 2: an expired coupon is rejected with 400', status: 'met', evidence: 'src/Basket/Coupons.cs:1' }];
const rowsAc2Unmet = [rowsMet[0], { ...rowsMet[1], status: 'unmet', evidence: 'no expiry check' }];
const clean = (lens) => ({ result: { lens, score: 10, summary: 'ok', coverage: lens === 'acceptance' ? rowsMet : [], findings: [] } });
const expiredCoupon = { severity: 'blocking', title: 'Expired coupon is accepted', detail: 'AC 2 says 400', evidence: 'src/Basket/Coupons.cs:1', requirement: 'AC 2', fix: 'reject expired coupons' };
const upheldRound = { result: { score: 6, lensScores: { acceptance: 6 }, summary: 'AC 2 unmet', rulings: [{ id: 'ACC-1-1', ruling: 'upheld', severity: 'blocking', reason: 'conceded', fix: 'reject expired coupons' }] } };

const DEMO = { key: 'DEMO-1', slug: 'DEMO-1-apply-coupon', text: '# DEMO-1 Apply coupon\n\nAC 1: a valid coupon gives 10% off. AC 2: an expired coupon is rejected with 400.\n' };

before(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-check-e2e-'));
  scriptFile = path.join(repo, '..', `${path.basename(repo)}-agent.json`);
  for (const dir of ['scripts/pipeline', 'scripts/pr-check', 'scripts/board', 'scripts/implement', 'scripts/feature-verification', 'scripts/stack', 'scripts/teststack', 'scripts/rules', 'scripts/lsp/lib', 'scripts/story']) {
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
  write('.gitignore', '.factory/state/\n.factory/metrics/\n');
  seedTicket(repo, DEMO);
  sh('git', ['init', '-q', '-b', 'main']);
  sh('git', ['config', 'user.email', 'fv@example.com']);
  sh('git', ['config', 'user.name', 'Feature verification Test']);
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'init']);
  sh('git', ['switch', '-q', '-c', 'feature/DEMO-1']);
  write('src/Basket/Coupons.cs', '// coupons\n');
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'DEMO-1: coupons']);
});

// A ticket's later checks mark their finding ids, so a check that stands for the first one forgets the others.
const forgetChecks = () => fs.rmSync(path.join(repo, '.factory/state/pr-check'), { recursive: true, force: true });
beforeEach(forgetChecks);

after(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  for (const suffix of ['', '.calls.json', '.prompts.log']) fs.rmSync(scriptFile + suffix, { force: true });
});

test('report-only (--no-fix) runs one round, never calls the fixer, and fails below 10', () => {
  // DEMO-1's architecture review council passed: an upheld PR check finding is a miss against it.
  fs.mkdirSync(path.join(repo, '.factory/metrics'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', stage: 'architectureReview', story: 'DEMO-1', round: 1, pass: true, members: [{ name: 'verifier', entry: 'sonnet', lens: 'all' }] })}\n`);
  const r = prCheck(['--no-fix', '--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound],
    'pr-check-clean-code': [{ search: ['lsp_workspace_symbols', 'lsp_find_references'], result: { lens: 'clean-code', score: 10, summary: 'clean', findings: [] } }],
  });
  assert.equal(r.status, 1, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual([result.verdict, result.score, result.rounds], ['FAIL', 6, 1]);
  assert.deepEqual(result.openFindings.map((f) => f.id), ['ACC-1-1']);
  assert.equal(calls()['pr-check-fixer'], undefined);
  // Council r1 (sol-14): the critic panel (a council of one) is recorded like a council: its round, each critic a seat on
  // its agent's entry with the council lens it judges, and each critic's usage rows naming that seat and lens.
  const stream = (name) => trackedStreamFiles(path.join(repo, '.factory/metrics'), name).filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const round = stream('council-rounds.jsonl').filter((x) => x.stage === 'prCheck' && x.story === 'DEMO-1').at(-1);
  assert.deepEqual(round.members.map((m) => [m.name, m.lens, Boolean(m.entry), m.status]), [['acceptance', 'acceptance', true, 'ok'], ['flow', 'correctness', true, 'ok'], ['style', 'rewrite', true, 'ok'], ['clean-code', 'clean-code', true, 'ok']]);
  assert.equal(round.pass, false);
  // Council r1 (opus F8): the panel's clean-code critic is the fixed seat, with the searches it made.
  assert.deepEqual(round.members.filter((m) => m.lens === 'clean-code').map((m) => [m.fixed, m.searches]), [[true, 2]]);
  const critic = stream('token-usage.jsonl').filter((u) => u.agent === 'pr-check-flow').at(-1);
  assert.deepEqual([critic.seat, critic.lens], ['flow', 'correctness']);
  // Council r1 (T1): the round's records through the real path: the finding, the judge's own ruling, and the miss.
  const found = stream('council-findings.jsonl').filter((x) => x.story === 'DEMO-1' && x.stage === 'prCheck' || x.kind === 'miss');
  assert.deepEqual(found.filter((x) => x.kind === 'finding').map((x) => [x.finding, x.seat, x.lens]), [['ACC-1-1', 'acceptance', 'acceptance']]);
  assert.deepEqual(found.filter((x) => x.kind === 'outcome').map((x) => [x.finding, x.outcome, x.ruling, x.by, Boolean(x.judge?.entry)]), [['ACC-1-1', 'upheld', 'upheld', 'judge', true]]);
  // Council r2 (sol-17): the finding and its outcome name the same check run.
  const runs = found.filter((x) => x.kind !== 'miss').map((x) => x.check);
  assert.ok(runs[0] && runs.every((c) => c === runs[0]), JSON.stringify(runs));
  assert.deepEqual(found.filter((x) => x.kind === 'miss').map((x) => [x.story, x.stage, x.seat, x.source, x.finding]), [['DEMO-1', 'architectureReview', 'verifier', 'prCheck', 'ACC-1-1']]);
});

// Council r1 (TV-1, TV-4): the clean-code critic's real findings through the PR check. One with its proof (a rule id and
// both copies) reaches the defender and the judge as blocking, whatever severity the critic wrote; one without its rule
// id is kept aside as a question and never debated or ruled. The critic runs on its definition's full clean-code rules.
test('TV-1, TV-4: the clean-code critic\'s proven finding is debated as blocking, an unproven one is kept as a question; its prompt has the full rules', () => {
  const proven = { severity: 'minor', rule: 'CC-1', copies: ['src/Basket/Coupons.cs:1', 'src/Basket/Settings.cs:4'], title: 'The coupon timeout default is written twice', detail: '900 again', evidence: 'src/Basket/Coupons.cs:1', fix: 'read the setting' };
  const unproven = { severity: 'blocking', title: 'The discount helper repeats the cart helper', detail: 'copied logic', evidence: 'src/Basket/Coupons.cs:1', fix: 'extract one helper' };
  // Council r3 (test-value follow-up): one place spelt twice, once by its absolute path in the checkout. The critic's
  // evidence rule gets the checkout's root, so this is one place: a question, never debated.
  const aliased = { severity: 'blocking', rule: 'CC-1', copies: [path.join(fs.realpathSync(repo), 'src/Basket/Coupons.cs') + ':1', 'src/Basket/Coupons.cs:1'], title: 'The coupon line is written twice in one place', detail: 'same line', evidence: 'src/Basket/Coupons.cs:1', fix: 'none' };
  const r = prCheck(['--no-fix', '--json'], {
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-clean-code': [{ result: { lens: 'clean-code', score: 6, summary: 'one duplication', findings: [proven, unproven, aliased] } }],
    'pr-check-defender': [{ result: { responses: [{ id: 'CLN-1-1', position: 'concede', argument: 'it is written twice' }] } }],
    'pr-check-judge': [{ result: { score: 6, lensScores: { 'clean-code': 6 }, summary: 'duplication', rulings: [{ id: 'CLN-1-1', ruling: 'upheld', severity: 'minor', reason: 'conceded' }] } }],
  });
  assert.equal(r.status, 1, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.equal(result.verdict, 'FAIL');
  assert.deepEqual(result.openFindings.map((f) => [f.id, f.severity]), [['CLN-1-1', 'blocking']]);
  const prompts = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');
  const section = (agent) => prompts.split(/^=== /m).find((x) => x.startsWith(`${agent} #1`)) ?? '';
  for (const agent of ['pr-check-defender', 'pr-check-judge']) {
    assert.match(section(agent), /"severity": "blocking"[^{}]*"title": "The coupon timeout default is written twice"|"title": "The coupon timeout default is written twice"[^{}]*"severity": "blocking"/, `${agent}: the proven finding, blocking`);
    assert.doesNotMatch(section(agent), /The discount helper repeats the cart helper/, `${agent}: the unproven one is never debated or ruled`);
    assert.doesNotMatch(section(agent), /The coupon line is written twice in one place/, `${agent}: one place spelt twice is no duplication`);
  }
  assert.match(r.stderr, /clean-code: 2 finding\(s\) kept as questions \(it cites no clean-code rule id/);
  // TV-4: the critic's own definition asks for the full rules (clean-code: full), so its prompt carries them.
  assert.match(section('pr-check-clean-code'), /## Clean code \(the full rules\)[\s\S]*CC-14 No useless tests/);
});

test('a multi-ticket check (--epic, --stories) runs the design lens for every frontend ticket and the epic journey', (t) => {
  // The other tests count this repo's PR check records: leave them as they were.
  const mdir = path.join(repo, '.factory/metrics');
  const snap = fs.mkdtempSync(path.join(os.tmpdir(), 'metrics-snap-'));
  if (fs.existsSync(mdir)) fs.cpSync(mdir, snap, { recursive: true });
  t.after(() => {
    fs.rmSync(mdir, { recursive: true, force: true });
    fs.cpSync(snap, mdir, { recursive: true });
  });
  seedTicket(repo, { key: 'epic-checkout', type: 'epic', text: '# Epic: Checkout\n\nOne journey from cart to order.\n', mockups: { 'epic-checkout-journey/Journey.dc.html': '<x-dc></x-dc>' } });
  seedTicket(repo, { key: 'DEMO-3', parent: 'epic-checkout', text: '# DEMO-3: [FE - WebApp] - Cart coupon box\n', mockups: { 'DEMO-3-cart/Main.dc.html': '<x-dc></x-dc>', 'DEMO-3-cart/README.md': '# Cart' } });
  seedTicket(repo, { key: 'DEMO-4', parent: 'epic-checkout', text: '# DEMO-4: [BE - Ordering.API] - Coupon on the order\n' });
  const run = (args, script) => {
    fs.writeFileSync(scriptFile, JSON.stringify(script));
    for (const suffix of ['.calls.json', '.prompts.log']) fs.rmSync(scriptFile + suffix, { force: true });
    const env = { ...process.env, PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main' };
    delete env.PIPELINE_CHILD;
    delete env.PIPELINE_DISABLE;
    return spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'run', ...args], { cwd: repo, encoding: 'utf8', env });
  };
  // What people answered on a ticket holds for the whole pull request.
  write('.factory/state/board/DEMO-3/decisions.md', 'Q1: an expired coupon stays in the box.\n');
  const missing = { severity: 'major', title: 'Coupon box has no error state', detail: 'the mockup shows an expired-coupon error', evidence: 'src/Basket/Coupons.cs:1', requirement: 'DEMO-3 Main.dc.html', fix: 'add the error state' };
  const r = run(['--epic', 'checkout', '--lenses', 'design', '--no-fix', '--json'], {
    'pr-check-design': [{ result: { lens: 'design', score: 8, summary: 'one state missing', coverage: [], findings: [missing] } }],
    'pr-check-defender': [{ result: { responses: [{ id: 'UI-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [{ result: { score: 8, lensScores: { design: 8 }, summary: 'state missing', rulings: [{ id: 'UI-1-1', ruling: 'upheld', severity: 'major', reason: 'conceded' }] } }],
  });
  assert.equal(r.status, 1, r.stderr);
  const result = JSON.parse(r.stdout);
  // --lenses narrows the critics, never the clean-code seat (GEN-16).
  assert.deepEqual([result.id, result.story, result.stories, result.epic, result.lenses], ['epic-checkout', 'DEMO-3', ['DEMO-3', 'DEMO-4'], 'epic-checkout', ['design', 'clean-code']]);
  assert.deepEqual(Object.keys(calls()).sort(), ['pr-check-defender', 'pr-check-design', 'pr-check-judge'], 'only the design lens ran (the unscripted clean-code critic is not counted)');
  const promptOf = (agent) => fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8').split(`=== ${agent} #1`)[1].split('\n=== ')[0];
  for (const agent of Object.keys(calls())) assert.match(promptOf(agent), /Human decisions \(binding requirements\)[^]*#### DEMO-3\n\nQ1: an expired coupon stays in the box\./, agent);
  const prompt = promptOf('pr-check-design');
  assert.match(prompt, /### Tickets in this check \(2, epic epic-checkout\)/);
  assert.match(prompt, /- DEMO-3 \(frontend\): DEMO-3: \[FE - WebApp\] - Cart coupon box\n {2}- Story: .*DEMO-3\/story\.md\n {2}- Mockups: .*DEMO-3-cart\/Main\.dc\.html/);
  assert.match(prompt, /- DEMO-4: .*\n {2}- Story: .*\n {2}- Mockups: \(no mockup: use its Outputs and the design system\)/);
  assert.match(prompt, /- Epic epic-checkout: Epic: Checkout \(the journey across the tickets\)\n {2}- Body: .*\n {2}- Mockups: .*epic-checkout-journey\/Journey\.dc\.html/);
  const rec = readChecks().at(-1);
  assert.deepEqual([rec.target, rec.stories, rec.epic, rec.upheld.map((f) => [f.lens, f.requirement])], ['epic-checkout', ['DEMO-3', 'DEMO-4'], 'epic-checkout', [['design', 'DEMO-3 Main.dc.html']]]);
  // Council r5 (sol-32): the check's council round names both tickets, so a later miss on DEMO-4 finds it.
  const councilRound = trackedStreamFiles(path.join(repo, '.factory/metrics'), 'council-rounds.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))).filter((x) => x.stage === 'prCheck').sort((a, b) => String(a.ts).localeCompare(String(b.ts))).at(-1);
  assert.deepEqual([councilRound.story, councilRound.stories], ['DEMO-3', ['DEMO-3', 'DEMO-4']]);

  // --stories names the set without an epic.
  const s = run(['--stories', 'DEMO-3,demo-4', '--lenses', 'design', '--no-fix', '--json'], { 'pr-check-design': [clean('design')], 'pr-check-judge': [{ result: { score: 10, lensScores: { design: 10 }, summary: 'ok', rulings: [] } }] });
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual([JSON.parse(s.stdout).id, JSON.parse(s.stdout).stories, JSON.parse(s.stdout).epic], ['DEMO-3+1', ['DEMO-3', 'DEMO-4'], null]);
  assert.match(run(['--stories', 'DEMO-3', '--lenses', 'looks', '--no-fix'], {}).stderr, /unknown lens looks/);

  // Council r5 (T13, sol-29): an upheld finding is the escaped defect of the ticket its requirement names, and of every
  // ticket of the check when it names none. Both tickets' architecture review councils passed.
  for (const key of ['DEMO-3', 'DEMO-4']) fs.appendFileSync(path.join(repo, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', stage: 'architectureReview', story: key, round: 1, pass: true, members: [{ name: 'verifier', entry: 'sonnet', lens: 'all' }] })}\n`);
  const named = { ...missing, title: 'The order ignores the coupon', requirement: 'DEMO-4: the order total applies the coupon' };
  const journey = { ...missing, title: 'The coupon is lost between cart and order', requirement: 'the checkout journey' };
  forgetChecks();
  const m = run(['--stories', 'DEMO-3,DEMO-4', '--lenses', 'design', '--no-fix', '--json'], {
    'pr-check-design': [{ result: { lens: 'design', score: 6, summary: 'two', coverage: [], findings: [named, journey] } }],
    'pr-check-defender': [{ result: { responses: [{ id: 'UI-1-1', position: 'concede', argument: 'true' }, { id: 'UI-1-2', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [{ result: { score: 6, lensScores: { design: 6 }, summary: 'two', rulings: [{ id: 'UI-1-1', ruling: 'upheld', severity: 'major', reason: 'conceded' }, { id: 'UI-1-2', ruling: 'upheld', severity: 'major', reason: 'conceded' }] } }],
  });
  assert.equal(m.status, 1, m.stderr.slice(-1500));
  const missRows = trackedStreamFiles(path.join(repo, '.factory/metrics'), 'council-findings.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))).filter((x) => x.kind === 'miss' && x.source === 'prCheck' && x.stage === 'architectureReview' && ['DEMO-3', 'DEMO-4'].includes(x.story) && ['UI-1-1', 'UI-1-2'].includes(x.finding));
  assert.deepEqual([...new Set(missRows.map((x) => `${x.finding} ${x.story}`))].sort(), ['UI-1-1 DEMO-4', 'UI-1-2 DEMO-3', 'UI-1-2 DEMO-4']);
});

test('the loop debates, fixes, commits and re-reviews with fresh critics until 10/10', () => {
  const head = sh('git', ['rev-parse', 'HEAD']).trim();
  const r = prCheck(['--json'], {
    'pr-check-acceptance': [
      { result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } },
      { result: { responses: [{ id: 'ACC-1-1', action: 'maintain', argument: 'the code has no expiry check' }] } },
      clean('acceptance'),
    ],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [
      { result: { responses: [{ id: 'ACC-1-1', position: 'rebut', argument: 'expiry is checked upstream', evidence: 'none' }] } },
      { result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'it is not' }] } },
    ],
    'pr-check-judge': [upheldRound, { result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } }],
    'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'the fixer has the context', guidance: [{ what: 'the coupon expiry check', where: 'src/Basket/Coupons.cs:1', do: 'change' }] } }],
  });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual([result.verdict, result.score, result.rounds, result.commits.length], ['PASS', 10, 2, 1]);
  assert.deepEqual(calls(), { 'pr-check-acceptance': 3, 'pr-check-flow': 2, 'pr-check-style': 2, 'pr-check-defender': 2, 'pr-check-judge': 2, 'pr-check-fixer': 1, 'stage-orchestrator': 1 }, 'the orchestrator decided once who fixes, and delegated to the fixer');
  // Council r1 (opus F2): the critics of the round after the fix check the fix against the guidance its writer had.
  const prompts = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');
  const guided = /worked to this guidance[\s\S]*change here: the coupon expiry check \(`src\/Basket\/Coupons\.cs:1`\)/;
  const section = (agent, n) => prompts.split(/^=== /m).find((p) => p.startsWith(`${agent} #${n}`)) ?? '';
  assert.match(section('pr-check-flow', 2), guided, 'round 2 critic');
  assert.doesNotMatch(section('pr-check-flow', 1), guided, 'round 1 had no writer yet');
  assert.match(sh('git', ['log', '-1', '--format=%s']), /DEMO-1: PR check round 1 fixes/);
  assert.notEqual(sh('git', ['rev-parse', 'HEAD^']).trim(), sh('git', ['rev-parse', 'HEAD']).trim());
  assert.equal(sh('git', ['rev-parse', 'HEAD^']).trim(), head);

  const debate = JSON.parse(fs.readFileSync(path.join(repo, '.factory/state/pr-check/DEMO-1/round-1/debate.json'), 'utf8'));
  assert.deepEqual(debate.findings[0].thread.map((t) => t.position ?? t.action), ['rebut', 'maintain', 'concede']);
  const report = fs.readFileSync(path.join(repo, result.report), 'utf8');
  assert.match(report, /# PR check: PASS 10\/10/);
  assert.match(report, /## Resolved during the loop\n\n- ACC-1-1/);
  const metrics = JSON.parse(spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'metrics', '--json'], { cwd: repo, encoding: 'utf8', env: { ...process.env, FACTORY_METRICS_SHARD: '1' } }).stdout);
  assert.equal(metrics.perfect, 1);
  const [first] = readChecks();
  assert.deepEqual(
    { ...first.upheld[0], detail: undefined },
    { id: 'ACC-1-1', lens: 'acceptance', severity: first.upheld[0].severity, title: expiredCoupon.title, detail: undefined, requirement: expiredCoupon.requirement ?? '', evidence: expiredCoupon.evidence ?? '', repeat: false },
  );
  assert.deepEqual(first.dismissed, []);
});

// Delivery fix mode (implement.prCheck.mode fix): the loop stops once nothing major or worse is upheld.
// Council r3 (T8, sol-01): the one pass decision, through real runs: no judge result, or the judge's 9.4 with no lens
// scores and nothing upheld, is neither PASS nor (with --until major) ACCEPTED.
// Council r2 (sol-07): the PR check keeps who fixes for the whole check, but every fix round gets guidance for its own
// findings: round 2's fix (a hand-rounded tax) does not get round 1's guidance (the coupon expiry check), and round 3's
// critics check that fix against what its writer had.
test('sol-07 r2: each PR check fix round gets its own guidance; the decision of who fixes is kept', () => {
  const tax = { severity: 'blocking', title: 'The tax is rounded by hand', detail: 'the rate is configured', evidence: 'src/Basket/Coupons.cs:1', requirement: 'AC 1', fix: 'use the configured tax rate' };
  const r = prCheck(['--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }, clean('acceptance')],
    'pr-check-flow': [clean('flow'), { result: { lens: 'flow', score: 6, summary: 'tax', coverage: [], findings: [tax] } }, clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }, { result: { responses: [{ id: 'FLOW-2-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound, { result: { score: 6, lensScores: { flow: 6 }, summary: 'tax', rulings: [{ id: 'FLOW-2-1', ruling: 'upheld', severity: 'blocking', reason: 'conceded', fix: 'use the configured tax rate' }] } }, { result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
    'pr-check-fixer': [{ writeFiles: { 'src/Basket/Coupons.cs': '// coupons and expiry\n' }, result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } }, { writeFiles: { 'src/Basket/Coupons.cs': '// coupons, expiry and tax\n' }, result: { fixed: ['FLOW-2-1'], notFixed: [], summary: 'tax from settings' } }],
    'stage-orchestrator': [
      { result: { decision: 'delegate', reason: 'the fixer has the context', guidance: [{ what: 'the coupon expiry check', where: 'src/Basket/Coupons.cs:1', do: 'change' }] } },
      { result: { guidance: [{ what: 'the configured tax rate', where: 'src/Basket/TaxOptions.cs:7', do: 'reuse' }] } },
    ],
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).rounds, 3);
  assert.equal(calls()['stage-orchestrator'], 2);
  const prompts = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');
  const section = (agent, n) => prompts.split(/^=== /m).find((x) => x.startsWith(`${agent} #${n}`)) ?? '';
  assert.match(section('pr-check-fixer', 1), /the coupon expiry check/);
  assert.match(section('pr-check-fixer', 2), /reuse: the configured tax rate \(`src\/Basket\/TaxOptions\.cs:7`\)/);
  assert.doesNotMatch(section('pr-check-fixer', 2), /the coupon expiry check/, 'no stale guidance');
  // Council r3 (T1): the guidance block itself (not the earlier findings' fix text), and none of round 1's.
  assert.match(section('pr-check-flow', 3), /worked to this guidance[\s\S]*reuse: the configured tax rate \(`src\/Basket\/TaxOptions\.cs:7`\)/, 'round 3 checks the round-2 fix against its own guidance');
  assert.doesNotMatch(section('pr-check-flow', 3), /the coupon expiry check/, 'not round 1\'s guidance');
});

// Four agent reports of one bug were set aside as follow-ups ("the change does not touch that code") and reached nobody.
const judgePrompt = () => fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8').split('=== pr-check-judge').at(-1);

test('every problem a reviewer sets aside is ruled on by the judge: fixed here, a follow-up, or a check by hand', () => {
  const rounds = path.join(repo, '.factory/metrics/council-rounds.jsonl');
  const recorded = fs.existsSync(rounds) ? fs.readFileSync(rounds, 'utf8') : null;
  fs.mkdirSync(path.dirname(rounds), { recursive: true });
  fs.appendFileSync(rounds, `${JSON.stringify({ ts: '2026-01-01T00:00:00.000Z', stage: 'pairUiVerify', story: 'DEMO-1', round: 1, pass: true, members: [], setAside: [{ title: 'Coupon box stays empty', reason: 'old code', member: 'opus' }] })}\n`);
  try {
    const aside = (followUps) => ({ result: { ...clean('flow').result, followUps } });
    const seen = [{ title: 'Printing a coupon', reason: 'needs a printer' }, 'Old totals round down'];
    const judged = (rulings) => ({ result: { score: 10, lensScores: {}, summary: 'ok', rulings } });
    const ids = () => [...fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8').matchAll(/"id": "(ASIDE-[0-9A-F]+)",\s+"title": "([^"]+)"/g)].map((m) => [m[2], m[1]]);
    const critics = { 'pr-check-acceptance': [clean('acceptance')], 'pr-check-flow': [aside(seen)], 'pr-check-style': [clean('style')] };
    // A first run only shows the ids the judge is given.
    const silent = JSON.parse(prCheck(['--no-fix', '--json'], { ...critics, 'pr-check-judge': [judged([])] }).stdout);
    const given = Object.fromEntries(ids());
    assert.deepEqual(Object.keys(given), ['Coupon box stays empty', 'Printing a coupon', 'Old totals round down'], 'what another stage set aside comes first');
    assert.notEqual(silent.verdict, 'PASS', 'an answer that leaves one without a ruling is no judging');
    assert.equal(calls()['pr-check-judge'], 2, 'and is asked for again');
    fs.writeFileSync(rounds, fs.readFileSync(rounds, 'utf8').split('\n').filter((l) => /"pairUiVerify"/.test(l)).join('\n') + '\n');
    forgetChecks();

    const rulings = [
      { id: given['Coupon box stays empty'], ruling: 'upheld', severity: 'major', reason: 'only this change fills the box', fix: 'fill it', resolves: 'code' },
      { id: given['Printing a coupon'], ruling: 'dismissed', reason: 'no printer', handCheck: 'Print a coupon in TEST and look at the total.' },
      { id: given['Old totals round down'], ruling: 'dismissed', reason: 'same on main', followUp: 'Round totals to the cent' },
    ];
    const out = JSON.parse(prCheck(['--no-fix', '--json'], { ...critics, 'pr-check-judge': [{ result: { ...judged(rulings).result, score: 8 } }] }).stdout);
    assert.notEqual(out.verdict, 'PASS');
    assert.deepEqual(out.upheldFindings.map((f) => [f.title, f.severity, f.resolves]), [['Coupon box stays empty', 'major', 'code']]);
    assert.deepEqual(out.followUps.map((u) => u.title), ['Round totals to the cent']);
    assert.deepEqual(out.handChecks, ['Print a coupon in TEST and look at the total.']);

    // What was dismissed is settled; the upheld problem is asked again until a judge finds it fixed.
    const fixed = { id: given['Coupon box stays empty'], ruling: 'dismissed', reason: 'fixed: the box fills' };
    const next = JSON.parse(prCheck(['--no-fix', '--json'], { ...critics, 'pr-check-judge': [judged([fixed])] }).stdout);
    assert.deepEqual(ids().map(([title]) => title), ['Coupon box stays empty']);
    assert.equal(next.verdict, 'PASS');
    // The judge sees the checks the PR lists already, so it adds only what is new.
    assert.match(judgePrompt(), /## Checks by hand already listed[^]*\n- \[ \] Print a coupon in TEST and look at the total\./);
    assert.match(judgePrompt(), /\*\*dismissed\*\* with `handCheck`[^\n]*passing cases[^\n]*none of them reached[^]*## Checks by hand already listed[^]*no passing case/, 'and only for what the tests did not reach');
    assert.deepEqual([next.followUps, next.handChecks], [[], []]);
    // The PR is written from every check of the run, so what the first check left to people is still on it.
    const left = leftToPeople({ root: repo, stateDir: '.factory/state', metricsDir: '.factory/metrics' }, ['DEMO-1']);
    assert.deepEqual([left.followUps.map((u) => u.title), left.handChecks], [['Round totals to the cent'], ['Print a coupon in TEST and look at the total.']]);
  } finally {
    if (recorded === null) fs.rmSync(rounds);
    else fs.writeFileSync(rounds, recorded);
  }
});

// A CI fixing round's check runs after the PR opened: what it leaves to people must reach the open PR.
test('a check pushed to an open PR writes what it leaves to people into the PR\'s body', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-'));
  const [prFile, sent, commentFile] = ['pr.json', 'body.md', 'comment.md'].map((f) => path.join(bin, f));
  fs.writeFileSync(prFile, JSON.stringify({ number: 7, url: 'https://github.com/acme/shop/pull/7', title: 'DEMO-1', body: 'Implements DEMO-1.\n\n<!-- check-by-hand:start -->\n## Check by hand\n\n- [x] Scan one in PROD\n<!-- check-by-hand:end -->', state: 'OPEN', isDraft: true, headRefName: 'feature/DEMO-1', baseRefName: 'main', headRefOid: sh('git', ['rev-parse', 'HEAD']).trim(), labels: [], author: { login: 'me' }, isCrossRepository: false }));
  const gh = `#!${process.execPath}
const fs = require('fs');
const a = process.argv.slice(2);
if (a[0] === 'pr' && a[1] === 'view') {
  const pr = JSON.parse(fs.readFileSync(${JSON.stringify(prFile)}, 'utf8'));
  if (fs.existsSync(${JSON.stringify(sent)})) pr.body = fs.readFileSync(${JSON.stringify(sent)}, 'utf8');
  console.log(JSON.stringify(pr));
} else if (a[0] === 'pr' && a[1] === 'edit') fs.writeFileSync(${JSON.stringify(sent)}, fs.readFileSync(0, 'utf8'));
else if (a[0] === 'issue' && a[1] === 'list') console.log(JSON.stringify([{ number: 12, title: 'DEMO-1: Coupon', url: 'https://github.com/acme/shop/issues/12' }]));
else if (a[0] === 'issue' && a[1] === 'view') console.log(JSON.stringify({ number: 12, comments: fs.existsSync(${JSON.stringify(commentFile)}) ? [{ databaseId: 5, body: fs.readFileSync(${JSON.stringify(commentFile)}, 'utf8') }] : [] }));
else if (a[0] === 'api' && a.includes('PATCH')) fs.writeFileSync(${JSON.stringify(commentFile)}, JSON.parse(fs.readFileSync(0, 'utf8')).body);
else console.log('[]');
`;
  fs.writeFileSync(path.join(bin, 'gh'), gh, { mode: 0o755 });
  sh('git', ['remote', 'add', 'origin', 'https://github.com/acme/shop.git']);
  try {
    const flow = { result: { ...clean('flow').result, findings: [{ severity: 'minor', title: 'Totals round down', evidence: 'src/Basket/Coupons.cs:1' }] } };
    const ruling = { id: 'FLOW-1-1', ruling: 'dismissed', reason: 'same on main', followUp: 'Round totals to the cent', handCheck: 'Print one in TEST' };
    const r = prCheck(['--no-fix', '--push', '--pr', '7', '--json'], { 'pr-check-acceptance': [clean('acceptance')], 'pr-check-flow': [flow], 'pr-check-style': [clean('style')], 'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [ruling] } }] }, { PATH: `${bin}:${process.env.PATH}` });
    assert.ok(fs.existsSync(sent), r.stderr.slice(-1500));
    assert.match(fs.readFileSync(sent, 'utf8'), /^Implements DEMO-1\.[^]*- \[x\] Scan one in PROD\n- \[ \] [^]*Print one in TEST[^]*- Round totals to the cent/);
    assert.match(judgePrompt(), /already listed[^]*\n- \[x\] Scan one in PROD/, 'what a person ticked on the open PR too');
    // The next check corrects its own line, on the PR and on the ticket.
    fs.writeFileSync(commentFile, '## Ready for review\n\n### Check by hand\n\n- [ ] Print one in TEST\n\n<!-- pipeline-board:{"seq":1} -->\n');
    const next = (...handChecks) => prCheck(['--no-fix', '--push', '--pr', '7', '--json'], { ...others, 'pr-check-flow': [clean('flow')], 'pr-check-judge': [{ result: { ...passes.result, handChecks } }] }, { PATH: `${bin}:${process.env.PATH}` });
    next();
    const [, id] = /"id": "(HAND-[0-9A-F]{8})",\s+"check": "[^"]*Print one in TEST/.exec(judgePrompt()) ?? [];
    assert.ok(id, 'the judge rules on the line the factory wrote');
    assert.doesNotMatch(judgePrompt(), /"check": "Scan one/, 'and on none a person ticked');
    assert.match(judgePrompt(), /## Checks by hand the factory listed\n[^]*`shown`[^]*"handChecks": \[\{"id": "<HAND-/);
    const said = next({ id, now: 'smaller', what: 'Print one', case: seedVerifiedCase(repo, DEMO).id }).stderr;
    for (const file of [sent, commentFile]) assert.match(fs.readFileSync(file, 'utf8'), /\n- \[ \] Print one\n/, said.slice(-1500));
  } finally {
    sh('git', ['remote', 'remove', 'origin']);
    sh('git', ['clean', '-qfd', 'e2e', '.factory/plans']);
  }
});

test('a real PR check run passes only on a valid judged score: no judge result fails, and 9.4 with no lens scores fails, also with --until major', () => {
  const critics = { 'pr-check-acceptance': [clean('acceptance')], 'pr-check-flow': [clean('flow')], 'pr-check-style': [clean('style')] };
  const unjudged = prCheck(['--no-fix', '--json'], { ...critics, 'pr-check-judge': [{ result: null }] });
  const a = JSON.parse(unjudged.stdout);
  assert.equal(unjudged.status, 1, unjudged.stderr.slice(-1500));
  assert.notEqual(a.verdict, 'PASS');
  // Council r4 (sol-01): an out-of-range score is asked for again, and a round still without a valid one is unjudged.
  const eleven = prCheck(['--no-fix', '--json'], { ...critics, 'pr-check-judge': [{ result: { score: 11, lensScores: {}, summary: 'perfect', rulings: [] } }] });
  assert.equal(eleven.status, 1, eleven.stderr.slice(-1500));
  assert.notEqual(JSON.parse(eleven.stdout).verdict, 'PASS');
  assert.ok(calls()['pr-check-judge'] > 1, 'the judge was asked again for a valid score');
  const judge94 = { 'pr-check-judge': [{ result: { score: 9.4, lensScores: {}, summary: 'close', rulings: [] } }] };
  const low = prCheck(['--no-fix', '--json'], { ...critics, ...judge94 });
  const b = JSON.parse(low.stdout);
  assert.deepEqual([low.status, b.verdict, b.score], [1, 'FAIL', 9.4], low.stderr.slice(-1500));
  // With fixing on (ACCEPTED is decided only then) and one round: nothing to defer, so the configured score applies.
  const until = prCheck(['--json', '--until', 'major', '--max-rounds', '1'], { ...critics, ...judge94 });
  const c = JSON.parse(until.stdout);
  assert.equal(until.status, 1, until.stderr.slice(-1500));
  assert.ok(!['PASS', 'ACCEPTED'].includes(c.verdict), c.verdict);
});

test('--until major: a round that upholds only a minor finding ends ACCEPTED without a fix; a major one is fixed first', () => {
  const minorRound = { result: { score: 9, lensScores: { acceptance: 9 }, summary: 'nit', rulings: [{ id: 'ACC-1-1', ruling: 'upheld', severity: 'minor', reason: 'conceded', fix: 'rename' }] } };
  const minorOnly = prCheck(['--json', '--until', 'major'], {
    'pr-check-acceptance': [
      { result: { lens: 'acceptance', score: 9, summary: 'nit', coverage: rowsMet, findings: [{ ...expiredCoupon, severity: 'minor', requirement: 'naming', title: 'Coupon class name is imprecise' }] } },
      { result: { responses: [{ id: 'ACC-1-1', action: 'maintain', argument: 'still' }] } },
    ],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'yes' }] } }],
    'pr-check-judge': [minorRound],
  });
  assert.equal(minorOnly.status, 0, minorOnly.stderr);
  const accepted = JSON.parse(minorOnly.stdout);
  assert.deepEqual([accepted.verdict, accepted.rounds, accepted.commits.length, accepted.openFindings.map((f) => f.severity)], ['ACCEPTED', 1, 0, ['minor']]);
  assert.equal(calls()['pr-check-fixer'] ?? 0, 0);

  const major = prCheck(['--json', '--until', 'major'], {
    'pr-check-acceptance': [
      { result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } },
      { result: { responses: [{ id: 'ACC-1-1', action: 'maintain', argument: 'no expiry check' }] } },
      clean('acceptance'),
    ],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'it is not' }] } }],
    'pr-check-judge': [upheldRound, { result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons2.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } }],
  });
  assert.equal(major.status, 0, major.stderr);
  const fixed = JSON.parse(major.stdout);
  assert.deepEqual([fixed.verdict, fixed.rounds, fixed.commits.length], ['PASS', 2, 1]);
});

// Dogfood C2: the delivery fix mode re-critiqued from scratch, the new critics missed the report round's
// blocking finding, and the loop passed 10/10 without fixing it. --fix-first starts with that round's findings.
test('--fix-first: the fixer works on the report round\'s upheld findings before any new critique', () => {
  const seed = path.join(repo, '..', `${path.basename(repo)}-report.json`);
  fs.writeFileSync(seed, JSON.stringify({ verdict: 'FAIL', score: 6, lensScores: { flow: 6 }, upheldFindings: [{ id: 'FLOW-1-1', lens: 'flow', severity: 'blocking', title: 'Retry returns 200', detail: 'd', fix: 'check existence first' }] }));
  const r = prCheck(['--json', '--until', 'major', '--fix-first', seed], {
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons3.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'existence first' } }],
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'fixed', rulings: [] } }],
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds, out.commits.length], ['PASS', 2, 1]);
  assert.deepEqual(calls()['pr-check-fixer'], 1);
  assert.deepEqual(calls()['pr-check-judge'], 1, 'one critique, after the fix');
  assert.match(r.stderr, /round 1 \(fix\)/);
  const seeded = readChecks().filter((c) => c.seeded);
  assert.equal(seeded.at(-1).fix.commit != null, true, 'the seeded fix round is recorded with its commit');
});

// Council C7 (Opus 1): the CI gate's fix round on #120 escalated and left no PR check record, so the gate kept reading
// the last 10/10. A seeded fix round that escalates is recorded with the seed's score.
test('--fix-first: a fix round that escalates is recorded in pr-checks with the seed\'s score and the fixer\'s notes', () => {
  const seed = path.join(repo, '..', `${path.basename(repo)}-ci-seed.json`);
  fs.writeFileSync(seed, JSON.stringify({ score: 6, lensScores: {}, upheldFindings: [{ id: 'CI-FLAKY-1', lens: 'flow', severity: 'major', title: 'A test passes only on a retry in CI: TC-06', detail: 'd', fix: 'first attempt' }] }));
  const before = readChecks().length;
  const r = prCheck(['--json', '--until', 'major', '--max-rounds', '1', '--fix-first', seed], {
    'pr-check-fixer': [{ result: { fixed: [], notFixed: [{ id: 'CI-FLAKY-1', reason: 'Headers are read-only: options (a) NotFoundPage (b) drop StreamRendering' }], summary: 'needs a decision' } }],
  });
  const out = JSON.parse(r.stdout);
  assert.equal(out.verdict, 'ESCALATED');
  const recs = readChecks().slice(before);
  assert.equal(recs.length, 1);
  assert.deepEqual([recs[0].seeded, recs[0].escalated, recs[0].score], [true, true, 6]);
  assert.match(recs[0].fix.notFixed[0].reason, /options \(a\) NotFoundPage/);
  assert.equal(calls()['pr-check-judge'] ?? 0, 0);
});

// Council C5: a fix that only corrects the story's notes has no commit; the harness writes the fixer's corrected bullet
// and the next round runs on the corrected story.
test('a notes-only fix: the harness writes the corrected bullet, and the next round reads it', () => {
  const storyFile = path.join(repo, '.factory/state/board/DEMO-1/story.md');
  const before = fs.readFileSync(storyFile, 'utf8');
  fs.writeFileSync(storyFile, `${before.trimEnd()}\n\n## Implementation Notes\n\n* **Deviations:** expired coupons are accepted for a day.\n`);
  const seed = path.join(repo, '..', `${path.basename(repo)}-notes.json`);
  fs.writeFileSync(seed, JSON.stringify({ verdict: 'FAIL', score: 9, lensScores: {}, upheldFindings: [{ id: 'ACC-9-1', lens: 'acceptance', severity: 'minor', title: 'Notes say expired coupons are accepted', detail: 'the code rejects them' }] }));
  const r = prCheck(['--json', '--until', 'minor', '--fix-first', seed], {
    'pr-check-fixer': [{ result: { fixed: ['ACC-9-1'], notFixed: [], notes: [{ field: 'Deviations', text: 'none: expired coupons are rejected.' }], summary: 'notes only' } }],
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
  });
  const story = fs.readFileSync(storyFile, 'utf8');
  fs.writeFileSync(storyFile, before);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds, out.commits.length], ['PASS', 2, 0]);
  assert.match(story, /^\* \*\*Deviations:\*\* none: expired coupons are rejected\.$/m);
  assert.doesNotMatch(story, /accepted for a day/);
});

test('corrected notes are a fix in a whole check of a delivered PR too: the next round reads them, and they stay only when it accepts', () => {
  const storyFile = path.join(repo, '.factory/state/board/DEMO-1/story.md');
  const before = fs.readFileSync(storyFile, 'utf8');
  const wrong = `${before.trimEnd()}\n\n## Implementation Notes\n\n* **Deviations:** expired coupons are accepted for a day.\n`;
  const finds = flowFinds({ ...slowList, title: 'The notes say expired coupons are accepted' });
  try {
    for (const [verdict, flow, judge] of [['PASS', [finds, clean('flow')], [upholds(), passes]], ['ESCALATED', [finds], [upholds()]]]) {
      fs.writeFileSync(storyFile, wrong);
      const r = firstCheck(['--json', '--until', 'major', '--max-rounds', '2', '--accepted-only', '--debate-turns', '0'], { ...others, 'pr-check-flow': flow, 'pr-check-judge': judge, 'pr-check-fixer': [{ result: { fixed: ['FLOW-1-1'], notFixed: [], notes: [{ field: 'Deviations', text: 'none.' }], summary: 'notes only' } }] });
      const out = JSON.parse(r.stdout);
      assert.deepEqual([out.verdict, out.rounds], [verdict, 2], r.stderr.slice(-800));
      assert.match(r.stderr, /Implementation Notes updated[^]*round 2: /);
      const story = fs.readFileSync(storyFile, 'utf8');
      if (verdict === 'PASS') assert.match(story, /^\* \*\*Deviations:\*\* none\.$/m);
      else assert.equal(story, wrong);
    }
  } finally {
    fs.writeFileSync(storyFile, before);
  }
});

// Council C6: a ticket line the critic rates partial, which the ticket's owner must settle, ends the check QUESTION:
// never PASS, never a follow-up, never "resolved".
test('an owner question ends the check QUESTION with the question in the result and the report', () => {
  const partial = { result: { lens: 'acceptance', score: 8, summary: 's', coverage: [{ ref: 'Expected: lands on the home page', status: 'partial', evidence: '/ is a 404 in Production' }], findings: [{ ...expiredCoupon, severity: 'major', title: 'No home page after sign-in' }] } };
  const r = prCheck(['--json', '--until', 'major'], {
    'pr-check-acceptance': [partial, { result: { responses: [{ id: 'ACC-1-1', action: 'maintain', argument: 'still partial' }] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'rebut', argument: 'the ticket asks for a page Production does not have' }] } }],
    'pr-check-judge': [{ result: { score: 10, lensScores: { acceptance: 10 }, summary: 's', rulings: [{ id: 'ACC-1-1', ruling: 'dismissed', questionKind: 'impossible', reason: 'the ticket contradicts the app', question: 'Which page should sign-in land on in Production?' }] } }],
  });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.verdict, 'QUESTION');
  assert.ok(out.score < 10);
  assert.deepEqual(out.questions.map((q) => q.question), ['Which page should sign-in land on in Production?']);
  assert.deepEqual(out.followUps, []);
  assert.ok(!out.resolvedFindings.some((f) => f.id === 'ACC-1-1'));
  assert.match(fs.readFileSync(path.join(repo, out.report), 'utf8'), /## Needs an owner decision/);
  assert.equal(calls()['pr-check-fixer'] ?? 0, 0, 'the fixer cannot answer an owner question');
  assert.deepEqual(readChecks().at(-1).questions.map((q) => q.id), ['ACC-1-1']);
  // Council r4 (sol-24): a round that ends in an owner question is recorded as not passed, in both round streams.
  const rounds = trackedStreamFiles(path.join(repo, '.factory/metrics'), 'council-rounds.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  assert.deepEqual([readChecks().at(-1).pass, rounds.filter((x) => x.stage === 'prCheck').sort((x, y) => String(x.ts).localeCompare(String(y.ts))).at(-1).pass], [false, false]);
});

// Council C7 (Sol 1): the backstop for open acceptance lines was lens-wide, so one unrelated minor acceptance finding
// suppressed it: AC 2 unmet, its major finding dismissed as out of scope with no question, a minor label finding upheld,
// and the check ended ACCEPTED 9/10 with exit 0. Reproduced exactly as the reviewer ran it, through the CLI.
const AC1 = rowsMet[0].ref;
const AC2 = rowsMet[1].ref;
const ac2Major = { severity: 'major', title: 'Expired coupon is accepted', detail: 'POST /coupons with an expired code answers 200', evidence: 'src/Basket/Coupons.cs:1', requirement: AC2, fix: 'reject expired coupons with 400' };
const ac1Label = { severity: 'minor', title: 'Test case label is imprecise', detail: 'The case for the 10% discount is labelled "coupon works"', evidence: 'e2e/coupons.spec.ts:3', requirement: AC1, fix: 'rename the case' };
const solJudge = { result: { score: 9, lensScores: { acceptance: 9 }, summary: 'only a label nit', rulings: [{ id: 'ACC-1-1', ruling: 'dismissed', reason: 'out of scope for this PR' }, { id: 'ACC-1-2', ruling: 'upheld', severity: 'minor', reason: 'label is imprecise', fix: 'rename' }] } };
const lastCoverage = (out) => {
  const file = path.join(repo, path.dirname(out.report), `round-${out.rounds}`, 'coverage.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).acceptance?.coverage ?? [] : null;
};

test('Sol C7 reproduction: an unmet line whose finding is dismissed is not covered by an unrelated upheld minor', () => {
  const r = prCheck(['--until', 'major', '--debate-turns', '0', '--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 7, summary: 'AC 2 unmet', coverage: rowsAc2Unmet, findings: [ac2Major, ac1Label] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [solJudge],
    'pr-check-fixer': [{ result: { fixed: [], notFixed: ['acceptance-criterion-C1-1-2', 'ACC-1-2'], summary: 'cannot without a decision' } }],
  });
  const out = JSON.parse(r.stdout);
  assert.notEqual(r.status, 0, 'the check must not exit 0');
  assert.deepEqual([out.verdict, out.rounds], ['ESCALATED', 1]);
  assert.ok(out.score <= 8, `score ${out.score}`);
  const ac2 = out.openFindings.find((f) => f.id === 'acceptance-criterion-C1-1-2');
  assert.ok(ac2, JSON.stringify(out.openFindings));
  assert.equal(ac2.severity, 'major');
  assert.match(ac2.title, /^Criterion not met: AC 2: an expired coupon is rejected with 400/);
  assert.equal(calls()['pr-check-fixer'], 1, 'the fixer is asked to meet the line');
});

// Every way the check can end, for features and bugs, report and fix modes: none ends PASS or ACCEPTED while the
// acceptance critic still rates a ticket line open in the round the check ends on.
test('no outcome path ends PASS or ACCEPTED with an open acceptance or Expected line', () => {
  const bugRows = [{ ref: 'Expected: a valid coupon gives 10% off', status: 'met', evidence: 'a' }, { ref: 'Expected: an expired coupon is rejected with 400', status: 'unmet', evidence: 'b' }];
  const acc = (coverage, findings, score = 7) => ({ result: { lens: 'acceptance', score, summary: 's', coverage, findings } });
  const judgeOf = (rulings, score = 10) => ({ result: { score, lensScores: {}, summary: 's', rulings } });
  const passRound = judgeOf([]);
  const scenarios = [
    { name: 'dismissed unmet line + unrelated upheld minor (Sol)', critic: acc(rowsAc2Unmet, [ac2Major, ac1Label]), judge: solJudge },
    { name: 'the same on a bug ticket (Expected lines)', critic: acc(bugRows, [{ ...ac2Major, requirement: bugRows[1].ref }, { ...ac1Label, requirement: bugRows[0].ref }]), judge: solJudge },
    { name: 'unmet line dismissed as a follow-up + unrelated upheld minor', critic: acc(rowsAc2Unmet, [ac2Major, ac1Label]), judge: judgeOf([{ id: 'ACC-1-1', ruling: 'dismissed', reason: 'later', followUp: 'Expiry handling' }, { id: 'ACC-1-2', ruling: 'upheld', severity: 'minor', reason: 'r' }], 9) },
    { name: 'owner question on AC 1 + a separate unmet AC 2 with no finding', critic: acc([{ ...rowsMet[0], status: 'partial' }, rowsAc2Unmet[1]], [{ ...ac1Label, severity: 'major', title: 'Discount is 10% of the net, ticket says gross' }]), judge: judgeOf([{ id: 'ACC-1-1', ruling: 'dismissed', questionKind: 'ambiguous', reason: 'ticket contradicts the app', question: 'Gross or net?' }], 9), question: true },
    { name: 'the finding on the unmet line downgraded to minor', critic: acc(rowsAc2Unmet, [ac2Major]), judge: judgeOf([{ id: 'ACC-1-1', ruling: 'upheld', severity: 'minor', reason: 'small' }], 9) },
    { name: 'an unmet line with no finding at all and a 10 from the judge', critic: acc(rowsAc2Unmet, [], 10), judge: passRound },
    { name: 'a partial line the judge never mentions', critic: acc([rowsMet[0], { ...rowsMet[1], status: 'partial' }], [], 10), judge: passRound },
    { name: 'an unverifiable line', critic: acc([rowsMet[0], { ...rowsMet[1], status: 'unverifiable' }], [], 10), judge: passRound },
    { name: 'the critic rated no ticket line', critic: acc([], [], 10), judge: passRound },
  ];
  const modes = [
    { name: 'report (--no-fix)', args: ['--no-fix'] },
    { name: 'fix until major (features)', args: ['--until', 'major'] },
    { name: 'fix until blocking', args: ['--until', 'blocking'] },
    { name: 'fix to 10', args: [] },
  ];
  const rows = [];
  for (const s of scenarios) {
    for (const m of modes) {
      for (const fixer of ['cannot', 'meets the line']) {
        if (m.args[0] === '--no-fix' && fixer !== 'cannot') continue;
        // The fixer either cannot meet the line (the check escalates), or meets it: the next round's critic rates
        // every line met and the judge awards 10 (only then may the check pass).
        forgetChecks();
        const r = prCheck([...m.args, '--debate-turns', '0', '--max-rounds', '3', '--json'], {
          'pr-check-acceptance': fixer === 'cannot' ? [s.critic] : [s.critic, clean('acceptance')],
          'pr-check-flow': [clean('flow')],
          'pr-check-style': [clean('style')],
          'pr-check-judge': fixer === 'cannot' ? [s.judge] : [s.judge, passRound],
          'pr-check-fixer': [fixer === 'cannot' ? { result: { fixed: [], notFixed: ['all'], summary: 'needs a decision' } } : { writeImpl: `src/Basket/Fix${rows.length}.cs`, result: { fixed: ['all'], notFixed: [], summary: 'met' } }],
        });
        const out = JSON.parse(r.stdout);
        const cov = lastCoverage(out);
        const open = (cov ?? []).filter((c) => c.status !== 'met');
        rows.push({ scenario: s.name, mode: m.name, fixer, verdict: out.verdict, score: out.score, exit: r.status });
        const label = `${s.name} / ${m.name} / fixer ${fixer}: ${out.verdict} ${out.score} exit ${r.status}`;
        if (['PASS', 'ACCEPTED'].includes(out.verdict)) {
          assert.ok(cov && cov.length && !open.length, `${label} ended ${out.verdict} with open lines ${JSON.stringify(open)}`);
          assert.equal(fixer, 'meets the line', label);
        } else {
          assert.notEqual(r.status, 0, label);
        }
        if (s.question && fixer === 'cannot') assert.ok(['QUESTION', 'ESCALATED', 'FAIL'].includes(out.verdict), label);
        if (s.question && m.args[0] === '--no-fix') assert.equal(out.verdict, 'QUESTION', label);
      }
    }
  }
  assert.equal(rows.length, 63, `${rows.length} paths`);
  assert.ok(rows.some((x) => x.verdict === 'PASS'), 'the passing path is exercised');
  assert.ok(rows.some((x) => x.verdict === 'QUESTION') && rows.some((x) => x.verdict === 'ESCALATED') && rows.some((x) => x.verdict === 'FAIL'));
});

test('--fix-lenses video: a minor video finding is fixed, not accepted', () => {
  const minorVideo = { result: { score: 9, lensScores: { acceptance: 9 }, summary: 'video', rulings: [{ id: 'ACC-1-1', ruling: 'upheld', severity: 'minor', reason: 'r', fix: 'show it' }] } };
  const r = prCheck(['--json', '--until', 'major', '--fix-lenses', 'acceptance'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 9, summary: 's', coverage: rowsMet, findings: [{ ...expiredCoupon, severity: 'minor', requirement: 'naming', title: 'Coupon class name is imprecise' }] } }, { result: { responses: [{ id: 'ACC-1-1', action: 'maintain', argument: 'a' }] } }, clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'yes' }] } }],
    'pr-check-judge': [minorVideo, { result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons4.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'shown' } }],
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds, out.commits.length], ['PASS', 2, 1]);
});

test('the loop escalates when the fixer cannot fix the upheld findings', () => {
  const r = prCheck(['--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound],
    'pr-check-fixer': [{ result: { fixed: [], notFixed: [{ id: 'ACC-1-1', reason: 'needs a product decision' }], summary: 'blocked' } }],
  });
  assert.equal(r.status, 1, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual([result.verdict, result.rounds], ['ESCALATED', 1]);
  assert.match(fs.readFileSync(path.join(repo, '.factory/state/escalations/DEMO-1-pr-check.md'), 'utf8'), /ACC-1-1/);
});

// Council r4 (sol-29): a finding upheld in two rounds of one check is one escaped defect, not two misses.
test('a finding upheld again in the next round of the same check is recorded as one miss', () => {
  const stream = (name) => trackedStreamFiles(path.join(repo, '.factory/metrics'), name).filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  const misses = () => stream('council-findings.jsonl').filter((x) => x.kind === 'miss' && x.source === 'prCheck' && x.finding === 'ACC-1-1');
  // Its own passed council for DEMO-1, so the test stands alone (council r5, T15).
  fs.mkdirSync(path.join(repo, '.factory/metrics'), { recursive: true });
  fs.appendFileSync(path.join(repo, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: '2026-01-02T00:00:00.000Z', stage: 'architectureReview', story: 'DEMO-1', round: 1, pass: true, members: [{ name: 'verifier', entry: 'sonnet', lens: 'all' }] })}\n`);
  const before = misses().length;
  const r = prCheck(['--json', '--max-rounds', '2'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }, { result: { lens: 'acceptance', score: 6, summary: 'AC 2 still', coverage: rowsAc2Unmet, findings: [{ ...expiredCoupon, id: 'ACC-1-1' }] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Miss.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'tried' } }],
  });
  const result = JSON.parse(r.stdout);
  assert.deepEqual([result.rounds, calls()['pr-check-judge']], [2, 2], r.stderr.slice(-1500));
  const added = misses().slice(before);
  assert.ok(added.length > 0, 'the finding is an escaped defect of the passed councils');
  assert.equal(new Set(added.map((x) => `${x.stage}|${x.seat}`)).size, added.length, JSON.stringify(added));
});

// Stop-hook flow: the check waits in the background for feature verification, then hands its findings back to the agent.
const env = () => {
  const e = { ...process.env, PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main' };
  delete e.PIPELINE_CHILD;
  delete e.PIPELINE_DISABLE;
  delete e.PR_CHECK_SKIP;
  return e;
};
const hook = (args, payload = {}) => {
  const r = spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'hook', ...args], { cwd: repo, encoding: 'utf8', input: JSON.stringify(payload), env: env() });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const stop = (payload) => {
  const out = hook(['stop'], payload);
  return out ? JSON.parse(out) : null;
};
const stateFile = () => path.join(repo, '.factory/state/stories/DEMO-1.json');
const stateOf = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
const setState = (patch) => {
  const s = fs.existsSync(stateFile()) ? stateOf() : { story: 'DEMO-1' };
  for (const [k, v] of Object.entries(patch)) s[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...s[k], ...v } : v;
  fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2));
};
const implHash = () => {
  const code = "import { loadConfig } from './scripts/pipeline/lib/config.mjs'; import { implChanges } from './scripts/pipeline/lib/git.mjs'; console.log(implChanges(loadConfig('pr-check')).hash);";
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: repo, encoding: 'utf8', env: env() }).stdout.trim();
};
const waitFor = async (predicate, timeoutMs = 120_000) => {
  for (const start = Date.now(); Date.now() - start < timeoutMs; ) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out; state: ${JSON.stringify(stateOf().prCheck)}`);
};
// Approve the code now on disk, as the review stage does, with feature verification in the given state.
const approve = (automation) => {
  const hash = implHash();
  setState({ done: new Date().toISOString(), review: { lastVerdict: 'APPROVED', approvedHash: hash }, automation: automation(hash) });
  return hash;
};

test('Stop hook: waits for feature verification to verify the tests, checks in the background, then blocks the agent with the findings', async () => {
  const config = JSON.parse(fs.readFileSync(path.join(repo, 'scripts/pr-check/config.json'), 'utf8'));
  config.prCheck.hook.pollSec = 0.2;
  write('scripts/pr-check/config.json', JSON.stringify(config, null, 2));
  write('.factory/state/active-story', 'DEMO-1\n');
  fs.writeFileSync(scriptFile, JSON.stringify({
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound],
  }));
  for (const suffix of ['.calls.json', '.prompts.log']) fs.rmSync(scriptFile + suffix, { force: true });
  hook(['story-start', 'DEMO-1']);
  write('src/Basket/Coupons.cs', '// coupons v3, uncommitted\n');

  assert.equal(stop(), null, 'no check until the review approves the code on disk');
  const hash = approve(() => ({ status: 'running', verifiedHash: null }));
  assert.equal(stop({ hook_event_name: 'SubagentStop', agent_type: 'Explore' }), null, 'only code agents trigger it');
  assert.match(stop().systemMessage, /DEMO-1 will be checked against its story in the background once feature verification has verified the tests/);
  assert.deepEqual([stateOf().prCheck.status, stateOf().prCheck.hash], ['waiting', hash]);
  assert.equal(stop(), null, 'one waiter per implementation');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(fs.existsSync(`${scriptFile}.calls.json`), false, 'no agent runs while feature verification is still working');

  setState({ automation: { status: 'verified', verifiedHash: hash } });
  await waitFor(() => stateOf().prCheck.status === 'done');
  assert.deepEqual(calls()['pr-check-fixer'], undefined, 'report only: the agent is the fixer');
  const first = stop();
  assert.equal(first.decision, 'block');
  assert.match(first.reason, /PR check of DEMO-1 scored 6\/10[\s\S]*1\. \[blocking\] ACC-1-1 \(acceptance\) Expired coupon is accepted[\s\S]*Fix them, then finish your turn/);
  assert.match(stop().reason, /still open and nothing has changed/);
  assert.match(stop({ stop_hook_active: true }).systemMessage, /still has 1 open finding/);
  assert.equal(stop(), null);
  assert.match(hook(['session-start']), /PR check for DEMO-1: FAIL 6\/10[\s\S]*ACC-1-1/);
  const record = readChecks().at(-1);
  assert.deepEqual([record.target, record.round, record.upheld.map((u) => u.id)], ['DEMO-1', 1, ['ACC-1-1']], 'hook runs feed the lessons like any other check');

  // The agent fixes the finding; once review and feature verification pass the new code, the check runs again and passes.
  write('src/Basket/Coupons.cs', '// coupons v4, rejects expired coupons\n');
  fs.writeFileSync(scriptFile, JSON.stringify({
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
  }));
  approve((h) => ({ status: 'verified', verifiedHash: h }));
  assert.match(stop().systemMessage, /checked against its story in the background/);
  await waitFor(() => stateOf().prCheck.status === 'done');
  assert.match(stop().systemMessage, /DEMO-1 scored 10\/10 against its story/);
  assert.equal(stop(), null);
  assert.equal(stateOf().prCheck.runs, 0, 'a pass resets the run count');
});

test('Stop hook: escalates instead of checking again once the run limit is reached', () => {
  write('src/Basket/Coupons.cs', '// coupons v5\n');
  approve((h) => ({ status: 'verified', verifiedHash: h }));
  setState({ prCheck: { status: 'done', hash: 'older', verdict: 'FAIL', score: 6, runs: 3, openFindings: [{ id: 'ACC-1-1', lens: 'acceptance', severity: 'blocking', title: 'x' }], report: 'r.md' } });
  const skipped = spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'hook', 'stop'], { cwd: repo, encoding: 'utf8', input: '{}', env: { ...env(), PR_CHECK_SKIP: '1' } });
  assert.equal(skipped.stdout, '', 'PR_CHECK_SKIP=1 turns the hook off');
  assert.match(stop().systemMessage, /still failed after 3 checks\. A human needs to decide/);
  assert.match(fs.readFileSync(path.join(repo, '.factory/state/escalations/DEMO-1-pr-check.md'), 'utf8'), /still failing after 3 PR checks/);
  assert.equal(stateOf().prCheck.status, 'escalated');
  assert.equal(stop(), null);
});
test('a manual check killed during a fix resumes from that fix, not from the start', async () => {
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'DEMO-1: coupons v6']);
  const progress = () => JSON.parse(fs.readFileSync(path.join(repo, '.factory/state/pr-check/DEMO-1/progress.json'), 'utf8'));
  const r = prCheck(['--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }, clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound, { result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
    'pr-check-fixer': [
      { writeImpl: 'src/Basket/Coupons.cs', killPidIn: '.factory/state/pr-check/DEMO-1/progress.json' },
      { writeImpl: 'src/Basket/Coupons.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } },
    ],
  });
  assert.equal(r.signal, 'SIGKILL');
  assert.deepEqual([progress().finishedAt, progress().loop.round, progress().loop.phase], [null, 1, 'fix']);
  // Council r3 (T9): the check run's id is kept through the resume, so round 2's records join round 1's.
  const checkRun = progress().loop.checkRun;
  assert.ok(checkRun, 'the progress names its check run');
  assert.match(hook(['session-start']), /PR check DEMO-1 \(DEMO-1\) was interrupted at round 1/);

  const resumed = spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'resume'], { cwd: repo, encoding: 'utf8', env: env() });
  assert.match(resumed.stdout, /DEMO-1: resumed the interrupted PR check from round 1 \(fix\) \(attempt 1\/3/, resumed.stderr);
  await waitFor(() => progress().finishedAt);
  assert.equal(progress().error ?? null, null);
  const result = JSON.parse(fs.readFileSync(path.join(repo, '.factory/state/pr-check/DEMO-1/result.json'), 'utf8'));
  assert.deepEqual([result.verdict, result.rounds, result.commits.length], ['PASS', 2, 1]);
  assert.deepEqual([calls()['pr-check-judge'], calls()['pr-check-fixer']], [2, 2], 'round 1 was not reviewed again');
  assert.match(sh('git', ['log', '-1', '--format=%s']), /DEMO-1: PR check round 1 fixes/);
  assert.equal(progress().recoveries, 0);
  const rounds = trackedStreamFiles(path.join(repo, '.factory/metrics'), 'council-rounds.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));
  assert.deepEqual(rounds.filter((x) => x.stage === 'prCheck' && x.check === checkRun).map((x) => x.round).sort(), [1, 2]);
});

// Council r3 (sol-07): the member's probe. Round 1's fix commits with the orchestrator's guidance (the coupon expiry
// check) and the round is saved done; the check is killed as round 2's critics start. Resumed in a new process, round 2's
// critics check the fix against that guidance, as an uninterrupted check's do.
test('sol-07 r3: a check resumed after a committed fix judges it with the guidance the fix had', () => {
  write('src/Basket/Coupons.cs', '// coupons v7\n');
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'DEMO-1: coupons v7']);
  const progressFile = '.factory/state/pr-check/DEMO-1/progress.json';
  const progress = () => JSON.parse(fs.readFileSync(path.join(repo, progressFile), 'utf8'));
  const script = {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }, { killPidIn: progressFile, ...clean('acceptance') }, clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'true' }] } }],
    'pr-check-judge': [upheldRound, { result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } }],
    'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'the fixer has the context', guidance: [{ what: 'the existing expiry helper', where: 'src/Basket/Coupons.cs:1', do: 'reuse' }] } }],
  };
  const killed = prCheck(['--json'], script);
  assert.equal(killed.signal, 'SIGKILL', killed.stderr.slice(-1500));
  assert.deepEqual([progress().loop.round, progress().loop.phase], [1, 'done']);
  assert.deepEqual(progress().loop.guidance.map((g) => g.what), ['the existing expiry helper'], 'the round is saved with its fix\'s guidance');
  // The same script and call counts: the resumed round 2 takes the next steps.
  const env = { ...process.env, FACTORY_METRICS_SHARD: '1', PIPELINE_AGENT_CMD: `"${process.execPath}" "${fakeAgent}"`, PIPELINE_FAKE_SCRIPT: scriptFile, PIPELINE_BASE_REF: 'main' };
  for (const k of ['PIPELINE_CHILD', 'PIPELINE_DISABLE']) delete env[k];
  const resumed = spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'run', '--story', 'DEMO-1', '--resume', '--json'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(resumed.status, 0, resumed.stderr.slice(-1500));
  assert.deepEqual([JSON.parse(resumed.stdout).verdict, JSON.parse(resumed.stdout).rounds], ['PASS', 2]);
  const prompts = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');
  const section = (agent, n) => prompts.split(/^=== /m).find((x) => x.startsWith(`${agent} #${n}`)) ?? '';
  assert.match(section('pr-check-fixer', 1), /the existing expiry helper/);
  assert.match(section('pr-check-acceptance', 3), /worked to this guidance[\s\S]*the existing expiry helper/, 'the resumed critic has the fix\'s guidance');
  // Killed while the fixer works: the fix phase is saved with that fix's guidance before the fixer starts, so a fix
  // that commits before the interruption resumes with it.
  write('src/Basket/Coupons.cs', '// coupons v7b\n');
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'DEMO-1: coupons v7b']);
  const duringFix = prCheck(['--json'], { ...script, 'pr-check-acceptance': [script['pr-check-acceptance'][0], clean('acceptance')], 'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons.cs', killPidIn: progressFile }, script['pr-check-fixer'][0]] });
  assert.equal(duringFix.signal, 'SIGKILL', duringFix.stderr.slice(-1500));
  assert.deepEqual([progress().loop.round, progress().loop.phase, progress().loop.guidance.map((g) => g.what)], [1, 'fix', ['the existing expiry helper']]);
  const finished = spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'run', '--story', 'DEMO-1', '--resume', '--json'], { cwd: repo, encoding: 'utf8', env });
  assert.equal(JSON.parse(finished.stdout).verdict, 'PASS', finished.stderr.slice(-1500));
});

test('a background check whose process died is restarted, escalated after repeated crashes, and retried with --force', async () => {
  write('.factory/state/active-story', 'DEMO-1\n');
  write('src/Basket/Coupons.cs', '// coupons v8\n');
  const hash = approve((h) => ({ status: 'verified', verifiedHash: h }));
  fs.writeFileSync(scriptFile, JSON.stringify({
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
  }));
  const dead = (fields = {}) => setState({ prCheck: { status: 'running', hash, pid: 999999, boot: null, verdict: null, recoveries: 0, retryAt: null, ...fields } });
  const resume = (...args) => spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'resume', ...args], { cwd: repo, encoding: 'utf8', env: env() }).stdout;

  dead();
  assert.match(hook(['session-start']), /restarted the interrupted PR check of DEMO-1 \(attempt 1\/3/);
  await waitFor(() => stateOf().prCheck.status === 'done');
  assert.equal(stateOf().prCheck.verdict, 'PASS');

  dead({ recoveries: 3 });
  assert.match(resume('DEMO-1'), /died 3 times; escalated/);
  assert.equal(stateOf().prCheck.status, 'crashed');
  assert.match(fs.readFileSync(path.join(repo, '.factory/state/escalations/DEMO-1-pr-check.md'), 'utf8'), /crashed 3 times/);
  assert.equal(stop(), null, 'a crashed check waits for a human');
  assert.match(resume('DEMO-1', '--force'), /restarted the interrupted PR check of DEMO-1 \(attempt 1\/3/);
  await waitFor(() => stateOf().prCheck.status === 'done');
});

test('after fixes, feature verification verifies the stale ticket again before the push, then one commit (dogfood step 5)', async () => {
  const { reverifyAfterFixes } = await import('../pr-check.mjs');
  const calls = [];
  const run = (...args) => {
    calls.push(args.join(' '));
    if (args[0] === 'check') return { status: 1, stdout: 'FAIL BUG-7 plan=unverified automation=unverified plan edited after verification', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const gitCalls = [];
  const git = (cwd, args) => (gitCalls.push(args.join(' ')), { status: args[0] === 'diff' ? 1 : 0, stdout: '', stderr: '' });
  reverifyAfterFixes({}, { workRoot: '/tmp/x', baseRef: 'origin/main', story: { key: 'BUG-7' } }, { run, git });
  assert.deepEqual(calls, ['check --changed-from origin/main', 'plan BUG-7 --verify-first', 'automate BUG-7 --verify-first']);
  // Council C5: after a fix round the check is scoped (plan and tests as they are, no whole projects); one full
  // verification follows before the push.
  const scoped = [];
  let stale = true;
  const ctx = { workRoot: '/tmp/x', baseRef: 'origin/main', story: { key: 'BUG-7' } };
  const run2 = (...args) => (scoped.push(args.join(' ')), args[0] === 'check' ? (stale ? ((stale = false), { status: 1, stdout: 'FAIL BUG-7 plan=unverified', stderr: '' }) : { status: 0, stdout: '', stderr: '' }) : { status: 0, stdout: '', stderr: '' });
  reverifyAfterFixes({}, ctx, { run: run2, git }, { scoped: true });
  reverifyAfterFixes({}, ctx, { run: run2, git });
  assert.deepEqual(scoped, ['check --changed-from origin/main', 'plan BUG-7 --verify-first', 'automate BUG-7 --verify-first --scoped', 'check --changed-from origin/main', 'automate BUG-7 --verify-first']);
  assert.ok(gitCalls.some((c) => /^commit -q -m BUG-7: Re-verified test plan and tests/.test(c)), gitCalls.join('\n'));
  // Nothing stale: nothing re-run, nothing committed.
  const quiet = [];
  reverifyAfterFixes({}, { workRoot: '/tmp/x', baseRef: 'origin/main', story: { key: 'BUG-7' } }, { run: (...a) => (quiet.push(a[0]), { status: 0, stdout: '', stderr: '' }), git: () => ({ status: 0 }) });
  assert.deepEqual(quiet, ['check']);
});

test("the PR check's videos: the e2e video reporter's folder first, narrowed to the story's own cases (dogfood step 5)", async () => {
  const { videoSources } = await import('../lib/video.mjs');
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  const root = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'pr-videos-'));
  const touch = (rel) => {
    fsMod.mkdirSync(pathMod.dirname(pathMod.join(root, rel)), { recursive: true });
    fsMod.writeFileSync(pathMod.join(root, rel), 'v');
  };
  touch('test-results/BrowseItemTest-x/video.webm');
  touch('artifacts/e2e-videos/scenarios/basket-cart--tc-bug-7-01-home.webm');
  touch('artifacts/e2e-videos/e2e-tests-logged-in/CartTest--add.webm');
  const config = { root, prCheck: { video: { extensions: ['.webm'], defaultDirs: ['artifacts/e2e-videos', 'test-results'] } } };
  const { sources } = videoSources(config, { caseIds: ['tc-BUG-7-'] });
  assert.deepEqual(sources.map((s) => s.source), ['artifacts/e2e-videos/scenarios/basket-cart--tc-bug-7-01-home.webm']);
  // Council C4: none of the story's own: no video at all, and the report says why.
  const none = videoSources(config, { caseIds: ['tc-BUG-4-'] });
  assert.deepEqual(none.sources, []);
  assert.match(none.missing[0].reason, /none of the 2 video\(s\) there is of this story's test cases/);
  fsMod.rmSync(root, { recursive: true, force: true });
});

test('a server file of a service that also serves pages does not make a story frontend; its UI files do', async () => {
  const { UI_FILE } = await import('../lib/context.mjs');
  for (const f of ['src/Identity.API/Configuration/Config.cs', 'src/WebApp/Services/BasketService.cs', 'src/Catalog.API/Apis/CatalogApi.cs']) assert.ok(!UI_FILE.test(f), f);
  for (const f of ['src/Identity.API/Views/Account/Login.cshtml', 'src/WebApp/Components/Pages/Cart.razor', 'src/WebApp/wwwroot/app.css', 'src/WebApp/Components/Layout/Header.razor.cs']) assert.ok(UI_FILE.test(f), f);
});

// Cost (dogfood C2): the design and video critics ran again after fixes that could not change what they judge.
test('carryOver: design and video are carried when the fix could not touch them; code lenses always run', async () => {
  const { carryOver } = await import('../lib/loop.mjs');
  const ctx = { workRoot: '/r', frontendHit: (f) => f.startsWith('src/WebApp/'), videoKey: 'v1' };
  const last = (over = {}) => [{ fix: { commit: 'abc' }, lensScores: { acceptance: 8, flow: 10, design: 10, style: 10, video: 10 }, upheld: [{ lens: 'acceptance', id: 'ACC-1-1' }], videoKey: 'v1', ...over }];
  const gitWith = (files) => () => ({ stdout: files.join('\n') });
  assert.deepEqual(carryOver(ctx, last(), gitWith(['src/Catalog.API/Apis/CatalogApi.cs'])), { design: 10, video: 10 });
  assert.deepEqual(carryOver(ctx, last(), gitWith(['src/WebApp/Components/Item.razor'])), {}, 'a UI change: both run');
  assert.deepEqual(carryOver(ctx, last(), gitWith(['e2e/teststack/cat-1.spec.ts'])), { design: 10 }, 'a spec change: video runs');
  assert.deepEqual(carryOver({ ...ctx, videoKey: 'v2' }, last(), gitWith(['src/Catalog.API/a.cs'])), { design: 10 }, 'new recordings: video runs');
  assert.deepEqual(carryOver(ctx, last({ upheld: [{ lens: 'video', id: 'VID-1-1' }], lensScores: { design: 10, video: 9 } }), gitWith(['src/Catalog.API/a.cs'])), { design: 10 }, 'a lens with findings runs');
  assert.deepEqual(carryOver(ctx, last({ fix: { commit: null } }), gitWith(['x'])), {}, 'no fix commit: nothing carried');
});

// Dogfood C14: every council member re-sat every PR check round.
test('carryOver: a council member whose last score passed and whose scope the fix did not touch is carried; acceptance never', async () => {
  const { carryOver } = await import('../lib/loop.mjs');
  const council = { councilPassScore: 9, members: [{ name: 'opus', lens: 'rewrite' }, { name: 'sol', lens: 'test-value' }, { name: 'acc', lens: 'acceptance' }, { name: 'eye', lens: 'ui' }] };
  const ctx = { workRoot: '/r', council, frontendHit: (f) => f.startsWith('src/WebApp/'), videoKey: 'v1' };
  const last = (over = {}) => [{ fix: { commit: 'abc' }, lensScores: { acceptance: 7, flow: 10, opus: 9, sol: 10, acc: 10, eye: 10 }, upheld: [{ lens: 'acceptance', id: 'ACC-1-1', severity: 'major' }], videoKey: 'v1', ...over }];
  const gitWith = (files) => () => ({ stdout: files.join('\n') });
  const prod = carryOver(ctx, last(), gitWith(['src/Catalog.API/Apis/CatalogApi.cs']));
  assert.equal(prod.sol, 10, 'a production fix leaves the test-value member carried');
  assert.equal(prod.eye, 10, 'and the ui member (no frontend file changed)');
  assert.ok(!('opus' in prod), 'the rewrite member judges production code: it sits again');
  assert.ok(!('acc' in prod), 'the acceptance member always sits again');
  const tests = carryOver(ctx, last(), gitWith(['e2e/teststack/x.spec.ts']));
  assert.equal(tests.opus, 9, 'a test-only fix leaves the production members carried with their score');
  assert.ok(!('sol' in tests));
  assert.ok(!('opus' in carryOver(ctx, last({ upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'minor' }] }), gitWith(['e2e/x.spec.ts']))), 'a member with an upheld finding sits again');
  assert.ok(!('opus' in carryOver(ctx, last({ lensScores: { opus: 8 } }), gitWith(['e2e/x.spec.ts']))), 'a member below passScore sits again');
});

// Cost (dogfood C4): after a fix that addressed only minor findings, every lens that had nothing upheld is carried.
test('carryOver: a minor-only fix re-runs only the lenses its findings were on; acceptance always runs again', async () => {
  const { carryOver } = await import('../lib/loop.mjs');
  const ctx = { workRoot: '/r', frontendHit: (f) => f.startsWith('src/WebApp/'), videoKey: 'v1' };
  const history = (upheld) => [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, flow: 10, design: 9, style: 10, video: 10 }, upheld, videoKey: 'v1' }];
  const gitWith = (files) => () => ({ stdout: files.join('\n') });
  assert.deepEqual(carryOver(ctx, history([{ lens: 'design', id: 'UI-2-1', severity: 'minor' }]), gitWith(['src/WebApp/Components/Pages/User/Orders.razor.css'])), { flow: 10, style: 10 }, 'the UI changed: video runs again, the design lens runs on its finding');
  assert.deepEqual(carryOver(ctx, history([{ lens: 'design', id: 'UI-2-1', severity: 'minor' }]), gitWith(['src/Catalog.API/a.cs'])), { flow: 10, style: 10, video: 10 });
  assert.deepEqual(carryOver(ctx, history([{ lens: 'design', id: 'UI-1-1', severity: 'major' }]), gitWith(['src/Catalog.API/a.cs'])), { video: 10 }, 'a major fix: the code lenses run');
});

// Council r2 (sol-10): the fixed clean-code seat is never carried. The member's reproducers: a panel whose minor flow
// fix touched production code, and a council whose fixed seat (named code-style) judged a round before a test change.
test('sol-10: the clean-code seat sits again on every changed tree, in the panel and in a council', async () => {
  const { carryOver, councilLenses } = await import('../lib/loop.mjs');
  const gitWith = (files) => () => ({ stdout: files.join('\n') });
  const panel = { workRoot: '/r', frontendHit: () => false, videoKey: 'v1' };
  const minorFlow = [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, flow: 9, style: 10, 'clean-code': 10 }, upheld: [{ lens: 'flow', id: 'FLW-1-1', severity: 'minor' }], videoKey: 'v1' }];
  assert.deepEqual(carryOver(panel, minorFlow, gitWith(['src/order.js'])), { style: 10 });
  const council = { councilPassScore: 9, members: [{ name: 'opus', lens: 'correctness' }, { name: 'sol', lens: 'test-value' }, { name: 'code-style', lens: 'clean-code', fixed: true }] };
  const ctx = { workRoot: '/r', council, councilLenses: councilLenses(council), frontendHit: () => false, videoKey: 'v1' };
  const majorFix = [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, opus: 6, sol: 10, 'code-style': 10 }, upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'major' }], videoKey: 'v1' }];
  const carried = carryOver(ctx, majorFix, gitWith(['tests/order.test.js']));
  assert.ok(!('code-style' in carried), JSON.stringify(carried));
  assert.ok(!('code-style' in carryOver(ctx, majorFix, gitWith(['src/order.js']))));
  // Council r3 (TV-9): the council's minor-only path too. A minor opus fix that only touched a test: the fixed seat
  // (named code-style, so only its `fixed` mark says what it is) scored 10 and sits again.
  const minorFix = [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, opus: 9, sol: 10, 'code-style': 10 }, upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'minor' }], videoKey: 'v1' }];
  assert.deepEqual(carryOver(ctx, minorFix, gitWith(['tests/order.test.js'])), {});
});

// A minor-only fix carried a council member with the acceptance lens when it was not named `acceptance`.
test('carryOver: a minor-only fix never carries a member with the acceptance lens, whatever its name', async () => {
  const { carryOver, councilLenses } = await import('../lib/loop.mjs');
  const council = { councilPassScore: 9, members: [{ name: 'contract', lens: 'acceptance' }, { name: 'sol', lens: 'security' }, { name: 'opus', lens: 'rewrite' }] };
  const ctx = { workRoot: '/r', council, councilLenses: councilLenses(council), frontendHit: () => false, videoKey: 'v1' };
  const history = [{ fix: { commit: 'abc' }, lensScores: { contract: 10, sol: 10, opus: 9 }, upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'minor' }], videoKey: 'v1' }];
  // The fix touched nothing in a member's scope (round 4: the minor-only path asks it too).
  const carried = carryOver(ctx, history, () => ({ stdout: '.factory/notes.md' }));
  assert.deepEqual(carried, { sol: 10 }, 'the acceptance-lens member sits again; the clean security member is carried');
});

// A member named `acceptance` with another lens shadowed the stage's acceptance critic and was treated as one.
test('carryOver: a member named acceptance is judged by its lens; the stage\'s acceptance critic still sits, and is never carried', async () => {
  const { carryOver, councilLenses } = await import('../lib/loop.mjs');
  const council = { councilPassScore: 9, members: [{ name: 'acceptance', lens: 'correctness' }, { name: 'opus', lens: 'rewrite' }] };
  const lenses = councilLenses(council);
  assert.equal(lenses.acceptance.member.lens, 'correctness');
  assert.equal(lenses['acceptance-critic'].agent, 'pr-check-acceptance', 'the real acceptance critic sits under its own key');
  const ctx = { workRoot: '/r', council, councilLenses: lenses, frontendHit: () => false, videoKey: 'v1' };
  const history = [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, 'acceptance-critic': 10, opus: 9 }, upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'minor' }], videoKey: 'v1' }];
  assert.deepEqual(carryOver(ctx, history, () => ({ stdout: '.factory/notes.md' })), { acceptance: 10 });
});

// Sol 35: members named `design` and `video` went through the stage critics' built-in carry rules by their names.
test('carryOver: members named design or video are judged by their lens; the stage\'s design and video critics keep their own keys', async () => {
  const { activeLenses, carryOver, councilLenses } = await import('../lib/loop.mjs');
  const council = { councilPassScore: 9, members: [{ name: 'design', lens: 'acceptance' }, { name: 'video', lens: 'correctness' }, { name: 'opus', lens: 'rewrite' }] };
  const lenses = councilLenses(council);
  const ctx = { workRoot: '/r', council, councilLenses: lenses, frontendHit: () => false, videoKey: 'v1', isFrontend: true, video: { videos: ['a.webm'], unreadable: [] } };
  assert.deepEqual(activeLenses(ctx), ['design', 'video', 'opus', 'design-critic', 'video-critic'], 'the stage critics sit under keys no member took');
  // A major finding fixed in the backend: the acceptance-lens member named design sits again, whatever it scored.
  const major = [{ fix: { commit: 'abc' }, lensScores: { design: 10, video: 10, opus: 6, 'design-critic': 10, 'video-critic': 10 }, upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'major' }], videoKey: 'v1' }];
  const carried = carryOver(ctx, major, () => ({ stdout: 'src/Catalog.API/a.cs' }));
  assert.equal(carried.design, undefined, 'the acceptance member is never carried');
  assert.equal(carried.video, undefined, 'the correctness member: the fix touched production code it judges');
  assert.deepEqual([carried['design-critic'], carried['video-critic']], [10, 10]);
  // Minor findings only: the member named video is carried by its own lens, not held to the video critic's frames rule.
  const minor = [{ ...major[0], upheld: [{ lens: 'opus', id: 'OPUS-1-1', severity: 'minor' }], videoKey: 'other' }];
  const m = carryOver({ ...ctx, videoKey: 'v2' }, minor, () => ({ stdout: '.factory/notes.md' }));
  assert.equal(m.design, undefined);
  assert.equal(m.video, 10);
  assert.equal(m['video-critic'], undefined, 'new frames: the video critic sits again');
});

// D-C8-1: a fix-mode check changed the fix on an open PR; its body and the ticket kept describing the old one.
test('what the fixer changed goes into a section of the PR body; Follow-ups it resolved are removed', async () => {
  const { fixesOf, fixNote, withFixNote } = await import('../lib/pr-notes.mjs');
  const history = [
    { upheld: [{ id: 'ACC-1-1', severity: 'blocking', title: 'Catalog writes allowed for any signed-in user, not only an admin role' }, { id: 'STY-1-1', severity: 'minor', title: 'Duplicate test' }], fix: { fixed: ['ACC-1-1'], notFixed: [{ id: 'STY-1-1', reason: 'left for later' }], summary: 'Writes need the admin policy.' } },
    { upheld: [{ id: 'ACC-2-1', severity: 'blocking', title: 'PR description is stale' }], fix: { fixed: [], notFixed: [{ id: 'ACC-2-1', reason: 'the fixer may not edit the story' }], summary: '' } },
  ];
  const fixes = fixesOf(history);
  assert.deepEqual(fixes.fixed.map((f) => f.id), ['ACC-1-1']);
  const note = fixNote(fixes, ['abc123']);
  assert.match(note, /## Changed by the PR check/);
  assert.match(note, /Fixed ACC-1-1 \[blocking\]/);
  assert.match(note, /ACC-2-1: the fixer may not edit the story/);
  const body = 'Fix BUG-4.\n\n## Follow-ups (not in this PR)\n\n- BUG-4: Restrict catalog writes to an admin role (any signed-in user can still change products)\n- BUG-4: Log levels\n\n<!-- pr-demo-video:start -->\nvideo\n';
  const out = withFixNote(body, note, fixes.fixed);
  assert.doesNotMatch(out, /Restrict catalog writes/);
  assert.match(out, /- BUG-4: Log levels/);
  assert.ok(out.indexOf('Changed by the PR check') < out.indexOf('pr-demo-video:start'));
  const again = withFixNote(out, note, fixes.fixed);
  assert.equal(again.split('Changed by the PR check').length, 2, 'replaced, not repeated');
});

// Council C5: the fixer may not edit the story; the harness writes what the fix changed into its Implementation Notes,
// and stamps the plan cases the fixer wrote as kept for the findings.
test('the story notes say what the fix changed; the fixer\'s plan cases are kept for the findings', async () => {
  const { withNotesUpdate, stampKeptCases } = await import('../lib/pr-notes.mjs');
  const story = '# BUG-31: x\n\n**Expected:** only webhooks scope.\n\n## Implementation Notes\n\n* **Deviations:** the policy accepts the claim type `scope` and its mapped form.\n';
  const fixes = { fixed: [{ id: 'STY-1-1', severity: 'minor', title: 'Mapped scope claim type is dead code' }], notes: ['HasScope reads only the `scope` claim.'], notFixed: [] };
  const once = withNotesUpdate(story, fixes, ['b79dc9c']);
  assert.match(once, /Changed by the PR check \(b79dc9c\).*this is current/);
  assert.match(once, /HasScope reads only the `scope` claim/);
  assert.equal(withNotesUpdate(once, fixes, ['b79dc9c']), once, 'replaced, not repeated');
  const { NOTES_END, ticketSha } = await import('../../pipeline/lib/stories.mjs');
  const theirs = `\n${NOTES_END}\n\nAnd CSV too.\n`;
  assert.equal(withNotesUpdate(story + theirs, fixes, ['b79dc9c']), once + theirs, 'above the line that ends the notes');
  assert.ok(withNotesUpdate(`${story}\n${NOTES_END} And CSV.\n`, fixes).endsWith(`\n${NOTES_END}\n\nAnd CSV.\n`), 'and above words typed on that line');
  assert.equal(ticketSha(once), ticketSha(story), 'notes do not make the plan stale');
  // The fixer's corrected bullet replaces the one its fix made untrue.
  const corrected = withNotesUpdate(story, { ...fixes, replacements: [{ field: 'Deviations', text: 'the policy checks only the `scope` claim.' }] }, ['b79dc9c']);
  assert.match(corrected, /^\* \*\*Deviations:\*\* the policy checks only the `scope` claim\.$/m);
  assert.doesNotMatch(corrected, /mapped form/);
  const files = { '.factory/plans/CART-1-x/TC-CART-1-23-missing.md': '---\nid: TC-CART-1-23\ntype: sad\n---\n# x\n', 'src/a.cs': 'x', '.factory/plans/CART-1-x/_index.md': '---\nstory: CART-1\n---\n' };
  const stamped = stampKeptCases(Object.keys(files), ['ACC-SEED-1'], { read: (f) => files[f], write: (f, t) => { files[f] = t; } });
  assert.deepEqual(stamped, ['.factory/plans/CART-1-x/TC-CART-1-23-missing.md']);
  assert.match(files['.factory/plans/CART-1-x/TC-CART-1-23-missing.md'], /^---\nkept-for: ACC-SEED-1\nid: TC-CART-1-23/);
});

// Council C7 (Opus 4): #130's pageSize=0 → 400 and #137's app-wide not-found page were in no PR description.
test('behaviour the flow critic lists outside the ticket\'s lines reaches the result (for the PR body)', async () => {
  const r = prCheck(['--no-fix', '--json'], {
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [{ result: { ...clean('flow').result, sideEffects: ['GET /api/catalog/items?pageSize=0: 200 empty page → 400', ' '] } }],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
  });
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.sideEffects, ['GET /api/catalog/items?pageSize=0: 200 empty page → 400']);
  const { withSideEffects } = await import('../lib/pr-notes.mjs');
  const body = withSideEffects('Implements BUG-36.', out.sideEffects);
  assert.match(body, /## Behaviour changes outside the ticket's lines\n\n.*\n\n- GET \/api\/catalog\/items\?pageSize=0: 200 empty page → 400/);
  assert.equal(withSideEffects(body, out.sideEffects), body);
  assert.equal(withSideEffects(body, []), 'Implements BUG-36.');
});

// Council C7 live (#120 on 0.2.54): the re-verification after the fixes ran the e2e specs on slot 0.
test('the re-verification after fixes leases a stack slot unless slots are turned off', async () => {
  const { reverifyEnv } = await import('../pr-check.mjs');
  const { wantsSlot } = await import('../../feature-verification/lib/slots.mjs');
  assert.equal(wantsSlot({}, reverifyEnv({}, '/w')), true);
  assert.equal(reverifyEnv({}, '/w').PIPELINE_ROOT, '/w');
  assert.equal(wantsSlot({}, reverifyEnv({ FV_USE_SLOTS: '0' }, '/w')), false);
  assert.equal(wantsSlot({ featureVerification: { slots: { enabled: false } } }, reverifyEnv({}, '/w')), false);
});

// Council C11 (#154): round 2 carried the flow lens after a minor-only fix, and the side effects round 1 listed were lost.
test('side effects accumulate across rounds, including those of a lens carried over', () => {
  // Earlier tests leave the fixture's working tree changed; fix mode needs it clean.
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'earlier tests', '--allow-empty']);
  const r = prCheck(['--json', '--until', 'minor', '--debate-turns', '0'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 9, summary: 's', coverage: rowsMet, findings: [{ ...expiredCoupon, severity: 'minor', requirement: 'naming', title: 'Coupon class name is imprecise' }] } }, clean('acceptance')],
    'pr-check-flow': [{ result: { ...clean('flow').result, sideEffects: ['GET /api/catalog/items: new optional sort parameter'] } }],
    'pr-check-style': [clean('style')],
    // The judge scores each lens: one it leaves out takes its overall score (council r4, sol-01), and flow at 9 would
    // not be carried over.
    'pr-check-judge': [{ result: { score: 9, lensScores: { acceptance: 9, flow: 10, style: 10 }, summary: 's', rulings: [{ id: 'ACC-1-1', ruling: 'upheld', severity: 'minor', reason: 'r' }] } }, { result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Rename.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'renamed' } }],
  });
  assert.ok(r.stdout.trim(), r.stderr.slice(-1500));
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds], ['PASS', 2], r.stderr.slice(-800));
  assert.equal(calls()['pr-check-flow'], 1, 'flow was carried over in round 2');
  assert.deepEqual(out.sideEffects, ['GET /api/catalog/items: new optional sort parameter']);
});

// Council C8 proof (#167): the check after a CI fix round re-raised the CI finding (a critic cannot see CI), so every
// CI fix ended "not 10/10" and was held for a person. The CI wait verifies it after the push instead.
test('the check after a CI fix round does not re-check the CI finding; it can pass', () => {
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'earlier tests', '--allow-empty']);
  const seed = path.join(repo, '..', `${path.basename(repo)}-ci2-seed.json`);
  fs.writeFileSync(seed, JSON.stringify({ score: 6, lensScores: {}, upheldFindings: [{ id: 'CI-1', lens: 'flow', severity: 'major', title: 'CI check fails on the PR: record', detail: 'd', fix: 'make it pass' }] }));
  const r = prCheck(['--json', '--until', 'major', '--max-rounds', '2', '--fix-first', seed, '--debate-turns', '0'], {
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Title.cs', result: { fixed: ['CI-1'], notFixed: [], summary: 'title restored' } }],
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 8, lensScores: { acceptance: 10, style: 10, 'clean-code': 10 }, summary: 'ci unverifiable', rulings: [{ id: 'flow-coverage-1', ruling: 'upheld', severity: 'major', title: "Coverage gap: the flow critic rated 'CI-1: record check passes on PR head' unverifiable", reason: 'no evidence CI-1 passes on the head yet' }] } }],
  });
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds], ['PASS', 2], r.stderr.slice(-600));
  assert.match(fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8'), /CI runs again after the push and the CI wait verifies those checks/);
  const prompts = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8');
  assert.doesNotMatch(prompts.split('=== pr-check-acceptance')[1] ?? '', /upheld last round[^=]*"id": "CI-1"/, 'the critic is not asked to re-check the CI finding');
});

// A named bot's comments on a green PR (implement/lib/bot-comments.mjs) come in as findings the fixer may disagree with.
const commentSeed = (name) => {
  sh('git', ['add', '-A']);
  sh('git', ['commit', '-qm', 'earlier tests', '--allow-empty']);
  const seed = path.join(repo, '..', `${path.basename(repo)}-${name}.json`);
  fs.writeFileSync(seed, JSON.stringify({ score: 9, lensScores: {}, upheldFindings: [1, 2].map((n) => ({ id: `CI-COMMENT-${n}`, lens: 'flow', severity: 'minor', title: `scanner[bot] on src/${n}.cs: use a constant`, detail: 'd', fix: 'decide' })) }));
  return seed;
};

test('a bot\'s comments the fixer declines end the check as it was: no escalation, no critic, no failing record', () => {
  const note = path.join(repo, '.factory/state/escalations/DEMO-1-pr-check.md');
  fs.rmSync(note, { force: true });
  const before = readChecks().length;
  const r = prCheck(['--json', '--until', 'major', '--fix-first', commentSeed('declined')], {
    'pr-check-fixer': [{ result: { fixed: [], notFixed: [1, 2].map((n) => ({ id: `CI-COMMENT-${n}`, reason: 'the rule is wrong for this code' })), summary: 'left as it is' } }],
  });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds, out.commits, out.fixedFindings, out.fixerNotes.map((n) => n.reason)], ['ACCEPTED', 1, [], [], ['the rule is wrong for this code', 'the rule is wrong for this code']]);
  assert.deepEqual([calls()['pr-check-judge'] ?? 0, readChecks().length], [0, before]);
  assert.ok(!fs.existsSync(note));
});

test('a bot\'s comments the fixer changed the code for are named in the result, and the check after judges the change, not the comments', () => {
  const r = prCheck(['--json', '--until', 'major', '--max-rounds', '2', '--fix-first', commentSeed('fixed'), '--debate-turns', '0'], {
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Constant.cs', result: { fixed: ['CI-COMMENT-1'], notFixed: [{ id: 'CI-COMMENT-2', reason: 'already one' }], summary: 'a constant' } }],
    'pr-check-acceptance': [clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }],
  });
  const out = JSON.parse(r.stdout);
  assert.deepEqual([out.verdict, out.rounds, out.commits.length, out.fixedFindings], ['PASS', 2, 1, ['CI-COMMENT-1']], r.stderr.slice(-600));
  const critic = fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8').split('=== pr-check-acceptance')[1] ?? '';
  assert.match(critic, /a bot's comments \(CI-COMMENT-1, CI-COMMENT-2\)\. Do not rate or report the comments themselves\./);
  assert.doesNotMatch(critic, /upheld last round[^=]*"id": "CI-COMMENT-2"/);
});

test('nothing of a comment fix is on the PR or the ticket when the check does not accept it, or the remote refuses its push', () => {
  const seed = commentSeed('rejected');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rejected-'));
  const [origin, calledFile] = ['origin.git', 'calls.log'].map((f) => path.join(dir, f));
  sh('git', ['init', '-q', '--bare', origin]);
  const pr = { number: 7, url: 'https://github.com/acme/shop/pull/7', title: 'DEMO-1', body: 'Implements DEMO-1.', state: 'OPEN', headRefName: 'feature/DEMO-1', baseRefName: 'main', labels: [], author: { login: 'me' } };
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
const [a, b] = process.argv.slice(2);
require('fs').appendFileSync(${JSON.stringify(calledFile)}, a + ' ' + b + '\\n');
console.log(a === 'pr' && b === 'view' ? ${JSON.stringify(JSON.stringify(pr))} : '[]');
`, { mode: 0o755 });
  const settings = path.join(repo, '.factory/config.json');
  const had = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
  const commitAll = () => (sh('git', ['add', '-A']), sh('git', ['commit', '-qm', 'settings', '--allow-empty']));
  fs.writeFileSync(settings, JSON.stringify({ ...JSON.parse(had ?? '{}'), host: { type: 'github', repo: 'acme/shop' } }));
  commitAll();
  sh('git', ['remote', 'add', 'origin', origin]);
  sh('git', ['push', '-q', 'origin', 'feature/DEMO-1']);
  const start = sh('git', ['rev-parse', 'HEAD']).trim();
  const notes = path.join(repo, '.factory/state/escalations');
  const story = path.join(repo, '.factory/state/board/DEMO-1/story.md');
  const text = fs.readFileSync(story, 'utf8');
  const asks = { ruling: 'dismissed', reason: 'r', question: 'Which status?', questionKind: 'contradiction' };
  const partial = { result: { ...clean('acceptance').result, score: 8, coverage: [rowsMet[0], { ref: 'Expected: lands on the home page', status: 'partial', evidence: 'none' }], findings: [{ ...expiredCoupon, severity: 'major', title: 'No home page after sign-in', requirement: 'Expected: lands on the home page' }] } };
  try {
    const refuse = path.join(origin, 'hooks/pre-receive');
    for (const [verdict, judge, acceptance = partial] of [['QUESTION', { result: { score: 8, lensScores: {}, summary: 'q', rulings: [{ id: 'ACC-2-1', ...asks }] } }], ['ESCALATED', { result: { score: 6, lensScores: {}, summary: 'x', rulings: [{ id: 'ACC-2-1', ruling: 'upheld', severity: 'major', reason: 'r', fix: 'f' }] } }], ['PASS', { result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }, clean('acceptance')]]) {
      if (verdict === 'PASS') fs.writeFileSync(refuse, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      forgetChecks();
      for (const f of [notes, calledFile]) fs.rmSync(f, { recursive: true, force: true });
      const r = prCheck(['--json', '--until', 'major', '--max-rounds', '2', '--fix-first', seed, '--push', '--pr', '7', '--debate-turns', '0'], {
        'pr-check-fixer': [{ writeImpl: `src/Basket/${verdict}.cs`, result: { fixed: ['CI-COMMENT-1', 'CI-COMMENT-2'], notFixed: [], summary: 'x' } }],
        'pr-check-acceptance': [acceptance],
        'pr-check-flow': [clean('flow')],
        'pr-check-style': [clean('style')],
        'pr-check-judge': [judge],
      }, { PATH: `${dir}:${process.env.PATH}` });
      const out = JSON.parse(r.stdout);
      assert.deepEqual([out.verdict, out.commits.length, out.pushed, sh('git', ['ls-remote', 'origin', 'refs/heads/feature/DEMO-1']).split('\t')[0]], [verdict, verdict === 'PASS' ? 1 : 0, false, start], r.stderr.slice(-800));
      assert.doesNotMatch(fs.readFileSync(calledFile, 'utf8'), /pr (edit|comment)|issue/, 'nothing is written on the PR or the ticket');
      assert.deepEqual([fs.existsSync(notes), fs.readFileSync(story, 'utf8') === text], [false, true], `${verdict}: no escalation, and no note of a fix that is not there`);
    }
    // The same rules for a whole check of a delivered PR (`--accepted-only`), which begins with the critics.
    const again = () => {
      forgetChecks();
      for (const f of [notes, calledFile]) fs.rmSync(f, { recursive: true, force: true });
    };
    again();
    const unpushed = prCheck(['--json', '--until', 'major', '--accepted-only', '--push', '--pr', '7', '--debate-turns', '0'], { 'pr-check-fixer': [{ writeImpl: 'src/Basket/Unpushed.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], notes: [{ field: 'Deviations', text: 'lists come in pages.' }], summary: 'x' } }], ...others, 'pr-check-flow': [flowFinds(slowList), clean('flow')], 'pr-check-judge': [upholds(), passes] }, { PATH: `${dir}:${process.env.PATH}` });
    assert.deepEqual([JSON.parse(unpushed.stdout).verdict, JSON.parse(unpushed.stdout).pushed, fs.readFileSync(story, 'utf8') === text], ['PASS', false, true], unpushed.stderr.slice(-800));
    assert.doesNotMatch(fs.readFileSync(calledFile, 'utf8'), /pr (edit|comment)|issue/, 'the remote refused the fix');
    fs.rmSync(refuse);
    again();
    fs.appendFileSync(path.join(repo, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), stage: 'prCheck', story: 'DEMO-1', ruled: { settled: [], upheld: [], followUps: [], handChecks: ['Scan it in TEST'] } })}\n`);
    const whole = prCheck(['--json', '--until', 'major', '--max-rounds', '2', '--accepted-only', '--push', '--pr', '7', '--debate-turns', '0'], { 'pr-check-fixer': [{ writeImpl: 'src/Basket/Whole.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'x' } }], ...others, 'pr-check-flow': [flowFinds(slowList)], 'pr-check-judge': [{ result: { ...upholds().result, handChecks: [{ id: `HAND-${sha('- [ ] Scan it in TEST', 8).toUpperCase()}`, now: 'shown', case: 'TC-DEMO-1-01' }] } }] }, { PATH: `${dir}:${process.env.PATH}` });
    const kept = JSON.parse(whole.stdout);
    assert.deepEqual([kept.verdict, kept.commits, kept.pushed, sh('git', ['ls-remote', 'origin', 'refs/heads/feature/DEMO-1']).split('\t')[0], fs.existsSync(notes)], ['ESCALATED', [], false, start, false], whole.stderr.slice(-800));
    assert.doesNotMatch(fs.readFileSync(calledFile, 'utf8'), /pr (edit|comment)|issue/);
    const { refused, hand } = councilRecords().findLast((x) => x.kind === 'hand-checks');
    assert.deepEqual([refused, hand], [true, [{ was: ['Scan it in TEST'], now: null, cases: ['TC-DEMO-1-01'] }]], 'its rulings on the listed checks are kept, marked as a refused check\'s');
    // With the bots' comments in it: one the fixer declines ends nothing, the critics sit all the same.
    forgetChecks();
    const both = prCheck(['--json', '--until', 'major', '--accepted-only', '--fix-first', seed, '--debate-turns', '0'], { 'pr-check-fixer': [{ result: { fixed: [], notFixed: [1, 2].map((n) => ({ id: `CI-COMMENT-${n}`, reason: 'wrong here' })), summary: 'x' } }], ...others, 'pr-check-flow': [clean('flow')], 'pr-check-judge': [passes] });
    assert.deepEqual([JSON.parse(both.stdout).verdict, calls()['pr-check-judge']], ['PASS', 1], both.stderr.slice(-800));
    // The same fix, pushed: now the ticket's notes have it.
    forgetChecks();
    prCheck(['--json', '--until', 'major', '--max-rounds', '2', '--fix-first', seed, '--push', '--pr', '7', '--debate-turns', '0'], { 'pr-check-fixer': [{ writeImpl: 'src/Basket/Pushed.cs', result: { fixed: ['CI-COMMENT-1'], notFixed: [], summary: 'x' } }], 'pr-check-acceptance': [clean('acceptance')], 'pr-check-flow': [clean('flow')], 'pr-check-style': [clean('style')], 'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }] }, { PATH: `${dir}:${process.env.PATH}` });
    assert.match(fs.readFileSync(story, 'utf8'), /Fixed CI-COMMENT-1/);
    // An owner question goes on the pull request and the ticket, unless the run that asked for the check says it itself.
    const said = path.join(repo, '.factory/state/pr-check/DEMO-1-needs-decision.json');
    for (const flags of [['--no-decision'], []]) {
      forgetChecks();
      const asked = prCheck(['--json', '--until', 'major', '--push', '--pr', '7', '--debate-turns', '0', ...flags], { 'pr-check-acceptance': [partial], 'pr-check-flow': [clean('flow')], 'pr-check-style': [clean('style')], 'pr-check-judge': [{ result: { score: 8, lensScores: {}, summary: 'q', rulings: [{ id: 'ACC-1-1', ...asks }] } }] }, { PATH: `${dir}:${process.env.PATH}` });
      assert.deepEqual([JSON.parse(asked.stdout).verdict, fs.existsSync(said)], ['QUESTION', !flags.length], asked.stderr.slice(-800));
    }
  } finally {
    fs.writeFileSync(story, text);
    sh('git', ['remote', 'remove', 'origin']);
    if (had === null) fs.rmSync(settings);
    else fs.writeFileSync(settings, had);
    commitAll();
  }
});

// Every workspace has its plans outside git: a fix's own commits do not take them back.
test('a fix that comes off the branch leaves the test plan as it was, also outside git: the cases still count and the list is corrected', () => {
  const exclude = path.join(repo, '.git/info/exclude');
  const had = fs.readFileSync(exclude, 'utf8');
  const origin = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'plan-')), 'origin.git');
  const plans = path.join(repo, '.factory/plans/DEMO-1-apply-coupon');
  const spec = 'e2e/DEMO-1.spec.ts';
  fs.mkdirSync(path.join(repo, '.factory/metrics'), { recursive: true });
  const record = (rec) => fs.appendFileSync(path.join(repo, '.factory/metrics/council-rounds.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), stage: 'prCheck', story: 'DEMO-1', ...rec })}\n`);
  const listed = () => handChecksFromPrBody(refreshLeftToPeople(loadConfig(null, repo), '', ['DEMO-1'])).split('\n');
  const read = (dir) => Object.fromEntries(fs.readdirSync(dir).sort().map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  try {
    fs.appendFileSync(exclude, '\n.factory/\n');
    const { config, id } = seedVerifiedCase(repo, DEMO);
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-qm', 'verified']);
    const start = sh('git', ['rev-parse', 'HEAD']).trim();
    sh('git', ['init', '-q', '--bare', origin]);
    sh('git', ['remote', 'add', 'origin', origin]);
    sh('git', ['push', '-q', 'origin', 'feature/DEMO-1']);
    fs.writeFileSync(path.join(origin, 'hooks/pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    // What a fix with a second case leaves: the case, its test, and the plan stamped for both.
    const before = read(plans);
    const story = listStories(config).find((s) => s.key === 'DEMO-1');
    write(spec, `${fs.readFileSync(path.join(repo, spec), 'utf8')}test('TC-DEMO-1-02 pages', async () => {});\n`);
    stampIndex(config, story, { 'automation-sha': automationSha(config, story) });
    const fix = { [spec]: fs.readFileSync(path.join(repo, spec), 'utf8'), '.factory/plans/DEMO-1-apply-coupon/_index.md': read(plans)['_index.md'], '.factory/plans/DEMO-1-apply-coupon/TC-DEMO-1-02-pages.md': '---\nid: TC-DEMO-1-02\n---\n' };
    write('.factory/plans/DEMO-1-apply-coupon/_index.md', before['_index.md']);
    sh('git', ['checkout', '--', spec]);
    // One line an earlier check made shorter, and one for this check.
    record({ ruled: { settled: [], upheld: [], followUps: [], handChecks: ['Weigh it on a real scale', 'Fold paper twice'] } });
    record({ kind: 'hand-checks', check: 'c0', hand: [{ was: ['Weigh it on a real scale'], now: 'Weigh it', cases: [id] }] });
    const ruling = { handChecks: [{ id: `HAND-${sha('- [ ] Fold paper twice', 8).toUpperCase()}`, now: 'shown', case: id }] };
    const check = (fixer, flow, judge, pr = []) => firstCheck(['--json', '--until', 'major', '--max-rounds', '2', '--accepted-only', '--push', '--debate-turns', '0', ...pr], { ...others, 'pr-check-fixer': [fixer], 'pr-check-flow': flow, 'pr-check-judge': judge });
    const fixes = { writeFiles: fix, result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'pages' } };
    const refusals = () => councilRecords().filter((x) => x.kind === 'hand-checks' && x.refused).length;
    for (const [verdict, flow, judge] of [
      ['ESCALATED', [flowFinds(slowList)], [{ result: { ...upholds().result, ...ruling } }]],
      ['PASS', [flowFinds(slowList), clean('flow')], [upholds(), { result: { ...passes.result, ...ruling } }]],
    ]) {
      const earlier = refusals();
      const r = check(fixes, flow, judge);
      const out = JSON.parse(r.stdout);
      assert.deepEqual([out.verdict, out.pushed], [verdict, false], r.stderr.slice(-1500));
      assert.deepEqual(read(plans), before, `${verdict}: the plan is as it was`);
      assert.equal(refusals(), earlier + 1, `${verdict}: nothing it settled counts`);
      removeUnpushed(repo, 'feature/DEMO-1', start);
      assert.equal(hasPassed(config, ['DEMO-1'], id), true, verdict);
      const lines = listed();
      assert.ok(lines.includes('- [ ] Weigh it') && !lines.some((l) => /Fold paper|real scale/.test(l)), lines.join('\n'));
    }
    // One killed in its fix: the resumed run takes the fix off, and the plan with it.
    const killed = check({ ...fixes, killPidIn: '.factory/state/pr-check/DEMO-1/progress.json' }, [flowFinds(slowList)], [upholds()]);
    assert.equal(killed.signal, 'SIGKILL');
    assert.notDeepEqual(read(plans), before);
    removeUnpushed(repo, 'feature/DEMO-1', start);
    assert.deepEqual([read(plans), hasPassed(config, ['DEMO-1'], id)], [before, true]);
    // What an accepted check kept is not put back later.
    assert.equal(JSON.parse(check({}, [clean('flow')], [passes]).stdout).verdict, 'PASS');
    write('.factory/plans/DEMO-1-apply-coupon/TC-DEMO-1-03-new.md', 'later\n');
    removeUnpushed(repo, 'feature/DEMO-1', start);
    assert.ok(read(plans)['TC-DEMO-1-03-new.md']);
  } finally {
    fs.writeFileSync(exclude, had);
    sh('git', ['remote', 'remove', 'origin']);
    fs.rmSync(plans, { recursive: true, force: true });
    fs.rmSync(path.join(repo, spec), { force: true });
    sh('git', ['add', '-A']);
    sh('git', ['commit', '-qm', 'without the case', '--allow-empty']);
  }
});

// Council C8 proof: a standalone CI gate's fixer ran `teststack up` with no leased slot, on slot 0, and left it up.
test('a PR check run hands its agents featureVerification.slots.enabled: slots on by default, off when the setting is off', () => {
  // Council r2 (T6): the run itself, through its agents' environment (the stack guard and teststack read it there).
  const script = { 'pr-check-acceptance': [clean('acceptance')], 'pr-check-flow': [clean('flow')], 'pr-check-style': [clean('style')], 'pr-check-judge': [{ result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } }] };
  const seen = () => [...new Set(fs.readFileSync(`${scriptFile}.env.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((r) => /^pr-check-/.test(r.agent)).map((r) => r.FV_USE_SLOTS))];
  const record = { PIPELINE_FAKE_RECORD_ENV: 'FV_USE_SLOTS', FV_USE_SLOTS: undefined };
  prCheck(['--no-fix', '--json'], script, record);
  assert.deepEqual(seen(), ['1'], 'on by default');
  const settings = path.join(repo, '.factory/config.json');
  const had = fs.existsSync(settings) ? fs.readFileSync(settings, 'utf8') : null;
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ ...(had ? JSON.parse(had) : {}), featureVerification: { slots: { enabled: false } } }));
  try {
    prCheck(['--no-fix', '--json'], script, record);
    assert.deepEqual(seen(), ['0'], 'off in the settings');
  } finally {
    if (had === null) fs.rmSync(settings, { force: true });
    else fs.writeFileSync(settings, had);
  }
});

// other-35 (round 4): a member may also be named like the fallback key, and the minor-only path judged members by name.
test('carryOver: built-in critics get keys no member takes; the minor-only path also asks a member\'s scope', async () => {
  const { activeLenses, carryOver, councilLenses } = await import('../lib/loop.mjs');
  const council = { councilPassScore: 9, members: [{ name: 'acceptance', lens: 'correctness' }, { name: 'acceptance-critic', lens: 'rewrite' }, { name: 'video', lens: 'test-value' }] };
  const lenses = councilLenses(council);
  assert.equal(lenses['acceptance-critic'].member.name, 'acceptance-critic', 'the member keeps its key');
  assert.equal(lenses['acceptance-critic-2'].agent, 'pr-check-acceptance', 'the stage acceptance critic sits under a free key');
  const ctx = { workRoot: '/r', council, councilLenses: lenses, frontendHit: () => false, videoKey: 'v1', isFrontend: false, video: { videos: ['a.webm'], unreadable: [] } };
  assert.ok(activeLenses(ctx).includes('video-critic'));
  // Minor findings only; the fix changed a test file: the test-value member named video sits again.
  const history = [{ fix: { commit: 'abc' }, lensScores: { acceptance: 10, 'acceptance-critic': 10, video: 10, 'acceptance-critic-2': 10 }, upheld: [{ lens: 'acceptance', id: 'A-1', severity: 'minor' }], videoKey: 'v1' }];
  const carried = carryOver(ctx, history, () => ({ stdout: 'tests/basket.test.ts' }));
  assert.equal(carried.video, undefined, 'a test file is in the test-value member\'s scope');
  assert.equal(carried['acceptance-critic'], 10, 'a rewrite member: a test file is outside its scope');
});

// GEN-10: the PR check's orchestrator fixes the upheld findings itself; the fixer never starts, and the judge's rulings
// come from separate runs (the judge is never the orchestrator).
test('the PR check orchestrator fixes upheld findings itself, never through the fixer, and never rules as the judge', () => {
  const r = prCheck(['--json'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [expiredCoupon] } }, clean('acceptance')],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-defender': [{ result: { responses: [{ id: 'ACC-1-1', position: 'concede', argument: 'it is not' }] } }],
    'pr-check-judge': [upheldRound, { result: { score: 10, lensScores: {}, summary: 'all met', rulings: [] } }],
    'stage-orchestrator': [
      { result: { decision: 'self', reason: 'one missing check in one file' } },
      { writeImpl: 'src/Basket/Coupons.cs', result: { fixed: ['ACC-1-1'], notFixed: [], summary: 'reject expired' } },
    ],
  });
  assert.equal(r.status, 0, r.stderr);
  const result = JSON.parse(r.stdout);
  assert.deepEqual([result.verdict, result.score, result.rounds, result.commits.length], ['PASS', 10, 2, 1]);
  const c = calls();
  assert.deepEqual([c['stage-orchestrator'], c['pr-check-fixer'], c['pr-check-judge']], [2, undefined, 2]);
  assert.match(fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8'), /=== stage-orchestrator #2[\s\S]*# You are doing the pr-check-fixer work yourself[\s\S]*## Fix these upheld findings/);
  assert.match(sh('git', ['log', '-1', '--format=%s']), /DEMO-1: PR check round 1 fixes/);
});

// The progress gate of a check (progress-gate.mjs), and what a worth-it checkpoint ruled before it.
const slowList = { severity: 'major', title: 'The order list answers slowly when a buyer has many orders', detail: 'it loads every order', evidence: 'src/Basket/Coupons.cs:1', requirement: '', fix: 'load a page of them' };
const flowFinds = (f) => ({ result: { lens: 'flow', score: 8, summary: 'slow', coverage: [], findings: [f] } });
const upholds = (over = {}, id = 'FLOW-1-1') => ({ result: { score: 6, lensScores: { acceptance: 10, flow: 6, style: 10, 'clean-code': 10 }, summary: 'slow', rulings: [{ id, ruling: 'upheld', severity: 'major', reason: 'seen', fix: 'load a page of them', ...over }] } });
const passes = { result: { score: 10, lensScores: {}, summary: 'ok', rulings: [] } };
const noFix = (summary) => ({ result: { fixed: [], notFixed: [], summary } });
// Each run is the ticket's first check: a later one would mark its finding ids.
const firstCheck = (...run) => (forgetChecks(), prCheck(...run));
const others = { 'pr-check-acceptance': [clean('acceptance')], 'pr-check-style': [clean('style')], 'pr-check-defender': [{ result: { responses: [] } }] };
const prompt = (agent, n) => fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8').split(/^=== /m).find((p) => p.startsWith(`${agent} #${n}`)) ?? '';
const councilRecords = () => trackedStreamFiles(path.join(repo, '.factory/metrics'), 'council-rounds.jsonl').filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)));

test('a fixer that changes nothing gets a fresh attempt, and no critic looks at the same code again; a second time a person decides', () => {
  const script = (...fixes) => ({ ...others, 'pr-check-flow': [flowFinds(slowList), clean('flow')], 'pr-check-judge': [upholds(), passes], 'pr-check-fixer': fixes });
  const never = JSON.parse(firstCheck(['--json'], script(noFix('it looks\nfine'))).stdout);
  assert.deepEqual([never.verdict, never.rounds, calls()['pr-check-judge'], calls()['pr-check-fixer']], ['ESCALATED', 1, 1, 2]);
  assert.match(never.reason, /changed nothing: "it looks fine"; the fresh attempt is already used/);
  assert.match(fs.readFileSync(path.join(repo, '.factory/state/escalations/DEMO-1-pr-check.md'), 'utf8'), /Round 1, lowest score 6\/10: [^\n]*\nRound 2: the writer changed nothing[^\n]*\nRound 3: /);
  const late = JSON.parse(firstCheck(['--json'], script(noFix('it looks fine'), { writeImpl: 'src/Basket/Late.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'pages' } })).stdout);
  assert.deepEqual([late.verdict, late.rounds, late.commits.length, calls()['pr-check-judge']], ['PASS', 2, 1, 2]);
  assert.match(prompt('pr-check-fixer', 2), /### Fresh attempt[\s\S]*answers slowly/);
});

test('a problem that comes back gets one fresh attempt, by the fixer although the orchestrator was fixing', () => {
  const r = JSON.parse(firstCheck(['--json'], {
    ...others,
    'pr-check-flow': [flowFinds(slowList), flowFinds(slowList), clean('flow')],
    'pr-check-judge': [upholds(), upholds({}, 'FLOW-2-1'), passes],
    'stage-orchestrator': [{ result: { decision: 'self', reason: 'one line' } }, { writeImpl: 'src/Basket/Self.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'pages' } }, { result: { guidance: [] } }],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Pages.cs', result: { fixed: ['FLOW-2-1'], notFixed: [], summary: 'other pages' } }],
  }).stdout);
  assert.deepEqual([r.verdict, r.rounds, calls()['pr-check-fixer']], ['PASS', 3, 1]);
  assert.match(prompt('pr-check-fixer', 1), /### Fresh attempt[\s\S]*Round 1 \(the fix that followed: `git diff [\s\S]*Round 2/);
});

test('--fix-first counts the report round; a round for CI after delivery starts from nothing, and its empty fix still gets its check', () => {
  const seed = (id, f) => {
    const file = path.join(repo, '..', `${path.basename(repo)}-gate-seed.json`);
    fs.writeFileSync(file, JSON.stringify({ score: 6, lensScores: { flow: 6 }, upheldFindings: [{ ...f, id, lens: 'flow' }] }));
    return file;
  };
  const again = { ...others, 'pr-check-flow': [flowFinds({ ...slowList, id: 'FLOW-1-1' })], 'pr-check-judge': [upholds()], 'pr-check-fixer': [{ writeImpl: 'src/Basket/Seed.cs', result: { fixed: [], notFixed: [], summary: 'tried' } }] };
  const report = JSON.parse(firstCheck(['--json', '--max-rounds', '6', '--fix-first', seed('FLOW-1-1', slowList)], again).stdout);
  assert.deepEqual([report.verdict, report.rounds], ['ESCALATED', 3]);
  const ci = JSON.parse(firstCheck(['--json', '--until', 'major', '--fix-first', seed('CI-1', { ...slowList, title: 'CI check failed: unit' })], { ...others, 'pr-check-flow': [clean('flow')], 'pr-check-judge': [passes], 'pr-check-fixer': [noFix('a flake')] }).stdout);
  assert.deepEqual([ci.verdict, calls()['pr-check-fixer'], calls()['pr-check-judge']], ['PASS', 1, 1]);
  assert.doesNotMatch(prompt('pr-check-fixer', 1), /### Fresh attempt/);
});

test('a problem a worth-it checkpoint put off is dismissed however severe the judge calls it, unless its harm or new evidence says otherwise', () => {
  const file = path.join(repo, '.factory/metrics/council-rounds.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.appendFileSync(file, `${JSON.stringify({ ts: new Date().toISOString(), kind: 'checkpoint', stage: 'pairVerify', step: 'self', story: 'DEMO-1', round: 3, rulings: [{ id: 'LATER-0000000A', title: 'loading the whole order list is slow', outcome: 'follow-up', harm: 'other', reason: 'nobody has that many', raised: [{ member: 'opus', id: 'o-1', file: 'src/Basket/Coupons.cs', line: 1, text: 'loading the whole order list is slow for a buyer with thousands of them' }], problems: [] }] })}\n`);
  try {
    const ruledAs = (over) => JSON.parse(firstCheck(['--json', '--no-fix'], { ...others, 'pr-check-flow': [flowFinds({ ...slowList, newEvidence: 'the largest shop has 90000 orders' })], 'pr-check-judge': [upholds({ severity: 'blocking', followUp: 'page the order list', ...over })] }).stdout);
    // A pair's ruling has a file and other words, and a critic's finding names no file: the judge says which ruling it is.
    const out = ruledAs({ harm: 'other', ruledAs: 'LATER-0000000A' });
    assert.deepEqual([out.verdict, out.score, out.openFindings, out.followUps], ['PASS', 10, [], []]);
    assert.match(prompt('pr-check-judge', 1), /### Already ruled on[\s\S]*`LATER-0000000A`[^\n]*nobody has that many/);
    assert.match(prompt('pr-check-judge', 1), /never a follow-up\.\n[^]*"harm": "<for a problem already ruled on[^]*"ruledAs"[^]*"newEvidence"/);
    assert.match(prompt('pr-check-judge', 1), /the largest shop has 90000 orders/, 'what the critic knows and the ruling did not');
    for (const over of [{ harm: 'data', ruledAs: 'LATER-0000000A' }, { ruledAs: 'LATER-0000000A' }, { harm: 'other', ruledAs: 'LATER-0000000A', newEvidence: 'every shop has one such buyer' }]) assert.equal(ruledAs(over).verdict, 'FAIL', JSON.stringify(over));
  } finally {
    fs.writeFileSync(file, before);
  }
});

test('a minor finding in the app\'s code of a feature is a follow-up and holds nothing down; in tests or records, on the ticket\'s lines, for a bug or where minors are asked for it is fixed', () => {
  const nit = { ...slowList, severity: 'minor', title: 'The label of the total could be shorter', detail: 'it wraps' };
  const minor = (over = {}, { finding = nit, args = ['--no-fix'], lens = 'flow', id = 'FLOW-1-1' } = {}) => JSON.parse(firstCheck(['--json', ...args], { ...others, [`pr-check-${lens}`]: [{ result: { ...clean(lens).result, score: 9, findings: [finding] } }], 'pr-check-judge': [{ result: { score: 9, lensScores: { acceptance: 10, flow: 9, style: 10, 'clean-code': 10 }, summary: 'nit', rulings: [{ id, ruling: 'upheld', severity: 'minor', reason: 'it wraps', fix: 'shorten it', resolves: 'code', ...over }] } }] }).stdout);
  const left = minor();
  assert.deepEqual([left.verdict, left.score, left.openFindings, left.followUps.map((u) => u.title)], ['PASS', 10, [], [nit.title]]);
  const kept = (out) => assert.deepEqual([out.openFindings.length, out.followUps], [1, []], JSON.stringify(out));
  for (const resolves of ['tests', 'records']) kept(minor({ resolves }));
  kept(minor({}, { finding: { ...nit, title: 'Saving a coupon returns HTTP 500' } }));
  kept(minor({ id: 'ACC-1-1' }, { lens: 'acceptance' }));
  kept(minor({}, { args: ['--no-fix', '--until', 'minor'] }));
  // A clean-code breach blocks, whatever the judge calls it.
  const breach = minor({ id: 'CLN-1-1' }, { lens: 'clean-code', finding: { ...nit, rule: 'CC-1', copies: ['src/Basket/Coupons.cs:1', 'src/Basket/Settings.cs:4'] } });
  kept(breach);
  assert.deepEqual([breach.verdict, breach.openFindings[0].severity], ['FAIL', 'blocking']);
  const file = path.join(repo, '.factory/state/board/DEMO-1/meta.json');
  const meta = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(meta), type: 'bug' }));
  try {
    kept(minor());
  } finally {
    fs.writeFileSync(file, meta);
  }
});

test('with --until major a minor finding that comes back uses no fresh attempt up', () => {
  const nit = { id: 'FLOW-1-2', severity: 'minor', title: 'The coupon test has a vague name', detail: 'works', evidence: 'src/Basket/Coupons.cs:1', requirement: '', fix: 'name it' };
  const both = (i) => ({ result: { score: 6, lensScores: {}, summary: 's', rulings: [{ id: `FLOW-${i}-1`, ruling: 'upheld', severity: 'major', reason: 'r', fix: 'f' }, { id: 'FLOW-1-2', ruling: 'upheld', severity: 'minor', reason: 'r', fix: 'f', resolves: 'tests' }] } });
  const major = (i) => ({ ...slowList, title: ['screen', 'button', 'answers', 'wrongly'].map((w) => `${w}${i}`).join(' '), detail: `detail${i}` });
  const run = firstCheck(['--json', '--until', 'major'], { ...others, 'pr-check-flow': [1, 2, 3].map((i) => ({ result: { ...clean('flow').result, score: 6, findings: [major(i), nit] } })).concat(clean('flow')), 'pr-check-judge': [both(1), both(2), both(3), passes], 'pr-check-fixer': [{ writeImpl: 'src/Basket/Nits.cs', result: { fixed: [], notFixed: [], summary: 'x' } }] });
  const out = JSON.parse(run.stdout);
  assert.deepEqual([out.verdict, out.rounds], ['PASS', 4], run.stderr);
  assert.doesNotMatch(prompt('pr-check-fixer', 2) + prompt('pr-check-fixer', 3), /### Fresh attempt/);
});

test('a check killed during the fresh attempt goes on with it, and gets no second one', async () => {
  const progress = () => JSON.parse(fs.readFileSync(path.join(repo, '.factory/state/pr-check/DEMO-1/progress.json'), 'utf8'));
  const r = prCheck(['--json'], {
    ...others,
    'pr-check-flow': [flowFinds(slowList), flowFinds(slowList)],
    'pr-check-judge': [upholds(), upholds({}, 'FLOW-2-1')],
    'pr-check-fixer': [noFix('fine'), { killPidIn: '.factory/state/pr-check/DEMO-1/progress.json' }, { writeImpl: 'src/Basket/Killed.cs', result: { fixed: ['FLOW-1-1'], notFixed: [], summary: 'pages' } }],
  });
  assert.equal(r.signal, 'SIGKILL');
  const { checkRun } = progress().loop;
  spawnSync(process.execPath, ['scripts/pr-check/pr-check.mjs', 'resume'], { cwd: repo, encoding: 'utf8', env: env() });
  await waitFor(() => progress().finishedAt);
  assert.match(prompt('pr-check-fixer', 3), /### Fresh attempt/);
  assert.deepEqual(councilRecords().filter((x) => x.kind === 'gate' && x.step === checkRun).sort((a, b) => a.round - b.round).map((x) => x.action), ['go-on', 'fresh', 'stop']);
});

// Council r1 (T2): the loop itself stops at prCheck.maxCouncilRounds, and a run by hand's --max-rounds overrides it.
test('a check that fixes each problem and meets a new one stops at prCheck.maxCouncilRounds, or at --max-rounds by hand; one that is never fixed stops after its fresh attempt', async () => {
  // The fixture repository sets no limit of its own: the default.
  const { defaultSettings } = await import('../../pipeline/lib/settings.mjs');
  const limit = defaultSettings().prCheck.maxCouncilRounds;
  const numbered = (i) => ({ ...slowList, title: ['screen', 'button', 'answers', 'wrongly'].map((w) => `${w}${i}`).join(' '), detail: `detail${i}` });
  const script = (rounds, problem) => ({
    ...others,
    'pr-check-flow': Array.from({ length: rounds }, (_, i) => flowFinds(problem(i + 1))),
    'pr-check-judge': Array.from({ length: rounds }, (_, i) => upholds({}, `FLOW-${i + 1}-1`)),
    'pr-check-fixer': [{ writeImpl: `src/Basket/Rounds${rounds}.cs`, result: { fixed: [], notFixed: [], summary: 'tried' } }],
  });
  const byHand = JSON.parse(firstCheck(['--json', '--max-rounds', '2'], script(2, numbered)).stdout);
  assert.deepEqual([byHand.verdict === 'PASS', byHand.rounds, calls()['pr-check-judge']], [false, 2, 2]);
  const setting = JSON.parse(firstCheck(['--json'], script(limit, numbered)).stdout);
  assert.deepEqual([setting.verdict === 'PASS', setting.rounds, calls()['pr-check-judge']], [false, limit, limit]);
  const same = JSON.parse(firstCheck(['--json', '--max-rounds', '6'], script(6, () => slowList)).stdout);
  assert.deepEqual([same.verdict, same.rounds], ['ESCALATED', 3]);
});

test('a ticket line and a judge\'s gap open in every round are the same findings: stuck after three rounds, never listed as resolved', () => {
  const gap = (id) => ({ result: { score: 6, lensScores: { acceptance: 6 }, summary: 'open', rulings: [{ id, ruling: 'upheld', severity: 'major', title: 'The retry path is not covered', reason: 'nothing exercises it', fix: 'cover it' }] } });
  const out = JSON.parse(prCheck(['--json', '--max-rounds', '5'], {
    'pr-check-acceptance': [{ result: { lens: 'acceptance', score: 6, summary: 'AC 2', coverage: rowsAc2Unmet, findings: [] } }],
    'pr-check-flow': [clean('flow')],
    'pr-check-style': [clean('style')],
    'pr-check-judge': [gap('flow-coverage-1'), gap('flow-coverage-C1-1-1')],
    'pr-check-fixer': [{ writeImpl: 'src/Basket/Coupons.cs', result: { fixed: [], notFixed: [], summary: 'tried' } }],
  }).stdout);
  assert.deepEqual([out.verdict, out.rounds, out.resolvedFindings], ['ESCALATED', 3, []]);
  assert.deepEqual(out.openFindings.map((f) => f.id).sort(), ['acceptance-criterion-C1-1-2', 'flow-coverage-C1-1-1']);
  assert.match(fs.readFileSync(`${scriptFile}.prompts.log`, 'utf8'), /still open keeps its id: flow-coverage-C1-1-1 \(The retry path is not covered\)/);
});

test('videoExtension: the video\'s own, not one in a repository\'s name', () => {
  assert.equal(videoExtension('https://h/o/P/_apis/git/repositories/Shop.Web/items?path=%2Fv.WEBM&versionDescriptor.version=b', ['.webm', '.mp4']), '.webm');
  assert.equal(videoExtension('https://github.com/user-attachments/assets/1234', ['.webm', '.mp4']), '.mp4');
});

test('subtitlesUrl: the .vtt beside a video, whether the link names the file in its path or its query', () => {
  assert.equal(subtitlesUrl('https://h/a/v.webm?raw=true'), 'https://h/a/v.vtt?raw=true');
  assert.equal(subtitlesUrl('https://h/_git/r?path=%2Fv.webm&version=GBb'), 'https://h/_git/r?path=%2Fv.vtt&version=GBb');
  assert.equal(subtitlesUrl('https://github.com/user-attachments/assets/1234'), null);
});
