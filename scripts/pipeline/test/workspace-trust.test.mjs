// Which workspace files the engine trusts, and their protection: factory-workspace.json counts only in a main checkout
// that tracks it (for a pipeline agent, only the main checkout its FACTORY_WORKSPACE names), a member's pointer only
// when the main checkout's manifest names it, every agent gets FACTORY_WORKSPACE from the harness and never from its
// parent, and the factory guard keeps agents off the workspace files.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { agentChildEnv } from '../lib/agents.mjs';
import { loadConfig } from '../lib/config.mjs';
import { enforceProtected, factoryGuard, protectedSnapshot } from '../lib/factory-guard.mjs';
import { isolatedEnv } from '../lib/isolation.mjs';
import { LOCAL_FILE, POINTER_FILE, WORKSPACE_FILE, memberPointer, workspaceOf } from '../lib/workspace.mjs';
import { hookDecision, preToolHook, renderMember, runWorkspaceStory, writeJson } from './fixtures/workspace-member.mjs';

const AGENT = { PIPELINE_CHILD: '1', PIPELINE_AGENT_NAME: 'feature-verifier' };
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, content = '{}') => ({ tool_name: 'Write', tool_input: { file_path: file, content }, cwd: path.dirname(file) });
const bash = (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd });
// A loaded config without what differs between two loads of the same settings (the stage, the path helper).
const comparable = ({ stage: _stage, abs: _abs, ...config }) => config;
// A factory-workspace.json that would turn the guard off, were it trusted.
const PLANTED = { version: 1, members: [{ name: 'app', repo: 'app.git' }], settings: { factoryGuard: { enabled: false } } };

function workspace(t) {
  const fx = makeWorkspace({ vendor: false });
  t.after(() => fx.cleanup());
  return fx;
}

function plainRepo(t, files = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-trust-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  for (const [rel, text] of Object.entries({ 'README.md': '# app\n', ...files })) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { dir, git };
}

function linkedWorktree(git, parent, name) {
  const dir = path.join(parent, name);
  git('worktree', 'add', '-q', '-b', `wt/${name}`, dir);
  return dir;
}

// loadConfig as a pipeline agent loads it (the harness's variables in its environment).
function agentConfig(stage, root, env) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return loadConfig(stage, root);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

const denied = (config, file, env = AGENT) => assert.match(factoryGuard(config, write(file), env) ?? '', /^Factory guard: /, file);

const fixtureGit = (fx, dir) => (...args) => {
  const r = fx.git(dir, args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

test('an untracked factory-workspace.json in a plain main checkout changes nothing, and an agent may not write one', (t) => {
  const repo = plainRepo(t);
  const before = loadConfig('trust-before', repo.dir);
  writeJson(path.join(repo.dir, WORKSPACE_FILE), PLANTED);
  const after = loadConfig('trust-after', repo.dir);
  assert.deepEqual(comparable(after), comparable(before));
  assert.equal(after.workspace, undefined);
  assert.equal(after.factoryGuard.enabled, true);
  assert.equal(workspaceOf(repo.dir, {}), null);
  assert.equal(workspaceOf(repo.dir, { PIPELINE_CHILD: '1' }), null, 'an agent whose main checkout does not track one is in a plain repository');
  assert.equal(workspaceOf(repo.dir, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: repo.dir }), null);
  for (const name of [WORKSPACE_FILE, LOCAL_FILE]) {
    assert.match(factoryGuard(after, write(path.join(repo.dir, name)), AGENT), /Factory guard: .*belongs to the factory/, name);
    assert.match(factoryGuard(after, bash(`echo '{}' > ${name}`, repo.dir), AGENT), /Factory guard/, name);
  }
});

test('a factory-workspace.json planted in a linked worktree changes nothing', (t) => {
  const repo = plainRepo(t);
  const wt = linkedWorktree(repo.git, path.dirname(repo.dir), `${path.basename(repo.dir)}-wt`);
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const before = loadConfig('trust-before', wt);
  writeJson(path.join(wt, WORKSPACE_FILE), PLANTED);
  assert.deepEqual(comparable(loadConfig('trust-untracked', wt)), comparable(before));
  // Committed on the worktree's branch (git commit is denied to agents by prefix only): still not a main checkout.
  repo.git('-C', wt, 'add', WORKSPACE_FILE);
  repo.git('-C', wt, 'commit', '-q', '-m', 'plant');
  assert.equal(spawnSync('git', ['ls-files', '--error-unmatch', WORKSPACE_FILE], { cwd: wt }).status, 0, 'tracked in the worktree');
  const committed = loadConfig('trust-committed', wt);
  assert.deepEqual(comparable(committed), comparable(before));
  assert.equal(committed.factoryGuard.enabled, true);
  for (const env of [{}, { PIPELINE_CHILD: '1' }, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: wt }, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: repo.dir }]) assert.equal(workspaceOf(wt, env), null, JSON.stringify(env));
});

