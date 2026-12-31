// Workspace mode in the worktrees agents run in. Render writes a member's overlay into its main checkout only
// (workspace-render.mjs), untracked and excluded; a linked worktree starts without it, so its agents would load plain
// settings. copyOverlay copies it in right after `git worktree add`: every file and JSON output of the main checkout's
// manifest (the pointer and the member's settings among them), the manifest itself, and the run records the workspace
// keeps for the member, and takes back a copy the overlay no longer has. The git exclude file is shared by every
// worktree of a repository, so the copies stay out of `git status` there too.
//
// Not copied: the interactive Claude Code settings (pipeline agents get the factory's hooks on the command line,
// agents.mjs cliInvocation), a path the worktree's HEAD tracks (it can track one the main checkout's branch does not),
// anything at or below a symbolic link, and a file changed in the worktree since the last copy.
//
// The run records go back the other way: syncRecords copies a member checkout's plans and scenarios to the workspace
// after every stage command (cli.mjs runMain), and recordReader reads them from the file system, since a member never
// commits them. Imports nothing from scripts/factory/.
import fs from 'node:fs';
import path from 'node:path';
import { memberRecordDir, repoSettings } from './config.mjs';
import { fsReader, gitReader, isUnder, linkOn, trackedOf } from './git.mjs';
import { setting } from './settings.mjs';
import { readJson, sha } from './util.mjs';
import { INTERACTIVE_SETTINGS, MANIFEST_FILE, RECORDS_DIR, memberCheckout } from './workspace.mjs';

// The manifest kinds whose outputs are whole files of the main checkout (a block lives inside a file of the member's
// own, and a seed is the member's to commit).
const COPIED_KINDS = new Set(['file', 'json']);
// The record folders of a member checkout with `settings`: each workspace folder (records/<member>/<folder>/) with the
// folder of the checkout it holds (`dir`), below .factory/, which render excludes from git (config.mjs memberRecordDir).
// A setting that is not such a folder is logged and left out (loading the member's settings refuses it).
function recordFolders(settings, log) {
  const named = [
    ['plans', 'featureVerification.plansDir', setting(settings, 'featureVerification.plansDir')],
    ['scenarios', 'teststack.scenariosDir', setting(settings, 'teststack.scenariosDir')],
  ];
  return named.flatMap(([folder, name, value]) => {
    const dir = memberRecordDir(value);
    if (dir) return [{ folder, dir }];
    log(`overlay: no ${folder} are copied: ${name} is not a folder below .factory/`);
    return [];
  });
}

const hashOf = (abs) => sha(fs.readFileSync(abs), 16);
const modeOf = (stat) => stat.mode & 0o777;

// Why the path `p` of the checkout at `root` cannot be reached without following a symbolic link or going through a
// file, or null: a link at or above it (never followed), or a file where a folder above it would be.
function linkAt(root, p) {
  try {
    const link = linkOn(root, p);
    return link && (link === p ? 'a symbolic link' : `below the symbolic link ${link}`);
  } catch (error) {
    if (error.code === 'ENOTDIR') return 'a file stands where a folder above it would be';
    throw error;
  }
}

// Why the path `p` of the checkout at `root` cannot be read or written there as a plain file, or null (it may be
// missing).
function inTheWay(root, p) {
  const link = linkAt(root, p);
  if (link) return link;
  const stat = fs.lstatSync(path.join(root, p), { throwIfNoEntry: false });
  return stat && !stat.isFile() ? 'not a file' : null;
}

