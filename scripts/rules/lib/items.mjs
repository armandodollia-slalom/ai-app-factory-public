// The rule items of an owner review (the story review, GEN-28; the question round, GEN-22; the rules review of the
// codebase pass, GEN-23), through the epic's own chain, called, not copied: a new or changed rule is
// in the rule store as `proposed` with the story as its source (GEN-21), formalised by GEN-24's step and run once
// through GEN-25's proof stage (`stage: 'story'`: proved, refuted or open, never an escalation). A kept rule is listed
// as it is. On a stack without a proof kernel a rule is reviewed in plain words only; with the rules off there are none.
import { sha } from '../../pipeline/lib/util.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { NOT_SUPPORTED, proofApproach } from './approach.mjs';
import { formalise, needsFormalising, readPending, textHash } from './formalise.mjs';
import { proveRule } from './prove.mjs';
import { findRule, historyEntry, nextRuleId, readRules, writeRule } from './store.mjs';
import { rulesOn } from './enabled.mjs';

export const ACTIONS = ['keep', 'change', 'new'];
// Who proposes a new rule, and the source kind it is stored with, by the step that runs the items.
const PROPOSER = { draft: ['story-writer', 'story-writing'], review: ['story-writer', 'question-round'], discover: ['rule-discoverer', 'codebase-pass'] };

// The store's rule for a writer's entry: a new rule written as proposed (the same proposal again in a later round keeps
// its id), or the approved rule it keeps or changes (a change carries the new words, not yet in the store).
function storeRule(config, entry, { key, mode }) {
  if (entry.action !== 'new') {
    const stored = findRule(config, entry.id);
    return stored?.data.status === 'approved' ? { rule: entry.action === 'change' ? { ...stored, text: entry.text } : stored, oldText: stored.text } : { problem: `${entry.id ?? 'a rule'} is not an approved rule of the store` };
  }
  const same = readRules(config).find((r) => r.data?.status === 'proposed' && r.data.source?.ref === key && r.data.title === entry.title);
  const id = same?.id ?? nextRuleId(config);
  const [who, kind] = PROPOSER[mode];
  const rule = { id, data: { id, title: entry.title, status: 'proposed', area: entry.area, ...(entry.enforcedAt?.length ? { enforcedAt: entry.enforcedAt } : {}), source: { kind, ref: key }, history: [historyEntry(who, `proposed for ${key}`)] }, text: entry.text };
  writeRule(config, rule);
  return { rule };
}

// One item: its plain words, and for a new or changed rule the formal statement's read-back and the proof result.
// `cache` keeps an item whose words did not change since an earlier round of the same run.
async function ruleItem(config, entry, { key, mode, run, check, cache }) {
  const { rule, oldText, problem } = storeRule(config, entry, { key, mode });
  if (problem) return { id: entry.id ?? '?', action: entry.action, title: entry.title ?? '', text: entry.text ?? '', supported: false, note: problem };
  const item = { id: rule.id, action: entry.action, title: rule.data.title, text: rule.text, ...(entry.action === 'change' ? { oldText } : {}) };
  // A kept rule is listed as it is, unless it has no formal statement of its current words (approved before it was
  // formalised, or its words changed in a rules review): then it is formalised now, and the owner reviews the statement.
  if (entry.action === 'keep' && !needsFormalising(config, rule)) return item;
  const approach = proofApproach(config, rule);
  if (!approach.supported) return { ...item, supported: false, note: approach.reason ?? NOT_SUPPORTED };
  const words = `${rule.id}:${sha(rule.text, 16)}`;
  if (cache.has(words)) return cache.get(words);
  // A pending statement already written for these words is reused (a later round, or a review asked again): a new
  // draft would need a new review of its own.
  const kept = readPending(config, rule.id);
  const formal = kept?.textHash === textHash(rule) ? { status: 'formalised', pending: kept } : await formalise(config, rule, { run });
  const done = formal.status !== 'formalised' ? { ...item, formal: { status: 'invalid', problems: formal.problems ?? [formal.reason ?? formal.status] } } : { ...item, pending: readPending(config, rule.id), proof: await proveRule(config, rule, { stage: 'story', story: key, run, check }) };
  cache.set(words, done);
  return done;
}

// The items of the writer's `rules.json` entries, plus a keep-or-change item for every approved rule of `required` (the
// rules of the ticket's area in review mode) the writer left out. Nothing when the rules are off.
export async function ruleItems(config, { key, mode, entries, required = [], run, check, cache = new Map() }) {
  if (!rulesOn(config)) return [];
  const known = entries.filter((e) => ACTIONS.includes(e?.action));
  // The question round proposes at most `rules.questionRound.maxQuestions` new rules.
  const extra = known.filter((e) => e.action === 'new').slice(mode === 'review' ? setting(config, 'rules.questionRound.maxQuestions') : Infinity);
  const listed = known.filter((e) => !extra.includes(e));
  const missing = required.filter((r) => !listed.some((e) => e.id === r.id)).map((r) => ({ action: 'keep', id: r.id }));
  const items = [];
  for (const entry of [...listed, ...missing]) items.push(await ruleItem(config, entry, { key, mode, run, check, cache }));
  return items;
}
