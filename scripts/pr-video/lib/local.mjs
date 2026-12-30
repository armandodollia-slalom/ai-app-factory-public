// `factory pr-video local`: the demo video of a story branch, produced on the machine that runs the pipeline (never in
// CI). The harness runs it after every agent stage and the CI proof, right before the PR opens; the PR's body is then
// written once with the section (implement.mjs preOpenMedia reads it back by head).
//
//   1. the changed e2e specs and the change's scope (frontend: a video; backend: the API summary)
//   2. the test stack (the slot this process holds, TESTSTACK_SLOT), the specs run in demo mode: slow pacing, the drawn
//      cursor, captions, the step log, secrets covered (e2e/demo.ts), with the factory's redaction boundary as detector
//   3. per video: narration, holds, mask boxes, subtitles (.vtt), and the fail-closed secret gate (render.mjs)
//   4. publish: the rendered files and section.md go to the storage branch through the code host (git push to its remote;
//      links from the host adapter's fileUrl), under the branch's folder; the API summary as before
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isolatedEnv } from '../../pipeline/lib/isolation.mjs';
import { redactText, writeText } from '../../pipeline/lib/redact.mjs';
import { runAgent as defaultRunAgent } from '../../pipeline/lib/agents.mjs';
import { log as defaultLog } from '../../pipeline/lib/util.mjs';
import { changeScope } from './api-summary.mjs';
import { changedSpecs, keyFolder, makePreview, publishFolder, recordedTests, renderSection, slug } from './pr-video.mjs';
import { renderVideo } from './render.mjs';
import { appendJsonl } from '../../pipeline/lib/util.mjs';
import { trackerFor } from '../../board/lib/trackers/index.mjs';
import { pruneRunLocal, removeBaseCheckout } from '../../factory/lib/prune.mjs';
import { RUN_CONDITIONS_FILE, metricsFile } from '../../pipeline/lib/state.mjs';
import { apiEvidenceSettings, apiTestOfCase, backendBugs, cardValuesIn, cleanExchange, commentNote, evidenceSection, issueNumberOf, reproductionComment, REPRO_MARKER, scanHits, verifyApiBefore, writeProse } from './api-evidence.mjs';
import { baseCheckout, bugPairSettings, namesCase, testOfCase, uiBugs, verifyBefore } from './bugpair.mjs';
import { automaticScript, caseIdOf, headlineCases, planCases, recordedEvents, scriptSettings, scriptVideos, ticketFor } from './script.mjs';
import { resolveTools } from './tools.mjs';
import { stackChildEnv } from '../../teststack/lib/env.mjs';
import { INSTALL_ROOT, defaultSettings, setting } from '../../pipeline/lib/settings.mjs';
import { keysInText, scenarioName } from '../../pipeline/lib/tickets.mjs';
import { harnessLoadsScenario, loadScenarioFolder } from '../../feature-verification/lib/slots.mjs';

const REDACT_MODULE = path.join(INSTALL_ROOT, 'scripts/pipeline/lib/redact.mjs');
const readJsonFile = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};
export const LOCAL_FOOTER = 'Recorded, narrated and rendered on the machine that ran the pipeline (`factory pr-video local`), then checked for secrets before publishing';

// The tickets' titles by key, from the ticket cache (`<state>/board/<KEY>/story.md`, first line "# KEY: title"), for the
// opening line of each video. Missing cache: the line names the key only.
export function ticketTitles(root, stateDir = '.factory/state') {
  const dir = path.join(root, stateDir, 'board');
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const key of fs.readdirSync(dir)) {
    const file = path.join(dir, key, 'story.md');
    if (!fs.existsSync(file)) continue;
    const first = fs.readFileSync(file, 'utf8').split('\n', 1)[0];
    const m = /^#\s*([^:]+):\s*(.+)$/.exec(first);
    if (m && m[1].trim() === key) out[key] = m[2].trim();
  }
  return out;
}

// `factory teststack <args>` on a slot, synchronously (exit code), with the environment every harness site gives the stack.
export function runStack(config, root, slot, args) {
  const cli = path.join(INSTALL_ROOT, 'scripts/teststack/teststack.mjs');
  // The stack's own report goes to stderr: stdout carries only the calling command's result.
  return spawnSync(process.execPath, [cli, '--root', root, '--slot', String(slot), ...args], { cwd: root, stdio: ['ignore', 2, 2], env: { ...stackChildEnv(config), TESTSTACK_SLOT: String(slot) } }).status ?? 1;
}

