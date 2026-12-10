// The overlay render of one workspace member (scripts/factory/lib/workspace-render.mjs): the factory's files go into the
// member's checkout untracked and excluded, never into a file the member tracks, and nothing else about the checkout
// changes (HEAD, branch, index, stash, status, the developer's own files).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readWorkspace } from '../../pipeline/lib/workspace.mjs';
import * as render from '../lib/render.mjs';
import { checkMember, memberOutputs, renderMember, renderWorkspace, uninstallMember } from '../lib/workspace-render.mjs';
import { makeWorkspace } from './fixtures/workspace.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const VERSION = '0.2.121';
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel));
const readJson = (dir, rel) => JSON.parse(read(dir, rel).toString());
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const excludeOf = (dir) => fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
const fixture = (t, options = { vendor: false }) => {
  const f = makeWorkspace(options);
  t.after(() => f.cleanup());
  return f;
};
const renderOf = (f, name) => renderMember(readWorkspace(f.ws), name, INSTALL, { version: VERSION });
const writeFile = (dir, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
// Every file of `before` that is not one the render wrote has the same bytes after it.
function sameExceptOverlay(before, after, written) {
  const ours = (p) => written.includes(p) || p.startsWith('.factory/');
  for (const [p, bytes] of Object.entries(before.files)) assert.ok(Buffer.compare(bytes, after.files[p]) === 0, p);
  for (const p of Object.keys(after.files)) if (!(p in before.files)) assert.ok(ours(p), `${p} appeared, and the render did not write it`);
}

test('render writes the overlay into api, leaves its tracked files and status alone, and excludes everything', (t) => {
  const f = fixture(t);
  const before = f.snapshot(f.members.api);
  const r = renderOf(f, 'api');
  for (const p of ['.factory/config.json', '.factory/workspace', '.factory/factory.json', '.claude/rules/factory.md', '.claude/settings.json', 'qe-project.json', '.factory/lessons/implementer.md'])
    assert.ok(exists(f.members.api, p), p);
  assert.ok(Buffer.compare(read(f.members.api, 'CLAUDE.md'), before.files['CLAUDE.md']) === 0);
  assert.ok(r.skipped.every((s) => s.why));
  const after = f.snapshot(f.members.api);
  assert.equal(after.status, before.status);
  for (const k of ['head', 'branch', 'stash']) assert.equal(after[k], before[k], k);
  sameExceptOverlay(before, after, r.written);
  assert.match(excludeOf(f.members.api), /^graphify-out\/$/m);
  assert.match(excludeOf(f.members.api), /^\/\.factory\/$/m);
  assert.match(excludeOf(f.members.api), /^\/qe-project\.json$/m);
  // The pointer and the manifest name each other; the pin is the workspace's with CI off; no block anywhere.
  assert.deepEqual(readJson(f.members.api, '.factory/workspace'), { workspace: f.ws, member: 'api' });
  const manifest = render.readManifest(f.members.api);
  assert.equal(manifest.overlay.workspace, f.ws);
  assert.equal(manifest.overlay.member, 'api');
  assert.deepEqual(manifest.overlay.hooks, { git: 'set', interactive: '.claude/settings.json' });
  assert.deepEqual(manifest.overlay.excluded, r.excluded);
  assert.equal(manifest.version, VERSION);
  assert.ok(Object.values(manifest.files).every((e) => e.kind !== 'block'));
  assert.equal(readJson(f.members.api, '.factory/factory.json').features.ci, false);
  assert.equal(f.snapshot(f.members.api).hooksPath, '.factory/githooks');
  assert.equal(read(f.members.api, '.claude/rules/factory.md').toString(), `${render.instructionsText(INSTALL, render.readPin(f.members.api).features)}\n`);
  // Another tool's instruction file the member neither tracks nor has: a whole file of the factory's.
  assert.match(read(f.members.api, 'AGENTS.md').toString(), /^# Agent instructions\n\n/);
});

test('the first render already carries the workspace addendum and sessions.env, and is in step after it', (t) => {
  const f = fixture(t);
  const ws = readWorkspace(f.ws);
  renderMember(ws, 'api', INSTALL, { version: VERSION });
  const api = f.members.api;
  assert.match(read(api, '.claude/agents/implementer.md').toString(), /In api, run the unit tests with `node --test`\./);
  assert.equal(readJson(api, '.claude/settings.json').env.PROBE_ENV, 'on');
  assert.deepEqual(render.check(api, INSTALL, { outputs: memberOutputs(ws, 'api', INSTALL).outputs, overlay: true }), []);
});

test('an empty sessions.env leaves the settings output hash as at 0.2.120', (t) => {
  // The hashes 0.2.120 wrote for .claude/settings.json (LSP on, LSP off); they change only with templates/repo/.claude/settings.json.
  const AT_0_2_120 = { true: '3d45241e3f50ce7d', false: '6a4b298cc002137b' };
  const f = fixture(t);
  const stable = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b))) : v));
  const sha = (o) => crypto.createHash('sha256').update(stable(o.expected)).digest('hex').slice(0, 16);
  for (const lsp of [true, false]) {
    const pin = { tools: ['claude'], features: { lsp, graphify: false, ci: false, agentFiles: false, gitHooks: false, demoVideo: false } };
    const plain = render.outputs(f.members.fakes, INSTALL, pin).find((o) => o.path === '.claude/settings.json');
    assert.equal(sha(plain), AT_0_2_120[lsp], `lsp ${lsp}`);
    const empty = render.outputs(f.members.fakes, INSTALL, pin, { settings: { sessions: { env: {} } } }).find((o) => o.path === '.claude/settings.json');
    assert.equal(sha(empty), AT_0_2_120[lsp], `lsp ${lsp}, sessions.env {}`);
    assert.equal(stable(empty.expected).includes('"env"'), false);
    const set = render.outputs(f.members.fakes, INSTALL, pin, { settings: { sessions: { env: { A: '1' } } } }).find((o) => o.path === '.claude/settings.json');
    assert.deepEqual(set.expected.env, { A: '1' });
    // Only the session's keys are the factory's: a key of the team's stays through apply and strip.
    const doc = set.apply({ env: { TEAM: 'x' } });
    assert.deepEqual(doc.env, { TEAM: 'x', A: '1' });
    assert.deepEqual(set.owned(doc).env, { A: '1' });
    assert.deepEqual(set.strip(doc).env, { TEAM: 'x' });
    assert.equal(set.strip(set.apply({})).env, undefined);
  }
});

