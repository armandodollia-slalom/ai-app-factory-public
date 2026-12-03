// The dotnet pack's LSP helpers: solution filter generator, scope module and restore check.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { unrestoredProjects } from '../prepare.mjs';
import { TOOL_MANIFESTS } from '../../tool-manifest.mjs';
import { findSolution, scope } from '../scope.mjs';
import { generateSlnf, globToRegExp, projectMatches } from '../slnf.mjs';

const PACK_LSP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = (prefix) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

describe('solution filter', () => {
  let root;
  before(() => {
    root = tmp('lspd-slnf-');
    const proj = (dir, refs = []) => {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
      const items = refs.map((r) => `    <ProjectReference Include="${r}" />`).join('\n');
      fs.writeFileSync(path.join(root, dir, `${path.basename(dir)}.csproj`), `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${items}\n  </ItemGroup>\n</Project>\n`);
    };
    proj('src/Api', ['..\\Domain\\Domain.csproj', '..\\Infra\\Infra.csproj']);
    proj('src/Infra', ['..\\Domain\\Domain.csproj']);
    proj('src/Domain');
    proj('src/Web', ['../Shared/Shared.csproj']);
    proj('src/Shared');
    proj('tests/Api.Tests', ['..\\..\\src\\Api\\Api.csproj']);
    const projects = ['src/Api/Api.csproj', 'src/Infra/Infra.csproj', 'src/Domain/Domain.csproj', 'src/Web/Web.csproj', 'src/Shared/Shared.csproj', 'tests/Api.Tests/Api.Tests.csproj'];
    fs.writeFileSync(path.join(root, 'eShop.slnx'), `<Solution>\n${projects.map((p) => `  <Project Path="${p}" />`).join('\n')}\n</Solution>\n`);
  });
  after(() => fs.rmSync(root, { recursive: true }));

  test('globs match directories and files inside them', () => {
    assert.ok(globToRegExp('src/Api/**').test('src/Api'));
    assert.ok(globToRegExp('src/**').test('src/Api'));
    assert.ok(globToRegExp('**/Api').test('src/Api'));
    assert.ok(!globToRegExp('src/A*').test('src/Api/x'));
    assert.ok(projectMatches('src/Api', 'src/Api/Controllers/*.cs'));
    assert.ok(projectMatches('src/Api', 'src/Api'));
    assert.ok(!projectMatches('src/Api', 'src/Web/**'));
    assert.ok(!projectMatches('src/Api', 'src/ApiX/**'));
  });

  test('includes the transitive ProjectReference closure', () => {
    const r = generateSlnf({ root, solution: 'eShop.slnx', owns: ['src/Api/**'] });
    assert.deepEqual(r.projects, ['src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Infra/Infra.csproj']);
    const both = generateSlnf({ root, solution: 'eShop.slnx', owns: ['src/Web/Pages/*.razor', 'tests/Api.Tests/**'] });
    assert.deepEqual(both.projects, ['src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Infra/Infra.csproj', 'src/Shared/Shared.csproj', 'src/Web/Web.csproj', 'tests/Api.Tests/Api.Tests.csproj']);
  });

  test('writes a filter whose paths resolve against the solution', () => {
    const out = path.join(root, 'filters', 'api.slnf');
    const r = generateSlnf({ root, solution: 'eShop.slnx', owns: ['src/Infra'], out });
    assert.ok(r.ok);
    const slnf = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(slnf.solution.path, '../eShop.slnx');
    assert.deepEqual(slnf.solution.projects, ['src\\Domain\\Domain.csproj', 'src\\Infra\\Infra.csproj']);
    for (const p of slnf.solution.projects) assert.ok(fs.existsSync(path.join(root, p.replace(/\\/g, '/'))));
  });

  // Council round 15, SOL-64: the rule gate's filter (referrers) adds every project that references an owned one,
  // through any number of references and in any order of the solution (a host listed before the project it
  // references), and what they reference; a project that compiles an owned file from outside its folder (its own
  // `<Compile Include>`) is owned; an unrelated project (a MAUI app) is not.
  test('SOL-64: with referrers, the projects that reference an owned one, in any order, and a project compiling it from outside its folder', () => {
    const dir = tmp('lspd-referrers-');
    try {
      const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }), fs.writeFileSync(path.join(dir, rel), text));
      const proj = (rel, refs = [], compile = '') => write(rel, `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${refs.map((r) => `    <ProjectReference Include="${r}" />`).join('\n')}${compile}\n  </ItemGroup>\n</Project>\n`);
      proj('src/Host/Host.csproj', ['../Api/Api.csproj']);
      proj('src/Api/Api.csproj', ['../Domain/Domain.csproj']);
      proj('src/Domain/Domain.csproj', ['../Common/Common.csproj']);
      proj('src/Common/Common.csproj');
      proj('src/Maui/Maui.csproj', ['../Common/Common.csproj']);
      proj('app/Shop.csproj', [], '\n    <Compile Include="../lib/**/*.cs" />');
      const projects = ['src/Host/Host.csproj', 'src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Common/Common.csproj', 'src/Maui/Maui.csproj', 'app/Shop.csproj'];
      write('Shop.slnx', `<Solution>\n${projects.map((p) => `  <Project Path="${p}" />`).join('\n')}\n</Solution>\n`);
      assert.deepEqual(generateSlnf({ root: dir, solution: 'Shop.slnx', owns: ['src/Domain/Order.cs'] }).projects, ['src/Common/Common.csproj', 'src/Domain/Domain.csproj'], 'without referrers: the owned project and what it references');
      assert.deepEqual(generateSlnf({ root: dir, solution: 'Shop.slnx', owns: ['src/Domain/Order.cs'], referrers: true }).projects, ['src/Api/Api.csproj', 'src/Common/Common.csproj', 'src/Domain/Domain.csproj', 'src/Host/Host.csproj']);
      assert.deepEqual(generateSlnf({ root: dir, solution: 'Shop.slnx', owns: ['lib/Order.cs'], referrers: true }).projects, ['app/Shop.csproj']);
      assert.deepEqual(scope({ worktree: dir, owns: ['src/Domain/Order.cs'], stateDir: path.join(dir, '.state'), options: { referrers: true } }).projects, ['src/Api/Api.csproj', 'src/Common/Common.csproj', 'src/Domain/Domain.csproj', 'src/Host/Host.csproj'], 'the scope module passes referrers on');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fails clearly when nothing matches', () => {
    const r = generateSlnf({ root, solution: 'eShop.slnx', owns: ['src/Nope/**'] });
    assert.equal(r.ok, false);
    assert.match(r.error, /no project/);
  });

  test('CLI prints JSON', () => {
    const r = spawnSync(process.execPath, [path.join(PACK_LSP, 'scope.mjs'), '--root', root, '--owns', 'src/Web/**'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).projects, ['src/Shared/Shared.csproj', 'src/Web/Web.csproj']);
  });

  test('scope module: whole solution without globs, a filter in the state dir with globs', () => {
    const stateDir = path.join(root, '.state');
    fs.mkdirSync(stateDir, { recursive: true });
    assert.equal(findSolution(root), 'eShop.slnx');
    const whole = scope({ worktree: root, owns: [], stateDir, options: {} });
    assert.deepEqual(whole.env, { ROSLYN_SOLUTION: path.join(root, 'eShop.slnx'), ROSLYN_RESTORE_SOLUTION: path.join(root, 'eShop.slnx') });
    fs.writeFileSync(path.join(root, 'Web.slnf'), '{}');
    const restore = scope({ worktree: root, owns: [], stateDir, options: { solution: 'eShop.slnx', restoreSolution: 'Web.slnf' } });
    assert.equal(restore.env.ROSLYN_SOLUTION, path.join(root, 'eShop.slnx'));
    assert.equal(restore.env.ROSLYN_RESTORE_SOLUTION, path.join(root, 'Web.slnf'));
    const narrowed = scope({ worktree: root, owns: ['src/Infra/**'], stateDir, options: { restoreSolution: 'Web.slnf' } });
    assert.ok(narrowed.ok);
    assert.equal(narrowed.env.ROSLYN_SOLUTION, path.join(stateDir, 'scope.slnf'));
    assert.equal(narrowed.env.ROSLYN_RESTORE_SOLUTION, path.join(stateDir, 'scope.slnf'), 'a filter is restored itself');
    assert.deepEqual(narrowed.projects, ['src/Domain/Domain.csproj', 'src/Infra/Infra.csproj']);
    assert.equal(scope({ worktree: root, owns: ['src/Nope/**'], stateDir, options: {} }).ok, false);
    assert.match(scope({ worktree: root, owns: [], stateDir, options: { solution: 'Missing.sln' } }).error, /Missing\.sln not found/);
  });

  test('prepare: finds the local tool manifest where .NET 10 writes it (the root) and in .config/', () => {
    assert.deepEqual([...TOOL_MANIFESTS].sort(), ['.config/dotnet-tools.json', 'dotnet-tools.json']);
  });

  test('prepare: lists the projects with no restore output, for a solution and for a filter', () => {
    const sln = path.join(root, 'eShop.slnx');
    assert.equal(unrestoredProjects(sln, root).length, 6);
    fs.mkdirSync(path.join(root, 'src/Api/obj'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/Api/obj/project.assets.json'), '{}');
    fs.mkdirSync(path.join(root, 'artifacts/obj/Domain'), { recursive: true });
    fs.writeFileSync(path.join(root, 'artifacts/obj/Domain/project.assets.json'), '{}');
    assert.equal(unrestoredProjects(sln, root).length, 4);
    const out = path.join(root, 'filters', 'restore.slnf');
    generateSlnf({ root, solution: 'eShop.slnx', owns: ['src/Api/**'], out });
    assert.deepEqual(unrestoredProjects(out, root), [path.join(root, 'src/Infra/Infra.csproj')]);
  });
});

