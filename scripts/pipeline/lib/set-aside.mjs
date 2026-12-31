// The problems reviewers saw and set aside as `followUps`. Every one is ruled on by the PR check's judge: fixed in this
// PR, listed as a follow-up, or listed as a check for a person. Four agent reports of one bug were set aside in one run,
// each because the code at fault was old, and none reached the PR.
//
// The council records (council-rounds.jsonl) are the one place they and their rulings are kept: a check that is run
// again, a return to implementation and a resumed run all read them there.
import { idsOf, rulingsInForce } from './checkpoint.mjs';
import { hasPassed } from '../../feature-verification/lib/plans.mjs';
import { councilRecords } from './council.mjs';
import { sha } from './util.mjs';

const PR_CHECK = 'prCheck';
const idOf = (u) => `ASIDE-${sha(`${u.title}\u0000${u.reason ?? ''}`).slice(0, 8).toUpperCase()}`;
const isSetAside = (id) => String(id).startsWith('ASIDE-');

// What a round's rulings say of them: `settled` (dismissed, for any reason) and `upheld`.
export const setAsideRulings = (rulings) => {
  const ids = (ruling) => rulings.filter((r) => isSetAside(r?.id) && r.ruling === ruling).map((r) => String(r.id));
  return { settled: ids('dismissed'), upheld: ids('upheld') };
};

// The council records without the rounds of a check that was refused (pr-check.mjs `--accepted-only`): its fix is not on the
// branch, so what it settled, set aside or asked of a person does not count. Its rulings on the listed checks do.
const standing = (config, keys) => {
  const records = councilRecords(config, keys);
  const refused = new Set(records.filter((r) => r.refused).map((r) => r.check));
  return records.filter((r) => r.hand || !refused.has(r.check ?? r.step));
};

// What is still to be ruled on: the set-aside problems of the tickets' councils since the run started, and the ones this
// round's critics named (`fresh`: [{ title, reason, by }]). One a judge dismissed is settled; one a judge upheld is asked
// again (`upheld`) until a judge finds it fixed, so a check that dies after the ruling loses nothing.
export function openSetAside(config, keys, fresh = []) {
  const records = standing(config, keys);
  const ruled = new Set(records.flatMap((r) => r.ruled?.settled ?? []));
  const upheld = new Set(records.flatMap((r) => r.ruled?.upheld ?? []));
  // One that names a worth-it checkpoint's ruling is that problem again, and it was ruled on.
  const putOff = rulingsInForce(records).flatMap(idsOf);
  const items = new Map();
  const add = (u, by, lens = null) => {
    const id = idOf(u);
    if (ruled.has(id) || putOff.some((later) => `${u.title} ${u.reason ?? ''}`.includes(later))) return;
    const seen = items.get(id) ?? { id, title: u.title, reason: u.reason ?? '', by: [], ...(upheld.has(id) ? { upheld: true } : {}), lens };
    if (!seen.by.includes(by)) seen.by.push(by);
    items.set(id, seen);
  };
  for (const r of records) for (const u of r.setAside ?? []) add(u, `${u.member} (${r.stage})`);
  for (const u of fresh) add(u, `${u.by} (${PR_CHECK})`, u.by);
  return [...items.values()];
}

// The judge's section on them, and whether its answer rules on each one.
export const setAsideTask = (items) => (items.length
  ? ['', '## Set aside by the reviewers', '', 'Reviewers named these outside their findings, and nobody has ruled on them. Rule on every one in `rulings`, by its id, as your instructions say under "Problems the reviewers set aside". Several may be one problem: rule on it once, and dismiss the others as duplicates of that id. One marked `upheld` was upheld in an earlier round: uphold it again unless the change now fixes it.', '', JSON.stringify(items.map(({ id, title, reason, by, upheld }) => ({ id, title, reason, by, upheld })), null, 2)]
  : []);
