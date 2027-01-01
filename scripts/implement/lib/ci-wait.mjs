// After a PR opens, the run waits for its CI before it reports the PR delivered (council C4: a held-out PR was reported delivered
// with its `feature-verification / check` red). The gate's own approval check (`review-quorum`) is not CI and is not
// waited for. A red check goes back through the fixing loop once, as a finding with its log; still red, the run says
// so and does not call the PR delivered. Checks still running when the wait ends are reported as pending.
import { gatePushedRecords, pushBase } from '../../pipeline/lib/record-gate.mjs';
import { recordCiMisses } from '../../pipeline/lib/findings.mjs';
import { git } from '../../pipeline/lib/git.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { run as runCmd, tail } from '../../pipeline/lib/util.mjs';
import { combine, checksSummary } from '../../pipeline/lib/ci/evidence.mjs';
import { ciTarget } from '../../pipeline/lib/ci/index.mjs';
import { branchPipelines, headPipelines } from '../../pipeline/lib/ci/evidence.mjs';
import { defaultSettings, setting } from '../../pipeline/lib/settings.mjs';
import { commentFindings } from './bot-comments.mjs';

// The head's expected pipelines against its runs (the gate's headWorkflows, without the review gate's modules).
const headWorkflows = (target, repo, pr, opts) => headPipelines(ciTarget(target, repo), pr, opts);

export const PASSED = new Set(['pass', 'success']);

// `target` in this module: the { host, ci } pair of ciTarget(config) (any code host and CI system), or a gh runner
// with `repo` (GitHub with GitHub Actions; the tests' fakes). Every call has a timeout and is retried after a timeout or
// a network error (pipeline/lib/external.mjs).

const isDraft = (host, pr) => {
  try {
    return Boolean(host.pr.get(pr)?.draft);
  } catch {
    return false;
  }
};

// { state: success|failure|pending|none|unknown, failing: [check names], pending: [names], workflows }
// The PR's checks, and the workflows its head is expected to run (review-gate/lib/expected-ci.mjs): green only when
// every expected workflow ran to completion and passed and no check is red or pending (council C9: a fast check that
// passed while the application workflows had not registered was read as green).
export function ciState(target, repo, pr, { ignore = ['review-quorum'], workflows = headWorkflows, ciSettings = {}, activities = null } = {}) {
  const t = ciTarget(target, repo);
  const checks = checksSummary(t.host, pr, { ignore });
  if (checks.state === 'unknown') return checks;
  const number = String(pr).match(/(\d+)\/?$/)?.[1] ?? String(pr);
  const w = workflows(t, repo, number, { settings: ciSettings, activities });
  // Nothing of a draft's is left to wait for once every check it shows was skipped and it owes none: the release starts the
  // rest. Never on a ready PR: there its workflows have not registered yet (council C12).
  const areAllSkipped = checks.state === 'none' && checks.names?.length > 0;
  if (areAllSkipped && w.state !== 'unknown' && ![w.missing, w.running, w.failing].some((x) => x?.length) && isDraft(t.host, pr)) return { ...checks, state: 'success', isSkipped: true };
  // No check ran yet stays "none" (the wait then checks whether GitHub can merge the PR at all), unless a workflow failed.
  const state = checks.state === 'none' && w.state !== 'failure' ? 'none' : combine(checks.state, w);
  const waiting = [w.missing?.length ? `not started: ${w.missing.join(', ')}` : null, w.running?.length ? `running: ${w.running.join(', ')}` : null].filter(Boolean);
  // A failed workflow is named only when none of its own checks is red (one that never started a job): a red check's
  // workflow fails with it, and naming both counted one failure twice (dogfood c48: a red `proven-rules` gave every
  // passed council two CI misses, and the fix round two findings).
  const told = new Set([...checks.failing, ...(checks.failingWorkflows ?? [])]);
  return {
    ...checks,
    state: state === 'none' ? 'none' : state,
    failing: [...checks.failing, ...(w.failing ?? []).filter((n) => !told.has(n)).map((n) => `workflow ${n}`)],
    pending: [...checks.pending, ...waiting],
    workflows: { expected: (w.expected ?? []).map((x) => x.name), missing: w.missing ?? [], running: w.running ?? [], failing: w.failing ?? [] },
    ...(state === 'unknown' ? { error: w.error ?? 'the head\'s expected workflows could not be read' } : {}),
  };
}

