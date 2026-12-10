// Where the rule store's changes live between the steps (council round 1 F7, round 2 SOL-11). A stage that proposes rules
// (the story stage, the codebase pass, test automation's adapter) runs on a pipeline machine; the owner's answers are
// applied by `board resolve-check`, often in a CI job whose checkout is the base branch. So:
//   - the stage publishes what it proposed (`publishProposals`): a commit of the reviewed rules' files on top of the
//     base branch, pushed to `rules/proposals/<ref>`; the review's marker names it (`store`);
//   - the review's answers are applied on the base branch (`applyOnBase`): in a worktree of the base branch with the
//     reviewed files brought from the proposals commit (or, without one, from this checkout), committed to
//     `rules/review/<ref>-r<round>` and pushed, as the publisher the delivery uses (the pipeline's PR bot where it is set
//     up, so the push starts the branch's CI). The factory then opens its pull request through the shared delivery
//     (`deliverReview`: after the branch's CI passes, owner requirement C16); the owner does nothing more. The resolve
//     job's reply names the branch and records the versions approved (approval.mjs), which is what lets that pull
//     request through the rule gate;
//   - nothing is reported as approved, and no review is closed, unless the push worked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addWorktree, git } from '../../pipeline/lib/git.mjs';
import { renderedLauncher } from '../../factory/lib/launcher.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { readJson, writeJson } from '../../pipeline/lib/util.mjs';
import { AREAS_FILE, LOCK_FILE, REJECTED_FILE, findRule, rulesDir, storePath } from './store.mjs';
import { runtimeCopy } from './formalise.mjs';
import { RULES_REVIEW } from './review.mjs';

const slug = (s) => String(s).replace(/^#/, '').replace(/[^A-Za-z0-9._-]+/g, '-');

// The base branch: { rev, remote, branch }. `origin/main` is branch main of the remote origin (a remote this checkout
// has); a bare name is a local branch.
export function baseBranch(config) {
  const ref = config.baseRef;
  const [head, ...rest] = ref.split('/');
  const remote = rest.length && git(config.root, ['remote', 'get-url', head]).status === 0 ? head : null;
  return remote ? { rev: ref, remote, branch: rest.join('/') } : { rev: ref, remote: null, branch: ref };
}

// The remote the store's branches are pushed to (the base branch's, else origin), when this checkout has it.
function pushRemote(config) {
  const remote = baseBranch(config).remote ?? 'origin';
  return git(config.root, ['remote', 'get-url', remote]).status === 0 ? remote : null;
}
const resolves = (root, rev) => git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).status === 0;
// Whether the base branch resolves here, fetched from its remote when this checkout lacks it (a CI checkout has it, as
// checked out; a pipeline machine's may be behind, which a pull request merges as usual).
function resolveBase(config) {
  const { rev, remote, branch } = baseBranch(config);
  if (!resolves(config.root, rev) && remote) git(config.root, ['fetch', '-q', remote, branch]);
  return resolves(config.root, rev);
}

// A committer for the commits the factory makes itself, where git has none configured (a CI job).
const IDENTITY = ['-c', `user.name=${process.env.GIT_COMMITTER_NAME || 'factory'}`, '-c', `user.email=${process.env.GIT_COMMITTER_EMAIL || 'factory@users.noreply.github.com'}`];
const must = (r, what) => {
  if (r.status !== 0) throw new Error(`${what} failed: ${String(r.stderr ?? r.stdout ?? '').trim().split('\n')[0]}`);
  return String(r.stdout ?? '').trim();
};

// The store files of rules `ids` (repository paths): each rule's file and folder, and the store's shared records (the
// important areas, the lock, the rejected proposals).
export function storePaths(config, ids) {
  const dir = storePath(config);
  return [...ids.flatMap((id) => [`${dir}/${id}.md`, `${dir}/${id}`]), `${dir}/${AREAS_FILE}`, `${dir}/${LOCK_FILE}`, `${dir}/${REJECTED_FILE}`];
}

