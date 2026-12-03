// The rules a change must pass (the gate in CI and the ticket's proof stage). The base branch is the authority, as for
// the approved hashes: a change cannot leave the gate by editing what it is judged by. So:
//   - the gate is on when `rules.enabled` is on at the base or at the head (a change turning it off is still gated);
//   - a rule approved and formalised, or locked, at the base keeps its base metadata (status, `formal`, its area joined
//     with the head's), whatever the change did to its rule file, its status, its area or the rules folder;
//   - a rule is selected when the change touches its area, its rule file or anything in its folder (statement, proofs,
//     adapter), at the base's path or the head's;
//   - the change itself may not touch what only the owner's review changes (`storeChanges`): an approved or locked
//     rule's status, formal statement, approver, words or area entries, and any entry of `rules.lock`, unless the
//     owner's review records exactly that version (approval.mjs: the review's own pull request, persist.mjs); a change
//     that does any of it otherwise fails, whatever it touched besides.
import path from 'node:path';
import { OVERLAY_FILE, settingsOf } from '../../pipeline/lib/config.mjs';
import { git, revExists } from '../../pipeline/lib/git.mjs';
import { checkoutPath } from '../../pipeline/lib/util.mjs';
import { RUNTIME_FIELDS, setting } from '../../pipeline/lib/settings.mjs';
import { admittedEntries } from './approval.mjs';
import { withTrustedLsp } from './trusted.mjs';
import { globsOverlap } from '../../implement/lib/plan.mjs';
import { rulesOn } from './enabled.mjs';
import { LOCK_FILE, formalDir, readLock, readRules, rulesDir, storePath } from './store.mjs';
import { KERNELS, harnessPin } from './kernels.mjs';
import { proofApproach } from './approach.mjs';
import fs from 'node:fs';

const parsed = (read) => {
  try {
    return { value: read() };
  } catch {
    return { value: null };
  }
};

// A reader of revision `rev` that tells a missing path (null, []) from a git failure, which throws (SOL-02, round 2: the
// gate fails, never reads a failure as an empty store).
export class GateGitError extends Error {}
function strictReader(root, rev) {
  const run = (args) => {
    const r = git(root, args);
    if (r.status !== 0) throw new GateGitError(`git ${args.join(' ')} failed: ${String(r.stderr ?? '').trim().split('\n')[0]}`);
    return r.stdout;
  };
  // NUL-separated (-z): a path git would quote (spaces, non-ASCII) is read as it is (round 3, SOL-02).
  const entries = (rel) => run(['ls-tree', '--name-only', '-z', rev, '--', rel]).split('\0').filter(Boolean);
  return {
    rev,
    read: (rel) => (entries(rel).includes(rel) ? run(['show', `${rev}:${rel}`]) : null),
    list: (relDir) => entries(`${relDir.replace(/\/+$/, '')}/`).map((f) => path.posix.basename(f)).sort(),
  };
}

// The version each rule's kernel is pinned to on the base branch (`base`): its formal folder's pin file there, else, for
// a rule the base does not have yet, the engine's own pin of the kernel (the one formalising uses). Never the change's
// pin file (round 4 rulings: a change cannot choose the toolchain the gate installs). A function (rule) => pin or null.
export function basePins(config, base, rules) {
  const reader = base && revExists(config.root, base) ? strictReader(config.root, base) : null;
  const pins = new Map();
  for (const rule of rules) {
    const tool = rule.data.formal?.tool;
    if (!Object.hasOwn(KERNELS, tool)) continue;
    const rel = checkoutPath(config.root, path.join(formalDir(config, rule.id), KERNELS[tool].pin));
    const text = reader?.read(rel) ?? fs.readFileSync(harnessPin(tool), 'utf8');
    pins.set(rule.id, text.trim());
  }
  return (rule) => pins.get(rule.id) ?? null;
}

// The base branch's store: { on, dir, rules, lock, overlay }, or null without a base revision. A base config that cannot
// be read counts as on (fail closed) and as no settings (the defaults); a base lock that cannot be read approves
// nothing, so every rule it held fails at the hash. A git failure throws (GateGitError).
export function baseStore(config, base) {
  if (!base || !revExists(config.root, base)) return null;
  const reader = strictReader(config.root, base);
  const overlay = parsed(() => JSON.parse(reader.read(OVERLAY_FILE) ?? '{}')).value;
  const dir = setting(overlay ?? {}, 'rules.dir');
  const files = git(config.root, ['ls-tree', '-r', '--name-only', '-z', base]).stdout.split('\0').filter(Boolean);
  return { on: overlay === null || rulesOn(overlay), dir, rules: readRules(config, reader, dir).filter((r) => r.data), lock: parsed(() => readLock(config, reader, dir)).value ?? {}, overlay: overlay ?? {}, files };
}