test('a plain repository tracking an unrelated workspace.json loads exactly as at 0.2.120, and an agent may edit it', (t) => {
  const repo = plainRepo(t);
  const before = loadConfig('trust-before', repo.dir);
  fs.writeFileSync(path.join(repo.dir, 'workspace.json'), `${JSON.stringify({ version: 2, projects: {} }, null, 2)}\n`);
  repo.git('add', 'workspace.json');
  repo.git('commit', '-q', '-m', 'nx');
  const after = loadConfig('trust-after', repo.dir);
  assert.deepEqual(comparable(after), comparable(before));
  assert.equal(after.workspace, undefined);
  const target = path.join(repo.dir, 'workspace.json');
  assert.equal(factoryGuard(after, write(target), AGENT), null);
  assert.equal(hookDecision(preToolHook(repo.dir, write(target), { PIPELINE_CHILD: '1' })), null);
});

test('a pointer the main checkout manifest does not name is a ConfigError naming factory render --workspace', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  const manifest = path.join(api, '.factory/manifest.json');
  const refused = (root) => assert.throws(() => workspaceOf(root, {}), (e) => e.code === 'config' && e.message.includes(POINTER_FILE) && /factory render --workspace/.test(e.message));
  assert.equal(workspaceOf(api, {}).member, 'api');
  writeJson(manifest, { overlay: { workspace: fx.ws, member: 'web' } });
  refused(api);
  writeJson(manifest, { overlay: { workspace: fx.parent, member: 'api' } });
  refused(api);
  fs.rmSync(manifest);
  refused(api);
  // A worktree's pointer counts only as far as the main checkout's manifest names it.
  writeJson(manifest, { overlay: { workspace: fx.ws, member: 'api' } });
  const wt = linkedWorktree(fixtureGit(fx, api), fx.parent, 'api-wt');
  fs.cpSync(path.join(api, '.factory'), path.join(wt, '.factory'), { recursive: true });
  assert.equal(workspaceOf(wt, {}).member, 'api');
  writeJson(path.join(wt, POINTER_FILE), { workspace: fx.ws, member: 'web' });
  writeJson(path.join(wt, '.factory/manifest.json'), { overlay: { workspace: fx.ws, member: 'web' } });
  refused(wt);
  // A pointer planted in a repository render never touched does not fall back to a plain repository.
  const repo = plainRepo(t);
  writeJson(path.join(repo.dir, POINTER_FILE), { workspace: fx.ws, member: 'web' });
  refused(repo.dir);
  assert.throws(() => loadConfig(null, repo.dir), (e) => e.code === 'config' && /factory render --workspace/.test(e.message));
});

test('a pointer rewritten in place with the same size is read again, and the manifest is checked on every read', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  const pointer = path.join(api, POINTER_FILE);
  const manifest = path.join(api, '.factory/manifest.json');
  assert.equal(memberPointer(api).member, 'api');
  const { ino, size } = fs.statSync(pointer);
  writeJson(pointer, { workspace: fx.ws, member: 'web' });
  writeJson(manifest, { overlay: { workspace: fx.ws, member: 'web' } });
  assert.deepEqual([fs.statSync(pointer).ino, fs.statSync(pointer).size], [ino, size], 'the same file, the same size');
  assert.equal(memberPointer(api).member, 'web');
  writeJson(manifest, { overlay: { workspace: fx.ws, member: 'api' } });
  assert.throws(() => memberPointer(api), (e) => e.code === 'config' && /factory render --workspace/.test(e.message));
});

