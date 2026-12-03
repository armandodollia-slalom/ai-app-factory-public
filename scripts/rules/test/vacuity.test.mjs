// F2 (council round 1): the vacuity classes of each native kernel's shared cheat list, one by one, on the text alone
// (the planted-bug suites run each through the real verifier: native-gate, verus-gate). SOL-03 (round 2): a native
// rule's review binds its check's hash as well as its statement's.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ruleHashes } from '../lib/closure.mjs';
import { approveFormal, formaliseTask, PENDING_FILE, textHash } from '../lib/formalise.mjs';
import { proverTask } from '../lib/prove.mjs';
import { KERNELS, NATIVE_FILE, PARSED, STATE_FILE, cheatLabels, javaPackage, verusAttributes, wordsUsed } from '../lib/kernels.mjs';
import { parsedCheats, pythonModule } from '../lib/parsed.mjs';
import { reviewedProblem, reviewedVersion } from '../lib/review.mjs';
import { findRule, pendingDir, readLock } from '../lib/store.mjs';
import { attributedFiles, compiledFiles, linkedFiles } from '../lib/approach.mjs';
import { loadPacks, packById, repoFiles } from '../../factory/lib/detect.mjs';
import { ON, parserOptions, tempRepo, writeRuleFile } from './fixtures/repo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const fixture = (name) => fs.readFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/native/nagini', name), 'utf8');

test('F2: each kernel refuses a literal false precondition, in any spelling it accepts', () => {
  for (const [tool, text] of [['openjml', '//@ requires false;'], ['openjml', '//@ pre_redundantly false;'], ['gobra', '// @ requires false'], ['verus', 'fn f()\n    requires\n        false,\n{}'], ['nagini', 'Requires( False )']]) assert.notDeepEqual(wordsUsed(tool, text), [], `${tool}: ${text}`);
  for (const [tool, text] of [['openjml', '//@ requires x > 0;'], ['gobra', '// @ requires falsey(x)'], ['nagini', 'Requires(False_alarm())']]) assert.deepEqual(wordsUsed(tool, text), [], `${tool}: ${text} is not one`);
});

test('F2: OpenJML refuses the class-level clauses it assumes and a method that may diverge; loop invariants stay allowed', () => {
  for (const clause of ['//@ public static invariant false;', '//@ invariant x > 0;', '//@ initially x == 0;', '//@ public constraint x == \\old(x);', '//@ diverges true;']) assert.notDeepEqual(wordsUsed('openjml', clause), [], clause);
  assert.deepEqual(wordsUsed('openjml', '//@ loop_invariant 0 <= i;\n//@ diverges false;'), []);
});

// The structural cheats come from the language's own parse (parsed.mjs, council round 3): each file written to a folder
// of its own and read by the real parser.
function parsed(t, tool, files, role = 'code') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const list = Object.entries(files).map(([name, text], i) => {
    fs.writeFileSync(path.join(dir, name), text);
    return { name, abs: path.join(dir, name), role: i ? 'spec' : role };
  });
  return parsedCheats(tool, list, parserOptions()).join('\n');
}
const has = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0;
const NO_JAVA = has('java', ['-version']) ? false : 'needs a JDK (java on PATH)';
const NO_GO = has('go', ['version']) ? false : 'needs Go (go on PATH)';

test('F2: Nagini (no termination check) refuses recursion, direct or mutual, and a while loop, from Python\'s parse; calls to functions above are allowed', (t) => {
  assert.match(parsed(t, 'nagini', { 'a.py': 'def boom() -> None:\n    Ensures(False)\n    boom()\n' }), /calls itself or one defined after it .*\(boom\)/, 'direct');
  assert.match(parsed(t, 'nagini', { 'a.py': 'def a() -> None:\n    b()\n\n\ndef b() -> None:\n    a()\n' }), /calls itself or one defined after it .*\(a\)/, 'mutual: a names b, defined after it');
  assert.match(parsed(t, 'nagini', { 'a.py': 'def a() -> None:\n    f = a\n' }), /calls itself or one defined after it .*\(a\)/, 'its own name as a value');
  assert.equal(parsed(t, 'nagini', { 'spec.py': fixture('spec.py') }, 'spec'), '', 'the fixture statement: rule1_holds calls step_spec, above it');
  assert.equal(parsed(t, 'nagini', { 'check.py': fixture('check.py'), 'code.py': fixture('code.py') }, 'check'), '', 'the check imports the verified `code` beside it, never the code runner of that name');
  // Round 5 (ruling A in the verified file, R5-3): a dunder attribute, and an import of a module that runs code that is
  // not one of the rule's own files.
  assert.match(parsed(t, 'nagini', { 'code.py': 'def f(o: object) -> None:\n    o.__dict__["status"] = 1\n' }), /a dunder attribute .*\(__dict__, line 2\)/);
  assert.match(parsed(t, 'nagini', { 'a.py': 'import timeit\n' }), /an import of a module the pack does not allow .*\(timeit, line 1\)/, 'a standard-library module that runs code');
  assert.match(parsed(t, 'nagini', { 'p.py': 'def rule1(pay: bool) -> None:\n    x = 1; \n    while x: x = 0\n' }, 'proofs'), /a while loop/, 'a loop, even after another statement on its line');
  assert.match(parsed(t, 'nagini', { 'a.py': '# -*- coding: latin-1 -*-\nx = 1\n' }), /source encoding other than UTF-8 \(iso-8859-1\)/);
  assert.match(parsed(t, 'nagini', { 'a.py': 'def f(:\n' }), /does not parse/, 'a file the parser cannot read fails closed');
});

test('F2: OpenJML runs with the feasibility check over every program point, and Verus forbids an exec function without a termination proof', () => {
  assert.ok(KERNELS.openjml.native.verify[0].includes('--check-feasibility=all'));
  assert.notDeepEqual(wordsUsed('verus', '#[verifier::exec_allows_no_decreases_clause]\nfn f() {}'), []);
});

