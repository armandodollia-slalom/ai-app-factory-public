#!/usr/bin/env node
// Board stage of the AI pipeline: keeps the GitHub Project board in step with the pipeline. Pipeline
// events move a story's card through the transition table in lib/flow.mjs. See docs/ai-pipeline/board.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, readPayload, requireStory, runMain } from '../pipeline/lib/cli.mjs';
import { SCRIPTS_DIR, loadConfig } from '../pipeline/lib/config.mjs';
import { currentBranch } from '../pipeline/lib/git.mjs';
import { loadState, updateState } from '../pipeline/lib/state.mjs';
import { activeStory, listStories, resolveStory } from '../pipeline/lib/stories.mjs';
import { log, nowIso, readJson, setLogTag } from '../pipeline/lib/util.mjs';
import { runAgent } from '../pipeline/lib/agents.mjs';
import { COLUMNS, findIssue, isActive, issueItem, listItems, moveStory, project, removeLabel, setup, storyKind, syncEpicAssignees } from './lib/board.mjs';
import { decisionForPr, supersedingStop, failureComment, resolveCheck, resolvedLabel } from './lib/escalation.mjs';
import { HAND_CHECKS_INTRO, fileFollowUps, followUpsFromPrBody, handChecksFromPrBody, upsertEpicEvidence } from './lib/epics.mjs';
import { captureApiEvidence, featureVideo } from './lib/evidence.mjs';
import { fetchCommand, migrateCommand, newCommand, publishCommand } from './lib/ticket-commands.mjs';
import { EVENTS, SETTLED, applyEvent, bugComment, cardFlow, claimComment, eventsForState, failStory, issueComments, ownerLabel, readFlow, testingComment } from './lib/flow.mjs';
import { resolvedItems, syncBoard } from './lib/sync.mjs';
import { linkPullRequest } from './lib/link.mjs';
import { trackerFor } from './lib/trackers/index.mjs';
import { hostFor } from '../pipeline/lib/hosts/index.mjs';
import { ticketId } from './lib/trackers/shared.mjs';
import { setting } from '../pipeline/lib/settings.mjs';
import { attachTraceBundle, nextRun } from '../pipeline/lib/trace-bundle.mjs';

setLogTag('board');
const CONFIG_FILE = path.join(SCRIPTS_DIR, 'board', 'config.json');

const USAGE = `Usage: node scripts/board/board.mjs <command> [options]

  guide                         the tracker's own setup steps, and what it cannot do
  setup [--dry-run]             GitHub: enable issues, create the labels, the project, its columns and
                                views (idempotent; a shared project's columns, fields, views and other
                                repositories' cards are never changed). Other trackers: check the project,
                                types, lanes and fields and list what to create by hand (changes nothing
                                that exists). --dry-run prints every change it would make and makes none.
                                Ticket issues are created by \`new\` and \`migrate --apply\`
  sync                          move closed stories to Done (recording their late outcome), update
                                their epic's evidence, put every epic in the lane its stories call
                                for, and do the review gate's bookkeeping (human reopens, gated PRs);
                                also run at the start of \`pipeline implement run\`

Tickets (the issue body is the source of truth; see docs/ai-pipeline/board.md)
  fetch <KEY...> | --epic <EPIC> | --all [--refresh]
                                download tickets into the local cache (story.md, meta.json,
                                mockups/); unchanged issues (same updatedAt) are skipped
  publish <KEY> [--force]       write the cached story (e.g. with Implementation Notes) back to its issue
  new <file.md|-> [--type story|bug|epic|spike] [--key KEY] [--epic <epic-key>] [--mockups <dir>] [--dry-run]
                                create a ticket issue from Markdown
  migrate [--summary] | --apply | --verify [--allow-unplaced] | --delete-local [--dry-run]
                                move the legacy story folder to the board (dry run by default)

Cards
  mine                          the stories assigned to you and their columns
  claim <story>... [--force] [--takeover] [--how <text>] [--json]
                                claim the cards for this machine (In Progress); refused when another
                                machine holds one in In Progress or Testing, unless --takeover;
                                --force re-claims a card in Pending Review or Done (run it again)
  event <story> <${EVENTS.join('|')}> [--id <id>] [--force] [--takeover]
                                apply a pipeline event (JSON payload on stdin: {"bugs": [...]})
  fail <story> [--id <id>]      Failed lane, needs-human label and the failure comment from the
                                story's implement run record: up to 3 questions for a human (Sonnet),
                                the details collapsed and a Resolved checkbox
  resolve-check <issue> [--actor <login>] [--comment <id>] [--label]
                                validate the answers of the latest failure comment once Resolved is
                                ticked (run by the board-escalation-resolve workflow; issues only):
                                untick and list what is missing, or swap needs-human for
                                escalation-resolved and record the answers under ## Decisions
  clear-resolved <story>        drop the escalation-resolved label (a re-run of the ticket started)
  clear-reopened <story>        drop the reopened label (a re-run of a reopened bug fix started)
  resolved [--json]             the open story cards labeled escalation-resolved without needs-human
                                (what \`board sync\` re-queues); changes nothing
  move <story> <column> [--force]
                                move a card by hand (${COLUMNS.join(', ')}); only forward unless --force
  review <story> [--pr <url>] [--epic-branch <branch>] [--id <id>]
                                move to Pending Review and attach the evidence (API requests and
                                responses, or the UI video) to the issue and to its epic; with
                                metrics.ticketBundles.enabled, the ticket's trace bundle too (and the
                                epic's once its last story is in review)
  follow-ups <story> --pr <url> file the follow-ups the pull request lists as tickets, one each (an
                                open ticket with the same title is reused)
  epic-pr <epic issue> --pr <url> [--branch <name>] [--video <url>] [--group <id> [--title <text>] [--tickets K1,K2]]
                                record an epic delivered as one branch (or, with --group, one PR group
                                of a bug epic) on the epic's evidence comment
  status [story]
  sync-epic <issue>             give an epic's open stories the epic's assignees (run by the
                                board-epic-assign workflow when an epic is assigned or unassigned)

Hooks (called by the dispatcher)
  hook story-start <story> | hook stop

The pipeline is started by hand (\`pipeline implement run <KEY>\` or \`--epic <EPIC>\`); automatic pickup
(\`board pick\`) was removed and will be reworked later.`;

