#!/usr/bin/env node
// `factory story write`: the storyWriting stage (GEN-28). See docs/ai-pipeline/story-writing.md.
//
//   write <request.md | -> [--epic <epic-key>] [--key <KEY>] [--mockups <dir>]   a new ticket in Backlog from a request
//   write <KEY>                                                                   the next round for a ticket in Backlog
//
// The council drafts the story and its rules, and the owner is asked once, at the end, in one review comment on the
// ticket (kind `story-review`); the card waits in Backlog with needs-human until it is answered.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, runMain } from '../pipeline/lib/cli.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { writeText } from '../pipeline/lib/redact.mjs';
import { isMain } from '../pipeline/lib/util.mjs';
import { evaluateAnswers, extractDecisions, parseEscalationMarker, readIssue } from '../board/lib/escalation.mjs';
import { newCommand } from '../board/lib/ticket-commands.mjs';
import { fetchTickets, readMeta, ticketFile } from '../board/lib/source.mjs';
import { sha256 } from '../board/lib/ticket-format.mjs';
import { trackerFor } from '../board/lib/trackers/index.mjs';
import { rulesOn } from '../rules/lib/enabled.mjs';
import { rulesForFiles } from '../rules/lib/store.mjs';
import { ticketFiles } from './lib/files.mjs';
import { runStoryStage } from './lib/stage.mjs';
import { STORY_REVIEW, storyReviewComment } from './lib/review.mjs';
import { publishProposals } from '../rules/lib/persist.mjs';
import { ITEM_OPTIONS, reviewedVersion } from '../rules/lib/review.mjs';
import { NOT_SUPPORTED } from '../rules/lib/approach.mjs';

const USAGE = `Usage: factory story write <request.md | - | KEY> [--epic <epic-key>] [--key <KEY>] [--mockups <dir>]

  A council drafts the story and the rules it touches from a rough request (a Markdown file, or stdin), creates the
  ticket in Backlog, and asks the owner once, at the end, in one review comment. With a ticket's KEY it runs the next
  round, with the owner's answers to the last review as binding decisions.`;
const KEY = /^[A-Z][A-Z0-9]*-\d+$/;

// A new ticket from the request (`board new`, the same options): the request under a heading with the key.
function createTicket(config, { input, key, epic, mockups }) {
  const text = input === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(input, 'utf8');
  const heading = /^#\s+(.+)$/m.exec(text)?.[1] ?? '';
  const id = key ?? /^([A-Z][A-Z0-9]*-\d+)\b/.exec(heading)?.[1];
  if (!id) throw Object.assign(new Error('give the ticket key: "# SHOP-10: ..." in the request, or --key SHOP-10'), { code: 'config' });
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'story-request-')), `${id}.md`);
  writeText(file, heading ? text : `# ${id}: ${text.split('\n').find((l) => l.trim())?.slice(0, 80) ?? 'Request'}\n\n${text}`);
  if (newCommand(config, { file, type: 'story', key: id, epic, mockups }) !== 0) throw new Error(`${id}: the ticket could not be created`);
  return { key: id, request: text };
}

// The latest story review on the ticket and its answers, when there is one.
function lastReview(config, number) {
  const issue = readIssue(config, number);
  const idx = issue.comments.findLastIndex((c) => parseEscalationMarker(c.body)?.kind === STORY_REVIEW);
  if (idx < 0) return { issue, marker: null, answers: [] };
  const marker = parseEscalationMarker(issue.comments[idx].body);
  return { issue, marker, answers: evaluateAnswers(marker, issue.comments[idx].body, issue.comments.slice(idx + 1)).answers };
}

// What the owner approved in the last round, or an earlier one (carried in its marker): the story (when its draft is the
// same now) and the rules whose reviewed version (words and formal statement) is the same now. Those rules are not asked
// again; they are carried to the new review's marker, so its final approval applies them.
function approvedBefore(previous, result) {
  const approved = (q) => previous.answers.find((a) => a.id === q)?.choice === ITEM_OPTIONS[0].id;
  const story = Boolean(previous.marker?.story && approved(previous.marker.story) && previous.marker.draftSha && result.draftSha === previous.marker.draftSha);
  const same = (r) => result.items.some((i) => i.id === r.id && i.action === r.action && (r.text ?? i.text) === i.text && reviewedVersion(i).textHash === r.textHash && reviewedVersion(i).hash === (r.hash ?? null));
  const carried = (previous.marker?.rules ?? []).filter((r) => (r.carried || approved(r.q)) && same(r)).map(({ q: _q, carried: _c, ...r }) => r);
  return { story, rules: carried.map((r) => r.id), carried };
}

