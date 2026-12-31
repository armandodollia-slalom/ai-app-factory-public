// Human-in-the-loop decisions for tickets the pipeline moves to Failed. See docs/ai-pipeline/escalations.md.
//
//  1. `board fail` asks one cheap agent (escalation-questions, Sonnet) for 0-3 questions only a human can
//     answer, from the escalation notes, findings and log tail. Mechanical failures (crashes, timeouts,
//     agent outages) get none. If the call fails the comment still goes out, without questions.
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
import { authoritative } from '../../pipeline/lib/redact.mjs';
import { leftToPeople } from '../../pipeline/lib/set-aside.mjs';
import { defaultSettings, setting } from '../../pipeline/lib/settings.mjs';

// The id of a question's free-text answer: ticked, its text is the reply that starts with the question's id.
export const OTHER_ANSWER = 'Other';
const OTHER_PATTERN = escapeRe(OTHER_ANSWER);
// An answer line of a question in the escalation comment: `- [x] **A.** text`, or the free-text answer `- [ ] **Other**`.
const ANSWER_LINE = new RegExp(`^\\s*[-*]\\s+\\[([ xX])\\]\\s+\\*\\*(${OTHER_PATTERN}|[A-Z])\\.?\\*\\*\\s*(.*)$`);

export const resolvedLabel = (config) => setting(config, 'board.resolvedLabel');

const DEFAULTS = defaultSettings().board.questions;
export const questionSettings = (config) => ({ ...DEFAULTS, ...(config.board?.questions ?? {}) });

// Outcomes where nothing went wrong that a human must decide: the run crashed, timed out or lost its agent
// provider. They get no questions, only the Resolved box (fix the cause, then re-queue).
const MECHANICAL = new Set(['error', 'crashed', 'timed-out', 'interrupted', 'fv-crashed', 'fv-timed-out', 'fv-not-started', 'fv-interrupted', 'agent-unavailable', 'provider-unavailable', 'limit', 'time-limit', 'budget-exceeded', 'skipped']);
const MECHANICAL_REASON = /\b(outage|unavailable|rate.?limit|overloaded|ECONN\w*|ETIMEDOUT|timed out|crashed|exited \d+ without a result|killed)\b/i;