// The recording runs the repository's e2e specs: the isolated environment (config.isolation) plus the demo's variables.
export function demoEnv(tools, env = process.env, { tickets = {}, timeoutSec = 900, config = null } = {}) {
  const p = tools.settings.pacing;
  const size = tools.settings.size ?? { width: 1280, height: 720 };
  return {
    ...isolatedEnv(config, env),
    E2E_DEMO: '1',
    E2E_KEEP_VIDEOS: '1',
    E2E_API_LOG: '1',
    E2E_REDACT_MODULE: REDACT_MODULE,
    // The e2e demo fixture paces in milliseconds; the settings are seconds (video.pacing.*Sec).
    E2E_DEMO_PACING: JSON.stringify({ stepDelayMs: Math.round(p.stepDelaySec * 1000), holdMs: Math.round(p.holdSec * 1000), typeDelayMs: Math.round(p.typeDelaySec * 1000), cursorMs: Math.round(p.cursorSec * 1000) }),
    E2E_VIDEO_SIZE: `${size.width}x${size.height}`,
    // A spec's own test.setTimeout cannot cut a demo recording short (e2e/fixtures.ts raises it to this floor).
    E2E_DEMO_TIMEOUT_MS: String(Math.round(Number(timeoutSec) * 1000)),
    E2E_DEMO_TICKETS: JSON.stringify(tickets),
  };
}

// Renders every recorded test's video and stages what may be published (stageDir: the storage branch's layout).
// Headline demos (script.mjs headlineCases; all videos with video.script.scope "all") are narrated aloud from the
// demo-narrator agent's script, or from the automatic lines when there is none (the entry says why); the other videos
// are evidence: subtitled with the automatic lines, silent unless video.script.speakEvidence.
export function renderRecorded({ videosDir, stageDir, renderDir, tools, log = defaultLog, env = process.env, root = null, config = {}, key = null, runAgent = null, cases = null, bugs = [], before = null }) {
  const manifestFile = path.join(videosDir, 'manifest.json');
  const manifest = fs.existsSync(manifestFile) ? JSON.parse(fs.readFileSync(manifestFile, 'utf8')) : null;
  const settings = scriptSettings(config);
  const plan = cases ?? (root ? planCases(root, setting(config, 'featureVerification.plansDir')) : []);
  const headline = headlineCases(plan);
  const entries = [];
  const todo = [];
  for (const t of recordedTests(manifest)) {
    const rel = t.videos[0];
    const title = t.titlePath.slice(2).join(' › ') || t.title;
    // Only a passing test is a demo. A failed recording stays on this machine as evidence for agents (the raw video and
    // its keyframes under videosDir); it is never narrated, rendered or published.
    if (!t.ok) {
      entries.push({ title, file: t.file, ok: false, failed: true, kept: path.join(videosDir, rel), blocked: 'the test failed in demo mode, so this recording is not a demo; it is kept on the machine that ran the pipeline as evidence' });
      log(`${t.file}: "${t.title}" failed in demo mode; its recording is kept locally and not published`);
      continue;
    }
    const name = slug(`${path.basename(t.file).replace(/\.spec\.ts$/, '')}--${t.title}`);
    const steps = t.steps && fs.existsSync(path.join(videosDir, t.steps)) ? JSON.parse(fs.readFileSync(path.join(videosDir, t.steps), 'utf8')) : null;
    const isHeadline = headline.has(caseIdOf(t.title) ?? '') && !bugs.some((b) => b.caseIds.includes(caseIdOf(t.title)));
    todo.push({ t, title, name, steps, rel, dir: videosDir, headline: isHeadline, pair: null, scripted: Boolean(steps) && (settings.scope === 'all' || (settings.scope === 'headline' && isHeadline)) });
  }
  // Each UI bug's "before the fix" recording, used only when it failed at the reproduction check (bugpair.mjs).
  const missing = [];
  for (const b of bugs) {
    // The first of the bug's cases, in order, whose before run failed at its reproduction check.
    let chosen = null;
    const verdicts = [];
    for (const caseId of b.caseIds) {
      const afterItem = todo.find((x) => caseIdOf(x.t.title) === caseId);
      const bt = before?.manifest ? testOfCase(before.manifest, caseId) : null;
      const bSteps = bt?.steps && fs.existsSync(path.join(before.dir, bt.steps)) ? JSON.parse(fs.readFileSync(path.join(before.dir, bt.steps), 'utf8')) : null;
      const verdict = beforeError(before, b.key) ? { ok: false, why: `the before run could not be made: ${beforeError(before, b.key)}` } : !afterItem ? { ok: false, why: 'the fixed branch has no passing recording of the reproduction case' } : verifyBefore({ test: bt, steps: bSteps, after: { steps: afterItem.steps }, healthy: before?.healthy });
      verdicts.push([caseId, verdict.why]);
      if (verdict.ok) {
        chosen = { afterItem, bt, bSteps };
        break;
      }
    }
    if (!chosen) {
      const why = beforeError(before, b.key) ? `the before run could not be made: ${beforeError(before, b.key)}` : verdicts.length > 1 ? `none of its ${verdicts.length} browser cases failed at its check on the base (${verdicts.map(([id, w]) => `${id}: ${w}`).join('; ')})` : verdicts[0][1];
      missing.push({ key: b.key, why });
      log(`${b.key}: no before-the-fix video: ${why}`);
      const after = todo.find((x) => caseIdOf(x.t.title) === b.caseIds[0]);
      if (after) Object.assign(after, { headline: true, pair: { key: b.key, side: 'after' }, scripted: settings.scope !== 'none' && Boolean(after.steps) });
      continue;
    }
    const { afterItem, bt, bSteps } = chosen;
    Object.assign(afterItem, { headline: true, pair: { key: b.key, side: 'after' }, scripted: settings.scope !== 'none' && Boolean(afterItem.steps) });
    const name = `${slug(`${b.key}--before-the-fix--${bt.title}`)}`;
    todo.unshift({ t: bt, title: `${bt.titlePath.slice(2).join(' › ') || bt.title}`, name, steps: { ...bSteps, steps: (bSteps.steps ?? []).filter((x) => x.kind !== 'outcome') }, rel: bt.videos[0], dir: before.dir, headline: true, pair: { key: b.key, side: 'before', partner: afterItem.name }, scripted: settings.scope !== 'none' });
  }
  // One narrator run for every scripted video (plus one retry for scripts that failed validation).
  const wanted = todo.filter((x) => x.scripted || (x.headline && settings.scope === 'none'));
  const pairOf = (x) => (x.pair ? { key: x.pair.key, side: x.pair.side, partner: x.pair.side === 'before' ? x.pair.partner : todo.find((y) => y.pair?.key === x.pair.key && y.pair.side === 'before')?.name ?? null } : null);
  const narration = runAgent || settings.scope === 'none'
    ? scriptVideos({ root, config, videos: wanted.map((x) => ({ name: x.name, title: x.t.title, steps: x.steps, key, pair: pairOf(x) })), runAgent, settings, stateDir: config.stateDir, cases: plan, env, log })
    : { scripts: {}, fallback: Object.fromEntries(wanted.map((x) => [x.name, 'no agent runner was given to the video step'])), runs: [] };
  for (const x of todo) {
    const script = narration.scripts[x.name] ?? null;
    const spoken = x.headline || x.scripted || settings.speakEvidence;
    const narrator = { by: script ? 'agent' : 'automatic', why: script ? null : redactText(narration.fallback[x.name] ?? (x.headline || x.scripted ? '' : 'evidence video: automatic subtitles'), { env }).text || null };
    const report = renderVideo({ video: path.join(x.dir, x.rel), steps: x.steps, outDir: renderDir, name: x.name, tools, env, log, script: script ?? (x.pair?.side === 'before' ? beforeScript(x.steps, env) : null), speak: spoken, narrator });
    const entry = { title: x.title, file: x.t.file, ok: x.pair?.side === 'before' ? true : x.t.ok, headline: x.headline || x.scripted, narrator, ...(x.pair ? { pair: { key: x.pair.key, side: x.pair.side, title: ticketFor(root ?? '.', x.pair.key, config.stateDir).title } } : {}), report: path.join(renderDir, `${x.name}.report.json`) };
    if (!report.ok) {
      entries.push({ ...entry, blocked: report.reason, quality: report.quality ?? null });
      log(`${x.t.file}: ${report.reason}`);
      continue;
    }
    fs.copyFileSync(path.join(renderDir, report.video), path.join(stageDir, `${x.name}.webm`));
    fs.copyFileSync(path.join(renderDir, report.subtitles), path.join(stageDir, `${x.name}.vtt`));
    // An evidence video is one line of the section, with no preview.
    const preview = entry.headline && makePreview(path.join(stageDir, `${x.name}.webm`), path.join(stageDir, `${x.name}.gif`), tools.ffmpeg) ? `${x.name}.gif` : null;
    entries.push({ ...entry, video: `${x.name}.webm`, vtt: `${x.name}.vtt`, preview, durationSec: report.durationSec, narration: report.narration ? `${report.narration.voice}, speed ${report.narration.speed}` : null, narrationWhyOff: report.narration ? null : report.narrationWhyOff, rendered: path.join(renderDir, report.video), renderedVtt: path.join(renderDir, report.subtitles), secretCheck: report.secretCheck, quality: report.quality ?? null });
  }
  for (const m of missing) entries.unshift({ title: `${m.key}: before the fix`, file: null, ok: false, headline: true, pair: { key: m.key, side: 'before', title: ticketFor(root ?? '.', m.key, config.stateDir).title }, missing: redactText(m.why, { env }).text });
  entries.narratorRuns = narration.runs;
  return entries;
}

