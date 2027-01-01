#!/usr/bin/env node
// Implement stage of the AI pipeline: implements every story in a folder headlessly, one worktree and
// branch per story, driving the implementer through the review and feature verification stages. See docs/ai-pipeline/implement.md.
import { appendText } from '../pipeline/lib/redact.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnBackground } from '../pipeline/lib/background.mjs';
import { parseArgs, runMain } from '../pipeline/lib/cli.mjs';
import { INSTALL_ROOT, isDisabled, loadConfig } from '../pipeline/lib/config.mjs';
import { git } from '../pipeline/lib/git.mjs';
import { clearOutage, readOutage } from '../pipeline/lib/outage.mjs';
import { readMetrics } from '../pipeline/lib/state.mjs';
import { epicTickets, loadTicket } from '../pipeline/lib/tickets.mjs';
import { bootId, isProcessAlive, log, nowIso, readJson, run, selfProcess, setLogTag, writeJson } from '../pipeline/lib/util.mjs';
import { collectStories } from './lib/batch.mjs';
import { DECISIONS_FILE, OUTCOMES_FILE, PR_CHECKS_FILE, SUBTASK_RUNS_FILE, formatDecisionReport, labelDecisions } from './lib/decisions.mjs';
import { listSubtaskWorktrees, removeWorktree } from './lib/gitops.mjs';
import { board, claimStories, skipRefused, syncBoard, waitingFor } from './lib/board-events.mjs';
import { autoPrune } from '../factory/lib/prune.mjs';
import { epicBranchFor, epicShape, epicToFinish, epicToJoin, forgetVerdicts, formatEpicStatus, listEpicRuns, loadEpicRun, runEpic, saveEpicRun, undeliveredKeys, unitDied } from './lib/epic.mjs';
import { EPIC_PRS } from './lib/epic-plan.mjs';
import { applyEnv, backgroundResumeArgs, batchFile, cleanDeliveredBatch, markHistoryUnknown, describePlan, recoverDeadRun, formatSummary, implementStory, isForced, loadRun, plan, runBatch, runsDir, skippedOutcome, startResolvedReruns, waitingForPerson } from './lib/implement.mjs';
import { parallelFor } from './lib/resources.mjs';
import { requeue } from './lib/requeue.mjs';
import { activeRecord, endedIn, finish, giveUp, isWorkOver, putAside, toSay, unfinishedRecord } from './lib/run-record.mjs';
import { stopRun } from './lib/stop.mjs';
import { lspAdapter } from './lib/lsp.mjs';
import { isReopened, prIsOpen } from './lib/reopen.mjs';
import { setting } from '../pipeline/lib/settings.mjs';
import { exportSlots } from '../feature-verification/lib/slots.mjs';

setLogTag('implement');
const SCRIPT = fileURLToPath(import.meta.url);
// The story council's command, for the story rounds a requeue runs.
const STORY_SCRIPT = path.resolve(path.dirname(SCRIPT), '../story/story.mjs');
// A script run with its output appended to `logFile`; resolves with its exit code.
const runLogged = (config, logFile, script, args) =>
  new Promise((resolve) => {
    const fd = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [script, ...args], { cwd: config.root, stdio: ['ignore', fd, fd], env: process.env });
    fs.closeSync(fd);
    child.on('exit', (code) => resolve(code ?? 1));
  });

