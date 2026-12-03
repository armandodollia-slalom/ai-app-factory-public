// The dotnet pack's MSBuild evaluation under the rule gate (council round 12, SOL-46 and SOL-47; evaluate.mjs): what each
// project compiles in Debug and in Release and for each of its target frameworks, which analyzers and project
// references it has, and every file it imports with the targets and tasks each declares, comments aside. Needs the
// .NET SDK (an evaluation needs no restore and no targeting pack); it skips without it.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileInputs, declared, preprocessedFiles } from '../evaluate.mjs';
import { compileSetProblems, evaluationArgs, programsApart } from '../../../../scripts/rules/lib/projects.mjs';
import { filePrograms } from '../../../../scripts/rules/lib/surface.mjs';
import { scope } from '../scope.mjs';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'evaluate.mjs');
const DOTNET = spawnSync('dotnet', ['--version']).status === 0 ? false : 'needs the .NET SDK';

test('the preprocessed project is read section by section: each file\'s targets and tasks, comments aside; a banner naming no file is an unknown file\'s', () => {
  const banner = (lines) => `<!--\n${'='.repeat(40)}\n${lines.join('\n')}\n${'='.repeat(40)}\n-->`;
  const text = `${banner(['/repo/app/Shop.csproj'])}\n<Project>\n  <!-- <Target Name="Commented" /> -->\n  ${banner(['  <Import Project="x.props">', '', '/sdk/x.props'])}\n  <Target Name="SdkOwn" />\n  ${banner(['  </Import>', '', '/repo/app/Shop.csproj'])}\n  <Target Name="Gen" BeforeTargets="CoreCompile"><Message Text="x" /></Target>\n  <UsingTask TaskName="Inline" TaskFactory="RoslynCodeTaskFactory" />\n  ${banner(['  </Import>'])}\n  <Target Inputs="a" />\n</Project>\n`;
  const sections = preprocessedFiles(text).map((s) => ({ file: s.file, ...declared(s.text) }));
  assert.deepEqual(sections, [
    { file: '/repo/app/Shop.csproj', targets: [], tasks: [] },
    { file: '/sdk/x.props', targets: ['SdkOwn'], tasks: [] },
    { file: '/repo/app/Shop.csproj', targets: ['Gen'], tasks: ['Inline'] },
    { file: null, targets: ['(unnamed)'], tasks: [] },
  ]);
});

test('a project is evaluated in Debug and Release and for each target framework, each with what it compiles', { skip: DOTNET, timeout: 300_000 }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evaluate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }), fs.writeFileSync(path.join(root, rel), text));
  write('src/A.cs', 'class A {}\n');
  write('boot/Release.inc', 'x\n');
  write('boot/Net9.inc', 'x\n');
  write('app/Shop.csproj', '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFrameworks>net10.0;net9.0</TargetFrameworks>\n    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>\n  </PropertyGroup>\n  <ItemGroup>\n    <Compile Include="../src/**/*.cs" />\n    <Compile Include="../boot/Release.inc" Condition="\'$(Configuration)\' == \'Release\'" />\n    <Compile Include="../boot/Net9.inc" Condition="\'$(TargetFramework)\' == \'net9.0\'" />\n  </ItemGroup>\n  <!-- <Target Name="Commented" /> -->\n</Project>\n');
  write('Shop.slnx', '<Solution>\n  <Project Path="app/Shop.csproj" />\n</Solution>\n');
  const out = path.join(root, 'evaluation.json');
  // SOL-50 (council round 13): a tracked MSBuild file is read as written whether the build imports it or not: a target
  // behind a CI-only import is named.
  write('build/ship.targets', '<Project>\n  <Target Name="Ship" BeforeTargets="CoreCompile" />\n</Project>\n');
  const r = spawnSync(process.execPath, [SCRIPT, out, '--read', 'build/ship.targets', 'app/Shop.csproj'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const evaluation = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(evaluation.solutionProjects, [path.join(root, 'app/Shop.csproj')]);
  const compiled = evaluation.evaluations.map((e) => [e.configuration, e.targetFramework, e.compile.map((f) => path.relative(root, f)).sort(), e.error ?? null]);
  assert.deepEqual(compiled, [
    ['Debug', 'net10.0', ['src/A.cs'], null],
    ['Debug', 'net9.0', ['boot/Net9.inc', 'src/A.cs'], null],
    ['Release', 'net10.0', ['boot/Release.inc', 'src/A.cs'], null],
    ['Release', 'net9.0', ['boot/Net9.inc', 'boot/Release.inc', 'src/A.cs'], null],
  ]);
  assert.deepEqual(evaluation.tracked.map((f) => [path.relative(root, f.file), f.targets, f.inputs]), [['build/ship.targets', ['Ship'], []], ['app/Shop.csproj', [], []]]);
  assert.ok(evaluation.evaluations.every((e) => e.files.some((f) => f.file === path.join(root, 'app/Shop.csproj')) && e.files.every((f) => !f.targets.includes('Commented'))), 'the project file is read, a commented target is none');
});

