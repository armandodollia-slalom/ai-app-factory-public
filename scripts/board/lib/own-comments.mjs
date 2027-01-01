// The factory's own comments on a ticket: which ones are its own, the local file that remembers them, and what happens to
// one that no longer holds. A comment is the factory's by its hidden marker, never by its author: the factory may post with a
// person's account. What flow.mjs says on a ticket, and when, is there.
import path from 'node:path';
import { git } from '../../pipeline/lib/git.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { appendJsonl, nowIso, readJson, sha, writeJson } from '../../pipeline/lib/util.mjs';
import { REPLY_MARKER, parseEscalationMarker, recordTickedAnswers } from './escalation.mjs';
import { trackerFor } from './trackers/index.mjs';
import { linesOutsideCode, splitEnd, splitMarkers } from './trackers/shared.mjs';
import { httpStatusIn } from '../../pipeline/lib/hosts/refusal.mjs';

// ---------------------------------------------------------------------------------------------
// Hidden markers
// ---------------------------------------------------------------------------------------------

const OWN_MARKER = /^<!-- (pipeline-board:|pipeline-reply|factory:reproduction:|pipeline-escalation:)/;
// Those at the very end count whatever stands above them: a code block nobody closed hides them otherwise.
function ownMarkers(body) {
  const { text, markers } = splitEnd(body);
  return [...linesOutsideCode(text), ...markers].filter((line) => OWN_MARKER.test(line));
}

// An owner review (its escalation marker has a `kind`) is not one of them: it stays until its owner answers it, and after.
export function isOwn(body) {
  const markers = ownMarkers(body);
  return markers.length > 0 && !markers.some((line) => parseEscalationMarker(line)?.kind);
}

