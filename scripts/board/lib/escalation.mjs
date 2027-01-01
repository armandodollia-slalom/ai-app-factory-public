// Human-in-the-loop decisions for tickets the pipeline moves to Failed. See docs/ai-pipeline/escalations.md.
//
//  1. `board fail` asks one cheap agent (escalation-questions, Sonnet) for 0-3 questions only a human can
//     answer, from the escalation notes, findings and log tail. A stop with nothing to decide (STOPS: a crash, a
//     limit) gets none, and says what to do. If the call fails the comment still goes out, without questions.
//  2. The failure comment holds the questions as task-list checkboxes, the details collapsed, a
//     **Resolved** checkbox and a hidden marker (`<!-- pipeline-escalation:{json} -->`).
//  3. Ticking Resolved edits the comment; the board-escalation-resolve workflow runs `board resolve-check`,
//     which validates the answers and either unticks Resolved with what is missing, or swaps
//     `needs-human` for `escalation-resolved` and records the answers under `## Decisions` in the issue body.
//  4. `board sync` moves Failed cards labeled `escalation-resolved` (without `needs-human`) to Ready, and
//     the next `implement run` re-runs them with the decisions in every agent prompt.
import fs from 'node:fs';
import path from 'node:path';
import { escapeRe, extractResult, nowIso, tail } from '../../pipeline/lib/util.mjs';
import { trackerFor } from './trackers/index.mjs';
import { linesOutsideCode, withClosedCode } from './trackers/shared.mjs';
import { authoritative } from '../../pipeline/lib/redact.mjs';
import { leftToPeople } from '../../pipeline/lib/set-aside.mjs';
import { defaultSettings, setting } from '../../pipeline/lib/settings.mjs';

// The id of a question's free-text answer: ticked, its text is the reply that starts with the question's id.
export const OTHER_ANSWER = 'Other';
const OTHER_PATTERN = escapeRe(OTHER_ANSWER);
// An answer line of a question in the escalation comment: `- [x] **A.** text`, or the free-text answer `- [ ] **Other**`.
const ANSWER_LINE = new RegExp(`^\\s*[-*]\\s+\\[([ xX])\\]\\s+\\*\\*(${OTHER_PATTERN}|[A-Z])\\.?\\*\\*\\s*(.*)$`);

// The marker of a reply that belongs to the stop above it (own-comments.mjs).
export const REPLY_MARKER = '<!-- pipeline-reply -->';

export const resolvedLabel = (config) => setting(config, 'board.resolvedLabel');

const DEFAULTS = defaultSettings().board.questions;
export const questionSettings = (config) => ({ ...DEFAULTS, ...(config.board?.questions ?? {}) });

// What a stop asks of the person, by its outcome: `todo` goes in the comment as it is, and `asks` marks one where there is
// something to decide, which an agent turns into questions. The others are a cause to remove, or an act on the code host, and
// `next` says what comes after Resolved.
// `epic-fv-<status>` and `limit-<limit>` share one entry each.
const asks = (todo) => ({ todo: () => todo, asks: true });
const does = (todo, next = '') => ({ todo: typeof todo === 'function' ? todo : () => todo, next, asks: false });
const FIX_THE_CAUSE = does('Read the end of the log and fix the cause (the agent CLI is signed out, the container engine is down, a test hangs).');
const RESOLVE_THE_CONFLICT = does('Resolve the conflict on the branch, in the files the reason or the details name.');
const CLEARER_TESTS = asks('The tests could not be settled. Read the gaps in the details and make the ticket clearer there.');
const prOf = (result) => result.pr ?? 'the pull request';
export const STOPS = {
  error: FIX_THE_CAUSE,
  'fv-not-started': FIX_THE_CAUSE,
  'fv-crashed': FIX_THE_CAUSE,
  'fv-interrupted': FIX_THE_CAUSE,
  'fv-timed-out': FIX_THE_CAUSE,
  'pr-check-incomplete': FIX_THE_CAUSE,
  'not-delivered': does('Read what the code host answered and allow it (a branch rule, a permission), or open the pull request by hand.'),
  'pr-refused': does('The code host refused the text of the pull request. Read what it answered and allow it, or open the pull request by hand.'),
  'gate-assessment-failed': does('The review gate could not rate the change. Fix the agent CLI it runs on, or turn the gate off.'),
  'hold-failed': does((result) => `The code host did not confirm the hold. Set ${prOf(result)} to draft by hand.`),
  'release-unconfirmed': does((result) => `The code host did not confirm the release. Mark ${prOf(result)} as ready for review by hand.`),
  'ci-unverified': does('Start the checks that never reported (the reason names them), or find out why they do not run.'),
  'ci-red': asks('Fix the failing checks on the branch, or say in the ticket how to go on with them.'),
  'ci-flaky': asks('Fix the tests that pass only on a retry, or say in the ticket that a retry is good enough.'),
  'ci-escalated': asks('The factory could not fix the failing checks. Fix them on the branch, or say in the ticket how to go on.'),
  'ci-conflict': RESOLVE_THE_CONFLICT,
  'merge-conflict': RESOLVE_THE_CONFLICT,
  'needs-decision': asks('Write the answer to the question in the details into the ticket.'),
  blocked: asks('Answer the open question in the ticket, finish the blocker, or take the secret out of the worktree: the reason says which.'),
  'plan-rejected': asks('Split the ticket, or make it clearer.'),
  'pair-exhausted': asks('Read the rounds in the details. Make the ticket clearer there, or fix the code on the branch.'),
  unresolved: asks('Read what the checks still ask for in the details. Change the ticket, or fix the code on the branch.'),
  'no-changes': asks('The run changed no code. Close the ticket if it is done already, or say in it what is missing.'),
  'review-escalated': asks('Read what the review still asks for in the details. Change the ticket, or fix the code on the branch.'),
  'fv-product-bug': asks('The tests contradict the code. Fix the code on the branch if they match the ticket, else correct the ticket.'),
  'fv-escalated': CLEARER_TESTS,
  'fv-blocked-on-plan': CLEARER_TESTS,
  'rule-unproved': asks('A business rule was not proved. Change the code, approve a change to the rule, or prove it by hand.'),
  'pr-check-escalated': asks('Read the findings in the details. Fix them on the branch, or say in the ticket why one is out of scope.'),
  'demo-video-blocked': asks('The bug could not be shown before its fix. Correct the steps to reproduce it in the ticket.'),
  'fv-reverify-failed': asks('Tests that passed before fail with the other tickets of the unit. Read them in the details, then fix the code or the ticket.'),
  'epic-fv': asks('The journeys across the tickets of the epic failed. Read them in the details, then fix the code or the ticket.'),
  limit: does('The run used up its budget. Read in the log what used it, and raise the limit the reason names if the ticket is just large.', 'The next run goes on where this one stopped.'),
  'model-policy': does('Allow the model or the CLI the reason names, or choose another one.', 'The next run goes on where this one stopped.'),
  'no-disk': does('`factory prune --dry-run` lists what the factory holds. Free the disk space the reason names.'),
  'held-up': does('This ticket waits for the one the reason names. Finish that one, move it back to Ready, or close it.'),
  undelivered: does('No part of the run took this ticket up.', 'Run its epic again after that.'),
};
const stopOf = (outcome) => STOPS[outcome] ?? STOPS[/^(epic-fv|limit)-/.exec(outcome ?? '')?.[1]];

