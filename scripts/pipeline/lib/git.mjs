import fs from 'node:fs';
import path from 'node:path';
import { acquireLock, releaseLock, run, sha } from './util.mjs';

export const git = (root, args, opts = {}) => run('git', args, { cwd: root, ...opts });

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// `git worktree add`, one at a time per repository (council C11: two stories started together raced on
// .git/config's lock writing the new branch's upstream, and one failed). A machine-wide lock file in the git common
// dir serialises the calls across processes; a lock git itself still reports is retried. Returns run()'s result;
// with allowFail false (the default) a failure throws.
export function addWorktree(root, args, { env, allowFail = false, waitMs = 120_000, retries = 3, pause = sleepSync } = {}) {
  const common = String(git(root, ['rev-parse', '--git-common-dir']).stdout ?? '').trim() || '.git';
  const lock = path.resolve(root, common, 'factory-worktree-add.lock');
  const deadline = Date.now() + waitMs;
  while (!acquireLock(lock)) {
    if (Date.now() > deadline) throw new Error(`waited ${Math.round(waitMs / 1000)} s for ${lock}; another worktree is being created`);
    pause(200);
  }
  try {
    let r;
    for (let attempt = 0; attempt <= retries; attempt++) {
      r = git(root, ['worktree', 'add', ...args], { env });
      if (r.status === 0 || !/could not lock|\.lock': File exists|Unable to create .*\.lock/i.test(String(r.stderr ?? ''))) break;
      pause(500 * (attempt + 1));
    }
    if (r.status !== 0 && !allowFail) throw new Error(`git worktree add ${args.join(' ')} failed (${r.status}): ${String(r.stderr ?? '').trim()}`);
    return r;
  } finally {
    releaseLock(lock);
  }
}

export function fsReader(root) {
  return {
    rev: null,
    read(rel) {
      try {
        return fs.readFileSync(path.join(root, rel), 'utf8');
      } catch {
        return null;
      }
    },
    list(relDir) {
      try {
        return fs.readdirSync(path.join(root, relDir)).sort();
      } catch {
        return [];
      }
    },
    walk(relDir) {
      const out = [];
      const visit = (rel) => {
        let entries;
        try {
          entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (SKIP_DIRS.has(entry.name)) continue;
          const child = `${rel}/${entry.name}`;
          if (entry.isDirectory()) visit(child);
          else if (entry.isFile()) out.push(child);
        }
      };
      visit(relDir);
      return out.sort();
    },
  };
}

// Build output and dependency folders of the common toolchains: never source, never worth walking.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj', 'TestResults', 'target', 'build', 'dist', '.gradle', '.venv', '__pycache__', 'vendor']);

export function gitReader(root, rev) {
  return {
    rev,
    read(rel) {
      const result = git(root, ['show', `${rev}:${rel}`]);
      return result.status === 0 ? result.stdout : null;
    },
    list(relDir) {
      const result = git(root, ['ls-tree', '--name-only', '-z', `${rev}:${relDir}`]);
      return result.status === 0 ? result.stdout.split('\0').filter(Boolean).sort() : [];
    },
    walk(relDir) {
      const result = git(root, ['ls-tree', '-r', '--name-only', '-z', rev, '--', relDir]);
      return result.status === 0
        ? result.stdout
            .split('\0')
            .filter((f) => f && !f.split('/').some((part) => SKIP_DIRS.has(part)))
            .sort()
        : [];
    },
  };
}

// The main checkout of the repository `root` belongs to: a worktree's folder is not the repository's own. `root` itself
// when git cannot say (not a repository, or a bare common dir).
export function mainCheckoutOf(root) {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const dir = common.status === 0 ? common.stdout.trim() : '';
  return dir && path.basename(dir) === '.git' ? path.dirname(dir) : root;
}

// Whether the repository-relative path `p` is the folder `dir` or below it.
export const isUnder = (p, dir) => p === dir || p.startsWith(`${dir}/`);

// What the checkout at `root` tracks among `paths` (a folder: every tracked file under it), in one git call: whether a
// path is tracked, and the tracked files under a folder. With core.ignorecase (macOS and Windows checkouts) a path
// matches in any case, as it does on the disk, where writing `.claude/rules/factory.md` replaces a tracked
// `.claude/Rules/Factory.md`.
export function trackedOf(root, paths) {
  if (!paths.length) return { tracked: () => false, under: () => [] };
  const ignoreCase = git(root, ['config', '--bool', 'core.ignorecase']).stdout.trim() === 'true';
  const r = git(root, ['ls-files', '-z', '--', ...paths.map((p) => `:(literal${ignoreCase ? ',icase' : ''})${p}`)]);
  if (r.status !== 0) throw new Error(`git ls-files in ${root} failed: ${r.stderr}`);
  const files = r.stdout.split('\0').filter(Boolean);
  const fold = (p) => (ignoreCase ? p.toLowerCase() : p).replace(/\/$/, '');
  return { tracked: (p) => files.some((f) => isUnder(fold(f), fold(p))), under: (dir) => files.filter((f) => isUnder(fold(f), fold(dir))) };
}

// The first part of `p` in the checkout at `root` (a folder above it, or `p` itself) that is a symbolic link, or null.
// git does not follow one (`ls-files` says nothing about the paths below it), and a write or removal through it lands
// in another place, often a file the checkout tracks.
export function linkOn(root, p) {
  const parts = p.split('/');
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/');
    const stat = fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) return rel;
  }
  return null;
}