const USAGE = `Usage: node scripts/implement/implement.mjs <command> [options]

  run <KEY...> | --epic <EPIC> [--prs auto|one|per-ticket|grouped] [--no-plan|--plan] [--standalone]
        [--parallel N|auto] [--base <ref>] [--pr] [--keep] [--force] [--takeover] [--dry-run]
        implement the given board tickets (fetched into .factory/state/board/; a cached story.md or a
        <KEY>-<title>.md file works too), or every story of an epic in Blocked-by order: each gets a
        worktree and branch, the implementer agent, the review loop and verified tests. Stories "Blocked
        by" another story in the batch run after it, stacked on its branch. The run syncs the board and
        claims each story's card first; a card another machine holds is skipped unless --takeover.
        --force runs stories again that are already implemented (or whose card is in Pending Review or Done);
        their delivery then needs a person's review (a rejection may be missing from the ticket's record).
        With prune.afterDelivery (alpha, off by default), once a ticket or unit is delivered and the remote
        confirms it, the worktree and local branch its run created are removed (docs/ai-pipeline/disk.md);
        --keep (or prune.keepLocal) keeps them for debugging.
        With --epic, the epic is planned once (design note; a bug epic with --prs one or per-ticket has none), its tickets run from one epic branch (or one
        branch per PR group) and merge into it. --prs (implement.epic.prs) says how many PRs:
          auto        one PR, or for a bug epic (more than half bugs) PRs of bugs the orchestrator groups (default)
          one         one PR for the epic
          per-ticket  one PR per ticket, in Blocked-by order
          grouped     PRs of tickets the orchestrator groups, at most implement.epic.maxTicketsPerGroup each
        A feature epic's PRs always verify its cross-story journeys once. --no-plan (implement.epic.plan false)
        skips the epic plan: each ticket gets its own branch and PR, and --prs is ignored. --plan forces the
        plan on. A ticket of an epic whose run did not finish goes on with that run, its tickets and its
        PR setting, unless --standalone; --force and --takeover are then for the given tickets only.
        Tickets that wait for the answer on a given one run along with it.
  run <KEY...> --recheck [--dry-run]
        implements nothing: sends tickets already delivered in a PR of their own back to the wait after its
        open. Once CI is green, the PR is held for one whole PR check in fix mode, with the open comments of
        the accounts in implement.ci.commentAccounts in it. What the check accepts is pushed, its checks by
        hand are corrected, and the PR is ready again.
  resume [KEY] [--parallel N] [--pr] [--keep] [--background] [--stopped] [--give-up]
                                 continue the last run that did not finish: stories it finished are
                                 kept, interrupted ones resume in their worktree, the rest run. When
                                 only its tickets were not told yet, they are, and nothing runs.
                                 --give-up ends it: its tickets are told that it died
                                 --stopped also continues a story \`implement stop\` ended while it
                                 waited for its PR's CI, at that CI wait (never automatically)
                                 --background (used by \`pipeline resume\`) starts it detached, and
                                 only if it was interrupted (and includes KEY, if given)
  requeue [--requeue-only] [--dry-run] [--parallel N|auto] [--no-pr] [--base <ref>]
                                 continue a run that did not finish (recovery.maxRetries times at
                                 most, then its tickets are told), board sync, then run every ticket a human resolved on GitHub
                                 (escalation-resolved, no needs-human) in one batch (tickets of an epic
                                 run in progress join their delivery unit). No-op when nothing is
                                 resolved, an implement run is active here, or the agent provider is out. --requeue-only moves the cards and starts nothing;
                                 --dry-run prints the plan. Logs to .factory/state/logs/requeue-<time>.log.
  status [story]                 progress of the latest run, with each story's subtasks and each epic run
  stop                           end the current run and every process it started (feature verification,
                                 PR check); nothing resumes it. \`run <KEY> --force\` starts a story again
  cleanup [story...]             remove the subtask worktrees and branches a failed run left behind
                                 (all stories when none given); stops their language servers
  metrics [--json] [--since <iso-date>]
  decisions [--story KEY] [--json]
                                 the orchestrator's decisions joined with how their subtasks went,
                                 labeled over-provisioned, under-provisioned, bad-split,
                                 should-have-been-self, weak-verification

Hooks (called by scripts/pipeline/pipeline.mjs)
  hook session-start             says so when the last implement run was interrupted

Internal
  story <KEY> --file <path> --base <ref> --branch <name> --worktree <dir> --result <file> [--merge b1,b2] [--pr] [--resume]
        [--epic-note <file>] [--epic-branch <branch>]`;

// The epic as the epic runner needs it: key, title, issue number and URL, and its cached ticket.
const epicInfo = (ticket, key) => (ticket ? { ...ticket, number: ticket.issue?.number ?? null, url: ticket.issue?.url ?? null } : { key: String(key).startsWith('epic-') ? key : `epic-${key}`, title: key, number: null, url: null, file: null });

// The Delivery line of an epic run, from the shape the run delivers (epicShape): what the units are, and how.
function deliveryLine(config, epic, shape) {
  if (shape.kind === 'epic') return ['epic', `One branch ${epicBranchFor(config, epic.key)} and one PR for ${epic.key}.`];
  if (shape.feature) return [`feature epic split into PRs (${shape.planned ? 'groups the orchestrator chooses' : 'one per ticket'})`, 'Each PR group gets its own branch and PR; the cross-story journeys are verified on one of them.'];
  if (shape.one) return ['bug group (one for every ticket)', 'Bug epic: one bug-fix PR for every ticket, rated by the review gate.'];
  return shape.planned ? ['bug groups', 'Bug epic: the orchestrator groups the tickets into PRs.'] : ['bug groups (one per ticket)', 'Bug epic: one PR per ticket, in Blocked-by order.'];
}

