// Vendored agents and skills (scripts/factory/lib/vendor.mjs): the listed paths of a pinned commit of a local source
// repository, with the workspace's patches applied, in vendor/<id>/tree/ of the workspace, and rendered from there into
// the members the entry lists. The source repository is only read: never fetched, never changed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkspace } from '../../pipeline/lib/workspace.mjs';
import { checkMember, renderMember, uninstallMember } from '../lib/workspace-render.mjs';
import { vendor } from '../lib/vendor.mjs';
import { makeWorkspace } from './fixtures/workspace.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FACTORY = path.join(INSTALL, 'bin/factory.mjs');
const VERSION = '0.2.121';
const QA_FILES = ['.claude/agents/qa-helper.md', '.claude/skills/qa-standards/SKILL.md'];
const PATCHED = /^Check every scenario against the story's acceptance criteria\.$/m;

const fixture = (t) => {
  const f = makeWorkspace();
  t.after(() => f.cleanup());
  return f;
};
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel));
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const writeFile = (dir, rel, text, mode) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, mode ? { mode } : {});
};
const factory = (cwd, args) => spawnSync(process.execPath, [FACTORY, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PIPELINE_ROOT: '' } });
const tree = (f) => path.join(f.ws, 'vendor/qa/tree');
// Every file under `dir`, relative and sorted.
const listFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((p) => fs.lstatSync(path.join(dir, p)).isFile()).map((p) => p.split(path.sep).join('/')).sort() : []);

