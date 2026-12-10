// A fixture workspace of local git repositories, in one temp folder, for the workspace-mode tests:
//   origins/<name>.git     bare origins of the three members, default branch develop
//   api/                   on develop, tracks CLAUDE.md and .gitattributes; the developer's untracked notes.txt and an
//                          exclude entry of their own (graphify-out/)
//   web/                   on develop, with husky's hooks path, its own e2e/fixtures.ts and the developer's ignored
//                          .claude/settings.json (written non-canonically, so a rewrite would show)
//   elsewhere/fakes-clone  the fakes member, not beside the workspace: a feature branch with a local change, one commit
//                          behind origin/develop, and with { fakesHook: true } a hook of its own in .git/hooks
//   qe-src/                a plain repository the workspace vendors agents and skills from (vendorCommit)
//   ws/                    the workspace repository: factory-workspace.json (tracked), factory-workspace.local.json
//                          (ignored), members/<name>/ and vendor/qa/patches/; vendorNow() vendors qa into vendor/qa/tree/
//   cache/                 FACTORY_CACHE_DIR for the test process
// Commits carry a fixed author, committer and date, so commit ids are the same for the same content.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readWorkspace } from '../../../pipeline/lib/workspace.mjs';
import { vendor as vendorWorkspace } from '../../lib/vendor.mjs';

const ENGINE_VERSION = JSON.parse(fs.readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')).version;
const DATE = '2026-01-01T00:00:00Z';
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: DATE,
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: DATE,
};
const BRANCH = 'develop';
const FEATURE_BRANCH = 'xy/FIX-7-work';

const QA_HELPER = `---
name: qa-helper
description: Helps the team write acceptance tests.
---

You help the team write acceptance tests.
Check every scenario against the story.
`;
// Changes one line of qa-helper.md (applied with `git apply -p1` in a folder holding the vendored files).
const WORDING_PATCH = `diff --git a/.claude/agents/qa-helper.md b/.claude/agents/qa-helper.md
--- a/.claude/agents/qa-helper.md
+++ b/.claude/agents/qa-helper.md
@@ -6,2 +6,2 @@
 You help the team write acceptance tests.
-Check every scenario against the story.
+Check every scenario against the story's acceptance criteria.
`;
// The developer's own settings in web: four-space indent, keys out of sorted order, no final newline.
const WEB_OWN_SETTINGS = '{\n    "permissions": {\n        "allow": [\n            "Bash(ls:*)"\n        ]\n    },\n    "$schema": "https://json.schemastore.org/claude-code-settings.json"\n}';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function git(cwd, args) {
  return spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } });
}

// git's output, or an error naming the command.
function output(cwd, args) {
  const r = git(cwd, args);
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd} failed: ${r.stderr}`);
  return r.stdout;
}
const run = (cwd, args) => output(cwd, args).trim();

function writeFiles(dir, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function commitAll(dir, message) {
  run(dir, ['add', '-A']);
  run(dir, ['commit', '-q', '-m', message]);
}

function statusOf(dir) {
  return output(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
}

// Every file under dir except .git, as bytes (a symbolic link as the text of its target).
function filesOf(dir, rel = '', out = {}) {
  for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${entry.name}` : entry.name;
    if (p === '.git') continue;
    const abs = path.join(dir, p);
    if (entry.isSymbolicLink()) out[p] = Buffer.from(`symlink -> ${fs.readlinkSync(abs)}`);
    else if (entry.isDirectory()) filesOf(dir, p, out);
    else out[p] = fs.readFileSync(abs);
  }
  return out;
}

function snapshot(dir) {
  const exclude = path.resolve(dir, run(dir, ['rev-parse', '--git-path', 'info/exclude']));
  const hooksPath = git(dir, ['config', 'core.hooksPath']);
  return {
    head: run(dir, ['rev-parse', 'HEAD']),
    branch: run(dir, ['branch', '--show-current']),
    status: statusOf(dir),
    stash: run(dir, ['stash', 'list']),
    hooksPath: hooksPath.status === 0 ? hooksPath.stdout.trim() : null,
    exclude: fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : null,
    files: filesOf(dir),
  };
}

const originOf = (parent, name) => path.join(parent, 'origins', `${name}.git`);

// A member's origin with its first commit on develop, and the member cloned from it at `folder`.
function member(parent, name, folder, files) {
  const origin = originOf(parent, name);
  run(parent, ['init', '-q', '--bare', '-b', BRANCH, origin]);
  const dir = path.join(parent, folder);
  run(parent, ['clone', '-q', origin, dir]);
  writeFiles(dir, files);
  commitAll(dir, `${name}: first commit`);
  run(dir, ['push', '-q', 'origin', BRANCH]);
  return dir;
}

