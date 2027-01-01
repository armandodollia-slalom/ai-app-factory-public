// `board sync`: the board bookkeeping that does not belong to one pipeline run. Run by hand and at the
// start of every `pipeline implement run`.
//  - Story issues that are closed as completed (a merged PR with `Closes #N` closes its issue) move to Done, and
//    their late outcome is recorded for the implement decision log (PR merged, human commits, BUG-*
//    stories that name them). Closed as not planned or duplicate: recorded once as abandoned, not moved. A ticket in a
//    finished status of the tracker's workflow other than Done's (Closed, Won't Do) stays there: logged once per status,
//    its late outcome and epic evidence recorded the first time when the factory ran it (a teammate's gets neither).
//    Reopened, it is forgotten, so the next close counts as the first.
//  - Their section on the epic's evidence comment shows Done.
//  - Failed story cards labeled `escalation-resolved` (a human answered the escalation questions) and no
//    longer `needs-human` move back to Ready; `pipeline implement requeue` runs them.
//  - A ticket of this machine that waits for one that was finished another way is labeled and moved like those.
//  - Every epic card moves to the lane its stories call for.
//  - A ticket this machine ran before the factory kept one comment per ticket is cleaned, once, and a closed one no longer
//    says that the factory works on it.
//  - The review gate's bookkeeping for bug-fix PRs (scripts/review-gate/lib/sync.mjs): human reopens of
//    triaged tickets, open gated PRs evaluated again. Reopened tickets are listed for `implement requeue`.
import fs from 'node:fs';
import path from 'node:path';
import { archiveItem, findIssue, listItems, setColumn, syncEpicColumns } from './board.mjs';
import { recordBugTicketMisses } from '../../pipeline/lib/findings.mjs';
import { upsertEpicEvidence } from './epics.mjs';
import { resolvedLabel } from './escalation.mjs';
import { ACTIVE, applyEvent, currentComment, issueComments, latestMarker, stateOf } from './flow.mjs';
import { flowDir, isOwn, readFlow, saveFlow, sweep } from './own-comments.mjs';
import { abandonedReason, factoryRun, recordAbandoned, recordLateOutcome } from './outcomes.mjs';
import { git } from '../../pipeline/lib/git.mjs';
import { gateConfig, gateOff } from '../../review-gate/lib/config.mjs';
import { realGh } from '../../review-gate/lib/github.mjs';
import { isOnHold } from '../../review-gate/lib/gate.mjs';
import { syncGate } from '../../review-gate/lib/sync.mjs';
import { refreshDirtyPrs } from './refresh.mjs';
import { trackerFor } from './trackers/index.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { hostFor } from '../../pipeline/lib/hosts/index.mjs';
import { isProcessAlive, readJson, writeJson } from '../../pipeline/lib/util.mjs';

// The review gate's step of the sync, with the real GitHub. Returns { reopens, regated, reopenedLabel }.
export function reviewGateSync(config, items, { log = () => {} } = {}) {
  const gc = gateConfig(config.root);
  const reopenedLabel = setting(gc, 'implement.reviewGate.labels.reopened');
  if (gateOff(gc)) return { reopens: [], regated: [], reopenedLabel };
  const comments = (n) => issueComments(config, n).map((c) => ({ author: c.author?.login ?? c.author ?? null, body: c.body ?? '', createdAt: c.createdAt ?? null }));
  // The base branch's recent log, for reverts of merged gated PRs.
  const baseLog = () => {
    git(config.root, ['fetch', '-q', 'origin']);
    return git(config.root, ['log', '--since=90.days', '--format=%H%x1f%s%x1f%b%x1e', setting(config, 'baseRef')]).stdout.split('\x1e').map((e) => e.trim()).filter(Boolean).map((e) => {
      const [sha, subject, body] = e.split('\x1f');
      return { sha, subject, body };
    });
  };
  const r = syncGate(gc, { gh: realGh, items, log, markerOf: (n) => latestMarker(issueComments(config, n)), commentsOf: comments, applyEvent: (key, ev) => applyEvent(config, key, ev, { log }), metricsConfig: config, baseLog });
  return { ...r, reopenedLabel };
}