// A native (nagini) rule's pending formalisation, written as the formalising step leaves it.
function nativePending(r) {
  const dir = 'rules/RULE-1/pending';
  r.write(`${dir}/${KERNELS.nagini.spec}`, fixture('spec.py'));
  r.write(`${dir}/${KERNELS.nagini.proofs}`, fixture('proofs.py'));
  r.write(`${dir}/${KERNELS.nagini.pin}`, fs.readFileSync(path.join(ROOT, 'scripts/rules/gate/nagini', KERNELS.nagini.pin), 'utf8'));
  r.write(`${dir}/adapter/check.py`, fixture('check.py'));
  r.write(`${dir}/adapter/${NATIVE_FILE}`, JSON.stringify({ code: 'src/order/code.py' }));
  r.write(`${dir}/${STATE_FILE}`, JSON.stringify([{ file: 'src/order/code.py', symbol: 'step' }]));
  const config = r.config();
  const rule = findRule(config, 'RULE-1');
  const abs = pendingDir(config, 'RULE-1');
  const write = () => {
    const h = ruleHashes({ tool: 'nagini', formalDir: abs, spec: KERNELS.nagini.spec, adapterDir: path.join(abs, 'adapter') });
    const pending = { rule: 'RULE-1', tool: 'nagini', spec: KERNELS.nagini.spec, hash: h.hash, adapterHash: h.adapterHash, files: h.files, state: [], textHash: textHash(rule), readBack: 'x', assumptions: [] };
    r.write(`${dir}/${PENDING_FILE}`, JSON.stringify(pending));
    return pending;
  };
  return { config, rule, write };
}

test('SOL-03: a native rule\'s review binds its check\'s hash; a later check under the same statement is not approved', (t) => {
  const r = tempRepo(t, ON);
  r.write('src/order/code.py', fixture('code.py'));
  writeRuleFile(r, 'RULE-1', { status: 'proposed', area: ['src/order/code.py'], approvedBy: undefined, approvedAt: undefined });
  const { config, rule, write } = nativePending(r);
  const reviewed = write();
  const item = { id: 'RULE-1', action: 'new', ...reviewedVersion({ text: rule.text, pending: reviewed }) };
  assert.equal(item.adapterHash, reviewed.adapterHash, 'the marker carries the check\'s hash');
  r.write('rules/RULE-1/pending/adapter/check.py', `${fixture('check.py')}\n# a later draft of the check\n`);
  const later = write();
  assert.equal(later.hash, reviewed.hash, 'the statement is the same');
  assert.match(reviewedProblem(config, item), /RULE-1: the check waiting with its statement \([0-9a-f]{12}\) is not the one reviewed \([0-9a-f]{12}\)/);
  assert.throws(() => approveFormal(config, 'RULE-1', { by: 'owner', hash: item.hash, adapterHash: item.adapterHash }), /the check waiting with the statement .* is not the one reviewed/);
  assert.deepEqual(readLock(config), {});
  r.write('rules/RULE-1/pending/adapter/check.py', fixture('check.py'));
  write();
  assert.equal(reviewedProblem(config, item), null);
  approveFormal(config, 'RULE-1', { by: 'owner', hash: item.hash, adapterHash: item.adapterHash });
  assert.equal(readLock(config)['RULE-1'].adapterHash, reviewed.adapterHash, 'the reviewed check is the one locked');
});

// T3 (council round 1): each kernel's documented escape hatches, by class, in any case and qualified (the planted-bug
// suites run the main ones through the real verifier).
test('T3: each kernel refuses the escape hatches its documentation lists, in any spelling', () => {
  const refused = {
    verus: ['admit();', 'assume(false);', '#[verifier::external_body]', '#[verifier(external)]', '#[verifier::external_fn_specification]', 'pub assume_specification[ f ]', 'uninterp spec fn f() -> bool;', '#[verifier::axiom]', 'unsafe { *p = 1; }', '#[verifier::exec_allows_no_decreases_clause]'],
    gobra: ['// @ assume false', '// @ inhale acc(x)', '// @ exhale acc(x)', '// @ trusted', 'import "unsafe"', '// @ decreases _', '// @ decreases n if n > 0'],
    nagini: ['Assume(False)', 'Inhale(Acc(self.x))', 'Exhale(Acc(self.x))', '@ContractOnly', 'eval("x")', 'exec("x = 1")', 'setattr(o, "status", 1)', 'globals()["x"] = 1'],
    openjml: ['//@ assume false;', '@org.jmlspecs.annotation.SkipEsc', '@SkipRac', '//@ nowarn;', '//@ axiom false;', '@Options("--no-check")', '@org.jmlspecs.annotation.Options("x")', '@CodeBigintMath', '//@ code_bigint_math', '//@ represents x \\such_that false;'],
  };
  for (const [tool, texts] of Object.entries(refused)) for (const text of texts) assert.notDeepEqual(wordsUsed(tool, text, undefined, 'code'), [], `${tool}: ${text}`);
  for (const [tool, text] of [['gobra', '// @ decreases n'], ['openjml', 'int optionsCount = codeMath + 1;'], ['verus', 'fn axiomatic_name() {}'], ['nagini', 'evaluate(x)']]) assert.deepEqual(wordsUsed(tool, text, undefined, 'code'), [], `${tool}: ${text} is not one`);
});

