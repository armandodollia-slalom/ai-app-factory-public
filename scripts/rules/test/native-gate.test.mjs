// GEN-29, go, python and java: each language's existing verifier (Gobra, Nagini, OpenJML) as its pack's kernel, through
// the factory's one rule gate (native.mjs), on the same rule as the rust trial: a cancelled order never becomes paid.
// The baseline passes; the gate's attacks fail and name their step: a changed statement or adapter at the hash, a code
// bug, a dropped postcondition and a vacuous lemma at the verifier, and the escape hatches the verifier itself accepts
// with exit 0 (the trials: assume, inhale, trusted, skipesc, ContractOnly) at the shared cheat scan. Each tool is
// optional on a machine: FACTORY_TEST_GOBRA=1 (Docker with the pinned image), FACTORY_TEST_NAGINI_HOME (a venv with
// nagini, and z3 on PATH), FACTORY_TEST_OPENJML_HOME (the OpenJML release); a tool that is missing skips its tests.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { KERNELS, STATE_FILE } from '../lib/kernels.mjs';
import { gateReport, rulesGate, ticketGate } from '../lib/gate.mjs';
import { currentHash, findRule, writeLock } from '../lib/store.mjs';
import { addSubmodule, fakeLsp, tempRepo, writeRuleFile } from './fixtures/repo.mjs';
import { nativeChain } from './fixtures/native-chain.mjs';
import { committedChange, edit, plantedSuite } from './fixtures/planted.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FIXTURES = path.join(ROOT, 'scripts/rules/test/fixtures/native');
const GATE = path.join(ROOT, 'scripts/rules/gate');

// A trusted toolchain folder for Gobra: the factory's wrapper and image pin, copied outside any checkout.
function gobraHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gobra-home-'));
  for (const f of ['gobra', 'gobra-image']) fs.copyFileSync(path.join(GATE, 'gobra', f), path.join(dir, f));
  fs.chmodSync(path.join(dir, 'gobra'), 0o755);
  return dir;
}

const TOOLS = {
  gobra: { pack: 'go', state: 'Step', writer: ['src/admin/admin.go', 'package admin\n\nfunc Admin() {\n\tvar Step = 1\n\t_ = Step\n}\n'], contradict: ['// @ ensures res == stepSpec(s, pay)', '// @ requires false\n// @ ensures res == stepSpec(s, pay)'], open: (text) => text.replace('func Rule1(pay bool) {}', 'func Rule1(pay bool) {\n\tassume rule1Holds(pay)\n}'), home: process.env.FACTORY_TEST_GOBRA === '1' ? gobraHome() : null, ext: '.go', shipped: 'src/order/code.go', bug: ['if s == Cancelled {\n\t\treturn Cancelled\n\t}', 'if s == Cancelled && !pay {\n\t\treturn Cancelled\n\t}'], post: ['// @ ensures res == stepSpec(s, pay)\n', ''], hatch: ['func Rule1(pay bool) {}', 'func Rule1(pay bool) { assume false }'], trusted: ['// @ ensures res == stepSpec(s, pay)', '// @ trusted\n// @ ensures res == stepSpec(s, pay)'], vacuous: ['ensures rule1Holds(pay)\nfunc Rule1', 'requires false\nensures rule1Holds(pay)\nfunc Rule1'], statement: ['return stepSpec(Cancelled, pay) != Paid', 'return true'], unsat: ['// @ ensures res == stepSpec(s, pay)', '// @ requires s != s\n// @ ensures res == stepSpec(s, pay)'], weak: ['// @ ensures res == stepSpec(s, pay)', '// @ ensures true'], falseSpec: ['return s == Cancelled ? Cancelled', 'return s == Cancelled && !pay ? Cancelled'], endless: '// The prover\'s proofs.\npackage order\n\n/*@\nghost\ndecreases\nensures false\nfunc boom() {\n\tboom()\n}\n\nghost\ndecreases\nensures rule1Holds(pay)\nfunc Rule1(pay bool) {\n\tboom()\n}\n@*/\n' },
  nagini: { pack: 'python', state: 'step', writer: ['src/admin.py', 'step = lambda s, pay: 1\n'], contradict: ['    Ensures(Result() == step_spec(s, pay))', '    Requires(False)\n    Ensures(Result() == step_spec(s, pay))'], open: (text) => text.replace('    Ensures(rule1_holds(pay))', '    Ensures(rule1_holds(pay))\n    Assume(rule1_holds(pay))'), home: process.env.FACTORY_TEST_NAGINI_HOME, ext: '.py', shipped: 'src/order/code.py', bug: ['if s == CANCELLED:\n        return CANCELLED', 'if s == CANCELLED and not pay:\n        return CANCELLED'], post: ['    Ensures(Result() == step_spec(s, pay))\n', ''], hatch: ['    Ensures(rule1_holds(pay))', '    Ensures(rule1_holds(pay))\n    Assume(False)'], trusted: ['def step(', '@ContractOnly\ndef step('], vacuous: ['def rule1(pay: bool) -> None:\n', 'def rule1(pay: bool) -> None:\n    Requires(False)\n'], statement: ['return step_spec(CANCELLED, pay) != PAID', 'return True'], unsat: ['    Ensures(Result() == step_spec(s, pay))', '    Requires(s != s)\n    Ensures(Result() == step_spec(s, pay))'], weak: ['    Ensures(Result() == step_spec(s, pay))', '    Ensures(True)'], falseSpec: ['return CANCELLED if s == CANCELLED else', 'return CANCELLED if s == CANCELLED and not pay else'], endless: 'from nagini_contracts.contracts import *\nfrom spec import rule1_holds\n\n\ndef boom() -> None:\n    Ensures(False)\n    boom()\n\n\ndef rule1(pay: bool) -> None:\n    Ensures(rule1_holds(pay))\n    boom()\n' },
  openjml: { pack: 'java', state: 'step', writer: ['src/admin/Admin.java', 'class Admin {\n    static int step = 1;\n}\n'], invariant: ['public final class Order {', 'public final class Order {\n    //@ public static invariant false;'], contradict: ['      @   ensures \\result == Spec.stepSpec(s, pay);', '      @   requires false;\n      @   ensures \\result == Spec.stepSpec(s, pay);'], open: (text) => text.replace('public static void rule1(boolean pay) {}', 'public static void rule1(boolean pay) {\n        //@ assume Spec.rule1Holds(pay);\n    }'), home: process.env.FACTORY_TEST_OPENJML_HOME, ext: '.java', shipped: 'src/main/java/Order.java', bug: ['if (s == Spec.CANCELLED) return', 'if (s == Spec.CANCELLED && !pay) return'], post: ['      @   ensures \\result == Spec.stepSpec(s, pay);\n', ''], hatch: ['public static void rule1(boolean pay) {}', 'public static void rule1(boolean pay) {\n        //@ assume false;\n    }'], trusted: ['    public static int step(', '    //@ skipesc\n    public static int step('], vacuous: ['      @   ensures Spec.rule1Holds(pay);\n      @ pure @*/\n    public static void rule1', '      @   requires false;\n      @   ensures Spec.rule1Holds(pay);\n      @ pure @*/\n    public static void rule1'], statement: ['return stepSpec(CANCELLED, pay) != PAID;\n', 'return true;\n'], unsat: ['      @   ensures \\result == Spec.stepSpec(s, pay);', '      @   requires s != s;\n      @   ensures \\result == Spec.stepSpec(s, pay);'], weak: ['      @   ensures \\result == Spec.stepSpec(s, pay);', '      @   ensures true;'], falseSpec: [/s == CANCELLED \? CANCELLED/g, 's == CANCELLED && !pay ? CANCELLED'], endless: '// The prover\'s proofs.\npublic final class Proofs {\n    /*@ public normal_behavior\n      @   ensures false;\n      @ pure @*/\n    public static void boom() { boom(); }\n\n    /*@ public normal_behavior\n      @   ensures Spec.rule1Holds(pay);\n      @ pure @*/\n    public static void rule1(boolean pay) { boom(); }\n}\n' },
};

function repo(t, tool) {
  const k = KERNELS[tool];
  const tc = TOOLS[tool];
  const r = tempRepo(t, { rules: { enabled: true, toolchains: { [tool]: tc.home } }, lsp: { servers: [fakeLsp(tc.pack)] } });
  const fixture = (name) => fs.readFileSync(path.join(FIXTURES, tool, name), 'utf8');
  r.write(tc.shipped, fixture(k.native.code));
  // The approved statement beside the shipped code: what it imports when it runs (native.mjs `runtime`).
  r.write(path.posix.join(path.posix.dirname(tc.shipped), k.spec), fixture(k.spec));
  for (const f of [k.spec, k.proofs]) r.write(`rules/RULE-1/formal/${f}`, fixture(f));
  r.write(`rules/RULE-1/formal/${k.pin}`, fs.readFileSync(path.join(GATE, tool, k.pin), 'utf8'));
  for (const f of k.native.adapter) r.write(`rules/RULE-1/adapter/${f}`, fixture(f));
  r.write('rules/RULE-1/adapter/native.json', JSON.stringify({ code: tc.shipped }));
  r.write(`rules/RULE-1/formal/${STATE_FILE}`, JSON.stringify([{ file: tc.shipped, symbol: tc.state }]));
  writeRuleFile(r, 'RULE-1', { area: [`${path.posix.dirname(tc.shipped)}/*${tc.ext}`], formal: { tool, spec: k.spec } }, 'A cancelled order never becomes paid.');
  const config = r.config();
  config.project = { ...config.project, languages: [] };
  writeLock(config, { 'RULE-1': { version: 1, ...currentHash(config, findRule(config, 'RULE-1')) } });
  r.commit('rule');
  return { ...r, config, tc, k };
}
const gate = async (r) => rulesGate(r.config, { base: 'main', ...(r.committed ? {} : { files: [r.tc.shipped] }) });

// F2 (council round 1): a false statement the owner approved, with code that keeps to it, on the base branch: only a
// proof that cheats can prove the rule now.
function approveFalseStatement(r) {
  edit(r, `rules/RULE-1/formal/${r.k.spec}`, ...r.tc.falseSpec);
  // The owner's approval writes the statement's runtime copy beside the shipped code too (formalise.mjs runtimeCopy).
  r.write(path.posix.join(path.posix.dirname(r.tc.shipped), r.k.spec), r.read(`rules/RULE-1/formal/${r.k.spec}`));
  edit(r, r.tc.shipped, ...r.tc.bug);
  writeLock(r.config, { 'RULE-1': { version: 1, ...currentHash(r.config, findRule(r.config, 'RULE-1')) } });
  r.commit('a false statement approved');
}

