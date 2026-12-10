// The members' code for the story stage's agents at a workspace root: per member, a repository in the machine cache at
// the member's base branch, which those agents may read with Read, Glob and Grep and nothing else (FACTORY_GUARD_READ_ALLOW,
// story-guard.mjs installGuard). Each is made with `git init` and filled by a fetch from the member's folder, never a
// clone or a worktree of it: it shares no objects (the fetch writes a pack), config or refs with the member, and holds
// none of the developer's branches. Every git command in a base names its .git outright and runs without hooks or a
// file-system monitor, in the isolated environment and without an LFS download, so nothing in a base runs code in the
// harness. A base whose .git holds anything git does not write there, or a config other than a fresh base's, is made
// again before it is used, and nothing the base does not track survives a refresh.
// (Not in workspace.mjs: that module may import neither config.mjs, which the member's settings come from, nor
// isolation.mjs, which imports it.)
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { memberOverlay } from './config.mjs';
import { ConfigError } from './config-error.mjs';
import { git } from './git.mjs';
import { isolatedEnv } from './isolation.mjs';
import { machineCache } from './machine-cache.mjs';
import { baseRefOf } from './settings.mjs';
import { isInside, realTarget } from './util.mjs';

const BASES_DIR = 'workspace-bases';
// What a base's ref may be: origin/<branch>.
const ORIGIN_BRANCH = /^origin\/([A-Za-z0-9_][A-Za-z0-9._/-]*)$/;
// What a base's .git may hold: what git init (with no template), the fetch, the checkout and git's own housekeeping
// write. Anything else (commondir, gitdir, config.worktree, info/attributes, a worktrees/ or modules/ folder) can point
// git at other config, refs or attributes, so the base is made again.
const GIT_ENTRIES = new Set(['HEAD', 'config', 'index', 'FETCH_HEAD', 'ORIG_HEAD', 'packed-refs', 'objects', 'refs', 'logs', 'hooks']);
const OBJECT_INFO = new Set(['packs', 'commit-graph', 'commit-graphs']);
// The harness's variables that would point a git command at another repository, index or object store.
const REPO_ENV = ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE'];
// Every git command in a base: no hook and no file-system monitor runs, whatever any config says.
const NO_CODE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

// The base branch of the workspace member `name` (`ws`: readWorkspace's): its merged settings' baseRef.
export const memberBaseRef = (ws, name) => baseRefOf(memberOverlay(ws, name));

function branchOf(ref, name) {
  const branch = ORIGIN_BRANCH.exec(ref)?.[1];
  if (!branch || branch.split('/').some((part) => !part || part === '..' || part.startsWith('.'))) {
    throw new ConfigError(`member "${name}": its base clone for the story stage needs a baseRef of the form origin/<branch> (it is ${JSON.stringify(ref)})`);
  }
  return branch;
}

// A git command in the base at `dir`: its .git and folder named outright (no commondir or gitdir file is followed).
const baseGit = (dir, args, env) => git(dir, [...NO_CODE, ...args], { env: { ...env, GIT_DIR: path.join(dir, '.git'), GIT_COMMON_DIR: path.join(dir, '.git'), GIT_WORK_TREE: dir }, allowFail: false });

// An empty base at `dir` (no template: no hooks folder at all). A tracked symbolic link is checked out as a plain file
// (core.symlinks), so no link in a base leads out of it.
function initBase(dir, env) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, [...NO_CODE, 'init', '-q', '--template=', dir], { env, allowFail: false });
  baseGit(dir, ['config', 'core.symlinks', 'false'], env);
}