test('web keeps its own hooks path, its seed and its own settings entries', (t) => {
  const f = fixture(t);
  const web = f.members.web;
  const before = f.snapshot(web);
  const ws = readWorkspace(f.ws);
  const planned = memberOutputs(ws, 'web', INSTALL);
  const r = renderMember(ws, 'web', INSTALL, { version: VERSION });
  const after = f.snapshot(web);
  assert.equal(after.hooksPath, '.husky/_');
  assert.equal(exists(web, '.factory/githooks'), false);
  assert.ok(r.skipped.some((s) => s.path === '.factory/githooks/' && /keeps its own git hooks/.test(s.why)));
  assert.deepEqual(render.readManifest(web).overlay.hooks, { git: 'member', interactive: '.claude/settings.json' });
  // The seeds: never written, each reported for a reviewed pull request.
  assert.ok(Buffer.compare(read(web, 'e2e/fixtures.ts'), before.files['e2e/fixtures.ts']) === 0);
  assert.equal(exists(web, 'e2e/demo.ts'), false);
  assert.deepEqual(planned.seeds.map((s) => [s.path, s.state]), [['e2e/fixtures.ts', "the member's own"], ['e2e/demo.ts', 'missing'], ['e2e/video-reporter.ts', 'missing']]);
  assert.ok(planned.outputs.every((o) => o.kind !== 'seed'));
  assert.ok(r.notices.some((n) => /e2e\/demo\.ts/.test(n)));
  // The developer's own settings keep their entries, gain the factory's hook, and their bytes are saved once.
  const settings = readJson(web, '.claude/settings.json');
  assert.deepEqual(settings.permissions.allow, ['Bash(ls:*)']);
  assert.ok(settings.hooks.PreToolUse.some((e) => e.hooks.some((h) => /factory\.mjs hook pre-tool/.test(h.command))));
  assert.ok(Buffer.compare(read(web, '.factory/state/overlay-originals/.claude/settings.json'), before.files['.claude/settings.json']) === 0);
  const entry = render.readManifest(web).files['.claude/settings.json'];
  assert.equal(entry.kind, 'json');
  assert.match(entry.original, /^[0-9a-f]{16}$/);
  // A second render keeps the first original.
  renderMember(ws, 'web', INSTALL, { version: VERSION });
  assert.ok(Buffer.compare(read(web, '.factory/state/overlay-originals/.claude/settings.json'), before.files['.claude/settings.json']) === 0);
  assert.equal(render.readManifest(web).files['.claude/settings.json'].original, entry.original);
  assert.equal(after.status, before.status);
  assert.equal(f.snapshot(web).status, before.status);
});

test('fakes on a feature branch with a local change: nothing about the checkout changes but the overlay', (t) => {
  const f = fixture(t);
  const fakes = f.members.fakes;
  const before = f.snapshot(fakes);
  const r = renderOf(f, 'fakes');
  const after = f.snapshot(fakes);
  for (const k of ['head', 'branch', 'status', 'stash']) assert.equal(after[k], before[k], k);
  assert.equal(before.hooksPath, null);
  assert.equal(after.hooksPath, '.factory/githooks');
  sameExceptOverlay(before, after, r.written);
  assert.ok(Buffer.compare(after.files['.claude/skills/own-skill/SKILL.md'], before.files['.claude/skills/own-skill/SKILL.md']) === 0);
  assert.ok(exists(fakes, '.factory/githooks/pre-push'));
});