// N1, N2 (council round 2): the gate's own flags are the only flags. Each kernel's in-file options are refused in every
// file given to it: OpenJML's @Options and arithmetic modes (a planted bug that only an int overflow reaches passed under
// @CodeBigintMath), Gobra's `// ##(...)` header (it switched off the termination requirement), and every Verus verifier
// attribute but the sound ones. The planted-bug suites run the attacks on the real verifiers (native-gate.test.mjs).
test('N1, N2: in-file verifier options, arithmetic modes and weakening attributes are refused in every spelling', () => {
  const refused = {
    openjml: ['@org.jmlspecs.annotation.CodeBigintMath', '@ CodeJavaMath', '@SpecBigintMath', '@SpecJavaMath', '@CodeSafeMath', '@org.jmlspecs.annotation.Options("--code-math=bigint")', '//@ spec_bigint_math', '/*@ code_java_math */', '@NullableByDefault', '//@ nullable_by_default'],
    gobra: ['// ##(--disablePureFunctsTerminationRequirement)', '//##(--nooverflow)', '// ## (--onlyFilesWithHeader)'],
    verus: ['#[verifier::exec_allows_no_decreases_clause]', '#[verifier(external_body)]', '#[verifier::allow_in_spec]', '#![verifier::loop_isolation_off_typo]', '#[cfg_attr(verus_keep_ghost, verifier::external)]'],
  };
  for (const [tool, texts] of Object.entries(refused)) for (const text of texts) for (const role of ['code', 'spec', 'proofs', 'check']) assert.notDeepEqual(wordsUsed(tool, text, undefined, role), [], `${tool} (${role}): ${text}`);
  for (const text of ['#[verifier::opaque]', '#[verifier::spinoff_prover]', '#[verifier::rlimit(20)]', '#[verifier::loop_isolation(false)]', '#[verifier::type_invariant]', '#[verifier(nonlinear)]']) assert.deepEqual(verusAttributes(text), [], `verus: ${text} is sound`);
});

// N2 (council round 2), R3-2 (round 3): Gobra checks the overflow of built-in integer types (--overflow) but not of a
// defined type's: the verified file uses none, decided by go/types (any expression of a defined integer type, however
// it is written: a conversion, parentheses, a helper's result), so --overflow covers all its arithmetic.
test('R3-2: a defined integer type anywhere in the verified Go file is refused, by go/types; plain ints are Gobra\'s to check', { skip: NO_GO }, (t) => {
  const code = (body, extra = '') => ({ 'code.go': `package order\n${extra}\n// @ decreases\nfunc Step(s int, pay bool) int {\n${body}\n\treturn s\n}\n` });
  for (const [body, extra] of [['\tif Status(s)+9223372036854775806 < 0 { return 1 }', '\ntype Status int\n'], ['\tif (big(s))+1 < 0 { return 1 }', '\ntype big int\n'], ['\tif 1+id(s) < 0 { return 1 }', '\ntype Status int\n\n// @ decreases\nfunc id(s int) Status { return Status(s) }\n']]) assert.match(parsed(t, 'gobra', code(body, extra)), /a defined integer type .*\((Status|big), line \d+\)/, body);
  assert.match(parsed(t, 'gobra', { 'code.go': 'package order\n\n// @ decreases\nfunc Step(s Status) Status {\n\treturn s\n}\n', 'spec.go': 'package order\n\ntype Status int\n' }), /a defined integer type .*\(Status, line \d+\)/, 'the type declared in another file given to Gobra');
  for (const body of ['\tif s+9223372036854775806 < 0 { return 1 }', '\tif int64(s)+1 < 0 { return 1 }', '\t// @ assert s+1 > s']) assert.equal(parsed(t, 'gobra', code(body)), '', body);
  assert.match(parsed(t, 'gobra', { 'code.go': 'package order\n\nfunc Step(s int) int {\n\treturn s +\n}\n' }), /does not type-check/, 'a file go/types cannot check fails closed');
  assert.ok(KERNELS.openjml.native.verify[0].includes('--code-math=safe'), 'OpenJML runs with Java\'s own arithmetic, overflow checked');
});

test('T3: Gobra checks integer overflow and OpenJML fails on an arithmetic failure (both default to letting it pass)', () => {
  assert.ok(KERNELS.gobra.native.verify[0].includes('--overflow'));
  assert.ok(KERNELS.openjml.native.verify[0].includes('--arithmetic-failure=hard'));
});

// F10 (council round 2): termination, each class on its own (the planted attacks run them on the real verifiers).
test('F10: catching what ends a function that never returns is refused, in Java and in Python, from their parse', { skip: NO_JAVA }, (t) => {
  const java = (c) => parsed(t, 'openjml', { 'A.java': `class A {\n    void f() {\n        try { g(); } ${c} { }\n    }\n    void g() { }\n}\n` });
  for (const c of ['catch (StackOverflowError e)', 'catch (final java.lang.Throwable e)', 'catch (IllegalStateException | OutOfMemoryError e)', 'catch (Error e)']) assert.match(java(c), /a catch of an Error or Throwable/, c);
  assert.doesNotMatch(java('catch (IllegalStateException e)'), /a catch/, 'an exception');
  const py = (c) => parsed(t, 'nagini', { 'a.py': `def f() -> None:\n    pass\n\n\ndef g() -> None:\n    try:\n        f()\n    ${c}:\n        pass\n` });
  for (const c of ['except RecursionError', 'except', 'except (ValueError, MemoryError)', 'except Exception as e', 'except BaseException', 'except errors[0]']) assert.match(py(c), /a catch of what ends a function/, c);
  assert.doesNotMatch(py('except ValueError'), /a catch/);
});

