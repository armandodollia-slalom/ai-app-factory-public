// Task prompts the orchestrated implement flow gives its agents. Each agent's standing instructions are in
// agents/<name>.agent.md; these add the run-specific facts and the exact result line to end with.
import path from 'node:path';
import { scopeRule } from '../../pipeline/lib/agents.mjs';
import { GUIDANCE_SHAPE, guidanceAsk, guidanceText } from '../../pipeline/lib/clean-code.mjs';
import { decisionsBlock } from '../../pipeline/lib/human-decisions.mjs';
import { formatFindings, uiStoryHint } from './plan.mjs';

const fence = (text, lang = '') => `\`\`\`\`${lang}\n${String(text ?? '').replace(/\r\n/g, '\n').trimEnd()}\n\`\`\`\``;

const specBlock = (st) =>
  [
    `- id: ${st.id}`,
    `- goal: ${st.goal}`,
    `- acceptance:\n${st.acceptance.map((a) => `  - ${a}`).join('\n')}`,
    `- owns (the only paths you may change): ${st.owns.join(', ')}`,
    `- verify: ${st.verify}${st.scenario ? ` (app-stack scenario: ${st.scenario})` : ''}`,
    st.dependsOn?.length ? `- builds on (already merged into the story branch): ${st.dependsOn.join(', ')}` : null,
    guidanceText(st.guidance) ? `\n${guidanceText(st.guidance)}` : null,
  ]
    .filter(Boolean)
    .join('\n');

// Example names for the plan shape, taken from the project model so the orchestrator sees its own
// services and paths (neutral placeholders when the model lists none).
export function planExamples(project = null) {
  const services = (project?.services ?? []).filter((s) => s?.name);
  const first = services.find((s) => s.kind !== 'frontend' && s.paths?.length) ?? services.find((s) => s.paths?.length) ?? null;
  return {
    service: first?.name ?? services[0]?.name ?? '<service name>',
    owns: first?.paths?.[0] ?? '<folder of the service>/**',
  };
}

export const planSchema = (project = null) => {
  const ex = planExamples(project);
  return `{
  "mode": "delegate" | "self",
  "modeReason": "<one short sentence: why delegate or self>",
  "splitReason": "<delegate: one short sentence on why this split>",
  "uiStory": true | false,
  "features": { "services": [${JSON.stringify(ex.service)}, "..."], "estimatedSize": "small" | "medium" | "large" },
  "notes": "<optional: how the pieces fit together>",
  "subtasks": [
    {
      "id": "api",                              // lowercase letters, digits, dashes; unique
      "goal": "<what this subtask delivers>",
      "acceptance": ["<checkable criterion>", "..."],
      "owns": [${JSON.stringify(ex.owns)}],           // path globs; no two subtasks may own the same file
      "dependsOn": [],                          // ids that must be merged first
      "model": "<the models.pool entry this subtask's pair implementer runs on (listed below)>",
      "modelReason": "<one short sentence>",
      "justification": "<optional: why this entry rather than a cheaper one>",
      "verify": "code" | "ui",                  // ui only for UI stories
      "verifyReason": "<one short sentence>",
      "scenario": "<optional: the NAME of an existing app-stack scenario the ui verifier loads (listed in the task); leave it out when none fits and say in the goal what data the verifier must set up>",
      ${GUIDANCE_SHAPE},  // what the work touches that exists: reuse it, or change it there
      "expectedFiles": 3,                       // files you expect it to change
      "expectedLoc": 120,                       // lines added plus removed you expect
      "confidence": 0.8,                        // 0-1: how sure you are this subtask passes first time
      "alternatives": [{ "option": "<rejected option>", "reason": "<one line>" }]
    }
  ]
}`;
};

