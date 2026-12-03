// CC-33 leftovers (the owner's ruling before round 5): the parsers' own tools are trusted by their content as
// `factory rules install-toolchains` recorded it (parsed.mjs): a Python, JDK or Go root changed since, or never
// recorded, fails closed before the parser runs; the Go helper built into the parsers' folder is checked by its sha-256
// each time it is reused. And the dotnet pack names its package cache once.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadPacks } from '../../factory/lib/detect.mjs';
import { ParseError, goRefs, goVerifiedFacts, javaFacts, parseOptions, pythonFacts, recordParserTools } from '../lib/parsed.mjs';
import { parserOptions, tempRepo } from './fixtures/repo.mjs';
import { gateSandbox } from '../lib/sandbox.mjs';
import { trustedDirs } from '../lib/toolchain.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const NO_GO = spawnSync('go', ['version']).status === 0 ? false : 'needs go';
const tmp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('CC-33: a Python the gate parses with that was never recorded, or changed since, fails closed before it runs', (t) => {
  const records = tmp(t, 'parsers-');
  const root = tmp(t, 'python-root-');
  const marker = path.join(root, 'ran');
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'python3'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexec python3 "$@"\n`, { mode: 0o755 });
  const file = path.join(root, 'a.py');
  fs.writeFileSync(file, 'x = 1\n');
  const parse = () => pythonFacts([file], { python: path.join(root, 'bin', 'python3'), records });
  assert.throws(parse, (e) => e instanceof ParseError && /the python the gate parses with is not the one recorded \(.* has no content record/.test(e.message), 'never recorded');
  assert.equal(fs.existsSync(marker), false, 'it never ran');
  assert.deepEqual(recordParserTools(['python'], { python: path.join(root, 'bin', 'python3'), records }), [fs.realpathSync(root)]);
  // A fresh process verifies again: the check is per process (pythonFacts here memoizes by records and root).
  const again = spawnSync(process.execPath, ['--input-type=module', '-e', `import { pythonFacts } from ${JSON.stringify(path.join(ROOT, 'scripts/rules/lib/parsed.mjs'))}; try { console.log(JSON.stringify(pythonFacts([${JSON.stringify(file)}], { python: ${JSON.stringify(path.join(root, 'bin', 'python3'))}, records: ${JSON.stringify(records)} })[0].file)); } catch (e) { console.log(e.message); }`], { encoding: 'utf8' });
  assert.equal(again.stdout.trim(), JSON.stringify(file), 'recorded: it parses');
  fs.appendFileSync(path.join(root, 'bin', 'python3'), '# changed\n');
  const changed = spawnSync(process.execPath, ['--input-type=module', '-e', `import { pythonFacts } from ${JSON.stringify(path.join(ROOT, 'scripts/rules/lib/parsed.mjs'))}; try { pythonFacts([${JSON.stringify(file)}], { python: ${JSON.stringify(path.join(root, 'bin', 'python3'))}, records: ${JSON.stringify(records)} }); console.log('parsed'); } catch (e) { console.log(e.message); }`], { encoding: 'utf8' });
  assert.match(changed.stdout, /the python the gate parses with is not the one recorded \(.*bin\/python3 is not the file recorded \(its content changed\)\); the gate fails closed/);
});

test('CC-33: the Go helper cached in the parsers\' folder is checked by its sha-256 on reuse', { skip: NO_GO }, (t) => {
  const records = tmp(t, 'parsers-');
  recordParserTools(['go'], { records });
  const dir = tmp(t, 'go-');
  const code = path.join(dir, 'code.go');
  fs.writeFileSync(code, 'package order\n\nfunc F() int { return 1 }\n');
  assert.deepEqual(goVerifiedFacts(code, [], { records }).funcs, [3], 'built, then run');
  assert.deepEqual(goVerifiedFacts(code, [], { records }).funcs, [3], 'reused');
  const home = fs.readdirSync(records).find((f) => /^gofacts-[0-9a-f]+$/.test(f));
  fs.appendFileSync(path.join(records, home, 'gofacts'), 'x');
  // A fresh process: the check is once per process, as for every parser tool.
  const again = spawnSync(process.execPath, ['--input-type=module', '-e', `import { goVerifiedFacts } from ${JSON.stringify(path.join(ROOT, 'scripts/rules/lib/parsed.mjs'))}; try { goVerifiedFacts(${JSON.stringify(code)}, [], { records: ${JSON.stringify(records)} }); console.log('ran'); } catch (e) { console.log(e.message); }`], { encoding: 'utf8' });
  assert.match(again.stdout, /the Go helper .*gofacts is not the one recorded \(.*gofacts is not the file recorded \(its content changed\)\); the gate fails closed/);
});

// CC-34 (council round 5): the parsers' folder is a toolchain folder like any other (toolchainHome): one the settings
// name inside the checkout is refused, naming the setting, and nothing in it runs.
test('CC-34: a parsers folder inside the checkout fails the parse, naming the setting, and its planted helper never runs', { skip: NO_GO }, (t) => {
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { parsers: '.parsers' } } });
  const marker = path.join(tmp(t, 'marker-'), 'ran');
  fs.mkdirSync(path.join(r.dir, '.parsers', 'gofacts-planted'), { recursive: true });
  fs.writeFileSync(path.join(r.dir, '.parsers', 'gofacts-planted', 'gofacts'), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho []\n`, { mode: 0o755 });
  r.write('a.go', 'package a\n');
  r.commit('a planted helper');
  const opts = parseOptions(r.config());
  assert.match(opts.problem, /rules\.toolchains\.parsers is .*\.parsers, inside the checkout/);
  assert.throws(() => goRefs([path.join(r.dir, 'a.go')], ['reflect'], opts), (e) => e instanceof ParseError && /rules\.toolchains\.parsers is .*inside the checkout.*fails closed/.test(e.message));
  assert.equal(fs.existsSync(marker), false);
});

