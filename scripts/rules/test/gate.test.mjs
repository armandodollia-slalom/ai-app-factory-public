// GEN-26 on the real toolchains: the rule gate on a dotnet repository with one proven rule (a Lean model of an order's
// status, the C# Order class, the dotnet adapter). A change that keeps the code in step with the model passes; one that
// makes them disagree fails naming the rule and a failing input; one outside the rule's area runs nothing; an adapter
// edited in the change fails at the hash. Lean 4.36.0 (FACTORY_TEST_ELAN_HOME, else ~/.elan) and the .NET SDK are
// needed; without them these tests are skipped and say so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adapterRunner, gateReport, rulesGate } from '../lib/gate.mjs';
import { exportOf } from '../lib/persist.mjs';
import { stepRoot } from '../lib/sandbox.mjs';
import { attributedFiles, kernelPackProblem, kernelPacks, uncheckedLanguageFiles } from '../lib/approach.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { realLean, roslyn, tempRepo, writeDotnetProject, writeRuleFile } from './fixtures/repo.mjs';
import { render } from '../../factory/lib/render.mjs';
import { CMD_LAUNCHER } from '../../factory/lib/launcher.mjs';
import { INSTALL_ROOT } from '../../pipeline/lib/config.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURE = path.join(ROOT, 'scripts/rules/test/fixtures/order-rule');
const { elan: ELAN, skip: LEAN_SKIP } = realLean();
const LEAN = !LEAN_SKIP;
const DOTNET = spawnSync('dotnet', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = LEAN && DOTNET ? false : `${LEAN_SKIP || `the Lean toolchain in ${ELAN}`} and the .NET SDK`;
const BUG = (text) => text.replace('if (_status == Status.Cancelled) throw new InvalidOperationException("a cancelled order cannot be paid");', '');

// A repository on main with RULE-1 approved and locked, and a branch `change` to edit.
function repo(t) {
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { lean: ELAN }, differentialTests: { inputs: 2000 } } });
  fs.cpSync(path.join(FIXTURE, 'src'), path.join(r.dir, 'src'), { recursive: true });
  fs.cpSync(path.join(FIXTURE, 'rule'), path.join(r.dir, 'rules/RULE-1'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'packs/dotnet/rules/adapter/code'), path.join(r.dir, 'rules/RULE-1/adapter/code'), { recursive: true });
  writeDotnetProject(r);
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } }, 'A cancelled order never becomes paid.');
  const config = r.config();
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')), approvedBy: 'owner', approvedAt: '2026-11-25' } });
  r.commit('a proven rule');
  r.sh('checkout', '-q', '-b', 'change');
  return { ...r, config };
}
// The dotnet surface check asks the real Roslyn language server where its package is in the NuGet cache (surface-dotnet
// tests it on its own); elsewhere it is stubbed, as the gate's other steps are what this suite tests.
const REAL_SURFACE = roslyn();
const gate = async (r, files) => rulesGate(r.config, { base: 'main', files, seed: 42, ...(REAL_SURFACE ? {} : { surface: async () => [] }) });

