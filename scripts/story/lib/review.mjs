// The story review (GEN-28): the one comment that asks the owner everything about a story the council drafted, at the
// end of the storyWriting stage, through the board's own question comment (escalation.mjs renderReviewComment: the
// questions, the Resolved checkbox, the marker with kind `story-review`, `board resolve-check`, `## Decisions`), and
// what the answers do once `resolve-check` accepts them:
//   - everything approved: the story is published to the issue body, its rules become approved with the owner and the
//     date, their formal statements are locked (GEN-24's approval record), and the card moves from Backlog to Ready;
//   - any Change, or a rule rejected while the story is approved: the answers are binding decisions for the next round
//     (`factory story write <KEY>`, or `implement requeue`), and each Change is a lower-weight miss of the council;
//   - the story rejected: the issue is closed as not planned and its proposed rules are recorded as rejected.
import { parseBody, sha256 } from '../../board/lib/ticket-format.mjs';
import { fence } from '../../pipeline/lib/util.mjs';
import { STORY_FOOTER } from '../../board/lib/migrate.mjs';
import { keepDecisions, renderReviewComment } from '../../board/lib/escalation.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { moveStory } from '../../board/lib/board.mjs';
import { recordMisses } from '../../pipeline/lib/findings.mjs';
import { COUNCIL_STAGES } from '../../pipeline/lib/council-config.mjs';
import { APPROVE, CHANGE, ITEM_OPTIONS, REJECT, approveRule, changeRule, notHere, recordOf, rejectRules, reviewedProblem, reviewedVersion, ruleBody } from '../../rules/lib/review.mjs';
import { rulesOn } from '../../rules/lib/enabled.mjs';

export const STORY_REVIEW = 'story-review';
export const STAGE = COUNCIL_STAGES.storyWriting.section;
const DRAFT_BEGIN = '<!-- story-draft:begin -->';
const DRAFT_END = '<!-- story-draft:end -->';

// The council's result for the review's details: score, pass, the seats with their pool entries and lenses, and the
// blocking findings still standing when it did not pass.
function councilDetails(council) {
  const { rounds } = council;
  const seats = council.members.map((m) => `- ${m.name}: ${m.entry ?? 'its own entry'}, lens ${m.lens}`);
  const open = council.passed ? [] : ['', '**Blocking findings still standing**', '', ...council.findings.map((f) => `- ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` ` : ''}${f.text ?? f.issue}`)];
  return [`<details><summary>The council: score ${council.score ?? 'none'}, ${council.passed ? 'passed' : `did not pass within storyWriting.maxCouncilRounds (${rounds} rounds)`}</summary>`, '', ...seats, ...open, '', '</details>'].join('\n');
}

// The review's items and questions, numbered Q1...: the story (unless approved before and unchanged), one per rule,
// then the product questions.
function reviewQuestions({ draft, summary, items, questions, storyApproved }) {
  const out = [];
  if (!storyApproved) out.push({ title: 'The story', context: `What the council changed from the request: ${summary}`, body: [`<details><summary>The story as it will be published</summary>`, '', DRAFT_BEGIN, '', fence(draft, 'markdown'), '', DRAFT_END, '', '</details>'].join('\n'), options: ITEM_OPTIONS, fixed: true, item: { kind: 'story' } });
  for (const item of items) out.push({ title: `${item.id} (${item.action}): ${item.title}`, body: ruleBody(item), options: ITEM_OPTIONS, fixed: true, item: { kind: 'rule', id: item.id, action: item.action, ...(item.action === 'change' ? { text: item.text } : {}), ...reviewedVersion(item) } });
  for (const q of questions) out.push(q);
  return out.map((q, i) => ({ ...q, id: `Q${i + 1}` }));
}

