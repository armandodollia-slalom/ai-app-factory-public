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
    calls.push(opts);
    const steps = script[opts.name] ?? [];
    const n = calls.filter((c) => c.name === opts.name).length - 1;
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
  assert.match(second.task, /Findings from round 1[\s\S]*src\/Catalog\.API\/Api\.cs:3 the owner check is missing\n {3}Fix: do it/);
  assert.match(second.task, /Round 2 of at most 3/);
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
    'pair-verifier': [async () => changes('src/Catalog.API/Api.cs', 'still broken'), async () => changes('src/Catalog.API/Api.cs', 'still broken'), async () => changes('src/Catalog.API/Api.cs', 'still broken'), async () => approve()],
  });
  const ctx = context(env, makeConfig(env.repo), agents);
  const r = await orchestrate(ctx);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(agents.calls.filter((c) => c.name === 'pair-implementer').length, 3);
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
  assert.equal(r.findings.filter((f) => f.issue === 'wrong').length, 3);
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
    'pair-verifier': [async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'nit', findings: [nit] }), async () => result({ verdict: 'CHANGES_REQUESTED', summary: 'nit', findings: [{ ...nit, id: 'api-r1-1' }] })],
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
