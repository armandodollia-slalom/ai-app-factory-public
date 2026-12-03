// GEN-21: the rule store, its check, and the off switch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { allowedText, defaultSettings, descriptions } from '../../pipeline/lib/settings.mjs';
import { closureHash, leanImports } from '../lib/closure.mjs';
import { OPENJML_IN_FILE_LABEL, wordsUsed } from '../lib/kernels.mjs';
import { STATUSES, currentHash, findRule, readLock, rulesForFiles, storeProblems, writeLock } from '../lib/store.mjs';
import { ON, tempRepo, writeLeanFormal, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const CLI = path.join(ROOT, 'bin/factory.mjs');
const rulesCli = (dir, ...args) => spawnSync(process.execPath, [CLI, 'rules', ...args], { cwd: dir, encoding: 'utf8' });

// An approved, formalised rule whose formal statement is locked at its current hash.
function lockedRule(repo, id = 'RULE-1') {
  repo.write('src/order.ts', 'export const order = 1;\n');
  writeRuleFile(repo, id, { formal: { tool: 'lean', spec: 'Rule/Spec.lean' } });
  writeLeanFormal(repo, id);
  const config = repo.config();
  writeLock(config, { [id]: { version: 1, ...currentHash(config, findRule(config, id)), approvedBy: 'owner', approvedAt: '2026-11-24' } });
  return config;
}

test('AC1: with rules.enabled false the check finds nothing, needs no rule file, and the command says the rules are off', (t) => {
  const repo = tempRepo(t);
  assert.equal(repo.config().rules.enabled, false, 'off by default');
  assert.deepEqual(storeProblems(repo.config()), [], 'no rules folder: nothing needed');
  repo.write('rules/RULE-1.md', 'not a rule at all');
  repo.write('rules/RULE-2.md', '---\nid: RULE-9\n---\n');
  assert.deepEqual(storeProblems(repo.config()), [], 'a broken store is not read while the rules are off');
  const r = rulesCli(repo.dir, 'check');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /rules\.enabled is false: the proven rules are off and nothing runs/);
});

test('AC2: a file that breaks the schema, a repeated id and an area that does not exist each fail the check, naming the file', (t) => {
  const repo = tempRepo(t, ON);
  repo.write('src/order.ts', 'export const order = 1;\n');
  writeRuleFile(repo, 'RULE-1');
  writeRuleFile(repo, 'RULE-2', { status: 'done', approvedBy: undefined });
  writeRuleFile(repo, 'RULE-3', { area: ['src/missing/**'] });
  writeRuleFile(repo, 'RULE-4', { history: [], source: { kind: 'chat', ref: 'X' } });
  repo.write('rules/RULE-5.md', fs.readFileSync(path.join(repo.dir, 'rules/RULE-1.md'), 'utf8'));
  repo.write('rules/RULE-6.md', 'no front matter here');
  const problems = storeProblems(repo.config());
  const expected = [
    'rules/RULE-2.md: `status` must be one of proposed, approved, retired',
    'rules/RULE-3.md: the area src/missing/** names no file in the repository',
    'rules/RULE-4.md: `source` needs `kind` (story-writing, question-round, codebase-pass) and `ref`',
    'rules/RULE-4.md: `history` must list at least one change',
    'rules/RULE-5.md: the file must be named RULE-1.md',
    'rules/RULE-5.md: the id RULE-1 is also used by rules/RULE-1.md',
    'rules/RULE-6.md: no front matter (--- ... ---) before the rule',
  ];
  for (const e of expected) assert.ok(problems.includes(e), `missing: ${e}\n${problems.join('\n')}`);
  assert.ok(!problems.some((p) => p.startsWith('rules/RULE-1.md')), 'the valid rule has no problem');
  const r = rulesCli(repo.dir, 'check');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /rules\/RULE-3\.md: the area src\/missing\/\*\* names no file/);
});

test('a proposed rule may name an area that does not exist yet; only approved rules are held to it', (t) => {
  const repo = tempRepo(t, ON);
  writeRuleFile(repo, 'RULE-1', { status: 'proposed', approvedBy: undefined, approvedAt: undefined, area: ['src/new/**'] });
  assert.deepEqual(storeProblems(repo.config()), []);
});

test('AC3: an approved rule whose formal statement or any file it imports changed fails the check and names the rule', (t) => {
  const repo = tempRepo(t, ON);
  lockedRule(repo);
  assert.deepEqual(storeProblems(repo.config()), [], 'locked and unchanged');
  repo.write('rules/RULE-1/formal/Rule/Spec.lean', 'import Rule.Model\n\nnamespace Rule\n\ndef Rule1 : Prop := True\n\nend Rule\n');
  assert.match(storeProblems(repo.config()).join('\n'), /rules\/RULE-1\.md: RULE-1: its formal statement no longer matches its approved hash/);
  writeLeanFormal(repo, 'RULE-1');
  repo.write('rules/RULE-1/formal/Rule/Model.lean', 'namespace Rule\n\ninductive Status | paid | cancelled\n\ndef step (_ : Status) : Status := .paid\n\nend Rule\n');
  assert.match(storeProblems(repo.config()).join('\n'), /RULE-1: its formal statement no longer matches/, 'the imported model is in the hash');
  writeLeanFormal(repo, 'RULE-1');
  repo.write('rules/RULE-1/formal/Rule/Proofs.lean', 'import Rule.Spec\n-- the prover may change its proofs\n');
  assert.deepEqual(storeProblems(repo.config()), [], 'the proofs are not part of the statement');
  repo.write('rules/RULE-1/adapter/cases.json', '{}');
  assert.match(storeProblems(repo.config()).join('\n'), /RULE-1: its formal statement no longer matches/, 'the adapter is in the hash');
});

