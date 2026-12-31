// The overlay in the worktrees agents run in (scripts/pipeline/lib/overlay.mjs copyOverlay): a worktree of a workspace
// member gets the member's overlay from its main checkout (no interactive settings: pipeline agents get the hooks on
// the command line), never into a path its HEAD tracks or a file changed since the last copy, plus the workspace's
// records, and neither the worktree's nor the main checkout's git status changes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderWorkspace } from '../../factory/lib/workspace-render.mjs';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { checkoutAt } from '../../pr-check/lib/context.mjs';
import { cliInvocation } from '../../pipeline/lib/agents.mjs';
import { loadConfig } from '../../pipeline/lib/config.mjs';
import { protectedList } from '../../pipeline/lib/factory-guard.mjs';
import { planArms, prepareArm } from '../../pipeline/lib/experiment.mjs';
import { addWorktree } from '../../pipeline/lib/git.mjs';
import { copyOverlay } from '../../pipeline/lib/overlay.mjs';
import { hookDecision, preToolHook } from '../../pipeline/test/fixtures/workspace-member.mjs';
import { prepareUnitWorktree } from '../lib/epic.mjs';
import { createSubtaskWorktree } from '../lib/gitops.mjs';
import { implementStory, prepareWorktree, saveRun } from '../lib/implement.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel));
const exists = (dir, rel) => fs.existsSync(path.join(dir, rel));
const writeFile = (dir, rel, text, mode) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, mode ? { mode } : undefined);
};
const paths = (list) => list.map((x) => (typeof x === 'string' ? x : x.path));
const manifestOf = (dir) => JSON.parse(read(dir, '.factory/manifest.json').toString());

// The fixture workspace, vendored and rendered (every member), removed after the test.
function rendered(t) {
  const f = makeWorkspace();
  t.after(() => f.cleanup());
  f.vendorNow();
  renderWorkspace(f.ws, INSTALL, {});
  return f;
}

// A story file outside every checkout, as `pipeline implement` hands one to prepareWorktree.
function storyFile(f, key) {
  const file = path.join(f.parent, `${key}.md`);
  fs.writeFileSync(file, `# ${key}: A story\n`);
  return file;
}

const storyWorktree = (f, key, worktree = path.join(f.parent, `api-${key}`)) => {
  const prep = prepareWorktree(loadConfig('implement', f.members.api), { key, file: storyFile(f, key), base: 'HEAD', branch: `feat/${key.toLowerCase()}`, worktree });
  assert.ok(!prep.error, prep.error);
  return worktree;
};

// Each creator of a worktree agents run in, on the api member; each returns the worktree's folder.
const CREATORS = [
  ['prepareWorktree', (f) => storyWorktree(f, 'FIX-1')],
  ['prepareUnitWorktree', (f) => {
    const worktree = path.join(f.parent, 'api-epic');
    prepareUnitWorktree(loadConfig('implement', f.members.api), { branch: 'epic/fix', worktree, base: 'HEAD' });
    return worktree;
  }],
  ['createSubtaskWorktree', (f) => createSubtaskWorktree(storyWorktree(f, 'FIX-2'), { prefix: 'feat/', key: 'FIX-2', id: 'api' }).path],
  ['prepareArm', (f) => {
    const config = loadConfig('implement', f.members.api);
    const [arm] = planArms(config, { id: 'exp-1', modes: ['epic'] });
    prepareArm(config, arm, { baseSha: f.git(f.members.api, ['rev-parse', 'HEAD']).stdout.trim(), ticketDirs: [] });
    return arm.worktree;
  }],
  ['checkoutAt', (f) => checkoutAt(loadConfig('pr-check', f.members.api), 'pr-1', f.git(f.members.api, ['rev-parse', 'HEAD']).stdout.trim())],
];