// Open story cards a human reopened after the gate assessed them (label `reopened`, In Progress):
// `implement requeue` runs them again.
export const reopenedItems = (config, items, label = 'reopened') => items.filter((i) => i.key && i.state !== 'CLOSED' && i.labels.includes(label) && !i.labels.includes(config.board.epicLabel) && i.column === 'inProgress');

// The tickets this machine ran, by their flow files. A claim or a result cleans its ticket itself, so an open one is read
// here only when none did since this release: a ready comment stays where the work waits for its review, else the latest.
export function tidyComments(config, items, { log = () => {} } = {}) {
  const dir = flowDir(config);
  for (const item of items.filter((i) => i.key && fs.existsSync(path.join(dir, `${i.key}.json`)))) {
    const flow = readFlow(config, item.key);
    try {
      if (item.state === 'CLOSED') {
        // Another machine's ticket, or one that is out of reach by now, is read once.
        if (ACTIVE.has(flow.column) && applyEvent(config, item.key, { type: 'idle' }, { log }).status !== 'applied') saveFlow(config, item.key, { column: null });
        // Only what could not be taken away before.
        if (readFlow(config, item.key).tidy !== false) continue;
      } else if (flow.tidy || ACTIVE.has(item.column)) continue;
      const comments = issueComments(config, item.number);
      const isReviewed = (item.column === 'review' || item.handsOff) && !item.labels.includes(config.board.blockedLabel);
      const keep = (isReviewed && comments.findLast((c) => stateOf(c) === 'ready')) || currentComment(comments).comment || comments.findLast((c) => isOwn(c.body));
      sweep({ config, key: item.key, number: item.number }, keep?.id, comments, { log });
    } catch (error) {
      log(`${item.key}: its comments were not cleaned: ${error.message.split('\n')[0]}`);
    }
  }
}

// The tickets board sync left in a finished status that is not Done's, with that status: { "<KEY>": "<status>" }.
const leftFinishedFile = (config) => path.join(config.mainRoot ?? config.root, setting(config, 'stateDir'), 'board-sync', 'left-finished.json');