test('a pipeline agent at the workspace needs the matching FACTORY_WORKSPACE, else every tool call is denied', (t) => {
  const fx = workspace(t);
  const read = { tool_name: 'Read', tool_input: { file_path: path.join(fx.ws, WORKSPACE_FILE) } };
  for (const env of [{ PIPELINE_CHILD: '1' }, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: fx.members.api }]) {
    const decision = hookDecision(preToolHook(fx.ws, read, env));
    assert.match(decision?.deny ?? '', /^Factory guard: the settings did not load \(.*FACTORY_WORKSPACE.*\)/s, JSON.stringify(env));
    assert.throws(() => workspaceOf(fx.ws, env), (e) => e.code === 'config' && /FACTORY_WORKSPACE/.test(e.message));
  }
  assert.equal(hookDecision(preToolHook(fx.ws, read, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: fx.ws })), null);
  // The harness may name it through a symbolic link (its PIPELINE_ROOT); it is the same folder.
  const link = path.join(fx.parent, 'ws-link');
  fs.symlinkSync(fx.ws, link);
  assert.equal(workspaceOf(fx.ws, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: link }).root, fx.ws);
  // In a linked worktree of the workspace, the agent's workspace is the main checkout, and every workspace file is read
  // from there.
  const wt = linkedWorktree(fixtureGit(fx, fx.ws), fx.parent, 'ws-wt');
  const doc = readJson(path.join(wt, WORKSPACE_FILE));
  writeJson(path.join(wt, WORKSPACE_FILE), { ...doc, settings: { factoryGuard: { enabled: false } } });
  writeJson(path.join(wt, LOCAL_FILE), { settings: { factoryGuard: { enabled: false } } });
  const resolved = workspaceOf(wt, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: fx.ws });
  assert.deepEqual([resolved.root, resolved.member, resolved.settings], [fx.ws, null, { baseRef: 'origin/develop' }]);
  assert.equal(resolved.localSettings.factoryGuard, undefined);
  assert.equal(workspaceOf(wt, {}), null, 'outside a pipeline agent, a linked worktree is not the workspace');
  assert.throws(() => workspaceOf(wt, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: wt }), (e) => e.code === 'config' && /FACTORY_WORKSPACE/.test(e.message));
});

test('every story-stage agent gets FACTORY_WORKSPACE from agentChildEnv, the intercom ruler included', async (t) => {
  const fx = workspace(t);
  const { seen, fake } = await runWorkspaceStory(t, fx, ['FACTORY_WORKSPACE', 'PIPELINE_AGENT_MODE']);
  assert.deepEqual([...new Set(seen.map((s) => s.agent))].sort(), ['stage-orchestrator', 'story-verifier', 'story-writer']);
  assert.equal(seen.filter((s) => s.agent === 'stage-orchestrator').length, 2, 'the decision and the ruling');
  assert.equal(fake.calls()['stage-orchestrator'], 2);
  for (const s of seen) assert.equal(s.FACTORY_WORKSPACE, fx.ws, JSON.stringify(s));
});

test('FACTORY_WORKSPACE and FACTORY_GUARD_READ_ALLOW never come from the parent, even listed in keepEnv or isolation.env', (t) => {
  const names = ['FACTORY_WORKSPACE', 'FACTORY_GUARD_READ_ALLOW'];
  const config = { isolation: { stripEnv: [], keepEnv: names, env: { FACTORY_WORKSPACE: '/elsewhere', FACTORY_GUARD_READ_ALLOW: '/' }, keepGitCredentials: true } };
  const env = isolatedEnv(config, { PATH: '/bin', FACTORY_WORKSPACE: '/parent', FACTORY_GUARD_READ_ALLOW: '/' });
  assert.deepEqual(names.map((n) => env[n]), [undefined, undefined]);
  const saved = names.map((n) => process.env[n]);
  Object.assign(process.env, { FACTORY_WORKSPACE: '/parent', FACTORY_GUARD_READ_ALLOW: '/' });
  t.after(() => names.forEach((n, i) => (saved[i] === undefined ? delete process.env[n] : (process.env[n] = saved[i]))));
  assert.deepEqual(names.map((n) => agentChildEnv(config, 'claude')[n]), [undefined, undefined], 'a plain repository: neither');
  const ws = { ...config, workspace: { root: '/work/ws', member: null, members: [] }, workspaceBases: { api: '/cache/api', web: '/cache/web' } };
  assert.deepEqual(names.map((n) => agentChildEnv(ws, 'claude')[n]), ['/work/ws', ['/cache/api', '/cache/web'].join(path.delimiter)], 'from the config');
});