const MECHANICAL_REASON = /\b(outage|unavailable|rate.?limit|overloaded|ECONN\w*|ETIMEDOUT|timed out|crashed|exited \d+ without a result|killed)\b/i;

export function isMechanical(result) {
  const outcome = result?.outcome ?? null;
  if (!outcome) return true;
  const stop = stopOf(outcome);
  if (stop) return !stop.asks;
  // An outcome without an entry with findings is about the ticket, whatever the reason text says.
  return !result.findings?.length && MECHANICAL_REASON.test(result.reason ?? '');
}

// ---------------------------------------------------------------------------------------------
// Context: escalation notes, findings and log tail of a finished run
// ---------------------------------------------------------------------------------------------

// The escalation notes (`.factory/state/escalations/<KEY>-<stage>.md`, scripts/pipeline/lib/state.mjs) the run
// left in its worktree and in this checkout.
export function escalationNotes(config, key, result = {}) {
  const dirs = [...new Set([result.worktree, config.root].filter(Boolean).map((r) => path.join(r, setting(config, 'stateDir'), 'escalations')))];
  const notes = [];
  const seen = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).sort()) {
      if (!name.startsWith(`${key}-`) || !name.endsWith('.md') || seen.has(name)) continue;
      seen.add(name);
      notes.push({ stage: name.slice(key.length + 1, -3), text: fs.readFileSync(path.join(dir, name), 'utf8').trim() });
    }
  }
  return notes;
}

// Removes a ticket's escalation notes (a re-run after a human resolved them starts clean).
export function clearEscalationNotes(config, key, roots = []) {
  const removed = [];
  for (const root of new Set([config.root, ...roots].filter(Boolean))) {
    const dir = path.join(root, setting(config, 'stateDir'), 'escalations');
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(`${key}-`) || !name.endsWith('.md')) continue;
      fs.rmSync(path.join(dir, name), { force: true });
      removed.push(path.join(dir, name));
    }
  }
  return removed;
}

function logTail(config, result, chars) {
  if (!result?.log) return '';
  const file = path.isAbsolute(result.log) ? result.log : path.join(config.root, result.log);
  try {
    return tail(fs.readFileSync(file, 'utf8'), chars);
  } catch {
    return '';
  }
}