export function syncBoard(config, { listStories, log = () => {}, gate = reviewGateSync, refresh = refreshDirtyPrs } = {}) {
  const items = listItems(config);
  const done = [];
  const outcomes = [];
  const archived = [];
  const left = [];
  const leftFile = leftFinishedFile(config);
  const leftSeen = { ...readJson(leftFile, {}) };
  // What a closed story's card reaching Done records: its section on the epic's evidence and its late outcome.
  const bookkeep = (item) => {
    try {
      if (item.parent) upsertEpicEvidence(config, { epicNumber: item.parent, storyNumber: item.number, key: item.key, story: { status: 'done' } });
    } catch (error) {
      log(`${item.key}: epic evidence not updated: ${error.message}`);
    }
    try {
      const late = recordLateOutcome(config, item.key, { listStories });
      if (late) {
        outcomes.push(item.key);
        log(`${item.key}: outcome recorded (PR ${late.prMerged ? 'merged' : 'not merged'}, ${late.humanCommits ?? '?'} human commit(s)${late.bugStories.length ? `, bugs: ${late.bugStories.join(', ')}` : ''}).`);
      }
    } catch (error) {
      log(`${item.key}: could not record the late outcome: ${error.message}`);
    }
  };
  // A ticket the tracker's workflow has in a finished status other than Done's (a teammate closed it): never moved. It
  // is logged once per status. Its bookkeeping runs the first time it is left, and only when the factory ran it here: a
  // teammate's ticket gets no evidence comment on its parent, and a left ticket costs no tracker write after.
  let leftChanged = false;
  // A left ticket that is open again (a person reopened it, the factory may run it again) is forgotten, so a later close
  // into the same status is logged and bookkept again.
  for (const item of items) {
    if (item.key && item.state !== 'CLOSED' && Object.hasOwn(leftSeen, item.key)) {
      delete leftSeen[item.key];
      leftChanged = true;
    }
  }
  const leave = (item) => {
    if (!left.includes(item.key)) left.push(item.key);
    if (leftSeen[item.key] === item.status) return;
    log(`${item.key} is in ${item.status}, a finished status that is not ${config.board.columns.done}: board sync leaves it there.`);
    if (!Object.hasOwn(leftSeen, item.key) && factoryRun(config, item.key)) bookkeep(item);
    leftSeen[item.key] = item.status;
    leftChanged = true;
  };
  const saveLeft = () => {
    if (!leftChanged) return;
    try {
      writeJson(leftFile, leftSeen);
    } catch (error) {
      log(`board sync: ${leftFile} not written: ${error.message}`);
    }
  };
  const moveClosed = (list) => {
  // Abandoned (closed as not planned or duplicate): recorded once, and its card archived from the board, in whatever
  // column it is (council C5: spent tickets still showed as Done).
  for (const item of list.filter((i) => i.key && i.state === 'CLOSED' && abandonedReason(i) && !i.labels.includes(config.board.epicLabel))) {
    const abandoned = abandonedReason(item);
    try {
      if (recordAbandoned(config, item.key, abandoned)) log(`#${item.number} ${item.key} closed as ${abandoned.toLowerCase().replace('_', ' ')}; recorded as abandoned.`);
      archiveItem(config, item.itemId);
      archived.push(item.key);
      log(`#${item.number} ${item.key}: abandoned; its card is archived from the board.`);
    } catch (error) {
      log(`${item.key}: abandoned card not archived: ${error.message.split('\n')[0]}`);
    }
  }
  for (const item of list.filter((i) => i.key && i.state === 'CLOSED' && i.column !== 'done' && !abandonedReason(i) && !i.labels.includes(config.board.epicLabel))) {
    if (item.finished) {
      leave(item);
      continue;
    }
    setColumn(config, item.itemId, 'done');
    log(`#${item.number} ${item.key} closed; moved to ${config.board.columns.done}.`);
    item.column = 'done';
    done.push(item.key);
    bookkeep(item);
  }
  };
  moveClosed(items);
  // A bug ticket that names a delivered ticket: a lower-weight miss against the councils that passed it.
  try {
    const stories = (listStories ? listStories(config) : []).map((s) => ({ key: s.key, text: s.file && fs.existsSync(path.join(config.root, s.file)) ? fs.readFileSync(path.join(config.root, s.file), 'utf8') : '' }));
    const misses = recordBugTicketMisses(config, stories);
    if (misses) log(`${misses} council miss(es) recorded for bug tickets that name delivered tickets.`);
  } catch (error) {
    log(`bug ticket misses not recorded: ${error.message}`);
  }
  releaseWaiting(config, items, { log });
  const { requeued, resolved } = requeueResolved(config, items, { log });
  let gated = { reopens: [], regated: [], reopenedLabel: 'reopened' };
  try {
    gated = gate(config, items, { log });
  } catch (error) {
    log(`review gate: ${error.message.split('\n')[0]}`);
  }
  // A merge the gate made in this sync closes its tickets now: their cards reach Done in this sync, not the next one
  // (council C3: a merged bug fix's card stayed in Pending Review until another sync ran).
  if (gated.regated?.length) {
    try {
      moveClosed(listItems(config));
    } catch (error) {
      log(`board: closed cards not moved after the gate: ${error.message.split('\n')[0]}`);
    }
  }
  saveLeft();
  let refreshed = [];
  try {
    refreshed = refresh(config, { log });
  } catch (error) {
    log(`PR refresh: ${error.message.split('\n')[0]}`);
  }
  const reopened = [...new Set([...gated.reopens, ...reopenedItems(config, items, gated.reopenedLabel).map((i) => i.key)])].filter((k) => !resolved.includes(k));
  tidyComments(config, items, { log });
  const epics = syncEpicColumns(config, items, { log });
  return { done, left, outcomes, archived, epics, requeued, resolved, reopened, regated: gated.regated, refreshed, storyRounds: storyRounds(config, items) };
}