// The lead's ruling after round 12: what decides the compiled files reads only what the gate fixes (Configuration and
// TargetFramework, which it evaluates in every value, and the project's own folders: as properties, never an item or
// metadata of those names). An environment variable in an
// ItemGroup's or a When's condition, in a Compile item's Include, Remove or Condition (a property function too), and in
// a property that chooses the default items is named; a condition on Configuration or TargetFramework, a property
// appending to itself, a property that decides nothing, a target's own items and a comment are not.
test('what decides the compiled files reads no input the gate cannot fix', () => {
  const project = `<Project>
  <!-- <Compile Include="$(Z)" /> -->
  <ItemGroup Condition="'$(CI)' == 'true'"><Compile Include="a.cs" /></ItemGroup>
  <Choose><When Condition="'$(OS)' == 'Unix'"><ItemGroup><Compile Remove="b.cs" /></ItemGroup></When></Choose>
  <ItemGroup>
    <Compile Include="$(SRC)/**/*.cs" />
    <Compile Remove="x.cs" Condition="$([System.Environment]::GetEnvironmentVariable('X')) != ''" />
    <Compile Update="y.cs" Condition="'@(Flags)' != ''" />
    <Compile Include="@(Configuration);%(TargetFramework.Identity)" />
    <Compile Include="../src/**/*.cs;$(MSBuildProjectDirectory)/gen/*.cs" Condition="'$(Configuration)|$(TargetFramework)' == 'Release|net10.0'" />
  </ItemGroup>
  <PropertyGroup>
    <DefaultItemExcludes>$(DefaultItemExcludes);$(EXCL)</DefaultItemExcludes>
    <EnableDefaultCompileItems Condition="'$(TargetFramework)' == 'net9.0'">false</EnableDefaultCompileItems>
    <EnableDefaultItems Condition="'$(SHIP)' == '1'">false</EnableDefaultItems>
    <Other>$(HOME)</Other>
  </PropertyGroup>
  <Target Name="T"><ItemGroup><Compile Include="$(Q)" /></ItemGroup></Target>
</Project>`;
  assert.deepEqual(compileInputs(project), [
    '<ItemGroup Condition> reads $(CI)',
    '<When Condition> reads $(OS)',
    '<Compile Include> reads $(SRC)',
    "<Compile Condition> reads $([System.Environment]::GetEnvironmentVariable('X')",
    "<Compile Condition> reads @(Flags)",
    '<Compile Include> reads @(Configuration)',
    '<Compile Include> reads %(TargetFramework.Identity)',
    '<DefaultItemExcludes> reads $(EXCL)',
    '<EnableDefaultItems Condition> reads $(SHIP)',
  ]);
});

