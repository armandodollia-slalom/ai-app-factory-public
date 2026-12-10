// The story card's state machine. Pipeline events (a run claims the ticket, the review approves and feature verification
// starts, feature verification finds a product bug, the tests are verified, the run fails, the issue closes) move the
// card through an explicit table of allowed transitions; anything else is ignored.
//
// Every event carries a per-ticket sequence number that only grows. The last applied number is kept in
// a small file under the git common dir (shared by every worktree on this machine) and in a hidden
// marker on the comment each transition posts (so other machines see it). An event whose number is not
// above the last applied one is stale or a replay and is ignored. Event ids (for example
// `testing:<approved hash>`) map to the number they were first given, so the stop hook and the headless
// runner can report the same event any number of times and it applies once.
//
// Board errors are informational: callers log them and never change a pipeline outcome.
import os from 'node:os';
import path from 'node:path';
import { git } from '../../pipeline/lib/git.mjs';
import { redact } from '../../pipeline/lib/redact.mjs';
import { nowIso, readJson, writeJson } from '../../pipeline/lib/util.mjs';
import { addLabel, findIssue, issueItem, removeLabel, setColumn, syncEpicColumns } from './board.mjs';
import { trackerFor } from './trackers/index.mjs';
import { hostFor } from '../../pipeline/lib/hosts/index.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';

// Allowed transitions: the lanes each event moves a card from, and the lane it moves it to. Testing ->
// In Progress happens only on a product bug. Review and Done are left only by a forced claim or a
// forced `board move` (a human).
export const TRANSITIONS = {
  claim: { from: [null, 'backlog', 'ready', 'failed', 'inProgress'], forceFrom: ['testing', 'review', 'done'], to: 'inProgress' },
  testing: { from: ['inProgress'], to: 'testing' },
  'product-bug': { from: ['testing', 'inProgress'], to: 'inProgress' },
  // From Failed too: a story that failed in one run and is verified (or only merged) by a later one.
  verified: { from: ['inProgress', 'testing', 'failed'], to: 'review' },
  // From Pending Review too: a PR check that ends with a question for the ticket's owner (council C6).
  failed: { from: [null, 'backlog', 'ready', 'inProgress', 'testing', 'review'], to: 'failed' },
  closed: { from: [null, 'backlog', 'ready', 'inProgress', 'testing', 'review', 'failed'], to: 'done' },
  // A person reopened a triaged bug fix (card moved back, issue reopened, changes requested on its PR):
  // recorded by `board sync` (the review gate), so the next sync does not count it again.
  reopened: { from: ['review', 'done', 'inProgress'], to: 'inProgress' },
};
export const EVENTS = Object.keys(TRANSITIONS);
// Lanes in which a card belongs to the machine that claimed it.
const ACTIVE = new Set(['inProgress', 'testing']);

// The lane an event moves a card to from `from`, or null when the table does not allow it.
export function nextLane(from, event, { force = false } = {}) {
  const t = TRANSITIONS[event];
  if (!t) return null;
  if (t.from.includes(from ?? null) || (force && t.forceFrom?.includes(from))) return t.to;
  return null;
}

// ---------------------------------------------------------------------------------------------
// Sequence numbers: local file and hidden comment marker
// ---------------------------------------------------------------------------------------------