const findingText = (f) => (typeof f === 'string' ? f : `${f.subtask ? `[${f.subtask}] ` : ''}${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` ` : ''}${f.issue ?? f.detail ?? JSON.stringify(f)}${f.fix ? ` Fix: ${f.fix}` : ''}${f.screenshot ? ` (screenshot: \`${f.screenshot}\`)` : ''}`);

// ---------------------------------------------------------------------------------------------
// Questions step
// ---------------------------------------------------------------------------------------------

const fence = (text, lang = '') => `\`\`\`\`${lang}\n${String(text).replace(/````/g, '` ` ` `')}\n\`\`\`\``;

export function questionsTask({ key, result, notes, story, log, maxQuestions }) {
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const lines = [
    `Ticket ${key} stopped with outcome **${result.outcome ?? 'no result'}**${result.reason ? ` (${result.reason})` : ''}.`,
    '',
    `Write at most ${maxQuestions} questions that only a human can answer and that would let the next run succeed. Return no questions when the failure needs no human decision.`,
    '',
    '### Story',
    '',
    story ? fence(story, 'markdown') : '(not available)',
    '',
    '### Escalation notes',
    '',
    notes.length ? notes.map((n) => `#### ${n.stage}\n\n${fence(n.text, 'markdown')}`).join('\n\n') : '(none)',
    '',
    '### Findings',
    '',
    findings.length ? findings.slice(0, 20).map((f) => `- ${findingText(f)}`).join('\n') : '(none)',
    '',
    '### Log tail',
    '',
    log ? fence(log) : '(not available)',
    '',
    'End your reply with exactly one line:',
    'AGENT_RESULT: {"questions": [{"title": "<the question, one line>", "context": "<1-3 sentences: what the agents found and why it needs a human>", "options": [{"text": "<an answer, one line>", "recommended": true}, {"text": "<another answer>"}]}]}',
  ];
  return lines.join('\n');
}

// One line of model text, safe inside a task-list item or heading.
const clean = (s, max = 300) =>
  String(s ?? '')
    .replace(/<!--|-->|<\/?details[^>]*>|<\/?summary>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/^[#>\-*\s]+/, '')
    .replace(/\[([ xX])\]/g, '($1)')
    .trim()
    .slice(0, max);

// Validates the agent's questions: 2-3 options each, exactly one recommended (the first when none or
// several are), at most `max` questions. Returns [{ id: 'Q1', title, context, options: [{ id: 'A', text, recommended }] }].
export function normalizeQuestions(raw, { max = DEFAULTS.maxQuestions } = {}) {
  const list = Array.isArray(raw?.questions) ? raw.questions : Array.isArray(raw) ? raw : [];
  const out = [];
  for (const q of list) {
    if (out.length >= max) break;
    const title = clean(q?.title ?? q?.question);
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o) => (typeof o === 'string' ? { text: o } : o))
      .map((o) => ({ text: clean(o?.text ?? o?.label), recommended: Boolean(o?.recommended) }))
      .filter((o) => o.text && !new RegExp(`^${OTHER_PATTERN}\\b`, 'i').test(o.text))
      .slice(0, 3);
    if (!title || options.length < 2) continue;
    const rec = options.findIndex((o) => o.recommended);
    options.forEach((o, i) => (o.recommended = i === (rec < 0 ? 0 : rec)));
    out.push({ id: `Q${out.length + 1}`, title, context: clean(q?.context, 600), options: options.map((o, i) => ({ id: String.fromCharCode(65 + i), ...o })) });
  }
  return out;
}

// Asks the escalation-questions agent. Never throws: { questions, error }.
export function generateQuestions(config, key, result, { runAgent, notes = [], story = null, log = () => {} } = {}) {
  if (isMechanical(result)) return { questions: [], error: null };
  const s = questionSettings(config);
  try {
    const task = questionsTask({ key, result, notes, story: story ? tail(story, s.storyChars) : null, log: logTail(config, result, s.logTailChars), maxQuestions: s.maxQuestions });
    const res = runAgent(config, { name: 'escalation-questions', task, mode: 'read', timeoutSec: s.timeoutSec, usage: { stage: 'board', story: key, step: 'escalation questions' } });
    const raw = res?.ok ? extractResult(res.output ?? '') : null;
    if (!raw) return { questions: [], error: res?.ok ? 'the agent returned no AGENT_RESULT' : `the agent ${res?.timedOut ? 'timed out' : `failed (exit ${res?.status})`}` };
    return { questions: normalizeQuestions(raw, { max: s.maxQuestions }), error: null };
  } catch (error) {
    log(`${key}: escalation questions not generated: ${error.message}`);
    return { questions: [], error: error.message.split('\n')[0] };
  }
}

// ---------------------------------------------------------------------------------------------
// The failure comment
// ---------------------------------------------------------------------------------------------

const MARKER = /<!-- pipeline-escalation:(\{.*?\}) -->/;
export const encodeEscalationMarker = (m) => `<!-- pipeline-escalation:${JSON.stringify(m).replace(/--/g, '-\\u002d')} -->`;
export function parseEscalationMarker(body) {
  const m = MARKER.exec(body ?? '');
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

// The run details: findings, branch and log (collapsed in the comment).
export function failureDetails(result, { host = 'this machine', maxFindings = 20 } = {}) {
  const r = result ?? {};
  const lines = [];
  const findings = Array.isArray(r.findings) ? r.findings : [];
  if (findings.length) {
    lines.push('**Findings**', '');
    for (const f of findings.slice(0, maxFindings)) lines.push(withClosedCode(`- ${findingText(f)}`));
    if (findings.length > maxFindings) lines.push(`- ... and ${findings.length - maxFindings} more`);
    lines.push('');
  }
  const where = [r.branch ? `Branch: \`${r.branch}\`.` : '', r.log ? `Log on \`${host}\`: \`${r.log}\`.` : ''].filter(Boolean).join(' ');
  if (where) lines.push(where);
  return lines.join('\n').trim();
}

// One question of the comment: its heading, context and body, one checkbox per option (an option with `reply` needs a
// `Qn:` reply saying what), and the free-text answer unless the question has fixed answers only (`fixed`).
export function questionLines(q) {
  const reply = `(reply in a new comment that starts with \`${q.id}:\`)`;
  const lines = [`### ${q.id}. ${q.title}`, ''];
  if (q.context) lines.push(q.context, '');
  if (q.body) lines.push(q.body, '');
  for (const o of q.options) lines.push(`- [ ] **${o.id}.** ${o.text}${o.reply ? ` ${reply}` : ''}${o.recommended ? ' _(recommended)_' : ''}`);
  if (!q.fixed) lines.push(`- [ ] **${OTHER_ANSWER}** ${reply}`);
  return [...lines, ''];
}

// The marker's record of a question: its id, its options, and the options that need a `Qn:` reply.
const markerQuestion = (q) => ({ id: q.id, options: q.options.map((o) => o.id), ...(q.options.some((o) => o.reply) ? { reply: q.options.filter((o) => o.reply).map((o) => o.id) } : {}), ...(q.fixed ? { fixed: true } : {}) });

// An owner review (GEN-28): one comment that asks everything at once, on the same terms as a failure comment (the
// questions, the Resolved checkbox, the marker and `board resolve-check`), with the marker's `kind` naming what it
// reviews (`story-review`, `rules-review`). `intro` and `details` are the review's own text; `extra` goes in the marker.
export function renderReviewComment({ key, kind, round = 1, intro, questions, details = '', extra = {} }) {
  const lines = [...intro, ''];
  lines.push(`Tick one answer per item. **Change** needs a reply in a new comment that starts with the item's id (for example \`Q1: ...\`); for **${OTHER_ANSWER}**, the same.`, '');
  for (const q of questions) lines.push(...questionLines(q));
  if (details) lines.push(details, '');
  lines.push('When you tick **Resolved**, `board resolve-check` checks the answers and records them under **Decisions** in the issue body; what each answer does is in docs/ai-pipeline/story-writing.md.', '');
  lines.push(RESOLVED_LINE, '');
  lines.push(encodeEscalationMarker({ kind, key, round, questions: questions.map(markerQuestion), ...extra }));
  return lines.join('\n');
}

export const RESOLVED_LINE = "- [ ] **Resolved**: I've answered the questions; re-queue this ticket";

// Renders the failure comment. `questions` from normalizeQuestions; `notes` from escalationNotes; `isHandsOff`: the ticket is in
// a status that belongs to people.
export function renderEscalationComment(config, { key, result = {}, questions = [], notes = [], round = 1, host, isHandsOff = false, questionsError = null, putOff = [], maxNoteChars = DEFAULTS.noteChars }) {
  const blocked = config.board.blockedLabel;
  const lines = [withClosedCode(`The pipeline stopped: **${result.outcome ?? 'no result'}**${result.reason ? ` (${result.reason})` : ''}.${round > 1 ? ` (Round ${round}; earlier answers are under **Decisions** in the issue body.)` : ''}`), ''];
  if (questions.length) lines.push(`I need ${questions.length} decision${questions.length > 1 ? 's' : ''} from you. Tick one answer per question; for **${OTHER_ANSWER}**, reply in a new comment that starts with \`Qn:\` (for example \`Q1: ...\`).`, '');
  else {
    const stop = stopOf(result.outcome);
    const todo = stop?.todo(result) ?? 'Read the details, and fix or decide what is needed.';
    lines.push(`${questionsError ? `I could not prepare questions (${questionsError}). ` : ''}${todo}${isHandsOff ? '' : ' Then tick **Resolved** to re-queue the ticket.'}${stop?.next ? ` ${stop.next}` : ''}`, '');
  }
  const ready = config.board.columns.ready;
  // The factory may not record answers on such a ticket, so no box says that it does.
  if (isHandsOff) lines.push(`The factory changes nothing on a ticket in this status. When this is settled, move the ticket back to **${ready}** and run it again.`, '');
  for (const q of questions) lines.push(...questionLines(q));
  if (putOff.length) lines.push('Put off by a worth-it checkpoint of the review, and on no pull request yet:', '', ...putOff, '');
  const details = failureDetails(result, { host });
  const count = Array.isArray(result.findings) ? result.findings.length : 0;
  const summary = [notes.length ? `${notes.length} escalation note${notes.length > 1 ? 's' : ''}` : '', count ? `${count} finding${count > 1 ? 's' : ''}` : '', 'branch, log'].filter(Boolean).join(', ');
  lines.push(`<details><summary>Details: ${summary}</summary>`, '');
  for (const n of notes) lines.push(`#### Escalation note: ${n.stage}`, '', fence(tail(n.text, maxNoteChars), 'markdown'), '');
  if (details) lines.push(details, '');
  lines.push('</details>', '');
  if (!isHandsOff) lines.push(`When you tick **Resolved**, the board-escalation-resolve workflow checks the answers, swaps \`${blocked}\` for \`${resolvedLabel(config)}\` and records them under **Decisions** in the issue body; the next \`board sync\` moves the card back to ${ready} and the next run gets them as binding requirements. (Adding the \`${resolvedLabel(config)}\` label by hand does the same, without recording answers.)`, '', RESOLVED_LINE, '');
  lines.push(encodeEscalationMarker({ key, round, questions: questions.map(markerQuestion) }));
  return lines.join('\n');
}

// The round of the next failure comment: one more than any on the ticket, in its comments or its recorded answers (a
// comment that was overtaken is gone). A round a comment only holds free (roundMarker) is still the next one.
export function nextRound(comments, body = '') {
  const said = comments.map((c) => parseEscalationMarker(c.body)).filter(Boolean).map((m) => m.round - (m.free ? 1 : 0));
  return Math.max(0, ...said.filter(Number.isFinite), ...decisionRounds(body).keys()) + 1;
}

// For a comment that asks nothing, on a ticket that had rounds: an engine that counts the rounds of the comments alone, and
// replaces a whole round of answers, then takes a later number. Not below an owner review: its marker has to stay the latest.
export function roundMarker(key, comments, body) {
  const latest = comments.map((c) => parseEscalationMarker(c.body)).findLast(Boolean);
  const round = nextRound(comments, body);
  return latest?.kind || round === 1 ? null : encodeEscalationMarker({ key, round, questions: [], free: true });
}

// ---------------------------------------------------------------------------------------------
// Reading the answers
// ---------------------------------------------------------------------------------------------

// The ticked boxes of a failure comment: { resolved, questions: { Q1: { title, options: [{ id, text, checked }] } } }.
// Lines inside <details> or code fences are ignored.
export function parseAnswers(body) {
  const out = { resolved: false, questions: {} };
  let q = null;
  let skip = false;
  for (const line of linesOutsideCode(body)) {
    if (/^\s*<details\b/i.test(line)) skip = true;
    if (/<\/details>/i.test(line)) {
      skip = false;
      continue;
    }
    if (skip) continue;
    const h = /^#{2,4}\s+(Q\d+)\b[.:)]?\s*(.*)$/.exec(line);
    if (h) {
      q = h[1];
      out.questions[q] = { title: h[2].trim(), options: [] };
      continue;
    }
    const r = /^\s*[-*]\s+\[([ xX])\]\s+\*\*Resolved\*\*/.exec(line);
    if (r) {
      out.resolved = r[1] !== ' ';
      q = null;
      continue;
    }
    const o = ANSWER_LINE.exec(line);
    if (o && q) out.questions[q].options.push({ id: o[2], checked: o[1] !== ' ', text: o[3].replace(/\s*_\(recommended\)_\s*$/, '').replace(/\s*\(reply in a new comment that starts with `Q\d+:`\)/, '').trim() });
  }
  return out;
}

const BOTS = new Set(['github-actions', 'github-actions[bot]', 'dependabot[bot]']);
export const isBot = (login) => !login || BOTS.has(login) || /\[bot\]$/.test(login);

// `Qn: <answer>` replies by humans, the latest per question. A comment may answer several (one per line).
export function otherReplies(comments) {
  const replies = {};
  for (const c of comments) {
    if (isBot(c.author) || /<!-- pipeline-/.test(c.body ?? '')) continue;
    let q = null;
    for (const line of String(c.body ?? '').replace(/\r\n/g, '\n').split('\n')) {
      const m = /^\s*\**(Q\d+)\**\s*:\s*(.*)$/.exec(line);
      if (m) {
        q = m[1];
        replies[q] = { text: m[2].trim(), by: c.author, at: c.createdAt ?? null };
      } else if (q) replies[q].text = `${replies[q].text}\n${line}`.trim();
    }
  }
  return replies;
}

// Checks the answers of a failure comment against its marker. Returns { complete, missing: [text], answers:
// [{ id, title, choice, text, other }] }. `later`: the comments after the failure comment.
export function evaluateAnswers(marker, body, later = []) {
  const parsed = parseAnswers(body);
  const replies = otherReplies(later);
  const missing = [];
  const answers = [];
  for (const mq of marker?.questions ?? []) {
    const q = parsed.questions[mq.id];
    const ticked = (q?.options ?? []).filter((o) => o.checked);
    if (!ticked.length) {
      missing.push(`${mq.id} has no answer ticked.`);
      continue;
    }
    if (ticked.length > 1) {
      missing.push(`${mq.id} has ${ticked.length} answers ticked (${ticked.map((o) => o.id).join(', ')}); tick exactly one.`);
      continue;
    }
    const [o] = ticked;
    const needsReply = o.id === OTHER_ANSWER || (mq.reply ?? []).includes(o.id);
    const reply = replies[mq.id];
    if (needsReply && !reply?.text) {
      missing.push(`${mq.id} has "${o.id === OTHER_ANSWER ? OTHER_ANSWER : o.text}" ticked but no \`${mq.id}:\` reply.`);
      continue;
    }
    if (o.id === OTHER_ANSWER) answers.push({ id: mq.id, title: q.title, choice: OTHER_ANSWER, text: reply.text, other: true });
    else answers.push({ id: mq.id, title: q.title, choice: o.id, text: needsReply ? `${o.text}: ${reply.text}` : o.text, other: false, ...(needsReply ? { reply: reply.text } : {}) });
  }
  return { complete: !missing.length, missing, answers, resolved: parsed.resolved };
}

export const untickResolved = (body) => String(body).replace(/^(\s*[-*]\s+)\[[xX]\](\s+\*\*Resolved\*\*)/m, '$1[ ]$2');

// ---------------------------------------------------------------------------------------------
// The `## Decisions` section of the issue body
// ---------------------------------------------------------------------------------------------

const D_BEGIN = '<!-- pipeline-decisions:begin -->';
const D_END = '<!-- pipeline-decisions:end -->';
const D_INTRO = "A human's answers to the pipeline's escalation questions. Later runs give them to every agent as binding requirements.";

const oneLine = (s) => String(s).replace(/\s+/g, ' ').trim();
const questionOf = (a) => `- **${a.id}. ${oneLine(a.title)}**`;
const spoken = (choice, text) => (choice === OTHER_ANSWER ? `${OTHER_ANSWER}: ${text}` : `${choice}. ${text}`);
const answerLine = (a) => `${questionOf(a)} ${oneLine(a.said ?? spoken(a.choice, a.text))}`;
const UNCONFIRMED = ' (ticked, not confirmed with Resolved)';
// A tracker may split the markup of a title with code in it: `**Q1. Keep **`x`**?**`.
const withoutMarkup = (s) => s.replace(/[*_`\\]/g, '').replace(/\s+/g, ' ');
const answersSame = (line, answer) => withoutMarkup(line).startsWith(withoutMarkup(questionOf(answer)));
const isConfirmedAnswer = (line) => /^- \**Q\d+\b/.test(line) && !line.endsWith(UNCONFIRMED);

function parseRounds(inner) {
  const rounds = new Map();
  const parts = inner.split(/^### Round (\d+)\b/m);
  for (let i = 1; i < parts.length; i += 2) rounds.set(Number(parts[i]), `### Round ${parts[i]}${parts[i + 1].trimEnd()}`);
  return rounds;
}

// The decisions section's text (heading and rounds, no markers), or null when the body has none.
export function extractDecisions(body) {
  const b = String(body ?? '').replace(/\r\n/g, '\n');
  const start = b.indexOf(D_BEGIN);
  const end = b.indexOf(D_END, start);
  if (start < 0 || end < 0) return null;
  const inner = b.slice(start + D_BEGIN.length, end).trim();
  return parseRounds(inner).size ? inner : null;
}
const decisionRounds = (body) => parseRounds(extractDecisions(body) ?? '');

// Adds answers (or a note) to round `round` of the decisions section, and returns the new body. No line is lost: an answer
// replaces only an earlier one to the same question. `by` is who confirmed the answers with Resolved: without one (a stop
// that goes, whose ticks are read) a confirmed line stays as it is, and only somebody's answer changes who confirmed a round.
// Idempotent: a round that already says all of it leaves the body unchanged.
export function upsertDecisions(body, { round, by, at, answers, note = null, confirmed = true }) {
  const b = String(body ?? '').replace(/\r\n/g, '\n');
  const start = b.indexOf(D_BEGIN);
  const end = start < 0 ? -1 : b.indexOf(D_END, start);
  const rounds = decisionRounds(b);
  const [heading, ...said] = (rounds.get(round) ?? '').split('\n').filter((l) => l.trim());
  // Some trackers give their lists back with `*`.
  const before = said.map((l) => l.replace(/^\* /, '- '));
  const lines = [...before];
  for (const answer of answers) {
    const line = answerLine(answer) + (confirmed ? '' : UNCONFIRMED);
    const earlier = lines.findIndex((l) => answersSame(l, answer));
    if (earlier < 0) lines.push(line);
    else if (by || lines[earlier].endsWith(UNCONFIRMED)) lines[earlier] = line;
  }
  if (note && !lines.includes(`- ${oneLine(note)}`)) lines.push(`- ${oneLine(note)}`);
  // Nothing new: keep the recorded who/when.
  if (heading && lines.join('\n') === before.join('\n')) return b;
  const isStillTheirs = before.some(isConfirmedAnswer) && !(by && answers.length);
  rounds.set(round, [isStillTheirs ? heading : `### Round ${round} (${confirmed ? `resolved by @${by ?? 'unknown'}` : 'not resolved'}, ${at})`, '', ...(lines.length ? lines : ['- (no questions; re-queued)'])].join('\n'));
  const section = [D_BEGIN, '## Decisions', '', D_INTRO, '', [...rounds.keys()].sort((x, y) => x - y).map((k) => rounds.get(k)).join('\n\n'), D_END].join('\n');
  if (start >= 0 && end >= 0) return `${b.slice(0, start)}${section}${b.slice(end + D_END.length)}`;
  return `${b.trimEnd()}\n\n${section}\n`;
}

// What a person ticked on a stop that is about to go, in its own round under Decisions. What Resolved confirmed is there
// already. `later`: the comments after it, for the `Qn:` replies. Throws when the ticket does not take it.
export function recordTickedAnswers(config, number, comment, later) {
  const marker = parseEscalationMarker(comment.body);
  const parsed = parseAnswers(comment.body);
  // A `Qn:` below the next stop answers that one.
  const next = later.map((c) => parseEscalationMarker(c.body)).findIndex((m) => m && !m.free);
  const replies = otherReplies(next < 0 ? later : later.slice(0, next));
  const answers = (marker?.questions ?? []).flatMap(({ id, reply = [] }) => {
    const ticked = (parsed.questions[id]?.options ?? []).filter((o) => o.checked);
    if (!ticked.length) return [];
    const answer = replies[id]?.text ?? 'no reply';
    const said = (o) => spoken(o.id, o.id === OTHER_ANSWER ? answer : o.text + (reply.includes(o.id) ? `: ${answer}` : ''));
    return [{ id, title: parsed.questions[id].title, said: ticked.map(said).join(' / ') }];
  });
  if (!answers.length) return;
  const { tickets } = trackerFor(config);
  const was = tickets.get(number)?.body ?? '';
  const body = upsertDecisions(was, { round: marker.round ?? 1, at: nowIso(), answers, confirmed: parsed.resolved });
  if (body !== was.replace(/\r\n/g, '\n')) tickets.update(number, { body });
}

// Carries the decisions section of `from` (the issue body on GitHub) over to a re-rendered body.
export function keepDecisions(body, from) {
  const b = String(from ?? '').replace(/\r\n/g, '\n');
  const start = b.indexOf(D_BEGIN);
  const end = start < 0 ? -1 : b.indexOf(D_END, start);
  if (start < 0 || end < 0 || String(body).includes(D_BEGIN)) return body;
  return `${String(body).trimEnd()}\n\n${b.slice(start, end + D_END.length)}\n`;
}

// ---------------------------------------------------------------------------------------------
// `board resolve-check`: run by the board-escalation-resolve workflow (issues only, github.token)
// ---------------------------------------------------------------------------------------------

export function readIssue(config, number) {
  const tracker = trackerFor(config);
  const t = (tracker.tickets.view ?? tracker.tickets.get)(number, 'number,title,body,labels,comments');
  const raw = t?.raw ?? {};
  // A view that brought the comments along (one call) is used as it is; otherwise the tracker lists them.
  const comments = Array.isArray(raw.comments) ? raw.comments.map((c) => ({ id: Number(/issuecomment-(\d+)/.exec(c.url ?? '')?.[1] ?? String(c.id ?? '').replace(/\D/g, '')) || null, author: c.author?.login ?? c.author ?? null, body: c.body ?? '', createdAt: c.createdAt ?? null, url: c.url ?? null })) : tracker.tickets.comments(number);
  return { number: t?.id ?? Number(number), title: t?.title ?? '', body: t?.body ?? '', labels: t?.labels ?? [], comments };
}

export function addLabelCreating(config, number, label) {
  const tracker = trackerFor(config);
  try {
    tracker.tickets.update(number, { labels: { add: [label] } });
  } catch {
    tracker.labels.ensure(label, { color: '0e8a16', description: 'A human answered the escalation questions; board sync re-queues the ticket' });
    tracker.tickets.update(number, { labels: { add: [label] } });
  }
}

const replyWith = (config, number, body) => trackerFor(config).tickets.comment(number, body);

// A review's approval record (rules/lib/approval.mjs), a comment of its own, posted as the delivery's publisher (council
// round 3, FU9): the pipeline's PR bot where it is set up (its token, not the job's), so the rule gate can trust the one
// account that posts records (`rules.approvals.trustedAuthors`) and never the shared CI account. The only text the
// trackers take with an approval marker unbroken (pipeline/lib/redact.mjs).
function postRecord(config, number, record, publisher) {
  trackerFor(config, publisher?.env ? { env: publisher.env } : {}).tickets.comment(number, authoritative(record));
}
const removeLabel = (config, number, label) => trackerFor(config).tickets.update(number, { labels: { remove: [label] } });

// An older failure comment without questions: the label alone re-queues it.
function resolveWithoutMarker(config, issue, viaLabel) {
  if (!viaLabel) return { status: 'no-escalation' };
  removeLabel(config, issue.number, config.board.blockedLabel);
  return { status: 'resolved', round: null, answers: [], missing: [] };
}

// Validates the latest failure comment of issue `number` and resolves it when complete. `reviews`: what an owner
// review's answers do, by its marker's kind (story/lib/reviews.mjs; the board command hands them in). `actor`: who ticked
// Resolved (or added the label); `comment`: the edited comment's id (ignored unless it is the latest failure
// comment); `viaLabel`: a human added `escalation-resolved` by hand. Returns { status, ... }.
export function resolveCheck(config, number, { actor = null, comment = null, viaLabel = false, now = nowIso(), reviews = {}, deliveryDeps } = {}) {
  const issue = readIssue(config, number);
  // The label answers an open question only: board sync adds it too, to a ticket that waited for another one.
  if (viaLabel && !issue.labels.includes(config.board.blockedLabel)) return { status: 'already-resolved' };
  const idx = issue.comments.findLastIndex((c) => parseEscalationMarker(c.body));
  if (idx < 0) return resolveWithoutMarker(config, issue, viaLabel);
  const c = issue.comments[idx];
  if (comment && c.id && String(comment) !== String(c.id)) return { status: 'not-latest' };
  const marker = parseEscalationMarker(c.body);
  const blocked = config.board.blockedLabel;
  const resolved = resolvedLabel(config);
  const evaluation = evaluateAnswers(marker, c.body, issue.comments.slice(idx + 1));
  if (!viaLabel && !evaluation.resolved) return { status: 'not-ticked' };
  if (issue.labels.includes(resolved) && !issue.labels.includes(blocked)) return { status: 'already-resolved' };
  if (!evaluation.complete && !viaLabel) {
    if (c.id) trackerFor(config).tickets.editComment(issue.number, c.id, untickResolved(c.body));
    replyWith(config, issue.number, [`⚠️ Not resolved yet${actor && !isBot(actor) ? `, @${actor}` : ''}:`, '', ...evaluation.missing.map((m) => `- ${m}`), '', 'I unticked **Resolved**. Answer the questions above, then tick it again.', '', REPLY_MARKER].join('\n'));
    return { status: 'incomplete', missing: evaluation.missing };
  }
  const round = marker.round ?? 1;
  const by = actor && !isBot(actor) ? actor : 'unknown';
  const note = viaLabel && !evaluation.complete ? `Marked resolved with the \`${resolved}\` label; unanswered: ${evaluation.missing.join(' ')}` : null;
  const body = upsertDecisions(issue.body, { round, by, at: now, answers: evaluation.answers, note });
  if (body !== issue.body.replace(/\r\n/g, '\n')) trackerFor(config).tickets.update(issue.number, { body });
  if (reviews[marker.kind]) return finishReview(config, issue, { marker, evaluation, by, now, round, apply: reviews[marker.kind], deliveryDeps });
  // This order: a tracker that fails in between leaves the ticket for the next try.
  if (!issue.labels.includes(resolved)) addLabelCreating(config, issue.number, resolved);
  if (issue.labels.includes(blocked)) removeLabel(config, issue.number, blocked);
  return { status: 'resolved', round, answers: evaluation.answers, missing: evaluation.missing };
}

// An owner review's answers (a review kind's marker): the review's own effects (story-writing/lib/review.mjs), then the
// labels: approved, the card waits for nothing; changed, it is re-queued like a resolved escalation (the stage runs
// again with the answers); rejected, the issue is closed and nothing waits on it.
function finishReview(config, issue, { marker, evaluation, by, now, round, apply, deliveryDeps }) {
  // `deliveryDeps.publisher`: the identity that pushes the review's branch and opens its pull request (one delivery).
  const done = apply(config, { issue: readIssue(config, issue.number), marker, answers: evaluation.answers, by, at: now, publisher: deliveryDeps?.publisher ?? null });
  // Nothing applied (the review's rules are not in this checkout's store): the review stays open, and says where to run.
  if (done.outcome === 'not-applied') {
    replyWith(config, issue.number, `⏸️ Review not applied here: ${done.note}`);
    return { status: 'not-applied', round, kind: marker.kind, outcome: done.outcome, answers: evaluation.answers, missing: evaluation.missing };
  }
  const blocked = config.board.blockedLabel;
  if (issue.labels.includes(blocked)) removeLabel(config, issue.number, blocked);
  if (done.outcome === 'changed') addLabelCreating(config, issue.number, resolvedLabel(config));
  // The reply names the branch the review's store change was pushed to (the factory opens its pull request) and carries the
  // review's machine record (the rule versions approved), which that pull request's rule gate reads; what the review
  // does beyond its store change (`after`: the story published, the card moved, the issue closed) comes after it.
  const pushed = done.branch ? `\n\nThe rule store's changes are on the branch \`${done.branch}\`; the factory opens its pull request to \`${done.base}\` (its rule gate passes on the approval record that follows).` : '';
  replyWith(config, issue.number, `✅ Review resolved by @${by}: ${done.note}${pushed}`);
  if (done.record) postRecord(config, issue.number, done.record, deliveryDeps?.publisher);
  done.after?.();
  // The store change's pull request, through the factory's delivery (`delivery`, awaited by the caller).
  const delivery = done.deliver?.(deliveryDeps ?? {}) ?? null;
  return { status: 'resolved', round, kind: marker.kind, outcome: done.outcome, answers: evaluation.answers, missing: evaluation.missing, ...(done.branch ? { branch: done.branch, delivery } : {}) };
}

// The whole failure comment for `board fail`: notes, questions (or none), round. Never throws for the
// questions step; `comments` and `body` are the ticket's (for the round).
export function failureComment(config, key, result, { runAgent, comments = [], body = '', isHandsOff = false, story = null, host = 'this machine', log = () => {} } = {}) {
  const notes = escalationNotes(config, key, result ?? {});
  const q = generateQuestions(config, key, result ?? {}, { runAgent, notes, story, log });
  return renderEscalationComment(config, { key, result: result ?? {}, questions: q.questions, notes, round: nextRound(comments, body), isHandsOff, host, questionsError: q.error, putOff: result?.pr ? [] : putOffLines(config, key, result) });
}

// What the ticket's worth-it checkpoints put off, from the records of its worktree. Without a PR no other place lists it.
function putOffLines(config, key, result) {
  const root = result?.worktree && fs.existsSync(result.worktree) ? result.worktree : config.root;
  const { followUps, dropped } = leftToPeople({ ...config, root, metricsDir: setting(config, 'metricsDir') }, [key]);
  const line = (u) => `${u.title} (${u.id}: ${u.reason})`.replace(/\s+/g, ' ');
  return [...followUps.filter((u) => String(u.id).startsWith('LATER-')).map((u) => `- ${line(u)}`), ...dropped.map((u) => `- Dropped: ${line(u)}`)];
}
