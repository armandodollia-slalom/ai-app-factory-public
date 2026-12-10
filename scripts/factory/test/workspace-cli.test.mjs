// `factory render|check|uninstall --workspace` from the workspace and from a member, the plain commands inside a
// member, and `init` and `upgrade`, which a member refuses and the workspace answers by editing factory-workspace.json.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeWorkspace } from './fixtures/workspace.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FACTORY = path.join(INSTALL, 'bin/factory.mjs');
const factory = (cwd, args) => spawnSync(process.execPath, [FACTORY, ...args], { cwd, encoding: 'utf8', env: { ...process.env, PIPELINE_ROOT: '' } });
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const fixture = (t) => {
  const f = makeWorkspace({ vendor: false });
  t.after(() => f.cleanup());
  return f;
};
// The member names that start a block of output (`<name>: ...` at the start of a line).
const blocks = (stdout) => [...stdout.matchAll(/^(api|web|fakes):/gm)].map((m) => m[1]);

test('the CLI works from the workspace and from a member', (t) => {
  const f = fixture(t);
  const { api, web, fakes } = f.members;
  const before = Object.fromEntries(Object.entries(f.members).map(([name, dir]) => [name, f.snapshot(dir)]));

  // From the workspace: every member, one block each.
  const rendered = factory(f.ws, ['render', '--workspace']);
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.deepEqual(blocks(rendered.stdout), ['api', 'web', 'fakes']);
  assert.match(rendered.stdout, /notice: e2e\/demo\.ts: missing/);
  for (const dir of [api, web, fakes]) assert.ok(exists(dir, '.factory/workspace'));
  const checked = factory(f.ws, ['check', '--workspace']);
  assert.equal(checked.status, 0, checked.stdout);
  assert.deepEqual(blocks(checked.stdout), ['api', 'web', 'fakes']);

  // From a member: --workspace is still every member; plain check is that member only.
  assert.deepEqual(blocks(factory(api, ['check', '--workspace']).stdout), ['api', 'web', 'fakes']);
  fs.rmSync(path.join(web, '.claude/rules/factory.md'));
  const plain = factory(api, ['check']);
  assert.equal(plain.status, 0, plain.stdout);
  assert.deepEqual(blocks(plain.stdout), ['api']);
  const fromWeb = factory(web, ['check']);
  assert.equal(fromWeb.status, 1);
  assert.match(fromWeb.stdout, /^ {2}\.claude\/rules\/factory\.md: missing$/m);
  assert.equal(factory(f.ws, ['check', '--workspace']).status, 1);
  const one = factory(f.ws, ['check', '--workspace', '--member', 'fakes']);
  assert.equal(one.status, 0, one.stdout);
  assert.deepEqual(blocks(one.stdout), ['fakes']);
  // Plain render in a member renders that member.
  const again = factory(web, ['render']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(blocks(again.stdout), ['web']);
  assert.ok(exists(web, '.claude/rules/factory.md'));
  assert.equal(factory(f.ws, ['check', '--workspace']).status, 0);

  // --member alone, and an unlisted member, are refused.
  assert.equal(factory(f.ws, ['check', '--member', 'api']).status, 64);
  const unlisted = factory(f.ws, ['check', '--workspace', '--member', 'billing']);
  assert.equal(unlisted.status, 1);
  assert.match(unlisted.stderr, /lists no member "billing"/);

  // Uninstall: one member from another member, then the rest from the workspace.
  const gone = factory(api, ['uninstall', '--workspace', '--member', 'web', '--all']);
  assert.equal(gone.status, 0, gone.stderr);
  assert.deepEqual(blocks(gone.stdout), ['web']);
  assert.deepEqual(f.snapshot(web), before.web);
  assert.ok(exists(api, '.factory/workspace'));
  const rest = factory(f.ws, ['uninstall', '--workspace', '--member', 'api', '--all']);
  assert.equal(rest.status, 0, rest.stderr);
  const last = factory(fakes, ['uninstall', '--all']);
  assert.equal(last.status, 0, last.stderr);
  assert.deepEqual(blocks(last.stdout), ['fakes']);
  for (const [name, dir] of Object.entries(f.members)) assert.deepEqual(f.snapshot(dir), before[name], name);
});

test('uninstall says whether .factory/ went or stayed, and what is left in it', (t) => {
  const f = fixture(t);
  const { api } = f.members;
  const plan = '.factory/plans/FIX-1-x/_index.md';
  assert.equal(factory(f.ws, ['render', '--workspace', '--member', 'api']).status, 0);
  fs.mkdirSync(path.join(api, '.factory/plans/FIX-1-x'), { recursive: true });
  fs.writeFileSync(path.join(api, plan), '# Test plan: FIX-1\n');
  const kept = factory(f.ws, ['uninstall', '--workspace', '--member', 'api']);
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /^ {2}\.factory\/ kept, still excluded from git, with 1 file\(s\) left in it:$/m);
  assert.match(kept.stdout, new RegExp(`^ {4}${plan.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  const all = factory(f.ws, ['uninstall', '--workspace', '--member', 'api', '--all']);
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /^ {2}\.factory\/plans\/FIX-1-x\/_index\.md \(a run record: its copy is in records\/api\/\)$/m);
  assert.match(all.stdout, /^ {2}\.factory\/ removed\.$/m);
  const none = factory(f.ws, ['uninstall', '--workspace', '--member', 'api', '--all']);
  assert.match(none.stdout, /^api: no overlay here \(no \.factory\/manifest\.json from the workspace render\): nothing removed\.$/m);
});

test('--workspace outside a workspace and its members is refused', (t) => {
  const f = fixture(t);
  const r = factory(f.members.api, ['render', '--workspace']);
  assert.equal(r.status, 64);
  assert.match(r.stderr, /neither a workspace nor a member it rendered/);
  assert.equal(exists(f.members.api, '.factory'), false);
});

test('init and upgrade refuse in a member, naming the workspace', (t) => {
  const f = fixture(t);
  const { api } = f.members;
  assert.equal(factory(f.ws, ['render', '--workspace']).status, 0);
  const rendered = f.snapshot(api);
  const refusal = `this checkout is the workspace member api of ${f.ws}: change members/api/ there and run factory render --workspace`;
  for (const args of [['init', '--yes'], ['upgrade', '9.9.9']]) {
    const r = factory(api, args);
    assert.equal(r.status, 64, args[0]);
    assert.equal(r.stderr.trim(), refusal, args[0]);
  }
  assert.deepEqual(f.snapshot(api), rendered);
});

test('upgrade in the workspace pins the version in factory-workspace.json', (t) => {
  const f = fixture(t);
  const file = path.join(f.ws, 'factory-workspace.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const r = factory(f.ws, ['upgrade', '9.9.9']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /factory render --workspace/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...doc, factory: { ...doc.factory, version: '9.9.9' } });
  assert.equal(exists(f.ws, '.factory'), false);
});

test('a member whose pointer is gone refuses the plain commands, naming its workspace and member', (t) => {
  const f = fixture(t);
  const { api } = f.members;
  assert.equal(factory(f.ws, ['render', '--workspace', '--member', 'api']).status, 0);
  f.commitOnDevelop(api, { '.claude/skills/clean-code/SKILL.md': 'team\n' });
  fs.rmSync(path.join(api, '.factory/workspace'));
  const left = f.snapshot(api);
  for (const args of [['uninstall', '--all'], ['render'], ['check'], ['init', '--yes'], ['upgrade', '9.9.9']]) {
    const r = factory(api, args);
    assert.equal(r.status, 64, args.join(' '));
    assert.match(r.stderr, new RegExp(`workspace member api of ${f.ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.*factory uninstall --workspace --member api`), args.join(' '));
  }
  assert.deepEqual(f.snapshot(api), left);
  // From the workspace it still goes, and the team's file stays.
  assert.equal(factory(f.ws, ['uninstall', '--workspace', '--member', 'api', '--all']).status, 0);
  assert.equal(fs.readFileSync(path.join(api, '.claude/skills/clean-code/SKILL.md'), 'utf8'), 'team\n');
  assert.equal(f.statusOf(api), '?? notes.txt\n');
});

test('the plain commands at the workspace root refuse and point to --workspace', (t) => {
  const f = fixture(t);
  const before = f.snapshot(f.ws);
  for (const command of ['render', 'check', 'uninstall']) {
    const r = factory(f.ws, [command]);
    assert.equal(r.status, 64, command);
    assert.equal(r.stderr.trim(), `this is the workspace ${f.ws}: run factory ${command} --workspace`);
  }
  const init = factory(f.ws, ['init', '--yes']);
  assert.equal(init.status, 64);
  assert.match(init.stderr, /this is the workspace .*factory render --workspace/);
  assert.deepEqual(f.snapshot(f.ws), before);
});

test('--member without a name is a usage error, never every member', (t) => {
  const f = fixture(t);
  assert.equal(factory(f.ws, ['render', '--workspace']).status, 0);
  const rendered = Object.fromEntries(Object.entries(f.members).map(([name, dir]) => [name, f.snapshot(dir)]));
  for (const args of [['uninstall', '--workspace', '--all', '--member'], ['uninstall', '--workspace', '--member', '--all']]) {
    const r = factory(f.ws, args);
    assert.equal(r.status, 64, args.join(' '));
    assert.match(r.stderr, /--member needs a member name/);
  }
  for (const [name, dir] of Object.entries(f.members)) assert.deepEqual(f.snapshot(dir), rendered[name], name);
});