// Council round 13, R13-3 and SOL-50 (narrowed): an `<Otherwise>` (and a later `<When>`) is decided by every earlier
// `<When>` of its `<Choose>`; a condition function (Exists, HasTrailingSlash) is the file system's or the machine's
// choice; an Import's condition decides what the imported file brings; TargetFramework, TargetFrameworks and
// Configuration are the gate's to set, so the app gives literals (Configuration one the gate evaluates). A Choose on
// Configuration, a self-append of TargetFrameworks and a literal Release default pass.
test('R13-3: every branch of a Choose, a condition function, an Import condition and a non-literal TargetFramework or Configuration are named', () => {
  const project = `<Project>
  <Choose>
    <When Condition="'$(Configuration)' == 'Debug'"><ItemGroup><Compile Include="debug.cs" /></ItemGroup></When>
    <When Condition="'$(SHIP)' == '1'"><ItemGroup><Compile Include="ship.cs" /></ItemGroup></When>
    <Otherwise><ItemGroup><Compile Include="../src/Admin.cs" /></ItemGroup></Otherwise>
  </Choose>
  <ItemGroup Condition="Exists('Generated')"><Compile Include="Generated/**/*.cs" /></ItemGroup>
  <ItemGroup><Compile Include="b.cs" Condition="'$(Configuration)' == 'Release' and HasTrailingSlash('$(MSBuildProjectDirectory)')" /></ItemGroup>
  <Import Project="../build/ship.targets" Condition="'$(ContinuousIntegrationBuild)' == 'true'" />
  <Import Project="../build/release.props" Condition="'$(Configuration)' == 'Release'" />
  <PropertyGroup>
    <TargetFramework>$(TFM)</TargetFramework>
    <TargetFrameworks>net10.0;$(TargetFrameworks)</TargetFrameworks>
    <TargetFrameworks Condition="$([MSBuild]::IsOSPlatform('windows'))">$(TargetFrameworks);net10.0-windows</TargetFrameworks>
    <Configuration Condition="'$(Configuration)' == ''">Ship</Configuration>
    <Configuration Condition="'$(Configuration)' == ''">Release</Configuration>
  </PropertyGroup>
</Project>`;
  assert.deepEqual(compileInputs(project), [
    '<When Condition> reads $(SHIP)',
    '<Otherwise> after <When Condition> reads $(SHIP)',
    '<ItemGroup Condition> calls Exists(...)',
    '<Compile Condition> calls HasTrailingSlash(...)',
    '<Import Condition> reads $(ContinuousIntegrationBuild)',
    '<TargetFramework> reads $(TFM)',
    "<TargetFrameworks Condition> reads $([MSBuild]::IsOSPlatform('windows')",
    '<Configuration> is Ship, which the gate does not evaluate (it evaluates Debug and Release)',
  ]);
  assert.deepEqual(compileInputs('<Project><Choose><When Condition="\'$(Configuration)\' == \'Release\'"><ItemGroup><Compile Include="r.cs" /></ItemGroup></When><Otherwise><ItemGroup><Compile Include="d.cs" /></ItemGroup></Otherwise></Choose></Project>'), [], 'a Choose on Configuration');
});

// SOL-50 (council round 13), the gate's half (projects.mjs): every tracked MSBuild file is judged as written, imported or
// not, once (an evaluated part of a tracked file is not judged again); a part from no named file still is.
test('SOL-50: the gate judges each tracked MSBuild file as written, once, imported or not', () => {
  const root = '/repo';
  const file = (rel, over = {}) => ({ file: `${root}/${rel}`, targets: [], tasks: [], inputs: [], ...over });
  const evaluation = {
    solution: `${root}/Shop.slnx`,
    solutionProjects: [`${root}/app/Shop.csproj`],
    tracked: [file('app/Shop.csproj'), file('build/ship.targets', { targets: ['Ship'] }), file('build/ci.props', { inputs: ['<Import Condition> reads $(CI)'] })],
    evaluations: ['Debug', 'Release'].map((configuration) => ({ project: `${root}/app/Shop.csproj`, configuration, targetFramework: null, compile: [`${root}/src/A.cs`], analyzers: [], references: [], files: [file('app/Shop.csproj'), file('build/ship.targets', { targets: ['Ship'] }), { file: null, targets: ['Loose'], tasks: [], inputs: [] }] })),
  };
  const problems = compileSetProblems(root, evaluation, ['src/A.cs']);
  assert.deepEqual(problems.map((p) => p.split(', which')[0].split(': the gate')[0]), [
    'build/ship.targets, an MSBuild file of the app, declares the target Ship',
    'build/ci.props, an MSBuild file of the app, decides what compiles from what the gate cannot fix (<Import Condition> reads $(CI))',
    'a part of the build the preprocessed project names no file for, imported by app/Shop.csproj (Debug), declares the target Loose',
    'a part of the build the preprocessed project names no file for, imported by app/Shop.csproj (Release), declares the target Loose',
  ]);
});