// The delivery of a review's store change (resolve-check): with the rules on, one publisher (the pipeline's PR bot where
// it is set up) pushes its branch and opens its pull request, through the shared delivery (owner requirement C16). In a
// GitHub Actions job without the bot, the publisher is the job's github.token, the shared account (`shared`), which
// applies no review that carries rules (story/lib/reviews.mjs).
async function reviewDelivery(config) {
  if (!(await import('../rules/lib/enabled.mjs')).rulesOn(config)) return undefined;
  const publisher = await (await import('../pipeline/lib/bot.mjs')).prPublisher(config);
  return { publisher: { ...publisher, shared: !publisher.bot && process.env.GITHUB_ACTIONS === 'true' } };
}

// A review's store change: its pull request through the factory's delivery (resolve-check), said once it is open.
// Exits 0: the review is resolved whatever became of its pull request (its outcome is said).
async function reportDelivery(r, id) {
  if (!r.delivery) return 0;
  const d = await r.delivery;
  console.log(`${id}: the rule store's changes (${r.branch}): ${d.url || d.reason || d.status}`);
  return 0;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest, new Set(['pr', 'id', 'how', 'branch', 'video', 'epic-branch', 'epic', 'type', 'key', 'mockups', 'group', 'title', 'tickets', 'actor', 'comment', 'result']));
  if (!command || command === 'help' || flags.help) {
    console.log(USAGE);
    return 0;
  }
  if (command === 'pick') {
    console.error('`board pick` was removed: start the pipeline by hand with `node scripts/pipeline/pipeline.mjs implement run <KEY>` (or `--epic <EPIC>`). Automatic pickup will be reworked later; see docs/ai-pipeline/board.md.');
    return 2;
  }
  const config = loadConfig('board');
  const str = (v) => (typeof v === 'string' ? v : null);

  switch (command) {
    case 'hook':
      return hook(config, positional);

    case 'fetch':
      return fetchCommand(config, { keys: positional, epic: typeof flags.epic === 'string' ? flags.epic : null, all: Boolean(flags.all), refresh: Boolean(flags.refresh) });

    case 'publish':
      return positional[0] ? publishCommand(config, { key: positional[0].toUpperCase(), force: Boolean(flags.force) }) : (console.error('Usage: board publish <KEY>'), 2);

    case 'new':
      return newCommand(config, { file: positional[0], type: flags.type, key: flags.key, epic: flags.epic, mockups: flags.mockups, dryRun: Boolean(flags['dry-run']) });

    case 'migrate':
      return migrateCommand(config, flags);

    case 'guide': {
      // The configured tracker's own setup steps (the setup-board skill follows them), and what it can and cannot do.
      const tr = trackerFor(config);
      const { degradations } = await import('../pipeline/lib/providers/contracts.mjs');
      console.log(`Tracker: ${tr.label ?? tr.type}\n`);
      (tr.setupSteps?.() ?? ['This tracker has no setup steps of its own: see docs/providers/trackers.']).forEach((step, i) => console.log(`${i + 1}. ${step}\n`));
      const missing = degradations('tracker', tr);
      if (missing.length) console.log(`What it cannot do, and what the pipeline does instead:\n${missing.map((d) => `- ${d.capability} (${d.level}): ${d.degrade}`).join('\n')}`);
      return 0;
    }

    case 'setup': {
      // Creates what the factory needs on the tracker without changing or removing anything that exists
      // (on GitHub: today's setup), and lists what a person must create by hand. --dry-run writes nothing.
      const dryRun = Boolean(flags['dry-run']);
      const r = setup(config, {
        log: (m) => console.log(m),
        dryRun,
        writeProjectNumber: (n) => {
          const file = readJson(CONFIG_FILE, {});
          file.board.projectNumber = n;
          fs.writeFileSync(CONFIG_FILE, `${JSON.stringify(file, null, 2)}\n`);
        },
      });
      // The review gate's triage fields (Impact, Complexity, Fix risk, Severity, Confidence, Human reopens).
      try {
        trackerFor(config).board.fields.ensure({ log: (m) => console.log(m), dryRun });
      } catch (error) {
        console.log(`triage fields not set up: ${error.message.split('\n')[0]}`);
      }
      if (r.manual?.length) console.log(`\nTo do by hand:\n${r.manual.map((m) => `  - ${m}`).join('\n')}`);
      if (r.url) console.log(`Board: ${r.url}`);
      return 0;
    }

    case 'status': {
      if (!isActive(config)) {
        console.log('Board inactive (no projectNumber in scripts/board/config.json, PIPELINE_BOARD=0, or origin is not the board repo).');
        return 0;
      }
      try {
        const story = positional[0] ? resolveStory(config, positional[0]) : activeStory(config);
        console.log(`Board: ${project(config).url}`);
        if (story) {
          const flow = cardFlow(config, story.key);
          if (!flow) console.log(`${story.key}: no issue (run board setup)`);
          else {
            const m = flow.remote;
            console.log(`${story.key}: #${flow.issue.number} in ${lane(config, issueItem(config, flow.issue).column)}${m ? `; last event #${m.seq} ${m.event} by ${m.owner}` : ''}`);
          }
        }
      } catch (error) {
        console.log(`Board unavailable: ${error.message}`);
      }
      return 0;
    }

    case 'sync': {
      // Informational wherever it runs, so an inactive board is not an error.
      if (!isActive(config)) {
        console.log(flags.json ? JSON.stringify({ done: [], left: [], requeued: [], resolved: [], reopened: [], outcomes: [], epics: [] }) : 'Board inactive; nothing to sync.');
        return 0;
      }
      const r = syncBoard(config, { listStories, log: (m) => console.log(m) });
      if (flags.json) console.log(JSON.stringify({ done: r.done, left: r.left, requeued: r.requeued, resolved: r.resolved, reopened: r.reopened, outcomes: r.outcomes, epics: r.epics }));
      else console.log(`Board synced: ${r.done.length} story(ies) moved to ${config.board.columns.done}, ${r.left.length} ticket(s) left in a finished status${r.left.length ? ` (${r.left.join(', ')})` : ''}, ${r.requeued.length} resolved story(ies) moved to ${config.board.columns.ready}, ${r.reopened.length} reopened bug fix(es) to re-run, ${r.outcomes.length} late outcome(s) recorded, ${r.epics.length} epic(s) moved, ${r.archived?.length ?? 0} abandoned card(s) archived${r.archived?.length ? ` (${r.archived.join(", ")})` : ""}.`);
      return 0;
    }

    case 'resolved': {
      if (!isActive(config)) {
        console.log(flags.json ? JSON.stringify({ resolved: [], requeued: [] }) : 'Board inactive; nothing resolved.');
        return 0;
      }
      const items = resolvedItems(config, listItems(config));
      if (flags.json) console.log(JSON.stringify({ resolved: items.map((i) => i.key), requeued: [], columns: Object.fromEntries(items.map((i) => [i.key, i.column])) }));
      else if (!items.length) console.log('No ticket is labeled escalation-resolved without needs-human.');
      else for (const i of items) console.log(`${i.key.padEnd(10)} #${i.number} ${lane(config, i.column)}  ${i.title}`);
      return 0;
    }

    case 'mine': {
      requireActive(config);
      const me = trackerFor(config).identity().login;
      const items = listItems(config).filter((i) => i.assignees.some((a) => a.toLowerCase() === me.toLowerCase()));
      if (!items.length) console.log(`No stories assigned to ${me}.`);
      for (const i of items) console.log(`${(i.key ?? '-').padEnd(10)} ${String(config.board.columns[i.column] ?? '-').padEnd(15)} #${i.number} ${i.title}${i.labels.includes(config.board.blockedLabel) ? `  [${config.board.blockedLabel}]` : ''}`);
      return 0;
    }

    case 'claim': {
      // One line per story (JSON with --json, read by `pipeline implement run`). An inactive board or a
      // GitHub error never refuses a claim.
      for (const key of positional) {
        let r;
        if (!isActive(config)) r = { status: 'inactive' };
        else {
          try {
            r = claim(config, key, { force: Boolean(flags.force), takeover: Boolean(flags.takeover), how: str(flags.how) ?? 'pipeline implement run', id: str(flags.id) });
          } catch (error) {
            r = { status: 'error', reason: error.message.split('\n')[0] };
          }
        }
        const o = { key, status: r.status, ...(r.owner ? { owner: r.owner } : {}), ...(r.from !== undefined ? { from: r.from } : {}), ...(r.reason ? { reason: r.reason } : {}) };
        console.log(flags.json ? JSON.stringify(o) : describeClaim(config, o));
      }
      return 0;
    }

    case 'event': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      const type = positional[1];
      if (!EVENTS.includes(type)) {
        console.error(`Unknown event "${type}"; use one of ${EVENTS.join(', ')}.`);
        return 2;
      }
      const r = applyStoryEvent(config, story, { ...(await readPayload()), type, id: str(flags.id), force: Boolean(flags.force), takeover: Boolean(flags.takeover) });
      console.log(describe(config, story.key, type, r));
      return 0;
    }

    case 'fail': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      // --result <file>: the outcome to report instead of the last implement run's (a PR check that ended with owner
      // questions on an open PR, council C6).
      const result = str(flags.result) ? readJson(path.resolve(str(flags.result)), {}) : readJson(path.join(config.root, config.stateDir, 'implement', `${story.key}.json`), {});
      const id = str(flags.id) ?? `failed:${result.finishedAt ?? result.updatedAt ?? nowIso()}`;
      // A replayed failure is not posted again, so its questions are not asked again either.
      const flow = readFlow(config, story.key);
      const replay = Boolean(flow.ids?.[id] && flow.ids[id] <= (flow.applied ?? 0));
      let body = 'The pipeline stopped.';
      if (!replay) {
        let comments = [];
        try {
          const issue = findIssue(config, story.key);
          if (issue) comments = issueComments(config, issue.number);
        } catch (error) {
          log(`${story.key}: could not read the issue's comments: ${error.message}`);
        }
        const text = story.file && fs.existsSync(config.abs(story.file)) ? fs.readFileSync(config.abs(story.file), 'utf8') : null;
        body = failureComment(config, story.key, result, { runAgent, comments, story: text, host: os.hostname(), log });
      }
      const r = failStory(config, story.key, { id, body }, { log });
      // A failed ticket with an open PR: the same decision on the PR, and the PR labeled for a person (council C7). A
      // ticket already in Failed (still waiting for its owner) keeps its card; its open decision goes on the PR if the
      // PR does not carry it yet.
      const prHost = (() => {
        try {
          return hostFor(config).sync;
        } catch {
          return null;
        }
      })();
      const prNumber = result.pr && prHost?.ownsPr(result.pr) ? String(result.pr).match(/(\d+)\/?$/)?.[1] : null;
      const waiting = r.status === 'not-allowed' && r.from === 'failed';
      // A ticket already waiting in Failed that now stops for something else gets the new decision posted on it, and its
      // PR a new copy (council C12).
      let superseded = null;
      if (!replay && waiting) {
        try {
          superseded = supersedingStop({ body, issueComments: issueComments(config, r.issue.number).map((c) => c.body) });
          if (superseded) {
            trackerFor(config).tickets.comment(r.issue.number, superseded);
            log(`${story.key}: the ticket was already waiting in Failed; the new decision is posted on it`);
          }
        } catch (error) {
          log(`${story.key}: could not post the new decision on the ticket: ${error.message.split('\n')[0]}`);
        }
      }
      if (!replay && prNumber && (r.status === 'applied' || waiting)) {
        try {
          const onPr = prHost.pr.comments(prNumber).map((c) => c.body);
          const text = decisionForPr({ key: story.key, issue: r.issue?.number ?? null, applied: r.status === 'applied' || Boolean(superseded), body: superseded ?? body, issueComments: waiting ? issueComments(config, r.issue.number).map((c) => c.body) : [], prComments: onPr });
          if (text) prHost.pr.comment(prNumber, text);
          // Held for a person: the review-quorum check needs an approval while the PR has no approvals:N of at least 1
          // (a feature PR has no gate notice of its own).
          const labels = prHost.pr.get(prNumber)?.labels ?? [];
          const pattern = setting(config, 'implement.reviewGate.labels.approvals');
          const held = labels.some((l) => { const m = new RegExp(`^${pattern.replace('{n}', '(\\d+)')}$`).exec(l); return m && Number(m[1]) >= 1; });
          const add = [setting(config, 'implement.reviewGate.labels.needsHuman'), ...(held ? [] : [pattern.replace('{n}', '1')])];
          const zero = pattern.replace('{n}', '0');
          for (const l of add) prHost.repo.ensureLabel?.(l, {});
          prHost.pr.update(prNumber, { labels: { add, remove: labels.includes(zero) ? [zero] : [] } });
          log(`${story.key}: the decision is on PR #${prNumber} too`);
        } catch (error) {
          log(`${story.key}: could not post the decision on PR #${prNumber}: ${error.message.split('\n')[0]}`);
        }
      }
      if (r.status === 'applied') updateEpic(config, r.issue.number, story.key, { status: 'failed', branch: result.branch, note: `Stopped: ${result.outcome ?? 'no result'}${result.reason ? ` (${result.reason})` : ''}` });
      console.log(describe(config, story.key, 'failed', r));
      return 0;
    }

    case 'resolve-check': {
      // Issues only (github.token in Actions): no project access and no active-board check.
      const number = ticketId(positional[0]);
      if (!number) {
        console.error('Usage: board resolve-check <ticket id> [--actor <login>] [--comment <id>] [--label]');
        return 2;
      }
      const r = resolveCheck(config, number, { actor: str(flags.actor), comment: str(flags.comment), viaLabel: Boolean(flags.label), reviews: (await import('../story/lib/reviews.mjs')).REVIEW_KINDS, deliveryDeps: await reviewDelivery(config) });
      console.log(`${showId(number)}: ${r.status}${r.missing?.length ? ` (${r.missing.join(' ')})` : ''}${r.answers?.length ? ` (${r.answers.map((a) => `${a.id}=${a.choice}`).join(', ')})` : ''}`);
      return reportDelivery(r, showId(number));
    }

    case 'clear-reopened': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      const issue = findIssue(config, story.key);
      if (issue) removeLabel(config, issue.number, 'reopened');
      console.log(issue ? `${story.key} (#${issue.number}): reopened removed (re-run started; the reopen stays in its Triage).` : `${story.key} has no issue; nothing to clear.`);
      return 0;
    }

    case 'clear-resolved': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      const issue = findIssue(config, story.key);
      if (!issue) {
        console.log(`${story.key} has no issue; nothing to clear.`);
        return 0;
      }
      removeLabel(config, issue.number, resolvedLabel(config));
      console.log(`${story.key} (#${issue.number}): ${resolvedLabel(config)} removed (re-run started).`);
      return 0;
    }

    case 'move': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      const column = COLUMNS.find((c) => c === positional[1] || config.board.columns[c].toLowerCase() === String(positional[1] ?? '').toLowerCase());
      if (!column) {
        console.error(`Unknown column "${positional[1]}"; use one of ${COLUMNS.join(', ')}.`);
        return 2;
      }
      const r = moveStory(config, story.key, column, { force: Boolean(flags.force) });
      if (!r) console.error(`${story.key} has no issue; run board setup.`);
      else console.log(r.moved ? `${story.key} (#${r.issue.number}) moved to ${config.board.columns[column]}.` : `${story.key} (#${r.issue.number}) stays in ${lane(config, r.from)}${flags.force ? '' : ' (board move only moves forward; --force to move back)'}.`);
      return r ? 0 : 1;
    }

    case 'review': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      console.log(markReadyForReview(config, story, { pr: str(flags.pr), epicBranch: str(flags['epic-branch']), id: str(flags.id) }).message);
      return 0;
    }

    case 'follow-ups': {
      requireActive(config);
      const [key] = positional;
      const pr = str(flags.pr);
      if (!key || !pr) {
        console.error('Usage: board follow-ups <story> --pr <url>');
        return 2;
      }
      const followUps = followUpsFromPrBody(hostFor(config).sync.pr.get(pr)?.body);
      const filed = fileFollowUps(config, followUps, { pr, key, log });
      console.log(filed.length ? filed.map(filedLine).join('\n') : followUps ? `No follow-up of ${pr} was filed.` : `${pr} lists no follow-ups.`);
      return followUps && !filed.length ? 1 : 0;
    }

    case 'epic-pr': {
      requireActive(config);
      const number = Number(String(positional[0] ?? '').replace(/^#/, ''));
      if (!number || !str(flags.pr)) {
        console.error('Usage: board epic-pr <epic issue number> --pr <url> [--branch <name>] [--video <url>] [--group <id> [--title <text>] [--tickets K1,K2]]');
        return 2;
      }
      const group = str(flags.group) ? { id: str(flags.group), pr: str(flags.pr), branch: str(flags.branch), title: str(flags.title), tickets: str(flags.tickets)?.split(',').filter(Boolean) ?? null, followUps: followUpList(str(flags['follow-ups'])) } : null;
      const r = upsertEpicEvidence(config, group ? { epicNumber: number, group } : { epicNumber: number, epic: { pr: str(flags.pr), branch: str(flags.branch), video: str(flags.video) } });
      console.log(`Epic #${number}: evidence comment ${r.created ? 'posted' : 'updated'} (${r.url}).`);
      return 0;
    }

    case 'sync-epic': {
      const number = ticketId(positional[0]);
      if (!number) {
        console.error('Usage: board sync-epic <ticket id>');
        return 2;
      }
      const changed = syncEpicAssignees(config, number);
      if (!changed.length) console.log(`${showId(number)}: stories already match the epic's assignees (or it is not an epic).`);
      for (const c of changed) console.log(`${showId(c.number)}:${c.add.length ? ` +${c.add.join(', +')}` : ''}${c.remove.length ? ` -${c.remove.join(', -')}` : ''}`);
      return 0;
    }

    default:
      console.error(`Unknown command "${command}".\n\n${USAGE}`);
      return 2;
  }
}

