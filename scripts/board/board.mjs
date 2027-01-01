#!/usr/bin/env node
// Board stage of the AI pipeline: keeps the GitHub Project board in step with the pipeline. Pipeline
// events move a story's card through the transition table in lib/flow.mjs. See docs/ai-pipeline/board.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, readPayload, requireStory, runMain } from '../pipeline/lib/cli.mjs';
import { SCRIPTS_DIR, loadConfig } from '../pipeline/lib/config.mjs';
import { currentBranch, git } from '../pipeline/lib/git.mjs';
import { loadState, updateState } from '../pipeline/lib/state.mjs';
import { activeStory, listStories, resolveStory } from '../pipeline/lib/stories.mjs';
import { log, nowIso, readJson, setLogTag } from '../pipeline/lib/util.mjs';
import { runAgent } from '../pipeline/lib/agents.mjs';
import { COLUMNS, findIssue, isActive, issueItem, listItems, moveStory, project, removeLabel, setup, storyKind, syncEpicAssignees } from './lib/board.mjs';
import { failureComment, resolveCheck, resolvedLabel } from './lib/escalation.mjs';
import { HAND_CHECKS_INTRO, fileFollowUps, followUpsFromPrBody, handChecksFromPrBody, upsertEpicEvidence } from './lib/epics.mjs';
import { captureApiEvidence, reproductionOf, videoFromPrBody } from './lib/evidence.mjs';
import { fetchCommand, migrateCommand, newCommand, publishCommand } from './lib/ticket-commands.mjs';
import { EVENTS, SETTLED, applyEvent, cardFlow, eventsForState, waitingFor } from './lib/flow.mjs';
import { resolvedItems, syncBoard } from './lib/sync.mjs';
import { linkPullRequest } from './lib/link.mjs';
import { trackerFor } from './lib/trackers/index.mjs';
import { hostFor } from '../pipeline/lib/hosts/index.mjs';
import { ticketId } from './lib/trackers/shared.mjs';
import { setting } from '../pipeline/lib/settings.mjs';
import { attachTraceBundle, nextRun } from '../pipeline/lib/trace-bundle.mjs';
import { hasDecision, withDecision } from '../pr-check/lib/decision-body.mjs';
import { NO_BOARD } from '../implement/lib/board-events.mjs';

setLogTag('board');
const CONFIG_FILE = path.join(SCRIPTS_DIR, 'board', 'config.json');

