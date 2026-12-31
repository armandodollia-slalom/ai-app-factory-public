// The progress gate: is a review loop getting anywhere? After every round that did not pass it says whether the loop
// goes on, gets one fresh attempt or stops for a person, from what the reviewers and git say. It runs no agent.
// See docs/ai-pipeline/council.md.
import path from 'node:path';
import { idsOf, neverSkip, rulingsInForce, rulingsOf, titleOf } from './checkpoint.mjs';
import { COUNCIL_FILE, changedSince, councilRecords, earlierItems, raisedItems, raisersOf, sameId, sameProblem, similar, touchesChange, treeSnapshot } from './council.mjs';
import { git } from './git.mjs';
import { setting } from './settings.mjs';
import { metricsFile } from './state.mjs';
import { appendJsonl, log as defaultLog, nowIso } from './util.mjs';

// Rounds in a row with nothing but harness facts, or without a verdict, that are too many. They say nothing about the
// reviewers' problems, so the rule's comparison would let them go on up to the cap.
const MAX_IDLE_ROUNDS = 3;

const isJudged = (r) => r.saw === 'council' && r.decision !== 'no-verdict';
const reviewersOwn = (findings) => findings.filter((f) => !f.harness);
const isHarnessRound = (r) => r.saw === 'harness' || (r.open.length > 0 && !reviewersOwn(r.open).length);
// How many of the last rounds in a row are `kind`, with the one being decided.
const inARow = (rounds, kind) => rounds.length - rounds.findLastIndex((r) => !kind(r));

const quoted = (findings) => findings.map((f) => `"${titleOf(f)}"`).join(', ');
const count = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

// What became of each problem the last fix had to answer, as { problem, fate }: the first of these that one of its
// reviewers' items has (council.mjs earlierItems). 'back', 'ruled' (its dispute was settled this round, which has a bound
// of its own), 'unanswered' (the reviewer gave no answer), 'unmentioned' (gone, though nobody said so) or 'gone'. A
// reviewer that raised it is believed before any likeness of ids or words, so a reworded problem is not new and a new one
// on the same line is not old.
const FATES = ['back', 'ruled', 'unanswered', 'unmentioned', 'gone'];
function fatesOf(problems, { open, elsewhere = [], said = [], rulings = [], absent = [] }) {
  const standing = reviewersOwn(open);
  const fateOf = ({ problem, own, word, answer, again, held }) => {
    // Still there, and no longer this loop's.
    if (elsewhere.includes(answer)) return 'gone';
    const ruling = rulings.find((r) => sameId(r.id, problem.id) && r.ruling !== 'overruled')?.ruling;
    // An accepted dispute settles what its reviewers accepted. What one of them still raises is back.
    if (ruling) return ruling === 'accepted' && again ? 'back' : 'ruled';
    if (held) return 'back';
    if (word) return 'gone';
    if (answer || standing.some((f) => raisedItems(f).some((r) => sameId(r.id, own.id)))) return 'back';
    return absent.includes(own.member) ? 'unanswered' : 'unmentioned';
  };
  const items = earlierItems(problems, [...standing, ...elsewhere], said);
  return reviewersOwn(problems).map((problem) => {
    const fates = items.filter((e) => e.problem === problem).map(fateOf);
    return { problem, fate: FATES.find((fate) => fates.includes(fate)) };
  });
}
const withFate = (asked, ...fates) => asked.filter((e) => fates.includes(e.fate)).map((e) => e.problem);

// Whether every reviewer that raised a problem places it in a line the last fix changed.
const inFix = (problem, changed) => Boolean(changed) && raisedItems(problem).every((own) => own.file && Number.isFinite(own.line) && touchesChange(changed, own.file, own.line));