// Why a bug's before run could not be made: the whole run's error, or (harness mode) its ticket's scenario that did not
// load on the base.
const beforeError = (before, key) => before?.error ?? before?.unloaded?.[key] ?? null;

// What a delivery films: its tickets' own cases. A changed spec that names none of them is an older test the change only
// touched (a shared helper moved, say), and filming those took most of one PR's 372 MB. `grep` null: every test of the
// specs, when no ticket is given or no changed spec names a case of theirs.
export function ownTests(root, specs, cases, tickets) {
  const own = cases.filter((c) => c.layer === 'e2e' && (tickets ?? []).includes(c.plan));
  const named = specs.map((spec) => {
    const file = path.join(root, spec);
    const text = own.length && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return { spec, ids: own.filter((c) => namesCase(text, c.id)).map((c) => c.id) };
  }).filter((x) => x.ids.length);
  if (!named.length) return { specs, grep: null, skipped: [] };
  const mine = named.map((x) => x.spec);
  return { specs: mine, grep: [...new Set(named.flatMap((x) => x.ids))].join('|'), skipped: specs.filter((s) => !mine.includes(s)) };
}

const MB = 1024 * 1024;
const entryBytes = (stageDir, e) => [e.video, e.vtt, e.preview].filter(Boolean).reduce((n, f) => n + fs.statSync(path.join(stageDir, f)).size, 0);