// The mockup block of a builder's task: the files, and what matching them means.
const mockupBlock = (mockups, { plan = false } = {}) =>
  mockups
    ? [
        '',
        '### Mockups',
        '',
        `The design this story must match (absolute paths; ${plan ? 'read' : 'open'} the README for the screens and review changes, the \`.dc.html\` sources for structure, copy and states, and the images):`,
        '',
        mockups,
        '',
        plan
          ? 'Give every subtask that builds UI `verify: "ui"`, and name the mockup screens and states it builds in its acceptance criteria (for example "matches Editor.dc.html, validation state"), so its implementer and verifier hold it to them.'
          : 'Match them: layout, copy, labels, states. Where the mockup and the story disagree, the story wins; say so in your reason. The UI verifier compares the running app with renders of these screens every round.',
      ]
    : [];

export function planTask({ key, storyFile, worktree, uiStory, limits, errors = null, mockups = null, epicNote = null, decisions = null, project = null }) {
  const lines = [
    `Plan story ${key}: ${path.relative(worktree, storyFile)}`,
    '',
    'You are the orchestrator, running headless under `pipeline implement`, in PLAN mode: read the story and the code (graphify first), then return a plan. Do not edit files.',
    '',
    'The harness runs each subtask as a verifier pair: a pair-implementer in its own worktree (branched from the story branch) that may change only the files its `owns` globs match, checked by a fresh verifier after every round. Approved subtasks are merged into the story branch in dependency order; you then integrate.',
    '',
    'Rules the harness enforces:',
    `- At most ${limits.maxSubtasks} subtasks. A story that needs more must be split: say so in \`notes\` with mode "delegate" and the subtask list you would need; the run fails with "split the story".`,
    `- \`mode: "self"\` when the story touches one service or about ${limits.selfModeMaxFiles} files or fewer: you implement it yourself (still checked by a verifier). Give at most one subtask entry for its goal, acceptance and verify (its \`owns\` is ignored).`,
    '- `owns` globs must not overlap between subtasks; every file belongs to exactly one subtask. Shared files (package manifests, app wiring, shared configuration) go to the subtask that needs them first; others depend on it.',
    '- `dependsOn` lists ids that must be merged first; no cycles. Independent subtasks run in parallel.',
    `- \`model\` names the pool entry each subtask's pair implementer runs on, one of: ${(limits.subtaskEntries ?? []).map((e) => `${e.name} (${e.cli}, ${e.model ?? 'custom'}, ${e.family}, effort ${e.effort})`).join('; ') || (limits.subtaskModels ?? []).join(', ')}. Match the entry to the work: a cheaper or faster one for mechanical changes, the strongest for genuinely hard design work; say why in modelReason. A plan that names another entry is refused.`,
    `- verify "ui" makes a verifier drive the running app and take screenshots. ${uiStory ? 'This IS a UI story: use verify "ui" for subtasks that change pages or components.' : `This is NOT a UI story (${uiStoryHint(limits.ui)}): use verify "code" only and uiStory false.`}`,
    ...(uiStory ? [`- \`scenario\` names an existing app-stack scenario the ui verifier loads: ${limits.scenarios?.length ? limits.scenarios.join(', ') : 'this repository has none'}. Nothing else is a scenario; when none fits, leave it out and say in the goal or acceptance what data the verifier must set up itself.`] : []),
    '- Tests are not yours (feature verification writes them later); do not plan test subtasks.',
    `- Clean code: ${guidanceAsk().replace(/\n\n/g, ' ')} Give each subtask the \`guidance\` its work needs.`,
    '- The reason, expectation and confidence fields are required and short. They go to the decision log (to learn which plans work), never to the verifiers. In self mode give `modeReason`, `features`, and for the one subtask entry the same reason/expectation fields.',
    ...mockupBlock(mockups, { plan: true }),
    '',
    'If an Open Question or a missing blocker makes the story unimplementable, end with `AGENT_RESULT: {"status": "blocked", "reason": "<one sentence>"}` instead.',
    '',
    'Otherwise end your reply with exactly one line `AGENT_RESULT: <plan JSON on one line>`, where the plan follows this shape (comments are explanations, not JSON):',
    '',
    fence(planSchema(project), 'jsonc'),
  ];
  lines.push(...decisionsBlock(decisions, 'implement'));
  if (epicNote) lines.push('', epicNoteBlock(epicNote));
  if (errors?.length) lines.push('', 'Your previous plan was rejected. Fix these problems and return the whole plan again:', '', ...errors.map((e) => `- ${e}`));
  return lines.join('\n');
}