for (const [name, create] of CREATORS) {
  test(`${name}: the worktree has the overlay, no interactive settings, and stays clean`, (t) => {
    const f = rendered(t);
    const before = f.statusOf(f.members.api);
    const wt = create(f);
    assert.ok(exists(wt, '.factory/workspace'));
    assert.ok(exists(wt, '.claude/agents/qa-helper.md'));
    assert.equal(exists(wt, '.claude/settings.json'), false);
    assert.equal(f.statusOf(wt), '');
    assert.equal(f.statusOf(f.members.api), before);
    const config = loadConfig(null, wt);
    assert.equal(config.project.name, 'api');
    assert.equal(config.workspace?.member, 'api', 'the worktree loads the member settings through the copied pointer');
    assert.equal(config.sessions.env.PROBE_ENV, 'on', 'the member settings of the workspace');
  });
}

for (const at of [{ phase: 'ci-wait' }, { phase: 'pre-open', opened: true }]) test(`a run that continues after its PR opened (${at.phase}) gets the overlay as it is now, before anything runs there, and keeps its own plans`, async (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const agent = '.claude/agents/api-helper.md';
  const rendersAgent = (text) => (writeFile(f.ws, `members/api/${agent}`, text), renderWorkspace(f.ws, INSTALL, { member: 'api' }));
  rendersAgent('# The old text\n');
  const worktree = storyWorktree(f, 'FIX-1');
  f.git(worktree, ['push', '-q', 'origin', 'feat/fix-1']);
  const settings = JSON.parse(read(f.ws, 'members/api/.factory/config.json').toString());
  writeFile(f.ws, 'members/api/.factory/config.json', JSON.stringify({ ...settings, implement: { ci: { wait: { timeoutSec: 1, pollSec: 1, settleSec: 1 } } } }));
  rendersAgent('# The new text\n');
  // The run took a case out of its plan, which the workspace's copy still has.
  writeFile(f.ws, 'records/api/plans/fix-1/TC-FIX-1-02.md', 'taken out\n');
  const bin = path.join(f.parent, 'bin');
  writeFile(bin, 'gh', '#!/bin/sh\necho "no such pull request" >&2\nexit 1\n', 0o755);
  const config = loadConfig('implement', api);
  saveRun(config, 'FIX-1', { ...at, pr: 'https://github.com/acme/api/pull/7', branch: 'feat/fix-1', worktree, base: 'HEAD' });
  const { PATH } = process.env;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  try {
    await implementStory(config, { key: 'FIX-1', file: storyFile(f, 'FIX-1'), base: 'HEAD', branch: 'feat/fix-1', worktree, resume: true, pr: true });
  } finally {
    process.env.PATH = PATH;
  }
  assert.equal(read(worktree, agent).toString(), '# The new text\n');
  assert.equal(exists(worktree, '.factory/plans/fix-1/TC-FIX-1-02.md'), false);
  assert.equal(f.statusOf(worktree), '');
});

test('a plain repository: copyOverlay changes nothing', (t) => {
  const f = makeWorkspace({ vendor: false });
  t.after(() => f.cleanup());
  const wt = path.join(f.parent, 'qe-wt');
  addWorktree(f.vendorRepo, ['-q', '--detach', wt, 'HEAD']);
  assert.deepEqual(copyOverlay(f.vendorRepo, wt), { copied: [], refreshed: [], removed: [], skipped: [] });
  assert.equal(exists(wt, '.factory'), false);
});

test('a path the worktree HEAD tracks is never overwritten', (t) => {
  const f = makeWorkspace({ vendor: false });
  t.after(() => f.cleanup());
  // fakes' main checkout is on a feature branch that does not have docs/added-on-develop.md; origin/develop tracks it.
  writeFile(f.ws, 'members/fakes/docs/added-on-develop.md', 'The overlay\'s own version.\n');
  renderWorkspace(f.ws, INSTALL, { member: 'fakes' });
  const fakes = f.members.fakes;
  assert.equal(read(fakes, 'docs/added-on-develop.md').toString(), 'The overlay\'s own version.\n', 'render wrote it in the main checkout');
  const wt = path.join(f.parent, 'fakes-develop');
  addWorktree(fakes, ['-q', '--detach', wt, 'origin/develop']);
  const lines = [];
  const result = copyOverlay(fakes, wt, { log: (line) => lines.push(line) });
  const skipped = result.skipped.find((s) => s.path === 'docs/added-on-develop.md');
  assert.match(skipped?.why ?? '', /tracked/);
  assert.equal(read(wt, 'docs/added-on-develop.md').toString(), 'Added on develop after the feature branch started.\n');
  assert.ok(lines.some((l) => l.includes('docs/added-on-develop.md')), 'the skip is logged');
  assert.ok(exists(wt, '.factory/workspace'));
  assert.equal(f.statusOf(wt), '');
  // The team's file is not the factory's in the worktree: its manifest leaves it out, so the guard lets agents edit it.
  assert.equal('docs/added-on-develop.md' in manifestOf(wt).files, false);
  assert.ok('docs/added-on-develop.md' in manifestOf(fakes).files);
  const protectedPaths = protectedList(loadConfig(null, wt));
  assert.equal(protectedPaths.includes('docs/added-on-develop.md'), false);
  assert.ok(protectedPaths.includes('.factory/config.json'), 'the overlay\'s own files stay protected');
});

