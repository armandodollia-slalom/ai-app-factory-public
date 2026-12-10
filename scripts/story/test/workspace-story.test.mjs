// The story stage at a workspace root: every agent of the stage whose CLI has Read, Glob and Grep tools may read the
// members' code at their base branches (workspace-bases.mjs), through the read allow-list the harness gives it
// (FACTORY_GUARD_READ_ALLOW), and its task names each base. An agent of another CLI gets neither, and its task says it
// cannot read the members' code. The members' checkouts stay as they were.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makeWorkspace } from '../../factory/test/fixtures/workspace.mjs';
import { runWorkspaceStory } from '../../pipeline/test/fixtures/workspace-member.mjs';
import { READ_ALLOW_ENV } from '../../pipeline/lib/story-guard.mjs';
import { memberBases } from '../../pipeline/lib/workspace-bases.mjs';
import { readWorkspace } from '../../pipeline/lib/workspace.mjs';
import { spools } from '../../pipeline/lib/state.mjs';

// The fixture's council: opus on Claude, sol on Codex (pool.mjs IDS).
const SOL_MODEL = 'gpt-6.1-sol';
const RECORD = ['FACTORY_WORKSPACE', READ_ALLOW_ENV, 'PIPELINE_AGENT_MODEL'];
const revParse = (dir, ref) => spawnSync('git', ['rev-parse', ref], { cwd: dir, encoding: 'utf8' }).stdout.trim();

function workspace(t) {
  const fx = makeWorkspace({ vendor: false });
  t.after(() => fx.cleanup());
  return fx;
}

// The stage's bases, at the paths the stage used (the same folders; fetch off, so nothing moves).
const basesOf = (fx) => memberBases(readWorkspace(fx.ws), { fetch: false });

test('every Claude agent of the story stage, the intercom ruler included, gets the allow-list; a Codex member does not', async (t) => {
  const fx = workspace(t);
  const { seen, config, fake } = await runWorkspaceStory(t, fx, RECORD);
  assert.equal(config.workspaceBases, undefined, 'cleared when the stage ends');
  const listed = Object.values(basesOf(fx)).join(path.delimiter);
  assert.deepEqual([...new Set(seen.map((s) => s.agent))].sort(), ['stage-orchestrator', 'story-verifier', 'story-writer']);
  assert.equal(seen.filter((s) => s.agent === 'stage-orchestrator').length, 2, 'the decision and the ruling');
  const codex = seen.filter((s) => s.PIPELINE_AGENT_MODEL === SOL_MODEL);
  assert.equal(codex.length, 1, 'the Codex member reviewed once');
  assert.equal(codex[0][READ_ALLOW_ENV], null);
  for (const s of seen.filter((x) => x.PIPELINE_AGENT_MODEL !== SOL_MODEL)) assert.deepEqual([s.FACTORY_WORKSPACE, s[READ_ALLOW_ENV]], [fx.ws, listed], JSON.stringify(s));
  assert.equal(codex[0].FACTORY_WORKSPACE, fx.ws);
  // The tasks: the Claude member's names the bases, the Codex member's says it cannot read them.
  const prompts = fake.prompts();
  assert.equal(prompts.match(/Your agent CLI \(codex\) has no Read, Glob or Grep tool/g)?.length, 1);
  assert.equal(prompts.match(/- api at origin\/develop, read-only: /g)?.length, 2, 'the writer and the Claude member');
});

test('story write from the workspace hands the writer the three bases at origin/develop', async (t) => {
  const fx = workspace(t);
  const before = fx.snapshot(fx.members.fakes);
  const { seen, fake } = await runWorkspaceStory(t, fx, RECORD);
  const bases = basesOf(fx);
  const writer = seen.filter((s) => s.agent === 'story-writer');
  assert.equal(writer.length, 1);
  assert.equal(writer[0].FACTORY_WORKSPACE, fx.ws);
  assert.deepEqual(writer[0][READ_ALLOW_ENV].split(path.delimiter).sort(), Object.values(bases).sort());
  const prompts = fake.prompts();
  for (const [name, dir] of Object.entries(bases)) {
    assert.equal(revParse(dir, 'HEAD'), revParse(fx.members[name], 'origin/develop'), name);
    assert.ok(prompts.includes(`- ${name} at origin/develop, read-only: ${dir}`), `the task names ${name}'s base`);
  }
  // fakes is on xy/FIX-7-work with a local change, behind origin/develop: its base is at develop, its checkout untouched.
  assert.equal(before.branch, 'xy/FIX-7-work');
  assert.ok(fs.existsSync(path.join(bases.fakes, 'docs/added-on-develop.md')));
  assert.deepEqual(fx.snapshot(fx.members.fakes), before);
});

test('story write at the workspace root (on main, baseRef origin/develop) spools its records: the workspace stays clean', async (t) => {
  const fx = workspace(t);
  const before = fx.statusOf(fx.ws);
  const forced = process.env.FACTORY_METRICS_SPOOL;
  t.after(() => (forced === undefined ? delete process.env.FACTORY_METRICS_SPOOL : (process.env.FACTORY_METRICS_SPOOL = forced)));
  // As a developer runs it, and as npm test does (FACTORY_METRICS_SPOOL=0): the root spools whatever the variable says.
  for (const value of [undefined, '0']) {
    if (value === undefined) delete process.env.FACTORY_METRICS_SPOOL;
    else process.env.FACTORY_METRICS_SPOOL = value;
    const { config } = await runWorkspaceStory(t, fx, RECORD);
    assert.equal(spools(config), true, `FACTORY_METRICS_SPOOL=${value}`);
  }
  // The fake agents' own files are the fixture's; nothing else is new.
  const added = fx.statusOf(fx.ws).split('\n').filter((l) => l && !before.includes(l) && !l.startsWith('?? .factory/fake-script.json'));
  assert.deepEqual(added, []);
  assert.equal(fs.existsSync(path.join(fx.ws, '.factory/metrics')), false);
  assert.match(fs.readFileSync(path.join(fx.ws, '.factory/state/metrics-spool/decisions.jsonl'), 'utf8'), /"story":"SHOP-1"/, 'the sink and the retro read the spool');
});
