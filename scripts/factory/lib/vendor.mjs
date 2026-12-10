// Vendored agents and skills (factory-workspace.json `vendor[]`): the listed paths of a pinned commit of a local source
// repository, copied into the workspace at vendor/<id>/tree/ with the workspace's patches (the .patch files in
// vendor/<id>/patches/) applied, and rendered from there into each member the entry lists (workspace-render.mjs). The
// engine never fetches the commit and never changes the source repository: it only reads its objects.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError, readJsonFile } from '../../pipeline/lib/config-error.mjs';
import { git } from '../../pipeline/lib/git.mjs';
import { WORKSPACE_FILE, insidePath } from '../../pipeline/lib/workspace.mjs';

const HINT = 'run factory workspace vendor';
// The modes of the regular files git stores; anything else (a symbolic link, a submodule) is refused.
const FILE_MODES = new Set(['100644', '100755']);

const isUnder = (p, dir) => p === dir || p.startsWith(`${dir}/`);
const folderOf = (ws, id) => path.join(ws.root, 'vendor', id);
const treeOf = (ws, id) => path.join(folderOf(ws, id), 'tree');
const recordOf = (ws, id) => path.join(folderOf(ws, id), 'vendored.json');

// A file's bytes, executable or not (vendored files and vendored.json).
function put(file, bytes, executable = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  fs.chmodSync(file, executable ? 0o755 : 0o644);
}

const outsideProblem = (label, p) => `${label}: ${p} is not a path inside the repository (a "..", "." or .git part), and vendor writes nothing for it`;

// The regular files under the entry's source paths at its commit: [{ path, sha, executable }]. A path git prints with a
// "..", "." or .git part (a tree written by hand can hold one) is refused before any file is written.
function blobsOf(repo, entry, label) {
  const sources = Object.keys(entry.files);
  const r = git(repo, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', entry.commit, '--', ...sources]);
  if (r.status !== 0) throw new ConfigError(`${label}: git ls-tree ${entry.commit} in ${repo} failed: ${r.stderr.trim()}`);
  const blobs = r.stdout.split('\0').filter(Boolean).map((line) => {
    const [info, p] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
    const [mode, type, sha] = info.split(' ');
    if (!insidePath(p)) throw new ConfigError(outsideProblem(label, p));
    if (type !== 'blob' || !FILE_MODES.has(mode)) {
      const what = mode === '120000' ? 'a symbolic link' : type === 'commit' ? 'a submodule' : `of mode ${mode}`;
      throw new ConfigError(`${label}: ${p} is ${what} in commit ${entry.commit} of ${repo}, and vendor copies regular files only`);
    }
    return { path: p, sha, executable: mode === '100755' };
  });
  for (const s of sources) if (!blobs.some((b) => isUnder(b.path, s))) throw new ConfigError(`${label}: ${s} is not in commit ${entry.commit} of ${repo}`);
  return blobs;
}

function blobBytes(repo, sha) {
  const r = spawnSync('git', ['cat-file', 'blob', sha], { cwd: repo, maxBuffer: 1024 * 1024 * 1024, timeout: 120_000 });
  if (r.status !== 0) throw new Error(`git cat-file blob ${sha} in ${repo} failed: ${String(r.stderr).trim()}`);
  return r.stdout;
}

// Applies one patch in `dir`, a folder outside any repository (git apply then patches the files there, as patch does).
function apply(dir, patch, label, ws) {
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[k];
  const r = git(dir, ['apply', '-p1', patch], { env });
  if (r.status !== 0) throw new ConfigError(`${label}: patch ${path.relative(ws.root, patch).split(path.sep).join('/')} does not apply: ${r.stderr.trim()}`);
}

// Every file under `dir`, relative, `/`-separated and sorted; a symbolic link (a patch can make one) is refused.
function filesIn(dir, label, rel = '') {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (!insidePath(p)) throw new ConfigError(outsideProblem(label, p));
    if (e.isDirectory()) return filesIn(dir, label, p);
    if (!e.isFile()) throw new ConfigError(`${label}: the patches leave ${p} as a symbolic link or special file, and vendor copies regular files only`);
    return [p];
  }).sort();
}

// Puts the folder `built` at vendor/<id>/tree/ of the workspace, in place of the previous tree.
function replaceTree(ws, id, built) {
  const tree = treeOf(ws, id);
  const next = `${tree}.next`;
  const old = `${tree}.old`;
  for (const p of [next, old]) fs.rmSync(p, { recursive: true, force: true });
  fs.cpSync(built, next, { recursive: true });
  if (fs.existsSync(tree)) fs.renameSync(tree, old);
  fs.renameSync(next, tree);
  fs.rmSync(old, { recursive: true, force: true });
}

