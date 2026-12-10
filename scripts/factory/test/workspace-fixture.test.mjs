// The fixture workspace every workspace-mode test builds on (fixtures/workspace.mjs): three member checkouts in the
// shapes a workspace must handle, a vendor source repository and the workspace repository itself, all local git
// repositories in one temp folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { makeWorkspace } from './fixtures/workspace.mjs';

const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');
const fixture = (t, options) => {
  const f = makeWorkspace(options);
  t.after(() => f.cleanup());
  return f;
};
// One workspace (with vendor) for the tests that only read it.
let shared;
before(() => { shared = makeWorkspace(); });
after(() => shared.cleanup());

test('the fixture has three members in the shapes the workspace must handle', () => {
  const f = makeWorkspace({ vendor: false });
  for (const m of Object.values(f.members)) assert.equal(f.git(m, ['rev-parse', '--verify', 'origin/develop']).status, 0);
  assert.equal(f.git(f.members.fakes, ['branch', '--show-current']).stdout.trim(), 'xy/FIX-7-work');
  assert.match(f.statusOf(f.members.fakes), /^ M /m);
  assert.equal(f.git(f.members.web, ['config', 'core.hooksPath']).stdout.trim(), '.husky/_');
  assert.equal(f.git(f.members.api, ['ls-files', 'CLAUDE.md', '.gitattributes']).stdout.trim().split('\n').length, 2);
  assert.equal(JSON.parse(read(f.ws, 'factory-workspace.json')).vendor, undefined);
  f.cleanup();
});

test('every path is real and under one temp folder, and the machine cache points into it', () => {
  const f = shared;
  assert.equal(f.parent, fs.realpathSync(f.parent));
  assert.equal(path.dirname(f.parent), fs.realpathSync(os.tmpdir()));
  for (const p of [f.ws, f.vendorRepo, ...Object.values(f.members)]) {
    assert.equal(p, fs.realpathSync(p));
    assert.ok(p.startsWith(f.parent + path.sep), p);
  }
  assert.equal(f.members.fakes, path.join(f.parent, 'elsewhere', 'fakes-clone'));
  assert.equal(process.env.FACTORY_CACHE_DIR, path.join(f.parent, 'cache'));
  for (const name of ['api', 'web', 'fakes']) {
    const origin = path.join(f.parent, 'origins', `${name}.git`);
    assert.equal(f.git(origin, ['rev-parse', '--is-bare-repository']).stdout.trim(), 'true');
    assert.equal(f.git(origin, ['symbolic-ref', 'HEAD']).stdout.trim(), 'refs/heads/develop');
    assert.equal(f.git(f.members[name], ['config', 'remote.origin.url']).stdout.trim(), origin);
  }
});

test("api and web are on develop with the developer's own files beside the tracked ones", () => {
  const f = shared;
  const { api, web } = f.members;
  for (const m of [api, web]) assert.equal(f.git(m, ['branch', '--show-current']).stdout.trim(), 'develop');
  assert.deepEqual(f.git(api, ['ls-files']).stdout.trim().split('\n'), ['.gitattributes', 'CLAUDE.md', 'src/app.mjs', 'test/app.test.mjs']);
  assert.equal(f.statusOf(api), '?? notes.txt\n');
  assert.match(f.snapshot(api).exclude, /^graphify-out\/$/m);
  assert.deepEqual(f.git(web, ['ls-files']).stdout.trim().split('\n'), ['.gitignore', '.husky/pre-push', 'e2e/fixtures.ts']);
  assert.match(read(web, '.gitignore'), /^\.claude\/$/m);
  assert.equal(f.statusOf(web), '');
  const own = read(web, '.claude/settings.json');
  const keys = Object.keys(JSON.parse(own));
  assert.deepEqual(JSON.parse(own).permissions, { allow: ['Bash(ls:*)'] });
  assert.match(own, /^ {4}"permissions"/m, 'four-space indent');
  assert.notDeepEqual(keys, [...keys].sort(), 'keys out of order');
  assert.ok(!own.endsWith('\n'), 'no final newline');
});