// The host runs no pipeline on a PR it cannot merge. `mergeState` reads it; `resolveDirty` merges the base into the
// branch and pushes (true when it did). A real conflict ends the wait as "conflict".
export const mergeStateOf = (target, repo, pr) => {
  try {
    return String(ciTarget(target, repo).host.pr.mergeState(pr, { tries: 1 })?.mergeState ?? 'unknown').toUpperCase();
  } catch {
    return 'UNKNOWN';
  }
};

// The PR's checks could not be read this many polls in a row (each gh call already retried): the wait ends as
// `unknown` with the cause, a not-delivered outcome, instead of waiting on (council C12).
export const UNKNOWN_POLLS = 3;

// The wait's defaults are implement.ci.wait's; a caller with the repository's settings passes them (ciWaitOptions).
const WAIT = defaultSettings().implement.ci.wait;
export const ciWaitOptions = (config) => ({ timeoutSec: setting(config, 'implement.ci.wait.timeoutSec'), pollSec: setting(config, 'implement.ci.wait.pollSec'), settleSec: setting(config, 'implement.ci.wait.settleSec') });

// `pr-check --wait-ci`: the PR's CI, waited for with the repository's implement.ci.wait settings.
// Returns { state, outcome, line, failing }.
export async function waitForPrCi(config, pr, { target = ciTarget(config), wait = waitForCi, log = () => {}, resolveDirty = null } = {}) {
  const ci = await wait(target, String(target.host.repo), pr, { ...ciWaitOptions(config), log, resolveDirty, ciOptions: { ciSettings: config.implement?.reviewGate?.ci ?? {} } });
  return { state: ci.state, outcome: ciOutcome(ci), line: ciLine(ci), failing: ci.failing ?? [] };
}

// Starts a draft's checks on a host that starts none by itself (Azure Repos). Asked at every poll: a new head, or a build
// that registers late, needs its own start, and one already started is left alone.
function startDraftChecks(host, pr, { log, told }) {
  if (host.capabilities?.startChecks !== true) return;
  const say = (m) => {
    if (!told.has(m)) log(m);
    told.add(m);
  };
  try {
    if (!host.pr.get(pr)?.draft) return;
    const { started, refused } = host.pr.startChecks?.(pr) ?? { started: [], refused: [] };
    if (started.length) log(`${pr}: started on the draft: ${started.join(', ')}`);
    if (refused.length) say(`${pr}: the code host refused to start ${refused.join(', ')} on the draft: a person must queue it`);
  } catch (error) {
    say(`${pr}: the draft's checks could not be started (${String(error?.message ?? error).split('\n')[0]})`);
  }
}

export async function waitForCi(target, repo, pr, { timeoutSec = WAIT.timeoutSec, pollSec = WAIT.pollSec, settleSec = WAIT.settleSec, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, now = Date.now, resolveDirty = null, maxResolves = 2, unknownPolls = UNKNOWN_POLLS, ciOptions = {} } = {}) {
  const deadline = now() + timeoutSec * 1000;
  let last = null;
  let resolves = 0;
  let unreadable = 0;
  let greenSince = null;
  let greenNames = null;
  const told = new Set();
  // A just-pushed PR may report no checks for a while: that is not "success" and not a reason to stop.
  for (;;) {
    last = ciState(target, repo, pr, ciOptions);
    if (last.state === 'unknown') {
      unreadable += 1;
      log(`${pr}: its checks could not be read (${last.error}); ${unreadable < unknownPolls && now() < deadline ? 'trying again' : 'giving up: not delivered'}`);
      if (unreadable >= unknownPolls || now() >= deadline) return last;
      await sleep(pollSec * 1000);
      continue;
    }
    unreadable = 0;
    if (last.state === 'failure') return last;
    // Green twice, a settle period apart, with no new check: a workflow that registers late is not missed.
    if (last.state === 'success') {
      if (greenSince && now() - greenSince >= settleSec * 1000 && String(greenNames) === String(last.names)) return last;
      if (!greenSince || String(greenNames) !== String(last.names)) {
        greenSince = now();
        greenNames = last.names;
      }
    } else greenSince = null;
    if (last.state === 'none') {
      const merge = mergeStateOf(target, repo, pr);
      if (merge === 'DIRTY') {
        if (!resolveDirty || resolves >= maxResolves) return { ...last, state: 'conflict', mergeState: merge };
        resolves += 1;
        log(`${pr} cannot merge (DIRTY), so no CI runs on it; merging the base into the branch`);
        const r = await resolveDirty();
        if (!r?.merged) return { ...last, state: 'conflict', mergeState: merge, detail: r?.reason ?? null };
      }
    }
    if (['none', 'pending'].includes(last.state)) startDraftChecks(ciTarget(target, repo).host, pr, { log, told });
    if (now() >= deadline) return { ...last, state: last.state === 'none' ? 'none' : last.state, timedOut: true };
    await sleep(pollSec * 1000);
  }
}

