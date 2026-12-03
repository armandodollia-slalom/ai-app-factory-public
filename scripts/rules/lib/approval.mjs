// The owner's approval record (council round 1 F1, round 2 SOL-11): what lets a change bring a rule's new version into
// `rules.lock`, a new rule (no hash on the base branch) or a revision (another hash). The base branch is protected, so
// the review's answers reach it as a change like any other (persist.mjs), and the gate must tell that change from a
// ticket's edit of the lock. It does so from a record outside the checkout: when `board resolve-check` applies an owner
// review, it posts on the review's issue, as the delivery's publisher (the pipeline's PR bot), a comment of its own
//   <!-- rules-approved: {"rules": [{"id", "textHash", "hash", "adapterHash", "version", "tool", "pack"}], "by": "<owner>"} -->
// and each lock entry it writes, and each rule file it approves or rewords, names that issue (`review`). The gate admits
// a lock entry the change adds or changes only when that issue holds the record, posted by a trusted author
// (`rules.approvals.trustedAuthors`, read from the base branch: the dedicated account the record is posted as, never the
// shared CI account, council round 3, FU9), with exactly the
// entry's hashes and version, the version is newer than the one it replaces (an owner's earlier approval never brings
// back a version a later one replaced: council round 4, SOL-17), and the rule's words hash to the entry's `textHash`; a
// rule's approval or new words only when its review records those words at a version no older than the change's fork
// point's. Anything else is a ticket's edit and fails the rule check.
import fs from 'node:fs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { APPROVAL_MARK } from '../../pipeline/lib/redact.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { textHash } from './formalise.mjs';
import { KERNELS } from './kernels.mjs';

export { APPROVAL_MARK };
const RECORD = new RegExp(`<!--\\s*${APPROVAL_MARK}:\\s*(\\{[\\s\\S]*?\\})\\s*-->`, 'g');

// The record of the versions an owner approved, for the review's reply: one entry per rule, the whole lock entry it
// admits (council round 6: its tool and pack too, which decide what checks the rule and whether its adapter needs a
// council's verdict).
export const approvalRecord = (rules, by) => `<!-- ${APPROVAL_MARK}: ${JSON.stringify({ rules: rules.map(({ id, textHash: t, hash, adapterHash, version, tool, pack, council }) => ({ id, textHash: t, hash: hash ?? null, adapterHash: adapterHash ?? null, version: version ?? null, tool: tool ?? null, pack: pack ?? null, ...(council ? { council } : {}) })), by })} -->`;

// Where the gate's records come from (council round 6, the owner's ruling: no process above a sandboxed step holds a
// secret). The approvals process reads the tracker with its credentials and keeps what it read (`READ`, written by
// `factory rules gate` to a file); the gate's worker, which holds no credential, reads only that file
// (FACTORY_GATE_APPROVALS): an issue the file does not hold cannot be read, so the gate fails closed.
export const APPROVALS_FILE = 'FACTORY_GATE_APPROVALS';
export const READ = new Map();

// The approvals recorded on issue `issue` by a trusted author: [{ id, textHash, hash, adapterHash, version, by }].
export function reviewRecords(config, issue, trusted) {
  if (process.env[APPROVALS_FILE]) {
    const file = JSON.parse(fs.readFileSync(process.env[APPROVALS_FILE], 'utf8'));
    if (!Object.hasOwn(file, String(issue))) throw new Error(`the approvals process read no record of #${issue}`);
    return file[String(issue)];
  }
  const records = trackerRecords(config, issue, trusted);
  READ.set(String(issue), records);
  return records;
}

function trackerRecords(config, issue, trusted) {
  const records = [];
  for (const c of trackerFor(config).tickets.comments(issue)) {
    if (!trusted.includes(c.author)) continue;
    for (const m of String(c.body ?? '').matchAll(RECORD)) {
      try {
        const doc = JSON.parse(m[1]);
        for (const r of doc.rules ?? []) records.push({ ...r, by: doc.by ?? null });
      } catch {
        // a record that does not parse approves nothing
      }
    }
  }
  return records;
}

// Accounts every workflow of a repository posts as: never trusted to record an approval, even named in the settings
// (council round 3, FU9).
export const SHARED_ACCOUNTS = ['github-actions[bot]', 'github-actions'];