// The review comment of a stage run: `items` the rule items (rules.mjs), `questions` normalised product questions,
// `council` { passed, score, rounds, members, findings }. `carried`: rule entries the owner approved in an earlier round,
// unchanged since (their reviewed version), kept in the marker without a question so the final approval applies them.
// `store`: the commit of the reviewed rules' files (persist.mjs publishProposals), where the answers are applied.
export function storyReviewComment({ key, round, mode = 'draft', draft, summary, items, questions, council, rulesNote = null, approvedBefore = [], storyApproved = false, carried = [], store = null }) {
  const qs = reviewQuestions({ draft, summary, items, questions, storyApproved });
  const intro = [
    `The story council finished **${key}** (review round ${round}): it ${council.passed ? `passed with score ${council.score}` : 'did not pass; its blocking findings are under The council below'}. This is the one review for this round: the story, ${items.length} rule item(s) and ${questions.length} question(s).`,
    ...(rulesNote ? ['', rulesNote] : []),
    ...(approvedBefore.length ? ['', `Approved in an earlier round and unchanged, so not asked again: ${approvedBefore.join(', ')}.`] : []),
  ];
  const extra = { mode, draftSha: sha256(Buffer.from(draft, 'utf8')), story: qs.find((q) => q.item?.kind === 'story')?.id ?? null, rules: [...qs.filter((q) => q.item?.kind === 'rule').map((q) => ({ q: q.id, ...q.item })), ...carried.map((r) => ({ ...r, q: null, carried: true }))], ...(store ? { store } : {}) };
  return renderReviewComment({ key, kind: STORY_REVIEW, round, intro, questions: qs, details: councilDetails(council), extra });
}

// The draft the owner reviewed, from the review comment, checked against the marker's hash.
export function draftOf(body, marker) {
  const b = String(body ?? '');
  const inner = b.slice(b.indexOf(DRAFT_BEGIN) + DRAFT_BEGIN.length, b.indexOf(DRAFT_END));
  const m = /````markdown\n([\s\S]*?)\n````/.exec(inner);
  const draft = m ? `${m[1]}\n` : null;
  return draft && sha256(Buffer.from(draft, 'utf8')) === marker.draftSha ? draft : null;
}

// The outcome of a review's answers: rejected (the story rejected), changed (any Change, or a rule rejected while the
// story is approved), approved.
export function reviewOutcome(marker, answers) {
  const choice = (id) => answers.find((a) => a.id === id)?.choice ?? null;
  if (marker.story && choice(marker.story) === REJECT) return 'rejected';
  const items = [marker.story, ...(marker.rules ?? []).map((r) => r.q)].filter(Boolean);
  return items.some((q) => choice(q) === CHANGE) || (marker.rules ?? []).some((r) => choice(r.q) === REJECT) ? 'changed' : 'approved';
}

// The approved story, published to the issue body between the source markers (the decisions kept).
function publishDraft(config, issue, draft) {
  const tr = trackerFor(config);
  const meta = parseBody(issue.body).meta ?? {};
  const title = /^#\s+(.+)$/m.exec(draft)?.[1]?.trim() ?? issue.title;
  const rendered = tr.format.render({ key: meta.key, type: 'story', title, slug: meta.slug ?? meta.key, source: meta.source ?? null, parent: meta.parent ?? null, blockedBy: meta.blockedBy ?? [] }, draft, { assets: meta.assets, footer: STORY_FOOTER(config) });
  tr.tickets.update(issue.number, { body: keepDecisions(rendered.body, issue.body), meta: rendered.meta, ...(title !== issue.title ? { title } : {}) });
}

// The rules an approved review approves: those answered Approve, and those approved in an earlier round (carried).
const approvedRules = (marker, answers) => (marker.rules ?? []).filter((item) => item.carried || answers.find((a) => a.id === item.q)?.choice === APPROVE);