test('a non-sample hook in .git/hooks keeps the hooks path unset and installs no git hooks', (t) => {
  const f = fixture(t, { vendor: false, fakesHook: true });
  const fakes = f.members.fakes;
  const r = renderOf(f, 'fakes');
  assert.equal(f.snapshot(fakes).hooksPath, null);
  assert.equal(exists(fakes, '.factory/githooks'), false);
  assert.equal(render.readManifest(fakes).overlay.hooks.git, 'member');
  assert.ok(r.skipped.some((s) => /keeps its own git hooks/.test(s.why)));
  assert.equal(read(fakes, '.git/hooks/pre-commit').toString(), '#!/bin/sh\nexit 0\n');
});

test('a member tracking .claude/settings.json gets the hooks in .claude/settings.local.json', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  f.commitOnDevelop(api, { '.claude/settings.json': '{ "permissions": { "allow": [] } }\n' });
  const before = f.snapshot(api);
  const r = renderOf(f, 'api');
  assert.ok(Buffer.compare(read(api, '.claude/settings.json'), before.files['.claude/settings.json']) === 0);
  assert.ok(readJson(api, '.claude/settings.local.json').hooks.PreToolUse.length);
  assert.equal(readJson(api, '.claude/settings.local.json').env.PROBE_ENV, 'on');
  assert.equal(render.readManifest(api).overlay.hooks.interactive, '.claude/settings.local.json');
  assert.equal(render.readManifest(api).files['.claude/settings.json'], undefined);
  assert.equal(f.snapshot(api).status, before.status);
  assert.ok(r.excluded.includes('/.claude/settings.local.json'));
  // Tracking both: no interactive settings at all.
  f.commitOnDevelop(api, { '.claude/settings.local.json': '{}\n' });
  const both = renderOf(f, 'api');
  assert.equal(read(api, '.claude/settings.local.json').toString(), '{}\n');
  assert.equal(render.readManifest(api).overlay.hooks.interactive, 'none');
  assert.ok(both.kept.some((k) => k.path === '.claude/settings.local.json' && k.why === 'tracked by the member now'));
  assert.ok(both.skipped.some((s) => s.path === '.claude/settings.json' && s.why === 'tracked by the member'));
});

test("with graphify on, the exclude block keeps graphify's output out of git status", (t) => {
  const f = fixture(t);
  const fakes = f.members.fakes;
  // fakes has no exclude line of its own for graphify (api's developer added one).
  assert.doesNotMatch(excludeOf(fakes), /graphify/);
  const doc = readJson(f.ws, 'factory-workspace.json');
  doc.members = doc.members.map((m) => (m.name === 'fakes' ? { ...m, features: { graphify: true } } : m));
  writeFile(f.ws, 'factory-workspace.json', `${JSON.stringify(doc, null, 2)}\n`);
  const before = f.statusOf(fakes);
  const r = renderOf(f, 'fakes');
  for (const line of ['/graphify-out/', '*/**/graphify-out/', '*.graphify-bak']) assert.ok(r.excluded.includes(line), line);
  for (const p of ['graphify-out/graph.json', 'graphify-out/cache/semantic/a.json', 'lib/graphify-out/graph.json', 'notes.md.graphify-bak']) writeFile(fakes, p, '{}\n');
  assert.equal(f.statusOf(fakes), before);
  assert.deepEqual(checkMember(readWorkspace(f.ws), 'fakes', INSTALL), []);
});

test('render twice writes nothing the second time', (t) => {
  const f = fixture(t);
  const first = renderOf(f, 'api');
  assert.ok(first.written.length > 10);
  const between = f.snapshot(f.members.api);
  const second = renderOf(f, 'api');
  assert.deepEqual(second.written, []);
  assert.deepEqual(second.removed, []);
  const after = f.snapshot(f.members.api);
  assert.deepEqual({ ...after, files: null }, { ...between, files: null });
  sameExceptOverlay(between, after, []);
  assert.equal(second.total, first.total);
});

