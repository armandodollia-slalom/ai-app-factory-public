// The story card's state machine. Pipeline events (a run claims the ticket, the review approves and feature verification
// starts, feature verification finds a product bug, the tests are verified, the run fails, the issue closes) move the
// card through an explicit table of allowed transitions; anything else is ignored.
//
// People hear results, not progress. A ticket shows one comment of the factory: that it works on the ticket (an edit of
// the comment that stood there), then the result as a new comment, because a new comment is what notifies people. Testing
// and a product bug only move the card.
//
// Every event carries a per-ticket sequence number that only grows. The last applied number is kept in a small file under
// the git common dir (shared by every worktree on this machine) and in the hidden marker of that comment, with the machine
// that holds the ticket (so other machines see it: own-comments.mjs). An event whose number is not above the last applied
// one is stale or a replay and is ignored. Event ids (for example `testing:<approved hash>`) map to the number they were
// first given, so the stop hook and the headless runner can report the same event any number of times and it applies once.
// A result carries its id in the marker instead: it is said already when it is the ticket's current one, on any machine.
//
// Board errors are informational: callers log them and never change a pipeline outcome.
import os from 'node:os';
import { redact } from '../../pipeline/lib/redact.mjs';
import { nowIso } from '../../pipeline/lib/util.mjs';
import { findIssue, issueItem, removeLabel, setColumn, syncEpicColumns } from './board.mjs';
import { addLabelCreating, parseAnswers, parseEscalationMarker, readIssue, resolvedLabel, roundMarker } from './escalation.mjs';
import { amend, checkedBefore, encodeMarker, isOwn, isPersons, parseMarker, putAside, readFlow, remember, saveFlow, sweep } from './own-comments.mjs';
import { trackerFor } from './trackers/index.mjs';
import { joinMarkers, splitEnd } from './trackers/shared.mjs';
import { hostFor } from '../../pipeline/lib/hosts/index.mjs';

// Allowed transitions: the lanes each event moves a card from, and the lane it moves it to. Testing ->
// In Progress happens only on a product bug. Review and Done are left only by a forced claim or a
// forced `board move` (a human).
export const TRANSITIONS = {
  claim: { from: [null, 'backlog', 'ready', 'failed', 'inProgress'], forceFrom: ['testing', 'review', 'done'], to: 'inProgress' },
  testing: { from: ['inProgress'], to: 'testing' },
  'product-bug': { from: ['testing', 'inProgress'], to: 'inProgress' },
  // From Failed too: a story that failed in one run and is verified (or only merged) by a later one.
  verified: { from: ['inProgress', 'testing', 'failed', 'review'], to: 'review' },
  // From Pending Review too: a PR check that ends with a question for the ticket's owner (council C6).
  failed: { from: [null, 'backlog', 'ready', 'inProgress', 'testing', 'review'], to: 'failed' },
  closed: { from: [null, 'backlog', 'ready', 'inProgress', 'testing', 'review', 'failed'], to: 'done' },
  // A person reopened a triaged bug fix (card moved back, issue reopened, changes requested on its PR):
  // recorded by `board sync` (the review gate), so the next sync does not count it again.
  reopened: { from: ['review', 'done', 'inProgress'], to: 'inProgress' },
  // A run ended without a result: the card stays, and the ticket's comment no longer says the factory works on it. For a
  // ticket that waits for another one, or was answered and not started: wayToSay.
  idle: { from: [], to: null },
};
export const EVENTS = Object.keys(TRANSITIONS);
// Lanes in which a card belongs to the machine that claimed it.
export const ACTIVE = new Set(['inProgress', 'testing']);

// The lane an event moves a card to from `from`, or null when the table does not allow it.
export function nextLane(from, event, { force = false } = {}) {
  const t = TRANSITIONS[event];
  if (!t) return null;
  if (t.from.includes(from ?? null) || (force && t.forceFrom?.includes(from))) return t.to;
  return null;
}

// The sequence number of an event: the one its id was given before (a replay), or the next one after
// everything this machine allocated and everything applied anywhere.
export function allocateSeq(flow, id, last) {
  if (id && flow.ids?.[id]) return flow.ids[id];
  const seq = Math.max(flow.allocated ?? 0, last) + 1;
  flow.allocated = seq;
  if (id) flow.ids = { ...flow.ids, [id]: seq };
  return seq;
}