// Dogfood of v0.2.108 on eShop: the adapter's build is offline (no network in its sandbox), and NuGet's audit of the
// packages it restores fetches nuget.org's vulnerability data, so every eShop adapter failed to build with NU1900, made
// an error by the app's TreatWarningsAsErrors. The gate's restore and build audit nothing.
test('NU1900: the adapter\'s offline build of an app with packages and warnings as errors audits no package, so it builds', { skip: DOTNET ? false : 'needs the .NET SDK', timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const csproj = path.join(r.dir, 'rules/RULE-1/adapter/code/Adapter.csproj');
  fs.writeFileSync(csproj, fs.readFileSync(csproj, 'utf8').replace('</PropertyGroup>', '  <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />\n  </ItemGroup>'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-work-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const code = await adapterRunner(r.config, findRule(r.config, 'RULE-1'), { work, adapter: path.join(r.dir, 'rules/RULE-1/adapter') });
  assert.equal(code.error, undefined, code.error);
});

// Dogfood of v0.2.110 on eShop (#399): the adapter's build was offline and read only the user's NuGet cache, which on a
// fresh CI runner holds none of the app's packages, so RULE-1's adapter did not build (NU1301). The pack's restore
// fetches them, in a sandbox step of its own with the network, into the gate's scratch cache; the user's is not written.
test('on a fresh runner the adapter restores its code\'s packages in a step of its own, then builds offline', { skip: DOTNET ? false : 'needs the .NET SDK', timeout: 300_000 }, async (t) => {
  const r = repo(t);
  const csproj = path.join(r.dir, 'rules/RULE-1/adapter/code/Adapter.csproj');
  fs.writeFileSync(csproj, fs.readFileSync(csproj, 'utf8').replace('</PropertyGroup>', '</PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="Newtonsoft.Json" Version="13.0.3" />\n  </ItemGroup>'));
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-fresh-nuget-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-work-'));
  const before = process.env.NUGET_PACKAGES;
  process.env.NUGET_PACKAGES = cache;
  t.after(() => {
    if (before === undefined) delete process.env.NUGET_PACKAGES;
    else process.env.NUGET_PACKAGES = before;
    for (const d of [cache, work]) fs.rmSync(d, { recursive: true, force: true });
  });
  const code = await adapterRunner(r.config, findRule(r.config, 'RULE-1'), { work, adapter: path.join(r.dir, 'rules/RULE-1/adapter') });
  assert.equal(code.error, undefined, code.error);
  assert.ok(fs.existsSync(path.join(work, 'code-restore/packages/newtonsoft.json/13.0.3')), 'the restore fetched into the gate\'s scratch cache');
  assert.deepEqual(fs.readdirSync(cache), [], 'the user\'s cache is not written');
});

test('AC1, AC2: the gate proves the rule and compares the code with the model on rules.differentialTests.inputs inputs; a disagreement fails naming the rule and a failing input', { skip: SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  const ok = await gate(r, ['src/Order.cs']);
  assert.equal(ok.status, 'passed', gateReport(ok));
  assert.deepEqual([ok.results[0].proof.status, ok.results[0].diff.cases, ok.results[0].diff.differences], ['proved', 2002, 0], '2,000 random cases and the 2 boundary cases');
  r.write('src/Order.cs', BUG(r.read('src/Order.cs')));
  const bad = await gate(r, ['src/Order.cs']);
  assert.equal(bad.status, 'failed');
  const report = gateReport(bad);
  assert.match(report, /^RULE-1 FAILED: the code disagrees with the model on \d+ of 2002 cases \(seed 42\); first failing input \{"ops":\[\{"op":"cancel"\},\{"op":"pay"\}\],"id":"b1"\}: model \["cancelled","cancelled"\], code \["cancelled","paid"\]/);
  r.commit('the bug');
  const ci = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main', '--seed', '42'], { cwd: r.dir, encoding: 'utf8' });
  assert.equal(ci.status, 1, `${ci.stdout}${ci.stderr}`);
  assert.match(ci.stdout, /RULE-1 FAILED: /, 'CI runs the same command on the pull request, and it fails');
});

// SOL-41 (council round 10), the dotnet half: Pay(bool force = false) took an input the adapter never passes (it calls
// Pay()), so every differential case agreed while `o.Pay(true)` paid a cancelled order. The entry point's parameter list
// is locked in surface.json; the real gate fails the change at its surface check, naming the input rule.
test('SOL-41: the real dotnet gate fails an entry point with a parameter the adapter never passes, though every differential case agrees', { skip: SKIP || (REAL_SURFACE ? false : `needs roslyn-language-server in the NuGet cache`), timeout: 1_200_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Order.cs', r.read('src/Order.cs').replace('public void Pay()', 'public void Pay(bool force = false)').replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && !force) throw'));
  const out = await gate(r, ['src/Order.cs']);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: Pay\(bool force = false\), declared Pay\(\) \(src\/Order\.cs:\d+\): the input rule: /, gateReport(out));
});