// The epic design note (epic delivery): shared contracts and decisions every story of the epic builds on.
export function epicNoteBlock(note) {
  return [
    '### Epic design note',
    '',
    'This story is one of an epic delivered as one branch. The epic plan below fixed the contracts, migrations, components and events the stories share, and what the epic foundation already built. Follow it: reuse what it names instead of inventing a second version, keep to the contracts, and stay inside this story\'s part of the build order. If the story cannot follow the note, say why in `notes`.',
    '',
    fence(String(note).trim(), 'markdown'),
  ].join('\n');
}

// What implementers and verifiers hold findings to: the ticket, not taste. See implement.md#nits-and-scope.
const disputeFields = '"disputes": [{"finding": "<finding id or quoted issue>", "kind": "nit" | "out-of-scope", "reason": "<the acceptance criterion, owns glob or mockup that shows why>"}], "followUps": [{"title": "<real problem a user could already hit before this change>", "reason": "<why it matters>"}]';

export function pairImplementerTask({ key, storyFile, st, worktree, branch, base, round, maxRounds, findings, fresh = '', screenshots, diagnostics, self = false, mockups = null, mockupRenders = [], decisions = null }) {
  const ui = st.verify === 'ui' && Boolean(mockups);
  const lines = [
    `Implement subtask "${st.id}" of story ${key} (story file: ${path.relative(worktree, storyFile)}; read it for context only).`,
    '',
    `Working directory: ${worktree} on branch ${branch}, branched from the story branch at ${base.slice(0, 12)}. Round ${round} of at most ${maxRounds}.`,
    '',
    '### Subtask',
    '',
    specBlock(st),
    '',
    'Rules:',
    self
      ? '- You are the orchestrator implementing the whole story yourself (self mode); change what the story needs.'
      : `- Change only files matching owns (${st.owns.join(', ')}). The harness checks the diff after every round: any other changed file fails the round. If the subtask cannot be done inside owns, report blocked and say which file you need.`,
    '- Commit your work on this branch with messages prefixed with the story key. Anything left uncommitted is committed for you.',
    '- Never push, reset, checkout, switch, rebase or touch worktrees. Do not run `pipeline start` or `pipeline done`. Do not spawn subagents.',
    '- Do not write tests, test scenarios or end-to-end specs; feature verification does that.',
    '- Run the fast checks your agent file lists (build, existing unit tests of what you touched) before you finish; the harness runs them again and a fresh verifier reviews your diff.',
    ...(ui ? mockupBlock(mockups) : []),
  ];
  lines.push(...decisionsBlock(decisions, 'implement'));
  if (ui && mockupRenders?.length) lines.push('', 'Renders of the mockup screens the UI verifier compared with last round:', ...mockupRenders.map((s) => `- ${s}`));
  if (fresh) lines.push('', fresh);
  if (findings?.length) {
    lines.push(
      '',
      '### Open findings (address every blocking one)',
      '',
      // task-builder: its callers route (pairImplementerTask)
      formatFindings(findings),
      '',
      'Fix what the ticket needs: its acceptance criteria, correctness, security and the mockup. Do not act on nits (style, naming or preference that touches none of those) or on requests that widen the scope (features, refactors or fixes the acceptance criteria and owns do not call for), and do not ignore them silently: dispute each in `disputes` with the acceptance criterion, owns glob or mockup that shows why. The next verifier accepts the dispute or re-asserts the finding with evidence; a finding re-asserted twice can no longer be disputed. A real problem a user could already hit before this change goes to `followUps`, not into this change.',
      scopeRule(),
    );
  }
  if (screenshots?.length) lines.push('', 'Screenshots the UI verifier took (open them to see what it saw):', ...screenshots.map((s) => `- ${s}`));
  if (diagnostics) lines.push('', '### Language server diagnostics on your changed files (last round)', '', diagnostics);
  lines.push(
    '',
    'End your reply with exactly one line:',
    ui
      ? `AGENT_RESULT: {"status": "done" | "blocked", "reason": "<one sentence>", "mockupScreens": ["<each mockup screen and state you built, for example Editor.dc.html (validation state)>"], ${disputeFields}}`
      : `AGENT_RESULT: {"status": "done" | "blocked", "reason": "<one sentence>", ${disputeFields}}`,
  );
  return lines.join('\n');
}