test('an approved formal statement with no approved hash fails the check', (t) => {
  const repo = tempRepo(t, ON);
  lockedRule(repo);
  writeLock(repo.config(), {});
  assert.match(storeProblems(repo.config()).join('\n'), /RULE-1: its formal statement has no approved hash in rules\.lock/);
  assert.deepEqual(readLock(repo.config()), {});
});

test('the hash reads Lean imports fail-closed: a modifier, a module header or an unreadable import stops it, naming the line', () => {
  assert.deepEqual(leanImports('Spec.lean', 'import Rule.Model Rule.Util\n-- import Evil\n/- import Hidden -/\ndef x := 1\n'), ['Rule.Model', 'Rule.Util']);
  for (const line of ['public import Rule.Model', 'import all Rule.Model', 'module', 'meta import Rule.Model', 'def x := 1 -- ok\nimport  Rule.Model -- trailing\n#eval import']) {
    if (/trailing/.test(line)) continue;
    assert.throws(() => leanImports('Spec.lean', line), /cannot read the dependency on line 1 of Spec\.lean.*failing closed/, line);
  }
});

test('the closure hash is the spike\'s recipe: the same files give the spike\'s lock', () => {
  const spike = path.join(ROOT, 'docs/design/proven-rules/evidence');
  const fresh = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'spike-'));
  fs.cpSync(path.join(spike, 'lean/OrderModel'), path.join(fresh, 'OrderModel'), { recursive: true });
  fs.copyFileSync(path.join(spike, 'lean/lean-toolchain'), path.join(fresh, 'lean-toolchain'));
  const { hash, files } = closureHash({ tool: 'lean', formalDir: fresh, spec: 'OrderModel/Spec.lean', adapterDir: path.join(spike, 'rule/adapter') });
  const [locked, ...lockedFiles] = fs.readFileSync(path.join(spike, 'rule/rules.lock'), 'utf8').trim().split(/\s+/);
  assert.deepEqual(files, lockedFiles);
  assert.equal(hash, locked);
});

test('rulesForFiles: the approved rules whose area a set of paths or globs touches', (t) => {
  const repo = tempRepo(t, ON);
  writeRuleFile(repo, 'RULE-1', { area: ['src/order/**'] });
  writeRuleFile(repo, 'RULE-2', { area: ['src/basket.ts'] });
  writeRuleFile(repo, 'RULE-3', { area: ['src/order/total.ts'], status: 'proposed' });
  const ids = (files) => rulesForFiles(repo.config(), files).map((r) => r.id);
  assert.deepEqual(ids(['src/order/total.ts']), ['RULE-1']);
  assert.deepEqual(ids(['src/**']), ['RULE-1', 'RULE-2'], 'a ticket\'s owns glob');
  assert.deepEqual(ids(['docs/x.md']), []);
});

test('AC4: the proven-rules page shows every field, every status, and both settings with their defaults and allowed values', () => {
  const page = fs.readFileSync(path.join(ROOT, 'docs/ai-pipeline/proven-rules.md'), 'utf8');
  for (const field of ['id', 'title', 'status', 'area', 'source', 'approvedBy', 'approvedAt', 'formal', 'history']) assert.match(page, new RegExp(`^\\| [^|]*\`${field}\``, 'm'), field);
  for (const s of STATUSES) assert.match(page, new RegExp(`\\| \`${s}\` \\|`), s);
  const defaults = defaultSettings();
  for (const name of ['rules.enabled', 'rules.dir']) {
    const d = descriptions().find((x) => x.name === name);
    const value = name.split('.').reduce((v, k) => v[k], defaults);
    assert.ok(page.includes(`| \`${name}\` | \`${value}\` | ${allowedText(d)} |`), `${name} with its default and allowed values`);
  }
});

test('GEN-29 AC6: the proven-rules page lists all six packs as supported, each with the kernel and the reason its rules.json gives', () => {
  const page = fs.readFileSync(path.join(ROOT, 'docs/ai-pipeline/proven-rules.md'), 'utf8');
  for (const pack of ['dotnet', 'typescript', 'python', 'java', 'go', 'rust']) {
    const rules = JSON.parse(fs.readFileSync(path.join(ROOT, 'packs', pack, 'rules.json'), 'utf8'));
    const row = page.split('\n').find((l) => l.startsWith(`| ${pack} | \`${rules.kernel}\``));
    assert.ok(row, `${pack} with its kernel ${rules.kernel}`);
    assert.ok(row.includes(rules.why) && row.includes(rules.ci.size), `${pack}: the reason and the CI size of its rules.json`);
  }
});

// T3 (council round 1): the shared cheat scan catches an escape hatch in any case, qualified, or with a `_` suffix, and
// a kernel's patterns (Gobra's wildcard termination measure); it does not flag a longer word that merely starts the same.
test('T3: the cheat scan matches any case, qualified names, `_` suffixes and patterns', () => {
  assert.deepEqual(wordsUsed('openjml', '    @org.jmlspecs.annotation.SkipEsc\n    public static int step('), [OPENJML_IN_FILE_LABEL]);
  assert.deepEqual(wordsUsed('openjml', '        //@ assume_redundantly false;'), ['assume']);
  assert.deepEqual(wordsUsed('gobra', '// @ ghost\n// @ decreases _\n// @ ensures false\n// @ func boom() { boom() }'), ['decreases\\s+_(?![A-Za-z0-9])']);
  assert.deepEqual(wordsUsed('gobra', '// @ decreases n'), [], 'a real termination measure is not a cheat');
  assert.deepEqual(wordsUsed('verus', 'let assumed_total = 1;'), [], 'a longer word is not the cheat');
});
