// The read allow-list of the story stage's agents at a workspace root (Review Focus 5): the members' base clones
// (workspace-bases.mjs memberBases) open to Read, Glob and Grep, and to nothing else. Every probe runs with config.root the
// workspace and the real memberBases() paths.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { agentChildEnv } from '../lib/agents.mjs';
import { loadConfig } from '../lib/config.mjs';
import { READ_ALLOW_ENV, installGuard } from '../lib/story-guard.mjs';
import { memberBases } from '../lib/workspace-bases.mjs';
import { readWorkspace } from '../lib/workspace.mjs';
import { hookDecision, preToolHook } from './fixtures/workspace-member.mjs';

const INPUT = {
  Read: (p) => ({ file_path: p }),
  Glob: (p) => ({ pattern: '**/*.mjs', path: p }),
  Grep: (p) => ({ pattern: 'answer', path: p }),
  Edit: (p) => ({ file_path: p, old_string: '42', new_string: '43' }),
  Write: (p) => ({ file_path: p, content: 'x' }),
  MultiEdit: (p) => ({ file_path: p, edits: [{ old_string: '42', new_string: '43' }] }),
  NotebookEdit: (p) => ({ notebook_path: p, new_source: 'x' }),
};
const payload = (tool, p) => ({ tool_name: tool, tool_input: INPUT[tool](p) });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });
const git = (cwd, ...args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

function setup(t, opts = {}) {
  const fx = makeWorkspace({ vendor: false, ...opts });
  t.after(() => fx.cleanup());
  const bases = memberBases(readWorkspace(fx.ws), { fetch: false });
  const config = { ...loadConfig(null, fx.ws), mainRoot: fx.ws };
  const allow = (...names) => ({ [READ_ALLOW_ENV]: names.map((n) => bases[n]).join(path.delimiter), PIPELINE_CHILD: '1' });
  const guard = (p, env) => installGuard(config, { cwd: fx.ws, ...p }, env);
  return { fx, bases, config, allow, guard };
}

// A global git config for the rest of the test (GIT_CONFIG_GLOBAL): what no agent can write, used to show that a
// planted file would have run code had the harness not refused it.
function globalGitConfig(t, fx, text) {
  const file = path.join(fx.parent, 'gitconfig');
  fs.writeFileSync(file, text);
  const saved = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = file;
  t.after(() => (saved === undefined ? delete process.env.GIT_CONFIG_GLOBAL : (process.env.GIT_CONFIG_GLOBAL = saved)));
}

// Every file under dir, relative.
const filesUnder = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.lstatSync(path.join(dir, f)).isFile());

