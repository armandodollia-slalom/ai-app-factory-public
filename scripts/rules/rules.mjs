#!/usr/bin/env node
// `factory rules <command>`: the proven rules of epic #48. See docs/ai-pipeline/proven-rules.md.
//
//   check [--json]       the rule store's check (GEN-21): schema, unique ids, areas that exist, approved hashes
//   discover [--area p]  the pass over the existing code (GEN-23): proposed rules, reviewed by the owner one by one
//   gate [--base <ref>] [--seed <n>]   the rule gate on the change (GEN-25, GEN-26): proofs and differential tests
import { parseArgs, runMain } from '../pipeline/lib/cli.mjs';
import { expandHome, isMain, writeJson } from '../pipeline/lib/util.mjs';
import { loadConfig } from '../pipeline/lib/config.mjs';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRule, storeProblems } from './lib/store.mjs';
import { loadPacks } from '../factory/lib/detect.mjs';
import { rulePack } from './lib/approach.mjs';
import { KERNELS } from './lib/kernels.mjs';
import { installLines, installedProblems, kernelHome, rulesToolchains } from './lib/toolchain.mjs';
import { PARSERS_HOME, PARSER_TOOLS, parseOptions, pythonOf, recordParserTools } from './lib/parsed.mjs';
import { recordContent } from './lib/content.mjs';
import { writeAdapter } from './lib/adapter.mjs';
import { rulesOn } from './lib/enabled.mjs';
import { discover } from './lib/discover.mjs';
import { gateReport, rulesGate, ticketWorker } from './lib/gate.mjs';
import { credentialNames, registerConfigSecrets } from '../pipeline/lib/redact.mjs';
import { APPROVALS_FILE, READ } from './lib/approval.mjs';
import { GateGitError, basePins, baseStore, changedSince, gateSelection, gatedRules, trustedConfig } from './lib/select.mjs';

const USAGE = `Usage: factory rules <command> [options]

  check [--json]       check the rule store: every rule file follows the schema, ids are unique, every approved
                       rule names an area that exists, and every approved formal statement matches its hash
  discover [--area <path>]
                       propose rules for the important parts of the existing code (only there with --area), with
                       their evidence, on a review issue the owner answers one rule at a time
  gate [--base <ref>] [--seed <n>] [--approvals <file>]
                       for every proven rule the change touches (its area, its rule file or its folder; the base
                       branch's rules and settings govern): its proof checked by its kernel and its differential test
                       run, and every other rule's surface check; exits 1 naming the rule and a failing input, and on
                       any result but passed. Runs with no credential in its environment (exit 2 otherwise)
  approvals --out <file> [--base <ref>]
                       read the owner's approval records the gate needs, with the tracker's token, into <file>
  credentials          print -u NAME for each credential-named variable here (for env before the gate)
  adapter <RULE-n>     the rule's differential-test adapter, written by test automation on its own branch and
                       reviewed by the test automation council
  install-toolchains [--base <ref>] [--dry-run]
                       install what CI needs for the rules the gate checks (its own selection, from the base
                       branch: the rules the change touches): each proof kernel's toolchain and sandbox in
                       rules.toolchains.<kernel>, each pack's rule tooling and a native pack's language server`;

export const OFF = 'rules.enabled is false: the proven rules are off and nothing runs';

function check(config, flags) {
  const problems = storeProblems(config);
  if (flags.json) console.log(JSON.stringify({ enabled: rulesOn(config), problems }, null, 2));
  else if (!rulesOn(config)) console.log(OFF);
  else console.log(problems.length ? problems.join('\n') : 'the rule store is consistent');
  return problems.length ? 1 : 0;
}

async function discoverCommand(config, flags) {
  if (!rulesOn(config)) return console.log(OFF), 0;
  const out = await discover(config, { area: typeof flags.area === 'string' ? flags.area : null, log: console.log });
  if (out.status === 'nothing') console.log('no rule to propose: nothing new in the important areas');
  return 0;
}

