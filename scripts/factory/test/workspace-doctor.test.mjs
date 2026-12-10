// `factory doctor --workspace` and plain `factory doctor` in a member: the workspace's own rows, one block of rows per
// member (prefixed with its name), each read-only on the member's checkout. Rows are asserted by their text, never by
// the exit code (the test machine may lack docker or an agent CLI).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeWorkspace } from './fixtures/workspace.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FACTORY = path.join(INSTALL, 'bin/factory.mjs');
// No test reaches a code host: a `gh` first on PATH that fails, whatever the machine has signed in.
const NO_HOST = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-no-host-')));
fs.writeFileSync(path.join(NO_HOST, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
fs.writeFileSync(path.join(NO_HOST, 'gh.cmd'), '@exit /b 1\r\n');
process.on('exit', () => fs.rmSync(NO_HOST, { recursive: true, force: true }));
const factory = (cwd, args) => spawnSync(process.execPath, [FACTORY, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PIPELINE_ROOT: '', PATH: `${NO_HOST}${path.delimiter}${process.env.PATH ?? ''}` } });
const fixture = (t, options) => {
  const f = makeWorkspace(options);
  t.after(() => f.cleanup());
  return f;
};
// The workspace with qa vendored and every member rendered.
function rendered(t) {
  const f = fixture(t);
  f.vendorNow();
  const r = factory(f.ws, ['render', '--workspace']);
  assert.equal(r.status, 0, r.stderr);
  return f;
}
const doctor = (cwd, args = ['--workspace']) => {
  const r = factory(cwd, ['doctor', ...args]);
  assert.doesNotMatch(r.stderr, /^factory: /m, 'doctor never aborts');
  return r.stdout;
};
// The row `what` (a regular expression source) with its status (ok, MISSING or WARN).
const row = (status, what) => new RegExp(`^${status} +${what}`, 'm');

test('doctor --workspace reports every member, warns on a member hooks path, notes a feature branch', (t) => {
  const f = rendered(t);
  for (const cwd of [f.ws, f.members.api]) {
    const out = doctor(cwd);
    assert.match(out, row('ok', 'factory-workspace\\.json valid +\\(3 member\\(s\\): api, web, fakes\\)'));
    assert.match(out, row('ok', "factory-workspace\\.local\\.json and \\.factory/state/ ignored by the workspace's git"));
    assert.match(out, row('ok', `vendor qa at the pinned commit +\\(vendor/qa/vendored\\.json is at ${f.vendorCommit}\\)`));
    for (const name of ['api', 'web', 'fakes']) {
      assert.match(out, row('ok', `${name}: the folder is the top of a git repository`));
      assert.match(out, row('ok', `${name}: origin is the member's repo`));
      assert.match(out, row('ok', `${name}: baseRef origin/develop resolves`));
      assert.match(out, row('ok', `${name}: the overlay in step with the workspace`));
      assert.match(out, row('ok', `${name}: interactive hooks +\\(in \\.claude/settings\\.json\\)`));
      // Then the member's own doctor rows.
      assert.match(out, row('ok', `${name}: Node\\.js 20 or later`));
      assert.match(out, row('ok', `${name}: \\.factory/config\\.json`));
    }
    assert.match(out, row('ok', 'api: git hooks +\\(core\\.hooksPath is \\.factory/githooks\\)'));
    assert.match(out, row('WARN', 'web: git hooks +\\(the member keeps its own git hooks \\(core\\.hooksPath is \\.husky/_\\): only the pre-push check of interactive sessions is lost\\)'));
    assert.doesNotMatch(out, row('(ok|MISSING)', 'web: git hooks'));
    assert.match(out, row('ok', 'api: checkout +\\(on develop, the base origin/develop, with no changes to tracked files\\)'));
    assert.match(out, row('ok', 'fakes: checkout +\\(on xy/FIX-7-work, not the base origin/develop, with changes to tracked files: the factory works from worktrees at origin/develop and leaves the checkout alone\\)'));
    // The rows of a plain repository the overlay replaces are not there.
    assert.doesNotMatch(out, /generated files in step/);
  }

  // Plain doctor at the workspace root is doctor --workspace: no rows of a plain repository's files, which the root
  // never has.
  const atRoot = doctor(f.ws, []);
  assert.match(atRoot, row('ok', 'factory-workspace\\.json valid'));
  assert.match(atRoot, row('ok', 'fakes: checkout'));
  assert.doesNotMatch(atRoot, /^\S+ +(\.factory\/config\.json|generated files in step|git hooks) /m);

  // --member: the workspace's rows and that member's only; without --workspace, without a name or unlisted, refused.
  const one = doctor(f.ws, ['--workspace', '--member', 'fakes']);
  assert.match(one, row('ok', 'factory-workspace\\.json valid'));
  assert.match(one, row('ok', 'fakes: checkout'));
  assert.doesNotMatch(one, /^\S+ +(api|web): /m);
  for (const args of [['--member', 'fakes'], ['--workspace', '--member'], ['--workspace', '--member', '--json']]) assert.equal(factory(f.ws, ['doctor', ...args]).status, 64, args.join(' '));
  const unlisted = factory(f.ws, ['doctor', '--workspace', '--member', 'billing']);
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stderr, /lists no member "billing"/);

  // Plain doctor in a member: its workspace, then the member's rows without a prefix.
  const web = doctor(f.members.web, []);
  assert.match(web, row('ok', `workspace +\\(the member web of ${f.ws}\\)`));
  assert.match(web, row('ok', 'the overlay in step with the workspace'));
  assert.match(web, row('WARN', 'git hooks +\\(the member keeps its own git hooks'));
  assert.doesNotMatch(web, /^\S+ +(api|web|fakes): /m);
});