test('a member that tracks .factory/ or holds a render of its own is refused; a tracked .mcp.json is skipped', (t) => {
  const f = fixture(t);
  const ws = readWorkspace(f.ws);
  // A tracked .mcp.json: skipped, its bytes the member's.
  f.commitOnDevelop(f.members.api, { '.mcp.json': '{"mcpServers":{}}\n' });
  const r = renderMember(ws, 'api', INSTALL, { version: VERSION });
  assert.ok(r.skipped.some((s) => s.path === '.mcp.json' && s.why === 'tracked by the member'));
  assert.equal(read(f.members.api, '.mcp.json').toString(), '{"mcpServers":{}}\n');
  assert.equal(render.readManifest(f.members.api).files['.mcp.json'], undefined);
  assert.equal(r.excluded.includes('/.mcp.json'), false);
  // A checkout that tracks a file under .factory/: refused, nothing written.
  f.commitOnDevelop(f.members.api, { '.factory/app.json': '{}\n' });
  const tracked = f.snapshot(f.members.api);
  assert.throws(() => renderMember(ws, 'api', INSTALL, { version: VERSION }), /members\/api: the checkout tracks \.factory\/app\.json, and overlay mode needs a member without the factory's files committed/);
  assert.deepEqual(f.snapshot(f.members.api), tracked);
  // A render of its own (a manifest without `overlay`): refused, naming factory uninstall.
  writeFile(f.members.web, '.factory/manifest.json', '{ "files": {} }\n');
  const own = f.snapshot(f.members.web);
  assert.throws(() => renderMember(ws, 'web', INSTALL, { version: VERSION }), /members\/web: .*render of its own.*`factory uninstall`/);
  assert.deepEqual(f.snapshot(f.members.web), own);
  // A folder that is missing, or not the top of a git repository: refused, naming factory-workspace.local.json.
  writeFile(f.ws, 'factory-workspace.local.json', JSON.stringify({ members: { fakes: { folder: '../missing' } } }));
  assert.throws(() => renderMember(readWorkspace(f.ws), 'fakes', INSTALL, { version: VERSION }), /members\/fakes: .*factory-workspace\.local\.json/);
  writeFile(f.ws, 'factory-workspace.local.json', JSON.stringify({ members: { fakes: { folder: '../elsewhere/fakes-clone/src' } } }));
  assert.throws(() => renderMember(readWorkspace(f.ws), 'fakes', INSTALL, { version: VERSION }), /members\/fakes: .*not the top of a git repository.*factory-workspace\.local\.json/);
  assert.throws(() => renderMember(ws, 'billing', INSTALL, { version: VERSION }), /billing/);
});

test('a path the team commits after the overlay wrote it survives render', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  renderOf(f, 'api');
  assert.ok(render.readManifest(api).files['.mcp.json']);
  // The pull replaces our excluded copy with the team's.
  f.commitOnDevelop(api, { '.mcp.json': '{"team":true}\n' });
  const r = renderOf(f, 'api');
  assert.equal(read(api, '.mcp.json').toString(), '{"team":true}\n');
  assert.ok(r.kept.some((k) => k.path === '.mcp.json' && k.why === 'tracked by the member now'));
  assert.equal(r.removed.includes('.mcp.json'), false);
  assert.equal(render.readManifest(api).files['.mcp.json'], undefined);
  assert.equal(excludeOf(api).includes('/.mcp.json'), false);
  assert.equal(f.statusOf(api), '?? notes.txt\n');
});

test('the pointer is written after the manifest, and a failed pointer write puts the manifest back', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  // A folder where the pointer goes: its write fails after every other output and the manifest.
  fs.mkdirSync(path.join(api, '.factory/workspace'), { recursive: true });
  assert.throws(() => renderOf(f, 'api'), /EISDIR/);
  assert.equal(exists(api, '.factory/manifest.json'), false);
  fs.rmSync(path.join(api, '.factory/workspace'), { recursive: true });
  renderOf(f, 'api');
  const manifest = read(api, '.factory/manifest.json');
  // A render that changes the manifest (another version) and cannot write the pointer leaves the manifest as it was.
  fs.rmSync(path.join(api, '.factory/workspace'));
  fs.mkdirSync(path.join(api, '.factory/workspace'));
  assert.throws(() => renderMember(readWorkspace(f.ws), 'api', INSTALL, { version: '9.9.9' }), /EISDIR/);
  assert.ok(Buffer.compare(read(api, '.factory/manifest.json'), manifest) === 0);
});

test('an untracked file of the developer at an output path is theirs: never overwritten, and uninstall leaves it', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  const ws = readWorkspace(f.ws);
  writeFile(api, '.claude/agents/implementer.md', 'MY OWN AGENT\n');
  writeFile(api, 'qe-project.json', '{ "mine": true }\n');
  const before = f.snapshot(api);
  const r = renderMember(ws, 'api', INSTALL, { version: VERSION });
  for (const p of ['.claude/agents/implementer.md', 'qe-project.json']) {
    assert.ok(Buffer.compare(read(api, p), before.files[p]) === 0, p);
    assert.ok(r.skipped.some((s) => s.path === p && s.why === 'the member has its own'), p);
    assert.equal(r.written.includes(p), false, p);
    assert.equal(render.readManifest(api).files[p], undefined, p);
    assert.equal(r.excluded.includes(`/${p}`), false, p);
  }
  assert.equal(f.snapshot(api).status, before.status);
  assert.deepEqual(renderMember(ws, 'api', INSTALL, { version: VERSION }).written, []);
  render.uninstall(api, INSTALL, { outputs: memberOutputs(ws, 'api', INSTALL).outputs });
  assert.equal(read(api, '.claude/agents/implementer.md').toString(), 'MY OWN AGENT\n');
  assert.equal(read(api, 'qe-project.json').toString(), '{ "mine": true }\n');
});

