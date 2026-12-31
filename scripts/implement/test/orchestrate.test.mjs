// The orchestrated flow's harness against a real throwaway git repo, with agents, the language server
// daemon and the app stack faked in-process: pairs, scope enforcement, escalation, merge order,
// concurrency, limits, diagnostics and UI verification.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { seedTicket } from '../../pipeline/test/fixtures/tickets.mjs';
import { isResolvesQuestion, RESOLVES_ANSWER } from '../../pipeline/test/fixtures/resolves-question.mjs';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { readJsonl } from '../../pipeline/lib/util.mjs';
import { LimitError, callAgent, createContext, orchestrate, runChecks, unitTestRuns, verifyLaterChange } from '../lib/orchestrate.mjs';
import { requiredFor } from '../../feature-verification/lib/required.mjs';
import { cleanCodeSeatAnswer } from '../../pipeline/test/fixtures/clean-code-seat.mjs';

const sh = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const result = (o) => `Working...\nAGENT_RESULT: ${JSON.stringify(o)}\n`;
const approve = () => result({ score: 10, verdict: 'APPROVED', summary: 'ok', findings: [] });
const changes = (file, issue) => result({ verdict: 'CHANGES_REQUESTED', summary: 'no', findings: [{ severity: 'blocking', resolves: 'code', category: 'correctness', file, line: 3, issue, fix: 'do it' }] });
const done = (reason = 'ok') => result({ status: 'done', reason });
const sub = (id, owns, over = {}) => ({ id, goal: `build ${id}`, acceptance: [`${id} works`], owns, dependsOn: [], model: 'sonnet', verify: 'code', modelReason: 'normal', verifyReason: 'code', expectedFiles: 1, expectedLoc: 5, confidence: 0.9, alternatives: [], ...over });
const plan = (subtasks, over = {}) => result({ mode: 'delegate', modeReason: 'several services', splitReason: 'per service', subtasks, ...over });

function makeRepo(storyText = '# DEMO-1: [BE - Catalog.API] - Thing\n\n## Acceptance Criteria\n\n- it works\n') {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orch-')));
  const repo = path.join(tmp, 'demo-1');
  write(repo, 'src/Shared/Common.cs', '// shared\n');
  const storyRel = seedTicket(repo, { key: 'DEMO-1', slug: 'DEMO-1-thing', text: storyText });
  write(repo, '.gitignore', '.factory/state/\nartifacts/\n');
  sh(repo, 'init', '-q', '-b', 'feat/demo-1-thing');
  sh(repo, 'config', 'user.email', 't@example.com');
  sh(repo, 'config', 'user.name', 'T');
  sh(repo, 'add', '-A');
  sh(repo, 'commit', '-qm', 'init');
  return { tmp, repo, storyFile: path.join(repo, storyRel) };
}

function makeConfig(repo, over = {}) {
  const base = loadConfig('implement', repo);
  return {
    ...base,
    agent: { ...base.agent, cmd: null, cli: 'claude', models: { default: null, implementer: null } },
    implement: { ...base.implement, checks: [], unitTests: null, prepareCmd: null, lsp: { enabled: false }, ...over },
    // No worth-it checkpoint, whatever the default: the tests that hold one say when.
    council: { ...base.council, checkpoint: { firstRound: 0, everyRounds: 2 } },
  };
}

const fakeLsp = (over = {}) => ({
  start: async () => ({ ok: true, csharp: 'running' }),
  stop: async (wt) => (fakeLsp.stopped ??= []).push(wt),
  stopAll: async () => {},
  diagnostics: async () => ({ available: false, errors: [], warnings: [] }),
  calls: () => [],
  isReferences: (t) => /referen/.test(t),
  leasedRunning: () => false,
  ...over,
});

// Agents are functions per agent name, consumed in order (the last repeats). Each gets the run options
// and may write files in opts.cwd; it returns the agent's output.
function fakeAgents(script) {
  const calls = [];
  let running = 0;
  const peak = { pairs: 0 };
  const runAgent = async (config, opts) => {
    // Every verifier is a council member: the harness's follow-up question for a missing `resolves` is answered
    // outside the script, so the scripted steps stay the verifier's review rounds.
    if (isResolvesQuestion(opts.task)) return { ok: true, status: 0, timedOut: false, output: RESOLVES_ANSWER, version: 'v1', seconds: 0 };
    const seat = cleanCodeSeatAnswer(opts, script);
    if (seat) return seat;
    // A council member with steps of its own is scripted as `<agent>@<member>`.
    const own = `${opts.name}@${opts.extraEnv?.PIPELINE_COUNCIL_MEMBER}`;
    const key = script[own] ? own : opts.name;
    calls.push({ ...opts, key });
    const steps = script[key] ?? [];
    const n = calls.filter((c) => c.key === key).length - 1;
    const step = steps[Math.min(n, steps.length - 1)];
    if (opts.name === 'pair-implementer') peak.pairs = Math.max(peak.pairs, ++running);
    try {
      const output = step ? await step(opts) : 'nothing';
      return { ok: true, status: 0, timedOut: false, output, version: 'v1', seconds: 0 };
    } finally {
      if (opts.name === 'pair-implementer') running--;
    }
  };
  return { runAgent, calls, peak };
}

function context(env, config, agents, extra = {}) {
  return createContext({
    config,
    key: 'DEMO-1',
    storyFile: env.storyFile,
    branch: 'feat/demo-1-thing',
    worktree: env.repo,
    base: 'main',
    resume: extra.resume,
    from: extra.from,
    deps: { runAgent: agents.runAgent, lsp: extra.lsp ?? fakeLsp(), stack: extra.stack, acquire: extra.acquire ?? (async () => () => {}), questionRound: extra.questionRound },
    log: () => {},
  });
}

const writeIn = (rel, text) => async (opts) => {
  write(opts.cwd, rel, text);
  return done();
};