async function runStories(config, inputs, { base, force = false, takeover = false, parallel, pr = false, keep = false, dryRun = false, extraSources = [], epicRun = null, delivery = 'story', resumeStopped = false, recheck = false, resumed = null, named = null, isWholeEpic = false }) {
  // --keep: what a delivered run made on this machine stays (for debugging); every process of the run reads it.
  if (keep) process.env.FACTORY_KEEP_LOCAL = '1';
  // Every record this run writes (usage, decisions, outcomes) says how it was delivered.
  process.env.PIPELINE_DELIVERY = delivery;
  // feature verification leases its own stack slot per story when several run at once (scripts/feature-verification/lib/slots.mjs).
  process.env.IMPLEMENT_PARALLEL = String(parallel);
  // featureVerification.slots.enabled (FV_USE_SLOTS 0 or 1 overrides it) decides for every agent of the run: the stack
  // guard and teststack read it from FV_USE_SLOTS.
  exportSlots(config);
  // The tickets a run brought along itself are not the ones the person gave --force and --takeover for.
  const isGiven = (key) => isWholeEpic || !named || named.includes(key);
  const forced = force && named && !isWholeEpic ? new Set(named) : force;
  // One run over all the lives of its process, whose tickets keep what they came to.
  const last = resumed && !resumed.finishedAt ? resumed : null;
  const stories = plan(config, inputs, { base, force: forced, resumeStopped, checkPrState: !dryRun, recheck, endedIn: (key) => last && endedIn(config, last, key) });
  // Before the first claim: a ticket that says the factory works on it is in a record, whatever becomes of this process.
  const record = { inputs: inputs.map((p) => path.resolve(p)), extraSources, base, parallel, pr, keep: Boolean(keep), delivery, epic: epicRun ? { key: epicRun.epic.key, only: epicRun.only ?? null, prs: epicRun.prs ?? null } : null, named, recheck: recheck || Boolean(last?.recheck), ...selfProcess(), startedAt: last?.startedAt ?? nowIso(), finishedAt: null, resumes: last?.resumes ?? 0, previous: resumed ? resumed.previous : unfinishedRecord(config) ?? undefined };
  if (!dryRun) {
    writeJson(batchFile(config), record);
    const keysWhere = (test) => stories.filter(test).map((s) => s.key);
    putAside(config, record, keysWhere((s) => !s.skip), { over: keysWhere((s) => s.skip && (s.doneBefore || s.implemented || s.abandoned)) });
    writeJson(batchFile(config), record);
  }
  // Every return from here on: each ticket the run took up hears what became of it. Returns whether all of them did.
  const end = (results) => {
    const isOurs = (r) => taken.has(r.key) || r.waitsFor || !['done', 'skipped'].includes(r.outcome) || loadRun(config, r.key)?.unsaid;
    record.toSay = toSay(config, record, results.filter(isOurs));
    const isEnded = finish(config, record);
    if (!isEnded) console.log('\nSome tickets were not told yet: `implement resume` (or the next requeue) tries again, and runs nothing for it.');
    return isEnded;
  };
  const taken = new Set(stories.filter((s) => !s.skip).map((s) => s.key));
  const skipped = () => stories.map((s) => ({ ...s, ...skippedOutcome(s) }));
  // Sent back for a new check of its PR, a ticket keeps its card and whatever a person decided on it.
  if (!dryRun && !recheck) {
    // The board: closed stories to Done and epics in step, then this machine claims the cards it runs.
    const synced = syncBoard(config.root);
    // A forced run, or one that claims cards the board could not sync first, may miss a person's rejection recorded only
    // on the board or on a PR the ticket's record does not name: its delivery needs a person's review (review gate).
    if (force || !synced) markHistoryUnknown(config, stories.filter((s) => !s.skip && (!synced || isForced(forced, s.key))), force ? 'a forced re-run (implement run --force): a rejection recorded only on the board or on a PR its record does not name may be missing' : 'the board could not be synced before the run claimed it: a rejection a person made since the last sync may be missing');
    // What is merged into a unit without its pull request is worked on too: the unit's delivery is its.
    if (epicRun && !epicRun.only) for (const key of undeliveredKeys(config, epicRun.epic.key)) if (stories.find((s) => s.key === key)?.doneBefore) taken.add(key);
    const [given, along] = [true, false].map((isNamed) => [...taken].filter((key) => isGiven(key) === isNamed));
    const claims = new Map([...claimStories(config.root, given, { force, takeover }), ...claimStories(config.root, along)]);
    for (const key of skipRefused(stories, claims, { named })) {
      taken.delete(key);
      log(`${key}: ${stories.find((s) => s.key === key).skip}; skipped.`);
    }
    if (epicRun) forgetVerdicts(config, epicRun.epic, stories.filter((s) => !s.skip && (s.resolved || isForced(forced, s.key))).map((s) => s.key));
    startResolvedReruns(config, stories, { pr });
  }
  if (epicRun) {
    const { epic, only } = epicRun;
    const join = only ? ` (joining the in-progress run of ${epic.key})` : '';
    const [what, how] = deliveryLine(config, epic, epicRun.shape);
    console.log(`Delivery: ${what}${join}. ${how}`);
    const groups = epicRun.shape.kind === 'groups';
    console.log(stories.map((s, i) => `${String(i + 1).padStart(2)}. ${s.key.padEnd(10)} ${s.skip ? `skip: ${s.skip}` : `${s.branch} <- ${groups ? 'its group branch' : "the epic's branch"}`}${s.blockedBy.length ? `  (blocked by ${s.blockedBy.join(', ')})` : ''}`).join('\n'));
  } else console.log(describePlan(stories));
  if (dryRun) return 0;
  // Or every ticket is merged, and only the pull request is to come (the last one missing was closed by hand).
  const isUndelivered = epicRun && !epicRun.only && undeliveredKeys(config, epicRun.epic.key).length > 0 && stories.every((s) => s.doneBefore || s.implemented || s.abandoned);
  if (stories.every((s) => s.skip) && !(epicRun && (unitDied(config, epicRun.epic.key) || isUndelivered))) {
    // An epic none of whose tickets can run because they wait for a person is waiting, said out loud and saved, never a
    // silent success (council C8 proof: the epic run printed the skip and exited 0 with no epic outcome).
    const waiting = epicRun && !epicRun.only ? stories.filter((s) => /^waiting for a person/.test(s.skip ?? '')).map((s) => s.key) : [];
    const isEnded = end(skipped());
    if (!waiting.length) return isEnded ? 0 : 1;
    const reason = `${waiting.join(', ')} ${waiting.length === 1 ? 'waits' : 'wait'} for a person's decision (on the ticket)`;
    saveEpicRun(config, epicRun.epic.key, { status: 'waiting', outcome: 'waiting', reason, waiting, finishedAt: nowIso() });
    console.log(`\n${epicRun.epic.key}: waiting\n           ${reason}`);
    return 1;
  }
  // Agents may read only the tickets handed to this run (scripts/pipeline/lib/story-guard.mjs): a cached
  // ticket's whole folder (story and its own mockups), or the files and folders given.
  // An epic run also hands over the epic's own ticket (its body and mockups).
  process.env.PIPELINE_STORY_SOURCES = [...inputs.map((p) => (path.basename(p) === 'story.md' ? path.dirname(path.resolve(p)) : path.resolve(p))), ...extraSources].join(path.delimiter);
  // One marker for the whole run, shared by its worker and feature verification processes (outage.mjs). A new run starts
  // clean: the operator resumes once the provider is back.
  process.env.PIPELINE_OUTAGE_FILE = path.join(runsDir(config), 'agent-outage.json');
  clearOutage();
  // Disk (dogfood: worktrees, stack images and old installs filled the disk): what no run needs goes first, then a run
  // that would start below prune.minFreeGb refuses to, and every new ticket, group or pair pauses while space is short.
  const start = await autoPrune(config.root, { when: 'start', log });
  if (!start.room.ok) {
    const reason = `only ${start.room.freeGb} GB free, below prune.minFreeGb (${start.room.minFreeGb} GB), after pruning what no run needs`;
    console.error(`Not started: ${reason}. \`factory prune --dry-run\` lists what the pipeline still holds; free space and run again.`);
    // A new check that did not start changes nothing about a delivered ticket.
    if (recheck) {
      finish(config, record);
      return 75;
    }
    const [first] = taken;
    end(skipped().map((s) => (!taken.has(s.key) ? s : { ...s, outcome: 'no-disk', reason, ...(s.key === first ? {} : { waitsFor: first }) })));
    return 75;
  }
  if (start.room.minFreeGb) {
    process.env.FACTORY_DISK_MIN_GB = String(start.room.minFreeGb);
    process.env.FACTORY_DISK_ROOT = config.root;
    process.env.FACTORY_DISK_WORKTREES = path.resolve(config.root, config.implement.worktreeDir.replace('{repo}', path.basename(config.root)));
  }
  let results;
  let epicSummary = null;
  if (epicRun) {
    const r = await runEpic(config, { ...epicRun, inputs, base, parallel, pr, force: forced, turnedDown: new Map(stories.filter((s) => s.skip && !s.doneBefore).map((s) => [s.key, skippedOutcome(s)])), script: SCRIPT });
    results = r.results;
    epicSummary = r.epic;
  } else results = await runBatch(config, stories, { parallel, pr, script: SCRIPT });
  // An agent provider outage interrupts the run: no card moves to Failed, and the batch stays
  // unfinished so `implement resume` continues it.
  const outage = readOutage(Date.parse(record.startedAt));
  if (outage) {
    writeJson(batchFile(config), { ...record, outage });
    console.log(`\n${formatSummary(results)}`);
    console.log(`\nStopped: the agent provider is unavailable (${outage.cli}, ${outage.agent}: ${outage.reason}).\nUnfinished stories keep their cards. Run \`node scripts/pipeline/pipeline.mjs implement resume\` once it is back.`);
    return 75;
  }
  const isEnded = end(results);
  // The run's end leaves every surface current without a person's `board sync`: it evaluates the gate of every open PR again
  // with the CI that has finished since.
  if (results.some((r) => r.pr)) syncBoard(config.root);
  // What each delivered ticket made here (its manifest) goes once nothing in the batch or a saved resume builds on it.
  if (!epicRun) await cleanDeliveredBatch(config, stories);
  // The run's own build output and superseded images go once it no longer needs them.
  await autoPrune(config.root, { when: 'end', log });
  console.log(`\n${formatSummary(results)}`);
  if (epicSummary) console.log(`\n${epicSummary.key}: ${epicSummary.outcome}${epicSummary.prs?.length ? `  ${epicSummary.prs.join(' ')}` : ''}${epicSummary.reason ? `\n           ${epicSummary.reason}` : ''}`);
  const storiesOk = results.every((r) => ['done', 'skipped'].includes(r.outcome)) && results.some((r) => r.outcome === 'done');
  return isEnded && storiesOk && (!epicSummary || ['done', 'joined'].includes(epicSummary.outcome)) ? 0 : 1;
}