test('a path a merge brings in tracked, in a reused story worktree, leaves the overlay and the guard', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const wt = storyWorktree(f, 'FIX-1');
  assert.ok('qe-project.json' in manifestOf(wt).files);
  // The team commits the overlay's qe-project.json on develop; the reused worktree merges it.
  f.commitOnDevelop(api, { 'qe-project.json': '{ "project": "the team\'s own" }\n' });
  const prep = prepareWorktree(loadConfig('implement', api), { key: 'FIX-1', file: storyFile(f, 'FIX-1'), base: 'HEAD', branch: 'feat/fix-1', worktree: wt, merge: ['origin/develop'] });
  assert.ok(!prep.error, prep.error);
  assert.equal(read(wt, 'qe-project.json').toString(), '{ "project": "the team\'s own" }\n');
  assert.equal('qe-project.json' in manifestOf(wt).files, false);
  assert.equal(protectedList(loadConfig(null, wt)).includes('qe-project.json'), false);
  assert.equal(f.statusOf(wt), '');
});

test('a record path the worktree HEAD tracks is never written', (t) => {
  const f = makeWorkspace({ vendor: false });
  t.after(() => f.cleanup());
  f.commitOnDevelop(f.members.fakes, { '.factory/stack/scenarios/team.json': '{ "team": true }\n' });
  renderWorkspace(f.ws, INSTALL, { member: 'fakes' });
  writeFile(f.ws, 'records/fakes/scenarios/team.json', '{ "record": true }\n');
  writeFile(f.ws, 'records/fakes/scenarios/other.json', '{ "other": true }\n');
  const wt = path.join(f.parent, 'fakes-develop');
  addWorktree(f.members.fakes, ['-q', '--detach', wt, 'origin/develop']);
  // The run deleted the team's scenario: the copy does not bring a record back in its place.
  fs.rmSync(path.join(wt, '.factory/stack/scenarios/team.json'));
  const result = copyOverlay(f.members.fakes, wt);
  assert.match(result.skipped.find((s) => s.path === '.factory/stack/scenarios/team.json')?.why ?? '', /tracked/);
  assert.equal(exists(wt, '.factory/stack/scenarios/team.json'), false);
  assert.equal(read(wt, '.factory/stack/scenarios/other.json').toString(), '{ "other": true }\n');
});

test('a file that leaves the overlay leaves a reused worktree, unless it changed since the copy', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  writeFile(f.ws, 'members/api/docs/runbook.md', '# Runbook\n');
  writeFile(f.ws, 'members/api/docs/edited.md', '# Edited\n');
  writeFile(f.ws, 'members/api/notes/team.md', '# Committed later\n');
  renderWorkspace(f.ws, INSTALL, { member: 'api' });
  const wt = path.join(f.parent, 'api-reused');
  addWorktree(api, ['-q', '-b', 'feat/reused', wt, 'HEAD']);
  assert.ok(copyOverlay(api, wt).copied.includes('docs/runbook.md'));
  writeFile(wt, 'docs/edited.md', '# Edited in the worktree\n');
  // The team commits one overlay file on the worktree's branch: it is the team's from then on.
  f.git(wt, ['add', '-f', 'notes/team.md']);
  f.git(wt, ['commit', '-q', '-m', 'notes']);
  for (const p of ['docs/runbook.md', 'docs/edited.md', 'notes/team.md']) fs.rmSync(path.join(f.ws, 'members/api', p));
  renderWorkspace(f.ws, INSTALL, { member: 'api' });
  const lines = [];
  const result = copyOverlay(api, wt, { log: (line) => lines.push(line) });
  assert.deepEqual(result.removed, ['docs/runbook.md']);
  assert.equal(exists(wt, 'docs/runbook.md'), false);
  assert.equal(read(wt, 'docs/edited.md').toString(), '# Edited in the worktree\n', 'a changed copy is kept');
  assert.ok(lines.some((l) => l.includes('docs/edited.md')), 'and logged');
  assert.equal(read(wt, 'notes/team.md').toString(), '# Committed later\n', 'a tracked one is the team\'s');
  assert.equal(f.statusOf(wt), '?? docs/edited.md\n');
});