function vendorOne(ws, entry) {
  const label = `vendor ${entry.id}`;
  const repo = path.resolve(ws.root, entry.repo);
  if (!fs.existsSync(repo) || git(repo, ['rev-parse', '--git-dir']).status !== 0) throw new ConfigError(`${label}: ${repo} is not a git repository`);
  if (git(repo, ['cat-file', '-e', `${entry.commit}^{commit}`]).status !== 0) throw new ConfigError(`${label}: commit ${entry.commit} is not in ${repo}, fetch it there first`);
  const blobs = blobsOf(repo, entry, label);
  const patchDir = path.join(folderOf(ws, entry.id), 'patches');
  const patches = fs.existsSync(patchDir) ? fs.readdirSync(patchDir).filter((n) => n.endsWith('.patch') && fs.statSync(path.join(patchDir, n)).isFile()).sort() : [];
  const built = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-vendor-')));
  try {
    for (const b of blobs) put(path.join(built, b.path), blobBytes(repo, b.sha), b.executable);
    for (const name of patches) apply(built, path.join(patchDir, name), label, ws);
    const files = filesIn(built, label);
    replaceTree(ws, entry.id, built);
    put(recordOf(ws, entry.id), `${JSON.stringify({ repo: entry.repo, commit: entry.commit, files, patches, at: new Date().toISOString() }, null, 2)}\n`);
    return { id: entry.id, commit: entry.commit, files, patches };
  } finally {
    fs.rmSync(built, { recursive: true, force: true });
  }
}

// Vendors every entry of the workspace `ws` (workspace.mjs readWorkspace), or only the one `id` names: the listed
// source paths at the pinned commit, patched, into vendor/<id>/tree/, and vendor/<id>/vendored.json. A failure (a
// commit the source lacks, a symbolic link, a patch that does not apply) leaves the previous tree as it was.
// [{ id, commit, files, patches }]
export function vendor(ws, { id = null } = {}) {
  const entries = ws.doc.vendor ?? [];
  if (id !== null && !entries.some((v) => v.id === id)) throw new ConfigError(`${path.join(ws.root, WORKSPACE_FILE)} lists no vendor "${id}"`);
  return entries.filter((v) => id === null || v.id === id).map((v) => vendorOne(ws, v));
}

// Why vendor/<id>/tree/ of the entry `v` is not what factory-workspace.json pins, naming `factory workspace vendor`:
// missing, vendored at another commit, or lacking a listed source path (the file changed since). Null when it is.
function treeProblem(ws, v) {
  const tree = treeOf(ws, v.id);
  const at = fs.existsSync(tree) ? readJsonFile(recordOf(ws, v.id), recordOf(ws, v.id))?.commit : null;
  if (!at) return `vendor ${v.id} is not vendored yet (no vendor/${v.id}/tree), ${WORKSPACE_FILE} pins ${v.commit}: ${HINT}`;
  if (at !== v.commit) return `vendor ${v.id} is at ${at}, ${WORKSPACE_FILE} pins ${v.commit}: ${HINT}`;
  const missing = Object.keys(v.files).find((src) => !fs.existsSync(path.join(tree, src)));
  return missing ? `vendor ${v.id}: vendor/${v.id}/tree has no ${missing} (${WORKSPACE_FILE} lists it, and it changed since the last vendor run): ${HINT}` : null;
}

// Each vendor entry of the workspace `ws` with why its tree is not the pinned one (null when it is; an unreadable
// vendored.json is its problem too): [{ id, commit, problem }] (factory doctor --workspace).
export const vendorStates = (ws) =>
  (ws.doc.vendor ?? []).map((v) => {
    try {
      return { id: v.id, commit: v.commit, problem: treeProblem(ws, v) };
    } catch (error) {
      return { id: v.id, commit: v.commit, problem: error.message };
    }
  });

// What the member `name` gets from the vendored trees: [{ id, tree, src, dest }], each the folder or file
// vendor/<id>/tree/<src> going to <dest>. A tree that is not the pinned one (treeProblem) is a ConfigError.
export function vendorSources(ws, name) {
  return (ws.doc.vendor ?? []).filter((v) => v.members.includes(name)).flatMap((v) => {
    const problem = treeProblem(ws, v);
    if (problem) throw new ConfigError(problem);
    return Object.entries(v.files).map(([src, dest]) => ({ id: v.id, tree: treeOf(ws, v.id), src, dest }));
  });
}