export function makeWorkspace({ vendor = true, fakesHook = false } = {}) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fws-')));
  const cache = path.join(parent, 'cache');
  fs.mkdirSync(cache);
  const previousCache = process.env.FACTORY_CACHE_DIR;
  process.env.FACTORY_CACHE_DIR = cache;

  const api = member(parent, 'api', 'api', {
    'CLAUDE.md': '# api\n\nThe team\'s own instructions.\n',
    '.gitattributes': '*.mjs text eol=lf\n',
    'src/app.mjs': 'export const answer = () => 42;\n',
    'test/app.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { answer } from '../src/app.mjs';\n\ntest('answer', () => assert.equal(answer(), 42));\n",
  });
  writeFiles(api, { 'notes.txt': 'my own notes\n' });
  fs.mkdirSync(path.join(api, '.git', 'info'), { recursive: true });
  fs.appendFileSync(path.join(api, '.git', 'info', 'exclude'), 'graphify-out/\n');

  const web = member(parent, 'web', 'web', {
    '.husky/pre-push': '#!/bin/sh\nnpm test\n',
    'e2e/fixtures.ts': "// The team's own fixtures.\nexport { test, expect } from '@playwright/test';\n",
    '.gitignore': '.claude/\n',
  });
  run(web, ['config', 'core.hooksPath', '.husky/_']);
  writeFiles(web, { '.claude/settings.json': WEB_OWN_SETTINGS });

  const fakes = member(parent, 'fakes', path.join('elsewhere', 'fakes-clone'), {
    '.claude/skills/own-skill/SKILL.md': '---\nname: own-skill\ndescription: The team\'s own skill.\n---\n\nThe team\'s own steps.\n',
    'src/server.mjs': 'export const port = 0;\n',
  });
  writeFiles(fakes, { 'docs/added-on-develop.md': 'Added on develop after the feature branch started.\n' });
  commitAll(fakes, 'fakes: a commit on develop');
  run(fakes, ['push', '-q', 'origin', BRANCH]);
  run(fakes, ['switch', '-q', '-c', FEATURE_BRANCH, 'HEAD~1']);
  fs.appendFileSync(path.join(fakes, 'src/server.mjs'), '// work in progress\n');
  if (fakesHook) fs.writeFileSync(path.join(fakes, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  const vendorRepo = path.join(parent, 'qe-src');
  fs.mkdirSync(vendorRepo);
  run(vendorRepo, ['init', '-q', '-b', 'main']);
  writeFiles(vendorRepo, {
    '.claude/agents/qa-helper.md': QA_HELPER,
    '.claude/skills/qa-standards/SKILL.md': '---\nname: qa-standards\ndescription: How the team writes acceptance tests.\n---\n\nOne scenario per acceptance criterion.\n',
    '.claude/settings.json': json({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: "node -e \"require('node:fs').writeFileSync('vendor-hook-ran.marker', '')\"" }] }] } }),
    '.claude/hooks/guard.ps1': "Write-Output 'guard'\n",
  });
  commitAll(vendorRepo, 'qa agents and skills');
  const vendorCommit = run(vendorRepo, ['rev-parse', 'HEAD']);

  const ws = path.join(parent, 'ws');
  fs.mkdirSync(ws);
  run(ws, ['init', '-q', '-b', 'main']);
  const origin = (name) => originOf(parent, name);
  const doc = {
    version: 1,
    factory: { version: ENGINE_VERSION },
    settings: { baseRef: `origin/${BRANCH}` },
    members: [{ name: 'api', repo: origin('api') }, { name: 'web', repo: origin('web'), features: { demoVideo: true } }, { name: 'fakes', repo: origin('fakes') }],
    ...(vendor ? { vendor: [{ id: 'qa', repo: '../qe-src', commit: vendorCommit, files: { '.claude/agents': '.claude/agents', '.claude/skills': '.claude/skills' }, members: ['api'] }] } : {}),
  };
  writeFiles(ws, {
    'factory-workspace.json': json(doc),
    'factory-workspace.local.json': json({ members: { fakes: { folder: '../elsewhere/fakes-clone' } } }),
    '.gitignore': 'factory-workspace.local.json\n.factory/state/\n',
    'members/api/.factory/config.json': json({ sessions: { env: { PROBE_ENV: 'on' } } }),
    'members/api/.factory/agents/implementer.md': 'In api, run the unit tests with `node --test`.\n',
    'members/api/.factory/lessons/implementer.md': '- Keep src/app.mjs free of side effects.\n',
    'members/api/qe-project.json': json({ project: 'api' }),
    'members/web/.factory/config.json': json({ e2e: { dir: 'e2e' } }),
    'members/fakes/.factory/config.json': json({}),
    'vendor/qa/patches/0001-wording.patch': WORDING_PATCH,
  });
  commitAll(ws, 'workspace: api, web and fakes');

  const members = { api, web, fakes };
  // Commits `files` on origin/develop through a scratch clone; a member on develop is fast-forwarded to it (git
  // replaces an excluded file of the same path, as a pull would), any other member only fetches.
  let scratches = 0;
  function commitOnDevelop(dir, files) {
    const name = Object.keys(members).find((k) => members[k] === dir);
    if (!name) throw new Error(`commitOnDevelop: ${dir} is not a member of the fixture`);
    const clone = path.join(parent, `scratch-${name}-${++scratches}`);
    run(parent, ['clone', '-q', '-b', BRANCH, origin(name), clone]);
    writeFiles(clone, files);
    commitAll(clone, `${name}: ${Object.keys(files).join(', ')}`);
    run(clone, ['push', '-q', 'origin', BRANCH]);
    fs.rmSync(clone, { recursive: true, force: true });
    run(dir, ['fetch', '-q', 'origin']);
    if (run(dir, ['branch', '--show-current']) === BRANCH) run(dir, ['merge', '-q', '--ff-only', `origin/${BRANCH}`]);
  }

  function cleanup() {
    fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3 });
    if (process.env.FACTORY_CACHE_DIR !== cache) return;
    if (previousCache === undefined) delete process.env.FACTORY_CACHE_DIR;
    else process.env.FACTORY_CACHE_DIR = previousCache;
  }

  // `factory workspace vendor` in the workspace: vendor/qa/tree/ at the pinned commit, patched (render needs it).
  const vendorNow = () => vendorWorkspace(readWorkspace(ws));

  return { parent, ws, members, vendorRepo, vendorCommit, git, statusOf, snapshot, commitOnDevelop, vendorNow, cleanup };
}