// Council round 14, acceptance B: the constants `#if` reads are decided like the compiled files: a DefineConstants (or
// DefineDebug, DefineTrace) set from a build property the gate does not fix, or under its condition, is named; one
// appending to itself, or decided by Configuration, is not.
test('acceptance B: DefineConstants reads no input the gate cannot fix', () => {
  const project = `<Project>
  <PropertyGroup Condition="'$(SupportBuild)' == 'true'">
    <DefineConstants>$(DefineConstants);SUPPORT_BUILD</DefineConstants>
  </PropertyGroup>
  <PropertyGroup>
    <DefineConstants>$(DefineConstants);$(EXTRA)</DefineConstants>
    <DefineDebug Condition="'$(CI)' != ''">true</DefineDebug>
    <DefineConstants Condition="'$(Configuration)' == 'Release'">$(DefineConstants);SHIP</DefineConstants>
  </PropertyGroup>
</Project>`;
  assert.deepEqual(compileInputs(project), ['<PropertyGroup Condition> reads $(SupportBuild)', '<DefineConstants> reads $(EXTRA)', '<DefineDebug Condition> reads $(CI)']);
});

// Council round 14, C14-MAUI and SOL-61, the gate's half (projects.mjs): with the rule's files named, the build rules
// apply only to the projects that compile one of them or reference one that does (through any number of references),
// and to the MSBuild files those import or no evaluation imports. A MAUI project choosing TargetFrameworks by
// IsOSPlatform, a test project with a target, and a targets file only it imports, none reaching the rule's code, pass;
// the same in the rule's project, in a project referencing it, or in a file no build imports, fail.
test('C14-MAUI, SOL-61: the build rules apply to the projects that compile or reference the rule\'s files', () => {
  const root = '/repo';
  const file = (rel, over = {}) => ({ file: `${root}/${rel}`, targets: [], tasks: [], inputs: [], ...over });
  const MAUI = ["<TargetFrameworks Condition> reads $([MSBuild]::IsOSPlatform('windows')"];
  const tracked = [file('src/Domain/Domain.csproj'), file('src/Api/Api.csproj', { inputs: MAUI }), file('src/Host/Host.csproj', { targets: ['Seed'] }), file('src/Maui/Maui.csproj', { inputs: MAUI }), file('tests/Unit/Unit.csproj', { targets: ['CopyTestData'] }), file('tests/test.targets', { targets: ['Coverage'] }), file('build/ci.targets', { targets: ['Ship'] })];
  const project = (rel, compile, references = [], files = []) => ({ project: `${root}/${rel}`, configuration: 'Release', targetFramework: null, compile: compile.map((f) => `${root}/${f}`), analyzers: [`${root}/${path.dirname(rel)}/gen.dll`], references: references.map((r) => ({ path: `${root}/${r}`, outputItemType: '' })), files: [file(rel), ...files] });
  const evaluation = {
    solution: `${root}/Shop.slnx`,
    solutionProjects: ['src/Domain/Domain.csproj', 'src/Api/Api.csproj', 'src/Host/Host.csproj', 'src/Maui/Maui.csproj', 'tests/Unit/Unit.csproj'].map((p) => `${root}/${p}`),
    tracked,
    evaluations: [project('src/Domain/Domain.csproj', ['src/Domain/Order.cs']), project('src/Api/Api.csproj', ['src/Api/A.cs'], ['src/Domain/Domain.csproj']), project('src/Host/Host.csproj', ['src/Host/H.cs'], ['src/Api/Api.csproj']), project('src/Maui/Maui.csproj', ['src/Maui/M.cs']), project('tests/Unit/Unit.csproj', ['tests/Unit/T.cs'], [], [file('tests/test.targets', { targets: ['Coverage'] })])],
  };
  const checked = ['src/Domain/Order.cs', 'src/Api/A.cs', 'src/Host/H.cs', 'src/Maui/M.cs', 'tests/Unit/T.cs'];
  const named = (problems) => problems.map((p) => p.split(',')[0].split(' (')[0].split(' loads')[0]).sort();
  assert.deepEqual(named(compileSetProblems(root, evaluation, checked, ['src/Domain/Order.cs'])), ['build/ci.targets', 'src/Api/Api.csproj', 'src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Host/Host.csproj', 'src/Host/Host.csproj']);
  assert.deepEqual(named(compileSetProblems(root, evaluation, checked, null)), ['build/ci.targets', 'src/Api/Api.csproj', 'src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Host/Host.csproj', 'src/Host/Host.csproj', 'src/Maui/Maui.csproj', 'src/Maui/Maui.csproj', 'tests/Unit/Unit.csproj', 'tests/Unit/Unit.csproj', 'tests/test.targets'], 'without the rule\'s files every project is the rule\'s');
});

