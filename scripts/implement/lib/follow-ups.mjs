// What a PR body leaves to people (single ticket and epic): the checks by hand and the follow-ups.
import { HAND_CHECKS_INTRO, followUpsFromPrBody, handChecksFromPrBody, withoutFollowUps } from '../../board/lib/pr-lists.mjs';
import { findIssue } from '../../board/lib/board.mjs';
import { amend, parseMarker } from '../../board/lib/own-comments.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { leftToPeople } from '../../pipeline/lib/set-aside.mjs';
import { escapeRe, log, sha, withMarkedSection } from '../../pipeline/lib/util.mjs';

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

// How a line says which finding it is: the PR check's, or one a worth-it checkpoint put off.
const PR_CHECK_SAYS = 'PR check before this PR';
const CHECKPOINT_SAYS = 'worth-it checkpoint';
const saysId = (id) => `${/^LATER-/.test(id) ? CHECKPOINT_SAYS : PR_CHECK_SAYS} ${id}`;
const ITS_RECORD = new RegExp(`(?:${PR_CHECK_SAYS}|${CHECKPOINT_SAYS}) ((?:ASIDE|LATER)-[0-9A-F]{8})\\b`);

// The follow-ups a PR check's judge named (findings dismissed as real but pre-existing or out of scope), once each.
export function prCheckFollowUps(prcs) {
  const seen = new Map();
  for (const prc of prcs) for (const u of prc?.followUps ?? []) if (!seen.has(u.id ?? u.title)) seen.set(u.id ?? u.title, { title: u.title, reason: `${u.id ? saysId(String(u.id)) : PR_CHECK_SAYS}${u.reason ? `: ${u.reason}` : ''}` });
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

const parsed = (line) => {
  const [title, also] = line.slice(UNDONE.length).split(` ${ALSO}`);
  return { title, ...(also ? { also: [also.slice(0, -1)] } : {}) };
};
const hasWording = (also, text) => `; ${also}; `.includes(`; ${text}; `);
const covers = (line, text) => {
  const { title, also = [] } = parsed(line.split('\n')[0]);
  return title === text || also.some((a) => hasWording(a, text));
};
// The wordings of an undone line that is the factory's own, every one of them in its records; null for any other line (one
// a person ticked, wrote or changed).
function wordingsOf(line, { handChecks, corrections }) {
  if (!line.startsWith(UNDONE)) return null;
  const texts = new Set([...handChecks, ...corrections.keys(), ...corrections.values()].filter(Boolean));
  const { title, also: [also = ''] = [] } = parsed(line);
  const others = [...texts].filter((text) => text !== title && hasWording(also, text));
  return texts.has(title) && others.join('; ').length === also.length ? [title, ...others] : null;
}

// What a check by hand reads now, as the judge ruled: the shorter text, or null when nothing is left of it.
const textNow = (text, { corrections }) => {
  for (const seen = new Set(); corrections.has(text) && !seen.has(text); text = corrections.get(text)) seen.add(text);
  return text;
};
const allNow = (texts, left) => [...new Set(texts.map((text) => textNow(text, left)).filter(Boolean))];
const isCorrected = (line, left) => Boolean(wordingsOf(line, left)?.some((text) => left.corrections.has(text)));
// The checks no line of `given` has, as they read now.
const missingFrom = (given, left) => allNow(left.handChecks.filter((c) => !given.some((l) => covers(l, c))), left).filter((c) => !given.some((l) => covers(l, c)));

// The checks by hand, each once: `given` as a body has them, corrected as the judge ruled (`left`: leftToPeople), and the
// checks no line has yet. The factory's undone ones that say the same are one line, which keeps every wording: a check that
// only sounds like another is still there to be read. Any other line (one a person ticked, wrote or changed) stays as it is
// and takes in no check.
function handLines(given, left) {
  const lines = given.flatMap((line) => {
    if (!isCorrected(line, left)) return [line];
    const [title, ...also] = allNow(wordingsOf(line, left), left);
    return title ? [UNDONE + title + alsoRaised(also)] : [];
  });
  const all = [...lines, ...missingFrom(given, left).filter((c) => !lines.some((l) => covers(l, c))).map((c) => UNDONE + c)];
  const isOwn = (line) => Boolean(wordingsOf(line, left));
  const joined = new Map(dedupeFollowUps([...new Set(all.filter(isOwn))].map(parsed)).map((c) => [c.title, UNDONE + c.title + alsoRaised(c.also)]));
  return all.flatMap((line) => {
    if (!isOwn(line)) return [line];
    const { title } = parsed(line);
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
  const names = (line, u) => (u.id ? new RegExp(`${escapeRe(saysId(String(u.id)))}\\b`).test(line) || line.split(ALSO)[1]?.includes(oneLine(u.title)) : line.includes(oneLine(u.title)));
  const hand = handLines(linesOf(handChecksFromPrBody(body)), left);
  const later = linesOf(followUpsFromPrBody(body)).filter((line) => !left.known.has(ITS_RECORD.exec(line)?.[1]));
  later.push(...own.filter((u) => !later.some((line) => line.includes(oneLine(u.title)))).map(followUpLine));
  later.push(...dedupeFollowUps(prCheckFollowUps([{ followUps: left.followUps.filter((u) => !later.some((line) => names(line, u))) }])).map(followUpLine));
  const next = withMarkedSection(body, hand.length ? handBlock(hand) : '', markersOf(HAND));
  const [start] = markersOf(LATER);
  return withMarkedSection(next.includes(start) ? next : withoutFollowUps(next), later.length ? laterBlock(later) : '', markersOf(LATER)).replace(/\n$/, '');
}

// The checks by hand a PR lists, or will list when it opens, as its body writes them.
export const listedHandChecks = (config, body, keys) => handChecksFromPrBody(refreshLeftToPeople(config, body, keys));
// The factory's own undone lines among them, for the judge to rule on: [{ id, check, was: its wordings }].
export function ownHandChecks(config, body, keys) {
  const left = leftToPeople(config, keys);
  return listedHandChecks(config, body, keys).split('\n').flatMap((line) => {
    const was = wordingsOf(line, left);
    return was ? [{ id: `HAND-${sha(line, 8).toUpperCase()}`, check: line.slice(UNDONE.length), was }] : [];
  });
}

// A ticket's ready-for-review comment with its copy of the checks by hand corrected the same way: what a person ticked or
// wrote there stays, and a comment with nothing to correct is not touched. Some trackers give their lists back with `*`.
export function correctedNote(note, left) {
  const lines = note.replace(/\r\n/g, '\n').split('\n');
  const next = (re, from) => ((i) => (i < 0 ? lines.length : i))(lines.findIndex((l, i) => i >= from && re.test(l)));
  const at = lines.indexOf('### Check by hand');
  const from = at < 0 ? next(/^(### Follow-ups|<!-- )/, 0) : at + 1;
  const to = at < 0 ? from : next(/^(### |<!-- )/, from);
  const [above, checks, below] = [at < 0 ? ['', HAND_CHECKS_INTRO, ''] : [], [], at < 0 ? [''] : []];
  for (const line of lines.slice(from, to)) {
    if (/^[*-] /.test(line)) checks.push(line.replace(/^\*/, '-'));
    // What is indented below a check is a person's, and belongs to it.
    else if (checks.length && !below.length && /^\s+\S/.test(line)) checks.push(`${checks.pop()}\n${line}`);
    else (checks.length ? below : above).push(line);
  }
  if (!checks.some((c) => isCorrected(c, left)) && !missingFrom(checks, left).length) return note;
  const bullet = lines.slice(from, to).some((l) => l.startsWith('* ')) ? '*' : '-';
  const now = handLines(checks, left).map((c) => bullet + c.slice(1));
  const said = [...above, ...below].some((l) => l.trim() && !l.startsWith('The factory could not check these.'));
  return [...lines.slice(0, at < 0 ? from : at), ...(now.length || said ? ['### Check by hand', ...above, ...now, ...below] : []), ...lines.slice(to)].join('\n');
}
// Whether a comment's list has an undone check the factory wrote.
const hasOwnCheck = (note, left) => note.split('\n').some((line) => wordingsOf(line.replace(/^\*/, '-'), left));

// Edits it in place on the tracker, for each ticket of a PR: the factory's own comment, by its marker. Where the ticket is
// in a status that belongs to people, only a list that has the factory's checks is corrected (`was`: editComment).
export function correctTicketNotes(config, keys) {
  for (const key of keys) {
    try {
      const issue = findIssue(config, key);
      const { tickets } = trackerFor(config);
      const note = issue && tickets.comments(issue.number).findLast((c) => parseMarker(c.body) && /^## (?:Ready for review|Merged)$/m.test(c.body));
      const left = leftToPeople(config, keys);
      const body = note?.id ? correctedNote(note.body, left) : null;
      if (body == null || body === note.body) continue;
      amend({ config, key, number: issue.number }, note, body, hasOwnCheck(note.body, left) ? { was: note.body } : {});
      log(`${key}: the ticket's checks by hand are corrected`);
    } catch (error) {
      log(`${key}: the ticket's checks by hand were not corrected (${String(error.message).split('\n')[0]})`);
    }
  }
}