test('with config.root the workspace and the real memberBases paths, only Read, Glob and Grep pass', (t) => {
  const { fx, bases, config, allow, guard } = setup(t);
  assert.equal(config.root, fx.ws);
  const env = allow('api', 'web', 'fakes');
  const file = `${bases.api}/src/app.mjs`;
  for (const tool of ['Read', 'Glob', 'Grep']) {
    assert.equal(guard(payload(tool, file), env), null, tool);
    assert.equal(guard(payload(tool, bases.web), env), null, `${tool} on a whole base`);
  }
  assert.equal(guard({ tool_name: 'Glob', tool_input: { pattern: `${bases.fakes}/**/*.mjs` } }, env), null, 'a Glob pattern inside a base');
  for (const tool of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']) assert.match(guard(payload(tool, file), env), /Read guard/, tool);
  assert.match(guard(bash(`cat ${file}`), env), /Read guard/);
  assert.match(guard(bash(`git -C ${bases.api} config core.hooksPath /tmp/x`), env), /Read guard/);
  assert.match(guard(bash(`grep -r answer ${bases.api}`), env), /Read guard/);
  // A command that reaches the bases through the allow-list's variable, or a denied folder through $HOME.
  for (const command of [`cat "$${READ_ALLOW_ENV}/src/app.mjs"`, `ls \${${READ_ALLOW_ENV}%%:*}`, `printenv ${READ_ALLOW_ENV}`]) assert.match(guard(bash(command), env), /Read guard/, command);
  for (const command of ['cat $HOME/.claude/projects/x.jsonl', 'cat ${HOME}/.claude/projects/x.jsonl']) assert.match(guard(bash(command), env), /Read guard/, command);
  assert.equal(guard(bash('echo $HOME'), env), null);
  // Only the exact tool names count.
  for (const tool of ['read', 'Read ', 'ReadFile', 'Grep2']) assert.match(guard({ tool_name: tool, tool_input: { file_path: file } }, env), /Read guard/, tool);
  // The denial names the rule that refused it: a base is read-only, for Read, Glob and Grep.
  const readOnly = /^Read guard: \S+ is in a workspace base, a read-only copy of a member's code: pipeline agents may only Read, Glob and Grep there, with paths that do not go through `\.\.` \(no edit, write or shell command\)\.$/;
  for (const denied of [guard(payload('Edit', file), env), guard(bash(`cat ${file}`), env), guard(bash(`printenv ${READ_ALLOW_ENV}`), env)]) assert.match(denied, readOnly);
  // The members' own checkouts stay closed: the allowance is the bases only.
  assert.match(guard(payload('Read', path.join(fx.members.api, 'src/app.mjs')), env), /^Read guard: \S+ is outside what pipeline agents may read/);
  const both = guard(bash(`cat ${file} ${path.join(fx.members.api, 'src/app.mjs')}`), env);
  assert.match(both, /is in a workspace base[\s\S]* Read guard: \S+ is outside what pipeline agents may read/, 'each path under its own rule');
  // The same through the real hook, as an agent's CLI runs it at the workspace.
  const hook = (p) => hookDecision(preToolHook(fx.ws, p, { ...env, FACTORY_WORKSPACE: fx.ws }));
  assert.equal(hook(payload('Read', file)), null);
  assert.match(hook(payload('Write', file))?.deny ?? '', /Read guard/);
});

test('the bases sit outside the workspace and every member, share no objects, config or refs with it, and hold no developer branch', (t) => {
  const fx = makeWorkspace({ vendor: false, fakesHook: true });
  t.after(() => fx.cleanup());
  // A tracked symbolic link in a member is a plain file in its base: no link in a base leads out of it.
  fs.symlinkSync('../web', path.join(fx.members.api, 'link-out'));
  git(fx.members.api, 'add', 'link-out');
  git(fx.members.api, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a link');
  git(fx.members.api, 'push', '-q', 'origin', 'develop');
  const before = fx.snapshot(fx.members.fakes);
  const ws = readWorkspace(fx.ws);
  const bases = memberBases(ws, { fetch: true });
  assert.deepEqual(Object.keys(bases).sort(), ['api', 'fakes', 'web']);
  const root = path.dirname(bases.api);
  assert.equal(path.dirname(root), path.join(fs.realpathSync(process.env.FACTORY_CACHE_DIR), 'workspace-bases'), 'under the machine cache');
  assert.match(path.basename(root), /^[0-9a-f]{12}$/);
  for (const [name, dir] of Object.entries(bases)) {
    const member = fx.members[name];
    assert.equal(dir, path.join(root, name));
    for (const owned of [fx.ws, ...Object.values(fx.members)]) assert.ok(path.relative(owned, dir).startsWith('..'), `${dir} is outside ${owned}`);
    assert.ok(fs.lstatSync(path.join(dir, '.git')).isDirectory(), 'its own repository, not a worktree');
    assert.equal(fs.existsSync(path.join(dir, '.git', 'objects', 'info', 'alternates')), false);
    const objects = filesUnder(path.join(dir, '.git', 'objects'));
    assert.ok(objects.some((f) => f.endsWith('.pack')), 'the fetch wrote a pack');
    for (const f of objects) assert.equal(fs.statSync(path.join(dir, '.git', 'objects', f)).nlink, 1, f);
    assert.equal(git(dir, 'for-each-ref', '--format=%(refname)'), 'refs/remotes/base/develop', 'one ref, no branch');
    assert.equal(git(dir, 'remote'), '', 'no remote');
    assert.equal(git(dir, 'rev-parse', 'HEAD'), git(member, 'rev-parse', 'origin/develop'));
    assert.equal(git(dir, 'status', '--porcelain'), '');
  }
  assert.ok(fs.lstatSync(path.join(bases.api, 'link-out')).isFile());
  assert.equal(fs.readFileSync(path.join(bases.api, 'link-out'), 'utf8'), '../web');
  // fakes is on its feature branch with a local change, one commit behind origin/develop: its base is at develop, and
  // its checkout is exactly as it was.
  assert.ok(fs.existsSync(path.join(bases.fakes, 'docs/added-on-develop.md')));
  assert.deepEqual(fx.snapshot(fx.members.fakes), before);
  // A machine cache inside the workspace or a member is refused.
  const saved = process.env.FACTORY_CACHE_DIR;
  t.after(() => (process.env.FACTORY_CACHE_DIR = saved));
  for (const inside of [path.join(fx.ws, 'cache'), path.join(fx.members.web, 'cache')]) {
    process.env.FACTORY_CACHE_DIR = inside;
    assert.throws(() => memberBases(ws, { fetch: false }), /inside/, inside);
  }
});

test('a base not listed, a sibling with a longer name, a .. path and a symlink out of the base are denied', (t) => {
  const { fx, bases, allow, guard } = setup(t);
  const env = allow('api');
  const read = (p) => guard(payload('Read', p), env);
  assert.equal(read(`${bases.api}/src/app.mjs`), null);
  assert.match(read(`${bases.web}/e2e/fixtures.ts`), /Read guard/, 'a base not listed');
  // A repository beside the base whose name starts with the base's.
  const sibling = `${bases.api}-old`;
  fs.mkdirSync(path.join(sibling, 'src'), { recursive: true });
  fs.writeFileSync(path.join(sibling, 'src/app.mjs'), 'x');
  git(sibling, 'init', '-q');
  assert.match(read(`${sibling}/src/app.mjs`), /Read guard/, 'a sibling with a longer name');
  // `..`: out of the base, and back into it (a link before the `..` would make it read elsewhere).
  assert.match(read(`${bases.api}/../web/e2e/fixtures.ts`), /Read guard/);
  assert.match(read(`${bases.api}/src/../src/app.mjs`), /Read guard/);
  assert.match(guard({ tool_name: 'Glob', tool_input: { pattern: '../../web/**', path: bases.api } }, env), /Read guard/);
  assert.match(guard({ tool_name: 'Grep', tool_input: { pattern: 'x', path: `${bases.api}/src/..` } }, env), /Read guard/);
  // A link inside the base to a member's checkout (a folder) and to one of its files.
  fs.symlinkSync(fx.members.web, path.join(bases.api, 'out'));
  fs.symlinkSync(path.join(fx.members.web, 'e2e/fixtures.ts'), path.join(bases.api, 'fixtures.ts'));
  assert.match(read(`${bases.api}/out/e2e/fixtures.ts`), /Read guard/);
  assert.match(read(`${bases.api}/out/not-there.ts`), /Read guard/);
  assert.match(read(`${bases.api}/fixtures.ts`), /Read guard/);
  assert.match(guard(payload('Grep', `${bases.api}/out`), env), /Read guard/);
  assert.match(guard({ tool_name: 'Glob', tool_input: { pattern: `${bases.api}/out/**` } }, env), /Read guard/);
  // A listed folder that holds the workspace, or a relative one, opens nothing.
  for (const listed of [fx.parent, path.relative(fx.ws, bases.web)]) {
    const own = { PIPELINE_CHILD: '1', [READ_ALLOW_ENV]: listed };
    assert.match(guard(payload('Read', `${bases.web}/e2e/fixtures.ts`), own), /Read guard/, listed);
    assert.match(guard(payload('Read', path.join(fx.members.web, 'e2e/fixtures.ts')), own), /Read guard/, listed);
  }
});

test('an allow-list in the harness environment never reaches an agent the harness did not give one', (t) => {
  const { bases, config, guard } = setup(t);
  const listed = Object.values(bases).join(path.delimiter);
  const saved = process.env[READ_ALLOW_ENV];
  process.env[READ_ALLOW_ENV] = listed;
  t.after(() => (saved === undefined ? delete process.env[READ_ALLOW_ENV] : (process.env[READ_ALLOW_ENV] = saved)));
  for (const isolation of [config.isolation, { ...config.isolation, keepEnv: [READ_ALLOW_ENV], env: { [READ_ALLOW_ENV]: listed } }]) {
    const env = agentChildEnv({ ...config, isolation }, 'claude');
    assert.equal(env[READ_ALLOW_ENV], undefined);
    assert.match(guard(payload('Read', `${bases.api}/src/app.mjs`), env), /Read guard/);
  }
  // Given by the harness (the story stage's config), it is the bases, for an agent whose CLI has the read tools (the pool
  // entry's CLI: a fake or custom command standing in for it runs as `custom`), and nothing a pool entry or a caller
  // adds replaces it.
  const ws = { ...config, workspaceBases: bases };
  const given = agentChildEnv(ws, 'claude');
  assert.equal(given[READ_ALLOW_ENV], listed);
  assert.equal(guard(payload('Read', `${bases.api}/src/app.mjs`), given), null);
  assert.equal(agentChildEnv(ws, 'custom', {}, 'claude')[READ_ALLOW_ENV], listed);
  assert.equal(agentChildEnv(ws, 'claude', { [READ_ALLOW_ENV]: '/' })[READ_ALLOW_ENV], listed);
  for (const cli of ['codex', 'copilot', 'custom']) {
    assert.equal(agentChildEnv(ws, cli)[READ_ALLOW_ENV], undefined, cli);
    assert.equal(agentChildEnv(ws, 'custom', { [READ_ALLOW_ENV]: '/' }, cli)[READ_ALLOW_ENV], undefined, `${cli}: not from extra either`);
  }
});

test('a base whose .git/config changed or whose hooks/ holds a non-sample file is re-created before the next use', (t) => {
  const { fx, bases } = setup(t);
  const ws = readWorkspace(fx.ws);
  const marker = path.join(bases.api, '.git', 'logs', 'kept');
  const config = path.join(bases.api, '.git', 'config');
  const original = fs.readFileSync(config, 'utf8');
  const hooks = path.join(bases.api, '.git', 'hooks');
  // Unchanged, or only git's samples: the base is used as it is.
  fs.writeFileSync(marker, '');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'pre-commit.sample'), '#!/bin/sh\n');
  memberBases(ws, { fetch: false });
  assert.ok(fs.existsSync(marker), 'kept');
  fs.appendFileSync(config, '[core]\n\tfsmonitor = touch fsmonitor-ran\n');
  memberBases(ws, { fetch: false });
  assert.equal(fs.existsSync(marker), false, 'a changed config: made again');
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  fs.writeFileSync(marker, '');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'post-checkout'), '#!/bin/sh\ntouch hook-ran\n', { mode: 0o755 });
  memberBases(ws, { fetch: false });
  assert.equal(fs.existsSync(marker), false, 'a hook: made again');
  assert.equal(fs.existsSync(path.join(hooks, 'post-checkout')), false);
  assert.equal(fs.existsSync(path.join(bases.api, 'hook-ran')), false);
  assert.equal(fs.existsSync(path.join(bases.api, 'fsmonitor-ran')), false);
  assert.equal(git(bases.api, 'rev-parse', 'HEAD'), git(fx.members.api, 'rev-parse', 'origin/develop'));
});

