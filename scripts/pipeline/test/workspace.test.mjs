// Workspace mode's settings: factory-workspace.json, factory-workspace.local.json, a member's pointer, the settings order,
// and the guard failing closed when they do not load. Pointers and manifests are written by hand here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { loadConfig } from '../lib/config.mjs';
import { LOCAL_FILE, POINTER_FILE, WORKSPACE_FILE, findWorkspace, readWorkspace, workspaceOf, workspaceProblems } from '../lib/workspace.mjs';
import { preToolHook, renderMember, writeJson } from './fixtures/workspace-member.mjs';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function workspace(t) {
  const fx = makeWorkspace({ vendor: false });
  t.after(() => fx.cleanup());
  return fx;
}

function shareSettings(fx, settings, localSettings) {
  const docFile = path.join(fx.ws, WORKSPACE_FILE);
  const doc = readJson(docFile);
  writeJson(docFile, { ...doc, settings: { ...doc.settings, ...settings } });
  const localFile = path.join(fx.ws, LOCAL_FILE);
  writeJson(localFile, { ...readJson(localFile), settings: localSettings });
}

test('a member setting overrides the shared one, factory-workspace.local.json overrides both', (t) => {
  const fx = workspace(t);
  shareSettings(fx, { implement: { maxParallel: 2 }, storyGuard: { denyHosts: ['a.example'] } }, { metrics: { sink: { type: 'directory', path: '/tmp/s' } } });
  const api = renderMember(fx, 'api', { implement: { maxParallel: 1 } });
  const config = loadConfig(null, api);
  assert.equal(config.implement.maxParallel, 1);
  assert.deepEqual(config.storyGuard.denyHosts, ['a.example']);
  assert.equal(config.metrics.sink.type, 'directory');
  assert.equal(config.project.name, 'api');
  assert.equal(config.workspace.root, fx.ws);
  assert.equal(config.workspace.member, 'api');
  assert.deepEqual(config.workspace.members.map((m) => [m.name, m.folder]), [['api', fx.members.api], ['web', fx.members.web], ['fakes', fx.members.fakes]]);
  assert.ok(Object.isFrozen(config.workspace) && Object.isFrozen(config.workspace.members[0]), 'config.workspace is read-only');
});

test('a member\'s project.name of its own wins over the member\'s name', (t) => {
  const fx = workspace(t);
  const web = renderMember(fx, 'web', { project: { name: 'Storefront UI' } });
  assert.equal(loadConfig(null, web).project.name, 'storefront-ui');
});

test('a worktree with a copied pointer reads the same settings', (t) => {
  const fx = workspace(t);
  shareSettings(fx, { implement: { maxParallel: 2 }, storyGuard: { denyHosts: ['a.example'] } }, { metrics: { sink: { type: 'directory', path: '/tmp/s' } } });
  const api = renderMember(fx, 'api', { implement: { maxParallel: 1 } });
  const worktree = path.join(fx.parent, 'api-wt');
  const added = fx.git(api, ['worktree', 'add', '-q', '-b', 'xy/STORY-1', worktree]);
  assert.equal(added.status, 0, added.stderr);
  fs.cpSync(path.join(api, '.factory'), path.join(worktree, '.factory'), { recursive: true });
  const main = loadConfig(null, api);
  const copy = loadConfig(null, worktree);
  for (const pick of [(c) => c.implement.maxParallel, (c) => c.storyGuard.denyHosts, (c) => c.metrics.sink, (c) => c.project.name, (c) => c.workspace.root, (c) => c.workspace.member]) {
    assert.deepEqual(pick(copy), pick(main));
  }
  assert.equal(copy.mainRoot, api);
});

test('the workspace root loads the shared settings', (t) => {
  const fx = workspace(t);
  shareSettings(fx, { implement: { maxParallel: 2 } }, { storyGuard: { denyHosts: ['b.example'] } });
  const config = loadConfig(null, fx.ws);
  assert.equal(config.workspace.member, null);
  assert.equal(config.workspace.root, fx.ws);
  assert.equal(config.implement.maxParallel, 2);
  assert.deepEqual(config.storyGuard.denyHosts, ['b.example']);
  assert.equal(config.baseRef, process.env.PIPELINE_BASE_REF || 'origin/develop');
});