// A round that names nothing to fix and still did not pass. The code is not the problem, so a fresh attempt at it would
// not help: the third one in a row stops the loop.
function withoutVerdict(recent, now) {
  const idle = inARow(recent, (r) => r.decision === 'no-verdict');
  const unexplained = [...(now.absent ?? []).map((name) => `${name} gave no answer`), ...Object.entries(now.unexplained ?? {}).map(([name, score]) => (typeof score === 'string' ? `${name}: ${score}` : score == null ? `${name} gave no score` : `${name} gave ${score} without a finding that blocks`))];
  const reason = `${now.saw === 'council' ? 'the council left nothing to fix and did not pass' : 'the round gave no verdict'}${unexplained.length ? ` (${unexplained.join(', ')})` : ''}`;
  return idle < MAX_IDLE_ROUNDS ? { decision: 'no-verdict', reason: `${reason}; the council sits again` } : { decision: 'no-verdict', action: 'stop', reason: `${reason}, ${idle} rounds in a row` };
}

function harnessOnly(recent, now) {
  const idle = inARow(recent, isHarnessRound);
  const reason = `only the harness's own checks stand: ${quoted(now.open)}`;
  return idle < MAX_IDLE_ROUNDS ? { decision: 'progress', reason } : { decision: 'stalled', reason: `for ${idle} rounds in a row ${reason}` };
}

// A round of the reviewers against the last one they judged.
function compared(rounds, recent, now, churnRounds) {
  const judged = rounds.filter(isJudged);
  const standing = reviewersOwn(now.open);
  const asked = fatesOf(judged.at(-1)?.open ?? [], now);
  const back = withFate(asked, 'back');
  if (back.length) return { decision: 'stalled', reason: `${count(back.length, 'problem')} came back: ${quoted(back)}` };
  const [unmentioned, unanswered] = [withFate(asked, 'unmentioned'), withFate(asked, 'unanswered')];
  const gone = [
    asked.length ? `${count(withFate(asked, 'unmentioned', 'gone').length, 'earlier problem')} gone` : 'no earlier problem to compare with',
    unmentioned.length ? ` (not mentioned by a reviewer: ${quoted(unmentioned)})` : '',
    unanswered.length ? `, no answer on ${quoted(unanswered)}` : '',
  ].join('');
  if (withFate(asked, 'ruled', 'unanswered').length || !standing.every((problem) => inFix(problem, now.changed))) return { decision: 'progress', reason: `${gone}, ${count(standing.length, 'problem')} to fix` };
  const better = now.low != null && judged.every((r) => r.low == null || now.low > r.low);
  const churning = inARow(recent.filter(isJudged), (r) => r.decision === 'churning');
  const reason = `${gone}, but every new one sits in the lines the last fix changed`;
  return better || churning < churnRounds ? { decision: 'churning', reason } : { decision: 'stalled', reason: `${reason}, ${count(churning, 'round')} in a row, and the lowest score is no better than before` };
}

function judge(rounds, now, churnRounds) {
  if (now.noChange) return { decision: 'stalled', reason: `the writer changed nothing${now.noChange.reason ? `: "${now.noChange.reason}"` : ''}` };
  // The counts start again after a fresh attempt.
  const recent = rounds.slice(rounds.findLastIndex((r) => r.action === 'fresh') + 1);
  if (!now.open.length) return withoutVerdict(recent, now);
  if (isHarnessRound(now)) return harnessOnly(recent, now);
  return compared(rounds, recent, now, churnRounds);
}

// The decision on a round that did not pass: { decision, action, reason }. `rounds` are the earlier rounds of the loop
// with their decisions. `now` is this one: `open` (what stands, harness facts included), `elsewhere` (what the round found
// and is no longer this loop's), `unexplained` (the scores no finding explains, by member), `low` (the lowest blocking
// score, null when one is missing), `said` (the members' words on the earlier problems), `absent` (the blocking members
// that gave no answer), `rulings` (on the implementer's disputes), `changed` (the lines changed since the last judged
// round, null when not known) and `noChange` (the implementer changed and disputed nothing, so nobody sat: { reason }, in
// its words).
export function decideRound(rounds, now, { cap, churnRounds, freshUsed }) {
  const { decision, reason, action = decision !== 'stalled' ? 'go-on' : freshUsed ? 'stop' : 'fresh' } = judge(rounds, now, churnRounds);
  if (action === 'stop') return { decision, action, reason: decision === 'stalled' ? `${reason}; the fresh attempt is already used` : reason };
  if (now.round >= cap) return { decision, action: 'stop', reason: `${reason}; round ${now.round} is the last one the safety cap allows` };
  return { decision, action, reason };
}

