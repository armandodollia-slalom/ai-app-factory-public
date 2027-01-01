// The adversarial PR check loop. Each round: critics review in parallel, the defender rebuts, the
// critics answer (prCheck.maxDebateTurns times), the judge rules and the round is scored. Below 10/10 the fixer
// fixes the upheld findings, the script commits them, and a new round with fresh agents starts.
import { writeText } from '../../pipeline/lib/redact.mjs';
import { recordAnalysis, reportFor } from '../../pipeline/lib/analysis/fixloop.mjs';
import { evidenceText } from '../../pipeline/lib/analysis/report.mjs';
import { listedHandChecks, ownHandChecks } from '../../implement/lib/follow-ups.mjs';
import { handChecksTask, handRulings, openSetAside, rulesOnAll, setAsideFindings, setAsideRulings, setAsideTask, withoutSetAside } from '../../pipeline/lib/set-aside.mjs';
import { describesUserError, describesWeakerAuthz } from '../../pipeline/lib/user-errors.mjs';
import { wantsSlot, withAgentSlot } from '../../feature-verification/lib/slots.mjs';
import { harnessLoadsScenario, scenarioLoadCommand } from '../../feature-verification/lib/workflows.mjs';
import { stampKeptCases } from './pr-notes.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { PR_CHECK_FIXER, runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { decide, guide, orchestratorRun, producerRun } from '../../pipeline/lib/orchestrator.mjs';
import { selectCouncil, ticketShape } from '../../pipeline/lib/selection.mjs';
import { CRITIC_LENS, recordMisses, recordPrCheckRound, seatFacts } from '../../pipeline/lib/findings.mjs';
import { entryFor } from '../../pipeline/lib/pool.mjs';
import { councilReadOnly, changedSince, cleanCodeEvidenceProblem, holdCleanCodeBlocking, isCleanCodeSeat, sameDefect, contestedText, councilActionsText, councilFor, councilMemory, fixDeclarationText, fixesFile, memoryFile, memberRunEnv, guardProtectedTests, lateBox, memberScore, memberTask, mergeCouncil, normalizeFinding as normalizeCouncilFinding, adjudicate, planCases, recordCouncilRound, rewriteText, testProtection, unavailableReason, followUpsGiven } from '../../pipeline/lib/council.mjs';
import { runIntercomDiscussion } from '../../pipeline/lib/intercom.mjs';
import { resolvesGiven } from '../../pipeline/lib/finding-route.mjs';
import { openGate } from '../../pipeline/lib/progress-gate.mjs';
import { escalate, metricsFile } from '../../pipeline/lib/state.mjs';
import { appendJsonl, escapeRe, extractResult, log, nowIso, sha, writeJson } from '../../pipeline/lib/util.mjs';
import { git } from '../../pipeline/lib/git.mjs';
import { commitFixes, prDiff } from './context.mjs';
import { formattingOnlyHunks } from '../../implement/lib/gitops.mjs';
import { changedLineLint } from '../../implement/lib/ci-parity.mjs';

export const LENSES = {
  acceptance: { agent: 'pr-check-acceptance', code: 'ACC', title: 'Acceptance criteria' },
  flow: { agent: 'pr-check-flow', code: 'FLOW', title: 'End-to-end flow' },
  design: { agent: 'pr-check-design', code: 'UI', title: 'UI design vs mockup' },
  style: { agent: 'pr-check-style', code: 'STY', title: 'Code style and guidelines' },
  video: { agent: 'pr-check-video', code: 'VID', title: 'Video evidence' },
  // The clean-code seat (GEN-16): a sixth critic that always sits, on the entry picked for that seat.
  [CLEAN_CODE_LENS]: { agent: 'pr-check-clean-code', code: 'CLN', title: 'Clean code' },
};
import { SEVERITIES, severityAtLeast } from '../../pipeline/lib/severity.mjs';
import { INFRA_PATTERNS, diffStatus, infraSideEffects } from './infra-changes.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { decisionsBlock, decisionsOf } from '../../pipeline/lib/human-decisions.mjs';
import { CLEAN_CODE_LENS, guidanceText, reviewerGuidance, ruleIdOf } from '../../pipeline/lib/clean-code.mjs';
import { PR_CHECKS_FILE } from '../../implement/lib/decisions.mjs';
import { isCommentFinding, isCommentRound } from '../../implement/lib/bot-comments.mjs';
import { searchCalls } from '../../pipeline/lib/search-calls.mjs';

export { severityAtLeast };
const CAP = { blocking: 6, major: 8, minor: 9 };

const rel = (ctx, p) => path.relative(ctx.workRoot, p).replace(/\\/g, '/');
const json = (value) => JSON.stringify(value, null, 2);

// A council of several (prCheck.councilMembers) replaces the critics: each member is a critic of its own, named after the member,
// running the PR check agent closest to its lens. The acceptance critic still runs when no member has the acceptance
// lens: the ticket is the contract, and its coverage table is what proves every line met.
export const COUNCIL_CRITIC = { acceptance: 'acceptance', correctness: 'flow', security: 'flow', 'test-value': 'style', rewrite: 'style', ui: 'design', [CLEAN_CODE_LENS]: CLEAN_CODE_LENS };
export function councilLenses(council) {
  if (!council) return null;
  const out = {};
  for (const m of council.members) {
    const critic = LENSES[COUNCIL_CRITIC[m.lens]];
    out[m.name] = { agent: critic.agent, code: m.name.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8) || 'MEMBER', title: `${critic.title}, through the ${m.lens} lens (council member ${m.name})`, member: m };
  }
  // The stage's acceptance critic, under a key no member's name takes (a member named `acceptance` with another lens).
  if (!council.members.some((m) => m.lens === 'acceptance')) out[freeKey('acceptance', Object.keys(out))] = LENSES.acceptance;
  return out;
}
// A stage critic's key that no member's name takes: its own name, else `<name>-critic`, `<name>-critic-2`, ...
const freeKey = (name, taken) => {
  if (!taken.includes(name)) return name;
  for (let i = 1; ; i++) if (!taken.includes(i === 1 ? `${name}-critic` : `${name}-critic-${i}`)) return i === 1 ? `${name}-critic` : `${name}-critic-${i}`;
};
// A stage critic whose name a member took sits under `<name>-critic` (activeLenses).
export const lensInfo = (ctx, lens) => ctx.councilLenses?.[lens] ?? LENSES[lens] ?? LENSES[String(lens).replace(/-critic(?:-\d+)?$/, '')];
// Whether `key` is the stage's own critic for `lens` (design, video), never a council member however it is named.
const stageCritic = (ctx, key, lens) => lensInfo(ctx, key) === LENSES[lens];
// A lens's title, a council member's included (the report names every lens it scored).
export const lensTitle = (ctx, lens) => lensInfo(ctx, lens)?.title ?? lens;
// Whether a critic rates the ticket's acceptance lines: a council member by its lens alone (never its name), otherwise the
// stage's acceptance critic, whatever key it sits under.
const isAcceptanceLens = (ctx, name) => {
  const info = lensInfo(ctx, name);
  return info?.member ? info.member.lens === 'acceptance' : info === LENSES.acceptance;
};
// The lenses that rate the ticket's acceptance lines.
const acceptanceLensesOf = (ctx) => (ctx.councilLenses ? Object.keys(ctx.councilLenses).filter((name) => isAcceptanceLens(ctx, name)) : ['acceptance']);

// The lenses of a round; `ctx.only` (--lenses) narrows them, for example to the design lens of an epic.
export function activeLenses(ctx) {
  const hasVideo = ctx.video.videos.length > 0 || ctx.video.unreadable.length > 0;
  if (ctx.councilLenses) {
    // The council's members, plus the stage's own critics no member's lens covers: the design critic (the mockup) on a
    // frontend PR, the video critic when there are recordings, and the flow critic, which lists the behaviour changes
    // outside the ticket's lines, when no member sits on it (council C9 proof: a two-member council dropped all three).
    const own = Object.keys(ctx.councilLenses);
    const covered = new Set(Object.values(ctx.councilLenses).map((l) => (l.member ? COUNCIL_CRITIC[l.member.lens] : null)).filter(Boolean));
    const extra = [...(covered.has('flow') ? [] : ['flow']), ...(ctx.isFrontend && !covered.has('design') ? ['design'] : []), ...(hasVideo ? ['video'] : [])];
    const lenses = [...own, ...extra.map((l) => freeKey(l, own))];
    return ctx.only?.length ? lenses.filter((l) => ctx.only.includes(l) || own.includes(l)) : lenses;
  }
  const lenses = ['acceptance', 'flow', ...(ctx.isFrontend ? ['design'] : []), 'style', CLEAN_CODE_LENS, ...(hasVideo ? ['video'] : [])];
  // The clean-code seat sits whatever --lenses narrows (no setting removes it).
  return ctx.only?.length ? lenses.filter((l) => ctx.only.includes(l) || l === CLEAN_CODE_LENS) : lenses;
}

// Council C4: the critics read a story's Implementation Notes ("the story records this as a decision") as
// accepting an authorization rule weaker than the ticket's, and did not raise it. Every round says what the notes are.
export const CONTRACT_NOTE = '**The ticket is the contract.** Its Expected behaviour and acceptance criteria are what the PR must meet. The story\'s `## Implementation Notes` section (Decisions, Deviations, Code map) was written by the implementer: it is their account, never a waiver. A criterion it narrows, or an authorization or security rule weaker than the ticket states, is unmet and `blocking`.';

// The tickets block of a multi-ticket check: every ticket with its story and mockups, the epic's journey,
// and how the critics (the design critic above all) use them.
export function ticketsBlock(ctx) {
  if (!ctx.multi) return [];
  const mock = (t) => (t.mockups.length ? t.mockups.join(', ') : '(no mockup: use its Outputs and the design system)');
  return [
    '',
    `### Tickets in this check (${ctx.tickets.length}${ctx.epic ? `, epic ${ctx.epic.key}` : ''})`,
    '',
    'The PR delivers all of these; hold it to every one. The design lens checks every frontend ticket against its own mockups, and the journey across them against the epic.',
    '',
    ...ctx.tickets.map((t) => `- ${t.key}${t.frontend ? ' (frontend)' : ''}: ${t.title}\n  - Story: ${t.file}\n  - Mockups: ${mock(t)}`),
    ...(ctx.epic ? [`- Epic ${ctx.epic.key}: ${ctx.epic.title} (the journey across the tickets)\n  - Body: ${ctx.epic.file}\n  - Mockups: ${ctx.epic.mockups.join(', ') || '(none)'}`] : []),
    '',
    'Name the ticket key (or "journey") in the `requirement` of every finding.',
  ];
}

// Scoring is deterministic so an agent cannot talk its way to 10: any upheld finding caps its lens
// (blocking 6, major 8, minor 9), a lens whose critic failed scores 0, and the PR scores the lowest lens.
// A finding the judge did not rule on stands unless its critic withdrew it.
// The ticket is the contract (council C6): an acceptance line the critic still rates partial, unmet or unverifiable is
// never a follow-up and never passes. It is upheld, or, when the judge rules it a question for the ticket's owner (the
// ticket contradicts the application), it is an owner question: the acceptance lens stays below 10 and the check ends
// QUESTION, never PASS or ACCEPTED.
const OPEN_ROW = /^(partial|unmet|unverifiable|not[- ]met)$/i;
const UMBRELLA = /\b(result|outcome|behaviou?r)\b[^.]*\bmatch(es)?\b[^.]*\bexpected\b/i;
const firstSentence = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s/)[0].slice(0, 140);