test('CC-33: the dotnet pack names its package cache once, and every use reads it', (t) => {
  const pack = loadPacks(ROOT).find((p) => p.id === 'dotnet');
  assert.equal((JSON.stringify(pack.rules).match(/\.nuget\/packages/g) ?? []).length, 1, JSON.stringify(pack.rules));
  const home = tmp(t, 'home-');
  fs.mkdirSync(path.join(home, '.nuget', 'packages'), { recursive: true });
  const dir = tmp(t, 'step-');
  const step = gateSandbox({ root: dir }, '/bin/true', [], { dir, pack, home, platform: 'linux', available: () => true });
  assert.equal(step.env.NUGET_PACKAGES ?? process.env.NUGET_PACKAGES, process.env.NUGET_PACKAGES ?? path.join(home, '.nuget', 'packages'));
  assert.ok(step.args.join(' ').includes(`--ro-bind ${fs.realpathSync(path.join(home, '.nuget', 'packages'))}`), 'the steps read it');
  const roslyn = path.join(os.homedir(), '.nuget', 'packages', 'roslyn-language-server', pack.lsp.pins.csharp.version);
  if (fs.existsSync(roslyn)) assert.ok(trustedDirs({ root: dir }, { pack }).some((d) => d.dir === roslyn), 'the trusted server is in it');
});

// FU-R10-2 (council round 10, the clean-code seat): the JDK rule needs javac's attribution too, so a pack listing JDK
// packages and no reflective names still has its files attributed and judged.
test('FU-R10-2: javac attributes the files for the JDK rule alone (no reflective names)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jdk-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Beans.java');
  fs.writeFileSync(file, 'final class Beans {\n    static Object make() {\n        return new java.beans.Statement(null, "x", null);\n    }\n}\n');
  const [facts] = javaFacts([file], { names: [], jdk: ['java.lang'] }, parserOptions());
  assert.ok(facts.reflective.some((r) => r.rule === 'jdk' && /java\.beans/.test(r.name)), JSON.stringify(facts));
});