// What the merge, the implementer's task (plan.mjs formatFindings) and the reviewers read of a finding, so a resumed loop
// has all of it. Nothing of what a round decided about it: that would count again in the next one.
const KEPT = ['id', 'member', 'members', 'upheldBy', 'lens', 'severity', 'action', 'category', 'harm', 'file', 'line', 'issue', 'text', 'title', 'detail', 'fix', 'evidence', 'reasserted', 'rule', 'copies', 'cleanCode', 'test', 'deletes', 'approach', 'why', 'covers', 'resolves', 'screenshot', 'mockup', 'actual', 'diff', 'harness', 'memberEvidence'];
const MAX_TEXT = 2000;
function mapTexts(value, change) {
  if (typeof value === 'string') return change(value);
  if (Array.isArray(value)) return value.map((v) => mapTexts(v, change));
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapTexts(v, change)])) : value;
}
const keptFinding = (f) => mapTexts(Object.fromEntries(KEPT.filter((k) => f[k] != null).map((k) => [k, f[k]])), (text) => text.slice(0, MAX_TEXT));

const lowestScore = (members) => {
  const scores = members.filter((m) => m.blocking).map((m) => m.score);
  return scores.length && scores.every((score) => score != null) ? Math.min(...scores) : null;
};

const placeOf = (f) => (f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '');
const described = (f) => `\`${f.id}\`${placeOf(f)}: ${f.text || f.issue}`;

// The block a fresh attempt's task gets: every round's problems, and the trees each fix ran between.
function freshAttemptText(rounds) {
  const fixAfter = (i) => (rounds[i].tree && rounds[i + 1]?.tree ? ` (the fix that followed: \`git diff ${rounds[i].tree} ${rounds[i + 1].tree}\`)` : '');
  return [
    '### Fresh attempt',
    '',
    `The fixes so far did not work: ${rounds.at(-1).reason}. You did not write them, and you are not bound to them. Below is what each round left open and what the fix after it changed. Find out why those fixes did not solve it, then choose another approach; undo what they added when it stands in the way.`,
    '',
    ...rounds.flatMap((r, i) => [`- Round ${r.round}${fixAfter(i)}:`, ...r.open.map((f) => `  - ${described(f)}`)]),
  ].join('\n');
}

const askedAbout = (items) => (items.length
  ? [
      '### Is each of these gone?',
      '',
      'You raised these in an earlier round, and the implementer has answered them since, with a change or with a dispute. Check each one in the code as it is now, and add to your JSON object `earlierStatus: [{"id": "<its id>", "status": "gone" | "open", "why": "<what you checked, or what is still wrong>"}]`, one entry for each:',
      '',
      ...items.map((own) => `- ${described(own)}${own.fix ? ` Fix asked for: ${own.fix}` : ''}`),
      '',
      '`open` means this same problem is still there, also when the fix moved it or solved only a part of it. Raise it again as a finding too, under the same `id`, as the code stands now and with what is still wrong as its `evidence`. When you accept the implementer\'s dispute of one, say so in `disputes` and do not raise it again. A different problem is a finding with a new id, also when it sits on the same line. When a finding is one of these after all, name that id in its `sameAs`.',
    ].join('\n')
  : '');
// The last sitting's scores that no finding explains, by member. Where the harness lowered one because the member left
// something out (`asks`), that is asked for in its own words.
const unexplainedIn = ({ members }, open) => Object.fromEntries(open.filter((f) => f.unexplained).flatMap((f) => raisersOf(f).map((name) => [
  name,
  f.asks ? raisedItems(f).filter((item) => item.member === name).map((item) => item.text ?? f.text).join(' ') : f.score !== undefined ? f.score : members.find((m) => m.name === name)?.score ?? null,
])));
const askedScore = (score) => (typeof score === 'string' ? `### What your last answer left out\n\n${score}` : `### Your last score\n\nLast time you gave ${score == null ? 'no score' : `${score} without a finding that blocks`}. ${score == null ? 'Give one' : 'Name the problem behind it as a finding, or give the score the change deserves'}.`);

