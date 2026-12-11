// A tool run that did not complete is a failure, never a clean result (scripts/pipeline/lib/analysis/outcome.mjs): a
// non-zero exit with nothing parsed (unless the exit is in cleanExit), and, for a tool that opts in
// (failOnDroppedErrors), a non-zero exit whose rule filter dropped an error-level diagnostic. A failed run's findings
// are never judged: not introduced, not compared at the merge-base, not bounced on. The local runner and the generated
// CI script apply the same rule.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
process.env.FACTORY_CACHE_DIR = tmp('fcache-');

const { normalizeTool, packAnalysis } = await import('../lib/analysis/config.mjs');
const { runSlot, runTool } = await import('../lib/analysis/runner.mjs');
const { ciOutputs, CI_SCRIPT } = await import('../lib/analysis/ci.mjs');
const { staticAnalysisSection } = await import('../lib/analysis/report.mjs');
const { configWarnings, INSTALL_ROOT } = await import('../lib/config.mjs');
const { runAsync } = await import('../lib/util.mjs');

const gitIn = (cwd) => (...args) => {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const write = (root, rel, text) => (fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }), fs.writeFileSync(path.join(root, rel), text));

const root = tmp('outcome-');
const config = { root, analysis: {} };
const tool = (over = {}) => normalizeTool('probe', { scope: 'repo', timeoutSec: 30, ...over });
const opts = () => ({ cwd: root, outDir: fs.mkdtempSync(path.join(root, 'out-')) });
// A node one-liner that prints `text` and exits with `code`.
const prints = (text, code) => ['node', '-e', `process.stdout.write(${JSON.stringify(text)}); process.exit(${code})`];

// A build that failed (an error outside the tool's security rules) with one security finding from the part that built.
const BROKEN_BUILD = 'src/a.x(3,5): error XY0001: does not build [p]\nsrc/b.x(4,1): warning SEC1: kept [p]\n';
const dropsErrors = { parse: 'msbuild', ruleFilter: ['SEC*'], failOnDroppedErrors: true };

test('a tool that exits 1 and prints nothing failed, whatever okExit says', async () => {
  const r = await runTool(config, tool({ run: ['node', '-e', 'process.exit(1)'], parse: 'lines', okExit: [0, 1] }), opts());
  assert.equal(r.status, 'error');
  assert.match(r.error, /exited 1 and nothing it printed could be read as a finding.*cleanExit/);
  assert.deepEqual(r.findings, []);
});

test('a compound command whose first step fails failed, not clean', async () => {
  const parser = path.join(root, 'empty-parser.mjs');
  // Reads `{}` (what the second step prints) as no finding.
  fs.writeFileSync(parser, 'export const parse = () => [];\n');
  const r = await runTool(config, tool({ run: `node -e "process.exit(1)" && node -e "console.log('{}')"`, parse: `module:${parser}` }), opts());
  assert.equal(r.status, 'error', r.error);
  assert.match(r.error, /exited 1 and nothing it printed could be read as a finding/);
});

test('a linter limited by ruleFilter that exits 1 on rules outside the filter is not failed', async () => {
  const out = 'src/a.x:3:5: error unused variable no-unused-vars\n';
  const r = await runTool(config, tool({ run: prints(out, 1), parse: 'lines', ruleFilter: ['security/*'] }), opts());
  assert.equal(r.status, 'ok', r.error);
  assert.deepEqual(r.findings, []);
});

test('a tool with failOnDroppedErrors fails when its filter dropped an error-level diagnostic, and judges nothing', async () => {
  const r = await runTool(config, tool({ run: prints(BROKEN_BUILD, 1), ...dropsErrors }), opts());
  assert.equal(r.status, 'error');
  assert.match(r.error, /probe exited 1: the command failed outside the rules this tool is for \(XY0001 src\/a\.x:3\)/);
  assert.deepEqual([r.findings.length, r.partial], [0, 1]);
  assert.match(r.output, /XY0001/, 'the output\'s tail is kept for the report');
});

test('the same output without failOnDroppedErrors is findings', async () => {
  const r = await runTool(config, tool({ run: prints(BROKEN_BUILD, 1), parse: 'msbuild', ruleFilter: ['SEC*'] }), opts());
  assert.equal(r.status, 'findings', r.error);
  assert.deepEqual(r.findings.map((f) => f.rule), ['SEC1']);
  assert.equal(r.partial, undefined);
});