// The failing checks as PR check findings, with the end of each failed job's log.
export function ciFindings(target, repo, pr, failing, { branch = null } = {}) {
  const branchOnly = /\(before its PR\)$/.test(String(pr));
  const { ci } = ciTarget(target, repo);
  const runs = branch ? (() => {
    try {
      return ci.runs({ branch, limit: 20 });
    } catch {
      return [];
    }
  })() : [];
  const logs = runs.filter((r) => r.conclusion === 'failure').map((r) => {
    try {
      return String(ci.log(r.id, { failedOnly: true }) ?? '');
    } catch {
      return '';
    }
  }).join('\n');
  const lines = logs.split('\n').filter((l) => /FAIL|error|Error|failed|stale/.test(l)).map((l) => l.replace(/^\S+\t\S+\t\S+\s/, '')).slice(-40).join('\n');
  return failing.map((name, i) => (/^flaky: /.test(name) ? {
    id: `CI-FLAKY-${i + 1}`,
    lens: 'flow',
    severity: 'major',
    title: `A test passes only on a retry in CI: ${name.slice(7)}`,
    detail: 'The PR\'s CI passed this test only after Playwright retried it. A spec the pipeline wrote must pass on its first attempt: find why the first attempt fails (a wait on the wrong condition, timing, data or a slow page) and fix the spec or the code; do not raise the timeout or the retries.',
    evidence: `CI on ${pr}`,
    requirement: 'Every test passes on its first attempt.',
    fix: 'Make the test pass on the first attempt.',
  } : {
    id: `CI-${i + 1}`,
    lens: 'flow',
    severity: 'major',
    title: branchOnly ? `CI check fails on the story branch: ${name}` : `CI check fails on the PR: ${name}`,
    detail: `${branchOnly ? `The CI check "${name}" failed on the story branch's push, before any PR exists.` : `The PR's CI check "${name}" failed after the PR opened, although the checks run before the PR passed.`}${lines ? `\n\nFrom the failed job's log:\n${tail(lines, 3000)}` : ''}`,
    evidence: `CI on ${pr}`,
    requirement: 'Every CI check of the PR passes.',
    fix: `Make "${name}" pass on the PR's head; do not weaken or skip the check.`,
  }));
}

// Green CI after the retry check: still green, `flaky` with the retried tests, or `unknown` when the check could not
// read the CI logs (not delivered, with its cause).
function withRetryCheck(ci, flaky, { pr, log }) {
  if (flaky === null || flaky === undefined) {
    log(`CI on ${pr} is green, but its logs could not be read to check for retried tests`);
    return { ...ci, state: 'unknown', error: 'the retry check could not read the CI logs (a gh call failed or timed out after its retries)' };
  }
  if (!flaky.length) return ci;
  log(`CI on ${pr} is green, but ${flaky.length} test(s) passed only on a retry: ${flaky.join('; ')}`);
  return { ...ci, state: 'flaky', failing: flaky.map((t) => `flaky: ${t}`), flaky };
}