export function isMechanical(result) {
  const outcome = result?.outcome ?? null;
  if (!outcome) return true;
  if (MECHANICAL.has(outcome)) return true;
  // A failure with escalation notes or findings is about the ticket, whatever the reason text says.
  if (result.findings?.length) return false;
  return ['blocked', 'unresolved'].includes(outcome) ? false : MECHANICAL_REASON.test(result.reason ?? '');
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

// Asks the escalation-questions agent. Never throws: { questions, mechanical, error }.
export function generateQuestions(config, key, result, { runAgent, notes = [], story = null, log = () => {} } = {}) {
  if (isMechanical(result)) return { questions: [], mechanical: true, error: null };
  const s = questionSettings(config);
  try {
    const task = questionsTask({ key, result, notes, story: story ? tail(story, s.storyChars) : null, log: logTail(config, result, s.logTailChars), maxQuestions: s.maxQuestions });
    const res = runAgent(config, { name: 'escalation-questions', task, mode: 'read', timeoutSec: s.timeoutSec, usage: { stage: 'board', story: key, step: 'escalation questions' } });
    const raw = res?.ok ? extractResult(res.output ?? '') : null;
    if (!raw) return { questions: [], mechanical: false, error: res?.ok ? 'the agent returned no AGENT_RESULT' : `the agent ${res?.timedOut ? 'timed out' : `failed (exit ${res?.status})`}` };
    return { questions: normalizeQuestions(raw, { max: s.maxQuestions }), mechanical: false, error: null };
  } catch (error) {
    log(`${key}: escalation questions not generated: ${error.message}`);
    return { questions: [], mechanical: false, error: error.message.split('\n')[0] };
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
    for (const f of findings.slice(0, maxFindings)) lines.push(`- ${findingText(f)}`);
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

// Renders the failure comment. `questions` from normalizeQuestions; `notes` from escalationNotes.
export function renderEscalationComment(config, { key, result = {}, questions = [], notes = [], round = 1, host, mechanical = false, questionsError = null, putOff = [], maxNoteChars = DEFAULTS.noteChars }) {
  const blocked = config.board.blockedLabel;
  const lines = [`The pipeline stopped: **${result.outcome ?? 'no result'}**${result.reason ? ` (${result.reason})` : ''}.${round > 1 ? ` (Round ${round}; earlier answers are under **Decisions** in the issue body.)` : ''}`, ''];
  // A ticket skipped because a blocker failed did not run at all: its blocker holds the decision.
  const blocker = result.outcome === 'skipped' ? /^blocker (\S+)/.exec(result.reason ?? '')?.[1] ?? null : null;
  if (blocker) lines.push(`This ticket did not run: its blocker **${blocker}** did not finish. There is nothing to decide here. Resolve ${blocker} first, then tick **Resolved** to re-queue this ticket with it.`, '');
  else if (questions.length) lines.push(`I need ${questions.length} decision${questions.length > 1 ? 's' : ''} from you. Tick one answer per question; for **${OTHER_ANSWER}**, reply in a new comment that starts with \`Qn:\` (for example \`Q1: ...\`).`, '');
  else if (mechanical) lines.push('This looks like a mechanical failure (crash, timeout or agent outage): there is nothing to decide. Fix the cause if there is one, then tick **Resolved** to re-queue the ticket.', '');
  else if (questionsError) lines.push(`I could not prepare questions (${questionsError}). Read the details, fix or decide what is needed (write it in a comment), then tick **Resolved** to re-queue the ticket.`, '');
  else lines.push('No decision is needed from you. Read the details, fix what is needed, then tick **Resolved** to re-queue the ticket.', '');
  for (const q of questions) lines.push(...questionLines(q));
  if (putOff.length) lines.push('Put off by a worth-it checkpoint of the review, and on no pull request yet:', '', ...putOff, '');
  const details = failureDetails(result, { host });
  const count = Array.isArray(result.findings) ? result.findings.length : 0;
  const summary = [notes.length ? `${notes.length} escalation note${notes.length > 1 ? 's' : ''}` : '', count ? `${count} finding${count > 1 ? 's' : ''}` : '', 'branch, log'].filter(Boolean).join(', ');
  lines.push(`<details><summary>Details: ${summary}</summary>`, '');
  for (const n of notes) lines.push(`#### Escalation note: ${n.stage}`, '', fence(tail(n.text, maxNoteChars), 'markdown'), '');
  if (details) lines.push(details, '');
  lines.push('</details>', '');
  lines.push(`When you tick **Resolved**, the board-escalation-resolve workflow checks the answers, swaps \`${blocked}\` for \`${resolvedLabel(config)}\` and records them under **Decisions** in the issue body; the next \`board sync\` moves the card back to ${config.board.columns.ready} and the next run gets them as binding requirements. (Adding the \`${resolvedLabel(config)}\` label by hand does the same, without recording answers.)`, '');
  lines.push(RESOLVED_LINE, '');
  lines.push(encodeEscalationMarker({ key, round, questions: questions.map(markerQuestion) }));
  return lines.join('\n');
}

// The round of the next failure comment: one more than the escalation comments already on the issue.
export const nextRound = (comments) => Math.max(0, ...comments.map((c) => parseEscalationMarker(c.body)?.round ?? 0)) + 1;

// ---------------------------------------------------------------------------------------------
// Reading the answers
// ---------------------------------------------------------------------------------------------

// The ticked boxes of a failure comment: { resolved, questions: { Q1: { title, options: [{ id, text, checked }] } } }.
// Lines inside <details> or code fences are ignored.
export function parseAnswers(body) {
  const out = { resolved: false, questions: {} };
  let q = null;
  let skip = false;
  let fenced = false;
  for (const line of String(body ?? '').replace(/\r\n/g, '\n').split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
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
const answerLine = (a) => `- **${a.id}. ${oneLine(a.title)}** ${a.other ? `${OTHER_ANSWER}: ${oneLine(a.text)}` : `${a.choice}. ${oneLine(a.text)}`}`;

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

// Adds (or replaces) round `round` of the decisions section. Idempotent: the same answers for the same
// round leave the body unchanged. Returns the new body.
export function upsertDecisions(body, { round, by, at, answers, note = null }) {
  const b = String(body ?? '').replace(/\r\n/g, '\n');
  const start = b.indexOf(D_BEGIN);
  const end = start < 0 ? -1 : b.indexOf(D_END, start);
  const rounds = start >= 0 && end >= 0 ? parseRounds(b.slice(start + D_BEGIN.length, end)) : new Map();
  const lines = answers.map(answerLine);
  if (note) lines.push(`- ${oneLine(note)}`);
  const existing = rounds.get(round);
  // Same answers: keep the recorded who/when.
  if (existing && existing.split('\n').filter((l) => l.startsWith('- ')).join('\n') === lines.join('\n')) return b;
  rounds.set(round, [`### Round ${round} (resolved by @${by ?? 'unknown'}, ${at})`, '', ...(lines.length ? lines : ['- (no questions; re-queued)'])].join('\n'));
  const section = [D_BEGIN, '## Decisions', '', D_INTRO, '', [...rounds.keys()].sort((x, y) => x - y).map((k) => rounds.get(k)).join('\n\n'), D_END].join('\n');
  if (start >= 0 && end >= 0) return `${b.slice(0, start)}${section}${b.slice(end + D_END.length)}`;
  return `${b.trimEnd()}\n\n${section}\n`;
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

function addLabelCreating(config, number, label) {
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

const summarize = (answers) => answers.map((a) => (a.other ? `${a.id} → "${oneLine(a.text).slice(0, 80)}${oneLine(a.text).length > 80 ? '…' : ''}"` : `${a.id} → ${a.choice}`)).join(', ');

// An older failure comment without questions: the label alone re-queues it.
function resolveWithoutMarker(config, issue, viaLabel) {
  if (!viaLabel) return { status: 'no-escalation' };
  if (issue.labels.includes(config.board.blockedLabel)) removeLabel(config, issue.number, config.board.blockedLabel);
  return { status: 'resolved', round: null, answers: [], missing: [] };
}

// Validates the latest failure comment of issue `number` and resolves it when complete. `reviews`: what an owner
// review's answers do, by its marker's kind (story/lib/reviews.mjs; the board command hands them in). `actor`: who ticked
// Resolved (or added the label); `comment`: the edited comment's id (ignored unless it is the latest failure
// comment); `viaLabel`: a human added `escalation-resolved` by hand. Returns { status, ... }.
export function resolveCheck(config, number, { actor = null, comment = null, viaLabel = false, now = nowIso(), reviews = {}, deliveryDeps } = {}) {
  const issue = readIssue(config, number);
  const idx = issue.comments.findLastIndex((c) => parseEscalationMarker(c.body));
  if (idx < 0) return resolveWithoutMarker(config, issue, viaLabel);
  const c = issue.comments[idx];
  if (comment && c.id && String(comment) !== String(c.id)) return { status: 'not-latest' };
  const marker = parseEscalationMarker(c.body);
  const blocked = config.board.blockedLabel;
  const resolved = resolvedLabel(config);
  const evaluation = evaluateAnswers(marker, c.body, issue.comments.slice(idx + 1));
  if (!viaLabel && !evaluation.resolved) return { status: 'not-ticked' };
  if (issue.labels.includes(resolved) && !issue.labels.includes(blocked) && !viaLabel) return { status: 'already-resolved' };
  if (!evaluation.complete && !viaLabel) {
    if (c.id) trackerFor(config).tickets.editComment(issue.number, c.id, untickResolved(c.body));
    replyWith(config, issue.number, [`⚠️ Not resolved yet${actor && !isBot(actor) ? `, @${actor}` : ''}:`, '', ...evaluation.missing.map((m) => `- ${m}`), '', 'I unticked **Resolved**. Answer the questions above, then tick it again.'].join('\n'));
    return { status: 'incomplete', missing: evaluation.missing };
  }
  const round = marker.round ?? 1;
  const by = actor && !isBot(actor) ? actor : 'unknown';
  const note = viaLabel && !evaluation.complete ? `Marked resolved with the \`${resolved}\` label; unanswered: ${evaluation.missing.join(' ')}` : null;
  const body = upsertDecisions(issue.body, { round, by, at: now, answers: evaluation.answers, note });
  if (body !== issue.body.replace(/\r\n/g, '\n')) trackerFor(config).tickets.update(issue.number, { body });
  if (reviews[marker.kind]) return finishReview(config, issue, { marker, evaluation, by, now, round, apply: reviews[marker.kind], deliveryDeps });
  if (issue.labels.includes(blocked)) removeLabel(config, issue.number, blocked);
  if (!issue.labels.includes(resolved)) addLabelCreating(config, issue.number, resolved);
  const decided = evaluation.answers.length ? ` Decisions recorded: ${summarize(evaluation.answers)}.` : '';
  replyWith(config, issue.number, `✅ Resolved by @${by}.${decided} The ticket goes back to ${config.board.columns.ready} at the next \`board sync\` and re-runs with these answers.`);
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
// questions step; `comments` are the issue's comments (for the round).
export function failureComment(config, key, result, { runAgent, comments = [], story = null, host = 'this machine', log = () => {} } = {}) {
  const notes = escalationNotes(config, key, result ?? {});
  const q = generateQuestions(config, key, result ?? {}, { runAgent, notes, story, log });
  return renderEscalationComment(config, { key, result: result ?? {}, questions: q.questions, notes, round: nextRound(comments), host, mechanical: q.mechanical, questionsError: q.error, putOff: result?.pr ? [] : putOffLines(config, key, result) });
}

// What the ticket's worth-it checkpoints put off, from the records of its worktree. Without a PR no other place lists it.
function putOffLines(config, key, result) {
  const root = result?.worktree && fs.existsSync(result.worktree) ? result.worktree : config.root;
  const { followUps, dropped } = leftToPeople({ ...config, root, metricsDir: setting(config, 'metricsDir') }, [key]);
  const line = (u) => `${u.title} (${u.id}: ${u.reason})`.replace(/\s+/g, ' ');
  return [...followUps.filter((u) => String(u.id).startsWith('LATER-')).map((u) => `- ${line(u)}`), ...dropped.map((u) => `- Dropped: ${line(u)}`)];
}

// The same decision on the PR (council C7: a decision a person must make never exists only on local disk or only on
// the ticket). Answers stay on the ticket: the copy has no marker and no Resolved box.
export function prDecisionComment({ key, issue = null, body }) {
  const text = String(body ?? '')
    .replace(/<!-- pipeline-escalation:[\s\S]*?-->\n?/g, '')
    .split('\n')
    .filter((l) => l.trim() !== RESOLVED_LINE.trim())
    .join('\n')
    .trim();
  return [`## Needs a person's decision: ${key}${issue ? ` (#${issue})` : ''}`, '', `The pipeline stopped ${key}; this PR must not be merged until the ticket's owner decides. Answer on the ticket${issue ? ` (#${issue})` : ''}, where the Resolved box re-queues it.`, '', text, ''].join('\n');
}

// A failure reported for a ticket already waiting in Failed is a new decision when it stops for something else (another
// outcome or reason) than the ticket's latest open stop (council C12: a CI gate found a retry-only pass on a PR whose
// ticket was waiting on an earlier red CI; the ticket kept saying "no decision is needed" while the PR said the options
// were on the ticket). Returns the comment to post on the ticket, or null when it is the same stop again.
const firstLine = (t) => String(t ?? '').split('\n')[0].trim();
export function supersedingStop({ body, issueComments = [] }) {
  const latest = [...issueComments].reverse().find((c) => /^The pipeline stopped/.test(String(c ?? '')));
  if (!latest || firstLine(latest) === firstLine(body)) return null;
  return `${firstLine(body)}\n\n_This replaces the earlier stop on this ticket (${firstLine(latest).replace(/^The pipeline stopped:?\s*/, '').slice(0, 160)}); answer this one._\n${String(body).split('\n').slice(1).join('\n')}`;
}

// What board fail posts on the PR: the new decision when the card moved to Failed; when the card was already in Failed
// (still waiting for its owner), the ticket's latest open decision, once (a PR that has it already gets nothing).
export function decisionForPr({ key, issue = null, applied, body, issueComments = [], prComments = [] }) {
  if (applied) return prDecisionComment({ key, issue, body });
  if (prComments.some((c) => String(c).startsWith(`## Needs a person's decision: ${key}`))) return null;
  const open = [...issueComments].reverse().find((c) => /^The pipeline stopped/.test(String(c ?? '')));
  return prDecisionComment({ key, issue, body: open ?? body });
}