test('exit 0 with nothing is clean, exit 1 with a finding is findings, an exit listed in cleanExit is clean', async () => {
  assert.equal((await runTool(config, tool({ run: ['node', '-e', 'process.exit(0)'], parse: 'lines' }), opts())).status, 'ok');
  const found = await runTool(config, tool({ run: prints('src/a.x:3:5: error bad thing\n', 1), parse: 'lines' }), opts());
  assert.equal(found.status, 'findings', found.error);
  const listed = await runTool(config, tool({ run: ['node', '-e', 'process.exit(3)'], parse: 'lines', cleanExit: [0, 3] }), opts());
  assert.equal(listed.status, 'ok', listed.error);
  // failOnDroppedErrors with a clean exit: a dropped error on exit 0 is not a failed run.
  const clean = await runTool(config, tool({ run: prints(BROKEN_BUILD, 0), ...dropsErrors }), opts());
  assert.equal(clean.status, 'findings', clean.error);
});

test('runSlot: a failed merge-base tool\'s partial findings are neither introduced nor bounced on', async () => {
  const repo = tmp('outcome-slot-');
  const git = gitIn(repo);
  git('init', '-q', '-b', 'main');
  write(repo, 'README.md', '# x\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  write(repo, 'src/b.x', 'one\ntwo\nthree\nnew\n');
  git('add', '-A');
  git('commit', '-qm', 'change');
  const build = { licence: 'MIT', run: prints(BROKEN_BUILD, 1), scope: 'repo', baseline: 'merge-base', block: { levels: ['warning', 'error'] }, ...dropsErrors };
  const slotConfig = { root: repo, mainRoot: repo, stateDir: '.factory/state', project: { languages: [] }, featureVerification: { precheck: {} }, analysis: { tools: { build }, stages: { story: ['build'] } } };
  let calls = 0;
  const exec = (...a) => (calls++, runAsync(...a));
  const report = await runSlot(slotConfig, 'story', { cwd: repo, base: 'main', exec });
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.preexisting, []);
  assert.equal(report.tools[0].status, 'error');
  assert.equal(report.tools[0].partial, 1);
  assert.equal(report.tools[0].introduced, 0);
  assert.equal(calls, 1, 'the merge-base is never analysed for a failed run');
  assert.equal(git('worktree', 'list').split('\n').length, 1, 'no base worktree was made');
  const section = staticAnalysisSection([report], { head: 'abcdef0123', slot: 'story' });
  assert.match(section, /- Did not run: 1\n {2}- build \(error\): build exited 1: .*, 1 finding\(s\) from the part that ran not judged/);
  assert.match(section, /Still open on this head: 0/);
});

test('the generated CI script fails the job the same way, with the output\'s tail (a secret scanner\'s stderr only)', () => {
  const repo = tmp('outcome-ci-');
  const git = gitIn(repo);
  git('init', '-q', '-b', 'main');
  write(repo, 'README.md', '# x\n');
  const quiet = (out) => ['node', '-e', `process.stdout.write(${JSON.stringify(out)}); process.stderr.write('on stderr'); process.exit(1)`];
  const tools = {
    quiet: { licence: 'MIT', run: quiet('not a finding on stdout'), parse: 'lines', scope: 'repo', baseline: 'lines', okExit: [0, 1] },
    leaks: { licence: 'MIT', run: quiet('matched-value-on-stdout'), worktreeRun: ['node', '-e', '0'], parse: 'lines', scope: 'repo', baseline: 'native', lens: 'security' },
  };
  const analysis = { tools, ci: { jobs: [{ id: 'quiet', name: 'Quiet', tools: ['quiet'] }, { id: 'leaks', name: 'Leaks', tools: ['leaks'] }] } };
  for (const o of ciOutputs({ root: repo, project: { languages: [] }, featureVerification: { precheck: {} }, analysis })) if (o.path) write(repo, o.path, o.content);
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  write(repo, 'a.txt', 'x\n');
  git('add', '-A');
  git('commit', '-qm', 'change');
  const run = (job) => spawnSync(process.execPath, [CI_SCRIPT, '--job', job, '--base', 'main'], { cwd: repo, encoding: 'utf8', env: { ...process.env, FACTORY_CACHE_DIR: tmp('cic-') } });
  const r = run('quiet');
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /quiet exited 1 and nothing it printed could be read as a finding, so the run did not complete \(if 1 means a clean run of this tool, list it in cleanExit\): not a finding on stdout/);
  const s = run('leaks');
  assert.equal(s.status, 1, s.stdout + s.stderr);
  assert.match(s.stdout + s.stderr, /leaks exited 1 and nothing it printed .*cleanExit\): on stderr/);
  assert.doesNotMatch(s.stdout + s.stderr, /matched-value-on-stdout/, 'a secret scanner\'s stdout is never printed');
});