// The judge's section on the checks by hand the PR lists already (`listed`, as its body has them): each round's judge
// answers alone, and wrote the same check again in other words. `own`: the undone lines the factory wrote, to rule on.
export const handChecksTask = (listed, own) => (listed ? ['', '## Checks by hand already listed', '', 'A person has these to do already; a ticked one is done. Give a `handCheck` only for what none of them covers and no passing case of the story reached. Dismiss a problem one of them covers with that as the reason, and no `handCheck`.', '', listed,
  ...(own.length ? ['', 'The factory wrote these of them itself. Rule on each in `handChecks`, by its id, as your instructions say under "Checks by hand the factory listed".', '', JSON.stringify(own.map(({ id, check }) => ({ id, check })), null, 2)] : [])] : []);

// The judge's rulings on the factory's own lines (follow-ups.mjs ownHandChecks), as a check records them (kind
// "hand-checks"): { was: a line's wordings, now: the shorter text, or null when nothing is left of it, cases: the ones that
// show the rest }. No answer, or one that says nothing usable or names no case, keeps the line.
export const handRulings = (own, given) => own.flatMap(({ id, check, was }) => {
  const r = given.find((x) => x?.id === id);
  const what = String(r?.what ?? '').replace(/\s+/g, ' ').trim();
  const cases = String(r?.case ?? '').toUpperCase().match(/\bTC-[A-Z0-9-]+/g);
  if (!cases) return [];
  if (r.now === 'shown') return [{ was, now: null, cases }];
  return r.now === 'smaller' && what && what.length < check.length ? [{ was, now: what, cases }] : [];
});
export const rulesOnAll = (items, rulings) => items.every((x) => rulings.some((r) => String(r?.id) === x.id && ['upheld', 'dismissed'].includes(r.ruling)));

// As findings of the round, for the scoring: on the lens of the critic that named it, never on acceptance, whose
// dismissals are owner questions. One upheld without a severity is major, as any finding is.
export const setAsideFindings = (items, lenses) => items.map((x) => ({ id: x.id, lens: lenses.includes(x.lens) ? x.lens : lenses[0], severity: 'major', title: x.title, detail: x.reason, evidence: `set aside by ${x.by.join(', ')}`, requirement: '', fix: '', status: 'open', thread: [] }));
export const withoutSetAside = (findings) => findings.filter((f) => !isSetAside(f.id));

// What the PR leaves to people, over every check of the run: { followUps: [{ id, title, reason }], handChecks: [text],
// dropped (what a worth-it checkpoint dropped, as the follow-ups), known: the ids of every problem set aside or ruled on at
// a checkpoint that these records hold, settled ones too, corrections: what became of a check by hand, by its text (null when
// nothing is left of it) }. A ruling holds as long as its cases are there with their tests verified in this checkout. Then its
// shorter text goes and the full one is back, unless that text was a check before.
// A problem set aside that no judge ruled on (after the last check, or with the PR check off) is a follow-up that says so.
export function leftToPeople(config, keys) {
  const records = standing(config, keys);
  const rounds = records.map((r) => r.ruled).filter(Boolean);
  const known = new Set(records.flatMap((r) => [...(r.setAside ?? []).map(idOf), ...(r.ruled?.settled ?? []), ...(r.ruled?.upheld ?? []), ...(r.rulings ?? []).map((x) => x.id)]));
  const putOff = (outcome) => rulingsInForce(records).filter((r) => r.outcome === outcome).map(({ id, title, reason }) => ({ id, title, reason }));
  const unruled = openSetAside(config, keys).map((x) => ({ id: x.id, title: x.title, reason: `${x.reason ? `${x.reason}; ` : ''}set aside by ${x.by.join(', ')}, ${x.upheld ? 'upheld by the PR check and not confirmed fixed' : 'no judge ruled on it'}` }));
  const handChecks = [...new Set(rounds.flatMap((r) => r.handChecks ?? []).map((text) => text.replace(/\s+/g, ' ').trim()))];
  const hand = records.flatMap((r) => r.hand ?? []);
  const corrections = new Map(hand.filter((h) => h.cases.every((id) => hasPassed(config, keys, id))).flatMap((h) => h.was.map((text) => [text, h.now])));
  const inUse = new Set([...handChecks, ...corrections.keys(), ...corrections.values()]);
  for (const { now } of hand) if (now && !inUse.has(now)) corrections.set(now, null);
  return { followUps: [...rounds.flatMap((r) => r.followUps ?? []), ...putOff('follow-up'), ...unruled], dropped: putOff('drop'), handChecks, known, corrections };
}