test('a file of the developer under .factory/ is saved once before the overlay replaces it', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  writeFile(api, '.factory/lessons/implementer.md', '- my own lesson\n');
  const r = renderOf(f, 'api');
  assert.ok(r.written.includes('.factory/lessons/implementer.md'));
  assert.equal(read(api, '.factory/state/overlay-originals/.factory/lessons/implementer.md').toString(), '- my own lesson\n');
  const entry = render.readManifest(api).files['.factory/lessons/implementer.md'];
  assert.match(entry.original, /^[0-9a-f]{16}$/);
  renderOf(f, 'api');
  assert.equal(read(api, '.factory/state/overlay-originals/.factory/lessons/implementer.md').toString(), '- my own lesson\n');
  assert.equal(render.readManifest(api).files['.factory/lessons/implementer.md'].original, entry.original);
});

test('settings moved back to .claude/settings.json: the factory entries leave settings.local.json and status stays clean', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  f.commitOnDevelop(api, { '.claude/settings.json': '{ "permissions": { "allow": [] } }\n' });
  renderOf(f, 'api');
  assert.ok(readJson(api, '.claude/settings.local.json').hooks);
  // The team stops tracking .claude/settings.json: the hooks go back there, and settings.local.json is taken back.
  f.git(api, ['rm', '-q', '.claude/settings.json']);
  f.git(api, ['commit', '-q', '-m', 'drop the shared settings']);
  const before = f.snapshot(api);
  const r = renderOf(f, 'api');
  assert.ok(r.removed.includes('.claude/settings.local.json'));
  assert.equal(exists(api, '.claude/settings.local.json'), false);
  assert.ok(readJson(api, '.claude/settings.json').hooks.PreToolUse.length);
  assert.equal(render.readManifest(api).overlay.hooks.interactive, '.claude/settings.json');
  assert.equal(f.snapshot(api).status, before.status);
});

test('with core.ignorecase a tracked file in another case is the member\'s: never written, removed or stripped', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  f.git(api, ['config', 'core.ignorecase', 'true']);
  f.commitOnDevelop(api, { '.claude/Rules/Factory.md': 'the team\'s rules\n' });
  const before = f.snapshot(api);
  const r = renderOf(f, 'api');
  assert.ok(r.skipped.some((s) => s.path === '.claude/rules/factory.md' && s.why === 'tracked by the member'));
  assert.equal(render.readManifest(api).files['.claude/rules/factory.md'], undefined);
  assert.equal(read(api, '.claude/Rules/Factory.md').toString(), 'the team\'s rules\n');
  assert.equal(f.snapshot(api).status, before.status);
  // An output the overlay wrote that the team then commits in another case: kept, not removed.
  f.commitOnDevelop(api, { '.Mcp.json': '{"team":true}\n' });
  const again = renderOf(f, 'api');
  assert.ok(again.kept.some((k) => k.path === '.mcp.json' && k.why === 'tracked by the member now'));
  assert.equal(read(api, '.Mcp.json').toString(), '{"team":true}\n');
});

test('uninstall with keepTracked leaves a tracked path alone and reports it', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  const ws = readWorkspace(f.ws);
  renderMember(ws, 'api', INSTALL, { version: VERSION });
  f.commitOnDevelop(api, { '.mcp.json': '{"team":true}\n' });
  const tracked = (paths) => new Set(paths.filter((p) => f.git(api, ['ls-files', '--error-unmatch', '--', p]).status === 0));
  const r = render.uninstall(api, INSTALL, { outputs: memberOutputs(ws, 'api', INSTALL).outputs, keepTracked: tracked });
  assert.equal(read(api, '.mcp.json').toString(), '{"team":true}\n');
  assert.deepEqual(r.kept, [{ path: '.mcp.json', why: 'tracked by the member now' }]);
  assert.equal(exists(api, '.claude/settings.json'), false);
  assert.equal(r.removed.includes('.mcp.json'), false);
});

test('renderWorkspace renders every member, or the one named', (t) => {
  const f = fixture(t);
  const one = renderWorkspace(f.ws, INSTALL, { member: 'fakes', version: VERSION });
  assert.deepEqual(one.map((r) => r.member), ['fakes']);
  assert.equal(exists(f.members.api, '.factory/workspace'), false);
  const all = renderWorkspace(f.ws, INSTALL, { version: VERSION });
  assert.deepEqual(all.map((r) => r.member), ['api', 'web', 'fakes']);
  for (const m of Object.values(f.members)) assert.ok(exists(m, '.factory/workspace'));
  assert.throws(() => renderWorkspace(f.ws, INSTALL, { member: 'billing', version: VERSION }), /billing/);
});

