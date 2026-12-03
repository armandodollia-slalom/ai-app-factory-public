// The rule items of an owner review, and what the owner's answers do to the rule store: one place for both reviews that
// carry rules, the story review (GEN-28, story/lib/review.mjs) and the rules review of the codebase pass (GEN-23,
// kind `rules-review`, below). Each item is answered Approve, Change (with a `Qn:` reply: the owner's own words) or
// Reject, through the board's question comment and `board resolve-check`.
import fs from 'node:fs';
import { renderReviewComment } from '../../board/lib/escalation.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { NOT_SUPPORTED } from './approach.mjs';
import { approveFormal, readBackText, readPending, textHash } from './formalise.mjs';
import { adapterDir, findRule, historyEntry, pendingDir, readLock, readRejected, ruleFile, writeLock, writeRejected, writeRule } from './store.mjs';
import { approvalRecord } from './approval.mjs';
import { adapterHash } from './closure.mjs';

export const RULES_REVIEW = 'rules-review';
// The action of a review item that asks the owner to approve a version of a rule's adapter (adapter.mjs).
export const ADAPTER_ITEM = 'adapter-version';
export const APPROVE = 'A';
export const CHANGE = 'B';
export const REJECT = 'C';
// An item's fixed answers.
export const ITEM_OPTIONS = [
  { id: APPROVE, text: 'Approve' },
  { id: CHANGE, text: 'Change', reply: true },
  { id: REJECT, text: 'Reject' },
];
// The warning every proposal read from the code carries.
export const READ_FROM_CODE = 'A rule read from the current code describes what the code does, not what it should do: a bug in the code becomes a wrong rule unless you catch it.';

const PROOF_TEXT = {
  proved: () => "proved: the checker accepted a proof that the behaviour, as modelled, keeps the rule",
  refuted: (p) => `refuted: the checker accepted a counterexample. ${p.counterexample}`,
  open: (p) => `open: ${p.reason ?? p.goal ?? 'no proof within the round limit'}`,
};

// One rule item's body: its plain words (old and new for a change), the formal statement's read-back with its added
// assumptions, and the proof result, or why the rule is reviewed in plain words only.
export function ruleBody(item) {
  const words = item.action === 'change' ? [`Now: ${item.oldText}`, '', `Proposed: ${item.text}`] : [item.text];
  const formal = item.supported === false ? [`Reviewed in plain words only: ${item.note ?? NOT_SUPPORTED}.`] : item.formal?.status === 'invalid' ? [`No formal statement: the formaliser's draft failed the harness's check (${item.formal.problems.join('; ')}).`] : item.pending ? [readBackText(item.pending), '', `Proof: ${PROOF_TEXT[item.proof?.status ?? 'open'](item.proof ?? {})}`] : [];
  return [...words, ...(formal.length ? ['', ...formal] : [])].join('\n');
}

// The version of a rule item the owner reviews, carried in the review's marker: the hash of its words, of its pending
// formal statement and of the check locked with it (a native kernel's; SOL-03, round 2), null when the review showed
// none. An approval applies to exactly that version.
export const reviewedVersion = (item) => ({ textHash: textHash({ text: item.text }), hash: item.pending?.hash ?? null, adapterHash: item.pending?.adapterHash ?? null });

// Why an approved item cannot be applied as it was reviewed, or null: its words, or the formal statement waiting for
// approval, are not the ones in the review (a later draft needs its own review). `formal: false`: the owner answered
// with their own words, which are approved as they are; the statement is redone.
export function reviewedProblem(config, item, { formal = true } = {}) {
  const rule = findRule(config, item.id);
  if (!rule) return `${item.id} is not in this checkout's rule store; apply the review where it was proposed`;
  if (!formal) return null;
  if (!item.textHash || textHash({ text: item.action === 'change' ? item.text : rule.text }) !== item.textHash) return `${item.id}: its words are not the ones reviewed`;
  return pendingProblem(readPending(config, item.id), item);
}

// Why the formal statement waiting (`pending`), or the check waiting with it, is not the one the item reviewed, or null.
function pendingProblem(pending, item) {
  const short = (h) => h?.slice(0, 12) ?? 'none';
  if ((pending?.hash ?? null) !== (item.hash ?? null)) return `${item.id}: the formal statement waiting (${short(pending?.hash)}) is not the one reviewed (${short(item.hash)})`;
  return !item.hash || (pending.adapterHash ?? null) === (item.adapterHash ?? null) ? null : `${item.id}: the check waiting with its statement (${short(pending.adapterHash)}) is not the one reviewed (${short(item.adapterHash)})`;
}