test('fakes is a clone elsewhere, on a feature branch with a local change, behind origin/develop', () => {
  const f = shared;
  const { fakes } = f.members;
  assert.equal(f.statusOf(fakes).split('\n').filter(Boolean).length, 1);
  assert.equal(f.git(fakes, ['ls-files', '--error-unmatch', '.claude/skills/own-skill/SKILL.md']).status, 0);
  const base = f.git(fakes, ['merge-base', 'HEAD', 'origin/develop']).stdout.trim();
  assert.equal(f.git(fakes, ['rev-parse', 'origin/develop~1']).stdout.trim(), base);
  assert.equal(f.git(fakes, ['diff', '--name-status', base, 'origin/develop']).stdout, 'A\tdocs/added-on-develop.md\n');
  assert.ok(!fs.existsSync(path.join(fakes, 'docs/added-on-develop.md')));
  assert.ok(!fs.existsSync(path.join(fakes, '.git/hooks/pre-commit')));
});

test('fakesHook puts a non-sample pre-commit hook in fakes', (t) => {
  const f = fixture(t, { vendor: false, fakesHook: true });
  const hook = path.join(f.members.fakes, '.git/hooks/pre-commit');
  assert.ok(fs.statSync(hook).mode & 0o100, 'executable');
  assert.equal(f.git(f.members.fakes, ['config', 'core.hooksPath']).status, 1, 'no hooks path');
});

test('the vendor source holds the listed files at vendorCommit, and the patch applies to them', () => {
  const f = shared;
  assert.match(f.vendorCommit, /^[0-9a-f]{40}$/);
  assert.equal(f.git(f.vendorRepo, ['rev-parse', 'HEAD']).stdout.trim(), f.vendorCommit);
  assert.deepEqual(f.git(f.vendorRepo, ['ls-tree', '-r', '--name-only', f.vendorCommit]).stdout.trim().split('\n'), [
    '.claude/agents/qa-helper.md', '.claude/hooks/guard.ps1', '.claude/settings.json', '.claude/skills/qa-standards/SKILL.md',
  ]);
  assert.ok(JSON.parse(read(f.vendorRepo, '.claude/settings.json')).hooks);
  assert.equal(f.statusOf(f.vendorRepo), '');
  const patch = path.join(f.ws, 'vendor/qa/patches/0001-wording.patch');
  const apply = f.git(f.vendorRepo, ['apply', '-p1', '--numstat', patch]);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(apply.stdout, '1\t1\t.claude/agents/qa-helper.md\n');
  assert.equal(f.git(f.vendorRepo, ['apply', '-p1', '--check', patch]).status, 0);
});

