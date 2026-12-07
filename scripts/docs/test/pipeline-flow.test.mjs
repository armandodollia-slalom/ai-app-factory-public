// Guards for the pipeline explorer (docs/pipeline-explorer.html) and its data (docs/pipeline-flow.json): every setting is
// the code's (same config path, allowed values and default, read from the code's own defaults and schema modules), every
// doc link resolves, the graph is whole, the page carries the current data and evaluator and loads nothing from the
// network, and the evaluator gives what the runner's rules say for the cases the docs describe.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PATHS, evaluatorScript, extract, inline } from '../build-explorer.mjs';
import * as F from '../lib/flow-eval.mjs';
import { descriptions, matches, segments } from '../../pipeline/lib/settings.mjs';
import { withDesignPhase } from './ac8-flow.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const DOCS = path.join(ROOT, 'docs');
const flow = JSON.parse(fs.readFileSync(PATHS.data, 'utf8'));
const html = fs.readFileSync(PATHS.html, 'utf8');
const node = (id) => flow.nodes.find((n) => n.id === id);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const at = (obj, p) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
const mod = async (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);
const usageOf = async (rel) => {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  return /const USAGE = `([\s\S]*?)`;/.exec(text)?.[1] ?? text;
};
const ev = (input, choices) => F.evaluate(flow, input, choices);
const pathOf = (e) => e.walk.steps.filter((s) => !s.skipped).map((s) => s.node);
const results = (route) => Object.fromEntries(route.achieves.map((r) => [r.id, r.value]));

// ---- settings against the code ----------------------------------------------------------------------------------------

test('every setting matches the code: config path or flag, allowed values and default come from the code', async () => {
  for (const s of flow.settings) {
    assert.ok(Array.isArray(s.checks) && s.checks.length, `${s.id}: no checks against the code`);
    assert.ok(['scenario', 'config', 'cli'].includes(s.kind), `${s.id}: kind`);
    if (s.kind === 'config') assert.ok(s.config, `${s.id}: a config setting names its config path`);
    if (s.kind === 'cli') assert.ok(s.flag, `${s.id}: a CLI setting names its flag`);
    if (s.type === 'enum') assert.ok(s.values.includes(s.default), `${s.id}: default is one of its values`);
    for (const c of s.checks) {
      const where = `${s.id}: ${JSON.stringify(c)}`;
      if (c.json) {
        const value = at(readJson(c.json), c.path);
        if (c.absent) assert.equal(value, undefined, `${where}: expected no default in the file (the code's fallback applies)`);
        else if (c.exists) assert.notEqual(value, undefined, where);
        else if (c.keysInclude) assert.deepEqual(Object.keys(value).filter((k) => s.values.includes(k)).sort(), [...s.values].sort(), where);
        else assert.deepEqual(value, s.default, where);
      } else if (c.module) {
        const m = await mod(c.module);
        assert.ok(c.export in m, `${where}: no export ${c.export}`);
        const value = m[c.export];
        if (c.exists) continue;
        if (c.values) assert.deepEqual(Array.isArray(value) ? value : Object.keys(value), s.values, `${where}: allowed values`);
        else if (c.sectionOf) assert.ok(Object.values(value).some((st) => st.section === c.sectionOf), `${where}: no council stage in section ${c.sectionOf}`);
        else if (c.hasKey) assert.ok(Object.hasOwn(value, c.hasKey), where);
        else if (c.call) {
          const out = value(...c.call);
          assert.deepEqual(c.path ? at(out, c.path) : out, 'expect' in c ? c.expect : s.default, where);
        } else assert.deepEqual(c.path ? at(value, c.path) : value, s.default, where);
      } else if (c.usage) {
        const usage = await usageOf(c.usage);
        if (c.includes) assert.ok(usage.includes(c.includes), `${where}: not in the CLI usage`);
        if (c.flagValues) {
          const m = new RegExp(`${c.flagValues} ([\\w|-]+)`).exec(usage);
          assert.ok(m, `${where}: flag not in the CLI usage`);
          assert.deepEqual(m[1].split('|'), s.values, `${where}: the CLI's values`);
        }
      } else if (c.described) {
        // The settings registry's range: what `factory settings` and the config checks accept.
        const d = descriptions().find((x) => x.name === c.described);
        assert.ok(d, `${where}: not in the settings registry`);
        for (const k of ['min', 'max', 'decimals']) assert.equal(s[k], d[k], `${where}: ${k}`);
        assert.equal(s.type, d.type === 'number' ? 'number' : d.type, `${where}: type`);
      } else if (c.code) {
        const text = fs.readFileSync(path.join(ROOT, c.code), 'utf8');
        if (c.includes) assert.ok(text.includes(c.includes), `${where}: not in the code`);
        if (c.literals) for (const v of s.values) if (!c.except?.[v]) assert.ok(text.includes(`'${v}'`), `${where}: '${v}' is not a literal in the code`);
      } else assert.fail(`${where}: unknown check`);
    }
  }
});

test('the council settings are exactly the council sections of the code: members, rounds and pass score for each', async () => {
  const { COUNCIL_STAGES } = await mod('scripts/pipeline/lib/council-config.mjs');
  const sections = [...new Set(Object.values(COUNCIL_STAGES).map((st) => st.section))];
  const per = flow.settings.filter((s) => /^\w+\.(councilMembers|maxCouncilRounds|councilPassScore)$/.test(s.id));
  assert.deepEqual(per.map((s) => s.id), sections.flatMap((sec) => [`${sec}.councilMembers`, `${sec}.maxCouncilRounds`, `${sec}.councilPassScore`]));
  for (const s of per) assert.equal(s.config, s.id, `${s.id}: its id is its config key`);
  for (const s of per.filter((x) => x.id.endsWith('.councilMembers'))) {
    assert.equal(s.nullable, true, `${s.id}: empty inherits`);
    assert.equal(s.inherits, 'council.members', s.id);
  }
  // Every council step names the section its members sit in.
  // A step with two councils (unit feature verification runs the test plan and test automation stages) has one roster each.
  for (const n of flow.nodes.filter((x) => x.councilStages)) {
    for (const st of n.councilStages) assert.ok(COUNCIL_STAGES[st], `${n.id}: ${st} is a council stage`);
    const sits = n.rosters ? n.rosters.map((r) => r.sits) : [n.sits];
    assert.deepEqual(sits, [...new Set(n.councilStages.map((st) => `members.${COUNCIL_STAGES[st].section}`))], `${n.id}: sits`);
  }
  const { CLEAN_CODE_SEAT } = await mod('scripts/pipeline/lib/council-config.mjs');
  assert.deepEqual(flow.fixedSeats.map((x) => x.id), [CLEAN_CODE_SEAT]);
});

test('a stage\'s council members fall back to council.members; empty means inherit, and numbers keep their decimals', () => {
  const members = flow.settings.find((s) => s.id === 'prCheck.councilMembers');
  const pass = flow.settings.find((s) => s.id === 'prCheck.councilPassScore');
  assert.equal(F.coerce(members, ''), null);
  assert.equal(F.coerce(members, '4'), 4);
  assert.equal(F.coerce(members, '40'), 10, 'clamped to the registry\'s max');
  assert.equal(F.coerce(pass, '8.75'), 8.8);
  assert.equal(F.coerce(pass, 'x'), pass.default);
  assert.equal(F.resolve(flow, {}).facts['members.prCheck'], 1);
  assert.equal(F.resolve(flow, { 'council.members': 3 }).facts['members.prCheck'], 3);
  assert.equal(F.resolve(flow, { 'council.members': 3, 'prCheck.councilMembers': 1 }).facts['members.prCheck'], 1);
  assert.equal(F.resolve(flow, { 'council.members': 2 }).facts['seated.testPlan'], true);
});

test('every number setting takes exactly the range the settings registry accepts', () => {
  const registry = descriptions();
  for (const s of flow.settings.filter((x) => x.config && x.type === 'number')) {
    const d = registry.find((x) => matches(segments(x.name), segments(s.config)));
    assert.ok(d, `${s.id}: ${s.config} is in the settings registry`);
    for (const k of ['min', 'max', 'decimals']) assert.equal(s[k], d[k], `${s.id}: ${k} is the registry's`);
  }
  const returns = flow.settings.find((s) => s.id === 'maxBugFixReturns');
  assert.equal(F.coerce(returns, '25'), 25, 'no cap the runner does not have');
});

test('a setting that applies only under another is left out of the copied config when that one is off', () => {
  assert.deepEqual(F.configFragment(flow, { analysisBounces: 3 }), {}, 'analysis off: no analysis section');
  assert.deepEqual(F.configFragment(flow, { analysis: true, analysisBounces: 3 })['.factory/config.json'].analysis, { maxFixRounds: 3 });
  assert.deepEqual(F.configFragment(flow, { 'implement.ci.wait.enabled': false }), F.configFragment(flow, {}), 'an unknown id is ignored');
  assert.equal(F.configFragment(flow, { ciWaitEnabled: false, ciMaxFixRounds: 4 })['.factory/config.json'].implement.ci.maxFixRounds, undefined, 'CI wait off: no CI fixing rounds');
});