// Council round 15, T15-A and T15-C (mutants of round 14's rows that survived) and SOL-64's half here: a host listed
// before the project it references is one of the rule's projects all the same, and so its target fails; a
// Directory.Build.targets that a rule's project and another project both import is judged; and a rule's project, or
// one it references, that the language server's solution filter left out fails, naming it.
test('T15-A, T15-C, SOL-64: reference order, a file another project imports too, and a rule project the filter left out', () => {
  const root = '/repo';
  const file = (rel, over = {}) => ({ file: `${root}/${rel}`, targets: [], tasks: [], inputs: [], ...over });
  const at = (rel) => `${root}/${rel}`;
  const project = (rel, compile, references = [], files = []) => ({ project: at(rel), configuration: 'Release', targetFramework: null, compile: compile.map(at), analyzers: [], references: references.map((r) => ({ path: at(r), outputItemType: '' })), files: [file(rel), ...files] });
  const shared = file('Directory.Build.targets', { targets: ['Rewrite'] });
  const host = 'src/AppHost/AppHost.csproj';
  const evaluation = {
    solution: at('Shop.slnx'),
    solutionProjects: [host, 'src/Api/Api.csproj', 'src/Domain/Domain.csproj', 'src/Common/Common.csproj', 'src/Maui/Maui.csproj'].map(at),
    tracked: [file(host, { targets: ['Rewrite'] }), file('src/Api/Api.csproj'), file('src/Domain/Domain.csproj'), file('src/Common/Common.csproj'), file('src/Maui/Maui.csproj'), shared],
    evaluations: [project(host, ['src/AppHost/H.cs'], ['src/Api/Api.csproj']), project('src/Api/Api.csproj', ['src/Api/A.cs'], ['src/Domain/Domain.csproj']), project('src/Domain/Domain.csproj', ['src/Domain/Order.cs'], ['src/Common/Common.csproj', 'lib/Ext/Ext.csproj'], [shared]), project('src/Common/Common.csproj', ['src/Common/C.cs']), project('src/Maui/Maui.csproj', ['src/Maui/M.cs'], ['src/Common/Common.csproj'], [shared])],
  };
  const checked = ['src/AppHost/H.cs', 'src/Api/A.cs', 'src/Domain/Order.cs', 'src/Common/C.cs', 'src/Maui/M.cs'];
  const named = (problems) => problems.map((p) => p.split(',')[0].split(' (')[0].split(' is one of')[0]).sort();
  assert.deepEqual(named(compileSetProblems(root, evaluation, checked, ['src/Domain/Order.cs'])), ['Directory.Build.targets', host]);
  const loaded = new Set(['src/Api/Api.csproj', 'src/Domain/Domain.csproj'].map(at));
  const left = (set) => compileSetProblems(root, evaluation, checked, ['src/Domain/Order.cs'], set).filter((p) => p.includes('left it out')).map((p) => p.split(' ')[0]).sort();
  assert.deepEqual(left(loaded), [host, 'src/Common/Common.csproj'], 'the host and the project the Domain references, both left out; a reference outside the solution is no problem here');
  assert.deepEqual(left(new Set([...loaded, at(host), at('src/Common/Common.csproj')])), [], 'the MAUI project need not load');
});

