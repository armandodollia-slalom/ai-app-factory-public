// What a PR body leaves to people (single ticket and epic): the checks by hand and the follow-ups.
import { HAND_CHECKS_INTRO, followUpsFromPrBody, handChecksFromPrBody, withoutFollowUps } from '../../board/lib/pr-lists.mjs';
import { leftToPeople } from '../../pipeline/lib/set-aside.mjs';
import { escapeRe, withMarkedSection } from '../../pipeline/lib/util.mjs';

// Follow-ups that name the same thing in other words (several subtasks and the PR check each list it: four
// entries for two issues on a C7 PR) become one entry. Same ticket, and most of the shorter title's words shared.
const FOLLOW_UP_STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'not', 'no', 'does', 'do', 'with', 'by', 'it', 'its', 'make']);
const followUpWords = (t) => new Set(String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(' ').filter((w) => w.length > 1 && !FOLLOW_UP_STOP.has(w)).map((w) => w.replace(/(ies|es|s)$/, '')));
// Whether two titles name the same problem: most of the shorter one's words are shared.
export function sameProblem(a, b) {
  const x = followUpWords(a);
  const y = followUpWords(b);
  const n = Math.min(x.size, y.size);
  return n >= 2 && [...x].filter((w) => y.has(w)).length / n >= 0.6;
}

export function dedupeFollowUps(followUps) {
  const out = [];
  for (const u of followUps) {
    const same = out.find((o) => (o.ticket ?? null) === (u.ticket ?? null) && sameProblem(o.title, u.title));
    if (same) same.also = [...(same.also ?? []), u.title, ...(u.also ?? [])];
    else out.push({ ...u });
  }
  return out;
}

// One line each: the list is read back line by line.
const ALSO = '(also raised as: ';
const alsoRaised = (also) => (also?.length ? ` ${ALSO}${also.join('; ')})` : '');
export const followUpLine = (u) => `- ${u.ticket ? `${u.ticket}: ` : ''}${u.title}${u.reason ? ` (${u.reason})` : ''}${alsoRaised(u.also)}`.replace(/\s+/g, ' ');

// How a line says which of the PR check's findings it is.
const PR_CHECK_SAYS = 'PR check before this PR';
const ITS_ASIDE = new RegExp(`${PR_CHECK_SAYS} (ASIDE-[0-9A-F]{8})\\b`);

// The follow-ups a PR check's judge named (findings dismissed as real but pre-existing or out of scope), once each.
export function prCheckFollowUps(prcs) {
  const seen = new Map();
  for (const prc of prcs) for (const u of prc?.followUps ?? []) if (!seen.has(u.id ?? u.title)) seen.set(u.id ?? u.title, { title: u.title, reason: `${PR_CHECK_SAYS}${u.id ? ` ${u.id}` : ''}${u.reason ? `: ${u.reason}` : ''}` });
  // Minor findings a fix-mode check left open (it stops at majors) are follow-ups too.
  for (const prc of prcs) for (const f of prc?.openFindings ?? []) if (f.severity === 'minor' && !seen.has(f.id)) seen.set(f.id, { title: f.title, reason: `${PR_CHECK_SAYS} ${f.id}, ${f.lens}, minor: not fixed in this PR` });
  // What the fixer said it could not fix (council C4: its notes did not reach the board), unless a later round fixed it.
  for (const prc of prcs) {
    const resolved = new Set((prc?.resolvedFindings ?? []).map((f) => f.id));
    for (const n of prc?.fixerNotes ?? []) if (!resolved.has(n.id) && !seen.has(n.id)) seen.set(n.id, { title: n.title ?? n.id, reason: `PR check ${n.id}: the fixer did not fix it: ${n.reason}` });
  }
  return [...seen.values()];
}