// The approved review's store changes (each rule approved, the version reviewed locked), then, once they are committed
// (`after`, persist.mjs), the story published and the card moved to Ready. Returns { notes, approved, after }.
function applyApproved(config, { issue, marker, answers, by, at, key, store }) {
  const draft = draftOf(issue.comments.findLast((c) => c.body.includes(DRAFT_BEGIN))?.body, marker);
  const notes = [];
  if (!draft && marker.story) notes.push('the story in the review comment was edited, so it was not published; run `factory story write` again');
  const approved = rulesOn(config) ? approvedRules(marker, answers) : [];
  for (const item of approved) notes.push(approveRule(store, item, { by, at, ref: key, issue: issue.number }));
  const after = () => {
    if (draft) publishDraft(config, issue, draft);
    try {
      moveStory(config, key, 'ready');
    } catch (error) {
      replyNote(config, issue, `the card could not be moved to Ready here (${error.message.split('\n')[0]}); \`board sync\` moves it`);
    }
  };
  return { notes: notes.filter(Boolean), approved: approved.map((i) => i.id), after };
}

const replyNote = (config, issue, text) => trackerFor(config).tickets.comment(issue.number, `Note: ${text}.`);

// A review answered with a Change: the owner's words become the rules' new versions, each Change is a lower-weight miss
// of the story council, and the next round runs with the answers as binding decisions.
function applyChanged(config, { issue, marker, answers, by, at, key, store }) {
  const changed = [];
  if (rulesOn(config)) for (const item of marker.rules ?? []) {
    const a = answers.find((x) => x.id === item.q);
    if (a?.choice !== CHANGE) continue;
    changeRule(store, item.id, a.reply, { by, at, ref: key, issue: issue.number });
    changed.push(item.id);
  }
  for (const a of answers.filter((x) => x.choice === CHANGE)) recordMisses(config, { story: key, source: STORY_REVIEW, finding: a.id, lowWeight: true, stages: [STAGE] });
  return { outcome: 'changed', record: recordOf(store, changed, { by, issue: issue.number }), note: `the answers are binding decisions for the next round: \`factory story write ${key}\` (or \`implement requeue\`) runs the stage again and posts round ${(marker.round ?? 1) + 1} of the review with only what changed and what is unanswered.` };
}

// `board resolve-check` on a story review whose answers are complete, in the store it is given (`store`: persist.mjs
// applies it on the base branch); what reaches the tracker (the story published, the card moved, the issue closed) waits until the
// store change is committed (`after`). Returns { outcome, note, record, after }.
export function applyStoryReview(config, { issue, marker, answers, by, at, store = config }) {
  const key = marker.key;
  const away = rulesOn(config) ? notHere(store, marker) : null;
  if (away) return away;
  const outcome = reviewOutcome(marker, answers);
  const rejectedRules = (marker.rules ?? []).filter((r) => r.action === 'new' && (outcome === 'rejected' || answers.find((a) => a.id === r.q)?.choice === REJECT)).map((r) => r.id);
  if (rulesOn(config) && rejectedRules.length) rejectRules(store, rejectedRules, { by, at, ref: key });
  if (outcome === 'rejected') {
    const after = () => trackerFor(config).tickets.update(issue.number, { state: 'closed', stateReason: 'not planned' });
    return { outcome, after, note: `the story is rejected: the issue is closed as not planned${rejectedRules.length ? ` and ${rejectedRules.join(', ')} recorded as rejected` : ''}; no formal statement is locked.` };
  }
  if (outcome === 'changed') return applyChanged(config, { issue, marker, answers, by, at, key, store });
  // Every approval binds to the version reviewed: when a rule changed since, nothing is applied and the next round asks.
  const stale = rulesOn(config) ? approvedRules(marker, answers).map((item) => reviewedProblem(store, item)).filter(Boolean) : [];
  if (stale.length) return { outcome: 'changed', note: `nothing is applied, because the review no longer matches the rule store (${stale.join('; ')}): \`factory story write ${key}\` runs the next round, which asks about those rules again.` };
  const done = applyApproved(config, { issue, marker, answers, by, at, key, store });
  return { outcome, record: recordOf(store, done.approved, { by, issue: issue.number }), after: done.after, note: `the story is published, its rules are approved and locked, and the card is in Ready.${done.notes.length ? ` Not done here: ${done.notes.join('; ')}.` : ''}` };
}