// A person has to hear of a failure, so it has a command of its own (`fail`).
const CARD_EVENTS = EVENTS.filter((e) => e !== 'failed');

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
  claim <story>... [--force] [--takeover] [--json]
                                claim the cards for this machine (In Progress); refused when another
                                machine holds one in In Progress or Testing, unless --takeover;
                                --force re-claims a card in Pending Review or Done (run it again)
  event <story> <${CARD_EVENTS.join('|')}> [--id <id>] [--for <story> [--epic <epic>]] [--own [--pr <url>]] [--stopped] [--force] [--takeover]
                                apply a pipeline event to the card (idle: a run ended without a result);
                                what people hear goes through \`review\` or \`fail\`. idle --for says which
                                ticket this one waits for, and exits 3 when nobody is asked there; idle --stopped
                                (a person stopped the run) never moves it to Ready
  fail <story> [--id <id>] [--waiting K1,K2] [--epic <epic>] [--own [--pr <url>]]
                                Failed lane, needs-human label and the failure comment from the
                                story's implement run record: up to 3 questions for a human (Sonnet),
                                the details collapsed and a Resolved checkbox. Said once per --id.
                                --waiting names the tickets that wait for its answer, --epic the epic its
                                run belongs to. --own (a run that died): only on this machine's own work,
                                or on the ready comment of the pull request it checked again.
                                Exits 3 when the ticket was not told (hands-off, off the board, ...)
  waiting <story>... [--json]   the tickets that wait for the given ones and can run with them, as their
                                stops name them (not those that are closed, hands-off or wait for a
                                person themselves); changes nothing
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
  review <story> [--pr <url>] [--epic-branch <branch>]
                                move to Pending Review and say that the ticket is ready, once per pull
                                request (exits 3 like \`fail\`), with the evidence (API requests and
                                responses, or the UI video) to the issue and to its epic; with
                                metrics.ticketBundles.enabled, the ticket's trace bundle too (and the
                                epic's once its last story is in review)
  link <story> --pr <url>       tie an open pull request to its ticket (the line that closes it, or the
                                tracker's own link), and say nothing on it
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
  const { positional, flags } = parseArgs(rest, new Set(['pr', 'id', 'branch', 'video', 'epic-branch', 'epic', 'type', 'key', 'mockups', 'group', 'title', 'tickets', 'actor', 'comment', 'result', 'for', 'waiting']));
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
            r = claim(config, key, { force: Boolean(flags.force), takeover: Boolean(flags.takeover), id: str(flags.id) });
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
      if (!CARD_EVENTS.includes(type)) {
        console.error(`Unknown event "${type}"; use one of ${CARD_EVENTS.join(', ')}${type === 'failed' ? ', or `board fail`, which says why' : ''}.`);
        return 2;
      }
      const r = applyStoryEvent(config, story, { type, id: str(flags.id), force: Boolean(flags.force), takeover: Boolean(flags.takeover), waitsFor: str(flags.for)?.toUpperCase() ?? null, epic: str(flags.epic), isOwnOnly: Boolean(flags.own), isStopped: Boolean(flags.stopped), pr: str(flags.pr) });
      if (r.status === 'nobody-asked') {
        console.error(`${r.why}.`);
        return 3;
      }
      console.log(describe(config, story.key, type, r));
      return 0;
    }

    case 'waiting': {
      requireActive(config);
      for (const w of waitingFor(config, positional.map((k) => k.toUpperCase()), listItems(config))) console.log(flags.json ? JSON.stringify(w) : `${w.key}: ${w.waiting.join(', ') || 'nothing'}${w.epic ? ` (${w.epic})` : ''}`);
      return 0;
    }

    case 'fail': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      // --result <file>: the outcome to report instead of the last implement run's (a PR check that ended with owner
      // questions on an open PR, council C6).
      const result = str(flags.result) ? readJson(path.resolve(str(flags.result)), {}) : readJson(path.join(config.root, config.stateDir, 'implement', `${story.key}.json`), {});
      const id = str(flags.id) ?? `failed:${result.finishedAt ?? result.updatedAt ?? nowIso()}`;
      const text = story.file && fs.existsSync(config.abs(story.file)) ? fs.readFileSync(config.abs(story.file), 'utf8') : null;
      const body = (ticket) => failureComment(config, story.key, result, { runAgent, ...ticket, story: text, host: os.hostname(), log });
      const r = applyEvent(config, story.key, { type: 'failed', id, body, waiting: str(flags.waiting)?.split(',').filter(Boolean), epic: str(flags.epic), isOwnOnly: Boolean(flags.own), pr: str(flags.pr) }, { log });
      // Another machine took the ticket over, or this one never had it: its pull request is not this one's to hold.
      if (!['not-owner', 'not-own'].includes(r.status)) holdPrForDecision(config, story.key, result, isTold(r) ? [r.issue.number] : null);
      if (r.status === 'applied') updateEpic(config, r.issue.number, story.key, { status: 'failed', branch: result.branch, note: `Stopped: ${result.outcome ?? 'no result'}${result.reason ? ` (${result.reason})` : ''}` });
      if (r.isUnlabelled) {
        console.error(`${story.key} (#${r.issue.number}): the stop is on the ticket, but the label ${config.board.blockedLabel} could not be set. The same command sets it later: \`board sync\` finds the answer by it.`);
        return 1;
      }
      return tell(describe(config, story.key, 'failed', r), r);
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
      const { message, result } = markReadyForReview(config, story, { pr: str(flags.pr), epicBranch: str(flags['epic-branch']) });
      return tell(message, result);
    }

    case 'link': {
      requireActive(config);
      const story = requireStory(config, positional[0]);
      const issue = findIssue(config, story.key);
      if (issue) linkPullRequest(config, issue, str(flags.pr), story, { log });
      console.log(issue ? `${story.key} (#${issue.number}): linked to ${str(flags.pr)}.` : `${story.key} has no issue; nothing to link.`);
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
      const r = upsertEpicEvidence(config, group ? { epicNumber: number, group } : { epicNumber: number, epic: { pr: str(flags.pr), branch: str(flags.branch), video: str(flags.video) ?? videoFromPrBody(hostFor(config).sync.pr.get(str(flags.pr))?.body)?.url } });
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
  process.exit(NO_BOARD);
}

const lane = (config, c) => config.board.columns[c] ?? c ?? '(no column)';
// A ticket outside the team's board (Jira's board scope): read, never claimed, moved or commented on.
const outOfScope = (key) => `${key}: not on the team's board; the factory leaves it alone.`;
// A ticket in a status that belongs to people (Jira `tracker.handsOff`): never claimed, moved or commented on.
const handsOff = (key) => `${key}: in a hands-off status (a person's); the factory leaves it where it is.`;

const isTold = (r) => ['applied', 'said'].includes(r.status);
// Prints how a result reached its ticket. Exits 3 when the ticket does not have it: its caller has to say it instead.
function tell(message, r) {
  if (isTold(r)) console.log(message);
  else console.error(message);
  return isTold(r) ? 0 : 3;
}