let accountMemo = null;
// The tracker account this machine acts as ({ id, login }; the gh user on GitHub), read once per process.
function account(config) {
  if (!accountMemo) {
    try {
      accountMemo = config ? trackerFor(config).identity() : hostFor({}).sync.identity();
    } catch {
      accountMemo = { id: null, login: os.userInfo().username };
    }
  }
  return accountMemo;
}

// Who applies events from this machine: the tracker account's id and the host name. The id, not the login: Jira
// Cloud's login is the e-mail its credentials name (`auth.user`), which the config loader registers as a secret, so a
// marker holding it would be written redacted and never match this machine again. Jira's accountId (Data Center's key)
// is no secret, and is what an uploaded attachment names as its author.
export function owner(config = null) {
  if (process.env.PIPELINE_BOARD_OWNER) return process.env.PIPELINE_BOARD_OWNER;
  const a = account(config);
  return `${a.id ?? a.login}@${os.hostname()}`;
}

// Every owner this machine's markers carry: owner(), and the `<login>@<host>` of markers written before the owner was
// the account id, as it was written (redacted on its way out when the login is a value the config names).
export function ownerForms(config = null) {
  const me = owner(config);
  if (process.env.PIPELINE_BOARD_OWNER) return new Set([me]);
  const legacy = `${account(config).login}@${os.hostname()}`;
  return new Set([me, legacy, redact(legacy)]);
}

// The marker of the latest of the factory's comments: the ticket's last applied sequence number and who applied it.
export const latestMarker = (comments) => comments.filter((c) => isOwn(c.body)).map((c) => parseMarker(c.body)).findLast(Boolean) ?? null;

// The ticket's comments: [{ id, author, body, createdAt, url, parent? }], oldest first.
export const issueComments = (config, number) => trackerFor(config).tickets.comments(number);

// ---------------------------------------------------------------------------------------------
// What the ticket's comment says
// ---------------------------------------------------------------------------------------------

const WORKING = 'The factory is working on this ticket. Its result comes here as a new comment.';
const IDLE = 'The factory is not working on this ticket now.';
const waitingText = (key, { isAsked }) => `This ticket waits for **${key}**${isAsked ? ', which needs an answer first' : ''}.`;

// What one of the factory's comments is, by the event that wrote it: `ready` and `stop` are results. Null for one that says
// nothing of the ticket's state (a reply to a stop, a reproduction). An engine from before this release posted one per event,
// and a stop without the board's marker. `waiting`: it waits for another ticket (`waitsFor` in the marker).
export function stateOf(comment) {
  const { event, waitsFor } = parseMarker(comment.body) ?? {};
  if (event) return { verified: 'ready', failed: 'stop', claim: 'working', testing: 'working', 'product-bug': 'working' }[event] ?? (waitsFor ? 'waiting' : 'idle');
  return parseEscalationMarker(comment.body) ? 'stop' : null;
}

// The comment that says how the ticket stands: { comment, state }.
export function currentComment(comments) {
  const comment = comments.findLast((c) => isOwn(c.body) && stateOf(c));
  return { comment, state: comment ? stateOf(comment) : null };
}

// A ready comment from before the ids names its pull request in its first line.
const resultId = ({ body }) => parseMarker(body)?.id ?? /^Pull request: <?(https?:[^\s>]+)/m.exec(body)?.[1] ?? null;

// What an event makes of the ticket's comment: `says` a result, that the factory works on the ticket, that it does not
// (idle), or which ticket it waits for, as a new comment (`isNew`) or an edit. Null: nothing. A ticket that waits goes back
// to Ready where it never ran, and when its wait ends. So does one whose answer no run took (`isAnswered`): the requeue looks
// there. Not one whose run a person stopped: nothing starts that again by itself.
function wayToSay({ event, isResult, isAnswered, item, state, current }) {
  const isDone = item.column === 'done';
  const isWorking = state === 'working';
  if (event.type === 'claim') return { says: 'working', isNew: false };
  if (event.waitsFor) return state && state !== 'stop' ? { says: 'waiting', isNew: false, ...(item.column === 'inProgress' ? { to: 'ready' } : {}) } : null;
  if (event.endsWaitFor) return parseMarker(current?.body)?.waitsFor === event.endsWaitFor ? { says: 'idle', isNew: false, to: 'ready' } : null;
  // Nobody needs a ping about a ticket that is done, or a stop on it.
  if (isResult && !(isDone && event.type === 'failed')) return { says: 'result', isNew: !isDone && !item.handsOff };
  if (event.type === 'reopened') return state && !isWorking ? { says: 'idle', isNew: false } : null;
  return isWorking && ['idle', 'verified', 'failed'].includes(event.type) ? { says: 'idle', isNew: false, ...(event.type === 'idle' && isAnswered && !event.isStopped && item.column === 'inProgress' ? { to: 'ready' } : {}) } : null;
}