// An owner question a council discussion escalated: the finding's question, answered by uphold or drop.
const ownerQuestion = (q) => ({ title: String(q.question ?? q.text ?? q.id).slice(0, 300), context: 'The council could not settle this between its members; only you can.', options: [{ id: 'A', text: 'Uphold the finding: the story changes', recommended: true }, { id: 'B', text: 'Drop the finding: the story stays' }] });

export async function write(config, { input, key: keyFlag, epic, mockups, run, runMember, check, log = console.log }) {
  const existing = KEY.test(String(input)) && !fs.existsSync(input);
  const created = existing ? null : createTicket(config, { input, key: keyFlag?.toUpperCase(), epic, mockups });
  const key = existing ? input : created.key;
  if (existing) fetchTickets(config, [key]);
  const number = readMeta(config, key)?.issue?.number;
  if (!number) throw new Error(`${key} has no ticket on the board`);
  const request = created?.request ?? fs.readFileSync(ticketFile(config, key), 'utf8');
  // A question round's review (GEN-22) goes on in review mode: the story stays the owner's.
  const review = existing && lastReview(config, number).marker?.mode === 'review';
  return reviewRound(config, { key, number, request, ...(review ? { mode: 'review', required: rulesForFiles(config, ticketFiles(request)) } : {}), run, runMember, check, log });
}

// One round of the stage on a ticket and its one review comment: the owner's answers to the last review are binding,
// and what they approved and is unchanged is not asked again. `mode: 'review'` (GEN-22): the story is the owner's.
export async function reviewRound(config, { key, number, request, mode = 'draft', required = [], run, runMember, check, log = console.log }) {
  const previous = lastReview(config, number);
  const decisions = extractDecisions(previous.issue.body) ?? '';
  const result = await runStoryStage(config, { key, request, decisions, mode, required, run, runMember, check });
  const draftSha = sha256(Buffer.from(result.draft, 'utf8'));
  const before = approvedBefore(previous, { ...result, draftSha });
  const items = result.items.filter((i) => !before.rules.includes(i.id));
  const rulesNote = rulesOn(config) && result.items.some((i) => i.supported === false) ? `Some rules are reviewed in plain words only (${NOT_SUPPORTED}).` : null;
  const round = (previous.marker?.round ?? 0) + 1;
  // The rules under review, published where the owner's answers are applied (persist.mjs): a CI job's checkout has none.
  const ids = [...items.map((i) => i.id), ...before.carried.map((r) => r.id)];
  const store = rulesOn(config) && ids.length ? publishProposals(config, { ref: `${key}-r${round}`, ids }) : null;
  const body = storyReviewComment({ key, mode, round, store, draft: result.draft, summary: result.summary, items, questions: [...result.questions, ...result.ownerQuestions.map(ownerQuestion)], council: result.council, rulesNote, approvedBefore: [...(before.story ? ['the story'] : []), ...before.rules], storyApproved: before.story, carried: before.carried });
  const tr = trackerFor(config);
  tr.tickets.comment(number, body);
  tr.tickets.update(number, { labels: { add: [config.board.blockedLabel], remove: [config.board.resolvedLabel] } });
  log(`${key}: the story review is on #${number} (council ${result.council.passed ? 'passed' : 'did not pass'}, ${items.length} rule item(s)); the card waits in ${config.board.columns.backlog} for the owner.`);
  return { key, number, result, body };
}

export async function main(argv) {
  const [command, input, ...rest] = argv;
  const { flags } = parseArgs(rest, new Set(['epic', 'key', 'mockups']));
  if (command !== 'write' || !input) {
    console.error(USAGE);
    return command ? 2 : 0;
  }
  await write(loadConfig('story'), { input, key: flags.key, epic: flags.epic, mockups: flags.mockups });
  return 0;
}

if (isMain(import.meta.url)) runMain(() => main(process.argv.slice(2)), 'story');