test('the branch-pipeline capability of each CI system is the adapter\'s', async () => {
  const { CI_PROVIDERS } = await mod('scripts/pipeline/lib/products.mjs');
  assert.deepEqual(Object.keys(flow.branchPipelines).filter((k) => !k.startsWith('$')), CI_PROVIDERS);
  const fact = flow.facts.find((f) => f.id === 'branchPipelines').is.any[0].in[1];
  for (const p of CI_PROVIDERS) {
    if (p === 'custom') {
      assert.equal(flow.branchPipelines.custom, null, 'custom: declared by the adapter');
      continue;
    }
    const { CAPABILITIES } = await mod(`scripts/pipeline/lib/ci/${p}.mjs`);
    assert.equal(flow.branchPipelines[p], CAPABILITIES.branchPipelines, p);
    assert.equal(fact.includes(p), CAPABILITIES.branchPipelines === true, `${p}: the branchPipelines fact`);
  }
});

// ---- doc links ---------------------------------------------------------------------------------------------------------

// GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens, repeats numbered.
export function anchorsOf(markdown) {
  const out = new Set();
  const seen = new Map();
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) continue;
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = m[1].toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

const checkLink = (link, from = DOCS) => {
  const [file, anchor] = link.split('#');
  const abs = path.resolve(from, file);
  assert.ok(fs.existsSync(abs), `${link}: ${path.relative(ROOT, abs)} does not exist`);
  if (anchor) assert.ok(anchorsOf(fs.readFileSync(abs, 'utf8')).has(anchor), `${link}: no heading #${anchor} in ${path.relative(ROOT, abs)}`);
};

test('every doc link and anchor in the data resolves to a file and heading', () => {
  for (const x of [...flow.settings, ...flow.nodes]) {
    assert.ok(x.doc && !/^[a-z]+:/i.test(x.doc), `${x.id}: a relative doc link`);
    checkLink(x.doc);
  }
});