// A named bot writes its comments from the PR's build, so they are read once CI is green. Their list goes with the state,
// which stays green: they are work for a fixing round, never a reason not to deliver.
export function withComments(ci, commentsOf, { pr, log }) {
  if (!commentsOf) return ci;
  try {
    const comments = commentsOf();
    if (comments.length) log(`${pr}: ${comments.length} comment(s) of the repository's bots are open`);
    return { ...ci, comments };
  } catch (error) {
    const commentsUnread = String(error?.message ?? error).split('\n')[0];
    log(`the bots' comments on ${pr} could not be read (${commentsUnread})`);
    return { ...ci, commentsUnread };
  }
}
// What a fixing round can work on: a comment the factory has answered is not asked again.
export const commentsToFix = (ci) => (ci.comments ?? []).filter((c) => !c.answered);

// How many fixing rounds a red or retry-only CI gets in all, before and after its PR opens, before a person decides:
// implement.ci.maxFixRounds (PIPELINE_CI_FIX_ROUNDS overrides it for one run). 0 sends it straight to a person.
export const ciFixRounds = (settings = {}, env = process.env) => {
  const v = Number(env.PIPELINE_CI_FIX_ROUNDS ?? settings.ci?.maxFixRounds ?? defaultSettings().implement.ci.maxFixRounds);
  return Number.isInteger(v) && v >= 0 ? v : defaultSettings().implement.ci.maxFixRounds;
};

// implement.ci.maxFixRounds is one budget for every CI fixing round of a ticket (or an epic unit): the fix of CI's checks
// run here before the push (analysis gate) and before the PR (parity), the branch CI rounds and the remedy before the
// PR, and the rounds after it opens. What was spent is in the run record (`ciFixSpent`, through `load`/`save`), charged
// when a fixer starts, before it runs: a run that stops anywhere resumes with every round it started counted.
export function ciFixBudget(settings, { load = () => null, save = () => {} } = {}, env = process.env) {
  const total = ciFixRounds(settings, env);
  let local = 0;
  const spent = () => Math.max(local, Number(load()?.ciFixSpent) || 0);
  const left = () => Math.max(0, total - spent());
  const charge = () => {
    local = spent() + 1;
    save({ ciFixSpent: local });
    return local;
  };
  // A gate that runs its own fixer (ciGate): offered a round only while one is left, charged when its fixer starts, and
  // charged after for any round it reports that it did not announce.
  const gate = async (run, opts) => {
    let charged = 0;
    const g = await run({ ...opts, fixRounds: left() > 0 ? 1 : 0, beforeFix: () => { charged += 1; charge(); }, afterFix: (fixRun) => keepQuestions(fixRun, save) });
    for (let i = charged; i < (g?.rounds ?? 0); i += 1) charge();
    return g;
  };
  return { total, spent, left, charge, gate };
}

// What a round's check left for the ticket's owner goes into the run record at once (`questions`): the run can die in the CI wait
// that follows, and the question has to be asked all the same. It counts until the ticket runs again.
export function keepQuestions({ questions = [] }, save) {
  if (questions.length) save({ questions });
}