test('delegate: pairs run at most 2 at a time, dependents branch after their dependency merged, merges follow plan order', async () => {
  const env = makeRepo();
  const config = makeConfig(env.repo, { maxConcurrentPairs: 2 });
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**']), sub('web', ['src/WebApp/**'], { dependsOn: ['api'] }), sub('basket', ['src/Basket.API/**'])])],
    'pair-implementer': [
      async (o) => {
        const id = /subtask "([^"]+)"/.exec(o.task)[1];
        if (id === 'web') assert.ok(fs.existsSync(path.join(o.cwd, 'src/Catalog.API/Api.cs')), 'web starts from the story branch with api merged');
        await sleep(id === 'api' ? 80 : 20);
        write(o.cwd, { api: 'src/Catalog.API/Api.cs', web: 'src/WebApp/Page.cs', basket: 'src/Basket.API/B.cs' }[id], `// ${id}\n`);
        return done();
      },
    ],
    'pair-verifier': [async () => approve()],
  });
  const ctx = context(env, config, agents);
  const r = await orchestrate(ctx);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.mode, 'delegate');
  assert.ok(agents.peak.pairs <= 2, `at most 2 pairs at once (saw ${agents.peak.pairs})`);
  assert.equal(agents.peak.pairs, 2, 'independent subtasks run in parallel');
  const merges = sh(env.repo, 'log', '--merges', '--reverse', '--format=%s').split('\n');
  assert.deepEqual(merges, ['DEMO-1: Merge subtask api', 'DEMO-1: Merge subtask web', 'DEMO-1: Merge subtask basket'], 'plan/dependency order');
  for (const f of ['src/Catalog.API/Api.cs', 'src/WebApp/Page.cs', 'src/Basket.API/B.cs']) assert.ok(fs.existsSync(path.join(env.repo, f)));
  for (const id of ['api', 'web', 'basket']) assert.ok(!fs.existsSync(`${env.repo}--${id}`), `subtask worktree ${id} removed after merge`);
  assert.equal(sh(env.repo, 'branch', '--list', 'feat/demo-1--*'), '', 'subtask branches deleted');

  const plannerCall = agents.calls[0];
  assert.deepEqual([plannerCall.name, plannerCall.mode, plannerCall.noSubagents], ['implementer', 'read', true]);
  const pairCall = agents.calls.find((c) => c.name === 'pair-implementer');
  assert.deepEqual([pairCall.mode, pairCall.noSubagents, pairCall.entry], ['implement', true, 'sonnet'], 'the pair implementer runs on the pool entry its subtask names');
  const verifierCall = agents.calls.find((c) => c.name === 'pair-verifier');
  assert.equal(verifierCall.mode, 'read');
  assert.doesNotMatch(verifierCall.task, /modelReason|normal work|confidence/, 'reasoning never reaches verifiers');
  assert.match(verifierCall.task, /### Diff against the story branch[\s\S]*\+\/\/ (api|basket)/);

  const decisions = readJsonl(path.join(env.repo, '.factory/metrics/decisions.jsonl'));
  const plans = decisions.filter((d) => d.stage === 'implement-plan');
  assert.equal(plans.length, 1);
  assert.deepEqual([plans[0].decision, plans[0].decision_id, plans[0].agent, plans[0].items.length], ['plan-written', ctx.decisionId, 'implementer', 3]);
  assert.ok(plans[0].items.every((i) => i.modelReason && i.verifyReason), 'the reasons behind each subtask choice are in the shared decision log');
  const verdicts = decisions.filter((d) => d.stage === 'implement-verify');
  assert.deepEqual(verdicts.map((d) => [d.subtask, d.decision, d.decision_id === ctx.decisionId]).sort(), [['api', 'approved', true], ['basket', 'approved', true], ['web', 'approved', true]]);
  const runs = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'));
  assert.deepEqual(runs.map((x) => x.subtaskId).sort(), ['api', 'basket', 'web']);
  assert.ok(runs.every((x) => x.approved && x.rounds.length === 1 && x.decisionId === ctx.decisionId && x.actual.files === 1));
});

test('changes requested go verbatim to the next round, then approval', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'v1'), writeIn('src/Catalog.API/Api.cs', 'v2')],
    'pair-verifier': [async () => changes('src/Catalog.API/Api.cs', 'the owner check is missing'), async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.ok(r.ok);
  const second = agents.calls.filter((c) => c.name === 'pair-implementer')[1];
  assert.match(second.task, /### Open findings \(address every blocking one\)[\s\S]*src\/Catalog\.API\/Api\.cs:3 the owner check is missing\n {3}Fix: do it/);
  assert.match(second.task, /Round 2 of at most 12/);
});

test('edits outside owns fail the round without asking the verifier', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [
      async (o) => {
        write(o.cwd, 'src/Catalog.API/Api.cs', 'x');
        write(o.cwd, 'src/Shared/Common.cs', 'changed');
        return done();
      },
      async (o) => {
        write(o.cwd, 'src/Shared/Common.cs', '// shared\n');
        return done();
      },
    ],
    'pair-verifier': [async () => approve()],
  });
  const ctx = context(env, makeConfig(env.repo), agents);
  const r = await orchestrate(ctx);
  assert.ok(r.ok);
  assert.equal(agents.calls.filter((c) => c.name === 'pair-verifier').length, 1, 'the out-of-scope round never reached the verifier');
  assert.match(agents.calls.filter((c) => c.name === 'pair-implementer')[1].task, /src\/Shared\/Common\.cs is outside this subtask's owns/);
  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.equal(run.rounds[0].outOfOwnsEdits, 1);
  assert.deepEqual(run.filesNeededOutsideOwns, ['src/Shared/Common.cs']);
});

test('a pair that exhausts its rounds escalates; a takeover is verified and merged', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [
      async () => plan([sub('api', ['src/Catalog.API/**'])]),
      async (o) => {
        assert.match(o.task, /Escalation for story DEMO-1[\s\S]*still broken/);
        assert.equal(o.cwd, `${env.repo}--api`, 'the takeover happens in the subtask worktree');
        write(o.cwd, 'src/Catalog.API/Api.cs', 'fixed by orchestrator');
        return result({ action: 'takeover', reason: 'spec was fine, pair was not' });
      },
    ],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'try')],
    'pair-verifier': [async () => changes('src/Catalog.API/Api.cs', 'still broken'), async () => approve()],
  });
  const ctx = context(env, makeConfig(env.repo), agents);
  const r = await orchestrate(ctx);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(agents.calls.filter((c) => c.name === 'pair-implementer').length, 2, 'the second one wrote the same again');
  assert.equal(ctx.metrics.takeovers, 1);
  assert.equal(fs.readFileSync(path.join(env.repo, 'src/Catalog.API/Api.cs'), 'utf8'), 'fixed by orchestrator');
  assert.equal(readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0].escalation, 'takeover');
});

test('a second failure fails the story with every finding; the subtask worktree is kept for debugging', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])]), async () => result({ action: 'fail', reason: 'needs a split' })],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'try')],
    'pair-verifier': [async () => changes('src/Catalog.API/Api.cs', 'wrong')],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'pair-exhausted');
  assert.match(r.reason, /subtask api was not approved: needs a split/);
  assert.equal(r.findings.filter((f) => f.issue === 'wrong').length, 1, 'the pair wrote the same again, so nobody judged it a second time');
  assert.ok(r.findings.every((f) => f.subtask === 'api'));
  assert.ok(fs.existsSync(`${env.repo}--api`));
});

test('the agent-run budget is a hard stop', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'x')],
    'pair-verifier': [async () => changes('src/Catalog.API/Api.cs', 'no')],
  });
  const ctx = context(env, makeConfig(env.repo, { maxAgentRunsPerStory: 4 }), agents);
  const r = await orchestrate(ctx);
  assert.deepEqual([r.ok, r.outcome], [false, 'limit-agent-runs']);
  assert.equal(agents.calls.length, 4);
  assert.equal(ctx.metrics.limitHit, 'limit-agent-runs');
});

// A self-mode story whose first run stopped at its budget: the implementer's work is committed and no verifier sat. Then
// `between` changes the repository, and the resumed run has nothing left to write.
async function resumeStopped(between = () => {}, { resume = true } = {}) {
  const env = makeRepo();
  sh(env.repo, 'branch', 'main');
  const selfPlan = async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['src/Catalog.API/**']), id: 'self' }] });
  // The plan, the implementer and the seat selection's two runs.
  const first = fakeAgents({ implementer: [selfPlan, writeIn('src/Catalog.API/Api.cs', 'x')], 'pair-verifier': [async () => assert.fail('the budget ends before a verifier')] });
  assert.equal((await orchestrate(context(env, makeConfig(env.repo, { maxAgentRunsPerStory: 4 }), first))).outcome, 'limit-agent-runs');
  assert.ok(sh(env.repo, 'ls-files').split('\n').includes('src/Catalog.API/Api.cs'), 'the stopped run committed its work');
  between(env);
  const isPlan = (o) => /"mode"/.test(o.task);
  const again = fakeAgents({ implementer: [async (o) => (isPlan(o) ? selfPlan() : done())], 'pair-verifier': [async () => approve()] });
  const ctx = context(env, makeConfig(env.repo), again, { resume });
  const r = await orchestrate(ctx);
  return { r, verifier: again.calls.filter((c) => c.name === 'pair-verifier') };
}
const planOf = (env) => path.join(env.repo, '.factory/state/implement/DEMO-1.plan.json');

test('a resumed self-mode story is measured from where it started: work the interrupted run committed is judged, not missing', async () => {
  const { r, verifier } = await resumeStopped();
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(verifier.length, 1, 'one round');
  assert.match(verifier[0].task, /src\/Catalog\.API\/Api\.cs/);
});

test('what landed on the base before a run was resumed is not judged as the story\'s', async () => {
  const { r, verifier } = await resumeStopped(({ repo }) => {
    sh(repo, 'checkout', '-q', 'main');
    write(repo, 'src/Other/Ticket.cs', '// another ticket\n');
    sh(repo, 'add', '-A');
    sh(repo, 'commit', '-qm', 'another ticket');
    sh(repo, 'checkout', '-q', 'feat/demo-1-thing');
    sh(repo, 'merge', '-q', '--no-edit', 'main');
  });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(verifier[0].task, /src\/Catalog\.API\/Api\.cs/);
  assert.doesNotMatch(verifier[0].task, /src\/Other\/Ticket\.cs/);
});

test('a story resumed without its plan, or started again after a limit, has the stopped run\'s work judged too', async () => {
  for (const [between, extra] of [[(env) => fs.rmSync(planOf(env)), { resume: true }], [() => {}, { resume: false }]]) {
    const { r, verifier } = await resumeStopped(between, extra);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(verifier.length, 1, 'one round');
    assert.match(verifier[0].task, /src\/Catalog\.API\/Api\.cs/);
  }
});

test('a delivered story that runs again must change something since its delivery: an implementer that does nothing is never approved on the old work', async () => {
  const env = makeRepo();
  sh(env.repo, 'branch', 'main');
  write(env.repo, 'src/Catalog.API/Api.cs', 'delivered');
  sh(env.repo, 'add', '-A');
  sh(env.repo, 'commit', '-qm', 'delivered');
  const delivered = sh(env.repo, 'rev-parse', 'HEAD');
  const again = async (implementer) => {
    const agents = fakeAgents({ implementer: [async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['src/Catalog.API/**']), id: 'self' }] }), implementer], 'pair-verifier': [async () => approve()] });
    const r = await orchestrate(context(env, makeConfig(env.repo), agents, { from: delivered }));
    return [r.outcome ?? 'ok', agents.calls.filter((c) => c.name === 'pair-verifier').length];
  };
  assert.deepEqual(await again(async () => done()), ['pair-exhausted', 0]);
  assert.deepEqual(await again(writeIn('src/Catalog.API/Api.cs', 'fixed')), ['ok', 1]);
});

test('the factory\'s own records on the branch are no change of the story: no verifier is asked to approve them', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ implementer: [async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['**']), id: 'self' }] }), writeIn('.factory/metrics/decisions.jsonl', '{}\n')], 'pair-verifier': [async () => approve()] });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.equal(r.outcome, 'pair-exhausted');
  assert.equal(agents.calls.filter((c) => c.name === 'pair-verifier').length, 0);
});

test('a council sitting takes its run when its first seat is asked for: a run asked for while the seat waits for a slot cannot cut it short', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ 'pair-verifier': [async () => approve()], 'pair-implementer': [async () => done()] });
  let slot;
  const ctx = context(env, makeConfig(env.repo, { maxAgentRunsPerStory: 1 }), agents, { acquire: () => new Promise((resolve) => (slot = () => resolve(() => {}))) });
  const seat = (name) => callAgent(ctx, { role: 'verifier', name: 'pair-verifier', task: 'judge', mode: 'read', entry: ctx.config.models.pool[0].name, cwd: env.repo, timeoutSec: 60, step: 'api', round: 1, member: name });
  const first = seat('opus');
  await assert.rejects(callAgent(ctx, { role: 'pairImplementer', name: 'pair-implementer', task: 'build', mode: 'implement', cwd: env.repo, timeoutSec: 60 }), LimitError);
  slot();
  await first;
  const second = seat('sol');
  slot();
  await second;
  assert.deepEqual([ctx.runsSpent, ctx.metrics.agentRuns], [1, 2]);
});

test('a council of one and the clean-code seat beside it are one sitting', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ implementer: [async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['src/Catalog.API/**']), id: 'self' }] }), writeIn('src/Catalog.API/Api.cs', 'x')], 'pair-verifier': [async () => approve()] });
  const ctx = context(env, makeConfig(env.repo), agents);
  assert.ok((await orchestrate(ctx)).ok);
  // The plan, the seat selection's two runs, the implementer, and one sitting of two seats.
  assert.deepEqual([ctx.runsSpent, ctx.metrics.agentRuns], [5, 6]);
});

test('a spent budget while a later change is verified ends the story at its limit, never as a crash', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ 'pair-verifier': [async () => approve()] });
  const ctx = context(env, makeConfig(env.repo, { maxAgentRunsPerStory: 1 }), agents);
  ctx.plan = { subtasks: [] };
  ctx.runsSpent = 1;
  const before = sh(env.repo, 'rev-parse', 'HEAD');
  write(env.repo, 'src/Catalog.API/Api.cs', 'fixed');
  sh(env.repo, 'add', '-A');
  sh(env.repo, 'commit', '-qm', 'fix');
  const r = await verifyLaterChange(ctx, { base: before, label: 'pr-check-return-1-1', why: 'fix' });
  assert.deepEqual([r.ok, r.outcome], [false, 'limit-agent-runs']);
});

test('a plan that breaks the rules is sent back once, then the story fails; too many subtasks fails at once', async () => {
  const env = makeRepo();
  const bad = fakeAgents({ implementer: [async () => plan([sub('a', ['src/A/**']), sub('b', ['src/A/x.cs'])])] });
  const r = await orchestrate(context(env, makeConfig(env.repo), bad));
  assert.deepEqual([r.ok, r.outcome], [false, 'plan-rejected']);
  assert.equal(bad.calls.length, 2);
  assert.match(bad.calls[1].task, /previous plan was rejected[\s\S]*both own files/);
  const decisions = readJsonl(path.join(env.repo, '.factory/metrics/decisions.jsonl')).filter((d) => d.stage === 'implement-plan');
  assert.deepEqual(decisions.map((d) => [d.round, d.decision, d.decision_id]), [[1, 'plan-rejected', null], [2, 'plan-rejected', null]]);
  assert.match(decisions[0].reason, /both own files/);

  const env2 = makeRepo();
  const big = fakeAgents({ implementer: [async () => plan(['a', 'b', 'c', 'd', 'e'].map((id) => sub(id, [`src/${id}/**`])))] });
  const r2 = await orchestrate(context(env2, makeConfig(env2.repo), big));
  assert.equal(r2.outcome, 'plan-rejected');
  assert.match(r2.reason, /^split the story/);
  assert.equal(big.calls.length, 1, 'no second chance');
});

test('language server errors in changed files block approval even when the verifier approves', async () => {
  const env = makeRepo();
  let n = 0;
  const lsp = fakeLsp({ diagnostics: async (wt, files) => ({ available: true, errors: n++ === 0 ? [{ file: files[0], line: 7, col: 2, code: 'CS0103', message: 'name does not exist' }] : [], warnings: [{ file: files[0], line: 1, message: 'unused' }] }) });
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'a'), writeIn('src/Catalog.API/Api.cs', 'b')],
    'pair-verifier': [async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { lsp }));
  assert.ok(r.ok);
  const impl = agents.calls.filter((c) => c.name === 'pair-implementer');
  assert.equal(impl.length, 2, 'the approval with errors did not count');
  assert.match(impl[1].task, /src\/Catalog\.API\/Api\.cs:7 compiler\/analyzer error CS0103: name does not exist/);
  assert.match(impl[1].task, /Language server diagnostics[\s\S]*warning src\/Catalog\.API\/Api\.cs:1: unused/);
  assert.match(agents.calls.filter((c) => c.name === 'pair-verifier')[0].task, /error src\/Catalog\.API\/Api\.cs:7:2 CS0103/);
  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual(run.rounds.map((x) => [x.verdict, x.diagnostics.errors]), [['CHANGES_REQUESTED', 1], ['APPROVED', 0]]);
});

// Council C1: CAT-1 recorded signatureChangesWithoutReferences and nothing else happened.
test('a round that changes signatures without find-references gets a finding the implementer must answer, once, before the verifier sits', async () => {
  const env = makeRepo();
  const lsp = fakeLsp({ leasedRunning: () => true, calls: () => [] });
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'public class Api {\n    public int GetBrandMates(int id, int count) => 0;\n}\n'), writeIn('src/Catalog.API/Api.cs', 'public class Api {\n    public int GetBrandMates(int id, int count) => 1;\n}\n')],
    'pair-verifier': [async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { lsp }));
  assert.ok(r.ok);
  const impl = agents.calls.filter((c) => c.name === 'pair-implementer');
  assert.equal(impl.length, 2, 'the implementer answered the code-intelligence finding');
  assert.match(impl[1].task, /without running lsp_find_references/);
  // It answers before the verifier sits (council C11, Sol 2): one verifier run, and its approval ends the pair.
  assert.equal(agents.calls.filter((c) => c.name === 'pair-verifier').length, 1);
  assert.match(agents.calls.filter((c) => c.name === 'pair-verifier')[0].task, /Signatures this diff adds or changes[\s\S]*GetBrandMates/);
  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual(run.rounds.map((x) => x.verdict), ['APPROVED']);
  assert.match(run.rounds[0].codeIntelligence.signatures.join(' '), /GetBrandMates/);
});

// Dogfood C2 crash injection: a resumed story ran a lone implementer with no verifier pair.
test('a resumed story keeps the interrupted run\'s plan and runs its verifier pair, without planning again', async () => {
  const env = makeRepo();
  const planFile = path.join(env.repo, '.factory/state/implement/DEMO-1.plan.json');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  const { validatePlan } = await import('../lib/plan.mjs');
  const v = validatePlan({ mode: 'delegate', modeReason: 'several services', splitReason: 'per service', subtasks: [sub('api', ['src/Catalog.API/**'])] }, { storyText: fs.readFileSync(env.storyFile, 'utf8') });
  assert.ok(v.ok, JSON.stringify(v.errors));
  fs.writeFileSync(planFile, JSON.stringify({ decisionId: '0123456789abcdef', ...v.plan }));
  const agents = fakeAgents({
    implementer: [async () => assert.fail('no new plan')],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'a')],
    'pair-verifier': [async () => approve()],
  });
  const ctx = createContext({ config: makeConfig(env.repo), key: 'DEMO-1', storyFile: env.storyFile, branch: 'feat/demo-1-thing', worktree: env.repo, base: 'main', resume: true, deps: { runAgent: agents.runAgent, lsp: fakeLsp(), acquire: async () => () => {} }, log: () => {} });
  const r = await orchestrate(ctx);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(ctx.decisionId, '0123456789abcdef');
  assert.equal(agents.calls.filter((c) => c.name === 'pair-verifier').length, 1);
});

test('ui subtasks lease one stack slot for the whole pair, rebuild only changes each round, pass screenshots back, then bring it down and release it', async () => {
  const env = makeRepo('# DEMO-1: [FE - WebApp] - Page\n');
  fs.mkdirSync(path.join(env.repo, '.factory/stack/scenarios/promo'), { recursive: true });
  const stackCalls = [];
  const stack = {
    leaseUntil: async (owner) => (stackCalls.push(['lease', owner]), { ok: true, slot: 3, webappUrl: 'http://localhost:5333' }),
    teststack: async (wt, slot, args) => (stackCalls.push([path.basename(wt), slot, ...args]), { status: 0, stdout: '{}', stderr: '' }),
    release: async (slot) => stackCalls.push(['release', slot]),
    renew: async () => true,
  };
  const agents = fakeAgents({
    implementer: [async () => plan([sub('web', ['src/WebApp/**'], { verify: 'ui', scenario: 'promo' })])],
    'pair-implementer': [writeIn('src/WebApp/Page.razor', 'v1'), writeIn('src/WebApp/Page.razor', 'v2')],
    'pair-ui-verifier': [
      async (o) => {
        const dir = /Save every screenshot under (\S+?) \(/.exec(o.task)[1];
        fs.writeFileSync(path.join(dir, 'cart.png'), 'png');
        return result({ verdict: 'CHANGES_REQUESTED', summary: 'hidden', findings: [{ severity: 'blocking', resolves: 'code', screenshot: path.join(dir, 'cart.png'), issue: 'button hidden' }] });
      },
      async () => approve(),
    ],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { stack }));
  assert.ok(r.ok, JSON.stringify(r));
  const v = agents.calls.find((c) => c.name === 'pair-ui-verifier');
  assert.equal(v.mode, 'verify');
  assert.equal(v.entry, 'opus', 'the UI verifier runs on its own pool entry (models.agents.pair-ui-verifier)');
  assert.match(v.task, /running at http:\/\/localhost:5333/);
  const second = agents.calls.filter((c) => c.name === 'pair-implementer')[1];
  assert.match(second.task, /Screenshot: .*artifacts\/pairs\/DEMO-1\/web\/round-1\/cart\.png/);
  assert.match(second.task, /Screenshots the UI verifier took[\s\S]*cart\.png/);
  assert.deepEqual(
    stackCalls.map((c) => c.join(' ')),
    // Round 1: rebuild-changed before up (so up finds stamped images), then the scenario. Round 2 keeps the
    // slot and the running stack: only rebuild-changed and the scenario. Down and release once, at the end.
    ['lease DEMO-1--web', `demo-1--web 3 rebuild-changed --base ${stackCalls[1][4]}`, 'demo-1--web 3 up', 'demo-1--web 3 load promo', `demo-1--web 3 rebuild-changed --base ${stackCalls[1][4]}`, 'demo-1--web 3 load promo', 'demo-1--web 3 down', 'release 3'],
  );
  assert.equal(fs.readFileSync(path.join(env.repo, 'src/WebApp/Page.razor'), 'utf8'), 'v2', "the implementer's last round is merged");
});

test('ui subtasks see the mockups; the verifier compares renders with the app every round and design findings reach the implementer with both screenshots', async () => {
  const story = '# DEMO-1: [FE - WebApp] - Coupon page\n\n## Acceptance Criteria\n\n- it works\n';
  const env = makeRepo(story);
  seedTicket(env.repo, { key: 'DEMO-1', slug: 'DEMO-1-thing', text: story, mockups: { 'DEMO-1-coupon/README.md': '# Screens\n', 'DEMO-1-coupon/Main.dc.html': '<x-dc></x-dc>' } });
  const mockDir = path.join(env.repo, '.factory/state', 'board', 'DEMO-1', 'mockups', 'DEMO-1-coupon');
  const stack = { leaseUntil: async () => ({ ok: true, slot: 1, webappUrl: 'http://localhost:5111' }), teststack: async () => ({ status: 0, stdout: '', stderr: '' }), release: async () => {}, renew: async () => true };
  const renders = [];
  const renderMockups = async (o) => {
    renders.push(o);
    fs.mkdirSync(o.outDir, { recursive: true });
    const png = path.join(o.outDir, 'DEMO-1-coupon__Main.png');
    fs.writeFileSync(png, 'png');
    return { ok: true, sha: 'abc', cached: renders.length > 1, entries: [{ kind: 'screen', source: path.join(mockDir, 'Main.dc.html'), screen: 'Main.dc.html', title: 'Coupon', state: 'default', png }] };
  };
  const agents = fakeAgents({
    implementer: [async () => plan([sub('web', ['src/WebApp/**'], { verify: 'ui' })])],
    'pair-implementer': [
      async (o) => (write(o.cwd, 'src/WebApp/Page.razor', 'v1'), result({ status: 'done', reason: 'ok', mockupScreens: ['Main.dc.html (default)'] })),
      writeIn('src/WebApp/Page.razor', 'v2'),
    ],
    'pair-ui-verifier': [
      async (o) => {
        const dir = /Save every screenshot under (\S+?) \(/.exec(o.task)[1];
        const mockup = /- Main\.dc\.html \(Coupon\), state default: (\S+)/.exec(o.task)[1];
        fs.writeFileSync(path.join(dir, 'actual-Main.png'), 'png');
        return result({ verdict: 'CHANGES_REQUESTED', summary: 'label differs', findings: [{ severity: 'blocking', resolves: 'code', category: 'design', file: 'src/WebApp/Page.razor', mockup, actual: path.join(dir, 'actual-Main.png'), issue: 'button says Apply, mockup says Apply coupon', fix: 'use the mockup copy' }] });
      },
      async () => approve(),
    ],
  });
  const ctx = context(env, makeConfig(env.repo), agents, { stack });
  ctx.deps.renderMockups = renderMockups;
  const r = await orchestrate(ctx);
  assert.ok(r.ok, JSON.stringify(r));

  const planner = agents.calls.find((c) => c.name === 'implementer');
  assert.match(planner.task, /### Mockups/);
  assert.ok(planner.task.includes(path.join(mockDir, 'Main.dc.html')), 'the planner gets the absolute mockup files');
  assert.match(planner.task, /name the mockup screens and states it builds in its acceptance criteria/);
  const [first, second] = agents.calls.filter((c) => c.name === 'pair-implementer');
  assert.ok(first.task.includes(path.join(mockDir, 'README.md')) && first.task.includes(path.join(mockDir, 'Main.dc.html')));
  assert.match(first.task, /Match them: layout, copy, labels, states/);
  assert.match(first.task, /"mockupScreens"/);
  assert.equal(first.extraEnv.PIPELINE_STORY_SOURCES.split(path.delimiter).at(-1), 'DEMO-1', "the story's own ticket is handed to every agent");

  const v = agents.calls.find((c) => c.name === 'pair-ui-verifier');
  assert.match(v.task, /### Mockups: compare the app with the design/);
  assert.match(v.task, /The implementer says it built: Main\.dc\.html \(default\)/);
  assert.match(v.task, /"category": "design"/);
  assert.match(v.task, /node scripts\/implement\/mockups\.mjs diff/);

  // Rendered once per round into the round's mockup/ folder, from one cache.
  assert.deepEqual(renders.map((o) => path.relative(env.repo, o.outDir)), [path.join('artifacts/pairs/DEMO-1/web/round-1/mockup'), path.join('artifacts/pairs/DEMO-1/web/round-2/mockup')]);
  assert.equal(new Set(renders.map((o) => o.cacheDir)).size, 1);
  assert.deepEqual(renders[0].files.map((f) => path.basename(f)).sort(), ['Main.dc.html', 'README.md']);

  // The design finding goes to the next round with the mockup render and the app screenshot.
  assert.match(second.task, /\[design\] src\/WebApp\/Page\.razor button says Apply/);
  assert.match(second.task, /Mockup: .*round-1\/mockup\/DEMO-1-coupon__Main\.png/);
  assert.match(second.task, /Actual: .*round-1\/actual-Main\.png/);
  assert.match(second.task, /Renders of the mockup screens the UI verifier compared with last round:\n- .*DEMO-1-coupon__Main\.png/);
  assert.doesNotMatch(second.task, /Screenshots the UI verifier took[^\n]*\n- [^\n]*mockup\n/, 'the mockup folder is not a screenshot');

  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual(run.rounds.map((x) => x.designFindings), [1, 0]);
  assert.equal(run.designFindings, 1);
  const verdicts = readJsonl(path.join(env.repo, '.factory/metrics/decisions.jsonl')).filter((d) => d.stage === 'implement-verify');
  assert.deepEqual(verdicts.map((d) => d.design_findings), [1, 0]);
  assert.match(verdicts[0].items[0].mockup, /DEMO-1-coupon__Main\.png$/);
});

test('a ticket with mockups is a UI story; its code subtasks still get no mockups', async () => {
  const env = makeRepo();
  seedTicket(env.repo, { key: 'DEMO-1', slug: 'DEMO-1-thing', text: '# DEMO-1: [BE - Catalog.API] - Thing\n', mockups: { 'DEMO-1-x/Main.dc.html': '<x-dc></x-dc>' } });
  const agents = fakeAgents({ implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])], 'pair-implementer': [writeIn('src/Catalog.API/A.cs', 'x')], 'pair-verifier': [async () => approve()] });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.ok(r.ok, JSON.stringify(r));
  const [planCall, ...rest] = agents.calls;
  assert.match(planCall.task, /This IS a UI story[\s\S]*### Mockups/, 'mockups make the [BE] ticket a UI story for the planner');
  for (const c of rest) assert.doesNotMatch(c.task, /### Mockups/, c.name);
});

test('nits and scope: disputes go to the next verifier, accepted ones stop blocking, re-asserted twice stays blocking, follow-ups are recorded', async () => {
  const env = makeRepo();
  const bug = { severity: 'blocking', resolves: 'code', category: 'correctness', file: 'src/Catalog.API/Api.cs', line: 3, issue: 'the owner check is missing', fix: 'add it' };
  const nit = { severity: 'blocking', resolves: 'code', category: 'style', file: 'src/Catalog.API/Api.cs', line: 1, issue: 'rename x to total', fix: 'rename' };
  const label = { severity: 'blocking', resolves: 'code', category: 'correctness', file: 'src/Catalog.API/Api.cs', line: 2, issue: 'the response field must be Total', fix: 'rename the field' };
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])]), async () => result({ action: 'fail', reason: 'give up' })],
    'pair-implementer': [
      writeIn('src/Catalog.API/Api.cs', 'v1'),
      async (o) => (write(o.cwd, 'src/Catalog.API/Api.cs', 'v2'), result({ status: 'done', reason: 'fixed the bug', disputes: [{ finding: 'api-r1-2', kind: 'nit', reason: 'AC 1 says nothing about naming' }, { finding: 'the response field must be Total', kind: 'out-of-scope', reason: 'no AC names the field' }], followUps: [{ title: 'Rename legacy totals', reason: 'confusing names across Catalog.API' }] })),
      async (o) => (write(o.cwd, 'src/Catalog.API/Api.cs', 'v3'), result({ status: 'done', reason: 'no', disputes: [{ finding: 'api-r1-3', kind: 'out-of-scope', reason: 'still no AC' }] })),
      async (o) => (write(o.cwd, 'src/Catalog.API/Api.cs', 'v4'), result({ status: 'done', reason: 'no', disputes: [{ finding: 'api-r1-3', kind: 'out-of-scope', reason: 'still no AC' }] })),
    ],
    'pair-verifier': [
      async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'three', findings: [bug, nit, label] }),
      // Accepts the nit, re-asserts the field name with evidence.
      async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'field', disputes: [{ finding: 'api-r1-2', decision: 'accepted' }, { finding: 'api-r1-3', decision: 'reasserted', evidence: 'AC 2: the API returns Total' }], findings: [{ ...label, id: 'api-r1-3', evidence: 'AC 2: the API returns Total' }] }),
      async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'field', findings: [{ ...label, id: 'api-r1-3', evidence: 'AC 2 again' }] }),
      // After two re-assertions the dispute is overruled: raised again without evidence, it still blocks.
      async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'field', findings: [{ ...label, id: 'api-r1-3' }] }),
    ],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo, { maxCouncilRounds: 4 }), agents));
  assert.equal(r.ok, false);
  const impl = agents.calls.filter((c) => c.name === 'pair-implementer');
  const ver = agents.calls.filter((c) => c.name === 'pair-verifier');
  assert.match(impl[1].task, /\[id api-r1-2\] src\/Catalog\.API\/Api\.cs:1 rename x to total/);
  assert.match(impl[1].task, /Do not act on nits/);
  assert.match(impl[1].task, /"disputes": \[\{"finding"/);
  assert.match(ver[1].task, /### Disputes from the implementer[\s\S]*- api-r1-2 \(nit\): "rename x to total"\n {2}Implementer: AC 1 says nothing about naming/);
  assert.match(ver[1].task, /- api-r1-3 \(out-of-scope\)/);
  assert.match(impl[2].task, /Re-asserted after your dispute \(1x\): verifier: AC 2: the API returns Total/);
  assert.match(impl[3].task, /Re-asserted after your dispute \(2x\): verifier: AC 2 again It can no longer be disputed/);
  assert.match(ver[3].task, /api-r1-3: "the response field must be Total" was re-asserted 2 times; the implementer's new dispute is overruled/);

  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual(run.rounds.map((x) => [x.verdict, x.disputes.accepted, x.disputes.reasserted, x.disputes.overruled, x.disputes.followUps]), [['CHANGES_REQUESTED', 0, 0, 0, 0], ['CHANGES_REQUESTED', 1, 1, 0, 1], ['CHANGES_REQUESTED', 0, 1, 0, 0], ['CHANGES_REQUESTED', 0, 0, 1, 0]]);
  assert.deepEqual(run.followUps.map((u) => [u.title, u.subtask, u.round]), [['Rename legacy totals', 'api', 2]]);
  const verdicts = readJsonl(path.join(env.repo, '.factory/metrics/decisions.jsonl')).filter((d) => d.stage === 'implement-verify');
  assert.deepEqual(verdicts[1].disputes.map((d) => [d.finding, d.kind, d.ruling]), [['api-r1-2', 'nit', 'accepted'], ['api-r1-3', 'out-of-scope', 'reasserted']]);
  assert.deepEqual(verdicts[1].follow_ups, [{ title: 'Rename legacy totals', reason: 'confusing names across Catalog.API' }]);
  assert.deepEqual(verdicts[1].items[0].dispute, { kind: 'out-of-scope', ruling: 'reasserted' });
});

test('a disputed nit the verifier raises again without evidence does not block', async () => {
  const env = makeRepo();
  const nit = { severity: 'blocking', resolves: 'code', category: 'style', file: 'src/Catalog.API/Api.cs', line: 1, issue: 'rename x to total', fix: 'rename' };
  const agents = fakeAgents({
    implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])],
    'pair-implementer': [writeIn('src/Catalog.API/Api.cs', 'v1'), async (o) => (write(o.cwd, 'src/Catalog.API/Api.cs', 'v2'), result({ status: 'done', reason: 'ok', disputes: [{ finding: 'api-r1-1', kind: 'nit', reason: 'naming is not in any AC' }] }))],
    'pair-verifier': [async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'nit', findings: [nit] }), // Its low score is explained by the dispute it lost.
      async () => result({ score: 8, verdict: 'CHANGES_REQUESTED', summary: 'nit', findings: [{ ...nit, id: 'api-r1-1' }] })],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.ok(r.ok, JSON.stringify(r));
  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual(run.rounds.map((x) => [x.verdict, x.disputes.nit, x.disputes.accepted]), [['CHANGES_REQUESTED', 0, 0], ['APPROVED', 1, 1]]);
});

test('verify "ui" is rejected for a non-UI story', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ implementer: [async () => plan([sub('web', ['src/WebApp/**'], { verify: 'ui' })])] });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.equal(r.outcome, 'plan-rejected');
  assert.match(agents.calls[1].task, /verify "ui" is only allowed for UI stories/);
});

test('self mode: the orchestrator implements in the story worktree and a verifier approves', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [async () => result({ mode: 'self', modeReason: 'one file' }), writeIn('src/Catalog.API/Api.cs', 'self')],
    'pair-verifier': [async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.deepEqual([r.ok, r.mode], [true, 'self']);
  // The implementer's second run (the first planned); the stage orchestrator's council picks are runs of their own.
  const impl = agents.calls.filter((c) => c.name === 'implementer')[1];
  assert.deepEqual([impl.name, impl.mode, impl.cwd, impl.entry], ['implementer', 'implement', env.repo, 'opus']);
  assert.match(sh(env.repo, 'log', '-1', '--format=%s'), /DEMO-1: self \(round 1\)/);
});

test('merge conflicts go to the orchestrator in the story worktree', async () => {
  const env = makeRepo();
  const agents = fakeAgents({
    implementer: [
      async () => plan([sub('api', ['src/Catalog.API/**'])]),
      async (o) => {
        assert.match(o.task, /Merge conflict in story DEMO-1[\s\S]*src\/Catalog\.API\/Api\.cs/);
        assert.equal(o.cwd, env.repo);
        write(o.cwd, 'src/Catalog.API/Api.cs', 'resolved');
        sh(o.cwd, 'add', '-A');
        sh(o.cwd, 'commit', '-q', '--no-edit');
        return done();
      },
    ],
    'pair-implementer': [
      async (o) => {
        write(o.cwd, 'src/Catalog.API/Api.cs', 'from pair');
        // Meanwhile someone changes the same file on the story branch.
        write(env.repo, 'src/Catalog.API/Api.cs', 'from story');
        sh(env.repo, 'add', '-A');
        sh(env.repo, 'commit', '-qm', 'concurrent change');
        return done();
      },
    ],
    'pair-verifier': [async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents));
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(env.repo, 'src/Catalog.API/Api.cs'), 'utf8'), 'resolved');
  assert.deepEqual(readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0].mergeConflictFiles, ['src/Catalog.API/Api.cs']);
});

test('unitTestRuns: the unit tests of every service with changed files, and of the services that depend on them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'impl-ut-'));
  for (const dir of ['tests/Basket.UnitTests', 'tests/Application.UnitTests']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  const config = {
    root,
    implement: { unitTests: { cmd: 'run-tests {project} --for {service}' } },
    project: {
      services: [
        { name: 'Basket.API', kind: 'backend', paths: ['src/Basket.API/**'], unitTests: 'tests/Basket.UnitTests' },
        { name: 'Identity.API', kind: 'backend', paths: ['src/Identity.API/**'], unitTests: 'tests/Application.UnitTests' },
        { name: 'Webhooks.API', kind: 'backend', paths: ['src/Webhooks.API/**'], unitTests: 'tests/Application.UnitTests', dependsOn: ['EventBus'] },
        { name: 'Catalog.API', kind: 'backend', paths: ['src/Catalog.API/**'], unitTests: 'tests/Catalog.UnitTests' },
        { name: 'EventBus', kind: 'library', paths: ['src/EventBus/**'] },
        { name: 'Docs site', kind: 'frontend', paths: ['site/**'], unitTests: 'npm test --prefix site' },
      ],
    },
  };
  const targets = (files, c = config, notes = []) => unitTestRuns(c, files, { cwd: root, log: (m) => notes.push(m) }).map((r) => r.target);
  assert.deepEqual(targets(['src/Identity.API/Configuration/Config.cs']), ['tests/Application.UnitTests']);
  assert.deepEqual(targets(['src/Basket.API/A.cs', 'src/Identity.API/B.cs', 'src/Webhooks.API/C.cs']), ['tests/Application.UnitTests', 'tests/Basket.UnitTests'], 'one run per target, however many services share it');
  assert.deepEqual(targets(['src/Identity.APIX/A.cs', 'docs/a.md']), [], 'a file must be inside a service');
  assert.deepEqual(targets(['src/EventBus/Bus.cs']), ['tests/Application.UnitTests'], "a library's change runs the tests of the services that depend on it");
  assert.equal(unitTestRuns(config, ['src/Basket.API/A.cs'], { cwd: root })[0].cmd, 'run-tests tests/Basket.UnitTests --for Basket.API');
  assert.deepEqual(unitTestRuns(config, ['site/index.html'], { cwd: root }), [{ service: 'Docs site', target: 'npm test --prefix site', cmd: 'npm test --prefix site' }], 'a whole command is run as it is');
  const notes = [];
  assert.deepEqual(targets(['src/Catalog.API/A.cs'], config, notes), []);
  assert.match(notes[0], /unit tests of Catalog\.API skipped: tests\/Catalog\.UnitTests does not exist/);
  assert.deepEqual(targets(['src/Basket.API/A.cs'], { ...config, implement: { unitTests: { cmd: null } } }, notes), []);
  assert.match(notes[1], /implement\.unitTests\.cmd is not configured/);
  assert.deepEqual(targets(['src/Basket.API/A.cs'], { root, implement: {}, project: { services: [] } }), [], 'no project model: nothing to run, nothing to fail');
  fs.rmSync(root, { recursive: true, force: true });
});

test('runChecks with nothing configured runs nothing, says so once and passes', async () => {
  const logs = [];
  const ctx = { s: { checks: [], timeoutsSec: { checks: 5 } }, config: { root: os.tmpdir(), implement: {}, project: { services: [] } }, abort: new AbortController(), log: (m) => logs.push(m) };
  assert.deepEqual(await runChecks(ctx, os.tmpdir(), ['a/b.rs']), { ok: true, output: '(no checks configured)' });
  await runChecks(ctx, os.tmpdir(), ['a/b.rs']);
  assert.equal(logs.filter((m) => /no build checks configured \(implement\.checks\)/.test(m)).length, 1);
});

test('a plan may name only an existing app-stack scenario; a stack that does not come up is never disputed into an approval (dogfood step 5)', async () => {
  const env = makeRepo('# DEMO-1: [FE - WebApp] - Page\n');
  fs.mkdirSync(path.join(env.repo, '.factory/stack/scenarios/promo'), { recursive: true });
  const stack = {
    leaseUntil: async () => ({ ok: true, slot: 2, webappUrl: 'http://localhost:5222' }),
    teststack: async (wt, slot, args) => (args[0] === 'load' ? { status: 3, stdout: '', stderr: 'invalid scenario' } : { status: 0, stdout: '{}', stderr: '' }),
    release: async () => {},
    renew: async () => true,
  };
  const agents = fakeAgents({
    implementer: [
      // A description is not a scenario: the plan goes back with the list of real ones.
      async () => plan([sub('web', ['src/WebApp/**'], { verify: 'ui', scenario: 'a user whose basket holds a missing product' })]),
      async () => plan([sub('web', ['src/WebApp/**'], { verify: 'ui', scenario: 'promo' })]),
    ],
    'pair-implementer': [
      writeIn('src/WebApp/Page.razor', 'v1'),
      async (o) => (write(o.cwd, 'src/WebApp/Page.razor', 'v2'), result({ status: 'done', reason: 'stack is not mine', disputes: [{ finding: 'web-r1-1', kind: 'out-of-scope', reason: 'the stack is infrastructure' }] })),
      async (o) => (write(o.cwd, 'src/WebApp/Page.razor', 'v3'), result({ status: 'done', reason: 'again', disputes: [{ finding: 'web-r2-1', kind: 'out-of-scope', reason: 'infrastructure' }] })),
    ],
    'pair-ui-verifier': [async () => approve()],
  });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { stack }));
  const planCalls = agents.calls.filter((c) => c.name === 'implementer');
  assert.ok(planCalls.length >= 2, 'the plan with a described scenario was sent back');
  assert.match(planCalls[1].task, /is not an app-stack scenario of this repository \(scenarios: promo\)/);
  assert.ok(!r.ok, `a pair whose stack never came up is not approved: ${JSON.stringify(r).slice(0, 300)}`);
  assert.equal(agents.calls.filter((c) => c.name === 'pair-ui-verifier').length, 0, 'no verifier ran, so nothing was verified');
});


// Held-out C14: a worker retry after the agent-run limit resumed the delegate plan and ran an already-merged subtask
// again; its fresh pair had nothing to change and was failed three times for "no changes were committed".
test('a resumed run finds the subtasks already merged into the story branch', async () => {
  const { mergedSubtaskIds } = await import('../lib/orchestrate.mjs');
  const { spawnSync } = await import('node:child_process');
  const fsm = await import('node:fs');
  const osm = await import('node:os');
  const pathm = await import('node:path');
  const dir = fsm.realpathSync(fsm.mkdtempSync(pathm.join(osm.tmpdir(), 'merged-subtasks-')));
  const g = (...a) => spawnSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  g('init', '-q', '-b', 'main');
  g('commit', '-q', '--allow-empty', '-m', 'base');
  g('tag', 'base');
  for (const m of ['PRICE-1: filter in API v2', 'PRICE-1: Merge subtask api', 'PRICE-1: price range UI', 'PRICE-1: Merge subtask webapp', 'PRICE-1: review-fix-5 (round 3)', 'OTHER-2: Merge subtask api']) g('commit', '-q', '--allow-empty', '-m', m);
  assert.deepEqual([...mergedSubtaskIds(dir, 'PRICE-1', 'base')].sort(), ['api', 'webapp']);
  assert.deepEqual([...mergedSubtaskIds(dir, 'PRICE-1', 'HEAD')], [], 'nothing since the base');
});

// Council r1 (opus F7): the plan run's own searches are counted on its decision record, as a stage orchestrator's are.
test('F7: the plan record counts the graphify and language-server searches of the plan run', async () => {
  const env = makeRepo();
  const lspDir = path.join(env.repo, '.git/lsp');
  const search = (tool) => fs.appendFileSync(path.join(lspDir, 'calls.jsonl'), `${JSON.stringify({ ts: new Date().toISOString(), agent: 'implementer', member: null, tool })}\n`);
  fs.mkdirSync(lspDir, { recursive: true });
  search('lsp_find_references'); // before the plan run: not its own
  await sleep(1200);
  const agents = fakeAgents({
    implementer: [async () => {
      search('lsp_workspace_symbols');
      search('lsp_goto_definition');
      return plan([sub('a', ['src/A/**'])]);
    }, writeIn('src/A/a.cs', '// a\n')],
    'pair-implementer': [writeIn('src/A/a.cs', '// a\n')],
    'pair-verifier': [async () => approve()],
  });
  await orchestrate(context(env, makeConfig(env.repo), agents));
  const decisions = readJsonl(path.join(env.repo, '.factory/metrics/decisions.jsonl')).filter((d) => d.stage === 'implement-plan');
  assert.deepEqual(decisions.map((d) => [d.decision, d.searches]), [['plan-written', 2]]);
});

test('F9: the plan\'s own files go through the question round; a plan in an approved rule\'s area waits for the owner before any pair runs', async () => {
  const env = makeRepo();
  const agents = fakeAgents({ implementer: [async () => plan([sub('api', ['src/Catalog.API/**'])])] });
  const asked = [];
  const questionRound = async (owns) => (asked.push(owns), { outcome: 'skipped', reason: 'waits for its owner\'s review of the rules of its area (RULE-1) on #7' });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { questionRound }));
  assert.deepEqual([r.ok, r.outcome, r.reason], [false, 'skipped', 'waits for its owner\'s review of the rules of its area (RULE-1) on #7']);
  assert.deepEqual(asked, [['src/Catalog.API/**']]);
  assert.deepEqual(agents.calls.map((c) => c.name), ['implementer'], 'no pair started');
});

// ---------------------------------------------------------------------------------------------
// The progress gate in the pair loop
// ---------------------------------------------------------------------------------------------

const API = 'src/Catalog.API/Api.cs';
const LINES = 60;
// Round n's file: a line of its own changes in every round, so a fix is never "nothing changed".
const version = (n, at = n) => Array.from({ length: LINES }, (_, i) => (i + 1 === at ? `line ${i + 1} v${n}` : `line ${i + 1}`)).join('\n');
const selfPlan = async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['src/Catalog.API/**']), id: 'self' }] });
const found = (issue, line, over = {}) => ({ severity: 'blocking', resolves: 'code', category: 'correctness', file: API, line, issue, fix: 'do it', ...over });
const requested = (...findings) => async () => result({ score: 7, verdict: 'CHANGES_REQUESTED', summary: 'no', findings });
const LEAK = found('any signed-in caller reads every order', 40);
const ROUNDING = found('totals drop a cent when discounts apply', 20);
const SPINNER = found('loading indicator covers the finished picture', 30);
const EXPORT = found('spreadsheet download loses accented letters', 50);
const callsOf = (agents, name) => agents.calls.filter((c) => c.key === name);
// The implementer's runs of a self-mode story: the first call is the plan.
const fixes = (agents) => callsOf(agents, 'implementer').slice(1);
const writes = (n) => async (o) => (write(o.cwd, API, version(n)), done());
const selfStory = async (implementer, verifier, { over = {}, env = makeRepo(), extra = {}, script = {}, checkpoint = null } = {}) => {
  const agents = fakeAgents({ implementer: extra.resume ? implementer : [selfPlan, ...implementer], 'pair-verifier': verifier, ...script });
  const config = makeConfig(env.repo, { maxCouncilRounds: 12, ...over });
  if (checkpoint) config.council.checkpoint = checkpoint;
  const ctx = context(env, config, agents, extra);
  return { r: await orchestrate(ctx), agents, env, ctx };
};

test('the same problem every round: the third implementer is a fresh attempt that sees every round, and the third return ends the pair with a line per round', async () => {
  const { r, agents } = await selfStory([writes(1), writes(2), writes(3), writes(4)], [requested(LEAK)]);
  assert.equal(r.outcome, 'pair-exhausted');
  assert.deepEqual(fixes(agents).map((c) => /### Fresh attempt/.test(c.task)), [false, false, true]);
  assert.match(fixes(agents)[2].task, /### Fresh attempt[\s\S]*Round 1[\s\S]*every order[\s\S]*Round 2[\s\S]*every order/);
  assert.match(r.reason, /Round 1, lowest score 7\/10: .*\nRound 2, .*came back.*\nRound 3, .*came back.*fresh attempt is already used/);
});

test('a pair that fixes the last problem and meets a new one elsewhere goes on as long as it takes', async () => {
  const { r, agents } = await selfStory([1, 2, 3, 4, 5].map(writes), [requested(LEAK), requested(ROUNDING), requested(SPINNER), requested(EXPORT), async () => approve()]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(callsOf(agents, 'pair-verifier').length, 5);
});

test('an implementer that changes nothing gets no second verdict on the same code, unless it disputes', async () => {
  const quiet = await selfStory([writes(1), async () => done(), writes(3)], [requested(LEAK), async () => approve()]);
  assert.ok(quiet.r.ok, JSON.stringify(quiet.r));
  assert.equal(callsOf(quiet.agents, 'pair-verifier').length, 2, 'rounds 1 and 3');
  assert.match(fixes(quiet.agents)[2].task, /### Fresh attempt[\s\S]*changed nothing/);
  assert.match(fixes(quiet.agents)[2].task, /\[id self-r1-1\]/, 'it still owes the problem');
  const dispute = async () => result({ status: 'done', reason: 'no', disputes: [{ finding: 'self-r1-1', kind: 'out-of-scope', reason: 'no AC' }] });
  const disputed = await selfStory([writes(1), dispute], [requested(LEAK), async () => approve()]);
  assert.ok(disputed.r.ok, JSON.stringify(disputed.r));
  assert.equal(callsOf(disputed.agents, 'pair-verifier').length, 2);
});

test('a build that fails between two council rounds hides nothing: the next fix gets the failure and the reviewers\' problems', async () => {
  const over = { checks: [{ name: 'build', cmd: `! grep -q BROKEN ${API}` }] };
  const broken = async (o) => (write(o.cwd, API, `${version(2)}\nBROKEN`), done());
  const { r, agents } = await selfStory([writes(1), broken, writes(3)], [requested(LEAK), async () => approve()], { over });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(fixes(agents)[2].task, /harness check[\s\S]*any signed-in caller reads every order/);
});

test('a low score without a finding is the verifier\'s to explain: it sits again without an implementer run, is told why, and three in a row end the pair', async () => {
  const low = async () => result({ score: 9.2, verdict: 'APPROVED', summary: 'hm', findings: [] });
  const { r, agents } = await selfStory([writes(1)], [low, async () => approve()]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(fixes(agents).length, 1);
  assert.match(callsOf(agents, 'pair-verifier')[1].task, /9\.2 without a finding that blocks/);
  const never = await selfStory([writes(1)], [low]);
  assert.equal(never.r.outcome, 'pair-exhausted');
  assert.deepEqual([fixes(never.agents).length, callsOf(never.agents, 'pair-verifier').length], [1, 3]);
  assert.match(never.r.reason, /9\.2/);
});

test('a problem its reviewer now only wants tested goes to feature verification and has not come back', async () => {
  const testsOnly = { ...LEAK, id: 'self-r1-1', resolves: 'tests' };
  const second = async () => result({ score: 7, verdict: 'CHANGES_REQUESTED', summary: 'no', findings: [testsOnly, ROUNDING], earlierStatus: [{ id: 'self-r1-1', status: 'open', why: 'no test holds it' }] });
  const { r, agents, ctx } = await selfStory([1, 2, 3].map(writes), [requested(LEAK), second, async () => approve()]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.doesNotMatch(fixes(agents)[2].task, /### Fresh attempt/);
  assert.deepEqual(requiredFor(ctx.config, 'DEMO-1').map((c) => c.id), ['self-r1-1']);
});

// Runs a self-mode story until its agent budget ends it, then resumes it.
const withMain = () => {
  const env = makeRepo();
  sh(env.repo, 'branch', 'main');
  return env;
};
const stopped = async (budget, implementer, verifier) => {
  const env = withMain();
  const first = await selfStory(implementer, verifier, { env, over: { maxAgentRunsPerStory: budget } });
  assert.equal(first.r.outcome, 'limit-agent-runs', JSON.stringify(first.r));
  return first.env;
};

test('a resumed pair goes on at the next round, with the open problems in the implementer\'s task', async () => {
  // The plan, the seat selection's two runs, then two rounds of an implementer and a sitting.
  const env = await stopped(7, [writes(1), writes(2)], [requested(LEAK), requested(ROUNDING)]);
  const { r, agents } = await selfStory([writes(3)], [async () => approve()], { env, extra: { resume: true } });
  assert.ok(r.ok, JSON.stringify(r));
  const [fix] = callsOf(agents, 'implementer');
  assert.match(fix.task, /Round 3 of at most 12[\s\S]*totals drop a cent[\s\S]*A previous run of this story was interrupted/);
  assert.match(callsOf(agents, 'pair-verifier')[0].task, /Is each of these gone\?[\s\S]*totals drop a cent/);
});

test('a resumed pair keeps its used fresh attempt: the next stall ends it', async () => {
  const env = await stopped(7, [writes(1), writes(2)], [requested(LEAK)]);
  const { r, agents } = await selfStory([writes(3)], [requested(LEAK)], { env, extra: { resume: true } });
  assert.equal(r.outcome, 'pair-exhausted');
  assert.equal(callsOf(agents, 'implementer').length, 1);
  assert.match(callsOf(agents, 'implementer')[0].task, /### Fresh attempt/);
});

test('a run that starts again gets a council once, also when the implementer rightly changes nothing: a person\'s decision reaches the reviewers', async () => {
  const kept = async () => done('the owner\ndecided it stays');
  const decide = (env) => write(path.dirname(env.storyFile), 'decisions.md', '# Decisions\n\n- The reviewer is wrong about the orders. Leave it.\n');
  const afterStop = withMain();
  const ended = await selfStory([1, 2, 3].map(writes), [requested(LEAK)], { env: afterStop });
  assert.equal(ended.r.outcome, 'pair-exhausted');
  for (const [env, extra] of [[afterStop, {}], [await stopped(5, [writes(1)], [requested(LEAK)]), { resume: true }]]) {
    decide(env);
    const { r, agents } = await selfStory([kept], [async () => approve()], { env, extra });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(callsOf(agents, 'pair-verifier').length, 1);
    assert.match(callsOf(agents, 'pair-verifier')[0].task, /The reviewer is wrong about the orders/);
  }
  // One council: the next round without a change is a stall, and the person reads the implementer's reason.
  const again = await selfStory([kept], [requested(LEAK)], { env: await stopped(5, [writes(1)], [requested(LEAK)]), extra: { resume: true } });
  assert.equal(again.r.outcome, 'pair-exhausted');
  assert.equal(callsOf(again.agents, 'pair-verifier').length, 1);
  assert.match(again.r.reason, /changed nothing: "the owner decided it stays"/);
});

test('a test gap handed to feature verification is still there when the run stops before the pair ends', async () => {
  const env = await stopped(5, [writes(1)], [requested(LEAK, { ...ROUNDING, resolves: 'tests' })]);
  assert.deepEqual(requiredFor(makeConfig(env.repo), 'DEMO-1').map((c) => c.title), [ROUNDING.issue]);
});

test('a run resumed after a round without a verdict asks the council, not the implementer', async () => {
  const low = async () => result({ score: 9.2, verdict: 'APPROVED', summary: 'hm', findings: [] });
  // The plan, the seat selection's two runs, a round, and one whose sitting explains nothing.
  const env = await stopped(7, [writes(1), writes(2)], [requested(LEAK), low]);
  const { r, agents } = await selfStory([async () => assert.fail('the code is not the problem')], [async () => approve()], { env, extra: { resume: true } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(callsOf(agents, 'pair-verifier').length, 1);
});

test('a reviewer that only says its problem is still open keeps the pair open, whatever it scores', async () => {
  const open = async () => result({ score: 10, verdict: 'APPROVED', summary: 'fine', findings: [], earlierStatus: [{ id: 'self-r1-1', status: 'open', why: 'the export route still leaks' }] });
  const { r, agents } = await selfStory([1, 2, 3].map(writes), [requested(LEAK), open, async () => approve()]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(fixes(agents)[2].task, /the export route still leaks/);
});

test('a protected test that was put back is told to the implementer, although the code is as the council judged it', async () => {
  const env = withMain();
  const spec = 'src/Catalog.API/Tests/DEMO-7.Api.spec.ts';
  write(env.repo, spec, "test('TC-DEMO-7-01 another story', () => {});\n");
  sh(env.repo, 'add', '-A');
  sh(env.repo, 'commit', '-qm', 'another story');
  const { r, agents } = await selfStory([writes(1), async (o) => (fs.rmSync(path.join(o.cwd, spec)), done()), writes(3)], [requested(LEAK), async () => approve()], { env });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(fixes(agents)[2].task, /which is protected[\s\S]*every order/);
});

test('a UI round whose stack did not start is the harness\'s, not the last council\'s', async () => {
  let ups = 0;
  const stack = {
    leaseUntil: async () => ({ ok: true, slot: 2, webappUrl: 'http://localhost:5222' }),
    teststack: async (wt, slot, args) => (args[0] === 'rebuild-changed' && ++ups === 2 ? { status: 3, stdout: '', stderr: 'no build' } : { status: 0, stdout: '{}', stderr: '' }),
    release: async () => {},
    renew: async () => true,
  };
  const page = 'src/WebApp/Page.razor';
  const uiPlan = async () => result({ mode: 'self', modeReason: 'small', subtasks: [{ ...sub('self', ['src/WebApp/**'], { verify: 'ui' }), id: 'self' }] });
  const draws = (n) => async (o) => (write(o.cwd, page, version(n)), done());
  const env = makeRepo('# DEMO-1: [FE - WebApp] - Page\n');
  const agents = fakeAgents({ implementer: [uiPlan, draws(1), draws(2), draws(3)], 'pair-ui-verifier': [requested({ ...LEAK, file: page }), async () => approve()] });
  const r = await orchestrate(context(env, makeConfig(env.repo), agents, { stack }));
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(readJsonl(path.join(env.repo, '.factory/metrics/council-rounds.jsonl')).filter((x) => x.kind === 'gate').map((x) => x.saw), ['council', 'harness', 'council']);
  assert.match(fixes(agents)[2].task, /app stack command[\s\S]*every order/);
});

// A delegated subtask whose orchestrator answers the escalation with `answer`.
const delegated = async ({ answer, pairs, verdicts, over = {}, extra = {}, env = makeRepo() }) => {
  const agents = fakeAgents({ implementer: [...(extra.resume ? [] : [async () => plan([sub('api', ['src/Catalog.API/**'])])]), ...[answer].flat()], 'pair-implementer': pairs, 'pair-verifier': verdicts });
  const ctx = context(env, makeConfig(env.repo, { maxCouncilRounds: 12, ...over }), agents, extra);
  const r = await orchestrate(ctx);
  return { r, agents, ctx, env, escalations: callsOf(agents, 'implementer').filter((c) => /^Escalation/.test(c.task)) };
};
const rewrite = async () => result({ action: 'rewrite', reason: 'too vague', subtask: sub('api', ['src/Catalog.API/**']) });
const takeover = async (o) => (write(o.cwd, API, version(9)), result({ action: 'takeover', reason: 'mine' }));

test('a delegated subtask escalates once, whatever ended its first pair: a stall, a block or the cap; the task says which', async () => {
  const blocked = async () => result({ status: 'blocked', reason: 'needs src/Shared/Common.cs' });
  const cases = [
    [{ pairs: [1, 2, 3].map(writes), verdicts: [requested(LEAK), requested(LEAK), async () => approve()] }, /came back/],
    [{ pairs: [blocked, writes(2)], verdicts: [async () => approve()] }, /needs src\/Shared/],
    [{ pairs: [1, 2, 3].map(writes), verdicts: [requested(LEAK), requested(ROUNDING), async () => approve()], over: { maxCouncilRounds: 2 } }, /safety cap/],
  ];
  for (const [options, why] of cases) {
    const { r, escalations, agents } = await delegated({ answer: rewrite, ...options });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(escalations.length, 1);
    assert.match(escalations[0].task, why);
    const last = callsOf(agents, 'pair-implementer').at(-1);
    assert.match(last.task, /Round 1 of/);
    assert.doesNotMatch(last.task, /### (Open findings|Fresh attempt)/);
  }
});

test('the second pair of a subtask starts at round 1 with nothing open, also after a takeover of a capped pair, and its stall ends the subtask', async () => {
  const { r, escalations, agents } = await delegated({ answer: [takeover, async (o) => (write(o.cwd, API, version(10)), done())], pairs: [1, 2].map(writes), verdicts: [requested(LEAK), requested(ROUNDING), requested(LEAK), requested(LEAK)], over: { maxCouncilRounds: 2 } });
  assert.equal(r.outcome, 'pair-exhausted');
  assert.equal(escalations.length, 1);
  const third = callsOf(agents, 'pair-verifier')[2];
  assert.match(third.task, /round 1 of at most 2/i);
  assert.doesNotMatch(third.task, /Is each of these gone/);
  assert.match(r.reason, /subtask api was not approved/);
});

test('a resume inside the second pair starts it at round 1 and does not escalate again', async () => {
  // The plan, the seat selection's two runs, two rounds, the escalation, and the second pair's implementer.
  const first = await delegated({ answer: rewrite, pairs: [1, 2, 3].map(writes), verdicts: [requested(LEAK)], over: { maxAgentRunsPerStory: 9 } });
  assert.deepEqual([first.r.outcome, first.escalations.length], ['limit-agent-runs', 1]);
  sh(first.env.repo, 'worktree', 'remove', '--force', `${first.env.repo}--api`);
  const again = await delegated({ answer: rewrite, pairs: [1, 2, 3].map(writes), verdicts: [requested(LEAK)], extra: { resume: true }, env: first.env });
  assert.equal(again.r.outcome, 'pair-exhausted');
  assert.equal(again.escalations.length, 0);
  assert.match(callsOf(again.agents, 'pair-implementer')[0].task, /Round 1 of/);
});

test('a run that ends as the orchestrator is asked has not escalated: the resume does, once', async () => {
  // The plan, the seat selection's two runs and two rounds: nothing is left for the orchestrator.
  const first = await delegated({ answer: rewrite, pairs: [1, 2].map(writes), verdicts: [requested(LEAK)], over: { maxAgentRunsPerStory: 7 } });
  assert.deepEqual([first.r.outcome, first.escalations.length], ['limit-agent-runs', 0]);
  sh(first.env.repo, 'worktree', 'remove', '--force', `${first.env.repo}--api`);
  const again = await delegated({ answer: rewrite, pairs: [1, 2, 3].map(writes), verdicts: [requested(LEAK), requested(LEAK), async () => approve()], extra: { resume: true }, env: first.env });
  assert.ok(again.r.ok, JSON.stringify(again.r));
  assert.equal(again.escalations.length, 1);
  assert.doesNotMatch(again.escalations[0].task, /already used/);
});

test('a later change stopped with open problems hands them to the implementer first when its code is as the council judged it, and to the council first when it is not', async () => {
  const env = makeRepo();
  const change = async (implementer, verifier, budget) => {
    const agents = fakeAgents({ implementer, 'pair-verifier': verifier });
    const ctx = context(env, makeConfig(env.repo, { maxCouncilRounds: 12, maxAgentRunsPerStory: budget }), agents, { resume: true });
    ctx.plan = { subtasks: [] };
    const r = await verifyLaterChange(ctx, { base, label: 'review-fix-abc1234', why: 'fix' });
    return { r, order: agents.calls.filter((c) => /implementer|pair-verifier/.test(c.name)).map((c) => c.name) };
  };
  const base = sh(env.repo, 'rev-parse', 'HEAD');
  write(env.repo, API, version(1));
  sh(env.repo, 'add', '-A');
  sh(env.repo, 'commit', '-qm', 'fix');
  // The seat selection's two runs and one sitting: the change is verified first.
  const stop = await change([async () => assert.fail('no budget left')], [requested(LEAK)], 3);
  assert.deepEqual([stop.r.outcome, stop.order], ['limit-agent-runs', ['pair-verifier']]);
  const judged = await change([writes(2)], [requested(ROUNDING)], 2);
  assert.deepEqual(judged.order, ['implementer', 'pair-verifier'].slice(0, judged.order.length));
  assert.equal(judged.order[0], 'implementer');
  write(env.repo, API, version(5));
  const moved = await change([writes(6)], [async () => approve()], 20);
  assert.deepEqual([moved.r.ok, moved.order], [true, ['pair-verifier']]);
});

// ---------------------------------------------------------------------------------------------
// The worth-it checkpoint in the pair loop, and the one way to pass
// ---------------------------------------------------------------------------------------------

const AT_THREE = { firstRound: 3, everyRounds: 2 };
const noCase = async (o) => (assert.match(o.task, /CASE mode/), result({ cases: [] }));
const HINT = found('the hint stays when the pointer leaves', 45);
const requestedAt = (score, ...findings) => async () => result({ score, verdict: 'CHANGES_REQUESTED', summary: 'no', findings });
const LOW = 8.4;
// A judge whose outcome for each problem is that of the first pattern its text matches.
const judging = (outcomes) => async (o) => {
  const listed = [...o.task.matchAll(/^#### `([^`]+)`[^\n]*\n\n- (.*)$/gm)];
  assert.ok(listed.length, o.task);
  return result({ rulings: listed.map(([, id, text]) => ({ id, outcome: outcomes.find(([re]) => re.test(text))[1], harm: 'other', likelihood: 'rare', effect: 'a nuisance', cost: '9 lines', reason: 'it can wait', sameAs: null })) });
};
const LATER = [[/./, 'follow-up']];
const storyRecords = (env, kind) => readJsonl(path.join(env.repo, '.factory/metrics/council-rounds.jsonl')).filter((x) => x.kind === kind);
// Rounds 1 and 2 each leave a problem the next fix solves; `third` is round 3's verdict and what follows it.
const toRoundThree = (third, { implementer = [], outcomes = LATER, ...options } = {}) => selfStory([writes(1), writes(2), writes(3), noCase, ...implementer], [requested(LEAK), requested(ROUNDING), ...third], { script: { 'checkpoint-judge': [judging(outcomes)] }, checkpoint: AT_THREE, ...options });

test('the checkpoint asks the implementer, then the judge, after the third council round; with everything put off the pair is approved on the code the council judged', async () => {
  const { r, agents, ctx, env } = await toRoundThree([requestedAt(LOW, HINT)]);
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual(agents.calls.filter((c) => /implementer|judge|verifier/.test(c.name)).map((c) => c.name).slice(-3), ['pair-verifier', 'implementer', 'checkpoint-judge']);
  assert.ok(agents.calls.slice(-2).every((c) => c.mode === 'read'));
  assert.ok(agents.calls.slice(-3).every((c) => /line 3 v3/.test(c.task) && !/council-rounds\.jsonl/.test(c.task)), 'they read the change, not what the factory recorded of the rounds before');
  // The plan, the seat selection's two runs, three rounds of two, and the checkpoint's two.
  assert.equal(ctx.runsSpent, 11);
  const last = storyRecords(env, 'gate').at(-1);
  assert.deepEqual([last.decision, last.action, last.reason], ['passed', 'done', 'the worth-it checkpoint left nothing to fix now']);
  assert.equal(readJsonl(path.join(env.repo, '.factory/metrics/council-rounds.jsonl')).filter((x) => !x.kind).at(-1).pass, false, 'the council\'s own record stays');
  const run = readJsonl(path.join(env.repo, '.factory/metrics/subtask-runs.jsonl'))[0];
  assert.deepEqual([run.approved, run.rounds.at(-1).putOff], [true, 1]);
});

test('what is fixed now goes to the implementer alone; what was put off is not raised by a low score again and is no stall', async () => {
  const again = async (o) => (assert.match(o.task, /### Already ruled on[\s\S]*the hint stays/), result({ score: LOW, verdict: 'CHANGES_REQUESTED', summary: 'no', findings: [HINT] }));
  const { r, agents } = await toRoundThree([requestedAt(LOW, SPINNER, HINT), again], { implementer: [writes(4)], outcomes: [[/indicator/, 'fix-now'], ...LATER] });
  assert.ok(r.ok, JSON.stringify(r));
  const fix = fixes(agents).at(-1);
  assert.match(fix.task, /loading indicator covers/);
  assert.doesNotMatch(fix.task, /the hint stays|### Fresh attempt/);
  // The same beside a real problem: that one is new, and the put-off one has not come back.
  const beside = await toRoundThree([requestedAt(LOW, SPINNER, HINT), requestedAt(LOW, EXPORT, HINT), async () => approve()], { implementer: [writes(4), writes(5)], outcomes: [[/indicator/, 'fix-now'], ...LATER] });
  assert.ok(beside.r.ok, JSON.stringify(beside.r));
  assert.doesNotMatch(fixes(beside.agents).at(-1).task, /### Fresh attempt|the hint stays/);
});

test('with nothing left to fix, a member that gave no score or no answer still keeps the pair open: the council sits again without a fix, and the rulings hold', async () => {
  const silent = { 'pair-verifier@clean-code': [async () => approve(), async () => approve(), async () => 'no result', async () => 'no result', async () => approve()] };
  for (const [third, seat] of [[requestedAt(undefined, HINT), {}], [requestedAt(LOW, HINT), silent]]) {
    const { r, agents, env } = await toRoundThree([third, async () => approve()], { script: { 'checkpoint-judge': [judging(LATER)], ...seat } });
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(fixes(agents).filter((c) => c.mode === 'implement').length, 3, 'no fix between the two sittings');
    assert.equal(storyRecords(env, 'checkpoint').length, 1);
    assert.deepEqual(storyRecords(env, 'gate').slice(-2).map((x) => x.decision), ['no-verdict', 'passed']);
  }
});

test('without any checkpoint: findings that all go elsewhere, or a dispute that was accepted, do not stand in for a member that gave no answer', async () => {
  const silent = { 'pair-verifier@clean-code': [async () => 'no result', async () => 'no result', async () => approve()] };
  const gap = await selfStory([writes(1)], [requestedAt(LOW, { ...LEAK, resolves: 'tests' })], { script: silent });
  assert.ok(gap.r.ok, JSON.stringify(gap.r));
  assert.deepEqual([fixes(gap.agents).length, callsOf(gap.agents, 'pair-verifier').length], [1, 2]);
  assert.equal(requiredFor(gap.ctx.config, 'DEMO-1').length, 1, 'the gap both sittings found is one required case');
  const nit = { ...HINT, category: 'style' };
  const dispute = async (o) => (write(o.cwd, API, version(2)), result({ status: 'done', reason: 'ok', disputes: [{ finding: 'self-r1-1', kind: 'nit', reason: 'no AC' }] }));
  const disputed = await selfStory([writes(1), dispute], [requested(nit), async () => result({ score: 10, verdict: 'APPROVED', summary: 'ok', findings: [], disputes: [{ finding: 'self-r1-1', decision: 'accepted' }] }), async () => approve()], { script: { 'pair-verifier@clean-code': [async () => approve(), ...silent['pair-verifier@clean-code']] } });
  assert.ok(disputed.r.ok, JSON.stringify(disputed.r));
  assert.deepEqual([fixes(disputed.agents).length, callsOf(disputed.agents, 'pair-verifier').length], [2, 3]);
});

test('a checkpoint puts off no compiler error: the pair goes on', async () => {
  const diagnostics = async (wt) => (fs.readFileSync(path.join(wt, API), 'utf8').includes('v3') ? { available: true, errors: [{ file: API, line: 3, code: 'CS1', message: 'missing ;' }], warnings: [] } : { available: true, errors: [], warnings: [] });
  const { r, agents } = await toRoundThree([requestedAt(LOW, HINT), async () => approve()], { implementer: [writes(4)], extra: { lsp: fakeLsp({ diagnostics }) } });
  assert.ok(r.ok, JSON.stringify(r));
  const fix = fixes(agents).at(-1);
  assert.match(fix.task, /missing ;/);
  assert.doesNotMatch(fix.task, /the hint stays/);
});

test('a run killed between a checkpoint and the gate\'s record judges the round again, with one ruling and no second checkpoint', async () => {
  const { env } = await toRoundThree([requestedAt(LOW, SPINNER, HINT)], { implementer: [async () => assert.fail('no budget left')], outcomes: [[/indicator/, 'fix-now'], ...LATER], over: { maxAgentRunsPerStory: 11 }, env: withMain() });
  const file = path.join(env.repo, '.factory/metrics/council-rounds.jsonl');
  const kept = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(JSON.parse(kept.at(-1)).kind, 'gate');
  fs.writeFileSync(file, `${kept.slice(0, -1).join('\n')}\n`);
  const { r, agents } = await selfStory([async () => done()], [requestedAt(LOW, HINT)], { env, extra: { resume: true }, checkpoint: AT_THREE, script: { 'checkpoint-judge': [async () => assert.fail('held already')] } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.match(callsOf(agents, 'pair-verifier')[0].task, /round 3 of at most 12/i);
  assert.equal(storyRecords(env, 'checkpoint').length, 1);
});

test('a problem said to be open and put off in the same round has not come back', async () => {
  const both = async () => result({ score: LOW, verdict: 'CHANGES_REQUESTED', summary: 'no', findings: [{ ...HINT, id: 'self-r1-1' }, SPINNER], earlierStatus: [{ id: 'self-r1-1', status: 'open', why: 'it stays' }] });
  const { r, agents } = await selfStory([writes(1), writes(2), noCase, writes(3)], [requested(HINT), both, async () => approve()], { checkpoint: { firstRound: 2, everyRounds: 2 }, script: { 'checkpoint-judge': [judging([[/indicator/, 'fix-now'], ...LATER])] } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.doesNotMatch(fixes(agents).at(-1).task, /### Fresh attempt|the hint stays/);
});

test('what an agent edited during a checkpoint is no judged code: the council sits on it, also when the implementer changes nothing', async () => {
  const edits = async (o) => (write(o.cwd, API, version(8)), result({ cases: [] }));
  const { r, agents } = await selfStory([writes(1), writes(2), edits, async () => done()], [requested(LEAK), requested(ROUNDING), async () => approve()], { checkpoint: { firstRound: 2, everyRounds: 2 }, script: { 'checkpoint-judge': [judging(LATER)] } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(callsOf(agents, 'pair-verifier').length, 3);
});

test('council.checkpoint.firstRound 0: neither agent ever runs', async () => {
  const { r, agents } = await selfStory([1, 2, 3, 4].map(writes), [requested(LEAK), requested(ROUNDING), requestedAt(LOW, HINT), async () => approve()], { checkpoint: { firstRound: 0, everyRounds: 1 } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepEqual([fixes(agents).filter((c) => c.mode === 'read'), callsOf(agents, 'checkpoint-judge')], [[], []]);
});