// ---------------------------------------------------------------------------------------------
// Tickets that wait for another one
// ---------------------------------------------------------------------------------------------

// The ticket `key` as one that others wait for: { issue, comment, state, isAsked }, `isAsked` while a stop or an owner review
// is open on it. { why } when waiting for it would be waiting for nothing: nobody is asked there, no other machine works on it,
// and it is not delivered either (`board sync` lets the others go then).
function readBlocker(config, key) {
  const issue = findIssue(config, key);
  if (!issue) return { why: `${key} is not on the board` };
  const { column, handsOff, inScope } = issueItem(config, issue);
  const { comments, labels } = readIssue(config, issue.number);
  const { comment, state } = currentComment(comments);
  const isAsked = state === 'stop' || labels.includes(config.board.blockedLabel);
  const owner = latestMarker(comments)?.owner;
  const isElsewhere = ACTIVE.has(column) && owner && !ownerForms(config).has(owner);
  if (isAsked || isElsewhere || ['review', 'done'].includes(column)) return { issue, comment, state, isAsked };
  if (handsOff) return { why: `${key} is in a status that belongs to people` };
  return { why: inScope === false ? `${key} is not on the team's board` : `${key} is in ${config.board.columns[column] ?? 'no column'}, with no question open and nobody at work` };
}

// A stop's text with the tickets that wait for its answer, above its markers.
const WAITING_LINE = /\n*^These tickets wait for this one: .*$/m;
function withWaiting(body, waiting) {
  const { text, markers } = splitEnd(body);
  return waiting?.length ? joinMarkers(`${text.replace(WAITING_LINE, '')}\n\nThese tickets wait for this one: ${waiting.join(', ')}.`, markers) : body;
}

// The tickets that wait for each of `keys`, as its stop names them, and the epic whose run it is part of: [{ key, epic,
// waiting }], without the keys that have neither. Left out are those a run would not take: closed, in a status that belongs to people, or waiting for a person too.
// `items`: the board's.
export function waitingFor(config, keys, items) {
  const isFree = (i) => i && i.state !== 'CLOSED' && !i.handsOff && !i.labels.includes(config.board.blockedLabel);
  return keys.flatMap((key) => {
    const item = items.find((i) => i.key === key);
    const { comment, state } = currentComment(item ? issueComments(config, item.number) : []);
    const { waiting = [], epic = null } = (['stop', 'waiting', 'idle'].includes(state) && parseMarker(comment.body)) || {};
    return waiting.length || epic ? [{ key, epic, waiting: waiting.filter((k) => isFree(items.find((i) => i.key === k))) }] : [];
  });
}

// Adds a ticket to those a stop from an earlier run names.
function nameWaiting(config, key, { issue, comment, state }, waitingKey, { log }) {
  const marker = state === 'stop' ? parseMarker(comment.body) : null;
  if (!marker || marker.waiting?.includes(waitingKey)) return;
  const waiting = [...(marker.waiting ?? []), waitingKey];
  const body = withWaiting(comment.body.replace(encodeMarker(marker), () => encodeMarker({ ...marker, waiting })), waiting);
  try {
    amend({ config, key, number: issue.number }, comment, body, { was: comment.body, quiet: true });
  } catch (error) {
    log(`${key}: its stop does not name ${waitingKey}, which waits for it: ${error.message.split('\n')[0]}`);
  }
}

// The whole comment: its text, what a person checked by hand before, and the hidden markers.
const compose = (key, text, marker, { comments, body }) =>
  [text, checkedBefore(comments), [encodeMarker(marker), marker.event === 'failed' ? null : roundMarker(key, comments, body)].filter(Boolean).join('\n')].filter(Boolean).join('\n\n');