const MARKER = /<!-- pipeline-board:(\{.*?\}) -->/;
export const encodeMarker = (m) => `<!-- pipeline-board:${JSON.stringify(m).replace(/--/g, '-\\u002d')} -->`;
export function parseMarker(body) {
  const m = MARKER.exec(body ?? '');
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

// The marker of the latest comment that carries one: the ticket's last applied sequence number and who
// applied it.
export const latestMarker = (comments) => comments.map((c) => parseMarker(c.body)).filter(Boolean).at(-1) ?? null;

export function flowDir(config) {
  const r = git(config.root, ['rev-parse', '--git-common-dir']);
  const common = r.status === 0 && r.stdout.trim() ? path.resolve(config.root, r.stdout.trim()) : path.join(config.root, setting(config, 'stateDir'));
  return path.join(common, 'ai-pipeline', 'board');
}
const flowFile = (config, key) => path.join(flowDir(config), `${key}.json`);
export const readFlow = (config, key) => ({ allocated: 0, applied: 0, ids: {}, ...readJson(flowFile(config, key), {}) });
const writeFlow = (config, key, flow) => {
  // Only the latest ids matter for replays; keep the file small.
  const ids = Object.entries(flow.ids ?? {}).sort((a, b) => a[1] - b[1]).slice(-50);
  writeJson(flowFile(config, key), { ...flow, ids: Object.fromEntries(ids) });
};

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

// How a claim comment names this machine: `@<login> on <host>`.
export function ownerLabel(config) {
  const env = process.env.PIPELINE_BOARD_OWNER;
  const [login, ...host] = env ? env.split('@') : [account(config).login, os.hostname()];
  return `@${login} on \`${host.join('@') || os.hostname()}\``;
}

// The ticket's comments: [{ id, author, body, createdAt, url }].
export const issueComments = (config, number) => trackerFor(config).tickets.comments(number);

// Posts a comment and returns its URL.
export const postComment = (config, number, body) => trackerFor(config).tickets.comment(number, body).url;

// ---------------------------------------------------------------------------------------------
// Applying an event
// ---------------------------------------------------------------------------------------------

// Applies `event` ({ type, id, force, takeover, body }): `force` lets a claim leave Testing, Pending Review
// or Done (run the story again); `takeover` lets it take a card another machine holds. to the story's card. `body` is the comment posted with
// the transition (the hidden marker is appended); null posts none. Returns { status, ... } where status
// is one of applied, stale, refused (claimed by another machine), not-owner (another machine claimed it
// since), not-allowed (the table forbids it from the current lane), no-issue, out-of-scope (the ticket is not on
// the team's board: nothing is moved or posted), hands-off (the ticket sits in a status that belongs to people: likewise).
export function applyEvent(config, key, event, { log = () => {} } = {}) {
  if (!TRANSITIONS[event.type]) throw new Error(`unknown board event "${event.type}"; use one of ${EVENTS.join(', ')}`);
  const issue = findIssue(config, key);
  if (!issue) return { status: 'no-issue' };
  const flow = readFlow(config, key);
  const remote = latestMarker(issueComments(config, issue.number)) ?? {};
  const last = Math.max(flow.applied ?? 0, remote.seq ?? 0);
  const seq = allocateSeq(flow, event.id, last);
  writeFlow(config, key, flow);
  if (seq <= last) return { status: 'stale', seq, last, issue };

  const me = owner(config);
  const mine = ownerForms(config);
  const item = issueItem(config, issue);
  if (item.inScope === false) return { status: 'out-of-scope', issue };
  if (item.handsOff) return { status: 'hands-off', issue };
  const from = item.column;
  const holder = ACTIVE.has(from) && remote.owner && !mine.has(remote.owner) ? remote.owner : null;
  if (event.type === 'claim' && holder && !event.takeover) return { status: 'refused', owner: holder, from, seq, issue };
  if (!['claim', 'closed', 'reopened'].includes(event.type) && holder) return { status: 'not-owner', owner: holder, from, seq, issue };
  // A machine re-running its own story keeps the card where it is (Testing is left only on a bug).
  const to = event.type === 'claim' && from === 'testing' && !event.force && !holder ? 'testing' : nextLane(from, event.type, { force: event.force || Boolean(event.takeover && holder) });
  if (!to) return { status: 'not-allowed', from, seq, issue };

  if (from !== to) setColumn(config, item.id, to);
  // A card claimed again out of Failed is being worked on: the needs-human label of the earlier failure no
  // longer says what the card needs (the resolve path swaps it; a forced re-run did not).
  if (event.type === 'claim' && from === 'failed' && to !== 'failed') {
    try {
      removeLabel(config, issue.number, config.board.blockedLabel);
    } catch {
      // the label may already be gone
    }
  }
  let commentUrl = null;
  if (event.body != null) commentUrl = postComment(config, issue.number, `${event.body}\n\n${encodeMarker({ seq, owner: me, event: event.type, column: to, at: nowIso() })}`);
  writeFlow(config, key, { ...flow, applied: seq, column: to, owner: me });
  if (from !== to) {
    try {
      syncEpicColumns(config);
    } catch (error) {
      log(`epic lane not synced: ${error.message}`);
    }
  }
  return { status: 'applied', from, to, moved: from !== to, seq, issue, commentUrl };
}

// The card's last applied event as other machines see it.
export function cardFlow(config, key) {
  const issue = findIssue(config, key);
  if (!issue) return null;
  return { issue, remote: latestMarker(issueComments(config, issue.number)), local: readFlow(config, key) };
}

// ---------------------------------------------------------------------------------------------
// Comments posted with the transitions
// ---------------------------------------------------------------------------------------------

export function claimComment(config, { who, how }) {
  const c = config.board.columns;
  return `Claimed by ${who} (\`${how}\`). The card moves to **${c.testing}** once the architecture review approves and feature verification starts, back to **${c.inProgress}** if feature verification finds a product bug, and to **${c.review}** when the tests are verified.`;
}

export const testingComment = (config) => `Architecture review approved; feature verification is writing and verifying the automated tests (**${config.board.columns.testing}**).`;

export function bugComment(config, bugs, { cycle = null } = {}) {
  const list = (bugs ?? []).slice(0, 20).map((b) => (typeof b === 'string' ? `- ${b}` : `- ${b.case ? `${b.case}: ` : ''}${b.title ?? b.reason ?? b.issue ?? b.actual ?? JSON.stringify(b)}`));
  if ((bugs ?? []).length > 20) list.push(`- ... and ${bugs.length - 20} more`);
  return [`Feature verification found ${bugs?.length ?? 0} product bug(s)${cycle ? ` (bug-fix cycle ${cycle})` : ''}; the story is back with the implementer (**${config.board.columns.inProgress}**).`, '', ...list].join('\n');
}

// Moves the card to Failed with the failure comment, and labels it for a human.
export function failStory(config, key, { id, body }, opts) {
  const r = applyEvent(config, key, { type: 'failed', id, body }, opts);
  if (r.status === 'applied') addLabel(config, r.issue.number, config.board.blockedLabel);
  return r;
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
  if (a.bugs?.length && a.finishedAt && ['product-bug', 'starting'].includes(a.status)) events.push({ type: 'product-bug', id: `bug:${a.finishedAt}`, bugs: a.bugs });
  if (r.lastVerdict === 'APPROVED' && r.approvedHash && ['starting', 'running'].includes(a.status) && a.workingHash === r.approvedHash) events.push({ type: 'testing', id: `testing:${r.approvedHash}` });
  if (a.status === 'verified' && !a.requestedHash && state.done && a.verifiedHash) events.push({ type: 'verified', id: `verified:${a.verifiedHash}` });
  return events;
}

// Statuses after which an event is settled and the stop hook does not report it again.
export const SETTLED = new Set(['applied', 'stale', 'not-allowed', 'not-owner', 'refused', 'no-issue', 'out-of-scope', 'hands-off']);