// SOL-26 scoped as C14-MAUI (the eShop dogfood of v0.2.103: its WebApp and HybridApp hold Razor, which no check reads, and
// so failed every rule on the dotnet pack): a file of a language no check reads is a problem only when a project of the
// rule's, or one they reference, builds it in (any input item) or holds it in its folder. A front end's Razor, in a
// project that neither reaches the rule's code nor is reached by it, passes; Razor in the rule's project, in a project it
// references, or listed by one from elsewhere, fails; without the rule's files every one fails.
test('SOL-26, C14-MAUI: Razor fails a dotnet rule only where the rule\'s projects build it', () => {
  const root = '/repo';
  const at = (rel) => `${root}/${rel}`;
  const project = (rel, compile, references = [], items = []) => ({ project: at(rel), configuration: 'Release', targetFramework: null, compile: compile.map(at), items: items.map(at), analyzers: [], references: references.map((r) => ({ path: at(r), outputItemType: '' })), files: [] });
  const evaluation = {
    solution: at('Shop.slnx'),
    solutionProjects: ['src/Domain/Domain.csproj', 'src/Common/Common.csproj', 'src/WebApp/WebApp.csproj', 'src/Api/Api.csproj', 'src/Identity/Identity.csproj', 'tests/Api.Tests/Api.Tests.csproj'].map(at),
    tracked: [],
    evaluations: [project('src/Domain/Domain.csproj', ['src/Domain/Order.cs'], ['src/Common/Common.csproj']), project('src/Common/Common.csproj', ['src/Common/C.cs'], [], ['shared/Mail.cshtml']), project('src/Api/Api.csproj', ['src/Api/A.cs'], ['src/Domain/Domain.csproj']), project('src/WebApp/WebApp.csproj', ['src/WebApp/W.cs'], [], ['src/WebApp/Pages/Index.razor']), project('src/Identity/Identity.csproj', ['src/Identity/I.cs'], [], ['src/Identity/Views/Login.cshtml']), project('tests/Api.Tests/Api.Tests.csproj', ['tests/Api.Tests/T.cs'], ['src/Api/Api.csproj', 'src/Identity/Identity.csproj'])],
  };
  const checked = ['src/Domain/Order.cs', 'src/Common/C.cs', 'src/Api/A.cs', 'src/WebApp/W.cs', 'src/Identity/I.cs', 'tests/Api.Tests/T.cs'];
  const named = (unread, rule = ['src/Domain/Order.cs']) => compileSetProblems(root, evaluation, checked, rule, null, unread).filter((p) => p.includes('no check reads')).map((p) => p.split(' ')[0]).sort();
  assert.deepEqual(named(['src/WebApp/Pages/Index.razor', 'docs/Sample.razor']), [], 'a front end the rule\'s code never reaches, and a file no project holds');
  assert.deepEqual(named(['src/Api/Views/Home.cshtml', 'src/Domain/Legacy.vb', 'src/Common/Rules.fs', 'shared/Mail.cshtml']), ['shared/Mail.cshtml', 'src/Api/Views/Home.cshtml', 'src/Common/Rules.fs', 'src/Domain/Legacy.vb'], 'a project referencing the rule\'s, the rule\'s own, one it references, and a file one of them lists');
  assert.deepEqual(named(['src/WebApp/Pages/Index.razor'], null), ['src/WebApp/Pages/Index.razor'], 'without the rule\'s files every project is the rule\'s');
  // Dogfood of v0.2.109 on eShop: Ordering.FunctionalTests references Ordering.API and Identity.API, and Identity.API's
  // views failed RULE-1 though Identity.API can name none of the rule's code.
  assert.deepEqual(named(['src/Identity/Views/Login.cshtml', 'tests/Api.Tests/Page.cshtml']), ['tests/Api.Tests/Page.cshtml'], 'a project only a referrer references passes; the referrer\'s own view fails');
  assert.deepEqual(named(['src/Identity/Views/Login.cshtml'], null), ['src/Identity/Views/Login.cshtml'], 'without the rule\'s files it fails too');
});