// Check and uninstall of a member.
const problemsOf = (f, name) => checkMember(readWorkspace(f.ws), name, INSTALL);
const uninstallOf = (f, name, options = {}) => uninstallMember(readWorkspace(f.ws), name, INSTALL, options);
const rowsOf = (problems) => problems.map((p) => `${p.path}: ${p.problem}`);

test('checkMember is empty after a single render on a fresh fixture', (t) => {
  const f = fixture(t);
  renderWorkspace(f.ws, INSTALL, { version: VERSION });
  assert.deepEqual(problemsOf(f, 'api'), []);
  assert.deepEqual(problemsOf(f, 'fakes'), []);
  // web's e2e fixtures are never written: each missing one is a notice, not a problem.
  const web = problemsOf(f, 'web');
  assert.deepEqual(web.map((p) => [p.path, p.notice]), [['e2e/demo.ts', true], ['e2e/video-reporter.ts', true]]);
  assert.match(web[0].problem, /missing; overlay mode never writes the e2e fixtures/);
});

test('a workspace edit shows as outdated, and render fixes it', (t) => {
  const f = fixture(t);
  renderOf(f, 'api');
  writeFile(f.ws, 'members/api/.factory/agents/implementer.md', 'In api, run the unit tests with `npm test`.\n');
  const outdated = 'outdated (the engine or .factory/ changed since the last render)';
  // The addendum itself and every agent file built from it (Claude Code's and Copilot's).
  const built = ['.claude/agents/implementer.md', '.github/agents/implementer.agent.md', '.factory/agents/implementer.md'];
  assert.deepEqual(problemsOf(f, 'api'), built.map((p) => ({ path: p, problem: outdated })));
  const r = renderOf(f, 'api');
  assert.deepEqual(r.written.sort(), [...built].sort());
  assert.deepEqual(problemsOf(f, 'api'), []);
});

test('an overlay file git does not ignore is a check problem', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  renderOf(f, 'api');
  // The developer's own lines stay; the block goes.
  fs.writeFileSync(path.join(api, '.git/info/exclude'), render.stripBlock(excludeOf(api), 'hash'));
  const rows = rowsOf(problemsOf(f, 'api'));
  assert.ok(rows.includes('.git/info/exclude: the overlay\'s exclude block is missing (render writes it)'), rows.join('\n'));
  for (const p of ['.claude/settings.json', '.factory/workspace', 'qe-project.json']) assert.ok(rows.includes(`${p}: not excluded: it would show in git status`), p);
  renderOf(f, 'api');
  assert.deepEqual(problemsOf(f, 'api'), []);
});

test('a hooks path changed since render, and a path the team committed, are check problems', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  renderOf(f, 'api');
  f.git(api, ['config', 'core.hooksPath', '.githooks']);
  f.commitOnDevelop(api, { '.mcp.json': '{"team":true}\n' });
  const rows = rowsOf(problemsOf(f, 'api'));
  assert.ok(rows.includes('core.hooksPath: .githooks, not .factory/githooks as render set it (the factory\'s git hooks do not run)'), rows.join('\n'));
  assert.ok(rows.includes('.mcp.json: tracked by the member now: render leaves the team\'s file alone and takes it out of the overlay'), rows.join('\n'));
  assert.equal(rows.some((r) => /^\.mcp\.json: no longer generated/.test(r)), false);
});

test('uninstall puts every member back byte for byte', (t) => {
  const f = fixture(t);
  const before = Object.fromEntries(Object.entries(f.members).map(([name, dir]) => [name, f.snapshot(dir)]));
  renderWorkspace(f.ws, INSTALL, { version: VERSION });
  assert.equal(f.snapshot(f.members.fakes).hooksPath, '.factory/githooks');
  for (const name of Object.keys(f.members)) {
    const r = uninstallOf(f, name, { all: true });
    assert.ok(r.removed.length > 5, name);
    assert.deepEqual(r.kept, [], name);
  }
  for (const [name, dir] of Object.entries(f.members)) assert.deepEqual(f.snapshot(dir), before[name], name);
  // web's own settings, written non-canonically, have their exact bytes back.
  assert.equal(read(f.members.web, '.claude/settings.json').toString(), before.web.files['.claude/settings.json'].toString());
});

test('uninstall --dry-run changes nothing and lists what it would remove', (t) => {
  const f = fixture(t);
  renderOf(f, 'api');
  const rendered = f.snapshot(f.members.api);
  const r = uninstallOf(f, 'api', { all: true, dryRun: true });
  assert.ok(r.removed.includes('.claude/settings.json'));
  assert.deepEqual(f.snapshot(f.members.api), rendered);
});