test('a bad factory-workspace.json names every problem', (t) => {
  const fx = workspace(t);
  const docFile = path.join(fx.ws, WORKSPACE_FILE);
  const doc = readJson(docFile);
  writeJson(docFile, {
    ...doc,
    members: [...doc.members, { name: 'api', repo: 'elsewhere.git' }],
    membres: [],
    vendor: [{ id: 'qa', repo: '../qe-src', commit: 'abc', files: { '.claude/agents': '.claude/agents' }, members: ['api'] }],
  });
  assert.throws(() => loadConfig(null, fx.ws), (e) => {
    assert.equal(e.code, 'config');
    assert.match(e.message, /factory-workspace\.json/);
    assert.match(e.message, /"api".*more than once/);
    assert.match(e.message, /"membres"/);
    assert.match(e.message, /vendor\[0\]\.commit "abc"/);
    return true;
  });
});

test('workspaceProblems checks every part of the two files', () => {
  const good = {
    version: 1,
    factory: { version: '0.2.121', source: 'https://example.invalid/factory.git', tools: ['claude'], features: { lsp: false } },
    settings: { baseRef: 'origin/develop' },
    members: [{ name: 'api', repo: 'a.git', folder: '../api', role: 'api', mergeOrder: 1, features: { demoVideo: false } }, { name: 'web.ui', repo: 'w.git', mergeOrder: 2 }],
    stack: { sources: { 'api-svc': 'api' } },
    vendor: [{ id: 'qa', repo: '../qe-src', commit: 'a'.repeat(40), files: { '.claude/agents': '.claude/agents' }, members: ['api'] }],
  };
  assert.deepEqual(workspaceProblems(good, { members: { api: { folder: '../x' } }, settings: {} }), []);
  assert.deepEqual(workspaceProblems(good, null), []);
  const problems = (doc, local = null) => workspaceProblems(doc, local).join('\n');
  assert.match(problems({ ...good, version: 2 }), /version/);
  assert.match(problems({ ...good, members: [] }), /members/);
  assert.match(problems({ ...good, members: [{ name: 'Api', repo: 'a.git' }] }), /"Api"/);
  assert.match(problems({ ...good, members: [{ name: 'api' }] }), /members\[0\]\.repo/);
  assert.match(problems({ ...good, members: [{ name: 'api', repo: 'a.git', mergeOrder: 1 }, { name: 'web', repo: 'w.git', mergeOrder: 1 }] }), /mergeOrder 1/);
  assert.match(problems({ ...good, members: [{ name: 'api', repo: 'a.git', mergeOrder: 1.5 }] }), /mergeOrder/);
  assert.match(problems({ ...good, members: [{ name: 'api', repo: 'a.git', colour: 'red' }] }), /members\[0\]\.colour/);
  assert.match(problems({ ...good, factory: { version: '1', pinned: true } }), /factory\.pinned/);
  assert.match(problems({ ...good, vendor: [{ ...good.vendor[0], files: { a: 1 } }] }), /vendor\[0\]\.files/);
  assert.match(problems({ ...good, vendor: [{ ...good.vendor[0], members: ['nobody'] }] }), /"nobody"/);
  assert.match(problems({ ...good, stack: { sources: { svc: 'nobody' } } }), /stack\.sources\.svc/);
  assert.match(problems({ ...good, stack: { images: {} } }), /stack\.images/);
  assert.match(problems(good, { members: { nobody: { folder: '../x' } } }), new RegExp(`${LOCAL_FILE.replace(/\./g, '\\.')}.*"nobody"`));
  assert.match(problems(good, { members: { api: { folder: '../x', repo: 'b.git' } } }), /members\.api\.repo/);
  assert.match(problems(good, { settings: {}, extra: 1 }), /"extra"/);
});