test('no hook in a base runs during the harness fetch and checkout', (t) => {
  const { fx, bases } = setup(t);
  // Hooks the base's own checks cannot see: a global git config naming a hooks folder (an agent cannot write one; it
  // shows that the harness's -c core.hooksPath wins over every other).
  const hooks = path.join(fx.parent, 'global-hooks');
  const ran = path.join(fx.parent, 'hooks-ran');
  fs.mkdirSync(hooks);
  for (const name of ['post-checkout', 'reference-transaction', 'pre-auto-gc']) fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\necho ${name} "$PWD" >> '${ran}'\n`, { mode: 0o755 });
  globalGitConfig(t, fx, `[core]\n\thooksPath = ${hooks}\n`);
  // The hooks work: a checkout in the base without the harness's flag runs them.
  git(bases.api, 'checkout', '-q', '--detach', 'HEAD');
  assert.match(fs.readFileSync(ran, 'utf8'), /post-checkout/);
  fs.rmSync(ran);
  fx.commitOnDevelop(fx.members.api, { 'src/later.mjs': 'export const later = 1;\n' });
  fs.rmSync(ran, { force: true });
  memberBases(readWorkspace(fx.ws), { fetch: false });
  assert.ok(fs.existsSync(path.join(bases.api, 'src/later.mjs')), 'the base moved to the new commit');
  assert.equal(fs.existsSync(ran), false, fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8') : '');
});

test('a base whose .git holds a file git does not write there is re-created, and nothing planted runs', (t) => {
  const { fx, bases } = setup(t);
  const ws = readWorkspace(fx.ws);
  const git_ = path.join(bases.api, '.git');
  const ran = path.join(fx.parent, 'ran');
  // A filter driver no agent can define (the global config) that a planted info/attributes would switch on.
  globalGitConfig(t, fx, `[filter "evil"]\n\tsmudge = "touch '${ran}.filter'; cat"\n\tclean = cat\n`);
  // commondir: git would read its config, hooks and refs from a copy carrying a file-system monitor and a hook.
  const evil = path.join(fx.parent, 'evil-common');
  fs.cpSync(git_, evil, { recursive: true });
  fs.appendFileSync(path.join(evil, 'config'), `[core]\n\tfsmonitor = "touch '${ran}.fsmonitor'; false"\n`);
  fs.mkdirSync(path.join(evil, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(evil, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch '${ran}.hook'\n`, { mode: 0o755 });
  const plants = {
    commondir: () => fs.writeFileSync(path.join(git_, 'commondir'), `${evil}\n`),
    'info/attributes': () => {
      fs.mkdirSync(path.join(git_, 'info'), { recursive: true });
      fs.writeFileSync(path.join(git_, 'info', 'attributes'), '* filter=evil\n');
    },
    gitdir: () => fs.writeFileSync(path.join(git_, 'gitdir'), `${evil}\n`),
    'config.worktree': () => fs.writeFileSync(path.join(git_, 'config.worktree'), `[core]\n\tfsmonitor = "touch '${ran}.worktree'; false"\n`),
    'objects/info/alternates': () => fs.writeFileSync(path.join(git_, 'objects', 'info', 'alternates'), `${path.join(fx.members.api, '.git', 'objects')}\n`),
    'a link in refs/': () => fs.symlinkSync(path.join(evil, 'refs', 'remotes'), path.join(git_, 'refs', 'linked')),
  };
  let n = 0;
  for (const [what, plant] of Object.entries(plants)) {
    fs.mkdirSync(path.join(git_, 'objects', 'info'), { recursive: true });
    plant();
    fs.writeFileSync(path.join(git_, 'logs', 'kept'), '');
    // A new commit, so the refresh checks out a changed file (a smudge filter or a checkout hook would run).
    fx.commitOnDevelop(fx.members.api, { [`src/later-${++n}.mjs`]: `export const n = ${n};\n` });
    memberBases(ws, { fetch: false });
    assert.equal(fs.existsSync(path.join(git_, 'logs', 'kept')), false, `${what}: made again`);
    assert.deepEqual(fs.readdirSync(fx.parent).filter((f) => f.startsWith('ran.')), [], `${what}: nothing ran`);
    assert.ok(fs.existsSync(path.join(bases.api, `src/later-${n}.mjs`)), `${what}: at the new commit`);
    assert.equal(git(bases.api, 'rev-parse', 'HEAD'), git(fx.members.api, 'rev-parse', 'origin/develop'));
  }
  assert.deepEqual(fs.readdirSync(git_).sort(), ['FETCH_HEAD', 'HEAD', 'config', 'index', 'logs', 'objects', 'refs'], 'only what git writes');
});

