// One council round of a stage: the shared entry of the story stage and the council command (the older stages' own
// compositions of the same steps are a follow-up). Every member on its seat (runCouncil), the members' discussion when
// the stage has one (a split ruled by `ruler`, or saved for a person's rulings with `deferRulings`), the merge
// (`protect`); for a stage's round, the harness's own findings added (`extra`, which block it), the findings named and
// the round recorded.
import { runAgentAsync } from './agents.mjs';
import { councilReadOnly, memberRunEnv, memberTask, mergeCouncil, nameFindings, parseAny, recordCouncilRound, runCouncil } from './council.mjs';
import { runIntercomDiscussion } from './intercom.mjs';
import { sha } from './util.mjs';

// The runner of a council's members for a stage on the shared entry (council round 2, CC-17): each member read-only on
// its seat's pool entry (memberRunEnv), the stage's agent and timeout, in `cwd` when the members review another checkout
// than the repository's, its usage recorded with the round (an intercom call as such).
export const memberRunner = (config, { agent, stage, subject, round, timeoutSec, cwd = null }) => (m, task, o) =>
  runAgentAsync(config, { name: agent, task, mode: 'read', ...(cwd ? { cwd } : {}), entry: m.entry, timeoutSec: m.timeoutSec ?? timeoutSec, extraEnv: memberRunEnv(m), intercom: o?.intercom ?? null, usage: { stage, story: subject, round, step: o?.purpose === 'intercom' ? `intercom-${m.name}` : m.name } });

// The members' round and its merge: every member on its seat, their discussion, the merge. Returns the merged result.
export async function councilMerge(config, { stage, subject, round = 1, council, task, run, readOnly = councilReadOnly(config), ruler, deferRulings = false, reviewed = sha(task, 16), protect = null }) {
  const out = await runCouncil({ council, round, retries: config.agent.resultParseRetries, taskFor: (m) => memberTask(task, { council, member: m, round }), run, parse: parseAny, readOnly });
  const intercom = await runIntercomDiscussion({ config, council, results: out.results, subject, stage, round, violation: out.violation, readOnly, reviewed, ruler, run, deferRulings });
  return mergeCouncil(council, out.results, { protect, violation: out.violation, ...(intercom ? { intercom } : {}) });
}

// A stage's whole round: the merge, the harness's `extra` findings (blocking), the findings named and the round recorded.
export async function councilRound(config, { extra = [], step = null, ...opts }) {
  const members = await councilMerge(config, opts);
  const merged = extra.length && !members.error ? { ...members, pass: false, findings: [...extra, ...members.findings] } : members;
  if (!merged.error) nameFindings(merged.findings, `${opts.stage}-r${opts.round ?? 1}`);
  recordCouncilRound(config, { stage: opts.stage, story: opts.subject, step, round: opts.round ?? 1, council: opts.council, merged });
  return merged;
}