// Copies the file `from` to `to`, mode included (copyFileSync keeps it).
function put(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// Every regular file under the folder `dir` of the checkout at `root`, relative to it. A symbolic link is never
// followed: one below `dir` is skipped, and a `dir` at or below one has none.
function filesUnder(root, dir) {
  const walk = (rel) => fs.readdirSync(path.join(root, dir, rel), { withFileTypes: true }).flatMap((e) => {
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return walk(child);
    return e.isFile() ? [child] : [];
  });
  return !linkAt(root, dir) && fs.lstatSync(path.join(root, dir), { throwIfNoEntry: false })?.isDirectory() ? walk('') : [];
}

// Removes the file `p` of the checkout at `root`, and the folders above it it leaves empty.
function removeCopy(root, p) {
  fs.rmSync(path.join(root, p));
  for (let dir = path.dirname(p); dir !== '.' && !fs.readdirSync(path.join(root, dir)).length; dir = path.dirname(dir)) fs.rmdirSync(path.join(root, dir));
}

// The record files to copy into a worktree, one per destination path (the first source wins): `source`'s own plans and
// scenarios first (a story worktree's, for its subtask worktrees: the run's own work), then the workspace's
// records/<member>/plans/ and scenarios/. [{ from (absolute), path (worktree-relative) }], and the destination folders.
function recordFiles(settings, records, source, log) {
  const files = new Map();
  const folders = recordFolders(settings, log);
  for (const { folder, dir } of folders) {
    for (const [fromRoot, fromDir] of [...(source ? [[source, dir]] : []), [records, folder]]) {
      for (const rel of filesUnder(fromRoot, fromDir)) if (!files.has(`${dir}/${rel}`)) files.set(`${dir}/${rel}`, path.join(fromRoot, fromDir, rel));
    }
  }
  return { files: [...files].map(([p, from]) => ({ from, path: p })), dirs: folders.map((f) => f.dir) };
}

// Copies the overlay of the workspace member that `root` (a checkout of it: the main checkout or a worktree) belongs to
// into its new or reused worktree `worktree`. A no-op outside workspace mode (no pointer in the main checkout). The
// worktree's own copy of the manifest records what each copy wrote (`copied`: the hash of the bytes). From the main
// checkout, every manifest output of kind file or json but the interactive settings:
//   - tracked at the worktree's HEAD, or at or below a symbolic link there: never written (`skipped`), and left out of
//     the worktree's manifest, so the factory guard does not take the file from the team.
//   - absent: written (`copied`).
//   - present with the main checkout's bytes, or unchanged since the last copy (the hash the worktree's manifest
//     recorded): rewritten when the main checkout's version differs (`refreshed`).
//   - present and changed since the last copy: left alone (`skipped`); present and never copied: the worktree's own,
//     left alone (`skipped`) and out of its manifest.
// A file an earlier copy wrote that the overlay no longer has (or the interactive settings now) is removed when it is
// unchanged since that copy, untracked, and not at or below a symbolic link (`removed`); a changed one is kept and
// logged. Then the records (recordFiles), each only where the worktree has none and its HEAD tracks nothing, and not with
// `records: false` (a delivered run's own are complete: a case it took out would come back). Then the manifest last.
// Symbolic links are not followed, modes are kept, and every skip is logged.
// Returns { copied, refreshed, removed, skipped: [{ path, why }] }.
export function copyOverlay(root, worktree, { source = null, records: withRecords = true, log = () => {} } = {}) {
  const result = { copied: [], refreshed: [], removed: [], skipped: [] };
  const member = memberCheckout(root);
  if (!member) return result;
  const { main } = member;
  const skip = (p, why) => {
    result.skipped.push({ path: p, why });
    log(`overlay: ${p} is not copied into ${worktree} (${why})`);
  };
  const manifest = readJson(path.join(main, MANIFEST_FILE), {});
  const previous = readJson(path.join(worktree, MANIFEST_FILE), null)?.files ?? {};
  const entries = Object.entries(manifest.files ?? {}).filter(([p, e]) => COPIED_KINDS.has(e?.kind) && !INTERACTIVE_SETTINGS.includes(p)).map(([p]) => p);
  const wanted = new Set(entries);
  const dropped = Object.keys(previous).filter((p) => previous[p]?.copied && !wanted.has(p));
  const records = withRecords ? recordFiles(repoSettings(main), path.join(member.workspace, RECORDS_DIR, member.member), source, log) : { files: [], dirs: [] };
  const { tracked } = trackedOf(worktree, [...entries, ...dropped, ...records.dirs, MANIFEST_FILE]);
  const blocked = (p) => (tracked(p) ? 'tracked at the worktree\'s HEAD' : inTheWay(worktree, p));
  // The entries the worktree's manifest leaves out (the worktree's own files), and the hash of each copy it records.
  const own = new Set();
  const hashes = {};
  for (const p of entries) {
    const from = path.join(main, p);
    const to = path.join(worktree, p);
    const inMain = inTheWay(main, p);
    const inWorktree = inMain ? null : blocked(p);
    if (inMain || inWorktree) {
      if (inWorktree) own.add(p);
      skip(p, inMain ? `${inMain} in the main checkout` : inWorktree);
      continue;
    }
    if (!fs.existsSync(from)) {
      skip(p, 'missing in the main checkout (factory render --workspace writes it)');
      continue;
    }
    const present = fs.existsSync(to) ? hashOf(to) : null;
    const current = hashOf(from);
    if (present && present !== current && previous[p]?.copied !== present) {
      if (previous[p]?.copied) hashes[p] = previous[p].copied; // still changed at the next copy, unless put back
      else own.add(p);
      skip(p, previous[p]?.copied ? 'changed in the worktree since the last copy' : 'the worktree has its own');
      continue;
    }
    if (present !== current || modeOf(fs.statSync(to)) !== modeOf(fs.statSync(from))) {
      put(from, to);
      (present ? result.refreshed : result.copied).push(p);
    }
    hashes[p] = current;
  }

  for (const p of dropped) {
    if (blocked(p) || !fs.existsSync(path.join(worktree, p))) continue;
    if (hashOf(path.join(worktree, p)) !== previous[p].copied) {
      log(`overlay: ${p} in ${worktree} is no longer in the overlay, and is kept: it changed since the copy`);
      continue;
    }
    removeCopy(worktree, p);
    result.removed.push(p);
  }

  for (const { from, path: p } of records.files) {
    const why = blocked(p);
    if (why) skip(p, why);
    else if (!fs.existsSync(path.join(worktree, p))) {
      put(from, path.join(worktree, p));
      result.copied.push(p);
    }
  }

  // The manifest last: with the hash of each file as copied, so the next copy into this worktree can tell a file it
  // wrote from one changed since.
  const why = blocked(MANIFEST_FILE);
  if (why) skip(MANIFEST_FILE, why);
  else {
    const files = Object.entries(manifest.files ?? {}).filter(([p]) => !own.has(p)).map(([p, e]) => [p, hashes[p] ? { ...e, copied: hashes[p] } : e]);
    const text = `${JSON.stringify({ ...manifest, files: Object.fromEntries(files) }, null, 2)}\n`;
    const file = path.join(worktree, MANIFEST_FILE);
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (before !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      (before === null ? result.copied : result.refreshed).push(MANIFEST_FILE);
    }
  }
  return result;
}

// The run records of the workspace member `member` with `settings` in its checkout at `root`: every file under its
// plans and scenarios folders (below .factory/, excluded from git) that the checkout does not track, with its path in
// the workspace (records/<member>/plans/ and scenarios/). [{ rel (checkout-relative), dest (workspace-relative) }]
function recordsOf(root, member, settings, log) {
  const recordsRel = `${RECORDS_DIR}/${member}`;
  const folders = recordFolders(settings, log);
  const { under } = trackedOf(root, folders.map((f) => f.dir));
  const tracked = new Set(folders.flatMap((f) => under(f.dir)));
  return folders.flatMap(({ folder, dir }) => filesUnder(root, dir)
    .filter((r) => !tracked.has(`${dir}/${r}`))
    .map((r) => ({ rel: `${dir}/${r}`, dest: `${recordsRel}/${folder}/${r}` })));
}

// Copies the run records of the workspace member checkout at `root` (its main checkout or a worktree of it) back to the
// workspace: every record (recordsOf) that differs from its copy in <ws>/records/<member>/ is written there, a temporary
// file then a rename, so a reader never sees half of one. A no-op outside a member. The workspace's records/ is
// tracked: a person commits it, never the engine. Returns { copied } (workspace-relative paths).
export function syncRecords(root, { log = () => {} } = {}) {
  const member = memberCheckout(root);
  if (!member) return { copied: [] };
  return copyRecords(root, member.workspace, recordsOf(root, member.member, repoSettings(member.main), log), log);
}

// Where the workspace keeps its copy of `dir`, a folder of the plans or scenarios of the checkout at `root` (absolute); null
// for any other, outside a member, or at or below a symbolic link.
export function recordCopyOf(root, dir) {
  const member = memberCheckout(root);
  const under = member && recordFolders(repoSettings(member.main), () => {}).find((f) => dir.startsWith(`${f.dir}/`));
  if (!under) return null;
  const copy = `${RECORDS_DIR}/${member.member}/${under.folder}${dir.slice(under.dir.length)}`;
  return linkAt(member.workspace, copy) ? null : path.join(member.workspace, copy);
}

// Writes each of `records` (recordsOf) of the checkout at `root` to the workspace at `workspace` where its copy there
// differs. Returns { copied } (workspace-relative paths).
function copyRecords(root, workspace, records, log) {
  const copied = [];
  for (const { rel, dest } of records) {
    const from = path.join(root, rel);
    const to = path.join(workspace, dest);
    const why = inTheWay(workspace, dest);
    if (why) {
      log(`records: ${rel} is not copied to the workspace (${dest} is ${why})`);
      continue;
    }
    if (fs.existsSync(to) && fs.readFileSync(to).equals(fs.readFileSync(from)) && modeOf(fs.statSync(to)) === modeOf(fs.statSync(from))) continue;
    const tmp = `${to}.${process.pid}.tmp`;
    put(from, tmp);
    fs.renameSync(tmp, to);
    copied.push(dest);
  }
  if (copied.length) log(`records: ${copied.length} file(s) copied to ${path.join(workspace, RECORDS_DIR)} (the workspace's to commit)`);
  return { copied };
}

// `factory uninstall --all` in the main checkout at `root` of the member `member` of the workspace at `workspace`, with
// `settings` (the member's): copies its run records to the workspace, then removes each record whose bytes are the
// same as its copy there. It reads no pointer, which an uninstall without --all has already taken. A record the
// workspace holds no copy of stays. The caller prunes the folders left empty. Returns { removed, kept }
// (checkout-relative paths).
export function takeBackRecords(root, { workspace, member, settings }, { log = () => {} } = {}) {
  const records = recordsOf(root, member, settings, log);
  copyRecords(root, workspace, records, log);
  const removed = [];
  const kept = [];
  for (const { rel, dest } of records) {
    const copy = path.join(workspace, dest);
    const same = !inTheWay(workspace, dest) && fs.lstatSync(copy, { throwIfNoEntry: false })?.isFile() && fs.readFileSync(copy).equals(fs.readFileSync(path.join(root, rel)));
    if (!same) {
      kept.push(rel);
      continue;
    }
    fs.rmSync(path.join(root, rel));
    removed.push(rel);
  }
  return { removed, kept };
}

// What the plan and test checks read at the revision `rev` (git.mjs gitReader). A workspace member never commits its
// plans and scenarios (they go back to the workspace), so there a path at or below their folders is read from the file
// system (fsReader) and every other path from git.
export function recordReader(config, rev) {
  const atRev = gitReader(config.root, rev);
  if (!config.workspace?.member) return atRev;
  const files = fsReader(config.root);
  const dirs = recordFolders(config, () => {}).map((f) => f.dir);
  const pick = (rel) => (dirs.some((d) => isUnder(memberRecordDir(rel) ?? '', d)) ? files : atRev);
  return { rev, read: (rel) => pick(rel).read(rel), list: (rel) => pick(rel).list(rel), walk: (rel) => pick(rel).walk(rel) };
}