// What every member is told of the problems a checkpoint put off.
const askedToLeave = (rulings) => (rulings.length
  ? [
      '### Already ruled on',
      '',
      'A worth-it checkpoint put these problems off: each is a follow-up, or was dropped. Do not raise them again, neither as a finding nor in `followUps`, and do not lower your score for them. Only with new evidence, which the ruling did not know: raise the problem with its id in `sameAs` and the evidence in `newEvidence`.',
      '',
      ...rulings.map((r) => `- \`${r.id}\`${placeOf(r.raised[0] ?? {})}: ${r.title} (${r.outcome}: ${r.reason})`),
    ].join('\n')
  : '');

// Whether an item is the problem a ruling put off: by the ruling's id, by its reviewer's own id while the loop that ruled
// goes on (reviewers use ids again), or because it says nearly the same in the same file. The longer text counts: a short
// ruled one must not swallow a longer, different problem.
const RULED_TEXT = 600;
function isRuledOn(item, ruling, sameLoop) {
  if (idsOf(ruling).some((id) => sameId(item.id, id) || sameId(item.sameAs, id))) return true;
  const cut = (x) => ({ ...x, text: String(x.text ?? '').slice(0, RULED_TEXT) });
  return ruling.raised.some((was) => (sameLoop && was.member === item.member && sameId(was.id, item.id) && sameProblem(was, item))
    || (sameProblem(cut(was), cut(item)) && similar(cut(was).text, cut(item).text, 0.8, { of: Math.max })));
}

const PASSED = { council: 'the council passed', checkpoint: 'the worth-it checkpoint left nothing to fix now', 'handed-off': 'every problem left is for another stage' };