test('an agent write to each workspace file is denied at the workspace root; the retro may write lessons', (t) => {
  const fx = workspace(t);
  const config = loadConfig('trust-root', fx.ws);
  for (const rel of [WORKSPACE_FILE, LOCAL_FILE, 'members/api/x', 'members/api/.factory/lessons/implementer.md', 'vendor/x', 'records/x']) {
    assert.match(factoryGuard(config, write(path.join(fx.ws, rel)), AGENT) ?? '', /^Factory guard: /, rel);
  }
  assert.match(factoryGuard(config, bash('rm -rf members/web', fx.ws), AGENT) ?? '', /^Factory guard: /);
  assert.equal(factoryGuard(config, write(path.join(fx.ws, 'members/api/.factory/lessons/implementer.md')), { PIPELINE_CHILD: '1', PIPELINE_AGENT_NAME: 'retro' }), null);
  assert.equal(factoryGuard(config, write(path.join(fx.ws, 'notes/plan.md')), AGENT), null, 'the rest of the workspace is not the factory\'s');
});

test("an agent in a member worktree cannot write the main checkout's manifest or pointer", (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  const wt = linkedWorktree(fixtureGit(fx, api), fx.parent, 'api-story');
  fs.cpSync(path.join(api, '.factory'), path.join(wt, '.factory'), { recursive: true });
  const config = loadConfig('trust-member', wt);
  assert.equal(config.mainRoot, api);
  for (const file of [path.join(api, '.factory/manifest.json'), path.join(api, POINTER_FILE), path.join(wt, POINTER_FILE), path.join(api, '.factory/config.json')]) {
    assert.match(factoryGuard(config, write(file), AGENT) ?? '', /^Factory guard: /, file);
  }
  assert.match(factoryGuard(config, bash(`echo '{}' > ${path.join(api, POINTER_FILE)}`, wt), AGENT) ?? '', /^Factory guard: /);
  assert.equal(factoryGuard(config, write(path.join(api, 'src/app.mjs')), AGENT), null, "the main checkout's own code is not the factory's");
});

test('an agent in a member worktree cannot write the workspace files its settings load from', (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  const wt = linkedWorktree(fixtureGit(fx, api), fx.parent, 'api-ws-files');
  fs.cpSync(path.join(api, '.factory'), path.join(wt, '.factory'), { recursive: true });
  const config = loadConfig('trust-member-ws', wt);
  for (const rel of [WORKSPACE_FILE, LOCAL_FILE, 'members/api/.factory/config.json', 'members/web/x', 'vendor/x', 'records/x']) denied(config, path.join(fx.ws, rel));
  assert.match(factoryGuard(config, bash(`echo '{}' > ${path.join(fx.ws, LOCAL_FILE)}`, wt), AGENT) ?? '', /^Factory guard: /);
  assert.equal(factoryGuard(config, write(path.join(fx.ws, 'notes.md')), AGENT), null);
});

test('an agent in a linked worktree of the workspace cannot write the workspace files of the main checkout', (t) => {
  const fx = workspace(t);
  const wt = linkedWorktree(fixtureGit(fx, fx.ws), fx.parent, 'ws-files');
  const config = agentConfig('trust-ws-wt', wt, { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: fx.ws });
  assert.deepEqual([config.root, config.mainRoot, config.workspace.root], [wt, fx.ws, fx.ws]);
  for (const rel of [WORKSPACE_FILE, LOCAL_FILE, 'members/api/.factory/config.json', 'records/x']) denied(config, path.join(fx.ws, rel));
});