// `pipeline resume` fans out to every stage and waits for each, so the batch restarts detached.
function resumeInBackground(config, key, { keep = false } = {}) {
  const batch = unfinishedRecord(config);
  if (!batch) {
    console.log('No interrupted implement run.');
    return 0;
  }
  const inputs = batch.inputs.filter((p) => fs.existsSync(p));
  if (key && !isWorkOver(batch) && !collectStories(inputs).some((s) => s.key === key.toUpperCase())) {
    console.log(`The interrupted implement run does not include ${key}.`);
    return 0;
  }
  const bg = spawnBackground(config, { script: SCRIPT, key: 'batch', stage: 'implement', args: backgroundResumeArgs({ keep }) });
  // Claimed right away so a second `resume` does not start the batch twice; an explicit --keep stays with the batch.
  writeJson(batchFile(config), { ...batch, ...(keep ? { keep: true } : {}), pid: bg.pid, boot: bootId() });
  console.log(`Resumed the interrupted implement run in the background (pid ${bg.pid}, log: ${bg.log}).`);
  return 0;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest, new Set(['parallel', 'base', 'since', 'file', 'branch', 'worktree', 'result', 'merge', 'story', 'epic', 'prs', 'epic-note', 'epic-branch', 'reopened-pr']));
  if (!command || command === 'help' || flags.help) {
    console.log(USAGE);
    return 0;
  }
  const config = applyEnv(loadConfig('implement'));
  // Every language-server daemon started under this run (by the harness or by an agent's MCP bridge) carries this
  // pid in its lease, and is stopped when the run ends, whatever the outcome (dogfood C5: a finished epic's daemon
  // held the only slot). A run killed outright is reaped by the next lease acquisition (dead run pid).
  if (['run', 'resume'].includes(command) && !process.env.PIPELINE_RUN_PID) {
    process.env.PIPELINE_RUN_PID = String(process.pid);
    process.on('exit', () => {
      spawnSync(process.execPath, [path.join(INSTALL_ROOT, 'scripts/lsp/lspd.mjs'), 'stop-run', '--run', String(process.pid)], { stdio: 'ignore', timeout: 60_000 });
    });
  }

  switch (command) {
    case 'run': {
      const recheck = Boolean(flags.recheck);
      if (recheck && (flags.epic || flags.force || flags.takeover)) {
        console.error('--recheck takes delivered ticket keys, without --epic, --force or --takeover.');
        return 2;
      }
      // One run per checkout: a second one would overwrite the batch record the first needs to resume, and treat the
      // first one's stories as interrupted (dogfood C15).
      if (!flags['dry-run']) {
        const active = activeRecord(config);
        if (active) {
          console.error(`Not started: an implement run is active in this checkout (pid ${active.pid}, started ${active.startedAt}). Wait for it to finish, or stop it with \`implement stop\`.`);
          return 75;
        }
      }
      // A previous run that was killed: its daemons and unshipped metrics are dealt with first (council C11).
      if (!flags['dry-run']) await recoverDeadRun(config);
      const isKey = (arg) => /^[A-Z][A-Z0-9]*-\d+$/i.test(arg) && !fs.existsSync(arg);
      // What the person names, before the run adds to it.
      const named = positional.flatMap((arg) => (isKey(arg) ? [arg.toUpperCase()] : collectStories([arg]).map((s) => s.key)));
      // --epic <EPIC> stands for the epic's stories on the board (its sub-issues), fetched into the cache.
      let epicDir = null;
      if (flags.plan && flags['no-plan']) {
        console.error('Give --plan or --no-plan, not both.');
        return 2;
      }
      // implement.epic.plan false (--no-plan): no epic plan, each ticket its own branch and PR (delivery "story" in the records).
      const planned = flags['no-plan'] ? false : flags.plan ? true : setting(config, 'implement.epic.plan') !== false;
      const delivery = planned ? 'epic' : 'story';
      if (flags.prs !== undefined && !EPIC_PRS.includes(flags.prs)) {
        console.error(`--prs must be one of ${EPIC_PRS.join(', ')}.`);
        return 2;
      }
      const prs = typeof flags.prs === 'string' ? flags.prs : null;
      const configuredPrs = setting(config, 'implement.epic.prs');
      if (!planned && (prs || configuredPrs !== 'auto')) log(`implement.epic.prs (${prs ?? configuredPrs}) is ignored: the epic plan is off (implement.epic.plan false or --no-plan), so each ticket gets its own branch and PR.`);
      let epicRun = null;
      if (typeof flags.epic === 'string') {
        const stories = epicTickets(config, flags.epic);
        if (!stories.length) {
          console.error(`Epic ${flags.epic} has no stories on the board (or in the ticket cache).`);
          return 2;
        }
        const epic = stories[0].epic ? loadTicket(config, stories[0].epic, { fetch: false }) : null;
        if (epic) epicDir = config.abs(epic.dir);
        console.log(`Epic ${epic?.key ?? flags.epic}${epic ? ` (${epic.title})` : ''}: ${stories.map((s) => s.key).join(', ')}`);
        positional.push(...stories.map((s) => s.key).filter((k) => !positional.includes(k)));
        if (planned) {
          const info = epicInfo(epic, stories[0].epic ?? flags.epic);
          epicRun = { epic: info, tickets: stories, prs, shape: epicShape(config, info.key, stories, prs) };
        }
      }
      if (!positional.length) {
        console.error(`Give story keys, --epic <EPIC>, or story files.\n\n${USAGE}`);
        return 2;
      }
      // A story key (SHOP-3) stands for its ticket, fetched from the board into the cache (re-checked
      // when already cached, so the run works from the issue's current text).
      const given = [];
      let pr = recheck || Boolean(flags.pr);
      for (const [i, arg] of positional.entries()) {
        if (isKey(arg)) {
          const story = loadTicket(config, arg.toUpperCase(), { update: true });
          if (!story || !['story', 'bug'].includes(story.type)) {
            console.error(`${arg} is not a story on the board (\`node scripts/board/board.mjs fetch ${arg}\` shows why).`);
            return 2;
          }
          positional[i] = config.abs(story.file);
          given.push(story);
        }
      }
      if (!epicRun && !recheck) {
        const answered = given.filter((t) => flags.force || !waitingForPerson(config, t));
        for (const { key, epic, waiting } of waitingFor(config.root, answered.map((t) => t.key))) {
          const at = given.findIndex((t) => t.key === key);
          if (epic && flags.standalone) continue;
          if (epic && !loadEpicRun(config, epic)) {
            console.log(`${key} is part of a run of ${epic} on another machine, which goes on with it there (--standalone runs it here on its own).`);
            positional.splice(positional.indexOf(config.abs(given[at].file)), 1);
            given.splice(at, 1);
          } else if (!epic) {
            const along = waiting.filter((k) => !given.some((t) => t.key === k)).map((k) => loadTicket(config, k, { update: true })).filter(Boolean);
            if (along.length) console.log(`${along.map((t) => t.key).join(', ')} waited for ${key} and ${along.length === 1 ? 'runs' : 'run'} along with it.`);
            given.push(...along);
            positional.push(...along.map((t) => config.abs(t.file)));
          }
        }
        if (!positional.length) return 0;
      }
      if (!epicRun && !recheck && planned && !flags.standalone && given.length === positional.length) {
        // A reopened bug fix joins its PR group again while that PR is open. Any other ticket of an epic whose run did not
        // finish goes on with that run.
        const reopening = { reopen: given.some((t) => isReopened(config, t)), prOpen: (url) => prIsOpen(config, url) === true };
        const found = epicToFinish(config, given, reopening);
        // No ticket of that run was given: nothing of it goes on, and these run on their own.
        const isApart = Boolean(found) && !given.some((t) => found.keys.includes(t.key));
        const unfinished = isApart ? null : found;
        const join = found ? null : epicToJoin(config, given, reopening);
        if (unfinished) {
          const { state, keys, unknown, others } = unfinished;
          if (others.length) {
            console.error(`Not started: ${given.filter((t) => t.epic === state.epic).map((t) => t.key).join(', ')} goes on with the unfinished run of ${state.epic}, and ${others.join(', ')} is no part of it. Run them apart (--standalone runs a ticket of the epic on its own).`);
            return 2;
          }
          if (unknown.length) console.log(`${unknown.join(', ')} is not in the unfinished run of ${state.epic}, and is not run (--standalone runs it on its own).`);
          const tickets = keys.map((key) => given.find((t) => t.key === key) ?? loadTicket(config, key, { update: true })).filter(Boolean);
          const epic = loadTicket(config, state.epic, { fetch: false });
          if (epic) epicDir = config.abs(epic.dir);
          console.log(`Going on with the unfinished run of ${state.epic}: ${keys.join(', ')}`);
          positional.splice(0, positional.length, ...tickets.map((t) => config.abs(t.file)));
          epicRun = { epic: epicInfo(epic, state.epic), tickets, prs: null, shape: epicShape(config, state.epic, tickets) };
          pr ||= Boolean(state.pr);
        } else if (join) {
          const epic = loadTicket(config, join.state.epic, { fetch: false });
          if (epic) epicDir = config.abs(epic.dir);
          epicRun = { epic: epicInfo(epic, join.state.epic), tickets: given, only: given.map((t) => t.key), shape: join.state.shape };
        }
      }
      if (!flags['dry-run'] && config.baseRef.startsWith('origin/') && git(config.root, ['fetch', '-q', 'origin']).status !== 0) log('git fetch origin failed; using the local refs.');
      const parallel = parallelFor(config, flags.parallel, { dryRun: Boolean(flags['dry-run']) });
      return runStories(config, positional, { base: flags.base ?? config.baseRef, force: Boolean(flags.force), takeover: Boolean(flags.takeover), parallel, recheck, named, isWholeEpic: typeof flags.epic === 'string', pr, keep: Boolean(flags.keep), dryRun: Boolean(flags['dry-run']), extraSources: epicDir ? [epicDir] : [], epicRun, delivery: epicRun ? 'epic' : delivery });
    }

    case 'resume': {
      if (flags.background) return resumeInBackground(config, positional[0], { keep: Boolean(flags.keep) });
      // A crashed run's language-server daemons outlive it and hold their slots: stop them first.
      const reaped = run(process.execPath, [path.join(INSTALL_ROOT, 'scripts/lsp/lspd.mjs'), 'orphans'], { cwd: config.root, timeoutSec: 60 });
      try {
        const stopped = JSON.parse(String(reaped.stdout).trim().split('\n').pop()).stopped ?? [];
        if (stopped.length) log(`stopped ${stopped.length} language-server daemon(s) of a dead run: ${stopped.map((x) => x.worktree).join(', ')}`);
      } catch {
        // best effort
      }
      const batch = readJson(batchFile(config), null);
      await recoverDeadRun(config, { batch });
      if (!batch) {
        console.log('No implement run to resume.');
        return 0;
      }
      // A resume in the background is started with the record already in its name.
      if (!batch.finishedAt && batch.pid !== process.pid && isProcessAlive(batch.pid, batch.boot)) {
        console.error(`The last implement run is still going (pid ${batch.pid}).`);
        return 1;
      }
      if (isWorkOver(batch) || (flags['give-up'] && !batch.finishedAt)) {
        if (!isWorkOver(batch)) giveUp(config, batch);
        Object.assign(batch, selfProcess());
        const isEnded = finish(config, batch);
        const refused = batch.toSay.filter((e) => e.isRefused).map((e) => e.key);
        if (refused.length) console.log(`Not told, something else stands there by now: ${refused.join(', ')}.`);
        console.log(isEnded ? 'Nothing of the last run is left to tell or to run.' : 'Some tickets could not be told. The next resume tries again.');
        return isEnded ? 0 : 1;
      }
      const inputs = batch.inputs.filter((p) => fs.existsSync(p));
      if (!inputs.length) {
        console.error(`The stories of the last run are gone: ${batch.inputs.join(', ')}.`);
        return 1;
      }
      const parallel = parallelFor(config, flags.parallel ?? batch.parallel);
      // Labels may have changed since (a human resolved a ticket on GitHub): refresh the cached tickets
      // so plan() sees escalation-resolved.
      for (const s of collectStories(inputs)) if (path.basename(s.file) === 'story.md') loadTicket(config, s.key, { update: true });
      // An epic run resumes from its epic state: the plan, foundation and merged stories are kept.
      let epicRun = null;
      if (batch.epic?.key) {
        const epic = loadTicket(config, batch.epic.key, { fetch: false });
        const tickets = collectStories(inputs).map((s) => loadTicket(config, s.key, { fetch: false })).filter(Boolean);
        const prs = batch.epic.prs ?? null;
        epicRun = { epic: epicInfo(epic, batch.epic.key), tickets, only: batch.epic.only ?? null, prs, shape: epicShape(config, batch.epic.key, tickets, prs) };
      }
      return runStories(config, inputs, { base: batch.base, parallel, pr: Boolean(flags.pr ?? batch.pr), keep: Boolean(flags.keep ?? batch.keep), extraSources: batch.extraSources ?? [], epicRun, delivery: batch.delivery ?? 'story', resumeStopped: Boolean(flags.stopped), resumed: batch, named: batch.named ?? null });
    }

    case 'requeue': {
      const logFile = path.join(config.root, config.stateDir, 'logs', `requeue-${nowIso().replace(/[:.]/g, '-')}.log`);
      const dryRun = Boolean(flags['dry-run']);
      if (!dryRun) fs.mkdirSync(path.dirname(logFile), { recursive: true });
      const out = (m) => {
        const line = `${nowIso()} ${m}`;
        console.log(m);
        if (!dryRun) appendText(logFile, `${line}\n`);
      };
      const r = await requeue(
        config,
        { requeueOnly: Boolean(flags['requeue-only']), dryRun, parallel: flags.parallel ?? 'auto', pr: !flags['no-pr'], base: typeof flags.base === 'string' ? flags.base : null },
        {
          log: out,
          board: (args) => board(config.root, args),
          ticketOf: (key) => loadTicket(config, key, { update: true }),
          epicRunOf: (epic) => loadEpicRun(config, epic),
          // Each batch is a normal `implement run`, each story round a normal `story write`; their output goes to the
          // requeue log.
          runImplement: (args) => runLogged(config, logFile, SCRIPT, args),
          runStory: (key) => runLogged(config, logFile, STORY_SCRIPT, ['write', key]),
        },
      );
      if (!dryRun && r.status !== 'nothing' && r.status !== 'skipped') console.log(`Log: ${path.relative(config.root, logFile)}`);
      return r.exit;
    }

    case 'hook': {
      if (positional[0] !== 'session-start' || isDisabled()) return 0;
      if (unfinishedRecord(config)) process.stdout.write('The last implement run was interrupted (crash, kill or reboot). Run `node scripts/pipeline/pipeline.mjs resume` to continue it in the background.');
      return 0;
    }

    case 'story': {
      const key = positional[0];
      const result = await implementStory(config, {
        key,
        file: flags.file,
        base: flags.base,
        branch: flags.branch,
        worktree: flags.worktree,
        merge: flags.merge ? String(flags.merge).split(',') : [],
        epicNote: typeof flags['epic-note'] === 'string' ? flags['epic-note'] : null,
        epicBranch: typeof flags['epic-branch'] === 'string' ? flags['epic-branch'] : null,
        pr: Boolean(flags.pr),
        resume: Boolean(flags.resume),
        fromRemote: Boolean(flags['from-remote']),
        reopenedPr: typeof flags['reopened-pr'] === 'string' ? flags['reopened-pr'] : null,
      }).catch((error) => ({ key, outcome: 'error', reason: error.message }));
      writeJson(flags.result, result);
      return 0;
    }

    case 'stop': {
      const r = stopRun(config, { runsDir: runsDir(config), batchFile: batchFile(config) });
      if (r.reason) console.log(r.reason);
      else console.log(`Stopped ${r.stopped.length} process group(s)${r.stopped.length ? ` (${Object.entries(r.what).map(([pid, w]) => `${w} ${pid}`).join(', ')})` : ''}; ${r.stories.length ? `${r.stories.join(', ')} marked stopped` : 'no story was running'}. \`implement run <KEY> --force\` starts a story again.${r.cleaned ? ` Cleaned up: ${r.cleaned.daemons} language-server daemon(s), ${r.cleaned.slots.length} stack slot(s)${r.cleaned.slots.length ? ` (${r.cleaned.slots.join(', ')})` : ''}.` : ''}`);
      return 0;
    }

    case 'status': {
      const dir = runsDir(config);
      const keys = positional.length ? positional : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^[A-Z][A-Z0-9]*-\d+\.json$/.test(f)).map((f) => f.slice(0, -5)) : [];
      if (!keys.length && !listEpicRuns(config).length) console.log('No implement runs.');
      if (unfinishedRecord(config)) console.log('The last implement run was interrupted. Continue it with `node scripts/pipeline/pipeline.mjs implement resume`.');
      for (const key of keys) {
        const r = loadRun(config, key);
        if (!r) continue;
        console.log(`${key.padEnd(10)} ${String(r.status).padEnd(9)} ${r.outcome ?? '-'}${r.branch ? `  ${r.branch}` : ''}${r.log ? `  log: ${r.log}` : ''}${r.reason ? `\n           ${r.reason}` : ''}`);
        const o = r.orchestration;
        if (o?.mode) {
          console.log(`           ${o.mode}${o.decisionId ? ` (decision ${o.decisionId.slice(0, 8)})` : ''}, ${r.agentRuns ?? o.agentRuns ?? 0} agent runs, ${r.lspCalls ?? o.lspCalls ?? 0} LSP calls${r.signatureChangesWithoutReferences ?? o.signatureChangesWithoutReferences ? ', signature changed without find-references' : ''}`);
          for (const st of o.subtasks ?? []) console.log(`             ${st.id.padEnd(12)} ${String(st.status).padEnd(12)} round ${st.rounds ?? 0}${st.worktree && st.status !== 'merged' ? `  ${st.worktree}` : ''}`);
        }
      }
      if (!positional.length) for (const e of listEpicRuns(config)) console.log(formatEpicStatus(e));
      const left = listSubtaskWorktrees(config.root, config.implement.branchPrefix, positional[0] ?? null);
      if (left.length) console.log(`\nSubtask worktrees still on disk (implement cleanup removes them):\n${left.map((w) => `  ${w.key.padEnd(10)} ${w.id.padEnd(12)} ${w.path}`).join('\n')}`);
      return 0;
    }

    case 'cleanup': {
      const keys = positional.length ? positional : [null];
      const lsp = lspAdapter(config);
      let n = 0;
      for (const key of keys) {
        for (const w of listSubtaskWorktrees(config.root, config.implement.branchPrefix, key)) {
          await lsp.stop(w.path);
          removeWorktree(config.root, w.path, w.branch);
          console.log(`removed ${w.path} (${w.branch})`);
          n++;
        }
      }
      if (!n) console.log('No subtask worktrees to remove.');
      return 0;
    }

    case 'decisions': {
      const read = (f) => readMetrics(config, f).filter((r) => !flags.story || r.story === flags.story);
      // PR check records of an epic check list every ticket in `stories`.
      const prChecks = readMetrics(config, PR_CHECKS_FILE).filter((r) => !flags.story || r.story === flags.story || r.stories?.includes(flags.story));
      const rows = labelDecisions({ decisions: read(DECISIONS_FILE), runs: read(SUBTASK_RUNS_FILE), outcomes: read(OUTCOMES_FILE), prChecks }, config.implement.decisions);
      if (flags.json) console.log(JSON.stringify(rows, null, 2));
      else console.log(formatDecisionReport(rows));
      return 0;
    }

    case 'metrics': {
      const runs = readMetrics(config, 'implement-runs.jsonl').filter((r) => !flags.since || r.ts >= flags.since);
      const byOutcome = {};
      for (const r of runs) byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
      const avg = (field) => (runs.length ? Math.round((runs.reduce((n, r) => n + (r[field] ?? 0), 0) / runs.length) * 10) / 10 : 0);
      const orchestrated = runs.filter((r) => r.mode);
      const m = {
        stories: runs.length,
        byOutcome,
        avgImplementerRuns: avg('implementer_runs'),
        avgReviewBlocks: avg('review_blocks'),
        avgMinutes: avg('minutes'),
        orchestrated: orchestrated.length,
        avgAgentRuns: avg('agent_runs'),
        avgLspCalls: avg('lsp_calls'),
        signatureChangesWithoutReferences: runs.filter((r) => r.signature_changes_without_references).length,
        limitsHit: runs.filter((r) => r.limit_hit).length,
      };
      if (flags.json) console.log(JSON.stringify(m, null, 2));
      else {
        console.log(`Implemented stories: ${m.stories} (${Object.entries(byOutcome).map(([o, n]) => `${o}=${n}`).join(' ') || 'none'})`);
        console.log(`Per story: ${m.avgImplementerRuns} implementer runs, ${m.avgReviewBlocks} review rounds blocked, ${m.avgMinutes} min`);
        if (m.orchestrated) console.log(`Orchestrated: ${m.orchestrated} (${m.avgAgentRuns} agent runs, ${m.avgLspCalls} LSP calls per story; ${m.signatureChangesWithoutReferences} changed a signature without find-references; ${m.limitsHit} hit a hard limit)`);
      }
      return 0;
    }

    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

runMain(main, 'implement');