function requireActive(config) {
  if (isActive(config)) return;
  console.error('The board is not set up for this checkout: run `node scripts/board/board.mjs setup` (with the tracker credentials the setup-board skill names), and make sure origin is the board repo and PIPELINE_BOARD is not 0.');
  process.exit(2);
}

const lane = (config, c) => config.board.columns[c] ?? c ?? '(no column)';
// A ticket outside the team's board (Jira's board scope): read, never claimed, moved or commented on.
const outOfScope = (key) => `${key}: not on the team's board; the factory leaves it alone.`;
// A ticket in a status that belongs to people (Jira `tracker.handsOff`): never claimed, moved or commented on.
const handsOff = (key) => `${key}: in a hands-off status (a person's); the factory leaves it where it is.`;

function describe(config, key, type, r) {
  switch (r.status) {
    case 'applied':
      return `${key} (#${r.issue.number}) ${r.moved ? 'moved to' : 'stays in'} ${lane(config, r.to)} (${type}, event #${r.seq}).`;
    case 'stale':
      return `${key}: ${type} ignored: event #${r.seq} is not newer than #${r.last}, already applied.`;
    case 'not-allowed':
      return `${key}: ${type} ignored: not allowed from ${lane(config, r.from)}.`;
    case 'not-owner':
    case 'refused':
      return `${key}: ${type} ignored: ${r.owner} holds the card in ${lane(config, r.from)}${type === 'claim' ? ' (--takeover to take it over)' : ''}.`;
    case 'no-issue':
      return `${key} has no issue on the board (run board setup).`;
    case 'out-of-scope':
      return outOfScope(key);
    case 'hands-off':
      return handsOff(key);
    default:
      return `${key}: ${type}: ${r.status}`;
  }
}