// The gate (council round 7: no process holds a secret while a step of the gate runs, so the gate never does). Its
// environment holds no credential, or it fails before anything runs: the owner's approval records are read before it by
// `factory rules approvals --out <file>` (the one command that uses the tracker's token), and the gate verifies them
// against the lock as it would the tracker's (`--approvals <file>`). Without --approvals it reads them itself, through
// the tracker's own login (gh's, never a token in the environment).
async function gateCommand(config, flags) {
  if (flags.seed !== undefined && !/^\d+$/.test(String(flags.seed))) {
    console.error(`--seed must be a whole number (got ${JSON.stringify(flags.seed)})`);
    return 2;
  }
  if (holdsCredential(config, flags, 'read the owner\'s approvals first with `factory rules approvals --out <file>`, then run `factory rules gate --approvals <file>` without them (`env $(factory rules credentials) factory rules gate ...`)')) return 2;
  if (typeof flags.approvals === 'string') process.env[APPROVALS_FILE] = flags.approvals;
  const gate = await rulesGate(config, gateOptions(config, flags));
  console.log(gateReport(gate));
  // Only a passed gate, or one with nothing to run, exits 0: any other status fails.
  return ['passed', 'none', 'off'].includes(gate.status) ? 0 : 1;
}

// Whether this process holds a credential in its environment (the gate and the ticket worker run no step then: council
// round 7), said with `what` to do instead.
function holdsCredential(config, flags, what) {
  baseSecrets(config, flags);
  const held = credentialNames(process.env);
  if (held.length) console.error(`the gate runs no step while a process holds a credential (${held.join(', ')} in its environment): ${what}`);
  return held.length > 0;
}

// The gate's options from its flags. An explicit --base (CI's) that does not resolve fails the gate, whatever the change
// did to the store or the switch.
const gateOptions = (config, flags) => ({ base: typeof flags.base === 'string' ? flags.base : config.baseRef, strictBase: typeof flags.base === 'string', ...(flags.seed !== undefined ? { seed: Number(flags.seed) } : {}) });

// The owner's approval records the gate needs, read from the tracker with its token and written to `--out` (the gate's
// selection up to its rule check: what the change's lock entries name). Nothing else runs.
async function approvalsCommand(config, flags) {
  if (typeof flags.out !== 'string') return console.error('--out <file> names where the records go'), 2;
  await rulesGate(config, { ...gateOptions(config, flags), approvalsOnly: true });
  writeJson(flags.out, Object.fromEntries(READ));
  return 0;
}

// `env` arguments that drop every credential-named variable of this environment (`-u NAME ...`), for a CI step that
// runs the gate after it read the approvals: `exec env $(factory rules credentials) factory rules gate ...`.
function credentialsCommand(config, flags) {
  baseSecrets(config, flags);
  console.log(credentialNames(process.env).map((k) => `-u ${k}`).join(' '));
  return 0;
}

// The secrets the base branch's config names are credentials too (council round 8, FU-R8-2: in CI the checkout's config
// is the change's, which can drop a `${NAME}` from its tracker): registered from the base's settings, as the gate reads
// them, beside the checkout's (the config loader's).
function baseSecrets(config, flags) {
  const store = baseStore(config, gateOptions(config, flags).base);
  if (store) registerConfigSecrets(trustedConfig(config, store));
}

// The ticket stage's gate, in the worker gate.mjs ticketGate starts with no credential in its environment: the gate
// result as JSON at `--out`.
async function ticketWorkerCommand(config, flags) {
  if (holdsCredential(config, flags, 'the pipeline starts the worker without them (gate.mjs workerProcess)')) return 2;
  // The credentials the prover agent may need, on standard input (never in this process's environment).
  const agentEnv = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  const files = typeof flags.files === 'string' ? JSON.parse(fs.readFileSync(flags.files, 'utf8')) : null;
  const numbers = Object.fromEntries(['seed', 'count'].filter((k) => flags[k] !== undefined).map((k) => [k, Number(flags[k])]));
  const gate = await ticketWorker(config, { story: flags.story, base: flags.base, approvals: flags.approvals, early: flags.early, agentEnv, files, ...numbers });
  writeJson(flags.out, gate);
  return 0;
}

// The adapter command's line and exit code for writeAdapter's outcome `out`.
export function adapterSaid(rule, out) {
  const said = {
    review: `the adapter is on ${out.branch}; the owner approves it in review #${out.issue}, and the approval's pull request (opened by the factory) locks it`,
    waiting: `the adapter on ${out.branch} already waits for the owner's review #${out.issue}`,
  }[out.status];
  return { line: `${rule.id}: ${said ?? `${out.status}${out.reason ? ` (${out.reason})` : ''}`}`, code: said ? 0 : 1 };
}

async function adapterCommand(config, flags, [id]) {
  if (!rulesOn(config)) return console.log(OFF), 0;
  const rule = id ? findRule(config, id.toUpperCase()) : null;
  if (!rule) return console.error('Usage: factory rules adapter <RULE-n>'), 2;
  const { line, code } = adapterSaid(rule, await writeAdapter(config, rule));
  console.log(line);
  return code;
}