// The .git/config a base gets, made in the harness for this run: a scratch base beside the bases (the same file system,
// so git probes the same case and Unicode handling).
function expectedConfig(root, env) {
  fs.mkdirSync(root, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(root, '.expected-'));
  try {
    initBase(scratch, env);
    return fs.readFileSync(path.join(scratch, '.git', 'config'));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Whether the base at `dir` may be used as it is: it and its .git are folders, not links; its .git holds only the
// entries git itself writes there and no link at all; objects/info holds no alternates; hooks/ holds only git's
// samples; and its .git/config is `config`. Anything unreadable means no.
function intact(dir, config) {
  const gitDir = path.join(dir, '.git');
  const names = (d) => (fs.existsSync(d) ? fs.readdirSync(d) : []);
  try {
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(gitDir).isDirectory()) return false;
    if (!names(gitDir).every((n) => GIT_ENTRIES.has(n))) return false;
    if (fs.readdirSync(gitDir, { recursive: true, withFileTypes: true }).some((e) => e.isSymbolicLink())) return false;
    if (!names(path.join(gitDir, 'objects', 'info')).every((n) => OBJECT_INFO.has(n))) return false;
    if (!names(path.join(gitDir, 'hooks')).every((n) => n.endsWith('.sample'))) return false;
    return fs.readFileSync(path.join(gitDir, 'config')).equals(config);
  } catch {
    return false;
  }
}

// What a member must have before its base can be brought up to date: its folder, and origin/<branch> in it.
function memberProblem(m, branch) {
  if (!fs.existsSync(m.folder)) return `member "${m.name}" has no folder at ${m.folder}: clone ${m.repo} to ${m.folder}, or set members.${m.name}.folder in factory-workspace.local.json`;
  if (git(m.folder, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`]).status !== 0) return `member "${m.name}" has no origin/${branch} in ${m.folder}: run git fetch origin ${branch} there, or set baseRef`;
  return null;
}

// Each member's base, at <machine cache>/workspace-bases/<first 12 hex of sha256(workspace root)>/<member>, brought to
// the member's origin/<branch>: `git fetch origin <branch>` in the member first (the harness's own environment; a
// failure is logged and the base stays at the last fetched commit), unless `fetch` is false. `config`: the settings the
// isolated environment of the base's commands follows. Returns { <member>: absolute path }. Throws a ConfigError when a
// base would lie inside the workspace or a member, or around one, or when a member has no folder or no origin/<branch>.
export function memberBases(ws, { fetch = true, log = () => {}, config = null, baseRef = (name) => memberBaseRef(ws, name) } = {}) {
  const root = path.join(realTarget(machineCache()), BASES_DIR, createHash('sha256').update(realTarget(ws.root)).digest('hex').slice(0, 12));
  const owned = [ws.root, ...ws.members.map((m) => m.folder)].map(realTarget);
  const env = { ...Object.fromEntries(Object.entries(isolatedEnv(config)).filter(([k]) => !REPO_ENV.includes(k))), GIT_LFS_SKIP_SMUDGE: '1' };
  const bases = ws.members.map((m) => {
    const dir = path.join(root, m.name);
    const clash = owned.find((o) => isInside(dir, o) || isInside(o, dir));
    if (clash) throw new ConfigError(`the base clone of member "${m.name}" would be ${dir}, inside ${clash} or around it; set FACTORY_CACHE_DIR to a folder outside the workspace and its members`);
    return { m, dir, branch: branchOf(baseRef(m.name), m.name) };
  });
  const expected = expectedConfig(root, env);
  for (const { m, dir, branch } of bases) {
    if (fetch && fs.existsSync(m.folder)) {
      const r = git(m.folder, ['fetch', '-q', 'origin', branch]);
      if (r.status !== 0) log(`member ${m.name}: git fetch origin ${branch} failed, so its base clone stays at the last fetched commit: ${String(r.stderr ?? '').trim()}`);
    }
    const problem = memberProblem(m, branch);
    if (problem) throw new ConfigError(problem);
    if (!intact(dir, expected)) {
      fs.rmSync(dir, { recursive: true, force: true });
      initBase(dir, env);
    }
    const ref = `refs/remotes/base/${branch}`;
    baseGit(dir, ['-c', 'fetch.unpackLimit=1', 'fetch', '-q', '--no-tags', m.folder, `+refs/remotes/origin/${branch}:${ref}`], env);
    // Nothing the base's checkout does not track survives a refresh. Cleaned before the checkout too: a planted
    // .gitattributes in the work tree would otherwise switch on a filter while the checkout writes the files.
    const clean = () => baseGit(dir, ['clean', '-q', '-ffdx'], env);
    clean();
    baseGit(dir, ['checkout', '-q', '--force', '--detach', ref], env);
    clean();
  }
  return Object.fromEntries(bases.map(({ m, dir }) => [m.name, dir]));
}