// The accounts the gate trusts to record an owner's approval: the configured ones but the shared CI account.
export const trustedRecorders = (trusted) => trusted.filter((a) => !SHARED_ACCOUNTS.includes(String(a).toLowerCase()));

// Whether a lock entry is a newer version than `than` (the one it replaces): the owner's versions only go forward.
export const newerVersion = (entry, than) => Number(entry.version) > Number(than?.version ?? 0);

const sameVersion = (record, entry) => record.hash === (entry.hash ?? null) && (record.adapterHash ?? null) === (entry.adapterHash ?? null) && record.textHash === entry.textHash && (record.version ?? null) === (entry.version ?? null) && (record.tool ?? null) === (entry.tool ?? null) && (record.pack ?? null) === (entry.pack ?? null);

// Why a lock entry the change adds or changes is not admitted (`forkEntry`: the fork point's), or null: no trusted
// account, a version no newer than the one it replaces, no record of exactly its version, a new adapter without its
// council's passing verdict, or other words.
function entryProblem(id, entry, { rule, forkEntry, trusted, records }) {
  if (forkEntry && !newerVersion(entry, forkEntry)) return `${id}: its lock entry (version ${entry.version ?? 'none'}) is not newer than the version it replaces (${forkEntry.version ?? 'none'}): an earlier approval cannot bring back a version the owner replaced`;
  if (!trusted.length) return `${id}: no account is trusted to record the owner's approval: rules.approvals.trustedAuthors (the base branch's) names none but the shared CI account; name the account the approval records are posted as (the pipeline's PR bot)`;
  const record = records(id, entry.review).find((r) => r.id === id && sameVersion(r, entry));
  if (!record) return `${id}: review #${entry.review} holds no owner approval of this version (by ${trusted.join(', ')}) for its lock entry`;
  // A model's new adapter is admitted only with the verdict of the council that reviewed it (FU5); a native kernel's
  // check is approved with its statement.
  const newAdapter = (entry.adapterHash ?? null) !== (forkEntry?.adapterHash ?? null) && KERNELS[entry.tool]?.model !== false;
  if (newAdapter && !record.council?.passed) return `${id}: its new adapter has no passing verdict of test automation's council in review #${entry.review}`;
  return !rule || textHash(rule) !== entry.textHash ? `${id}: its words are not the ones the owner approved in #${entry.review}` : null;
}

// What the owner's reviews admit in the change (against the fork point's `forkLock`): { admitted, approvedRule,
// problems }. `admitted`: the lock entries added or changed whose review (`entry.review`) records exactly their hashes,
// for words that still hash to their `textHash`; `approvedRule(rule)`: whether the rule file's own review (`review`,
// set by the review that approved or reworded it) records its words, asked only for a rule the change approves or
// rewords; `problems` (filled as it is asked): reviews that cannot be read or do not hold the version. `head`: the
// checkout's rules; `trusted`: the trusted authors.
export function admittedEntries(config, { forkLock, headLock, head, trusted: configured = setting(config, 'rules.approvals.trustedAuthors') }) {
  const trusted = trustedRecorders(configured);
  const admitted = {};
  const problems = [];
  const cache = new Map();
  const records = (id, issue) => {
    if (!cache.has(issue)) {
      try {
        cache.set(issue, reviewRecords(config, issue, trusted));
      } catch (error) {
        cache.set(issue, { error: error.message.split('\n')[0] });
      }
    }
    const list = cache.get(issue);
    const problem = list.error && `${id}: its approval on #${issue} cannot be read (${list.error}); the gate fails closed`;
    if (problem && !problems.includes(problem)) problems.push(problem);
    return list.error ? [] : list;
  };
  for (const [id, entry] of Object.entries(headLock ?? {})) {
    if (JSON.stringify(forkLock[id] ?? null) === JSON.stringify(entry) || !entry?.review) continue;
    const problem = entryProblem(id, entry, { rule: head.find((r) => r.id === id), forkEntry: forkLock[id], trusted, records });
    if (problem) problems.push(problem);
    else admitted[id] = entry;
  }
  const approvedRule = (rule) => Boolean(rule.data.review) && records(rule.id, rule.data.review).some((r) => r.id === rule.id && r.textHash === textHash(rule) && Number(r.version ?? -1) >= Number(forkLock[rule.id]?.version ?? 0));
  return { admitted, approvedRule, problems };
}