test('a copy that stopped before its manifest: the next one takes the files it wrote as copies', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const wt = path.join(f.parent, 'api-halfway');
  addWorktree(api, ['-q', '--detach', wt, 'HEAD']);
  copyOverlay(api, wt);
  fs.rmSync(path.join(wt, '.factory/manifest.json'));
  const again = copyOverlay(api, wt);
  assert.deepEqual(again.skipped, []);
  assert.deepEqual(again.copied, ['.factory/manifest.json']);
  writeFile(f.ws, 'members/api/.factory/config.json', `${JSON.stringify({ sessions: { env: { PROBE_ENV: 'changed' } } }, null, 2)}\n`);
  renderWorkspace(f.ws, INSTALL, { member: 'api' });
  assert.ok(copyOverlay(api, wt).refreshed.includes('.factory/config.json'));
});

test('a reused worktree gets the new config; a file changed since the copy is kept', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  const wt = path.join(f.parent, 'api-reused');
  addWorktree(api, ['-q', '--detach', wt, 'HEAD']);
  const first = copyOverlay(api, wt);
  assert.ok(first.copied.includes('.factory/config.json'));
  assert.ok(first.copied.includes('.factory/manifest.json'));
  assert.equal(first.refreshed.length, 0);
  // Modes are kept: the launcher and the git hooks stay executable.
  assert.equal(fs.statSync(path.join(wt, '.factory/bin/factory')).mode & 0o777, fs.statSync(path.join(api, '.factory/bin/factory')).mode & 0o777);
  assert.ok(fs.statSync(path.join(wt, '.factory/bin/factory')).mode & 0o100);

  writeFile(f.ws, 'members/api/.factory/config.json', `${JSON.stringify({ sessions: { env: { PROBE_ENV: 'changed' } } }, null, 2)}\n`);
  renderWorkspace(f.ws, INSTALL, { member: 'api' });
  const second = copyOverlay(api, wt);
  assert.ok(second.refreshed.includes('.factory/config.json'));
  assert.deepEqual(read(wt, '.factory/config.json'), read(api, '.factory/config.json'));
  assert.equal(loadConfig(null, wt).sessions.env.PROBE_ENV, 'changed');

  const edited = '- My own lesson, written in the worktree.\n';
  writeFile(wt, '.factory/lessons/implementer.md', edited);
  const lines = [];
  const third = copyOverlay(api, wt, { log: (line) => lines.push(line) });
  assert.ok(paths(third.skipped).includes('.factory/lessons/implementer.md'));
  assert.equal(read(wt, '.factory/lessons/implementer.md').toString(), edited);
  assert.ok(lines.some((l) => l.includes('.factory/lessons/implementer.md')));
  // Still changed since the copy at the next one, after the workspace changed the lessons too.
  writeFile(f.ws, 'members/api/.factory/lessons/implementer.md', '- A new lesson from the workspace.\n');
  renderWorkspace(f.ws, INSTALL, { member: 'api' });
  assert.ok(paths(copyOverlay(api, wt).skipped).includes('.factory/lessons/implementer.md'));
  assert.equal(read(wt, '.factory/lessons/implementer.md').toString(), edited);
  assert.equal(f.statusOf(wt), '');
});