// The approval record of the rules a review approved or reworded (approval.mjs), from the store as it now is: each
// rule's words, and its lock entry's hashes and version when this review wrote it (else the lock's version its words
// were approved at).
// `items`: the review's items, whose council verdict (an adapter's) the record carries.
export function recordOf(config, ids, { by, issue, items = [] }) {
  const lock = readLock(config);
  const council = (id) => items.find((i) => i.id === id && i.council)?.council;
  const rules = ids.map((id) => findRule(config, id)).filter(Boolean).map((rule) => ({ id: rule.id, textHash: textHash(rule), ...(lock[rule.id]?.review === issue ? lock[rule.id] : { hash: null, adapterHash: null, version: lock[rule.id]?.version ?? 0 }), ...(council(rule.id) ? { council: council(rule.id) } : {}) }));
  return rules.length ? approvalRecord(rules, by) : null;
}

// An approved rule item: a new rule approved with the owner and the date, a changed one with its new words as a new
// version; the pending formal statement the owner reviewed locked (GEN-24's approval record), unless the owner changed
// the words it states (`formal: false`: the statement is redone first). Nothing changes when the item is not the
// version reviewed. Returns what it could not do, or null.
export function approveRule(config, item, { by, at, ref, issue = null, formal = true }) {
  const problem = reviewedProblem(config, item, { formal });
  if (problem) return problem;
  const rule = findRule(config, item.id);
  if (item.action === 'new') Object.assign(rule.data, { status: 'approved', approvedBy: by, approvedAt: at.slice(0, 10) });
  if (item.action === 'change') rule.text = item.text;
  if (item.action !== 'keep') rule.data.history = [...rule.data.history, historyEntry(by, `${item.action === 'new' ? 'approved' : 'approved a new version of the words'} in the review of ${ref}`, at.slice(0, 10))];
  if (item.action !== 'keep' && issue) rule.data.review = issue;
  writeRule(config, rule);
  if (formal && item.hash) approveFormal(config, item.id, { by, at: at.slice(0, 10), hash: item.hash, adapterHash: item.adapterHash ?? null, review: issue });
  return null;
}

// The owner's approval of an adapter item (adapter.mjs adapterReview): the adapter in the store must be the one reviewed,
// under the statement reviewed; its hash goes into the rule's lock entry as its next version (every lock change is one:
// an approval names the version it brings, so an older one cannot come back, council round 4, SOL-17), with the review.
// Returns why it cannot be applied, or null.
export function approveAdapter(config, item, { issue }) {
  const lock = readLock(config);
  const entry = lock[item.id];
  const now = adapterHash(adapterDir(config, item.id))?.hash ?? null;
  if (!item.council?.passed) return `${item.id}: the adapter in the review has no passing verdict of test automation's council (only an adapter writeAdapter wrote and its council passed is locked)`;
  if (!entry || entry.hash !== item.hash) return `${item.id}: its formal statement changed since the adapter's review`;
  if (now !== item.adapterHash) return `${item.id}: the adapter in the store (${now?.slice(0, 12) ?? 'none'}) is not the one reviewed (${String(item.adapterHash).slice(0, 12)})`;
  lock[item.id] = { ...entry, version: (entry.version ?? 0) + 1, adapterHash: now, review: issue };
  writeLock(config, lock);
  return null;
}

// Proposals the owner rejected go to the rejected record, so no step proposes them again; their files go.
export function rejectRules(config, ids, { by, at, ref }) {
  const rejected = readRejected(config);
  for (const id of ids) {
    const rule = findRule(config, id);
    if (!rule || rule.data.status !== 'proposed') continue;
    rejected.push({ id, title: rule.data.title, text: rule.text, area: rule.data.area, by, at, source: { kind: rule.data.source?.kind, ref } });
    fs.rmSync(ruleFile(config, id), { force: true });
    fs.rmSync(pendingDir(config, id), { recursive: true, force: true });
  }
  writeRejected(config, rejected);
}

// A rule answered Change: the owner's reply is its new words, a new version in its history with the owner as its
// approver; its formal statement no longer matches the words, so the formalising step redoes it (GEN-24) and the
// approved statement stays locked until the owner approves the new one.
export function changeRule(config, id, words, { by, at, ref, issue = null }) {
  const rule = findRule(config, id);
  if (!rule) return;
  rule.text = words;
  if (issue) rule.data.review = issue;
  rule.data.history = [...rule.data.history, historyEntry(by, `new words in the review of ${ref}: its formal statement is redone`, at.slice(0, 10))];
  writeRule(config, rule);
}

// A review whose rules are not in the store it is applied to (persist.mjs: the base branch with the proposals the stage
// published, or this checkout's): nothing is applied, the review stays open, and it says so. Null when every rule is
// there.
export function notHere(config, marker) {
  const missing = (marker.rules ?? []).filter((r) => !findRule(config, r.id)).map((r) => r.id);
  if (!missing.length) return null;
  return { outcome: 'not-applied', note: `${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} neither on the base branch nor in the proposals the review names${marker.store ? ` (${marker.store.branch})` : ''}, so nothing was recorded or changed; the review stays open.` };
}