test('uninstall leaves a path the team committed after render', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  renderOf(f, 'api');
  f.commitOnDevelop(api, { '.claude/skills/clean-code/SKILL.md': 'team\n', '.factory/team.json': '{}\n' });
  const r = uninstallOf(f, 'api', { all: true });
  assert.equal(read(api, '.claude/skills/clean-code/SKILL.md').toString(), 'team\n');
  assert.deepEqual(r.kept, [{ path: '.claude/skills/clean-code/SKILL.md', why: 'tracked by the member now' }]);
  assert.equal(r.removed.includes('.claude/skills/clean-code/SKILL.md'), false);
  // --all takes .factory/ but the file the team tracks there.
  assert.deepEqual(fs.readdirSync(path.join(api, '.factory')), ['team.json']);
  assert.equal(f.statusOf(api), '?? notes.txt\n');
});

test('uninstall takes the factory entries out of settings.local.json after the team stops tracking settings.json', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  f.commitOnDevelop(api, { '.claude/settings.json': '{ "permissions": { "allow": [] } }\n' });
  renderOf(f, 'api');
  assert.ok(readJson(api, '.claude/settings.local.json').hooks);
  // No render in between: the overlay's settings stay in settings.local.json while the plan now names settings.json.
  f.git(api, ['rm', '-q', '.claude/settings.json']);
  f.git(api, ['commit', '-q', '-m', 'drop the shared settings']);
  const r = uninstallOf(f, 'api', { all: true });
  assert.ok(r.removed.includes('.claude/settings.local.json'), JSON.stringify(r));
  assert.deepEqual(r.kept, []);
  assert.equal(exists(api, '.claude/settings.local.json'), false);
  assert.equal(f.statusOf(api), '?? notes.txt\n');
});

test('uninstall without --all takes back the pointer and the hooks path, and keeps what is left of .factory/ excluded', (t) => {
  const f = fixture(t);
  const fakes = f.members.fakes;
  const before = f.snapshot(fakes);
  // Nothing left in .factory/: the checkout is as it was.
  renderOf(f, 'fakes');
  uninstallOf(f, 'fakes');
  assert.deepEqual(f.snapshot(fakes), before);
  // A record under .factory/state/: .factory/ stays, still excluded, so status is as before render.
  renderOf(f, 'fakes');
  writeFile(fakes, '.factory/state/metrics-spool/decisions.jsonl', '{}\n');
  uninstallOf(f, 'fakes');
  const after = f.snapshot(fakes);
  assert.equal(after.status, before.status);
  assert.equal(after.hooksPath, null);
  assert.equal(render.extractBlock(after.exclude, 'hash'), '/.factory/');
  assert.equal(exists(fakes, '.factory/workspace'), false);
  // The manifest that is left names the member and lists no file, so --all from the workspace can finish the job.
  const left = render.readManifest(fakes);
  assert.deepEqual([left.overlay.workspace, left.overlay.member, left.files], [f.ws, 'fakes', {}]);
  assert.deepEqual(uninstallOf(f, 'fakes', { all: true }), { removed: [], kept: [], records: [], left: [], excluded: false });
  assert.deepEqual(f.snapshot(fakes), before);
  // A hooks path the team changed after render is theirs: uninstall leaves it.
  renderOf(f, 'fakes');
  f.git(fakes, ['config', 'core.hooksPath', '.githooks']);
  uninstallOf(f, 'fakes', { all: true });
  assert.equal(f.snapshot(fakes).hooksPath, '.githooks');
});

test('uninstall --all copies the run records to the workspace, then takes them out of the member', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  const before = f.snapshot(api);
  renderOf(f, 'api');
  writeFile(api, '.factory/plans/FIX-1-x/_index.md', '# Test plan: FIX-1\n');
  writeFile(api, '.factory/stack/scenarios/fix-1/scenario.json', '{ "steps": [] }\n');
  uninstallOf(f, 'api', { all: true });
  assert.deepEqual(f.snapshot(api), before);
  assert.equal(read(f.ws, 'records/api/plans/FIX-1-x/_index.md').toString(), '# Test plan: FIX-1\n');
  assert.equal(read(f.ws, 'records/api/scenarios/fix-1/scenario.json').toString(), '{ "steps": [] }\n');
});