// Dogfood c48 (an eShop fix): a .NET 10 file-based program (`#:project ../../src/Catalog.API/Catalog.API.csproj`) is
// compiled by no project and loaded by no language server, so it read as a loose file and failed every dotnet rule. One
// whose projects cannot name the rule's code is apart; one naming a rule's project (it compiles the rule's files or
// references one that does), a project the evaluation does not hold, or one that resolves to none, stays a loose file;
// a file a project compiles is no program; without the rule's files every project is the rule's.
test('file-based programs: one naming no project of the rule\'s is apart, every other one is still a loose file', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'programs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }), fs.writeFileSync(path.join(root, rel), text));
  const at = (rel) => path.join(root, rel);
  for (const p of ['src/Domain/Domain.csproj', 'src/Api/Api.csproj', 'src/Catalog/Catalog.csproj']) write(p, '<Project Sdk="Microsoft.NET.Sdk" />\n');
  write('src/Two/A.csproj', '<Project />\n');
  write('src/Two/B.csproj', '<Project />\n');
  const programs = {
    'e2e/catalog-constant.cs': '#:project ../src/Catalog/Catalog.csproj\nConsole.Write(1);\n',
    'e2e/by-folder.cs': '#!/usr/bin/env dotnet\n  #:project ../src/Catalog\n#:package Humanizer@2.14.1\n',
    'e2e/no-project.cs': '#:property LangVersion=preview\nConsole.Write(1);\n',
    'e2e/orders.cs': '#:project ../src/Api/Api.csproj\n',
    'e2e/two.cs': '#:project ../src/Two\n',
    'e2e/missing.cs': '#:project ../src/Gone/Gone.csproj\n',
    'src/Api/Compiled.cs': '#:project ../Catalog/Catalog.csproj\n',
  };
  for (const [rel, text] of Object.entries(programs)) write(rel, text);
  write('src/Domain/Order.cs', '// #:project ../Catalog/Catalog.csproj, in a comment\nnamespace Shop;\n');
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  const pack = { rules: JSON.parse(fs.readFileSync(path.resolve(path.dirname(SCRIPT), '../rules.json'), 'utf8')) };
  const found = Object.fromEntries(filePrograms({ root, settings: {} }, pack, { extensions: ['.cs'] }).map((p) => [p.file, p.projects]));
  assert.deepEqual(found, { 'e2e/by-folder.cs': [at('src/Catalog/Catalog.csproj')], 'e2e/catalog-constant.cs': [at('src/Catalog/Catalog.csproj')], 'e2e/missing.cs': [null], 'e2e/no-project.cs': [], 'e2e/orders.cs': [at('src/Api/Api.csproj')], 'e2e/two.cs': [null], 'src/Api/Compiled.cs': [at('src/Catalog/Catalog.csproj')] });
  assert.deepEqual(filePrograms({ root, settings: {} }, { rules: {} }, { extensions: ['.cs'] }), [], 'a pack that names no programs has none');
  const project = (rel, compile, references = []) => ({ project: at(rel), configuration: 'Release', targetFramework: null, compile: compile.map(at), items: [], analyzers: [], references: references.map((r) => ({ path: at(r), outputItemType: '' })), files: [] });
  const evaluation = {
    solution: at('Shop.slnx'),
    solutionProjects: ['src/Domain/Domain.csproj', 'src/Api/Api.csproj', 'src/Catalog/Catalog.csproj'].map(at),
    tracked: [],
    evaluations: [project('src/Domain/Domain.csproj', ['src/Domain/Order.cs']), project('src/Api/Api.csproj', ['src/Api/Compiled.cs'], ['src/Domain/Domain.csproj']), project('src/Catalog/Catalog.csproj', [])],
  };
  const list = Object.entries(found).map(([file, projects]) => ({ file, projects }));
  const apart = programsApart(root, evaluation, list, ['src/Domain/Order.cs']);
  assert.deepEqual([...apart].sort(), ['e2e/by-folder.cs', 'e2e/catalog-constant.cs', 'e2e/no-project.cs']);
  const checked = ['src/Domain/Order.cs', ...Object.keys(programs)];
  const loose = (set) => compileSetProblems(root, evaluation, checked, ['src/Domain/Order.cs'], null, [], set).map((p) => p.split(': compiled by')[0]);
  assert.deepEqual(loose(apart), ['e2e/orders.cs, e2e/two.cs, e2e/missing.cs'], 'a program that can name the rule\'s code, or names no single evaluated project, is still a loose file');
  assert.deepEqual(loose(new Set()), ['e2e/catalog-constant.cs, e2e/by-folder.cs, e2e/no-project.cs, e2e/orders.cs, e2e/two.cs, and 1 more'], 'before: every program was a loose file');
  assert.deepEqual([...programsApart(root, evaluation, list, null)], ['e2e/no-project.cs'], 'without the rule\'s files only a program naming no project is apart');
});