// The toolchains CI needs for the rules the gate checks: the gate's own selection (select.mjs gateRules, with its
// trusted settings) of the rules the change touches, or of every rule when the change cannot be listed (the gate then
// fails anyway); the kernels' and the packs' install lines, run in order.
function installCommand(config, flags) {
  const base = typeof flags.base === 'string' ? flags.base : config.baseRef;
  // A change that cannot be listed installs for every rule (the gate then fails on it).
  const listed = (store) => {
    try {
      return store ? changedSince(config, base) : null;
    } catch (error) {
      if (!(error instanceof GateGitError)) throw error;
      return null;
    }
  };
  const selection = gateSelection(config, base, listed);
  if (selection.off) return console.log(OFF), 0;
  const { store, trusted } = selection;
  // The gate's own set (select.mjs gatedRules): each touched rule's verifier, and every rule's pack tooling and language
  // server (a rule the change does not touch still gets its surface check).
  const gated = gatedRules(trusted, { changed: selection.files ?? ['**'], store });
  const rules = gated.filter((r) => !r.surfaceOnly);
  const packs = loadPacks(config.installRoot).filter((p) => gated.some((r) => rulePack(trusted, r) === p.id));
  // Every version the base branch pins, never the change's pin files (round 4 rulings).
  const pinOf = basePins(trusted, base, rules);
  const packOf = (r) => packs.find((p) => p.id === rulePack(trusted, r)) ?? null;
  // The folders the gate verifies (gate.mjs toolchainProblems): every gated rule's pack tooling and language server, a
  // rule the change does not touch included (its surface check runs them), and the kernel only of a touched rule.
  const toolchains = () => rulesToolchains(trusted, gated, packOf, (r) => (r.surfaceOnly ? null : pinOf(r)));
  const dirs = toolchains();
  // Nothing runs from a toolchain folder already there unless it is the one recorded.
  const tampered = installedProblems(trusted, dirs);
  if (tampered.length) return console.error(tampered.join('\n')), 1;
  // Each line runs in an empty folder, never the checkout: no install reads the change's own settings (.npmrc,
  // rust-toolchain.toml, global.json) or builds the change, even by accident.
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-install-'));
  try {
    for (const line of installLines(trusted, { rules, kernels: KERNELS, packs, pinOf })) {
      console.log(`$ ${line}`);
      if (!flags['dry-run'] && spawnSync('bash', ['-euo', 'pipefail', '-c', line], { cwd: away, stdio: 'inherit' }).status !== 0) return 1;
    }
  } finally {
    fs.rmSync(away, { recursive: true, force: true });
  }
  // Each toolchain recorded as installed (content.mjs): the gate trusts it by this record, never by its version text.
  if (flags['dry-run']) return 0;
  const installed = toolchains();
  for (const d of installed) {
    recordContent(d.dir, { pin: d.pin });
    console.log(`recorded ${d.dir}${d.pin ? ` (${d.pin})` : ''}`);
  }
  // The parsers' own tools the gate will run (parsed.mjs): each pack's resolver's, and each Nagini toolchain's Python,
  // recorded in the parsers' folder (created here, then resolved like every toolchain folder).
  fs.mkdirSync(expandHome(kernelHome(trusted, 'parsers', PARSERS_HOME)), { recursive: true });
  const { records, problem } = parseOptions(trusted);
  if (problem) return console.error(problem), 1;
  const runs = [...new Set(packs.map((p) => p.rules?.surface?.reflective?.resolver))].filter((n) => PARSER_TOOLS.includes(n)).map((name) => [name, {}]);
  for (const d of installed.filter((x) => x.kernel === 'nagini')) runs.push(['python', { python: pythonOf(d.dir) }]);
  for (const [name, opts] of runs) for (const root of recordParserTools([name], { ...opts, records })) console.log(`recorded ${root} (the ${name} the gate parses with)`);
  return 0;
}

const COMMANDS = { check, discover: discoverCommand, gate: gateCommand, approvals: approvalsCommand, credentials: credentialsCommand, 'ticket-worker': ticketWorkerCommand, adapter: adapterCommand, 'install-toolchains': installCommand };

export async function main(argv) {
  const [command, ...rest] = argv;
  const { positional, flags } = parseArgs(rest, new Set(['area', 'base', 'seed', 'count', 'approvals', 'out', 'story', 'early', 'files']));
  if (!COMMANDS[command]) {
    console.error(USAGE);
    return command ? 2 : 0;
  }
  return COMMANDS[command](loadConfig('rules'), flags, positional);
}

if (isMain(import.meta.url)) runMain(() => main(process.argv.slice(2)), 'rules');
