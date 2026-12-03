#!/usr/bin/env node
// `prepare` command of the dotnet pack's `csharp` server: runs in the checkout before Roslyn starts.
//  1. `dotnet tool restore` of the server alone (restoreTools): the Roslyn language server is a .NET local tool pinned in
//     the app repo's dotnet-tools.json (.config/ or the root: `dotnet new tool-manifest` writes the root one since .NET 10). A no-op once the package is in the NuGet cache, which every checkout shares.
//  2. `dotnet restore <target>` when a project of the target has no NuGet restore output yet: Roslyn reports
//     bogus "type not found" errors for unrestored projects. The target is $ROSLYN_RESTORE_SOLUTION (set by
//     scope.mjs), else $ROSLYN_SOLUTION, else the only solution in the working directory.
//  3. Under the rule gate, every MSBuild SDK the app's MSBuild files name from NuGet, fetched into the restore's
//     folder (fetchSdks): the gate's evaluation reads every project offline, the ones its restore left out included.
// Output goes to <state dir>/prepare-csharp.log. Exit code 0 when both steps worked or had nothing to do.
// Under the rule gate (FACTORY_LSP_PIN, the version the pack pins): the tool manifest must name that version of the
// server, which runs from the package `factory rules install-toolchains` installed and recorded (the gate verifies its
// content); the change's own packages restore into the step's folder. Neither the change's manifest nor its NuGet config
// chooses the server that judges it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { findSolution } from './scope.mjs';
import { solutionProjects } from './slnf.mjs';
import { isMain } from '../../../scripts/pipeline/lib/util.mjs';
import { toolVersions } from '../tool-manifest.mjs';
import { fileURLToPath } from 'node:url';

// The factory's own NuGet config (nuget.org only), for the gate's tool restore.
const NUGET_ORG = path.join(path.dirname(fileURLToPath(import.meta.url)), 'nuget-org.config');