test('a tool a signal stopped did not complete, whatever it printed before', async () => {
  const r = await runTool(config, tool({ run: ['node', '-e', "process.stdout.write('src/a.x:3:5: error bad thing\\n', () => process.kill(process.pid, 'SIGKILL'))"], parse: 'lines' }), opts());
  assert.equal(r.status, 'error', r.error);
  assert.match(r.error, /probe was stopped by a signal before it exited, so the run did not complete/);
  assert.deepEqual([r.findings.length, r.partial], [0, 1]);
});

test('a command line whose shell reports a command a signal stopped (exit 128 + n) did not complete', async () => {
  // The first step is killed, so the shell exits 137 itself: no signal reaches the runner.
  const killed = `node -e "process.stdout.write('src/a.x:3:5: error bad thing\\n', () => process.kill(process.pid, 'SIGKILL'))" && echo done`;
  const r = await runTool(config, tool({ run: killed, parse: 'lines' }), opts());
  assert.equal(r.status, 'error', r.error);
  assert.match(r.error, /probe exited 137, which a shell uses for a command a signal stopped \(or the tool's own failure code\), so the run did not complete/);
  assert.deepEqual([r.findings.length, r.partial], [0, 1]);
  // A program run directly owns its exit code: 137 with a finding is a completed run.
  const own = await runTool(config, tool({ run: prints('src/a.x:3:5: error bad thing\n', 137), parse: 'lines' }), opts());
  assert.equal(own.status, 'findings', own.error);
});

// ---- the packs' tools, replaying their commands' real output (packs/dotnet/analysis/test/fixtures/captures.json) ----

const CAPTURES = path.join(INSTALL_ROOT, 'packs', 'dotnet', 'analysis', 'test', 'fixtures');
const capture = (name) => fs.readFileSync(path.join(CAPTURES, name), 'utf8');
const captureExit = (name) => JSON.parse(capture('captures.json'))[name].exit;
// A pack's tool with its own settings and parser, its command replaced by one that prints `text` and exits `code`.
const packTool = (id, text, code) => normalizeTool(id, { ...packAnalysis(['dotnet']).tools[id], run: prints(text, code) });

test('nuget-audit: a restore that could not reach its source is a failed run, not a clean audit', async () => {
  const r = await runTool(config, packTool('nuget-audit', capture('restore-refused.txt'), captureExit('restore-refused.txt')), opts());
  assert.equal(r.status, 'error', r.error);
  assert.match(r.error, /restore or the list command failed/);
  const unread = await runTool(config, packTool('nuget-audit', capture('list-source-refused.json'), captureExit('list-source-refused.json')), opts());
  assert.equal(unread.status, 'error', unread.error);
  assert.match(unread.error, /vulnerability data could not be read/);
  const vulnerable = await runTool(config, packTool('nuget-audit', capture('list-vulnerable.json'), captureExit('list-vulnerable.json')), opts());
  assert.deepEqual([vulnerable.status, vulnerable.findings.map((f) => f.rule)], ['findings', ['GHSA-5crp-9r3c-p9vr']]);
});

test('roslyn-security: a build whose restore failed is a failed run (nothing parsed); a build that ran is read', async () => {
  const files = ['src/A.cs', 'src/B.cs', 'src/Lib/Class1.cs'];
  const refused = await runTool(config, packTool('roslyn-security', capture('build-refused.txt'), captureExit('build-refused.txt')), { ...opts(), files });
  assert.equal(refused.status, 'error', refused.error);
  assert.match(refused.error, /roslyn-security exited 1 and nothing it printed could be read as a finding/);
  const built = await runTool(config, packTool('roslyn-security', capture('build-ok.txt'), captureExit('build-ok.txt')), { ...opts(), files });
  assert.deepEqual([built.status, built.findings.map((f) => `${f.rule} ${f.line}`)], ['findings', ['CA5351 4']]);
  const real = await runTool(config, packTool('roslyn-security', capture('build-compile-error.txt'), captureExit('build-compile-error.txt')), { ...opts(), files });
  assert.equal(real.status, 'error', real.error);
  assert.match(real.error, /the command failed outside the rules this tool is for \(CS0246 \/r\/src\/Lib\/Broken\.cs:4\)/);
  const broken = 'src/A.cs(3,5): error CS0246: The type or namespace name \'Missing\' could not be found [src/A.csproj]\nsrc/B.cs(4,1): warning CA5394: Random is an insecure random number generator [src/B.csproj]\n';
  const partial = await runTool(config, packTool('roslyn-security', broken, 1), { ...opts(), files });
  assert.equal(partial.status, 'error', partial.error);
  assert.match(partial.error, /roslyn-security exited 1: the command failed outside the rules this tool is for \(CS0246 src\/A\.cs:3\)/);
  assert.deepEqual([partial.findings.length, partial.partial], [0, 1]);
});

test('veracode: a flaw count of 129-159 is not read as a signal (the command maps every count to 1)', async () => {
  // A fake `java` first on PATH plays Pipeline Scan: it writes the sample report and exits with 140 flaws.
  const bin = fs.mkdtempSync(path.join(root, 'bin-'));
  const report = path.join(INSTALL_ROOT, 'packs', 'commercial', 'parsers', 'veracode-sample.json');
  fs.writeFileSync(path.join(bin, 'java'), `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "--json_output_file" ] && cp "${report}" "$2"; shift; done\nexit 140\n`, { mode: 0o755 });
  const exec = (cmd, args, o) => runAsync(cmd, args, { ...o, env: { ...o.env, PATH: `${bin}${path.delimiter}${o.env?.PATH ?? process.env.PATH}` } });
  const veracode = normalizeTool('veracode', packAnalysis([]).tools.veracode);
  const r = await runTool(config, veracode, { ...opts(), exec, extraVars: { veracodePipelineScan: 'pipeline-scan.jar', veracodeArtifact: 'app.zip' } });
  assert.equal(r.status, 'findings', r.error);
  assert.ok(r.findings.length > 0);
});

test('snyk: exit 3 (nothing to scan) is a failed run, with no report and with an empty one', async () => {
  const snyk = (sarif) => normalizeTool('snyk-code', { ...packAnalysis([]).tools['snyk-code'], run: ['node', '-e', `${sarif ? `require('fs').writeFileSync(process.argv[1], ${JSON.stringify(sarif)}); ` : ''}process.exit(3)`, '{out}'] });
  const none = await runTool(config, snyk(null), opts());
  assert.equal(none.status, 'error', none.error);
  assert.match(none.error, /snyk-code: its output could not be read \(sarif\): not a SARIF log/, 'no report file: the parser says so');
  const empty = await runTool(config, snyk(JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'SnykCode', rules: [] } }, results: [] }] })), opts());
  assert.equal(empty.status, 'error', empty.error);
  assert.match(empty.error, /snyk-code exited 3 and nothing it printed could be read as a finding/);
});