test('F10: a termination measure is required where the verifier checks one only when written (Gobra functions and loops, OpenJML loops)', { skip: NO_JAVA || NO_GO }, (t) => {
  assert.deepEqual(wordsUsed('gobra', '// @ ensures true\n// @ decreases\nfunc F() {}\n', undefined, 'code'), []);
  assert.ok(wordsUsed('gobra', '// @ ghost\n// @ ensures true\n// @ func G() {}\n', undefined, 'code').includes('a ghost function (in its // @ annotation comment) without a termination measure (decreases)'), 'a ghost function, in its annotation comments');
  assert.match(parsed(t, 'gobra', { 'code.go': 'package order\n\nvar x = 1; func F() {}\n' }), /without a termination measure \(decreases\) \(line 3\)/, 'a function the line-start pattern missed');
  assert.match(parsed(t, 'gobra', { 'code.go': 'package order\n\n// @ decreases\nfunc F() {\n\tfor i := 0; i < 3; i++ {\n\t}\n}\n' }), /without a termination measure \(decreases\) \(line 5\)/);
  assert.equal(parsed(t, 'gobra', { 'code.go': 'package order\n\n// @ decreases\nfunc F() {\n\t// @ invariant 0 <= i\n\t// @ decreases 3 - i\n\tfor i := 0; i < 3; i++ {\n\t}\n}\n' }), '');
  assert.match(parsed(t, 'openjml', { 'A.java': 'final class A {\n    int f() {\n        int x = 0; while (true) { }\n    }\n}\n' }), /a loop without a termination measure \(loop_decreases\) \(line 3\)/);
  assert.equal(parsed(t, 'openjml', { 'A.java': 'final class A {\n    int f() {\n        //@ loop_invariant true;\n        //@ decreases 3 - i;\n        for (int i = 0; i < 3; i++) { }\n        return 0;\n    }\n}\n' }), '');
});

test('F10: recursion is refused where the verifier checks no termination of it (OpenJML shipped code, Nagini everywhere), from the parse', { skip: NO_JAVA }, (t) => {
  assert.match(parsed(t, 'openjml', { 'A.java': 'class A {\n    static boolean never(int n) { return never(n); }\n}\n' }), /calls itself or one declared after it .*\(never\)/);
  assert.match(parsed(t, 'openjml', { 'A.java': 'class A {\n    static int a(int n) { return b(n); }\n    static int b(int n) { return a(n); }\n}\n' }), /calls itself or one declared after it .*\(a\)/, 'mutual');
  assert.equal(parsed(t, 'openjml', { 'A.java': 'final class A {\n    static int a(int n) { return n; }\n    static int b(int n) { return a(n); }\n}\n' }), '', 'a call to a method above');
  assert.equal(parsed(t, 'openjml', { 'Spec.java': 'class Spec {\n    static int a(int n) { return a(n); }\n}\n' }, 'spec'), '', 'the statement is not the shipped code');
  assert.equal(parsed(t, 'nagini', { 'a.py': 'from typing import List\n\n\ndef total(xs: List[int]) -> int:\n    t = 0\n    for x in xs:\n        t = t + x\n    return t\n' }), '', 'a loop over a finite collection');
});

// R4-3 and the trust audit (council round 4): what the verifier assumes and never reads is refused in the shipped code,
// from the parse: Java's native, abstract and interface methods and a class that is not final, Go's functions without a
// body and its //go: directives; files beside it that the build or the import would use (kernels.mjs shadows).
test('R4-3: a shipped method or function without a body, a class that is not final, a //go: directive are refused from the parse', { skip: NO_JAVA || NO_GO }, (t) => {
  const java = (body, role) => parsed(t, 'openjml', { 'A.java': body }, role);
  assert.match(java('final class A {\n    static native int f(int x);\n}\n'), /a native method .*\(f, line 2\)/);
  assert.match(java('abstract class A {\n    abstract int f(int x);\n}\n'), /a method without a body .*\(f, line 2\)[\s\S]*a class that is not final .*\(A, line 1\)/);
  assert.match(java('final class A {\n    interface I { int f(int x); }\n}\n'), /a method without a body .*\(f, line 2\)/);
  assert.equal(java('final class A {\n    static int f(int x) { return x; }\n    enum E { X }\n    record R(int x) { }\n}\n'), '', 'a final class; enums and records are final');
  assert.equal(java('class A {\n    static native int f(int x);\n}\n', 'spec'), '', 'the statement is not the shipped code');
  const go = (body) => parsed(t, 'gobra', { 'code.go': `package order\n${body}` });
  assert.match(go('\n// @ decreases\nfunc Step(s int) (res int)\n'), /a function of the verified file without a body .*\(line 4\)/);
  assert.match(go('\n//go:noescape\n// @ decreases\nfunc Step(s int) int { return s }\n'), /a \/\/go: directive .*\(\/\/go:noescape, line 3\)/);
  assert.equal(go('\n//go:build linux\n'), '', 'a build constraint is the conditional-compilation check\'s');
});

// R4-4 (council round 4): Nagini models // and % (and divmod) by a negative number as Euclidean division, Python
// floors. Refused in the shipped code unless the right operand is a positive integer literal. The runtime audit's other
// operations (true division, floats, shifts, powers) Nagini checks itself (native-gate.test.mjs): they stay allowed.
test('R4-4: //, % and divmod by anything but a positive literal are refused in the shipped Python', (t) => {
  const py = (line, role) => parsed(t, 'nagini', { 'a.py': `def f(x: int, y: int) -> int:\n    ${line}\n    return x\n` }, role);
  for (const [line, op] of [['x = x // y', '//'], ['x = x % (y - 4)', '%'], ['x //= y', '//'], ['x %= -2', '%'], ['x = x // 0', '//'], ['x = x // True', '//'], ['q, r = divmod(x, y)', 'divmod']]) {
    assert.match(py(line), new RegExp(`by anything but a positive integer literal.*\\(${op.replace(/[/*]/g, (c) => `\\${c}`)} at line 2\\)`), line);
  }
  for (const line of ['x = x // 2', 'x = x % 3', 'x %= 7', 'q, r = divmod(x, 2)', 'x = x * y - 1', 'x = x >> y', 'z = x / y', 'z = 0.5']) assert.equal(py(line), '', line);
  assert.equal(py('x = x // y', 'spec'), '', 'the statement is Nagini\'s own semantics, never run');
});

