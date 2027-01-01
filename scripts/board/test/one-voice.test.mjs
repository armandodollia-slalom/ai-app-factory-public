// People hear outcomes, not progress (docs/contributing.md, rule 7). The places in the engine that write, edit or delete a
// comment on a ticket or a pull request are in the list below, with why they may. A new text goes through `board review` or
// `board fail`, which write in flow.mjs. Anything else goes to the log. Found are the calls by their usual names: one under
// another name, or a request to the host's own API, is not.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPTS = fileURLToPath(new URL('../..', import.meta.url));
const WRITES = /\b(?:tickets\s*\.(?:comment|editComment|deleteComment)|pr\s*\.(?:comment|deleteComment|resolveThread)|upsertComment)\(|'pr', 'comment'/g;

const PLACES = {
  'board/lib/flow.mjs': [2, 'the one comment of a ticket: that it is worked on, then its result'],
  'board/lib/own-comments.mjs': [4, 'corrects that comment, and takes away the ones it overtakes'],
  'board/lib/escalation.mjs': [3, 'answers a person who ticked Resolved, and records an owner\'s approval'],
  'board/lib/epics.mjs': [2, 'the epic\'s one list of its pull requests'],
  'story/story.mjs': [1, 'an owner review'],
  'story/lib/review.mjs': [1, 'what an answered owner review could not do'],
  'rules/lib/adapter.mjs': [1, 'an owner review'],
  'rules/lib/discover.mjs': [1, 'an owner review'],
  'review-gate/lib/github.mjs': [1, 'the gate\'s one notice on a pull request, kept in place'],
  'review-gate/lib/gate.mjs': [1, 'that notice, when the pull request is rated'],
  'review-gate/lib/sync.mjs': [1, 'that notice, once the pull request is merged'],
  'review-gate/lib/automerge.mjs': [1, 'that notice, with what came of merging the pull request'],
  'pr-check/lib/github.mjs': [1, 'the report a person asked for with --comment'],
  'implement/lib/implement.mjs': [1, 'the answer to a bot in its review thread'],
  'implement/lib/pre-open.mjs': [1, 'the record of a hold that closes the pull request'],
  'pipeline/lib/bot.mjs': [1, 'the sections of a description the host refused'],
  'pipeline/lib/hosts/azure-devops.mjs': [2, 'a description over the limit, and why a pull request is closed'],
  'pipeline/lib/hosts/bitbucket.mjs': [1, 'why a pull request is closed'],
  'pipeline/lib/hosts/github.mjs': [2, 'the command behind `pr.comment`, and why a pull request is closed'],
  'pipeline/lib/hosts/gitlab.mjs': [1, 'why a pull request is closed'],
};

test('only the listed places write to people on a ticket or a pull request', () => {
  const files = fs.readdirSync(SCRIPTS, { recursive: true }).map(String).filter((f) => f.endsWith('.mjs')).map((f) => f.split(path.sep).join('/')).filter((f) => !f.split('/').includes('test'));
  const found = files.map((f) => [f, fs.readFileSync(path.join(SCRIPTS, f), 'utf8').match(WRITES)?.length ?? 0]).filter(([, n]) => n);
  assert.equal('host.pr\n  .comment(pr, text)'.match(WRITES)?.length, 1, 'also over two lines');
  assert.deepEqual(Object.fromEntries(found.sort()), Object.fromEntries(Object.entries(PLACES).map(([f, [n]]) => [f, n]).sort()));
});