const worktree = process.cwd();
const env = { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' };
const dotnet = (args, own = env) => spawnSync('dotnet', args, { cwd: worktree, stdio: 'inherit', env: own, windowsHide: true }).status ?? 127;

// Why the checkout's tool manifests do not run the pinned server `pin`, or null: each manifest that names
// roslyn-language-server names `pin`, and at least one does.
export function manifestProblem(root, pin) {
  const named = toolVersions(root, 'roslyn-language-server');
  const other = named.find((n) => n.version !== pin);
  if (other) return `${other.manifest} names roslyn-language-server ${other.version}; the rule gate runs only the dotnet pack's pinned ${pin}`;
  return named.length ? null : `no tool manifest names roslyn-language-server; the rule gate runs the dotnet pack's pinned ${pin} from the repository's manifest`;
}

// Projects of the restore target with no restore output: obj/project.assets.json beside the project, or
// artifacts/obj/<name>/ at the root for the artifacts layout (UseArtifactsOutput=true).
export function unrestoredProjects(target, root) {
  try {
    let projects;
    if (target.endsWith('.slnf')) {
      const filter = JSON.parse(fs.readFileSync(target, 'utf8')).solution;
      const slnDir = path.dirname(path.resolve(path.dirname(target), filter.path));
      projects = filter.projects.map((p) => path.resolve(slnDir, p.replace(/\\/g, '/')));
    } else if (/\.(sln|slnx)$/i.test(target)) {
      projects = solutionProjects(target).map((p) => path.resolve(path.dirname(target), p));
    } else projects = [target];
    return projects.filter((p) => {
      const name = path.basename(p, path.extname(p));
      return !fs.existsSync(path.join(root, 'artifacts/obj', name, 'project.assets.json')) && !fs.existsSync(path.join(path.dirname(p), 'obj/project.assets.json'));
    });
  } catch {
    return [];
  }
}

// Under the gate (FACTORY_LSP_PIN) the server is the pinned package `factory rules install-toolchains` installed and
// recorded (the gate verifies its content): why it cannot start, or null. Elsewhere nothing is checked.
function gateProblem(pin) {
  if (!pin) return null;
  const problem = manifestProblem(worktree, pin);
  if (problem) return problem;
  if (!fs.existsSync(path.join(process.env.NUGET_PACKAGES ?? '', 'roslyn-language-server', pin))) return `roslyn-language-server ${pin} is not installed in ${process.env.NUGET_PACKAGES}: factory rules install-toolchains installs it`;
  return null;
}

// The language server's restore, from a manifest of its own naming only roslyn-language-server at the version the
// checkout's manifest names (the pinned one under the gate): under the gate it only resolves the pinned package
// (nuget.org only, never the change's NuGet config), downloading nothing. The checkout's manifest is not restored as it
// is: with an empty tool resolver cache (the gate's own CLI home, every CI runner) the .NET SDK fails a manifest naming
// another tool after the server ("The command "dotnet-ef" ... is not contained in the package with Package Id
// dotnet-ef. The commands contained in the package are roslyn-language-server"), and the server needs none of the
// others. `dotnet tool run` finds the server restored from any manifest at that version. 1 when it failed.
function restoreTools(pin) {
  const version = pin ?? toolVersions(worktree, 'roslyn-language-server')[0]?.version;
  if (!version) return 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-lsp-tool-'));
  const manifest = path.join(dir, 'dotnet-tools.json');
  fs.writeFileSync(manifest, JSON.stringify({ version: 1, isRoot: true, tools: { 'roslyn-language-server': { version, commands: ['roslyn-language-server'], rollForward: false } } }));
  const status = dotnet(['tool', 'restore', '--tool-manifest', manifest, ...(pin ? ['--configfile', NUGET_ORG] : [])]);
  fs.rmSync(dir, { recursive: true, force: true });
  if (status === 0) return 0;
  console.error('prepare: dotnet tool restore of roslyn-language-server failed');
  return 1;
}

// The solution's NuGet restore, when a project of it is not restored. Under the gate the change's packages go to the
// step's own folder (FACTORY_RESTORE_PACKAGES), with the user's cache read only as a fallback: a restore never writes a
// cache a later run trusts. The MSBuild SDKs a restored project names from NuGet (`Sdk="Aspire.AppHost.Sdk/13.6.0"`,
// global.json's msbuild-sdks) land in the step's folder too, which the later steps read as their fallback (rules.json
// surface.sandbox.env, NUGET_FALLBACK_PACKAGES: council round 15, SOL-64b, a fresh runner's empty cache); fetchSdks
// fetches the other projects'. 1 when it failed.
function restoreSolution() {
  const found = findSolution(worktree);
  const target = process.env.ROSLYN_RESTORE_SOLUTION || process.env.ROSLYN_SOLUTION || (found && path.join(worktree, found));
  if (!target) return 0;
  const missing = unrestoredProjects(target, worktree);
  if (!missing.length) return 0;
  console.error(`prepare: restoring NuGet packages for ${missing.length} project(s) of ${path.basename(target)}`);
  return dotnet(restoreArgs(['restore', target]), restoreEnv()) === 0 ? 0 : 1;
}

// Under the gate a restore audits no package (NuGetAudit off): the audit fetches nuget.org's vulnerability data, and a
// fetch that fails is NU1900, an error where warnings are errors (eShop's TreatWarningsAsErrors), which fails the rule
// gate for a reason that is not the rule's. The gate checks rules; advisories are the app's own build's business.
// And it runs in MSBuild's own process (-m:1): a restore of several projects starts worker nodes, each listening on a
// pipe at /tmp/MSBuild<pid>, which the macOS sandbox lets no step make (a socket outside its folder could be another
// build's), so each node died and the restore waited for them until it failed with no output (dogfood of v0.2.109).
const restoreArgs = (args) => (process.env.FACTORY_RESTORE_PACKAGES ? [...args, '-p:NuGetAudit=false', '-m:1'] : args);

// The restore's environment: under the gate the change's packages go to the step's own folder, the user's cache read
// as a fallback; elsewhere the user's cache.
const restoreEnv = () => {
  const into = process.env.FACTORY_RESTORE_PACKAGES;
  return into ? { ...env, NUGET_PACKAGES: into, RestoreAdditionalProjectFallbackFolders: process.env.NUGET_PACKAGES ?? '' } : env;
};

// The MSBuild SDKs the MSBuild files `files` (checkout paths under `root`: the app's, as the gate lists them)
// name from NuGet, each { id, version } once, sorted (council round 16, SOL-65: the gate restores only the rule's projects,
// and its offline evaluation of the others found no `Aspire.AppHost.Sdk` on a fresh runner): `Sdk="Name/Version"` (a
// `;` list, on <Project> or <Import>), <Sdk Name=... Version=...> and <Import Sdk=... Version=...>, and a name with no
// version that global.json's `msbuild-sdks` pins (`Sdk="MSTest.Sdk"`). A name with no version that global.json does not
// pin is one the .NET SDK bundles (Microsoft.NET.Sdk.Web); a value with an MSBuild property is read by no one here.
export function nugetSdks(root, files) {
  const pinned = globalSdks(root);
  const found = new Map();
  const add = (id, version) => {
    const v = version || pinned[id];
    if (id && v && !/[$@%]/.test(`${id}${v}`)) found.set(`${id.toLowerCase()}/${v.toLowerCase()}`, { id, version: v });
  };
  const attr = (tag, name) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1]?.trim();
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8').replace(/<!--[\s\S]*?-->/g, '');
    for (const [tag] of text.matchAll(/<(?:Project|Import|Sdk)\b[^>]*>/g)) {
      if (/^<Sdk\b/.test(tag)) add(attr(tag, 'Name'), attr(tag, 'Version'));
      else for (const sdk of (attr(tag, 'Sdk') ?? '').split(';').map((x) => x.trim()).filter(Boolean)) {
        const [id, version] = sdk.split('/');
        add(id.trim(), version?.trim() || (/^<Import\b/.test(tag) ? attr(tag, 'Version') : undefined));
      }
    }
  }
  return [...found.values()].sort((a, b) => `${a.id}/${a.version}`.localeCompare(`${b.id}/${b.version}`));
}