function describeClaim(config, o) {
  if (o.status === 'inactive') return `${o.key}: board inactive; not claimed.`;
  if (o.status === 'error') return `${o.key}: board unavailable (${o.reason}); not claimed.`;
  if (o.status === 'out-of-scope') return outOfScope(o.key);
  if (o.status === 'hands-off') return handsOff(o.key);
  if (o.status === 'refused' || o.status === 'not-allowed') return `${o.key}: not claimed: ${o.owner ? `${o.owner} holds it in ${lane(config, o.from)} (--takeover to take it over)` : `the card is in ${lane(config, o.from)} (--force to run it again)`}.`;
  return `${o.key}: claimed (${o.status}).`;
}

function claim(config, key, { force, takeover, how, id }) {
  return applyEvent(config, key, { type: 'claim', id: id ?? `claim:${nowIso()}`, force, takeover, body: claimComment(config, { who: ownerLabel(config), how }) }, { log });
}

// A pipeline event with its comment. `verified` posts the review notes and the evidence.
function applyStoryEvent(config, story, event) {
  if (event.type === 'verified') return markReadyForReview(config, story, { id: event.id, pr: event.pr ?? null, epicBranch: event.epicBranch ?? null }).result;
  if (event.type === 'claim') return claim(config, story.key, { force: event.force, takeover: event.takeover, how: event.how ?? 'board event', id: event.id });
  if (event.type === 'failed') return failStory(config, story.key, { id: event.id, body: event.body ?? 'The pipeline stopped.' }, { log });
  const body = event.type === 'testing' ? testingComment(config) : event.type === 'product-bug' ? bugComment(config, event.bugs ?? [], { cycle: event.cycle }) : null;
  return applyEvent(config, story.key, { type: event.type, id: event.id, force: event.force, body }, { log });
}