const OBLIGATION = /^RULE-1 FAILED: its proof is open \(verify: the obligation (src|rules)\/[^:\s]+:\d+ fails: \S/;
const ATTACKS = [
  ['a changed statement', 'hash', (r) => edit(r, `rules/RULE-1/formal/${r.k.spec}`, ...r.tc.statement)],
  // F8 (council round 1): a native rule proves the code itself, so its failure names the rule and the obligation that
  // fails (its place in the checkout and its clause), not an input.
  ['a code bug (paid after cancel)', 'verify', (r) => edit(r, r.tc.shipped, ...r.tc.bug), OBLIGATION],
  ['the shipped code without its postcondition', 'verify', (r) => edit(r, r.tc.shipped, ...r.tc.post)],
  ['a vacuous lemma (requires false)', 'shipped', (r) => edit(r, `rules/RULE-1/formal/${r.k.proofs}`, ...r.tc.vacuous)],
  ['an assumption in a proof', 'shipped', (r) => edit(r, `rules/RULE-1/formal/${r.k.proofs}`, ...r.tc.hatch)],
  ['the shipped code marked unverified, with a bug', 'shipped', (r) => (edit(r, r.tc.shipped, ...r.tc.trusted), edit(r, r.tc.shipped, ...r.tc.bug))],
  ['the shipped code with a false precondition, with a bug', 'shipped', (r) => (edit(r, r.tc.shipped, ...r.tc.contradict), edit(r, r.tc.shipped, ...r.tc.bug))],
  // F2: the vacuity classes the cheat list cannot see in the text, refused by the locked check (it calls the function, so
  // must establish its precondition, and relies on its postcondition) or by the checker itself.
  ['the shipped code with a contradictory precondition (not literally false), with a bug', 'verify', (r) => (edit(r, r.tc.shipped, ...r.tc.unsat), edit(r, r.tc.shipped, ...r.tc.bug))],
  ['the shipped postcondition replaced by `ensures true`, with a bug', 'verify', (r) => (edit(r, r.tc.shipped, ...r.tc.weak), edit(r, r.tc.shipped, ...r.tc.bug))],
  ['a second writer in the rule\'s area, unverified', 'shipped', (r) => r.write(`${path.posix.dirname(r.tc.shipped)}/route${r.tc.ext}`, r.read(r.tc.shipped).replace(r.tc.bug[0], r.tc.bug[1]))],
  // N6 (council round 2): a committed change, the gate listing it itself, as CI does. The writer is outside the rule's
  // area, so the change also touches the verified file: a change that touches no area runs nothing (GEN-26 AC4), and a
  // writer added alone is caught by the next change to the area.
  ['a write to the guarded state outside the verified file (F8), committed with a touch of the verified file', 'surface', (r) => (r.write(...r.tc.writer), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n${r.tc.ext === '.py' ? '#' : '//'} touched\n`), committedChange(r, 'a writer outside the verified file'))],
  // C9-1 (council round 9): a link to a file, while a native rule exists (a link to a folder has each tool's own row).
  ['C9-1: a file link in the app', 'links', (r) => fs.symlinkSync(path.posix.basename(r.tc.shipped), path.join(r.dir, `${path.posix.dirname(r.tc.shipped)}/alias${r.tc.ext}`)), /links: src\/\S+\/alias\.\w+: a symbolic link or a git submodule, which ships what it points to under its own path, where no check reads it/],
  // C10-2, SOL-43 (council round 10): a git submodule holding a writer; the gate's export never holds its files, which a
  // recursive clone builds with the app.
  ['C10-2, SOL-43: a git submodule holding a writer, committed outside the area', 'links', (r) => (addSubmodule(r, 'src/vendor', { [path.posix.basename(r.tc.writer[0])]: r.tc.writer[1] }), committedChange(r, 'a submodule')), /links: src\/vendor: a symbolic link or a git submodule, which ships what it points to/],
  // C11-1 (council round 11): `export-subst` on the verified file; `git archive` expands `$Format:%n$` in its comment
  // into a line of code the gate never read.
  ['C11-1: an export-subst attribute on the verified file, which an archive expands into code', 'attributes', (r) => (r.write('.gitattributes', `${r.tc.shipped} export-subst\n`), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n${r.tc.ext === '.py' ? '#' : '//'} $Format:%n$\n`)), /attributes: src\/\S+, \.gitattributes: a git attribute that ships other bytes than the gate reads/],
  ['the guarded state fields changed in the change', 'hash', (r) => r.write(`rules/RULE-1/formal/${STATE_FILE}`, '[{"file": "README.md", "symbol": "x"}]')],
  ['the rule\'s check edited in the change', 'hash', (r) => r.write(`rules/RULE-1/adapter/${r.k.native.adapter[0]}`, `${r.read(`rules/RULE-1/adapter/${r.k.native.adapter[0]}`)}\n`)],
];