test('no pack tool sets okExit without a prepare command, and none lists a non-zero exit as clean', () => {
  const okExitOffenders = [];
  const cleanExitOffenders = [];
  for (const pack of fs.readdirSync(path.join(INSTALL_ROOT, 'packs'))) {
    const file = path.join(INSTALL_ROOT, 'packs', pack, 'analysis.json');
    if (!fs.existsSync(file)) continue;
    for (const [id, t] of Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')).tools ?? {})) {
      if (t.okExit !== undefined && !t.prepare) okExitOffenders.push(`${pack}/${id}`);
      if (t.cleanExit !== undefined) cleanExitOffenders.push(`${pack}/${id}`);
    }
  }
  assert.deepEqual(okExitOffenders, []);
  assert.deepEqual(cleanExitOffenders, [], 'Snyk\'s exit 3 (nothing to scan) and psalm\'s exit 2 (issues, in its report) are not clean');
  const tools = packAnalysis(['dotnet']).tools;
  assert.deepEqual(tools['osv-scanner'].okExit, [0, 1], 'osv-scanner\'s database download keeps its okExit');
  assert.equal(tools['roslyn-security'].failOnDroppedErrors, true);
});

// ---- the fix loop ----------------------------------------------------------------------------------------------------

// A repository on a feature branch whose one tool prints what state.txt holds and exits 1 (a build with security
// findings: msbuild output, kept SEC*, failOnDroppedErrors). The implementer's bounces rewrite state.txt.
function loopRepo(state, toolExtra = {}) {
  const repo = tmp('outcome-loop-');
  const git = gitIn(repo);
  git('init', '-q', '-b', 'main');
  write(repo, '.gitignore', '.factory/\n');
  write(repo, 'README.md', '# x\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'feature');
  write(repo, 'src/b.x', 'one\ntwo\nthree\nnew\n');
  write(repo, 'state.txt', state);
  git('add', '-A');
  git('commit', '-qm', 'change');
  const build = { licence: 'MIT', run: ['node', '-e', "process.stdout.write(require('fs').readFileSync('state.txt', 'utf8')); process.exit(1)"], scope: 'repo', baseline: 'lines', block: { levels: ['warning', 'error'] }, ...dropsErrors, ...toolExtra };
  const loopConfig = { root: repo, mainRoot: repo, stateDir: '.factory/state', metricsDir: '.factory/metrics', project: { languages: [] }, featureVerification: { precheck: {} }, analysis: { tools: { build }, stages: { pair: ['build'] } } };
  const tasks = [];
  const deps = (states) => ({
    commit: (m) => (git('add', '-A'), spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', m], { cwd: repo }).status === 0),
    head: () => git('rev-parse', 'HEAD'),
    askImplementer: async (task) => {
      tasks.push(task);
      write(repo, 'state.txt', states.shift());
    },
  });
  return { repo, loopConfig, tasks, deps };
}
const SEC1 = 'src/b.x(4,1): warning SEC1: one [p]\n';
const SEC2 = 'src/b.x(3,1): warning SEC2: two [p]\n';
const NO_BUILD = 'src/a.x(3,5): error XY0001: does not build [p]\n';

test('fix loop: a fix that breaks the build credits nothing as fixed, bounces with the failure, and leaves "Still open" not known', async () => {
  const { fixLoop } = await import('../lib/analysis/fixloop.mjs');
  const { repo, loopConfig, tasks, deps } = loopRepo(SEC1);
  // Bounce 1 hands SEC1 back; the implementer breaks the build, and leaves it broken on bounce 2.
  const report = await fixLoop(loopConfig, 'pair', { cwd: repo, base: 'main', bounces: 2, deps: deps([NO_BUILD, NO_BUILD]) });
  assert.match(tasks[0], /build SEC1 at src\/b\.x:4/);
  assert.match(tasks[1], /fix bounce 2 of 2[\s\S]*build did not complete: build exited 1: the command failed outside the rules this tool is for \(XY0001 src\/a\.x:3\)/);
  assert.equal(report.tools[0].status, 'error');
  assert.deepEqual([report.fixLoop.fixed, report.fixLoop.bounces, report.fixedBeforeReview.length], [0, 2, 0], 'SEC1 is not credited as fixed: the run that lost it did not complete');
  const section = staticAnalysisSection([report], { fixLoops: [report.fixLoop], head: 'abcdef0123', slot: 'pair' });
  assert.match(section, /Fixed before review: 0 finding\(s\)/);
  assert.match(section, /Still open on this head: 0; not known for build \(did not run or did not complete\)/);
});

test('"Still open" names a tool that never ran (missing, licence) as well as one that did not complete', () => {
  const report = { sha: 'abcdef0123', ts: '2026-12-11T00:00:00Z', findings: [], tools: [{ id: 'audit', status: 'missing', error: 'not installed' }, { id: 'build', status: 'error', error: 'exited 1' }] };
  const section = staticAnalysisSection([report], { head: 'abcdef0123', slot: 'pair' });
  assert.match(section, /Still open on this head: 0; not known for audit, build \(did not run or did not complete\)/);
});

test('fix loop: a changed-files tool skipped because the fix left it no changed file credits its findings as fixed', async () => {
  const { fixLoop } = await import('../lib/analysis/fixloop.mjs');
  const { repo, loopConfig, deps } = loopRepo(SEC1, { scope: 'changed-files', extensions: ['.x'] });
  // The bounce takes the change to src/b.x back out: no changed .x file is left for the tool, so it is skipped.
  const fix = deps([]);
  fix.askImplementer = async () => fs.rmSync(path.join(repo, 'src', 'b.x'));
  const report = await fixLoop(loopConfig, 'pair', { cwd: repo, base: 'main', bounces: 2, deps: fix });
  assert.deepEqual([report.tools[0].status, report.tools[0].error], ['skipped', 'no changed file for this tool']);
  assert.deepEqual(report.fixedBeforeReview.map((f) => f.rule), ['SEC1'], 'the finding is gone with the change that held it');
  assert.equal(report.fixLoop.fixed, 1);
});

test('fix loop: a failed run with partial findings is bounced; once it builds again, only what is gone from a complete run counts as fixed', async () => {
  const { fixLoop } = await import('../lib/analysis/fixloop.mjs');
  const { repo, loopConfig, tasks, deps } = loopRepo(SEC1 + SEC2);
  // Bounce 1: SEC2 fixed but the build broken (SEC1 still printed: partial 1). Bounce 2: the build fixed, SEC1 left.
  const report = await fixLoop(loopConfig, 'pair', { cwd: repo, base: 'main', bounces: 2, deps: deps([NO_BUILD + SEC1, SEC1]) });
  assert.match(tasks[1], /build did not complete/);
  assert.equal(report.tools[0].status, 'findings');
  assert.deepEqual(report.findings.map((f) => f.rule), ['SEC1']);
  assert.deepEqual(report.fixedBeforeReview.map((f) => f.rule), ['SEC2']);
  assert.equal(report.fixLoop.fixed, 1);
});

test('fix loop: a tool that fails from the first run on is not bounced and credits nothing', async () => {
  const { fixLoop } = await import('../lib/analysis/fixloop.mjs');
  const { repo, loopConfig, tasks, deps } = loopRepo(NO_BUILD + SEC1);
  const report = await fixLoop(loopConfig, 'pair', { cwd: repo, base: 'main', bounces: 2, deps: deps([]) });
  assert.deepEqual(tasks, []);
  assert.deepEqual([report.tools[0].status, report.tools[0].partial, report.fixLoop.fixed, report.findings.length], ['error', 1, 0, 0]);
});

test('okExit on a tool without prepare is a config warning naming cleanExit', () => {
  const warn = (tools) => configWarnings({ root, project: { languages: [] }, analysis: { tools } }).filter((w) => /okExit/.test(w));
  assert.deepEqual(warn({ mine: { licence: 'MIT', run: ['x'], okExit: [0, 1] } }), ['analysis.tools.mine.okExit is read only for its prepare command. A run that exits non-zero with nothing parsed from its output is a failure unless the exit is in cleanExit']);
  assert.deepEqual(warn({ mine: { licence: 'MIT', run: ['x'], prepare: ['y'], okExit: [0, 1] } }), [], 'okExit for a prepare step is what it is for');
  assert.deepEqual(warn({ mine: { licence: 'MIT', run: ['x'], cleanExit: [0, 3] } }), []);
  assert.deepEqual(configWarnings({ root, project: { languages: [] } }).filter((w) => /okExit/.test(w)), [], 'no analysis section, no warning');
});

test('cleanExit is a list of whole numbers and failOnDroppedErrors a boolean; the defaults are [0] and false', async () => {
  const { analysisProblems } = await import('../lib/analysis/config.mjs');
  const p = analysisProblems({ tools: { t: { licence: 'MIT', run: ['x'], cleanExit: [0, 'three'], failOnDroppedErrors: 'yes' } } }).join('\n');
  assert.match(p, /analysis\.tools\.t\.cleanExit must be a list of whole numbers/);
  assert.match(p, /analysis\.tools\.t\.failOnDroppedErrors must be true or false/);
  assert.deepEqual(analysisProblems({ tools: { t: { licence: 'MIT', run: ['x'], cleanExit: [0, 3], failOnDroppedErrors: true } } }), []);
  const t = normalizeTool('t', { run: ['x'] });
  assert.deepEqual([t.cleanExit, t.failOnDroppedErrors], [[0], false]);
});
