// The PR body once a ticket waits for a person (council C7): #119's body still said "done … PASS 10/10" and listed the
// owner question as a follow-up after the check ended QUESTION. The body states the decision first, the stories table
// shows each ticket's current outcome (and PR check verdict), and follow-ups that became questions are removed.
import { escapeRe } from '../../pipeline/lib/util.mjs';
import { isCommentFinding } from '../../implement/lib/bot-comments.mjs';

const START = '<!-- pipeline-decision:start -->';
const END = '<!-- pipeline-decision:end -->';

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const BLOCK = new RegExp(`${escapeRe(START)}[\\s\\S]*?${escapeRe(END)}\\n*`);
// Whether a body asks for a decision, and for the one with this reason when one is given.
export const hasDecision = (body, reason = '') => oneLine(BLOCK.exec(String(body ?? ''))?.[0]).includes(oneLine(reason) || START);

const withoutBlock = (body) => String(body ?? '').replace(/\r\n/g, '\n').replace(BLOCK, '');

// The lines of a body with the stories table's cells of the tickets `keys` set: { <column heading>: <text> }.
function withCells(lines, keys, cells) {
  const header = lines.findIndex((l) => /^\|.*\bOutcome\b.*\|/.test(l));
  if (header < 0) return lines;
  const columns = lines[header].split('|').map((c) => c.trim());
  const end = lines.findIndex((l, i) => i > header && !l.startsWith('|'));
  return lines.map((line, i) => {
    if (i < header + 2 || (end >= 0 && i >= end)) return line;
    const row = line.split('|');
    const first = String(row[1] ?? '').trim();
    if (!keys.some((k) => new RegExp(`^${escapeRe(k)}\\b`).test(first))) return line;
    for (const [name, text] of Object.entries(cells)) if (text && columns.indexOf(name) > 0) row[columns.indexOf(name)] = ` ${text} `;
    return row.join('|');
  });
}

// `issues`: the numbers of the tickets that have the options, or null when the ticket could not be told.
export function withDecision(body, { keys = [], outcome, reason, issues = [], prCheck = null, dropIds = [] }) {
  const block = [START, `> **Needs a person's decision: not delivered.** ${keys.join(', ')}: ${oneLine(reason ?? outcome)}.${issues ? ` The options are on the ticket${issues.length ? ` (${issues.map((n) => `#${n}`).join(', ')})` : ''}.` : ''} Do not merge until a person decides.`, END, ''].join('\n');
  const lines = withCells(withoutBlock(body).split('\n'), keys, { Outcome: outcome, 'PR check': prCheck });
  const kept = lines.filter((l) => !(dropIds.length && /^\s*[-*] /.test(l) && dropIds.some((id) => new RegExp(`\\(PR check (?:before this PR )?${escapeRe(id)}[:,]`).test(l))));
  return `${block}\n${kept.join('\n').replace(/^\n+/, '')}`;
}

// The body of a PR that was delivered after all.
export const withoutDecision = (body, keys) => withCells(withoutBlock(body).split('\n'), keys, { Outcome: 'done' }).join('\n').replace(/^\n+/, '');

// The verdict the PR body states, refreshed from the latest check of an open PR (council C8 audit: #137's body said
// "PASS 10/10" after a later re-check ended ACCEPTED 9/10). The stories table's "PR check" column for the checked
// tickets and a single ticket's "- PR check (…): VERDICT n/10" line (with its open-findings sub-list) are rewritten.
export function withCheckVerdict(body, { keys = [], verdict, score, openFindings = [], when = null, head = null }) {
  const label = `${verdict} ${score}/10`;
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  const header = lines.findIndex((l) => /^\|.*\bPR check\b.*\|/.test(l));
  if (header >= 0) {
    const cols = lines[header].split('|').map((c) => c.trim());
    const col = cols.indexOf('PR check');
    for (let i = header + 2; i < lines.length && lines[i].startsWith('|'); i++) {
      const cells = lines[i].split('|');
      if (col > 0 && keys.some((k) => String(cells[1] ?? '').trim().startsWith(k))) {
        cells[col] = ` ${label} `;
        lines[i] = cells.join('|');
      }
    }
  }
  const at = lines.findIndex((l) => /^- PR check( \(.*\))?: /.test(l));
  if (at >= 0) {
    let end = at + 1;
    while (end < lines.length && /^ {2,}- /.test(lines[end])) end++;
    const open = openFindings.map((f) => `  - ${f.severity ?? ''} ${f.lens ? `[${f.lens}] ` : ''}${f.title ?? f.id}`);
    lines.splice(at, end - at, `- PR check (latest full check of this PR${when ? `, ${when}` : ''}${head ? `, head ${String(head).slice(0, 7)}` : ''}): ${label}${open.length ? ', open findings:' : ''}`, ...open);
  }
  return lines.join('\n');
}

// A check scoped to a CI fix (it judged only the fix for failing or retried CI checks) never replaces the full check's
// verdict, and the full check's open findings stay open (council C9: #196 read "PASS 10/10" from the narrow check while
// the full check's ACCEPTED 9/10 and a style finding still in the code were listed as follow-ups). It gets a line of
// its own under the full check's, saying what it covered; the "whole test projects" line points at the CI fix.
const SCOPED = /^- Check after the (CI )?fixing round /;
export function withScopedCheck(body, { verdict, score, ids = [], when = null, head = null }) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n').filter((l) => !SCOPED.test(l));
  const line = `- Check after the fixing round (${[when, head ? `head ${String(head).slice(0, 7)}` : null].filter(Boolean).join(', ')}): ${verdict} ${score}/10 on the fix for ${ids.join(', ') || 'the failing CI checks'} only. It does not replace the full check above: the full check's verdict and open findings stand until a full check clears them.`;
  let at = lines.findIndex((l) => /^- PR check( \(.*\))?: /.test(l));
  if (at >= 0) {
    at += 1;
    while (at < lines.length && /^ {2,}- /.test(lines[at])) at++;
    lines.splice(at, 0, line);
  } else lines.unshift(line, '');
  // A round for a named bot's comments follows a green CI: nothing failed after that line was written.
  const whole = ids.some((id) => isCommentFinding({ id })) ? -1 : lines.findIndex((l) => /^- Whole test projects run before this PR/.test(l) && !/CI then failed/.test(l));
  if (whole >= 0) lines[whole] = `${lines[whole].replace(/:$/, '')} (CI then failed on the PR; see "Changed by the PR check"):`;
  return lines.join('\n');
}