// The settings the gate trusts (SOL-12, round 2; SOL-16, round 4): all of them, every input that decides whether a change
// passes (the case count, the tracker the owner's approvals are read from and its trusted authors, the proof toolchains'
// folders, the language servers the surface check starts, the project's languages that choose a rule's pack), come from
// the base branch's settings over the factory's defaults, never from the change's own `.factory/config.json`.
export function trustedConfig(config, store) {
  const overlay = store?.overlay ?? {};
  const settings = settingsOf(config.root, overlay);
  const runtime = Object.fromEntries([...RUNTIME_FIELDS, 'baseRef'].filter((k) => Object.hasOwn(config, k)).map((k) => [k, config[k]]));
  return withTrustedLsp({ ...settings, ...runtime, agent: { ...settings.agent, cmd: config.agent?.cmd ?? null } }, overlay.lsp ?? {});
}

export const gateOn = (config, store) => rulesOn(config) || Boolean(store?.on);

// The gate's selection on a change, the one sequence of the gate and of `factory rules install-toolchains`: the base
// branch's store, whether the gate is on, its trusted settings and the changed files (`changed(store)`: null when the
// change cannot be listed). Returns { off: true } or { store, trusted, files }. Throws GateGitError on a git failure.
export function gateSelection(config, base, changed) {
  const store = baseStore(config, base);
  if (!gateOn(config, store)) return { off: true };
  return { store, trusted: trustedConfig(config, store), files: changed(store) };
}

// Whether the gate must fail because its base does not resolve (a CI fetch that failed, a misspelt ref): it can then
// tell neither what changed nor what is approved. Only where the rules are on or a rule store exists; elsewhere there is
// nothing to gate.
// `strict` (the CLI, which CI runs with an explicit --base): a base that does not resolve fails the gate whatever the
// change does to the store or the switch (council round 2, N5).
export const baseMissing = (config, base, { strict = false } = {}) => !(base && revExists(config.root, base)) && (strict || rulesOn(config) || fs.existsSync(rulesDir(config)));

// The change's fork point: the merge base of HEAD and `base` (no fallback to another branch), or null when there is none.
export function forkPoint(config, base) {
  const mb = git(config.root, ['merge-base', 'HEAD', base]);
  return mb.status === 0 ? mb.stdout.trim() : null;
}

