// The lists a PR body leaves to people, as the ticket's comment and a later check of the run read them back.

const FOLLOW_UPS = 'Follow-ups (not in this PR)';
// What stands above the checks by hand, in the PR and on the ticket.
export const HAND_CHECKS_INTRO = 'The factory could not check these. A line can hold more than one check: tick it when all of them are done.';

// Where a heading's section and the list in it are: { lines, at, from, to } (the list is lines from..to), or null.
function listAt(body, heading) {
  const lines = String(body ?? '').split('\n');
  const at = lines.findIndex((l) => l.startsWith(`## ${heading}`));
  if (at < 0) return null;
  const isItem = (l, started) => /^\s*[-*] /.test(l) || (started && /^\s{2,}\S/.test(l));
  let from = at + 1;
  while (from < lines.length && !/^## /.test(lines[from]) && !isItem(lines[from], false)) from += 1;
  let to = from;
  while (to < lines.length && isItem(lines[to], to > from)) to += 1;
  return { lines, at, from, to };
}
const listUnder = (body, heading) => {
  const s = listAt(body, heading);
  return s ? s.lines.slice(s.from, s.to).join('\n').trim() : '';
};
export const followUpsFromPrBody = (body) => listUnder(body, FOLLOW_UPS);
export const handChecksFromPrBody = (body) => listUnder(body, 'Check by hand');

// The body without its follow-ups section, for the one that replaces it: a PR opened by an earlier version has it without
// the markers that later ones are replaced by.
export function withoutFollowUps(body) {
  const s = listAt(body, FOLLOW_UPS);
  if (!s || s.from === s.to) return body;
  return [...s.lines.slice(0, s.at), ...s.lines.slice(s.to)].join('\n').replace(/\n{3,}/g, '\n\n');
}