const verdictLine = (ui) =>
  `AGENT_RESULT: {"verdict": "APPROVED" | "CHANGES_REQUESTED", "summary": "<one or two sentences>", "disputes": [{"finding": "<disputed finding id>", "decision": "accepted" | "reasserted", "evidence": "<for reasserted: the acceptance criterion, mockup screen or correctness/security failure that requires it>"}], "findings": [{"id": "<the earlier id when re-raising a finding>", "severity": "blocking" | "minor", ${ui ? '"category": "acceptance" | "correctness" | "layout" | "contract" | "stack" | "design", ' : ''}"file": "<path>", "line": <number or null>, ${ui ? '"screenshot": "<absolute path of the screenshot that shows it>", "mockup": "<design findings: absolute path of the mockup render>", "actual": "<design findings: absolute path of your app screenshot>", "diff": "<optional: pixel diff image>", ' : ''}"issue": "<what is wrong>", "fix": "<what to change>"}]}`;

// The judging rules and the implementer's disputes, for both verifiers.
function judgingBlock(disputes) {
  const lines = [
    '',
    "Judge against the subtask's acceptance criteria and owns, the story's mockup (UI) and correctness and security. Style, naming or preference findings that touch none of those are `minor` (they never block). Never ask for work beyond the ticket: features, refactors or fixes the acceptance criteria and owns do not call for are not findings (name a real problem there in `followUps`).",
    scopeRule(),
  ];
  if (disputes) {
    lines.push(
      '',
      '### Disputes from the implementer',
      '',
      'The implementer disputed these findings of the last round instead of acting on them:',
      '',
      disputes,
      '',
      'Rule on each in `disputes`: `accepted` when the dispute is right (drop the finding), or `reasserted` when the acceptance criteria, the mockup or correctness/security really require it: raise the finding again with the same `id` and that evidence in `evidence`. A disputed finding raised again without evidence does not block.',
    );
  }
  return lines;
}

// What a verifier judges a subtask on, as the harness collected it: the spec, the checks, the diagnostics and the diff.
const evidenceBlock = ({ st, checks, diagnostics, diff }) => [
  '### Subtask',
  '',
  specBlock(st),
  '',
  '### Build and test output collected by the harness',
  '',
  fence(checks || '(no checks configured)'),
  '',
  '### Language server diagnostics on the changed files',
  '',
  fence(diagnostics || '(unavailable)'),
  '',
  '### Diff against the story branch',
  '',
  fence(diff, 'diff'),
];

export function codeVerifierTask({ key, st, round, maxRounds, diff, checks, diagnostics, disputes = null, decisions = null, signatures = [] }) {
  return [
    `Verify subtask "${st.id}" of story ${key}, round ${round} of ${maxRounds}. You have a fresh context: judge only the subtask spec, the diff and the outputs below. You may read files and query graphify; you do not edit anything.`,
    '',
    ...evidenceBlock({ st, checks, diagnostics, diff }),
    ...(signatures.length
      ? ['', '### Signatures this diff adds or changes (the harness found them)', '', 'Run `lsp_find_references` on each existing one before you approve, and report every caller that was not updated as a blocking finding at the caller\'s file and line. A new member has no callers to check; say so in your summary.', '', fence(signatures.slice(0, 40).join('\n'))]
      : []),
    ...decisionsBlock(decisions, 'verify'),
    ...judgingBlock(disputes),
    '',
    'Every blocking finding must name the file and line (from the diff) and say exactly what to change. Errors in the diagnostics block approval anyway; do not repeat them unless you add something.',
    '',
    'End your final message with exactly one line (valid JSON, no code fence):',
    verdictLine(false),
  ].join('\n');
}