test('records in the workspace reach a new worktree', (t) => {
  const f = rendered(t);
  const api = f.members.api;
  writeFile(f.ws, 'records/api/plans/fix-1/plan.md', '# The plan of FIX-1\n');
  writeFile(f.ws, 'records/api/plans/fix-1/run.sh', '#!/bin/sh\nexit 0\n', 0o755);
  writeFile(f.ws, 'records/api/scenarios/checkout.json', '{ "steps": [] }\n');
  writeFile(f.ws, 'records/api/plans/fix-3/plan.md', '# The workspace\'s plan of FIX-3\n');
  fs.symlinkSync(path.join(f.ws, 'factory-workspace.json'), path.join(f.ws, 'records/api/plans/fix-1/linked.md'));

  const story = storyWorktree(f, 'FIX-1');
  assert.equal(read(story, '.factory/plans/fix-1/plan.md').toString(), '# The plan of FIX-1\n');
  assert.ok(fs.statSync(path.join(story, '.factory/plans/fix-1/run.sh')).mode & 0o100, 'modes are kept');
  assert.equal(read(story, '.factory/stack/scenarios/checkout.json').toString(), '{ "steps": [] }\n');
  assert.equal(exists(story, '.factory/plans/fix-1/linked.md'), false, 'symbolic links are not followed');

  // A record already in the worktree is the run's own work: never overwritten. The story worktree's own plans reach
  // its subtask worktrees, and win over the workspace's.
  writeFile(story, '.factory/plans/fix-1/plan.md', '# FIX-1, as the run left it\n');
  writeFile(story, '.factory/plans/fix-2/plan.md', '# The story worktree\'s own plan\n');
  writeFile(story, '.factory/plans/fix-3/plan.md', '# FIX-3, as the run left it\n');
  assert.equal(copyOverlay(api, story).copied.some((p) => p.includes('plans/')), false);
  assert.equal(read(story, '.factory/plans/fix-1/plan.md').toString(), '# FIX-1, as the run left it\n');
  const sub = createSubtaskWorktree(story, { prefix: 'feat/', key: 'FIX-1', id: 'api' }).path;
  assert.equal(read(sub, '.factory/plans/fix-1/plan.md').toString(), '# FIX-1, as the run left it\n');
  assert.equal(read(sub, '.factory/plans/fix-2/plan.md').toString(), '# The story worktree\'s own plan\n');
  assert.equal(read(sub, '.factory/plans/fix-3/plan.md').toString(), '# FIX-3, as the run left it\n');
  assert.equal(f.statusOf(story), '');
  assert.equal(f.statusOf(sub), '');
});

test('the guard holds in an overlay worktree without the interactive settings', (t) => {
  const f = rendered(t);
  const wt = storyWorktree(f, 'FIX-1');
  assert.equal(exists(wt, '.claude/settings.json'), false);
  const config = loadConfig(null, wt);
  const { args } = cliInvocation({ ...config, agent: { ...config.agent, cmd: null } }, { prompt: 'p', mode: 'implement', model: null });
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /hook pre-tool/);
  const agent = { PIPELINE_CHILD: '1', FACTORY_WORKSPACE: f.ws };
  const own = { tool_name: 'Read', tool_input: { file_path: path.join(wt, 'src/app.mjs') } };
  assert.equal(hookDecision(preToolHook(wt, own, agent)), null, 'the settings load in the worktree');
  const other = { tool_name: 'Read', tool_input: { file_path: path.join(f.members.web, 'e2e/fixtures.ts') } };
  assert.match(hookDecision(preToolHook(wt, other, agent))?.deny ?? '', /^Read guard: /);
  // What only the copied overlay gives: its files are the factory's (the worktree's manifest), and the settings come
  // from the workspace the pointer names, so a moved workspace denies every tool call.
  const edit = { tool_name: 'Edit', tool_input: { file_path: path.join(wt, '.claude/agents/qa-helper.md'), old_string: 'You help', new_string: 'You do' } };
  assert.match(hookDecision(preToolHook(wt, edit, agent))?.deny ?? '', /^Factory guard: /);
  fs.renameSync(f.ws, `${f.ws}-moved`);
  assert.match(hookDecision(preToolHook(wt, own, agent))?.deny ?? '', /^Factory guard: the settings did not load .*factory-workspace\.json/s);
  fs.renameSync(`${f.ws}-moved`, f.ws);
});