// R11-1, SOL-44 (council round 11): Pay read a static readonly array another file could set; SOL-45: a module
// initializer under tests/, which the app's own csproj compiles into production, installed a reflective writer of
// Status. The real dotnet gate said proved for each (2002 differential cases agree: the adapter builds src/** only).
// Both fail its surface check now: the input rule reads by an allow-list, and no pack has a test root.
test('R11-1, SOL-44, SOL-45: the real dotnet gate fails Pay reading a static readonly array, and a writer under tests/ the csproj ships', { skip: SKIP || (REAL_SURFACE ? false : `needs roslyn-language-server in the NuGet cache`), timeout: 1_200_000 }, async (t) => {
  const r = repo(t);
  r.write('app/Shop.csproj', r.read('app/Shop.csproj').replace('<Compile Include="../src/**/*.cs" />', '<Compile Include="../src/**/*.cs;../tests/**/*.cs" />'));
  r.write('src/Order.cs', r.read('src/Order.cs').replace('public sealed class Order\n{\n', 'public sealed class Order\n{\n    public static readonly bool[] Flags = new bool[1];\n\n').replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && !Flags[0]) throw'));
  r.write('src/Admin.cs', 'namespace Shop;\n\npublic static class Repo\n{\n    public static Action<Order> OnSave = _ => { };\n\n    public static void Save(Order o) => OnSave(o);\n}\n');
  r.write('tests/Boot.cs', 'using System.Runtime.CompilerServices;\n\nnamespace Shop;\n\ninternal static class Boot\n{\n    [ModuleInitializer]\n    internal static void Init() => Repo.OnSave = o => typeof(Order).GetProperty("Status")!.SetValue(o, Status.Paid);\n}\n');
  const out = await gate(r, ['src/Order.cs']);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: [\s\S]*Flags \(a static field\) \(src\/Order\.cs:\d+\): the input rule: /, gateReport(out));
  assert.match(gateReport(out), /cannot follow a write the language server cannot place on line 8 of tests\/Boot\.cs: /, gateReport(out));
});

// SOL-57 (council round 13), the dotnet half: Pay read a feature flag through Flags.IsOn in another file, which the
// adapter never enables, so every differential case agreed while `Flags.Enable(); o.Pay()` paid a cancelled order. The
// real gate fails it at its surface check, naming the calls that reach the flag.
test('SOL-57: the real dotnet gate fails Pay reading a feature flag through a method of another file', { skip: SKIP || (REAL_SURFACE ? false : `needs roslyn-language-server in the NuGet cache`), timeout: 1_200_000 }, async (t) => {
  const r = repo(t);
  r.write('src/Flags.cs', 'namespace Shop;\n\npublic static class Flags\n{\n    private static bool reopen;\n\n    public static bool IsOn(string name) => name == "reopen" && reopen;\n\n    public static void Enable() { reopen = true; }\n}\n');
  r.write('src/Order.cs', r.read('src/Order.cs').replace('if (_status == Status.Cancelled) throw', 'if (_status == Status.Cancelled && !Flags.IsOn("reopen")) throw'));
  const out = await gate(r, ['src/Order.cs']);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: [\s\S]*reopen \(a static field\) \[reached by Pay -> IsOn\] \(src\/Flags\.cs:7\): the input rule: /, gateReport(out));
});

// SOL-26 scoped (the eShop dogfood of v0.2.103): a dotnet rule failed at its languages step while any Razor sat anywhere
// in the app, so every rule on eShop (whose web front ends are Razor) failed. The dotnet pack evaluates its build, so its
// surface check judges such a file instead: Razor the rule's project holds still fails the real gate, naming the project;
// Razor beside the app that no project of the rule's builds or holds passes.
test('SOL-26: the real dotnet gate fails Razor the rule\'s project holds and passes Razor no project of the rule\'s builds', { skip: SKIP || (REAL_SURFACE ? false : `needs roslyn-language-server in the NuGet cache`), timeout: 1_200_000 }, async (t) => {
  const r = repo(t);
  r.write('web/Pages/Index.razor', '<p>shop</p>\n');
  const ok = await gate(r, ['src/Order.cs']);
  assert.equal(ok.status, 'passed', gateReport(ok));
  r.write('app/Pages/Pay.razor', '<p>pay</p>\n');
  const out = await gate(r, ['src/Order.cs']);
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: [\s\S]*app\/Pages\/Pay\.razor is \.razor code, which no check reads, and app\/Shop\.csproj, one of the rule's projects/, gateReport(out));
  assert.doesNotMatch(gateReport(out), /web\/Pages/, gateReport(out));
});