// The gate of one review loop: a stage of a story and, for a pair, its subtask (`step`). Its records are in the council
// rounds (council-rounds.jsonl, kind "gate"), so a resumed run goes on where the last one stopped, and a run from
// scratch starts with none. An action divides them: `done` (it passed) and `stop` end a run, which has one fresh attempt.
// `restart` (written when `restart` is given, a loop that begins again at round 1) starts the rounds, the comparisons and
// the cap anew within the run. A worth-it checkpoint's rulings are beside them (kind "checkpoint"), and hold for the whole
// ticket. `cwd` is the checkout the loop changes, `cap` the rounds it may take at most. `escalates`: the loop's fresh
// attempt is somebody else's, who has not answered yet (`escalate`), so none of its own rounds uses it up. `stories`: every
// ticket whose rulings hold in the loop, when it is about several.
export function openGate(config, { stage, story, stories = [story], step = null, cwd, cap, restart = false, escalates = false, log = defaultLog }) {
  const churnRounds = setting(config, 'council.gate.churnRounds');
  const firstRound = setting(config, 'council.checkpoint.firstRound');
  const everyRounds = setting(config, 'council.checkpoint.everyRounds');
  const all = councilRecords(config, stories);
  const loop = () => all.filter((r) => ['gate', 'checkpoint'].includes(r.kind) && r.stage === stage && (r.step ?? null) === step);
  const sinceMark = (...marks) => loop().slice(loop().findLastIndex((r) => marks.includes(r.action)) + 1);
  const since = (...marks) => sinceMark(...marks).filter((r) => r.kind === 'gate');
  const checkpoints = () => sinceMark('done', 'stop', 'restart').filter((r) => r.kind === 'checkpoint');
  const episode = () => since('done', 'stop', 'restart');
  // A stopped loop hands its open problems over, to be fixed and never to be compared with.
  const handedOn = () => since('done', 'restart');

  // The inner one first, when one lies inside the other.
  const checkouts = [cwd, config.root].sort((a, b) => b.length - a.length);
  // Whether the record was written.
  const append = (kind, facts) => {
    const rec = { ts: nowIso(), kind, stage, story, ...(step ? { step } : {}), ...facts };
    all.push(rec);
    try {
      // Committed with the branch: no folder of this machine.
      appendJsonl(metricsFile(config, COUNCIL_FILE), mapTexts(rec, (text) => checkouts.reduce((t, dir) => t.replaceAll(`${dir}${path.sep}`, ''), text)));
      return true;
    } catch (error) {
      log(`progress gate: could not record round ${rec.round} of ${stage}: ${error.message}`);
      return false;
    }
  };
  const record = (facts) => append('gate', { saw: 'none', tree: null, low: null, open: [], unexplained: {}, ...facts });
  const rulings = () => rulingsInForce(all);
  // The ruling that put an item off. The latest checkpoint that ruled on it counts, and there "fix now" does: of two
  // problems alike, the one put off must not take the other with it.
  const ruledOn = (item) => {
    const on = rulingsOf(all).filter((r) => isRuledOn(item, r, checkpoints().includes(r.record)));
    const latest = on.filter((r) => r.record === on.at(-1).record);
    return latest.some((r) => r.outcome === 'fix-now') ? undefined : latest[0];
  };
  // The factory's own records are committed with the change, and are no change of it.
  const sameCode = (from, to) => Boolean(from && to) && git(cwd, ['diff', '--quiet', from, to, '--', '.', `:(exclude)${config.metricsDir}`]).status === 0;

  const gate = {
    // 1, or the round after the last one.
    nextRound: () => (episode().at(-1)?.round ?? 0) + 1,
    // What the next fix must answer, the harness's facts included.
    get open() {
      return handedOn().at(-1)?.open ?? [];
    },
    get freshUsed() {
      return !escalates && since('done', 'stop').some((r) => r.action === 'fresh');
    },
    // Whether the escalation was answered.
    get escalated() {
      return since('done', 'stop').some((r) => r.decision === 'escalated');
    },
    // The fresh attempt's block for the implementer; '' when the next fix is no fresh attempt.
    get freshText() {
      return episode().at(-1)?.action === 'fresh' ? freshAttemptText(episode()) : '';
    },
    // The block of one member's task: whether each problem it raised is gone, what was ruled on, and why it is asked again;
    // '' without any.
    askText(member) {
      const mine = reviewersOwn(gate.open).flatMap(raisedItems).filter((own) => own.member === member.name);
      const { unexplained = {} } = episode().at(-1) ?? {};
      return [askedAbout(mine), askedToLeave(rulings()), Object.hasOwn(unexplained, member.name) ? askedScore(unexplained[member.name]) : ''].filter(Boolean).join('\n\n');
    },
    // The ticket's rulings in force.
    rulings,
    // The ruling that settles one reviewer's item, as the merge takes it (mergeCouncil `settled`), or null. One that may
    // never be put off stands, and so does the first that brings new evidence.
    settles(item) {
      const ruling = ruledOn(item);
      if (!ruling || neverSkip(item) || (item.newEvidence && !ruling.evidenceUsed)) return null;
      return { kind: 'put-off', why: `put off at the checkpoint after round ${ruling.round} (${ruling.id})` };
    },
    // Whether the council round being decided is one for a worth-it checkpoint: the `firstRound`-th that left reviewers'
    // problems, then every `everyRounds`-th after a checkpoint, held or not.
    checkpointDue() {
      if (!firstRound) return false;
      const last = checkpoints().at(-1);
      if (last?.round === gate.nextRound()) return false;
      const rounds = episode().filter((r) => isJudged(r) && !isHarnessRound(r) && r.round > (last?.round ?? 0)).length + 1;
      return rounds >= (last ? everyRounds : firstRound);
    },
    // Keeps a checkpoint's rulings; false when they could not be written, and then none of them holds.
    recordRulings(facts) {
      const written = append('checkpoint', facts);
      if (!written) all.pop();
      return written;
    },
    // Whether a council already judged exactly this code. A round in which nobody sat, because nothing had changed, does
    // not change that.
    unchanged() {
      const last = handedOn().findLast((r) => !(r.saw === 'none' && r.decision !== 'no-verdict'));
      return Boolean(last && isJudged(last)) && sameCode(last.tree, treeSnapshot(cwd));
    },
    // Whether the next round is the council's alone: the last one gave no verdict, and the code is not the reason.
    get sitsAgain() {
      return episode().at(-1)?.decision === 'no-verdict';
    },
    // Decides a round that did not pass and records it. `council`: the merged result when one sat. `open`: what is left
    // for this loop to fix after the stage's own steps. `elsewhere`: what those steps handed to another stage. `rulings`:
    // on the implementer's disputes (disputes.mjs). `noChange`: { reason }, nobody sat, because the implementer changed and
    // disputed nothing. `tree`: the code the round judged, when something may have changed it since.
    after({ council = null, open = [], elsewhere = [], rulings = [], noChange = null, tree = treeSnapshot(cwd) }) {
      const now = {
        round: gate.nextRound(),
        saw: council ? 'council' : open.length && !noChange ? 'harness' : 'none',
        tree,
        low: council ? lowestScore(council.members) : null,
        // A score no finding explains names nothing to fix: its member is asked, not the implementer.
        open: open.filter((f) => !f.unexplained).map(keptFinding),
        unexplained: council ? unexplainedIn(council, open) : episode().at(-1)?.unexplained ?? {},
      };
      // In its words, on one line: the rounds are listed a line each.
      const quiet = noChange && { reason: String(noChange.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 400) };
      const facts = { ...now, elsewhere, said: council?.earlierStatus ?? [], absent: (council?.members ?? []).filter((m) => m.blocking && m.status !== 'ok').map((m) => m.name), rulings, noChange: quiet, changed: tree && changedSince(cwd, episode().findLast(isJudged)?.tree, git, tree) };
      const decided = decideRound(episode(), facts, { cap, churnRounds, freshUsed: gate.freshUsed });
      // A ruling on a problem that stands after all no longer holds.
      const reopened = [...new Set(reviewersOwn(now.open).flatMap(raisedItems).map((item) => ruledOn(item)?.id).filter(Boolean))];
      // Only a council's verdict settles an earlier problem. Without one it stays open, as does one whose reviewer gave no
      // answer, and when nothing changed at all, so do the harness's facts.
      const pending = withFate(fatesOf(gate.open, facts), 'unanswered', ...(decided.decision === 'no-verdict' ? ['unmentioned'] : []));
      const unsettled = noChange ? gate.open : council ? pending : reviewersOwn(gate.open);
      record({ ...now, open: [...now.open, ...unsettled], ...(reopened.length ? { reopened } : {}), ...decided });
      return decided;
    },
    // The escalation of a delegated subtask is its fresh attempt, once the orchestrator has answered.
    escalate(cause) {
      record({ round: gate.nextRound() - 1, open: gate.open, decision: 'escalated', action: 'fresh', reason: cause });
    },
    passed(round, by) {
      record({ round, saw: 'council', tree: treeSnapshot(cwd), decision: 'passed', action: 'done', reason: PASSED[by] });
    },
    // The rounds of the run, or of the one that just ended, one line each, for a person.
    history() {
      const records = loop().filter((r) => r.kind === 'gate');
      const start = records.slice(0, -1).findLastIndex((r) => ['done', 'stop'].includes(r.action)) + 1;
      return records.slice(start).filter((r) => r.action !== 'restart').map((r) => `${r.decision === 'escalated' ? 'Escalated' : `Round ${r.round}${r.low == null ? '' : `, lowest score ${r.low}/10`}`}: ${r.reason}.`).join('\n');
    },
  };
  if (restart && sinceMark('done', 'restart').length) record({ round: 0, decision: 'restart', action: 'restart', reason: 'the loop begins again at round 1' });
  return gate;
}