// Waits for CI; when it is red, passed only with retries, or left a named bot's comments open (`commentsOf` reads them,
// `fixComments` says whether they may get a round), runs one fixing round on that and pushes, then waits again.
// `recheck`: once the checks are green, the round is a whole PR check of the delivered PR, with those comments in it.
// `beforeFix({ comments, whole })` is called when the round starts, `afterFix(fixRun, { comments, whole })` when it ended,
// before the second wait. `whole`: it is that check, and not a fix of checks that turned red meanwhile. Returns { state,
// failing, comments, fixed, rounds, fixRun }: a round on a green PR leaves no fixRun, as only a change its check accepted
// reaches the PR. `questions`: what only a ticket's owner can settle, on any round. The check asks nobody itself
// (`--no-decision`): the run holds the PR and says it once (deliveryDecision).
export async function ciGate({ ciOptions = {}, fixTimeoutSec = null, fixRounds = 1, beforeFix = () => {}, afterFix = () => {}, commentsOf = null, fixComments = false, recheck = false, flakyOf = ciFlaky, gh, config = null, repo, pr, branch, cwd, prCheckCli, targetArgs, base, env = process.env, seedFile, run = (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts }), wait = waitForCi, log = () => {}, timeoutSec, pollSec = null, settleSec = null, resolveDirty = (cwd && branch && base) ? defaultResolveDirty(cwd, branch, base) : null } = {}) {
  // The CI target: the repository's code host and CI system (a gh runner stands for GitHub with GitHub Actions).
  gh = gh ?? ciTarget(config ?? { root: cwd ?? process.cwd() }, repo);
  const settled = async () => {
    const ci = await wait(gh, repo, pr, { log, resolveDirty, ciOptions, ...(timeoutSec ? { timeoutSec } : {}), ...(pollSec != null ? { pollSec } : {}), ...(settleSec != null ? { settleSec } : {}) });
    // Green, but a test needed a retry: that is a finding to fix (council C6), handled like a red check.
    // Skipped checks have no log.
    const checked = ci.state === 'success' && !ci.isSkipped ? withRetryCheck(ci, flakyOf(gh, repo, pr), { pr, log }) : ci;
    return checked.state === 'success' ? withComments(checked, commentsOf, { pr, log }) : checked;
  };
  let ci = await settled();
  const comments = fixComments ? commentsToFix(ci) : [];
  const green = !['failure', 'flaky'].includes(ci.state);
  const whole = recheck && ci.state === 'success';
  if (green && !comments.length && !whole) return { ...ci, fixed: false, rounds: 0 };
  // A red check on a branch whose councils passed is a miss against them (council-findings.jsonl): a failing test
  // against the test-value members, a build or static analysis failure against the correctness members.
  if (config && ci.state === 'failure') {
    const at = (targetArgs ?? []).findIndex((a) => a === '--story' || a === '--stories');
    const keys = at < 0 ? [] : String(targetArgs[at + 1] ?? '').split(',').filter(Boolean);
    const head = cwd ? git(cwd, ['rev-parse', 'HEAD']).stdout.trim() || null : null;
    recordCiMisses({ ...config, root: cwd ?? config.root }, { keys, failing: ci.failing ?? [], head });
  }
  if (fixRounds < 1) {
    log(`${ci.state === 'flaky' ? 'CI passed only with retries' : 'CI is red'} on ${pr}; no fixing round left (implement.ci.maxFixRounds): a person decides`);
    return { ...ci, fixed: false, rounds: 0 };
  }
  log(whole ? `a new PR check of ${pr}${comments.length ? `, with ${comments.length} bot comment(s) in it` : ''}` : comments.length ? `one fixing round on the bots' comments on ${pr} (${comments.map((c) => c.title).join('; ')})` : `${ci.state === 'flaky' ? 'CI passed only with retries' : 'CI is red'} on ${pr} (${ci.failing.join(', ')}); one fixing round on the failures`);
  beforeFix({ comments, whole });
  const seeded = !whole || comments.length > 0;
  fs.mkdirSync(path.dirname(seedFile), { recursive: true });
  if (seeded) writeText(seedFile, JSON.stringify({ score: 6, lensScores: {}, upheldFindings: comments.length ? commentFindings(comments) : ciFindings(gh, repo, pr, ci.failing, { branch }) }, null, 2));
  // The fix round knows its PR (council C7, live #120): what it changed goes into the PR body's "Changed by the PR check"
  // section, the ticket's notes and the PR's side effects, not only onto the branch.
  const prNumber = String(pr ?? '').match(/(?:\/pull\/)?(\d+)\/?$/)?.[1];
  const fixOut = run(process.execPath, [prCheckCli, 'run', ...(prNumber ? ['--pr', prNumber] : []), ...targetArgs, '--base', base, '--until', 'major', ...(seeded ? ['--fix-first', seedFile] : []), ...(whole ? ['--accepted-only'] : []), '--push', '--no-decision', '--json'], { cwd, env, timeout: (fixTimeoutSec ?? 72000) * 1000, stdio: ['pipe', 'pipe', 'inherit'] }); // a ceiling (10x the usual 2 h): its agents end on no progress; what it logs goes to the run's log
  // What the fix round did, for the person who decides when it could not fix the failures (council C7).
  const fixRun = (() => {
    try {
      const out = String(fixOut?.stdout ?? '');
      const j = JSON.parse(out.slice(Math.max(0, out.search(/^\{/m))));
      return { verdict: j.verdict ?? null, reason: j.reason ?? '', fixerNotes: j.fixerNotes ?? [], commits: j.commits ?? [], fixed: j.fixedFindings ?? [], open: (j.openFindings ?? []).map((f) => f.title), pushed: j.pushed === true, questions: j.verdict === 'QUESTION' ? j.questions ?? [] : [] };
    } catch {
      const failed = Number.isInteger(fixOut?.status) && fixOut.status !== 0;
      return { verdict: failed ? 'ESCALATED' : null, reason: failed ? `the fix round exited ${fixOut.status} without a result` : '', fixerNotes: [], commits: [], fixed: [], open: [], pushed: false, questions: [] };
    }
  })();
  afterFix(fixRun, { comments, whole });
  ci = await settled();
  log(`CI on ${pr} after the fix: ${ci.state}${ci.failing.length ? ` (${ci.failing.join(', ')})` : ''}`);
  return { ...ci, fixed: ci.state === 'success' && fixRun.verdict !== 'ESCALATED', rounds: 1, ...(green ? {} : { fixRun }), ...(fixRun.questions.length ? { questions: fixRun.questions } : {}) };
}

// Owner questions of a PR check (a ticket line the application contradicts): the ticket is not done until they are answered.
export const needsDecision = (questions) => ({ outcome: 'needs-decision', reason: `needs an owner decision: ${questions.map((q) => q.title).join('; ')}`, findings: questions.map((q) => ({ id: q.id, severity: 'question', title: q.title, detail: q.question || q.reason || '' })) });

// What a CI gate leaves for a person (council C7): null when the PR is delivered; otherwise the gate input that holds the
// merge at any severity and the result that fails the tickets on the board with options. A retry-only pass, red,
// unverified or conflicting CI, and a fix round that escalated (even when CI later passed) all wait for a person.
export function deliveryDecision(ci, { issues = [] } = {}) {
  const outcome = ciOutcome(ci);
  // A fix the critics did not then accept (no check after it, or one that still upholds something major) is not
  // delivered either (council C7, live #120: the CI fix round's commit was never critiqued).
  const asked = ci.questions?.length ? needsDecision(ci.questions) : null;
  const unchecked = (ci.fixRun?.commits ?? []).length > 0 && !['PASS', 'ACCEPTED', ...(asked ? ['QUESTION'] : [])].includes(ci.fixRun?.verdict);
  const escalated = ci.fixRun?.verdict === 'ESCALATED' || unchecked;
  if (outcome === 'done' && !escalated && !asked) return null;
  const state = asked ? asked.outcome : outcome === 'done' ? 'escalated' : outcome.replace(/^ci-/, '');
  const reason = [asked?.reason, asked && outcome === 'done' ? null : ciLine(ci), escalated ? (unchecked && ci.fixRun.verdict !== 'ESCALATED' ? `the fix round's commits were not accepted by a check after them (${ci.fixRun.verdict ?? 'no check'}${ci.fixRun.reason ? `: ${ci.fixRun.reason}` : ''})` : `the fix round escalated (${ci.fixRun.reason || 'no reason given'})`) : null].filter(Boolean).join('; ');
  const fixerNotes = (ci.fixRun?.fixerNotes ?? []).map((n) => ({ id: n.id, title: n.title ?? null, reason: String(n.reason ?? '') }));
  const findings = [
    ...(asked?.findings ?? []),
    ...(ci.flaky ?? []).map((t, i) => ({ id: `CI-FLAKY-${i + 1}`, severity: 'major', title: `A test passes only on a retry: ${t}` })),
    ...(ci.failing ?? []).filter((f) => !/^flaky: /.test(f)).map((f, i) => ({ id: `CI-${i + 1}`, severity: 'major', title: `CI check fails: ${f}` })),
    ...fixerNotes.map((n) => ({ id: n.id, severity: 'major', title: n.title ?? n.id, detail: `The fixer could not fix it: ${n.reason}` })),
  ];
  // `isUnread`: the host did not answer. Nothing is left for a person when the next try reads it.
  const isUnread = ci.state === 'unknown' && !escalated && !asked;
  return { state, outcome: asked ? asked.outcome : outcome === 'done' ? 'ci-escalated' : outcome, reason, ...(isUnread ? { isUnread } : {}), flaky: ci.flaky ?? [], failing: ci.failing ?? [], fixerNotes, findings, issues };
}

// Merges the base into the PR branch in its worktree and pushes, so GitHub can run the PR's CI.
function defaultResolveDirty(cwd, branch, base) {
  return async () => {
    const { mergeLatestBase } = await import('../../pipeline/lib/base-merge.mjs');
    const m = mergeLatestBase(cwd, base);
    if (m.conflict) return { merged: false, reason: `merging ${base} conflicts in ${(m.files ?? []).join(', ')}` };
    if (!m.merged) return { merged: Boolean(m.upToDate), reason: m.error ?? null };
    const from = pushBase(cwd, branch);
    if (from) gatePushedRecords(cwd, from);
    const p = runCmd('git', ['push', '-q', 'origin', `HEAD:${branch}`], { cwd });
    return p.status === 0 ? { merged: true } : { merged: false, reason: `push failed: ${String(p.stderr ?? '').trim().split('\n').pop()}` };
  };
}

// Tests that passed only on a retry in the PR's CI (Playwright's "N flaky" summary), from the logs of the head's runs
// (council C6: a green recording job hid two flaky specs). [{ test, run }]
export function parseFlaky(log) {
  const out = [];
  const lines = String(log ?? '').split('\n').map((l) => l.replace(/^[^\t]*\t[^\t]*\t\S+Z\s?/, ''));
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\d+ flaky\s*$/.test(lines[i])) continue;
    for (let j = i + 1; j < lines.length && /›/.test(lines[j]); j++) out.push(lines[j].trim());
  }
  return [...new Set(out)];
}

