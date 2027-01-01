// The record of this checkout's implement run (`batch.json`): what it was started with, and, once its work is over, what each
// of its tickets still has to hear (`toSay`). It is written before the first claim and finished (`finishedAt`) after the last
// ticket was told, so a run that dies, or that ends while the tracker is down, is gone on with and nobody waits for silence.
// A new run keeps an unfinished record (`previous`) and puts it back when it ends.
import fs from 'node:fs';
import path from 'node:path';
import { isProcessAlive, log, nowIso, readJson, writeJson } from '../../pipeline/lib/util.mjs';
import { collectStories } from './batch.mjs';
import { NOT_TOLD, boardEvent, failedResults, isUntold, lastLine } from './board-events.mjs';
import { loadEpicRun } from './epic.mjs';
import { batchFile, loadRun, recordUnrun, runsDir, saveRun } from './implement.mjs';

const readRecord = (config) => readJson(batchFile(config), null);
const save = (config, record) => writeJson(batchFile(config), record);
const isAlive = (record) => isProcessAlive(record.pid, record.boot);

// The record of a run that is still going in this checkout, or null.
export function activeRecord(config) {
  const record = readRecord(config);
  return record && !record.finishedAt && isAlive(record) ? record : null;
}

// The record of a run that did not finish (a crash, a reboot, an outage, a tracker that was down), or null.
export function unfinishedRecord(config) {
  const record = readRecord(config);
  return record && !record.finishedAt && !isAlive(record) ? record : null;
}

// A ticket's key is in the path of its cached copy, also once that copy is gone.
const keysIn = (input) => (fs.existsSync(input) ? collectStories([input]).map((s) => s.key) : [input.split(path.sep).findLast((part) => /^[A-Z][A-Z0-9]*-\d+$/.test(part))].filter(Boolean));
const keysOf = (record) => (record.inputs ?? []).flatMap(keysIn);

// Whether the work of an unfinished run is over, so that going on with it is only telling its tickets.
export const isWorkOver = (record) => Boolean(record.toSay) && !record.finishedAt;

// What a ticket of the run came to since the run first started, over all the lives of its process: { key, outcome, reason,
// findings, pr }, or null while it is not at an end. A provider outage and `implement stop` are no end, and neither is a
// result with another try to come, or `done` in an epic before the ticket's unit is delivered.
export function endedIn(config, record, key) {
  const { outcome, reason = null, findings, pr = null, finishedAt, outage, isRetrying } = loadRun(config, key) ?? {};
  const isUndelivered = outcome === 'done' && record.epic && !Object.values(loadEpicRun(config, record.epic.key)?.units ?? {}).some((u) => u.status === 'done' && u.keys?.includes(key));
  const isEnd = outcome && !isUndelivered && !outage && !isRetrying && !['skipped', 'stopped'].includes(outcome) && finishedAt >= record.startedAt;
  return isEnd ? { key, outcome, reason, findings, pr } : null;
}

// What a run that ended with `results` has to say, one entry per ticket: a stop, which ticket it waits for (`waitsFor`), the
// ready comment its worker could not write, or that nobody works on it any more. Each stop has its id, by which the ticket
// knows it again.
export function toSay(config, record, results) {
  const stops = new Set(failedResults(results, { pr: record.pr && !record.epic }));
  return results.map((r) => {
    const { key, outcome, reason = null, waitsFor = null, unitPr = null } = r;
    const about = { key, outcome, reason, findings: r.findings ?? r.delivery?.findings ?? [], pr: r.pr ?? null, unitPr };
    const isStop = stops.has(r);
    if (isStop || (waitsFor && outcome !== 'done')) recordUnrun(config, r);
    // What a person must decide is in the run's record too.
    if (isStop && (outcome === 'needs-decision' || r.delivery)) saveRun(config, key, { outcome, reason, findings: about.findings, pr: about.pr, status: 'finished', finishedAt: nowIso() });
    const own = loadRun(config, key);
    const id = `failed:${own?.outcome === outcome && own.finishedAt ? own.finishedAt : record.startedAt}`;
    if (isStop) return { ...about, says: 'stop', id };
    if (waitsFor) return { ...about, says: 'waiting', waitsFor, id };
    return own?.unsaid ? { key, says: 'ready', ...own.unsaid } : { key, says: 'idle' };
  });
}

// The board's command for an entry.
function commandOf(config, record, entry) {
  const { key, says } = entry;
  if (says === 'ready') return entry.args;
  // A dead run speaks for what it worked on itself. What it checked again has its ready comment from before.
  const own = record.hasDied ? ['--own', ...(record.recheck && entry.pr ? ['--pr', entry.pr] : [])] : [];
  const epic = record.epic ? ['--epic', record.epic.key] : [];
  if (says !== 'stop') return ['event', key, 'idle', ...(record.stoppedAt ? ['--stopped'] : []), ...(says === 'waiting' ? ['--for', entry.waitsFor, ...epic, ...own] : [])];
  const file = path.join(runsDir(config), 'stops', `${key}.json`);
  const { outcome, reason, findings, pr } = entry;
  writeJson(file, { ...loadRun(config, key), outcome, reason, findings, pr });
  const waiting = record.toSay.filter((e) => e.waitsFor === key).map((e) => e.key);
  return ['fail', key, '--id', entry.id, '--result', file, ...(waiting.length ? ['--waiting', waiting.join(',')] : []), ...epic, ...own];
}