function describe(config, key, type, r) {
  switch (r.status) {
    case 'said':
      return `${key} (#${r.issue.number}): ${type} is on the ticket already.`;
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
    case 'not-own':
      return `${key}: ${type} ignored: what stands on the ticket is not this run's.`;
    case 'not-waiting':
      return `${key}: ${type} ignored: nothing on the ticket says that the factory works on it.`;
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

const claim = (config, key, { force, takeover, id }) => applyEvent(config, key, { type: 'claim', id: id ?? `claim:${nowIso()}`, force, takeover }, { log });

// A pipeline event of the card. The person of an interactive session has its result in front of them, so `verified` says
// nothing on the ticket: `board review` does.
function applyStoryEvent(config, story, { type, id, force, takeover, ...rest }) {
  if (type === 'claim') return claim(config, story.key, { force, takeover, id });
  const r = applyEvent(config, story.key, { type, id, force, ...rest }, { log });
  if (type === 'verified' && r.status === 'applied') updateEpic(config, r.issue.number, story.key, { status: 'review' });
  return r;
}

// An open pull request of a ticket that stopped: labeled for a person, and its body opens with the decision (the PR check
// and the run write it with more detail, so one with this stop's reason stays).
function holdPrForDecision(config, key, result, issues) {
  if (!result.pr) return;
  try {
    const { pr, repo, ownsPr } = hostFor(config).sync;
    const number = ownsPr(result.pr) ? String(result.pr).match(/(\d+)\/?$/)?.[1] : null;
    const open = number && pr.get(number);
    if (open?.state !== 'open') return;
    // Held for a person: the review-quorum check needs an approval while the PR has no approvals:N of at least 1
    // (a feature PR has no gate notice of its own).
    const pattern = setting(config, 'implement.reviewGate.labels.approvals');
    const isHeld = open.labels.some((l) => { const m = new RegExp(`^${pattern.replace('{n}', '(\\d+)')}$`).exec(l); return m && Number(m[1]) >= 1; });
    const add = [setting(config, 'implement.reviewGate.labels.needsHuman'), ...(isHeld ? [] : [pattern.replace('{n}', '1')])];
    const zero = pattern.replace('{n}', '0');
    for (const l of add) repo.ensureLabel?.(l, {});
    const body = hasDecision(open.body, result.reason ?? result.outcome) ? {} : { body: withDecision(open.body, { keys: [key], outcome: result.outcome, reason: result.reason, issues }) };
    pr.update(number, { ...body, labels: { add, remove: open.labels.includes(zero) ? [zero] : [] } });
    log(`${key}: PR #${number} says that it waits for the decision`);
  } catch (error) {
    log(`${key}: ${result.pr} does not say that it waits for a decision: ${error.message.split('\n')[0]}`);
  }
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
      const r = claim(config, story.key, { force: false });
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

function markReadyForReview(config, story, { pr, epicBranch = null }) {
  const kind = storyKind(fs.readFileSync(path.join(config.root, story.file), 'utf8'));
  const branch = currentBranch(config.root) || null;
  let video = null;
  const body = () => {
    const view = pr ? hostFor(config).sync.pr.get(pr) : null;
    // The gate may have merged it already: then nobody is asked for anything.
    const isMerged = view?.state === 'merged';
    const lines = [isMerged ? '## Merged' : '## Ready for review', '', ...(pr ? [`Pull request: ${pr}${epicBranch ? ` (merged into the epic branch \`${epicBranch}\`)` : ''}`, ''] : []), '- Architecture review: approved', '- Test plan and automated tests: verified', ''];
    const demo = videoFromPrBody(view?.body);
    video = demo?.url ?? null;
    lines.push(demo ? `### Feature video\n\n${demo.markdown}` : 'There is no demo video of this change.', '');
    const reproduction = branch && reproductionOf(config, story.key, branch);
    if (reproduction) lines.push(reproduction, '');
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
    const handChecks = isMerged ? null : handChecksFromPrBody(view?.body);
    if (handChecks) lines.push('### Check by hand', '', HAND_CHECKS_INTRO, '', handChecks, '');
    const followUps = followUpsFromPrBody(view?.body);
    if (followUps) {
      const filed = setting(config, 'board.fileFollowUps') === 'always' ? fileFollowUps(config, followUps, { pr, key: story.key, log }) : [];
      lines.push('### Follow-ups (not in the PR)', '', followUps, '', ...(filed.length ? ['Filed as tickets:', '', ...filed.map(filedLine), ''] : isMerged ? [] : [`No ticket was filed for them. To file them: \`factory board follow-ups ${story.key} --pr ${pr}\``, '']));
    }
    return lines.join('\n').trimEnd();
  };
  // The result is known by its pull request, or by what was built.
  const r = applyEvent(config, story.key, { type: 'verified', id: pr ?? `${branch}@${git(config.root, ['rev-parse', 'HEAD']).stdout.trim()}`, body }, { log });
  if (r.status === 'applied') {
    updateEpic(config, r.issue.number, story.key, { status: 'review', pr, epicBranch, branch, video });
    if (r.to === 'review') attachTraceBundles(config, story.key, r.issue);
  }
  if (pr && r.issue) linkPullRequest(config, r.issue, pr, story, { log });
  const message = r.status === 'applied' ? `${story.key} (#${r.issue.number}) ${r.moved ? 'moved to' : 'is in'} ${lane(config, r.to)}; the ticket says it is ready for review.` : describe(config, story.key, 'verified', r);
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
