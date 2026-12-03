// The question round (GEN-22): before a ticket is implemented, when its files fall in an area that has approved rules or
// that the codebase pass marked important, and the ticket has no approved story review for its current text, the
// ticket runs the storyWriting stage in review mode (the council reviews the existing story; the writer works out the
// rules it touches). Its one owner review asks keep or change for each approved rule of the area and proposes at most
// `rules.questionRound.maxQuestions` new ones. Implementation waits: the card goes back to Backlog with needs-human. No
// question comment, agent or label of its own. The area's approved rules go to every agent of the ticket beside its
// decisions (`rules.md`, read by readDecisions), so writers name them and verifiers hold the change to them.
import fs from 'node:fs';
import path from 'node:path';
import { moveStory } from '../../board/lib/board.mjs';
import { evaluateAnswers, parseEscalationMarker, readIssue } from '../../board/lib/escalation.mjs';
import { readMeta } from '../../board/lib/source.mjs';
import { sha256 } from '../../board/lib/ticket-format.mjs';
import { globsOverlap } from '../../implement/lib/plan.mjs';
import { AREA_RULES_FILE } from '../../pipeline/lib/human-decisions.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { readAreas, rulesForFiles } from '../../rules/lib/store.mjs';
import { STORY_REVIEW, reviewOutcome } from './review.mjs';
import { reviewRound } from '../story.mjs';
import { ticketFiles } from './files.mjs';

// The state of the latest story review of the issue for this very text: `approved`, `waiting` (not answered yet),
// or `none` (no review of this text, or one answered with a change: a new round is due).
export function reviewState(issue, text) {
  const idx = issue.comments.findLastIndex((c) => parseEscalationMarker(c.body)?.kind === STORY_REVIEW);
  const marker = idx < 0 ? null : parseEscalationMarker(issue.comments[idx].body);
  if (!marker || marker.draftSha !== sha256(Buffer.from(text, 'utf8'))) return 'none';
  const evaluation = evaluateAnswers(marker, issue.comments[idx].body, issue.comments.slice(idx + 1));
  if (!evaluation.resolved || !evaluation.complete) return 'waiting';
  return reviewOutcome(marker, evaluation.answers) === 'approved' ? 'approved' : 'none';
}

// The area's approved rules, for every agent of the ticket: each rule, its words and where it is enforced.
export function areaRulesText(rules) {
  if (!rules.length) return '';
  const lines = rules.map((r) => `- **${r.id}** ${r.data.title}: ${r.text} (area: ${r.data.area.join(', ')}${r.data.enforcedAt?.length ? `; enforced at ${r.data.enforcedAt.join(', ')}` : ''})`);
  return ['### Approved business rules of this ticket\'s area', '', 'The owner approved these rules; the change must keep every one of them. A writer\'s guidance names each rule and where it is enforced; a change that breaks one is a blocking acceptance finding.', '', ...lines].join('\n');
}

// Runs the round for one ticket (`file`: its cached story.md). The ticket's files are the paths its text names and its
// plan's `owns` (null before the plan exists). Unknown files fail closed (council round 1, F9): before the plan the
// round waits for it; with a plan that names none, every approved rule and important area counts as the ticket's.
// Returns null when it may be implemented now, else the run's result: skipped, waiting for the owner's review.
export async function questionRound(config, { key, file, owns = null, run, runMember, check, log }) {
  const text = fs.readFileSync(file, 'utf8');
  const files = ticketFiles(text, owns ?? []);
  if (!files.length && owns === null) return null;
  const unknown = !files.length;
  const rules = unknown ? rulesForFiles(config, ['**']) : rulesForFiles(config, files);
  writeText(path.join(path.dirname(file), AREA_RULES_FILE), areaRulesText(rules));
  const important = readAreas(config).filter((a) => unknown || files.some((f) => globsOverlap(f, a.path)));
  if (!rules.length && !important.length) return null;
  const number = readMeta(config, key)?.issue?.number;
  const state = number ? reviewState(readIssue(config, number), text) : 'approved';
  if (state === 'approved') return null;
  if (state === 'none') {
    await reviewRound(config, { key, number, request: text, mode: 'review', required: rules, run, runMember, check, log });
    moveStory(config, key, 'backlog', { force: true });
  }
  const what = [...rules.map((r) => r.id), ...important.map((a) => a.path)].join(', ');
  return { key, outcome: 'skipped', reason: `waits for its owner's review of the rules of its area (${what}) on #${number}${unknown ? '; its files are unknown (no path in its text, no owns in its plan), so every rule counts' : ''}` };
}