// The design comparison part of the UI verifier's task: the mockup renders and how to compare.
function designBlock({ mockups, renders, screenshotsDir, implementerScreens }) {
  if (!mockups) return [];
  const lines = ['', '### Mockups: compare the app with the design', '', 'Mockup files (absolute paths; the README names the screens and the review changes):', '', mockups, ''];
  if (renders?.ok && renders.entries.length) lines.push(`Renders of every mockup screen and state, made by the harness this round (${renders.cached ? 'reused from an earlier render of the same files' : 'fresh'}):`, '', renders.text, '');
  else lines.push(`The harness could not render the mockups${renders?.error ? ` (${renders.error})` : ''}; read the \`.dc.html\` sources instead.`, '');
  if (implementerScreens?.length) lines.push(`The implementer says it built: ${implementerScreens.join('; ')}.`, '');
  lines.push(
    "For every mockup screen and state this subtask builds (its goal and acceptance criteria say which; leave screens of other subtasks alone), screenshot the app at the matching page and state with the same viewport width, and save it as `actual-<screen>[--<state>].png` in the screenshots directory. Compare it with the render: layout and order of sections, copy and labels (exact text), states (empty, error, validation, confirmation) and the components used. Ignore fonts, sample data and pixel-level spacing.",
    `Each difference is a finding with \`"category": "design"\` and both screenshots: \`"mockup"\` (the render) and \`"actual"\` (yours; also put it in \`"screenshot"\`). Blocking when copy, a label, a state or the layout differs; minor for cosmetic drift. Optional supporting evidence: \`node scripts/implement/mockups.mjs diff <mockup.png> <actual.png> ${screenshotsDir}/diff-<name>.png\` writes a pixel diff (\`"diff"\`); never raise or dismiss a finding on the diff alone.`,
  );
  return lines;
}

export function uiVerifierTask({ key, st, round, maxRounds, diff, checks, diagnostics, webappUrl, screenshotsDir, worktree, slot = null, mockups = null, renders = null, implementerScreens = null, disputes = null, decisions = null, browser = true }) {
  return [
    `Verify subtask "${st.id}" of story ${key} in the running app, round ${round} of ${maxRounds}. You have a fresh context.`,
    '',
    `The app built from this subtask's worktree (${worktree}) is running at ${webappUrl}${slot != null ? ` (test stack slot ${slot}: \`node .factory/bin/factory.mjs teststack --slot ${slot} <command>\`)` : ''}. ${st.scenario ? `The scenario "${st.scenario}" is loaded.` : 'No scenario beyond the base data is loaded: set up the data the criteria need yourself (see Driving the app).'} Save every screenshot under ${screenshotsDir} (it exists; nowhere else). Do not edit source files; the harness discards any change you leave in the worktree.`,
    '',
    ...evidenceBlock({ st, checks, diagnostics, diff }),
    ...decisionsBlock(decisions, 'verify'),
    '',
    ...designBlock({ mockups, renders, screenshotsDir, implementerScreens }),
    ...judgingBlock(disputes),
    '',
    ...(browser
      ? ['Check every acceptance criterion in the browser (see your agent file for how to drive it). Each blocking finding must reference the screenshot that shows it, and the source file and line you believe is responsible when you can tell.']
      : [
          // A Codex member runs in Codex's sandbox, which cannot start a browser (council C9 proof run: Chromium's
          // bootstrap_check_in was denied, so no verdict was possible). It verifies over HTTP instead.
          `Your CLI's sandbox cannot start a browser: do not try Playwright or Chromium. Check every acceptance criterion over HTTP against the running app at ${webappUrl} and its APIs (\`curl\`; a server-rendered page's HTML shows what a shopper sees) and in the code. Save each response you rely on under ${screenshotsDir} as a text file and reference that file as the evidence of each finding, with the source file and line you believe is responsible when you can tell. What only a browser can show (layout, styling, scripts) is the browser members' to judge: do not block on it.`,
        ]),
    '',
    'End your final message with exactly one line (valid JSON, no code fence):',
    verdictLine(true),
  ].join('\n');
}