// The files changed since the fork point (NUL-separated, so a path git would quote is read as it is), a moved file under
// both its paths, or null when there is no fork point. A
// git failure throws (SOL-02, round 2: never an empty list for a failure).
export function changedSince(config, base) {
  const fork = forkPoint(config, base);
  if (!fork) return null;
  const r = git(config.root, ['diff', '--name-only', '--no-renames', '-z', fork, 'HEAD']);
  if (r.status !== 0) throw new GateGitError(`git diff ${fork.slice(0, 12)} HEAD failed: ${String(r.stderr ?? '').trim().split('\n')[0]}`);
  return r.stdout.split('\0').filter(Boolean);
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const lockEdit = (before, after) => (!after ? 'removes' : !before ? 'adds' : 'changes');

// What the change did to rule `r`, approved or locked at the fork point (`h`: the checkout's version of it): its file
// removed, area entries removed, and edits of its status, statement, approver or words that its review does not record.
function ruleEdits(r, h, approvals) {
  if (!h) return [`${r.id}: the change removes its rule file`];
  const lost = (r.data.area ?? []).filter((a) => !(h.data.area ?? []).includes(a));
  const edits = ['status', 'formal', 'approvedBy', 'approvedAt'].filter((f) => !same(r.data[f], h.data[f])).map((f) => `${r.id}: the change edits its \`${f}\``);
  if (String(h.text).trim() !== String(r.text).trim()) edits.push(`${r.id}: the change edits its words`);
  const recorded = edits.length && h.data.status === 'approved' && approvals.approvedRule(h);
  return [...(lost.length ? [`${r.id}: the change removes ${lost.join(', ')} from its area`] : []), ...(recorded ? [] : edits)];
}

// What the change did to the approved rules (council round 1 F1, round 2 SOL-11): the store at the fork point (`fork`, a
// baseStore) against the checkout's. A rule approved or locked there keeps its status, formal statement, approver,
// words and every area entry, and its rule file stays; no rule becomes approved; `rules.lock` keeps every entry (a
// deleted or unreadable lock, or a store moved by `rules.dir`, loses them all). The one exception is a new version the
// owner approved (approval.mjs): its lock entry, and the rule's status, words, statement and approver when its rule
// file's review records them. Returns { problems, admitted }: each difference named, and the admitted lock entries.
export function storeChanges(config, fork, { trusted } = {}) {
  if (!fork) return { problems: [], admitted: {} };
  const head = readRules(config).filter((r) => r.data);
  const headLock = parsed(() => readLock(config)).value;
  const approvals = admittedEntries(config, { forkLock: fork.lock, headLock, head, trusted });
  const admitted = (id) => Object.hasOwn(approvals.admitted, id);
  const problems = headLock === null ? [`${LOCK_FILE} cannot be read`] : [];
  for (const id of new Set([...Object.keys(fork.lock), ...Object.keys(headLock ?? {})])) if (!same(fork.lock[id], headLock?.[id]) && !admitted(id)) problems.push(`${LOCK_FILE}: the change ${lockEdit(fork.lock[id], headLock?.[id])} ${id}'s entry`);
  for (const r of fork.rules.filter((x) => fork.lock[x.id] || x.data.status === 'approved')) problems.push(...ruleEdits(r, head.find((x) => x.id === r.id), approvals));
  for (const h of head) if (h.data.status === 'approved' && !fork.rules.some((r) => r.id === h.id && r.data.status === 'approved') && !approvals.approvedRule(h)) problems.push(`${h.id}: the change approves it`);
  const why = `; only the owner's review changes an approved rule or ${LOCK_FILE} (its reply on the review issue records the version approved)`;
  return { problems: [...problems.map((p) => `${p}${why}`), ...approvals.problems], admitted: approvals.admitted };
}

// Every rule the gate governs (the base's approved and locked ones, and the change's own approved ones), each
// { id, file, data, text, base: true when the base governs it }.
export function storeRules(config, { store }) {
  const headDir = storePath(config);
  const byId = new Map();
  const headRules = readRules(config);
  for (const r of headRules) if (r.data?.status === 'approved' && r.data.formal) byId.set(r.id, { ...r, dirs: [headDir] });
  for (const r of store?.rules ?? []) {
    if (!store.lock[r.id] && !(r.data.status === 'approved' && r.data.formal)) continue;
    const head = headRules.find((h) => h.id === r.id && h.data);
    const area = [...new Set([...(r.data.area ?? []), ...(head?.data.area ?? [])])];
    byId.set(r.id, { ...r, text: head?.text ?? r.text, file: head?.file ?? r.file, files: [r.file, head?.file].filter(Boolean), data: { ...r.data, status: 'approved', area }, dirs: [store.dir, headDir], base: true, basePack: proofApproach(config, r, store.files).pack });
  }
  return [...byId.values()];
}

// The rules `changed` (repository paths) must pass: those whose area, rule file or folder it touches.
export function gateRules(config, { changed, store }) {
  const touches = (r) =>
    (r.data.area ?? []).some((glob) => changed.some((f) => globsOverlap(f, glob))) ||
    changed.some((f) => (r.files ?? [r.file]).includes(f) || r.dirs.some((d) => f.startsWith(`${path.posix.join(d, r.id)}/`)));
  return storeRules(config, { store }).filter(touches);
}

// The rules the gate checks on a change, one definition (council round 7, F10: the gate and install-toolchains): those
// `changed` touches (gateRules), and, while any rule exists, every other rule the base branch has, its surface check
// alone (`surfaceOnly`; the owner's rulings, rounds 6 and 7, R6-2: a writer outside the area is refused by the change
// that adds it).
export function gatedRules(config, { changed, store }) {
  const touched = gateRules(config, { changed, store });
  const surfaceOnly = storeRules(config, { store }).filter((r) => r.base && !touched.some((x) => x.id === r.id)).map((r) => ({ ...r, surfaceOnly: true }));
  return [...touched, ...surfaceOnly];
}
