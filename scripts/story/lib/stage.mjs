// The storyWriting stage (GEN-28): a council drafts a story and its rules from a rough request, and the owner is asked
// once, at the end. One more entry in COUNCIL_STAGES, run by the same council code as every stage (seat selection,
// runCouncil, discussion, mergeCouncil, recordCouncilRound); the stage's own loop is its producer's rounds, as in every
// stage. Led by the `stage-orchestrator` (`storyWriting.orchestrator.*`), which writes the draft itself or delegates it
// to the `story-writer`. The harness's format check (format.mjs) is a blocking finding of a round whatever the members
// scored. In review mode (GEN-22) the story is the owner's and stays as it is: the writer works out the rules only.
import fs from 'node:fs';
import path from 'node:path';
import { READ_TOOL_CLIS, runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { COUNCIL_STAGES } from '../../pipeline/lib/council-config.mjs';
import { councilFor, stageTimeoutSec } from '../../pipeline/lib/council.mjs';
import { councilRound, memberRunner } from '../../pipeline/lib/council-round.mjs';
import { decide, orchestratorRun, producerRun } from '../../pipeline/lib/orchestrator.mjs';
import { selectCouncil, ticketShape } from '../../pipeline/lib/selection.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { writeText } from '../../pipeline/lib/redact.mjs';
import { extractResult, fence, log, readJson, sha } from '../../pipeline/lib/util.mjs';
import { memberBaseRef, memberBases } from '../../pipeline/lib/workspace-bases.mjs';
import { entryFor } from '../../pipeline/lib/pool.mjs';
import { readWorkspace } from '../../pipeline/lib/workspace.mjs';
import { normalizeQuestions, questionSettings } from '../../board/lib/escalation.mjs';
import { readRules } from '../../rules/lib/store.mjs';
import { rulesOn } from '../../rules/lib/enabled.mjs';
import { formatProblems } from './format.mjs';
import { ruleItems } from '../../rules/lib/items.mjs';
import { STAGE } from './review.mjs';

export const WRITER = 'story-writer';
const VERIFIER = COUNCIL_STAGES[STAGE].agent;
export const draftDir = (config, key) => path.join(config.root, setting(config, 'stateDir'), 'story', key);
const readDraft = (dir, name, fallback) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : fallback);

// At a workspace root, the members' code at their base branches (workspace-bases.mjs): computed once per run and set on
// the config until the run ends, so every agent of the stage whose CLI has the read tools gets the read allow-list
// (agents.mjs agentChildEnv). Returns [{ name, ref, dir }].
function workspaceBases(config) {
  if (config.workspace?.member !== null) return [];
  const ws = readWorkspace(config.workspace.root);
  const refs = Object.fromEntries(ws.members.map((m) => [m.name, memberBaseRef(ws, m.name)]));
  config.workspaceBases = memberBases(ws, { config, log, baseRef: (name) => refs[name] });
  return Object.entries(config.workspaceBases).map(([name, dir]) => ({ name, ref: refs[name], dir }));
}

// The members' bases, as the task of an agent of the CLI `cli` names them: the folders, to an agent whose CLI has the read
// tools (agents.mjs READ_TOOL_CLIS), the only ones the allow-list opens; to any other, that it cannot read them.
function basesSection(bases, cli) {
  if (!bases.length) return [];
  if (!READ_TOOL_CLIS.has(cli)) return ['', "## The members' code", '', `Your agent CLI (${cli}) has no Read, Glob or Grep tool, the only way to the members' code, so you cannot read it: work from what this task gives you.`];
  return ['', "## The members' code (read-only)", '', "Each member's base branch, to read with Read, Glob and Grep only (no shell command or edit reaches it):", '', ...bases.map((b) => `- ${b.name} at ${b.ref}, read-only: ${b.dir}`)];
}
const withBases = (task, bases, cli) => [task, ...basesSection(bases, cli)].join('\n');

// The approved rules a writer may keep or change, as the task lists them.
const storeList = (rules) => (rules.length ? rules.map((r) => `- ${r.id} (${r.data.area.join(', ')}): ${r.text}`).join('\n') : '(none)');

export function writerTask({ key, request, decisions, dir, mode, round, findings, approved, required }) {
  return [
    `# ${mode === 'review' ? 'Work out the rules of' : 'Write the story'} ${key}`,
    '',
    `Story: ${key}. Draft folder: ${dir} (write story.md${mode === 'review' ? ' is not yours to change: write rules.json and questions.json only' : ', rules.json and questions.json there'}).`,
    '',
    `## The ${mode === 'review' ? 'story (the owner\'s, as it is)' : 'request'}`,
    '',
    fence(request, 'markdown'),
    ...(decisions ? ['', '## Human decisions (binding requirements)', '', decisions] : []),
    '',
    '## Approved rules in the store',
    '',
    storeList(approved),
    ...(required.length ? ['', `Each of these is in the ticket's area: list it as \`keep\` or \`change\`: ${required.map((r) => r.id).join(', ')}.`] : []),
    ...(round > 1 ? ['', `## The council's findings from round ${round - 1}`, '', ...findings.map((f) => `- ${f.file ? `${f.file}${f.line ? `:${f.line}` : ''}: ` : ''}${f.text ?? f.issue}`)] : []),
  ].join('\n');
}