export function escalationTask({ key, storyFile, st, worktree, branch, outcome, reason, findings, takeoverAllowed, otherOwns }) {
  return [
    `Escalation for story ${key} (story file: ${path.relative(worktree, storyFile)}): subtask "${st.id}" ${outcome === 'blocked' ? 'was reported blocked by its implementer' : 'was not approved by its verifiers'}:\n${reason}`,
    '',
    `Working directory: ${worktree} on ${branch}, which holds the pair's last attempt.`,
    '',
    '### Subtask',
    '',
    specBlock(st),
    '',
    '### All findings from its rounds',
    '',
    // task-builder: its callers route (escalationTask)
    findings.length ? formatFindings(findings) : '(none recorded)',
    '',
    `Other subtasks own: ${otherOwns.length ? otherOwns.join(', ') : '(none)'}. A rewritten subtask's owns must not overlap them.`,
    '',
    'Decide one of:',
    '- `rewrite`: the spec was wrong or too vague. Return a corrected subtask (same id) and change no files; a fresh pair implements it from the story branch. This is its only re-run.',
    takeoverAllowed
      ? '- `takeover`: implement the subtask yourself, now, in this working directory (fix the pair\'s attempt or redo it), staying inside owns (you may return a corrected `owns`), and commit. A fresh verifier then checks your work; its findings come back to you.'
      : '- `takeover` is not available (this story already used its takeover).',
    '- `fail`: the subtask cannot be done as planned (for example the story must be split or an Open Question blocks it).',
    '',
    'Never push, reset, checkout, switch, rebase or touch worktrees. End your reply with exactly one line:',
    'AGENT_RESULT: {"action": "rewrite" | "takeover" | "fail", "reason": "<one sentence>", "subtask": {<full corrected subtask, for rewrite; optional for takeover>}}',
  ].join('\n');
}

export function conflictTask({ key, worktree, branch, subtaskBranch, st, files }) {
  return [
    `Merge conflict in story ${key}: merging subtask "${st.id}" (${subtaskBranch}) into ${branch} in ${worktree} stopped with conflicts in:`,
    ...files.map((f) => `- ${f}`),
    '',
    '### The subtask',
    '',
    specBlock(st),
    '',
    'Resolve every conflict so both sides\' intent survives, `git add` the files and finish the merge with `git commit --no-edit`. Do not abort the merge, reset, checkout, switch or rebase. Run the build afterwards if you can.',
    '',
    'End your reply with exactly one line:',
    'AGENT_RESULT: {"status": "done" | "blocked", "reason": "<one sentence>"}',
  ].join('\n');
}

export function integrationTask({ key, storyFile, branch, worktree, base, plan, notes, decisions = null }) {
  const lines = [
    `Integrate story ${key}: ${path.relative(worktree, storyFile)}`,
    '',
    'You are the orchestrator, running headless under `pipeline implement`, in INTEGRATE mode. Your plan\'s subtasks were implemented by verifier pairs and merged into this branch:',
    '',
    ...plan.subtasks.map((s) => `- ${s.id}: ${s.goal}`),
    '',
    `The worktree (${worktree}) and branch (${branch}, based on ${base}) are your working directory. Make the pieces fit: build, run the existing unit tests of every service touched, fix anything that does not line up across subtasks, then close out the story (Implementation Notes) as your agent file says.`,
    '- Do not create worktrees, switch branches, push, or open a PR. Do not run `pipeline start` or `pipeline done`; the runner does that. Do not spawn subagents.',
    '- Commit your work with clear messages. Anything left uncommitted is committed for you.',
  ];
  lines.push(...decisionsBlock(decisions, 'implement'));
  if (notes?.length) lines.push('', 'Problems the harness found while merging:', '', ...notes.map((n) => `- ${n}`));
  lines.push('', 'End your reply with exactly one line:', `AGENT_RESULT: {"status": "done" | "blocked" | "partial", "reason": "<one sentence>", ${disputeFields}}`);
  return lines.join('\n');
}
