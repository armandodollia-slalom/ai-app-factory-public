// The worth-it checkpoint: is each problem a review still holds open worth fixing now? After the first rounds that did not
// pass, the implementer makes its case for each one (fix or skip), and a judge that neither reviewed nor wrote the code
// rules: fix it now, leave it as a follow-up, or drop it. The progress gate (progress-gate.mjs) says when, keeps the
// rulings and takes what was put off out of later rounds. See docs/ai-pipeline/council.md.
import { CLEAN_CODE_LENS, ruleIdOf } from './clean-code.mjs';
import { councilReadOnly, raisedItems, sameId, treeFingerprint } from './council.mjs';
import { git } from './git.mjs';
import { poolEntry } from './pool.mjs';
import { describesCrash, describesWeakerAuthz } from './user-errors.mjs';
import { extractResult, log as defaultLog, sha } from './util.mjs';

const given = (v) => (Array.isArray(v) ? v.map(given).join(', ') : typeof v === 'string' ? v.trim() : '');

// agents/shared/harms.md says what each is.
const PROTECTED_HARM = { data: 'lost or wrong data', security: 'security', crash: 'a crash', ticket: 'something the ticket asks for' };
// What a harm somebody named protects, or null. Only `other` protects nothing: whoever writes "data loss" means it.
const protectedBy = (harm) => {
  const name = given(harm).toLowerCase();
  return !name || name === 'other' ? null : PROTECTED_HARM[name] ?? `its harm is given as "${given(harm)}"`;
};
// From the strictest: a group of rulings on one problem has the first of these that one of them has.
const OUTCOMES = ['fix-now', 'follow-up', 'drop'];

// Why a problem may never be put off, or null. `problem` is a merged finding or one reviewer's item; any reviewer's word
// that it is one of these counts. A seat's lens says nothing, since a seat stamps it on all it raises, and neither does
// endless loading: it is a nuisance, not a crash.
export function neverSkip(problem) {
  if (problem.harness) return 'the harness checks it';
  for (const item of [problem, ...raisedItems(problem)]) {
    if (item.cleanCode || (item.lens === CLEAN_CODE_LENS && ruleIdOf(item))) return 'a clean-code breach always blocks';
    if (protectedBy(item.harm)) return protectedBy(item.harm);
    if (['acceptance', 'design'].includes(item.category)) return PROTECTED_HARM.ticket;
    const words = [item.title, item.text, item.issue].filter(Boolean).join(' ');
    if (describesCrash(words)) return PROTECTED_HARM.crash;
    if (describesWeakerAuthz(words)) return PROTECTED_HARM.security;
  }
  return null;
}

// A finding in one line, for a person.
export const titleOf = (f) => String(f.title || f.text || f.issue || f.id).split('\n')[0].slice(0, 160);

// The judge's ruling on one problem, as it counts. To put a problem off takes a complete ruling and nobody against it: the
// failure to fear is a judge that waves things through.
function rulingOn(problem, cases, answer) {
  const own = answer.filter((r) => sameId(r?.id, problem.id));
  const [r = {}] = own;
  const ruling = Object.fromEntries(['harm', 'likelihood', 'effect', 'cost', 'reason'].map((k) => [k, given(r[k])]));
  const caseHarm = cases.find((c) => sameId(c?.id, problem.id))?.harm;
  const against = own.length !== 1 ? (own.length ? 'the judge ruled on it twice' : 'the judge did not rule on it')
    : !OUTCOMES.includes(r.outcome) ? `the judge's outcome "${given(r.outcome)}" is none`
    : r.outcome === 'fix-now' ? null
    : neverSkip(problem) ?? protectedBy(ruling.harm) ?? protectedBy(caseHarm)
      ?? (Object.values(ruling).every(Boolean) ? null : 'the ruling is not complete');
  return { ...ruling, outcome: against ? 'fix-now' : r.outcome, forced: against, sameAs: given(r.sameAs) };
}

// Every id a ruling is known by: its own, and those of the rulings it took over.
export const idsOf = (ruling) => [ruling.id, ...(ruling.replaces ?? [])];