export function revExists(root, rev) {
  return git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).status === 0;
}

// Where HEAD forked from `base`, or null when git finds no fork point (a shallow checkout, unrelated histories).
export function forkPoint(root, base) {
  const r = git(root, ['merge-base', 'HEAD', base]);
  return r.status === 0 ? r.stdout.trim() : null;
}

export function mergeBase(root, baseRef) {
  for (const ref of [baseRef, 'main', 'origin/main']) {
    if (!ref || !revExists(root, ref)) continue;
    const result = git(root, ['merge-base', 'HEAD', ref]);
    if (result.status === 0) return result.stdout.trim();
  }
  return revExists(root, 'HEAD') ? 'HEAD' : null;
}

export function currentBranch(root) {
  const result = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return result.status === 0 ? result.stdout.trim() : '';
}

export function changedFiles(root, from, to) {
  if (!from || !revExists(root, from)) return [];
  const args = to ? ['diff', '--name-only', from, to] : ['diff', '--name-only', from];
  const result = git(root, args);
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : [];
}

// Every file that differs from `base` in the working tree: committed or not, new, deleted, and both names of a moved one.
// `specs` are git pathspecs.
export function worktreeChanges(root, base, specs = []) {
  const list = (args) => {
    const result = git(root, [...args, '-z', '--', ...specs]);
    return result.status === 0 ? result.stdout.split('\0').filter(Boolean) : [];
  };
  return [...new Set([...list(['diff', '--name-only', '--no-renames', base]), ...list(['ls-files', '--others', '--exclude-standard'])])];
}

const excludeSpecs = (excludes) => ['--', '.', ...excludes.map((p) => `:(exclude)${p}`)];

function untracked(root, excludes) {
  const result = git(root, ['ls-files', '--others', '--exclude-standard', ...excludeSpecs(excludes)]);
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean).sort() : [];
}

// Fingerprint of the implementation changes (tracked diff against the merge base plus untracked
// files), ignoring tests, plans and pipeline bookkeeping so feature verification agent output never invalidates a review.
export function implChanges(config) {
  const base = mergeBase(config.root, config.baseRef);
  if (!base) return { base: null, hash: '', files: [] };
  const diff = git(config.root, ['diff', '--no-ext-diff', base, ...excludeSpecs(config.implExclude)]).stdout;
  const names = git(config.root, ['diff', '--name-only', base, ...excludeSpecs(config.implExclude)])
    .stdout.split('\n')
    .filter(Boolean);
  const newFiles = untracked(config.root, config.implExclude);
  const newHashes = newFiles.map((f) => `${f}:${git(config.root, ['hash-object', f]).stdout.trim()}`);
  const files = [...new Set([...names, ...newFiles])].sort();
  if (files.length === 0) return { base, hash: '', files };
  return { base, hash: sha(`${diff}\n${newHashes.join('\n')}`), files };
}

export function implDiff(config, maxChars = 200_000) {
  const { base, files } = implChanges(config);
  if (!base) return '';
  const stat = git(config.root, ['diff', '--stat', base, ...excludeSpecs(config.implExclude)]).stdout;
  let diff = git(config.root, ['diff', '--no-ext-diff', base, ...excludeSpecs(config.implExclude)]).stdout;
  for (const file of untracked(config.root, config.implExclude)) {
    const content = fs.readFileSync(path.join(config.root, file), 'utf8');
    diff += `\n--- /dev/null\n+++ b/${file} (new, untracked)\n${content.split('\n').map((l) => `+${l}`).join('\n')}\n`;
  }
  if (diff.length > maxChars) {
    diff = `${diff.slice(0, maxChars)}\n… diff truncated at ${maxChars} chars; read the remaining files directly: ${files.join(', ')}`;
  }
  return `Base commit: ${base}\n\n${stat}\n${diff}`;
}