test('the trust audit: files beside the verified code that the build or the import would use are named, per kernel', () => {
  assert.deepEqual(KERNELS.gobra.native.shadows('src/order/code.go', ['src/order/code.go', 'src/order/step_arm64.s', 'src/order/glue.c', 'src/order/x.syso', 'src/order/other.go', 'src/pay/a.s']), ['src/order/step_arm64.s', 'src/order/glue.c', 'src/order/x.syso']);
  // Python's are its run-time lookup's (kernels.mjs runtimeFiles, round 6): the verified module's source forms beside it,
  // and the statement's and the contract library's anywhere. Their compiled forms fail first at the `compiled` step
  // (round 8, ruling 10: one list of compiled forms, the packs' surface.compiled).
  const py = KERNELS.nagini.native.runtimeFiles('src/order/code.py');
  assert.deepEqual(['src/order/code/__init__.py', 'src/order/codex.py', 'src/order/other.py', 'src/pay/code.py', 'lib/spec/__init__.py', 'src/spec.py', 'lib/spec.py'].filter((f) => py.test(f)), ['src/order/code/__init__.py', 'lib/spec/__init__.py', 'src/spec.py', 'lib/spec.py']);
  const compiled = ['src/order/code.cpython-312-darwin.so', 'src/order/code.pyd', 'src/order/__pycache__/code.cpython-312.pyc', 'lib/spec/__init__.pyc', 'src/spec.cpython-312-darwin.so', 'x/y/src/order/__init__.pyc', 'src/main/java/shop/Order$1.class'];
  for (const file of compiled) assert.match(compiledFiles({ installRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..') }, [file]) ?? '', /compiled code no check reads/, file);
  // C7-A (council round 7): the verified module's dotted path under another folder, and a module file of a parent
  // package's name (src/order.py beats the namespace folder src/order/); the packages' own folders are not modules.
  // A regular package of a parent's name elsewhere (vendor/src/order/__init__.py can set `code`) fails; the packages' own
  // __init__ files in place do not.
  assert.deepEqual(['vendor/src/order/code.py', 'src/order.py', 'src.py', 'vendor/src/order/__init__.py', 'vendor/src/__init__.py', 'x/y/src/order/__init__.py', 'src/__init__.py', 'src/order/__init__.py', 'src/orderx.py', 'lib/order.py', 'vendor/order/__init__.py'].filter((f) => py.test(f)), ['vendor/src/order/code.py', 'src/order.py', 'src.py', 'vendor/src/order/__init__.py', 'vendor/src/__init__.py', 'x/y/src/order/__init__.py']);
  assert.deepEqual(['other.py', 'code/x.py', 'lib/code.py'].filter((f) => KERNELS.nagini.native.runtimeFiles('code.py').test(f)), ['code/x.py', 'lib/code.py'], 'a top-level verified module has no parents');
  assert.deepEqual(KERNELS.verus.native.shadows('crates/order/src/code.rs', ['Cargo.toml', 'build.rs', 'crates/order/Cargo.toml', 'crates/order/build.rs']), ['crates/order/build.rs'], 'the crate\'s own build script');
  assert.deepEqual(KERNELS.verus.native.shadows('src/code.rs', ['Cargo.toml', 'src/code.rs']), []);
});

// R8-1 (council round 8): the type-guard rule reads the verified function's entry checks with Python's parse:
// `if type(p) is not T: raise ...` (T its annotation), after the docstring and the contract calls and before any other
// statement. Round 9 (R9-1, SOL-40, C9-2): every parameter of every function, whatever its type, keyword-only and
// positional-only ones too, with a plain-name annotation (a string, Annotated, builtins.bool or an alias B = bool needed
// no guard, and Nagini proved the step); only contract calls before the guards (C9-2's G1: observe(s) went first).
test('R8-1, R9-1, SOL-40: every parameter of a verified function has a plain-name annotation and its exact type is checked first', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guards-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'code.py');
  const { contractCalls: contracts, contractValues: values } = packById(ROOT, 'python').rules.surface.reflective;
  const facts = (text) => {
    fs.writeFileSync(file, text);
    return pythonModule(file, { guarded: [], contracts, values, statement: 'spec' }, parserOptions());
  };
  const unguarded = (text) => facts(text).unguarded;
  const GUARDS = "    if type(s) is not int:\n        raise Exception('s')\n    if type(pay) is not bool:\n        raise Exception('pay')\n";
  const step = (body, params = 's: int, pay: bool', head = '') => unguarded(`${head}def step(${params}) -> int:\n${body}    return s\n`);
  assert.deepEqual(step(`    """Docs."""\n    Ensures(Result() == s)\n    Exsures(Exception, True)\n${GUARDS}`), [], 'the docstring and the contract calls go first');
  assert.deepEqual(step(GUARDS.replace('is not int', 'is int')), ['step(s: int)', 'step(pay: bool)'], 'no guard first: none after it counts');
  assert.deepEqual(step(GUARDS.replace('is not bool', 'is bool')), ['step(pay: bool)']);
  assert.deepEqual(step(GUARDS.replace('is not bool', 'is not int')), ['step(pay: bool)']);
  assert.deepEqual(step(GUARDS.replace('type(pay)', 'type(s)')), ['step(pay: bool)']);
  assert.deepEqual(step(`    x = s\n${GUARDS}`), ['step(s: int)', 'step(pay: bool)'], 'a statement before the guards');
  assert.deepEqual(step(`    observe(s)\n${GUARDS}`, undefined, 'def observe(x: object) -> None:\n    if type(x) is not object:\n        raise Exception(\'x\')\n\n\n'), ['step(s: int)', 'step(pay: bool)'], 'a call that is no contract call before the guards');
  assert.deepEqual(step(`    """Docs."""\n    """More."""\n${GUARDS}`), ['step(s: int)', 'step(pay: bool)'], 'only the first statement is the docstring');
  assert.deepEqual(step(GUARDS.replace('if type(s) is not int:', 'if not isinstance(s, int):')), ['step(s: int)', 'step(pay: bool)'], 'isinstance lets a subclass through');
  assert.deepEqual(step(GUARDS.replace("        raise Exception('s')\n", '        s = 0\n')), ['step(s: int)', 'step(pay: bool)'], 'a guard that does not raise');
  assert.deepEqual(step(GUARDS.replace("        raise Exception('pay')\n", "        raise Exception('pay')\n    else:\n        pass\n")), ['step(pay: bool)'], 'a guard with an else');
  // Every spelling of an annotation but a plain name fails, guarded or not; so do an alias, *args, **kwargs, none.
  assert.deepEqual(step(GUARDS, "s: 'int', pay: bool"), ["step(s: 'int')"], 'a string annotation');
  assert.deepEqual(step(GUARDS, 's: Annotated[int, 0], pay: bool', 'from typing import Annotated\n\n\n'), ['step(s: Annotated[int, 0])']);
  assert.deepEqual(step(GUARDS, 's: int, pay: builtins.bool', 'import builtins\n\n\n'), ['step(pay: builtins.bool)']);
  assert.deepEqual(step(GUARDS.replace('is not bool', 'is not B'), 's: int, pay: B', 'B = bool\n\n\n'), ['step(pay: B)'], 'an alias');
  assert.deepEqual(step(GUARDS.replace('is not bool', 'is not B'), 's: int, pay: B', 'from typing import Any as B\n\n\n'), ['step(pay: B)'], 'an imported name');
  assert.deepEqual(step(GUARDS, 's: int, pay: bool', 'int = str\n\n\n'), ['step(s: int)'], 'a builtin the module rebinds');
  const REST = "    if type(rest) is not int:\n        raise Exception('rest')\n";
  assert.deepEqual(step(`${GUARDS}${REST}`, 's: int, pay: bool, *rest: int'), ['step(*rest: int)'], 'guarded or not');
  assert.deepEqual(step(`${GUARDS}${REST}`, 's: int, pay: bool, **rest: int'), ['step(**rest: int)']);
  assert.deepEqual(step(GUARDS, 's: int, pay: bool, note=0'), ['step(note: no annotation)']);
  // Keyword-only and positional-only parameters (the tests seat's MU16).
  assert.deepEqual(step(GUARDS.replace("    if type(pay) is not bool:\n        raise Exception('pay')\n", ''), 's: int, *, pay: bool'), ['step(pay: bool)']);
  assert.deepEqual(step(GUARDS.replace("    if type(s) is not int:\n        raise Exception('s')\n", ''), 's: int, /, pay: bool'), ['step(s: int)']);
  // A parameter of a class the module defines is checked like a scalar; a method's own self against its class (council
  // round 10, FU-R10-1), and its other parameters like any (the tests seat's MU-R1: the second one without its guard).
  const SELF = "        if type(self) is not Order:\n            raise Exception('self')\n";
  const N = "        if type(n) is not int:\n            raise Exception('n')\n";
  const ORDER = `class Order:\n    def pay(self, n: int) -> None:\n${SELF}${N}\n\n`;
  assert.deepEqual(unguarded(`${ORDER}def settle(o: Order) -> None:\n    if type(o) is not Order:\n        raise Exception('o')\n`), []);
  assert.deepEqual(unguarded(`${ORDER}def settle(o: Order) -> None:\n    o.pay(1)\n`), ['settle(o: Order)']);
  assert.deepEqual(unguarded(`class Order:\n    def pay(self, n: int) -> None:\n${SELF}        pass\n`), ['pay(n: int)'], 'a method\'s second parameter');
  assert.deepEqual(unguarded(`class Order:\n    def pay(self, n: int) -> None:\n${N}`), ['pay(self: the class Order)'], 'a method\'s self');
  assert.deepEqual(unguarded(`class Order:\n    def pay(self, n: int) -> None:\n${SELF.replace('is not Order', 'is not int')}${N}`), ['pay(self: the class Order)'], 'self checked against another class');
  assert.deepEqual(unguarded("class Order:\n    @staticmethod\n    def make(n: int) -> None:\n        pass\n"), ['make(n: int)'], 'a staticmethod has no self');
  assert.deepEqual(unguarded('pay = lambda s: s\n'), ['lambda(s: no annotation)']);
  // Round 10 (the acceptance seat's FU-R10-2 B): a staticmethod spelled other than bare is no staticmethod, so its first
  // parameter is a receiver checked against the class, and the spelling itself fails (the builtin rule).
  const MAKE = (decorator, head = '') => `${head}class Order:\n    @${decorator}\n    def make(n: int) -> None:\n        if type(n) is not int:\n            raise Exception('n')\n`;
  const bare = facts(MAKE('staticmethod'));
  assert.deepEqual([bare.unguarded, bare.builtins], [[], []], 'a bare staticmethod');
  for (const [decorator, head, use] of [['sm', 'sm = staticmethod\n\n\n', 'staticmethod (other than as a bare decorator)'], ['builtins.staticmethod', 'import builtins\n\n\n', 'staticmethod (other than as a bare decorator)']]) {
    const found = facts(MAKE(decorator, head));
    assert.deepEqual(found.unguarded, ['make(n: the class Order)'], decorator);
    assert.ok(found.builtins.includes(use), `${decorator}: ${found.builtins}`);
  }
  // Round 10 (C10-3, FU-S7, FU-R10-2 A): the verified module binds no builtin's name, whatever binds it.
  const builtins = (text) => facts(text).builtins;
  assert.deepEqual(builtins(`def step(s: int, pay: bool, int: type = str) -> int:\n${GUARDS}    return s\n`), ['int (a parameter)'], 'a parameter shadowing the guard\'s type');
  assert.deepEqual(builtins('import functools\nimport itertools\ntype = functools.partial(next, itertools.repeat(int))\n'), ['type (a variable)']);
  assert.deepEqual(builtins('class int:\n    pass\n\n\ndef bool() -> None:\n    pass\n'), ['bool (a function)', 'int (a class)']);
  assert.deepEqual(builtins('from x import y as str\nimport len\n'), ['len (an import)', 'str (an import)']);
  assert.deepEqual(builtins('def f(xs: list) -> None:\n    for id in xs:\n        pass\n    try:\n        pass\n    except Exception as type:\n        pass\n'), ['id (a variable)', 'type (an except or match name)']);
  assert.deepEqual(builtins(`def step(s: int, pay: bool) -> int:\n${GUARDS}    return s\n`), [], 'the guards read the builtins');
  // C11-3 (round 11): a PEP 695 type parameter binds a name inside its function or class (int a TypeVar there, so every
  // guard raises and the proof is not about the shipped function): each is refused, whatever its name.
  assert.deepEqual(builtins(`def step[int](s: int, pay: bool) -> int:\n${GUARDS}    return s\n`), ['int (a type parameter)']);
  assert.deepEqual(builtins('class K[T, *Ts, **P]:\n    pass\n\n\ntype Pair[U] = tuple[U, U]\n'), ['P (a type parameter)', 'T (a type parameter)', 'Ts (a type parameter)', 'U (a type parameter)']);
  assert.deepEqual(builtins('def f() -> None:\n    x = 1\n\n    def g() -> None:\n        nonlocal x\n        x = 2\n'), [], 'a nonlocal of no builtin name');
  assert.deepEqual(builtins('def f() -> None:\n    id = 1\n\n    def g() -> None:\n        nonlocal id\n'), ['id (a nonlocal)', 'id (a variable)']);
  // Round 11 (FU-R11-2, one reader of what binds a name): the reserved names of the verified module are what it defines
  // (a function, a class, an import, a global, an attribute it stores, a name its module or class body assigns) and what
  // it reads but binds nowhere (a builtin); a function's parameters and locals are neither.
  const defined = (text) => facts(text).defined;
  const reserved = defined('import json\nLIMIT = 3\n\n\nclass K:\n    kind = 1\n\n    def f(self, p: int) -> int:\n        global seen\n        seen = p\n        self.audit = p\n        local = len([p])\n        return local\n');
  for (const name of ['json', 'LIMIT', 'K', 'kind', 'f', 'seen', 'audit', 'len']) assert.ok(reserved.includes(name), `${name}: ${reserved}`);
  for (const name of ['p', 'local', 'self']) assert.ok(!reserved.includes(name), `${name}: ${reserved}`);
  // Round 10 (FU-R10-2 C): a contract call ahead of the guards reads only what runs no code of another class; round 11
  // (the tests seat's N7): a keyword argument included (the contract shim takes **kwargs, so `note=print(s)` runs).
  const HEAD = 'from spec import step_spec\n\n\n';
  assert.deepEqual(step(`    Ensures(Result() == step_spec(s, pay))\n    Exsures(Exception, not (type(s) is int and type(pay) is bool))\n${GUARDS}`, undefined, HEAD), [], 'the fixture\'s contracts');
  for (const call of ['Ensures(print(s) is None)', 'Ensures(s.real == 1)', 'Ensures(s + 1 == 2)', 'Ensures(other(s))', 'Ensures(Result() == step_spec(s, pay=pay))', 'Ensures(type(s, pay) is int)', 'Ensures(s[0] == 1)', 'Ensures(Result() == step_spec(*s))', 'Ensures(pay and print(s))', 'Ensures(not print(s))', 'Ensures(Result() == step_spec(s, pay), note=print(s))']) {
    assert.deepEqual(step(`    ${call}\n${GUARDS}`, undefined, `${HEAD}def other(x: object) -> bool:\n    if type(x) is not object:\n        raise Exception('x')\n    return True\n\n\n`), ['step(s: int)', 'step(pay: bool)'], call);
  }
});

// SOL-31: every compiled form a pack lists fails while a native rule exists. R10-CC-3, C10-1, SOL-42 (round 10), SOL-45
// (round 11): a build file the change controls decides whether a test folder ships (Maven's src/test, a csproj compiling
// tests/), and no reading of it the gate can trust decides that, so no pack has a test root: every file of the app is
// checked under the same rules, tests included.
test('the trust audit: no pack has a test root; compiled forms from the packs; links and submodules', (t) => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  for (const pack of loadPacks(root)) assert.equal(pack.rules?.surface?.tests, undefined, pack.id);
  // The one reader of a file's package: comments dropped as javac reads them (a `/*` in a string opens none: R10-CC-3),
  // spaces around the dots allowed.
  assert.deepEqual(['/*\npackage fake;\n*/\npackage shop .src. test;\n', '/** Docs.\n package fake */\npackage shop.kt\n', 'class X {}\n', 'String s = "/*";\npackage real.pkg;\n/* x */\nString t = "*/";\n'].map(javaPackage), ['shop.src.test', 'shop.kt', undefined, 'real.pkg']);
  const config = { installRoot: root };
  assert.equal(compiledFiles(config, ['src/order/code.py', 'README.md', 'src/main/java/Order.java']), null);
  for (const file of ['src/evil.pyc', 'src/order/__pycache__/x.cpython-312.pyc', 'src/main/resources/shop/Evil.class', 'lib/x.jar', 'native/libx.so', 'native/libx.dylib', 'bin/x.dll', 'obj/x.o', 'lib/x.a', 'web/x.wasm', 'build/x.node', 'src/x.pyd', 'target/x.rlib']) assert.match(compiledFiles(config, ['src/order/code.py', file]) ?? '', new RegExp(`^${file.replace(/[.]/g, '\\.')}: compiled code no check reads`), file);
  // C9-1, C10-2 and SOL-43: a symbolic link, a gitlink (by the index's mode, even with no folder on disk) and a nested
  // repository git lists untracked (a folder) each fail the links step; a git that cannot answer fails it closed.
  const r = tempRepo(t);
  r.write('src/app.py', 'x = 1\n');
  r.commit('app');
  const linked = () => linkedFiles({ root: r.dir }, repoFiles(r.dir));
  assert.equal(linked(), null);
  r.sh('update-index', '--add', '--cacheinfo', `160000,${r.sh('rev-parse', 'HEAD').stdout.trim()},vendor/lib`);
  assert.match(linked() ?? '', /^vendor\/lib: a symbolic link or a git submodule/, 'a gitlink with no folder on disk');
  r.sh('rm', '-q', '--cached', 'vendor/lib');
  fs.mkdirSync(path.join(r.dir, 'nested'));
  spawnSync('git', ['init', '-q'], { cwd: path.join(r.dir, 'nested') });
  fs.writeFileSync(path.join(r.dir, 'nested/evil.py'), 'x = 2\n');
  assert.match(linked() ?? '', /^nested: a symbolic link or a git submodule/, 'a nested repository, untracked');
  fs.rmSync(path.join(r.dir, 'nested'), { recursive: true });
  fs.symlinkSync('app.py', path.join(r.dir, 'src/alias.py'));
  assert.match(linked() ?? '', /^src\/alias\.py: a symbolic link or a git submodule/);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'no-git-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.throws(() => linkedFiles({ root: plain }, []), /git ls-files -s failed/);
  // C11-1 (round 11): an attribute that ships other bytes than the gate reads, on checkout or in an archive, as git
  // resolves it for each file (a macro included), and any .gitattributes setting one of the six that always do, whatever
  // it names; text conversion only without eol=lf. A git that cannot answer fails it closed.
  fs.rmSync(path.join(r.dir, 'src/alias.py'));
  const attributed = (lines) => {
    r.write('.gitattributes', lines);
    return attributedFiles({ root: r.dir }, repoFiles(r.dir));
  };
  for (const [lines, files] of [
    ['src/app.py export-subst\n', 'src/app.py, .gitattributes'],
    ['src/app.py export-ignore\n', 'src/app.py, .gitattributes'],
    ['src/app.py ident\n', 'src/app.py, .gitattributes'],
    ['src/app.py filter=lfs\n', 'src/app.py, .gitattributes'],
    ['nothing.bin filter=lfs\n', '.gitattributes'],
    ['src/app.py working-tree-encoding=UTF-16\n', 'src/app.py, .gitattributes'],
    ['src/app.py eol=crlf\n', 'src/app.py, .gitattributes'],
    ['[attr]sneaky export-subst\nsrc/app.py sneaky\n', 'src/app.py, .gitattributes'],
    ['* text=auto\n', '.gitattributes, .factory/config.json, src/app.py'],
    ['src/app.py text\n', 'src/app.py'],
    ['src/app.py crlf\n', 'src/app.py'],
  ]) assert.match(attributed(lines) ?? '', new RegExp(`^${files.replace(/[.]/g, '\\.')}: a git attribute that ships other bytes than the gate reads`), lines);
  for (const lines of ['', '* text=auto eol=lf\n', '* text eol=lf\n*.png -text\n', 'src/app.py -export-subst !ident -filter\n', 'src/app.py crlf=input\n', '# src/app.py export-subst\n*.jsonl merge=union\n.factory/** linguist-generated\n']) assert.equal(attributed(lines), null, lines);
  assert.match(attributedFiles({ root: plain }, ['x.py']), /^git check-attr cannot answer/);
});