// Publishes the store files of rules `ids` from this checkout as one commit on top of the base branch (HEAD where the
// base branch does not resolve here), on the branch `rules/proposals/<ref>`, pushed where there is a remote. Returns
// { branch, sha }. Throws when git fails.
export function publishProposals(config, { ref, ids }) {
  const { rev: baseRev } = baseBranch(config);
  const rev = resolveBase(config) ? baseRev : 'HEAD';
  const paths = storePaths(config, ids).filter((p) => fs.existsSync(path.join(config.root, p)));
  const sha = commitOnto(config, rev, ['-f', '--', ...paths], `rules: proposals of ${ref} for the owner's review`);
  const branch = `rules/proposals/${slug(ref)}`;
  must(git(config.root, ['update-ref', `refs/heads/${branch}`, sha]), `git update-ref ${branch}`);
  const remote = pushRemote(config);
  if (remote) must(git(config.root, ['push', '-q', '-f', remote, `${sha}:refs/heads/${branch}`]), `git push ${remote} ${branch}`);
  return { branch, sha };
}

// A commit on top of `rev` of the checkout's files `add` names (`git add -A <add>`), through an index of its own (the
// checkout's own index and files are left as they are). Returns its sha. Throws when git fails.
function commitOnto(config, rev, add, message) {
  const index = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-index-')), 'index');
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    must(git(config.root, ['read-tree', rev], { env }), `git read-tree ${rev}`);
    must(git(config.root, ['add', '-A', ...add], { env }), 'git add');
    const tree = must(git(config.root, ['write-tree'], { env }), 'git write-tree');
    return must(git(config.root, [...IDENTITY, 'commit-tree', tree, '-p', rev, '-m', message]), 'git commit-tree');
  } finally {
    fs.rmSync(path.dirname(index), { recursive: true, force: true });
  }
}

// The checkout as one commit on top of HEAD (its tracked and untracked files, not the ignored ones): the commit under
// test, taken before any of the change's code runs. The rule gate reads every rule from a fresh export of it, never from
// the live checkout, which a rule's run could have changed for the next (council round 4, R4-1).
export const checkoutCommit = (config) => commitOnto(config, 'HEAD', [], 'rules: the checkout under test');

// A fresh export of `rev`: a detached worktree of its own (`prefix` names its temp folder). Returns { dir, remove }.
// The gate reads the base branch's settings (trustedConfig), never the checkout's, so the export needs no workspace overlay.
// overlay: none (the gate's export is exactly the commit, as in CI: exportDrift fails on any other file)
export function exportOf(config, rev, prefix = 'rules-export-') {
  // Its real path (council round 12, SOL-46: macOS's temp folder is a link, and a language server knows files by their
  // real paths).
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  // No hook of the repository runs for the gate's own checkout (an escaped process could have planted one).
  addWorktree(config.root, ['-q', '--detach', dir, rev], { env: { ...process.env, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: '/dev/null' } });
  const commit = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  // A temp folder: a folder the system will not let go (a sandbox, a file still held) is left behind with a warning,
  // never thrown over what its caller already did (a review's pushed branch).
  const remove = () => {
    git(config.root, ['worktree', 'remove', '--force', dir]);
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (error) {
      process.stderr.write(`[rules] WARNING: could not remove the temporary checkout ${dir} (${error.code ?? error.message}); delete it by hand\n`);
    }
  };
  return { dir, remove, drift: () => exportDrift(dir, commit, (rel) => renderedLauncher(config.installRoot, dir, rel)) };
}