// global.json's `msbuild-sdks` (name -> version), or none: a global.json the .NET SDK reads (comments allowed).
function globalSdks(root) {
  try {
    const text = fs.readFileSync(path.join(root, 'global.json'), 'utf8').replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
    return JSON.parse(text)['msbuild-sdks'] ?? {};
  } catch {
    return {};
  }
}

// Under the gate (FACTORY_RESTORE_PACKAGES), the MSBuild SDKs the app's MSBuild files name (nugetSdks, of the
// list the surface check writes and names in FACTORY_MSBUILD_FILES, one checkout path a line: council round 17,
// FU-R17-CC-2) that neither the user's cache nor the step's folder holds, downloaded into the step's folder by the
// restore of a throwaway project of PackageDownload items, one per SDK and version, with the checkout's NuGet config (the
// one at its root) as the solution's restore uses it. The evaluation and the server read that folder as their fallback
// (rules.json surface.sandbox.env). 1 when it failed, or when the gate names no list.
function fetchSdks() {
  const into = process.env.FACTORY_RESTORE_PACKAGES;
  if (!into) return 0;
  const list = process.env.FACTORY_MSBUILD_FILES;
  if (!list) {
    console.error('prepare: the rule gate names no list of the app\'s MSBuild files (FACTORY_MSBUILD_FILES)');
    return 1;
  }
  const files = fs.readFileSync(list, 'utf8').split('\n').filter(Boolean);
  const held = (sdk) => [process.env.NUGET_PACKAGES, into].some((d) => d && fs.existsSync(path.join(d, sdk.id.toLowerCase(), sdk.version.toLowerCase())));
  const missing = nugetSdks(worktree, files).filter((sdk) => !held(sdk));
  if (!missing.length) return 0;
  console.error(`prepare: fetching ${missing.length} MSBuild SDK(s) the app's MSBuild files name from NuGet: ${missing.map((s) => `${s.id}/${s.version}`).join(', ')}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-sdks-'));
  const project = path.join(dir, 'sdks.csproj');
  const items = missing.map((s) => `    <PackageDownload Include="${s.id}" Version="[${s.version}]" />`).join('\n');
  fs.writeFileSync(project, `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net$(BundledNETCoreAppTargetFrameworkVersion)</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n${items}\n  </ItemGroup>\n</Project>\n`);
  const config = fs.readdirSync(worktree).find((f) => f.toLowerCase() === 'nuget.config');
  const ok = dotnet(restoreArgs(['restore', project, ...(config ? ['--configfile', path.join(worktree, config)] : [])]), restoreEnv()) === 0;
  fs.rmSync(dir, { recursive: true, force: true });
  return ok ? 0 : 1;
}

function main() {
  const pin = process.env.FACTORY_LSP_PIN;
  const problem = gateProblem(pin);
  if (problem) {
    console.error(`prepare: ${problem}`);
    return 1;
  }
  const tools = restoreTools(pin);
  return restoreSolution() || fetchSdks() || tools;
}

if (isMain(import.meta.url)) process.exit(main());