// Council round 16, SOL-65: the gate restores only the rule's projects, yet evaluates every project offline, so the
// prepare step (the one with the network) fetches every MSBuild SDK the app's MSBuild files name from NuGet into the
// restore's folder, the ones only projects outside the restore name included (eShop's Aspire functional tests, MSTest.Sdk
// tests). Round 17, FU-R17-CC-2: the files are the gate's list of the app's (FACTORY_MSBUILD_FILES), so an ignored
// build output names none. No .NET here: a fake `dotnet` records what it is
// asked to restore.
describe('SOL-65: the MSBuild SDKs the app\'s MSBuild files name from NuGet', () => {
  let root;
  const tracked = ['src/AppHost/AppHost.csproj', 'src/Web/Web.csproj', 'tests/Unit/Unit.csproj', 'tests/Two/Two.csproj', 'build/Traversal.proj', 'Directory.Build.props'];
  before(() => {
    root = tmp('lspd-sdks-');
    const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }), fs.writeFileSync(path.join(root, rel), text));
    write('global.json', '{\n  // the SDKs the tests use\n  "sdk": { "version": "10.0.100" },\n  "msbuild-sdks": { "MSTest.Sdk": "4.0.2", "Unused.Sdk": "1.0.0" }\n}\n');
    write('src/AppHost/AppHost.csproj', '<Project Sdk="Aspire.AppHost.Sdk/13.6.0">\n</Project>\n');
    write('src/Web/Web.csproj', '\ufeff<Project Sdk="Microsoft.NET.Sdk.Web">\n</Project>\n');
    write('tests/Unit/Unit.csproj', '<Project Sdk="MSTest.Sdk">\n</Project>\n');
    write('tests/Two/Two.csproj', '<Project Sdk="Microsoft.NET.Sdk; Microsoft.Build.NoTargets/3.7.56">\n  <Sdk Name="Microsoft.Build.CentralPackageVersions" Version="2.1.3" />\n  <!-- <Sdk Name="Commented.Sdk" Version="1.0.0" /> -->\n</Project>\n');
    write('build/Traversal.proj', '<Project>\n  <Import Project="Sdk.props" Sdk="Microsoft.Build.Traversal" Version="4.1.0" />\n  <Import Project="Sdk.targets" Sdk="$(TraversalSdk)" Version="4.1.0" />\n</Project>\n');
    write('Directory.Build.props', '<Project>\n  <Import Project="Sdk.props" Sdk="Custom.Props.Sdk/0.1.0" />\n</Project>\n');
    write('src/Web/obj/Web.csproj.nuget.g.props', '<Project Sdk="Generated.Sdk/9.9.9" />\n');
    write('node_modules/x/x.csproj', '<Project Sdk="Npm.Sdk/9.9.9" />\n');
    write('Shop.slnx', '<Solution>\n  <Project Path="src/Web/Web.csproj" />\n</Solution>\n');
    fs.mkdirSync(path.join(root, 'src/Web/obj'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/Web/obj/project.assets.json'), '{}');
    fs.writeFileSync(path.join(root, 'NuGet.Config'), '<configuration />\n');
  });
  after(() => fs.rmSync(root, { recursive: true }));

  test('every form names its SDK and version once; a bundled SDK, a property, a comment and a file off the list name none', async () => {
    const { nugetSdks } = await import('../prepare.mjs');
    assert.deepEqual(nugetSdks(root, tracked).map((s) => `${s.id}/${s.version}`), ['Aspire.AppHost.Sdk/13.6.0', 'Custom.Props.Sdk/0.1.0', 'Microsoft.Build.CentralPackageVersions/2.1.3', 'Microsoft.Build.NoTargets/3.7.56', 'Microsoft.Build.Traversal/4.1.0', 'MSTest.Sdk/4.0.2']);
  });

  test('under the gate the prepare step fetches the SDKs neither cache holds, with the checkout\'s NuGet config, into the restore\'s folder, auditing no package (NU1900 offline); outside it nothing', () => {
    const bin = tmp('fake-dotnet-');
    const log = path.join(bin, 'log');
    fs.writeFileSync(path.join(bin, 'dotnet'), `#!/bin/sh\necho "$@" >> "${log}"\nfor a in "$@"; do case "$a" in *sdks.csproj) cat "$a" >> "${log}";; esac; done\nexit 0\n`, { mode: 0o755 });
    const cache = tmp('user-cache-');
    const into = tmp('restored-');
    fs.mkdirSync(path.join(cache, 'mstest.sdk', '4.0.2'), { recursive: true });
    fs.mkdirSync(path.join(into, 'microsoft.build.traversal', '4.1.0'), { recursive: true });
    const list = path.join(bin, 'msbuild-files.txt');
    fs.writeFileSync(list, tracked.join('\n'));
    const run = (extra) => spawnSync(process.execPath, [path.join(PACK_LSP, 'prepare.mjs')], { cwd: root, encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, NUGET_PACKAGES: cache, ROSLYN_RESTORE_SOLUTION: path.join(root, 'Shop.slnx'), ...extra } });
    try {
      const unlisted = run({ FACTORY_RESTORE_PACKAGES: into });
      assert.equal(unlisted.status, 1, 'under the gate with no list of the app\'s MSBuild files it fails closed');
      assert.match(unlisted.stderr, /the rule gate names no list of the app's MSBuild files \(FACTORY_MSBUILD_FILES\)/);
      assert.ok(!fs.existsSync(log), 'and asks dotnet for nothing');
      const gate = run({ FACTORY_RESTORE_PACKAGES: into, FACTORY_MSBUILD_FILES: list });
      assert.equal(gate.status, 0, gate.stderr);
      const asked = fs.readFileSync(log, 'utf8');
      assert.match(asked, new RegExp(`^restore \\S+/sdks\\.csproj --configfile ${root}/NuGet\\.Config -p:NuGetAudit=false -m:1$`, 'm'), asked);
      const fetched = [...asked.matchAll(/<PackageDownload Include="([^"]+)" Version="\[([^\]]+)\]" \/>/g)].map((m) => `${m[1]}/${m[2]}`);
      assert.deepEqual(fetched, ['Aspire.AppHost.Sdk/13.6.0', 'Custom.Props.Sdk/0.1.0', 'Microsoft.Build.CentralPackageVersions/2.1.3', 'Microsoft.Build.NoTargets/3.7.56'], 'MSTest.Sdk is in the user\'s cache, Traversal in the restore\'s folder');
      fs.rmSync(log);
      fs.rmSync(path.join(root, 'src/Web/obj/project.assets.json'));
      const unrestored = run({ FACTORY_RESTORE_PACKAGES: into, FACTORY_MSBUILD_FILES: list });
      fs.writeFileSync(path.join(root, 'src/Web/obj/project.assets.json'), '{}');
      assert.equal(unrestored.status, 0, unrestored.stderr);
      assert.match(fs.readFileSync(log, 'utf8'), new RegExp(`^restore ${root}/Shop\\.slnx -p:NuGetAudit=false -m:1$`, 'm'), 'the solution\'s restore under the gate audits nothing either');
      fs.rmSync(log);
      const outside = run({});
      assert.equal(outside.status, 0, outside.stderr);
      assert.ok(!fs.existsSync(log), 'outside the gate the SDKs are the restore\'s business');
    } finally {
      for (const d of [bin, cache, into]) fs.rmSync(d, { recursive: true, force: true });
    }
  });
});