// Writes it. A text that is replaced is put aside first. Where that or the edit does not work, a new comment stands beside
// the old one, but never on a ticket in a status that belongs to people. False when nothing was written.
function write(ticket, text, { isNew, isQuiet, isHandsOff, comments, log }) {
  const { config, key, number } = ticket;
  const { tickets } = trackerFor(config);
  const latest = comments.findLast((c) => isOwn(c.body));
  if (!isNew && latest && !isPersons(config, key, latest) && putAside(ticket, latest, comments, { log })) {
    try {
      tickets.editComment(number, latest.id, text, { was: latest.body, quiet: isQuiet });
      return true;
    } catch (error) {
      log(`${key}: ${latest.url ?? latest.id} was not edited: ${error.message.split('\n')[0]}`);
    }
  }
  if (isHandsOff) return false;
  tickets.comment(number, text);
  return true;
}

// Writes a comment with the marker's sequence number and takes the ones it overtakes away. Returns { url }, or null when
// nothing was written.
function say(ticket, text, marker, options) {
  const { config, key, number } = ticket;
  if (!write(ticket, text, options)) return null;
  const comments = issueComments(config, number);
  // The last one: a post the tracker answered too late was sent twice.
  const said = comments.findLast((c) => parseMarker(c.body)?.seq === marker.seq);
  if (said) {
    remember(config, key, said, comments);
    sweep(ticket, said.id, comments, options);
  }
  return { url: said?.url ?? null };
}