// The rulings of a checkpoint: { id, title, raised, outcome, harm, likelihood, effect, cost, reason, forced, problems (the
// ids of the problems it settles), replaces (the ids of other rulings in force that are the same problem), evidenceUsed (it
// is the ruling on a reviewer's `newEvidence`) }. `problems`: the open findings; `cases`: the implementer's; `answer`: the
// judge's; `inForce`: the ticket's earlier rulings (rulingsInForce). Whatever the judge's `sameAs` connects is one group,
// and so is whatever a reviewer raised as a ruling in force. A group has one outcome, the strictest, and one id: that of a
// ruling in force in it, else one of its own.
export function settleRulings(problems, cases, answer, inForce, { story }) {
  const groups = problems.map((problem) => ({ members: [{ problem, ...rulingOn(problem, cases, answer) }], earlier: [] }));
  const holds = (group, id) => group.members.some((m) => sameId(m.problem.id, id)) || group.earlier.some((r) => sameId(r.id, id));
  const ruledAs = (id) => inForce.find((r) => sameId(r.id, id));
  for (const { problem, sameAs } of groups.flatMap((g) => g.members)) {
    const mine = groups.find((g) => holds(g, problem.id));
    for (const id of [...raisedItems(problem).flatMap((item) => [item.id, item.sameAs]).filter(ruledAs), sameAs]) {
      const other = groups.find((g) => g !== mine && holds(g, id));
      mine.earlier = [...new Set([...mine.earlier, ...(other?.earlier ?? []), ruledAs(id)].filter(Boolean))];
      if (!other) continue;
      mine.members.push(...other.members);
      groups.splice(groups.indexOf(other), 1);
    }
  }
  return groups.map(({ members, earlier }) => {
    const [strictest] = [...members, ...earlier].sort((a, b) => OUTCOMES.indexOf(a.outcome) - OUTCOMES.indexOf(b.outcome));
    const [{ problem }] = members;
    const items = members.flatMap((m) => raisedItems(m.problem));
    const [kept, ...others] = [...new Set(earlier.flatMap(idsOf))];
    const { outcome, harm, likelihood, effect, cost, reason, forced = null } = strictest;
    return {
      id: kept ?? `LATER-${sha(`${story}\u0000${problem.file ?? ''}\u0000${problem.text ?? problem.issue}`, 8).toUpperCase()}`,
      title: titleOf(problem),
      // With the words of the rulings it takes over, so the problem is known by them too.
      raised: [...items.map(({ member, id, file, line, text }) => ({ member, id: id ?? null, file: file ?? null, line: line ?? null, text })), ...earlier.flatMap((r) => r.raised)]
        .filter((was, i, all) => all.findIndex((x) => x.member === was.member && x.file === was.file && x.text === was.text) === i),
      outcome, harm, likelihood, effect, cost, reason, forced,
      problems: members.map((m) => m.problem.id),
      ...(others.length ? { replaces: others } : {}),
      ...(items.some((item) => item.newEvidence) || earlier.some((r) => r.evidenceUsed) ? { evidenceUsed: true } : {}),
    };
  });
}

// The ticket's rulings, from its council records in order: the latest per id, without those whose problem was raised again
// since with cause (a gate record's `reopened`). Each with its `round` and its `record`, and `evidenceUsed`: it was
// reopened or ruled on with new evidence before, so new evidence does not do it again.
export function rulingsOf(records) {
  const latest = new Map();
  const used = new Set();
  for (const record of records) {
    for (const ruling of record.kind === 'checkpoint' ? record.rulings ?? [] : []) {
      for (const id of idsOf(ruling)) latest.delete(id);
      if (ruling.evidenceUsed) used.add(ruling.id);
      latest.set(ruling.id, { ...ruling, round: record.round, record });
    }
    for (const id of record.kind === 'gate' ? record.reopened ?? [] : []) {
      latest.delete(id);
      used.add(id);
    }
  }
  return [...latest.values()].map((r) => ({ ...r, evidenceUsed: used.has(r.id) }));
}
// The ones that put a problem off.
export const rulingsInForce = (records) => rulingsOf(records).filter((r) => r.outcome !== 'fix-now');

const listed = (problems) => problems.flatMap((p) => [
  `#### \`${p.id}\`${p.file ? ` (${p.file}${p.line ? `:${p.line}` : ''})` : ''}`,
  '',
  ...raisedItems(p).map((item) => `- ${item.member ? `${item.member}: ` : ''}${item.text ?? p.text ?? p.issue}${item.fix ? ` Fix asked for: ${item.fix}` : ''}${item.evidence ? ` Evidence: ${item.evidence}` : ''}${item.newEvidence ? ` New evidence since it was put off: ${item.newEvidence}` : ''}`),
  '',
]);
const shared = ({ ticket, diff, history, problems }) => [
  '### What the ticket asks for', '', ticket, '',
  '### The review rounds so far', '', history || '(this is the first)', '',
  '### The change', '', '````diff', diff, '````', '',
  '### The open problems', '', ...listed(problems),
];