test('a deleted overlay file is MISSING for that member only', (t) => {
  const f = rendered(t);
  fs.rmSync(path.join(f.members.web, '.claude/rules/factory.md'));
  const out = doctor(f.ws);
  assert.match(out, row('MISSING', 'web: the overlay in step with the workspace +\\(\\.claude/rules/factory\\.md: missing; run factory render --workspace\\)'));
  assert.match(out, row('ok', 'api: the overlay in step with the workspace'));
  assert.match(out, row('ok', 'fakes: the overlay in step with the workspace'));
  assert.match(doctor(f.members.web, []), row('MISSING', 'the overlay in step with the workspace +\\(\\.claude/rules/factory\\.md: missing'));
  assert.match(doctor(f.members.api, []), row('ok', 'the overlay in step with the workspace'));
  // An unreadable vendored.json is the vendor row's failure and api's (the member qa goes to), never an abort.
  fs.writeFileSync(path.join(f.ws, 'vendor/qa/vendored.json'), 'not json');
  const vendored = doctor(f.ws);
  assert.match(vendored, row('MISSING', 'vendor qa at the pinned commit +\\(.*vendored\\.json'));
  assert.match(vendored, row('MISSING', 'api: the overlay in step with the workspace +\\(.*vendored\\.json'));
  assert.match(vendored, row('ok', 'fakes: the overlay in step with the workspace'));
  // A check that cannot run (a manifest path git refuses) is the overlay row's failure, never an abort.
  const manifest = path.join(f.members.fakes, '.factory/manifest.json');
  const doc = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  fs.writeFileSync(manifest, JSON.stringify({ ...doc, files: { ...doc.files, 'bad\u0000path': 'x' } }));
  assert.match(doctor(f.ws), row('MISSING', 'fakes: the overlay in step with the workspace +\\(the check could not run: '));
});

test('a member tracking both Claude settings files gets the no-interactive-hooks WARN', (t) => {
  const f = fixture(t, { vendor: false });
  f.commitOnDevelop(f.members.api, { '.claude/settings.json': '{}\n', '.claude/settings.local.json': '{}\n' });
  assert.equal(factory(f.ws, ['render', '--workspace']).status, 0);
  const out = doctor(f.ws);
  assert.match(out, row('WARN', 'api: interactive hooks +\\(the member tracks both \\.claude/settings\\.json and \\.claude/settings\\.local\\.json, so factory start and factory done sessions get no factory hooks there\\)'));
  assert.match(out, row('ok', 'web: interactive hooks'));
  assert.doesNotMatch(out, row('(ok|MISSING)', 'api: interactive hooks'));
});

test('a member whose implExclude leaves out its test folders is MISSING, naming the folders and where to add them', (t) => {
  const f = fixture(t);
  // api lists its test folders (its testRoots and the default e2e.dir, written as a person might); web sets e2e.dir and
  // no implExclude; fakes has neither, so the default e2e.dir is left out.
  const writeJson = (rel, value) => fs.writeFileSync(path.join(f.ws, rel), `${JSON.stringify(value, null, 2)}\n`);
  writeJson('members/api/.factory/config.json', { implExclude: ['.factory', 'graphify-out', './test/', 'e2e/'] });
  writeJson('members/api/.factory/app.json', { project: { testRoots: ['test', '.'] } });
  f.vendorNow();
  assert.equal(factory(f.ws, ['render', '--workspace']).status, 0);
  const out = doctor(f.ws);
  assert.match(out, row('ok', 'api: implExclude leaves out the test folders +\\(test, e2e\\)'));
  const missing = (name) => row('MISSING', `${name}: implExclude leaves out the test folders +\\(e2e \\(e2e\\.dir\\) count as implementation \\(the review's code hash and diff\\): add them to implExclude in members/${name}/\\.factory/config\\.json; a member gets no factory init to draft it\\)`);
  assert.match(out, missing('web'));
  assert.match(out, missing('fakes'));
  assert.match(doctor(f.members.web, []), row('MISSING', 'implExclude leaves out the test folders +\\(e2e \\(e2e\\.dir\\)'));
  // A test root under a listed folder is covered; one beside it is not.
  writeJson('members/web/.factory/config.json', { e2e: { dir: 'e2e' }, implExclude: ['e2e', 'tests'] });
  writeJson('members/web/.factory/app.json', { project: { testRoots: ['tests/unit', 'spec'] } });
  assert.match(doctor(f.ws), row('MISSING', 'web: implExclude leaves out the test folders +\\(spec \\(project\\.testRoots\\) count as implementation'));
});