// The retried tests the successful runs' logs name, once each. No successful run for the head yet is not "no retried
// test": the check has nothing to read (council C9), so null.
function flakyIn(ci, runs) {
  const passed = runs.filter((r) => r.conclusion === 'success');
  return passed.length ? [...new Set(passed.flatMap((r) => parseFlaky(ci.log(r.id))))] : null;
}

// Null when the logs cannot be read (a gh call failed or timed out after its retries) or the head has no successful run
// to read yet: the retry check did not run,
// which is never the same as "no retried test" (council C12: a hung gh call must not end as a silent pass).
export function ciFlaky(target, repo, pr) {
  try {
    const { host, ci } = ciTarget(target, repo);
    if (ci.capabilities?.logs === false) return null;
    const head = host.pr.get(pr)?.headSha;
    if (!head) return null;
    return flakyIn(ci, ci.runs({ head, limit: 30 }));
  } catch {
    return null;
  }
}

// The run's word for a PR after CI: only CI that ran and passed is delivered (D-C8-3: a PR whose CI never ran was
// reported delivered).
export const ciOutcome = (ci) => (ci.state === 'success' ? 'done' : ci.state === 'failure' ? 'ci-red' : ci.state === 'flaky' ? 'ci-flaky' : ci.state === 'conflict' ? 'ci-conflict' : 'ci-unverified');
export const ciLine = (ci) => (ci.state === 'success' ? (ci.isSkipped ? 'every check is skipped while the PR is a draft' : 'CI green') : ci.state === 'failure' ? `CI red (${ci.failing.join(', ')}): not delivered` : ci.state === 'flaky' ? `CI green only with retries (${(ci.flaky ?? []).join('; ')}): not delivered` : ci.state === 'conflict' ? `the PR cannot merge${ci.detail ? ` (${ci.detail})` : ''}, so no CI ran: not delivered` : ci.state === 'unknown' ? `CI state unknown (${ci.error ?? 'the PR checks could not be read'}): not delivered` : ci.state === 'none' ? 'no CI check ran on the PR before the wait ended: not delivered' : `CI still running when the wait ended (${(ci.pending ?? []).join(', ')}): not delivered`);