test('a member folder comes from factory-workspace.local.json, then factory-workspace.json, then sits beside the workspace', (t) => {
  const fx = workspace(t);
  const docFile = path.join(fx.ws, WORKSPACE_FILE);
  const doc = readJson(docFile);
  doc.members[1].folder = '../web-checkout';
  writeJson(docFile, doc);
  const { members, settings, localSettings } = readWorkspace(fx.ws);
  assert.deepEqual(members.map((m) => m.folder), [path.join(fx.parent, 'api'), path.join(fx.parent, 'web-checkout'), fx.members.fakes]);
  assert.deepEqual(settings, { baseRef: 'origin/develop' });
  assert.deepEqual(localSettings, {});
});

test('findWorkspace finds the nearest folder holding factory-workspace.json', (t) => {
  const fx = workspace(t);
  assert.equal(findWorkspace(path.join(fx.ws, 'members', 'api', '.factory')), fx.ws);
  assert.equal(findWorkspace(fx.ws), fx.ws);
  assert.equal(findWorkspace(fx.members.api), null);
});

test('a repository without a pointer or factory-workspace.json loads as before', (t) => {
  const fx = workspace(t);
  const api = fx.members.api;
  assert.equal(workspaceOf(api), null);
  const config = loadConfig(null, api);
  assert.equal(config.workspace, undefined);
  assert.equal(config.project.name, 'api');
});

test('a pointer to a missing workspace fails to load, naming the pointer and the fix', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  fs.rmSync(fx.ws, { recursive: true, force: true });
  assert.throws(() => loadConfig(null, api), (e) => e.code === 'config' && /\.factory\/workspace/.test(e.message) && /factory render --workspace/.test(e.message));
});

test('a pointer naming a member the workspace does not list fails to load', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  writeJson(path.join(api, POINTER_FILE), { workspace: fx.ws, member: 'billing' });
  writeJson(path.join(api, '.factory/manifest.json'), { overlay: { workspace: fx.ws, member: 'billing' } });
  assert.throws(() => loadConfig(null, api), (e) => e.code === 'config' && /"billing"/.test(e.message) && /factory render --workspace/.test(e.message));
});

test('a pointer that is not the expected JSON fails to load, naming the pointer', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  fs.writeFileSync(path.join(api, POINTER_FILE), '{ not json');
  assert.throws(() => loadConfig(null, api), (e) => e.code === 'config' && /\.factory\/workspace/.test(e.message));
  writeJson(path.join(api, POINTER_FILE), { workspace: 'relative/ws', member: 'api' });
  assert.throws(() => loadConfig(null, api), (e) => e.code === 'config' && /\.factory\/workspace/.test(e.message) && /absolute/.test(e.message));
});

test('a bad setting in any of the three files is reported with the workspace settings label', (t) => {
  const fx = workspace(t);
  shareSettings(fx, {}, { video: { script: { scope: 'sometimes' } } });
  const api = renderMember(fx, 'api');
  assert.throws(() => loadConfig(null, api), (e) => e.code === 'config' && e.message.startsWith('workspace settings (factory-workspace.json, members/api/.factory/config.json, factory-workspace.local.json): ') && /video\.script\.scope/.test(e.message));
});

test('a pipeline agent whose settings do not load is denied every tool call', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  fs.rmSync(fx.ws, { recursive: true, force: true });
  const hook = (extra) => preToolHook(api, { tool_name: 'Read', tool_input: { file_path: path.join(api, 'CLAUDE.md') } }, extra);
  const child = hook({ PIPELINE_CHILD: '1' });
  assert.equal(child.status, 0, child.stderr);
  const out = JSON.parse(child.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.match(out.permissionDecisionReason, /^Factory guard: the settings did not load \(.*\.factory\/workspace.*\), so no tool call can be checked\. Report it in your result\.$/s);
  const developer = hook({});
  assert.equal(developer.status, 0, developer.stderr);
  assert.equal(developer.stdout, '');
  assert.match(developer.stderr, /\.factory\/workspace/);
});