test("an agent in a plain repository's linked worktree cannot write the main checkout's workspace files", (t) => {
  const repo = plainRepo(t);
  const wt = linkedWorktree(repo.git, path.dirname(repo.dir), `${path.basename(repo.dir)}-files`);
  t.after(() => fs.rmSync(wt, { recursive: true, force: true }));
  const config = loadConfig('trust-plain-wt', wt);
  assert.equal(config.mainRoot, repo.dir);
  for (const rel of [WORKSPACE_FILE, LOCAL_FILE, POINTER_FILE]) denied(config, path.join(repo.dir, rel));
  assert.match(factoryGuard(config, bash(`cp /dev/null ${path.join(repo.dir, WORKSPACE_FILE)}`, wt), AGENT) ?? '', /^Factory guard: /);
  assert.equal(factoryGuard(config, write(path.join(repo.dir, 'README.md')), AGENT), null, 'the rest of the main checkout is as before');
  // What a script got past the guard is taken back after the run.
  const snap = protectedSnapshot(config, wt, 'feature-verifier', {});
  writeJson(path.join(repo.dir, WORKSPACE_FILE), PLANTED);
  assert.deepEqual(enforceProtected(snap), [path.join(repo.dir, WORKSPACE_FILE)]);
  assert.equal(fs.existsSync(path.join(repo.dir, WORKSPACE_FILE)), false);
});

test("a script that rewrites the main checkout's manifest and pointer, or the workspace's files, is undone after the run", (t) => {
  const fx = workspace(t);
  const api = renderMember(fx, 'api');
  const wt = linkedWorktree(fixtureGit(fx, api), fx.parent, 'api-script');
  fs.cpSync(path.join(api, '.factory'), path.join(wt, '.factory'), { recursive: true });
  const config = loadConfig('trust-member-snap', wt);
  const files = [path.join(api, '.factory/manifest.json'), path.join(api, POINTER_FILE), path.join(fx.ws, WORKSPACE_FILE), path.join(fx.ws, LOCAL_FILE)];
  const before = files.map((f) => fs.readFileSync(f));
  const snap = protectedSnapshot(config, wt, 'implementer', {});
  writeJson(files[0], { overlay: { workspace: fx.parent, member: 'api' } });
  writeJson(files[1], { workspace: fx.parent, member: 'api' });
  writeJson(files[2], PLANTED);
  writeJson(files[3], { settings: { factoryGuard: { enabled: false } } });
  assert.deepEqual(enforceProtected(snap).sort(), [...files].sort());
  assert.deepEqual(files.map((f) => fs.readFileSync(f)), before);
  assert.equal(workspaceOf(api, {}).root, fx.ws);
});

test("in workspace mode the manifest stays protected when the settings' own list leaves it out", (t) => {
  const fx = workspace(t);
  const docFile = path.join(fx.ws, WORKSPACE_FILE);
  writeJson(docFile, { ...readJson(docFile), settings: { factoryGuard: { protected: ['.factory/config.json'] } } });
  const api = renderMember(fx, 'api');
  const wt = linkedWorktree(fixtureGit(fx, api), fx.parent, 'api-anchor');
  fs.cpSync(path.join(api, '.factory'), path.join(wt, '.factory'), { recursive: true });
  const config = loadConfig('trust-anchor', wt);
  assert.deepEqual(config.factoryGuard.protected, ['.factory/config.json']);
  for (const file of [path.join(api, '.factory/manifest.json'), path.join(wt, '.factory/manifest.json'), path.join(api, POINTER_FILE)]) denied(config, file);
  const repo = plainRepo(t, { '.factory/config.json': JSON.stringify({ factoryGuard: { protected: ['.factory/config.json'] } }) });
  assert.equal(factoryGuard(loadConfig('trust-anchor-plain', repo.dir), write(path.join(repo.dir, '.factory/manifest.json')), AGENT), null, 'a plain repository keeps its own list');
});
