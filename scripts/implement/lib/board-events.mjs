// The implement runner's pipeline events for the board stage (scripts/board/board.mjs): sync and claim
// when a run starts, Testing once the review approves and feature verification starts, back to In Progress on a product
// bug, Pending Review with the PR, Failed for any other outcome. The board is informational: a failure
// here is logged and never changes a story's outcome.
import fs from 'node:fs';
import path from 'node:path';
import { INSTALL_ROOT } from '../../pipeline/lib/config.mjs';
import { boardDisabled } from '../../pipeline/lib/run-tags.mjs';
import { log, run } from '../../pipeline/lib/util.mjs';

const BOARD_CLI = path.join(INSTALL_ROOT, 'scripts/board/board.mjs');

export function board(root, args) {
  // Experiments (and anyone with PIPELINE_BOARD=0/off) leave the board alone: nothing is spawned.
  if (boardDisabled()) return { status: 0, stdout: '', stderr: '', skipped: true };
  if (!fs.existsSync(BOARD_CLI)) return { status: 0, stdout: '', stderr: '' };
  const env = { ...process.env, PIPELINE_ROOT: root };
  delete env.PIPELINE_CHILD;
  return run(process.execPath, [BOARD_CLI, ...args], { cwd: root, env, timeoutSec: 600 });
}

export const lastLine = (r) => (r.skipped ? 'off (PIPELINE_BOARD)' : (r.status === 0 ? r.stdout : r.stderr).trim().split('\n').at(-1) || `exit ${r.status}`);

// Reports one event for a story from its worktree; logs the board's answer.
export function boardEvent(root, key, args) {
  const r = board(root, args);
  log(`${key}: board: ${lastLine(r)}`);
  return r;
}

// What the board's commands exit with in a repository without one: nobody is there to tell.
export const NO_BOARD = 4;
// And when a ticket does not take what it is told (hands-off, another machine's, nobody asked where it would wait).
export const NOT_TOLD = 3;
// Whether the same can still be told later: the tracker failed. An unknown ticket (2) stays unknown.
export const isUntold = (status) => ![0, 2, NOT_TOLD, NO_BOARD].includes(status);
// Why a ticket did not get its result from `board review` or `board fail`: { <key>: why }, empty when it did.
export const notTold = (key, r) => ([0, NO_BOARD].includes(r.status) ? {} : { [key]: `the ticket was not told: ${lastLine(r)}` });

// Returns whether the sync ran to the end.
export function syncBoard(root) {
  const r = board(root, ['sync']);
  log(`board: ${lastLine(r)}`);
  return r.status === 0;
}

// Claims the stories' cards for this machine. Returns key -> { status, owner, from }; only `refused`
// and `not-allowed` stop a story (another machine holds it, or its card is already in Pending Review or
// Done): --takeover takes a card another machine holds, --force runs a story in Pending Review or Done again.
export function claimStories(root, keys, { force = false, takeover = false } = {}) {
  if (!keys.length) return new Map();
  return new Map(resultLines('claim', board(root, ['claim', ...keys, '--json', ...(force ? ['--force'] : []), ...(takeover ? ['--takeover'] : [])])).map((o) => [o.key, o]));
}

// A board command's JSON lines, one per ticket.
function resultLines(command, r) {
  if (![0, NO_BOARD].includes(r.status)) log(`board: ${command} failed: ${lastLine(r)}`);
  return r.stdout.split('\n').flatMap((line) => {
    try {
      const o = JSON.parse(line);
      return o?.key ? [o] : [];
    } catch {
      return [];
    }
  });
}

// What waits for the answers on `keys`, as their stops name it: [{ key, epic, waiting: [keys] }].
export const waitingFor = (root, keys) => (keys.length ? resultLines('waiting', board(root, ['waiting', ...keys, '--json'])) : []);

// Marks every story whose claim was refused, and every story stacked on one (it waits for that one), as skipped. Returns the
// keys skipped. A run resumed at its CI wait goes on also when its card is in review: an engine from before this release
// moved it there when the PR opened. A ticket in a status that belongs to people is for the person who named it (`named`: the
// keys, null for all): a run that brings tickets along leaves it alone.
export function skipRefused(stories, claims, { columns = {}, named = null } = {}) {
  const skipped = new Set();
  for (const s of stories) {
    const c = claims.get(s.key);
    // Merged here already, and taken over by another machine since: it is that one's.
    if (s.doneBefore && c?.status === 'refused') Object.assign(s, { skip: null, doneBefore: false });
    if (s.skip) continue;
    if (c?.status === 'refused' || (c?.status === 'not-allowed' && !s.ciResume)) {
      s.skip = c.owner ? `claimed by ${c.owner} on the board (--takeover to take it over)` : `its card is in ${columns[c.from] ?? c.from} on the board (--force to run it again)`;
      skipped.add(s.key);
    } else if (c?.status === 'hands-off' && named && !named.includes(s.key)) {
      s.skip = 'in a status that belongs to people (name it to run it all the same)';
      skipped.add(s.key);
    } else if (s.deps?.some((k) => skipped.has(k))) {
      const blocker = s.deps.find((k) => skipped.has(k));
      s.skip = `blocker ${blocker} is not claimed by this machine`;
      s.waitsFor = stories.find((o) => o.key === blocker).waitsFor ?? blocker;
      skipped.add(s.key);
    }
  }
  return [...skipped];
}

// Stories of a finished batch that go to Failed: any outcome but done, a done story whose PR could not
// be opened. One that waits for another ticket (`waitsFor`) asks nobody.
export function failedResults(results, { pr = false } = {}) {
  return results.filter((r) => {
    if (r.waitsFor || r.outcome === 'skipped') return false;
    return r.outcome === 'done' ? pr && !r.pr : Boolean(r.outcome);
  });
}