// Whether a pull request (its URL) delivers its tickets: merged, or open and not on hold. One that cannot be read counts.
function isDelivering(config, url) {
  try {
    const view = hostFor(config).sync.pr.get(url);
    return view.state === 'merged' || (view.state === 'open' && !isOnHold(config, { ...view, isDraft: view.draft }));
  } catch {
    return true;
  }
}

// The tickets of this machine that wait for one that went another way (closed by hand, run on its own) are free: they go to
// Ready with `escalation-resolved`, so the next requeue takes them. The run records only say where to look; the ticket
// decides (applyEvent, `endsWaitFor`). Not while a run is active here: it says itself what becomes of its tickets.
export function releaseWaiting(config, items, { log = () => {} } = {}) {
  const dir = path.join(config.root, config.stateDir, 'implement');
  const run = readJson(path.join(dir, 'batch.json'), null);
  if (run && !run.finishedAt && isProcessAlive(run.pid, run.boot)) return;
  const wentAway = (key) => {
    const item = items.find((i) => i.key === key);
    if (item) return item.state === 'CLOSED' || ['review', 'done'].includes(item.column);
    // Its card is off the board (an abandoned ticket's is archived).
    const issue = findIssue(config, key);
    return !issue || trackerFor(config).tickets.get(issue.number)?.state === 'closed';
  };
  for (const item of items.filter((i) => i.key && i.state !== 'CLOSED' && !i.handsOff)) {
    const { waitsFor, pr, unitPr } = factoryRun(config, item.key) ?? {};
    try {
      if (!waitsFor || !wentAway(waitsFor)) continue;
      if ([pr, unitPr].some((url) => url && isDelivering(config, url))) continue;
      if (applyEvent(config, item.key, { type: 'idle', endsWaitFor: waitsFor }, { log }).status !== 'applied') continue;
      Object.assign(item, { column: 'ready', labels: [...item.labels, resolvedLabel(config)] });
      log(`#${item.number} ${item.key}: ${waitsFor} went another way, so it no longer waits for it; moved to ${config.board.columns.ready}.`);
    } catch (error) {
      log(`${item.key}: still waits for ${waitsFor}: ${error.message.split('\n')[0]}`);
    }
  }
}

// Backlog cards whose story review a person answered with a change (`escalation-resolved`, no `needs-human`): the
// story council's next round (`factory story write <KEY>`), not an implement run; their cards stay in Backlog.
export const storyRounds = (config, items) => items.filter((i) => i.key && i.state !== 'CLOSED' && i.column === 'backlog' && i.labels.includes(resolvedLabel(config)) && !i.labels.includes(config.board.blockedLabel)).map((i) => i.key);

// Open story cards a human resolved (`escalation-resolved`, no `needs-human`): Failed ones move to Ready.
// Returns the keys moved and every resolved key (also those already in Ready).
export const resolvedItems = (config, items) => items.filter((i) => i.key && i.state !== 'CLOSED' && i.labels.includes(resolvedLabel(config)) && !i.labels.includes(config.board.blockedLabel) && !i.labels.includes(config.board.epicLabel) && ['failed', 'ready'].includes(i.column));

export function requeueResolved(config, items, { log = () => {} } = {}) {
  const requeued = [];
  const resolved = [];
  for (const item of resolvedItems(config, items)) {
    if (item.column === 'failed') {
      setColumn(config, item.itemId, 'ready');
      item.column = 'ready';
      requeued.push(item.key);
      log(`#${item.number} ${item.key} resolved by a human; moved to ${config.board.columns.ready}.`);
    }
    if (item.column === 'ready') resolved.push(item.key);
  }
  return { requeued, resolved };
}