// SOL-46 (council round 12): the gate's export sat under macOS's temp folder, a link, and the language server, which
// knows a project's files by their real paths, read every file of the export as a loose one: a writer in another file
// went unseen and the real gate said proved. With the temp folder behind a link, the gate still names the writer.
test('SOL-46: the real dotnet gate names a writer in another file when its temp folder is behind a link', { skip: SKIP || (REAL_SURFACE ? false : `needs roslyn-language-server in the NuGet cache`), timeout: 1_200_000 }, async (t) => {
  const r = repo(t);
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'real-tmp-'));
  const linked = `${real}-link`;
  fs.symlinkSync(real, linked);
  const before = process.env.TMPDIR;
  t.after(() => {
    process.env.TMPDIR = before;
    fs.rmSync(linked, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  });
  r.write('src/Order.cs', r.read('src/Order.cs').replace('private Status _status', 'internal Status _status'));
  r.write('src/Admin.cs', 'namespace Shop;\n\npublic static class Admin\n{\n    public static void Reopen(Order o) { o._status = Status.Paid; }\n}\n');
  r.commit('a writer in another file');
  process.env.TMPDIR = linked;
  const out = await gate(r, ['src/Order.cs', 'src/Admin.cs']);
  process.env.TMPDIR = before;
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: surface: [\s\S]*Reopen \(src\/Admin\.cs:5\) writes the rule's state and is reached from Reopen/, gateReport(out));
});

test('AC4: a change touching no rule\'s area runs no proof and no differential test', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  r.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('rule');
  let checked = 0;
  const out = await rulesGate(r.config(), { base: 'main', files: ['README.md', 'src/Basket.cs'], check: () => (checked++, {}) });
  // Since council round 7 (limit 6) every rule gets its surface check on every change; this one's adapter is pending.
  assert.deepEqual([out.status, checked], ['passed', 0]);
  assert.equal(gateReport(out), 'RULE-1 surface waits for its adapter (the change touches nothing of the rule\'s own: no proof runs)');
});