// The two lists of the PR body, each in markers, so a later check of the run can write them again.
const marked = (id, section) => `\n<!-- ${id}:start -->\n${section}\n<!-- ${id}:end -->\n`;
const HAND = 'check-by-hand';
const LATER = 'follow-ups';
const markersOf = (id) => [`<!-- ${id}:start -->`, `<!-- ${id}:end -->`];
// What no agent could check, for the person who reviews or tests the change.
const handBlock = (lines) => `## Check by hand\n\n${HAND_CHECKS_INTRO}\n\n${lines.join('\n')}`;
const laterBlock = (lines) => `## Follow-ups (not in this PR)\n\n${lines.join('\n')}`;
const UNDONE = '- [ ] ';

// The checks by hand, each once: `lines` as a body has them, and the `checks` no line has yet. Undone ones that say the
// same are one line, which keeps every wording: a check that only sounds like another is still there to be read. Any other
// line (one a person ticked, or wrote) stays as it is and takes in no check.
function handLines(lines, checks) {
  const parse = (line) => {
    const [title, also] = line.slice(UNDONE.length).split(` ${ALSO}`);
    return { title, ...(also ? { also: [also.slice(0, -1)] } : {}) };
  };
  const has = (line, check) => {
    const { title, also = [] } = parse(line);
    return title === check || also.some((a) => `; ${a}; `.includes(`; ${check}; `));
  };
  const fresh = checks.map((c) => c.replace(/\s+/g, ' ').trim()).filter((c) => !lines.some((l) => has(l, c)));
  const all = [...lines, ...fresh.map((c) => UNDONE + c)];
  const joined = new Map(dedupeFollowUps(all.filter((l) => l.startsWith(UNDONE)).map(parse)).map((c) => [c.title, UNDONE + c.title + alsoRaised(c.also)]));
  return all.flatMap((line) => {
    if (!line.startsWith(UNDONE)) return [line];
    const { title } = parse(line);
    const once = joined.get(title);
    joined.delete(title);
    return once ? [once] : [];
  });
}

// What the implementer, the reviewers and the PR check left out of this PR on purpose.
export const followUpsSection = (followUps) => (followUps.length ? marked(LATER, laterBlock(dedupeFollowUps(followUps).map(followUpLine))) : '');

// The body with both lists brought up to the council records of `keys`: every delivery and every check of an open PR
// writes them here. A line already there stays as it is (a person may
// have ticked it, another machine's records may hold it), but for a problem these records know was set aside: its ruling may
// have changed since. `own`: writers' follow-ups to add.
export function refreshLeftToPeople(config, given, keys, own = []) {
  // A person who edits a body in a browser can leave Windows line endings in it.
  const body = String(given ?? '').replace(/\r\n/g, '\n');
  const left = leftToPeople(config, keys);
  const linesOf = (list) => list.split('\n').filter(Boolean);
  // By its id, or by its title where dedupeFollowUps merged it into another line.
  const oneLine = (t) => String(t).replace(/\s+/g, ' ').trim();
  const names = (line, u) => (u.id ? new RegExp(`${PR_CHECK_SAYS} ${escapeRe(u.id)}\\b`).test(line) || line.split(ALSO)[1]?.includes(oneLine(u.title)) : line.includes(oneLine(u.title)));
  const hand = handLines(linesOf(handChecksFromPrBody(body)), left.handChecks);
  const later = linesOf(followUpsFromPrBody(body)).filter((line) => !left.known.has(ITS_ASIDE.exec(line)?.[1]));
  later.push(...own.filter((u) => !later.some((line) => line.includes(oneLine(u.title)))).map(followUpLine));
  later.push(...prCheckFollowUps([{ followUps: left.followUps.filter((u) => !later.some((line) => names(line, u))) }]).map(followUpLine));
  const next = withMarkedSection(body, hand.length ? handBlock(hand) : '', markersOf(HAND));
  const [start] = markersOf(LATER);
  return withMarkedSection(next.includes(start) ? next : withoutFollowUps(next), later.length ? laterBlock(later) : '', markersOf(LATER)).replace(/\n$/, '');
}

// The checks by hand a PR lists, or will list when it opens, as its body writes them.
export const listedHandChecks = (config, body, keys) => handChecksFromPrBody(refreshLeftToPeople(config, body, keys));