const BOARD_MARKER = /<!-- pipeline-board:(\{.*?\}) -->/;
export const encodeMarker = (m) => `<!-- pipeline-board:${JSON.stringify(m).replace(/--/g, '-\\u002d')} -->`;
export function parseMarker(body) {
  try {
    return JSON.parse(BOARD_MARKER.exec(ownMarkers(body).find((line) => BOARD_MARKER.test(line)))[1]);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// The ticket's flow file: under the git common dir, shared by every worktree on this machine
// ---------------------------------------------------------------------------------------------

export function flowDir(config) {
  const r = git(config.root, ['rev-parse', '--git-common-dir']);
  const common = r.status === 0 && r.stdout.trim() ? path.resolve(config.root, r.stdout.trim()) : path.join(config.root, setting(config, 'stateDir'));
  return path.join(common, 'ai-pipeline', 'board');
}
const flowFile = (config, key) => path.join(flowDir(config), `${key}.json`);
export const readFlow = (config, key) => ({ allocated: 0, applied: 0, ids: {}, kept: [], ...readJson(flowFile(config, key), {}) });
export function saveFlow(config, key, changes) {
  const flow = { ...readFlow(config, key), ...changes };
  // Only the latest ids matter for replays; keep the file small.
  const ids = Object.entries(flow.ids).sort((a, b) => a[1] - b[1]).slice(-50);
  writeJson(flowFile(config, key), { ...flow, ids: Object.fromEntries(ids) });
}

// ---------------------------------------------------------------------------------------------
// What a person did on one
// ---------------------------------------------------------------------------------------------

const EARLIER_CHECKS = '### Checked by hand before this change';
function linesUnder(body, heading) {
  const lines = linesOutsideCode(body);
  const from = lines.indexOf(heading) + 1;
  const end = lines.findIndex((l, i) => i >= from && /^(#{1,3} |<!-- )/.test(l));
  return from ? lines.slice(from, end < 0 ? lines.length : end) : [];
}
// The checks by hand a person ticked on the comments that are about to go, for the comment that takes their place: they were
// made on older code, so its own list starts unticked.
export function checkedBefore(comments) {
  const done = comments.filter((c) => isOwn(c.body)).flatMap(({ body }) => [
    ...linesUnder(body, EARLIER_CHECKS).map((l) => /^[-*] (.+)$/.exec(l)?.[1]),
    ...linesUnder(body, '### Check by hand').map((l) => /^[-*] \[[xX]\] (.+)$/.exec(l)?.[1]),
  ]);
  const lines = [...new Set(done.filter(Boolean))].map((text) => `- ${text}`);
  return lines.length ? `${EARLIER_CHECKS}\n\n${lines.join('\n')}` : null;
}

// A comment as the tracker gives it back. A tick is an answer, not a change of the text, and neither is what a browser or an
// editor makes of the line ends, the blank lines and the bullets when it stores one.
function asRead(comment) {
  const { markers, text } = splitMarkers(comment.body);
  const lines = text.split('\n').map((l) => l.trimEnd().replace(/^(\s*)\* /, '$1- ').replace(/\[[xX]\]/g, '[ ]'));
  return { id: comment.id, marker: markers.join('\n'), hash: sha(lines.filter(Boolean).join('\n')) };
}

// Every edit of the factory's changes the marker, so another text under the marker this machine remembers (`own`) is a
// person's. Under another marker it may be another machine's, and nothing is known.
function hasOtherText(own, comment) {
  const now = asRead(comment);
  return own?.id === now.id && own.marker === now.marker && own.hash !== now.hash;
}

// Whether a person wrote in one of the factory's comments. It is theirs from then on (`kept`).
export function isPersons(config, key, comment) {
  const { own, kept } = readFlow(config, key);
  return kept.includes(comment.id) || hasOtherText(own, comment);
}

// Remembers the ticket's latest comment as the factory wrote it, and the one before it when a person wrote in that.
export function remember(config, key, comment, comments) {
  const { own, kept } = readFlow(config, key);
  const theirs = comments.filter((c) => hasOtherText(own, c)).map((c) => c.id);
  saveFlow(config, key, { own: asRead(comment), kept: [...kept, ...theirs] });
}

// ---------------------------------------------------------------------------------------------
// Changing one, and taking it away. `ticket`: { config, key, number }. A comment on a pull request can only go: its `ticket` has
// `pr` ({ host, url }) and no number, and `key` names the removed log.
// ---------------------------------------------------------------------------------------------

const allComments = ({ config, number, pr }) => (pr ? pr.host.pr.comments(pr.url) : trackerFor(config).tickets.comments(number));

// Corrects a comment's text without an event of its own: `body` has the marker with the event's time (`at`), which the
// review gate compares, and gets the time of the edit beside it (`edited`). `opts`: editComment's.
export function amend(ticket, comment, body, opts = {}) {
  const { config, key, number } = ticket;
  if (isPersons(config, key, comment)) throw new Error('a person wrote in it');
  const next = encodeMarker({ ...parseMarker(body), edited: nowIso() });
  trackerFor(config).tickets.editComment(number, comment.id, body.replace(BOARD_MARKER, () => next), opts);
  const comments = allComments(ticket);
  remember(config, key, comments.find((c) => c.id === comment.id), comments);
}

// What must be safe before a comment's text goes: a person's answers in the ticket, the whole comment in the removed log.
// False when it has to stay for now: a person is ticking its boxes, or the answers could not be recorded.
export function putAside(ticket, comment, comments, { log }) {
  const { config, key, number } = ticket;
  const hasBoxes = /^\s*[-*] \[[ xX]\]/m.test(comment.body);
  if (hasBoxes && allComments(ticket).find((c) => c.id === comment.id)?.body !== comment.body) return false;
  try {
    recordTickedAnswers(config, number, comment, comments.slice(comments.indexOf(comment) + 1));
  } catch (error) {
    log(`${key}: the answers ticked on ${comment.url ?? comment.id} were not recorded, so it stays: ${error.message.split('\n')[0]}`);
    return false;
  }
  appendJsonl(path.join(flowDir(config), `${key}.removed.jsonl`), { removedAt: nowIso(), ...comment });
  log(`${key}: overtaken: ${comment.url ?? comment.id}`);
  return true;
}

// Whether the tracker does not let the factory delete a comment. Any other error can be gone the next time. Jira Cloud answers
// 400 to an account without the permission, and a delete has no body that could be wrong.
const isForbidden = (error) => error.unsupported || ['refused', 'auth', 'scope'].includes(error.code) || [400, 403, 405, 501].includes(error.status ?? httpStatusIn(error.message));

// The only place that takes a comment away. It is cut to one line when a person replied to it (a tracker may delete the
// replies with it) or the tracker does not delete it, and stays when it takes no edit either. One on a pull request stays.
// False when there is something left to take the next time.
export function retire(ticket, comment, comments, { log }) {
  const { config, key, number, pr } = ticket;
  if (isPersons(config, key, comment)) return true;
  if (!putAside(ticket, comment, comments, { log })) return false;
  if (pr) {
    try {
      pr.host.pr.deleteComment(pr.url, comment.id);
    } catch (error) {
      log(`${key}: ${comment.url ?? comment.id} stays: ${error.message.split('\n')[0]}`);
    }
    return true;
  }
  const { tickets } = trackerFor(config);
  const { body: was } = comment;
  try {
    if (!comments.some((c) => c.parent === comment.id)) {
      tickets.deleteComment(number, comment.id, { was });
      return true;
    }
  } catch (error) {
    log(`${key}: ${comment.url ?? comment.id} was not deleted: ${error.message.split('\n')[0]}`);
    if (!isForbidden(error)) return false;
  }
  try {
    tickets.editComment(number, comment.id, 'Overtaken by a later comment of the factory.', { was, quiet: true });
    return true;
  } catch (error) {
    log(`${key}: ${comment.url ?? comment.id} stays: ${error.message.split('\n')[0]}`);
    return false;
  }
}

// Leaves one of the factory's comments on the ticket (`keep`: its id), and the replies that belong to it. `tidy`: a ticket
// that was cleaned once stays so, because every event that writes a comment cleans up after itself. Until all of them could
// be taken, `board sync` tries again.
export function sweep(ticket, keep, comments, { log }) {
  const kept = comments.findIndex((c) => c.id === keep);
  const isItsReply = (c, i) => i > kept && ownMarkers(c.body).includes(REPLY_MARKER);
  const overtaken = comments.filter((c, i) => i !== kept && isOwn(c.body) && !isItsReply(c, i));
  const isTaken = overtaken.map((c) => retire(ticket, c, comments, { log }));
  saveFlow(ticket.config, ticket.key, { tidy: isTaken.every(Boolean) });
}