// `needs-human` goes on with a stop, and `escalation-resolved` off: a new stop is never answered already. A claim and a
// ready ticket take `needs-human` off, but not while an owner review is open. An error does not stop the event: the comment
// that follows matters more. Returns whether they are set.
function setLabels(config, number, isStop, { labels, comments }, { log }) {
  const [blocked, resolved] = [config.board.blockedLabel, resolvedLabel(config)];
  const isReviewOpen = Boolean(comments.map((c) => parseEscalationMarker(c.body)).findLast(Boolean)?.kind);
  try {
    if (isStop) trackerFor(config).tickets.update(number, { labels: { add: [blocked], remove: labels.filter((l) => l === resolved) } });
    else if (labels.includes(blocked) && !isReviewOpen) removeLabel(config, number, blocked);
    return true;
  } catch (error) {
    log(`#${number}: label ${blocked} not updated: ${error.message.split('\n')[0]}`);
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Applying an event
// ---------------------------------------------------------------------------------------------

// Applies `event` ({ type, id, force, takeover, body }) to the story's card and its comment. `force` lets a claim leave
// Testing, Pending Review or Done (run the story again); `takeover` lets it take a card another machine holds. `body` makes a
// `verified` or `failed` event a result people hear: the text, or a function that writes it once it is known to be said
// ({ comments, body: the ticket's, isHandsOff }). `id` then names the result. A stop can name the tickets that wait for it
// (`waiting`) and the epic its run belongs to (`epic`). `isOwnOnly`: a dead run's, which speaks for the ticket only in place
// of this machine's own working or idle comment, or, when it checked the pull request `pr` again, of its ready comment. An
// `idle` with `waitsFor` says which ticket this one waits for, and one with `endsWaitFor` that it does so no longer, with
// the label that has it run again. `isStopped`: a person stopped the run.
// Returns { status, ... } where status is one of applied, said (this result stands on the ticket already), stale, refused
// (claimed by another machine), not-owner (another machine claimed it since), not-allowed (the table forbids it from the
// current lane), not-own (isOwnOnly), nobody-asked (waitsFor: readBlocker, `why`), not-waiting (neither comment nor card changed), no-issue, out-of-scope (the ticket is not on the team's board: nothing is moved or written), hands-off
// (the ticket sits in a status that belongs to people: at most the factory's own comment there is changed).
export function applyEvent(config, key, event, { log = () => {} } = {}) {
  if (!TRANSITIONS[event.type]) throw new Error(`unknown board event "${event.type}"; use one of ${EVENTS.join(', ')}`);
  const issue = findIssue(config, key);
  if (!issue) return { status: 'no-issue' };
  const item = issueItem(config, issue);
  if (item.inScope === false) return { status: 'out-of-scope', issue };
  const isHandsOff = Boolean(item.handsOff);
  const ticket = { config, key, number: issue.number };
  const seen = readIssue(config, issue.number);
  const { comments } = seen;
  const isResult = event.body != null && ['verified', 'failed'].includes(event.type);
  // An agent can take minutes to write a text. Everything is read and decided again then, on the ticket as it is by that time.
  const isUnwritten = isResult && typeof event.body === 'function';
  const applyWritten = () => applyEvent(config, key, { ...event, body: event.body({ ...seen, isHandsOff }) }, { log });
  const { comment: current, state } = currentComment(comments);

  // Also after a death, and on another machine. A result is said again only once something else was.
  if (isResult && state === (event.type === 'verified' ? 'ready' : 'stop') && event.id && resultId(current) === event.id) {
    const marker = parseMarker(current.body);
    if (!marker?.id && isUnwritten) return applyWritten();
    if (!marker?.id) bringUpToDate(ticket, current, compose(key, event.body, { ...marker, id: event.id }, seen), comments, { log });
    sweep(ticket, current.id, comments, { log });
    const isAnswered = parseAnswers(current.body).resolved || seen.labels.includes(resolvedLabel(config));
    const isWaiting = state === 'stop' && !isAnswered && !isHandsOff && !seen.labels.includes(config.board.blockedLabel);
    return { status: 'said', issue, commentUrl: current.url, ...(isWaiting && !setLabels(config, issue.number, true, seen, { log }) ? { isUnlabelled: true } : {}) };
  }

  const flow = readFlow(config, key);
  const remote = latestMarker(comments) ?? {};
  const isOwnWork = ownerForms(config).has(remote.owner) && (['working', 'idle'].includes(state) || (state === 'ready' && event.pr && resultId(current) === event.pr));
  if (event.isOwnOnly && !isOwnWork) return { status: 'not-own', issue };
  const last = Math.max(flow.applied, remote.seq ?? 0);
  const seq = allocateSeq(flow, isResult ? null : event.id, last);
  saveFlow(config, key, { allocated: flow.allocated, ids: flow.ids });
  if (seq <= last) return { status: 'stale', seq, last, issue };

  const from = item.column;
  const other = remote.owner && !ownerForms(config).has(remote.owner) ? remote.owner : null;
  const holder = ACTIVE.has(from) ? other : null;
  if (event.type === 'claim' && holder && !event.takeover) return { status: 'refused', owner: holder, from, seq, issue };
  // In the other lanes nobody holds a card, but where another machine took this one's claim over, it speaks for the ticket, and
  // that a machine does not work is for that machine to say.
  const speaker = holder ?? (event.type === 'idle' || (flow.claimed && ['verified', 'failed'].includes(event.type)) ? other : null);
  if (!['claim', 'closed', 'reopened'].includes(event.type) && speaker) return { status: 'not-owner', owner: speaker, from, seq, issue };
  if (isHandsOff && !isResult && event.type !== 'idle') return { status: 'hands-off', issue };
  const way = event.endsWaitFor && isHandsOff ? null : wayToSay({ event, isResult, isAnswered: seen.labels.includes(resolvedLabel(config)), item, state, current });
  if (!way && (event.waitsFor || event.endsWaitFor)) return { status: 'not-waiting', issue };
  const blocker = event.waitsFor ? readBlocker(config, event.waitsFor) : null;
  if (blocker?.why) return { status: 'nobody-asked', why: blocker.why, issue };

  // A machine re-running its own story keeps the card where it is (Testing is left only on a bug).
  const lane = event.type === 'claim' && from === 'testing' && !event.force && !holder ? 'testing' : nextLane(from, event.type, { force: event.force || Boolean(event.takeover && holder) });
  // A result is said wherever a person dragged the card meanwhile.
  if (!lane && !isResult && event.type !== 'idle') return { status: 'not-allowed', from, seq, issue };
  const to = isHandsOff ? from : lane ?? way?.to ?? from;
  if (way?.says === 'result' && isUnwritten) return applyWritten();
  const text = way && { working: () => WORKING, idle: () => IDLE, waiting: () => waitingText(event.waitsFor, blocker), result: () => withWaiting(event.body, event.waiting) }[way.says]();

  // Before anything says that the wait is over: a run that dies in between leaves it to the next sync.
  if (event.endsWaitFor) addLabelCreating(config, issue.number, resolvedLabel(config));
  if (from !== to) setColumn(config, item.id, to);
  const isStop = event.type === 'failed' && way?.says === 'result';
  const label = () => setLabels(config, issue.number, isStop, seen, { log });
  let isLabelled = isHandsOff || !(isStop || ['claim', 'verified'].includes(event.type)) || label();
  let comment = null;
  if (way) {
    // The lane the card is really in: a difference is a person's rejection to the review gate (reopens.mjs). A ready ticket in
    // a status that belongs to people counts as Pending Review, as it does for its epic: moved back from there, it is one.
    const column = isHandsOff && event.type === 'verified' ? 'review' : to;
    // Which machine's epic run the ticket is part of is known as long as it waits, and after.
    const epic = event.endsWaitFor ? parseMarker(current.body).epic : event.epic;
    const marker = { seq, owner: owner(config), event: way.says === 'idle' ? 'idle' : event.type, column, at: nowIso(), ...(way.says === 'result' && event.id ? { id: event.id } : {}), ...(event.waitsFor ? { waitsFor: event.waitsFor } : {}), ...(isStop && event.waiting?.length ? { waiting: event.waiting } : {}), ...((isStop || event.type === 'idle') && epic ? { epic } : {}) };
    comment = say(ticket, compose(key, text, marker, seen), marker, { isNew: way.isNew, isQuiet: way.says !== 'result', isHandsOff, comments, log });
    if (!comment) return { status: 'hands-off', issue };
  }
  if (event.waitsFor) nameWaiting(config, event.waitsFor, blocker, key, { log });
  // `board sync` finds an answered stop by its label.
  if (isStop) isLabelled ||= label();
  saveFlow(config, key, { applied: seq, column: to, owner: owner(config), claimed: event.type === 'claim' || Boolean(flow.claimed) });
  if (from !== to) {
    try {
      syncEpicColumns(config);
    } catch (error) {
      log(`epic lane not synced: ${error.message}`);
    }
  }
  return { status: 'applied', from, to, moved: from !== to, seq, issue, commentUrl: comment?.url ?? null, ...(isStop && !isLabelled ? { isUnlabelled: true } : {}) };
}

// A ready comment from before the ids: it gets its id, and what the pull request says now. Nobody has to hear it.
function bringUpToDate(ticket, comment, text, comments, { log }) {
  if (isPersons(ticket.config, ticket.key, comment) || !putAside(ticket, comment, comments, { log })) return;
  try {
    amend(ticket, comment, text, { was: comment.body, quiet: true });
  } catch (error) {
    log(`${ticket.key}: ${comment.url ?? comment.id} was not brought up to date: ${error.message.split('\n')[0]}`);
  }
}

// The card's last applied event as other machines see it.
export function cardFlow(config, key) {
  const issue = findIssue(config, key);
  if (!issue) return null;
  return { issue, remote: latestMarker(issueComments(config, issue.number)) };
}

// ---------------------------------------------------------------------------------------------
// Interactive sessions: the events the stop hook reports from the story's pipeline state
// ---------------------------------------------------------------------------------------------

// In order: a feature verification run that found product bugs (the story went back to the implementer), the review
// approving the code feature verification is now testing, and feature verification verifying the tests of the finished work.
export function eventsForState(state) {
  const a = state?.automation ?? {};
  const r = state?.review ?? {};
  const events = [];
  if (a.bugs?.length && a.finishedAt && ['product-bug', 'starting'].includes(a.status)) events.push({ type: 'product-bug', id: `bug:${a.finishedAt}` });
  if (r.lastVerdict === 'APPROVED' && r.approvedHash && ['starting', 'running'].includes(a.status) && a.workingHash === r.approvedHash) events.push({ type: 'testing', id: `testing:${r.approvedHash}` });
  if (a.status === 'verified' && !a.requestedHash && state.done && a.verifiedHash) events.push({ type: 'verified', id: `verified:${a.verifiedHash}` });
  return events;
}

// Statuses after which an event is settled and the stop hook does not report it again.
export const SETTLED = new Set(['applied', 'said', 'stale', 'not-allowed', 'not-owner', 'refused', 'no-issue', 'out-of-scope', 'hands-off']);