// Tells the run's tickets what they did not hear yet. Every ticket that waits has to end at one where somebody is asked: where
// nobody is, the first of those that wait gets the stop, and the others wait for that one. Returns whether all was said: what
// the tracker did not take stays for the next time, and who waits for it with it. `busy`: tickets a run works on, where nobody
// can tell yet whether somebody will be asked.
function tell(config, record, { board = boardEvent, busy = [] } = {}) {
  const entries = record.toSay;
  const untold = new Set(busy);
  const isNext = (e) => !e.isSaid && !untold.has(e.key) && !untold.has(e.waitsFor);
  const next = () => entries.find((e) => e.says === 'stop' && isNext(e)) ?? entries.find(isNext);
  // One cause for all is said as what it is. Another ticket's own stop is not this one's.
  const hasCause = (e) => !['skipped', 'done'].includes(e.outcome);
  const askOn = (entry, why) => {
    const { key, waitsFor } = entry;
    Object.assign(entry, { says: 'stop', waitsFor: null, ...(hasCause(entry) ? {} : { outcome: 'held-up', reason: `it waits for ${waitsFor}, and nobody can be asked there: ${why}`, findings: [] }) });
    for (const e of entries) if (!e.isSaid && e.waitsFor === waitsFor) e.waitsFor = key;
  };
  for (let entry = next(); entry; entry = next()) {
    const { key, says, waitsFor } = entry;
    const r = board(entry.root ?? config.root, key, commandOf(config, record, entry));
    const { status } = r;
    if (status === NOT_TOLD && says === 'waiting') askOn(entry, lastLine(r).replace(/\.$/, ''));
    else if (isUntold(status)) untold.add(key);
    else {
      entry.isSaid = true;
      if (status === NOT_TOLD) entry.isRefused = true;
      const heir = status === NOT_TOLD && says === 'stop' && entries.find((e) => !e.isSaid && e.waitsFor === key && hasCause(e));
      if (heir) askOn(heir);
      if (says === 'waiting') saveRun(config, key, { waitsFor, unitPr: entry.unitPr });
      if (says === 'ready') saveRun(config, key, { unsaid: null });
    }
    save(config, record.root ?? record);
  }
  return entries.every((e) => e.isSaid);
}

// Tells the run's tickets and ends its record: one it put aside is the checkout's record again. Returns whether it ended.
export function finish(config, record, { board } = {}) {
  save(config, record);
  if (record.toSay && !tell(config, record, { board })) return false;
  save(config, record.previous ?? { ...record, finishedAt: nowIso() });
  return true;
}

// Ends a run a person stopped: what its tickets came to before that is told.
export function stopRecord(config, record, { board } = {}) {
  record.stoppedAt = nowIso();
  record.toSay ??= toSay(config, record, keysOf(record).map((key) => endedIn(config, record, key) ?? { key, outcome: 'skipped' }));
  return finish(config, record, { board });
}

// Puts an unfinished run aside for a new one that takes up the tickets `keys`: it says first what it still has to say, leaves
// those tickets to the new run (and has nothing left to do for the ones that are `over`, done or closed), and the others of a
// run that died do not go on saying that the factory works on them. An outage says nothing: its tickets go on later. A
// record with nothing left is gone.
export function putAside(config, record, keys, { over = [], board } = {}) {
  for (let newer = record, last = record.previous; last; last = newer.previous) {
    last.inputs = (last.inputs ?? []).filter((p) => keysIn(p).some((key) => ![...keys, ...over].includes(key)));
    if (last.toSay) last.toSay = last.toSay.filter((e) => !keys.includes(e.key));
    const isDead = !last.toSay && !last.outage;
    const entries = isDead ? { toSay: keysOf(last).map((key) => ({ key, says: 'idle' })) } : last;
    const isSaid = !entries.toSay || tell(config, { ...entries, root: record }, { board, busy: keys });
    const isOver = last.toSay ? isSaid : !last.inputs.length;
    if (isOver) newer.previous = last.previous;
    else newer = last;
  }
}

// What a run that died too often says: a ticket whose own run had ended gets that outcome, the first of the others the error,
// and the rest wait for that one.
export function giveUp(config, record) {
  const keys = keysOf(record);
  const first = keys.find((key) => !endedIn(config, record, key));
  const reason = `the run died ${(record.resumes ?? 0) + 1} times before it ended`;
  const results = keys.map((key) => endedIn(config, record, key) ?? { key, outcome: 'error', reason, pr: loadRun(config, key)?.pr, ...(key === first ? {} : { waitsFor: first }) });
  record.hasDied = true;
  record.toSay = toSay(config, record, results);
  log(`${reason}: its tickets are told`);
}