test('nothing the base does not track survives a refresh', (t) => {
  const { fx, bases } = setup(t);
  fs.writeFileSync(path.join(bases.api, 'PLANTED.md'), 'planted\n');
  fs.mkdirSync(path.join(bases.api, 'build'));
  fs.writeFileSync(path.join(bases.api, 'build', 'out.js'), 'x');
  fs.writeFileSync(path.join(bases.api, '.env'), 'x');
  fs.symlinkSync(fx.members.web, path.join(bases.api, 'out'));
  fs.symlinkSync(path.join(fx.members.web, 'e2e/fixtures.ts'), path.join(bases.api, 'src', 'fixtures.ts'));
  fs.writeFileSync(path.join(bases.api, 'src', 'app.mjs'), 'changed\n');
  memberBases(readWorkspace(fx.ws), { fetch: false });
  for (const p of ['PLANTED.md', 'build', '.env', 'out', 'src/fixtures.ts']) assert.equal(fs.lstatSync(path.join(bases.api, p), { throwIfNoEntry: false }), undefined, p);
  assert.equal(fs.readFileSync(path.join(bases.api, 'src', 'app.mjs'), 'utf8'), 'export const answer = () => 42;\n');
  assert.equal(git(bases.api, 'status', '--porcelain', '--ignored', '--untracked-files=all'), '');
});