// The implementer's task: its case for each problem (the CASE mode of both implementers, agents/shared/checkpoint-case.md).
export const caseTask = (facts) => ['You are in CASE mode (read-only). The review of your change goes round. Make your case for each open problem: is it worth fixing now?', '', ...shared(facts)].join('\n');

// The judge's task (agents/checkpoint-judge.agent.md).
export const judgeTask = ({ cases, inForce, ...facts }) => [
  'Rule on each open problem of this review: is it worth fixing now?',
  '',
  ...shared(facts),
  '### The implementer\'s case (the author\'s view)',
  '',
  ...facts.problems.map((p) => {
    const c = cases.find((x) => sameId(x?.id, p.id));
    return `- \`${p.id}\`: ${c ? JSON.stringify({ ...c, id: undefined }) : 'the implementer made no case'}`;
  }),
  '',
  ...(inForce.length ? ['### Rulings in force', '', 'Problems of this ticket that were put off before. When one above is the same problem, name its id in `sameAs`.', '', ...inForce.map((r) => `- \`${r.id}\` (${r.outcome}): ${r.title}`), ''] : []),
].join('\n');

const listIn = (output, key) => {
  const raw = extractResult(output ?? '');
  return Array.isArray(raw?.[key]) ? raw[key].filter((x) => x && typeof x === 'object') : null;
};
// What the agents may not touch: the checkout as it is, and where it stands.
const stateOf = (config, cwd) => `${git(cwd, ['rev-parse', 'HEAD']).stdout.trim()} ${treeFingerprint(cwd, councilReadOnly(config, cwd).exclude)}`;

// Holds a checkpoint on the open problems of a round: { fixNow, putOff }, the findings as they were given. `run({ role:
// 'case' | 'judge', task })` is the stage's own agent call and returns { output, entry }. When an agent changed the
// checkout, the judge gave no readable answer or the rulings cannot be recorded, it was not held: everything is to be
// fixed now, and nothing is undone, because the review also judges uncommitted work.
export async function runCheckpoint(config, { gate, stage, story, round, open, ticket, diff, cwd, run, log = defaultLog }) {
  const problems = open.filter((f) => !neverSkip(f));
  if (!problems.length) return { fixNow: open, putOff: [] };
  const before = stateOf(config, cwd);
  const facts = { ticket, diff, history: gate.history(), problems };
  const cases = listIn((await run({ role: 'case', task: caseTask(facts) })).output, 'cases') ?? [];
  const inForce = gate.rulings();
  let judge = {};
  let answer = null;
  for (let i = 0; i <= config.agent.resultParseRetries && !answer; i++) {
    judge = await run({ role: 'judge', task: judgeTask({ ...facts, cases, inForce }) });
    answer = listIn(judge.output, 'rulings');
  }
  const failed = !answer ? 'the judge gave no readable answer' : stateOf(config, cwd) !== before ? 'an agent changed the checkout' : null;
  const rulings = failed ? [] : settleRulings(problems, cases, answer, inForce, { story });
  const kept = gate.recordRulings({ round, judge: { entry: judge.entry ?? null, model: poolEntry(config, judge.entry)?.model ?? null }, ...(failed ? { failed } : {}), rulings });
  if (failed || !kept) {
    log(`${stage} round ${round}: the worth-it checkpoint was not held (${failed ?? 'its rulings could not be recorded'}); every open problem is to be fixed now`);
    return { fixNow: open, putOff: [] };
  }
  const later = rulings.filter((r) => r.outcome !== 'fix-now').flatMap((r) => r.problems);
  // Of the problems asked about: a harness fact beside them may have one of their ids.
  const putOff = problems.filter((f) => later.includes(f.id));
  log(`${stage} round ${round}: worth-it checkpoint: ${rulings.map((r) => `${r.title} (${r.id}): ${r.outcome}${r.forced ? `, because ${r.forced}` : ''}`).join('; ')}`);
  return { fixNow: open.filter((f) => !putOff.includes(f)), putOff };
}