export function councilTask({ key, request, decisions, draft, items, questions, format }) {
  return [
    `# Review the story ${key} as a member of the ${COUNCIL_STAGES[STAGE].title}`,
    '',
    '## The request',
    '',
    fence(request, 'markdown'),
    ...(decisions ? ['', '## Human decisions (binding requirements)', '', decisions] : []),
    '',
    '## The draft (story.md)',
    '',
    fence(draft, 'markdown'),
    '',
    '## The rules it touches (rules.json)',
    '',
    items.length ? items.map((i) => `- ${i.id} (${i.action}): ${i.text}${i.pending ? `\n  Read-back: ${i.pending.readBack}; assumptions: ${(i.pending.assumptions ?? []).map((a) => `${a.formal}: ${a.text}`).join('; ') || 'none'}; proof: ${i.proof?.status}` : ''}`).join('\n') : '(none)',
    '',
    '## Its questions for the owner',
    '',
    questions.length ? questions.map((q) => `- ${q.title}`).join('\n') : '(none)',
    ...(format.length ? ['', "## The harness's format check (each is already a blocking finding)", '', ...format.map((p) => `- ${p}`)] : []),
  ].join('\n');
}

const formatFinding = (problem) => ({ id: `format:${sha(problem, 8)}`, severity: 'blocking', lens: 'acceptance', file: 'story.md', text: `format check: ${problem}`, members: ['harness'] });

// One council round on the draft, through the shared council entry (council-round.mjs): the stage's seats, each member
// on its pool entry, merged and recorded like every stage. The harness's format problems are blocking findings of the
// round, recorded with the members'.
function storyCouncilRound(config, { council, key, round, task, runMember, format, bases }) {
  const runOne = runMember ?? memberRunner(config, { agent: VERIFIER, stage: STAGE, subject: key, round, timeoutSec: stageTimeoutSec(config, STAGE) });
  // Each member's review task names the bases as its CLI can use them; a discussion turn is the room's own task.
  const run = (m, t, o) => runOne(m, o?.purpose === 'intercom' ? t : withBases(t, bases, m.cli), o);
  const ruler = (t) => runAgentAsync(config, { ...orchestratorRun(config, STAGE), task: t, mode: 'read', usage: { stage: STAGE, story: key, round, step: 'intercom-ruling' } });
  return councilRound(config, { stage: STAGE, subject: key, round, council, task, run, ruler, extra: format.map(formatFinding) });
}

// One round: the producer writes (or revises) the draft, the rule items are worked out, the format is checked, the
// council sits. Returns the round's state.
async function storyRound(c, round, findings) {
  const task = writerTask({ key: c.key, request: c.request, decisions: c.decisions, dir: c.dir, mode: c.mode, round, findings, approved: c.approved, required: c.required });
  const producer = producerRun(c.config, { agent: WRITER, task, selfDo: c.who.decision === 'self' ? c.who : null });
  const writer = await c.run({ ...producer, task: withBases(producer.task, c.bases, entryFor(c.config, producer).cli), mode: 'write', usage: { stage: STAGE, story: c.key, round, step: 'write' } });
  const draft = readDraft(c.dir, 'story.md', '');
  const items = await ruleItems(c.config, { key: c.key, mode: c.mode, entries: readJson(path.join(c.dir, 'rules.json'), []), required: c.required, run: c.run, check: c.check, cache: c.cache });
  const questions = normalizeQuestions({ questions: readJson(path.join(c.dir, 'questions.json'), []) }, { max: questionSettings(c.config).maxQuestions });
  const format = formatProblems(draft, c.key);
  const merged = await storyCouncilRound(c.config, { council: c.council, key: c.key, round, task: councilTask({ key: c.key, request: c.request, decisions: c.decisions, draft, items, questions, format }), runMember: c.runMember, format, bases: c.bases });
  return { draft, items, questions, findings: merged.findings ?? [], merged, rounds: round, summary: String(extractResult(writer?.output ?? '')?.summary ?? 'not given') };
}

// Runs the stage for one ticket. `request`: the rough request (draft mode) or the story (review mode); `decisions`: the
// owner's earlier answers (binding); `required`: approved rules the writer must list (review mode); `run`: the agent
// runner, `runMember` a council member's (fakes in tests); `check`: the proof stage's checker (prove.mjs).
// Returns { draft, summary, items, questions, council, decision }.
export async function runStoryStage(config, { key, request, decisions = '', mode = 'draft', required = [], run = (o) => runAgentAsync(config, o), runMember = null, check }) {
  const dir = draftDir(config, key);
  fs.mkdirSync(dir, { recursive: true });
  if (mode === 'review') writeText(path.join(dir, 'story.md'), request);
  const bases = workspaceBases(config);
  try {
    return await storyStage(config, { key, request, decisions, dir, mode, required, run, runMember, check, bases });
  } finally {
    delete config.workspaceBases;
  }
}

// The stage once the bases are set (runStoryStage clears them when it ends).
async function storyStage(config, { key, request, decisions, dir, mode, required, run, runMember, check, bases }) {
  await selectCouncil(config, STAGE, { subject: key, shape: ticketShape({ key }), run: (o) => run({ ...o, timeoutSec: 300 }) });
  const council = councilFor(config, STAGE, { subject: key });
  const who = await decide(config, { section: STAGE, stage: 'story writing', story: key, work: mode === 'review' ? `the rules the story ${key} touches` : `the story ${key} from the request`, delegateTo: `the ${WRITER} agent`, context: request, run, guidance: true, cwd: config.root });
  const approved = rulesOn(config) ? readRules(config).filter((r) => r.data?.status === 'approved') : [];
  const cache = new Map();
  const ctx = { config, key, request, decisions, dir, mode, approved, required, run, runMember, check, cache, council, who, bases };
  let state = { findings: [] };
  for (let round = 1; round <= council.maxCouncilRounds; round++) {
    state = await storyRound(ctx, round, state.findings);
    if (state.merged.pass) break;
  }
  const passed = Boolean(state.merged.pass);
  return { ...state, council: { passed, score: state.merged.score ?? null, rounds: state.rounds, members: council.members, findings: state.findings }, ownerQuestions: state.merged.ownerQuestions ?? [], decision: who };
}