// ---- before the PR exists (implement.preOpen) -----------------------------------------------------------------------
// The story branch's CI as ciState gives a PR's (scripts/pipeline/lib/ci/evidence.mjs branchPipelines): every pipeline a
// push of the branch runs, completed and green on this exact head; a skipped run is not a pass. `prOnly`: what only the
// PR will run. `label` is "<branch> (before its PR)": ciGate's logs and findings name the branch, never a PR number.
export const branchLabel = (branch) => `${branch} (before its PR)`;

export function branchCiState(target, repo, { branch, head, base, changed = [], ciSettings = {}, pipelines = branchPipelines }) {
  const w = pipelines(ciTarget(target, repo), { branch, head, base, changed, settings: ciSettings });
  const waiting = [w.missing?.length ? `not started: ${w.missing.join(', ')}` : null, w.running?.length ? `running: ${w.running.join(', ')}` : null].filter(Boolean);
  return {
    state: w.state,
    head,
    failing: (w.failing ?? []).map((n) => `workflow ${n}`),
    pending: waiting,
    names: (w.expected ?? []).filter((x) => !x.prOnly).map((x) => x.name).sort(),
    prOnly: w.prOnly ?? [],
    workflows: { expected: (w.expected ?? []).filter((x) => !x.prOnly).map((x) => x.name), missing: w.missing ?? [], running: w.running ?? [], failing: w.failing ?? [] },
    ...(w.error ? { error: w.error } : {}),
  };
}