// ---- the rules review of the codebase pass (GEN-23) -------------------------------------------------------------------

const place = (list) => (list?.length ? list.map((w) => `\`${w}\``).join(', ') : 'none');
// A proposal's evidence: the code that enforces it, the tests that check it, and each disagreement with both places.
function evidenceText(p) {
  const lines = [`Enforced by: ${place(p.evidence?.code)}. Checked by: ${place(p.evidence?.tests)}.`];
  for (const d of p.disagreements ?? []) lines.push(`**${d.kind === 'tests-disagree' ? 'The code and its tests disagree' : 'Enforced in one place but not another'}**: ${place(d.where)}. ${d.detail ?? ''}`.trim());
  return lines.join('\n\n');
}

// The review comment: the areas and why each is important, then one item per proposed rule with its evidence, the
// read-from-code warning, and its read-back and proof result where the stack has a kernel.
export function rulesReviewComment({ ref, areas, items, proposals, searches = 0, store = null }) {
  const questions = items.map((item, i) => ({ id: `Q${i + 1}`, title: `${item.id} (${item.action === 'change' ? 'change' : 'proposed'}): ${item.title}`, context: READ_FROM_CODE, body: [ruleBody(item), '', evidenceText(proposals.find((p) => p.title === item.title) ?? {})].join('\n'), options: ITEM_OPTIONS, fixed: true }));
  const intro = ['The codebase pass proposes rules for the important parts of the code. Approve, change (your words) or reject each one.', '', READ_FROM_CODE, '', '**Important areas**', '', ...areas.map((a) => `- \`${a.path}\`: ${a.why}`), '', `Found with ${searches} graphify and language-server search(es).`];
  return renderReviewComment({ key: ref, kind: RULES_REVIEW, intro, questions, extra: { rules: items.map((item, i) => ({ q: `Q${i + 1}`, id: item.id, action: item.action ?? 'new', ...(item.action === 'change' ? { text: item.text } : {}), ...reviewedVersion(item) })), ...(store ? { store } : {}) } });
}

// One item of a rules review and its answer `a`, recorded in `done` (approved, stale, held). An adapter is approved or
// not: Change and Reject leave it unlocked (the rule stays unproved). A rejected rule is left to rejectRules.
function applyRuleItem(store, item, a, { by, at, ref, issue, done }) {
  if (item.action === ADAPTER_ITEM) {
    const problem = a?.choice === APPROVE ? approveAdapter(store, item, { issue }) : `${item.id}'s adapter was not approved`;
    (problem ? done.held : done.approved).push(problem ?? item.id);
    return;
  }
  if (a?.choice === REJECT) return;
  const stale = reviewedProblem(store, item, { formal: a?.choice !== CHANGE });
  if (stale) return void done.stale.push(stale);
  if (a?.choice === CHANGE) changeRule(store, item.id, a.reply, { by, at, ref, issue });
  approveRule(store, item, { by, at, ref, issue, formal: a?.choice !== CHANGE });
  done.approved.push(item.id);
}

// `board resolve-check` on a rules review whose answers are complete: each rule approved, approved in the owner's
// words, or rejected, in the store it is given (`store`: persist.mjs applies it on the base branch); the review issue
// is closed once that is committed (`after`). Returns { outcome, note, record, after }.
export function applyRulesReview(config, { issue, marker, answers, by, at, store = config }) {
  const away = notHere(store, marker);
  if (away) return away;
  const ref = `#${issue.number}`;
  const choice = (q) => answers.find((a) => a.id === q);
  const done = { approved: [], rejected: [], stale: [], held: [] };
  for (const item of marker.rules ?? []) applyRuleItem(store, item, choice(item.q), { by, at, ref, issue: issue.number, done });
  done.rejected = (marker.rules ?? []).filter((item) => item.action !== ADAPTER_ITEM && choice(item.q)?.choice === REJECT).map((item) => item.id);
  rejectRules(store, done.rejected, { by, at, ref });
  const after = () => trackerFor(config).tickets.update(issue.number, { state: 'closed' });
  return { outcome: 'approved', record: recordOf(store, done.approved, { by, issue: issue.number, items: marker.rules ?? [] }), after, note: `approved ${done.approved.join(', ') || 'none'}; rejected ${done.rejected.join(', ') || 'none'} (recorded, never proposed again).${done.stale.length ? ` Not approved, changed since the review (still proposed, reviewed again): ${done.stale.join('; ')}.` : ''}${done.held.length ? ` Not locked: ${done.held.join('; ')}.` : ''} The review is closed.` };
}