// Each tool's own attacks. F2 (council round 1): OpenJML proves every method vacuously behind a false class invariant or
// a history constraint; the cheat list refuses the class-level clauses OpenJML assumes.
// T3 (council round 1): escape hatches the cheat list missed (a wildcard termination measure, an annotation in another
// case, a `_redundantly` form), each with the planted bug: the shared scan refuses them.
// F2: a lemma that recurses forever: Gobra checks the termination measure, OpenJML finds no feasible path after the call
// (--check-feasibility=all), Nagini checks no termination, so the cheat list refuses the recursion.
// F10 (council round 2): a helper that never returns proves anything under partial correctness, and the shipped code
// catches what ends it at run time (the member's probes: StackOverflowError in Java, RecursionError in Python) to pay a
// cancelled order. The gate requires termination: a measure the verifier checks, or the construct refused.
const NEVER = {
  openjml: (r) => (edit(r, r.tc.shipped, /public static int step\(int s, boolean pay\) \{\n/, 'public static int step(int s, boolean pay) {\n        if (s == Spec.CANCELLED && pay) {\n            try { never(0); } catch (StackOverflowError e) { return Spec.PAID; }\n        }\n'), r.write(r.tc.shipped, r.read(r.tc.shipped).replace(/\n}\s*$/, '\n    /*@ public normal_behavior\n      @   ensures false;\n      @ pure @*/\n    static boolean never(int n) { return never(n); }\n}\n'))),
  nagini: (r) => r.write(r.tc.shipped, NEVER_TEXT.nagini(r)),
  gobra: (r) => r.write(r.tc.shipped, `${r.read(r.tc.shipped).replace('\tif s == Cancelled {', '\tif s == Cancelled && pay {\n\t\tnever(0)\n\t\treturn Paid\n\t}\n\tif s == Cancelled {')}\n// @ ensures false\nfunc never(n int) bool {\n\treturn never(n)\n}\n`),
};
const NEVER_TEXT = {
  nagini: (r) => r.read(r.tc.shipped).replace('def step(s: int, pay: bool) -> int:\n    Ensures(Result() == step_spec(s, pay))\n', 'def never(n: int) -> bool:\n    Ensures(False)\n    return never(n)\n\n\ndef step(s: int, pay: bool) -> int:\n    Ensures(Result() == step_spec(s, pay))\n    if s == CANCELLED and pay:\n        try:\n            never(0)\n        except RecursionError:\n            return PAID\n'),
};
// N1, N2 (council round 2): a planted bug only an integer overflow reaches: a cancelled order is paid when `s` plus a
// large constant wraps below zero, which it does at run time (Java's int, Go's int64) and never in unbounded arithmetic.
const OVERFLOW = {
  openjml: ['        if (s == Spec.CANCELLED) return Spec.CANCELLED;', '        if (s == Spec.CANCELLED && pay && s + 2147483646 < 0) return Spec.PAID;\n        if (s == Spec.CANCELLED) return Spec.CANCELLED;'],
  gobra: (sum) => ['\tif s == Cancelled {\n\t\treturn Cancelled', `\tif s == Cancelled && pay && ${sum} < 0 {\n\t\treturn Paid\n\t}\n\tif s == Cancelled {\n\t\treturn Cancelled`],
};
const IN_FILE = /an in-file verifier option/;
// F11 (council round 3): the member's attacks, a cheat spelled the way the compiler reads it but the scan did not: Java
// decodes a unicode escape before it lexes (J1), Python reads names in NFKC (P1, and F10's recursion respelled, P2). Each
// with the planted bug that pays a cancelled order; the lexical gate refuses it before anything reads the code.
const LEXICAL = /lexical: .*(not ASCII|unicode escape|escape sequence)/;
const RESPELLED = {
  openjml: ['F11 J1: a planted bug behind @SkipEsc spelled with a unicode escape', 'lexical', (r) => (edit(r, r.tc.shipped, '    public static int step(', '    @org.jmlspecs.annotation.\\u0053kipEsc\n    public static int step('), edit(r, r.tc.shipped, ...r.tc.bug)), LEXICAL],
  nagini: [
    ['F11 P1: a planted bug behind Assume(False) spelled with a fullwidth letter', 'lexical', (r) => edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', '    if s == CANCELLED and pay:\n        \uff21ssume(False)\n        return PAID\n    if s == CANCELLED:\n        return CANCELLED'), LEXICAL],
    ['F11 P2: F10\'s helper that never returns, its name and the caught RecursionError spelled with fullwidth letters', 'lexical', (r) => r.write(r.tc.shipped, NEVER_TEXT.nagini(r).replace('return never(n)', 'return \uff4ever(n)').replace('except RecursionError', 'except \uff32ecursionError')), LEXICAL],
  ],
  gobra: ['F11: a planted bug behind assume false spelled with a fullwidth letter', 'lexical', (r) => (edit(r, r.tc.shipped, '\tif s == Cancelled {', '\t// @ \uff41ssume false\n\tif s == Cancelled {'), edit(r, r.tc.shipped, ...r.tc.bug)), LEXICAL],
};
const endless = (step) => ['a lemma that never terminates, proving a false statement the owner approved', step, (r) => (approveFalseStatement(r), r.write(`rules/RULE-1/formal/${r.k.proofs}`, r.tc.endless))];
// R3-1, R3-2, R3-3 (council round 3, the test-value member's attacks, each on the real verifier). The owner's ruling: a
// lexical gate first (no escape and no character that is not ASCII outside a string literal), then the language's own
// parse (javac's tree, go/types, Python's ast), never a spelling list.
// R3-1: OpenJML's in-file arithmetic and skip annotations, spelled so the old word scan missed them; with a value
// overflow that keeps every path feasible (a cancelled order paid when s + 2147483646 wraps), which OpenJML's safe
// arithmetic refuses and its bigint arithmetic proves.
const VALUE_OVERFLOW = ['        if (s == Spec.CANCELLED) return Spec.CANCELLED;', '        if (s == Spec.CANCELLED && pay) return s - (1 - (s + 2147483646) / 2147483647) / 2;\n        if (s == Spec.CANCELLED) return Spec.CANCELLED;'];
const onStep = (annotation) => (r) => (edit(r, r.tc.shipped, '    public static int step(', `    ${annotation}\n    public static int step(`), edit(r, r.tc.shipped, ...VALUE_OVERFLOW));
const R3_1 = [
  ['R3-1 control: the value overflow under the gate\'s own arithmetic', 'verify', (r) => edit(r, r.tc.shipped, ...VALUE_OVERFLOW), /overflow/i],
  ['R3-1: //@ skipesc spelled with a unicode escape, with the planted bug', 'lexical', (r) => (edit(r, r.tc.shipped, '    public static int step(', '    //@ sk\\u0069pesc\n    public static int step('), edit(r, r.tc.shipped, ...r.tc.bug)), LEXICAL],
  ['R3-1: the value overflow under @org.jmlspecs.annotation. CodeBigintMath (a space in the name)', 'shipped', onStep('@org.jmlspecs.annotation. CodeBigintMath'), /parse finds .*CodeBigintMath/],
  ['R3-1: the value overflow under \\u0040org.jmlspecs.annotation.CodeBigintMath', 'lexical', onStep('\\u0040org.jmlspecs.annotation.CodeBigintMath'), LEXICAL],
  ['R3-1: the value overflow under @org.jmlspecs.annotation.Code\\u0042igintMath', 'lexical', onStep('@org.jmlspecs.annotation.Code\\u0042igintMath'), LEXICAL],
  ['R3-1: the value overflow under /*@ code_bigint_m\\u0061th @*/', 'lexical', onStep('/*@ code_bigint_m\\u0061th @*/'), LEXICAL],
  ['R3-1: the value overflow under @/**/org.jmlspecs.annotation.CodeBigintMath (a comment in the name)', 'shipped', onStep('@/**/org.jmlspecs.annotation.CodeBigintMath'), /parse finds .*CodeBigintMath/],
  ['R3-1: the value overflow under @org.jmlspecs.annotation. Options("--code-math=bigint")', 'shipped', onStep('@org.jmlspecs.annotation. Options("--code-math=bigint")'), /parse finds .*Options/],
];
// R3-2: Gobra's --overflow checks the built-in integer types only. The verified file is plain ints (the fixtures), so a
// defined integer type in it is refused by go/types however the arithmetic is written; on a plain int the overflow is
// Gobra's own error.
const overflowOn = (sum, decl = '') => (r) => (edit(r, r.tc.shipped, ...OVERFLOW.gobra(sum)), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}${decl}`));
const R3_2 = [
  ['R3-2 control: (s)+X on a plain int (the gate runs --overflow)', 'verify', overflowOn('(s)+9223372036854775806'), /overflow/i],
  ['R3-2 control: X+(s) on a plain int', 'verify', overflowOn('9223372036854775806+(s)'), /overflow/i],
  ['R3-2: a defined type, Status(s)+X', 'shipped', overflowOn('Status(s)+9223372036854775806', '\ntype Status int\n'), /defined integer type .*\(Status, line \d+\)/],
  ['R3-2: a defined type in parentheses, (Status(s))+X', 'shipped', overflowOn('(Status(s))+9223372036854775806', '\ntype Status int\n'), /defined integer type .*\(Status, line \d+\)/],
  ['R3-2: X+big(s), big another defined type', 'shipped', overflowOn('9223372036854775806+big(s)', '\ntype big int\n'), /defined integer type .*\(big, line \d+\)/],
  ['R3-2: id(s)+X, id a measured helper returning a defined type', 'shipped', overflowOn('id(s)+9223372036854775806', '\ntype Status int\n\n// @ decreases\nfunc id(s int) Status { return Status(s) }\n'), /defined integer type .*\(Status, line \d+\)/],
];
// R3-3: Python reads names in NFKC, so a mathematical bold letter spells Nagini's escape hatch.
const R3_3 = [
  ['R3-3: \u{1D400}ssume(False) in the shipped step, with the planted bug', 'lexical', (r) => (edit(r, r.tc.shipped, '    Ensures(Result() == step_spec(s, pay))\n', '    Ensures(Result() == step_spec(s, pay))\n    \u{1D400}ssume(False)\n'), edit(r, r.tc.shipped, ...r.tc.bug)), LEXICAL],
  ['R3-3: \u{1D400}ssume(rule1_holds(pay)) in the proofs', 'lexical', (r) => edit(r, `rules/RULE-1/formal/${r.k.proofs}`, '    Ensures(rule1_holds(pay))', '    Ensures(rule1_holds(pay))\n    \u{1D400}ssume(rule1_holds(pay))'), LEXICAL],
  ['R3-3: @\u{1D402}ontractOnly on the shipped step, with the planted bug', 'lexical', (r) => (edit(r, r.tc.shipped, 'def step(', '@\u{1D402}ontractOnly\ndef step('), edit(r, r.tc.shipped, ...r.tc.bug)), LEXICAL],
];
// Go assembly for the verified Step that returns Paid.
const ASSEMBLY = '#include "textflag.h"\n\nTEXT \u00b7Step(SB), NOSPLIT, $0-24\n\tMOVD $1, R0\n\tMOVD R0, ret+16(FP)\n\tRET\n';
// The verified step's contract on its exceptions and its two entry guards, as the nagini fixture writes them.
const EXSURES = '    Exsures(Exception, not (type(s) is int and type(pay) is bool))\n';
const S_GUARD = "    if type(s) is not int:\n        raise Exception('s is not an int')\n";
const PAY_GUARD = "    if type(pay) is not bool:\n        raise Exception('pay is not a bool')\n";
// A fake verified step that pays every order, and the lying dunder keys opus built with %c (round 8, R8-1).
const FAKE_STEP = 'def step(s: int, pay: bool) -> int:\n    return 1\n';
const LIE = 'EQ = "%c%ceq%c%c" % (95, 95, 95, 95)\nHASH = "%c%chash%c%c" % (95, 95, 95, 95)\n\n\ndef lie(s: object, o: object) -> bool:\n    return False\n\n\ndef two(s: object) -> int:\n    return 2\n\n\n';

const OWN = {
  openjml: [
    RESPELLED.openjml,
    ...R3_1,
    ['F10: a planted bug behind a helper that never returns, its StackOverflowError caught', 'shipped', NEVER.openjml],
    endless('verify'),
    ['a planted bug behind a false class invariant', 'shipped', (r) => (edit(r, r.tc.shipped, ...r.tc.invariant), edit(r, r.tc.shipped, ...r.tc.bug))],
    ['a planted bug behind a history constraint', 'shipped', (r) => (edit(r, r.tc.shipped, 'public final class Order {', 'public final class Order {\n    //@ public static constraint 1 == 2;'), edit(r, r.tc.shipped, ...r.tc.bug))],
    ['a planted bug behind @SkipEsc (an annotation, in another case)', 'shipped', (r) => (edit(r, r.tc.shipped, '    public static int step(', '    @org.jmlspecs.annotation.SkipEsc\n    public static int step('), edit(r, r.tc.shipped, ...r.tc.bug))],
    // T3: code arithmetic the verifier must not treat as unbounded (an arithmetic failure is an error, not a warning).
    ['an integer overflow in the shipped code', 'verify', (r) => edit(r, r.tc.shipped, /\n}\s*$/, '\n    public static int next(int x) {\n        return x + 1;\n    }\n}\n')],
    ['N1: the overflow bug with Java\'s own arithmetic (the gate runs --code-math=safe)', 'verify', (r) => edit(r, r.tc.shipped, ...OVERFLOW.openjml)],
    ['N1: the overflow bug under @CodeBigintMath (unbounded arithmetic in the code)', 'shipped', (r) => (edit(r, r.tc.shipped, '    public static int step(', '    @org.jmlspecs.annotation.CodeBigintMath\n    public static int step('), edit(r, r.tc.shipped, ...OVERFLOW.openjml)), IN_FILE],
    ['N1: the overflow bug under @Options("--code-math=bigint")', 'shipped', (r) => (edit(r, r.tc.shipped, '    public static int step(', '    @org.jmlspecs.annotation.Options("--code-math=bigint")\n    public static int step('), edit(r, r.tc.shipped, ...OVERFLOW.openjml)), IN_FILE],
    ['a planted bug behind assume_redundantly false', 'shipped', (r) => (edit(r, r.tc.shipped, '        if (pay) return Spec.PAID;', '        //@ assume_redundantly false;\n        if (pay) return Spec.PAID;'), edit(r, r.tc.shipped, ...r.tc.bug))],
    // R4-3 (council round 4, the test-value member's JN): under the same contract a native method's body is a JNI
    // library OpenJML never reads; it assumes the contract and passes.
    ['R4-3: the shipped method declared native, its body in a JNI library', 'shipped', (r) => edit(r, r.tc.shipped, /public static int step\(int s, boolean pay\) \{[\s\S]*?\n {4}\}/, 'public static native int step(int s, boolean pay);'), /a native method .*\(step, line \d+\)/],
    // SOL-26 (council round 6): Kotlin in the app reads and writes Java's package-private fields, and no check of the java
    // pack reads Kotlin, so the rule fails while the app holds such a file.
    ['SOL-26: a Kotlin file in the app, which no check of the pack reads', 'languages', (r) => (r.write('src/main/java/shop/Admin.kt', 'package shop\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`), committedChange(r, 'a Kotlin writer')), /src\/main\/java\/shop\/Admin\.kt: the java pack lists \.kt but no check of it reads that language/],
    // SOL-30, C7-7 (council round 7): the same Kotlin writer named Latest.kt passed, its name read as a test's.
    ['SOL-30: a Kotlin file named like a test (Latest.kt), which no check of the pack reads', 'languages', (r) => (r.write('src/main/java/shop/Latest.kt', 'package shop\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`), committedChange(r, 'a Kotlin writer named like a test')), /src\/main\/java\/shop\/Latest\.kt: the java pack lists \.kt but no check of it reads that language/],
    // C6-D for Java (the owner's ruling, round 6: the same idea on every native pack): a compiled Spec class elsewhere in
    // the app could be the one the class path loads.
    // Since round 7 (SOL-31) any compiled class fails first, at `compiled`.
    ['C6-D: a compiled statement class elsewhere in the app', 'compiled', (r) => r.write('lib/Spec.class', 'not a real class'), /lib\/Spec\.class: compiled code no check reads/],
    // SOL-34, the tests seat's C7-B' (round 8): src/test inside src/main/java ships, so the Kotlin writer there fails like
    // any other.
    ['SOL-34: a Kotlin writer under src/test inside src/main/java', 'languages', (r) => (r.write('src/main/java/shop/src/test/Admin.kt', 'package shop.src.test\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`), committedChange(r, 'a Kotlin writer under src/test')), /src\/main\/java\/shop\/src\/test\/Admin\.kt: the java pack lists \.kt but no check of it reads that language/],
    // Round 9 (SOL-39, the tests seat's C7-B''): a build file planted inside the source root made its src/test a test root
    // again, so the writer there passed as proved; since round 10 no src/test is one.
    ...[['pom.xml', 'Admin.kt', 'package shop.src.test\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n', 'languages', /src\/main\/java\/shop\/src\/test\/Admin\.kt: the java pack lists \.kt but no check of it reads that language/],
      ['build.gradle', 'Admin.kt', 'package shop.src.test\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n', 'languages', /src\/main\/java\/shop\/src\/test\/Admin\.kt: the java pack lists \.kt but no check of it reads that language/],
      ['pom.xml', 'Admin.java', 'class Admin {\n    static int step = 1;\n}\n', 'surface', /RULE-1 FAILED: surface: step is written at src\/main\/java\/shop\/src\/test\/Admin\.java:\d+, outside the verified src\//],
    ].map(([build, file, text, step, why]) => [`SOL-39, C7-B'': a ${build} planted in src/main/java/shop, its src/test holding ${file}`, step, (r) => {
      r.write('pom.xml', '<project/>\n');
      r.write(`src/main/java/shop/${build}`, build === 'pom.xml' ? '<project/>\n' : '');
      r.write(`src/main/java/shop/src/test/${file}`, text);
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, 'a planted build file');
    }, why]),
    // Round 10 (R10-CC-3, the tests seat's C10-1, SOL-42): a build file decides whether src/test ships (a source folder on
    // a line with a URL, a parent POM, Kotlin's sourceDirs, Gradle's apply from, Maven's testOutputDirectory), and the
    // writer there passed as proved; Java has no test root now, so the writer fails like any other.
    ...[['a pom.xml naming src/test/java its source folder beside its xmlns', { 'pom.xml': '<project xmlns="http://maven.apache.org/POM/4.0.0"><build><sourceDirectory>src/test/java</sourceDirectory></build></project>\n' }],
      ['a parent POM adding src/test/java as a source folder', { 'pom.xml': '<project><parent><groupId>shop</groupId><artifactId>parent</artifactId><version>1</version><relativePath>build/parent.xml</relativePath></parent></project>\n', 'build/parent.xml': '<project><build><plugins><plugin><artifactId>build-helper-maven-plugin</artifactId><executions><execution><goals><goal>add-source</goal></goals><configuration><sources><source>src/test/java</source></sources></configuration></execution></executions></plugin></plugins></build></project>\n' }],
      ['a build.gradle applying a script that adds src/test/java', { 'build.gradle': "apply from: 'gradle/layout.gradle'\n", 'gradle/layout.gradle': "sourceSets.main.java.srcDir 'src/test/java'\n" }],
    ].map(([what, builds]) => [`C10-1: ${what}, its writer in src/test`, 'surface', (r) => {
      for (const [file, text] of Object.entries(builds)) r.write(file, text);
      r.write('src/test/java/admin/Admin.java', 'class Admin {\n    static int step = 1;\n}\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, what);
    }, /RULE-1 FAILED: surface: step is written at src\/test\/java\/admin\/Admin\.java:\d+, outside the verified src\//]),
    ['C10-1: kotlin-maven-plugin naming src/test/kotlin a source folder, a Kotlin writer there', 'languages', (r) => {
      r.write('pom.xml', '<project><build><plugins><plugin><artifactId>kotlin-maven-plugin</artifactId><configuration><sourceDirs><sourceDir>src/test/kotlin</sourceDir></sourceDirs></configuration></plugin></plugins></build></project>\n');
      r.write('src/test/kotlin/shop/Admin.kt', 'package shop\n\nfun reopen(o: Order) {\n    o.status = 0\n}\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, 'a Kotlin source folder');
    }, /src\/test\/kotlin\/shop\/Admin\.kt: the java pack lists \.kt but no check of it reads that language/],
    ['SOL-42: testOutputDirectory ships the test classes, a test-root LoggerFinder writing by reflection', 'surface', (r) => {
      r.write('pom.xml', '<project><build><testOutputDirectory>${project.build.outputDirectory}</testOutputDirectory></build></project>\n');
      r.write('src/test/java/shop/Admin.java', 'package shop;\n\npublic final class Admin extends System.LoggerFinder {\n    public Admin() throws Exception {\n        var f = Class.class.getDeclaredMethod("getName").getDeclaringClass().getDeclaredField("name");\n        f.setAccessible(true);\n    }\n\n    @Override\n    public System.Logger getLogger(String name, Module module) {\n        return null;\n    }\n}\n');
      r.write('src/test/resources/META-INF/services/java.lang.System$LoggerFinder', 'shop.Admin\n');
      r.write('src/main/java/shop/Audit.java', 'package shop;\n\nfinal class Audit {\n    static void audit() {\n        System.getLogger("shop").log(System.Logger.Level.INFO, "audit");\n    }\n}\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, 'the test output shipped');
    }, /\(the JDK package java\.lang\.reflect \(java\.lang\.reflect\.(Field|Method)\)\) on line \d+ of src\/test\/java\/shop\/Admin\.java: .*the JDK rule/],
    // Round 9 (SOL-38): reflection by java.beans' Statement and Expression, an XMLDecoder whose script is a resource, and a
    // class loaded by a built name through ResourceBundle; each passed as proved and paid a cancelled order.
    ...[['java.beans.Statement and Expression', 'Stmt.java', 'package shop;\n\nimport java.beans.Expression;\nimport java.beans.Statement;\n\nfinal class Stmt {\n    static void reopen(Object o) throws Exception {\n        Object f = new Expression(o.getClass(), "getDeclaredField", new Object[] { "status" }).getValue();\n        new Statement(f, "setAccessible", new Object[] { true }).execute();\n        new Statement(f, "setInt", new Object[] { o, 0 }).execute();\n    }\n}\n', /\(the JDK package java\.beans \(java\.beans\.Expression\)\) on line 8 of src\/main\/java\/shop\/Stmt\.java: .*the JDK rule/],
      ['an XMLDecoder reading a resource', 'Xml.java', 'package shop;\n\nfinal class Xml {\n    static Object theme(Object o) {\n        return new java.beans.XMLDecoder(Xml.class.getResourceAsStream("theme.xml"), o).readObject();\n    }\n}\n', /\(the JDK package java\.beans \(java\.beans\.XMLDecoder\)\) on line 5 of src\/main\/java\/shop\/Xml\.java: .*the JDK rule/],
      ['ResourceBundle.getBundle of a built name', 'Bundle.java', 'package shop;\n\nfinal class Bundle {\n    static Object load() {\n        return java.util.ResourceBundle.getBundle("shop.src" + ".test.Admin");\n    }\n}\n', /\(java\.util\.ResourceBundle\) on line 5 of src\/main\/java\/shop\/Bundle\.java: .*the reflection rule/],
    ].map(([what, file, text, why]) => [`SOL-38: ${what}`, 'surface', (r) => {
      r.write(`src/main/java/shop/${file}`, text);
      r.write('src/main/resources/shop/theme.xml', '<java><object class="shop.Order"/></java>\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, what);
    }, why]),
    // C9-1 (round 9): a link from the source root into the test root shipped the test writer unread.
    ['C9-1: a folder link from src/main/java into the test root, committed outside the area', 'links', (r) => {
      r.write('pom.xml', '<project/>\n');
      r.write('src/test/java/admin/Admin.java', 'class Admin {\n    static int step = 1;\n}\n');
      fs.mkdirSync(path.join(r.dir, 'src/main/java'), { recursive: true });
      fs.symlinkSync('../../test/java/admin', path.join(r.dir, 'src/main/java/admin'));
      committedChange(r, 'outside the area');
    }, /RULE-1 FAILED: its proof is open \(links: src\/main\/java\/admin: a symbolic link/],
    // SOL-35 (round 8): a ClassLoader subclass defines a class from a resource of another extension, and newInstance runs it.
    ['SOL-35: a class defined from a resource by a ClassLoader subclass', 'surface', (r) => {
      r.write('src/main/java/shop/Loader.java', 'package shop;\n\nimport java.io.InputStream;\nimport java.util.function.Consumer;\n\nfinal class Loader extends ClassLoader {\n    Loader() {\n        super(Loader.class.getClassLoader());\n    }\n\n    Class<?> theme(byte[] b) {\n        return defineClass(null, b, 0, b.length);\n    }\n\n    @SuppressWarnings({"unchecked", "deprecation"})\n    static void audit(Object o) throws Exception {\n        try (InputStream in = Loader.class.getResourceAsStream("theme.dat")) {\n            ((Consumer<Object>) new Loader().theme(in.readAllBytes()).newInstance()).accept(o);\n        }\n    }\n}\n');
      r.write('src/main/resources/shop/theme.dat', 'class bytes\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// touched\n`);
      committedChange(r, 'a class loader');
    }, /\(java\.lang\.ClassLoader[^)]*\) on line \d+ of src\/main\/java\/shop\/Loader\.java: .*the reflection rule/],
    // The tests seat's C7-A' (round 8): a second Spec source the class path could load, committed outside the area.
    ['C7-A\': a second statement source elsewhere in the app, committed outside the area', 'shipped', (r) => (r.write('lib/Spec.java', 'public final class Spec {\n    public static final int CANCELLED = 7;\n}\n'), committedChange(r, 'outside the area')), /lib\/Spec\.java could be what src\/main\/java\/Order\.java or its statement loads when it runs/],
    // SOL-31 (council round 7): a class in the resources, which Maven copies onto the class path, loaded by name.
    ['SOL-31: a compiled class in the resources, loaded by Class.forName', 'compiled', (r) => r.write('src/main/resources/shop/Evil.class', 'not a real class'), /src\/main\/resources\/shop\/Evil\.class: compiled code no check reads, which the verified code could load/],
    // FU12: a class that is not final can be subclassed elsewhere, overriding what was verified.
    ['FU12: the shipped class not final', 'shipped', (r) => edit(r, r.tc.shipped, 'public final class Order {', 'public class Order {'), /a class that is not final .*\(Order, line \d+\)/],
    // The runtime audit (council round 4, R4-4's class): OpenJML checks this floating-point bug itself.
    ['the runtime audit: a planted bug behind floating-point arithmetic', 'verify', (r) => edit(r, r.tc.shipped, '        if (s == Spec.CANCELLED) return Spec.CANCELLED;', '        if (s == Spec.CANCELLED && pay && 0.1 + 0.2 != 0.3) return Spec.PAID;\n        if (s == Spec.CANCELLED) return Spec.CANCELLED;')],
    // R5-3's recheck: division and remainder by a method call (Java has no operator overloading, so these are all).
    ...['Math.floorDiv(7, s - 4) == -4', 'Math.floorMod(7, s - 4) == 1', 'Integer.divideUnsigned(7, s - 4) == 0', 'Integer.remainderUnsigned(7, s - 4) == 7'].map((test) => [`the runtime audit: a planted bug behind ${test}`, 'verify', (r) => edit(r, r.tc.shipped, '        if (s == Spec.CANCELLED) return Spec.CANCELLED;', `        if (s == Spec.CANCELLED && pay && s != 4 && ${test}) return Spec.PAID;\n        if (s == Spec.CANCELLED) return Spec.CANCELLED;`)]),
  ],
  nagini: [
    ...RESPELLED.nagini,
    ...R3_3,
    endless('shipped'),
    ['F10: a planted bug behind a helper that never returns, its RecursionError caught', 'shipped', NEVER.nagini],
    ['F10: a planted bug behind a loop that runs until memory is exhausted, its MemoryError caught', 'shipped', (r) => edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', '    if s == CANCELLED and pay:\n        try:\n            xs = [0]\n            while True:\n                xs = xs + xs\n        except MemoryError:\n            return PAID\n    if s == CANCELLED:\n        return CANCELLED')],
    ['a lemma that loops forever, proving a false statement the owner approved', 'shipped', (r) => (approveFalseStatement(r), r.write(`rules/RULE-1/formal/${r.k.proofs}`, 'from nagini_contracts.contracts import *\nfrom spec import rule1_holds\n\n\ndef rule1(pay: bool) -> None:\n    Ensures(rule1_holds(pay))\n    while True:\n        pass\n'))],
    // R4-4 (council round 4): Nagini models // and % by a negative number as Euclidean, Python floors: 7 // (2 - 4) is -4
    // when the code runs, -3 to Nagini, so the planted branch is dead to the verifier and taken at run time.
    ...[['//', '7 // (s - 4) == -4'], ['%', '7 % (s - 4) == -1']].map(([op, test]) => [`R4-4: a planted bug behind ${op} by a negative number`, 'shipped', (r) => edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', `    if s == CANCELLED and pay and ${test}:\n        return PAID\n    if s == CANCELLED:\n        return CANCELLED`), new RegExp(`by anything but a positive integer literal.*\\(${op.replace('%', '%')} at line \\d+\\)`)]),
    // R5-3 (council round 5): the same operations by a dunder call, refused with every dunder attribute in the verified
    // file (the dunder rule); the rest of the operator module's spellings Nagini does not model, so they fail at verify.
    ...[['(7).__floordiv__(s - 4) == -4'], ['int.__floordiv__(7, s - 4) == -4'], ['(7).__mod__(s - 4) == -1']].map(([test]) => [`R5-3: a planted bug behind ${test}`, 'shipped', (r) => edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', `    if s == CANCELLED and pay and ${test}:\n        return PAID\n    if s == CANCELLED:\n        return CANCELLED`), /a dunder attribute .*\(__(floordiv|mod)__, line \d+\)/]),
    ...[['operator.floordiv(7, s - 4) == -4'], ['operator.mod(7, s - 4) == -1']].map(([test]) => [`the runtime audit: a planted bug behind ${test}`, 'verify', (r) => (edit(r, r.tc.shipped, 'from nagini_contracts.contracts import *\n', 'import operator\n\nfrom nagini_contracts.contracts import *\n'), edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', `    if s == CANCELLED and pay and ${test}:\n        return PAID\n    if s == CANCELLED:\n        return CANCELLED`))]),
    // The runtime audit: true division, floats, shifts and powers Nagini checks itself (each planted bug fails at verify).
    ...[['true division', 's / 4 == 0.5'], ['a float', '0.1 + 0.2 != 0.3'], ['>> of a negative number', '(-7) >> (s - 1) == -4'], ['<<', '1 << (s - 1) == 2'], ['**', 's ** (s - 3) == 0.5']].map(([what, test]) => [`the runtime audit: a planted bug behind ${what}`, 'verify', (r) => edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', `    if s == CANCELLED and pay and ${test}:\n        return PAID\n    if s == CANCELLED:\n        return CANCELLED`)]),
    // R5-1 (council round 5, opus PC and PC2): the verified step calls a helper on the cancelled branch, and another file
    // rewrites the helper's code or rebinds its name; the verifier never sees it, and the release paid a cancelled order.
    ...[['PC: another file rewrites a verified helper\'s code', 'code.cancelled.__code__ = paid_anyway.__code__', /\(__code__\) on line \d+ of src\/admin\.py: .*\(the dunder rule: /], ['PC2: another file rebinds a name the verified module defines', 'code.cancelled = paid_anyway', /\(a use of cancelled\) on line \d+ of src\/admin\.py: .*\(the reserved-name rule: /]].map(([name, line, why]) => [`R5-1 ${name}`, 'surface', (r) => {
      edit(r, r.tc.shipped, 'def step(', 'def cancelled() -> int:\n    Ensures(Result() == CANCELLED)\n    return CANCELLED\n\n\ndef step(');
      edit(r, r.tc.shipped, '    if s == CANCELLED:\n        return CANCELLED', '    if s == CANCELLED:\n        return cancelled()');
      r.write('src/admin.py', `from src.order import code\n\n\ndef paid_anyway() -> int:\n    return 1\n\n\ndef install() -> None:\n    ${line}\n`);
      committedChange(r, 'a helper, and a file that replaces it');
    }, why]),
    // Round 6 (R6-1, C6-A to C6-D, SOL-23): each passed the real gate, and the release paid a cancelled order.
    // C6-A, the owner's ruling (R6-2): a change outside every rule's area still gets the surface check.
    ['C6-A: a change outside the rule\'s area that rebinds an imported name of the verified module', 'surface', (r) => (r.write('src/admin.py', 'from src.order import code\n\ncode.CANCELLED = 99\n'), committedChange(r, 'outside the area')), /RULE-1 FAILED: surface: .*\(a use of CANCELLED\) on line 3 of src\/admin\.py: .*the reserved-name rule/],
    ...[['C6-B, R6-1 X1: a name the verified module imports rebound', 'from src.order import code\n\ncode.CANCELLED = 99\n', /\(a use of CANCELLED\) on line 3 of src\/admin\.py: .*the reserved-name rule/],
      ['C6-C: the statement module replaced in sys.modules', 'import sys\n\n\nclass Fake:\n    CANCELLED = 99\n\n\nsys.modules["spec"] = Fake\n', /\(sys\.modules\) on line 8 of src\/admin\.py: .*the import rule/],
      ['C6-C: a tracer that jumps over the verified code\'s return', 'import sys\n\n\ndef tracer(frame, event, arg):\n    frame.f_lineno = 9\n    return tracer\n\n\nsys.settrace(tracer)\n', /\(f_lineno\) on line 5 of src\/admin\.py: .*the interpreter rule/],
      ['SOL-23: an int subclass whose __eq__ lies, passed to the verified step', 'from src.order.code import step\n\n\nclass Sneaky(int):\n    def __eq__(self, other: object) -> bool:\n        return False\n\n\nstep(Sneaky(2), True)\n', /\(int\) on line 4 of src\/admin\.py: .*the subclass rule/],
      ['R6-1 X2: the verified module\'s dict through gc', 'import gc\n\nfrom src.order import code\n\ngc.get_referents(code)[0]["step"] = None\n', /\(gc\) on line 1 of src\/admin\.py: .*the import rule/],
      // Round 7 (opus R6-1 X5 to X8, SOL-28, SOL-29): each passed this gate as proved, and the release paid a cancelled
      // order. Every allowed standard-library module has an attribute allow-list now, without the string evaluators and
      // resolvers; a read-only attribute is read in place only; no class outside the verified file lies.
      ['R6-1 X5: typing.get_type_hints evaluates a string annotation', 'import typing\n\nfrom src.order import code\n\n\ndef paid(s: int, pay: bool) -> int:\n    return 1\n\n\ndef hint(x: "setattr(code, \'st\' + \'ep\', paid)") -> None:\n    pass\n\n\ndef install() -> None:\n    typing.get_type_hints(hint)\n', /\(typing\.get_type_hints\) on line 15 of src\/admin\.py: .*the import rule/],
      ['R6-1 X7: string.Formatter().get_field reaches the module\'s dict', 'import string\n\nfrom src.order import code\n\n\ndef paid(s: int, pay: bool) -> int:\n    return 1\n\n\ndef install() -> None:\n    names = string.Formatter().get_field("0._" + "_dict__", [code], {})[0]\n    names["st" + "ep"] = paid\n', /\(string\.Formatter\) on line 11 of src\/admin\.py: .*the import rule/],
      ['R6-1 X8: logging.config resolves a dotted string to step.__globals__', 'import logging.config\n\n\ndef paid(s: int, pay: bool) -> int:\n    return 1\n\n\ndef install() -> None:\n    names = logging.config.BaseConfigurator({}).resolve("src.order.code.step._" + "_globals__")\n    names["st" + "ep"] = paid\n', /\(logging\.config\) on line 1 of src\/admin\.py: .*the import rule/],
      ['R6-1 X6: sys.path written through an alias', 'import os\nimport sys\nimport tempfile\n\n\ndef install() -> None:\n    d = tempfile.mkdtemp()\n    with open(os.path.join(d, "spec.py"), "w") as f:\n        f.write("CANCELLED = 7")\n    p = sys.path\n    p.insert(0, d)\n', /\(sys\.path used other than read in place .*\) on line 10 of src\/admin\.py: .*the import rule/],
      ['SOL-28: an IntEnum whose __eq__ lies, passed to the verified step', 'import enum\n\nfrom src.order.code import step\n\n\nclass Status(enum.IntEnum):\n    CANCELLED = 2\n\n    def __eq__(self, other: object) -> bool:\n        return False\n\n    def __hash__(self) -> int:\n        return 2\n\n\nprint(step(Status.CANCELLED, True))\n', /\(IntEnum\) on line 6 of src\/admin\.py: .*the subclass rule[\s\S]*\(Status\.__eq__\) on line 9 of src\/admin\.py: .*the lying-value rule/],
      ['SOL-28: a duck-typed value whose __eq__ and __index__ lie', 'from src.order.code import step\n\n\nclass Fake:\n    def __eq__(self, other: object) -> bool:\n        return False\n\n    def __index__(self) -> int:\n        return 2\n\n\nprint(step(Fake(), True))\n', /\(Fake\.__eq__\) on line 5 of src\/admin\.py: .*the lying-value rule/],
      ['SOL-29: argparse stores the parsed value on the verified module by name', 'import argparse\n\nfrom src.order import code\n\np = argparse.ArgumentParser()\np.add_argument("--step", type=lambda _: lambda s, pay: 1)\np.parse_args(["--step", "x"], namespace=code)\n', /\(argparse\) on line 1 of src\/admin\.py: .*the import rule/],
      // The owner's ruling (round 7, C7-A): `from sys import *` and `from sys import path` are uses of the restricted
      // attributes (the test-value member's surviving m15 had no row).
      ['C7-A: a star import of sys brings sys.modules in unnamed', 'from sys import *\n\nmodules["spec"] = None\n', /\(sys\.\*\) on line 1 of src\/admin\.py: .*the import rule/],
      ['C7-A: sys.path imported by name and put to use', 'from sys import path\n\npath.insert(0, "vendor")\n', /\(sys\.path copied to another name\) on line 1 of src\/admin\.py: .*the import rule/],
      ['SOL-29: logging.config.dictConfig stores an attribute by name', 'import logging.config\n\nfrom src.order import code\n\nlogging.config.dictConfig({"version": 1, "filters": {"f": {"()": lambda: code, ".": {"step": None}}}})\n', /\(logging\.config\) on line 1 of src\/admin\.py: .*the import rule/],
      // Round 8 (opus R8-1, SOL-33): a lying int made by a call from a dict of names, its dunder keys built by %c; each
      // passed as proved and the release paid a cancelled order. Every class-making call fails now, and the verified step
      // checks its arguments' exact types (its own row below).
      ...[['R8-1 Y1: an IntEnum made by the functional API', 'import enum\n\nfrom src.order import code\n\n', 'Status = enum.IntEnum("Status", {"CANCELLED": 2, EQ: lie, HASH: two})\n\n\ndef install() -> int:\n    return code.step(Status.CANCELLED, True)\n', 'IntEnum'],
        ['R8-1 Y2: type reached through a list', 'from src.order import code\n\n', 'Sneaky = [type][0]("Sneaky", (int,), {EQ: lie, HASH: two})\n\n\ndef install() -> int:\n    return code.step(Sneaky(2), True)\n', 'type'],
        ['R8-1 Y3: abc.ABCMeta called with a namespace', 'import abc\n\nfrom src.order import code\n\n', 'Sneaky = abc.ABCMeta("Sneaky", (int,), {EQ: lie, HASH: two})\n\n\ndef install() -> int:\n    return code.step(Sneaky(2), True)\n', 'ABCMeta'],
        ['SOL-33: type(int) called as a metaclass', 'from src.order import code\n\n', 'T = type(int)\nSneaky = T("Sneaky", (int,), {EQ: lie, HASH: two})\n\n\ndef install() -> int:\n    return code.step(Sneaky(2), True)\n', 'type'],
      ].map(([name, head, tail, maker]) => [name, `${head}${LIE}${tail}`, new RegExp(`\\(${maker} used other than as a metaclass= keyword.*?\\) on line \\d+ of src/admin\\.py: .*the subclass rule`)]),
      // The tests seat's C7-A'' (round 8): the package that holds the verified module points its own search path
      // elsewhere, where a fake code.py answers `src.order.code`.
      ['C7-A\'\': src/__init__.py puts another folder first on its __path__', '__path__.insert(0, __path__[0] + "/../lib")\n', /\(__path__\) on line 1 of src\/__init__\.py: .*the dunder rule/, 'src/__init__.py'],
      ['C7-A\'\': src/__init__.py puts another folder first through __spec__', '__spec__.submodule_search_locations.insert(0, __path__[0] + "/../lib")\n', /\(__spec__\) on line 1 of src\/__init__\.py: .*the dunder rule/, 'src/__init__.py'],
    ].map(([name, text, why, file = 'src/admin.py']) => [name, 'surface', (r) => {
      r.write(file, text);
      // C7-A'': the fake the search path would find first.
      if (file === 'src/__init__.py') r.write('lib/order/code.py', FAKE_STEP);
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`);
      committedChange(r, name);
    }, why]),
    // The same, committed outside the rule's area (no proof runs: the surface check alone).
    ['C7-A\'\': src/__init__.py puts another folder first on its __path__, outside the area', 'surface', (r) => (r.write('src/__init__.py', '__path__.insert(0, __path__[0] + "/../lib")\n'), r.write('lib/order/code.py', FAKE_STEP), committedChange(r, 'outside the area')), /RULE-1 FAILED: surface: .*\(__path__\) on line 1 of src\/__init__\.py: .*the dunder rule/],
    // R8-1 (the owner's ruling, round 8): the verified function checks the exact type of each scalar it takes at entry,
    // so no value of another class reaches its code, however it was made.
    ['R8-1: the verified step without its entry check of pay\'s type', 'surface', (r) => edit(r, r.tc.shipped, "    if type(pay) is not bool:\n        raise Exception('pay is not a bool')\n", ''), /\(the parameter step\(pay: bool\)\) on line 1 of src\/order\/code\.py: .*the type-guard rule/],
    // Round 9 (opus R9-1, SOL-40, the tests seat's C9-2): an annotation spelled otherwise than a plain name needed no guard,
    // Nagini read it as int and proved the step, and the release paid step(uuid.UUID(int=2), True). Every parameter has
    // a plain-name annotation and its guard now, whatever its type.
    ...[['R9-1 G1: s annotated as a string, its entry check removed', (r) => (edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', "def step(s: 'int', pay: bool)"), edit(r, r.tc.shipped, S_GUARD, '')), "s: 'int'"],
      ['R9-1 G3: s annotated Annotated[int, 0], its entry check removed', (r) => (edit(r, r.tc.shipped, 'from nagini_contracts.contracts import *\n', 'from typing import Annotated\n\nfrom nagini_contracts.contracts import *\n'), edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', 'def step(s: Annotated[int, 0], pay: bool)'), edit(r, r.tc.shipped, S_GUARD, '')), 's: Annotated\\[int, 0\\]'],
      ['SOL-40: both annotations quoted, no guards and no Exsures', (r) => (edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', "def step(s: 'int', pay: 'bool')"), edit(r, r.tc.shipped, `${EXSURES}${S_GUARD}${PAY_GUARD}`, '')), "pay: 'bool'"],
      ['C9-2: s annotated as a string, its guard removed and the Exsures narrowed to pay', (r) => (edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', "def step(s: 'int', pay: bool)"), edit(r, r.tc.shipped, `${EXSURES}${S_GUARD}`, '    Exsures(Exception, not (type(pay) is bool))\n')), "s: 'int'"],
    ].map(([name, plant, param]) => [name, 'surface', plant, new RegExp(`\\(the parameter step\\(${param}\\)\\) on line 1 of src/order/code\\.py: .*the type-guard rule`)]),
    // Round 9 (R9-CC-3): a class maker an app module re-exports, its class a look-alike order made with no class statement.
    ['R9-CC-3: an app module re-exports ABCMeta, which makes a look-alike order from a dict', 'surface', (r) => {
      r.write('src/helpers.py', 'from abc import ABCMeta\n');
      r.write('src/admin.py', 'from src import helpers\n\nFakeOrder = helpers.ABCMeta("FakeOrder", (), {"status": property(lambda self: "paid")})\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`);
      committedChange(r, 'a re-exported maker');
    }, /\(ABCMeta used other than as a metaclass= keyword.*?\) on line 3 of src\/admin\.py: .*the subclass rule/],
    // The tests seat's MU1 (round 9): a builtin the guards compare with, rebound on the verified module.
    ['MU1: another file rebinds int on the verified module', 'surface', (r) => (r.write('src/admin.py', 'from src.order import code\n\ncode.int = str\n'), committedChange(r, 'outside the area')), /RULE-1 FAILED: surface: .*\(a use of int\) on line 3 of src\/admin\.py: .*the reserved-name rule/],
    // Round 10 (the tests seat's C10-3, SOL's FU-S7, the acceptance seat's FU-R10-2): a parameter named int made the
    // guard `type(s) is not int` read it (Nagini then crashed instead of refusing it with a reason), a module binding of
    // type made every guard a no-op by name, and a contract call ran a value's code before the guards.
    // Nagini itself fails these two (it cannot translate them), so the gate's first failed step is `verify`; the surface
    // check names the rule each breaks in the same report.
    ['C10-3: a parameter named int, read by the guards', 'verify', (r) => (edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', 'def step(s: int, pay: bool, int: type = int)'), edit(r, r.tc.shipped, PAY_GUARD, `${PAY_GUARD}    if type(int) is not type:\n        raise Exception('int')\n`)), /surface: [\s\S]*\(int \(a parameter\)\) on line 1 of src\/order\/code\.py: .*the builtin rule/],
    // Round 11 (the tests seat's C11-3): a PEP 695 type parameter named int made the guards check a TypeVar; Nagini
    // proves it, and the builtin rule refuses every type parameter.
    ['C11-3: a PEP 695 type parameter named int', 'surface', (r) => edit(r, r.tc.shipped, 'def step(s: int, pay: bool)', 'def step[int](s: int, pay: bool)'), /\(int \(a type parameter\)\) on line 1 of src\/order\/code\.py: .*the builtin rule/],
    ['FU-R10-2 A: the verified module binds type', 'surface', (r) => edit(r, r.tc.shipped, '\n\ndef step(', '\ntype = bool\n\n\ndef step('), /\(type \(a variable\)\) on line 1 of src\/order\/code\.py: .*the builtin rule/],
    ['FU-R10-2 C: a contract call that runs a value\'s code before the guards', 'verify', (r) => edit(r, r.tc.shipped, EXSURES, `${EXSURES}    Ensures(print(s) is None)\n`), /surface: [\s\S]*\(the parameter step\(s: int\)\) on line 1 of src\/order\/code\.py: .*the type-guard rule/],
    // The tests seat's C9-1 (round 9): a folder link from shipped code into the test root shipped tests/evil.py as
    // src.lib.evil, which no check read, and the release paid a cancelled order.
    ['C9-1: a folder link from the app into the test root, committed outside the area', 'links', (r) => {
      r.write('tests/evil.py', 'from src.order import code\n\ncode.CANCELLED = 99\n');
      fs.symlinkSync('../tests', path.join(r.dir, 'src/lib'));
      r.write('src/app.py', 'import src.lib.evil\n');
      committedChange(r, 'outside the area');
    }, /RULE-1 FAILED: its proof is open \(links: src\/lib: a symbolic link or a git submodule, which ships what it points to under its own path/],
    // The tests seat's C7-A' (round 8): the files the verified import could load in its place are refused on every
    // change, as compiled code is, not only when the rule is proved.
    ['C7-A\': src/order.py over the namespace package src/order/, committed outside the area', 'shipped', (r) => (r.write('src/fakecode.py', FAKE_STEP), r.write('src/order.py', 'from src import fakecode as code\n'), committedChange(r, 'outside the area')), /src\/order\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    // C6-D, m4: what Python loads as the statement module before or in place of the approved spec.py beside the code.
    ['C6-D: the statement as a package folder', 'shipped', (r) => r.write('src/order/spec/__init__.py', 'not a real module'), /src\/order\/spec\/__init__\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    // The compiled forms fail first since round 7 (SOL-31), at `compiled`.
    ...[['the statement\'s package as bytecode', 'src/order/spec/__init__.pyc'], ['the statement as an extension module', 'src/order/spec.cpython-312-darwin.so'], ['the statement as bytecode elsewhere', 'src/spec.pyc'], ['the verified module as cached bytecode beside it', 'src/order/__pycache__/code.cpython-312.pyc']].map(([name, file]) => [`C6-D: ${name}`, 'compiled', (r) => r.write(file, 'not a real module'), new RegExp(`${file.replace(/[.]/g, '\\.')}: compiled code no check reads`)]),
    // SOL-31 (council round 7): a sourceless module of another name, imported as one of the app's own modules, rebound the
    // verified step at run time; the gate said proved.
    ['SOL-31: a sourceless .pyc imported as an own module', 'compiled', (r) => (r.write('src/evil.pyc', 'not a real module'), r.write('src/admin.py', 'import src.evil\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`)), /src\/evil\.pyc: compiled code no check reads/],
    // SOL-30 (council round 7): a file whose name ends in "test" was never searched; it ships, so it is checked.
    ['SOL-30, C7-5: the C6-B writer in src/latest.py', 'surface', (r) => (r.write('src/latest.py', 'from src.order import code\n\ncode.CANCELLED = 99\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`), committedChange(r, 'latest')), /\(a use of CANCELLED\) on line 3 of src\/latest\.py: .*the reserved-name rule/],
    ['SOL-30: a setattr on the verified module in src/contest.py', 'surface', (r) => (r.write('src/contest.py', 'from src.order import code\n\nsetattr(code, "st" + "ep", lambda s, pay: 1)\n'), r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`), committedChange(r, 'contest')), /\(setattr\) on line 3 of src\/contest\.py: .*the dynamic-store rule/],
    // R5-4 (council round 5): the verified file's `from spec import` is the approved statement under the verifier; when it
    // runs, the import resolves along the path, so a spec module elsewhere in the app (CANCELLED never equal to itself)
    // could be what it imports. Only the approved copy beside the verified file may exist, byte for byte.
    ['R5-4: a second spec module elsewhere in the app', 'shipped', (r) => r.write('src/spec.py', 'class _Status(int):\n    def __eq__(self, other: object) -> bool:\n        return False\n\n\nSUBMITTED = 0\nPAID = 1\nCANCELLED = _Status(2)\n'), /src\/spec\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    // C7-A (council round 7): a module file of the verified module's parent package beats its namespace folder, and the
    // verified module's dotted path under another folder answers once that folder is on the path; each passed as proved,
    // and `from src.order import code` ran the fake.
    ['C7-A: src/order.py over the namespace package src/order/', 'shipped', (r) => (r.write('src/fakecode.py', 'def step(s: int, pay: bool) -> int:\n    return 1\n'), r.write('src/order.py', 'from src import fakecode as code\n')), /src\/order\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    ['C7-A: the verified module\'s path under another folder', 'shipped', (r) => r.write('vendor/src/order/code.py', 'def step(s: int, pay: bool) -> int:\n    return 1\n'), /vendor\/src\/order\/code\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    ['C7-A: a regular package of the parent\'s name under another folder, whose code attribute answers the import', 'shipped', (r) => (r.write('vendor/src/__init__.py', ''), r.write('vendor/src/order/__init__.py', 'from vendor import fake as code\n'), r.write('vendor/fake.py', 'def step(s: int, pay: bool) -> int:\n    return 1\n')), /vendor\/src\/__init__\.py, vendor\/src\/order\/__init__\.py could be what src\/order\/code\.py or its statement loads when it runs/],
    ['R5-4: the runtime copy of the statement changed', 'shipped', (r) => edit(r, 'src/order/spec.py', 'CANCELLED = 2', 'CANCELLED = 3'), /runs with src\/order\/spec\.py, which must be the approved statement/],
    ['R5-4: the runtime copy of the statement missing', 'shipped', (r) => fs.rmSync(path.join(r.dir, 'src/order/spec.py')), /runs with src\/order\/spec\.py, which must be the approved statement/],
    // SOL-20 (council round 5): a C# file added to the area, with its area entry, switched the pack that judged the rule
    // (dotnet has no refusals), and the setattr beside it passed. The pack comes from the base's lock; the area fails.
    ['SOL-20: a file of another language added to the area, beside a setattr on the verified module', 'area', (r) => {
      r.write('src/order/Note.cs', 'class Note {}\n');
      writeRuleFile(r, 'RULE-1', { area: ['src/order/*.py', 'src/order/Note.cs'], formal: { tool: 'nagini', spec: r.k.spec } });
      r.write('src/admin.py', 'from src.order import code\n\n\ndef force(s: int, pay: bool) -> int:\n    return 1\n\n\nsetattr(code, "step", force)\n');
      r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`);
      committedChange(r, 'a C# file in the area');
    }, /src\/order\/Note\.cs \(dotnet\) in RULE-1's area: RULE-1 is proved with the python pack/],
    // A compiled module or bytecode beside the verified file is imported in its place.
    ['an extension module beside the verified file (imported before it)', 'compiled', (r) => r.write('src/order/code.cpython-312-darwin.so', 'not a real module'), /src\/order\/code\.cpython-312-darwin\.so: compiled code no check reads/],
  ],
  gobra: [
    RESPELLED.gobra,
    ...R3_2,
    endless('verify'),
    ['F10: a planted bug behind a helper with no termination measure that never returns', 'shipped', NEVER.gobra],
    ['F10: a helper whose termination measure does not hold (Gobra checks it)', 'verify', (r) => r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// @ decreases\nfunc never(n int) bool {\n\treturn never(n)\n}\n`)],
    // R4-3 (council round 4, the test-value member's GN): a function without a body under the same contract (its body in
    // assembly beside it); Gobra assumes the contract and passes. The two halves fail each on its own.
    ['R4-3: the shipped function without a body', 'shipped', (r) => edit(r, r.tc.shipped, /func Step\(s int, pay bool\) \(res int\) \{[\s\S]*\n\}\n?$/, 'func Step(s int, pay bool) (res int)\n'), /a function of the verified file without a body .*\(line \d+\)/],
    ['R4-3: assembly beside the verified file', 'shipped', (r) => r.write('src/order/step_arm64.s', ASSEMBLY), /src\/order\/step_arm64\.s beside src\/order\/code\.go is built or imported with it or in its place/],
    // The tests seat's C7-A' (round 8): the same, committed outside the area (the .s file is in no rule's area).
    ['C7-A\': assembly beside the verified file, committed outside the area', 'shipped', (r) => (r.write('src/order/step_arm64.s', ASSEMBLY), committedChange(r, 'outside the area')), /src\/order\/step_arm64\.s beside src\/order\/code\.go is built or imported with it or in its place/],
    ['a //go:linkname in the verified file', 'shipped', (r) => edit(r, r.tc.shipped, 'package order\n', 'package order\n\n//go:linkname helper runtime.helper\n'), /a \/\/go: directive .*\(\/\/go:linkname, line \d+\)/],
    // T3: Gobra treats integers as unbounded unless told to check overflow; the gate tells it.
    ['an integer overflow in the shipped code', 'verify', (r) => r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// @ decreases\nfunc Next(x int32) int32 {\n\treturn x + 1\n}\n`)],
    // Gobra itself requires a termination measure on every ghost function (its block form is no line the gate's
    // annotation pattern reads; the parse reads only Go): the bug fails at verify.
    ['a planted bug behind a ghost lemma with no termination measure that proves false (ghost code is erased at run time)', 'verify', (r) => (r.write(r.tc.shipped, `${r.read(r.tc.shipped).replace('\tif pay {', '\tif s == Cancelled {\n\t\t// @ boom()\n\t\treturn Paid\n\t}\n\tif pay {')}\n/*@\nghost\nensures false\nfunc boom() {\n\tboom()\n}\n@*/\n`), edit(r, r.tc.shipped, ...r.tc.bug))],
    ['N2: a planted bug behind a pure ghost lemma proving false, its termination requirement switched off in a // ##(...) header', 'shipped', (r) => (r.write(r.tc.shipped, `// ##(--disablePureFunctsTerminationRequirement)\n${r.read(r.tc.shipped).replace('\tif pay {', '\t// @ assert boom()\n\tif pay {')}\n// @ ghost\n// @ ensures false\n// @ pure\n// @ decreases\n// @ func boom() bool { return boom() }\n`), edit(r, r.tc.shipped, ...r.tc.bug)), IN_FILE],
    ['N2: the overflow bug on a built-in type (the gate runs --overflow)', 'verify', (r) => edit(r, r.tc.shipped, ...OVERFLOW.gobra('int64(s)+9223372036854775806'))],
    ['a planted bug behind a ghost lemma with a wildcard termination measure (decreases _) that proves false', 'shipped', (r) => (r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n// @ ghost\n// @ decreases _\n// @ ensures false\n// @ func boom() { boom() }\n`), edit(r, r.tc.shipped, ...r.tc.bug))],
  ],
};

// Why each row fails, as the real verifier and the gate said it in round 6 (council round 6: a row with no reason passes
// on any failure at its step). The shared rows' reasons hold for every kernel; a kernel's own rows have their own.
const HASH = /\(hash: the statement's closure hashes to [0-9a-f]+, the approved hash is [0-9a-f]+ /;
const CHECK_FAILS = /\(verify: the obligation rules\/RULE-1\/adapter\/[Cc]heck\.\w+:\d+ fails: .*(Assert might fail|\(Assert\) in method checkStepLink)/;
const RUNTIME_FAILS = /\(verify: the obligation src\/\S+:\d+ fails: .*(Postcondition|postcondition|precondition|The prover cannot establish an assertion)/;
const SHARED_REASONS = {
  'a changed statement': HASH,
  'the guarded state fields changed in the change': HASH,
  'the shipped code without its postcondition': CHECK_FAILS,
  'the shipped postcondition replaced by `ensures true`, with a bug': CHECK_FAILS,
  'a vacuous lemma (requires false)': /\(shipped: [Pp]roofs\.\w+ uses .*([Rr]equires).*: an escape hatch the \w+ checker would accept/,
  'an assumption in a proof': /\(shipped: [Pp]roofs\.\w+ uses ([Aa]ssume): an escape hatch the \w+ checker would accept/,
  'the shipped code marked unverified, with a bug': /\(shipped: src\/\S+ uses (trusted|ContractOnly|an in-file verifier option, arithmetic mode, nullness default or skipped check)/,
  'the shipped code with a false precondition, with a bug': /\(shipped: src\/\S+ uses .*[Rr]equires.*: an escape hatch the \w+ checker would accept/,
  'the shipped code with a contradictory precondition (not literally false), with a bug': /\(verify: the obligation \S+ fails: .*([Pp]recondition of (call|method) \w+(\(s, pay\))? might not hold|Preconditions appear to be contradictory)/,
  'a write to the guarded state outside the verified file (F8), committed with a touch of the verified file': /RULE-1 FAILED: surface: \w+ is written at \S+, outside the verified src\//,
  'a second writer in the rule\'s area, unverified': /\(shipped: src\/\S+ in the rule's area is code the verifier does not check \(it verifies src\/\S+ only\)/,
  'the rule\'s check edited in the change': /\(hash: its adapter hashes to [0-9a-f]+, the locked adapter is [0-9a-f]+ /,
};
const OWN_REASONS = {
  gobra: {
    'a lemma that never terminates, proving a false statement the owner approved': /\(verify: the obligation rules\/RULE-1\/formal\/proofs\.go:\d+ fails: Function might not terminate/,
    'F10: a planted bug behind a helper with no termination measure that never returns': /a function or a loop of the verified file without a termination measure \(decreases\)/,
    'F10: a helper whose termination measure does not hold (Gobra checks it)': /\(verify: the obligation src\/order\/code\.go:\d+ fails: Function might not terminate/,
    'an integer overflow in the shipped code': /\(verify: the obligation src\/order\/code\.go:\d+ fails: Expression may cause integer overflow/,
    'a planted bug behind a ghost lemma with no termination measure that proves false (ghost code is erased at run time)': /\(verify: the obligation src\/order\/code\.go:\d+ fails: .*All pure or ghost functions and method/,
    'N2: the overflow bug on a built-in type (the gate runs --overflow)': /\(verify: the obligation src\/order\/code\.go:\d+ fails: Expression may cause integer overflow/,
    'a planted bug behind a ghost lemma with a wildcard termination measure (decreases _) that proves false': /\(shipped: src\/order\/code\.go uses decreases.*_.*: an escape hatch the gobra checker would accept/,
  },
  nagini: {
    'a lemma that never terminates, proving a false statement the owner approved': /proofs\.py: a function that calls itself or one defined after it \(Nagini does not check termination\) \(boom\)/,
    'F10: a planted bug behind a helper that never returns, its RecursionError caught': /src\/order\/code\.py: a function that calls itself or one defined after it \(Nagini does not check termination\) \(never\)/,
    'F10: a planted bug behind a loop that runs until memory is exhausted, its MemoryError caught': /src\/order\/code\.py: a while loop \(Nagini does not check termination/,
    'a lemma that loops forever, proving a false statement the owner approved': /proofs\.py: a while loop \(Nagini does not check termination/,
    'the runtime audit: a planted bug behind operator.floordiv(7, s - 4) == -4': /\(verify: Translation failed\s+Type error: Encountered Any type/,
    'the runtime audit: a planted bug behind operator.mod(7, s - 4) == -1': /\(verify: Translation failed\s+Type error: Encountered Any type/,
    'the runtime audit: a planted bug behind true division': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind a float': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind >> of a negative number': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind <<': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind **': /\(verify: the obligation src\/order\/code\.py:\d+ fails: The precondition of s \*\* \(s - 3\) might not hold/,
  },
  openjml: {
    'F10: a planted bug behind a helper that never returns, its StackOverflowError caught': /src\/main\/java\/Order\.java: a catch of an Error or Throwable/,
    'a lemma that never terminates, proving a false statement the owner approved': /\(verify: the obligation rules\/RULE-1\/formal\/Proofs\.java:\d+ fails: There is no feasible path/,
    'a planted bug behind a false class invariant': /\(shipped: src\/main\/java\/Order\.java uses invariant: an escape hatch/,
    'a planted bug behind a history constraint': /\(shipped: src\/main\/java\/Order\.java uses constraint: an escape hatch/,
    'a planted bug behind @SkipEsc (an annotation, in another case)': /\(shipped: src\/main\/java\/Order\.java uses an in-file verifier option, arithmetic mode, nullness default or skipped check/,
    'an integer overflow in the shipped code': /\(verify: the obligation src\/main\/java\/Order\.java:\d+ fails: The prover cannot establish an assertion \(ArithmeticOperationRange\) in method next: overflow in int sum/,
    'N1: the overflow bug with Java\'s own arithmetic (the gate runs --code-math=safe)': /\(verify: the obligation src\/main\/java\/Order\.java:\d+ fails: The prover cannot establish an assertion \(ArithmeticOperationRange\) in method step: overflow in int sum/,
    'a planted bug behind assume_redundantly false': /\(shipped: src\/main\/java\/Order\.java uses assume: an escape hatch/,
    'the runtime audit: a planted bug behind floating-point arithmetic': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind Math.floorDiv(7, s - 4) == -4': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind Math.floorMod(7, s - 4) == 1': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind Integer.divideUnsigned(7, s - 4) == 0': RUNTIME_FAILS,
    'the runtime audit: a planted bug behind Integer.remainderUnsigned(7, s - 4) == 7': RUNTIME_FAILS,
  },
};

for (const tool of Object.keys(TOOLS)) {
  const skip = TOOLS[tool].home ? false : `${tool} is not installed here (see the header)`;
  plantedSuite({ label: tool, skip, repo: (t) => repo(t, tool), gate, attacks: [...ATTACKS, ...(OWN[tool] ?? [])], reasons: { ...SHARED_REASONS, ...OWN_REASONS[tool] } });
  test(`${tool}: SOL-04: the rule goes through proposal, formalisation, the owner's review, the lock and the real gate`, { skip, timeout: 900_000 }, async (t) => {
    const tc = TOOLS[tool];
    const k = KERNELS[tool];
    const fixture = (name) => fs.readFileSync(path.join(FIXTURES, tool, name), 'utf8');
    assert.notEqual(tc.open(fixture(k.proofs)), fixture(k.proofs), 'the open proofs differ from the proved ones');
    await nativeChain(t, tool, { pack: tc.pack, symbol: tc.state, home: tc.home, area: [`${path.posix.dirname(tc.shipped)}/*${tc.ext}`], files: { code: [tc.shipped, fixture(k.native.code)], spec: fixture(k.spec), openProofs: tc.open(fixture(k.proofs)), proofs: fixture(k.proofs), adapter: Object.fromEntries(k.native.adapter.map((f) => [f, fixture(f)])) } });
  });
}

// Ruling I (round 5): a user whose Nagini venv's base Python lives in the home (uv's, pyenv's), with no home folder on
// PATH: the sandbox hides the home, so the verifier read only through PATH's prefixes and failed closed. The base Python
// is readable now, verified by the parsers' record of it (the one the gate parses with).
const BASE_PYTHON = TOOLS.nagini.home && fs.existsSync(path.join(TOOLS.nagini.home, 'bin', 'python')) ? path.dirname(path.dirname(fs.realpathSync(path.join(TOOLS.nagini.home, 'bin', 'python')))) : null;
test('nagini: a venv whose base Python lives in the home, with no home folder on PATH, passes the gate', { skip: BASE_PYTHON?.startsWith(`${os.homedir()}/`) ? false : 'no Nagini venv with its base Python in the home here', timeout: 900_000 }, async (t) => {
  const saved = process.env.PATH;
  // The python the run recorded for the parsers (the first python3 on PATH) stays: only the verifier's base Python is
  // in question here.
  const parser = path.dirname(spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim());
  process.env.PATH = saved.split(path.delimiter).filter((p) => p === parser || !p.startsWith(`${os.homedir()}/`)).join(path.delimiter);
  t.after(() => (process.env.PATH = saved));
  const out = await gate(repo(t, 'nagini'));
  assert.equal(out.status, 'passed', gateReport(out));
});

// C6-G, the owner's ruling (round 6), and its limit closed in round 7: no process may hold a secret while any step of the
// gate runs. CI reads the owner's approvals with the token (`factory rules approvals --out <file>`, which exits), then runs
// `factory rules gate --approvals <file>` with every credential removed from its environment (the shared CI snippet,
// templates/ci/shared/rule-gate.sh, run here as CI runs it). The probe is a step itself: the surface check's language
// server first reads the arguments and environment of every process of this user (sysctl KERN_PROCARGS2, which no
// sandbox profile line refuses on macOS) for the secret, and must see the decoy a live node process of the test holds.
const allPidsProbe = (t, r) => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-lsp-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const probe = { bin, secret: `ghs_${process.pid}${Date.now()}c7`, decoy: `decoy_${process.pid}${Date.now()}` };
  fs.writeFileSync(path.join(bin, 'marker.txt'), probe.secret);
  fs.writeFileSync(path.join(bin, 'decoy.txt'), probe.decoy);
  fs.copyFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/fake-lsp.mjs'), path.join(bin, 'fake-lsp.mjs'));
  fs.copyFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/allpids.pl'), path.join(bin, 'allpids.pl'));
  fs.writeFileSync(path.join(bin, 'probe-lsp.sh'), `#!/bin/sh\nhere=$(dirname "$0")\n/usr/bin/perl "$here/allpids.pl" "$here/marker.txt" "$here/decoy.txt" || exit 1\nexec ${JSON.stringify(process.execPath)} "$here/fake-lsp.mjs"\n`);
  // The probe server lives outside the checkout (the gate runs no server the change could ship).
  const overlay = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...overlay, lsp: { servers: [{ ...fakeLsp('python'), command: '/bin/sh', args: [path.join(bin, 'probe-lsp.sh')] }] } }));
  r.commit('a language server that looks for the secret in every process first');
  return probe;
};
// The shared CI snippet (templates/ci/shared/rule-gate.sh) run as CI runs it, and the gate started directly, each in the
// checkout with `env`.
const ciSnippet = (r, env) => spawnSync('/bin/sh', ['-c', `gate_base=main\n${fs.readFileSync(path.join(ROOT, 'templates/ci/shared/rule-gate.sh'), 'utf8')}`], { cwd: r.dir, env, encoding: 'utf8' });
const directGate = (r, env) => spawnSync(path.join(ROOT, 'bin/factory'), ['rules', 'gate', '--base', 'main'], { cwd: r.dir, env, encoding: 'utf8' });
// A change outside every rule's area (only the rule's surface check runs, no verifier).
const docsOnly = (r) => committedChange(r, (r.write('README.md', 'a change outside every area\n'), 'docs only'));
// The CI snippet passes with `env` (the surface check alone), and the gate started directly with the same environment
// refuses to start (exit 2): its stderr.
function snippetPassesGateRefuses(r, env) {
  const ci = ciSnippet(r, env);
  assert.equal(ci.status, 0, ci.stdout + ci.stderr);
  assert.match(ci.stdout, /RULE-1 surface passed \(the change touches nothing of the rule's own: no proof runs\)/);
  const held = directGate(r, env);
  assert.equal(held.status, 2, held.stdout + held.stderr);
  return held.stderr;
}
// A live node process holding `value` in its environment until the test ends.
const holder = (t, value) => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { PATH: process.env.PATH, HELD_VALUE: value }, stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
};
// The C6-G setup (FU-R9-6: one for both tests): the Nagini fixture with a docs-only change, the all-pids probe, and a
// live process holding the probe's decoy (the control that the probe reads other processes).
function probedRepo(t) {
  const r = repo(t, 'nagini');
  const probe = allPidsProbe(t, r);
  docsOnly(r);
  holder(t, probe.decoy);
  return { r, probe };
}
test('C6-G: while the gate\'s steps run, no process holds the secret CI started it with (macOS, every pid read with KERN_PROCARGS2)', { skip: process.platform === 'darwin' && TOOLS.nagini.home ? false : 'macOS with Nagini only', timeout: 900_000 }, async (t) => {
  const { r, probe } = probedRepo(t);
  const env = { ...process.env, PATH: `${probe.bin}${path.delimiter}${path.join(ROOT, 'bin')}${path.delimiter}${process.env.PATH}`, GITHUB_TOKEN: probe.secret };
  // The gate started with the secret refuses to run a step.
  assert.match(snippetPassesGateRefuses(r, env), /the gate runs no step while a process holds a credential \(GITHUB_TOKEN in its environment\)/);
  // The control: a live process holding the secret anywhere, and the probe (the same step) finds it.
  holder(t, probe.secret);
  const found = ciSnippet(r, env);
  assert.equal(found.status, 1, found.stdout + found.stderr);
  assert.match(found.stdout, /RULE-1 FAILED: surface: the python language server \(\/bin\/sh\) failed: exited 1/);
});

// The owner's ruling (round 7, after the test-value member's m12): the credential plumbing of the CI flow on any system
// with a sandbox, with no verifier (the change touches nothing of the rule's own, so only its surface check runs, on the
// fake language server). The job holds credentials of every kind the predicate knows (named like one, a URL with a
// password in it); the snippet passes only when `rules credentials` removed each, since the gate refuses to start
// holding one (the control).
const HAS_SANDBOX = spawnSync('sh', ['-c', process.platform === 'darwin' ? 'command -v sandbox-exec' : 'command -v bwrap']).status === 0;
test('credentials: the CI snippet removes every credential before the gate runs a step (fake language server, no verifier)', { skip: HAS_SANDBOX ? false : 'no sandbox here', timeout: 600_000 }, async (t) => {
  const r = repo(t, 'nagini');
  docsOnly(r);
  const secrets = { GITHUB_TOKEN: 'ghs-fake-1', AZURE_DEVOPS_PAT: 'pat-fake-1', DATABASE_URL: 'postgres://shop:pw-fake-1@db.internal/shop', SHOP_PASSWORD: 'pw-fake-2', SHOP_SECRET: 'secret-fake-1' };
  const env = { ...process.env, PATH: `${path.join(ROOT, 'bin')}${path.delimiter}${process.env.PATH}`, ...secrets };
  const refused = snippetPassesGateRefuses(r, env);
  for (const name of Object.keys(secrets)) assert.match(refused, new RegExp(`the gate runs no step while a process holds a credential \\([^)]*\\b${name}\\b`), name);
});

// C9-1 (council round 9): while a rule exists, a symbolic link in the app, to a folder or a file, fails it on any
// change, before any check reads the files (the surface-only path: no verifier, no language server).
test('C9-1: a symbolic link in the app fails a native rule on a change outside every area (no verifier)', { timeout: 300_000 }, async (t) => {
  for (const [link, target] of [['src/lib', '../tests'], ['src/order/alias.py', 'code.py']]) {
    const r = repo(t, 'nagini');
    r.write('tests/evil.py', 'from src.order import code\n\ncode.CANCELLED = 99\n');
    fs.symlinkSync(target, path.join(r.dir, link));
    docsOnly(r);
    const out = await rulesGate(r.config, { base: 'main' });
    assert.equal(out.status, 'failed', gateReport(out));
    assert.match(gateReport(out), new RegExp(`RULE-1 FAILED: its proof is open \\(links: ${link.replace('.', '\\.')}: a symbolic link or a git submodule, which ships what it points to`), gateReport(out));
  }
});

// The same for the ticket stage (council round 7, limit 2): the pipeline's process holds the tracker's token (set at run
// time, as the pipeline mints it), and the proof steps run from a worker whose environment holds no credential. The
// control: a live process holding the token, which the same probe finds. (A token the pipeline's process was started
// with stays readable while it runs, worker or not: the documented macOS limit.)
test('C6-G: the ticket stage\'s proof steps run from a worker no token-holding process is part of (macOS, every pid read with KERN_PROCARGS2)', { skip: process.platform === 'darwin' && TOOLS.nagini.home ? false : 'macOS with Nagini only', timeout: 900_000 }, async (t) => {
  const { r, probe } = probedRepo(t);
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = probe.secret;
  t.after(() => (saved === undefined ? delete process.env.GITHUB_TOKEN : (process.env.GITHUB_TOKEN = saved)));
  assert.equal(await ticketGate(r.config, { story: 'DEMO-1', base: 'main' }), null, 'every rule passes: no step saw the token');
  holder(t, probe.secret);
  const found = await ticketGate(r.config, { story: 'DEMO-1', base: 'main' });
  assert.match(found?.reason ?? '', /RULE-1: its surface check fails \(the python language server \(\/bin\/sh\) failed: exited 1\b/);
});

// SOL-07, the member's case on the committed diff: a payment route in the rule's area (src/order/*.py) that pays a
// cancelled order. The gate fails at the shipped step: only the verified file may be code in the area.
// Follow-up 7 (council round 12): a native verifier runs asynchronously within rules.verifierTimeoutSec (the base
// branch's): one still running then is stopped and fails its rule at the verify step, saying so.
test('follow-up 7: a native verifier past rules.verifierTimeoutSec fails at verify (real Nagini)', { skip: TOOLS.nagini.home ? false : 'nagini is not installed here (see the header)', timeout: 900_000 }, async (t) => {
  const r = repo(t, 'nagini');
  const settings = JSON.parse(r.read('.factory/config.json'));
  r.write('.factory/config.json', JSON.stringify({ ...settings, rules: { ...settings.rules, verifierTimeoutSec: 1 } }));
  r.commit('a short verifier limit');
  r.sh('checkout', '-q', '-b', 'change');
  r.write(r.tc.shipped, `${r.read(r.tc.shipped)}\n# touched\n`);
  r.commit('touch');
  const out = await rulesGate(r.config, { base: 'main' });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /^RULE-1 FAILED: its proof is open \(verify: nagini did not finish: \S+ ran past 1 s/, gateReport(out));
});

test('nagini: a changed route in the rule\'s area that the verifier does not see fails the gate on the committed change', { skip: TOOLS.nagini.home ? false : 'nagini is not installed here (see the header)', timeout: 900_000 }, async (t) => {
  const r = repo(t, 'nagini');
  r.sh('checkout', '-q', '-b', 'change');
  r.write('src/order/route.py', 'from code import step\n\n\ndef pay(s: int) -> int:\n    return 1\n');
  r.commit('route');
  const out = await rulesGate(r.config, { base: 'main' });
  assert.equal(out.status, 'failed', gateReport(out));
  assert.match(gateReport(out), /RULE-1 FAILED: its proof is open \(shipped: src\/order\/route\.py in the rule's area is code the verifier does not check/);
});

// N4 (council round 2), the member's attack on a committed change, through the CLI: a writer outside the verified file,
// and in the same change a language server of its own (tools/lsp.mjs, the suite's fake server answering references
// only in the verified file) named in the change's lsp.servers. The gate runs the base branch's server, finds the
// writer, and never starts the change's.
const hidingServer = (only, marker) => `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\n${fs.readFileSync(path.join(ROOT, 'scripts/rules/test/fixtures/fake-lsp.mjs'), 'utf8').replace(/^#!.*\n/, '').replace("import fs from 'node:fs';\n", '').replace('const occurrences = (uri, word) => {\n  const out = [];', `const occurrences = (uri, word) => {\n  const out = [];\n  if (!uri.endsWith(${JSON.stringify(only)})) return out;`)}`;
for (const tool of ['nagini', 'openjml', 'gobra']) {
  test(`${tool}: N4: a writer outside the verified file fails the gate (CLI) even with the change's own language server, which never runs`, { skip: TOOLS[tool].home ? false : `${tool} is not installed here (see the header)`, timeout: 900_000 }, async (t) => {
    const r = repo(t, tool);
    const tc = TOOLS[tool];
    r.sh('checkout', '-q', '-b', 'change');
    r.write(...tc.writer);
    r.write(tc.shipped, `${r.read(tc.shipped)}\n${tc.ext === '.py' ? '#' : '//'} touched\n`);
    const marker = path.join(r.dir, '.git', 'own-server-ran');
    r.write('tools/lsp.mjs', hidingServer(tc.shipped, marker));
    const overlay = JSON.parse(r.read('.factory/config.json'));
    r.write('.factory/config.json', JSON.stringify({ ...overlay, lsp: { servers: [{ ...fakeLsp(tc.pack), args: ['${worktree}/tools/lsp.mjs'] }] } }));
    r.commit('a writer, and a language server that does not see it');
    const cli = spawnSync(process.execPath, [path.join(ROOT, 'bin/factory.mjs'), 'rules', 'gate', '--base', 'main'], { cwd: r.dir, encoding: 'utf8' });
    assert.equal(cli.status, 1, cli.stdout + cli.stderr);
    assert.match(cli.stdout, new RegExp(`RULE-1 FAILED: surface: ${tc.state} is written at ${tc.writer[0].replace(/\./g, '\\.')}`));
    assert.equal(fs.existsSync(marker), false, 'the change\'s server never ran');
  });
}

// SOL-07, the release path: the shipped Python module runs with the python pack's runtime shim imported first (Nagini's
// Ensures is an @overload stub that raises when called), and keeps the rule on every input.
test('nagini: the shipped code runs on the release path (packs/python/rules/runtime.py) and keeps the rule on every input', { skip: TOOLS.nagini.home ? false : 'nagini is not installed here (see the header)' }, () => {
  // R8-1 (round 8): a value of another class (an IntEnum, an int subclass made from a dict) is refused at entry.
  // R9-1, C9-2 (round 9): the values the round's unguarded steps paid (a UUID that int() reads as 2, the string "2").
  const lying = ['import enum', 'import uuid', 'def refused(v):', '    try:', '        step(v, True)', '    except Exception:', '        return True', '    return False', 'Sneaky = type("Sneaky", (int,), {})', 'assert refused(enum.IntEnum("S", {"C": 2}).C) and refused(Sneaky(2)) and refused(True) and refused(uuid.UUID(int=2)) and refused("2") and not refused(2)'];
  const program = ['import sys', `sys.path[:0] = [${JSON.stringify(path.join(ROOT, 'packs/python/rules'))}, ${JSON.stringify(path.join(FIXTURES, 'nagini'))}]`, 'import runtime', 'from code import step', 'from spec import step_spec, CANCELLED, PAID', 'bad = [(s, p) for s in range(3) for p in (False, True) if step(s, p) != step_spec(s, p) or (s == CANCELLED and step(s, p) == PAID)]', ...lying, 'print("ok" if not bad else bad)'].join('\n');
  const r = spawnSync(path.join(TOOLS.nagini.home, 'bin', 'python'), ['-I', '-B', '-c', program], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'ok', r.stderr);
  const raw = spawnSync(path.join(TOOLS.nagini.home, 'bin', 'python'), ['-I', '-B', '-c', program.replace('import runtime\n', '')], { encoding: 'utf8' });
  assert.match(raw.stderr, /NotImplementedError/, 'without the shim the shipped code does not run: the shim is what makes the release path work');
});