test('the page\'s own relative links resolve', () => {
  const links = [...html.matchAll(/href="([^"#][^"]*)"/g)].map((m) => m[1]);
  assert.ok(links.length >= 2);
  for (const l of links) checkLink(l);
});

// ---- the graph is whole ------------------------------------------------------------------------------------------------

const refs = new Set([...flow.settings.map((s) => s.id), ...flow.facts.map((f) => f.id)]);
const conditions = () => [
  ...flow.nodes.map((n) => [n.id, n.when]),
  ...flow.edges.map((e) => [`${e.from}->${e.to}`, e.when]),
  ...flow.decisions.flatMap((d) => d.outcomes.map((o) => [`${d.id}.${o.id}`, o.when])),
  ...flow.entries.map((e) => [`entry ${e.node}`, e.when]),
  ...flow.facts.map((f) => [`fact ${f.id}`, f.is ?? (f.select ? { select: f.select } : { first: f.first })]),
  ...flow.results.flatMap((r) => [[`result ${r.id}`, r.when], [`result ${r.id} applies`, r.applies]]),
  ...flow.normalize.map((r, i) => [`normalize ${i}`, r.when]),
  ...flow.settings.map((s) => [`setting ${s.id}`, s.onlyWhen]),
];

test('ids are unique and every reference exists', () => {
  const ids = [...flow.nodes.map((n) => n.id), ...(flow.spineGroups ?? []).map((g) => g.id)];
  assert.equal(new Set(ids).size, ids.length, 'node and group ids are unique');
  for (const d of flow.decisions) assert.equal(d.id, d.at, `${d.id}: a decision carries its step's id`);
  for (const g of flow.spineGroups ?? []) for (const id of g.members) assert.equal(node(id)?.kind, 'exit', `${g.id}: ${id} is an exit`);
  assert.equal(new Set(flow.settings.map((s) => s.id)).size, flow.settings.length, 'setting ids are unique');
  for (const id of ids) assert.match(id, /^[a-z][A-Za-z0-9]{1,15}$/, `${id}: a short id`);
  for (const [where, c] of conditions()) for (const r of F.refsOf(c)) assert.ok(refs.has(r), `${where}: unknown reference ${r}`);
  for (const n of flow.nodes) {
    assert.ok(flow.kinds[n.kind], `${n.id}: kind`);
    assert.ok(n.desc && n.label, `${n.id}: label and description`);
    for (const s of n.settings ?? []) assert.ok(flow.settings.some((x) => x.id === s), `${n.id}: unknown setting ${s}`);
    assert.ok(n.lane === null || n.lane === undefined || flow.lanes.includes(n.lane), `${n.id}: lane`);
  }
  for (const e of flow.edges) {
    assert.ok(node(e.from) && node(e.to), `edge ${e.from}->${e.to}`);
    if (e.loop?.budget) assert.ok(flow.settings.some((s) => s.id === e.loop.budget), `edge ${e.from}->${e.to}: budget`);
  }
  for (const d of flow.decisions) {
    assert.equal(node(d.at)?.decision, d.id, `${d.id}: its node names it`);
  }
  for (const n of flow.nodes.filter((x) => x.decision)) assert.ok(flow.decisions.some((d) => d.id === n.decision && d.at === n.id), `${n.id}: decision ${n.decision}`);
});

test('every node is reachable from an entry, and every non-end node leads somewhere', () => {
  const seen = new Set();
  const queue = flow.entries.map((e) => e.node);
  while (queue.length) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    for (const e of flow.edges.filter((x) => x.from === id)) queue.push(e.to);
  }
  assert.deepEqual(flow.nodes.map((n) => n.id).filter((id) => !seen.has(id)), []);
  for (const n of flow.nodes) {
    if (n.kind === 'exit' || n.end || n.kind === 'service') continue;
    assert.ok(flow.edges.some((e) => e.from === n.id && e.type !== 'uses'), `${n.id} leads nowhere`);
  }
});

test('every decision outcome leads somewhere, and only decision nodes branch on outcomes', () => {
  for (const d of flow.decisions) {
    for (const o of d.outcomes) assert.ok(flow.edges.some((e) => e.from === d.at && e.outcome === o.id), `${d.id}.${o.id} leads nowhere`);
  }
  for (const e of flow.edges.filter((x) => x.outcome)) {
    const d = flow.decisions.find((x) => x.at === e.from);
    assert.ok(d?.outcomes.some((o) => o.id === e.outcome), `${e.from}->${e.to}: outcome ${e.outcome} is not one of ${d?.id ?? 'no decision'}`);
  }
  for (const n of flow.nodes.filter((x) => !x.decision)) assert.ok(!flow.edges.some((e) => e.from === n.id && e.outcome), `${n.id} has outcome edges but no decision`);
});

test('every exit says what remains and how to continue', () => {
  const exits = flow.nodes.filter((n) => n.kind === 'exit');
  assert.ok(exits.length >= 10);
  for (const x of exits) {
    for (const k of ['branch', 'ticket', 'pr']) assert.ok(String(x.remains?.[k] ?? '').trim(), `${x.id}: remains.${k}`);
    assert.ok(String(x.continue ?? '').trim(), `${x.id}: continue`);
    assert.ok(Array.isArray(x.outcome) && x.outcome.length, `${x.id}: the run outcome(s)`);
    assert.ok(!flow.edges.some((e) => e.from === x.id && e.type !== 'uses'), `${x.id}: an exit ends the walk`);
  }
});

// ---- phases, stops and the owner's to-do (GEN-5) -----------------------------------------------------------------------

test('every step sits in one phase, every phase is in a board lane, and every stop says what it asks of the owner', () => {
  const phases = new Set(flow.phases.map((p) => p.id));
  assert.equal(phases.size, flow.phases.length, 'phase ids are unique');
  for (const p of flow.phases) assert.ok(flow.lanes.includes(p.lane) && p.label && p.help, `${p.id}: lane, label and help`);
  for (const n of flow.nodes) assert.ok(phases.has(n.phase), `${n.id}: phase ${n.phase}`);
  for (const p of flow.phases) assert.ok(flow.nodes.some((n) => n.phase === p.id), `${p.id}: holds no step`);
  const actions = new Set(flow.stopActions.map((a) => a.id));
  for (const n of flow.nodes.filter((x) => x.kind === 'exit')) assert.ok(actions.has(n.action), `${n.id}: action ${n.action}`);
  for (const n of flow.nodes.filter((x) => x.kind !== 'exit')) assert.equal(n.action, undefined, `${n.id}: only a stop has an action`);
  for (const k of Object.keys(flow.kinds)) assert.ok(flow.kinds[k].you, `kind ${k}: what you do here`);
});

test('an exit raised at a step sits in that step\'s phase or a later one', () => {
  const order = Object.fromEntries(flow.phases.map((p, i) => [p.id, i]));
  for (const x of flow.nodes.filter((n) => n.kind === 'exit')) {
    const from = flow.edges.filter((e) => e.to === x.id).map((e) => order[node(e.from).phase]);
    if (from.length) assert.ok(order[x.phase] >= Math.min(...from), `${x.id}: in ${x.phase}, raised from earlier phases only`);
  }
});

test('every setting has a plain name, never its config key, flag or environment variable', () => {
  for (const s of flow.settings) {
    assert.ok(s.label && /^[A-Z]/.test(s.label), `${s.id}: a capitalised plain name`);
    for (const key of [s.id, s.config, s.flag, s.env].filter(Boolean)) assert.notEqual(s.label, key, `${s.id}: the name is the key`);
    assert.doesNotMatch(s.label, /[A-Za-z][a-z]+[A-Z][a-z]|\.|--|_/, `${s.id}: "${s.label}" reads like code`);
  }
});

test('the presets walk exactly as before the redesign (AC 6), with one correction: a bug-fix PR is released from its hold', () => {
  const before = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/preset-walks.json'), 'utf8'));
  for (const [id, want] of Object.entries(before)) {
    const p = flow.presets.find((x) => x.id === id);
    assert.ok(p, `preset ${id} is kept`);
    const e = ev(p.values);
    // The capture predates council finding SOL-6: a gated bug-fix PR opens held until its rating is published
    // (implement.mjs holdAtOpen) and is released when green (afterOpen releaseAll), so its walk passes the release
    // right after the PR checks. Nothing else moves, and every end stays where it was.
    const released = e.facts.bugUnit ? want.path.flatMap((step) => (step === 'checks' ? ['checks', 'ready'] : [step])) : want.path;
    assert.deepEqual({ path: pathOf(e), end: e.walk.end, endKind: e.walk.endKind, lane: e.walk.lane }, { ...want, path: released }, id);
  }
});

test('the owner\'s to-do: what comes before, at the PR and on a stop, from the selected walk', () => {
  const ids = (e) => Object.fromEntries(F.todoFor(flow, e).map((m) => [m.id, m.items.map((i) => i.node ?? i.action)]));
  assert.deepEqual(ids(ev({})), { before: ['run'], pr: ['doneNoPr'], failed: ['answer', 'fix'] });
  const rules = flow.presets.find((p) => p.id === 'rules-on').values;
  const rulesOn = ids(ev(rules));
  assert.deepEqual(rulesOn.before, ['run', 'proofs'], 'rules on: keep the rules approved');
  assert.deepEqual(rulesOn.failed, ['answer', 'fix', 'decide'], 'a skipped ticket asks nothing');
  assert.deepEqual(F.needsFor(flow, ev(rules)).info.filter((i) => i.possible).map((i) => i.node), ['storyWriting', 'hold'], 'the rules review and the hold may come');
  for (const choice of [{ questionRound: 'review' }, { plan: 'rules' }]) assert.deepEqual(ids(ev(rules, choice)).before, ['run', 'storyWriting', 'proofs'], `${JSON.stringify(choice)}: the walk takes the owner review, so it is a task`);
  assert.deepEqual(ids(ev({ entry: 'story' })).before, ['storyWriting']);
  // The to-do follows the walk, not what the setup could reach: a Low bug that the reader sends to approvals needs a review.
  const full = flow.presets.find((p) => p.id === 'full').values;
  const auto = F.needsFor(flow, ev(full));
  assert.ok(auto.info.some((i) => i.node === 'autoMerge' && !i.possible) && !auto.tasks.some((i) => i.node === 'approval'), 'auto-merge on the walk: nothing to do');
  const approvals = F.needsFor(flow, ev(full, { gate: 'approvals' }));
  assert.ok(approvals.tasks.some((i) => i.node === 'approval'), 'approvals on the walk: review the PR');
  assert.ok(!approvals.info.some((i) => i.node === 'autoMerge'), 'and never "it merges on its own"');
  const stops = F.stopsByAction(flow, ev({ pr: true }));
  const landing = flow.nodes.filter((n) => n.kind === 'exit' && n.lane && ev({ pr: true }).nodes[n.id].state === 'active').map((n) => n.id).sort();
  assert.deepEqual(stops.flatMap((g) => g.stops).sort(), landing, 'every reachable stop that lands a card in a lane is counted once');
  assert.ok(!stops.flatMap((g) => g.stops).includes('skipped'), 'a skipped ticket lands nowhere');
});

test('the PR check names the critics the runner adds beside a council\'s counted members', async () => {
  const { activeLenses, councilLenses } = await mod('scripts/pr-check/lib/loop.mjs');
  // A council whose members cover none of them, on a frontend PR with recordings: the runner adds exactly these.
  const ctx = { video: { videos: ['demo.webm'], unreadable: [] }, isFrontend: true, councilLenses: councilLenses({ members: [{ name: 'a', lens: 'acceptance' }, { name: 'b', lens: 'test-value' }] }) };
  const added = activeLenses(ctx).filter((l) => !Object.keys(ctx.councilLenses).includes(l));
  for (const id of ['prCheck', 'unitPrCheck']) assert.deepEqual(node(id).panel.addedCritics, added, id);
  for (const c of added) assert.match(node('prCheck').panel.added, new RegExp(`the ${c} critic`), c);
});

test('a stop is counted by what the runner asks: a crashed or timed-out test run asks no question', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/board/lib/escalation.mjs'), 'utf8');
  const mechanical = new Set(JSON.parse(/const MECHANICAL = new Set\((\[[^\]]*\])\)/.exec(src)[1].replace(/'/g, '"')));
  for (const x of flow.nodes.filter((n) => n.kind === 'exit' && n.action === 'answer')) {
    for (const o of x.outcome) assert.ok(!mechanical.has(o), `${x.id}: ${o} gets no questions (escalation.mjs MECHANICAL), so it cannot ask for an answer`);
  }
  assert.deepEqual(node('fvCrashed').outcome, ['fv-crashed', 'fv-timed-out']);
  assert.equal(node('fvCrashed').action, 'fix', 'a crashed test run is fixed, not answered');
});

test('a phase asks for a person when the walk passes a person step or a step on the owner\'s to-do in it', () => {
  const ring = (e) => F.phaseView(flow, e).filter((p) => p.person).map((p) => p.id);
  assert.deepEqual(ring(ev({})), ['start', 'verify'], 'write the ticket, then review the branch');
  assert.deepEqual(ring(ev({ pr: true })), ['start', 'gate']);
  assert.deepEqual(ring(ev({ entry: 'story' })), ['story', 'verify']);
  assert.deepEqual(ring(ev({ entry: 'resume', pr: true }, { resume: 'resolved' })), ['start', 'gate'], 'a resolved card: the requeue is the owner\'s');
  assert.deepEqual(ring(ev(flow.presets.find((p) => p.id === 'full').values)), ['start'], 'it merges on its own: no ring at the gate');
});

test('the rings, the to-do and the "needs you" count agree on every preset, either way the rules owner review comes', () => {
  const asked = (e) => F.todoFor(flow, e).filter((m) => m.id !== 'failed').flatMap((m) => m.items);
  for (const p of flow.presets) {
    for (const values of [p.values, { ...p.values, rules: true }]) {
      for (const d of ['questionRound', 'plan']) {
        for (const o of flow.decisions.find((x) => x.id === d).outcomes) {
          const e = ev(values, { [d]: o.id });
          const where = `${p.id}${values.rules ? ' rules on' : ''}, ${d} ${o.id}`;
          const { tasks } = F.needsFor(flow, e);
          const rings = F.phaseView(flow, e).filter((v) => v.person).map((v) => v.id).sort();
          assert.deepEqual(rings, [...new Set(tasks.flatMap((t) => t.phases))].sort(), `${where}: a ring only where a task is`);
          assert.equal(asked(e).length, tasks.length, `${where}: the to-do before the stops is the count the lead gives`);
          const review = pathOf(e).includes('storyWriting') && e.values.entry !== 'story';
          assert.equal(tasks.some((t) => t.title === 'Review the rules of the ticket\'s area'), review, `${where}: the rules review is a task exactly when the walk takes it`);
        }
      }
    }
  }
});

test('a phase or a step added to the data needs no code change (AC 8)', () => {
  const { copy, next } = withDesignPhase(flow);
  const e = F.evaluate(copy, { ticket: 'feature' });
  const design = F.phaseView(copy, e).find((p) => p.id === 'design');
  assert.deepEqual(design.steps, ['sketch']);
  assert.ok(design.walked);
  const at = e.walk.steps.findIndex((s) => s.node === 'sketch');
  assert.ok(at > 0, pathOf(e).join(' > '));
  assert.equal(e.walk.steps[at + 1].node, next, 'the walk goes on where the entry led before');
});

// Configurations that between them switch every node on: the presets, and each of them with one setting changed.
const variations = () => {
  const out = [];
  for (const p of flow.presets) {
    out.push(p.values);
    for (const s of flow.settings) {
      const vals = s.type === 'boolean' ? [true, false] : s.type === 'enum' ? s.values : [s.min ?? 0, s.default];
      for (const v of vals) out.push({ ...p.values, [s.id]: v });
    }
  }
  return out;
};

test('every node runs in some configuration and every exit is reached by some walk', () => {
  const active = new Set();
  const configs = variations();
  for (const c of configs) for (const [id, st] of Object.entries(ev(c).nodes)) if (st.state === 'active') active.add(id);
  assert.deepEqual(flow.nodes.map((n) => n.id).filter((id) => !active.has(id)), []);
  for (const x of flow.nodes.filter((n) => n.kind === 'exit')) {
    const into = flow.edges.filter((e) => e.to === x.id && e.outcome);
    // The outcome into the exit, alone or with the outcome that reaches its decision (a hold is reached only when a
    // check fails after the open).
    const choiceSets = into.flatMap((e) => {
      const own = { [node(e.from).decision]: e.outcome };
      const before = flow.edges.filter((p) => p.to === e.from && p.outcome).map((p) => ({ [node(p.from).decision]: p.outcome, ...own }));
      return [own, ...before];
    });
    const found = configs.some((c) => choiceSets.some((ch) => ev(c, ch).walk.end === x.id));
    assert.ok(found, `${x.id}: no walk ends there`);
  }
});

// ---- the page ----------------------------------------------------------------------------------------------------------

test('the page carries the current data and evaluator (run node scripts/docs/build-explorer.mjs)', () => {
  const now = extract(html);
  assert.deepEqual(now.data, flow, 'the inlined data equals docs/pipeline-flow.json');
  assert.equal(now.evaluator, evaluatorScript(fs.readFileSync(PATHS.evaluator, 'utf8')), 'the inlined evaluator equals scripts/docs/lib/flow-eval.mjs');
  assert.equal(inline(html, { data: fs.readFileSync(PATHS.data, 'utf8'), evaluator: fs.readFileSync(PATHS.evaluator, 'utf8') }), html);
});

test('the page loads nothing from the network: no external script, style, font or image', () => {
  const loads = [
    ...html.matchAll(/<(?:script|img|iframe|source|video|audio|embed)\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/gi),
    ...html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']?([^"'\s>]+)/gi),
    // url(#marker) points inside the page; anything else would load something
    ...html.matchAll(/url\(\s*["'`]?(?!#)([^"'`)]+)/gi),
    ...html.matchAll(/@import\s+["']?([^"';\s]+)/gi),
    ...html.matchAll(/\b(?:fetch|XMLHttpRequest|importScripts|EventSource|WebSocket)\s*\(/g),
  ].map((m) => m[1] ?? m[0]);
  assert.deepEqual(loads, []);
  assert.doesNotMatch(html, /<script[^>]+type=["']module/i, 'classic scripts only (file:// pages cannot use inline module imports)');
  for (const m of html.matchAll(/(?:src|href)\s*=\s*["']([^"']+)/gi)) assert.doesNotMatch(m[1], /^(?:[a-z]+:)?\/\//i, `external reference ${m[1]}`);
});

// ---- the evaluator against the runner's rules -------------------------------------------------------------------------

test('defaults, single feature ticket with --pr: PR check, push, CI proof, open, a person reviews; no rating, no evidence', () => {
  const e = ev({ pr: true });
  const p = pathOf(e);
  for (const id of ['run', 'claim', 'plan', 'verifier', 'review', 'fv', 'prCheck', 'push', 'ownerQ', 'branchCi', 'open', 'checks', 'runDone', 'gate', 'approval', 'merged']) assert.ok(p.includes(id), id);
  for (const id of ['epicPlan', 'triage', 'headScan', 'evidence', 'uiPair', 'apiEvidence', 'apiChanges', 'gatePublish', 'analysisGate', 'analysisFix', 'ready']) assert.notEqual(e.nodes[id].state === 'active' && p.includes(id), true, id);
  assert.equal(e.decisions.gate.default, 'person');
  assert.equal(e.walk.end, 'merged');
  assert.deepEqual(e.walk.steps.filter((s) => s.node === 'testPlan').map((s) => s.lane), ['Testing']);
  assert.equal(e.walk.steps.find((s) => s.node === 'open').lane, 'Pending Review');
});

test('without --pr the run ends done with no PR (the CLI default)', () => {
  const e = ev({});
  assert.equal(e.values.pr, false);
  assert.equal(e.walk.end, 'doneNoPr');
  assert.equal(e.nodes.open.state, 'off');
});

test('UI bug: the before/after pair; requireBefore turns a missing reproduction into demo-video-blocked', () => {
  const base = { ticket: 'ui-bug', changes: 'frontend', pr: true, demoVideo: true };
  const e = ev(base);
  assert.equal(e.nodes.uiPair.state, 'active');
  assert.equal(e.nodes.evidence.state, 'active');
  assert.notEqual(e.nodes.apiEvidence.state, 'active');
  assert.notEqual(e.nodes.apiChanges.state, 'active', 'no backend change: no API changes section');
  assert.ok(pathOf(e).includes('triage'), 'a bug is triaged before the open');
  assert.equal(ev(base, { uiPair: 'missing' }).walk.end, 'merged', 'without requireBefore: a note, the PR opens');
  assert.equal(ev({ ...base, requireBefore: true }, { uiPair: 'missing' }).walk.end, 'videoBlocked');
  assert.equal(ev({ ...base, demoVideo: false }).nodes.uiPair.state, 'skipped', 'no demo video: no pair');
});

test('backend bug: request evidence and API changes, no video; requireBefore stops it on missing API evidence too', () => {
  const base = { ticket: 'backend-bug', changes: 'backend', pr: true, demoVideo: true };
  const e = ev(base);
  assert.equal(e.nodes.apiEvidence.state, 'active');
  assert.equal(e.nodes.apiChanges.state, 'active');
  assert.equal(e.nodes.evidence.state, 'skipped');
  assert.equal(e.nodes.uiPair.state, 'skipped');
  assert.equal(ev({ ...base, requireBefore: true }, { apiEvidence: 'missing' }).walk.end, 'videoBlocked');
});

test('API changes appear for any backend change, mixed frontend and backend included (classifyFiles)', async () => {
  const { classifyFiles } = await mod('scripts/pr-video/lib/api-summary.mjs');
  const project = { services: [{ name: 'api', kind: 'backend', paths: ['api/**'] }, { name: 'web', kind: 'frontend', paths: ['web/**'] }] };
  assert.equal(classifyFiles(['api/a.cs', 'web/b.tsx'], { project }).api, true);
  const e = ev({ ticket: 'feature', changes: 'both', pr: true, demoVideo: true });
  assert.equal(e.nodes.apiChanges.state, 'active');
  assert.equal(e.nodes.evidence.state, 'active');
});

test('a UI bug normalizes a backend-only change to frontend and backend; epics normalize the ticket kind', () => {
  assert.equal(F.resolve(flow, { ticket: 'ui-bug', changes: 'backend' }).values.changes, 'both');
  assert.equal(F.resolve(flow, { entry: 'feature-epic', ticket: 'backend-bug' }).values.ticket, 'feature');
  assert.equal(F.resolve(flow, { entry: 'bug-epic', ticket: 'feature' }).values.ticket, 'ui-bug');
});

test('council off vs on: the same steps run; the config fragment writes the member counts as set', () => {
  const off = ev({ pr: true });
  const seated = { 'architectureReview.councilMembers': 3, 'prCheck.councilMembers': 2 };
  assert.deepEqual(pathOf(ev({ pr: true, ...seated })), pathOf(off));
  assert.deepEqual(pathOf(ev({ pr: true, 'council.members': 3 })), pathOf(off));
  const frag = F.configFragment(flow, { ...seated, 'prCheck.councilPassScore': 9 })['.factory/config.json'];
  assert.deepEqual([frag.architectureReview.councilMembers, frag.prCheck.councilMembers, frag.prCheck.councilPassScore, frag.council], [3, 2, 9, undefined]);
  assert.deepEqual(F.configFragment(flow, { 'council.members': 3 })['.factory/config.json'].council, { members: 3 });
  assert.deepEqual(F.configFragment(flow, {}), {});
});

test('auto-merge: only a bug PR, Low, high confidence, with autoMerge.enabled; otherwise the approvals its severity needs', () => {
  const bug = { ticket: 'ui-bug', pr: true };
  assert.equal(ev(bug).decisions.gate.default, 'auto-merge');
  assert.ok(pathOf(ev(bug)).includes('autoMerge'));
  for (const change of [{ autoMerge: false }, { severity: 'Medium' }, { confidence: 'low' }]) {
    const e = ev({ ...bug, ...change });
    assert.deepEqual(e.decisions.gate.available, ['approvals'], JSON.stringify(change));
    assert.ok(pathOf(e).includes('approval'));
  }
  assert.equal(ev({ ...bug, severity: 'High', 'approvals.High': 2 }).facts.approvalsNeeded, 2);
  assert.deepEqual(ev({ pr: true }).decisions.gate.available, ['person'], 'a feature PR is not rated');
  // No agent after the open: an unreadable rating is published as not assessed, and the walk goes on to the PR's checks.
  const missing = pathOf(ev(bug, { gatePublish: 'missing' }));
  assert.equal(missing[missing.indexOf('gatePublish') + 1], 'checks', 'no saved rating: no triage after the open');
  assert.equal(missing.filter((id) => node(id).kind === 'agent' && missing.indexOf(id) > missing.indexOf('open')).length, 0, 'no agent after the open');
});

test('epic shapes: --prs over a bug epic and a feature epic, the same as the code; --no-plan bypasses units', async () => {
  const { EPIC_PRS, deliveryShape } = await mod('scripts/implement/lib/epic-plan.mjs');
  const tickets = { 'feature-epic': [{ key: 'A-1', type: 'story' }, { key: 'A-2', type: 'story' }], 'bug-epic': [{ key: 'B-1', type: 'bug' }, { key: 'B-2', type: 'bug' }, { key: 'B-3', type: 'story' }] };
  const factOf = (shape) => (shape.kind === 'epic' ? 'shapeEpic' : shape.feature ? 'shapeFeatureGroups' : 'shapeBugGroups');
  for (const entry of Object.keys(tickets)) {
    for (const prs of EPIC_PRS) {
      const shape = deliveryShape(tickets[entry], prs);
      const e = ev({ entry, prs, pr: true });
      assert.equal(e.facts[factOf(shape)], true, `${entry}, ${prs} -> ${factOf(shape)}`);
      for (const other of ['shapeEpic', 'shapeFeatureGroups', 'shapeBugGroups'].filter((f) => f !== factOf(shape))) assert.equal(e.facts[other], false, `${entry}, ${prs}: not ${other}`);
      // The planner runs unless the orchestrator neither groups nor writes a design note (a bug epic, one PR per ticket).
      const plans = shape.kind === 'epic' || shape.planned || shape.feature;
      assert.equal(e.nodes.epicPlan.state === 'active', Boolean(plans), `${entry}, ${prs}: the epic plan`);
    }
  }
  const perTicket = ev({ entry: 'feature-epic', prs: 'per-ticket', pr: true });
  assert.equal(perTicket.nodes.epicPlan.state, 'active', 'one PR per ticket on a feature epic still plans the design note');
  assert.equal(perTicket.nodes.prCheck.state, 'off', 'units skip the per-ticket PR check');
  assert.ok(['unit', 'journeys', 'unitPrCheck', 'parity', 'branchCi', 'open'].every((id) => pathOf(perTicket).includes(id)), 'the journeys are verified');
  assert.equal(perTicket.facts.bugUnit, false, 'feature groups are feature PRs: no rating');
  assert.equal(ev({ entry: 'bug-epic', prs: 'per-ticket', pr: true }).nodes.epicPlan.state, 'skipped', 'a bug epic, one PR per ticket: no planner');
  assert.equal(ev({ entry: 'bug-epic', pr: true }).facts.bugUnit, true, 'bug groups are rated');
  // As the code runs it (epic.mjs runParity) and ci-parity.md says: a feature epic delivered as one PR runs parity first.
  assert.ok(pathOf(ev({ entry: 'feature-epic', prs: 'auto', pr: true })).includes('parity'), 'the feature epic\'s one PR runs parity before it opens (other-34)');
  for (const prs of EPIC_PRS) {
    const perStory = ev({ entry: 'feature-epic', planEpic: false, prs, pr: true });
    assert.equal(perStory.facts.epicRun, false, `--no-plan with --prs ${prs}: no units`);
    assert.ok(pathOf(perStory).includes('prCheck'));
  }
  assert.equal(ev({ entry: 'bug-epic', pr: true }, { journeys: 'failed' }).walk.end, 'unitFailed');
});

test('the runtime branches the charts must show: rules owner review, draft first when no pipeline ran, both councils at unit feature verification', () => {
  // implement.mjs implementStory and orchestrate.mjs after the plan: the question round sends the ticket to its owner.
  assert.deepEqual(flow.edges.filter((x) => x.from === 'questionRound').map((x) => [x.outcome, x.to]), [['clear', 'plan'], ['review', 'storyWriting']]);
  assert.equal(ev({ pr: true }).nodes.questionRound.state, 'skipped', 'rules off: no question round');
  const back = pathOf(ev(flow.presets.find((x) => x.id === 'rules-on').values, { questionRound: 'review' }));
  assert.deepEqual(back.slice(back.indexOf('questionRound'), back.indexOf('questionRound') + 3), ['questionRound', 'storyWriting', 'claim'], 'the owner reviews the story, then it is claimed again');
  // pre-open.mjs proveBeforeOpen: a branch push that ran no pipeline opens a draft, released when its checks are green.
  const none = pathOf(ev({ pr: true }, { branchCi: 'none' }));
  assert.ok(none.indexOf('ready') > none.indexOf('checks'), `draft first after no pipeline: ${none.join(' ')}`);
  assert.ok(!pathOf(ev({ pr: true })).includes('ready'), 'a proven head opens ready, nothing to release');
  // The route keeps what the settings allow apart from what the path did: the setup waits for CI on the branch, the path
  // proved nothing and opened the PR held, then released it.
  const none_ = F.routeFacts(flow, ev({ pr: true }, { branchCi: 'none' }));
  assert.equal(none_.allows.find((f) => f.id === 'proveOnBranch').value, true, 'the settings still wait for CI on the branch');
  assert.deepEqual(results(none_), { provenOnBranch: false, noPipeline: true, opened: true, openedHeld: true, checksGreen: true, released: true });
  // implement.mjs deliverFinished holdAtOpen and afterOpen releaseAll: a gated bug-fix PR opens held until its rating is
  // published and is released when green, on a proven head too. An adopted ready PR has no hold (#12).
  for (const ticket of ['ui-bug', 'backend-bug']) {
    const bug = ev({ ticket, pr: true });
    const p = pathOf(bug);
    assert.deepEqual(p.slice(p.indexOf('open'), p.indexOf('open') + 5), ['open', 'gatePublish', 'checks', 'ready', 'runDone'], `${ticket}: held, rated, released`);
    assert.equal(bug.walk.facts.ratingHold, true);
    assert.equal(ev({ ticket, pr: true }, { ready: 'unconfirmed' }).walk.end, 'releaseUnconf', `${ticket}: an unconfirmed release stops`);
    assert.ok(!pathOf(ev({ entry: 'resume', ticket, pr: true }, { resume: 'adopted-ready' })).includes('ready'), `${ticket}: an adopted ready PR is not released`);
  }
  assert.ok(pathOf(ev({ entry: 'bug-epic', pr: true })).includes('ready'), 'a bug group\'s PR too');
  // epic.mjs epicFv runs both feature verification stages: both councils' settings sit at the unit step.
  const unit = flow.nodes.find((x) => x.id === 'journeys').settings;
  for (const stage of ['testPlan', 'testAutomation']) for (const k of ['councilMembers', 'maxCouncilRounds', 'councilPassScore']) assert.ok(unit.includes(`${stage}.${k}`), `${stage}.${k}`);
});

test('"the route in full" reports a result only when the walk visits the step that establishes it with its success outcome', () => {
  // A result's establishing outcomes are successes: none of them stops the run.
  for (const r of flow.results) {
    for (const b of r.by) {
      const d = flow.decisions.find((x) => x.at === b.node);
      for (const o of b.outcomes) {
        assert.ok(d?.outcomes.some((x) => x.id === o), `${r.id}: ${b.node} has no outcome ${o}`);
        for (const e of flow.edges.filter((x) => x.from === b.node && x.outcome === o)) assert.notEqual(node(e.to).kind, 'exit', `${r.id}: ${b.node}.${o} stops at ${e.to}`);
      }
    }
  }
  // Every preset, and every single-decision outcome on it: a result that says yes has its visit and outcome on the walk.
  // The settings' facts are the setup's own values, never what the walk did.
  let yes = 0;
  for (const p of flow.presets) {
    for (const d of flow.decisions) {
      for (const o of d.outcomes) {
        // As is, with no CI fixing round, and on a CI system without branch pipelines (the PR opens as a draft).
        for (const values of [p.values, { ...p.values, ciMaxFixRounds: 0 }, { ...p.values, ciProvider: 'azure-pipelines' }]) {
          const e = ev(values, { [d.id]: o.id });
          const route = F.routeFacts(flow, e);
          assert.deepEqual(route.allows.map((f) => [f.id, f.value]), flow.facts.filter((f) => !f.walk).map((f) => [f.id, e.facts[f.id]]), `${p.id} ${d.id}=${o.id}: the settings' facts`);
          for (const r of route.achieves.filter((x) => x.value).map((x) => flow.results.find((y) => y.id === x.id))) {
            yes += 1;
            const visit = e.walk.steps.find((s) => !s.skipped && r.by.some((b) => b.node === s.node && b.outcomes.includes(s.outcome)));
            assert.ok(visit, `${p.id} ${d.id}=${o.id}: ${r.id} says yes, but the walk (${pathOf(e).join(' ')}) never achieves it`);
          }
          // The other direction, read from the walk and not from the results' own `by` lists (pre-open.mjs: the PR opens
          // only on a head CI proved green, the first time or after a fixing round, unless no pipeline ran on the push).
          const got = results(route);
          const visits = e.walk.steps.filter((s) => !s.skipped);
          const opens = visits.findIndex((s) => s.node === 'open' && s.outcome === 'opened');
          const proof = visits.slice(0, opens).filter((s) => s.node === 'branchCi' || s.node === 'ciFixRound').at(-1);
          const at = `${p.id} ${d.id}=${o.id} (${pathOf(e).join(' ')})`;
          if (opens >= 0 && proof) {
            assert.equal(got.provenOnBranch, proof.outcome !== 'none', `${at}: opened after ${proof.node}=${proof.outcome}`);
            assert.equal(got.noPipeline, proof.outcome === 'none', `${at}: opened after ${proof.node}=${proof.outcome}`);
          }
          // A release, read from the walk: a walk that reaches the release step, or confirms a hold, lists it, and it says yes
          // exactly when the release is confirmed. A walk that opens a PR and goes from its green checks straight to the end
          // never held it, so it lists none.
          const confirmed = visits.some((s) => s.node === 'ready' && s.outcome === 'confirmed');
          if (visits.some((s) => s.node === 'ready' || (s.node === 'hold' && s.outcome === 'confirmed'))) assert.equal(got.released, confirmed, `${at}: the release is listed and says ${confirmed}`);
          else if (opens >= 0 && visits.some((s, i) => s.node === 'checks' && s.outcome === 'green' && visits[i + 1]?.node === 'runDone')) assert.ok(!('released' in got), `${at}: a PR never held lists no release`);
          if ('released' in got) assert.equal(got.released, confirmed, `${at}: released`);
          // An update is listed only for a PR already open and held, and says yes exactly when the walk updates it.
          if (visits.some((s) => s.node === 'open' && s.outcome === 'updated')) assert.equal(got.updated, true, `${at}: updated`);
          else if (opens >= 0 && !visits.some((s) => s.node === 'reopenHold')) assert.ok(!('updated' in got), `${at}: a freshly opened PR lists no update`);
        }
      }
    }
  }
  assert.ok(yes > 0, 'some result is achieved');
  // CI red on the branch with no fixing round: the run stops before the open, nothing proven, no PR.
  const red = ev({ pr: true, ciMaxFixRounds: 0 }, { branchCi: 'red' });
  assert.equal(red.walk.end, 'ciRed');
  assert.deepEqual(results(F.routeFacts(flow, red)), { provenOnBranch: false, noPipeline: false, opened: false, openedHeld: false, checksGreen: false });
  // CI red on the branch, then the fixing round goes green: the PR opens on the head CI proved again.
  const fixed = ev({ pr: true }, { branchCi: 'red' });
  assert.ok(pathOf(fixed).includes('ciFixRound') && pathOf(fixed).includes('open'), pathOf(fixed).join(' '));
  assert.deepEqual(results(F.routeFacts(flow, fixed)), { provenOnBranch: true, noPipeline: false, opened: true, openedHeld: false, checksGreen: true });
  // A check fails after the open: the PR is held for a fixing round, which goes green, and the hold is released.
  const fixHold = ev({ pr: true }, { checks: 'failed' });
  assert.deepEqual(pathOf(fixHold).slice(pathOf(fixHold).indexOf('checks'), pathOf(fixHold).indexOf('ready') + 1), ['checks', 'hold', 'holdFix', 'ready']);
  assert.equal(results(F.routeFacts(flow, fixHold)).released, true, 'the release after a fixing-round hold');
  // A CI system without branch pipelines: the PR opens as a draft and is marked ready once its checks are green.
  assert.deepEqual(results(F.routeFacts(flow, ev({ pr: true, ciProvider: 'azure-pipelines' }))), { opened: true, openedHeld: true, checksGreen: true, released: true });
  // A UI bug whose release is not confirmed: opened held, checks green, never marked ready.
  const unconf = ev(flow.presets.find((x) => x.id === 'ui-bug').values, { ready: 'unconfirmed' });
  assert.equal(unconf.walk.end, 'releaseUnconf');
  assert.deepEqual(results(F.routeFacts(flow, unconf)), { provenOnBranch: true, noPipeline: false, opened: true, openedHeld: true, checksGreen: true, released: false });
  // A held PR is held because of the open, not before it: a ready feature PR opened on a proven head is not held.
  assert.equal(results(F.routeFacts(flow, ev({ pr: true }))).openedHeld, false);
});

test('a CI system without branch pipelines: no proof before the open, the PR opens as a draft and is marked ready when green', () => {
  const e = ev({ pr: true, ciProvider: 'azure-pipelines' });
  assert.equal(e.facts.draftFirst, true);
  assert.equal(e.nodes.branchCi.state, 'skipped');
  assert.ok(pathOf(e).includes('ready'), 'ready only when green');
  assert.equal(ev({ pr: true, ciProvider: 'custom' }).facts.draftFirst, true);
  assert.equal(ev({ pr: true, ciProvider: 'custom', ciCustomBranchPipelines: true }).facts.proveOnBranch, true);
  const off = ev({ pr: true, ciWaitEnabled: false });
  assert.equal(off.nodes.branchCi.state, 'skipped');
  assert.equal(off.nodes.checks.state, 'skipped');
  assert.equal(off.facts.draftFirst, false, 'ciWaitEnabled off: opens ready, without the proof');
});

test('the failure exits: each stops where the runner stops, with what remains', () => {
  const pr = { pr: true };
  const cases = [
    [pr, { claim: 'skipped' }, 'skipped'],
    [{ entry: 'feature-epic', pr: true }, { epicPlan: 'failed' }, 'epicFailed'],
    [pr, { plan: 'rejected' }, 'implFailed'],
    [pr, { verifier: 'exhausted' }, 'implFailed'],
    [pr, { review: 'escalated' }, 'reviewFailed'],
    [pr, { fv: 'failed' }, 'fvFailed'],
    [pr, { prCheck: 'unresolved' }, 'unresolved'],
    [pr, { parity: 'failed' }, 'notDelivered'],
    [{ pr: true, analysis: true }, { analysisGate: 'blocked' }, 'blocked'],
    [pr, { ownerQ: 'question' }, 'needsDecision'],
    [pr, { ownerQ: 'incomplete' }, 'prcIncomplete'],
    [pr, { branchCi: 'red', ciFixRound: 'red' }, 'ciRed'],
    [{ pr: true, ciMaxFixRounds: 0 }, { branchCi: 'red' }, 'ciRed'],
    [pr, { open: 'refused' }, 'prRefused'],
    [{ ticket: 'ui-bug', pr: true }, { triage: 'failed' }, 'gateAssessFailed'],
    [pr, { checks: 'failed', hold: 'unconfirmed' }, 'holdFailed'],
    [{ pr: true, ciProvider: 'azure-pipelines' }, { ready: 'unconfirmed' }, 'releaseUnconf'],
    [{ entry: 'resume', pr: true }, { resume: 'reopened', reopenHold: 'unconfirmed' }, 'holdFailed'],
    [{ entry: 'resume', pr: true }, { resume: 'held', ready: 'unconfirmed' }, 'releaseUnconf'],
    [{ pr: true, ciMaxFixRounds: 2 }, { checks: 'failed', holdFix: ['again', 'failed'] }, 'heldFailed'],
    [{ pr: true, ciMaxFixRounds: 1 }, { checks: 'failed', holdFix: 'failed' }, 'heldFailed'],
    [{ pr: true, ciMaxFixRounds: 0 }, { checks: 'failed' }, 'heldFailed'],
  ];
  for (const [input, choices, exit] of cases) {
    const e = ev(input, choices);
    assert.equal(e.walk.end, exit, `${JSON.stringify(choices)} with ${JSON.stringify(input)}`);
    assert.equal(e.walk.lane, node(exit).lane ?? e.walk.steps.at(-2)?.lane ?? null);
  }
  // The owner question is asked after the push, never before it (implement.mjs deliverFinished).
  const q = pathOf(ev(pr, { ownerQ: 'question' }));
  assert.ok(q.indexOf('push') < q.indexOf('ownerQ') && q.at(-1) === 'needsDecision');
  // The PR check's returns loop back once and the walk still delivers.
  const back = ev(pr, { prCheck: 'production' });
  assert.equal(pathOf(back).filter((id) => id === 'pairs').length, 2);
  assert.equal(back.walk.steps.find((s) => s.node === 'pairs' && s.visit === 2).lane, 'In Progress');
  assert.equal(back.walk.end, 'merged');
  assert.ok(!ev({ pr: true, returnEnabled: false }).decisions.prCheck.available.includes('production'), 'returns off: everything to the fixer');
});

test('resume and requeue re-enter where the run stopped', () => {
  const r = { entry: 'resume', pr: true };
  assert.equal(ev(r).walk.steps[0].node, 'resume');
  const refused = pathOf(ev(r, { resume: 'refused' }));
  assert.ok(!refused.some((id) => ['plan', 'pairs', 'harnessChecks', 'verifier', 'policy', 'review', 'testPlan', 'fv', 'prCheck'].includes(id)), 'pr-refused: no implementation, review or test agents');
  assert.equal(ev(r, { resume: 'refused' }).walk.steps[1].node, 'analysisGate', 'replayed from the analysis gate (skipped without analysis) and the push');
  assert.equal(refused[1], 'push');
  assert.equal(pathOf(ev({ ...r, analysis: true }, { resume: 'refused' }))[1], 'analysisGate');
  assert.equal(pathOf(ev(r, { resume: 'ci-wait' }))[1], 'checks');
  assert.equal(pathOf(ev(r, { resume: 'held' }))[1], 'checks', 'an unconfirmed hold or release resumes at the CI wait');
  assert.equal(ev(r, { resume: 'gate-failed' }).walk.steps[1].node, 'analysisGate', 'gate-assessment-failed replays the delivery');
  assert.equal(pathOf(ev(r, { resume: 'approved' }))[1], 'testPlan');
  assert.deepEqual(pathOf(ev(r, { resume: 'resolved' })).slice(1, 5), ['requeue', 'claim', 'entry', 'plan']);
  assert.deepEqual(pathOf(ev(r, { resume: 'reopened' })).slice(1, 5), ['requeue', 'claim', 'reopenHold', 'entry']);
  // A reviewer who sends the PR back starts the ticket again with the open PR held.
  const sent = ev({ ticket: 'ui-bug', pr: true, severity: 'High' }, { approval: 'sent-back' });
  const p = pathOf(sent);
  assert.ok(p.indexOf('sentBack') > 0 && p.indexOf('reopenHold') > p.indexOf('sentBack'));
  assert.equal(sent.walk.end, 'merged');
});

// ---- routes the docs promise (resume with a hold, re-delivery, bypasses, the post-open fixing loop) ---------------------

test('#12: an adopted draft PR is recorded as a hold and released when green; an adopted ready PR has no hold', () => {
  const r = { entry: 'resume', ticket: 'feature', pr: true };
  const draft = pathOf(ev(r, { resume: 'adopted-draft' }));
  assert.deepEqual(draft.slice(0, 4), ['resume', 'checks', 'ready', 'runDone'], 'the draft is released (marked ready) after a green wait');
  const ready = pathOf(ev(r, { resume: 'adopted-ready' }));
  assert.deepEqual(ready.slice(0, 3), ['resume', 'checks', 'runDone'], 'a ready PR is not released again');
  assert.ok(!ready.includes('ready'));
  // An adopted bug PR publishes its saved rating first, as adoptOpenedPr does, and a failed publish holds it.
  const bug = { entry: 'resume', ticket: 'ui-bug', severity: 'High', pr: true };
  assert.deepEqual(pathOf(ev(bug, { resume: 'adopted-draft' })).slice(0, 3), ['resume', 'gatePublish', 'checks']);
  assert.equal(ev(bug, { resume: 'adopted-ready', gatePublish: 'unheld' }).walk.end, 'holdFailed');
  assert.equal(ev(bug, { resume: 'adopted-draft', gatePublish: 'unpublished' }).walk.end, 'gateAssessFailed');
});

test('no step is switched on or off by a walk fact: only edges and outcomes read them', () => {
  const walkFacts = new Set(flow.facts.filter((f) => f.walk).map((f) => f.id));
  assert.ok(walkFacts.has('heldPr'));
  for (const n of flow.nodes) for (const r of F.refsOf(n.when)) assert.ok(!walkFacts.has(r), `${n.id}: ${r}`);
  for (const e of flow.edges.filter((x) => x.set)) for (const k of Object.keys(e.set)) assert.ok(walkFacts.has(k), `${e.from}->${e.to}: sets ${k}`);
});

test('a green resumed wait with a hold still recorded goes through the release, with the CI wait on or off', () => {
  for (const input of [{ entry: 'resume', pr: true }, { entry: 'resume', pr: true, ciWaitEnabled: false }]) {
    const e = ev(input, { resume: 'held' });
    const p = pathOf(e);
    assert.ok(p.indexOf('ready') > 0 && p.indexOf('ready') < p.indexOf('runDone'), `${JSON.stringify(input)}: release before done`);
    assert.equal(e.walk.end, 'merged');
    assert.equal(ev(input, { resume: 'held', ready: 'unconfirmed' }).walk.end, 'releaseUnconf', `${JSON.stringify(input)}: release-unconfirmed`);
  }
  assert.equal(ev({ entry: 'resume', pr: true, ciWaitEnabled: false }, { resume: 'held' }).walk.steps.find((s) => s.node === 'checks').skipped, true, 'no wait with ciWaitEnabled off');
  // Without a recorded hold a resumed GitHub Actions wait has nothing to release.
  assert.ok(!pathOf(ev({ entry: 'resume', pr: true }, { resume: 'ci-wait' })).includes('ready'));
});

test('a reopened ticket with --pr: requeue, claim, hold confirmed, the same PR updated, then released; without --pr no hold', () => {
  const r = { entry: 'resume', ticket: 'ui-bug', pr: true };
  const e = ev(r, { resume: 'reopened' });
  const p = pathOf(e);
  assert.deepEqual(p.slice(0, 5), ['resume', 'requeue', 'claim', 'reopenHold', 'entry']);
  assert.equal(e.walk.steps.find((s) => s.node === 'open').outcome, 'updated', 'the held PR is updated, never opened twice');
  assert.deepEqual(e.walk.steps.find((s) => s.node === 'open').available, ['updated']);
  assert.ok(p.indexOf('ready') > p.indexOf('open') && p.indexOf('ready') < p.indexOf('runDone'), 'released when green');
  assert.equal(e.walk.end, 'merged');
  assert.equal(ev(r, { resume: 'reopened', reopenHold: 'unconfirmed' }).walk.end, 'holdFailed', 'no agent before a confirmed hold');
  assert.equal(ev(r, { resume: 'reopened', triage: 'failed' }).walk.end, 'gateAssessFailed', 'a held re-delivery can end gate-assessment-failed, its PR still held');
  const local = ev({ ...r, pr: false }, { resume: 'reopened' });
  assert.ok(!pathOf(local).includes('reopenHold'), 'without --pr nothing is held');
  assert.equal(local.walk.end, 'doneNoPr');
  // A resolved ticket with no open PR runs again with nothing held, and opens a new PR.
  const resolved = ev(r, { resume: 'resolved' });
  assert.ok(!pathOf(resolved).includes('reopenHold'));
  assert.equal(resolved.walk.steps.find((s) => s.node === 'open').outcome, 'opened');
  // A PR sent back runs again the same way: held, updated, released.
  const sent = ev({ ticket: 'ui-bug', pr: true, severity: 'High' }, { approval: 'sent-back' });
  const sp = pathOf(sent);
  assert.deepEqual(sp.slice(sp.indexOf('sentBack'), sp.indexOf('sentBack') + 4), ['sentBack', 'requeue', 'claim', 'reopenHold']);
  assert.deepEqual(sent.walk.steps.filter((s) => s.node === 'open').map((s) => s.outcome), ['opened', 'updated']);
});

test('static analysis off: no pre-push analysis gate and no analysis fixing round', () => {
  const off = ev({ pr: true });
  assert.equal(off.nodes.analysisGate.state, 'skipped');
  assert.equal(off.nodes.analysisFix.state, 'off');
  const on = ev({ pr: true, analysis: true }, { analysisGate: 'finding' });
  assert.deepEqual(pathOf(on).filter((id) => ['analysisGate', 'analysisFix', 'push'].includes(id)), ['analysisGate', 'analysisFix', 'analysisGate', 'push']);
});

test('the post-open fixing loop: another round on hold while cycles are left; only an exhausted budget exits', () => {
  const two = { pr: true, ciMaxFixRounds: 2 };
  const e = ev(two, { checks: 'failed', holdFix: ['again', 'green'] });
  const p = pathOf(e);
  assert.equal(p.filter((id) => id === 'holdFix').length, 2, 'two fixing cycles');
  assert.equal(p.filter((id) => id === 'hold').length, 1, 'one hold, kept for the second round');
  assert.equal(e.walk.end, 'merged');
  assert.deepEqual(e.walk.steps.filter((s) => s.node === 'holdFix').map((s) => s.available), [['green', 'again'], ['green', 'failed']], 'failed only once every cycle is used');
  assert.equal(ev(two, { checks: 'failed', holdFix: ['again', 'failed'] }).walk.end, 'heldFailed');
  assert.equal(ev(two, { checks: 'failed', holdFix: 'failed' }).walk.end, 'merged', 'a failure with a cycle left is not offered as the end');
  assert.deepEqual(ev({ pr: true, ciMaxFixRounds: 1 }, { checks: 'failed' }).walk.steps.find((s) => s.node === 'holdFix').available, ['green', 'failed'], 'one round: no second round');
  assert.deepEqual(ev({ pr: true }, { checks: 'failed' }).walk.steps.find((s) => s.node === 'holdFix').available, ['green', 'again'], 'the default, two rounds in all: a second round');
  const back = F.decodeHash(flow, F.encodeHash(flow, two, { holdFix: ['again', 'green'] }));
  assert.deepEqual(back.choices.holdFix, ['again', 'green'], 'a list of outcomes round-trips through the URL hash');
});

// The "removed" view and the step details read the same walk state as the walk: a held PR set on the way, and the visit.
const collapsed = (e, from, outcome) => e.edges.filter((x) => x.from === from && x.outcome === outcome && x.live).flatMap((x) => x.effectiveTos);
const possible = (view) => view.visits.map((v) => v.outcomes.filter((o) => o.possible).map((o) => o.id));

test('removed view: a held resume with the CI wait off still collapses into the release, never straight to done', () => {
  for (const input of [{ entry: 'resume', pr: true, ciWaitEnabled: false }, { entry: 'resume', pr: true }]) {
    const e = ev(input, { resume: 'held' });
    const target = input.ciWaitEnabled === false ? 'ready' : 'checks';
    assert.deepEqual(collapsed(e, 'resume', 'held'), [target], `${JSON.stringify(input)}: the held edge leads where the walk goes`);
    const p = pathOf(e);
    assert.equal(p[1], target, 'the walk agrees');
  }
  // The same edge without a recorded hold (a plain resumed wait) still goes to done with the wait off.
  assert.deepEqual(collapsed(ev({ entry: 'resume', pr: true, ciWaitEnabled: false }, { resume: 'ci-wait' }), 'resume', 'ci-wait'), ['runDone']);
});

test('step details: the outcomes and destinations are those of the walk\'s visit', () => {
  // A reopened ticket's open: only the update of the same PR, and it leads on to the CI wait.
  const re = ev({ entry: 'resume', ticket: 'ui-bug', pr: true }, { resume: 'reopened' });
  const open = F.decisionView(flow, re, 'open');
  assert.equal(open.onWalk, true);
  assert.deepEqual(possible(open), [['updated']], 'no new open, refusal or failed open on a held re-delivery');
  assert.equal(open.visits[0].outcome, 'updated');
  // A fresh delivery's open offers the open and its failures, not the update.
  assert.deepEqual(possible(F.decisionView(flow, ev({ pr: true }), 'open')), [['opened', 'refused', 'failed']]);
  // Two fixing cycles: the first visit offers another round, never the exhausted budget; the second offers it.
  const two = { pr: true, ciMaxFixRounds: 2 };
  assert.deepEqual(possible(F.decisionView(flow, ev(two, { checks: 'failed', holdFix: ['again', 'green'] }), 'holdFix')), [['green', 'again'], ['green', 'failed']]);
  const first = F.decisionView(flow, ev(two, { checks: 'failed' }), 'holdFix');
  assert.equal(first.visits.length, 1);
  assert.equal(first.visits[0].outcomes.find((o) => o.id === 'failed').possible, false, 'first visit of two: budget not spent');
  // A held resume with the wait off: the release's outcomes include release-unconfirmed.
  const held = F.decisionView(flow, ev({ entry: 'resume', pr: true, ciWaitEnabled: false }, { resume: 'held' }), 'ready');
  assert.ok(possible(held)[0].includes('unconfirmed'));
  assert.deepEqual(held.visits[0].outcomes.find((o) => o.id === 'unconfirmed').to, ['releaseUnconf']);
  // Off the walk: what the configuration allows in any walk state, with the budget said.
  const off = F.decisionView(flow, ev(two), 'holdFix');
  assert.equal(off.onWalk, false);
  assert.deepEqual(off.visits[0].outcomes.map((o) => [o.id, o.budget?.kind ?? null]), [['green', null], ['again', 'left'], ['failed', 'used']]);
  // The page draws and details from these, not from the configuration's start state.
  assert.match(html, /E\.decisionView\(flow, ev, n\.id\)/);
  assert.match(html, /e\.effectiveTos/);
});

test('the configuration round-trips through the URL hash, and the command line matches it', () => {
  const input = { entry: 'feature-epic', prs: 'per-ticket', pr: true, 'architectureReview.councilMembers': 3, 'prCheck.councilPassScore': 8.5, maxReturns: 3 };
  const hash = F.encodeHash(flow, input, { prCheck: 'light' }, { view: 'remove' });
  const back = F.decodeHash(flow, hash);
  assert.deepEqual(F.resolve(flow, back.input).values, F.resolve(flow, input).values);
  assert.deepEqual(back.choices, { prCheck: 'light' });
  assert.equal(back.view.view, 'remove');
  assert.equal(F.decodeHash(flow, '#prs=nonsense&prCheck=bogus').input.prs, 'auto', 'invalid values fall back');
  assert.equal(F.cliCommand(flow, input), 'factory implement run --epic <EPIC> --prs per-ticket --pr');
  // --no-plan: a boolean flag on its own, and --prs is left out (it is not used then).
  assert.equal(F.cliCommand(flow, { ...input, planEpic: false }), 'factory implement run --epic <EPIC> --no-plan --pr');
  assert.equal(F.cliCommand(flow, { prs: 'one', pr: true }), 'factory implement run <KEY> --pr', 'a single ticket takes no --prs');
  assert.deepEqual(F.configFragment(flow, { entry: 'feature-epic', prs: 'per-ticket', planEpic: false }), { '.factory/config.json': { implement: { epic: { plan: false } } } });
  assert.deepEqual(F.configFragment(flow, { entry: 'feature-epic', prs: 'per-ticket' }), { '.factory/config.json': { implement: { epic: { prs: 'per-ticket' } } } });
  assert.equal(F.cliCommand(flow, { pr: true, ciMaxFixRounds: 0 }), 'PIPELINE_CI_FIX_ROUNDS=0 factory implement run <KEY> --pr');
  for (const p of flow.presets) assert.ok(F.cliCommand(flow, p.values).startsWith('factory implement '), p.id);
});

test('council discussion: no step without a seated council or without the intercom; with both, one shared step and its four outcomes', () => {
  const view = (e) => Object.fromEntries(F.decisionView(flow, e, 'discussion').visits[0].outcomes.map((o) => [o.id, o.possible ? o.to.sort() : null]));
  assert.notEqual(ev({ pr: true, 'council.intercom.enabled': true }).nodes.discussion.state, 'active', 'one counted member everywhere: no discussion');
  const councilOnly = ev({ pr: true, 'architectureReview.councilMembers': 3 });
  assert.notEqual(councilOnly.nodes.discussion.state, 'active', 'council on, intercom off: no discussion');
  assert.equal(councilOnly.decisions.review.available.includes('owner'), false);

  const both = { pr: true, 'architectureReview.councilMembers': 3, 'council.intercom.enabled': true };
  const e = ev(both);
  assert.equal(e.nodes.discussion.state, 'active');
  assert.ok(e.edges.some((x) => x.from === 'review' && x.to === 'discussion' && x.live), 'the review council uses it');
  assert.equal(e.edges.some((x) => x.from === 'prCheck' && x.to === 'discussion' && x.live), false, 'a stage without a council does not');
  // Settled and "not held or interrupted" continue in the stage; a split here goes to the owner (no model rules in review).
  assert.deepEqual(view(e), { settled: ['councilMerge'], ruled: null, owner: ['reviewFailed'], unavailable: ['councilMerge'] });
  assert.deepEqual(pathOf(e), pathOf(ev({ pr: true })), 'settled: the same steps run');
  assert.equal(ev(both, { review: 'owner' }).walk.end, 'reviewFailed', 'owner question: the review stops for a person');

  // Where a model rules on splits (pairs, PR check), and per stage where an owner question stops.
  const all = { pr: true, 'council.intercom.enabled': true, 'implement.councilMembers': 3, 'testPlan.councilMembers': 3, 'testAutomation.councilMembers': 3, 'prCheck.councilMembers': 3 };
  assert.deepEqual(view(ev({ pr: true, 'council.intercom.enabled': true, 'council.members': 3, 'architectureReview.councilMembers': 1 })), view(ev(all)), 'council.members seats every stage a stage does not override');
  assert.deepEqual(view(ev(all)), { settled: ['councilMerge'], ruled: ['councilMerge'], owner: ['fvFailed', 'implFailed', 'needsDecision'], unavailable: ['councilMerge'] });
  assert.equal(view(ev({ ...all, 'council.intercom.onSplit': 'owner' })).ruled, null, 'onSplit owner: no ruling');
  assert.equal(ev(all, { verifier: 'owner' }).walk.end, 'implFailed');
  assert.equal(ev(all, { testPlan: 'owner' }).walk.end, 'fvFailed');
  assert.equal(ev(all, { fv: 'owner' }).walk.end, 'fvFailed');
  assert.equal(ev(all, { ownerQ: 'question' }).walk.end, 'needsDecision', 'the PR check\'s owner question stops before the PR opens');
  const frag = F.configFragment(flow, both)['.factory/config.json'];
  assert.deepEqual(frag.council.intercom, { enabled: true });
});

test('proven rules (GEN-25, GEN-28): off, no proof stage; on, it runs after the verifier pairs and before the review, and an unproved rule stops at rule-unproved; the story entry ends published or rejected', () => {
  assert.equal(ev({ pr: true }).nodes.proofs.state, 'skipped', 'rules off: the proof stage does not run');
  const on = pathOf(ev({ pr: true, rules: true }));
  assert.ok(on.indexOf('pairs') < on.indexOf('proofs') && on.indexOf('proofs') < on.indexOf('policy'), on.join(' > '));
  const stop = ev({ pr: true, rules: true }, { proofs: 'unproved' });
  assert.equal(stop.walk.end, 'rulesFailed');
  assert.deepEqual(node('rulesFailed').outcome, ['rule-unproved']);
  assert.ok(!pathOf(stop).includes('policy'), 'the review never runs on an unproved rule');
  assert.equal(ev({ entry: 'story' }, { storyWriting: 'rejected' }).walk.end, 'storyRejected');
  assert.ok(pathOf(ev({ entry: 'story' })).includes('storyWriting'));
});