test('uninstall --all keeps a record the workspace has no copy of, and .factory/ stays excluded', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  const before = f.snapshot(api);
  renderOf(f, 'api');
  writeFile(api, '.factory/plans/FIX-1-x/_index.md', '# Test plan: FIX-1\n');
  writeFile(api, '.factory/plans/FIX-2-y/_index.md', '# Test plan: FIX-2\n');
  // A file where the workspace's folder for FIX-2-y would be: that record cannot be copied there.
  writeFile(f.ws, 'records/api/plans/FIX-2-y', 'in the way\n');
  uninstallOf(f, 'api', { all: true });
  assert.equal(exists(api, '.factory/plans/FIX-1-x'), false);
  assert.equal(read(api, '.factory/plans/FIX-2-y/_index.md').toString(), '# Test plan: FIX-2\n');
  assert.equal(f.snapshot(api).status, before.status);
  assert.equal(render.extractBlock(excludeOf(api), 'hash'), '/.factory/');
  const left = render.readManifest(api);
  assert.deepEqual([left.overlay.member, left.files], ['api', {}]);
});

test("uninstall --all leaves the developer's own files under .factory/", (t) => {
  const f = fixture(t);
  const api = f.members.api;
  writeFile(api, '.factory/notes.md', 'mine\n');
  const before = f.snapshot(api);
  renderOf(f, 'api');
  uninstallOf(f, 'api', { all: true });
  assert.deepEqual(f.snapshot(api), before);
});

test('uninstall gives a file of the developer under .factory/ its bytes back', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  writeFile(api, '.factory/lessons/implementer.md', '- my own lesson\n');
  renderOf(f, 'api');
  const r = uninstallOf(f, 'api', { all: true });
  assert.ok(r.removed.includes('.factory/lessons/implementer.md'));
  assert.equal(read(api, '.factory/lessons/implementer.md').toString(), '- my own lesson\n');
  assert.deepEqual(fs.readdirSync(path.join(api, '.factory')), ['lessons']);
});

test('uninstall in a member the overlay never rendered changes nothing', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  writeFile(api, '.factory/notes.md', 'mine\n');
  const before = f.snapshot(api);
  assert.equal(uninstallOf(f, 'api', { all: true }), null);
  assert.deepEqual(f.snapshot(api), before);
});

test('render and uninstall never write or remove through a symbolic link the member tracks', (t) => {
  const f = fixture(t);
  const api = f.members.api;
  const SKILL = '.claude/skills/clean-code/SKILL.md';
  const BELOW = /^below the symbolic link \.claude\/skills in the member/;
  const commit = (message) => {
    for (const args of [['add', '-A'], ['commit', '-q', '-m', message]]) assert.equal(f.git(api, args).status, 0);
  };
  // The overlay wrote its skill into a real .claude/skills; then the team makes .claude/skills a link to shared/skills,
  // with a skill of its own at the same name (as a pull would bring it: git replaces the excluded files).
  renderOf(f, 'api');
  fs.rmSync(path.join(api, '.claude/skills'), { recursive: true });
  writeFile(api, 'shared/skills/clean-code/SKILL.md', 'the team\'s skill\n');
  fs.symlinkSync('../shared/skills', path.join(api, '.claude/skills'));
  for (const args of [['add', '.claude/skills', 'shared'], ['commit', '-q', '-m', 'shared skills']]) assert.equal(f.git(api, args).status, 0);
  const linked = f.snapshot(api);
  // Render keeps the team's file and takes the path out of the overlay; uninstall leaves it.
  const r = renderOf(f, 'api');
  assert.ok(r.kept.some((k) => k.path === SKILL && BELOW.test(k.why)), JSON.stringify(r.kept));
  assert.ok(r.skipped.some((s) => s.path === SKILL && BELOW.test(s.why)), JSON.stringify(r.skipped));
  assert.equal(render.readManifest(api).files[SKILL], undefined);
  assert.equal(read(api, 'shared/skills/clean-code/SKILL.md').toString(), 'the team\'s skill\n');
  assert.equal(f.statusOf(api), linked.status);
  uninstallOf(f, 'api', { all: true });
  assert.equal(f.statusOf(api), linked.status);
  assert.equal(read(api, 'shared/skills/clean-code/SKILL.md').toString(), 'the team\'s skill\n');

  // A render (then an uninstall) after the link was there from the start: nothing goes through it, status stays clean.
  fs.rmSync(path.join(api, 'shared/skills/clean-code'), { recursive: true });
  writeFile(api, 'shared/skills/team/SKILL.md', 'another\n');
  commit('one skill of the team');
  const before = f.snapshot(api);
  const fresh = renderOf(f, 'api');
  assert.ok(fresh.skipped.some((s) => s.path === SKILL && BELOW.test(s.why)));
  assert.equal(f.statusOf(api), before.status);
  assert.deepEqual(fs.readdirSync(path.join(api, 'shared/skills')), ['team']);
  uninstallOf(f, 'api', { all: true });
  assert.deepEqual(f.snapshot(api), before);

  // A linked .factory/ is refused outright: the overlay keeps its state there.
  fs.symlinkSync('shared', path.join(api, '.factory'));
  assert.throws(() => renderOf(f, 'api'), /members\/api: \.factory is a symbolic link/);
  assert.deepEqual(fs.readdirSync(path.join(api, 'shared')), ['skills']);
});