// Why the export `dir` is no longer `commit` (council round 5, R5-1), or null: each file of the commit hashed again from
// its bytes (no filter, no stat cache: what git status trusts a planted filter could fake), each link read again, and
// every other file in the folder. A file git ignores counts too: nothing the gate runs writes into an export. `exempt`
// (rel) names a file whose checked-out bytes differ from its blob by design: the factory's own CRLF launcher, while it
// is the template's bytes (launcher.mjs).
export function exportDrift(dir, commit, exempt = () => false) {
  const listed = git(dir, ['ls-tree', '-r', '-z', '--full-tree', commit]);
  if (listed.status !== 0) return `git cannot read ${commit.slice(0, 12)} (${String(listed.stderr).trim()})`;
  const entries = listed.stdout.split('\0').filter(Boolean).map((l) => {
    const [meta, file] = [l.slice(0, l.indexOf('\t')), l.slice(l.indexOf('\t') + 1)];
    const [mode, type, sha] = meta.split(' ');
    return { mode, type, sha, file };
  }).filter((e) => e.type === 'blob');
  const changed = [];
  const files = entries.filter((e) => e.mode !== '120000');
  const hashed = files.length ? git(dir, ['hash-object', '--no-filters', '--stdin-paths'], { input: files.map((e) => e.file).join('\n') }).stdout.split('\n') : [];
  files.forEach((e, i) => hashed[i] !== e.sha && !exempt(e.file) && changed.push(e.file));
  for (const e of entries.filter((x) => x.mode === '120000')) {
    let target = null;
    try {
      target = fs.readlinkSync(path.join(dir, e.file));
    } catch {
      // gone, or no longer a link
    }
    if (target !== git(dir, ['cat-file', 'blob', e.sha]).stdout) changed.push(e.file);
  }
  const known = new Set(entries.map((e) => e.file));
  const walk = (rel) => fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((d) => {
    const child = rel ? `${rel}/${d.name}` : d.name;
    if (!rel && d.name === '.git') return [];
    return d.isDirectory() && !d.isSymbolicLink() ? walk(child) : known.has(child) ? [] : [child];
  });
  changed.push(...walk(''));
  const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  if (head !== commit) return `the export of ${commit.slice(0, 12)} is now at ${head || 'no commit'}`;
  return changed.length ? `the export of ${commit.slice(0, 12)} changed: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', ...' : ''}` : null;
}

// A worktree of the base branch holding the reviewed rules' files (`ids`): from the proposals commit the marker names
// (`store`), else from this checkout. Returns { dir, remove }.
function reviewWorkspace(config, { store, ids }) {
  const { rev } = baseBranch(config);
  if (!resolveBase(config)) throw new Error(`the base branch ${rev} does not resolve here`);
  const { dir, remove } = exportOf(config, rev, 'rules-review-');
  try {
    const own = { ...config, root: dir };
    const wanted = storePaths(own, ids).filter((p) => !p.endsWith(LOCK_FILE) && !p.endsWith(REJECTED_FILE));
    if (store?.sha) {
      if (!resolves(config.root, store.sha)) must(git(config.root, ['fetch', '-q', pushRemote(config) ?? 'origin', store.branch]), `git fetch ${store.branch}`);
      const present = wanted.filter((p) => git(dir, ['cat-file', '-e', `${store.sha}:${p}`]).status === 0);
      if (present.length) must(git(dir, ['checkout', store.sha, '--', ...present]), 'git checkout (the reviewed rules)');
    } else {
      for (const p of wanted) if (fs.existsSync(path.join(config.root, p))) fs.cpSync(path.join(config.root, p), path.join(dir, p), { recursive: true });
    }
    return { dir, remove };
  } catch (error) {
    remove();
    throw error;
  }
}

