// The problems reviewers saw and set aside as `followUps`. Every one is ruled on by the PR check's judge: fixed in this
// PR, listed as a follow-up, or listed as a check for a person. Four agent reports of one bug were set aside in one run,
// each because the code at fault was old, and none reached the PR.
//
// The council records (council-rounds.jsonl) are the one place they and their rulings are kept: a check that is run
// again, a return to implementation and a resumed run all read them there.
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

// What is still to be ruled on: the set-aside problems of the tickets' councils since the run started, and the ones this
// round's critics named (`fresh`: [{ title, reason, by }]). One a judge dismissed is settled; one a judge upheld is asked
// again (`upheld`) until a judge finds it fixed, so a check that dies after the ruling loses nothing.
export function openSetAside(config, keys, fresh = []) {
  const records = councilRecords(config, keys);
  const ruled = new Set(records.flatMap((r) => r.ruled?.settled ?? []));
  const upheld = new Set(records.flatMap((r) => r.ruled?.upheld ?? []));
  const items = new Map();
  const add = (u, by, lens = null) => {
    const id = idOf(u);
    if (ruled.has(id)) return;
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
// answers alone, and wrote the same check again in other words.
export const handChecksTask = (listed) => (listed ? ['', '## Checks by hand already listed', '', 'A person has these to do already; a ticked one is done. Give a `handCheck` only for what none of them covers. Dismiss a problem one of them covers with that as the reason, and no `handCheck`.', '', listed] : []);
export const rulesOnAll = (items, rulings) => items.every((x) => rulings.some((r) => String(r?.id) === x.id && ['upheld', 'dismissed'].includes(r.ruling)));

// As findings of the round, for the scoring: on the lens of the critic that named it, never on acceptance, whose
// dismissals are owner questions. One upheld without a severity is major, as any finding is.
export const setAsideFindings = (items, lenses) => items.map((x) => ({ id: x.id, lens: lenses.includes(x.lens) ? x.lens : lenses[0], severity: 'major', title: x.title, detail: x.reason, evidence: `set aside by ${x.by.join(', ')}`, requirement: '', fix: '', status: 'open', thread: [] }));
export const withoutSetAside = (findings) => findings.filter((f) => !isSetAside(f.id));

// What the PR leaves to people, over every check of the run: { followUps: [{ id, title, reason }], handChecks: [text],
// known: the ids of every problem set aside that these records hold, settled ones too }.
// A problem set aside that no judge ruled on (after the last check, or with the PR check off) is a follow-up that says so.
export function leftToPeople(config, keys) {
  const records = councilRecords(config, keys);
  const rounds = records.map((r) => r.ruled).filter(Boolean);
  const known = new Set(records.flatMap((r) => [...(r.setAside ?? []).map(idOf), ...(r.ruled?.settled ?? []), ...(r.ruled?.upheld ?? [])]));
  const unruled = openSetAside(config, keys).map((x) => ({ id: x.id, title: x.title, reason: `${x.reason ? `${x.reason}; ` : ''}set aside by ${x.by.join(', ')}, ${x.upheld ? 'upheld by the PR check and not confirmed fixed' : 'no judge ruled on it'}` }));
  return { followUps: [...rounds.flatMap((r) => r.followUps ?? []), ...unruled], handChecks: [...new Set(rounds.flatMap((r) => r.handChecks ?? []))], known };
}