test('doctor never changes a member checkout', (t) => {
  const f = fixture(t);
  const snapshots = () => Object.fromEntries(Object.entries(f.members).map(([name, dir]) => [name, f.snapshot(dir)]));
  // Before any render: the members are plain checkouts; fakes is on its feature branch with a local change.
  const plain = snapshots();
  assert.equal(plain.fakes.branch, 'xy/FIX-7-work');
  assert.match(plain.fakes.status, /^ M src\/server\.mjs$/m);
  const early = doctor(f.ws);
  assert.match(early, row('MISSING', 'vendor qa at the pinned commit +\\(vendor qa is not vendored yet'));
  assert.match(early, row('MISSING', 'fakes: the overlay in step with the workspace'));
  assert.deepEqual(snapshots(), plain);

  f.vendorNow();
  assert.equal(factory(f.ws, ['render', '--workspace']).status, 0);
  const before = snapshots();
  const workspace = f.snapshot(f.ws);
  doctor(f.ws);
  for (const dir of Object.values(f.members)) {
    doctor(dir);
    doctor(dir, []);
  }
  assert.deepEqual(snapshots(), before);
  assert.deepEqual(f.snapshot(f.ws), workspace);
});

test('an invalid factory-workspace.json is a failed row, never an abort', (t) => {
  const f = rendered(t);
  const file = path.join(f.ws, 'factory-workspace.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), version: 2 }));
  const plain = doctor(f.members.api, []);
  assert.match(plain, row('MISSING', 'workspace +\\(.*factory-workspace\\.json: version must be 1 \\(it is 2\\)'));
  assert.match(plain, row('MISSING', 'the overlay in step with the workspace +\\(the workspace cannot be read'));
  assert.match(plain, row('ok', 'Node\\.js 20 or later'), 'the rows after it are still there');
  for (const cwd of [f.ws, f.members.api]) {
    const out = doctor(cwd);
    assert.match(out, row('MISSING', 'factory-workspace\\.json valid +\\(.*version must be 1 \\(it is 2\\)'));
    assert.doesNotMatch(out, /^\S+ +api: /m);
  }
});

test('a broken member pointer is a failed row, never an abort', (t) => {
  const f = rendered(t);
  const { api } = f.members;
  // The workspace moved: the pointer leads nowhere.
  const moved = `${f.ws}-moved`;
  fs.renameSync(f.ws, moved);
  assert.match(doctor(api, []), row('MISSING', 'workspace +\\(.*holds no factory-workspace\\.json \\(moved or deleted\\)'));
  assert.match(doctor(api), row('MISSING', 'factory-workspace\\.json valid +\\(.*holds no factory-workspace\\.json'));
  fs.renameSync(moved, f.ws);
  // A pointer naming another member than the manifest does.
  fs.writeFileSync(path.join(api, '.factory/workspace'), JSON.stringify({ workspace: f.ws, member: 'web' }));
  assert.match(doctor(api, []), row('MISSING', 'workspace +\\(\\.factory/workspace in .* names the member "web"'));
  assert.match(doctor(api), row('MISSING', "this checkout's workspace pointer \\(\\.factory/workspace\\) +\\(.*names the member \"web\""));
  // The pointer deleted: the manifest still names the member, so it is a failed row, never a usage error.
  fs.rmSync(path.join(api, '.factory/workspace'));
  const gone = factory(api, ['doctor', '--workspace']);
  assert.notEqual(gone.status, 64, gone.stderr);
  assert.match(gone.stdout, row('MISSING', `this checkout's workspace pointer \\(\\.factory/workspace\\) +\\(.*holds the overlay of the workspace member api of ${f.ws} .*without its pointer`));
  assert.match(doctor(api, []), row('MISSING', 'the overlay in step with the workspace +\\(the workspace cannot be read for the member api'));
});