// Keeps a PR's videos under `maxMb`: every clone of the repository fetches the storage branch. The last evidence videos
// go first; a headline demo always stays.
export function fitVideos(entries, stageDir, maxMb) {
  let total = entries.reduce((n, e) => n + entryBytes(stageDir, e), 0);
  const left = [];
  for (const e of entries.filter((x) => x.video && !x.headline).reverse()) {
    if (total <= maxMb * MB) break;
    total -= entryBytes(stageDir, e);
    for (const f of [e.video, e.vtt, e.preview].filter(Boolean)) fs.rmSync(path.join(stageDir, f), { force: true });
    Object.assign(e, { video: null, vtt: null, preview: null, blocked: `the PR's videos are kept under ${maxMb} MB (prVideo.maxTotalMb); this one stays on the machine that ran the pipeline` });
    left.push(e);
  }
  return left;
}

// Harness mode: the changed specs by ticket, in order. A spec goes to the first of the PR's tickets (`prTickets`, in
// order) whose plan cases (TC-<KEY>-<n>) it names; a spec that names none of theirs to the ticket of the first other case
// it names (an older ticket's spec the change touched); a spec that names no case to the PR's one ticket (none when the
// PR has several: that group is not recorded, saying why).
function specsByTicket(root, specs, cases, prTickets, grep, log) {
  const ownKey = prTickets.length === 1 ? prTickets[0] : null;
  const groups = new Map();
  for (const spec of specs) {
    const text = fs.existsSync(path.join(root, spec)) ? fs.readFileSync(path.join(root, spec), 'utf8') : '';
    const named = [...new Set(cases.filter((c) => namesCase(text, c.id)).map((c) => c.plan))];
    const mine = prTickets.filter((k) => named.includes(k));
    if (mine.length > 1) log(`${spec} names cases of ${mine.join(', ')}: it is recorded once, after the scenario of ${mine[0]}`);
    const key = mine[0] ?? named[0] ?? ownKey;
    groups.set(key, [...(groups.get(key) ?? []), spec]);
  }
  return [...groups].map(([key, list]) => ({ key, specs: list, grep }));
}

// Harness mode: the bugs' reproduction cases by ticket (one bug can be both a UI and a backend bug).
function reproByTicket(bugs) {
  const groups = new Map();
  for (const b of bugs) {
    const g = groups.get(b.key) ?? { key: b.key, specs: [], caseIds: [] };
    groups.set(b.key, { key: b.key, specs: [...new Set([...g.specs, ...b.specs])], caseIds: [...new Set([...g.caseIds, ...b.caseIds])] });
  }
  return [...groups.values()].map((g) => ({ key: g.key, specs: g.specs, grep: g.caseIds.join('|'), retry: false }));
}

// Harness mode (featureVerification.scenarioLoad "harness": the specs never load a scenario themselves): each group
// ({ key, specs, grep, retry }) is recorded after its ticket's scenario loads on the stack of `stackRoot` (null: this
// checkout's). The scenario is always this checkout's folder, by absolute path, so a bug's base stack gets the branch's
// new scenario. The e2e reporter replaces videosDir on every run, so each group's output moves aside and videosDir ends
// with all of them under one manifest. Returns { exitCode (the first failing recording's), unloaded: [{ key, specs,
// why }] }: the groups not recorded, because their scenario did not load.
async function recordByTicket(groups, { root, config, stackRoot, videosDir, record, loadScenario, log }) {
  const parts = `${videosDir}-tickets`;
  // An earlier run's recordings never stand in for a group that was not recorded.
  for (const dir of [videosDir, parts]) fs.rmSync(dir, { recursive: true, force: true });
  const tests = [];
  const unloaded = [];
  let exitCode = 0;
  for (const [i, g] of groups.entries()) {
    const why = g.key
      ? await loadScenario(stackRoot ?? root, path.join(root, setting(config, 'teststack.scenariosDir'), scenarioName(g.key)))
      : 'the harness loads each ticket\'s scenario, and these specs have no ticket (they name no plan case, and the PR has no single ticket)';
    if (why) {
      log(`${g.key ?? 'no ticket'}: ${g.specs.join(', ')} not recorded: ${why}`);
      unloaded.push({ ...g, why: why.split('\n')[0] });
      continue;
    }
    const code = await record(g.specs, g.grep, stackRoot, g);
    if (exitCode === 0 && code !== 0) exitCode = code;
    if (!fs.existsSync(videosDir)) continue;
    fs.mkdirSync(parts, { recursive: true });
    fs.renameSync(videosDir, path.join(parts, String(i)));
    const under = (p) => `${i}/${p}`;
    for (const t of readJsonFile(path.join(parts, String(i), 'manifest.json'))?.tests ?? []) {
      tests.push({ ...t, videos: (t.videos ?? []).map(under), keyframes: (t.keyframes ?? []).map((k) => ({ ...k, path: under(k.path) })), ...(t.steps ? { steps: under(t.steps) } : {}) });
    }
  }
  if (fs.existsSync(parts)) {
    fs.renameSync(parts, videosDir);
    if (tests.length) writeText(path.join(videosDir, 'manifest.json'), `${JSON.stringify({ tests }, null, 2)}\n`);
  }
  return { exitCode, unloaded };
}

