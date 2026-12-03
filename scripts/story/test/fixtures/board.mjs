// A repository for the storyWriting tests: git with a GitHub origin, the board settings, a fake gh first on PATH
// (scripts/board/test/fixtures/fake-gh.mjs, its state in a JSON file) and the fake agent CLI for every agent.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resetMemo } from '../../../board/lib/board.mjs';
import { OTHER_ANSWER, resolveCheck } from '../../../board/lib/escalation.mjs';
import { REVIEW_KINDS } from '../../lib/reviews.mjs';
import { fakeAgents, tempRepo } from '../../../rules/test/fixtures/repo.mjs';

const FAKE_GH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../board/test/fixtures/fake-gh.mjs');
const COLUMNS = { backlog: 'Backlog', ready: 'Ready', inProgress: 'In Progress', testing: 'Testing', review: 'Pending Review', failed: 'Failed', done: 'Done' };
const OPTIONS = Object.fromEntries(Object.values(COLUMNS).map((name, i) => [name, `opt-${i}`]));

export const KEY = 'SHOP-12';
export const DRAFT = `# ${KEY}: [BE - Orders] Cancel an order

## User Story

As a shopper, I want to cancel my order so that I am not charged.

## Outputs

* \`200 OK\` with \`{ "status": "cancelled" }\`.

## Acceptance Criteria

1. **Given** a submitted order **When** the shopper cancels it **Then** the API returns \`200\` and the status is \`cancelled\`.
2. **Given** a paid order **When** the shopper cancels it **Then** the API returns \`409\` and the order stays paid.

## Open Questions

* Refund to the card or as store credit? (answer: to the card, recommended)
`;
export const REQUEST = `# ${KEY}: Cancel orders\n\nShoppers should be able to cancel an order before it is paid.\n`;
export const draftFiles = ({ story = DRAFT, rules = [], questions = [] } = {}) => ({ [`.factory/state/story/${KEY}/story.md`]: story, [`.factory/state/story/${KEY}/rules.json`]: JSON.stringify(rules), [`.factory/state/story/${KEY}/questions.json`]: JSON.stringify(questions) });
export const APPROVE = { verdict: 'APPROVED', score: 9.5, summary: 'every point of the request is covered', findings: [] };

export function storyRepo(t, { settings = {}, script = {} } = {}) {
  const repo = tempRepo(t, { board: { owner: 'acme', ownerType: 'user', repo: 'acme/shop', projectNumber: 1 }, tickets: { repo: 'acme/shop' }, storyWriting: { maxCouncilRounds: 1 }, ...settings });
  // The origin is GitHub's acme/shop (the board checks it); pushes go to a bare repository beside the checkout, and
  // origin/main is the checkout's main, so nothing reaches the network.
  const origin = `${repo.dir}-origin.git`;
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  t.after(() => fs.rmSync(origin, { recursive: true, force: true }));
  repo.sh('remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  repo.sh('config', 'remote.origin.pushurl', origin);
  repo.write('src/Order.cs', 'class Order {}\n');
  repo.commit('init');
  repo.sh('push', '-q', 'origin', 'main');
  repo.sh('update-ref', 'refs/remotes/origin/main', 'main');
  const bin = path.join(repo.dir, '.bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_GH}" "$@"\n`, { mode: 0o755 });
  const state = path.join(repo.dir, '.gh.json');
  fs.writeFileSync(state, JSON.stringify({ repo: 'acme/shop', login: 'pipeline-bot', options: OPTIONS, issues: {} }));
  const saved = { PATH: process.env.PATH, FAKE_GH_STATE: process.env.FAKE_GH_STATE, PIPELINE_BOARD_OWNER: process.env.PIPELINE_BOARD_OWNER };
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, FAKE_GH_STATE: state, PIPELINE_BOARD_OWNER: 'me@box' });
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    resetMemo();
  });
  resetMemo();
  const fake = fakeAgents(t, repo, { 'stage-orchestrator': [{ result: { decision: 'delegate', reason: 'a story with two criteria, the writer\'s work', guidance: [] } }], 'story-verifier': [{ result: APPROVE }], ...script });
  const gh = () => JSON.parse(fs.readFileSync(state, 'utf8'));
  const setGh = (fn) => {
    const s = gh();
    fn(s);
    fs.writeFileSync(state, JSON.stringify(s));
  };
  fs.writeFileSync(path.join(repo.dir, 'request.md'), REQUEST);
  return { repo, fake, gh, setGh, origin, config: repo.config(), request: path.join(repo.dir, 'request.md') };
}

// Ticks answers (`Q1-A`, `Q3-Other`) and Resolved in a review comment's body.
export function tick(body, ...ids) {
  let b = body;
  for (const id of ids) {
    const [q, o] = id.split('-');
    const at = b.indexOf(`### ${q}.`);
    const line = o === OTHER_ANSWER ? `- [ ] **${OTHER_ANSWER}**` : `- [ ] **${o}.**`;
    const i = b.indexOf(line, at);
    b = `${b.slice(0, i)}${line.replace('[ ]', '[x]')}${b.slice(i + line.length)}`;
  }
  return b.replace('- [ ] **Resolved**', '- [x] **Resolved**');
}

// The factory's delivery with a fake host side (as the lessons delivery's test has it): no push, a green branch CI, and
// each pull request it opens recorded in `s.pulls` ({ branch, url, title }).
export function fakeDelivery(s) {
  s.pulls ??= [];
  const io = { push: () => ({ pushed: true }), repo: () => 'acme/shop', gate: async () => ({ state: 'success', names: ['CI'], failing: [], pending: [], rounds: 0 }), media: () => ({ notes: [] }), ownsPr: () => true, regate: () => {}, usage: () => [], stateDecision: async () => {} };
  const open = async ({ title, draft }) => {
    const url = `https://github.com/acme/shop/pull/${700 + s.pulls.length}`;
    s.pulls.push({ url, title, draft });
    return { pushed: true, url, draft };
  };
  return { open, io };
}

// `board resolve-check` on a review, its store change delivered as a pull request (persist.mjs, the fake host side),
// then brought into this checkout as merging that pull request would: the answers are committed on `rules/review/...`
// from the base branch, never in this checkout.
export async function resolveReview(s, number, opts) {
  const r = resolveCheck(s.config, number, { now: '2026-11-25T10:00:00Z', reviews: REVIEW_KINDS, deliveryDeps: fakeDelivery(s), ...opts });
  if (r.delivery) r.delivered = await r.delivery;
  if (r.branch) landReview(s, r.branch);
  return r;
}

export function landReview(s, branch) {
  const sha = spawnSync('git', ['--git-dir', s.origin, 'rev-parse', branch], { encoding: 'utf8' }).stdout.trim();
  fs.rmSync(path.join(s.repo.dir, 'rules'), { recursive: true, force: true });
  s.repo.sh('checkout', sha, '--', 'rules');
}