test('the workspace tracks its settings and member folders, and ignores the local file', () => {
  const f = shared;
  assert.equal(f.statusOf(f.ws), '');
  const tracked = f.git(f.ws, ['ls-files']).stdout.trim().split('\n');
  for (const p of ['factory-workspace.json', '.gitignore', 'members/api/.factory/config.json', 'members/api/.factory/agents/implementer.md',
    'members/api/.factory/lessons/implementer.md', 'members/api/qe-project.json', 'members/web/.factory/config.json',
    'members/fakes/.factory/config.json', 'vendor/qa/patches/0001-wording.patch']) assert.ok(tracked.includes(p), p);
  assert.ok(!tracked.includes('factory-workspace.local.json'));
  assert.equal(f.git(f.ws, ['check-ignore', 'factory-workspace.local.json', '.factory/state/x']).stdout, 'factory-workspace.local.json\n.factory/state/x\n');
  const doc = JSON.parse(read(f.ws, 'factory-workspace.json'));
  const engine = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version;
  assert.equal(doc.version, 1);
  assert.equal(doc.factory.version, engine);
  assert.deepEqual(doc.settings, { baseRef: 'origin/develop' });
  assert.deepEqual(doc.members.map((m) => m.name), ['api', 'web', 'fakes']);
  assert.deepEqual(doc.members.find((m) => m.name === 'web').features, { demoVideo: true });
  assert.deepEqual(doc.vendor, [{ id: 'qa', repo: '../qe-src', commit: f.vendorCommit, files: { '.claude/agents': '.claude/agents', '.claude/skills': '.claude/skills' }, members: ['api'] }]);
  assert.equal(path.resolve(f.ws, doc.vendor[0].repo), f.vendorRepo);
  const local = JSON.parse(read(f.ws, 'factory-workspace.local.json'));
  assert.equal(path.resolve(f.ws, local.members.fakes.folder), f.members.fakes);
  for (const m of doc.members.filter((x) => x.name !== 'fakes')) assert.equal(path.resolve(f.ws, '..', m.name), f.members[m.name]);
  assert.deepEqual(JSON.parse(read(f.ws, 'members/api/.factory/config.json')).sessions.env, { PROBE_ENV: 'on' });
  assert.equal(JSON.parse(read(f.ws, 'members/web/.factory/config.json')).e2e.dir, 'e2e');
});

test('snapshot records the checkout and the bytes of every file outside .git', (t) => {
  const f = fixture(t, { vendor: false });
  const s = f.snapshot(f.members.fakes);
  assert.equal(s.head, f.git(f.members.fakes, ['rev-parse', 'HEAD']).stdout.trim());
  assert.equal(s.branch, 'xy/FIX-7-work');
  assert.equal(s.status, f.statusOf(f.members.fakes));
  assert.equal(s.stash, '');
  assert.equal(s.hooksPath, null);
  assert.equal(f.snapshot(f.members.web).hooksPath, '.husky/_');
  assert.ok(Buffer.isBuffer(s.files['.claude/skills/own-skill/SKILL.md']));
  assert.ok(!Object.keys(s.files).some((p) => p === '.git' || p.startsWith('.git/')));
  assert.deepEqual(f.snapshot(f.members.fakes), s);
  const web = f.snapshot(f.members.web);
  fs.writeFileSync(path.join(f.members.web, '.claude/settings.json'), '{}\n'); // ignored: only its bytes change
  assert.equal(f.statusOf(f.members.web), web.status);
  assert.notDeepEqual(f.snapshot(f.members.web), web);
});

test('commitOnDevelop moves origin/develop, fast-forwards a member on develop and leaves a feature branch alone', (t) => {
  const f = fixture(t, { vendor: false });
  const api = f.snapshot(f.members.api);
  const fakes = f.snapshot(f.members.fakes);
  fs.appendFileSync(path.join(f.members.api, '.git/info/exclude'), '/.mcp.json\n');
  fs.writeFileSync(path.join(f.members.api, '.mcp.json'), '{"ours":true}\n');
  f.commitOnDevelop(f.members.api, { '.mcp.json': '{"team":true}\n' });
  assert.equal(read(f.members.api, '.mcp.json'), '{"team":true}\n');
  assert.equal(f.git(f.members.api, ['rev-parse', 'HEAD']).stdout.trim(), f.git(f.members.api, ['rev-parse', 'origin/develop']).stdout.trim());
  assert.equal(f.git(f.members.api, ['rev-parse', 'HEAD~1']).stdout.trim(), api.head);
  assert.equal(f.statusOf(f.members.api), api.status);
  f.commitOnDevelop(f.members.fakes, { 'docs/second.md': 'second\n' });
  assert.equal(f.git(f.members.fakes, ['cat-file', '-e', 'origin/develop:docs/second.md']).status, 0);
  assert.deepEqual(f.snapshot(f.members.fakes), fakes);
});

test('cleanup removes the whole temp folder', () => {
  const f = makeWorkspace({ vendor: false });
  f.cleanup();
  assert.ok(!fs.existsSync(f.parent));
});