// The automatic lines of a before-the-fix recording: the opening says it shows the problem, the failing step says what
// the screen showed instead, and the close names it as the problem the change fixes.
function beforeScript(steps, env) {
  const segs = automaticScript(steps, recordedEvents(steps, { env }));
  if (segs[0]?.role === 'opening') segs[0] = { ...segs[0], text: 'Before the fix: this recording shows the problem the ticket reports.' };
  return [...segs.filter((g) => g.role !== 'close'), { id: 'close', role: 'close', text: 'That is the problem this change fixes.', events: [], auto: true }];
}

// The plan's "Preconditions" of a case, in words (for the ticket's reproduction steps).
function preconditionsOf(file) {
  const text = file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  return (/##\s+Preconditions\s*\n([\s\S]*?)(\n##\s|$)/.exec(text)?.[1] ?? '').replace(/^\s*[-*]\s+/gm, '').replace(/`/g, '').replace(/\s+/g, ' ').trim().slice(0, 500);
}

// Each backend bug's evidence: the case whose base run failed inside its reproduction and whose fixed run passed it,
// its exchanges cleaned (redacted, headers allow-listed, credentials masked, bodies truncated), the wording from the
// narrator (checked against the recording), the ticket's "Reproduction" comment posted or edited in place, and the
// exchanges kept in the run records.
function backendEvidence({ root, config, key, backend, before, afterManifest, settings, runAgent, postComment, env, log, stateDir, renderDir }) {
  const items = [];
  const findings = [];
  for (const b of backend) {
    const ticket = ticketFor(root, b.key, stateDir, { env });
    const verdicts = [];
    let chosen = null;
    for (const id of b.caseIds) {
      const v = beforeError(before, b.key) ? { ok: false, why: `the before run could not be made: ${beforeError(before, b.key)}` } : verifyApiBefore({ before: apiTestOfCase(before.manifest, id), after: apiTestOfCase(afterManifest, id), healthy: before.healthy, beforeFailed: before.exitCode != null && before.exitCode !== 0 && !before.manifest });
      verdicts.push([id, v.why]);
      if (v.ok) {
        chosen = { id, v };
        break;
      }
    }
    if (!chosen) {
      const why = redactText(beforeError(before, b.key) ? `the before run could not be made: ${beforeError(before, b.key)}` : verdicts.length > 1 ? `none of its ${verdicts.length} reproduction cases failed at its check on the base (${verdicts.map(([id, w]) => `${id}: ${w}`).join('; ')})` : verdicts[0][1], { env }).text;
      items.push({ key: b.key, title: ticket.title, ev: { ok: false }, why });
      findings.push({ id: `API-NO-REPRO-${b.key}`, severity: 'minor', title: `The bug ${b.key} could not be reproduced before the fix`, detail: why });
      log(`${b.key}: no before evidence: ${why}`);
      continue;
    }
    const c = b.cases.find((x) => x.id === chosen.id);
    // A card value masked in one exchange is masked where another quotes it (an error message, a later response).
    const echo = cardValuesIn(chosen.v.pairs.flatMap((p) => [p.before, p.after]), { env });
    const pairs = chosen.v.pairs.map((p) => ({ before: cleanExchange(p.before, settings, { env, echo }), after: cleanExchange(p.after, settings, { env, echo }) }));
    // A part the cleaner could not make safe is withheld (fail closed); the delivery says so.
    const withheld = pairs.flatMap((p) => [...(p.before.withheld ?? []), ...(p.after.withheld ?? [])]);
    if (withheld.length) findings.push({ id: `API-EVIDENCE-WITHHELD-${b.key}`, severity: 'minor', title: `Part of the request evidence for ${b.key} was withheld: it could not be cleaned safely of payment card data`, detail: withheld.map((w) => `${w.part}: ${w.reason}`).join('; ') });
    items.push({ key: b.key, title: ticket.title, ticket, case: { title: c.title }, caseId: chosen.id, preconditions: redactText(preconditionsOf(c.file), { env }).text, ev: { ok: true, pairs, base: before.base?.sha ?? null } });
  }
  const ok = items.filter((i) => i.ev.ok);
  const { prose, runs } = writeProse({ config, bugs: ok.map((i) => ({ key: i.key, ticket: i.ticket, case: i.case, preconditions: i.preconditions, pairs: i.ev.pairs })), runAgent, log, env });
  for (const i of ok) {
    i.prose = prose[i.key];
    const body = reproductionComment(i.key, i.ev, i.prose);
    writeText(path.join(renderDir, `${i.key}.reproduction.md`), `${body}\n`);
    const hits = scanHits(body, { env });
    if (hits.length) {
      i.comment = { posted: false, why: `the scan gate flagged ${hits.join(', ')}` };
    } else {
      const issue = issueNumberOf(root, i.key, stateDir);
      try {
        i.comment = issue ? { posted: true, ...postComment(issue, body, { marker: REPRO_MARKER(i.key) }) } : { posted: false, why: 'the ticket has no issue in the ticket cache' };
      } catch (error) {
        i.comment = { posted: false, why: redactText(String(error?.message ?? error).split('\n')[0], { env }).text };
      }
    }
    if (!i.comment.posted) {
      log(`${i.key}: the reproduction comment was not posted: ${i.comment.why}`);
      findings.push({ id: `API-REPRO-COMMENT-${i.key}`, severity: 'minor', title: `The reproduction comment for ${i.key} was not posted on the ticket`, detail: i.comment.why });
    } else if (i.comment.reduced) {
      const dropped = (i.comment.reduced.dropped ?? []).join(', ') || 'sections';
      log(`${i.key}: the reproduction comment was shortened by the tracker's refusal fallback (dropped: ${dropped})`);
      findings.push({ id: `API-REPRO-COMMENT-REDUCED-${i.key}`, severity: 'minor', title: `The reproduction comment for ${i.key} was shortened on the ticket`, detail: `dropped: ${dropped}` });
    }
    writeText(path.join(renderDir, `${i.key}.api-evidence.json`), `${JSON.stringify({ key: i.key, case: i.caseId, base: i.ev.base, pairs: i.ev.pairs, prose: i.prose, comment: i.comment }, null, 2)}\n`);
    try {
      appendJsonl(metricsFile({ root, metricsDir: '.factory/metrics', ...config }, RUN_CONDITIONS_FILE), [{ ts: new Date().toISOString(), story: key, kind: 'api-reproduction', ticket: i.key, case: i.caseId, base: i.ev.base, commentPosted: Boolean(i.comment.posted), ...(i.comment.posted ? {} : { commentWhy: i.comment.why }), ...(i.comment.reduced ? { commentReduced: true, commentDropped: i.comment.reduced.dropped ?? [] } : {}), pairs: i.ev.pairs.map((p) => ({ request: `${p.before.method} ${p.before.path}`, before: p.before.status, after: p.after.status })) }]);
    } catch {
      // never stops the evidence
    }
  }
  return { items, findings, runs };
}

// The whole local step for one story branch. Returns { video, api, entries, note }. Never opens or edits a PR.
// `tickets`: the PR's ticket keys, as the delivery passes them (`--tickets`); null (a manual run) reads the ticket key in
// the branch name.
export async function produceLocal({ root, config, base, key, headSha, host, tickets = null, plans = [], deps = {}, log = defaultLog, env = process.env }) {
  const settings = { ...defaultSettings().prVideo, ...(config.prVideo ?? {}) };
  const tools = deps.tools ?? resolveTools(config, { env });
  const folder = keyFolder(key);
  const scope = deps.scope ?? changeScope(root, base, config);
  const specs = deps.specs ?? changedSpecs(root, base, settings.specPatterns);
  const publish = deps.publish ?? ((opts) => publishFolder(root, opts));
  const sh = deps.sh ?? ((cmd, e) => spawnSync('sh', ['-c', cmd], { cwd: root, env: e, stdio: 'inherit' }).status);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-video-local-'));
  // Local only (the factory's state folder is never committed): the rendered videos stay here for the run's report.
  const renderDir = path.join(root, setting(config, 'stateDir'), 'demo-videos', folder);
  fs.mkdirSync(renderDir, { recursive: true });
  const section = (s) => writeText(path.join(stage, 'section.md'), `<!-- head: ${headSha ?? ''} -->\n${s ?? ''}\n`);
  const fileUrl = (file, opts) => host.fileUrl(file, settings.storageBranch, opts);
  try {
    const stateDir = setting(config, 'stateDir');
    const cases = deps.cases ?? planCases(root, setting(config, 'featureVerification.plansDir'));
    // A delivery shows its own tickets' bugs; another ticket's spec it only touched films nothing.
    const bugCases = tickets ? cases.filter((c) => tickets.includes(c.plan)) : cases;
    const pairSettings = bugPairSettings(config);
    const apiSettings = apiEvidenceSettings(config);
    // Backend bugs whose reproduction case a changed spec runs: their requests are captured before and after the fix,
    // whether or not the change also has a browser-visible part.
    const backend = apiSettings.enabled && specs.length ? backendBugs({ root, cases: bugCases, specs, stateDir }) : [];
    if (!scope.video && !backend.length) {
      // A backend-only change (a backend bug among them) has no browser-visible part: the section says so.
      section(scope.api ? renderSection({ repo: String(host.repo), fileUrl, branch: settings.storageBranch, headSha, note: 'No demo video: this change has no browser-visible part (backend only).', folder, footer: LOCAL_FOOTER }) : '');
      publish({ branch: settings.storageBranch, folder, stageDir: stage, message: `No demo video for ${key}` });
      return { video: null, entries: [], note: 'no frontend change: no demo video' };
    }
    if (!specs.length) {
      const note = `No e2e spec matching \`${settings.specPatterns.join('`, `') || '(prVideo.specPatterns is empty)'}\` changed, so there is no demo video. User-facing changes need one: see the factory's feature-demo-video skill.`;
      section(renderSection({ repo: String(host.repo), fileUrl, branch: settings.storageBranch, headSha, note, folder, footer: LOCAL_FOOTER }));
      publish({ branch: settings.storageBranch, folder, stageDir: stage, message: `Demo video note of ${key}` });
      return { video: 'note', entries: [], note };
    }
    if (scope.video && !tools.ffmpeg) throw new Error('no ffmpeg for the demo video: run `factory video install` (or set video.ffmpeg)');
    const bugs = scope.video && pairSettings.enabled ? uiBugs({ root, cases: bugCases, specs, stateDir }) : [];
    const film = ownTests(root, specs, cases, tickets && [...tickets, ...plans]);
    if (film.skipped.length) log(`${key}: not filmed, no case of ${tickets.join(', ')} in them: ${film.skipped.join(', ')}`);
    const videosDir = path.join(root, settings.videosDir);
    const beforeDir = `${videosDir}-before`;
    // `stackRoot`: the checkout whose stack is up; the specs' own stack calls (loading a scenario) go to it.
    const record = (files, grep = null, stackRoot = null, { retry = true } = {}) => sh(`${settings.recordCmd.replace('{specs}', files.map((s) => JSON.stringify(s)).join(' '))}${retry ? '' : ' --retries 0'}${grep ? ` --grep ${JSON.stringify(grep)}` : ''}`, { ...demoEnv(tools, env, { tickets: ticketTitles(root, stateDir), timeoutSec: settings.testTimeoutSec, config }), ...(stackRoot ? { TESTSTACK_ROOT: stackRoot } : {}) });
    // featureVerification.scenarioLoad "harness": each ticket's specs are recorded after its scenario loads (recordByTicket),
    // by default with `teststack load` on the slot this step leased (pr-video.mjs sets TESTSTACK_SLOT when the stack comes up).
    const harness = harnessLoadsScenario(config);
    const loadScenario = deps.loadScenario ?? ((stackRoot, file) => (env.TESTSTACK_SLOT ? loadScenarioFolder(config, { stackRoot, slot: env.TESTSTACK_SLOT, file }) : `The harness could not load the scenario ${path.basename(file)}: this step holds no test-stack slot (TESTSTACK_SLOT is not set)`));
    const byTicket = (groups, stackRoot) => recordByTicket(groups, { root, config, stackRoot, videosDir, record, loadScenario, log: (m) => log(`${key}: ${m}`) });
    const timing = (side, seconds, extra = {}) => {
      try {
        appendJsonl(metricsFile(config, RUN_CONDITIONS_FILE), [{ ts: new Date().toISOString(), story: key, kind: 'demo-recording', side, seconds: Math.round(seconds), ...extra }]);
      } catch {
        // a record that cannot be written never stops the video
      }
    };
    // Bugs first: the reproduction against the application built from the merge base (its own checkout and image tags),
    // on the same slot, then the stack goes down and the fixed branch's comes up.
    const before = { manifest: null, healthy: null, base: null, error: null, exitCode: null, unloaded: {} };
    fs.rmSync(beforeDir, { recursive: true, force: true });
    const reproSpecs = [...new Set([...bugs, ...backend].flatMap((b) => b.specs))];
    const reproCases = [...new Set([...bugs, ...backend].flatMap((b) => b.caseIds))];
    if (reproCases.length) {
      const started = Date.now();
      try {
        before.base = (deps.baseCheckout ?? baseCheckout)(root, base, stateDir, { log: (m) => log(`${key}: ${m}`) });
        const up = deps.stackUp ? await deps.stackUp(before.base.dir) : 0;
        if (up !== 0) throw new Error(`the test stack built from the base ${before.base.sha.slice(0, 7)} did not start (exit ${up})`);
        if (harness) {
          const r = await byTicket(reproByTicket([...bugs, ...backend]), before.base.dir);
          before.exitCode = r.exitCode;
          before.unloaded = Object.fromEntries(r.unloaded.map((u) => [u.key, u.why]));
        } else {
          before.exitCode = await record(reproSpecs, reproCases.join('|'), before.base.dir, { retry: false });
        }
        before.healthy = deps.stackHealthy ? deps.stackHealthy(before.base.dir) : true;
      } catch (error) {
        before.error = String(error?.message ?? error);
        log(`${key}: the before-the-fix run failed: ${before.error}`);
      } finally {
        deps.stackDown?.(before.base?.dir);
        // The before run is over (its recordings are in this checkout): the base checkout it added goes, also after a
        // failure, only with prune.afterDelivery (alpha, off by default; prune.mjs removeBaseCheckout: only that checkout,
        // never forced; `--keep` or prune.keepLocal keeps it).
        if (before.base?.created) await (deps.removeBase ?? ((r, b) => pruneRunLocal(r, (g) => removeBaseCheckout(g, r, b, { stateDir }), { label: key, log })))(root, before.base);
      }
      if (fs.existsSync(videosDir)) fs.renameSync(videosDir, beforeDir);
      before.manifest = readJsonFile(path.join(beforeDir, 'manifest.json'));
      timing('before', (Date.now() - started) / 1000, { bugs: [...bugs, ...backend].map((b) => b.key), base: before.base?.sha ?? null });
    }
    let recorded;
    let unloaded = [];
    const started = Date.now();
    try {
      const up = deps.stackUp ? await deps.stackUp(root) : 0;
      if (up !== 0) throw new Error(`the test stack did not start (exit ${up})`);
      // A backend-only change runs only its bugs' reproduction cases (nothing to film).
      if (harness) {
        const prTickets = tickets?.length ? tickets : [...keysInText(key)].slice(0, 1);
        ({ exitCode: recorded, unloaded } = await byTicket(scope.video ? specsByTicket(root, film.specs, cases, prTickets, film.grep, (m) => log(`${key}: ${m}`)) : reproByTicket(backend), null));
      } else {
        recorded = scope.video ? await record(film.specs, film.grep) : await record(reproSpecs, backend.flatMap((b) => b.caseIds).join('|'), null, { retry: false });
      }
    } finally {
      deps.stackDown?.(root, { release: true });
    }
    timing('after', (Date.now() - started) / 1000);
    if (recorded !== 0) log(`${key}: a demo spec failed (exit ${recorded}); its video is marked failed`);
    const runAgent = deps.runAgent ?? defaultRunAgent;
    const entries = scope.video ? renderRecorded({ videosDir, stageDir: stage, renderDir, tools, log, env, root, config, key, runAgent, cases, bugs, before: { ...before, dir: beforeDir } }) : [];
    // A spec whose ticket's scenario did not load was not recorded: its video is failed, saying why.
    if (scope.video) for (const u of unloaded) for (const spec of u.specs) entries.push({ title: spec, file: spec, ok: false, failed: true, blocked: redactText(u.why, { env }).text });
    const left = fitVideos(entries, stage, settings.maxTotalMb);
    if (left.length) log(`${key}: ${left.length} evidence video(s) left out to keep the PR's videos under ${settings.maxTotalMb} MB`);
    const api = backendEvidence({ root, config, key, backend, before, afterManifest: readJsonFile(path.join(videosDir, 'manifest.json')), settings: apiSettings, runAgent, postComment: deps.postComment ?? ((issue, body, opts) => trackerFor(config).tickets.comment(issue, body, opts)), env, log, stateDir, renderDir });
    const findings = [
      ...entries.filter((e) => e.pair?.side === 'before' && e.missing).map((e) => ({ id: `DEMO-NO-REPRO-${e.pair.key}`, severity: 'minor', title: `The bug ${e.pair.key} could not be shown before the fix`, detail: e.missing })),
      ...api.findings,
    ];
    const noRepro = findings.filter((f) => /^(?:DEMO|API)-NO-REPRO-/.test(f.id));
    const block = pairSettings.requireBefore && noRepro.length ? `${noRepro.map((f) => f.title).join('; ')} (${noRepro.map((f) => f.detail).join('; ')}), and video.bugPair.requireBefore is on` : null;
    const note = scope.video ? (entries.length ? null : 'The changed e2e specs recorded no video (API-only tests have no browser, or the run failed before any test started).') : 'No demo video: this change has no browser-visible part (backend only).';
    const evidence = api.items.length ? evidenceSection(api.items, apiSettings) : '';
    const hits = scanHits(evidence, { env });
    const commentNotes = api.items.map((i) => commentNote(i.key, i.comment, { env })).filter(Boolean);
    const evidenceText = hits.length
      ? ['## Before the fix / After the fix', '', `Not shown: the scan gate flagged the recorded exchanges (${hits.join(', ')}).`, ...(commentNotes.length ? ['', ...commentNotes] : [])].join('\n')
      : evidence;
    section([renderSection({ repo: String(host.repo), fileUrl, branch: settings.storageBranch, headSha, specs: film.specs, videos: entries, note, folder, footer: LOCAL_FOOTER }), evidenceText].filter(Boolean).join('\n\n'));
    publish({ branch: settings.storageBranch, folder, stageDir: stage, message: `Demo videos of ${key}${headSha ? ` at ${headSha.slice(0, 7)}` : ''}` });
    log(`${key}: ${entries.filter((e) => !e.blocked).length} demo video(s) published to ${settings.storageBranch}/${folder}${entries.some((e) => e.blocked) ? `; ${entries.filter((e) => e.blocked).length} not published (the section says why)` : ''}${api.items.length ? `; request evidence for ${api.items.map((i) => i.key).join(', ')}` : ''}`);
    return { video: scope.video ? 'published' : null, entries, note, narratorRuns: [...(entries.narratorRuns ?? []), ...api.runs], findings, block, apiEvidence: api.items.map((i) => ({ key: i.key, ok: Boolean(i.ev?.ok), why: i.why ?? null, case: i.caseId ?? null, comment: i.comment ?? null, prose: i.prose?.by ?? null })) };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
