// A temporary repository for the proven-rules tests: git, a `.factory/config.json` with the given settings, and helpers
// to write files and rules. The Lean files are a two-module statement closure (Spec imports Model).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTALL_ROOT, loadConfig } from '../../../pipeline/lib/config.mjs';
import { renderRule } from '../../lib/store.mjs';
import { KERNELS, harnessPin } from '../../lib/kernels.mjs';
import { contentProblem, recordContent } from '../../lib/content.mjs';
import { loadPacks } from '../../../factory/lib/detect.mjs';
import { leanToolchainBin, trustedDirs } from '../../lib/toolchain.mjs';

export const POOL = [
  { name: 'opus', cli: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  { name: 'sonnet', cli: 'claude', model: 'claude-sonnet-5-5', effort: 'medium' },
];

// The parsers' folder the test run recorded this machine's Go, JDK and Python in (pipeline/test/run.mjs), as CI's
// install-toolchains records them; the parse options a test passes when it calls a parser itself.
export const PARSERS = process.env.FACTORY_TEST_PARSERS ?? null;
export const parserOptions = () => ({ records: PARSERS });

export function tempRepo(t, settings = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sh = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'test');
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  // The gate reads JavaScript and TypeScript with the typescript pack's rule tooling (the lexical gate, the surface check):
  // the factory's own, unless the test names another. Its parsers' tools are the ones the test run recorded.
  const parsers = PARSERS ? { parsers: PARSERS } : {};
  const rules = settings.rules ? { ...settings.rules, toolchains: { typescript: INSTALL_ROOT, ...parsers, ...settings.rules.toolchains } } : PARSERS ? { toolchains: parsers } : undefined;
  write('.factory/config.json', JSON.stringify({ models: { pool: POOL, agents: { default: 'sonnet' } }, ...settings, ...(rules ? { rules } : {}) }));
  const config = () => loadConfig(null, dir);
  // Under a stage of its own: loadConfig caches per root and stage, and the test's own config() must be loaded after it
  // sets its fake agent (PIPELINE_AGENT_CMD), not here.
  if (settings.rules) trustToolchains(loadConfig('rules-fixture', dir));
  return { dir, write, sh, config, read: (rel) => fs.readFileSync(path.join(dir, rel), 'utf8'), commit: (msg = 'c') => (sh('add', '-A'), sh('commit', '-q', '-m', msg)) };
}

// A git submodule at `folder` of the repository `r` (council round 10, C10-2 and SOL-43): a repository of its own holding
// `files` ({ path: text }), recorded in `r`'s index as a gitlink (mode 160000), as `git submodule add` records it.
export function addSubmodule(r, folder, files) {
  const sub = path.join(r.dir, folder);
  for (const [rel, text] of Object.entries(files)) r.write(path.posix.join(folder, rel), text);
  const git = (...args) => spawnSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=test', ...args], { cwd: sub, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'vendor');
  const sha = git('rev-parse', 'HEAD').stdout.trim();
  r.sh('update-index', '--add', '--cacheinfo', `160000,${sha},${folder}`);
}

// The toolchains a test names (rules.toolchains), recorded as `factory rules install-toolchains` records an install
// (content.mjs) when their record is missing or stale: the gate trusts a toolchain only by its record. The tests of a
// tampered toolchain record and change toolchains of their own.
export function trustToolchains(config) {
  const packs = loadPacks(INSTALL_ROOT);
  const kernels = Object.keys(config.rules?.toolchains ?? {}).filter((name) => Object.hasOwn(KERNELS, name)).map((kernel) => ({ kernel, pin: fs.readFileSync(harnessPin(kernel), 'utf8').trim() }));
  // Every pack's rule tooling and verified language server installed here (the dotnet pack's Roslyn package).
  for (const want of [...kernels, ...packs.filter((p) => p.rules?.tooling || p.rules?.surface?.trusted).map((pack) => ({ pack }))]) {
    let dirs;
    try {
      dirs = trustedDirs(config, want);
    } catch {
      continue;
    }
    for (const d of dirs) if (fs.existsSync(d.dir) && contentProblem(d.dir, { pin: d.pin })) recordContent(d.dir, { pin: d.pin });
  }
}