function updateEpic(config, number, key, story) {
  try {
    const r = upsertEpicEvidence(config, { storyNumber: number, key, story });
    if (r) log(`${key}: epic #${r.epic} evidence ${r.created ? 'posted' : 'updated'}.`);
  } catch (error) {
    log(`${key}: epic evidence not updated: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Hooks: interactive sessions (`pipeline start <KEY>` ... `pipeline done`). Headless runs
// (`pipeline implement`) report their events from the runner instead, so the hooks skip them.
// ---------------------------------------------------------------------------------------------

async function hook(config, [event, key]) {
  await readPayload();
  if (!isActive(config) || process.env.PIPELINE_HEADLESS === '1') return 0;
  try {
    if (event === 'story-start') {
      const story = resolveStory(config, key);
      if (!story) return 0;
      updateState(config, story.key, (s) => (s.board = { applied: [], at: nowIso() }));
      const r = claim(config, story.key, { force: false, how: 'pipeline start' });
      if (['applied', 'refused', 'not-allowed', 'out-of-scope', 'hands-off'].includes(r.status)) console.log(`Board: ${describe(config, story.key, 'claim', r)}${r.status === 'refused' ? ` Take it over with \`node scripts/board/board.mjs claim ${story.key} --force\`.` : ''}`);
      return 0;
    }
    if (event === 'stop') {
      const story = activeStory(config);
      if (!story) return 0;
      const state = loadState(config, story.key);
      const applied = new Set(state.board?.applied ?? []);
      try {
        for (const ev of eventsForState(state)) {
          if (applied.has(ev.id)) continue;
          const r = applyStoryEvent(config, story, ev);
          log(describe(config, story.key, ev.type, r));
          // Settled events are not reported again; anything else is retried on the next stop.
          if (!SETTLED.has(r.status)) break;
          applied.add(ev.id);
        }
      } finally {
        updateState(config, story.key, (s) => (s.board = { ...s.board, applied: [...applied].slice(-20), at: nowIso() }));
      }
      return 0;
    }
  } catch (error) {
    // The board is informational: a GitHub outage must never block an agent.
    log(`board ${event} skipped: ${error.message}`);
  }
  return 0;
}

// Pending Review: the review notes with the PR and the story's evidence on the issue (API requests and
// responses for [BE] stories, the feature video for [FE] stories), the same links on the epic's
// evidence comment, and `Closes #<issue>` on the PR.
// `--follow-ups '["title", ...]'` (a JSON list of strings); anything else is ignored.
function followUpList(text) {
  try {
    const list = JSON.parse(text ?? 'null');
    return Array.isArray(list) ? list.filter((u) => typeof u === 'string' && u.trim()) : null;
  } catch {
    return null;
  }
}

const filedLine = (f) => `- ${f.url}${f.existing ? ' (already open)' : ''}`;

function markReadyForReview(config, story, { pr, epicBranch = null, id = null }) {
  const issue = findIssue(config, story.key);
  if (!issue) return { message: `${story.key} has no issue on the board; nothing to update.`, result: { status: 'no-issue' } };
  const text = fs.readFileSync(path.join(config.root, story.file), 'utf8');
  const kind = storyKind(text);
  const lines = ['## Ready for review', '', ...(pr ? [`Pull request: ${pr}${epicBranch ? ` (merged into the epic branch \`${epicBranch}\`)` : ''}`, ''] : []), '- Architecture review: approved', '- Test plan and automated tests: verified', ''];
  let video = null;
  if (kind === 'ui') {
    const found = featureVideo(config, story, { pr });
    video = found?.url ?? null;
    // The demo video workflow publishes after the PR opens; `board sync` posts the video once it exists.
    lines.push(found ? `### Feature video\n\n${found.markdown}` : '### Feature video\n\n_Pending: the PR demo video workflow records it after the PR opens; `board sync` links it here once it is published._', '');
  }
  if (kind === 'api') {
    let evidence;
    try {
      evidence = captureApiEvidence(config, story) ?? '_No API evidence was captured for this story; its verified tests are in the PR._';
    } catch (error) {
      evidence = `_API evidence capture failed: ${error.message.split('\n')[0]}_`;
    }
    lines.push(evidence, '');
  }
  // Follow-ups the PR left out on purpose land on the ticket too, so a person can file them (council C2).
  const prBody = pr ? (hostFor(config).sync.pr.get(pr)?.body ?? '') : '';
  const handChecks = handChecksFromPrBody(prBody);
  if (handChecks) lines.push('### Check by hand', '', HAND_CHECKS_INTRO, '', handChecks, '');
  const followUps = followUpsFromPrBody(prBody);
  if (followUps) {
    const filed = setting(config, 'board.fileFollowUps') === 'always' ? fileFollowUps(config, followUps, { pr, key: story.key, log }) : [];
    lines.push('### Follow-ups (not in the PR)', '', followUps, '', ...(filed.length ? ['Filed as tickets:', '', ...filed.map(filedLine), ''] : [`No ticket was filed for them. To file them: \`factory board follow-ups ${story.key} --pr ${pr}\``, '']));
  }
  const state = loadState(config, story.key);
  const verifiedHash = state.automation?.verifiedHash;
  const r = applyEvent(config, story.key, { type: 'verified', id: id ?? (verifiedHash ? `verified:${verifiedHash}` : `verified:${nowIso()}`), body: lines.join('\n') }, { log });
  if (r.status === 'applied') updateEpic(config, issue.number, story.key, { status: 'review', pr, epicBranch, branch: currentBranch(config.root) || null, video, apiEvidence: kind === 'api' ? r.commentUrl : null });
  if (r.status === 'applied' && r.from !== 'review' && r.to === 'review') attachTraceBundles(config, story.key, issue);
  if (pr) linkPullRequest(config, issue, pr, story, { log });
  const message = r.status === 'applied' ? `${story.key} (#${issue.number}) ${r.moved ? 'moved to' : 'is in'} ${lane(config, r.to)}; review notes posted.` : describe(config, story.key, 'verified', r);
  return { message, result: r };
}

// The trace bundles at the Code Review handoff: the ticket's, and the epic's rollup once its last story is in review
// (the epic reads as review and carries no bundle yet). Never after the review lane, and never an error: logged only.
function attachTraceBundles(config, key, issue) {
  try {
    const tracker = trackerFor(config);
    const ticket = attachTraceBundle(config, key, { tracker, log });
    if (['disabled', 'unsupported'].includes(ticket.skipped)) return;
    const parent = tracker.tickets.parent(issue.number);
    if (!parent || issueItem(config, parent).column !== 'review') return;
    const epic = tracker.tickets.get(parent.number)?.key ?? String(parent.number);
    const carriesBundle = nextRun(tracker.tickets.attachments(epic), epic) > 1;
    if (carriesBundle) return;
    attachTraceBundle(config, epic, { tracker, log, epic: true });
  } catch (error) {
    log(`${key}: trace bundles not attached: ${String(error.message).split('\n')[0]}`);
  }
}

const showId = (id) => (typeof id === 'number' ? `#${id}` : String(id));

runMain(main, 'board');