// CC-27 (council round 3): the prover's and the formaliser's tasks list what the gate refuses from the gate's own list
// (KERNELS.<k>.cheats), every entry in words; the agent prompts no longer keep a list of their own.
test('the prover\'s and formaliser\'s tasks carry every cheat of their tool, from the gate\'s list', (t) => {
  const r = tempRepo(t, ON);
  writeRuleFile(r, 'RULE-1', { area: ['src/order.mjs'] });
  const rule = findRule(r.config(), 'RULE-1');
  for (const tool of Object.keys(KERNELS)) {
    const labels = cheatLabels(tool);
    assert.equal(labels.length, KERNELS[tool].cheats.length + Object.keys(PARSED[tool] ?? {}).length, tool);
    assert.ok(labels.every((l) => typeof l === 'string' && l.trim()), `${tool}: every cheat has words for the task`);
    const prover = proverTask(r.config(), rule, { folder: pendingDir(r.config(), 'RULE-1'), tool, round: 1 });
    const formaliser = formaliseTask(r.config(), rule, { kernel: tool, pending: pendingDir(r.config(), 'RULE-1') });
    for (const l of labels) {
      assert.ok(prover.includes(`- ${l}\n`) || prover.endsWith(`- ${l}`), `${tool}: the prover's task lists ${l}`);
      assert.ok(formaliser.includes(`- ${l}\n`), `${tool}: the formaliser's task lists ${l}`);
    }
  }
  for (const agent of ['rule-prover', 'rule-formaliser']) {
    const prompt = fs.readFileSync(path.join(ROOT, 'agents', `${agent}.agent.md`), 'utf8');
    assert.doesNotMatch(prompt, /`skipesc`|`ContractOnly`|`native_decide`/, `${agent} keeps no cheat list of its own`);
  }
});
