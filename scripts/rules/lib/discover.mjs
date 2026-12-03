// The pass over the existing code (GEN-23): `factory rules discover [--area <path>]`. The `rule-discoverer` agent finds
// the important areas and proposes the rules each must keep, with the code and test evidence for each and every place
// the code and its tests disagree, searching with graphify and the language-server tools. The harness keeps what it may
// propose (inside `--area`, not in the store, not rejected before, at most `rules.discover.maxRulesPerArea` per area),
// marks the areas important for the question round (GEN-22), writes the rules as proposed, runs each through the
// formalising step and the proof stage where the stack has a kernel (as the story council does), and opens a review
// issue with one owner review comment (kind `rules-review`, one Approve / Change / Reject item per rule).
import { runAgentAsync } from '../../pipeline/lib/agents.mjs';
import { setting } from '../../pipeline/lib/settings.mjs';
import { searchCalls } from '../../pipeline/lib/search-calls.mjs';
import { extractResult } from '../../pipeline/lib/util.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { globsOverlap } from '../../implement/lib/plan.mjs';
import { ruleItems } from './items.mjs';
import { rulesOn } from './enabled.mjs';
import { readAreas, readRejected, readRules, writeAreas } from './store.mjs';
import { rulesReviewComment } from './review.mjs';
import { publishProposals } from './persist.mjs';

export const DISCOVERER = 'rule-discoverer';
const norm = (t) => String(t ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// A proposal the store already has, or the owner rejected: never proposed again.
const known = (list, rule) => list.some((r) => norm(r.text) === norm(rule.text) || norm(r.title) === norm(rule.title));
const inside = (area, p) => !area || globsOverlap(p, area) || globsOverlap(p, `${area.replace(/\/+$/, '')}/**`);

export function discoverTask({ area, max, store, rejected }) {
  const list = (rules) => (rules.length ? rules.map((r) => `- ${r.title}: ${r.text}`).join('\n') : '(none)');
  return [
    '# Propose the rules of this codebase',
    '',
    area ? `Look only in ${area}.` : 'Look at the whole repository.',
    `At most ${max} rules per area.`,
    '',
    '## Rules already in the store (do not propose them again)',
    '',
    list(store),
    '',
    '## Rules the owner rejected (never propose them again)',
    '',
    list(rejected),
  ].join('\n');
}

// What the harness keeps of the agent's answer.
export function keptAreas(raw, { area, max, store, rejected }) {
  const areas = Array.isArray(raw?.areas) ? raw.areas : [];
  return areas
    .filter((a) => typeof a?.path === 'string' && inside(area, a.path))
    .map((a) => ({ path: a.path, why: String(a.why ?? ''), rules: (Array.isArray(a.rules) ? a.rules : []).filter((r) => r?.title && r?.text && !known([...store, ...rejected], r)).slice(0, max) }));
}

// Runs the pass. Returns { status: 'off' | 'nothing' | 'review', areas, issue, items }.
export async function discover(config, { area = null, run = (o) => runAgentAsync(config, o), check, log = () => {} } = {}) {
  if (!rulesOn(config)) return { status: 'off' };
  const ctx = { area, max: setting(config, 'rules.discover.maxRulesPerArea'), store: readRules(config).filter((r) => r.data).map((r) => ({ title: r.data.title, text: r.text })), rejected: readRejected(config) };
  const started = Date.now();
  const res = await run({ name: DISCOVERER, task: discoverTask(ctx), mode: 'read', usage: { stage: 'rules-discover', story: 'rules-discover', step: area ?? 'all' } });
  const searches = searchCalls(config.root, { agent: DISCOVERER, from: started }).length;
  const areas = keptAreas(extractResult(res?.output ?? ''), ctx);
  writeAreas(config, [...readAreas(config).filter((a) => !areas.some((b) => b.path === a.path)), ...areas.map((a) => ({ path: a.path, why: a.why }))]);
  const proposals = areas.flatMap((a) => a.rules.map((r) => ({ ...r, area: [a.path] })));
  if (!proposals.length) return { status: 'nothing', areas, searches };
  const tr = trackerFor(config);
  const issue = tr.tickets.create({ title: `Rules review: ${proposals.length} rule(s) proposed from the code`, body: `The codebase pass (\`factory rules discover${area ? ` --area ${area}` : ''}\`) proposes these rules; the review is the comment below.`, labels: [] });
  const ref = `#${issue.id}`;
  const entries = proposals.map((p) => ({ action: 'new', title: p.title, text: p.text, area: p.area, enforcedAt: p.evidence?.code ?? [] }));
  const items = await ruleItems(config, { key: ref, mode: 'discover', entries, run, check });
  // The proposals, published where the owner's answers are applied (persist.mjs): a CI job's checkout has none.
  const store = publishProposals(config, { ref, ids: items.map((i) => i.id) });
  tr.tickets.comment(issue.id, rulesReviewComment({ ref, areas, items, proposals, searches, store }));
  tr.tickets.update(issue.id, { labels: { add: [config.board.blockedLabel] } });
  log(`${proposals.length} rule(s) proposed in ${areas.length} area(s); the review is on ${ref}.`);
  return { status: 'review', areas, issue: issue.id, items, searches };
}