// Applies a review's answers on the base branch (see the header). `apply(config)` makes the store changes in the
// config it is given and returns { outcome, note, after? }. Returns its result with the pushed branch and its base
// (`branch`, `base`) and `deliver(deps)`, which opens its pull request (deliverReview), or { outcome: 'not-applied',
// note } when the store could not be read or the change not pushed. `publisher`: the delivery's (lib/bot.mjs
// prPublisher), whose identity pushes the branch; without one, this checkout's own remote and credentials.
export function applyOnBase(config, { marker, issue, ids, publisher = null }, apply) {
  let ws;
  try {
    ws = reviewWorkspace(config, { store: marker.store, ids });
  } catch (error) {
    return { outcome: 'not-applied', note: `the reviewed rules could not be read on the base branch (${error.message}); nothing was recorded` };
  }
  try {
    const own = { ...config, root: ws.dir };
    const done = apply(own);
    if (done.outcome === 'not-applied') return done;
    const dir = path.relative(ws.dir, rulesDir(own)) || '.';
    // The store, and the run-time copy of each approved native statement beside its shipped code (formalise.mjs).
    const copies = ids.map((id) => findRule(own, id)).filter((r) => r?.data.formal).map((r) => runtimeCopy(own, r.id, r.data.formal.tool)).filter((c) => c && fs.existsSync(path.join(ws.dir, c)));
    git(ws.dir, ['add', '-A', '--', dir, ...copies]);
    if (git(ws.dir, ['diff', '--cached', '--quiet']).status === 0) return done;
    const { branch: base } = baseBranch(config);
    const branch = `rules/review/${slug(marker.key ?? issue.number)}-r${marker.round ?? 1}`;
    must(git(ws.dir, [...IDENTITY, 'commit', '-q', '-m', `rules: the owner's answers to the review on #${issue.number}`]), 'git commit');
    pushReview(config, ws.dir, branch, publisher);
    must(git(config.root, ['branch', '-f', branch, git(ws.dir, ['rev-parse', 'HEAD']).stdout.trim()]), `git branch ${branch}`);
    return { ...done, branch, base, deliver: (deps) => deliverReview(config, { branch, issue }, deps) };
  } catch (error) {
    return { outcome: 'not-applied', note: `the answers could not be committed (${error.message}); nothing was recorded, and the review stays open` };
  } finally {
    ws.remove();
  }
}

// Pushes the review's branch: as the delivery's publisher (its push starts the branch's CI, which the delivery waits
// for), else to this checkout's remote. The branch is the factory's own: a review resolved again (a run that pushed it,
// then stopped before its pull request) replaces it, leased on the commit the remote holds. Throws when the push fails.
function pushReview(config, dir, branch, publisher) {
  if (publisher) {
    must(git(dir, ['branch', '-f', branch, 'HEAD']), `git branch ${branch}`);
    const lease = git(dir, ['ls-remote', pushRemote(config) ?? 'origin', `refs/heads/${branch}`]).stdout.split(/\s/)[0] || null;
    must(publisher.push(dir, branch, { upstream: false, lease }), `git push ${branch} (as ${publisher.bot ?? 'this checkout\'s login'})`);
    return;
  }
  const remote = pushRemote(config);
  if (!remote) throw new Error('this checkout has no remote to push the review\'s branch to');
  must(git(dir, ['push', '-q', '-f', remote, `HEAD:refs/heads/${branch}`]), `git push ${remote} ${branch}`);
}

// Opens the pull request of a review's store change through the factory's own delivery (retro lessons.mjs publish:
// implement.mjs deliverFinished, owner requirements C16 and C18): pushed, its CI proven, then opened once (a draft,
// marked ready when its checks are green, where the push runs no pipeline). Its rule gate passes on the review's
// approval record. `deps`: the delivery's host side (tests give a fake one). Returns publish's result.
export async function deliverReview(config, { branch, issue }, deps = {}) {
  const { publish } = await import('../../retro/lib/lessons.mjs');
  const file = path.join(config.root, setting(config, 'stateDir'), 'rules-review', `${slug(branch)}.json`);
  // The delivery's record, through the redaction boundary (util.mjs writeJson).
  const load = () => readJson(file, null);
  const save = (s) => writeJson(file, s);
  const delivery = { id: RULES_REVIEW, dir: path.join(config.root, setting(config, 'stateDir'), RULES_REVIEW), save, load };
  return publish(config, { branch, push: true, delivery, title: `rules: the owner's answers to the review on #${issue.number}`, body: `The rule store's changes from the owner's review on #${issue.number} (\`board resolve-check\`). Its reply records the versions approved, which this pull request's rule gate checks.` }, deps);
}