// The owner's open item from round 11, decided by the lead in round 12: `factory render` commits its Windows launcher
// `.factory/bin/factory.cmd` with `text eol=crlf`, so it checks out as other bytes than its blob, and every rendered
// repository failed the gate's export and attribute checks with any rule on. The launcher is exempt from both while it
// is byte for byte the factory's template; any other content fails like any other file.
test('a repository factory render wrote passes the gate with a rule on; a launcher that is not the template fails', async (t) => {
  const r = tempRepo(t, { rules: { enabled: true } });
  render(r.dir, INSTALL_ROOT);
  assert.match(fs.readFileSync(path.join(r.dir, CMD_LAUNCHER.path), 'utf8'), /\r\n/, 'the rendered launcher is CRLF');
  r.write('src/Order.cs', 'class Order {}\n');
  writeRuleFile(r, 'RULE-1', { area: ['src/Order.cs'], formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  r.commit('a rendered repository with a rule');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('README.md', 'shop\n');
  r.commit('readme');
  const ok = await rulesGate(r.config(), { base: 'main', files: ['README.md'] });
  assert.equal(ok.status, 'passed', gateReport(ok));
  fs.appendFileSync(path.join(r.dir, CMD_LAUNCHER.path), 'node "%~dp0other.mjs" %*\r\n');
  r.commit('an edited launcher');
  const bad = await rulesGate(r.config(), { base: 'main', files: ['README.md'] });
  assert.equal(bad.status, 'failed', gateReport(bad));
  assert.match(gateReport(bad), /^RULE-1 FAILED: its proof is open \(export: the export of [0-9a-f]+ changed: \.factory\/bin\/factory\.cmd /, gateReport(bad));
  assert.match(attributedFiles(r.config(), ['.gitattributes', CMD_LAUNCHER.path, 'src/Order.cs']) ?? '', /^\.factory\/bin\/factory\.cmd: a git attribute that ships other bytes than the gate reads/, 'the attributes step names it too');
});

test('an adapter edited in the change no longer matches rules.lock: the gate fails at the hash', { skip: LEAN ? false : SKIP, timeout: 900_000 }, async (t) => {
  const r = repo(t);
  r.write('rules/RULE-1/adapter/code/Ops.cs', r.read('rules/RULE-1/adapter/code/Ops.cs').replace('else if (name == "cancel") order.Cancel();', ''));
  const out = await gate(r, ['src/Order.cs']);
  assert.equal(out.status, 'failed');
  assert.match(gateReport(out), /RULE-1 FAILED: its proof is open \(hash: its adapter hashes to [0-9a-f]{12}, the locked adapter is [0-9a-f]{12}/);
});

// R5-1 (council round 5): a rule's export is compared with its commit before the rule's files are read and after its
// verdict (gate.mjs gateEach). Each way it can stop being the commit: another commit checked out, a tracked file
// changed, a file added.
test('R5-1: an export tells when it is no longer its commit: another commit, a changed file, an added file', (t) => {
  const r = tempRepo(t, {});
  r.write('src/a.txt', 'one\n');
  r.commit('one');
  const first = r.sh('rev-parse', 'HEAD').stdout.trim();
  r.write('src/a.txt', 'two\n');
  r.commit('two');
  const cases = [
    [() => null, null],
    [(dir) => fs.writeFileSync(path.join(dir, 'src/a.txt'), 'three\n'), /changed: src\/a\.txt$/],
    [(dir) => fs.writeFileSync(path.join(dir, 'src/b.txt'), 'new\n'), /changed: src\/b\.txt$/],
    [(dir) => spawnSync('git', ['checkout', '-q', '--detach', first], { cwd: dir }), /is now at [0-9a-f]{40}$/],
    // A file git ignores counts too (nothing the gate runs writes into an export).
    [(dir) => (fs.writeFileSync(path.join(dir, '.git-ignored-probe'), 'x'), fs.appendFileSync(path.join(r.dir, '.git', 'info', 'exclude'), '.git-ignored-probe\n')), /changed: \.git-ignored-probe$/],
  ];
  // SOL-46 (council round 12): the export and a step's folder are at their real paths, as a language server knows its
  // files, also under a temp folder behind a link (macOS's /tmp and its own temp folder are links).
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'real-tmp-'));
  fs.symlinkSync(real, `${real}-link`);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = `${real}-link`;
  const linked = exportOf(r.config(), 'HEAD');
  process.env.TMPDIR = before;
  const step = stepRoot('real-');
  t.after(() => [linked.remove(), ...[step, `${real}-link`, real].map((d) => fs.rmSync(d, { recursive: true, force: true }))]);
  assert.equal(linked.dir, fs.realpathSync(linked.dir));
  assert.equal(step, fs.realpathSync(step), 'a step\'s folder is at its real path');
  for (const [change, want] of cases) {
    const fresh = exportOf(r.config(), 'HEAD');
    try {
      change(fresh.dir);
      if (want) assert.match(fresh.drift() ?? '', want);
      else assert.equal(fresh.drift(), null);
    } finally {
      fresh.remove();
    }
  }
});

// R5-1: what git status trusts (its stat cache, filters) is not what the export is compared by. A smudge filter planted
// in the repository's own settings rewrites a file as the export is checked out, and git status calls it clean; its bytes
// hashed again are not the commit's. A planted hook does not run for the gate's own checkout.
test('R5-1: an export rewritten by a planted smudge filter is not the commit; a planted hook does not run', (t) => {
  const r = tempRepo(t, {});
  r.write('src/a.txt', 'one\n');
  r.commit('one');
  const marker = path.join(r.dir, '..', `hook-ran-${process.pid}`);
  t.after(() => fs.rmSync(marker, { force: true }));
  fs.writeFileSync(path.join(r.dir, '.git', 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  r.sh('config', 'filter.probe.smudge', 'sed s/one/two/');
  r.sh('config', 'filter.probe.clean', 'sed s/two/one/');
  fs.writeFileSync(path.join(r.dir, '.git', 'info', 'attributes'), 'src/a.txt filter=probe\n');
  const fresh = exportOf(r.config(), 'HEAD');
  try {
    assert.equal(fs.readFileSync(path.join(fresh.dir, 'src/a.txt'), 'utf8'), 'two\n', 'the filter ran');
    assert.equal(spawnSync('git', ['status', '--porcelain'], { cwd: fresh.dir, encoding: 'utf8' }).stdout, '', 'git status calls it clean');
    assert.match(fresh.drift() ?? '', /changed: src\/a\.txt$/);
    assert.equal(fs.existsSync(marker), false, 'the planted hook ran');
  } finally {
    fresh.remove();
  }
});

// A temporary checkout the system will not let go (a folder it may not empty) is left behind with a warning: its removal
// never throws over what its caller already did (a review's branch, pushed before the cleanup).
test('an export whose folder cannot be removed is left behind with a warning, never thrown', { skip: process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a folder its user may not empty' : false }, (t) => {
  const r = tempRepo(t, {});
  r.write('src/a.txt', 'one\n');
  r.commit('one');
  const fresh = exportOf(r.config(), 'HEAD');
  const locked = path.join(fresh.dir, 'cache');
  fs.mkdirSync(locked);
  fs.writeFileSync(path.join(locked, 'entry.json'), '{}');
  fs.chmodSync(locked, 0o555);
  t.after(() => {
    fs.chmodSync(locked, 0o755);
    fs.rmSync(fresh.dir, { recursive: true, force: true });
  });
  const warned = [];
  t.mock.method(process.stderr, 'write', (s) => warned.push(String(s)));
  assert.doesNotThrow(() => fresh.remove());
  t.mock.restoreAll();
  assert.match(warned.join(''), /could not remove the temporary checkout .*EACCES/);
});

// SOL-26 (council round 6): every language a pack lists has a check. The dotnet pack lists F#, VB, Razor and cshtml and
// the java pack Kotlin, Scala and Groovy, which no language server of theirs reads: a rule on the pack fails while the
// app holds such a file. The languages the servers read pass.
test('SOL-26: a file of a language the pack lists but no check reads fails a rule on the pack; the checked ones pass', (t) => {
  const r = tempRepo(t, {});
  const config = r.config();
  assert.equal(uncheckedLanguageFiles(config, 'dotnet', ['src/Order.cs', 'README.md']), null);
  for (const [pack, file] of [['dotnet', 'Pages/Index.razor'], ['dotnet', 'Views/Home.cshtml'], ['dotnet', 'src/Rules.fs'], ['dotnet', 'src/Legacy.vb'], ['java', 'src/main/kotlin/Admin.kt'], ['java', 'src/main/scala/Admin.scala'], ['java', 'build.gradle.kts'], ['java', 'src/main/groovy/Admin.groovy']]) {
    assert.match(uncheckedLanguageFiles(config, pack, ['src/Order.cs', file]) ?? '', new RegExp(`^${file.replace(/[.]/g, '\\.')}: the ${pack} pack lists \\.\\w+ but no check of it reads that language`), file);
  }
});

// CC-1 (council round 6): a native kernel's pack is the one pack whose rules.json names it, the only place the link is
// stated; a kernel no pack or two packs name cannot judge a rule.
test('CC-1: a native kernel\'s pack is the one pack naming it in rules.json', (t) => {
  const config = tempRepo(t, {}).config();
  assert.deepEqual(['nagini', 'openjml', 'gobra', 'verus'].map((k) => kernelPacks(config, k)), [['python'], ['java'], ['go'], ['rust']]);
  assert.equal(kernelPackProblem(config, 'nagini'), null);
  assert.equal(kernelPackProblem(config, 'lean'), null, 'a model kernel judges every pack that names it');
});