// A new commit in the source repository with `files` (a function makes the change itself); returns its id.
function commitInSource(f, files) {
  if (typeof files === 'function') files(f.vendorRepo);
  else for (const [rel, text] of Object.entries(files)) writeFile(f.vendorRepo, rel, text);
  for (const args of [['add', '-A'], ['commit', '-q', '-m', 'more']]) assert.equal(f.git(f.vendorRepo, args).status, 0);
  return f.git(f.vendorRepo, ['rev-parse', 'HEAD']).stdout.trim();
}
// factory-workspace.json pins `commit` for the qa entry (and `files`, when given).
function repin(f, commit, files) {
  const file = path.join(f.ws, 'factory-workspace.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  doc.vendor[0] = { ...doc.vendor[0], commit, ...(files ? { files } : {}) };
  fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
}
// What a change to the source repository would show.
const sourceState = (f) => {
  const out = (args) => f.git(f.vendorRepo, args).stdout;
  return { head: out(['rev-parse', 'HEAD']), branch: out(['branch', '--show-current']), status: f.statusOf(f.vendorRepo), refs: out(['for-each-ref']), stash: out(['stash', 'list']), files: f.snapshot(f.vendorRepo).files };
};
// A git object written as given (`git hash-object --literally`), so a tree may hold names git itself never writes.
function objectOf(f, type, bytes) {
  const r = spawnSync('git', ['hash-object', '-t', type, '--literally', '-w', '--stdin'], { cwd: f.vendorRepo, input: bytes, encoding: 'buffer' });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout.toString().trim();
}
// A tree of { name: [mode, id] } entries, written as given.
const treeOf = (f, entries) => objectOf(f, 'tree', Buffer.concat(Object.entries(entries).map(([name, [mode, id]]) => Buffer.concat([Buffer.from(`${mode} ${name}\0`), Buffer.from(id, 'hex')]))));
// A commit of qe-src whose .claude/agents holds `agents` (crafted entries) besides qa-helper.md.
function craftedCommit(f, agents) {
  const helper = f.git(f.vendorRepo, ['rev-parse', `${f.vendorCommit}:.claude/agents/qa-helper.md`]).stdout.trim();
  const skills = f.git(f.vendorRepo, ['rev-parse', `${f.vendorCommit}:.claude/skills`]).stdout.trim();
  const claude = treeOf(f, { agents: ['40000', treeOf(f, { ...agents, 'qa-helper.md': ['100644', helper] })], skills: ['40000', skills] });
  const root = treeOf(f, { '.claude': ['40000', claude] });
  const r = f.git(f.vendorRepo, ['commit-tree', root, '-p', f.vendorCommit, '-m', 'crafted']);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
const renderOf = (f, name) => renderMember(readWorkspace(f.ws), name, INSTALL, { version: VERSION });

test('vendor copies only the listed paths at the pinned commit and applies the patches', (t) => {
  const f = fixture(t);
  // A later commit the pin does not name: vendor still copies the pinned one.
  commitInSource(f, { '.claude/agents/later.md': 'Added after the pin.\n' });
  const [r] = f.vendorNow();
  assert.deepEqual(r, { id: 'qa', commit: f.vendorCommit, files: QA_FILES, patches: ['0001-wording.patch'] });
  // Only the listed paths: no .claude/settings.json (its hook would run in the member), no .claude/hooks/.
  assert.deepEqual(listFiles(tree(f)), QA_FILES);
  assert.match(read(tree(f), '.claude/agents/qa-helper.md').toString(), PATCHED);
  assert.ok(Buffer.compare(read(tree(f), '.claude/skills/qa-standards/SKILL.md'), read(f.vendorRepo, '.claude/skills/qa-standards/SKILL.md')) === 0);
  const record = JSON.parse(read(f.ws, 'vendor/qa/vendored.json'));
  assert.deepEqual({ ...record, at: undefined }, { repo: '../qe-src', commit: f.vendorCommit, files: QA_FILES, patches: ['0001-wording.patch'], at: undefined });
  assert.ok(!Number.isNaN(Date.parse(record.at)));
  // Only the vendored folder is new in the workspace.
  assert.deepEqual(listFiles(path.join(f.ws, 'vendor/qa')), ['patches/0001-wording.patch', ...QA_FILES.map((p) => `tree/${p}`), 'vendored.json']);
  // Run again: the same tree.
  vendor(readWorkspace(f.ws), { id: 'qa' });
  assert.deepEqual(listFiles(tree(f)), QA_FILES);
  assert.match(read(tree(f), '.claude/agents/qa-helper.md').toString(), PATCHED);
});

test('an executable keeps its mode; a symbolic link, a path the commit lacks, an unknown commit or id are refused', (t) => {
  const f = fixture(t);
  const withScript = commitInSource(f, (dir) => writeFile(dir, '.claude/skills/qa-standards/run.sh', '#!/bin/sh\necho qa\n', 0o755));
  repin(f, withScript);
  const [r] = f.vendorNow();
  assert.ok(r.files.includes('.claude/skills/qa-standards/run.sh'));
  assert.equal(fs.statSync(path.join(tree(f), '.claude/skills/qa-standards/run.sh')).mode & 0o777, 0o755);
  assert.equal(fs.statSync(path.join(tree(f), '.claude/agents/qa-helper.md')).mode & 0o111, 0);
  const good = f.snapshot(f.ws).files;
  const unchanged = () => {
    const now = f.snapshot(f.ws).files;
    for (const p of Object.keys(good)) if (p !== 'factory-workspace.json') assert.ok(Buffer.compare(good[p], now[p]) === 0, p);
    assert.deepEqual(Object.keys(now).sort(), Object.keys(good).sort());
  };

  const withLink = commitInSource(f, (dir) => fs.symlinkSync('../../.claude/settings.json', path.join(dir, '.claude/agents/settings-link.md')));
  repin(f, withLink);
  assert.throws(() => f.vendorNow(), /vendor qa: \.claude\/agents\/settings-link\.md is a symbolic link/);
  unchanged();

  repin(f, f.vendorCommit, { '.claude/agents': '.claude/agents', '.claude/commands': '.claude/commands' });
  assert.throws(() => f.vendorNow(), /vendor qa: \.claude\/commands is not in commit [0-9a-f]{40}/);
  unchanged();

  const unknown = 'b'.repeat(40);
  repin(f, unknown);
  assert.throws(() => f.vendorNow(), { message: `vendor qa: commit ${unknown} is not in ${f.vendorRepo}, fetch it there first` });
  unchanged();

  assert.throws(() => vendor(readWorkspace(f.ws), { id: 'nope' }), /lists no vendor "nope"/);
});

test('the source repository is never changed', (t) => {
  const f = fixture(t);
  const before = sourceState(f);
  f.vendorNow();
  // The patch failing, and a commit missing, leave it as it was too.
  writeFile(f.ws, 'vendor/qa/patches/0002-bad.patch', 'not a patch\n');
  assert.throws(() => f.vendorNow(), /0002-bad\.patch/);
  repin(f, 'c'.repeat(40));
  assert.throws(() => f.vendorNow(), /fetch it there first/);
  assert.deepEqual(sourceState(f), before);
});

test('a failing patch keeps the previous tree', (t) => {
  const f = fixture(t);
  f.vendorNow();
  const before = f.snapshot(f.ws);
  // A patch whose context the vendored file does not have.
  const bad = `diff --git a/.claude/agents/qa-helper.md b/.claude/agents/qa-helper.md
--- a/.claude/agents/qa-helper.md
+++ b/.claude/agents/qa-helper.md
@@ -6,2 +6,2 @@
 You help the team write acceptance tests.
-A line the file never had.
+Another line.
`;
  writeFile(f.ws, 'vendor/qa/patches/0002-more.patch', bad);
  assert.throws(() => f.vendorNow(), /vendor qa: patch vendor\/qa\/patches\/0002-more\.patch does not apply/);
  const after = f.snapshot(f.ws);
  for (const [p, bytes] of Object.entries(before.files)) assert.ok(Buffer.compare(bytes, after.files[p]) === 0, p);
  assert.deepEqual(Object.keys(after.files).sort(), [...Object.keys(before.files), 'vendor/qa/patches/0002-more.patch'].sort());
  assert.match(read(tree(f), '.claude/agents/qa-helper.md').toString(), PATCHED);
});

test('render copies vendored files to the listed members only, and refuses a missing tree, a stale pin or a collision', (t) => {
  const f = fixture(t);
  const { api, web } = f.members;
  const before = { api: f.snapshot(api), web: f.snapshot(web) };
  // Not vendored yet: api (listed) is refused, web (not listed) renders.
  assert.throws(() => renderOf(f, 'api'), { message: `vendor qa is not vendored yet (no vendor/qa/tree), factory-workspace.json pins ${f.vendorCommit}: run factory workspace vendor` });
  assert.equal(exists(api, '.factory'), false);
  f.vendorNow();

  const r = renderOf(f, 'api');
  for (const p of QA_FILES) assert.ok(r.written.includes(p), p);
  assert.match(read(api, '.claude/agents/qa-helper.md').toString(), PATCHED);
  assert.ok(Buffer.compare(read(api, '.claude/skills/qa-standards/SKILL.md'), read(tree(f), '.claude/skills/qa-standards/SKILL.md')) === 0);
  assert.equal(exists(api, '.claude/hooks'), false);
  assert.match(f.snapshot(api).exclude, /^\/\.claude\/agents\/qa-helper\.md$/m);
  assert.equal(f.statusOf(api), before.api.status);
  assert.deepEqual(checkMember(readWorkspace(f.ws), 'api', INSTALL), []);
  renderOf(f, 'web');
  for (const p of QA_FILES) assert.equal(exists(web, p), false, p);
  assert.equal(f.statusOf(web), before.web.status);

  // A vendored file edited by hand is out of step; render writes it again.
  writeFile(api, '.claude/agents/qa-helper.md', 'edited\n');
  assert.deepEqual(checkMember(readWorkspace(f.ws), 'api', INSTALL).map((p) => p.path), ['.claude/agents/qa-helper.md']);
  renderOf(f, 'api');
  assert.match(read(api, '.claude/agents/qa-helper.md').toString(), PATCHED);

  // The pin moves on without a vendor run: api's render and check are refused, web's still work.
  const later = commitInSource(f, { '.claude/agents/later.md': 'Added after the pin.\n' });
  repin(f, later);
  const stale = `vendor qa is at ${f.vendorCommit}, factory-workspace.json pins ${later}: run factory workspace vendor`;
  const apiNow = f.snapshot(api);
  assert.throws(() => renderOf(f, 'api'), { message: stale });
  assert.throws(() => checkMember(readWorkspace(f.ws), 'api', INSTALL), { message: stale });
  assert.deepEqual(f.snapshot(api), apiNow);
  renderOf(f, 'web');
  // A factory-workspace.json that lists a path the tree lacks (changed since the vendor run) is refused too.
  repin(f, f.vendorCommit, { '.claude/agents': '.claude/agents', '.claude/skills': '.claude/skills', '.claude/commands': '.claude/commands' });
  assert.throws(() => renderOf(f, 'api'), /vendor qa: vendor\/qa\/tree has no \.claude\/commands .*run factory workspace vendor/);
  repin(f, f.vendorCommit, { '.claude/agents': '.claude/agents', '.claude/skills': '.claude/skills' });

  // A vendored .claude/agents/implementer.md collides with the factory's own.
  repin(f, commitInSource(f, { '.claude/agents/implementer.md': 'The QE team\'s implementer.\n' }));
  f.vendorNow();
  assert.throws(() => renderOf(f, 'api'), (e) => {
    assert.match(e.message, /vendor qa: vendor\/qa\/tree\/\.claude\/agents\/implementer\.md and the factory's own \.claude\/agents\/implementer\.md both go to \.claude\/agents\/implementer\.md in api/);
    return true;
  });
  // Mapped elsewhere, it renders.
  repin(f, readWorkspace(f.ws).doc.vendor[0].commit, { '.claude/agents/implementer.md': '.claude/agents/qe-implementer.md', '.claude/agents/qa-helper.md': '.claude/agents/qa-helper.md', '.claude/skills': '.claude/skills' });
  renderOf(f, 'api');
  assert.equal(read(api, '.claude/agents/qe-implementer.md').toString(), 'The QE team\'s implementer.\n');
  assert.match(read(api, '.claude/agents/implementer.md').toString(), /In api, run the unit tests/);

  // A missing tree is refused, and uninstall still takes the overlay out (it needs no vendored file).
  fs.rmSync(tree(f), { recursive: true });
  assert.throws(() => renderOf(f, 'api'), /vendor qa is not vendored yet/);
  uninstallMember(readWorkspace(f.ws), 'api', INSTALL, { all: true });
  assert.deepEqual(f.snapshot(api), before.api);
});

test('factory-workspace.json refuses a vendor id or path that would leave its folder', () => {
  const f = makeWorkspace();
  try {
    const file = path.join(f.ws, 'factory-workspace.json');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entry = doc.vendor[0];
    for (const [change, problem] of [
      [{ id: '../qa' }, /vendor\[0\]\.id "\.\.\/qa" must match/],
      [{ files: { '../outside': '.claude/agents' } }, /vendor\[0\]\.files "\.\.\/outside"/],
      [{ files: { '.claude/agents': '/etc/agents' } }, /vendor\[0\]\.files "\/etc\/agents"/],
      [{ files: { '.claude/agents': '.git/hooks' } }, /vendor\[0\]\.files "\.git\/hooks"/],
      [{ files: { '.claude/agents': '' } }, /vendor\[0\]\.files ""/],
    ]) {
      fs.writeFileSync(file, `${JSON.stringify({ ...doc, vendor: [{ ...entry, ...change }] }, null, 2)}\n`);
      assert.throws(() => readWorkspace(f.ws), problem);
    }
    fs.writeFileSync(file, `${JSON.stringify({ ...doc, vendor: [entry, entry] }, null, 2)}\n`);
    assert.throws(() => readWorkspace(f.ws), /vendor "qa" is listed more than once/);
  } finally {
    f.cleanup();
  }
});

test('factory workspace vendor from the workspace or a member; refused outside a workspace', (t) => {
  const f = fixture(t);
  const r = factory(f.ws, ['workspace', 'vendor']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^qa: 2 file\(s\) of [0-9a-f]{40}, patched with 0001-wording\.patch\.$/m);
  assert.deepEqual(listFiles(tree(f)), QA_FILES);
  fs.rmSync(tree(f), { recursive: true });
  // From a member after a render (its pointer leads to the workspace), with --id.
  assert.equal(factory(f.ws, ['render', '--workspace', '--member', 'web']).status, 0);
  const fromWeb = factory(f.members.web, ['workspace', 'vendor', '--id', 'qa']);
  assert.equal(fromWeb.status, 0, fromWeb.stderr);
  assert.deepEqual(listFiles(tree(f)), QA_FILES);
  const unknown = factory(f.ws, ['workspace', 'vendor', '--id', 'nope']);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /lists no vendor "nope"/);
  assert.equal(factory(f.ws, ['workspace', 'vendor', '--id']).status, 64);
  assert.equal(factory(f.ws, ['workspace']).status, 64);
  assert.equal(factory(f.ws, ['workspace', 'pull']).status, 64);
  const outside = factory(f.vendorRepo, ['workspace', 'vendor']);
  assert.equal(outside.status, 64);
  assert.match(outside.stderr, /factory-workspace\.json/);
});

test('a source tree with a ".." or ".git" part is refused before anything is written', (t) => {
  const f = fixture(t);
  f.vendorNow();
  const before = f.snapshot(f.ws).files;
  const blob = objectOf(f, 'blob', Buffer.from('planted\n'));
  const escape = `escaped-by-vendor-${process.pid}`;
  // .claude/agents/../../../<escape>: three levels above the temp folder's files.
  const up = treeOf(f, { '..': ['40000', treeOf(f, { '..': ['40000', treeOf(f, { [escape]: ['100644', blob] })] })] });
  const outside = path.resolve(fs.realpathSync(os.tmpdir()), 'x', '.claude', 'agents', '..', '..', '..', escape);
  for (const [agents, named] of [
    [{ '..': ['40000', up] }, `.claude/agents/../../../${escape}`],
    [{ '.git': ['40000', treeOf(f, { config: ['100644', blob] })] }, '.claude/agents/.git/config'],
    [{ '.GIT': ['40000', treeOf(f, { hooks: ['100644', blob] })] }, '.claude/agents/.GIT/hooks'],
  ]) {
    repin(f, craftedCommit(f, agents));
    assert.throws(() => f.vendorNow(), (e) => e.message.includes(`vendor qa: ${named} is not a path inside the repository`));
    assert.equal(fs.existsSync(outside), false);
    const now = f.snapshot(f.ws).files;
    for (const p of Object.keys(before)) if (p !== 'factory-workspace.json') assert.ok(Buffer.compare(before[p], now[p]) === 0, p);
    assert.deepEqual(Object.keys(now).sort(), Object.keys(before).sort());
  }
});

test('a binary vendored file reaches the member byte for byte, and check sees a changed byte', (t) => {
  const f = fixture(t);
  // A PNG header and bytes that are not UTF-8.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0xff, 0xfe, 0xc3, 0x28, 0x0a]);
  repin(f, commitInSource(f, (dir) => fs.writeFileSync(path.join(dir, '.claude/skills/qa-standards/logo.png'), png)));
  f.vendorNow();
  assert.ok(Buffer.compare(read(tree(f), '.claude/skills/qa-standards/logo.png'), png) === 0);
  const ws = readWorkspace(f.ws);
  renderMember(ws, 'api', INSTALL, { version: VERSION });
  assert.ok(Buffer.compare(read(f.members.api, '.claude/skills/qa-standards/logo.png'), png) === 0);
  assert.deepEqual(checkMember(ws, 'api', INSTALL), []);
  // A second render writes nothing.
  assert.deepEqual(renderMember(ws, 'api', INSTALL, { version: VERSION }).written, []);
  const changed = Buffer.from(png);
  changed[17] = 0xfd;
  fs.writeFileSync(path.join(f.members.api, '.claude/skills/qa-standards/logo.png'), changed);
  assert.deepEqual(checkMember(ws, 'api', INSTALL).map((p) => p.path), ['.claude/skills/qa-standards/logo.png']);
});