// Which coverage row a finding or question is about. The critic quotes the row's `ref` as the finding's `requirement`
// (agents/pr-check-acceptance.agent.md); when it does not, "AC <n>" labels must agree, else most of the row's words must
// appear in the finding.
const STOP = new Set('the and for with that this from are was not but can its has have when then given into than any all each only must should will does'.split(' '));
const normText = (t) => String(t ?? '').toLowerCase().replace(/\bac\s*[-#]?\s*(\d+)/g, 'ac$1').replace(/\s+/g, ' ').trim();
const words = (t) => new Set((normText(t).match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));
const acIds = (t) => new Set(normText(t).match(/\bac\d+\b/g) ?? []);
// "DEMO-4 ac2": the criterion a line names, with its ticket when it says one. Empty for a line with no "AC <n>".
const lineLabel = (t) => (acIds(t).size ? normText(t).match(/\bac\d+\b|\b[a-z][a-z0-9]*-\d+\b/g).join(' ') : '');

export function addressesRow(row, item) {
  const ref = normText(row?.ref);
  if (!ref) return false;
  const req = normText(item?.requirement);
  if (req && (req === ref || (req.length >= 12 && ref.includes(req)) || (ref.length >= 12 && req.includes(ref)))) return true;
  const rowIds = acIds(row.ref);
  const itemIds = acIds([item?.requirement, item?.title].join(' '));
  if (rowIds.size && itemIds.size) return [...itemIds].some((id) => rowIds.has(id));
  const rw = words(row.ref);
  const iw = words([item?.requirement, item?.title, item?.detail, item?.question].join(' '));
  if (!rw.size || !iw.size) return false;
  const shared = [...rw].filter((w) => iw.has(w)).length;
  return shared >= 2 && shared / Math.min(rw.size, iw.size) >= 0.5;
}

// What an owner question may be about (the judge's questionKind).
export const QUESTION_KINDS = ['ambiguous', 'contradiction', 'two-readings', 'impossible'];
const severityAtLeastMajor = (sev) => (sev === 'blocking' ? 'blocking' : 'major');

function reconcileCoverage({ coverage, failedLenses, lenses, findings, upheld, questions, gapId, acc = 'acceptance' }) {
  if (failedLenses.includes(acc) || !lenses.includes(acc) || !coverage?.[acc]) return;
  const rows = coverage?.[acc]?.coverage ?? [];
  // A council seats acceptance-lens members as critics of their own (lens = member name): each one's table is reconciled.
  const tag = acc === 'acceptance' ? '' : `${acc}-`;
  const harness = (id, row, title, detail) => {
    const requirement = String(row?.ref ?? '');
    // The same line raised before: its text, else its label when that text is on no line now (the critic reworded it).
    const free = (f) => f.id.startsWith(`${tag}acceptance-criterion-`) && !upheld.some((u) => u.id === f.id);
    const sameText = (f) => free(f) && f.requirement === requirement;
    const sameLabel = (f) => free(f) && lineLabel(requirement) && lineLabel(f.requirement) === lineLabel(requirement) && !rows.some((r) => String(r.ref) === f.requirement);
    upheld.push({ id: gapId(`${tag}${id}`, [sameText, sameLabel]), lens: acc, severity: 'major', title, detail, evidence: String(row?.evidence ?? ''), requirement, fix: 'Meet the line, or, if the ticket contradicts the application, rule it a question for the ticket owner.', reason: 'raised by the harness: open acceptance coverage', raisedBy: 'harness', criterion: true });
  };
  if (!rows.length) {
    harness('acceptance-criterion-0', null, 'Criterion not rated: the acceptance critic rated no ticket line', 'The acceptance critic returned no coverage table, so no Expected or acceptance line is shown to be met. A check cannot pass or be accepted without one.');
    return;
  }
  const qItems = questions.map((q) => ({ ...findings.find((f) => f.id === q.id), question: q.question }));
  // The umbrella criterion ("Then the result matches Expected") is open whenever an Expected line is (council C7: a
  // question on an Expected line left the umbrella row to the harness, which sent the fixer at a contradiction). While
  // another open line exists, that line is reconciled on its own and stands for the umbrella; alone, the umbrella row is
  // reconciled like any other.
  const umbrella = (row) => UMBRELLA.test(String(row?.ref ?? ''));
  const isOpen = (row) => OPEN_ROW.test(String(row?.status ?? '').trim());
  const otherOpen = rows.some((row) => isOpen(row) && !umbrella(row));
  rows.forEach((row, i) => {
    if (!isOpen(row)) return;
    if (umbrella(row) && otherOpen) return;
    if (qItems.some((q) => addressesRow(row, q))) return;
    const own = upheld.findIndex((f) => f.lens === acc && f.raisedBy !== 'harness' && addressesRow(row, f));
    if (own >= 0) {
      upheld[own] = { ...upheld[own], criterion: true };
      if (upheld[own].severity === 'minor') upheld[own] = { ...upheld[own], severity: 'major', raisedBy: 'harness', criterion: true, reason: `${upheld[own].reason ?? ''} (raised to major by the harness: the ticket line it is about is ${String(row.status).toLowerCase()})`.trim() };
      return;
    }
    harness(`acceptance-criterion-${i + 1}`, row, `Criterion not met: ${firstSentence(row.ref) || 'a ticket line'}`, `The acceptance critic rates this ticket line ${String(row.status).toLowerCase()}${row.evidence ? ` (${row.evidence})` : ''}. A line it does not rate met cannot pass, and it cannot be a follow-up; no upheld finding or owner question is about it.`);
  });
}

// The ids of a round's findings, so that no two findings of a ticket share one: the implement stage knows a finding that
// came back by its id. A check counts its rounds from 1, so from the ticket's second check on (`check`) a new id names the
// check. `earlier`: the findings upheld by the round before, or by the ticket's last check.
export function findingIds({ check = 1, round, earlier = [] }) {
  const mark = check > 1 ? `C${check}-` : '';
  const raised = new Set();
  const gaps = new Set();
  const counts = new Map();
  const openAs = (given, isSame) => earlier.find((f) => !given.has(f.id) && isSame(f))?.id;
  const give = (given, id) => {
    given.add(id);
    return id;
  };
  return {
    // A finding a critic raises again under its id keeps it (`lens`: only when that critic raised it before).
    ofCritic(code, raw, lens = null) {
      const again = openAs(raised, (f) => f.id === String(raw.id ?? '') && (!lens || f.lens === lens));
      if (again) return give(raised, again);
      counts.set(code, (counts.get(code) ?? 0) + 1);
      return give(raised, `${code}-${mark}${round}-${counts.get(code)}`);
    },
    // A gap the judge or the harness names, usually `<name>-<n>`: a name that tells it apart within the round only. One
    // still open keeps its id (`isSame`: how it is known, the surest first), also when a critic raised it again and the
    // judge dismissed that.
    ofGap: (name, isSame = [(f) => f.id === name]) => give(gaps, isSame.map((same) => openAs(gaps, same)).find(Boolean) ?? name.replace(/(-\d+)?$/, `-C${check}-${round}$1`)),
  };
}

// Findings the CI gate seeds: from the PR's checks (scripts/implement/lib/ci-wait.mjs ciFindings), and a named bot's
// comments on a PR whose checks are green (bot-comments.mjs commentFindings).
export const isCiFinding = (f) => /^CI(-FLAKY)?-\d+$/.test(String(f?.id ?? '')) || isCommentFinding(f);

export function scoreRound({ lenses, findings, rulings = [], judgeLensScores = {}, judgeScore = null, overallCaps = true, filteredLenses = [], judged = true, failedLenses = [], coverage = {}, acceptanceLenses = ['acceptance'], gapId = (name) => name }) {
  const byId = new Map(rulings.filter((r) => r && r.id).map((r) => [String(r.id), r]));
  const upheld = [];
  for (const f of findings) {
    const r = byId.get(f.id);
    if (r) {
      if (r.ruling === 'upheld') upheld.push({ ...f, severity: SEVERITIES.includes(r.severity) ? r.severity : f.severity, reason: r.reason ?? '', fix: r.fix || f.fix, ...(r.resolves ? { resolves: r.resolves } : {}) });
    } else if (f.status !== 'withdrawn') {
      upheld.push({ ...f, reason: 'The judge gave no ruling, so the finding stands.' });
    }
  }
  // An upheld finding filed as minor that describes an error users hit is at least major (lib/user-errors.mjs).
  for (const [i, f] of upheld.entries()) if (f.severity === 'minor' && describesUserError([f.title, f.detail, f.reason].join(' '))) upheld[i] = { ...f, severity: 'major', raisedBy: 'harness' };
  // An upheld finding that says access is weaker than required is blocking (council C4).
  for (const [i, f] of upheld.entries()) if (f.severity !== 'blocking' && describesWeakerAuthz([f.title, f.detail, f.reason, f.requirement].join(' '))) upheld[i] = { ...f, severity: 'blocking', raisedBy: 'harness' };
  // An upheld clean-code finding is blocking whatever the judge ruled its severity (GEN-16 AC12): before the lens caps.
  upheld.splice(0, upheld.length, ...holdCleanCodeBlocking(upheld));
  const known = new Set(findings.map((f) => f.id));
  for (const r of rulings) {
    if (r?.ruling !== 'upheld' || known.has(String(r.id))) continue;
    const lens = lenses.find((l) => String(r.id).toLowerCase().startsWith(l));
    if (!lens) continue;
    upheld.push({ id: String(r.id), lens, severity: SEVERITIES.includes(r.severity) ? r.severity : 'major', title: r.title ? String(r.title).slice(0, 200) : `Coverage gap: ${firstSentence(r.reason) || 'an item the critic did not rate met'}`, detail: r.reason ?? '', evidence: '', requirement: '', fix: r.fix ?? '', reason: r.reason ?? '', ...(r.resolves ? { resolves: r.resolves } : {}) });
  }
  // Owner questions: an acceptance finding the judge dismissed as a question for the ticket's owner, or with a follow-up
  // (an acceptance line cannot be a follow-up).
  const accIds = new Set(findings.filter((f) => acceptanceLenses.includes(f.lens)).map((f) => f.id));
  // A question is for what only the ticket's owner can decide: the ticket is ambiguous, contradicts itself or the
  // application, or allows two valid readings (`questionKind`). Anything else the judge turned into a question (dogfood
  // C14: "is a 9999 limit acceptable?" about a limit no ticket line asked for) is an upheld acceptance finding:
  // the ticket is the answer, and the finding goes back to implementation.
  const asked = rulings.filter((r) => r?.ruling === 'dismissed' && accIds.has(String(r.id)) && (r.question || (typeof r.followUp === 'string' && r.followUp.trim())));
  const questions = [];
  for (const r of asked) {
    const f = findings.find((x) => x.id === String(r.id));
    const text = String(r.question && r.question !== true ? r.question : r.followUp ?? r.reason ?? '').trim();
    if (QUESTION_KINDS.includes(r.questionKind)) {
      questions.push({ id: String(r.id), kind: r.questionKind, title: f?.title ?? String(r.id), question: text, reason: String(r.reason ?? '').trim() });
      continue;
    }
    upheld.push({ ...(f ?? { id: String(r.id), lens: acceptanceLenses[0] }), severity: severityAtLeastMajor(f?.severity), raisedBy: 'harness', reason: `Not a question for the owner (no ticket ambiguity, contradiction or second reading named): the ticket is the answer. ${text}`.trim(), fix: r.fix ?? 'Make the change do what the ticket says and nothing it does not ask for.' });
  }
  // Every acceptance line the critic still rates open is reconciled on its own (council C7): it needs an upheld
  // acceptance finding about that line (at least major: an unmet line is never polish) or an owner question about that
  // line. A finding or question about another line never covers it. A line nothing addresses is upheld by the harness.
  for (const acc of acceptanceLenses) reconcileCoverage({ coverage, failedLenses, lenses, findings, upheld, questions, gapId, acc });
  // The judge's scores. The round is judged only when the judge answered with a valid overall score (0 to 10) and
  // every lens score it gave for a lens of the round is valid too (an out-of-range or unreadable one makes the round
  // unjudged); a score for a lens that is not the round's is ignored. Each lens: the judge's score for it, else its
  // overall score (a lens it left out is never a free 10), never above the cap of the lens's upheld findings. The
  // round's score is the lowest lens score and the overall score. The overall score must be valid but does not count
  // when it describes findings that are no longer the round's: the CI wait took rulings out (`overallCaps` false), or
  // every non-minor finding the judge upheld was ruled not upheld by the council (outvoted, settled, protected). A lens
  // the judge left out then takes its cap. A round with no valid judging (`judged` false) never passes or is accepted.
  const overallGiven = validScore(judgeScore);
  // The lenses the overall score may not hold down (council r5, sol-01): those whose own non-minor findings the council
  // excused, and those whose findings or coverage rulings the CI wait took out (`filteredLenses`). Every other lens the
  // judge left out takes its overall score, in every path. The overall score caps the round itself only when no lens
  // was lifted and the CI wait took nothing out.
  const lifted = new Set(filteredLenses);
  for (const lens of lenses) {
    const own = upheld.filter((f) => f.lens === lens && f.severity !== 'minor');
    if (own.length && own.every((f) => f.notUpheld || f.protected)) lifted.add(lens);
  }
  const overall = overallCaps && !lifted.size ? overallGiven : null;
  const lensScores = {};
  const judgeScores = {};
  let unusable = judgeScore == null || overallGiven == null;
  for (const lens of lenses) {
    const raw = judgeLensScores?.[lens];
    const given = validScore(raw);
    if (raw != null && given == null) unusable = true;
    if (given != null) judgeScores[lens] = given;
    if (failedLenses.includes(lens)) {
      lensScores[lens] = 0;
      continue;
    }
    const mine = upheld.filter((f) => f.lens === lens);
    const cap = mine.length ? Math.min(...mine.map((f) => CAP[f.severity] ?? CAP.major)) : 10;
    // A lens the CI wait took findings out of is held only by what is left on it: the judge's scores for it describe the
    // removed findings too.
    lensScores[lens] = filteredLenses.includes(lens) ? cap : Math.max(0, Math.min(cap, judgeScores[lens] ?? (lifted.has(lens) ? cap : overallGiven ?? cap)));
  }
  if (questions.length) for (const acc of acceptanceLenses) if (acc in lensScores) lensScores[acc] = Math.min(lensScores[acc], 9);
  // A finding the judge dismissed as real but pre-existing or outside the PR's tickets, with a follow-up to
  // file: it goes to the PR's Follow-ups and the board, not into this PR (council C2).
  const followUps = rulings
    .filter((r) => r?.ruling === 'dismissed' && typeof r.followUp === 'string' && r.followUp.trim() && !accIds.has(String(r.id)))
    .map((r) => ({ id: String(r.id), lens: findings.find((f) => f.id === String(r.id))?.lens ?? null, title: r.followUp.trim(), reason: (r.reason ?? '').trim() }));
  // What only a person can check (another program, a deployed environment): the PR and its ticket list it.
  const handChecks = rulings
    .filter((r) => r?.ruling === 'dismissed' && typeof r.handCheck === 'string' && r.handCheck.trim())
    .map((r) => ({ id: String(r.id), what: r.handCheck.trim() }));
  return { score: Math.min(...Object.values(lensScores), overall ?? 10), lensScores, judgeScores, judgeOverall: overall, judged: judged && !unusable, upheld: holdCleanCodeBlocking(upheld), followUps, handChecks, questions };
}

// A judge's score as a number from 0 to 10 (one decimal), or null when it is not one ('n/a', '', null, 11).
const validScore = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 10 ? Math.round(Number(v) * 10) / 10 : null;

// The one decision whether a PR check round passes, for every way a round can end (PASS, the score a carried-over lens
// keeps, the council's pass, the review gate's confidence through the recorded decision): from the round's lens scores
// (the judge's, validated, and the carried ones), the judge's overall score when it scored no lens, the critics that
// failed and whether the judge ruled at all; with a council, its own conditions too (the merge's error, its failed
// members, each blocking member's lens, excusing a lens whose upheld findings the council itself excused, blocking
// findings, owner questions). Returns { score, pass }.
export function decidePass(config, ctx, r0, council = null) {
  // A result seeded, resumed or filtered (the CI wait) holds its clean-code findings blocking too.
  const r = { ...r0, upheld: holdCleanCodeBlocking(r0.upheld) };
  const passScore = config.prCheck.councilPassScore;
  const judged = r.judged !== false && !(r.failedLenses ?? []).length;
  const overall = r.judgeOverall ?? 10;
  if (!council) {
    const values = Object.values(r.lensScores ?? {}).filter(Number.isFinite);
    // A result with no lens scores (a seeded or summarised one) is taken at its score.
    const score = values.length ? Math.min(...values, overall) : Number.isFinite(r.score) ? Math.min(r.score, overall) : 0;
    // An open owner question holds the round whatever the scores (council r4, sol-24: a one-seat QUESTION round was
    // recorded as a pass).
    return { score, pass: judged && score >= passScore && !(r.upheld ?? []).some((f) => f.severity !== 'minor') && !(r.questions ?? []).length };
  }
  const blocks = (f) => f.severity !== 'minor' && !f.notUpheld && !f.protected;
  const excused = (f) => f.notUpheld || f.protected;
  const blockingLenses = Object.keys(r.lensScores ?? {}).filter((l) => !lensInfo(ctx, l)?.member || lensInfo(ctx, l).member.blocking);
  const passScoreOf = (l) => {
    const mine = (r.upheld ?? []).filter((f) => f.lens === l);
    return mine.length && mine.every(excused) ? 10 : r.lensScores[l];
  };
  const lowest = blockingLenses.length ? Math.min(...blockingLenses.map((l) => (Number.isFinite(passScoreOf(l)) ? passScoreOf(l) : -1)), overall) : -1;
  // The score recorded and shown is the one the decision used (an excused lens at 10), never a capped one beside a pass.
  return { score: Math.max(0, lowest), pass: judged && !council.merged?.error && !(council.failedLenses ?? []).length && lowest >= passScore && !(r.upheld ?? []).some(blocks) && !(r.questions ?? []).length };
}

export function normalizeFinding(raw, lens, id) {
  const text = (v) => (v == null ? '' : String(v));
  return {
    id,
    lens,
    severity: SEVERITIES.includes(raw.severity) ? raw.severity : 'major',
    title: text(raw.title).slice(0, 200) || '(untitled)',
    detail: text(raw.detail),
    evidence: text(raw.evidence),
    requirement: text(raw.requirement),
    fix: text(raw.fix),
    status: 'open',
    thread: [],
    // A council member's finding keeps the council's fields (council.mjs): who raised it, its action and what it targets.
    // A clean-code finding keeps its rule, its copies, each raiser's item and its mark through the debate and the ruling.
    ...Object.fromEntries(['action', 'test', 'deletes', 'approach', 'why', 'covers', 'members', 'upheldBy', 'notUpheld', 'protected', 'supersededBy', 'contested', 'adjudication', 'file', 'line', 'rule', 'copies', 'cleanCode', 'memberEvidence', 'sameAs', 'newEvidence'].filter((k) => raw[k] !== undefined && raw[k] !== null).map((k) => [k, raw[k]])),
  };
}

function header(config, ctx, round, files) {
  const { pr, story } = ctx;
  const lines = [
    `PR check round ${round} of at most ${config.prCheck.maxCouncilRounds}.`,
    pr ? `Pull request: #${pr.number} "${pr.title}" (${pr.url}), branch ${pr.headRef} into ${pr.baseRef}` : `Branch: ${ctx.branch}`,
    `Story: ${story.key} - ${ctx.storyTitle} (${story.file})`,
    `Frontend story: ${ctx.isFrontend ? 'yes' : 'no'}`,
    ...(ctx.ciFixIds?.length ? [ctx.ciFixIds.some((id) => isCommentFinding({ id })) ? `This round checks a fix for a bot's comments (${ctx.ciFixIds.join(', ')}). Do not rate or report the comments themselves.` : `This round checks a fix for failing or retried CI checks (${ctx.ciFixIds.join(', ')}). CI runs again after the push and the CI wait verifies those checks: do not rate or report them.`] : []),
    `Round folder: ${files.roundDir}`,
    '',
    'Files (paths relative to the repository root; read what you need):',
    `- Story (ticket cache, absolute path): ${config.abs(story.file)}`,
    `- PR description: ${files.prFile}`,
    `- Diff against ${ctx.baseRef} (merge base ${ctx.baseRev.slice(0, 10)}): ${files.diffFile}`,
    `- Changed files (${ctx.diff.files.length}): ${ctx.diff.files.slice(0, 200).join(', ')}${ctx.diff.files.length > 200 ? ', ...' : ''}`,
    `- Conventions: ${ctx.conventions.join(', ') || '(none)'}`,
    `- Mockups (absolute paths): ${ctx.mockups.join(', ') || '(none for this story)'}`,
    ...(ctx.mockupRenders?.ok && ctx.mockupRenders.entries.length ? [`- Mockup renders: ${rel(ctx, path.join(ctx.runDir, 'context', 'mockups', 'manifest.json'))} (${ctx.mockupRenders.entries.filter((e) => e.kind === 'screen' && e.png).length} screens and states as PNGs)`] : []),
    `- Video frames: ${ctx.video.videos.length ? `${files.framesFile} (${ctx.video.videos.length} video(s), ${ctx.video.videos.reduce((n, v) => n + v.frames.length, 0)} frames)` : '(no readable videos)'}`,
  ];
  if (ctx.video.unreadable.length) lines.push(`- Videos that could not be read: ${ctx.video.unreadable.map((u) => `${u.source} (${u.reason})`).join('; ')}`);
  if (files.previousRulings) lines.push(`- Upheld findings from the previous round: ${files.previousRulings}`);
  lines.push(...ticketsBlock(ctx), ...decisionsBlock(decisionsOf(ctx.tickets ?? []), 'verify'));
  const ruled = ctx.gate.askText({});
  if (ruled) lines.push('', ruled);
  // The lint and format check, run by the harness on the PR's changed lines (council C6: a read-only critic could not
  // run the formatter and marked formatting unverifiable). Critics use this result; they do not run formatters.
  // Static analysis of the PR's head (the report the pipeline wrote for that commit, or one run now): evidence for the
  // critics, who do not run the tools again.
  if (files.analysis) lines.push('', evidenceText(files.analysis));
  if (files.lint) lines.push('', `### Lint and format check of the changed lines (run by the harness, as CI runs it)`, '', files.lint.length ? files.lint.map((e) => `- ${e.slice(0, 600)}`).join('\n') : 'Clean: no problem on any changed line.');
  lines.push('', CONTRACT_NOTE);
  lines.push('', '### Diff stat', '', '```', ctx.diff.stat.trimEnd() || '(empty)', '```');
  return lines.join('\n');
}

async function callAgent(config, ctx, files, { agent, label, task, mode = 'read', timeoutSec, validate, env = {}, member = null, seat = null, onResult = null, selfDo = null, signal = null }) {
  for (let attempt = 0; attempt <= config.agent.resultParseRetries; attempt++) {
    const result = await runAgentAsync(config, {
      mode,
      // A council member runs on its seat's pool entry; every other role on its agent's own (models.agents); work the
      // stage's orchestrator keeps is run by the orchestrator itself, with the role's instructions.
      ...(selfDo ? producerRun(config, { agent, task, selfDo }) : { name: agent, task, entry: member?.entry ?? seat?.entry ?? null }),
      cwd: ctx.workRoot,
      timeoutSec: timeoutSec ?? config.prCheck.timeoutSec,
      ...(signal ? { signal } : {}),
      promptFile: path.join(files.roundAbs, `${label}.prompt.md`),
      // A critic of the panel (a council of one) is a seat of its own in the usage rows: its lens key and council lens.
      usage: { stage: 'pr-check', story: ctx.story?.key ?? null, round: files.round ?? null, step: label, check: ctx.checkRun ?? null, ...(seat ? { member: seat.name, lens: seat.lens } : {}) },
      // The stories this check covers: the fixer may change their tests only (story-guard foreignTestGuard).
      extraEnv: { PIPELINE_STORY_KEYS: (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key).join(','), ...(member ? memberRunEnv(member) : {}), ...env },
    });
    writeText(path.join(files.roundAbs, `${label}.out.md`), result.output ?? '');
    onResult?.(result);
    const raw = extractResult(result.output ?? '');
    if (raw && validate(raw)) return raw;
    log(`${label}: no valid AGENT_RESULT (attempt ${attempt + 1})`);
  }
  return null;
}

async function critique(config, ctx, files, round, lens, previousUpheld) {
  const earlier = previousUpheld.filter((f) => f.lens === lens).map(({ id, severity, title, evidence, fix }) => ({ id, severity, title, evidence, fix }));
  const task = [
    header(config, ctx, round, files),
    '',
    `## Lens: ${lensInfo(ctx, lens).title}. First pass`,
    '',
    'Review the PR through your lens and report every finding with evidence.',
    ...reviewerGuidance(ctx.guidance),
    earlier.length ? `\nThese findings were upheld last round; check each one and re-raise it with the same id if it is not fixed:\n\n${json(earlier)}` : '',
  ].join('\n');
  const member = lensInfo(ctx, lens).member ?? null;
  const council = member ? ctx.council : null;
  let last = null;
  const started = Date.now();
  const review = await callAgent(config, ctx, files, {
    role: lens,
    agent: lensInfo(ctx, lens).agent,
    label: `critic-${lens}`,
    task: council ? memberTask(task, { council, member, round, earlier: ctx.councilMemory?.text ?? '' }) : task,
    member,
    seat: member ? null : panelSeat(config, ctx, lens),
    onResult: (r) => (last = r),
    validate: (r) => Array.isArray(r.findings) && (member ? true : Number.isFinite(Number(r.score))),
  });
  if (member && !review) ctx.councilRuns[lens] = last;
  const cleanCode = lensInfo(ctx, lens) === LENSES[CLEAN_CODE_LENS] || member?.fixed;
  // The clean-code critic's graphify and language-server searches during its run (its trace, GEN-16).
  return cleanCode ? cleanCodeReview(review, { round, lens, root: ctx.workRoot, searches: searchCalls(ctx.workRoot, { agent: lensInfo(ctx, lens).agent, from: started }).length }) : review;
}

// The clean-code critic's review as the defender and the judge get it (GEN-16): every finding blocking, and a finding
// without a rule id, or a duplication without both places, kept aside as a question (logged, never debated or ruled).
export function cleanCodeReview(review, { round = null, lens = CLEAN_CODE_LENS, searches = null, root = null } = {}) {
  if (!review || !Array.isArray(review.findings)) return review;
  const questions = [];
  const findings = [];
  for (const f of review.findings) {
    const item = { ...f, text: `${f.title ?? ''} ${f.detail ?? ''}` };
    const why = cleanCodeEvidenceProblem([item], { stage: 'prCheck', root });
    // The rule that passed the evidence rule is the finding's own from here on (the records and the ledger read it).
    if (why) questions.push({ ...f, question: why });
    else findings.push({ ...f, rule: ruleIdOf(item), severity: 'blocking' });
  }
  if (questions.length) log(`round ${round}: ${lens}: ${questions.length} finding(s) kept as questions (${questions.map((q) => q.question).join('; ')})`);
  return { ...review, findings, questions: [...(review.questions ?? []), ...questions], ...(Number.isInteger(searches) ? { searches } : {}) };
}

// The shadow seat beside the critic panel: one non-blocking critic on another family's entry that reviews every lens
// (the flow critic, which follows the whole change). It never touches the verdict: what it reports goes to the check's
// follow-ups and the council records, never to the debate or the judge. Nobody waits for it: one run at a time, and a
// run still going when the check ends is stopped (stopShadow).
// The shadow's task: every lens at once, and the guidance the last fix's writer had (ctx.guidance, the current hand-off's,
// not the first decision's): it judges that fix as the critics do.
export const shadowTask = (head, ctx) => [head, '', '## Every lens. First pass', '', 'Review the PR through every lens and report every finding with evidence.', ...reviewerGuidance(ctx.guidance)].join('\n');

function shadowCritique(config, ctx, files, round) {
  if (ctx.shadowRun) return;
  const member = ctx.panelShadow;
  ctx.shadowAbort = new AbortController();
  const task = shadowTask(header(config, ctx, round, files), ctx);
  ctx.shadowRun = callAgent(config, ctx, files, {
    agent: LENSES.flow.agent,
    label: `shadow-${member.name}`,
    task: memberTask(task, { council: ctx.panelCouncil, member, round }),
    member,
    signal: ctx.shadowAbort.signal,
    validate: (r) => Array.isArray(r.findings),
  }).then((review) => {
    if (review) (ctx.shadowLate ??= []).push({ member, round, findings: review.findings.filter((f) => f && typeof f === 'object') });
  }, () => {}).finally(() => {
    ctx.shadowRun = null;
  });
}
// The shadow's findings so far, as follow-ups of the round (reported, never judged) and as council finding records with
// no outcome (its seat in the scorecard).
function takeShadow(config, ctx, round) {
  const out = [];
  let k = 0;
  // A shadow finding that names a defect a deciding critic raised in that round (the merge's own matching, sameDefect)
  // is recorded under that finding's id, so the scorecard sees one finding raised by both, never a unique one for each
  // (council r5, sol-26); its action is kept.
  const asDefect = (f, member) => ({ member, id: f.id ?? null, text: [f.title, f.detail].filter(Boolean).join(' '), file: f.file ?? null, line: f.line ?? null, action: f.action ?? 'fix' });
  for (const r of (ctx.shadowLate ?? []).splice(0)) {
    const deciding = ctx.roundFindings?.[r.round] ?? [];
    const rows = r.findings.map((f) => {
      const match = deciding.find((d) => sameDefect(asDefect(d, d.lens), asDefect(f, r.member.name)));
      return { id: match?.id ?? `SHADOW-${r.round}-${++k}`, lens: r.member.name, severity: f.severity ?? null, action: f.action ?? null, file: f.file ?? null, line: f.line ?? null, title: String(f.title ?? f.detail ?? '').split('\n')[0].slice(0, 200) };
    });
    try {
      recordPrCheckRound(config, { story: ctx.story?.key ?? ctx.id, round: r.round, check: ctx.checkRun, findings: rows, upheld: [], seatOf: () => seatFacts(config, r.member), judge: null, outcomes: false, feedback: true });
    } catch (error) {
      log(`round ${round}: the shadow's findings were not recorded: ${error.message}`);
    }
    out.push(...rows.map((f) => ({ id: f.id, lens: f.lens, title: f.title, reason: `feedback from the non-blocking shadow seat ${r.member.name}; never judged` })));
  }
  return out;
}
function stopShadow(ctx) {
  ctx.shadowAbort?.abort();
}

async function debate(config, ctx, files, round, findings, lenses) {
  const save = () => writeJson(files.debateAbs, { round, lenses, findings });
  save();
  for (let turn = 1; turn <= config.prCheck.maxDebateTurns; turn++) {
    const open = findings.filter((f) => f.status === 'open');
    if (!open.length) break;
    const defense = await callAgent(config, ctx, files, {
      role: 'defender',
      agent: 'pr-check-defender',
      label: `defender-turn-${turn}`,
      task: [header(config, ctx, round, files), '', `## Debate turn ${turn} of ${config.prCheck.maxDebateTurns}`, '', `Answer every finding below (the full debate so far is in ${files.debateFile}):`, '', json(open)].join('\n'),
      validate: (r) => Array.isArray(r.responses),
    });
    if (!defense) {
      log(`round ${round}: the defender gave no answer on turn ${turn}; the judge rules without it`);
      break;
    }
    const answers = new Map(defense.responses.filter((r) => r?.id).map((r) => [String(r.id), r]));
    const contested = [];
    for (const f of open) {
      const r = answers.get(f.id);
      if (!r) continue;
      f.thread.push({ turn, by: 'defender', position: r.position, argument: r.argument ?? '', evidence: r.evidence ?? '', severity: r.severity });
      if (r.position === 'concede') f.status = 'conceded';
      else contested.push(f);
    }
    save();
    if (!contested.length) break;
    const byLens = Object.groupBy ? Object.groupBy(contested, (f) => f.lens) : contested.reduce((acc, f) => ((acc[f.lens] ??= []).push(f), acc), {});
    await Promise.all(
      Object.entries(byLens).map(async ([lens, mine]) => {
        const reply = await callAgent(config, ctx, files, {
          role: lens,
          agent: lensInfo(ctx, lens).agent,
          member: lensInfo(ctx, lens).member ?? null,
          // A panel critic's rejoinder runs on its seat (the picked entry) and is recorded as that seat.
          seat: lensInfo(ctx, lens).member ? null : panelSeat(config, ctx, lens),
          label: `critic-${lens}-rejoinder-${turn}`,
          task: [header(config, ctx, round, files), '', `## Lens: ${lensInfo(ctx, lens).title}. Rejoinder, debate turn ${turn}`, '', 'The defender answered these findings of yours. Maintain, amend or withdraw each one:', '', json(mine)].join('\n'),
          validate: (r) => Array.isArray(r.responses),
        });
        const replies = new Map((reply?.responses ?? []).filter((r) => r?.id).map((r) => [String(r.id), r]));
        for (const f of mine) {
          const r = replies.get(f.id);
          if (!r) continue;
          f.thread.push({ turn, by: 'critic', action: r.action, argument: r.argument ?? '' });
          if (r.action === 'withdraw') f.status = 'withdrawn';
          if (r.action === 'amend' && r.finding && typeof r.finding === 'object') {
            Object.assign(f, normalizeFinding({ ...f, ...r.finding }, f.lens, f.id), { status: 'open', thread: f.thread });
          }
        }
      }),
    );
    save();
  }
}

async function judge(config, ctx, files, round, lenses, findings, coverage, failedLenses, previousUpheld, setAside, own) {
  writeJson(path.join(files.roundAbs, 'coverage.json'), coverage);
  const openGaps = previousUpheld.filter((f) => /-coverage-/.test(f.id)).map((f) => `${f.id} (${f.title})`);
  const task = [
    header(config, ctx, round, files),
    '',
    '## Rule on this round',
    '',
    `Lenses: ${lenses.join(', ')}.${failedLenses.length ? ` These critics failed and score 0 regardless: ${failedLenses.join(', ')}.` : ''}`,
    `Debate (${findings.length} findings; statuses open, conceded or withdrawn, with the full thread): ${files.debateFile}`,
    `Critic coverage tables: ${files.coverageFile}`,
    `Coverage gaps without a finding use the id "<lens>-coverage-<n>", for example "acceptance-coverage-1".${openGaps.length ? ` One of the round before that is still open keeps its id: ${openGaps.join('; ')}.` : ''}`,
    '',
    findings.length ? json(findings.map(({ thread, ...f }) => ({ ...f, exchanges: thread.length }))) : 'No findings were raised. Check the coverage tables before you award 10.',
    ...setAsideTask(setAside),
    ...handChecksTask(listedHandChecks(config, ctx.pr?.body, checkStories(ctx)), own),
  ].join('\n');
  return callAgent(config, ctx, files, {
    role: 'judge',
    agent: 'pr-check-judge',
    label: 'judge',
    task,
    // An out-of-range or unreadable score, or a set-aside problem with no ruling, is asked for again; if it stays, the
    // round is unjudged (scoreRound).
    validate: (r) => validScore(r.score) != null && Array.isArray(r.rulings) && rulesOnAll(setAside, r.rulings),
  });
}

// The handoff of a round's upheld findings. The stage's orchestrator decides, once per check, whether it fixes them itself
// or the fixer does (findings about the production change still go back to the implement stage under
// prCheck.returnToImplementation); where each round's fix goes and what it reuses is asked for every round, as a later
// round's findings name other code (ctx.guidance: the fixer's task carries it, and the next round's critics check the fix
// against it). The judge who ruled is another agent run; the critics judge the fix next round.
async function fixHandoff(config, ctx, round, upheld) {
  const ask = {
    section: 'prCheck',
    stage: 'PR check',
    story: ctx.story?.key ?? ctx.id,
    work: 'fixing the findings the judge upheld, on the pull request\'s branch',
    context: `Upheld findings of round ${round}:\n${upheld.map((f) => `- ${f.id} [${f.severity}] ${f.title ?? ''}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''}`).join('\n')}`,
    run: (o) => runAgentAsync(config, { ...o, cwd: ctx.workRoot, timeoutSec: Math.min(300, config.prCheck.timeoutSec) }),
    cwd: ctx.workRoot,
  };
  const reused = Boolean(ctx.orchestrator);
  ctx.orchestrator ??= await decide(config, { ...ask, delegateTo: 'the PR check fixer (`pr-check-fixer`)', guidance: true });
  ctx.guidance = (reused ? await guide(config, ask) : ctx.orchestrator).guidance ?? [];
}

// D-C8-4: the fixer may run the e2e specs; under `implement run` it does so on a leased slot of its own, never on
// slot 0 (which the teststack refuses to agents there). No slot free: it works without a stack and says so. With a
// stack (a slot, or slots off), in harness mode it loads the story's scenario itself before the specs.
export function fixerStackLines(config, story, env) {
  const load = harnessLoadsScenario(config) && story?.scenario ? [`Run \`${scenarioLoadCommand(config, story)}\` after \`factory teststack up\` and before each run of the e2e specs.`] : [];
  if (env.TESTSTACK_SLOT) return ['', [`Your test stack is slot ${env.TESTSTACK_SLOT} (TESTSTACK_SLOT, ${env.TESTSTACK_URL}); \`factory teststack up\` and the e2e specs use it.`, ...load].join(' ')];
  if (wantsSlot(config)) return ['', 'No test stack slot is free for you: do not start a stack; feature verification runs the e2e specs after your fix.'];
  return load.length ? ['', ...load] : [];
}

async function fixRound(config, ctx, files, round, upheld, { fresh = '', onGuidance = () => {} } = {}) {
  writeJson(files.rulingsAbs, { round, upheld });
  const before = git(ctx.workRoot, ['rev-parse', 'HEAD']).stdout.trim();
  await fixHandoff(config, ctx, round, upheld);
  // Saved before the fixer runs: a check interrupted after the fix commits resumes with the guidance the fix had.
  onGuidance();
  // A fresh attempt is the fixer's: whoever fixed so far did not get there.
  const selfDo = ctx.orchestrator.decision === 'self' && !fresh ? ctx.orchestrator : null;
  const guidance = guidanceText(ctx.guidance);
  const slotConfig = { ...config, root: ctx.workRoot };
  const fixer = (env) => callAgent(config, ctx, files, {
    role: 'fixer',
    agent: PR_CHECK_FIXER,
    label: 'fixer',
    mode: 'write',
    timeoutSec: config.prCheck.fixTimeoutSec,
    env,
    selfDo,
    task: [header(config, ctx, round, files), '', '## Fix these upheld findings', '', `Also in ${files.rulingsFile}.`, '', json(upheld), ...(fresh ? ['', fresh] : []), ...(guidance ? ['', guidance] : []), ...fixerStackLines(slotConfig, ctx.story, env), ...(ctx.council ? ['', councilActionsText({ refuse: 'put the finding in `notFixed`', owns: false }), '', fixDeclarationText(fixesFile(ctx.workRoot, config.stateDir, { stage: 'prCheck', story: ctx.story?.key ?? 'pr' }), upheld)] : [])].join('\n'),
    validate: (r) => Array.isArray(r.fixed),
  });
  const leased = await withAgentSlot(slotConfig, ctx.story.key, fixer, undefined, { stage: 'pr-check fixer', owner: `pr-check-fixer-${ctx.id}`, waitSec: 300 });
  const result = leased?.noSlot ? await fixer({}) : leased;
  // Whoever fixed (the fixer, or the orchestrator doing its work), with a council or the panel: a protected test the fix
  // deleted or changed (another story's, a kept regression test, a case that alone covers a line) is put back before
  // the commit; the next round's critics judge the restored code, and the run log says what came back.
  const keys = (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key);
  const restoredTests = guardProtectedTests({ cwd: ctx.workRoot, from: before, keys, cases: keys.flatMap((k) => planCases(ctx.workRoot, ctx.plansDir, k)) });
  if (restoredTests.length) log(`round ${round}: restored ${restoredTests.length} protected test file(s) the fixer changed: ${restoredTests.map((v) => `${v.file} (${v.reasons.join('; ')})`).join(', ')}`);
  // Plan cases the fixer added or changed for these findings are kept through any re-plan (council C5).
  const touched = [...new Set([...git(ctx.workRoot, ['diff', '--name-only', 'HEAD']).stdout.split('\n'), ...git(ctx.workRoot, ['ls-files', '--others', '--exclude-standard']).stdout.split('\n')].filter(Boolean))];
  const fixedIds = Array.isArray(result?.fixed) && result.fixed.length ? result.fixed.map(String) : upheld.map((f) => f.id);
  const kept = stampKeptCases(touched, fixedIds, { read: (f) => (fs.existsSync(path.join(ctx.workRoot, f)) ? fs.readFileSync(path.join(ctx.workRoot, f), 'utf8') : null), write: (f, t) => writeText(path.join(ctx.workRoot, f), t) });
  if (kept.length) log(`round ${round}: ${kept.length} plan case(s) the fixer wrote are kept for ${fixedIds.join(', ')}`);
  let commit = commitFixes(config, ctx, `${ctx.story.key}: PR check round ${round} fixes\n\nFixes upheld PR check findings: ${upheld.map((f) => f.id).join(', ')}`);
  // The fixer's change ends with the checks every implementation change gets (dogfood C4): no formatting-only hunks on
  // lines it does not otherwise change, and CI's lint clean on the changed lines. What they find goes back to the
  // fixer once, in the same round.
  const checks = commit ? afterFixChecks(ctx, before) : [];
  if (checks.length) {
    log(`round ${round}: the fix fails ${checks.length} check(s) CI or the review would; the fixer fixes them`);
    await callAgent(config, ctx, files, {
      role: 'fixer',
      agent: PR_CHECK_FIXER,
      label: 'fixer-checks',
      mode: 'write',
      timeoutSec: config.prCheck.fixTimeoutSec,
      selfDo,
      task: [header(config, ctx, round, files), '', '## Fix these problems in your last change', '', json(checks)].join('\n'),
      validate: (r) => Array.isArray(r.fixed),
    });
    commit = commitFixes(config, ctx, `${ctx.story.key}: PR check round ${round} fixes (lint and formatting)`) ?? commit;
  }
  return { ...(restoredTests.length ? { restoredTests } : {}), fixed: result?.fixed ?? [], notFixed: result?.notFixed ?? [], notes: Array.isArray(result?.notes) ? result.notes.filter((n) => n && typeof n.field === 'string' && typeof n.text === 'string') : [], summary: result?.summary ?? '', commit };
}

// Formatting-only hunks the fix made, and CI's changed-line lint, as findings for the fixer.
export function afterFixChecks(ctx, before, { hunks = formattingOnlyHunks, lint = changedLineLint } = {}) {
  const out = hunks(ctx.workRoot, before).map((h, i) => ({ id: `HYG-${i + 1}`, title: 'Whitespace or line breaks changed on a line the fix does not otherwise change', evidence: `${h.file}: lines ${h.lines}`, fix: 'Restore these lines exactly as they were.' }));
  const errors = ctx.baseRev ? lint(ctx.workRoot, ctx.baseRev) : [];
  errors.forEach((e, i) => out.push({ id: `LINT-${i + 1}`, title: "CI's lint reports a problem on a changed line", evidence: e.slice(0, 2000), fix: "Fix the reported lines to the repository's formatter and linter rules, without changing behavior." }));
  return out;
}

function roundFiles(ctx, round, { clean = true } = {}) {
  const roundAbs = path.join(ctx.runDir, `round-${round}`);
  if (clean) fs.rmSync(roundAbs, { recursive: true, force: true });
  fs.mkdirSync(roundAbs, { recursive: true });
  return {
    round,
    roundAbs,
    roundDir: rel(ctx, roundAbs),
    prFile: rel(ctx, path.join(ctx.runDir, 'context', 'pr.md')),
    framesFile: rel(ctx, path.join(ctx.runDir, 'context', 'frames.json')),
    diffFile: rel(ctx, path.join(roundAbs, 'diff.patch')),
    debateAbs: path.join(roundAbs, 'debate.json'),
    debateFile: rel(ctx, path.join(roundAbs, 'debate.json')),
    coverageFile: rel(ctx, path.join(roundAbs, 'coverage.json')),
    rulingsAbs: path.join(roundAbs, 'rulings.json'),
    rulingsFile: rel(ctx, path.join(roundAbs, 'rulings.json')),
    previousRulings: round > 1 ? rel(ctx, path.join(ctx.runDir, `round-${round - 1}`, 'rulings.json')) : null,
  };
}

// Lenses that sit again on every changed tree, never carried: the acceptance lens (every ticket line is rated again,
// council C7) and the fixed clean-code seat, which judges every line written, code and tests alike (GEN-16).
const sitsEveryRound = (m) => m.lens === 'acceptance' || Boolean(m.fixed);
const alwaysSits = (ctx, lens) => isAcceptanceLens(ctx, lens) || stageCritic(ctx, lens, CLEAN_CODE_LENS) || Boolean(lensInfo(ctx, lens)?.member?.fixed);

// Lenses a fix could not have changed, from round 2 on (cost, dogfood C2): the design critic when the last fix
// touched no frontend file, the video critic when the frames are the ones it judged and the fix touched no spec
// or frontend file. Only a lens that scored 10 with nothing upheld is carried; acceptance, flow and style (the
// code itself) always run again.
export function carryOver(ctx, history, gitImpl) {
  const last = history[history.length - 1];
  if (!last?.fix?.commit || !last.lensScores) return {};
  const changed = String(gitImpl(ctx.workRoot, ['diff', '--name-only', `${last.fix.commit}^`, last.fix.commit]).stdout ?? '').split('\n').filter(Boolean);
  if (!changed.length) return {};
  const ui = changed.some((f) => ctx.frontendHit?.(f));
  const specs = changed.some((f) => /(^|\/)(e2e|tests?)\//.test(f));
  const framesSame = ctx.videoKey && last.videoKey === ctx.videoKey;
  const clean = (lens) => last.lensScores[lens] === 10 && !last.upheld.some((f) => f.lens === lens);
  const carry = {};
  // A fix that addressed only minor findings re-runs only the lenses those findings were on (cost, dogfood C4): a lens
  // that scored 10 with nothing upheld is carried, except acceptance (council C7): every round that can end PASS or
  // ACCEPTED rates every ticket line against the code it ends on.
  // A council member's scope: test files for test-value, frontend files for ui, the production code for the others; it is
  // carried only when the fix touched nothing in it, on both paths.
  const outOfScope = (m) => !changed.some((f) => (m.lens === 'test-value' ? /(^|\/)(e2e|tests?)\/|\.(spec|test)\./.test(f) : m.lens === 'ui' ? Boolean(ctx.frontendHit?.(f)) : !/(^|\/)(e2e|tests?)\/|\.(spec|test)\.|^\.factory\//.test(f)));
  const memberOf = (lens) => lensInfo(ctx, lens)?.member ?? null;
  if (last.upheld.length && last.upheld.every((f) => f.severity === 'minor')) {
    for (const lens of Object.keys(last.lensScores)) {
      if (alwaysSits(ctx, lens) || !clean(lens)) continue;
      const m = memberOf(lens);
      if (m ? outOfScope(m) : !stageCritic(ctx, lens, 'video') || (!ui && !specs && framesSame)) carry[lens] = 10;
    }
    return carry;
  }
  // The stage's own design and video critics, found by what they are, not by name (a member may be named `design`).
  for (const lens of Object.keys(last.lensScores)) {
    if (stageCritic(ctx, lens, 'design') && clean(lens) && !ui) carry[lens] = 10;
    if (stageCritic(ctx, lens, 'video') && clean(lens) && !ui && !specs && framesSame) carry[lens] = 10;
  }
  // A council member need not sit again when its last score passed, nothing it raised was upheld, and the fix touched
  // nothing it judges (dogfood C14: every member re-sat every round). Its scope: test files for test-value, frontend
  // files for ui, the production code for the others. Never the acceptance lens: every ticket line is rated again.
  for (const m of ctx.council?.members ?? []) {
    const lens = m.name;
    if (!(lens in last.lensScores) || sitsEveryRound(m)) continue;
    const passed = last.lensScores[lens] >= ctx.council.councilPassScore && !last.upheld.some((f) => f.lens === lens);
    if (passed && outOfScope(m)) carry[lens] = last.lensScores[lens];
  }
  return carry;
}

const LATE = Symbol('late');

// The critics of a round, in parallel. Without a council every one is waited for, as always. With one, a non-blocking
// member is not: once every other critic has answered, a non-blocking member still running is marked LATE, and its
// review, when it comes, goes to ctx.councilLate as feedback for the next round (its score is never recorded).
async function critiques(config, ctx, files, round, lenses, previousUpheld) {
  const runs = lenses.map((lens) => critique(config, ctx, files, round, lens, previousUpheld));
  if (!ctx.council && ctx.panelShadow) shadowCritique(config, ctx, files, round);
  if (!ctx.council || (ctx.council.intercom?.enabled && round === 1)) return { lenses, reviews: await Promise.all(runs) };
  const nonBlocking = (lens) => lensInfo(ctx, lens).member?.blocking === false;
  const settled = new Map();
  runs.forEach((p, i) => p.then((r) => settled.set(i, r), () => settled.set(i, null)));
  await Promise.all(runs.filter((_, i) => !nonBlocking(lenses[i])));
  await new Promise((resolve) => setImmediate(resolve));
  const reviews = runs.map((p, i) => {
    if (settled.has(i)) return settled.get(i);
    const member = lensInfo(ctx, lenses[i]).member;
    log(`round ${round}: council member ${member.name} (non-blocking) is still running; its review will be feedback for the next round`);
    const pending = p.then((review) => {
      if (review) ctx.councilLate.push({ member, status: 'ok', findings: review.findings.filter((f) => f && typeof f === 'object').map((f) => normalizeCouncilFinding({ ...f, text: f.title ?? f.detail }, member)) });
    }, () => {});
    (ctx.councilPending ??= new Set()).add(pending);
    pending.then(() => ctx.councilPending.delete(pending));
    return LATE;
  });
  return { lenses, reviews };
}

// The council's findings of a round, merged (council.mjs mergeCouncil), as debate findings: one per defect, on the lens
// of the first member that raised it, with every member's evidence. Minor, outvoted and protected findings go in as
// minor; findings inside a region an upheld rewrite deletes are left out (the rewrite replaces them).
async function councilFindings(config, ctx, round, lenses, reviews, ids, lateMembers = [], carried = {}) {
  const results = lateMembers.map((member) => ({ member, status: 'late', reason: 'not waited for (non-blocking)' }));
  // A member carried over (carryOver) counts with its last score and nothing new, and the record says so.
  for (const [lens, score] of Object.entries(carried)) {
    const member = lensInfo(ctx, lens).member;
    if (member) results.push({ member, status: 'ok', score, verdict: 'APPROVED', summary: 'carried over: nothing it judges changed since its last passing round', findings: [], reason: 'carried over' });
  }
  const failedLenses = [];
  lenses.forEach((lens, i) => {
    const member = lensInfo(ctx, lens).member;
    if (!member) return;
    const review = reviews[i];
    if (!review) {
      const why = unavailableReason(ctx.councilRuns[lens]);
      results.push({ member, status: why ? 'unavailable' : 'failed', reason: why ?? 'no valid result' });
      // A failed blocking member scores 0; an unavailable one under onUnavailable "report", or a non-blocking one, is left out.
      if (member.blocking && !(why && ctx.council.onUnavailable === 'report')) failedLenses.push(lens);
      return;
    }
    results.push({ member, status: 'ok', score: memberScore(review), verdict: null, summary: String(review.summary ?? ''), searches: review.searches, ...(ctx.council.intercom?.enabled ? { rawResult: review } : {}), findings: review.findings.filter((f) => f && typeof f === 'object').map((f) => normalizeCouncilFinding({ ...f, text: f.title ?? f.detail }, member)), followUps: review.followUps });
  });
  const keys = (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key);
  const cases = keys.flatMap((k) => planCases(ctx.workRoot, ctx.plansDir, k));
  // A split is ruled by the PR check judge in one bounded read-only turn that sees only the escalation record.
  const intercom = await runIntercomDiscussion({
    config,
    council: ctx.council,
    results,
    subject: ctx.story?.key ?? 'pr',
    stage: 'prCheck',
    round,
    repoRoot: ctx.workRoot,
    reviewed: ctx.baseRev,
    readOnly: councilReadOnly(config, ctx.workRoot),
    run: (m, task, o) => runAgentAsync(config, { name: lensInfo(ctx, m.name).agent, task, mode: 'read', entry: m.entry, cwd: ctx.workRoot, timeoutSec: config.prCheck.timeoutSec, usage: { stage: 'pr-check', story: ctx.story?.key ?? null, round, step: `intercom-${m.name}` }, extraEnv: memberRunEnv(m), intercom: o?.intercom ?? null }),
    // A split in the members' discussion is ruled by the stage's orchestrator, not by the judge.
    ruler: (task) => runAgentAsync(config, { ...orchestratorRun(config, 'prCheck'), task, mode: 'read', cwd: ctx.workRoot, timeoutSec: Math.min(300, setting(config, 'prCheck.timeoutSec')), usage: { stage: 'pr-check', story: ctx.story?.key ?? null, round, step: 'intercom-ruling' } }),
  });
  const mergeOpts = { protect: (f) => testProtection(f, { keys, cases }), feedback: ctx.councilLate?.take() ?? [], changed: changedSince(ctx.workRoot, ctx.baseRev, git), earlier: ctx.councilMemory ?? null, root: ctx.workRoot, settled: ctx.gate.settles, ...(intercom ? { intercom } : {}) };
  // A scope objection on lines declared for an earlier upheld finding stands unless every blocking member accepts, asked
  // fresh and read-only, that the finding's agreed fix requires it (council.mjs adjudicate).
  const merged = await adjudicate({
    config,
    council: ctx.council,
    merged: mergeCouncil(ctx.council, results, mergeOpts),
    remerge: (adjudications) => mergeCouncil(ctx.council, results, { ...mergeOpts, adjudications }),
    run: (m, task) => runAgentAsync(config, { name: lensInfo(ctx, m.name).agent, task, mode: 'read', entry: m.entry, cwd: ctx.workRoot, timeoutSec: config.prCheck.timeoutSec, usage: { stage: 'pr-check', story: ctx.story?.key ?? null, round, step: `adjudication-${m.name}` }, extraEnv: memberRunEnv(m) }),
    stage: 'prCheck',
    story: ctx.story?.key ?? 'pr',
    round,
    retries: config.agent.resultParseRetries,
    readOnly: councilReadOnly(config, ctx.workRoot),
  });
  const findings = [];
  // Feedback from a non-blocking member (the shadow seat, on time or late) never reaches the debate, the judge or the
  // fixer, where a ruling could uphold or raise it: it is a follow-up of the round. A finding the council discussion
  // disposed of never reaches them either.
  const feedback = merged.notes.filter((x) => x.feedback).map((f) => ({ id: f.id ?? null, lens: f.member ?? null, title: String(f.text ?? f.title ?? '').split('\n')[0].slice(0, 200), reason: `feedback from non-blocking council member ${f.member ?? (f.members ?? []).join(', ')}; never judged` }));
  // ... and recorded as that member's findings, marked feedback, with no outcome (council r4, sol-26).
  try {
    const rows = merged.notes.filter((x) => x.feedback).map((f, k) => ({ id: f.id ?? `FEEDBACK-${round}-${k + 1}`, members: f.members?.length ? f.members : [f.member], severity: f.severity, action: f.action, file: f.file, line: f.line }));
    const byName = new Map((ctx.council.members ?? []).map((m) => [m.name, m]));
    recordPrCheckRound(config, { story: ctx.story?.key ?? ctx.id, round, check: ctx.checkRun, findings: rows, upheld: [], seatOf: (name) => seatFacts(config, byName.get(name) ?? { name }), judge: null, outcomes: false, feedback: true });
  } catch (error) {
    log(`round ${round}: the council's feedback was not recorded: ${error.message}`);
  }
  // One the harness took for old code (outsideChange) goes to the judge as a problem set aside: as a finding its demotion
  // would stand whatever the judge ruled.
  for (const f of [...merged.findings, ...merged.notes.filter((x) => !x.supersededBy && !x.disposition && !x.feedback && !x.outsideChange)]) {
    const lens = lenses.find((l) => lensInfo(ctx, l).member?.name === f.member) ?? lenses.find((l) => lensInfo(ctx, l).member?.blocking !== false) ?? lenses[0];
    const fix = f.action === 'rewrite' ? rewriteText(f) : f.action === 'delete-test' ? `Delete the test ${f.test || '(named in the evidence)'}${f.file ? ` in ${f.file}` : ''}: it adds no protection.` : f.fix;
    const why = f.protected ? ` Not acted on: ${f.protected}.` : f.notUpheld ? ` Not upheld: ${f.notUpheld}.` : f.feedback ? ` Feedback from non-blocking council member ${f.member}.` : '';
    findings.push(normalizeFinding({ ...f, title: f.title || f.text, detail: `${f.detail || f.text || ''}${contestedText(f)}${why}${f.members?.length > 1 ? ` Raised by ${f.members.join(', ')}.` : ''}`.trim(), fix }, lens, ids.ofCritic(lensInfo(ctx, lens).code, f)));
  }
  return { findings, failedLenses, merged, results, feedback };
}

// The council's pass for a PR check round, after the debate and the judge: no failed blocking member, every blocking
// member's lens scored prCheck.councilPassScore or more by the judge (the same value a council of one passes at), and no
// upheld finding that blocks (minor, outvoted and protected findings never block); contradictions between members become
// questions for the ticket's owner. Recorded with the members' own scores.
export function councilOutcome(config, ctx, round, lenses, council, scored) {
  const { merged } = council;
  const blocks = (f) => f.severity !== 'minor' && !f.notUpheld && !f.protected;
  for (const [i, c] of (merged.contradictions ?? []).entries()) {
    scored.questions.push({ id: `council-contradiction-${round}-${i + 1}`, title: `Council members contradict each other: ${String(c.subject).slice(0, 120)}`, question: c.positions.map((p) => `${p.member}: ${p.action} (${String(p.evidence ?? '').slice(0, 200)})`).join('; '), reason: 'the members disagree and the evidence has not settled it' });
  }
  // An owner question of the council discussion ends the check (runPrCheck): no fixing round can answer it.
  for (const [i, q] of (merged.ownerQuestions ?? []).entries()) {
    scored.questions.push({ id: `council-intercom-${round}-${i + 1}`, title: `Council discussion: ${q.findingId}`, question: q.question, reason: q.reason, discussion: true });
  }
  // The pass: decidePass, the one decision every way out of a round uses (a carried-over lens counts with its score).
  Object.assign(scored, decidePass(config, ctx, { ...scored, failedLenses: council.failedLenses }, council));
  // The judge's upheld findings are what the council upheld this round (council.mjs councilMemory).
  if (!merged.error) ctx.councilMemory?.remember(scored.upheld.filter(blocks));
  recordCouncilRound(config, { stage: 'prCheck', story: ctx.story.key, check: ctx.checkRun, stories: checkStories(ctx), round, council: ctx.council, merged: { ...merged, pass: scored.pass, ruled: scored.ruled } });
}

// A critic of the panel (the PR check's council of one) as a seat: its lens key, its agent's pool entry, and the council
// lens it judges (CRITIC_LENS). The panel's rounds, usage rows and findings name it the same way.
function panelSeat(config, ctx, lens) {
  const info = lensInfo(ctx, lens);
  // The clean-code critic runs on the clean-code seat's entry; the other critics on the panel's.
  const picked = info === LENSES[CLEAN_CODE_LENS] ? ctx.panelCleanCode?.entry ?? null : ctx.panelEntry ?? null;
  const e = info?.agent ? entryFor(config, { name: info.agent, entry: picked }) : null;
  return { name: lens, entry: e?.name ?? null, cli: e?.cli ?? null, model: e?.model ?? null, family: e?.family ?? null, lens: CRITIC_LENS[String(lens).replace(/-critic(?:-\d+)?$/, '')] ?? null, blocking: true };
}

// The clean-code seat in a panel round's record: marked fixed, with the searches its critic made (the council's own
// seats get theirs from mergeCouncil).
const seatTrace = (seat, review) => (seat.lens === CLEAN_CODE_LENS ? { fixed: true, ...(Number.isInteger(review?.searches) ? { searches: review.searches } : {}) } : {});

// The panel's round in council-rounds.jsonl, each critic a seat, so a council of one counts in the scorecard as a
// council of several does (councilOutcome records those).
function recordPanelRound(config, ctx, round, lenses, failedLenses, scored, reviews = [], setAsideSaid = []) {
  try {
    const shadow = ctx.panelShadow ? [{ ...ctx.panelShadow, blocking: false }] : [];
    const seats = [...lenses.map((lens) => panelSeat(config, ctx, lens)), ...shadow];
    const council = { ...councilFor(config, 'prCheck', { subject: ctx.story?.key ?? ctx.id }), members: seats };
    // The shadow is never waited for: `late` in the record, as a non-blocking council member is.
    const members = seats.map((m) => ({ name: m.name, cli: m.cli, model: m.model, lens: m.lens, blocking: m.blocking !== false, status: m.blocking === false ? 'late' : failedLenses.includes(m.name) ? 'failed' : 'ok', score: m.blocking === false ? null : scored.lensScores?.[m.name] ?? null, ...seatTrace(m, reviews[lenses.indexOf(m.name)]) }));
    recordCouncilRound(config, { stage: 'prCheck', story: ctx.story?.key ?? ctx.id, check: ctx.checkRun, stories: checkStories(ctx), round, council, merged: { pass: scored.pass, score: scored.score, members, findings: (scored.upheld ?? []).filter((f) => f.severity !== 'minor'), notes: [], followUps: setAsideSaid, ruled: scored.ruled } });
  } catch (error) {
    log(`round ${round}: the panel's round was not recorded: ${error.message}`);
  }
}

// The PR check's council records: each critic's findings (a council member's seat, or the stage's own critic on its
// agent's pool entry), the judge's ruling on each with the judge's entry, and the misses of the upheld ones.
// Every ticket the check covers (a shared PR: --stories, --epic), as its records name them.
const checkStories = (ctx) => (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key);

// The tickets a finding is about: those of the check it names (a multi-ticket check's critics name the key in its
// `requirement`), else every ticket of the check.
export function findingTickets(ctx, f) {
  const keys = (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key);
  const text = [f.requirement, f.title, f.detail].filter(Boolean).join(' ');
  const named = keys.filter((k) => new RegExp(`(^|[^A-Za-z0-9-])${escapeRe(k)}([^A-Za-z0-9-]|$)`, 'i').test(text));
  return named.length ? named : keys;
}

function recordPrCheckFindings(config, ctx, round, findings, scored, rulings = []) {
  try {
    const story = ctx.story?.key ?? ctx.id;
    const seatOf = (lens) => {
      if (ctx.panelShadow && lens === ctx.panelShadow.name) return seatFacts(config, ctx.panelShadow);
      const info = lensInfo(ctx, lens);
      if (info?.member) return seatFacts(config, info.member);
      const p = panelSeat(config, ctx, lens);
      return { seat: p.name, entry: p.entry, model: p.model, family: p.family, lens: p.lens };
    };
    const j = entryFor(config, { name: 'pr-check-judge' });
    recordPrCheckRound(config, { story, round, check: ctx.checkRun, findings, upheld: scored.upheld, seatOf, judge: { entry: j.name, model: j.model ?? null, family: j.family }, rulings });
    // An upheld finding is an escaped defect of the tickets it names, recorded once per check run (council r4, sol-29).
    for (const f of scored.upheld ?? []) for (const k of findingTickets(ctx, f)) recordMisses(config, { story: k, lens: seatOf(f.lens).lens, source: 'prCheck', finding: String(f.id), check: ctx.checkRun });
  } catch (error) {
    log(`round ${round}: the council findings were not recorded: ${error.message}`);
  }
}

// The council's pass decides: every blocking member at prCheck.councilPassScore or more and no blocking finding standing
// (result.pass, from the merge); a council of one is the critic panel, judged on the judge's score and upheld findings.
// Minor never blocks.
// Every critic must have taken part and the judge must have judged: a failed lens or a round with no valid ruling never
// passes, whatever the pass score (it may be 0).
export const prCheckPassed = (config, result) => result.pass ?? decidePass(config, null, result).pass;
// `--until`: a round may end the loop as ACCEPTED with lesser findings left only when it was judged, every critic took
// part, and there is something to defer (with nothing upheld, only the pass score passes).
export const prCheckAccepted = (result, { mustFix }) => result.judged !== false && !(result.failedLenses ?? []).length && result.upheld.length > 0 && !result.upheld.some(mustFix);

// A clean-code critic's raw finding carries the mark that holds it blocking on every path (GEN-16).
const markCleanCode = (ctx, lens, raw) => (lensInfo(ctx, lens) === LENSES[CLEAN_CODE_LENS] ? { ...raw, cleanCode: true } : raw);

// The judge's rulings without what this check leaves alone, and those findings (`settled`):
// - A problem a worth-it checkpoint put off, which the judge names (`ruledAs`), or whose words say it. It stands only for
//   what may never be put off or for new evidence, and the judge says which: its severity does not count, because it calls
//   every visible error blocking. A harm it does not name stands too. No follow-up: the ruling is one.
// - A minor finding that only a change to the app's code resolves. The councils passed that code, and polish is not worth
//   the risk of changing it now: a follow-up. Not an error a user hits, nor one on a line of the ticket.
function settleRuled(ctx, findings, rulings) {
  const settled = [];
  const whyLeft = (r, f) => {
    if (String(r.harm ?? '').trim().toLowerCase() === 'other') {
      const why = [f.title, f.detail].map((text) => ctx.gate.settles({ ...f, sameAs: r.ruledAs || f.sameAs, text, harm: r.harm, newEvidence: r.newEvidence })).find(Boolean)?.why;
      if (why) return { harm: r.harm, reason: `${why}; the judge would have upheld it: ${r.reason ?? ''}` };
    }
    const text = [f.title, f.detail, r.reason].join(' ');
    const polish = (r.severity ?? f.severity) === 'minor' && resolvesGiven(r).join() === 'code' && !f.cleanCode && !describesUserError(text) && !describesWeakerAuthz(text);
    return polish && !ctx.fixesMinor(f) && !acceptanceLensesOf(ctx).includes(f.lens) ? { followUp: f.title, reason: `minor, and only a change to the app's code resolves it: ${r.reason ?? ''}` } : null;
  };
  return {
    settled,
    rulings: rulings.map((r) => {
      const f = r?.ruling === 'upheld' ? findings.find((x) => x.id === String(r.id)) : null;
      const left = f && whyLeft(r, f);
      if (!left) return r;
      settled.push(f);
      return { id: r.id, ruling: 'dismissed', ...left };
    }),
  };
}

export async function runRound(config, ctx, round, previousUpheld, { carry = {} } = {}) {
  const files = roundFiles(ctx, round);
  try {
    files.lint = ctx.baseRev ? changedLineLint(ctx.workRoot, ctx.baseRev) : null;
  } catch {
    files.lint = null;
  }
  try {
    files.analysis = ctx.baseRev ? await reportFor(config, 'prCheck', { cwd: ctx.workRoot, base: ctx.baseRev }) : null;
    if (files.analysis) recordAnalysis(config, { story: ctx.story?.key ?? null, stage: 'pr-check', round, report: files.analysis });
  } catch (error) {
    log(`static analysis not run: ${error.message}`);
    files.analysis = null;
  }
  ctx.diff = prDiff(config, ctx);
  writeText(path.join(files.roundAbs, 'diff.patch'), `${ctx.diff.stat}\n${ctx.diff.diff}`);
  const seated = activeLenses(ctx).filter((l) => !(l in carry));
  log(`round ${round}: critics ${seated.join(', ')}${Object.keys(carry).length ? `; carried over: ${Object.keys(carry).join(', ')} (nothing they judge changed)` : ''}`);

  // What earlier rounds of this check upheld, for every member and for the merge (council.mjs councilMemory).
  if (ctx.council) ctx.councilMemory = councilMemory({ file: memoryFile(config.root, config.stateDir, { stage: 'prCheck', story: ctx.story?.key ?? 'pr' }), cwd: ctx.workRoot, round, fixes: fixesFile(ctx.workRoot, config.stateDir, { stage: 'prCheck', story: ctx.story?.key ?? 'pr' }), settled: ctx.gate.settles });
  const all = await critiques(config, ctx, files, round, seated, previousUpheld);
  // A non-blocking council member still running when the blocking critics have answered is not waited for (its result
  // is feedback for the next round): this round goes on without its lens.
  const lenses = all.lenses.filter((l, i) => all.reviews[i] !== LATE);
  const reviews = all.reviews.filter((r) => r !== LATE);
  const findings = [];
  const coverage = {};
  const failedLenses = [];
  const ids = findingIds({ check: ctx.check, round, earlier: previousUpheld });
  // A council: the members' findings are merged (same defect once, every member's evidence, blockQuorum) before the debate.
  const council = ctx.council ? await councilFindings(config, ctx, round, lenses, reviews, ids, all.lenses.filter((l, i) => all.reviews[i] === LATE).map((l) => lensInfo(ctx, l).member), carry) : null;
  if (council) {
    findings.push(...council.findings);
    failedLenses.push(...council.failedLenses);
  }
  reviews.forEach((review, i) => {
    const lens = lenses[i];
    if (council && lensInfo(ctx, lens).member) {
      if (review) coverage[lens] = { score: Number(review.score), summary: review.summary ?? '', coverage: Array.isArray(review.coverage) ? review.coverage : [], sideEffects: Array.isArray(review.sideEffects) ? review.sideEffects.map((x) => String(x).trim()).filter(Boolean).slice(0, 20) : [] };
      return;
    }
    if (!review) {
      failedLenses.push(lens);
      return;
    }
    coverage[lens] = { score: Number(review.score), summary: review.summary ?? '', coverage: Array.isArray(review.coverage) ? review.coverage : [], sideEffects: Array.isArray(review.sideEffects) ? review.sideEffects.map((x) => String(x).trim()).filter(Boolean).slice(0, 20) : [] };
    for (const raw of review.findings) {
      if (!raw || typeof raw !== 'object') continue;
      findings.push(normalizeFinding(markCleanCode(ctx, lens, raw), lens, ids.ofCritic(lensInfo(ctx, lens).code, raw, lens)));
    }
  });

  await debate(config, ctx, files, round, findings, lenses);
  const asideLenses = lenses.filter((l) => !acceptanceLensesOf(ctx).includes(l));
  const demoted = (council?.merged.followUps ?? []).filter((u) => u.demoted).map((u) => ({ title: u.title, reason: u.reason, by: u.member }));
  const saidAside = [...reviews.flatMap((review, i) => followUpsGiven(review).map((u) => ({ ...u, by: lenses[i] }))), ...demoted];
  // One a critic raised again as a finding is ruled on as that finding.
  const setAside = asideLenses.length ? openSetAside(config, (ctx.tickets ?? [ctx.story]).filter(Boolean).map((t) => t.key), saidAside).filter((x) => !findings.some((f) => f.id === x.id)) : [];
  const ownHand = ownHandChecks(config, ctx.pr?.body, checkStories(ctx));
  const verdict = await judge(config, ctx, files, round, lenses, findings, coverage, failedLenses, previousUpheld, setAside, ownHand);
  // One that is upheld goes on as a finding.
  if (verdict) findings.push(...setAsideFindings(setAside, asideLenses));
  if (!verdict) log(`round ${round}: the judge gave no ruling; every finding not withdrawn stands`);
  const raised = new Set(findings.map((f) => f.id));
  const { rulings, settled } = settleRuled(ctx, findings, (verdict?.rulings ?? []).map((r) => (r?.id && !raised.has(String(r.id)) ? { ...r, id: ids.ofGap(String(r.id)) } : r)));
  // Findings, rulings and coverage rows about the CI checks a CI fixing round is waiting on are the CI wait's to verify.
  const aboutCi = (x) => (ctx.ciFixIds ?? []).some((id) => new RegExp(`\\b${id}\\b`).test([x?.title, x?.detail, x?.requirement, x?.reason, x?.ref].filter(Boolean).join(' ')));
  const keptFindings = ctx.ciFixIds?.length ? findings.filter((f) => !aboutCi(f)) : findings;
  const keptRulings = ctx.ciFixIds?.length ? rulings.filter((r) => !aboutCi(r)) : rulings;
  // The lenses of what the CI wait took out: its findings', and its rulings' (a coverage gap's id names its lens).
  const filteredLenses = ctx.ciFixIds?.length ? [...new Set([...findings.filter(aboutCi).map((f) => f.lens), ...rulings.filter(aboutCi).map((r) => findings.find((f) => f.id === String(r.id))?.lens ?? /^(.+)-coverage-/.exec(String(r.id))?.[1]).filter(Boolean)])] : [];
  if (ctx.ciFixIds?.length) for (const c of Object.values(coverage)) c.coverage = (c.coverage ?? []).filter((row) => !aboutCi(row));
  // The judge's scores describe what is left alone too.
  filteredLenses.push(...settled.map((f) => f.lens));
  const scored = scoreRound({ lenses, findings: keptFindings, rulings: keptRulings, judgeLensScores: verdict?.lensScores ?? {}, judgeScore: verdict ? verdict.score : null, overallCaps: keptRulings.length === rulings.length, gapId: ids.ofGap, filteredLenses, judged: Boolean(verdict), failedLenses, coverage, acceptanceLenses: acceptanceLensesOf(ctx) });
  const setAsideSaid = saidAside.map(({ by, ...u }) => ({ ...u, member: by }));
  // What the panel's shadow said so far: follow-ups of the round, never part of its verdict.
  if (!council && ctx.panelShadow) {
    (ctx.roundFindings ??= {})[round] = findings;
    scored.followUps = [...(scored.followUps ?? []), ...takeShadow(config, ctx, round)];
  }
  if (council?.feedback?.length) scored.followUps = [...(scored.followUps ?? []), ...council.feedback];
  // A carried-over lens keeps its last score (10, nothing upheld) without a critic run; it counts in the pass decision.
  for (const [lens, score] of Object.entries(carry)) scored.lensScores[lens] = score;
  scored.ruled = verdict ? { ...setAsideRulings(rulings), followUps: scored.followUps, handChecks: scored.handChecks.map((h) => h.what) } : null;
  if (council) councilOutcome(config, ctx, round, lenses, council, scored);
  else {
    Object.assign(scored, decidePass(config, ctx, { ...scored, failedLenses }));
    recordPanelRound(config, ctx, round, lenses, failedLenses, scored, reviews, setAsideSaid);
  }
  // Every finding of the round, who raised it, and the judge's ruling on it (council-findings.jsonl); an upheld finding
  // also counts as a miss against the earlier councils that passed for the ticket, by its lens.
  recordPrCheckFindings(config, ctx, round, withoutSetAside(keptFindings), scored, keptRulings);
  writeJson(files.rulingsAbs, { round, score: scored.score, lensScores: scored.lensScores, summary: verdict?.summary ?? '', upheld: scored.upheld, questions: scored.questions ?? [], rulings });
  return {
    round,
    files,
    lenses,
    failedLenses,
    findings,
    ...scored,
    pass: scored.pass,
    ...(council ? { councilError: council.merged.error ?? null } : {}),
    rulings,
    hand: verdict ? handRulings(ownHand, Array.isArray(verdict.handChecks) ? verdict.handChecks : []) : null,
    summary: verdict?.summary ?? (failedLenses.length ? `critics failed: ${failedLenses.join(', ')}` : ''),
    diffHash: sha(ctx.diff.diff),
    // Behaviour the diff changes outside the ticket's lines, as the critics list it (council C7), and the shared test,
    // build and CI files it changes, from the diff itself (council C12: a critic missed one): the PR body lists both.
    sideEffects: [...new Set([...Object.values(coverage).flatMap((c) => c.sideEffects ?? []), ...infraSideEffects(diffStatus(ctx.workRoot, ctx.baseRev), { patterns: infraPatterns(config) })])],
  };
}

// prCheck.infraPaths (regular expressions): the shared test, build and CI file patterns.
const infraPatterns = (config) => (Array.isArray(config.prCheck?.infraPaths) ? config.prCheck.infraPaths.map((p) => new RegExp(p)) : INFRA_PATTERNS);

// The finding details the lessons process (scripts/feature-verification/lib/lessons.mjs) learns from: upheld findings
// teach the implementer (round 1) or the fixer (a finding it failed to fix), dismissed ones teach the
// critic that raised them.
export function lessonFields(result, previousUpheld = []) {
  const clip = (v, n = 300) => (v ? String(v).slice(0, n) : '');
  const earlier = new Set(previousUpheld.map((f) => f.id));
  const rulings = new Map((result.rulings ?? []).filter((r) => r && r.id).map((r) => [String(r.id), r]));
  return {
    upheld: result.upheld.map((f) => ({
      id: f.id,
      lens: f.lens,
      severity: f.severity,
      title: clip(f.title, 200),
      detail: clip(f.detail),
      requirement: clip(f.requirement, 200),
      evidence: clip(f.evidence, 200),
      repeat: earlier.has(f.id),
    })),
    // A problem another reviewer set aside is nobody's dismissed finding: it teaches no critic to keep quiet.
    dismissed: withoutSetAside(result.findings)
      .filter((f) => rulings.has(f.id) && rulings.get(f.id).ruling !== 'upheld')
      .map((f) => ({ id: f.id, lens: f.lens, severity: f.severity, title: clip(f.title, 200), reason: clip(rulings.get(f.id).reason) })),
  };
}

// Runs rounds until one passes or the progress gate ends the check (progress-gate.mjs): a finding that comes back or a
// fixer that changes nothing gets one fresh attempt. Without fixing, one round is the whole check. `onProgress` gets the
// loop state after each critique and each fix; passing it back as `resume` continues an interrupted
// check from there (a fix that was cut short runs again, unless it was already committed).
// `until` (a severity: 'blocking' or 'major') also ends a fixing loop as ACCEPTED once a round upholds nothing at
// or above it: the delivery fix mode fixes what matters before the PR opens and reports the rest.

// What a PR check round's record (pr-checks.jsonl) says it is about: the time, the target and its story, and for an epic
// PR its stories and epic.
const checkRecordOf = (ctx) => ({ ts: nowIso(), target: ctx.id, story: ctx.story.key, ...(ctx.multi ? { stories: ctx.tickets.map((t) => t.key), epic: ctx.epic?.key ?? null } : {}) });

// How the PR check seats its council on ctx: a full council debates; a sole or shadow seat runs the classic panel, its
// critics on the sole member's entry, the shadow beside it and the clean-code critic on the clean-code seat's entry.
function seatPanel(ctx, council) {
  const panel = council.sole || council.shadow;
  const seat = (pred) => (panel ? council.members.find(pred) ?? null : null);
  Object.assign(ctx, { council: panel ? null : council, panelCouncil: panel ? council : null, panelEntry: seat((m) => m.sole)?.entry ?? null, panelShadow: seat((m) => m.shadow), panelCleanCode: seat(isCleanCodeSeat) });
}

// A round's result as the progress gate takes it. The judge ruled on every finding, so what it upheld is what stands, on the
// lens that raised it; a critic that failed said nothing of its earlier ones. What `--until` accepts (`mustFix`) uses up
// nobody's fresh attempt.
const gateFacts = ({ upheld, lensScores = {}, failedLenses = [] }, mustFix) => ({
  council: { members: Object.entries(lensScores).map(([name, score]) => (failedLenses.includes(name) ? { name, blocking: true, status: 'failed', score: null } : { name, blocking: true, status: 'ok', score })) },
  open: upheld.filter(mustFix).map((f) => ({ ...f, member: f.member ?? f.lens, text: `${f.title} ${f.detail ?? ''}`.trim() })),
});

export async function runPrCheck(config, ctx, { fix, resume = null, onProgress = () => {}, afterFix = null, afterNotes = null, until = null, fixLenses = [], delivered = false }) {
  // A finding about an open ticket line is always fixed, whatever --until says (council C7).
  const mustFix = (f) => !until || f.criterion || severityAtLeast(f.severity, until) || fixLenses.includes(f.lens);
  // Minor findings in the app's code are fixed where somebody asks for them: a bug fix merges by itself only at 10/10.
  const { bugFixMinSeverity, fixMinSeverity } = config.prCheck;
  const asksForMinor = [until, ctx.story?.type === 'bug' ? bugFixMinSeverity : fixMinSeverity].includes('minor');
  ctx.fixesMinor = (f) => asksForMinor || fixLenses.includes(f.lens);
  // The PR check's council: its members replace the critics (councilLenses). A council of one is the stage's own critic
  // panel (the critics, the defender and the judge), which reviews every lens; it passes at prCheck.councilPassScore.
  // Its critics run on the entry the orchestrator picked for the seat (else each on its own), and a shadow seat beside
  // it runs as a non-blocking critic whose findings are feedback (critiques).
  // The council the caller seated, else the seats the stage's orchestrator picks once for the ticket (kept).
  const subject = ctx.story?.key ?? ctx.id;
  if (!ctx.council) await selectCouncil(config, 'prCheck', { subject, shape: ticketShape({ key: subject, ui: Boolean(ctx.isFrontend) }), run: (o) => runAgentAsync(config, { ...o, cwd: ctx.workRoot, timeoutSec: 300 }) });
  const council = ctx.council ?? councilFor(config, 'prCheck', { subject });
  seatPanel(ctx, council);
  ctx.councilLenses = councilLenses(ctx.council);
  ctx.councilRuns = {};
  ctx.councilLate = lateBox();
  ctx.plansDir ??= config.featureVerification.plansDir;
  const maxRounds = config.prCheck.maxCouncilRounds;
  const history = resume?.history ?? [];
  let previousUpheld = resume?.previousUpheld ?? (ctx.openBefore ?? []).filter((f) => !isCiFinding(f));
  // One check run, kept across a resume: the next check of the ticket starts at round 1 again, so its council records
  // carry the run (council-findings.jsonl `check`; the scorecard joins on it).
  ctx.checkRun = resume?.checkRun ?? ctx.checkRun ?? `${Date.now().toString(36)}-${process.pid.toString(36)}`;
  // Each check is a loop of its own, so what a check before the PR opened went through says nothing about a CI round. What
  // the tickets' checkpoints put off holds in every one, and in a report round, which is no loop. The cap is this loop's to
  // keep: a fix that changed nothing is a round of the gate and none of the critics.
  const gate = openGate(config, { stage: 'prCheck', story: subject, stories: [...checkStories(ctx), ctx.epic?.key].filter(Boolean), step: ctx.checkRun, cwd: ctx.workRoot, cap: Infinity, log });
  ctx.gate = gate;
  let verdict = 'FAIL';
  let reason = '';
  const head = () => git(ctx.workRoot, ['rev-parse', '--short', 'HEAD']).stdout.trim();
  // The last fix's guidance is saved with the round (council r3, sol-07): a resumed check's critics judge that fix against
  // what its writer was told, as an uninterrupted one's do.
  if (resume?.guidance) ctx.guidance = resume.guidance;
  const save = (round, phase) => onProgress({ round, phase, history, previousUpheld, head: head(), checkRun: ctx.checkRun, guidance: ctx.guidance ?? [] });

  // Fixes the round's upheld findings; returns why the loop must stop, if it must. `gated`: a fixer that changes nothing
  // gets the fresh attempt at once, as no critic has anything new to judge.
  const applyFix = async (entry, files, round, { gated = true } = {}) => {
    entry.fix = await fixRound(config, ctx, files, round, entry.upheld, { fresh: gate.freshText, onGuidance: () => save(round, 'fix') });
    log(`round ${round}: fixer ${entry.fix.commit ? `committed ${entry.fix.commit}` : 'changed nothing'}`);
    // The next round judges the fixed code with fresh evidence: feature verification verifies (and records
    // again) what the fix made stale, and the video frames are extracted again from those recordings.
    // Otherwise a video finding the fixer fixed is judged on frames from before the fix, round after round.
    if (entry.fix.commit && afterFix) await afterFix(entry);
    if (entry.fix.commit) return null;
    // A fix that only corrects the story's Implementation Notes (the fixer gives the text; the harness writes it) has no
    // commit but is progress: the next round reads the corrected story.
    if (entry.fix.notes?.length && afterNotes) {
      await afterNotes(entry);
      return null;
    }
    if (entry.fix.notFixed.length >= entry.upheld.length) return 'the fixer could not fix the upheld findings without a human decision';
    if (!gated) return null;
    const { action, reason: why } = gate.after({ noChange: { reason: entry.fix.summary } });
    return action === 'stop' ? why : applyFix(entry, files, round);
  };

  let start = 1;
  if (resume) {
    start = resume.round + 1;
    log(`resuming at round ${resume.phase === 'fix' ? `${resume.round} (fix)` : start}`);
    if (resume.phase === 'fix') {
      const entry = history[history.length - 1];
      const now = head();
      if (now !== resume.head) entry.fix = { fixed: [], notFixed: [], summary: 'committed before the check was interrupted', commit: now };
      else {
        ctx.diff = prDiff(config, ctx);
        // A report round is this check's first, so the gate hears of it. CI's findings and a bot's comments are no critic's:
        // their one fixing round is followed by a check of the change, whatever the fixer did.
        const gated = entry.upheld.some((f) => !isCiFinding(f));
        if (gated && gate.nextRound() === 1) gate.after(gateFacts(entry, mustFix));
        reason = (await applyFix(entry, roundFiles(ctx, resume.round, { clean: false }), resume.round, { gated })) ?? '';
      }
      if (reason) verdict = 'ESCALATED';
      // A bot's comments the fixer changed nothing for: the PR is what its last check passed, so none sits now, and the
      // comments are for a person to read.
      // In a whole check of a delivered PR the critics sit all the same.
      const declined = !entry.fix.commit && isCommentRound(history);
      const stands = declined && !delivered;
      if (declined) [verdict, reason] = stands ? ['ACCEPTED', 'the fixer changed nothing for the bot\'s comments'] : ['FAIL', ''];
      // A CI finding (a red or retried check, seeded by the CI gate) is verified by the CI wait after the push, never by a
      // critic, who cannot see CI (council C8 proof: the check after a CI fix re-raised CI-1 and every CI fix escalated).
      previousUpheld = entry.upheld.filter((f) => !isCiFinding(f));
      ctx.ciFixIds = entry.upheld.filter(isCiFinding).map((f) => f.id);
      save(resume.round, 'done');
      // A fix round seeded from earlier findings (a report round, a CI gate's red or retried tests) is a check of its
      // own: recorded with the seed's score and what the fixer did, escalated or not (council C7: #120's escalated CI
      // fix round left no record, so the gate kept reading the last 10/10).
      if (resume.seeded && !stands) {
        appendJsonl(metricsFile(config, PR_CHECKS_FILE), {
          ...checkRecordOf(ctx),
          round: resume.round,
          score: Number.isFinite(entry.score) ? entry.score : null,
          lensScores: entry.lensScores ?? {},
          raised: entry.upheld.length,
          withdrawn: 0,
          questions: [],
          seeded: true,
          pass: false,
          upheld: entry.upheld.map(({ id, lens, severity, title }) => ({ id, lens, severity, title })),
          fix: { commit: entry.fix?.commit ?? null, fixed: entry.fix?.fixed ?? [], notFixed: (entry.fix?.notFixed ?? []).map((n) => ({ id: n.id, reason: String(n.reason ?? '').slice(0, 1000) })) },
          ...(reason ? { escalated: true, reason } : {}),
        });
      }
    }
  }
  for (let round = start; round <= maxRounds && !reason; round++) {
    // The check after a CI fixing round runs before CI re-runs on the fixed head: the video critic would judge recordings
    // made before the fix, and nobody can see the new CI result yet. The CI wait after the push re-records and checks
    // both (council C8 proof, #167: the check escalated on a stale video and an 'unverifiable' CI row).
    // With a council, the stage's own design and video critics carry over as they do without one (a fix that cannot have
    // changed what they judge), and so does a member whose last score passed and whose scope the fix did not touch
    // (carryOver); other members sit again.
    const videoCritic = activeLenses(ctx).find((k) => stageCritic(ctx, k, 'video'));
    const own = { ...carryOver(ctx, history, git), ...(ctx.ciFixIds?.length && videoCritic ? { [videoCritic]: 10 } : {}) };
    const memberNames = new Set((ctx.council?.members ?? []).map((m) => m.name));
    const carry = ctx.council ? Object.fromEntries(Object.entries(own).filter(([lens]) => memberNames.has(lens) || stageCritic(ctx, lens, 'design') || stageCritic(ctx, lens, 'video'))) : own;
    const result = await runRound(config, ctx, round, previousUpheld, { carry });
    const entry = { round, score: result.score, pass: result.pass, lensScores: result.lensScores, raised: result.findings.length, upheld: result.upheld, followUps: result.followUps ?? [], handChecks: result.handChecks ?? [], hand: result.hand, questions: result.questions ?? [], failedLenses: result.failedLenses, summary: result.summary, videoKey: ctx.videoKey ?? null, sideEffects: result.sideEffects ?? [] };
    history.push(entry);
    appendJsonl(metricsFile(config, PR_CHECKS_FILE), {
      ...checkRecordOf(ctx),
      round,
      score: result.score,
      // The round's pass decision (decidePass): what the review gate's confidence reads, never the bare score.
      pass: Boolean(result.pass),
      lensScores: result.lensScores,
      raised: result.findings.length,
      withdrawn: result.findings.filter((f) => f.status === 'withdrawn').length,
      questions: (result.questions ?? []).map((q) => ({ id: q.id, title: q.title, question: q.question })),
      // The last check's findings (round 1) went to no fixer of this one.
      ...lessonFields(result, history.length > 1 ? previousUpheld : []),
    });
    log(`round ${round}: ${result.score}/10 (${Object.entries(result.lensScores).map(([l, s]) => `${l} ${s}`).join(', ')}); ${result.upheld.length} upheld of ${result.findings.length} raised`);

    // An owner question ends the check once nothing major is left to fix: the fixer cannot answer it. One from the
    // council discussion ends it at once (later rounds hold no discussion, so it would be lost).
    if ((result.questions ?? []).length && (!fix || !result.upheld.some((f) => f.severity !== 'minor') || result.questions.some((q) => q.discussion))) {
      verdict = 'QUESTION';
      reason = `needs an owner decision: ${result.questions.map((q) => `${q.id} ${q.title}`).join('; ')}`;
      break;
    }
    if (result.councilError) {
      verdict = 'ESCALATED';
      reason = `PR check council: ${result.councilError}`;
      break;
    }
    if (prCheckPassed(config, result)) {
      verdict = 'PASS';
      if (fix) gate.passed(gate.nextRound(), 'council');
      break;
    }
    if (!fix) break;
    if (until && prCheckAccepted(result, { mustFix })) {
      verdict = 'ACCEPTED';
      reason = `nothing ${until} or worse${fixLenses.length ? ` and nothing on ${fixLenses.join(', ')}` : ''} is upheld; ${result.upheld.length} lesser finding(s) reported`;
      break;
    }
    const decided = gate.after(gateFacts(entry, mustFix));
    log(`round ${round}: ${decided.reason}${decided.action === 'fresh' ? '; a fresh attempt follows' : ''}`);
    if (decided.action === 'stop' || round === maxRounds) {
      verdict = 'ESCALATED';
      reason = decided.action === 'stop' ? decided.reason : `the council did not pass (${config.prCheck.councilPassScore}/10 with no blocking finding) after ${maxRounds} rounds`;
      break;
    }
    if (result.upheld.length) {
      save(round, 'fix');
      reason = (await applyFix(entry, result.files, round)) ?? '';
      if (reason) verdict = 'ESCALATED';
    }
    previousUpheld = result.upheld;
    if (!reason) save(round, 'done');
  }
  // A round for a bot's comments, or a check of a delivered PR (`delivered`), leaves nothing for a person to settle here: a
  // fix it did not accept never reaches the PR.
  if (verdict === 'ESCALATED' && !isCommentRound(history) && !delivered) {
    const last = history[history.length - 1];
    escalate(config, { key: ctx.id }, 'pr-check', reason, [gate.history(), '', ...last.upheld.map((f) => `- [${f.severity}] ${f.id} (${f.lens}) ${f.title}: ${f.fix}`)].join('\n').trim());
  }
  // The panel's shadow is never waited for: stopped if still running, what it already said becomes follow-ups.
  if (ctx.panelShadow) {
    stopShadow(ctx);
    const said = takeShadow(config, ctx, history.length);
    if (said.length && history.length) history[history.length - 1].followUps = [...(history[history.length - 1].followUps ?? []), ...said];
  }
  // A non-blocking member that answered after the last round: its findings are not lost but become follow-ups of the
  // check (dogfood C14: such a result was simply unused).
  if (ctx.councilPending?.size) {
    const grace = Number(setting(config, 'council.lateGraceSec')) * 1000;
    await Promise.race([Promise.allSettled([...ctx.councilPending]), new Promise((r) => setTimeout(r, grace).unref?.())]);
  }
  const late = ctx.councilLate?.take?.() ?? [];
  if (late.length && history.length) {
    const last = history[history.length - 1];
    last.followUps = [...(last.followUps ?? []), ...late.flatMap((r) => (r.findings ?? []).map((f) => ({ id: f.id ?? null, lens: r.member?.name ?? null, title: String(f.text ?? f.title ?? '').split('\n')[0].slice(0, 200), reason: `late feedback from non-blocking council member ${r.member?.name}` })))];
  }
  return { verdict, reason, history };
}