// The gate's secrets as a CI job holds them (council round 4, CC-29): GitHub's tokens, the factory's, and any variable
// named like a token or key. A sandboxed step must see none of them, whatever its name. Set for the test, then restored.
export const GATE_SECRETS = { GH_TOKEN: 'factoryfake-gh', GITHUB_TOKEN: 'factoryfake-github', FACTORY_TOKEN: 'factoryfake-factory', ACME_DEPLOY_TOKEN: 'factoryfake-any-token', ACME_SIGNING_KEY: 'factoryfake-any-key' };
export function withSecrets(t, extra = {}) {
  const vars = { ...GATE_SECRETS, ...extra };
  const saved = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
// The secrets' values that appear in `text` (what a step printed).
export const leakedSecrets = (text) => Object.values(GATE_SECRETS).filter((v) => String(text).includes(v));

export const ON = { rules: { enabled: true } };

export const LEAN_MODEL = 'namespace Rule\n\ninductive Status | paid | cancelled\n\ndef step (s : Status) : Status := s\n\nend Rule\n';
export const LEAN_SPEC = 'import Rule.Model\n\nnamespace Rule\n\ndef Rule1 : Prop := ∀ s, step s = s\n\nend Rule\n';
export const LEAN_PROOFS = 'import Rule.Spec\n\nnamespace Rule\n\ntheorem rule1 : Rule1 := fun _ => rfl\n\nend Rule\n';

// A rule file's front matter and text, with the defaults of an approved rule.
export function ruleData(id, over = {}) {
  return {
    id,
    title: `rule ${id}`,
    status: 'approved',
    area: ['src/order.ts'],
    source: { kind: 'story-writing', ref: 'SHOP-1' },
    approvedBy: 'owner',
    approvedAt: '2026-11-24',
    history: [{ at: '2026-11-24', by: 'owner', change: 'approved' }],
    ...over,
  };
}

export function writeRuleFile(repo, id, over = {}, text = 'A cancelled order never becomes paid.') {
  repo.write(`rules/${id}.md`, renderRule({ data: ruleData(id, over), text }));
}

// The Lean formal folder of a rule (lean-toolchain, Rule/Model.lean, Rule/Spec.lean, Rule/Proofs.lean).
export function writeLeanFormal(repo, id, { model = LEAN_MODEL, spec = LEAN_SPEC, proofs = LEAN_PROOFS, folder = 'formal' } = {}) {
  const base = `rules/${id}/${folder}`;
  repo.write(`${base}/lean-toolchain`, 'leanprover/lean4:v4.36.0\n');
  repo.write(`${base}/Rule/Model.lean`, model);
  repo.write(`${base}/Rule/Spec.lean`, spec);
  if (proofs !== null) repo.write(`${base}/Rule/Proofs.lean`, proofs);
}

// Runs every agent of the test through the scripted fake CLI (scripts/pipeline/test/fixtures/fake-agent.mjs):
// `script` is { <agent>: [step, ...] }, a step's `writeFiles` written in the agent's checkout, `result` its AGENT_RESULT.
// Returns the prompts log reader. Call it before the repository's config is first loaded.
const FAKE_AGENT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../pipeline/test/fixtures/fake-agent.mjs');
export function fakeAgents(t, repo, script) {
  const file = path.join(repo.dir, '.factory', 'fake-script.json');
  fs.writeFileSync(file, JSON.stringify(script));
  const saved = { cmd: process.env.PIPELINE_AGENT_CMD, script: process.env.PIPELINE_FAKE_SCRIPT };
  process.env.PIPELINE_AGENT_CMD = `"${process.execPath}" "${FAKE_AGENT}"`;
  process.env.PIPELINE_FAKE_SCRIPT = file;
  t.after(() => {
    for (const [k, v] of [['PIPELINE_AGENT_CMD', saved.cmd], ['PIPELINE_FAKE_SCRIPT', saved.script]]) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
  return {
    prompts: () => (fs.existsSync(`${file}.prompts.log`) ? fs.readFileSync(`${file}.prompts.log`, 'utf8') : ''),
    calls: () => (fs.existsSync(`${file}.calls.json`) ? JSON.parse(fs.readFileSync(`${file}.calls.json`, 'utf8')) : {}),
    cwds: (agent) => (fs.existsSync(`${file}.cwd.jsonl`) ? fs.readFileSync(`${file}.cwd.jsonl`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.agent === agent).map((c) => c.cwd) : []),
  };
}

// What a formaliser writes for a rule: the Lean statement closure with open proofs, the required theorems and a read-back.
export function formaliserFiles(id, { spec = LEAN_SPEC, assumptions = [], proofs = 'import Rule.Spec\n\nnamespace Rule\n\ntheorem rule1 : Rule1 := by sorry\n\nend Rule\n', readBack = 'Stepping never changes a status.' } = {}) {
  const base = `rules/${id}/pending`;
  return {
    [`${base}/Rule/Model.lean`]: LEAN_MODEL,
    [`${base}/Rule/Spec.lean`]: spec,
    [`${base}/Rule/Proofs.lean`]: proofs,
    [`${base}/checks.txt`]: 'Rule.rule1 Rule.Rule1\n',
    [`${base}/readback.json`]: JSON.stringify({ readBack, assumptions }),
  };
}

// The real Lean toolchain of the harness's own pin (scripts/rules/gate/lean/lean-toolchain), from FACTORY_TEST_ELAN_HOME
// or ~/.elan: { elan, pin, skip }, `skip` the reason the real-Lean tests skip, or false. A pin bump is read here, so the
// tests never skip silently on an old toolchain folder name.
export function realLean() {
  const elan = process.env.FACTORY_TEST_ELAN_HOME || path.join(os.homedir(), '.elan');
  const pin = fs.readFileSync(harnessPin('lean'), 'utf8').trim();
  const skip = fs.existsSync(path.join(leanToolchainBin(elan, pin), 'leanchecker')) ? false : `needs ${pin} in ${elan} (FACTORY_TEST_ELAN_HOME)`;
  return { elan, pin, skip };
}

// A repository `lsp.servers` entry that replaces the pack's language server (by its id) with the fake server
// (fake-lsp.mjs), for tests where the real one is not installed: the surface check resolves it as it resolves any.
export function fakeLsp(pack) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const s = JSON.parse(fs.readFileSync(path.join(root, 'packs', pack, 'lsp.json'), 'utf8')).config.lsp.servers[0];
  return { id: s.id, extensions: s.extensions, languageIds: s.languageIds, command: 'node', args: [path.join(root, 'scripts/rules/test/fixtures/fake-lsp.mjs')] };
}

// The dotnet project Roslyn opens for a fixture whose code is src/**/*.cs (the proxy opens the only solution of the
// checkout), and the tool manifest that pins the roslyn-language-server version the NuGet cache holds; `roslyn` says
// whether that version is cached here (the real surface check runs only then).
export const ROSLYN = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../packs/dotnet/lsp.json'), 'utf8')).pins.csharp.version;
export const roslyn = () => fs.existsSync(path.join(os.homedir(), '.nuget', 'packages', 'roslyn-language-server', ROSLYN)) && spawnSync('dotnet', ['--version']).status === 0;
export function writeDotnetProject(r) {
  r.write('app/Shop.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net10.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>\n  </PropertyGroup>\n  <ItemGroup>\n    <Compile Include="../src/**/*.cs" />\n  </ItemGroup>\n</Project>\n');
  r.write('Shop.slnx', '<Solution>\n  <Project Path="app/Shop.csproj" />\n</Solution>\n');
  r.write('.config/dotnet-tools.json', JSON.stringify({ version: 1, isRoot: true, tools: { 'roslyn-language-server': { version: ROSLYN, commands: ['roslyn-language-server'], rollForward: false } } }, null, 2));
  r.write('.gitignore', 'bin/\nobj/\n');
}
