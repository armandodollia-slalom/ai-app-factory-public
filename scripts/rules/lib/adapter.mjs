// A rule's adapter (GEN-26): written by the test automation agent in its own change, outside any ticket's pull request,
// and reviewed by the test automation council like every test (its clean-code seat and the useless-tests rule
// included). `writeAdapter` makes that change on its own branch, `rules/<RULE>-adapter`, in its own worktree: the pack's
// adapter template, then the agent's rule-specific files (the operations, the model binary root, the cases schema and
// the boundary cases), then the test automation council's rounds (feature verification's own councilVerifier: its
// verdict contract, adjudication, memory and intercom); it commits only what the council passed. The adapter is part of
// what the rule gate trusts, so the owner approves it like the statement (council round 1 F5): the branch is published
// and a rules review (kind `rules-review`, the same Approve / Change / Reject item and the same lock write as every
// rule item) asks the owner to approve that exact adapter. The approval writes its hash in `rules.lock` on the
// review's own pull request (persist.mjs), which the gate admits on the owner's record (approval.mjs); until then every
// gate of the rule fails at the hash.
import fs from 'node:fs';
import path from 'node:path';
import { runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { councilFor } from '../../pipeline/lib/council.mjs';
import { addWorktree, git } from '../../pipeline/lib/git.mjs';
import { copyOverlay } from '../../pipeline/lib/overlay.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { packById } from '../../factory/lib/detect.mjs';
import { COUNCIL_STAGE, PRODUCER, councilVerifier, formatGaps, forWriters } from '../../feature-verification/lib/verify.mjs';
import { proofApproach } from './approach.mjs';
import { CASE_FILES, CONTRACT } from './diff.mjs';
import { adapterHash } from './closure.mjs';
import { ADAPTER, adapterDir, readLock } from './store.mjs';
import { INPUT_RULE } from './entries.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { log } from '../../pipeline/lib/util.mjs';
import { renderReviewComment } from '../../board/lib/escalation.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { readIfExists } from './kernels.mjs';
import { textHash } from './formalise.mjs';
import { publishProposals } from './persist.mjs';
import { ADAPTER_ITEM, ITEM_OPTIONS, RULES_REVIEW } from './review.mjs';

export function adapterTask({ rule, folder, round, gaps = [] }) {
  return [
    `# Write the differential-test adapter of ${rule.id}: ${rule.data.title}`,
    '',
    `Write in ${folder}/ only. This is the rule's own change, outside any ticket's pull request.`,
    '',
    '## The adapter contract',
    '',
    CONTRACT,
    '',
    'Files: `code/Ops.cs` (or the pack\'s equivalent: each case through the application\'s own entry points; the pack\'s template beside it stays as it is), `lean/Main.lean` (the model binary: the same contract over the locked model\'s functions, importing only the model), `cases.json` (the operations and their argument ranges, for the shared case generator) and `boundary-cases.jsonl` (the type limits and regressions the random cases miss).',
    '',
    CASE_FILES,
    '',
    'After your round the adapter runs as the rule gate runs it: the rule\'s check builds `lean/Main.lean` with the rule\'s pinned Lean toolchain (`formal/lean-toolchain`), the code side builds in its sandbox, and the differential test runs; an adapter that does not build or whose cases disagree comes back to you with the gate\'s words before the council reviews it.',
    '',
    `The rule's state (\`surface.json\` \`state\`) and its entry points (\`entryPoints\`) are what the surface check reads. In TypeScript and JavaScript each guarded field, and every member of its class, static or instance, that is no entry point, must be ES \`#private\` (\`surface.json\` names \`#status\`), so the runtime itself refuses every access from outside the class: the surface check fails otherwise. In C# the guarded state is a private field, exposed by a getter (\`surface.json\` names the field, \`_status\`), or a property with no setter, so a mapper such as AutoMapper does not write it by convention; an ORM still can (EF Core writes the private field it maps), so the surface check refuses EF Core's writes of the guarded state (\`ExecuteUpdate\`'s \`SetProperty\`, \`Property(...).CurrentValue\`, \`SetValues\` on its entity's entry) in every file. Each entry point names its exact parameter list, plain names only, as the adapter calls it: an instance member (\`pay()\`, \`pay(amount)\`), a getter (\`get status()\`), the constructor (\`constructor()\` or the class name) or, as \`static make()\`, a static member; no setter is an entry point. An entry point reads only what the adapter passes, by ${INPUT_RULE}. The code the entry points run in other files must be in the rule's area (the area rule; the input rule's write-only sink excepted), and a package the guarded code calls is listed in \`surface.json\` \`trustedPackages\` only when the owner trusts it like the toolchain. The class has no async function, generator, \`await\` or \`yield\` (the model is synchronous).`,
    '',
    `## The rule in plain words`,
    '',
    rule.text,
    // task-builder: the adapter writer's task; writeAndReview hands it the gaps the test automation council found in the adapter, test automation's own test code
    ...(round > 1 && gaps.length ? ['', `## The council's findings from round ${round - 1}`, '', formatGaps(gaps)] : []),
  ].join('\n');
}

// No progress gate watches an adapter's rounds, so test automation's safety cap is not their limit.
const ADAPTER_ROUNDS = 5;

// The writer's rounds and the test automation council's (councilVerifier), until it passes or the rounds run out: the
// last verdict. Each round's adapter first runs as the gate runs it (`trial`, gate.mjs adapterTrial); one that does not
// goes back to the writer with the gate's words, unseen by the council (`verdict.trial`).
async function writeAndReview(config, rule, { run, runMember, worktree, folder, trial }) {
  const council = councilFor(config, COUNCIL_STAGE.automation, { subject: rule.id });
  let verdict = { gaps: [] };
  for (let round = 1; round <= Math.min(council.maxCouncilRounds, ADAPTER_ROUNDS); round++) {
    await run({ name: PRODUCER.automation, task: adapterTask({ rule, folder, round, gaps: forWriters(verdict.gaps) }), mode: 'write', cwd: worktree, usage: { stage: 'rules-adapter', story: rule.id, round } });
    const failed = await trial({ ...config, root: worktree }, rule);
    if (failed) {
      verdict = { passed: false, trial: failed, gaps: [{ category: 'adapter', case: 'the gate\'s run of the adapter (its check and differential test)', location: folder, detail: failed }] };
      continue;
    }
    const diff = git(worktree, ['diff', '--no-color', 'HEAD', '--', folder]).stdout + git(worktree, ['ls-files', '--others', '--exclude-standard', '--', folder]).stdout;
    const task = `# Review the differential-test adapter of ${rule.id}\n\n${adapterTask({ rule, folder, round: 1 })}\n\n## The change\n\n\`\`\`\`diff\n${diff.slice(0, 100_000)}\n\`\`\`\``;
    verdict = await councilVerifier(config, { stage: 'automation', story: { key: rule.id, worktree, step: 'rule-adapter' }, round, task, council, runMember });
    if (verdict.error || verdict.passed) break;
  }
  return verdict;
}

// Where a rule's adapter waits for the owner: { issue, branch } once its review is open.
const waitingFile = (config, id) => path.join(config.root, setting(config, 'stateDir'), 'rules-adapter', `${id}.json`);
export const adapterWaiting = (config, id) => JSON.parse(readIfExists(waitingFile(config, id)) ?? 'null');

// The owner's review of an adapter: the rule, the adapter's files and its hash. Returns the issue number.
export function adapterReview(config, rule, { branch, sha, files, adapterHash, store, council }) {
  const tr = trackerFor(config);
  const issue = tr.tickets.create({ title: `Rules review: the differential-test adapter of ${rule.id}`, body: `Test automation wrote the adapter that ties ${rule.id} to the code (\`${branch}\`, ${sha.slice(0, 12)}); its council passed it. Every proof of ${rule.id} trusts it, so it needs your approval; the review is the comment below.`, labels: [] });
  const ref = `#${issue.id}`;
  const locked = readLock(config)[rule.id] ?? {};
  // The council's verdict travels with the item into the owner's approval record: only an adapter the test automation
  // council passed can be locked (council round 2, FU5).
  const item = { q: 'Q1', id: rule.id, action: ADAPTER_ITEM, textHash: textHash(rule), hash: locked.hash ?? null, adapterHash, council };
  const body = [rule.text, '', `The adapter (\`${branch}\`, hash \`${adapterHash.slice(0, 12)}\`): ${files.map((f) => `\`${f}\``).join(', ')}. Approve it to lock it with the rule; Change (your words go to test automation) or Reject leaves the rule unproved.`].join('\n');
  tr.tickets.comment(issue.id, renderReviewComment({ key: ref, kind: RULES_REVIEW, intro: [`The differential-test adapter of ${rule.id} waits for your approval.`], questions: [{ id: 'Q1', title: `${rule.id} (adapter): ${rule.data.title}`, body, options: ITEM_OPTIONS, fixed: true }], extra: { rules: [item], store } }));
  tr.tickets.update(issue.id, { labels: { add: [config.board.blockedLabel] } });
  return issue.id;
}

// Writes and reviews a rule's adapter, then asks the owner to approve it. Returns { status: 'review' | 'waiting' |
// 'not-passed' | 'not-supported', branch, worktree, merged, issue, reason }. A rule whose adapter already waits for the
// owner is not written again. `trial`: the adapter's run as the gate runs it (gate.mjs adapterTrial, loaded when used:
// the gate imports this module). In a workspace member the worktree gets the member's overlay (copyOverlay), so the agents
// there load the member's settings; the copies are excluded, and the adapter's change holds its own folder only.
export async function writeAdapter(config, rule, { run = (o) => runAgentAsync(config, o), runMember = null, base = 'HEAD', trial = async (...a) => (await import('./gate.mjs')).adapterTrial(...a) } = {}) {
  const approach = proofApproach(config, rule);
  const pack = packById(config.installRoot, approach.pack);
  if (!approach.supported || !pack?.rules?.adapter) return { status: 'not-supported', reason: approach.reason };
  const waiting = adapterWaiting(config, rule.id);
  if (waiting) return { status: 'waiting', ...waiting };
  const branch = `rules/${rule.id}-adapter`;
  const worktree = path.join(config.root, setting(config, 'stateDir'), 'rules-adapter', rule.id);
  if (!fs.existsSync(worktree)) addWorktree(config.root, ['-q', '-B', branch, worktree, base]);
  copyOverlay(config.root, worktree, { log: (m) => log(`${rule.id}'s adapter: ${m}`) });
  const folder = path.relative(config.root, adapterDir(config, rule.id));
  const template = path.join(pack.dir, 'rules', ADAPTER);
  if (fs.existsSync(template)) fs.cpSync(template, path.join(worktree, folder), { recursive: true });
  const verdict = await writeAndReview(config, rule, { run, runMember, worktree, folder, trial });
  if (!verdict.passed) return { status: 'not-passed', branch, worktree, merged: verdict, reason: verdict.trial ?? null };
  const own = { ...config, root: worktree };
  const hashed = adapterHash(adapterDir(own, rule.id));
  git(worktree, ['add', '--', folder]);
  git(worktree, ['commit', '-q', '-m', `${rule.id}: differential-test adapter (test automation, reviewed by its council), for the owner's approval`]);
  const sha = git(worktree, ['rev-parse', 'HEAD']).stdout.trim();
  const store = publishProposals(own, { ref: `${rule.id}-adapter`, ids: [rule.id] });
  const issue = adapterReview(config, rule, { branch, sha, files: hashed.files, adapterHash: hashed.hash, store, council: { passed: true, score: verdict.score ?? null } });
  writeText(waitingFile(config, rule.id), `${JSON.stringify({ issue, branch })}\n`);
  return { status: 'review', branch, worktree, merged: verdict, issue };
}