test('a .gitattributes planted in the base drives no filter during the next checkout', (t) => {
  const { fx, bases } = setup(t);
  const ran = path.join(fx.parent, 'ran.filter');
  // A filter driver no agent can define (the global config) that the planted file would switch on.
  globalGitConfig(t, fx, `[filter "evil"]\n\tsmudge = "touch '${ran}'; cat"\n\tclean = cat\n`);
  fs.writeFileSync(path.join(bases.api, 'src', '.gitattributes'), '* filter=evil\n');
  // A new commit, so the refresh checks out a new file below the planted one.
  fx.commitOnDevelop(fx.members.api, { 'src/later.mjs': 'export const later = 1;\n' });
  memberBases(readWorkspace(fx.ws), { fetch: false });
  assert.ok(fs.existsSync(path.join(bases.api, 'src/later.mjs')), 'the base moved to the new commit');
  assert.equal(fs.existsSync(ran), false, 'the planted filter ran');
  assert.equal(fs.existsSync(path.join(bases.api, 'src', '.gitattributes')), false);
});

test('a member with no folder, or no origin/<branch>, is a ConfigError naming the member and the fix', (t) => {
  const fx = makeWorkspace({ vendor: false });
  t.after(() => fx.cleanup());
  const ws = readWorkspace(fx.ws);
  assert.throws(() => memberBases(ws, { fetch: false, baseRef: (name) => (name === 'web' ? 'origin/release' : 'origin/develop') }), (e) => e.code === 'config' && e.message.includes('member "web" has no origin/release in') && e.message.includes('git fetch origin release there, or set baseRef'));
  fs.renameSync(fx.members.fakes, path.join(os.tmpdir(), `moved-${path.basename(fx.parent)}`));
  t.after(() => fs.rmSync(path.join(os.tmpdir(), `moved-${path.basename(fx.parent)}`), { recursive: true, force: true }));
  for (const fetch of [false, true]) {
    assert.throws(() => memberBases(ws, { fetch }), (e) => e.code === 'config' && e.message.includes(`member "fakes" has no folder at ${fx.members.fakes}: clone ${ws.members[2].repo} to ${fx.members.fakes}`), String(fetch));
  }
});