// waitForCi's contract for a story branch: `where` is { branch, base, head: () => sha, changed: () => [paths] }, read on
// every poll, so a fixing round's push is waited for on its own SHA. 'none' (no pipeline runs on a push of this branch)
// ends the wait at once: the head cannot be proven before a PR, and the caller falls back (a draft PR).
export function branchWait(where, { pipelines = branchPipelines } = {}) {
  return async (target, repo, _label, { timeoutSec = WAIT.timeoutSec, pollSec = WAIT.pollSec, settleSec = WAIT.settleSec, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, now = Date.now, unknownPolls = UNKNOWN_POLLS, ciOptions = {} } = {}) => {
    const deadline = now() + timeoutSec * 1000;
    let last;
    let unreadable = 0;
    let greenSince = null;
    let greenHead = null;
    for (;;) {
      const head = where.head();
      last = branchCiState(target, repo, { branch: where.branch, head, base: where.base, changed: where.changed?.() ?? [], ciSettings: ciOptions.ciSettings ?? {}, pipelines });
      if (last.state === 'unknown') {
        unreadable += 1;
        log(`${where.branch}@${String(head).slice(0, 7)}: its CI could not be read (${last.error}); ${unreadable < unknownPolls && now() < deadline ? 'trying again' : 'giving up'}`);
        if (unreadable >= unknownPolls || now() >= deadline) return last;
        await sleep(pollSec * 1000);
        continue;
      }
      unreadable = 0;
      if (last.state === 'failure' || last.state === 'none') return last;
      // Green twice, a settle period apart, on the same head: a pipeline that registers late is not missed.
      if (last.state === 'success') {
        if (greenSince && greenHead === head && now() - greenSince >= settleSec * 1000) return last;
        if (greenHead !== head) {
          greenSince = now();
          greenHead = head;
        }
      } else greenSince = greenHead = null;
      if (now() >= deadline) return { ...last, timedOut: true };
      await sleep(pollSec * 1000);
    }
  };
}

// ciFlaky for a story branch's head: the logs of its successful push runs. Null when they cannot be read.
export function branchFlaky(where) {
  return (target, repo) => {
    try {
      const { ci } = ciTarget(target, repo);
      if (ci.capabilities?.logs === false) return null;
      const head = where.head();
      return flakyIn(ci, ci.runs({ head, limit: 30 }).filter((r) => r.sha === head || !r.sha));
    } catch {
      return null;
    }
  };
}

