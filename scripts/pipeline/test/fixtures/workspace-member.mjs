// Workspace-mode helpers for the settings, guard and overlay tests: the fixture workspace rendered, a member as render
// leaves it (written by hand here), a person's environment, and the factory's pre-tool hook run as an agent's CLI runs it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderWorkspace } from '../../../factory/lib/workspace-render.mjs';
import { makeWorkspace } from '../../../factory/test/fixtures/workspace.mjs';
import { fakeAgents } from '../../../rules/test/fixtures/repo.mjs';
import { runStoryStage } from '../../../story/lib/stage.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { stageTimeoutSec } from '../../lib/council.mjs';
import { memberRunner } from '../../lib/council-round.mjs';
import { LOCAL_FILE, POINTER_FILE } from '../../lib/workspace.mjs';
import { poolSettings } from './pool.mjs';

const INSTALL = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const FACTORY = path.join(INSTALL, 'bin/factory.mjs');

// The story the workspace tests plan, and the two cases the fake planner writes for it.
export const storyText = (key) => `# ${key} Apply coupon\n\nRule: a valid coupon gives 10% off; an expired coupon is rejected with 400.\n`;
export const CASES = [{ title: 'Valid coupon applies', type: 'happy' }, { title: 'Expired coupon rejected', type: 'sad' }];

export const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};

// The test's environment without the pipeline's own variables, so a CLI or hook runs as a person's would.
export function cleanEnv() {
  const { PIPELINE_CHILD: _child, PIPELINE_DISABLE: _disable, PIPELINE_ROOT: _root, FACTORY_WORKSPACE: _ws, FACTORY_GUARD_READ_ALLOW: _allow, ...base } = process.env;
  return base;
}

// The fixture workspace, vendored and rendered, with `settings` (when given) as api's workspace settings
// (members/api/.factory/config.json); removed after the test.
export function rendered(t, settings = null) {
  const f = makeWorkspace();
  t.after(() => f.cleanup());
  if (settings) writeJson(path.join(f.ws, 'members/api/.factory/config.json'), settings);
  f.vendorNow();
  renderWorkspace(f.ws, INSTALL, {});
  return f;
}

// Every file under `dir` (relative, `/`-separated), or none when it is missing.
export function filesIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath ?? e.path, e.name)).split(path.sep).join('/')).sort();
}

// The member `name` of the fixture workspace `fx` as render leaves it: its settings in the workspace and in the
// checkout, the pointer, and the manifest naming the same workspace and member. Returns the member's checkout.
export function renderMember(fx, name, config = {}) {
  const dir = fx.members[name];
  writeJson(path.join(fx.ws, 'members', name, '.factory/config.json'), config);
  writeJson(path.join(dir, '.factory/config.json'), config);
  writeJson(path.join(dir, POINTER_FILE), { workspace: fx.ws, member: name });
  writeJson(path.join(dir, '.factory/manifest.json'), { overlay: { workspace: fx.ws, member: name } });
  return dir;
}

// `factory hook pre-tool` at `root` for one tool call (`payload`), in the test's environment without the pipeline's own
// variables, plus `env`. Returns the spawn result.
export function preToolHook(root, payload, env = {}) {
  return spawnSync(process.execPath, [FACTORY, 'hook', 'pre-tool'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    input: JSON.stringify({ cwd: root, ...payload }),
    env: { ...cleanEnv(), PIPELINE_ROOT: root, PIPELINE_AGENT_NAME: 'implementer', ...env },
  });
}

// The hook's decision: 'deny' with its reason, or null when it let the call through.
export function hookDecision(result) {
  if (result.status !== 0) throw new Error(`the hook exited with ${result.status}: ${result.stderr}`);
  if (!result.stdout.trim()) return null;
  const out = JSON.parse(result.stdout).hookSpecificOutput;
  return out?.permissionDecision === 'deny' ? { deny: out.permissionDecisionReason } : null;
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The story stage at the fixture workspace's root with the fake agent CLI, a two-member council and the intercom on.
// Members review through the real memberRunner (an agent each); their discussion turns are played here, against the
// room: sol disputes opus's finding and opus keeps it, so the split goes to the ruler (stage.mjs storyCouncilRound).
// Returns { out, seen (each agent call's values of `record`, PIPELINE_FAKE_RECORD_ENV), fake, config }.
export async function runWorkspaceStory(t, fx, record) {
  const settings = { ...poolSettings([{ name: 'opus', cli: 'claude', model: 'opus' }, { name: 'sol', cli: 'codex', model: 'sol' }]), council: { members: 2, intercom: { enabled: true } }, storyWriting: { maxCouncilRounds: 1 } };
  writeJson(path.join(fx.ws, LOCAL_FILE), { ...readJson(path.join(fx.ws, LOCAL_FILE)), settings });
  fs.mkdirSync(path.join(fx.ws, '.factory'), { recursive: true });
  const finding = { severity: 'blocking', file: 'story.md', line: 1, issue: 'the request asks for more', evidence: 'story.md:1', resolves: 'records', lens: 'acceptance' };
  const fake = fakeAgents(t, { dir: fx.ws }, {
    'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'the writer drafts it', guidance: [] } }, { result: { ruling: 'keep', reason: 'the finding stands' } }],
    'story-verifier@opus': [{ result: { verdict: 'CHANGES_REQUESTED', score: 6, summary: 'one gap', findings: [finding] } }],
    'story-verifier@sol': [{ result: { verdict: 'APPROVED', score: 10, summary: 'complete', findings: [] } }],
  });
  const recordEnv = process.env.PIPELINE_FAKE_RECORD_ENV;
  process.env.PIPELINE_FAKE_RECORD_ENV = record.join(',');
  t.after(() => (recordEnv === undefined ? delete process.env.PIPELINE_FAKE_RECORD_ENV : (process.env.PIPELINE_FAKE_RECORD_ENV = recordEnv)));
  const config = loadConfig('trust-story', fx.ws);
  const review = memberRunner(config, { agent: 'story-verifier', stage: 'storyWriting', subject: 'SHOP-1', round: 1, timeoutSec: stageTimeoutSec(config, 'storyWriting') });
  const call = async (intercom, name, args) => {
    const res = await fetch(intercom.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${intercom.token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return (await res.json()).result ?? {};
  };
  const discuss = async (m, { intercom }) => {
    if (m.name === 'sol') await call(intercom, 'open_dispute', { findingId: 'opus:1', kind: 'fix', effect: 'drop', position: 'the story covers it' });
    // The members run at once: the vote waits until the dispute exists.
    for (let i = 0; m.name === 'opus' && i < 200 && (await call(intercom, 'vote_dispute', { findingId: 'opus:1', effect: 'keep', position: 'it is missing' })).isError; i++) await new Promise((r) => setTimeout(r, 20));
    if (m.name !== 'sol' && m.name !== 'opus') await call(intercom, 'room_status', {});
    return { status: 0, output: '' };
  };
  const runMember = (m, task, o) => (o?.purpose === 'intercom' ? discuss(m, o) : review(m, task, o));
  const out = await runStoryStage(config, { key: 'SHOP-1', request: '# SHOP-1: Cancel orders\n\nShoppers cancel an order before it is paid.\n', runMember });
  assert.equal(out.merged.intercom?.rulings?.length, 1, 'the ruler ruled on the split');
  const seen = fs.readFileSync(`${path.join(fx.ws, '.factory', 'fake-script.json')}.env.jsonl`, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { out, seen, fake, config };
}