// C14-MAUI on eShop's own project layout (fixtures/eshop-layout.json: its 40 MSBuild files, solution, global.json and
// nuget.config as written), evaluated by the real dotnet msbuild as the gate does: with a dotnet rule on
// Ordering.Domain's Order.cs nothing of the build fails; without the rule's files, only the two MAUI projects'
// IsOSPlatform conditions do. Round 15 (SOL-64): the solution filter the gate loads for that rule (scope.mjs, its
// referrers) holds the Ordering projects and their tests and what they reference, no MAUI project and no other service
// (the AppHost names its services by path, not by reference), and every project the evaluation counts as the rule's;
// the evaluation's arguments are the gate's own (evaluationArgs, FU-R15-CC-3).
test('C14-MAUI: eShop\'s project layout, evaluated by dotnet msbuild, passes the build rules of a rule on its Order', { skip: DOTNET, timeout: 900_000 }, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eshop-layout-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const layout = JSON.parse(fs.readFileSync(path.resolve(path.dirname(SCRIPT), '../../../scripts/rules/test/fixtures/eshop-layout.json'), 'utf8'));
  const write = (rel, text) => (fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }), fs.writeFileSync(path.join(root, rel), text));
  for (const [rel, text] of Object.entries(layout.files)) write(rel, text);
  const sources = [...layout.projects.map((d) => `${d}/Placeholder.cs`), ...layout.sources];
  for (const rel of sources) write(rel, 'namespace Layout;\n\ninternal static class Placeholder\n{\n}\n');
  const ORDER = 'src/Ordering.Domain/AggregatesModel/OrderAggregate/Order.cs';
  write(ORDER, 'namespace Layout;\n\npublic class Order\n{\n}\n');
  const RAZOR = ['src/WebApp/Components/Pages/Home.razor', 'src/WebAppComponents/Catalog/CatalogListItem.razor', 'src/HybridApp/Components/Routes.razor', 'src/Identity.API/Views/Account/Login.cshtml'];
  for (const rel of RAZOR) write(rel, '<p>layout</p>\n');
  const spec = JSON.parse(fs.readFileSync(path.resolve(path.dirname(SCRIPT), '../rules.json'), 'utf8')).surface.evaluate;
  const out = path.join(root, 'evaluation.json');
  const r = spawnSync(process.execPath, [SCRIPT, out, ...evaluationArgs([...Object.keys(layout.files), ...sources, ORDER], spec)], { cwd: root, encoding: 'utf8', env: { ...process.env, MSBUILDDISABLENODEREUSE: '1', DOTNET_CLI_USE_MSBUILD_SERVER: '0' } });
  assert.equal(r.status, 0, r.stderr);
  const evaluation = JSON.parse(fs.readFileSync(out, 'utf8'));
  const checked = [...sources, ORDER];
  assert.deepEqual(compileSetProblems(root, evaluation, checked, [ORDER]), []);
  assert.deepEqual(compileSetProblems(root, evaluation, checked, null).map((p) => p.split(', an MSBuild')[0]), ['src/ClientApp/ClientApp.csproj', 'src/HybridApp/HybridApp.csproj']);
  const filter = scope({ worktree: root, owns: [ORDER], stateDir: path.join(root, '.scope'), options: { referrers: true } });
  assert.ok(filter.ok, filter.error);
  const loaded = new Set(filter.projects.map((p) => fs.realpathSync(path.resolve(path.dirname(filter.solution), p))));
  const rel = (p) => path.relative(root, p).split(path.sep).join('/');
  assert.deepEqual([...loaded].map(rel).filter((p) => /ClientApp|HybridApp|Catalog\.API|AppHost/.test(p)), [], 'no MAUI project, and no service that does not reference Ordering, loads');
  for (const p of ['src/Ordering.Domain/Ordering.Domain.csproj', 'src/Ordering.Infrastructure/Ordering.Infrastructure.csproj', 'src/Ordering.API/Ordering.API.csproj', 'tests/Ordering.UnitTests/Ordering.UnitTests.csproj', 'tests/Ordering.FunctionalTests/Ordering.FunctionalTests.csproj']) assert.ok([...loaded].map(rel).includes(p), `${p} loads: ${[...loaded].map(rel).join(', ')}`);
  assert.deepEqual(compileSetProblems(root, evaluation, checked, [ORDER], loaded), [], 'every project the evaluation counts as the rule\'s loads');
  const items = (p) => evaluation.evaluations.filter((e) => e.project.endsWith(p)).flatMap((e) => e.items).map(rel);
  assert.ok(items('WebApp/WebApp.csproj').includes(RAZOR[0]), 'the evaluation lists the Razor the web front end builds');
  assert.deepEqual(compileSetProblems(root, evaluation, checked, [ORDER], loaded, RAZOR), [], 'eShop\'s front ends\' Razor is no problem for a rule on its Order (SOL-26, scoped)');
  assert.deepEqual(compileSetProblems(root, evaluation, checked, [ORDER], loaded, ['src/Ordering.API/Views/Status.cshtml']).map((p) => p.split(' ')[0]), ['src/Ordering.API/Views/Status.cshtml'], 'a Razor view in the Ordering API fails');
});
